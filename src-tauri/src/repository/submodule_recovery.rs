//! Recovery is intentionally separate from validate_submodule. A repository
//! without a checkout may supply objects, never a working tree for commands.
use super::*;
use std::io::{ErrorKind, Write};

pub mod check;
#[cfg(test)]
mod tests;

#[derive(Serialize)]
pub struct Diagnosis {
    pub(super) state: &'static str,
    pub(super) reason: &'static str,
    pub(super) action: &'static str,
    expected: String,
    local_history: bool,
    remote: Option<(String, String)>,
}

struct Probe {
    info: Diagnosis,
    storage: Option<PathBuf>,
    folder: PathBuf,
}

fn regular_entry(path: &Path) -> Result<Option<fs::Metadata>, &'static str> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return Err("Redirected directory or file.");
                }
            }
            if meta.file_type().is_symlink() {
                return Err("Symbolic link in the module path.");
            }
            Ok(Some(meta))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err("Cannot read the module path. Check access permissions."),
    }
}

fn checked_path(base: &Path, relative: &str) -> Result<PathBuf, &'static str> {
    let mut path = base.to_owned();
    for part in relative.split('/') {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.eq_ignore_ascii_case(".git")
            || part.ends_with([' ', '.'])
            || part.contains(['\\', ':', '\r', '\n', '\0'])
        {
            return Err("Unsafe module path or name.");
        }
        path.push(part);
        if regular_entry(&path)?.is_some_and(|m| !m.is_dir()) {
            return Err("Module path is not a directory.");
        }
    }
    Ok(path)
}

fn registrations(root: &Path) -> Result<HashMap<String, (String, String)>, &'static str> {
    let path = root.join(".gitmodules");
    regular_entry(&path)?;
    let config = git2::Config::open(&path).map_err(|_| "Cannot read .gitmodules.")?;
    let mut entries = config
        .entries(Some(r"^submodule\..*\.path$"))
        .map_err(|_| "Cannot read module paths.")?;
    let mut modules = HashMap::new();
    let mut names = HashMap::new();
    let mut paths = HashMap::new();
    let mut ambiguous = HashSet::new();
    while let Some(entry) = entries.next() {
        let entry = entry.map_err(|_| "Invalid module registration.")?;
        let path = entry.value().ok_or("Missing module path.")?;
        let name = entry
            .name()
            .and_then(|n| n.strip_prefix("submodule."))
            .and_then(|n| n.strip_suffix(".path"))
            .ok_or("Missing module name.")?;
        let url = config.get_string(&format!("submodule.{name}.url")).unwrap_or_default();
        // A bad registration only disables recovery for the affected paths.
        // Case aliases can refer to the same storage on Windows and macOS.
        for previous in [
            names.insert(name.to_lowercase(), path.to_owned()),
            paths.insert(path.to_lowercase(), path.to_owned()),
        ]
        .into_iter()
        .flatten()
        {
            ambiguous.insert(previous);
            ambiguous.insert(path.to_owned());
        }
        modules.insert(path.to_owned(), (name.to_owned(), url));
    }
    modules.retain(|path, _| !ambiguous.contains(path));
    Ok(modules)
}

// Share a single lazy registration lookup across the visible rows. Leave
// commit, URL, index and worktree verification to the selected item.
#[derive(Default)]
pub(super) struct Listing(Option<HashMap<String, (String, String)>>);
impl Listing {
    pub(super) fn missing(&mut self, parent: Option<&Repository>, key: &str, folder: &Path) -> &'static str {
        let Some(parent) = parent else { return "unavailable" };
        let Some(root) = parent.workdir() else {
            return "unavailable";
        };
        let modules = self.0.get_or_insert_with(|| registrations(root).unwrap_or_default());
        let Some((name, _)) = modules.get(key) else {
            return "unavailable";
        };
        if !matches!(regular_entry(&folder.join(".git")), Ok(None)) {
            return "invalid_git_link";
        }
        let Ok(store) = checked_path(parent.path(), &format!("modules/{name}")) else {
            return "unavailable";
        };
        match fs::read_dir(folder).and_then(|mut items| items.next().transpose()) {
            Ok(Some(_)) => "metadata_missing",
            Ok(None) if store.is_dir() => "missing_checkout",
            Ok(None) => "not_initialized",
            Err(_) => "unavailable",
        }
    }
}

fn protected_index(store: &Path, repo: &Repository, expected: Oid) -> bool {
    let Ok(commit) = repo.head().and_then(|r| r.peel_to_commit()) else {
        return true;
    };
    if commit.id() != expected
        || repo.state() != git2::RepositoryState::Clean
        || !matches!(regular_entry(&store.join("index.lock")), Ok(None))
        || !matches!(regular_entry(&store.join("index")), Ok(Some(m)) if m.is_file())
    {
        return true;
    }
    let Ok(index) = git2::Index::open(&store.join("index")) else {
        return true;
    };
    if index.has_conflicts() || index.iter().any(|entry| entry.flags_extended != 0) {
        return true;
    }
    commit
        .tree()
        .and_then(|tree| repo.diff_tree_to_index(Some(&tree), Some(&index), None))
        .map_or(true, |diff| diff.deltas().len() != 0)
}

fn probe(root: &str, relative: &str) -> Result<Probe, &'static str> {
    let root = Path::new(root);
    let parent = internal_submodule_repository(root).map_err(|_| "Cannot verify the parent repository.")?;
    let folder = checked_path(root, relative)?;
    let index = parent.index().map_err(|_| "Cannot read the parent index.")?;
    probe_in(&parent, &index, &registrations(root)?, folder, relative, true)
}

fn probe_in(
    parent: &Repository,
    index: &git2::Index,
    modules: &HashMap<String, (String, String)>,
    folder: PathBuf,
    relative: &str,
    trace: bool,
) -> Result<Probe, &'static str> {
    let expected = index
        .get_path(Path::new(relative), 0)
        .filter(|e| e.mode == 0o160000)
        .ok_or("The parent index has no unambiguous submodule at this path.")?
        .id;
    let (name, url) = modules
        .get(relative)
        .cloned()
        .ok_or("No unique registration in .gitmodules.")?;
    if url.is_empty() {
        return Err("Missing module URL.");
    }
    let resolved = resolved_submodule_io_url(parent, &url).unwrap_or(url);
    let remote = parse_github_repo(&resolved)
        .filter(|r| r.host.eq_ignore_ascii_case("github.vitesco.io"))
        .and_then(|r| validate_github_module_identity(&r.owner, &r.repo).ok());
    let store = checked_path(parent.path(), &format!("modules/{name}"))?;
    let stored = regular_entry(&store)?.is_some();
    let marker = regular_entry(&folder.join(".git"));
    let linked = !matches!(marker, Ok(None));
    let marker_kind = match marker {
        Ok(Some(m)) if m.is_file() => "file",
        Ok(Some(m)) if m.is_dir() => "directory",
        Ok(None) => "absent",
        _ => "unsafe_or_unreadable",
    };
    let populated = match fs::read_dir(&folder) {
        Ok(mut entries) => entries
            .next()
            .transpose()
            .map_err(|_| "Cannot verify folder contents.")?
            .is_some(),
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(_) => return Err("Cannot read folder contents."),
    };
    let repo = stored.then(|| Repository::open_bare(&store).ok()).flatten();
    let config =
        regular_entry(&store.join("config"))?.and_then(|_| git2::Config::open(&store.join("config")).ok());
    let bare = config
        .as_ref()
        .and_then(|c| c.get_bool("core.bare").ok())
        .unwrap_or(true);
    let origin = config.as_ref().and_then(|c| c.get_string("remote.origin.url").ok());
    let same_url = origin.as_deref() == Some(resolved.as_str());
    let worktree = config.as_ref().and_then(|c| c.get_string("core.worktree").ok());
    let points_here = worktree
        .as_ref()
        .and_then(|p| store.join(p).canonicalize().ok())
        .is_some_and(|p| folder.canonicalize().ok().as_ref() == Some(&p));
    let known = repo.as_ref().is_some_and(|r| r.find_commit(expected).is_ok());
    let local_history = repo.is_some() && (known || same_url);
    let busy = parent.state() != git2::RepositoryState::Clean
        || index.has_conflicts()
        || regular_entry(&parent.path().join("index.lock"))?.is_some()
        || regular_entry(&store.join("index.lock"))?.is_some();
    let (state, reason, action) = if linked {
        (
            "invalid_git_link",
            "An existing .git entry could not be verified. It will not be replaced.",
            "inspect",
        )
    } else if busy {
        (
            "unavailable",
            "Git is busy or has unresolved changes. Retry after finishing the operation.",
            "inspect",
        )
    } else if stored && bare {
        (
            "unavailable",
            "Git storage is bare or its configuration cannot be verified.",
            "inspect",
        )
    } else if stored
        && points_here
        && known
        && same_url
        && repo.as_ref().is_some_and(|r| {
            r.state() == git2::RepositoryState::Clean && r.head().and_then(|h| h.peel_to_commit()).is_ok()
        })
        && matches!(regular_entry(&store.join("index")), Ok(Some(m)) if m.is_file())
        && git2::Index::open(&store.join("index")).is_ok_and(|i| !i.has_conflicts())
    {
        ("metadata_missing", "The stored Git data points to this folder. Reconnect without restoring files or discarding deletions.", "repair")
    } else if populated {
        (
            "metadata_missing",
            "Files exist without a verified Git link. Initialization is blocked to protect them.",
            "inspect",
        )
    } else if stored
        && (!same_url || worktree.is_some() || repo.as_ref().is_none_or(|r| protected_index(&store, r, expected)))
    {
        (
            "missing_checkout",
            "Stored Git data differs from the project version or cannot be verified. Checkout is blocked.",
            "inspect",
        )
    } else if stored {
        (
            "missing_checkout",
            "Local history is available. The checkout folder is empty.",
            "initialize",
        )
    } else {
        (
            "not_initialized",
            "The project records this module. No local checkout or stored history was found.",
            "initialize",
        )
    };
    if trace {
        perf_log(&format!("submodule_recovery: module={} state={state} action={action} marker={marker_kind} populated={populated} stored={stored} history={local_history} worktree_match={points_here} url_match={same_url} recorded_commit={known} busy={busy}", anonymized_repository_id(relative)), Duration::ZERO);
    }
    Ok(Probe {
        info: Diagnosis {
            state,
            reason,
            action,
            expected: expected.to_string(),
            local_history,
            remote,
        },
        storage: local_history.then_some(store),
        folder,
    })
}

pub(super) fn diagnose(root: &str, relative: &str) -> Diagnosis {
    match probe(root, relative) {
        Ok(p) => p.info,
        Err(reason) => {
            perf_log(
                &format!(
                    "submodule_recovery: module={} state=unavailable reason={reason}",
                    anonymized_repository_id(relative)
                ),
                Duration::ZERO,
            );
            Diagnosis {
                state: "unavailable",
                reason,
                action: "inspect",
                expected: String::new(),
                local_history: false,
                remote: None,
            }
        }
    }
}

pub(super) fn check_init(root: &str, relative: &str) -> Result<String, String> {
    let info = diagnose(root, relative);
    if info.action == "initialize" {
        return Ok(info.expected);
    }
    perf_log(
        &format!(
            "init_submodule: blocked_before_git module={} state={}",
            anonymized_repository_id(relative),
            info.state
        ),
        Duration::ZERO,
    );
    Err(format!("Initialization not started. {}", info.reason))
}

#[cfg(test)]
fn reconnect(root: &str, relative: &str, expected: &str) -> Result<(), String> {
    reconnect_reviewed(root, relative, expected, None)
}

fn reconnect_reviewed(root: &str, relative: &str, expected: &str, token: Option<&str>) -> Result<(), String> {
    let lock = repo_write_lock(root);
    let _guard = lock.lock().unwrap();
    if let Some(token) = token {
        check::verify(root, relative, "repair", token)?;
    }
    let p = probe(root, relative)?;
    if p.info.action != "repair" || p.info.expected != expected {
        return Err(
            "Git link repair stopped. The original checkout could not be verified. Refresh the module.".into(),
        );
    }
    let store = p.storage.ok_or("No local Git data.")?;
    let canonical_root = Path::new(root)
        .canonicalize()
        .map_err(|_| "Cannot verify the project path.")?;
    let canonical_store = store.canonicalize().map_err(|_| "Cannot verify Git storage.")?;
    let target = canonical_store
        .strip_prefix(&canonical_root)
        .map(|suffix| PathBuf::from("../".repeat(relative.split('/').count())).join(suffix))
        .unwrap_or(store);
    let target = target
        .to_str()
        .filter(|s| !s.contains(['\n', '\r']))
        .ok_or("Unsupported Git directory path.")?;
    let bytes = format!("gitdir: {}\n", target.replace('\\', "/"));
    // Exclusive create. Never overwrite, truncate or remove an existing marker.
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(p.folder.join(".git"))
        .map_err(|e| format!("Cannot create the Git link: {e}"))?;
    let result = file.write_all(bytes.as_bytes()).and_then(|_| file.sync_all());
    drop(file);
    invalidate_git_metadata(root);
    invalidate_git_metadata(&p.folder.to_string_lossy());
    invalidate_submodule_sync(root);
    result.map_err(|e| format!("Check the new Git link: {e}"))?;
    internal_submodule_repository(&p.folder)
        .map(|_| ())
        .map_err(|_| "The new link could not be verified. No project files were restored.".into())
}

#[tauri::command]
pub async fn repair_submodule_link(
    repository_path: String,
    relative_path: String,
    expected: String,
    review_token: Option<String>,
) -> Result<(), String> {
    off_main_thread(move || {
        let result = reconnect_reviewed(&repository_path, &relative_path, &expected, review_token.as_deref());
        perf_log(
            &format!(
                "repair_submodule_link: module={} result={} checkout=false",
                anonymized_repository_id(&relative_path),
                if result.is_ok() { "ok" } else { "error" }
            ),
            Duration::ZERO,
        );
        result
    })
    .await
}

pub(super) fn read_path(root: &str, relative: &str) -> Result<PathBuf, String> {
    if let Ok(path) = validate_submodule(root, relative) {
        return Ok(path);
    }
    probe(root, relative)?
        .storage
        .ok_or_else(|| "No verified local submodule history.".into())
}

#[derive(Serialize)]
pub struct Inspection {
    info: Diagnosis,
    versions: Vec<GitHubModuleRef>,
}

fn inspect(root: &str, relative: &str) -> Result<Inspection, String> {
    let p = probe(root, relative)?;
    let mut versions = Vec::new();
    if let Some(path) = p.storage {
        let repo = Repository::open_bare(&path).map_err(|e| e.to_string())?;
        for r in repo.references().map_err(|e| e.to_string())?.flatten() {
            if !(r.is_branch() || r.is_remote() || r.is_tag()) || r.symbolic_target().is_some() {
                continue;
            }
            let Ok(c) = r.peel_to_commit() else { continue };
            versions.push(GitHubModuleRef {
                kind: if r.is_tag() { "tag" } else { "branch" }.into(),
                name: r.shorthand().unwrap_or_default().into(),
                revision: c.id().to_string(),
                subject: c.summary().unwrap_or_default().into(),
                date: short_date(c.time().seconds()),
            });
        }
        for (name, oid) in [
            ("Stored HEAD", repo.head().ok().and_then(|r| r.target())),
            ("Project commit", exact_commit_oid(&p.info.expected)),
        ] {
            if let Some(c) = oid.and_then(|id| repo.find_commit(id).ok()) {
                if versions.iter().all(|v| v.revision != c.id().to_string()) {
                    versions.push(GitHubModuleRef {
                        kind: "commit".into(),
                        name: name.into(),
                        revision: c.id().to_string(),
                        subject: c.summary().unwrap_or_default().into(),
                        date: short_date(c.time().seconds()),
                    });
                }
            }
        }
    }
    Ok(Inspection { info: p.info, versions })
}

#[tauri::command]
pub async fn inspect_submodule_recovery(
    repository_path: String,
    relative_path: String,
) -> Result<Inspection, String> {
    off_main_thread(move || inspect(&repository_path, &relative_path)).await
}

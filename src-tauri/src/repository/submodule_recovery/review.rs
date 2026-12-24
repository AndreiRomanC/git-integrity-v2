//! On-demand reports. Only read the current worktree and locally available refs.
//! A missing link is an incomplete result, never permission to initialize a module.
use super::*;

#[derive(Serialize, Debug)]
pub struct Item {
    pub(super) path: String,
    pub(super) kind: &'static str,
    pub(super) detail: String,
    pub(super) recorded: Option<String>,
    pub(super) head: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) commits: Vec<PublishCommit>,
}

fn item(path: &str, kind: &'static str, detail: impl Into<String>) -> Item {
    Item {
        path: path.into(),
        kind,
        detail: detail.into(),
        recorded: None,
        head: None,
        commits: vec![],
    }
}

fn health(repo: &Repository) -> Vec<Item> {
    let mut rows = vec![];
    let state = repo.state();
    if state != git2::RepositoryState::Clean {
        rows.push(item(
            "Operation in progress",
            "operation",
            format!("{state:?}"),
        ));
    }
    let lock = repo.path().join("index.lock");
    match fs::symlink_metadata(&lock) {
        Ok(_) => rows.push(item(
            "Index lock present",
            "lock",
            lock.display().to_string(),
        )),
        Err(e) if e.kind() == ErrorKind::NotFound => (),
        Err(e) => rows.push(item("Index lock", "unknown", e.to_string())),
    }
    match internal_statuses(repo, None) {
        Err(err) => rows.push(item("Working tree", "unknown", err)),
        Ok(changes) => {
            for (path, code, staged) in changes {
                let area = if staged { "Staged" } else { "Working tree" };
                let (kind, detail) = match code.as_str() {
                    "U" => ("conflict", "Unresolved paths"),
                    "??" => ("untracked", "Working tree"),
                    "A" => ("added", area),
                    "D" => ("deleted", area),
                    "R" => ("renamed", area),
                    _ => ("modified", area),
                };
                rows.push(item(&path, kind, detail));
            }
        }
    }
    rows
}

// A local upstream (branch.remote = ".") isn't evidence of publication.
// For detached checkouts and branches without a remote upstream, distinguish
// reachability in the local remote-tracking refs from a verified ahead count.
fn publication(repo: &Repository, path: &str) -> Result<Item, git2::Error> {
    let head = repo.head()?;
    let oid = head.peel_to_commit()?.id();
    let branch = if head.is_branch() {
        head.shorthand()
    } else {
        None
    };
    let label = branch.unwrap_or("Detached HEAD");
    let mut result = item(path, "unknown", label);
    result.head = Some(oid.to_string());
    if let Some(name) = branch {
        let local = repo.find_branch(name, BranchType::Local)?;
        match local.upstream() {
            Ok(remote) if remote.get().is_remote() => {
                let upstream = remote.get().peel_to_commit()?.id();
                let (ahead, behind) = repo.graph_ahead_behind(oid, upstream)?;
                result.kind = if ahead > 0 { "ahead" } else { "tracked" };
                let remote = remote.get().shorthand().unwrap_or("remote");
                result.detail = format!("{name} → {remote} · {ahead} ahead · {behind} behind");
                if ahead > 0 {
                    // Same bounded preview as the submodule details panel.
                    result.commits = submodule_publish_details_in(repo).1;
                }
                return Ok(result);
            }
            Err(e) if e.code() != git2::ErrorCode::NotFound => return Err(e),
            _ => {}
        }
    }
    let note = if branch.is_none() {
        label.into()
    } else {
        format!("{label} · No remote upstream")
    };
    let mut tips = HashSet::new();
    for reference in repo.references_glob("refs/remotes/*")? {
        if let Some(id) = reference?.target() {
            tips.insert(id);
        }
    }
    if tips.is_empty() {
        result.detail = format!("{note} · No remote-tracking refs");
        return Ok(result);
    }
    let mut found = tips.contains(&oid);
    for tip in tips {
        if found {
            break;
        }
        found = repo.graph_descendant_of(tip, oid)?;
    }
    if found {
        result.kind = "reachable";
        result.detail = format!("{note} · Commit found in remote-tracking history");
    } else {
        result.kind = "local";
        result.detail = format!("{note} · Commit absent from remote-tracking history");
    }
    Ok(result)
}

fn checkout(root: &Path, path: &str) -> Result<Repository, &'static str> {
    let folder = checked_path(root, path)?;
    if regular_entry(&folder.join(".git"))?.is_none() {
        return Err("Missing checkout or Git link. Review in Check & repair submodules.");
    }
    internal_submodule_repository(&folder).map_err(|_| "Cannot verify the submodule checkout.")
}

fn collect(repo: &Repository, prefix: &str, depth: usize, versions: bool, rows: &mut Vec<Item>) {
    let label = if prefix.is_empty() { "." } else { prefix };
    if !versions {
        rows.push(publication(repo, label).unwrap_or_else(|e| item(label, "unknown", e.message())));
    }
    let index = match repo.index() {
        Ok(index) => index,
        Err(e) => {
            rows.push(item(
                label,
                "unknown",
                format!("Cannot read submodule list · {}", e.message()),
            ));
            return;
        }
    };
    let mut conflicts = HashSet::new();
    for entry in index.iter().filter(|e| e.mode == 0o160000) {
        let Ok(path) = std::str::from_utf8(&entry.path) else {
            rows.push(item(label, "unknown", "Unreadable submodule path"));
            continue;
        };
        let full = if prefix.is_empty() {
            path.into()
        } else {
            format!("{prefix}/{path}")
        };
        if entry.flags & 0x3000 != 0 {
            if conflicts.insert(full.clone()) {
                rows.push(item(
                    &full,
                    "conflict",
                    "Submodule conflict in the parent index",
                ));
            }
            continue;
        }
        let child = if depth >= 32 {
            Err("Submodule nesting limit reached")
        } else {
            repo.workdir()
                .ok_or("Missing working directory")
                .and_then(|root| checkout(root, path))
        };
        let child = match child {
            Err(reason) => {
                let mut row = item(&full, "unknown", reason);
                if versions {
                    row.recorded = Some(entry.id.to_string());
                }
                rows.push(row);
                continue;
            }
            Ok(repo) => repo,
        };
        if versions {
            let mut row = item(&full, "unknown", "Cannot read the checked-out commit");
            row.recorded = Some(entry.id.to_string());
            if let Ok(commit) = child.head().and_then(|r| r.peel_to_commit()) {
                row.head = Some(commit.id().to_string());
                row.kind = if entry.id == commit.id() {
                    "same"
                } else {
                    "different"
                };
                row.detail.clear();
            }
            rows.push(row);
        }
        collect(&child, &full, depth + 1, versions, rows);
    }
}

pub(super) fn review(root: &str, kind: &str) -> Result<Vec<Item>, String> {
    validate_path(root)?;
    let parent = internal_submodule_repository(Path::new(root))?;
    match kind {
        "health" => Ok(health(&parent)),
        "versions" | "unpublished" => {
            let mut rows = vec![];
            collect(&parent, "", 0, kind == "versions", &mut rows);
            Ok(rows)
        }
        _ => Err("Unknown workspace report".into()),
    }
}

#[tauri::command]
pub async fn review_workspace(repository_path: String, kind: String) -> Result<Vec<Item>, String> {
    off_main_thread(move || review(&repository_path, &kind)).await
}

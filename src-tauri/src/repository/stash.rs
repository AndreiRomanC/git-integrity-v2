use super::*;

fn ensure_stash_operation_safe(repo: &Repository, action: &str) -> Result<(), String> {
    if repo.state() != git2::RepositoryState::Clean
        || repo
            .index()
            .map(|index| index.has_conflicts())
            .unwrap_or(true)
    {
        return Err(format!("Cannot {action} while a merge, rebase, cherry-pick, or conflict resolution is in progress. Finish it or abort it first."));
    }
    Ok(())
}

pub(super) fn entry(
    repo: &Repository,
    index: usize,
    message: String,
    oid: git2::Oid,
) -> StashEntry {
    let commit = repo.find_commit(oid).ok();
    StashEntry {
        index,
        source_branch: source_branch(&message).map(str::to_owned),
        message,
        id: oid.to_string(),
        timestamp: commit.as_ref().map(|c| c.time().seconds()).unwrap_or(0),
        base_commit: commit
            .and_then(|c| c.parent_id(0).ok())
            .map(|id| id.to_string())
            .unwrap_or_default(),
    }
}

// Ordinals are display positions, not identity. Reject a stale list rather
// than restore/drop a different stash after another tool changes refs/stash.
fn resolve_stash(
    repo: &mut Repository,
    index: usize,
    expected: Option<&str>,
) -> Result<git2::Oid, String> {
    let mut found = None;
    repo.stash_foreach(|position, _, oid| {
        if position == index {
            found = Some(*oid);
        }
        true
    })
    .map_err(|e| e.message().to_string())?;
    let oid = found.ok_or("This stash no longer exists. Refresh the stash list.")?;
    if expected.is_some_and(|id| id != oid.to_string()) {
        return Err(
            "The stash list changed. Refresh it before restoring or deleting; nothing was changed."
                .into(),
        );
    }
    Ok(oid)
}
fn invalidate_stash(repository_path: &str) {
    invalidate_stashed_paths_cache(repository_path);
    invalidate_git_metadata(repository_path);
}

pub fn stash_changes(repository_path: String) -> Result<(), String> {
    stash_save(repository_path, None)
}
fn stash_save(repository_path: String, path: Option<String>) -> Result<(), String> {
    validate_path(&repository_path)?;
    let started = Instant::now();
    let handle = repo_write_lock(&repository_path);
    let _lock = handle.lock().unwrap();
    log_repo_write_lock_acquired(&repository_path, "stash_changes", started.elapsed());
    let repo = internal_repository(&repository_path)?;
    ensure_stash_operation_safe(
        &repo,
        if path.is_some() {
            "stash this file or folder"
        } else {
            "stash changes"
        },
    )?;
    let before = repo
        .find_reference("refs/stash")
        .ok()
        .and_then(|r| r.target());
    // Use a literal pathspec only for the selected path. A global literal flag
    // also affects stash's internal cleanup pathspecs in some Git versions.
    let literal = path.as_ref().map(|p| format!(":(literal){p}"));
    let mut args = vec!["stash", "push", "--include-untracked"];
    if let Some(path) = literal.as_deref() {
        args.extend(["--", path]);
    }
    let saved = git(&repository_path, &args);
    invalidate_stash(&repository_path);
    saved.map_err(|error| format!("Stash did not complete. Check the stash list and working tree before retrying; some changes may already have been saved. {error}"))?;
    let after = internal_repository(&repository_path)?
        .find_reference("refs/stash")
        .ok()
        .and_then(|r| r.target());
    if before == after {
        return Err("Nothing to stash in the selected scope. Changes inside a submodule must be stashed in that submodule; ignored files are not included.".into());
    }
    Ok(())
}
// Branch and commit must still match the destination reviewed in the dialog.
fn stash_target(repo: &Repository) -> (String, String) {
    let Ok(head) = repo.head() else {
        return Default::default();
    };
    let Some(oid) = head.target() else {
        return Default::default();
    };
    let branch = if head.is_branch() {
        head.shorthand().unwrap_or_default()
    } else {
        ""
    };
    (branch.into(), format!("{oid}:{branch}"))
}

fn verify_target(repo: &Repository, expected: Option<&str>) -> Result<(), String> {
    if expected.is_some_and(|id| id.is_empty() || id != stash_target(repo).1) {
        return Err("The destination branch or commit changed. Refresh Stashes before continuing. Nothing was changed.".into());
    }
    Ok(())
}

fn stash_scope_inner(
    repository_path: String,
    is_submodule: bool,
    relative_path: Option<String>,
) -> Result<StashScope, String> {
    let mut repo = internal_repository(&repository_path)?;
    let repository_name = Path::new(&repository_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("repository")
        .to_string();
    let (current_branch, target_id) = stash_target(&repo);
    let mut raw = Vec::new();
    repo.stash_foreach(|index, message, oid| {
        raw.push((index, message.to_string(), *oid));
        true
    })
    .map_err(|e| e.message().to_string())?;
    let stashes = raw
        .into_iter()
        .map(|(index, message, oid)| entry(&repo, index, message, oid))
        .collect();
    Ok(StashScope {
        target_id,
        repository_path,
        repository_name,
        current_branch,
        is_submodule,
        relative_path,
        stashes,
    })
}
pub fn list_stashes(repository_path: String) -> Result<StashScope, String> {
    validate_path(&repository_path)?;
    stash_scope_inner(repository_path, false, None)
}
pub fn list_submodule_stashes(
    repository_path: String,
    relative_path: String,
) -> Result<StashScope, String> {
    validate_path(&repository_path)?;
    let absolute = validate_submodule(&repository_path, &relative_path)?;
    stash_scope_inner(
        absolute.to_string_lossy().into_owned(),
        true,
        Some(normalized(&safe_relative_path(&relative_path)?)),
    )
}
pub fn stash_file(repository_path: String, relative_path: String) -> Result<(), String> {
    validate_path(&repository_path)?;
    if let Some((sub_path, inner)) = resolve_submodule_boundary(&repository_path, &relative_path) {
        if !inner.is_empty() {
            return stash_file(sub_path, inner);
        }
        return Err("Open this submodule to stash its files. The parent repository cannot stash its contents.".into());
    }
    let relative = normalized(&safe_relative_path(&relative_path)?);
    if relative.is_empty() {
        return Err("Select a specific file or folder to stash".into());
    }
    stash_save(repository_path, Some(relative))
}

fn apply_stash_checked(
    repository_path: String,
    stash_index: usize,
    expected: Option<&str>,
    drop_after: bool,
    target_id: Option<&str>,
) -> Result<bool, String> {
    validate_path(&repository_path)?;
    let started = Instant::now();
    let handle = repo_write_lock(&repository_path);
    let _lock = handle.lock().unwrap();
    log_repo_write_lock_acquired(&repository_path, "apply_stash", started.elapsed());
    let mut repo = internal_repository(&repository_path)?;
    ensure_stash_operation_safe(&repo, "apply a stash")?;
    verify_target(&repo, target_id)?;
    let oid = resolve_stash(&mut repo, stash_index, expected)?;
    let dirty = internal_statuses(&repo, None)?;
    if !dirty.is_empty() {
        let changes = dirty.len();
        let untracked = dirty.iter().filter(|(_, code, _)| code == "??").count();
        return Err(format!("Cannot apply the complete stash because this repository already has uncommitted work ({changes} total, {untracked} untracked). Commit or stash local work first, or restore individual clean files. Nothing was changed. The stash was kept."));
    }
    // Native Git performs the merge and restores the staged/worktree split.
    // Never retry with another engine or remove the stash on a failed apply.
    let applied = git(
        &repository_path,
        &["stash", "apply", "--index", &oid.to_string()],
    );
    invalidate_stash(&repository_path);
    let mut repo = internal_repository(&repository_path)?;
    let conflicts = repo
        .index()
        .map_err(|e| format!("The stash was kept; cannot check conflicts: {e}"))?
        .has_conflicts();
    if conflicts {
        return Ok(true);
    }
    applied.map_err(|e| format!("Stash apply did not complete; some files may have changed. The stash was kept. Review the working tree before retrying. {e}"))?;
    if drop_after {
        if verify_target(&repo, target_id).is_err() {
            return Err(
                "Applied, but the destination changed during the operation. The stash was kept."
                    .into(),
            );
        }
        resolve_stash(&mut repo, stash_index, Some(&oid.to_string()))
            .map_err(|e| format!("Applied successfully; the stash was kept. {e}"))?;
        git(
            &repository_path,
            &["stash", "drop", &format!("stash@{{{stash_index}}}")],
        )
        .map_err(|e| format!("Applied, but the stash was kept because deletion failed: {e}"))?;
        invalidate_stash(&repository_path);
    }
    Ok(false)
}
pub fn pop_stash(repository_path: String, stash_index: usize) -> Result<(), String> {
    apply_stash_checked(repository_path, stash_index, None, true, None).map(|_| ())
}
pub fn drop_stash(repository_path: String, stash_index: usize) -> Result<(), String> {
    drop_stash_checked(repository_path, stash_index, None)
}
fn drop_stash_checked(
    repository_path: String,
    stash_index: usize,
    expected: Option<&str>,
) -> Result<(), String> {
    validate_path(&repository_path)?;
    let started = Instant::now();
    let handle = repo_write_lock(&repository_path);
    let _lock = handle.lock().unwrap();
    log_repo_write_lock_acquired(&repository_path, "drop_stash", started.elapsed());
    let mut repo = internal_repository(&repository_path)?;
    resolve_stash(&mut repo, stash_index, expected)?;
    let result = git(
        &repository_path,
        &["stash", "drop", &format!("stash@{{{stash_index}}}")],
    );
    invalidate_stash(&repository_path);
    result
        .map(|_| ())
        .map_err(|e| format!("Cannot drop this stash: {e}"))
}

#[derive(Serialize, Clone, Debug)]
pub struct StashFile {
    path: String,
    status: String,
    staged_status: String,
    worktree_status: String,
    untracked: bool,
    has_staged_version: bool,
    default_source: String,
    matches_worktree: bool,
    staged_matches_worktree: bool,
}
fn delta_name(delta: git2::Delta) -> &'static str {
    match delta {
        git2::Delta::Added => "Added",
        git2::Delta::Deleted => "Deleted",
        git2::Delta::Typechange => "Type changed",
        _ => "Modified",
    }
}
fn file_details(repo: &Repository, oid: git2::Oid) -> Result<Vec<StashFile>, String> {
    let commit = repo.find_commit(oid).map_err(|e| e.message().to_string())?;
    let tree = commit.tree().map_err(|e| e.message().to_string())?;
    let base = commit
        .parent(0)
        .and_then(|p| p.tree())
        .map_err(|e| e.message().to_string())?;
    let staged = commit
        .parent(1)
        .and_then(|p| p.tree())
        .map_err(|e| e.message().to_string())?;
    let mut files = std::collections::BTreeMap::<String, StashFile>::new();
    for (snapshot, is_index) in [(&tree, false), (&staged, true)] {
        let diff = repo
            .diff_tree_to_tree(Some(&base), Some(snapshot), None)
            .map_err(|e| e.message().to_string())?;
        for delta in diff.deltas() {
            let path = delta
                .new_file()
                .path()
                .or_else(|| delta.old_file().path())
                .ok_or("Unreadable stash path")?;
            let path = normalized(path);
            let status = delta_name(delta.status()).to_string();
            let file = files.entry(path.clone()).or_insert_with(|| StashFile {
                path,
                status: status.clone(),
                staged_status: String::new(),
                worktree_status: String::new(),
                untracked: false,
                has_staged_version: false,
                default_source: "worktree".into(),
                matches_worktree: false,
                staged_matches_worktree: false,
            });
            if is_index {
                file.staged_status = status;
            } else {
                file.worktree_status = status;
            }
        }
    }
    for file in files.values_mut() {
        let key = Path::new(&file.path);
        let version = |tree: &git2::Tree| tree.get_path(key).ok().map(|e| (e.id(), e.filemode()));
        file.has_staged_version =
            !file.staged_status.is_empty() && version(&tree) != version(&staged);
        if file.worktree_status.is_empty() {
            file.default_source = "index".into();
        }
    }
    if let Some(untracked) = commit.parent(2).ok().and_then(|p| p.tree().ok()) {
        let diff = repo
            .diff_tree_to_tree(None, Some(&untracked), None)
            .map_err(|e| e.message().to_string())?;
        for delta in diff.deltas() {
            if let Some(path) = delta.new_file().path() {
                let path = normalized(path);
                files.insert(
                    path.clone(),
                    StashFile {
                        path,
                        status: "Added".into(),
                        staged_status: String::new(),
                        worktree_status: "Added".into(),
                        untracked: true,
                        has_staged_version: false,
                        default_source: "worktree".into(),
                        matches_worktree: false,
                        staged_matches_worktree: false,
                    },
                );
            }
        }
    }
    Ok(files.into_values().collect())
}
// Compare only when a stash is expanded. Hash in bounded batches through
// Git so .gitattributes and CRLF conversion match checkout on Windows.
// No -w: no objects, index entries or temporary files are created.
fn reviewed_files(repo: &Repository, oid: Oid) -> Result<Vec<StashFile>, String> {
    let mut files = file_details(repo, oid)?;
    let commit = repo.find_commit(oid).map_err(|e| e.message().to_string())?;
    let tree = commit.tree().map_err(|e| e.message().to_string())?;
    let staged = commit
        .parent(1)
        .and_then(|p| p.tree())
        .map_err(|e| e.message().to_string())?;
    let extra = commit.parent(2).ok().and_then(|p| p.tree().ok());
    let root = repo.workdir().ok_or("Missing working directory")?;
    let owner = root.to_str().ok_or("Unsupported repository path")?;
    let filemode = repo
        .config()
        .and_then(|c| c.get_bool("core.filemode"))
        .unwrap_or(cfg!(unix));
    let mut batches = Vec::new();
    let mut pending = Vec::new();
    let mut bytes = 0;
    for (i, file) in files.iter_mut().enumerate() {
        let path = Path::new(&file.path);
        let source = if file.untracked {
            let Some(extra) = &extra else { continue };
            extra
        } else if file.default_source == "index" {
            &staged
        } else {
            &tree
        };
        let Ok(relative) = safe_relative_path(&file.path) else {
            continue;
        };
        let absolute = root.join(&relative);
        // Do not follow symlinks or Windows junctions, including ancestors.
        if absolute
            .ancestors()
            .skip(1)
            .take_while(|p| *p != root)
            .any(|p| match fs::symlink_metadata(p) {
                Ok(m) => redirected(&m) || !m.is_dir(),
                Err(e) => e.kind() != std::io::ErrorKind::NotFound,
            })
        {
            continue;
        }
        let meta = match fs::symlink_metadata(&absolute) {
            Ok(m) if !redirected(&m) && m.is_file() => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                file.matches_worktree = file.status == "Deleted";
                file.staged_matches_worktree = file.staged_status == "Deleted";
                continue;
            }
            _ => continue,
        };
        let saved = |tree: &git2::Tree| {
            let entry = tree.get_path(path).ok()?;
            if !matches!(entry.filemode(), 0o100644 | 0o100755) {
                return None;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if filemode
                    && (meta.permissions().mode() & 0o100 != 0) != (entry.filemode() == 0o100755)
                {
                    return None;
                }
            }
            #[cfg(not(unix))]
            let _ = (&meta, filemode);
            Some(entry.id())
        };
        let primary = saved(source);
        let index = if file.has_staged_version {
            saved(&staged)
        } else {
            None
        };
        if primary.is_none() && index.is_none() {
            continue;
        }
        pending.push((i, primary, index));
        bytes += file.path.len() + 3;
        if bytes >= 12000 || pending.len() == 128 {
            batches.push(std::mem::take(&mut pending));
            bytes = 0;
        }
    }
    if !pending.is_empty() {
        batches.push(pending);
    }
    for batch in batches {
        let mut args = vec!["hash-object", "--"];
        args.extend(batch.iter().map(|(i, _, _)| files[*i].path.as_str()));
        let Ok(hashes) = git(owner, &args) else {
            continue;
        };
        if hashes.lines().count() != batch.len() {
            continue;
        }
        for ((i, primary, index), raw) in batch.into_iter().zip(hashes.lines()) {
            let Ok(hash) = Oid::from_str(raw) else {
                continue;
            };
            files[i].matches_worktree = primary == Some(hash);
            files[i].staged_matches_worktree = index == Some(hash);
        }
    }
    Ok(files)
}

fn redirected(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn paths_in_stash(
    repo: &Repository,
    stash_oid: git2::Oid,
) -> Result<std::collections::BTreeSet<String>, String> {
    Ok(file_details(repo, stash_oid)?
        .into_iter()
        .map(|f| f.path)
        .collect())
}
pub fn restore_stash_paths(
    repository_path: String,
    stash_index: usize,
    paths: Vec<String>,
) -> Result<(), String> {
    restore_stash_paths_checked(repository_path, stash_index, paths, None, None, None)
}
fn restore_stash_paths_checked(
    repository_path: String,
    stash_index: usize,
    paths: Vec<String>,
    expected: Option<&str>,
    source: Option<&str>,
    target_id: Option<&str>,
) -> Result<(), String> {
    validate_path(&repository_path)?;
    if paths.is_empty() {
        return Err("Select at least one file to restore".into());
    }
    if source.is_some_and(|s| !["worktree", "index"].contains(&s)) {
        return Err("Unknown saved version".into());
    }
    let selected: std::collections::BTreeSet<String> = paths
        .iter()
        .map(|p| safe_relative_path(p).map(|p| normalized(&p)))
        .collect::<Result<_, _>>()?;
    let started = Instant::now();
    let handle = repo_write_lock(&repository_path);
    let _lock = handle.lock().unwrap();
    log_repo_write_lock_acquired(&repository_path, "restore_stash_paths", started.elapsed());
    let mut repo = internal_repository(&repository_path)?;
    ensure_stash_operation_safe(&repo, "restore a stash file")?;
    verify_target(&repo, target_id)?;
    let oid = resolve_stash(&mut repo, stash_index, expected)?;
    let details = file_details(&repo, oid)?;
    let dirty = internal_statuses(&repo, None)?;
    let commit = repo.find_commit(oid).map_err(|e| e.message().to_string())?;
    let mut groups = std::collections::BTreeMap::<String, Vec<String>>::new();
    for path in selected {
        let file = details
            .iter()
            .find(|f| f.path == path)
            .ok_or_else(|| format!("The selected path is not present in this stash: {path}"))?;
        let overlap = dirty.iter().find(|(p, _, _)| {
            p == &path
                || p.starts_with(&(path.clone() + "/"))
                || path.starts_with(&(p.clone() + "/"))
        });
        // Preserve the exact-path fallback for files absent from the status
        // list, including ignored files. Read it only when needed.
        let exact = if overlap.is_none() {
            repo.status_file(Path::new(&path)).ok()
        } else {
            None
        };
        if overlap.is_some() || exact.is_some_and(|s| !s.is_empty()) {
            if exact.is_some_and(|s| s.contains(Status::IGNORED)) {
                return Err(format!("Cannot restore '{path}' because an ignored file is already there. Move it first. No files were overwritten. The stash was kept."));
            }
            if overlap.is_some_and(|(p, code, _)| p == &path && code == "??")
                || exact.is_some_and(|s| s.contains(Status::WT_NEW))
            {
                return Err(format!("Cannot restore '{path}' because an untracked file is already there. Move or stash it first. No files were overwritten. The stash was kept."));
            }
            return Err(format!("Cannot restore because '{path}' already has uncommitted work. Commit or stash it first. No files were overwritten. The stash was kept."));
        }
        let absolute = Path::new(&repository_path).join(&path);
        for parent in absolute
            .ancestors()
            .skip(1)
            .take_while(|p| *p != Path::new(&repository_path))
        {
            if fs::symlink_metadata(parent).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(format!(
                    "Cannot restore through a symbolic-link folder: {path}"
                ));
            }
        }
        if file.untracked && fs::symlink_metadata(&absolute).is_ok() {
            return Err(format!("Cannot restore '{path}' because a file already exists there. The stash was kept unchanged."));
        }
        let version = source.unwrap_or(&file.default_source);
        if file.untracked && version == "index" {
            return Err("Untracked files have no staged version".into());
        }
        let source_oid = if file.untracked {
            commit.parent_id(2)
        } else if version == "index" {
            commit.parent_id(1)
        } else {
            Ok(oid)
        }
        .map_err(|e| e.message().to_string())?;
        groups.entry(source_oid.to_string()).or_default().push(path);
    }
    drop(commit);
    drop(repo);
    let restored = (|| -> Result<(), String> {
        // Tracked snapshot first, then saved index, then untracked snapshot.
        let mut order = vec![oid.to_string()];
        order.extend(groups.keys().filter(|id| **id != oid.to_string()).cloned());
        for id in order {
            if let Some(paths) = groups.get(&id) {
                let source = format!("--source={id}");
                let mut args = vec![
                    "--literal-pathspecs",
                    "restore",
                    source.as_str(),
                    "--worktree",
                    "--",
                ];
                args.extend(paths.iter().map(String::as_str));
                git(&repository_path, &args)?;
            }
        }
        Ok(())
    })();
    invalidate_stash(&repository_path);
    restored.map_err(|e|format!("{e}\nSome selected files may already have been restored. The stash was kept unchanged; review the working tree before retrying."))
}
pub fn abort_stash_conflict(repository_path: String) -> Result<(), String> {
    validate_path(&repository_path)?;
    let started = Instant::now();
    let handle = repo_write_lock(&repository_path);
    let _lock = handle.lock().unwrap();
    log_repo_write_lock_acquired(&repository_path, "abort_stash_conflict", started.elapsed());
    let repo = internal_repository(&repository_path)?;
    if repo.state() != git2::RepositoryState::Clean {
        return Err("A merge or another Git operation is active; use its own Abort action.".into());
    }
    let reset = git(&repository_path, &["reset", "--hard", "HEAD"]);
    invalidate_stash(&repository_path);
    reset.map(|_| ()).map_err(|e| {
        format!("Discard did not complete. The stash was kept. Review the working tree. {e}")
    })
}

// The reflog records the creation branch in standard Git messages only.
// Never infer it from ancestry: two branches can point to the same commit.
fn source_branch(message: &str) -> Option<&str> {
    let (name, _) = message
        .strip_prefix("WIP on ")
        .or_else(|| message.strip_prefix("On "))?
        .split_once(':')?;
    (!name.is_empty() && name != "(no branch)" && name != "HEAD").then_some(name)
}

#[derive(Clone, Serialize)]
pub(super) struct StashHint {
    index: usize,
    branch: String,
    timestamp: i64,
}

// Build folder hints once, newest first. Navigation only looks up the
// current path and never opens or compares any working files for badges.
#[derive(Default)]
pub(super) struct StashedPaths {
    paths: HashMap<String, Arc<StashHint>>,
    folders: HashMap<String, Arc<StashHint>>,
}

impl StashedPaths {
    pub(super) fn len(&self) -> usize {
        self.paths.len()
    }
    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.paths.is_empty()
    }
    #[cfg(test)]
    pub(super) fn contains(&self, path: &str) -> bool {
        self.paths.contains_key(path)
    }
    pub(super) fn hint(&self, path: &str) -> Option<StashHint> {
        self.paths
            .get(path)
            .or_else(|| self.folders.get(path))
            .map(|h| (**h).clone())
    }
    fn insert(&mut self, path: String, hint: &Arc<StashHint>) {
        for (i, _) in path.match_indices('/') {
            self.folders
                .entry(path[..i].to_owned())
                .or_insert_with(|| hint.clone());
        }
        self.paths.entry(path).or_insert_with(|| hint.clone());
    }
}

#[derive(Clone)]
struct StashedPathsCacheEntry {
    branch: Option<String>,
    stash_oids: Vec<(usize, git2::Oid)>,
    paths: Arc<StashedPaths>,
}

static STASHED_PATHS_CACHE: OnceLock<Mutex<HashMap<String, StashedPathsCacheEntry>>> =
    OnceLock::new();

fn stashed_paths_cache() -> &'static Mutex<HashMap<String, StashedPathsCacheEntry>> {
    STASHED_PATHS_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn invalidate_stashed_paths_cache(repository_path: &str) {
    stashed_paths_cache()
        .lock()
        .unwrap()
        .remove(&repo_lock_key(repository_path));
}

// Keep ordinals in the key: a new stash on another branch can move
// stash@{n} even when the visible set of commits stays identical.
pub(super) fn all_stashed_paths(
    repository_path: &str,
    repo: &mut Repository,
    request: &str,
) -> Result<Arc<StashedPaths>, String> {
    let started = Instant::now();
    let repository_key = repo_lock_key(repository_path);
    let key_elapsed = started.elapsed();
    let repo_id = perf_logging::opaque_id(&repository_key);
    perf_log(
        &format!("stash_paths: {request} repo={repo_id} phase=enumerate_start"),
        Duration::ZERO,
    );
    let mut stash_oids = Vec::new();
    let enumerate_started = Instant::now();
    let branch = repo
        .head()
        .ok()
        .filter(|h| h.is_branch())
        .and_then(|h| h.shorthand().map(str::to_owned));
    repo.stash_foreach(|index, message, oid| {
        if branch.is_some() && source_branch(message) == branch.as_deref() {
            stash_oids.push((index, *oid));
        }
        true
    })
    .map_err(|error| {
        perf_log(
            &format!(
                "stash_paths: {request} repo={repo_id} phase=enumerate result=error code={:?}",
                error.code()
            ),
            enumerate_started.elapsed(),
        );
        error.message().to_string()
    })?;
    let enumerate_elapsed = enumerate_started.elapsed();
    let count = stash_oids.len();
    let lookup_started = Instant::now();
    let cached = stashed_paths_cache()
        .lock()
        .unwrap()
        .get(&repository_key)
        .filter(|entry| entry.branch == branch && entry.stash_oids == stash_oids)
        .cloned();
    if let Some(cached) = cached {
        let lookup_elapsed = lookup_started.elapsed();
        perf_log(&format!("stash_paths: {request} repo={repo_id} cache=hit stashes={count} paths={} key_ms={:.1} enumerate_ms={:.1} lookup_ms={:.1} diff_ms=0 result=ok",
            cached.paths.len(), key_elapsed.as_secs_f64() * 1000.0, enumerate_elapsed.as_secs_f64() * 1000.0, lookup_elapsed.as_secs_f64() * 1000.0), started.elapsed());
        return Ok(cached.paths);
    }
    let lookup_elapsed = lookup_started.elapsed();

    let diff_started = Instant::now();
    let mut paths = StashedPaths::default();
    for (index, oid) in &stash_oids {
        let hint = Arc::new(StashHint {
            index: *index,
            branch: branch.clone().unwrap_or_default(),
            timestamp: repo
                .find_commit(*oid)
                .map(|c| c.time().seconds())
                .unwrap_or_default(),
        });
        let saved = paths_in_stash(repo, *oid).map_err(|error| {
            perf_log(&format!("stash_paths: {request} repo={repo_id} cache=miss stashes={count} phase=contents result=error"), diff_started.elapsed());
            error
        })?;
        for path in saved {
            paths.insert(path, &hint);
        }
    }
    let diff_elapsed = diff_started.elapsed();
    let paths = Arc::new(paths);
    let publish_started = Instant::now();
    stashed_paths_cache().lock().unwrap().insert(
        repository_key,
        StashedPathsCacheEntry {
            branch,
            stash_oids,
            paths: paths.clone(),
        },
    );
    let publish_elapsed = publish_started.elapsed();
    perf_log(&format!("stash_paths: {request} repo={repo_id} cache=miss stashes={count} paths={} key_ms={:.1} enumerate_ms={:.1} lookup_ms={:.1} diff_ms={:.1} publish_ms={:.1} result=ok",
        paths.len(), key_elapsed.as_secs_f64() * 1000.0, enumerate_elapsed.as_secs_f64() * 1000.0, lookup_elapsed.as_secs_f64() * 1000.0,
        diff_elapsed.as_secs_f64() * 1000.0, publish_elapsed.as_secs_f64() * 1000.0), started.elapsed());
    Ok(paths)
}

pub fn stash_entry_files(
    repository_path: String,
    stash_index: usize,
) -> Result<Vec<String>, String> {
    validate_path(&repository_path)?;
    let repo = internal_repository(&repository_path)?;
    let mut target_oid = None;
    let mut repo_for_walk = internal_repository(&repository_path)?;
    repo_for_walk
        .stash_foreach(|index, _, oid| {
            if index == stash_index {
                target_oid = Some(*oid);
            }
            true
        })
        .map_err(|error| error.message().to_string())?;
    let stash_oid = target_oid.ok_or("That stash entry no longer exists")?;
    Ok(paths_in_stash(&repo, stash_oid)?.into_iter().collect())
}

#[cfg(test)]
#[path = "stash_tests.rs"]
mod tests;

#[path = "stash_commands.rs"]
pub mod commands;

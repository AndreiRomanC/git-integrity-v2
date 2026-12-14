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
    let current_branch = if repo.head_detached().unwrap_or(false) {
        String::new()
    } else {
        repo.head()
            .ok()
            .and_then(|h| h.shorthand().map(String::from))
            .unwrap_or_default()
    };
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
) -> Result<bool, String> {
    validate_path(&repository_path)?;
    let started = Instant::now();
    let handle = repo_write_lock(&repository_path);
    let _lock = handle.lock().unwrap();
    log_repo_write_lock_acquired(&repository_path, "apply_stash", started.elapsed());
    let mut repo = internal_repository(&repository_path)?;
    ensure_stash_operation_safe(&repo, "apply a stash")?;
    let oid = resolve_stash(&mut repo, stash_index, expected)?;
    if !internal_statuses(&repo, None)?.is_empty() {
        return Err("Cannot apply the complete stash because this repository already has uncommitted work. Commit or stash it first, or restore selected clean files. Nothing was changed.".into());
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
    apply_stash_checked(repository_path, stash_index, None, true).map(|_| ())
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
                    },
                );
            }
        }
    }
    Ok(files.into_values().collect())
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
    restore_stash_paths_checked(repository_path, stash_index, paths, None, None)
}
fn restore_stash_paths_checked(
    repository_path: String,
    stash_index: usize,
    paths: Vec<String>,
    expected: Option<&str>,
    source: Option<&str>,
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
        if dirty.iter().any(|(p, _, _)| {
            p == &path
                || p.starts_with(&(path.clone() + "/"))
                || path.starts_with(&(p.clone() + "/"))
        }) || repo
            .status_file(Path::new(&path))
            .is_ok_and(|s| !s.is_empty())
        {
            return Err(format!("Cannot restore because '{path}' already has uncommitted work; it will not be overwritten."));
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

#[derive(Clone)]
struct StashedPathsCacheEntry {
    // Stash commits are immutable. The ordered refs/stash walk therefore
    // forms a complete, cheap cache key: if these OIDs did not change, the
    // union of paths inside all stashes cannot have changed either.
    stash_oids: Vec<git2::Oid>,
    paths: Arc<HashSet<String>>,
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

// Explorer rows need one aggregate answer, not one Git walk per visible
// file. Enumerate refs/stash once, diff each immutable stash commit only when
// the stash OID list changes, and share the resulting path set across folder
// navigation. This also notices stashes created or dropped outside the app.
pub(super) fn all_stashed_paths(
    repository_path: &str,
    repo: &mut Repository,
    request: &str,
) -> Result<Arc<HashSet<String>>, String> {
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
    repo.stash_foreach(|_, _, oid| {
        stash_oids.push(*oid);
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
        .filter(|entry| entry.stash_oids == stash_oids)
        .cloned();
    if let Some(cached) = cached {
        let lookup_elapsed = lookup_started.elapsed();
        perf_log(&format!("stash_paths: {request} repo={repo_id} cache=hit stashes={count} paths={} key_ms={:.1} enumerate_ms={:.1} lookup_ms={:.1} diff_ms=0 result=ok",
            cached.paths.len(), key_elapsed.as_secs_f64() * 1000.0, enumerate_elapsed.as_secs_f64() * 1000.0, lookup_elapsed.as_secs_f64() * 1000.0), started.elapsed());
        return Ok(cached.paths);
    }
    let lookup_elapsed = lookup_started.elapsed();

    let diff_started = Instant::now();
    let mut paths = HashSet::new();
    for oid in &stash_oids {
        paths.extend(paths_in_stash(&repo, *oid).map_err(|error| {
            perf_log(&format!("stash_paths: {request} repo={repo_id} cache=miss stashes={count} phase=contents result=error"), diff_started.elapsed());
            error
        })?);
    }
    let diff_elapsed = diff_started.elapsed();
    let paths = Arc::new(paths);
    let publish_started = Instant::now();
    stashed_paths_cache().lock().unwrap().insert(
        repository_key,
        StashedPathsCacheEntry {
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

//! Explicit file selection only. Native Git owns index/worktree restore semantics.
use super::*;

fn restore_inner(
    repository_path: &str,
    expected_head: &str,
    paths: Vec<String>,
) -> Result<usize, String> {
    validate_path(repository_path)?;
    if paths.is_empty() || paths.len() > 10_000 {
        return Err("Select between 1 and 10000 files".into());
    }
    let lock = repo_write_lock(repository_path);
    let _guard = lock.lock().unwrap();
    let repo = internal_repository(repository_path)?;
    let head = repo
        .head()
        .and_then(|r| r.peel_to_commit())
        .map_err(|e| e.message().to_string())?;
    if head.id().to_string() != expected_head {
        return Err("HEAD changed. Refresh Working tree and review the selection again.".into());
    }
    let index = repo.index().map_err(|e| e.to_string())?;
    if repo.state() != git2::RepositoryState::Clean || index.has_conflicts() {
        return Err(
            "Finish or abort the current merge/rebase before restoring selected files.".into(),
        );
    }
    let tree = head.tree().map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    for path in paths {
        let relative = safe_relative_path(&path)?;
        if relative.as_os_str().is_empty() || relative.components().any(|c| matches!(c, Component::Normal(n) if n.to_string_lossy().eq_ignore_ascii_case(".git"))) { return Err("Select file paths outside Git metadata".into()); }
        if !seen.insert(relative.clone()) {
            continue;
        }
        let entry = tree.get_path(&relative).map_err(|_| {
            format!(
                "{path} has no version in HEAD. Use Delete for new files. Nothing was restored."
            )
        })?;
        if entry.kind() != Some(ObjectType::Blob) {
            return Err(format!("{path} is a folder/submodule. Open it and select individual files; nothing was restored."));
        }
        if index
            .get_path(&relative, 0)
            .is_some_and(|e| e.mode == 0o160000)
        {
            return Err(format!(
                "{path} is now a submodule. Use its dedicated restore action."
            ));
        }
        let mut parent = Path::new(repository_path).to_path_buf();
        let parts: Vec<_> = relative.components().collect();
        for component in parts.iter().take(parts.len().saturating_sub(1)) {
            parent.push(component.as_os_str());
            if fs::symlink_metadata(&parent).is_ok_and(|m| m.file_type().is_symlink())
                || parent.join(".git").exists()
            {
                return Err(format!(
                    "{path} crosses a symlink or nested repository. Open that repository first."
                ));
            }
        }
        let destination = Path::new(repository_path).join(&relative);
        if fs::symlink_metadata(&destination).is_ok_and(|m| m.is_dir()) {
            return Err(format!(
                "{path} is now a directory. Review it before restoring."
            ));
        }
        let literal = relative.to_string_lossy();
        let literal = if cfg!(windows) {
            literal.replace('\\', "/")
        } else {
            literal.into_owned()
        };
        files.push(format!(":(top,literal){literal}"));
    }
    let oid = head.id().to_string();
    if repo.path().join("index.lock").exists() {
        return Err("Git index is locked. No files were restored.".into());
    }
    drop(index);
    drop(tree);
    drop(head);
    drop(repo);
    let count = files.len();
    // Keep Windows command lines bounded, without creating any source copies or
    // pathspec files in the repository. Validate every selected path before writes.
    let mut start = 0;
    while start < files.len() {
        let current = internal_repository(repository_path)?;
        if current
            .head()
            .and_then(|r| r.peel_to_commit())
            .map(|c| c.id().to_string())
            .ok()
            .as_deref()
            != Some(&oid)
            || current.state() != git2::RepositoryState::Clean
        {
            return Err(format!("Repository changed during restore after {start} files. Stopped; review Working tree."));
        }
        drop(current);
        let mut end = start;
        let mut size = 0;
        while end < files.len() && (end == start || size + files[end].len() < 12_000) {
            size += files[end].len() + 4;
            end += 1;
        }
        let mut args = vec![
            "restore",
            "--source",
            &oid,
            "--staged",
            "--worktree",
            "--no-recurse-submodules",
            "--",
        ];
        args.extend(files[start..end].iter().map(String::as_str));
        let result = git(repository_path, &args);
        invalidate_git_metadata(repository_path);
        invalidate_submodule_sync(repository_path);
        if let Err(e) = result {
            return Err(format!("Restore stopped after {start} completed files. Inspect Working tree before retrying. {e}"));
        }
        start = end;
    }
    Ok(count)
}
#[tauri::command]
pub async fn restore_selected_from_head(
    repository_path: String,
    expected_head: String,
    paths: Vec<String>,
) -> Result<usize, String> {
    off_main_thread(move || restore_inner(&repository_path, &expected_head, paths)).await
}

#[cfg(test)]
#[path = "working_tree_selection_tests.rs"]
mod tests;

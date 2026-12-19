// Off-thread IPC adapters; immutable stash identity is required for mutations.

use super::*;
async fn worker<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("Stash worker failed: {e}"))?
}
#[tauri::command]
pub async fn stash_changes(repository_path: String) -> Result<(), String> {
    worker(move || super::stash_changes(repository_path)).await
}
#[tauri::command]
pub async fn stash_file(repository_path: String, relative_path: String) -> Result<(), String> {
    worker(move || super::stash_file(repository_path, relative_path)).await
}
#[tauri::command]
pub async fn list_stashes(repository_path: String) -> Result<StashScope, String> {
    worker(move || super::list_stashes(repository_path)).await
}
#[tauri::command]
pub async fn list_submodule_stashes(
    repository_path: String,
    relative_path: String,
) -> Result<StashScope, String> {
    worker(move || super::list_submodule_stashes(repository_path, relative_path)).await
}
#[tauri::command]
pub async fn stash_entry_files(
    repository_path: String,
    stash_index: usize,
    stash_id: Option<String>,
) -> Result<Vec<String>, String> {
    worker(move || {
        validate_path(&repository_path)?;
        let mut repo = internal_repository(&repository_path)?;
        let oid = resolve_stash(&mut repo, stash_index, stash_id.as_deref())?;
        Ok(paths_in_stash(&repo, oid)?.into_iter().collect())
    })
    .await
}
// Count collapsed entries only in the open dialog. Read stash trees, never working files.
#[tauri::command]
pub async fn stash_file_counts(
    repository_path: String,
    stash_ids: Vec<String>,
) -> Result<HashMap<String, usize>, String> {
    worker(move || {
        let mut repo = internal_repository(&repository_path)?;
        let wanted: HashSet<_> = stash_ids.into_iter().collect();
        let mut ids = HashSet::new();
        repo.stash_foreach(|_, _, id| {
            if wanted.contains(&id.to_string()) {
                ids.insert(*id);
            }
            true
        })
        .map_err(|e| e.message().to_string())?;
        Ok(ids
            .into_iter()
            .filter_map(|id| {
                paths_in_stash(&repo, id)
                    .ok()
                    .map(|paths| (id.to_string(), paths.len()))
            })
            .collect())
    })
    .await
}
#[tauri::command]
pub async fn stash_entry_details(
    repository_path: String,
    stash_index: usize,
    stash_id: String,
) -> Result<Vec<StashFile>, String> {
    worker(move || {
        validate_path(&repository_path)?;
        let mut repo = internal_repository(&repository_path)?;
        let oid = resolve_stash(&mut repo, stash_index, Some(&stash_id))?;
        reviewed_files(&repo, oid)
    })
    .await
}
#[tauri::command]
pub async fn restore_stash_paths(
    repository_path: String,
    target_id: String,
    stash_index: usize,
    stash_id: String,
    paths: Vec<String>,
    source: Option<String>,
) -> Result<(), String> {
    worker(move || {
        super::restore_stash_paths_checked(
            repository_path,
            stash_index,
            paths,
            Some(&stash_id),
            source.as_deref(),
            Some(&target_id),
        )
    })
    .await
}
#[tauri::command]
pub async fn drop_stash(
    repository_path: String,
    stash_index: usize,
    stash_id: String,
) -> Result<(), String> {
    worker(move || super::drop_stash_checked(repository_path, stash_index, Some(&stash_id))).await
}
#[tauri::command]
pub async fn apply_stash(
    repository_path: String,
    target_id: String,
    stash_index: usize,
    stash_id: String,
) -> Result<bool, String> {
    worker(move || {
        super::apply_stash_checked(
            repository_path,
            stash_index,
            Some(&stash_id),
            false,
            Some(&target_id),
        )
    })
    .await
}
#[tauri::command]
pub async fn pop_stash(
    repository_path: String,
    target_id: String,
    stash_index: usize,
    stash_id: String,
) -> Result<bool, String> {
    worker(move || {
        super::apply_stash_checked(
            repository_path,
            stash_index,
            Some(&stash_id),
            true,
            Some(&target_id),
        )
    })
    .await
}
#[tauri::command]
pub async fn abort_stash_conflict(repository_path: String) -> Result<(), String> {
    worker(move || super::abort_stash_conflict(repository_path)).await
}

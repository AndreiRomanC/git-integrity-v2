//! On-demand cleanup suggestions. Names are clues, never proof that a file is disposable.
use super::*;
use serde::Deserialize;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeleteTarget {
    pub path: String,
    pub fingerprint: String,
}
#[derive(Serialize)]
pub struct DeleteReport {
    pub removed: Vec<String>,
    pub failed: Vec<String>,
}
#[derive(Serialize)]
pub struct CleanupItem {
    pub path: String,
    pub name: String,
    pub reason: String,
    pub git_state: String,
    pub size: u64,
    pub fingerprint: String,
}
#[derive(Serialize)]
pub struct CleanupReport {
    pub root: String,
    pub items: Vec<CleanupItem>,
    pub checked: usize,
    pub skipped: usize,
    pub truncated: bool,
}

pub(super) fn fingerprint(meta: &fs::Metadata) -> String {
    format!(
        "{}:{}:{}:{}",
        meta.len(),
        meta.modified()
            .ok()
            .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
            .map(|v| v.as_nanos())
            .unwrap_or(0),
        meta.is_dir(),
        meta.file_type().is_symlink()
    )
}
pub(super) fn reason(path: &Path) -> &'static str {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    if name.ends_with('~')
        || [".bak", ".back", ".backup", ".bkp", ".old", ".orig", ".rej"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
    {
        return "Backup or recovery filename";
    }
    if [".bak", ".back", ".backup"].iter().any(|marker| {
        name.rsplit_once(marker).is_some_and(|(stem, suffix)| !stem.is_empty() && !suffix.is_empty()
            && suffix.chars().any(|c| c.is_ascii_digit())
            && suffix.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | '_' | '-')))
    }) { return "Numbered or dated backup filename"; }
    if name.starts_with(".#")
        || [".tmp", ".temp", ".swp", ".swo"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
    {
        return "Possible temporary/editor file";
    }
    if [
        ".o", ".obj", ".pyc", ".pyo", ".class", ".pdb", ".ilk", ".pch", ".gcda", ".gcno",
    ]
    .iter()
    .any(|suffix| name.ends_with(suffix))
    {
        return "Possible compiler output";
    }
    if name.ends_with(".log") {
        return "Log file — may still be needed";
    }
    if path.components().any(|part| matches!(part, Component::Normal(n) if ["__pycache__", ".cache", "target", "build", "dist", "node_modules"].contains(&n.to_string_lossy().to_lowercase().as_str()))) { return "Inside a common build/cache folder"; }
    ""
}

// Index lookup and ignore rules only. No status walk or network access on folder navigation.
pub(super) struct GitLabels {
    repo: Option<git2::Repository>,
    index: Option<git2::Index>,
    workdir: Option<PathBuf>,
    input_root: PathBuf,
    canonical_input_root: Option<PathBuf>,
    ignore_case: bool,
    folded_folders: std::cell::OnceCell<std::collections::HashSet<Vec<u8>>>,
}
impl GitLabels {
    pub(super) fn new(path: &Path) -> Self {
        let repo = git2::Repository::discover(path).ok();
        let index = repo.as_ref().and_then(|repo| repo.index().ok());
        // libgit2 may return C:/... while directory enumeration uses the
        // canonical \\?\ prefix (and TEMP can use an 8.3 alias). Resolve each
        // root once, never once per file, so strip_prefix compares one spelling.
        let workdir = repo.as_ref().and_then(|repo| repo.workdir()).and_then(|root| fs::canonicalize(root).ok());
        let canonical_input_root = fs::canonicalize(path).ok();
        let ignore_case = repo.as_ref().and_then(|repo| repo.config().ok()).and_then(|config| config.get_bool("core.ignorecase").ok()).unwrap_or(false);
        Self { repo, index, workdir, input_root: path.to_path_buf(), canonical_input_root, ignore_case, folded_folders: std::cell::OnceCell::new() }
    }
    pub(super) fn state(&self, path: &Path) -> String {
        if contains_git_metadata(path) {
            return "protected".into();
        }
        let Some(repo) = &self.repo else {
            return "not-repository".into();
        };
        let (Some(root), Some(index)) = (self.workdir.as_deref(), &self.index) else {
            return "unavailable".into();
        };
        let translated;
        let path = if path.starts_with(root) { path }
        else if let (Ok(suffix), Some(base)) = (path.strip_prefix(&self.input_root), self.canonical_input_root.as_ref()) {
            translated = base.join(suffix);
            &translated
        } else { return "unavailable".into(); };
        let Ok(relative) = path.strip_prefix(root) else {
            return "unavailable".into();
        };
        if relative.as_os_str().is_empty() {
            return "repository".into();
        }
        // The Git index always stores "/"-separated paths. Rebuild from a
        // normalized string so every lookup below compares like with like,
        // not just the prefix search that already normalized separately.
        let normalized = relative.to_string_lossy().replace('\\', "/");
        let relative = Path::new(&normalized);
        if let Some(entry) = index.get_path(relative, 0) {
            return if entry.mode == 0o160000 {
                "submodule"
            } else {
                "tracked"
            }
            .into();
        }
        if (1..=3).any(|stage| index.get_path(relative, stage).is_some()) {
            return "conflict".into();
        }
        // Native prefix lookup is fast, but libgit2's final prefix check is
        // case-sensitive even when get_path honors core.ignorecase. Build a
        // folder-only fallback once per index, never scan N entries per folder.
        let prefix = format!("{normalized}/");
        match index.find_prefix(prefix.as_str()) {
            Ok(_) => return "tracked".into(),
            Err(error) if error.code() == git2::ErrorCode::NotFound => {},
            Err(_) => return "unavailable".into(),
        }
        if self.ignore_case {
            let folders = self.folded_folders.get_or_init(|| {
                let mut folders = std::collections::HashSet::new();
                for entry in index.iter() {
                    let folded = entry.path.to_ascii_lowercase();
                    for (offset, _) in folded.iter().enumerate().rev().filter(|(_, byte)| **byte == b'/') {
                        if !folders.insert(folded[..offset].to_vec()) { break; }
                    }
                }
                folders
            });
            if folders.contains(&normalized.as_bytes().to_ascii_lowercase()) { return "tracked".into(); }
        }
        if relative
            .parent()
            .into_iter()
            .flat_map(Path::ancestors)
            .filter(|p| !p.as_os_str().is_empty())
            .any(|p| {
                index
                    .get_path(p, 0)
                    .is_some_and(|entry| entry.mode == 0o160000)
            })
        {
            return "unavailable".into();
        }
        match repo.is_path_ignored(relative) {
            Ok(true) => "ignored",
            Ok(false) => "untracked",
            Err(_) => "unavailable",
        }
        .into()
    }
    pub(super) fn directory_state(&self, path: &Path) -> String {
        let state = self.state(path);
        if ["tracked", "submodule", "protected", "conflict"].contains(&state.as_str()) { return state; }
        if path.join(".git").exists() {
            return if git2::Repository::open(path).is_ok() { "repository" } else { "unavailable" }.into();
        }
        if path.join("HEAD").is_file() && path.join("objects").is_dir() && git2::Repository::open_bare(path).is_ok() {
            return "repository".into();
        }
        if state == "untracked" { "untracked-folder".into() } else { state }
    }
}

#[cfg(test)]
fn scan(root: &str, max_entries: usize) -> Result<CleanupReport, String> {
    scan_with_repositories(root, max_entries, false)
}

fn scan_with_repositories(root: &str, max_entries: usize, include_repositories: bool) -> Result<CleanupReport, String> {
    let root = existing_directory(root)?;
    if contains_git_metadata(&root) {
        return Err("Git metadata is excluded from cleanup scans".into());
    }
    let started = Instant::now();
    let labels = GitLabels::new(&root);
    if labels.repo.as_ref().is_some_and(|repo| repo.is_bare()) {
        return Err("Git metadata is excluded from cleanup scans".into());
    }
    let mut report = CleanupReport {
        root: root.to_string_lossy().into(),
        items: vec![],
        checked: 0,
        skipped: 0,
        truncated: false,
    };
    let mut owners = vec![labels];
    let mut pending = vec![(root.clone(), 0, 0)];
    'scan: while let Some((folder, depth, owner)) = pending.pop() {
        let entries = match fs::read_dir(&folder) {
            Ok(v) => v,
            Err(_) => {
                report.skipped += 1;
                continue;
            }
        };
        for item in entries {
            if report.checked >= max_entries
                || report.items.len() >= 10_000
                || started.elapsed() > Duration::from_secs(20)
            {
                report.truncated = true;
                break 'scan;
            }
            let Ok(item) = item else {
                report.skipped += 1;
                continue;
            };
            let path = item.path();
            report.checked += 1;
            if contains_git_metadata(&path) {
                report.skipped += 1;
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                report.skipped += 1;
                continue;
            };
            if meta.file_type().is_symlink() {
                report.skipped += 1;
                continue;
            }
            if meta.is_dir() {
                if (!include_repositories && path.join(".git").exists())
                    || (path.join("HEAD").is_file()
                        && path.join("objects").is_dir()
                        && git2::Repository::open_bare(&path).is_ok())
                    || depth >= 40
                {
                    if depth >= 40 { report.truncated = true; }
                    report.skipped += 1;
                    continue;
                }
                let child_owner = if path.join(".git").exists() {
                    owners.push(GitLabels::new(&path)); owners.len() - 1
                } else { owner };
                pending.push((path, depth + 1, child_owner));
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            // Match the same location hints used in the folder panes, including a scan started inside build/cache.
            let why = reason(&path);
            if !why.is_empty() {
                report.items.push(CleanupItem {
                    name: item.file_name().to_string_lossy().into(),
                    git_state: owners[owner].state(&path),
                    path: path.to_string_lossy().into(),
                    reason: why.into(),
                    size: meta.len(),
                    fingerprint: fingerprint(&meta),
                });
            }
        }
    }
    report.items.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(report)
}

// Never let a selected ordinary folder erase a nested repository or metadata.
// This review is bounded and only runs on explicit deletion, never navigation.
fn check_folder_contents(root: &Path) -> Result<u64, String> {
    let mut digest = std::collections::hash_map::DefaultHasher::new();
    let mut pending = vec![root.to_path_buf()];
    let mut visited = 0;
    let started = Instant::now();
    while let Some(folder) = pending.pop() {
        let mut entries = fs::read_dir(&folder)
            .map_err(|e| format!("Cannot review {}: {e}", folder.display()))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        entries.sort_by_key(|e| e.file_name());
        if folder.join("HEAD").is_file()
            && folder.join("objects").is_dir()
            && git2::Repository::open_bare(&folder).is_ok()
        {
            return Err("A bare Git repository is protected".into());
        }
        for entry in entries {
            visited += 1;
            if visited > 100_000 || started.elapsed() > Duration::from_secs(10) {
                return Err("Folder is too large to safely review. Select smaller folders or individual files.".into());
            }
            if entry
                .file_name()
                .to_string_lossy()
                .eq_ignore_ascii_case(".git")
            {
                return Err(format!(
                    "Folder contains protected Git metadata: {}",
                    entry.path().display()
                ));
            }
            let meta = fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
            digest.write(entry.path().to_string_lossy().as_bytes());
            digest.write(fingerprint(&meta).as_bytes());
            if meta.is_dir() && !meta.file_type().is_symlink() {
                pending.push(entry.path());
            }
        }
    }
    Ok(digest.finish())
}
fn inspect_targets(paths: Vec<String>) -> Result<Vec<DeleteTarget>, String> {
    if paths.is_empty() || paths.len() > 10_000 {
        return Err("Select between 1 and 10000 items".into());
    }
    let mut targets = Vec::new();
    let mut resolved = Vec::new();
    for path in paths {
        let target = validate_trash_target(&path)?;
        let parent = target
            .parent()
            .ok_or("A filesystem root is protected")?
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if contains_git_metadata(&parent)
            || git2::Repository::discover(&parent).is_ok_and(|repo| repo.is_bare())
        {
            return Err("Git metadata is protected".into());
        }
        let safe = parent.join(target.file_name().ok_or("Select an item")?);
        let meta = fs::symlink_metadata(&safe).map_err(|e| e.to_string())?;
        let contents = if meta.is_dir() {
            format!(":{}", check_folder_contents(&safe)?)
        } else {
            String::new()
        };
        if resolved
            .iter()
            .any(|p: &PathBuf| safe.starts_with(p) || p.starts_with(&safe))
        {
            return Err(
                "Select each item only once, without both a folder and its contents".into(),
            );
        }
        targets.push(DeleteTarget {
            path: safe.to_string_lossy().into(),
            fingerprint: format!("{}{contents}", fingerprint(&meta)),
        });
        resolved.push(safe);
    }
    Ok(targets)
}
fn delete_with(
    targets: Vec<DeleteTarget>,
    mut remove: impl FnMut(&Path) -> Result<(), String>,
) -> Result<DeleteReport, String> {
    let checked = inspect_targets(targets.iter().map(|t| t.path.clone()).collect())?;
    if checked
        .iter()
        .zip(&targets)
        .any(|(a, b)| a.fingerprint != b.fingerprint || a.path != b.path)
    {
        return Err("An item changed after selection. Refresh and review the selection again; nothing was deleted.".into());
    }
    let mut report = DeleteReport {
        removed: vec![],
        failed: vec![],
    };
    for target in targets {
        // Recheck each item after earlier deletions too; report partial completion explicitly.
        let result = inspect_targets(vec![target.path.clone()]).and_then(|now| {
            if now[0].fingerprint != target.fingerprint {
                return Err("Item changed after selection".into());
            }
            remove(Path::new(&target.path))
        });
        match result {
            Ok(()) => report.removed.push(target.path),
            Err(e) => {
                report.failed.push(format!("{}: {e}", target.path));
                break;
            }
        }
    }
    Ok(report)
}
#[tauri::command]
pub async fn scan_local_cleanup(path: String, include_repositories: Option<bool>) -> Result<CleanupReport, String> {
    off_main_thread(move || scan_with_repositories(&path, 100_000, include_repositories.unwrap_or(false))).await
}
#[tauri::command]
pub async fn preview_local_deletion(paths: Vec<String>) -> Result<Vec<DeleteTarget>, String> {
    off_main_thread(move || inspect_targets(paths)).await
}
#[tauri::command]
pub async fn trash_local_items(targets: Vec<DeleteTarget>) -> Result<DeleteReport, String> {
    off_main_thread(move || delete_with(targets, |p| trash::delete(p).map_err(|e| e.to_string())))
        .await
}

#[cfg(test)]
#[path = "review_tests.rs"]
mod tests;

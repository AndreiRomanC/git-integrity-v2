//! Recent repositories are folder selections (possibly subfolders or bare
//! repositories). Probing .git or opening a repository here would be misleading.
use std::{fs, io::ErrorKind, path::Path};

pub(super) fn check_folder(path: &Path) -> Result<(), &'static str> {
    match fs::metadata(path) {
        Ok(info) if info.is_dir() => Ok(()),
        Ok(_) => Err("The selected path is not a folder"),
        Err(e) if e.kind() == ErrorKind::NotFound => Err("The selected folder does not exist"),
        Err(e) if e.kind() == ErrorKind::PermissionDenied => {
            Err("Access denied to the selected folder")
        }
        Err(_) => Err("The selected folder is unavailable"),
    }
}

// Don't reach out to UNC shares, device paths or relative paths on startup.
// A manual open always performs its own authoritative check.
fn probe(path: &str) -> Option<&'static str> {
    let dir = Path::new(path);
    if !dir.is_absolute() || path.starts_with("//") || path.starts_with(r"\\") {
        return None;
    }
    check_folder(dir).err()
}

#[tauri::command]
pub async fn check_recent_folders(paths: Vec<String>) -> Result<Vec<Option<&'static str>>, String> {
    super::off_main_thread(move || Ok(paths.iter().take(10).map(|p| probe(p)).collect())).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_folders_only_check_directory_metadata_without_git() {
        let root = std::env::temp_dir().join(format!(
            "gdd-recent-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let file = root.join("file");
        fs::write(&file, "preserve").unwrap();
        let missing = root.join("missing");
        let paths = [&root, &missing, &file, &root].map(|p| p.to_string_lossy().to_string());
        let issues = tauri::async_runtime::block_on(check_recent_folders(paths.into())).unwrap();
        assert_eq!(
            issues,
            [
                None,
                Some("The selected folder does not exist"),
                Some("The selected path is not a folder"),
                None
            ]
        );
        assert!(!missing.exists());
        assert_eq!(fs::read_to_string(&file).unwrap(), "preserve");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_file(file).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn recent_folders_skip_shares_and_limit_the_batch() {
        for path in [
            "",
            "relative/path",
            "//host/share",
            r"\\host\share",
            r"\\?\UNC\host\share",
        ] {
            assert_eq!(probe(path), None);
        }
        let items =
            tauri::async_runtime::block_on(check_recent_folders(vec![String::new(); 11])).unwrap();
        assert_eq!(items, vec![None; 10]);
    }
}

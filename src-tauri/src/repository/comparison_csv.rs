//! Save a report supplied by the current filtered List. No Git queries or writes.
use super::*;

fn save_report(path: &Path, csv: &str) -> Result<(), String> {
    if !path.extension().is_some_and(|ext| ext.to_string_lossy().eq_ignore_ascii_case("csv")) {
        return Err("Choose a filename ending in .csv.".into());
    }
    let parent = path.parent().ok_or("Choose a report destination.")?.canonicalize().map_err(|e| e.to_string())?;
    if parent.components().any(|p| p.as_os_str().to_string_lossy().eq_ignore_ascii_case(".git")) {
        return Err("Choose a destination outside Git metadata.".into());
    }
    let destination = parent.join(path.file_name().ok_or("A report filename is required.")?);
    match fs::symlink_metadata(&destination) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => return Err("Choose a regular CSV file, not a link or directory.".into()),
        #[cfg(windows)]
        Ok(metadata) if {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        } => return Err("Choose a regular CSV file, not a linked location.".into()),
        Ok(_) => (),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.to_string()),
    }
    fs::write(&destination, csv.as_bytes()).map_err(|e| format!("Could not save the CSV report: {e}"))
}

#[tauri::command]
pub async fn export_comparison_csv(csv: String) -> Result<Option<String>, String> {
    if !csv.starts_with("\u{feff}sep=,\r\n") { return Err("Invalid comparison CSV report.".into()); }
    // Existing native dialog dependency; the user explicitly chooses the file
    // and the native Save dialog confirms replacement of an existing report.
    let file = rfd::AsyncFileDialog::new().set_title("Export filtered comparison to CSV")
        .add_filter("CSV report", &["csv"]).set_file_name("GitDrillDown-comparison.csv")
        .save_file().await;
    let Some(file) = file else { return Ok(None); };
    let path = file.path().to_path_buf();
    off_main_thread(move || {
        save_report(&path, &csv)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Folder(PathBuf);
    impl Folder { fn new() -> Self {
        let path = std::env::temp_dir().join(format!("gdd-csv-{}-{}",std::process::id(),std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&path).unwrap(); Self(path)
    }}
    impl Drop for Folder { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
    #[test]
    fn writes_exact_utf8_bom_csv_bytes_and_only_the_chosen_file() {
        let dir=Folder::new(); let path=dir.0.join("report.csv");
        let csv="\u{feff}sep=,\r\n\"Path\",\"Author\"\r\n\"folder/șir.c\",\"Andrei\"\r\n";
        save_report(&path,csv).unwrap(); assert_eq!(fs::read(&path).unwrap(),csv.as_bytes());
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(),1);
        save_report(&path,"replacement after native confirmation").unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(),"replacement after native confirmation");
    }
    #[test]
    fn refuses_metadata_wrong_extensions_and_missing_destinations() {
        let dir=Folder::new(); fs::create_dir(dir.0.join(".git")).unwrap();
        assert!(save_report(&dir.0.join(".git/report.csv"),"x").is_err());
        assert!(save_report(&dir.0.join("tracked.c"),"x").is_err());
        assert!(save_report(&dir.0.join("missing/report.csv"),"x").is_err());
        assert!(!dir.0.join("tracked.c").exists());
    }
    #[cfg(unix)]
    #[test]
    fn does_not_follow_a_destination_symlink() {
        let dir=Folder::new(); let original=dir.0.join("source.txt");fs::write(&original,"keep").unwrap();
        let link=dir.0.join("report.csv");std::os::unix::fs::symlink(&original,&link).unwrap();
        assert!(save_report(&link,"overwrite").is_err());assert_eq!(fs::read_to_string(original).unwrap(),"keep");
    }
}

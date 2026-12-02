//! Temporary comparison tracing. Loaded frontend facts only; no Git requests.
use super::*;

pub(super) fn path() -> PathBuf {
    perf_log_path().with_file_name("git-drilldown-compare.log")
}

static WRITER: OnceLock<Mutex<perf_logging::RotatingLog>> = OnceLock::new();

fn validated_records(records: Vec<String>) -> Result<Vec<String>, String> {
    if records.len() > 64 || records.iter().map(String::len).sum::<usize>() > 512 * 1024 {
        return Err("Comparison diagnostic batch exceeds its limit".into());
    }
    records.into_iter().map(|record| {
        if record.len() > 60 * 1024 { return Err("Comparison diagnostic record exceeds its limit".into()); }
        let value: serde_json::Value = serde_json::from_str(&record).map_err(|_| "Invalid comparison diagnostic JSON")?;
        if !value.is_object() || value["schema"] != 1 || !matches!(value["event"].as_str(), Some("view" | "item" | "end")) {
            return Err("Invalid comparison diagnostic event".into());
        }
        // Re-serialize so newline-containing paths cannot forge log records.
        serde_json::to_string(&value).map_err(|_| "Invalid comparison diagnostic record".into())
    }).collect()
}

#[tauri::command]
pub async fn comparison_diagnostic_log(records: Vec<String>) -> Result<(), String> {
    off_main_thread(move || {
        let records = validated_records(records)?;
        let writer = WRITER.get_or_init(|| {
            let location = path();
            perf_log("comparison_diagnostics: enabled temporary=true file=git-drilldown-compare.log max_bytes=10485760 previous_retained=true", Duration::ZERO);
            Mutex::new(perf_logging::RotatingLog::new(location))
        });
        let mut writer = writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        for record in records {
            writer.append(&record, Duration::ZERO).map_err(|_| "Comparison diagnostic log could not be written")?;
        }
        Ok(())
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn comparison_log_is_separate_and_batches_are_single_line_json() {
        assert_eq!(path().file_name().unwrap(), "git-drilldown-compare.log");
        assert_eq!(path().parent(), perf_log_path().parent());
        let value = serde_json::json!({"schema":1,"event":"item","item":"folder/line\nbreak.txt"});
        let records = validated_records(vec![serde_json::to_string_pretty(&value).unwrap()]).unwrap();
        assert_eq!(records.len(), 1); assert!(!records[0].contains('\n'));
        assert_eq!(serde_json::from_str::<serde_json::Value>(&records[0]).unwrap(), value);
    }
    #[test]
    fn comparison_diagnostics_reject_oversized_or_invalid_batches_before_writing() {
        let record = r#"{"schema":1,"event":"end"}"#.to_owned();
        assert!(validated_records(vec![record.clone();64]).is_ok());
        assert!(validated_records(vec![record;65]).is_err());
        assert!(validated_records(vec!["a".repeat(60*1024+1)]).is_err());
        assert!(validated_records(vec!["{}".into()]).is_err());
        assert!(validated_records(vec!["[]".into()]).is_err());
        assert!(validated_records(vec!["invalid".into()]).is_err());
    }
}

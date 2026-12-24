//! Manual, read-only status measurements. A request performs exactly one query.
//! The dialog schedules the next one only if it is still open and on the same target.
//! Neither partial nor full samples enter the application's status or metadata caches.
use super::*;
use std::hash::{DefaultHasher, Hash, Hasher};

#[derive(serde::Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Probe {
    Libgit2,
    Git,
    NoSubmodules,
    NoUntracked,
}

impl Probe {
    fn name(self) -> &'static str {
        match self {
            Self::Libgit2 => "libgit2_full",
            Self::Git => "git_full",
            Self::NoSubmodules => "libgit2_no_submodules",
            Self::NoUntracked => "libgit2_no_untracked",
        }
    }
}

#[derive(Default, Debug, Serialize)]
pub struct Sample {
    result: &'static str,
    logged: bool,
    query_ms: f64,
    changes: usize,
    staged: usize,
    untracked: usize,
    // Equality hints for the two full queries, never logged or used to validate an operation.
    signature: String,
    snapshot: String,
}

fn hash(value: impl Hash) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

// Compare raw path bytes, including spaces, newlines and non-UTF-8 paths, and
// both sides of XY. Normalize all unresolved conflicts to a single state as
// libgit2's status flags don't specify the individual conflict stages.
fn add(sample: &mut Sample, keys: &mut Vec<u64>, path: &[u8], xy: [u8; 2]) {
    sample.changes += 1;
    sample.staged += usize::from(!matches!(xy[0], b' ' | b'?' | b'U'));
    sample.untracked += usize::from(xy == *b"??");
    keys.push(hash((path, xy)));
}

fn xy(status: Status) -> [u8; 2] {
    if status.contains(Status::CONFLICTED) {
        return *b"UU";
    }
    if status.contains(Status::WT_NEW) {
        return *b"??";
    }
    let mut code = [b' '; 2];
    for (flag, letter) in [
        (Status::INDEX_NEW, b'A'),
        (Status::INDEX_MODIFIED, b'M'),
        (Status::INDEX_DELETED, b'D'),
        (Status::INDEX_TYPECHANGE, b'T'),
    ] {
        if status.contains(flag) {
            code[0] = letter;
        }
    }
    for (flag, letter) in [
        (Status::WT_MODIFIED, b'M'),
        (Status::WT_DELETED, b'D'),
        (Status::WT_TYPECHANGE, b'T'),
        (Status::WT_UNREADABLE, b'X'),
    ] {
        if status.contains(flag) {
            code[1] = letter;
        }
    }
    code
}

fn read_porcelain(
    raw: &[u8],
    sample: &mut Sample,
    keys: &mut Vec<u64>,
) -> Result<(), &'static str> {
    if raw.is_empty() {
        return Ok(());
    }
    let rows = raw.strip_suffix(&[0]).ok_or("git_format")?;
    for row in rows.split(|b| *b == 0) {
        if row.len() < 4 || row[2] != b' ' {
            return Err("git_format");
        }
        let code = match &row[..2] {
            b"DD" | b"AU" | b"UD" | b"UA" | b"DU" | b"AA" | b"UU" => *b"UU",
            b"??" => *b"??",
            [x, y] if b" MADT".contains(x) && b" MADT".contains(y) => [*x, *y],
            _ => return Err("git_format"),
        };
        add(sample, keys, &row[3..], code);
    }
    Ok(())
}

fn git_status_command(path: &str) -> Command {
    let mut cmd = Command::new("git");
    configure_git_command(&mut cmd);
    // Keep this subprocess local and scoped to the validated checkout. No shell,
    // interactive prompts, fsmonitor hook, implicit lazy fetch or optional index refresh.
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ] {
        cmd.env_remove(key);
    }
    cmd.env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .args([
            "--no-optional-locks",
            "-C",
            path,
            "--git-dir=.git",
            "--work-tree=.",
            "-c",
            "core.fsmonitor=false",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--no-renames",
        ]);
    cmd
}

fn measure(
    repo: &Repository,
    path: &str,
    probe: Probe,
    sample: &mut Sample,
) -> Result<(), &'static str> {
    let mut keys = Vec::new();
    if probe == Probe::Git {
        // Use the standard bounded runner, without copying paths or stderr into command history.
        let cmd = git_status_command(path);
        let start = Instant::now();
        let result = run_with_timeout_labeled(
            cmd,
            Duration::from_secs(180),
            "Git status diagnostic",
            "3 minutes",
        );
        sample.query_ms = start.elapsed().as_secs_f64() * 1000.0;
        let output = result.map_err(|e| {
            if e.contains("timed out") {
                "git_timeout"
            } else {
                "git_unavailable"
            }
        })?;
        if !output.status.success() {
            return Err("git_failed");
        }
        read_porcelain(&output.stdout, sample, &mut keys)?;
        if !output.stderr.is_empty() {
            return Err("git_warning");
        }
    } else {
        let mut options = worktree_status_options();
        if probe == Probe::NoSubmodules {
            options.exclude_submodules(true);
        }
        if probe == Probe::NoUntracked {
            options
                .include_untracked(false)
                .recurse_untracked_dirs(false);
        }
        let start = Instant::now();
        let result = repo.statuses(Some(&mut options));
        sample.query_ms = start.elapsed().as_secs_f64() * 1000.0;
        let statuses = result.map_err(|_| "libgit2_failed")?;
        for entry in statuses.iter() {
            add(sample, &mut keys, entry.path_bytes(), xy(entry.status()));
        }
    }
    keys.sort_unstable();
    sample.signature = format!("{:016x}", hash(keys));
    Ok(())
}

// Best-effort invalidation only: a concurrent file edit need not change HEAD or the index.
pub(super) fn snapshot(repo: &Repository, path: &str) -> Result<String, &'static str> {
    if repo
        .path()
        .join("index.lock")
        .try_exists()
        .map_err(|_| "unavailable")?
    {
        return Err("busy");
    }
    let head = match repo.head() {
        Ok(head) => head.target(),
        Err(e) if e.code() == git2::ErrorCode::UnbornBranch => None,
        Err(_) => return Err("unavailable"),
    };
    let index = match fs::metadata(repo.path().join("index")) {
        Ok(info) => Some((info.len(), info.modified().map_err(|_| "unavailable")?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err("unavailable"),
    };
    Ok(format!(
        "{:016x}",
        hash((repo.path(), head, index, status_cache_epoch(path)))
    ))
}

fn run(path: &str, probe: Probe, sample: &mut Sample) -> Result<(), &'static str> {
    // Refuse concurrent benchmarks. Check the normal gates briefly, never
    // hold either across the benchmark or delay navigation/writes behind it.
    static DIAGNOSTIC: Mutex<()> = Mutex::new(());
    let _diagnostic = DIAGNOSTIC.try_lock().map_err(|_| "busy")?;
    validate_path(path).map_err(|_| "unavailable")?;
    let repo = internal_submodule_repository(Path::new(path)).map_err(|_| "invalid_root")?;
    drop(repo_write_lock(path).try_lock().map_err(|_| "busy")?);
    drop(status_scan_lock(path).try_lock().map_err(|_| "busy")?);
    sample.snapshot = snapshot(&repo, path)?;
    measure(&repo, path, probe, sample)?;
    if snapshot(&repo, path)? != sample.snapshot {
        return Err("changed");
    }
    Ok(())
}

fn record(path: &str, probe: Probe, run_id: u64, step: u8, pre_open: bool) -> Sample {
    let tag = format!(
        "status_diagnostic: run={run_id} repo={} pre_open={pre_open} step={step} probe={}",
        anonymized_repository_id(path),
        probe.name()
    );
    let _ = write_perf_log(&format!("{tag} phase=start"), Duration::ZERO);
    let mut sample = Sample::default();
    let start = Instant::now();
    sample.result = run(path, probe, &mut sample).err().unwrap_or("ok");
    let elapsed = start.elapsed();
    sample.logged = write_perf_log(
        &format!(
            "{tag} phase=finish result={} query_ms={:.1} changes={} staged={} untracked={}",
            sample.result, sample.query_ms, sample.changes, sample.staged, sample.untracked
        ),
        elapsed,
    )
    .is_ok();
    sample
}

#[tauri::command]
pub async fn diagnose_repository_performance(
    repository_path: String,
    probe: Probe,
    run_id: u64,
    step: u8,
    pre_open: bool,
) -> Result<Sample, String> {
    if !(1..=4).contains(&step) || !Path::new(&repository_path).is_absolute() {
        return Err("Invalid diagnostic request.".into());
    }
    off_main_thread(move || Ok(record(&repository_path, probe, run_id, step, pre_open))).await
}

#[cfg(test)]
mod tests;

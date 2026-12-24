use super::*;
use std::time::SystemTime;

// Tests that actually take the process-wide benchmark guard must not race one another.
static FIXTURES: Mutex<()> = Mutex::new(());

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "gdd private status {}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn git(at: &Path, args: &[&str]) {
    let output = Command::new("git")
        .current_dir(at)
        .args([
            "-c",
            "protocol.file.allow=always",
            "-c",
            "user.name=Diagnostic",
            "-c",
            "user.email=example@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
fn init(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    git(dir, &["init", "-b", "main"]);
    fs::write(dir.join(".gitignore"), "*.ignored\n").unwrap();
    fs::write(dir.join("private.txt"), "base\n").unwrap();
    fs::write(dir.join("deleted"), "base\n").unwrap();
    git(dir, &["add", "."]);
    git(dir, &["commit", "-m", "base"]);
}

fn contents(dir: &Path) -> Vec<(PathBuf, Vec<u8>, SystemTime)> {
    let mut files = vec![];
    for ent in fs::read_dir(dir).unwrap() {
        let path = ent.unwrap().path();
        if path.is_dir() {
            files.extend(contents(&path));
        } else {
            files.push((
                path.clone(),
                fs::read(&path).unwrap(),
                fs::metadata(path).unwrap().modified().unwrap(),
            ));
        }
    }
    files.sort();
    files
}

#[test]
fn dirty_submodule_and_parent_preserve_index_files_refs_and_cached_status() {
    let _guard = FIXTURES.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new();
    let path = f.0.join("super");
    let child = path.join("inner");
    let source = f.0.join("origin");
    init(&path);
    init(&source);
    git(
        &path,
        &["submodule", "add", source.to_str().unwrap(), "inner"],
    );
    git(&path, &["commit", "-am", "module"]);
    for folder in [&path, &child] {
        fs::write(folder.join("private.txt"), "stage\n").unwrap();
        git(folder, &["add", "private.txt"]);
        fs::write(folder.join("private.txt"), "my local work\n").unwrap();
        fs::create_dir(folder.join("new folder")).unwrap();
        fs::write(folder.join("new folder/α local"), "untouched").unwrap();
        fs::write(folder.join("new folder/local 2"), "unchanged").unwrap();
        fs::write(folder.join("new folder/build.ignored"), "ignored").unwrap();
    }
    fs::remove_file(path.join("deleted")).unwrap();
    let root = path.to_str().unwrap();
    let saved = contents(&path);
    let epoch = status_cache_epoch(root);
    let key = repo_lock_key(root);
    let sentinel = (
        Instant::now(),
        vec![("keep".to_owned(), "D".to_owned(), false)],
    );
    full_status_cache()
        .lock()
        .unwrap()
        .insert(key.clone(), sentinel.clone());
    let (samples, log) = perf_logging::capture_for_test(|| {
        [
            Probe::Git,
            Probe::Libgit2,
            Probe::NoSubmodules,
            Probe::NoUntracked,
        ]
        .into_iter()
        .enumerate()
        .map(|(i, probe)| record(root, probe, 42, (i + 1) as u8, true))
        .collect::<Vec<_>>()
    });
    eprintln!("{log:#?}");
    assert!(samples
        .iter()
        .all(|s| s.result == "ok" && s.logged && s.snapshot == samples[0].snapshot));
    assert_eq!(samples[0].signature, samples[1].signature);
    assert_eq!(
        samples
            .iter()
            .map(|s| (s.changes, s.staged, s.untracked))
            .collect::<Vec<_>>(),
        [(5, 1, 2), (5, 1, 2), (4, 1, 2), (3, 1, 0)]
    );
    assert_eq!(contents(&path), saved);
    assert_eq!(status_cache_epoch(root), epoch);
    let after = full_status_cache().lock().unwrap().remove(&key);
    assert_eq!(after, Some(sentinel));
    assert_eq!(log.len(), 8);
    assert!(log
        .iter()
        .all(|s| s.starts_with("status_diagnostic: run=42 repo=repo-")
            && s.contains("pre_open=true")
            && !s.contains("private")
            && !s.contains("inner")
            && !s.contains("new folder")
            && !s.contains(root)));
    assert_eq!(log.iter().filter(|s| s.contains("query_ms=")).count(), 4);
    // A standalone check must target the submodule's own gitfile, never the parent.
    let own = child.to_str().unwrap();
    let a = record(own, Probe::Git, 43, 1, false);
    let b = record(own, Probe::Libgit2, 43, 2, false);
    assert_eq!((a.changes, a.untracked, a.staged), (3, 2, 1));
    assert_eq!(a.signature, b.signature);
    assert_eq!(contents(&path), saved);
}

#[test]
fn refuses_parent_discovery_foreign_locks_and_concurrent_operations() {
    let _guard = FIXTURES.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new();
    init(&f.0);
    let root = f.0.to_str().unwrap();
    let sub = f.0.join("uninitialized");
    fs::create_dir(&sub).unwrap();
    let step = |path| record(path, Probe::Git, 97, 1, false);
    assert_eq!(step(sub.to_str().unwrap()).result, "invalid_root");
    for gate in [repo_write_lock(root), status_scan_lock(root)] {
        let _held = gate.lock().unwrap();
        assert_eq!(step(root).result, "busy");
    }
    fs::write(f.0.join(".git/index.lock"), "leave").unwrap();
    let before = contents(&f.0);
    assert_eq!(step(root).result, "busy");
    assert_eq!(contents(&f.0), before);
}

#[test]
fn unborn_checkout_and_new_gitlink_revision_are_preserved() {
    let _guard = FIXTURES.lock().unwrap_or_else(|e| e.into_inner());
    let f = Fixture::new();
    let root = f.0.join("target");
    fs::create_dir(&root).unwrap();
    git(&root, &["init", "-b", "main"]);
    let path = root.to_str().unwrap();
    let before = contents(&root);
    for mode in [Probe::Libgit2, Probe::Git] {
        let s = record(path, mode, 11, 1, false);
        assert_eq!((s.result, s.changes), ("ok", 0));
    }
    assert_eq!(contents(&root), before);
    let source = f.0.join("origin");
    init(&source);
    git(
        &root,
        &["submodule", "add", source.to_str().unwrap(), "inner"],
    );
    git(&root, &["commit", "-m", "added child"]);
    let inner = root.join("inner");
    git(&inner, &["commit", "--allow-empty", "-m", "not published"]);
    let before = contents(&root);
    let a = record(path, Probe::Libgit2, 12, 1, false);
    let b = record(path, Probe::Git, 12, 2, false);
    assert_eq!(a.changes, 1);
    assert_eq!(a.signature, b.signature);
    assert_eq!(contents(&root), before);
}

#[test]
fn porcelain_handles_raw_paths_and_conflicts_but_rejects_truncation_and_renames() {
    let mut sample = Sample::default();
    let mut keys = vec![];
    read_porcelain(
        b"MM tab\tline\nname\xff\0UU conflict\0??  new\0",
        &mut sample,
        &mut keys,
    )
    .unwrap();
    assert_eq!(
        keys,
        [
            hash((
                &b"tab\tline\nname\xff"[..],
                xy(Status::INDEX_MODIFIED | Status::WT_MODIFIED)
            )),
            hash((&b"conflict"[..], xy(Status::CONFLICTED))),
            hash((&b" new"[..], xy(Status::WT_NEW)))
        ]
    );
    assert_eq!((sample.changes, sample.staged, sample.untracked), (3, 1, 1));
    for raw in [&b"?? missing"[..], b"R  new\0old\0", b"M\0", b"?? \0"] {
        assert_eq!(
            read_porcelain(raw, &mut sample, &mut keys),
            Err("git_format")
        );
    }
}

#[test]
fn git_is_local_and_noninteractive_and_probe_names_are_closed() {
    let cmd = git_status_command("chosen folder");
    let args: Vec<_> = cmd.get_args().map(|s| s.to_str().unwrap()).collect();
    assert_eq!(cmd.get_program(), "git");
    assert!(
        args.contains(&"--no-optional-locks")
            && args.contains(&"status")
            && args.contains(&"--untracked-files=all")
            && args.contains(&"--no-renames")
    );
    let env: HashMap<_, _> = cmd
        .get_envs()
        .map(|(k, v)| (k.to_str().unwrap(), v.and_then(|s| s.to_str())))
        .collect();
    for (key, val) in [
        ("GIT_OPTIONAL_LOCKS", "0"),
        ("GIT_TERMINAL_PROMPT", "0"),
        ("GIT_NO_LAZY_FETCH", "1"),
        ("GIT_ALLOW_PROTOCOL", ""),
    ] {
        assert_eq!(env[key], Some(val));
    }
    for name in ["libgit2", "git", "no_submodules", "no_untracked"] {
        assert!(serde_json::from_str::<Probe>(&format!("\"{name}\"")).is_ok());
    }
    assert!(serde_json::from_str::<Probe>("\"git reset\"").is_err());
}

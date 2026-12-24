use super::*;

struct Fixture(PathBuf);
const REL: &str = "vendor/dep";
fn git(path: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(path)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "protocol.file.allow=always",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "gdd-recovery-test-{}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&path).unwrap();
        let repo = path.join("parent");
        let origin = path.join("origin");
        for dir in [&repo, &origin] {
            fs::create_dir(dir).unwrap();
            git(dir, &["init", "-b", "main"]);
            fs::write(dir.join("file.c"), "before\n").unwrap();
            fs::write(dir.join(".gitignore"), "ignored.bin\n").unwrap();
            git(dir, &["add", "."]);
            git(dir, &["commit", "-m", "initial"]);
        }
        git(&origin, &["tag", "-a", "initial", "-m", "tag"]);
        fs::write(origin.join("file.c"), "after\n").unwrap();
        git(&origin, &["commit", "-am", "second"]);
        git(
            &repo,
            &["submodule", "add", "--name", "logical", origin.to_str().unwrap(), REL],
        );
        git(&repo, &["commit", "-am", "register module"]);
        Self(repo)
    }
    fn root(&self) -> &str {
        self.0.to_str().unwrap()
    }
    fn folder(&self) -> PathBuf {
        self.0.join(REL)
    }
    fn store(&self) -> PathBuf {
        self.0.join(".git/modules/logical")
    }
    fn expected(&self) -> String {
        git(&self.0, &["rev-parse", ":vendor/dep"])
    }
    fn init(&self) -> Result<(), String> {
        init_submodule_inner(self.root().into(), REL.into())
    }
    fn info(&self) -> Diagnosis {
        diagnose(self.root(), REL)
    }
    fn repair(&self) -> Result<(), String> {
        reconnect(self.root(), REL, &self.expected())
    }
    fn disconnect(&self) {
        fs::remove_file(self.folder().join(".git")).unwrap();
    }
    fn deinit(&self) {
        git(&self.0, &["submodule", "deinit", "--", REL]);
    }
    fn snapshot(&self) -> Vec<Vec<u8>> {
        let folder = self.folder();
        let store = self.store();
        [
            folder.join("file.c"),
            folder.join(".gitignore"),
            folder.join("new.txt"),
            folder.join("ignored.bin"),
            store.join("HEAD"),
            store.join("config"),
            store.join("index"),
            store.join("refs/heads/main"),
            self.0.join(".git/index"),
            self.0.join(".gitmodules"),
        ]
        .into_iter()
        .map(|p| fs::read(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display())))
        .collect()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(self.0.parent().unwrap()).unwrap();
    }
}

#[test]
fn repair_only_recreates_link_preserving_index_worktree_ignored_and_local_commit() {
    let f = Fixture::new();
    let folder = f.folder();
    fs::write(folder.join("file.c"), "local commit\n").unwrap();
    git(&folder, &["commit", "-am", "local only"]);
    let local = git(&folder, &["rev-parse", "HEAD"]);
    assert_ne!(local, f.expected());
    fs::write(folder.join("file.c"), "staged\n").unwrap();
    git(&folder, &["add", "file.c"]);
    fs::write(folder.join("file.c"), "unstaged\n").unwrap();
    fs::write(folder.join("new.txt"), "keep me").unwrap();
    fs::write(folder.join("ignored.bin"), [0, 255, 1, 2]).unwrap();
    assert_eq!(
        entry_details_inner(f.root().into(), REL.into())
            .unwrap()
            .submodule_state,
        "changes_inside"
    );
    assert!(f.init().is_err());
    f.disconnect();
    let before = f.snapshot();
    let info = f.info();
    assert_eq!(info.action, "repair", "{}", info.reason);
    assert!(f.init().is_err());
    assert!(reconnect(f.root(), REL, &local).is_err());
    assert!(validate_submodule(f.root(), REL).is_err());
    let read = inspect(f.root(), REL).unwrap();
    assert!(read.versions.iter().any(|r| r.name == "main" && r.revision == local));
    assert!(read.versions.iter().any(|r| r.kind == "tag" && r.name == "initial"));
    let history = tauri::async_runtime::block_on(module_inspect::stored_module_history(
        f.root().into(),
        REL.into(),
        vec![local.clone()],
        0,
        false,
    ))
    .unwrap();
    let page = serde_json::to_value(history).unwrap();
    assert_eq!(page["commits"][0]["id"], local);
    assert_eq!(page["commits"].as_array().unwrap().len(), 3);
    let old = read.versions.iter().find(|r| r.kind == "tag").unwrap().revision.clone();
    let diff =
        compare_submodule_revision_file_inner(f.root().into(), REL.into(), "file.c".into(), old.clone(), f.expected())
            .unwrap();
    assert_eq!(
        (diff.local_content.as_str(), diff.remote_content.as_str()),
        ("before\n", "after\n")
    );
    let rows =
        compare_submodule_revisions_directory_inner(f.root().into(), REL.into(), String::new(), old, f.expected())
            .unwrap();
    assert!(rows.rows.iter().any(|r| r.name == "file.c" && r.status == "modified"));
    assert!(rows.rows.iter().any(|r| r.name == ".gitignore" && r.status == "same"));
    assert!(!folder.join(".git").exists());
    assert_eq!(f.snapshot(), before);
    f.repair().unwrap();
    assert_eq!(f.snapshot(), before);
    assert_eq!(git(&folder, &["show", ":file.c"]), "staged");
    assert_eq!(git(&folder, &["rev-parse", "HEAD"]), local);
    assert!(f.repair().is_err());
    assert!(f.init().is_err());
}

#[test]
fn ambiguous_target_wrong_origin_lock_and_existing_marker_each_block_writes() {
    let f = Fixture::new();
    f.disconnect();
    let config = f.store().join("config");
    let original = fs::read(&config).unwrap();
    for (key, value) in [
        ("core.worktree", f.root()),
        ("remote.origin.url", "https://example.invalid/another.git"),
    ] {
        git(&f.0, &["config", "--file", config.to_str().unwrap(), key, value]);
        assert!(f.repair().is_err());
        assert!(f.init().is_err());
        fs::write(&config, &original).unwrap();
    }
    for lock in [f.store().join("index.lock"), f.0.join(".git/index.lock")] {
        fs::write(&lock, "locked").unwrap();
        assert!(f.repair().is_err());
        assert!(f.init().is_err());
        assert_eq!(fs::read_to_string(&lock).unwrap(), "locked");
        fs::remove_file(lock).unwrap();
    }
    let marker = f.folder().join(".git");
    assert!(!marker.exists());
    fs::write(&marker, "gitdir: ../../.git\n").unwrap();
    assert_eq!(f.info().state, "invalid_git_link");
    assert!(f.repair().is_err());
    assert!(f.init().is_err());
    assert_eq!(fs::read_to_string(&marker).unwrap(), "gitdir: ../../.git\n");
    assert!(internal_submodule_repository(&f.folder()).is_err());
    assert!(inspect(f.root(), REL)
        .unwrap()
        .versions
        .iter()
        .all(|v| v.revision != git(&f.0, &["rev-parse", "HEAD"])));
    f.disconnect();
    git(
        &f.0,
        &["config", "--file", ".gitmodules", "submodule.duplicate.path", REL],
    );
    assert!(f.repair().is_err());
    assert!(f.init().is_err());
    assert!(!marker.exists());
}

#[test]
fn empty_deinit_can_be_inspected_but_stored_index_changes_are_never_reset() {
    let f = Fixture::new();
    let folder = f.folder();
    fs::write(folder.join("file.c"), "precious staged data\n").unwrap();
    git(&folder, &["add", "file.c"]);
    let staged = fs::read(f.store().join("index")).unwrap();
    git(&folder, &["restore", "--staged", "--worktree", "file.c"]);
    f.deinit();
    let clean = fs::read(f.store().join("index")).unwrap();
    assert_eq!(f.info().action, "initialize");
    fs::write(f.store().join("index"), &staged).unwrap();
    assert_eq!(f.info().action, "inspect");
    assert!(f.init().is_err());
    assert_eq!(fs::read(f.store().join("index")).unwrap(), staged);
    assert!(!inspect(f.root(), REL).unwrap().versions.is_empty());
    assert!(fs::read_dir(&folder).unwrap().next().is_none());
    fs::write(f.store().join("index"), clean).unwrap();
    git(
        &f.0,
        &[
            "--git-dir=.git/modules/logical",
            "update-ref",
            "--no-deref",
            "HEAD",
            "initial^{}",
        ],
    );
    assert!(f.init().is_err());
    assert_eq!(
        git(&f.0, &["--git-dir=.git/modules/logical", "rev-parse", "HEAD"]),
        git(&f.0, &["--git-dir=.git/modules/logical", "rev-parse", "initial^{}"])
    );
}

#[test]
fn fresh_init_rechecks_every_entry_including_hidden_files_and_never_touches_a_sibling() {
    let f = Fixture::new();
    f.deinit();
    fs::rename(f.store(), f.0.parent().unwrap().join("saved")).unwrap();
    let sibling = f.0.join("vendor/other");
    fs::create_dir_all(&sibling).unwrap();
    fs::write(sibling.join("local.c"), "other").unwrap();
    let folder = f.folder();
    for key in ["submodule.one.path", "submodule.two.path"] {
        git(&f.0, &["config", "--file", ".gitmodules", key, "vendor/other"]);
    }
    assert_eq!(f.info().action, "initialize");
    for key in ["submodule.one.path", "submodule.two.path"] {
        git(&f.0, &["config", "--file", ".gitmodules", "--unset", key]);
    }
    for name in ["file.c", "ignored.bin", ".hidden", "untracked"] {
        assert_eq!(f.info().action, "initialize");
        fs::write(folder.join(name), "original").unwrap();
        assert_eq!(f.info().state, "metadata_missing");
        assert!(f.init().unwrap_err().contains("not started"));
        assert!(f.repair().is_err());
        assert_eq!(fs::read_to_string(folder.join(name)).unwrap(), "original");
        assert!(!folder.join(".git").exists());
        fs::remove_file(folder.join(name)).unwrap();
    }
    assert!(inspect(f.root(), REL).unwrap().versions.is_empty());
    assert!(read_path(f.root(), REL).is_err());
    f.init().unwrap();
    assert_eq!(git(&folder, &["rev-parse", "HEAD"]), f.expected());
    assert_eq!(fs::read_to_string(sibling.join("local.c")).unwrap(), "other");
}

#[cfg(unix)]
#[test]
fn symlink_in_checkout_or_storage_and_broken_gitfile_are_never_followed_or_replaced() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    f.deinit();
    fs::remove_dir(f.folder()).unwrap();
    symlink(f.0.parent().unwrap().join("origin"), f.folder()).unwrap();
    assert!(f.init().is_err());
    assert!(f.repair().is_err());
    fs::remove_file(f.folder()).unwrap();
    fs::create_dir(f.folder()).unwrap();
    symlink("missing", f.folder().join(".git")).unwrap();
    assert!(f.init().is_err());
    assert!(f.repair().is_err());
    assert_eq!(fs::read_link(f.folder().join(".git")).unwrap(), Path::new("missing"));
    f.disconnect();
    let saved = f.0.parent().unwrap().join("saved");
    fs::rename(f.store(), &saved).unwrap();
    symlink(&saved, f.store()).unwrap();
    assert!(f.init().is_err());
    assert!(f.repair().is_err());
    assert!(inspect(f.root(), REL).is_err());
}

#[test]
fn disconnected_empty_worktree_with_local_deletions_only_reconnects() {
    let f = Fixture::new();
    f.disconnect();
    fs::remove_file(f.folder().join("file.c")).unwrap();
    fs::remove_file(f.folder().join(".gitignore")).unwrap();
    assert_eq!(f.info().action, "repair");
    assert!(f.init().is_err());
    let index = fs::read(f.store().join("index")).unwrap();
    f.repair().unwrap();
    assert_eq!(fs::read(f.store().join("index")).unwrap(), index);
    assert!(!f.folder().join("file.c").exists());
    assert!(git(&f.folder(), &["diff", "--name-only"]).contains("file.c"));
}

#[test]
fn enterprise_source_is_resolved_without_git_data_or_network_and_never_guessed() {
    let f = Fixture::new();
    f.deinit();
    fs::rename(f.store(), f.0.parent().unwrap().join("saved")).unwrap();
    git(
        &f.0,
        &["remote", "add", "origin", "https://github.vitesco.io/eng/parent.git"],
    );
    git(
        &f.0,
        &["config", "--file", ".gitmodules", "submodule.logical.url", "../dep.git"],
    );
    assert_eq!(
        inspect(f.root(), REL).unwrap().info.remote,
        Some(("eng".into(), "dep".into()))
    );
    git(
        &f.0,
        &[
            "config",
            "--file",
            ".gitmodules",
            "submodule.logical.url",
            "https://example.invalid/eng/dep.git",
        ],
    );
    assert_eq!(inspect(f.root(), REL).unwrap().info.remote, None);
    assert!(!f.store().exists());
    assert!(!f.folder().join(".git").exists());
}

#[test]
fn one_broken_checkout_with_four_entries_does_not_prevent_initializing_its_sibling() {
    let f = Fixture::new();
    let other = "vendor/errm_cuadp";
    let origin = f.0.parent().unwrap().join("origin");
    git(&f.0, &["submodule", "add", origin.to_str().unwrap(), other]);
    git(&f.0, &["commit", "-am", "second submodule"]);
    git(&f.0, &["submodule", "deinit", "--", other]);
    git(&f.0, &["config", "submodule.recurse", "true"]);

    let child = f.folder();
    fs::write(child.join("file.c"), "staged edit").unwrap();
    git(&child, &["add", "file.c"]);
    fs::write(child.join("file.c"), "working edit").unwrap();
    fs::write(child.join("ignored.bin"), [0, 1, 2]).unwrap();
    fs::write(child.join("new.txt"), "not tracked").unwrap();
    f.disconnect();
    assert_eq!(fs::read_dir(&child).unwrap().count(), 4);
    let before = f.snapshot();
    let rows = load_directory_inner(f.root().into(), "vendor".into(), None).unwrap();
    let state = |path| {
        rows.iter()
            .find(|r| r.relative_path == path)
            .unwrap()
            .submodule_state
            .as_str()
    };
    assert_eq!(state(REL), "metadata_missing");
    assert_eq!(state(other), "missing_checkout");
    assert!(submodule_versions_inner(f.root().into(), REL.into()).is_err());
    assert!(!inspect(f.root(), REL).unwrap().versions.is_empty());
    assert!(f.init().is_err());
    init_submodule_inner(f.root().into(), other.into()).unwrap();
    assert_eq!(git(&f.0.join(other), &["rev-parse", "HEAD"]), f.expected());
    assert!(!child.join(".git").exists());
    assert_eq!(f.snapshot(), before);
}

fn reviewed(f: &Fixture) -> check::Row {
    let mut rows = check::scan(f.root()).unwrap();
    assert_eq!(rows.len(), 1);
    rows.pop().unwrap()
}

#[test]
fn review_protects_local_changes_and_disconnected_files_while_initializing_a_sibling() {
    let f = Fixture::new();
    assert_eq!(reviewed(&f).state, "healthy");
    fs::write(f.folder().join("new.txt"), "untracked").unwrap();
    assert_eq!(reviewed(&f).state, "local");
    fs::write(f.folder().join("file.c"), "staged edit").unwrap();
    git(&f.folder(), &["add", "file.c"]);
    fs::write(f.folder().join("file.c"), "working edit").unwrap();
    fs::write(f.folder().join("ignored.bin"), [0, 1, 2]).unwrap();
    let other = "vendor/errm_cuadp";
    let origin = f.0.parent().unwrap().join("origin");
    git(&f.0, &["submodule", "add", origin.to_str().unwrap(), other]);
    git(&f.0, &["commit", "-am", "second submodule"]);
    git(&f.0, &["submodule", "deinit", "--", other]);
    git(&f.0, &["config", "submodule.recurse", "true"]);
    f.disconnect();
    let before = f.snapshot();
    let rows = check::scan(f.root()).unwrap();
    assert_eq!(rows.len(), 2);
    let dirty = rows.iter().find(|r| r.path == REL).unwrap();
    assert_eq!(dirty.state, "repairable", "{dirty:?}");
    assert_eq!(dirty.action, Some("repair"));
    assert!(dirty.token.is_some());
    let safe = rows.iter().find(|r| r.path == other).unwrap();
    assert_eq!(safe.action, Some("initialize"));
    assert_eq!(f.snapshot(), before);
    assert!(!f.0.join(other).join(".git").exists());
    init_submodule_reviewed(f.root().into(), other.into(), Some(safe.token.as_ref().unwrap())).unwrap();
    assert_eq!(git(&f.0.join(other), &["rev-parse", "HEAD"]), safe.expected);
    assert_eq!(f.snapshot(), before);
    assert!(!f.folder().join(".git").exists());
}

#[test]
fn review_reconnects_only_verified_clean_links_and_refuses_new_work() {
    let f = Fixture::new();
    f.disconnect();
    let row = reviewed(&f);
    assert_eq!(row.action, Some("repair"), "{row:?}");
    let token = row.token.as_deref().unwrap();
    let index = fs::read(f.store().join("index")).unwrap();
    fs::write(f.folder().join("file.c"), "local edit").unwrap();
    assert!(reconnect_reviewed(f.root(), REL, &row.expected, Some(token)).is_err());
    assert_eq!(fs::read(f.folder().join("file.c")).unwrap(), b"local edit");
    assert!(!f.folder().join(".git").exists());
    fs::write(f.folder().join("file.c"), "after\n").unwrap();
    fs::write(f.folder().join("ignored.bin"), "keep").unwrap();
    let fresh = reviewed(&f);
    reconnect_reviewed(f.root(), REL, &fresh.expected, Some(fresh.token.as_ref().unwrap())).unwrap();
    assert_eq!(fs::read(f.store().join("index")).unwrap(), index);
    assert_eq!(fs::read(f.folder().join("ignored.bin")).unwrap(), b"keep");
    assert_eq!(reviewed(&f).state, "healthy");
    assert!(reconnect_reviewed(f.root(), REL, &row.expected, Some(token)).is_err());
}

#[test]
fn review_rejects_ignored_files_locks_and_changed_registration_after_scan() {
    let f = Fixture::new();
    f.deinit();
    let row = reviewed(&f);
    let apply = || init_submodule_reviewed(f.root().into(), REL.into(), Some(row.token.as_ref().unwrap()));
    fs::write(f.folder().join("ignored.bin"), "keep").unwrap();
    assert!(apply().is_err());
    assert_eq!(fs::read(f.folder().join("ignored.bin")).unwrap(), b"keep");
    fs::remove_file(f.folder().join("ignored.bin")).unwrap();
    fs::write(f.store().join("index.lock"), "busy").unwrap();
    assert!(apply().is_err());
    fs::remove_file(f.store().join("index.lock")).unwrap();
    git(&f.0, &["config", "submodule.logical.url", "changed"]);
    assert!(apply().is_err());
    assert!(!f.folder().join(".git").exists());
}

#[test]
fn review_never_updates_different_commits_or_overwrites_existing_markers() {
    let f = Fixture::new();
    git(&f.folder(), &["checkout", "--detach", "HEAD~1"]);
    let local = git(&f.folder(), &["rev-parse", "HEAD"]);
    let row = reviewed(&f);
    assert_eq!(row.state, "attention");
    assert!(row.action.is_none());
    f.disconnect();
    let review = reviewed(&f);
    assert_eq!(review.action, Some("repair"));
    let token = review.token.as_deref().unwrap();
    fs::write(f.folder().join(".git"), "invalid").unwrap();
    assert!(reconnect_reviewed(f.root(), REL, &review.expected, Some(token)).is_err());
    assert!(reviewed(&f).action.is_none());
    assert_eq!(fs::read(f.folder().join(".git")).unwrap(), b"invalid");
    assert_eq!(fs::read_to_string(f.store().join("HEAD")).unwrap().trim(), local);
}

#[test]
fn review_fresh_init_rechecks_index_and_uses_the_recorded_commit() {
    let f = Fixture::new();
    f.deinit();
    fs::remove_dir_all(f.store()).unwrap();
    let row = reviewed(&f);
    assert_eq!(row.action, Some("initialize"));
    let origin = f.0.parent().unwrap().join("origin");
    let other = git(&origin, &["rev-parse", "HEAD~1"]);
    git(&f.0, &["update-index", "--cacheinfo", &format!("160000,{other},{REL}")]);
    assert!(init_submodule_reviewed(f.root().into(), REL.into(), Some(row.token.as_ref().unwrap())).is_err());
    assert!(!f.folder().join(".git").exists());
    let fresh = reviewed(&f);
    init_submodule_reviewed(f.root().into(), REL.into(), Some(fresh.token.as_ref().unwrap())).unwrap();
    assert_eq!(git(&f.folder(), &["rev-parse", "HEAD"]), other);
    assert_eq!(reviewed(&f).state, "healthy");
}

#[test]
fn review_large_project_reads_index_once_and_does_not_create_any_checkout() {
    use std::fmt::Write as _;
    let f = Fixture::new();
    let mut config = fs::read_to_string(f.0.join(".gitmodules")).unwrap();
    let parent = Repository::open(&f.0).unwrap();
    let mut index = parent.index().unwrap();
    for i in 1..574 {
        let path = format!("work/asw/aggr/errm/agf/dep_{i:04}");
        let mut entry = index.get_path(Path::new(REL), 0).unwrap();
        entry.path = path.as_bytes().to_vec();
        index.add(&entry).unwrap();
        writeln!(
            config,
            "[submodule \"mod_{i:04}\"]\npath = {path}\nurl = https://example.invalid/{i}.git"
        )
        .unwrap();
    }
    index.write().unwrap();
    fs::write(f.0.join(".gitmodules"), config).unwrap();
    let snapshot = || {
        [".git/index", ".git/config", ".gitmodules", ".git/modules/logical/index"]
            .map(|path| fs::read(f.0.join(path)).unwrap())
    };
    let before = snapshot();
    let start = Instant::now();
    let rows = check::scan(f.root()).unwrap();
    eprintln!("574 submodules (573 absent), local scan {:?}", start.elapsed());
    assert_eq!(rows.len(), 574);
    assert_eq!(rows.iter().filter(|row| row.action == Some("initialize")).count(), 573);
    assert_eq!(rows.iter().filter(|row| row.state == "healthy").count(), 1);
    assert_eq!(snapshot(), before);
    assert!(!f.0.join("work").exists());
    assert_eq!(fs::read_dir(f.0.join(".git/modules")).unwrap().count(), 1);
}

#[test]
fn review_protects_staged_only_local_commits_and_deleted_files() {
    let f = Fixture::new();
    fs::write(f.folder().join("file.c"), "staged change").unwrap();
    git(&f.folder(), &["add", "file.c"]);
    let index = fs::read(f.store().join("index")).unwrap();
    assert_eq!(reviewed(&f).state, "local");
    assert_eq!(fs::read(f.store().join("index")).unwrap(), index);
    git(&f.folder(), &["commit", "-m", "local only"]);
    let commit = git(&f.folder(), &["rev-parse", "HEAD"]);
    let row = reviewed(&f);
    assert_eq!(row.state, "attention");
    assert!(row.action.is_none());
    fs::remove_file(f.folder().join("file.c")).unwrap();
    f.disconnect();
    let row = reviewed(&f);
    assert_eq!(row.state, "repairable");
    assert_eq!(row.action, Some("repair"));
    assert!(!f.folder().join(".git").exists());
    reconnect_reviewed(f.root(), REL, &row.expected, Some(row.token.as_ref().unwrap())).unwrap();
    assert!(!f.folder().join("file.c").exists());
    assert_eq!(reviewed(&f).state, "local");
    assert_eq!(git(&f.store(), &["rev-parse", "HEAD"]), commit);
}

#[test]
fn batch_reconnect_keeps_staged_unstaged_untracked_ignored_and_unpublished_commit_byte_exact() {
    let f = Fixture::new();
    let dir = f.folder();
    fs::write(dir.join("file.c"), "unpublished").unwrap();
    git(&dir, &["commit", "-am", "local commit"]);
    let local = git(&dir, &["rev-parse", "HEAD"]);
    fs::write(dir.join("file.c"), "stage").unwrap();
    git(&dir, &["add", "file.c"]);
    fs::write(dir.join("file.c"), "unstaged").unwrap();
    fs::write(dir.join("new.txt"), "not tracked").unwrap();
    fs::write(dir.join("ignored.bin"), [0, 255, 42]).unwrap();
    f.disconnect();
    let before = f.snapshot();
    let row = reviewed(&f);
    assert_eq!(row.state, "repairable");
    assert_eq!(row.action, Some(f.info().action));
    assert_ne!(row.expected, local);
    let token = row.token.as_deref().unwrap();
    assert!(check::verify(f.root(), REL, "initialize", token).is_err());
    assert_eq!(before, f.snapshot());
    reconnect_reviewed(f.root(), REL, &row.expected, Some(token)).unwrap();
    assert_eq!(before, f.snapshot());
    assert_eq!(reviewed(&f).state, "local");
    assert_eq!(git(&dir, &["rev-parse", "HEAD"]), local);
    assert_eq!(git(&dir, &["show", ":file.c"]), "stage");
    assert!(reconnect_reviewed(f.root(), REL, &row.expected, Some(token)).is_err());
}

#[test]
fn blocked_link_stays_visible_and_revalidation_never_writes_to_another_checkout() {
    let f = Fixture::new();
    f.disconnect();
    let review = reviewed(&f);
    let try_repair = || reconnect_reviewed(f.root(), REL, &review.expected, Some(review.token.as_ref().unwrap()));
    let lock = f.store().join("index.lock");
    fs::write(&lock, "busy").unwrap();
    assert!(try_repair().is_err());
    assert_eq!(reviewed(&f).state, "link_blocked");
    fs::remove_file(lock).unwrap();
    git(
        &f.store(),
        &["config", "remote.origin.url", "https://example.invalid/elsewhere.git"],
    );
    let blocked = reviewed(&f);
    assert_eq!(blocked.state, "link_blocked");
    assert!(blocked.action.is_none() && blocked.token.is_none());
    assert!(try_repair().is_err());
    assert!(!f.folder().join(".git").exists());
}

#[test]
fn batch_reconnect_different_clean_commit_preserves_detached_head_and_rejects_stale_review() {
    let f = Fixture::new();
    git(&f.folder(), &["checkout", "--detach", "HEAD~1"]);
    let commit = git(&f.folder(), &["rev-parse", "HEAD"]);
    let file = fs::read(f.folder().join("file.c")).unwrap();
    f.disconnect();
    let row = reviewed(&f);
    assert_eq!(row.action, Some("repair"));
    let head = f.store().join("HEAD");
    fs::write(&head, format!("{}\n", f.expected())).unwrap();
    let reconnect = || reconnect_reviewed(f.root(), REL, &row.expected, Some(row.token.as_ref().unwrap()));
    assert!(reconnect().is_err());
    fs::write(head, format!("{commit}\n")).unwrap();
    reconnect().unwrap();
    assert_eq!(git(&f.folder(), &["rev-parse", "HEAD"]), commit);
    assert_eq!(fs::read(f.folder().join("file.c")).unwrap(), file);
    assert!(Repository::open(f.folder()).unwrap().head_detached().unwrap());
}

#[test]
fn trace_distinguishes_existing_missing_newly_missing_and_removed_gitlink() {
    let f = Fixture::new();
    let (_, log) = perf_logging::capture_for_test(|| {
        let mut trace = LinkTrace::start(f.root(), "test");
        trace.phase("external_removal");
        f.disconnect();
        trace.checkpoint();
    });
    let module = anonymized_repository_id(REL);
    assert!(log
        .iter()
        .any(|l| l.contains(&module) && l.contains("before=file after=missing")));
    assert!(log
        .iter()
        .any(|l| l.contains("checkpoint=external_removal") && l.contains("missing=1")));
    assert!(log.iter().all(|l| !l.contains(REL) && !l.contains(f.root())));
    let (_, log) = perf_logging::capture_for_test(|| {
        let _trace = LinkTrace::start(f.root(), "test");
        git(&f.0, &["rm", "--cached", "--", REL]);
    });
    assert!(log
        .iter()
        .any(|l| l.contains("phase=before module=") && l.contains("marker=missing")));
    assert!(log.iter().any(|l| l.contains("before=missing after=not_in_index")));
    assert!(f.folder().join("file.c").is_file());
}

#[test]
fn ordinary_branch_switch_keeps_link_and_local_files() {
    let f = Fixture::new();
    git(&f.0, &["branch", "other"]);
    fs::write(f.folder().join("file.c"), "local").unwrap();
    fs::write(f.folder().join("new.txt"), "untracked").unwrap();
    fs::write(f.folder().join("ignored.bin"), [255, 0, 42]).unwrap();
    let before = f.snapshot();
    let link = fs::read(f.folder().join(".git")).unwrap();
    let (_, log) = perf_logging::capture_for_test(|| branches::switch_branch(f.root().into(), "other".into()).unwrap());
    assert_eq!(link, fs::read(f.folder().join(".git")).unwrap());
    assert_eq!(before, f.snapshot());
    assert!(log
        .iter()
        .any(|l| l.contains("op=switch_branch") && l.contains("changed=0 missing=0")));
}

#[test]
fn git_deinit_then_generated_files_does_not_authorize_checkout_or_fake_verified_repair() {
    let f = Fixture::new();
    let (_, log) = perf_logging::capture_for_test(|| {
        let mut trace = LinkTrace::start(f.root(), "test");
        trace.phase("deinit");
        f.deinit();
        trace.checkpoint();
        assert!(!f.folder().join(".git").exists());
        fs::write(f.folder().join("new.txt"), "generated").unwrap();
    });
    assert!(log
        .iter()
        .any(|l| l.contains("checkpoint=deinit") && l.contains("empty=1")));
    assert!(log.iter().any(|l| l.contains("before=file after=missing")));
    let row = reviewed(&f);
    assert_eq!(row.state, "link_blocked");
    assert!(row.action.is_none());
    assert_eq!(f.info().action, "inspect");
    assert!(f.init().is_err());
    assert_eq!(fs::read(f.folder().join("new.txt")).unwrap(), b"generated");
}

#[test]
fn fast_listing_detects_absent_marker_without_git_status_or_writes() {
    let f = Fixture::new();
    let list = || {
        tauri::async_runtime::block_on(list_directory_fast(
            f.root().into(),
            "vendor".into(),
            Some(vec![REL.into()]),
        ))
        .unwrap()
        .pop()
        .unwrap()
    };
    assert!(list().submodule_state.is_empty());
    f.disconnect();
    let (row, log) = perf_logging::capture_for_test(list);
    assert_eq!(row.submodule_state, "no_marker");
    assert!(!row.status_known);
    assert!(log.iter().all(|l| !l.contains("status_scan:")));
    assert!(!f.folder().join(".git").exists());
}

#[test]
fn mixed_review_reconnects_only_selected_modules_and_reports_remaining_links_on_every_scan() {
    let f = Fixture::new();
    let origin = f.0.parent().unwrap().join("origin");
    let paths = [
        REL,
        "vendor/adpdg",
        "vendor/dem_genrl",
        "vendor/envd1",
        "vendor/fctdg_test",
    ];
    for path in &paths[1..] {
        git(&f.0, &["submodule", "add", origin.to_str().unwrap(), path]);
    }
    git(&f.0, &["commit", "-am", "register siblings"]);
    for path in paths {
        let folder = f.0.join(path);
        fs::write(folder.join("file.c"), path).unwrap();
        fs::remove_file(folder.join(".git")).unwrap();
    }
    let rows = check::scan(f.root()).unwrap();
    assert_eq!(rows.len(), 5);
    for row in &rows {
        let info = diagnose(f.root(), &row.path);
        assert_eq!(row.action, Some("repair"));
        assert_eq!(row.action, Some(info.action));
        assert_eq!(row.state, "repairable");
        assert_eq!(serde_json::to_value(row).unwrap()["reason"], info.reason);
    }
    for row in &rows[..3] {
        reconnect_reviewed(f.root(), &row.path, &row.expected, Some(row.token.as_ref().unwrap())).unwrap();
    }
    for _ in 0..2 {
        let (rescan, log) = perf_logging::capture_for_test(|| check::scan(f.root()).unwrap());
        assert_eq!(rescan.iter().filter(|r| r.state == "repairable").count(), 2);
        assert_eq!(rescan.iter().filter(|r| r.state == "local").count(), 3);
        assert!(log
            .iter()
            .any(|s| s.contains("total=5 eligible=2") && s.contains("repairable=2")));
        for (i, row) in rows.iter().enumerate() {
            let folder = f.0.join(&row.path);
            assert_eq!(folder.join(".git").exists(), i < 3);
            assert_eq!(fs::read_to_string(folder.join("file.c")).unwrap(), row.path);
        }
    }
}

#[test]
fn action_reviews_preserve_checkout_and_expose_uncertainty() {
    let f = Fixture::new();
    let folder = f.folder();
    fs::write(folder.join("ignored.bin"), [0, 255, 0]).unwrap();
    git(&folder, &["checkout", "--detach", "HEAD~1"]);
    fs::write(folder.join("new.txt"), "untracked").unwrap();
    fs::write(folder.join("file.c"), "local edit").unwrap();
    let before = f.snapshot();
    let versions = review::review(f.root(), "versions").unwrap();
    assert_eq!(versions.len(), 1);
    assert_eq!(versions[0].kind, "different");
    assert_eq!(versions[0].recorded.as_ref().unwrap(), &f.expected());
    assert_eq!(versions[0].head.as_ref().unwrap(), &git(&folder, &["rev-parse", "HEAD"]));
    let work = review::review(f.root(), "unpublished").unwrap();
    assert_eq!(work[0].kind, "unknown"); // project has no remote
    assert_eq!(work[1].kind, "reachable"); // detached commit in origin's history
    assert_eq!(before, f.snapshot());
    git(&folder, &["commit", "-am", "only here"]);
    let work = review::review(f.root(), "unpublished").unwrap();
    assert_eq!(work[1].kind, "local");
    f.disconnect();
    let before = f.snapshot();
    for mode in ["versions", "unpublished"] {
        let rows = review::review(f.root(), mode).unwrap();
        let module = rows.iter().find(|r| r.path == REL).unwrap();
        assert_eq!(module.kind, "unknown");
        assert_eq!(module.head, None);
        assert!(review::review(folder.to_str().unwrap(), mode).is_err());
    }
    assert_eq!(before, f.snapshot());
    assert!(!folder.join(".git").exists());
}

#[test]
fn action_reviews_use_tracking_branch_and_staged_gitlink() {
    let f = Fixture::new();
    let folder = f.folder();
    fs::write(folder.join("ignored.bin"), [0, 255, 0]).unwrap();
    fs::write(folder.join("new.txt"), "keep").unwrap();
    git(&folder, &["checkout", "-b", "different-name", "--track", "origin/main"]);
    let first = review::review(f.root(), "unpublished").unwrap();
    assert_eq!(first[1].kind, "tracked");
    assert!(first[1].detail.contains("different-name → origin/main"));
    git(&folder, &["commit", "--allow-empty", "-m", "unpublished"]);
    let work = review::review(f.root(), "unpublished").unwrap();
    assert_eq!(work[1].kind, "ahead");
    assert!(work[1].detail.contains("1 ahead"));
    assert_eq!(work[1].commits.len(), 1);
    assert_eq!(work[1].commits[0].subject, "unpublished");
    git(&f.0, &["add", REL]);
    assert_eq!(review::review(f.root(), "versions").unwrap()[0].kind, "same");
    fs::write(f.0.join("new.txt"), "untracked").unwrap();
    let lock = f.0.join(".git/index.lock");
    fs::write(&lock, "busy").unwrap();
    let before = f.snapshot();
    let rows = review::review(f.root(), "health").unwrap();
    assert!(rows.iter().any(|r| r.kind == "lock"));
    assert!(rows.iter().any(|r| r.kind == "untracked" && r.path == "new.txt"));
    assert!(rows.iter().any(|r| r.kind == "modified" && r.path == REL));
    assert_eq!(before, f.snapshot());
    assert_eq!(fs::read_to_string(lock).unwrap(), "busy");
}

#[test]
fn action_review_reports_nested_modules_and_never_opens_a_parent_by_accident() {
    let f = Fixture::new();
    let folder = f.folder();
    let source = f.0.parent().unwrap().join("origin");
    git(&folder, &["submodule", "add", source.to_str().unwrap(), "nested"]);
    let nested = folder.join("nested");
    git(&nested, &["checkout", "--detach", "HEAD~1"]);
    let expected = git(&folder, &["rev-parse", ":nested"]);
    let actual = git(&nested, &["rev-parse", "HEAD"]);
    let nested_rel = format!("{REL}/nested");
    let rows = review::review(f.root(), "versions").unwrap();
    let child = rows.iter().find(|r| r.path == nested_rel).unwrap();
    assert_eq!(child.kind, "different");
    assert_eq!(child.recorded.as_ref(), Some(&expected));
    assert_eq!(child.head.as_ref(), Some(&actual));
    f.disconnect();
    let rows = review::review(f.root(), "versions").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].kind, "unknown");
    assert!(!folder.join(".git").exists());
    assert!(review::review(f.root(), "bad-mode").is_err());
}

#[test]
fn action_health_detects_unfinished_merge_and_conflicts_without_touching_index() {
    let f = Fixture::new();
    git(&f.0, &["checkout", "-b", "other"]);
    fs::write(f.0.join("file.c"), "incoming\n").unwrap();
    git(&f.0, &["commit", "-am", "incoming"]);
    git(&f.0, &["checkout", "main"]);
    fs::write(f.0.join("file.c"), "current\n").unwrap();
    git(&f.0, &["commit", "-am", "current"]);
    let result = Command::new("git").current_dir(&f.0).args([
        "-c", "user.name=Test", "-c", "user.email=test@example.com",
        "-c", "merge.conflictStyle=merge", "merge", "--no-edit", "other",
    ]).output().unwrap();
    assert!(!result.status.success());
    let index = f.0.join(".git/index");
    let before = fs::read(&index).unwrap();
    let rows = review::review(f.root(), "health").unwrap();
    assert!(rows.iter().any(|r| r.kind == "operation" && r.detail == "Merge"));
    assert!(rows.iter().any(|r| r.kind == "conflict" && r.path == "file.c"));
    assert_eq!(fs::read(&index).unwrap(), before);
    assert!(f.0.join(".git/MERGE_HEAD").exists());
}

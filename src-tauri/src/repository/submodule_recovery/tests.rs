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
    let diff = compare_submodule_revision_file_inner(
        f.root().into(),
        REL.into(),
        "file.c".into(),
        old.clone(),
        f.expected(),
    )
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
    let state = |path| rows.iter().find(|r| r.relative_path == path).unwrap().submodule_state.as_str();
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
    assert_eq!(dirty.state, "local", "{dirty:?}");
    assert!(dirty.action.is_none() && dirty.token.is_none());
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
    assert!(reviewed(&f).action.is_none());
    fs::write(f.folder().join(".git"), "invalid").unwrap();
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
    assert_eq!(row.state, "local");
    assert!(row.action.is_none());
    assert!(!f.folder().join("file.c").exists());
    assert!(!f.folder().join(".git").exists());
    assert_eq!(git(&f.store(), &["rev-parse", "HEAD"]), commit);
}

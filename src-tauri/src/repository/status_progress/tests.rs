use super::*;
use serde_json::Value;
use std::time::SystemTime;

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run(at: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(at)
        .args([
            "-c",
            "protocol.file.allow=always",
            "-c",
            "user.name=Status Test",
            "-c",
            "user.email=status@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?} {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().into()
}

impl Fixture {
    fn new(paths: &[&str]) -> Self {
        let root = std::env::temp_dir().join(format!(
            "gdd-progress-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let seed = root.join("seed");
        let project = root.join("project");
        for dir in [&seed, &project] {
            fs::create_dir_all(dir).unwrap();
            run(dir, &["init", "-b", "main"]);
            fs::write(dir.join(".gitignore"), "*.ignored\n").unwrap();
            fs::write(dir.join("local.c"), "original\n").unwrap();
            run(dir, &["add", "."]);
            run(dir, &["commit", "-m", "base"]);
        }
        for path in paths {
            run(
                &project,
                &["submodule", "add", seed.to_str().unwrap(), path],
            );
        }
        run(&project, &["commit", "-am", "modules"]);
        Self(root)
    }
    fn project(&self) -> PathBuf {
        self.0.join("project")
    }
}

fn snapshot(dir: &Path) -> Vec<(PathBuf, Vec<u8>, SystemTime)> {
    let mut files = vec![];
    for item in fs::read_dir(dir).unwrap() {
        let p = item.unwrap().path();
        if p.is_dir() {
            files.extend(snapshot(&p));
        } else {
            files.push((
                p.clone(),
                fs::read(&p).unwrap(),
                fs::metadata(&p).unwrap().modified().unwrap(),
            ));
        }
    }
    files.sort();
    files
}

fn listen(dir: &Path, folder: &str, callback: impl Fn(Value) + Send + Sync + 'static) -> Progress {
    let channel = tauri::ipc::Channel::new(move |msg| {
        let tauri::ipc::InvokeResponseBody::Json(body) = msg else {
            panic!("unexpected binary event")
        };
        callback(serde_json::from_str(&body).unwrap());
        Ok(())
    });
    folders()
        .lock()
        .unwrap()
        .insert(channel.id(), folder.into());
    Progress {
        channel,
        head: run(dir, &["rev-parse", "HEAD"]),
        branch: "main".into(),
    }
}

fn compare(dir: &Path, folder: &str) -> (Rows, Vec<Value>) {
    let path = dir.to_str().unwrap();
    let expected = internal_statuses(&Repository::open(dir).unwrap(), None);
    let events = Arc::new(Mutex::new(Vec::new()));
    let output = events.clone();
    let progress = listen(dir, folder, move |msg| output.lock().unwrap().push(msg));
    let before = snapshot(dir);
    let actual = progress.scan(
        &Repository::open(dir).unwrap(),
        path,
        "test",
        status_cache_epoch(path),
    );
    assert_eq!(
        before,
        snapshot(dir),
        "status touched Git metadata or local files"
    );
    let events = events.lock().unwrap().clone();
    assert_eq!(actual, expected, "events: {events:?}");
    (actual.unwrap(), events)
}

#[test]
fn staged_unstaged_untracked_and_ignored_work_is_untouched_and_only_complete_status_is_cached() {
    let f = Fixture::new(&["a/other", "z/visible", "z/nested/clean"]);
    let dir = f.project();
    for target in [&dir, &dir.join("z/visible")] {
        fs::write(target.join("local.c"), "stage\n").unwrap();
        run(target, &["add", "local.c"]);
        fs::write(target.join("local.c"), "local\n").unwrap();
        fs::create_dir(target.join("new folder")).unwrap();
        fs::write(target.join("new folder/α.c"), "keep\n").unwrap();
        fs::write(target.join("new folder/file.ignored"), "keep\n").unwrap();
    }
    fs::write(dir.join("a/other/untracked"), "untracked only\n").unwrap();
    let (expected, events) = compare(&dir, "z");
    assert_eq!(events[0]["phase"], "parent");
    assert_eq!(events[0]["count"], 2);
    assert_eq!(events[1]["checked"], serde_json::json!(["z/visible"]));
    assert_eq!(events[1]["changes"][0]["path"], "z/visible");
    assert!(expected.iter().any(|r| r.0 == "a/other"));
    assert_eq!(expected.len(), 4);
    let path = dir.to_str().unwrap().to_string();
    let key = repo_lock_key(&path);
    let key2 = key.clone();
    let progress = listen(&dir, "z", move |_| {
        assert!(!full_status_cache().lock().unwrap().contains_key(&key2));
        assert!(!metadata_cache()
            .lock()
            .unwrap()
            .contains_key(&format!("{key2}\u{0}")));
    });
    let before = snapshot(&dir);
    let result =
        refresh_status_inner_from(path.clone(), "refresh_status", Some(&progress)).unwrap();
    assert_eq!(result.len(), expected.len());
    assert_eq!(
        full_status_cache().lock().unwrap().get(&key).unwrap().1,
        expected
    );
    assert_eq!(snapshot(&dir), before);
    let duplicate = listen(&dir, "z", |_| panic!("warm cache should not scan again"));
    let cached = refresh_status_inner_from(path, "refresh_status", Some(&duplicate)).unwrap();
    assert_eq!(cached.len(), result.len());
}

#[test]
fn pointer_staged_with_further_edits_and_removed_gitlink_match_ordinary_status() {
    let f = Fixture::new(&["lib/current", "lib/deleted", "lib/clean"]);
    let dir = f.project();
    let child = dir.join("lib/current");
    fs::write(child.join("local.c"), "new\n").unwrap();
    run(&child, &["commit", "-am", "advance"]);
    let (unstaged, _) = compare(&dir, "lib");
    assert!(unstaged.contains(&("lib/current".into(), "M".into(), false)));
    run(&dir, &["add", "lib/current"]);
    fs::write(child.join("local.c"), "unstaged\n").unwrap();
    run(&dir, &["rm", "--cached", "lib/deleted"]);
    fs::remove_dir_all(dir.join("lib/deleted")).unwrap();
    let (changes, events) = compare(&dir, "lib/current");
    assert_eq!(events[0]["phase"], "fallback");
    assert!(changes.contains(&("lib/current".into(), "M".into(), true)));
    assert!(changes.contains(&("lib/deleted".into(), "D".into(), true)));
}

#[test]
fn no_checkout_missing_marker_local_edits_and_new_module_do_not_trigger_repairs() {
    let f = Fixture::new(&["lib/absent", "lib/broken", "lib/regular"]);
    let dir = f.project();
    run(&dir, &["submodule", "deinit", "-f", "lib/absent"]);
    fs::remove_file(dir.join("lib/broken/.git")).unwrap();
    fs::write(dir.join("lib/broken/local.c"), "preserve me").unwrap();
    run(
        &dir,
        &[
            "submodule",
            "add",
            f.0.join("seed").to_str().unwrap(),
            "lib/new",
        ],
    );
    let (rows, _) = compare(&dir, "lib");
    assert!(rows.contains(&("lib/new".into(), "A".into(), true)));
    assert!(!dir.join("lib/broken/.git").exists());
    assert!(!dir.join("lib/absent/.git").exists());
}

#[test]
fn changing_folder_only_reorders_unchecked_modules_and_respects_boundaries() {
    let mut pending = (0..135).map(|i| format!("group/{i}")).collect::<Vec<_>>();
    pending.extend([
        "lib2/other".into(),
        "lib/a".into(),
        "lib/nested/c".into(),
        "lib/b".into(),
    ]);
    let mut expected = pending.clone();
    let (mut seen, n) = take_batch(&mut pending, "", FIRST_BATCH);
    assert_eq!(n, 0);
    assert_eq!(seen.len(), FIRST_BATCH);
    let (items, n) = take_batch(&mut pending, "lib", FIRST_BATCH);
    assert_eq!(n, 2);
    assert_eq!(items, ["lib/a", "lib/b"]);
    seen.extend(items);
    let (items, n) = take_batch(&mut pending, "lib/nested/c/inside", FIRST_BATCH);
    assert_eq!(n, 1);
    assert_eq!(items, ["lib/nested/c"]);
    seen.extend(items);
    while !pending.is_empty() {
        seen.extend(take_batch(&mut pending, "", FIRST_BATCH).0);
    }
    expected.sort();
    seen.sort();
    assert_eq!(seen, expected);
}

#[test]
fn priority_changes_during_scan_and_epoch_invalidations_do_not_publish_partial_results() {
    let f = Fixture::new(&["a/a", "b/b", "c/c"]);
    let dir = f.project();
    let path = dir.to_str().unwrap().to_owned();
    let target = path.clone();
    let id = Arc::new(AtomicU64::new(0));
    let inside = id.clone();
    let job = listen(&dir, "a", move |message| {
        if message["phase"] == "parent" {
            prioritize_status_folder(inside.load(Ordering::SeqCst) as u32, "c".into());
        } else {
            assert_eq!(message["checked"], serde_json::json!(["c/c"]));
            invalidate_git_metadata(&target);
        }
    });
    id.store(job.channel.id() as u64, Ordering::SeqCst);
    assert_eq!(
        refresh_status_inner_from(path.clone(), "refresh_status", Some(&job))
            .err()
            .as_deref(),
        Some(STATUS_SNAPSHOT_SUPERSEDED)
    );
    assert!(!full_status_cache()
        .lock()
        .unwrap()
        .contains_key(&repo_lock_key(&path)));
    let channel_id = job.channel.id();
    drop(job);
    prioritize_status_folder(channel_id, "late".into());
    assert!(!folders().lock().unwrap().contains_key(&channel_id));
}

#[test]
fn foreign_index_change_or_branch_switch_aborts_even_when_head_oid_is_unchanged() {
    for branch in [false, true] {
        let f = Fixture::new(&["lib/module"]);
        let dir = f.project();
        let target = dir.clone();
        let job = listen(&dir, "lib", move |message| {
            if message["phase"] == "parent" {
                if branch {
                    run(&target, &["checkout", "-b", "other"]);
                } else {
                    fs::write(target.join("external"), "new").unwrap();
                    run(&target, &["add", "external"]);
                }
            }
        });
        let path = dir.to_str().unwrap();
        let result = refresh_status_inner_from(path.into(), "refresh_status", Some(&job));
        assert_eq!(result.err().as_deref(), Some(STATUS_SNAPSHOT_SUPERSEDED));
        assert!(!full_status_cache()
            .lock()
            .unwrap()
            .contains_key(&repo_lock_key(path)));
    }
}

#[test]
fn incomplete_literal_coverage_cannot_look_clean_and_active_operation_uses_old_scan() {
    let f = Fixture::new(&["lib/real"]);
    let dir = f.project();
    let repo = Repository::open(&dir).unwrap();
    assert!(read_batch(&repo, &["lib/absent".into()]).is_none());
    fs::write(dir.join("lib/real/new.txt"), "do not lose").unwrap();
    fs::write(
        dir.join(".git/MERGE_HEAD"),
        run(&dir, &["rev-parse", "HEAD"]),
    )
    .unwrap();
    let (rows, events) = compare(&dir, "lib");
    assert_eq!(events[0]["phase"], "fallback");
    assert!(rows.iter().any(|r| r.0 == "lib/real"));
}

#[test]
fn replacing_a_gitlink_with_checked_in_files_keeps_both_the_deletion_and_additions() {
    let f = Fixture::new(&["lib/convert", "lib/other"]);
    let dir = f.project();
    run(&dir, &["rm", "--cached", "lib/convert"]);
    fs::remove_file(dir.join("lib/convert/.git")).unwrap();
    run(&dir, &["add", "lib/convert/"]);
    fs::write(dir.join("lib/other/work"), "still local").unwrap();
    let (rows, events) = compare(&dir, "lib");
    assert_eq!(events[0]["phase"], "fallback");
    assert!(rows.contains(&("lib/convert".into(), "D".into(), true)));
    assert!(rows.contains(&("lib/convert/local.c".into(), "A".into(), true)));
}
#[test]
fn nested_dirty_child_staged_ref_and_untracked_embedded_repository_all_match() {
    let f = Fixture::new(&["a/child", "b/clean"]);
    let dir = f.project();
    let child = dir.join("a/child");
    run(
        &child,
        &[
            "submodule",
            "add",
            f.0.join("seed").to_str().unwrap(),
            "inner",
        ],
    );
    run(&child, &["commit", "-am", "nested"]);
    run(&dir, &["add", "a/child"]);
    run(&dir, &["commit", "-m", "reference"]);
    fs::write(child.join("inner/local.c"), "nested edits").unwrap();
    let (rows, _) = compare(&dir, "a");
    assert!(rows.iter().any(|r| r.0 == "a/child"));
    let other = dir.join("b/clean");
    fs::write(other.join("local.c"), "new version").unwrap();
    run(&other, &["commit", "-am", "v2"]);
    run(&dir, &["add", "b/clean"]);
    run(
        &dir,
        &["clone", f.0.join("seed").to_str().unwrap(), "new-embedded"],
    );
    let (rows, events) = compare(&dir, "b");
    assert_eq!(events[0]["phase"], "parent");
    assert!(rows.contains(&("b/clean".into(), "M".into(), true)));
    assert!(rows.iter().any(|r| r.0.starts_with("new-embedded")));
}
#[test]
fn priority_for_unusual_path_names_is_literal_and_keeps_similar_siblings() {
    let f = Fixture::new(&["lib/a[b]", "lib/ab", "lib2/name with spaces"]);
    let dir = f.project();
    for child in ["lib/a[b]", "lib/ab", "lib2/name with spaces"] {
        fs::write(dir.join(child).join("local.c"), "local\n").unwrap();
    }
    let (rows, _) = compare(&dir, "lib/a[b]");
    assert_eq!(rows.len(), 3);
}

#[test]
fn batch_sizes_adapt_without_adding_parallel_scans() {
    assert_eq!(next_batch_size(32, Duration::ZERO), 768);
    assert_eq!(next_batch_size(32, Duration::from_secs(8)), FIRST_BATCH);
    assert_eq!(next_batch_size(32, Duration::from_millis(1600)), 40);
    assert_eq!(next_batch_size(100, Duration::from_millis(400)), 500);
}

#[test]
fn concurrent_lock_or_module_configuration_change_invalidates_and_is_never_reverted() {
    for name in [".git/index.lock", ".gitmodules", ".git/config.worktree"] {
        let f = Fixture::new(&["a/one", "b/two"]);
        let dir = f.project();
        let target = dir.join(name);
        let watched = target.clone();
        let dirty = dir.join("b/two/local.txt");
        fs::write(&dirty, "local edit").unwrap();
        let job = listen(&dir, "a", move |message| {
            if message["phase"] == "batch" && message["checked"][0] == "a/one" {
                fs::write(&watched, "# another process\n").unwrap();
            }
        });
        let path = dir.to_str().unwrap();
        let result = refresh_status_inner_from(path.into(), "refresh_status", Some(&job));
        assert_eq!(result.err().as_deref(), Some(STATUS_SNAPSHOT_SUPERSEDED));
        assert_eq!(fs::read_to_string(&target).unwrap(), "# another process\n");
        assert_eq!(fs::read_to_string(&dirty).unwrap(), "local edit");
        assert!(!full_status_cache()
            .lock()
            .unwrap()
            .contains_key(&repo_lock_key(path)));
    }
}

#[test]
fn missing_root_marker_cannot_replace_the_submodule_result_with_parent_status() {
    let f = Fixture::new(&["lib/one"]);
    let dir = f.project().join("lib/one");
    let job = listen(&dir, "", |_| panic!("missing marker must not emit status"));
    fs::remove_file(dir.join(".git")).unwrap();
    fs::write(dir.join("local.c"), "keep local changes").unwrap();
    let before = snapshot(&f.project());
    let path = dir.to_str().unwrap();
    assert!(refresh_status_inner_from(path.into(), "refresh_status", Some(&job)).is_err());
    assert_eq!(snapshot(&f.project()), before);
    assert!(!full_status_cache()
        .lock()
        .unwrap()
        .contains_key(&repo_lock_key(path)));
}

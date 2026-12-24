use super::*;
use std::time::SystemTime;
struct Fixture {
    root: PathBuf,
    path: String,
}
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "gdd-stash-review-{}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let path = root.to_string_lossy().to_string();
        for args in [
            vec!["init"],
            vec!["config", "user.name", "Stash Test"],
            vec!["config", "user.email", "stash@example.test"],
            vec!["config", "core.autocrlf", "false"],
        ] {
            git(&path, &args).unwrap();
        }
        for name in ["a.txt", "b.txt", "[x].txt", "x.txt"] {
            fs::write(root.join(name), "base\n").unwrap();
        }
        git(&path, &["add", "."]).unwrap();
        git(&path, &["commit", "-m", "Base"]).unwrap();
        Self { root, path }
    }
    fn write(&self, name: &str, text: &str) {
        fs::write(self.root.join(name), text).unwrap();
    }
    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.root.join(name)).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
#[test]
fn stash_review_lists_staged_changes_even_if_worktree_matches_head() {
    let f = Fixture::new();
    f.write("a.txt", "staged content\n");
    git(&f.path, &["add", "a.txt"]).unwrap();
    f.write("a.txt", "base\n");
    stash_changes(f.path.clone()).unwrap();
    assert_eq!(
        stash_entry_files(f.path.clone(), 0).unwrap(),
        vec!["a.txt"],
        "The saved index contains a version absent from the worktree snapshot"
    );
}
#[test]
fn stash_review_scoped_save_treats_the_selected_filename_literally() {
    let f = Fixture::new();
    f.write("[x].txt", "selected\n");
    f.write("x.txt", "leave this\n");
    stash_file(f.path.clone(), "[x].txt".into()).unwrap();
    assert_eq!(f.read("x.txt"), "leave this\n");
    assert_eq!(
        stash_entry_files(f.path.clone(), 0).unwrap(),
        vec!["[x].txt"]
    );
}
#[test]
fn stash_review_restore_treats_the_selected_filename_literally() {
    let f = Fixture::new();
    f.write("[x].txt", "selected\n");
    f.write("x.txt", "other stash\n");
    stash_changes(f.path.clone()).unwrap();
    restore_stash_paths(f.path.clone(), 0, vec!["[x].txt".into()]).unwrap();
    assert_eq!(f.read("[x].txt"), "selected\n");
    assert_eq!(
        f.read("x.txt"),
        "base\n",
        "An unselected file must stay untouched"
    );
}
#[test]
fn stash_review_stale_identity_cannot_restore_apply_or_drop_another_entry() {
    let f = Fixture::new();
    f.write("a.txt", "first\n");
    stash_changes(f.path.clone()).unwrap();
    let id = list_stashes(f.path.clone()).unwrap().stashes[0].id.clone();
    f.write("a.txt", "second\n");
    stash_changes(f.path.clone()).unwrap();
    for result in [
        restore_stash_paths_checked(
            f.path.clone(),
            0,
            vec!["a.txt".into()],
            Some(&id),
            None,
            None,
        ),
        drop_stash_checked(f.path.clone(), 0, Some(&id)),
        apply_stash_checked(f.path.clone(), 0, Some(&id), false, None).map(|_| ()),
    ] {
        assert!(result.unwrap_err().contains("stash list changed"));
    }
    assert_eq!(list_stashes(f.path.clone()).unwrap().stashes.len(), 2);
    assert_eq!(f.read("a.txt"), "base\n");
}
#[test]
fn stash_review_apply_merges_new_commits_preserves_staging_and_keeps_stash() {
    let f = Fixture::new();
    f.write("a.txt", "base\nline2\nline3\nline4\nline5\nlast\n");
    git(&f.path, &["commit", "-am", "Long base"]).unwrap();
    f.write("a.txt", "saved\nline2\nline3\nline4\nline5\nlast\n");
    f.write("b.txt", "staged\n");
    git(&f.path, &["add", "b.txt"]).unwrap();
    f.write("b.txt", "unstaged\n");
    f.write("new.txt", "new\n");
    stash_changes(f.path.clone()).unwrap();
    f.write("a.txt", "base\nline2\nline3\nline4\nline5\nnew commit\n");
    git(&f.path, &["commit", "-am", "New work"]).unwrap();
    let id = list_stashes(f.path.clone()).unwrap().stashes[0].id.clone();
    assert!(!apply_stash_checked(f.path.clone(), 0, Some(&id), false, None).unwrap());
    assert_eq!(
        f.read("a.txt"),
        "saved\nline2\nline3\nline4\nline5\nnew commit\n"
    );
    assert_eq!(f.read("b.txt"), "unstaged\n");
    assert_eq!(git(&f.path, &["show", ":b.txt"]).unwrap(), "staged\n");
    assert_eq!(f.read("new.txt"), "new\n");
    assert_eq!(list_stashes(f.path.clone()).unwrap().stashes[0].id, id);
}
#[test]
fn stash_review_index_only_version_is_visible_and_can_be_recovered() {
    let f = Fixture::new();
    f.write("a.txt", "index only\n");
    git(&f.path, &["add", "a.txt"]).unwrap();
    f.write("a.txt", "base\n");
    stash_changes(f.path.clone()).unwrap();
    let entry = &list_stashes(f.path.clone()).unwrap().stashes[0];
    let repo = Repository::open(&f.root).unwrap();
    let details = file_details(&repo, Oid::from_str(&entry.id).unwrap()).unwrap();
    assert_eq!(details[0].default_source, "index");
    assert!(details[0].has_staged_version);
    restore_stash_paths_checked(
        f.path.clone(),
        0,
        vec!["a.txt".into()],
        Some(&entry.id),
        None,
        None,
    )
    .unwrap();
    assert_eq!(f.read("a.txt"), "index only\n");
    assert_eq!(git(&f.path, &["show", ":a.txt"]).unwrap(), "base\n");
}
#[test]
fn stash_review_selected_restore_protects_live_work_and_ignored_obstacles() {
    let f = Fixture::new();
    f.write("a.txt", "saved\n");
    f.write("new.txt", "saved new\n");
    stash_changes(f.path.clone()).unwrap();
    f.write("a.txt", "live\n");
    let e = restore_stash_paths(f.path.clone(), 0, vec!["a.txt".into()]).unwrap_err();
    assert!(e.contains("uncommitted"));
    assert_eq!(f.read("a.txt"), "live\n");
    f.write(".gitignore", "new.txt\n");
    git(&f.path, &["add", ".gitignore"]).unwrap();
    git(&f.path, &["commit", "-m", "Ignore"]).unwrap();
    f.write("new.txt", "ignored live\n");
    let error = restore_stash_paths(f.path.clone(), 0, vec!["new.txt".into()]).unwrap_err();
    assert!(
        error.contains("file already exists") || error.contains("ignored file"),
        "{error}"
    );
    assert_eq!(f.read("new.txt"), "ignored live\n");
}
#[test]
fn stash_review_empty_save_is_not_reported_as_success() {
    let f = Fixture::new();
    assert!(stash_changes(f.path.clone())
        .unwrap_err()
        .contains("Nothing to stash"));
    assert!(stash_file(f.path.clone(), "a.txt".into()).is_err());
    assert!(list_stashes(f.path.clone()).unwrap().stashes.is_empty());
}
#[test]
fn stash_review_full_save_removes_new_nested_files_and_scoped_save_is_literal() {
    let f = Fixture::new();
    fs::create_dir(f.root.join("folder")).unwrap();
    f.write("folder/[x].txt", "new\n");
    f.write("folder/x.txt", "other\n");
    stash_file(f.path.clone(), "folder/[x].txt".into()).unwrap();
    assert!(!f.root.join("folder/[x].txt").exists());
    assert_eq!(f.read("folder/x.txt"), "other\n");
    stash_changes(f.path.clone()).unwrap();
    assert!(!f.root.join("folder/x.txt").exists());
}
#[test]
fn stash_review_async_commands_enforce_identity() {
    let f = Fixture::new();
    f.write("a.txt", "saved\n");
    tauri::async_runtime::block_on(commands::stash_changes(f.path.clone())).unwrap();
    let scope = tauri::async_runtime::block_on(commands::list_stashes(f.path.clone())).unwrap();
    let id = scope.stashes[0].id.clone();
    let details = tauri::async_runtime::block_on(commands::stash_entry_details(
        f.path.clone(),
        0,
        id.clone(),
    ))
    .unwrap();
    assert_eq!(details[0].path, "a.txt");
    assert!(tauri::async_runtime::block_on(commands::drop_stash(
        f.path.clone(),
        0,
        "0".repeat(40)
    ))
    .is_err());
    tauri::async_runtime::block_on(commands::restore_stash_paths(
        f.path.clone(),
        scope.target_id.clone(),
        0,
        id.clone(),
        vec!["a.txt".into()],
        None,
    ))
    .unwrap();
    assert_eq!(f.read("a.txt"), "saved\n");
    tauri::async_runtime::block_on(commands::drop_stash(f.path.clone(), 0, id)).unwrap();
}

#[test]
fn stash_explorer_filters_nested_config_by_exact_branch_before_aggregation() {
    let f = Fixture::new();
    git(&f.path, &["checkout", "-b", "feature/one"]).unwrap();
    fs::create_dir_all(f.root.join("config/deep")).unwrap();
    f.write("config/deep/file.c", "base\n");
    git(&f.path, &["add", "."]).unwrap();
    git(&f.path, &["commit", "-m", "shared base"]).unwrap();
    f.write("config/deep/file.c", "first branch\n");
    stash_changes(f.path.clone()).unwrap();
    let badge = |folder: &str, name: &str| {
        let row = load_directory_inner(f.path.clone(), folder.into(), None)
            .unwrap()
            .into_iter()
            .find(|r| r.name == name)
            .unwrap();
        assert_eq!(row.stashed, row.stash_hint.is_some());
        row.stash_hint.map(|h| (h.index, h.branch))
    };
    assert_eq!(badge("", "config"), Some((0, "feature/one".into())));
    assert!(badge("config", "deep").is_some());
    assert!(badge("config/deep", "file.c").is_some());
    git(&f.path, &["checkout", "-b", "feature/one-more"]).unwrap();
    assert!(badge("", "config").is_none());
    assert!(badge("config", "deep").is_none());
    assert!(badge("config/deep", "file.c").is_none());
    f.write("a.txt", "second branch\n");
    stash_changes(f.path.clone()).unwrap();
    assert!(badge("", "config").is_none());
    assert!(badge("", "a.txt").is_some());
    git(&f.path, &["checkout", "feature/one"]).unwrap();
    assert_eq!(badge("", "config"), Some((1, "feature/one".into())));
    assert!(badge("", "a.txt").is_none());
    let all = list_stashes(f.path.clone()).unwrap();
    assert_eq!(all.stashes.len(), 2);
    assert_eq!(
        all.stashes[0].source_branch.as_deref(),
        Some("feature/one-more")
    );
    git(&f.path, &["checkout", "--detach", "HEAD"]).unwrap();
    assert!(badge("", "config").is_none());
    assert!(badge("", "a.txt").is_none());
    assert_eq!(list_stashes(f.path.clone()).unwrap().stashes.len(), 2);
}

#[test]
fn stash_review_match_tracks_restore_edits_deletion_and_untracked_files_without_rewriting_stash() {
    let f = Fixture::new();
    f.write("a.txt", "stage\n");
    git(&f.path, &["add", "a.txt"]).unwrap();
    f.write("a.txt", "worktree\n");
    fs::remove_file(f.root.join("b.txt")).unwrap();
    f.write("file with spaces.txt", "added\n");
    stash_changes(f.path.clone()).unwrap();
    let repo = Repository::open(&f.path).unwrap();
    let oid = repo.refname_to_id("refs/stash").unwrap();
    let get = |name: &str| {
        reviewed_files(&repo, oid)
            .unwrap()
            .into_iter()
            .find(|r| r.path == name)
            .unwrap()
    };
    let before = fs::read(repo.path().join("index")).unwrap();
    assert!(!get("a.txt").matches_worktree);
    assert!(!get("b.txt").matches_worktree);
    assert!(!get("file with spaces.txt").matches_worktree);
    assert_eq!(before, fs::read(repo.path().join("index")).unwrap());
    restore_stash_paths_checked(
        f.path.clone(),
        0,
        vec![
            "a.txt".into(),
            "b.txt".into(),
            "file with spaces.txt".into(),
        ],
        Some(&oid.to_string()),
        None,
        None,
    )
    .unwrap();
    assert!(get("a.txt").matches_worktree);
    assert!(!get("a.txt").staged_matches_worktree);
    assert!(get("b.txt").matches_worktree);
    assert!(get("file with spaces.txt").matches_worktree);
    f.write("a.txt", "stage\n");
    assert!(!get("a.txt").matches_worktree);
    assert!(get("a.txt").staged_matches_worktree);
    f.write("a.txt", "newer\n");
    assert!(!get("a.txt").matches_worktree);
    assert!(!get("a.txt").staged_matches_worktree);
    assert_eq!(repo.refname_to_id("refs/stash").unwrap(), oid);
    assert_eq!(stash_entry_files(f.path.clone(), 0).unwrap().len(), 3);
}

#[test]
fn stash_review_windows_crlf_and_literal_paths_match_git() {
    let f = Fixture::new();
    git(&f.path, &["config", "core.autocrlf", "true"]).unwrap();
    f.write("[x].txt", "next\r\n");
    stash_changes(f.path.clone()).unwrap();
    restore_stash_paths(f.path.clone(), 0, vec!["[x].txt".into()]).unwrap();
    let repo = Repository::open(&f.path).unwrap();
    let files = reviewed_files(&repo, repo.refname_to_id("refs/stash").unwrap()).unwrap();
    assert!(files
        .iter()
        .any(|r| r.path == "[x].txt" && r.matches_worktree));
    assert_eq!(f.read("x.txt"), "base\n");
}

#[test]
fn stash_pop_ipc_returns_conflicts_keeps_original_and_blocks_dirty_tree() {
    let f = Fixture::new();
    f.write("a.txt", "saved\n");
    stash_changes(f.path.clone()).unwrap();
    let entry = list_stashes(f.path.clone()).unwrap().stashes.remove(0);
    let pop = || {
        tauri::async_runtime::block_on(commands::pop_stash(
            f.path.clone(),
            list_stashes(f.path.clone()).unwrap().target_id,
            0,
            entry.id.clone(),
        ))
    };
    f.write("a.txt", "local\n");
    let refusal = pop().unwrap_err();
    assert!(refusal.contains("uncommitted work") && refusal.contains("0 untracked"));
    assert_eq!(
        list_stashes(f.path.clone()).unwrap().stashes[0].id,
        entry.id
    );
    assert_eq!(f.read("a.txt"), "local\n");
    git(&f.path, &["commit", "-am", "diverge"]).unwrap();
    assert!(pop().unwrap());
    assert_eq!(
        list_stashes(f.path.clone()).unwrap().stashes[0].id,
        entry.id
    );
    assert!(Repository::open(&f.path)
        .unwrap()
        .index()
        .unwrap()
        .has_conflicts());
}

#[test]
fn stash_pop_older_entry_checks_identity_preserves_staging_and_other_stash() {
    let f = Fixture::new();
    f.write("a.txt", "stage\n");
    git(&f.path, &["add", "a.txt"]).unwrap();
    f.write("a.txt", "working\n");
    stash_changes(f.path.clone()).unwrap();
    let saved = list_stashes(f.path.clone()).unwrap().stashes.remove(0);
    f.write("b.txt", "another\n");
    stash_changes(f.path.clone()).unwrap();
    let other = list_stashes(f.path.clone()).unwrap().stashes.remove(0);
    let pop = |n| {
        tauri::async_runtime::block_on(commands::pop_stash(
            f.path.clone(),
            list_stashes(f.path.clone()).unwrap().target_id,
            n,
            saved.id.clone(),
        ))
    };
    assert!(pop(0).is_err());
    assert_eq!(list_stashes(f.path.clone()).unwrap().stashes.len(), 2);
    assert_eq!(f.read("a.txt"), "base\n");
    assert!(!pop(1).unwrap());
    assert_eq!(f.read("a.txt"), "working\n");
    assert_eq!(git(&f.path, &["show", ":a.txt"]).unwrap().trim(), "stage");
    let left = list_stashes(f.path.clone()).unwrap().stashes;
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].id, other.id);
}

#[test]
fn stash_review_refuses_target_switch_even_at_same_commit() {
    let f = Fixture::new();
    f.write("a.txt", "work\n");
    stash_changes(f.path.clone()).unwrap();
    let review = list_stashes(f.path.clone()).unwrap();
    let id = review.stashes[0].id.clone();
    git(&f.path, &["checkout", "-b", "another-branch"]).unwrap();
    let pop = tauri::async_runtime::block_on(commands::pop_stash(
        f.path.clone(),
        review.target_id.clone(),
        0,
        id.clone(),
    ));
    assert!(pop.unwrap_err().contains("destination"));
    let restore = tauri::async_runtime::block_on(commands::restore_stash_paths(
        f.path.clone(),
        review.target_id,
        0,
        id.clone(),
        vec!["a.txt".into()],
        None,
    ));
    assert!(restore.unwrap_err().contains("destination"));
    assert_eq!(f.read("a.txt"), "base\n");
    assert_eq!(list_stashes(f.path.clone()).unwrap().stashes[0].id, id);
}

#[test]
fn stash_review_untracked_obstacle_blocks_the_entire_selection_and_keeps_stash() {
    let f = Fixture::new();
    f.write("a.txt", "saved tracked\n");
    f.write("z-new.txt", "saved untracked\n");
    stash_changes(f.path.clone()).unwrap();
    let stash = list_stashes(f.path.clone()).unwrap().stashes.remove(0);
    f.write("z-new.txt", "new local work\n");
    let index = f.root.join(".git/index");
    let before = fs::read(&index).unwrap();
    let error = restore_stash_paths(f.path.clone(), 0, vec!["a.txt".into(), "z-new.txt".into()])
        .unwrap_err();
    assert!(
        error.contains("an untracked file") && error.contains("stash was kept"),
        "{error}"
    );
    let refusal = pop_stash(f.path.clone(), 0).unwrap_err();
    assert!(refusal.contains("1 untracked"), "{refusal}");
    assert_eq!(f.read("a.txt"), "base\n");
    assert_eq!(f.read("z-new.txt"), "new local work\n");
    assert_eq!(fs::read(index).unwrap(), before);
    assert_eq!(
        list_stashes(f.path.clone()).unwrap().stashes[0].id,
        stash.id
    );
}

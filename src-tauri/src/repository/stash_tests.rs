use super::*;
use std::time::SystemTime;
struct Fixture {
    root: PathBuf,
    path: String,
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "gdd-stash-review-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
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
        restore_stash_paths_checked(f.path.clone(), 0, vec!["a.txt".into()], Some(&id), None),
        drop_stash_checked(f.path.clone(), 0, Some(&id)),
        apply_stash_checked(f.path.clone(), 0, Some(&id), false).map(|_| ()),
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
    assert!(!apply_stash_checked(f.path.clone(), 0, Some(&id), false).unwrap());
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
    assert!(restore_stash_paths(f.path.clone(), 0, vec!["new.txt".into()]).is_err());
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
        0,
        id.clone(),
        vec!["a.txt".into()],
        None,
    ))
    .unwrap();
    assert_eq!(f.read("a.txt"), "saved\n");
    tauri::async_runtime::block_on(commands::drop_stash(f.path.clone(), 0, id)).unwrap();
}

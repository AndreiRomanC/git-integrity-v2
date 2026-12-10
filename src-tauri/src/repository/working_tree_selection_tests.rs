use super::*;
use std::process::Command;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "gdd-selected-restore-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&path).unwrap();
        let f = Self(path);
        f.git(&["init", "-q"]);
        f.git(&["config", "user.name", "Selection tests"]);
        f.git(&["config", "user.email", "selection@example.invalid"]);
        f.write("one.txt", "head one\n");
        f.write("two.txt", "head two\n");
        f.git(&["add", "."]);
        f.git(&["commit", "-qm", "base"]);
        f
    }
    fn root(&self) -> &str {
        self.0.to_str().unwrap()
    }
    fn git(&self, args: &[&str]) -> String {
        let r = Command::new("git")
            .args(["-C", self.root()])
            .args(args)
            .output()
            .unwrap();
        assert!(r.status.success(), "{}", String::from_utf8_lossy(&r.stderr));
        String::from_utf8(r.stdout).unwrap().trim().into()
    }
    fn write(&self, path: &str, data: &str) {
        fs::write(self.0.join(path), data).unwrap();
    }
    fn head(&self) -> String {
        self.git(&["rev-parse", "HEAD"])
    }
    fn restore(&self, paths: &[&str]) -> Result<usize, String> {
        restore_inner(
            self.root(),
            &self.head(),
            paths.iter().map(|p| p.to_string()).collect(),
        )
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn selected_restore_replaces_index_and_worktree_without_touching_other_edits() {
    let f = Fixture::new();
    f.write("one.txt", "staged");
    f.write("two.txt", "other staged");
    f.git(&["add", "."]);
    f.write("one.txt", "worktree");
    f.write("two.txt", "other worktree");
    assert_eq!(f.restore(&["one.txt"]).unwrap(), 1);
    assert_eq!(
        fs::read_to_string(f.0.join("one.txt")).unwrap(),
        "head one\n"
    );
    assert_eq!(f.git(&["show", ":one.txt"]), "head one");
    assert_eq!(f.git(&["show", ":two.txt"]), "other staged");
    assert_eq!(
        fs::read_to_string(f.0.join("two.txt")).unwrap(),
        "other worktree"
    );
}
#[test]
fn selected_restore_recovers_deleted_file_and_rejects_all_if_a_new_file_is_selected() {
    let f = Fixture::new();
    fs::remove_file(f.0.join("one.txt")).unwrap();
    f.git(&["add", "-u"]);
    assert_eq!(f.restore(&["one.txt"]).unwrap(), 1);
    f.write("one.txt", "keep edits");
    f.write("new.txt", "new");
    assert!(f
        .restore(&["one.txt", "new.txt"])
        .unwrap_err()
        .contains("no version in HEAD"));
    assert_eq!(
        fs::read_to_string(f.0.join("one.txt")).unwrap(),
        "keep edits"
    );
    assert_eq!(fs::read_to_string(f.0.join("new.txt")).unwrap(), "new");
}
#[test]
fn selected_restore_uses_literal_pathspecs() {
    let f = Fixture::new();
    f.write("a[1].txt", "literal head");
    f.write("a1.txt", "other head");
    f.git(&["add", "."]);
    f.git(&["commit", "-qm", "literal"]);
    f.write("a[1].txt", "literal edits");
    f.write("a1.txt", "keep this");
    assert_eq!(f.restore(&["a[1].txt"]).unwrap(), 1);
    assert_eq!(fs::read_to_string(f.0.join("a1.txt")).unwrap(), "keep this");
    assert_eq!(
        fs::read_to_string(f.0.join("a[1].txt")).unwrap(),
        "literal head"
    );
}
#[test]
fn selected_restore_refuses_stale_head_locks_merge_and_metadata() {
    let f = Fixture::new();
    f.write("one.txt", "keep edits");
    assert!(restore_inner(f.root(), "stale", vec!["one.txt".into()])
        .unwrap_err()
        .contains("HEAD changed"));
    fs::write(f.0.join(".git/index.lock"), "held").unwrap();
    assert!(f.restore(&["one.txt"]).unwrap_err().contains("locked"));
    fs::remove_file(f.0.join(".git/index.lock")).unwrap();
    fs::write(f.0.join(".git/MERGE_HEAD"), f.head()).unwrap();
    assert!(f
        .restore(&["one.txt"])
        .unwrap_err()
        .contains("merge/rebase"));
    fs::remove_file(f.0.join(".git/MERGE_HEAD")).unwrap();
    assert!(f.restore(&[".git/config"]).is_err());
    assert!(f.restore(&["../one.txt"]).is_err());
    assert_eq!(
        fs::read_to_string(f.0.join("one.txt")).unwrap(),
        "keep edits"
    );
}
#[test]
fn selected_restore_refuses_gitlinks_and_folder_conversions() {
    let f = Fixture::new();
    f.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{},module", f.head()),
    ]);
    f.git(&["commit", "-qm", "gitlink"]);
    assert!(f.restore(&["module"]).unwrap_err().contains("submodule"));
    fs::remove_file(f.0.join("one.txt")).unwrap();
    fs::create_dir(f.0.join("one.txt")).unwrap();
    f.write("one.txt/keep", "keep");
    assert!(f.restore(&["one.txt"]).unwrap_err().contains("directory"));
    assert!(f.0.join("one.txt/keep").exists());
}
#[cfg(unix)]
#[test]
fn selected_restore_never_follows_ancestor_symlinks() {
    let f = Fixture::new();
    fs::create_dir(f.0.join("folder")).unwrap();
    f.write("folder/a.txt", "original");
    f.git(&["add", "."]);
    f.git(&["commit", "-qm", "folder"]);
    fs::rename(f.0.join("folder"), f.0.join("outside")).unwrap();
    f.write("outside/a.txt", "outside value");
    std::os::unix::fs::symlink(f.0.join("outside"), f.0.join("folder")).unwrap();
    assert!(f
        .restore(&["folder/a.txt"])
        .unwrap_err()
        .contains("symlink"));
    assert_eq!(
        fs::read_to_string(f.0.join("outside/a.txt")).unwrap(),
        "outside value"
    );
}
#[test]
fn selected_restore_batches_large_explicit_selections() {
    let f = Fixture::new();
    let paths: Vec<_> = (0..180)
        .map(|i| format!("{i:04}-{}.txt", "long-name-".repeat(10)))
        .collect();
    for path in &paths {
        f.write(path, "head");
    }
    f.git(&["add", "."]);
    f.git(&["commit", "-qm", "many"]);
    for path in &paths {
        f.write(path, "edits");
    }
    f.write("two.txt", "keep");
    assert_eq!(
        restore_inner(f.root(), &f.head(), paths.clone()).unwrap(),
        paths.len()
    );
    for path in &paths {
        assert_eq!(fs::read_to_string(f.0.join(path)).unwrap(), "head");
    }
    assert_eq!(fs::read_to_string(f.0.join("two.txt")).unwrap(), "keep");
}
#[cfg(unix)]
#[test]
fn selected_restore_replaces_leaf_symlink_without_writing_its_target() {
    let f = Fixture::new();
    f.write("outside.txt", "keep outside");
    fs::remove_file(f.0.join("one.txt")).unwrap();
    std::os::unix::fs::symlink(f.0.join("outside.txt"), f.0.join("one.txt")).unwrap();
    f.restore(&["one.txt"]).unwrap();
    assert_eq!(fs::read_to_string(f.0.join("outside.txt")).unwrap(), "keep outside");
    assert_eq!(fs::read_to_string(f.0.join("one.txt")).unwrap(), "head one\n");
}
#[cfg(unix)]
#[test]
fn selected_restore_preserves_unix_literal_backslash_in_filenames() {
    let f = Fixture::new();
    fs::create_dir(f.0.join("folder")).unwrap();
    f.write("folder/file.txt", "other head");
    f.write("folder\\file.txt", "literal head");
    f.git(&["add", "."]);
    f.git(&["commit", "-qm", "literal filename"]);
    f.write("folder/file.txt", "keep other");
    f.write("folder\\file.txt", "restore this");
    f.restore(&["folder\\file.txt"]).unwrap();
    assert_eq!(fs::read_to_string(f.0.join("folder/file.txt")).unwrap(), "keep other");
    assert_eq!(fs::read_to_string(f.0.join("folder\\file.txt")).unwrap(), "literal head");
}

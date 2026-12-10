use super::*;
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "gdd-file-review-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&p).unwrap();
        Self(p.canonicalize().unwrap())
    }
    fn root(&self) -> &str {
        self.0.to_str().unwrap()
    }
    fn file(&self, name: &str) -> String {
        let p = self.0.join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, "data").unwrap();
        p.to_string_lossy().into()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
#[test]
fn review_scan_distinguishes_tracking_and_skips_metadata_nested_repositories() {
    let f = Fixture::new();
    let repo = git2::Repository::init(&f.0).unwrap();
    f.file("tracked.bak");
    f.file("new.back");
    f.file("ignored.tmp");
    f.file("source.c");
    fs::write(f.0.join(".gitignore"), "ignored.tmp\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("tracked.bak")).unwrap();
    index.write().unwrap();
    f.file(".git/never.bak");
    f.file("nested/never.bak");
    git2::Repository::init(f.0.join("nested")).unwrap();
    f.file("build/output.c");
    let result = scan(f.root(), 1000).unwrap();
    assert!(!result.truncated);
    assert_eq!(result.items.len(), 4);
    assert_eq!(
        result
            .items
            .iter()
            .find(|i| i.name == "tracked.bak")
            .unwrap()
            .git_state,
        "tracked"
    );
    assert_eq!(
        result
            .items
            .iter()
            .find(|i| i.name == "new.back")
            .unwrap()
            .git_state,
        "untracked"
    );
    assert_eq!(
        result
            .items
            .iter()
            .find(|i| i.name == "ignored.tmp")
            .unwrap()
            .git_state,
        "ignored"
    );
    assert!(result.items.iter().all(|i| i.name != "never.bak"));
}
#[test]
fn review_scan_is_bounded_and_reason_is_a_suggestion() {
    let f = Fixture::new();
    for i in 0..8 {
        f.file(&format!("{i}.bak"));
    }
    let result = scan(f.root(), 3).unwrap();
    assert!(result.truncated);
    assert_eq!(result.checked, 3);
    assert_eq!(reason(Path::new("source.c")), "");
    assert!(reason(Path::new("readme.log")).contains("may still be needed"));
    assert_eq!(
        reason(Path::new("build/output.h")),
        "Inside a common build/cache folder"
    );
}
#[test]
fn review_delete_preflights_every_item_before_any_removal() {
    let f = Fixture::new();
    let a = f.file("a.bak");
    let b = f.file("b.bak");
    let plan = inspect_targets(vec![a.clone(), b.clone()]).unwrap();
    fs::write(&b, "changed after review").unwrap();
    let mut calls = 0;
    assert!(delete_with(plan, |_| {
        calls += 1;
        Ok(())
    })
    .is_err());
    assert_eq!(calls, 0);
    assert!(Path::new(&a).exists());
}
#[test]
fn review_delete_only_selected_and_reports_partial_failure() {
    let f = Fixture::new();
    let a = f.file("a.bak");
    let b = f.file("b.bak");
    let c = f.file("c.bak");
    let keep = f.file("keep.bak");
    let plan = inspect_targets(vec![a.clone(), b.clone(), c.clone()]).unwrap();
    let mut seen = vec![];
    let result = delete_with(plan, |path| {
        seen.push(path.to_path_buf());
        if path == Path::new(&b) {
            Err("held by another application".into())
        } else {
            fs::remove_file(path).map_err(|e| e.to_string())
        }
    })
    .unwrap();
    assert_eq!(result.removed, vec![a]);
    assert_eq!(result.failed.len(), 1);
    assert_eq!(seen.len(), 2);
    assert!(Path::new(&c).exists());
    assert!(Path::new(&keep).exists());
}
#[test]
fn review_delete_protects_metadata_nested_repositories_and_overlapping_selection() {
    let f = Fixture::new();
    let file = f.file("folder/a.bak");
    assert!(inspect_targets(vec![f.0.join("folder").to_string_lossy().into(), file]).is_err());
    let meta = f.file(".git/a.bak");
    assert!(inspect_targets(vec![meta]).is_err());
    f.file("ordinary/deep/.git/config");
    assert!(
        inspect_targets(vec![f.0.join("ordinary").to_string_lossy().into()])
            .unwrap_err()
            .contains("Git metadata")
    );
}
#[cfg(unix)]
#[test]
fn review_scan_skips_links_and_delete_cannot_traverse_link_into_metadata() {
    let f = Fixture::new();
    f.file(".git/private.bak");
    std::os::unix::fs::symlink(f.0.join(".git"), f.0.join("alias")).unwrap();
    assert!(scan(f.root(), 100).unwrap().items.is_empty());
    assert!(inspect_targets(vec![f.0.join("alias/private.bak").to_string_lossy().into()]).is_err());
    let plan = inspect_targets(vec![f.0.join("alias").to_string_lossy().into()]).unwrap();
    assert_eq!(
        plan.len(),
        1,
        "Removing the symlink itself does not traverse it"
    );
}
#[test]
fn review_folder_git_labels_are_scoped_to_tracked_descendants() {
    let f = Fixture::new();
    let repo = git2::Repository::init(&f.0).unwrap();
    f.file("tracked/sub/file.c");
    f.file("tracked-not/untracked.c");
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("tracked/sub/file.c")).unwrap();
    index.write().unwrap();
    let labels = GitLabels::new(&f.0);
    assert_eq!(labels.state(&f.0.join("tracked")), "tracked");
    assert_eq!(labels.state(&f.0.join("tracked-not")), "untracked");
}
#[test]
fn review_folder_deletion_detects_content_edits_after_confirmation() {
    let f = Fixture::new();
    let file = f.file("folder/a.txt");
    let plan = inspect_targets(vec![f.0.join("folder").to_string_lossy().into()]).unwrap();
    fs::write(file, "new content inside same folder").unwrap();
    let mut touched = false;
    assert!(delete_with(plan, |_| {
        touched = true;
        Ok(())
    })
    .is_err());
    assert!(!touched);
}
#[test]
fn review_bare_repository_is_protected() {
    let f = Fixture::new();
    git2::Repository::init_bare(f.0.join("cache.git")).unwrap();
    assert!(scan(f.0.join("cache.git").to_str().unwrap(), 100).is_err());
    assert!(inspect_targets(vec![f.0.join("cache.git/HEAD").to_string_lossy().into()]).is_err());
    assert!(
        inspect_targets(vec![f.0.join("cache.git").to_string_lossy().into()])
            .unwrap_err()
            .contains("bare Git repository")
    );
}
#[test]
fn review_unmerged_index_entry_is_not_reported_as_untracked() {
    let f = Fixture::new(); let repo = git2::Repository::init(&f.0).unwrap(); f.file("conflicted.c");
    let mut index = repo.index().unwrap(); index.add_path(Path::new("conflicted.c")).unwrap();
    let mut entry = index.get_path(Path::new("conflicted.c"), 0).unwrap();
    index.remove_path(Path::new("conflicted.c")).unwrap(); entry.flags = (entry.flags & !0x3000) | 0x1000;
    index.add(&entry).unwrap(); index.write().unwrap();
    assert_eq!(GitLabels::new(&f.0).state(&f.0.join("conflicted.c")), "conflict");
}

#[test]
fn review_original_and_canonical_paths_share_the_same_git_owner() {
    let f = Fixture::new(); let repo = git2::Repository::init(&f.0).unwrap();
    let file = f.file("tracked.c");
    let mut index = repo.index().unwrap(); index.add_path(Path::new("tracked.c")).unwrap(); index.write().unwrap();
    let canonical = fs::canonicalize(&f.0).unwrap();
    let labels = GitLabels::new(&f.0);
    assert_eq!(labels.state(Path::new(&file)), "tracked", "input={:?}, workdir={:?}, canonical={:?}", f.0, repo.workdir(), canonical);
    assert_eq!(labels.state(&canonical.join("tracked.c")), "tracked");
    assert_eq!(labels.state(&f.0.join("not-created.c")), "untracked");
    assert_eq!(labels.state(&canonical.join("not-created.c")), "untracked");
    let nested = f.0.join("ordinary-folder"); fs::create_dir(&nested).unwrap();
    fs::write(nested.join("a.c"), "tracked").unwrap(); index.add_path(Path::new("ordinary-folder/a.c")).unwrap(); index.write().unwrap();
    let scoped = GitLabels::new(&nested);
    assert_eq!(scoped.state(&nested.join("a.c")), "tracked");
    assert_eq!(scoped.state(&fs::canonicalize(&nested).unwrap().join("a.c")), "tracked");
}

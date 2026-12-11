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

#[test]
fn review_case_insensitive_index_folder_agrees_with_its_file() {
    let f = Fixture::new(); let repo = git2::Repository::init(&f.0).unwrap();
    repo.config().unwrap().set_bool("core.ignorecase", true).unwrap();
    f.file("Work/DEM/deep/file.c"); f.file("work-other/new.c");
    let mut index = repo.index().unwrap(); index.add_path(Path::new("Work/DEM/deep/file.c")).unwrap(); index.write().unwrap();
    let labels = GitLabels::new(&f.0);
    assert_eq!(labels.state(&f.0.join("work/DEM/deep/file.c")), "tracked");
    assert_eq!(labels.state(&f.0.join("work")), "tracked");
    assert_eq!(labels.state(&f.0.join("work/DEM")), "tracked");
    assert_eq!(labels.state(&f.0.join("work-other")), "untracked");
}

#[test]
fn review_scan_includes_nested_working_trees_with_their_own_tracking_when_requested() {
    let f = Fixture::new(); git2::Repository::init(&f.0).unwrap();
    f.file("outer.bak"); let nested = f.0.join("nested");
    fs::create_dir(&nested).unwrap(); let repo = git2::Repository::init(&nested).unwrap();
    f.file("nested/tracked.bak"); f.file("nested/new.tmp"); f.file("nested/.git/private.bak");
    let mut index = repo.index().unwrap(); index.add_path(Path::new("tracked.bak")).unwrap(); index.write().unwrap();
    git2::Repository::init_bare(f.0.join("cache.git")).unwrap(); f.file("cache.git/private.bak");
    let report = scan_with_repositories(f.root(), 1000, true).unwrap();
    assert_eq!(report.items.len(), 3);assert!(!report.truncated);
    assert_eq!(report.items.iter().find(|i| i.name == "tracked.bak").unwrap().git_state, "tracked");
    assert_eq!(report.items.iter().find(|i| i.name == "new.tmp").unwrap().git_state, "untracked");
    assert!(report.items.iter().all(|i| i.name != "private.bak"));
    let labels = GitLabels::new(&f.0);
    assert_eq!(labels.directory_state(&nested), "repository");
    fs::create_dir(f.0.join("empty")).unwrap();assert_eq!(labels.directory_state(&f.0.join("empty")), "untracked-folder");
}

#[test]
fn review_case_sensitive_index_does_not_conflate_distinct_folder_names() {
    let f = Fixture::new(); let repo = git2::Repository::init(&f.0).unwrap();
    repo.config().unwrap().set_bool("core.ignorecase", false).unwrap(); f.file("Work/file.c");
    let mut index = repo.index().unwrap(); index.add_path(Path::new("Work/file.c")).unwrap(); index.write().unwrap();
    let labels = GitLabels::new(&f.0);assert_eq!(labels.state(&f.0.join("Work")), "tracked");assert_eq!(labels.state(&f.0.join("work")), "untracked");
}

#[test]
fn review_numbered_backups_are_candidates_but_sources_and_git_metadata_are_not() {
    for name in ["file.c.bak1", "file.bak.2026-12-10", "file.back_123", "old.bkp", "old.old"] {
        assert!(!reason(Path::new(name)).is_empty(), "{name}");
    }
    for name in ["file.c", "file.bakery", "file.backup_source.c", "project.tdcl"] {
        assert_eq!(reason(Path::new(name)), "", "{name}");
    }
    let f = Fixture::new(); f.file(".git/objects/never.bak");f.file("other/file.bak1");
    let report = scan_with_repositories(f.root(), 1000, true).unwrap();assert_eq!(report.items.len(),1);
}

#[test]
fn review_scan_inside_build_keeps_the_same_generated_file_hint_as_navigation() {
    let f = Fixture::new(); let path = f.file("build/deep/generated.c");
    let root = f.0.join("build/deep");
    let report = scan_with_repositories(root.to_str().unwrap(), 100, true).unwrap();
    assert_eq!(report.items.len(), 1);assert_eq!(report.items[0].reason, reason(Path::new(&path)));
}

use super::*;

static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
struct Fixture(PathBuf, Repository);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("gdd-item-commits-{}-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(), SEQUENCE.fetch_add(1,std::sync::atomic::Ordering::Relaxed)));
        let repo = Repository::init_bare(&path).unwrap(); Self(path, repo)
    }
    fn commit(&self, files: &[(&str, &str)], parents: &[Oid]) -> Oid {
        let mut builder = self.1.treebuilder(None).unwrap();
        for (path, content) in files { builder.insert(path, self.1.blob(content.as_bytes()).unwrap(), 0o100644).unwrap(); }
        self.tree_commit(builder.write().unwrap(), parents)
    }
    fn tree_commit(&self, tree: Oid, parents: &[Oid]) -> Oid {
        let tree = self.1.find_tree(tree).unwrap();
        let signature = git2::Signature::now("Test", "test@example.invalid").unwrap();
        let parents = parents.iter().map(|id| self.1.find_commit(*id).unwrap()).collect::<Vec<_>>();
        self.1.commit(None, &signature, &signature, "test", &tree, &parents.iter().collect::<Vec<_>>()).unwrap()
    }
    fn metadata(&self, old: Oid, new: Oid, old_path: Option<&str>, new_path: Option<&str>) -> ExportItemCommits {
        item_commits(self.0.to_string_lossy().into(), Some(old.to_string()), Some(new.to_string()), vec![ExportItem {old_path:old_path.map(str::to_string),new_path:new_path.map(str::to_string)}]).unwrap().remove(0)
    }
}
impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

#[test]
fn file_commits_are_item_changes_not_branch_endpoints_and_swap_with_direction() {
    let f = Fixture::new();
    let initial = f.commit(&[("file", "one")], &[]);
    let old = f.commit(&[("file", "one"), ("other", "a")], &[initial]);
    let edit = f.commit(&[("file", "two"), ("other", "a")], &[old]);
    let new = f.commit(&[("file", "two"), ("other", "b")], &[edit]);
    let result = f.metadata(old,new,Some("file"),Some("file"));
    assert_eq!(result.old.commit,Some(initial.to_string()));
    assert_eq!(result.new.commit,Some(edit.to_string()));
    let reversed = f.metadata(new,old,Some("file"),Some("file"));
    assert_eq!(reversed.old.commit,result.new.commit);
    assert_eq!(reversed.new.commit,result.old.commit);
    assert!(!f.0.join("index").exists());
}

#[test]
fn imported_merge_content_follows_matching_parent_but_resolution_is_a_change() {
    let f = Fixture::new();
    let base = f.commit(&[("file","base")], &[]);
    let current = f.commit(&[("file","base"),("other","current")], &[base]);
    let incoming = f.commit(&[("file","incoming")], &[base]);
    let merge = f.commit(&[("file","incoming"),("other","current")], &[current,incoming]);
    assert_eq!(f.metadata(current,merge,Some("file"),Some("file")).new.commit,Some(incoming.to_string()));
    let resolution = f.commit(&[("file","resolved")], &[current,incoming]);
    assert_eq!(f.metadata(current,resolution,Some("file"),Some("file")).new.commit,Some(resolution.to_string()));
}

#[test]
fn submodule_ids_are_recorded_gitlinks_even_without_internal_history() {
    let f = Fixture::new();
    let mut tree = f.1.treebuilder(None).unwrap();
    let first = Oid::from_str(&"a".repeat(40)).unwrap();
    let second = Oid::from_str(&"b".repeat(40)).unwrap();
    tree.insert("module",first,0o160000).unwrap();
    let old = f.tree_commit(tree.write().unwrap(),&[]);
    tree.insert("module",second,0o160000).unwrap();
    let new = f.tree_commit(tree.write().unwrap(),&[old]);
    let result = f.metadata(old,new,Some("module"),Some("module"));
    assert_eq!(result.old.commit,Some(first.to_string()));
    assert_eq!(result.new.commit,Some(second.to_string()));
    assert_eq!(result.new.note,"Recorded submodule revision");
}

#[test]
fn absent_worktree_and_missing_parent_history_are_never_invented_commits() {
    let f = Fixture::new();
    let base = f.commit(&[("file","x")],&[]);
    let deleted = f.commit(&[],&[base]);
    let result = f.metadata(base,deleted,Some("file"),None);
    assert_eq!(result.new.commit,None); assert_eq!(result.new.note,"Absent");
    let tree = f.1.find_commit(base).unwrap().tree_id();
    let raw = format!("tree {tree}\nparent {}\nauthor Test <a@b> 1234567890 +0000\ncommitter Test <a@b> 1234567890 +0000\n\nshallow\n", "f".repeat(40));
    let shallow = f.1.odb().unwrap().write(ObjectType::Commit,raw.as_bytes()).unwrap();
    let result = f.metadata(base,shallow,Some("file"),Some("file"));
    assert_eq!(result.new.commit,None); assert!(result.new.note.contains("parent history is missing"));
    let result = item_commits(f.0.to_string_lossy().into(),None,Some(base.to_string()),vec![ExportItem {old_path:Some("file".into()),new_path:Some("file".into())}]).unwrap();
    assert_eq!(result[0].old.commit,None); assert!(result[0].old.note.contains("uncommitted"));
}

#[test]
fn export_metadata_rejects_moving_refs_and_escaping_paths() {
    let f = Fixture::new(); let base = f.commit(&[("file","x")],&[]);
    assert!(item_commits(f.0.to_string_lossy().into(),Some("HEAD".into()),Some(base.to_string()),vec![]).is_err());
    assert!(item_commits(f.0.to_string_lossy().into(),Some(base.to_string()),Some(base.to_string()),vec![ExportItem {old_path:Some("../secret".into()),new_path:None}]).is_err());
}

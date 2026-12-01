//! On-demand, bounded explanation of one merge witness. Reads trees/commits
//! only; never reads file contents, walks every changed file, fetches or writes.
use super::*;
#[path = "merge_provenance.rs"]
mod provenance;

#[derive(Clone, Serialize)]
pub struct RecordedChange {
    revision: String,
    name: String,
    email: String,
    date: String,
    author_date: String,
    committer_name: String,
    committer_email: String,
    parents: Vec<String>,
    is_merge: bool,
}
fn recorded(commit: &git2::Commit) -> RecordedChange {
    let author = commit.author();
    let committer = commit.committer();
    RecordedChange { revision: commit.id().to_string(), name: author.name().unwrap_or("Unknown author").into(),
        email: author.email().unwrap_or("").trim().into(), date: short_date(commit.time().seconds()),
        author_date: short_date(author.when().seconds()), committer_name: committer.name().unwrap_or("Unknown committer").into(),
        committer_email: committer.email().unwrap_or("").trim().into(), parents: commit.parent_ids().map(|id| id.to_string()).collect(),
        is_merge: commit.parent_count() > 1 }
}

#[derive(Serialize)]
pub struct SourceHistory {
    status: &'static str,
    change: Option<RecordedChange>,
}
impl SourceHistory {
    fn unknown(status: &'static str) -> Self { Self { status, change: None } }
}
#[derive(Serialize)]
pub struct IncomingSource {
    revision: String,
    subject: String,
    present: bool,
    matches_result: bool,
    history: SourceHistory,
}
#[derive(Serialize)]
pub struct MergeSource {
    merge: RecordedChange,
    first_parent: String,
    changes_current: bool,
    scope: &'static str,
    sources: Vec<IncomingSource>,
    omitted_parents: usize,
    incoming_history: provenance::IncomingHistory,
}

type Snapshot = Option<(Oid, i32)>;
fn snapshot(repo: &Repository, commit: &git2::Commit, path: &Path) -> Result<Snapshot, String> {
    // get_path(NotFound) can mean a missing subtree OBJECT, not just an absent
    // entry. Walk named entries so unavailable objects never become absence.
    let mut tree = commit.tree().map_err(|e| e.to_string())?;
    let mut parts = path.components().peekable();
    while let Some(part) = parts.next() {
        let name = part.as_os_str().to_str().ok_or("Unsupported path encoding")?;
        let (id, mode) = match tree.get_name(name) {
            Some(entry) => (entry.id(), entry.filemode()),
            None => return Ok(None),
        };
        if parts.peek().is_none() { return Ok(Some((id, mode))); }
        if mode != 0o40000 { return Ok(None); }
        tree = repo.find_tree(id).map_err(|e| e.to_string())?;
    }
    Err("A merge witness path is required.".into())
}

struct ReadBudget { started: Instant, reads: usize, max_reads: usize }
impl ReadBudget {
    fn new() -> Self { Self { started: Instant::now(), reads: 0, max_reads: 2048 } }
    fn take(&mut self) -> bool {
        if self.reads >= self.max_reads || self.started.elapsed() > Duration::from_secs(2) { return false; }
        self.reads += 1;
        true
    }
}

// Follow the unchanged path snapshot, not the tip commit's author. At a merge
// follow a uniquely matching parent. Multiple matching parents are ambiguous;
// a result different from every parent is a merge result, not a personal edit.
fn source_history(repo: &Repository, mut id: Oid, path: &Path, budget: &mut ReadBudget) -> SourceHistory {
    loop {
        if !budget.take() { return SourceHistory::unknown("limit"); }
        let Ok(commit) = repo.find_commit(id) else { return SourceHistory::unknown("unavailable"); };
        let Ok(current) = snapshot(repo, &commit, path) else { return SourceHistory::unknown("unavailable"); };
        if commit.parent_count() == 0 {
            return if current.is_none() { SourceHistory::unknown("absent-at-root") }
                else { SourceHistory { status: "recorded-change", change: Some(recorded(&commit)) } };
        }
        let mut matching = Vec::new();
        for parent_id in commit.parent_ids() {
            if !budget.take() { return SourceHistory::unknown("limit"); }
            let Ok(parent) = repo.find_commit(parent_id) else { return SourceHistory::unknown("unavailable"); };
            let Ok(before) = snapshot(repo, &parent, path) else { return SourceHistory::unknown("unavailable"); };
            if before == current { matching.push(parent_id); }
        }
        match matching.as_slice() {
            [parent] => id = *parent,
            [] => return SourceHistory { status: if commit.parent_count() > 1 { "merge-result" } else { "recorded-change" }, change: Some(recorded(&commit)) },
            _ => return SourceHistory::unknown("ambiguous"),
        }
    }
}

fn inspect(repo: &Repository, revision: Oid, path: &Path, budget: &mut ReadBudget) -> Result<MergeSource, String> {
    let commit = repo.find_commit(revision).map_err(|e| e.to_string())?;
    if commit.parent_count() < 2 { return Err("This is not a merge commit: it has fewer than two parents.".into()); }
    let result = snapshot(repo, &commit, path)?;
    let current = commit.parent(0).map_err(|e| e.to_string())?;
    let current_snapshot = snapshot(repo, &current, path)?;
    let changes_current = current_snapshot != result;
    let scope = if [current_snapshot, result].into_iter().flatten().any(|entry| entry.1 == 0o160000) { "submodule-pointer" } else { "file" };
    // Prioritize the newly reachable history over tracing an unchanged source
    // snapshot arbitrarily far into already-shared ancestry.
    let incoming_history = provenance::collect(repo, &commit, path, budget);
    let mut sources = Vec::new();
    for id in commit.parent_ids().skip(1).take(32) {
        let parent = repo.find_commit(id).map_err(|_| format!("Incoming merge parent {id} is unavailable locally. No fetch was performed."))?;
        let incoming = snapshot(repo, &parent, path)?;
        sources.push(IncomingSource {
            revision: id.to_string(), subject: parent.summary().unwrap_or("").chars().take(240).collect(),
            present: incoming.is_some(), matches_result: incoming == result,
            history: source_history(repo, id, path, budget),
        });
    }
    Ok(MergeSource { merge: recorded(&commit), first_parent: current.id().to_string(), changes_current, scope,
        omitted_parents: commit.parent_count().saturating_sub(33), sources, incoming_history })
}

#[tauri::command]
pub async fn comparison_merge_source(repository_path: String, revision: String, relative_path: String) -> Result<MergeSource, String> {
    off_main_thread(move || {
        validate_path(&repository_path)?;
        let path = safe_relative_path(&relative_path)?;
        if path.as_os_str().is_empty() { return Err("A merge witness path is required.".into()); }
        let repo = Repository::open(&repository_path).or_else(|_| Repository::open_bare(&repository_path)).map_err(|e| e.to_string())?;
        let mut budget = ReadBudget::new();
        let result = inspect(&repo, Oid::from_str(&revision).map_err(|e| e.to_string())?, &path, &mut budget);
        let (sources, incomplete, incoming_status) = result.as_ref().map(|r| (r.sources.len(), r.sources.iter().filter(|s| s.history.change.is_none()).count(), r.incoming_history.status)) .unwrap_or((0, 0, "unavailable"));
        perf_log(&format!("comparison_merge_source: repository={} merge={} sources={} history_reads={} incomplete={} incoming_status={} ok={} (on demand; local objects only)",
            anonymized_repository_id(&repo.path().to_string_lossy()), revision, sources, budget.reads, incomplete, incoming_status, result.is_ok()), budget.started.elapsed());
        result
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::Fixture;
    fn detail(f: &Fixture, merge: Oid, path: &str) -> MergeSource { inspect(&f.repo, merge, Path::new(path), &mut ReadBudget::new()).unwrap() }

    #[test]
    fn identifies_integrator_and_path_author_not_incoming_tip_author() {
        let f = Fixture::new();
        let base = f.commit("base", &[], &[]);
        let ours = f.commit("alice", &[("mine", "a")], &[base]);
        let original = f.commit("bob", &[("file", "b")], &[base]);
        let tip = f.commit("carol", &[("file", "b"), ("unrelated", "c")], &[original]);
        let merge = f.commit("alice", &[("mine", "a"), ("file", "b"), ("unrelated", "c")], &[ours, tip]);
        let data = detail(&f, merge, "file");
        assert_eq!(data.merge.email, "alice"); assert!(data.merge.is_merge); assert!(data.changes_current);
        assert_eq!(data.first_parent, ours.to_string()); assert_eq!(data.sources[0].revision, tip.to_string());
        assert!(data.sources[0].matches_result);
        let origin = data.sources[0].history.change.as_ref().unwrap();
        assert_eq!(origin.email, "bob"); assert_eq!(origin.revision, original.to_string());
    }

    #[test]
    fn combined_merge_result_does_not_claim_the_incoming_snapshot_was_taken_unchanged() {
        let f = Fixture::new(); let base = f.commit("base", &[("f", "base")], &[]);
        let left = f.commit("alice", &[("f", "ours")], &[base]); let right = f.commit("bob", &[("f", "theirs")], &[base]);
        let merged = f.commit("alice", &[("f", "combined")], &[left, right]);
        let data = detail(&f, merged, "f"); assert!(data.changes_current); assert!(!data.sources[0].matches_result);
        let kept = detail(&f, f.commit("alice", &[("f", "ours")], &[left, right]), "f"); assert!(!kept.changes_current);
    }

    #[test]
    fn deletion_is_a_source_change_but_absent_since_root_is_not() {
        let f = Fixture::new(); let base = f.commit("base", &[("f", "x")], &[]);
        let deleted = f.commit("bob", &[], &[base]); let merged = f.commit("alice", &[], &[base, deleted]);
        let data = detail(&f, merged, "f"); assert!(!data.sources[0].present); assert!(data.sources[0].matches_result);
        assert_eq!(data.sources[0].history.change.as_ref().unwrap().revision, deleted.to_string());
        assert_eq!(detail(&f, merged, "missing").sources[0].history.status, "absent-at-root");
    }

    #[test]
    fn nested_merge_follows_unique_source_and_reports_ambiguity_or_resolution() {
        let f = Fixture::new(); let base = f.commit("base", &[], &[]);
        let bob = f.commit("bob", &[("f", "b")], &[base]); let carol = f.commit("carol", &[("g", "c")], &[base]);
        let inner = f.commit("integrator", &[("f", "b"), ("g", "c")], &[carol, bob]);
        let outer = f.commit("alice", &[("f", "b"), ("g", "c")], &[base, inner]);
        assert_eq!(detail(&f, outer, "f").sources[0].history.change.as_ref().unwrap().email, "bob");
        let same = f.commit("carol", &[("f", "b")], &[base]);
        let ambiguous = f.commit("integrator", &[("f", "b")], &[bob, same]);
        let outer = f.commit("alice", &[("f", "b")], &[base, ambiguous]);
        assert_eq!(detail(&f, outer, "f").sources[0].history.status, "ambiguous");
        let resolution = f.commit("integrator", &[("f", "resolved")], &[bob, same]);
        let outer = f.commit("alice", &[("f", "resolved")], &[base, resolution]);
        assert_eq!(detail(&f, outer, "f").sources[0].history.status, "merge-result");
    }

    #[test]
    fn octopus_parents_and_gitlinks_do_not_read_child_objects() {
        let f = Fixture::new(); let base = f.commit("base", &[], &[]);
        let id = "1111111111111111111111111111111111111111";
        let bob = f.entries("bob", &[("unit", id, 0o160000)], &[base]);
        let carol = f.commit("carol", &[("other", "c")], &[base]);
        let merge = f.entries("alice", &[("unit", id, 0o160000), ("other", "c", 0o100644)], &[base, bob, carol]);
        let data = detail(&f, merge, "unit"); assert_eq!(data.sources.len(), 2);
        assert!(data.sources[0].matches_result); assert!(!data.sources[1].matches_result);
        assert_eq!(data.sources[0].history.change.as_ref().unwrap().email, "bob");
    }

    #[test]
    fn ordinary_commits_limits_and_missing_objects_are_not_false_authorship() {
        let f = Fixture::new(); let base = f.commit("base", &[], &[]); let next = f.commit("bob", &[("f", "b")], &[base]);
        assert!(inspect(&f.repo, next, Path::new("f"), &mut ReadBudget::new()).is_err());
        let mut budget = ReadBudget { max_reads: 0, ..ReadBudget::new() };
        assert_eq!(source_history(&f.repo, next, Path::new("f"), &mut budget).status, "limit");
        assert_eq!(source_history(&f.repo, Oid::zero(), Path::new("f"), &mut ReadBudget::new()).status, "unavailable");
    }
    #[test]
    fn missing_subtree_object_is_incomplete_not_an_absent_path() {
        let f = Fixture::new(); let base = f.commit("base", &[], &[]);
        let incoming = f.commit("bob", &[("dir/f", "source")], &[base]);
        let tree = f.repo.find_commit(incoming).unwrap().tree().unwrap();
        let id = tree.get_name("dir").unwrap().id().to_string();
        fs::remove_file(f.repo.path().join("objects").join(&id[..2]).join(&id[2..])).unwrap();
        let reopened = Repository::open(&f.path).unwrap();
        assert_eq!(source_history(&reopened, incoming, Path::new("dir/f"), &mut ReadBudget::new()).status, "unavailable");
    }

}

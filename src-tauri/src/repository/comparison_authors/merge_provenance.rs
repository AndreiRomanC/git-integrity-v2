//! File-level history introduced by one merge. This is recorded activity,
//! never a claim that every changed line survived or belongs to one person.
//! Called only when the user expands an existing merge witness.
use super::*;

#[derive(Serialize)]
pub(super) struct SourceContributor {
    key: String,
    name: String,
    email: String,
    changes: usize,
    examples: Vec<RecordedChange>,
    omitted_examples: usize,
}

#[derive(Serialize)]
pub(super) struct IncomingHistory {
    pub(super) status: &'static str,
    visited_commits: usize,
    contributors: Vec<SourceContributor>,
    merges: Vec<RecordedChange>,
    structural_changes: Vec<RecordedChange>,
    omitted_merges: usize,
    omitted_structural_changes: usize,
}

impl IncomingHistory {
    fn empty(status: &'static str) -> Self {
        Self { status, visited_commits: 0, contributors: vec![], merges: vec![], structural_changes: vec![],
            omitted_merges: 0, omitted_structural_changes: 0 }
    }
}

// Snapshot lookups are shared across parent links, including nested merges.
// Only named tree entries are read, never blobs, the index, or the worktree.
struct Snapshots<'a> {
    repo: &'a Repository,
    path: &'a Path,
    values: HashMap<Oid, Snapshot>,
}
impl Snapshots<'_> {
    fn get(&mut self, commit: &git2::Commit, budget: &mut ReadBudget) -> Result<Snapshot, &'static str> {
        if let Some(value) = self.values.get(&commit.id()) { return Ok(*value); }
        if !budget.take() { return Err("limit"); }
        let value = snapshot(self.repo, commit, self.path).map_err(|_| "unavailable")?;
        self.values.insert(commit.id(), value);
        Ok(value)
    }
    fn structural_child(&self, commit: &git2::Commit, parent: Option<&git2::Commit>, budget: &mut ReadBudget) -> Result<bool, &'static str> {
        let mut ancestor = self.path.parent();
        while let Some(path) = ancestor.filter(|path| !path.as_os_str().is_empty()) {
            if !budget.take() { return Err("limit"); }
            let before = parent.map(|p| snapshot(self.repo, p, path)).transpose().map_err(|_| "unavailable")?.flatten();
            let after = snapshot(self.repo, commit, path).map_err(|_| "unavailable")?;
            if is_folder_submodule_conversion(before.map(|v| v.1), after.map(|v| v.1)) { return Ok(true); }
            ancestor = path.parent();
        }
        Ok(false)
    }
}

fn keep_example(events: &mut Vec<RecordedChange>, omitted: &mut usize, commit: &git2::Commit) {
    if events.len() < 24 { events.push(recorded(commit)); } else { *omitted += 1; }
}

pub(super) fn collect(repo: &Repository, merge: &git2::Commit, path: &Path, budget: &mut ReadBudget) -> IncomingHistory {
    // Shallow boundaries are not genuine root commits. Never report a complete
    // origin from them, even if a few reachable changes are locally available.
    if repo.is_shallow() { return IncomingHistory::empty("shallow"); }
    let mut result = IncomingHistory::empty("complete");
    let mut authors: BTreeMap<String, SourceContributor> = BTreeMap::new();
    let mut snapshots = Snapshots { repo, path, values: HashMap::new() };
    let read = (|| -> Result<(), &'static str> {
        let mut walk = repo.revwalk().map_err(|_| "unavailable")?;
        walk.set_sorting(git2::Sort::TOPOLOGICAL).map_err(|_| "unavailable")?;
        // Equivalent to rev-list M^2 [M^3 ...] --not M^1. Dates do not
        // constrain this walk; old side-branch commits remain eligible.
        for id in merge.parent_ids().skip(1) {
            if !budget.take() { return Err("limit"); }
            walk.push(id).map_err(|_| "unavailable")?;
        }
        walk.hide(merge.parent_id(0).map_err(|_| "unavailable")?).map_err(|_| "unavailable")?;
        for id in walk {
            if !budget.take() { return Err("limit"); }
            let commit = repo.find_commit(id.map_err(|_| "unavailable")?).map_err(|_| "unavailable")?;
            let after = snapshots.get(&commit, budget)?;
            let parent = if commit.parent_count() == 0 { None } else { Some(commit.parent(0).map_err(|_| "unavailable")?) };
            let before = parent.as_ref().map(|p| snapshots.get(p, budget)).transpose()?.flatten();
            result.visited_commits += 1;
            if before == after { continue; }
            // An intermediate merger is never counted as a file author merely
            // because the result differs from its receiving parent.
            if commit.parent_count() > 1 {
                keep_example(&mut result.merges, &mut result.omitted_merges, &commit);
            } else if snapshots.structural_child(&commit, parent.as_ref(), budget)? {
                keep_example(&mut result.structural_changes, &mut result.omitted_structural_changes, &commit);
            } else {
                let event = recorded(&commit);
                let key = if event.email.is_empty() { format!("name:{}", event.name) } else { format!("email:{}", event.email) };
                let author = authors.entry(key.clone()).or_insert_with(|| SourceContributor {
                    key, name: event.name.clone(), email: event.email.clone(), changes: 0, examples: vec![], omitted_examples: 0,
                });
                author.changes += 1;
                if author.examples.len() < 3 { author.examples.push(event); } else { author.omitted_examples += 1; }
            }
        }
        Ok(())
    })();
    if let Err(status) = read { result.status = status; }
    result.contributors = authors.into_values().collect();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::super::tests::Fixture;
    fn history(f: &Fixture, id: Oid, path: &str) -> IncomingHistory {
        collect(&f.repo, &f.repo.find_commit(id).unwrap(), Path::new(path), &mut ReadBudget::new())
    }
    fn emails(data: &IncomingHistory) -> Vec<&str> { data.contributors.iter().map(|a| a.email.as_str()).collect() }
    fn dated(f: &Fixture, old: Oid, author: &str, author_time: i64, committer: &str, commit_time: i64) -> Oid {
        let c = f.repo.find_commit(old).unwrap();
        let parents: Vec<_> = c.parents().collect();
        let a = git2::Signature::new("Writer", author, &git2::Time::new(author_time,0)).unwrap();
        let b = git2::Signature::new("Recorded committer", committer, &git2::Time::new(commit_time,0)).unwrap();
        f.repo.commit(None,&a,&b,"dated",&c.tree().unwrap(),&parents.iter().collect::<Vec<_>>()).unwrap()
    }
    #[test]
    fn old_authored_change_and_multiple_nested_merges_are_traced_without_date_cutoffs() {
        let f = Fixture::new(); let base = f.commit("base", &[], &[]);
        let a = dated(&f, f.commit("a", &[("file","a")], &[base]), "a", 946684800, "builder", 978307200);
        let b = f.commit("b", &[("file","a")], &[base,a]);
        let c = f.commit("c", &[("file","a")], &[base,b]);
        let target = f.commit("target", &[("other","mine")], &[base]);
        let d = f.commit("d", &[("file","a"),("other","mine")], &[target,c]);
        let data = history(&f,d,"file");
        assert_eq!(data.status,"complete"); assert_eq!(emails(&data),["a"]);
        assert_eq!(data.merges.iter().map(|e| e.email.as_str()).collect::<Vec<_>>(),["c","b"]);
        let e = &data.contributors[0].examples[0];
        assert_eq!(e.revision,a.to_string()); assert_eq!(e.author_date,"2000-01-01"); assert_eq!(e.date,"2001-01-01");
        assert_eq!(e.committer_email,"builder"); assert_eq!(e.parents,[base.to_string()]);
        assert_eq!(data.merges[0].parents,[base.to_string(),b.to_string()]);
        // Cross-check the incoming set against the actual installed Git CLI.
        let output=std::process::Command::new("git").arg("-C").arg(&f.path).args(["rev-list",&c.to_string(),"--not",&target.to_string()]).output().unwrap();
        assert!(output.status.success());
        let actual: HashSet<_> = String::from_utf8(output.stdout).unwrap().lines().map(str::to_owned).collect();
        assert_eq!(actual,[a,b,c].into_iter().map(|id|id.to_string()).collect());
        assert_eq!(data.visited_commits,actual.len());
    }
    #[test]
    fn multiple_file_authors_survive_later_edits_but_common_and_unrelated_history_are_not_counted() {
        let f=Fixture::new(); let base=f.commit("common", &[("file","initial")], &[]);
        let a=f.commit("a", &[("file","first")], &[base]);
        let b=f.commit("b", &[("file","first plus five lines")], &[a]);
        let tip=f.commit("unrelated", &[("file","first plus five lines"),("other","x")], &[b]);
        let merge=f.commit("merger", &[("file","first plus five lines"),("other","x")], &[base,tip]);
        let data=history(&f,merge,"file"); assert_eq!(emails(&data),["a","b"]);
        assert!(data.merges.is_empty()); assert!(data.contributors.iter().all(|a|a.changes==1));
        let latest=source_history(&f.repo,tip,Path::new("file"),&mut ReadBudget::new());
        assert_eq!(latest.change.unwrap().email,"b","last path change is different from all relevant contributors");
    }
    #[test]
    fn repeated_and_octopus_merges_deduplicate_commits_and_do_not_recount_existing_changes() {
        let f=Fixture::new(); let base=f.commit("base", &[], &[]);
        let a=f.commit("a", &[("file","x")], &[base]);
        let b=f.commit("b", &[("file","x"),("b","x")], &[a]);
        let c=f.commit("c", &[("file","x"),("c","x")], &[a]);
        let m=f.commit("merger", &[("file","x"),("b","x"),("c","x")], &[base,b,c]);
        let data=history(&f,m,"file"); assert_eq!(emails(&data),["a"]); assert_eq!(data.contributors[0].changes,1);
        let repeat=f.commit("merger", &[("file","x"),("b","x"),("c","x")], &[m,b,c]);
        assert!(history(&f,repeat,"file").contributors.is_empty());
    }
    #[test]
    fn merger_of_own_changes_is_still_the_source_author_once() {
        let f=Fixture::new();let base=f.commit("base", &[], &[]);
        let own=f.commit("a", &[("file","x")], &[base]);
        let merge=f.commit("a", &[("file","x")], &[base,own]);
        let data=history(&f,merge,"file");assert_eq!(emails(&data),["a"]);assert_eq!(data.contributors[0].changes,1);
    }
    #[test]
    fn combination_and_resolution_do_not_transfer_authorship_to_mergers() {
        let f=Fixture::new();let base=f.commit("base", &[("file","base")], &[]);
        let a=f.commit("a", &[("file","left")], &[base]);
        let b=f.commit("b", &[("file","right")], &[base]);
        let inner=f.commit("resolver", &[("file","resolved"),("resolution-only","new")], &[a,b]);
        let outer=f.commit("integrator", &[("file","resolved"),("resolution-only","new")], &[base,inner]);
        let data=history(&f,outer,"file");assert_eq!(emails(&data),["a","b"]);assert_eq!(data.merges[0].email,"resolver");
        let only=history(&f,outer,"resolution-only");assert!(only.contributors.is_empty());assert_eq!(only.merges[0].email,"resolver");
    }
    #[test]
    fn pointer_history_never_reads_internal_objects_and_conversion_children_are_not_personal_edits() {
        let f=Fixture::new();let base=f.commit("base", &[], &[]);
        let id="1111111111111111111111111111111111111111";
        let a=f.entries("pointer", &[("unit",id,0o160000)], &[base]);
        let m=f.entries("merger", &[("unit",id,0o160000)], &[base,a]);
        assert_eq!(emails(&history(&f,m,"unit")),["pointer"]);
        let converted=f.commit("converter", &[("unit/file","imported")], &[a]);
        let merged=f.commit("merger", &[("unit/file","imported")], &[a,converted]);
        let data=history(&f,merged,"unit/file");assert!(data.contributors.is_empty());assert_eq!(data.structural_changes[0].email,"converter");
        let edit=f.commit("editor", &[("unit/file","personal edit")], &[converted]);
        let merged=f.commit("merger", &[("unit/file","personal edit")], &[a,edit]);
        assert_eq!(emails(&history(&f,merged,"unit/file")),["editor"]);
    }
    #[test]
    fn missing_objects_shallow_history_and_budgets_are_explicitly_incomplete() {
        let f=Fixture::new();let base=f.commit("base", &[], &[]);
        let a=f.commit("a", &[("file","x")], &[base]);let m=f.commit("m", &[("file","x")], &[base,a]);
        let mut budget=ReadBudget{max_reads:0,..ReadBudget::new()};
        assert_eq!(collect(&f.repo,&f.repo.find_commit(m).unwrap(),Path::new("file"),&mut budget).status,"limit");
        fs::write(f.repo.path().join("shallow"),format!("{a}\n")).unwrap();
        let repo=Repository::open(&f.path).unwrap();
        let data=collect(&repo,&repo.find_commit(m).unwrap(),Path::new("file"),&mut ReadBudget::new());
        assert_eq!(data.status,"shallow");assert!(data.contributors.is_empty());
        fs::remove_file(f.repo.path().join("shallow")).unwrap();
        let id=a.to_string();fs::remove_file(f.repo.path().join("objects").join(&id[..2]).join(&id[2..])).unwrap();
        let repo=Repository::open(&f.path).unwrap();
        assert_eq!(collect(&repo,&repo.find_commit(m).unwrap(),Path::new("file"),&mut ReadBudget::new()).status,"unavailable");
    }
    #[test]
    fn all_matching_changes_are_counted_but_examples_are_bounded_and_distinct_emails_stay_separate() {
        let f=Fixture::new();let base=f.commit("base", &[], &[]);let mut tip=base;
        for i in 0..12 {tip=f.commit(if i==0 {"A@test"} else {"a@test"}, &[("file",&i.to_string())], &[tip]);}
        let m=f.commit("m", &[("file","11")], &[base,tip]);let data=history(&f,m,"file");
        assert_eq!(emails(&data),["A@test","a@test"]);assert_eq!(data.contributors[1].changes,11);
        assert_eq!(data.contributors[1].examples.len(),3);assert_eq!(data.contributors[1].omitted_examples,8);
    }
}

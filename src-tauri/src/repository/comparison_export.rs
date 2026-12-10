//! On-demand metadata for the exact displayed comparison. Never scans the
//! worktree, fetches history, or substitutes HEAD for either pinned endpoint.
use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct ExportItem {
    old_path: Option<String>,
    new_path: Option<String>,
}
#[derive(Serialize, Clone)]
pub struct ItemCommit {
    commit: Option<String>,
    note: String,
}
#[derive(Serialize)]
pub struct ExportItemCommits { old: ItemCommit, new: ItemCommit }

type Signature = Option<(Oid, i32)>;
struct History<'a> {
    repo: &'a Repository,
    states: HashMap<(Oid, String), Signature>,
    answers: HashMap<(Oid, String), ItemCommit>,
    started: std::time::Instant,
    steps: usize,
}
impl History<'_> {
    fn state(&mut self, oid: Oid, path: &str) -> Result<Signature, String> {
        let key = (oid, path.to_string());
        if let Some(value) = self.states.get(&key) { return Ok(*value); }
        let tree = self.repo.find_commit(oid).and_then(|c| c.tree()).map_err(|e| e.message().to_string())?;
        let state = match tree.get_path(Path::new(path)) {
            Ok(entry) => Some((entry.id(), entry.filemode())),
            Err(e) if e.code() == git2::ErrorCode::NotFound => None,
            Err(e) => return Err(e.message().to_string()),
        };
        self.states.insert(key, state);
        Ok(state)
    }
    fn item(&mut self, endpoint: Option<Oid>, path: Option<&str>) -> ItemCommit {
        let Some(path) = path else { return ItemCommit { commit: None, note: "Absent".into() }; };
        let Some(mut oid) = endpoint else { return ItemCommit { commit: None, note: "Working tree (uncommitted)".into() }; };
        let mut visited = Vec::new();
        let result = loop {
            let key = (oid, path.to_string());
            if let Some(result) = self.answers.get(&key) { break result.clone(); }
            if self.steps >= 250_000 || self.started.elapsed() > Duration::from_secs(20) {
                break ItemCommit { commit: None, note: "Unavailable: local history analysis limit reached".into() };
            }
            self.steps += 1;
            visited.push(key);
            let state = match self.state(oid, path) {
                Ok(Some(state)) => state,
                Ok(None) => break ItemCommit { commit: None, note: "Absent".into() },
                Err(_) => break ItemCommit { commit: None, note: "Unavailable: required local history is missing".into() },
            };
            if state.1 == 0o160000 {
                break ItemCommit { commit: Some(state.0.to_string()), note: "Recorded submodule revision".into() };
            }
            if state.1 == 0o040000 {
                break ItemCommit { commit: None, note: "Folder; see its individual files".into() };
            }
            let commit = match self.repo.find_commit(oid) {
                Ok(commit) => commit,
                Err(_) => break ItemCommit { commit: None, note: "Unavailable: required local history is missing".into() },
            };
            // Follow a TREESAME parent, including an incoming merge parent. A
            // merge that simply imports a file is not its last content change.
            // When no parent has this state, this commit changed content/mode.
            let mut same = None;
            let mut missing = false;
            for parent in commit.parent_ids() {
                match self.state(parent, path) {
                    Ok(value) if value == Some(state) => { same = Some(parent); break; }
                    Ok(_) => (),
                    Err(_) => missing = true,
                }
            }
            if let Some(parent) = same { oid = parent; continue; }
            if missing {
                break ItemCommit { commit: None, note: "Unavailable: parent history is missing (possibly shallow)".into() };
            }
            break ItemCommit { commit: Some(oid.to_string()), note: "Last file content/mode change in this endpoint's history".into() };
        };
        for key in visited { self.answers.insert(key, result.clone()); }
        result
    }
}

fn pinned_commit(repo: &Repository, revision: Option<&str>) -> Result<Option<Oid>, String> {
    let Some(revision) = revision else { return Ok(None); };
    if revision.len() != 40 { return Err("Export requires the exact compared commit, not a moving branch name".into()); }
    let oid = Oid::from_str(revision).map_err(|e| e.message().to_string())?;
    repo.find_commit(oid).map_err(|e| e.message().to_string())?;
    Ok(Some(oid))
}

fn item_commits(repository_path: String, old_revision: Option<String>, new_revision: Option<String>, items: Vec<ExportItem>) -> Result<Vec<ExportItemCommits>, String> {
    validate_path(&repository_path)?;
    let repo = Repository::open(&repository_path).map_err(|e| e.message().to_string())?;
    let old = pinned_commit(&repo, old_revision.as_deref())?;
    let new = pinned_commit(&repo, new_revision.as_deref())?;
    for item in &items {
        for path in [item.old_path.as_deref(), item.new_path.as_deref()].into_iter().flatten() {
            if safe_relative_path(path)?.as_os_str().is_empty() { return Err("Export requires an item path".into()); }
        }
    }
    let mut history = History { repo: &repo, states: HashMap::new(), answers: HashMap::new(), started: std::time::Instant::now(), steps: 0 };
    Ok(items.iter().map(|item| ExportItemCommits {
        old: history.item(old, item.old_path.as_deref()),
        new: history.item(new, item.new_path.as_deref()),
    }).collect())
}

#[tauri::command]
pub async fn comparison_export_commits(repository_path: String, old_revision: Option<String>, new_revision: Option<String>, items: Vec<ExportItem>) -> Result<Vec<ExportItemCommits>, String> {
    off_main_thread(move || item_commits(repository_path, old_revision, new_revision, items)).await
}

#[cfg(test)]
#[path = "comparison_export_tests.rs"]
mod tests;

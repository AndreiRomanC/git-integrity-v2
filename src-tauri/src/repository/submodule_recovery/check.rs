//! On-demand review of the current project's index. No network, checkout or
//! index refresh during review. A failed check must never authorize a write.
use super::*;
use std::hash::{DefaultHasher, Hash, Hasher};

#[derive(Serialize, Debug)]
pub struct Row {
    pub(super) path: String,
    pub(super) state: &'static str,
    reason: &'static str,
    pub(super) action: Option<&'static str>,
    pub(super) expected: String,
    pub(super) token: Option<String>,
}

struct Project {
    parent: Repository,
    index: git2::Index,
    modules: HashMap<String, (String, String)>,
}

impl Project {
    fn open(root: &str) -> Result<Self, String> {
        validate_path(root)?;
        let parent = internal_submodule_repository(Path::new(root))?;
        let index = parent.index().map_err(|e| e.message().to_owned())?;
        let modules = registrations(Path::new(root)).unwrap_or_default();
        Ok(Self { parent, index, modules })
    }

    fn row(&self, root: &str, path: &str) -> Row {
        let mut row = Row {
            path: path.into(),
            state: "attention",
            reason: "",
            action: None,
            expected: String::new(),
            token: None,
        };
        if let Err(reason) = self.classify(root, path, &mut row) {
            row.state = "attention";
            row.reason = reason;
        }
        row
    }

    fn classify(&self, root: &str, path: &str, row: &mut Row) -> Result<(), &'static str> {
        let folder = checked_path(Path::new(root), path)?;
        let entry = self
            .index
            .get_path(Path::new(path), 0)
            .filter(|e| e.mode == 0o160000 && e.path == path.as_bytes())
            .ok_or("Unresolved submodule in the project index.")?;
        row.expected = entry.id.to_string();
        let (name, url) = self
            .modules
            .get(path)
            .ok_or("Missing or ambiguous entry in .gitmodules.")?;
        if regular_entry(&folder.join(".git"))?.is_some() {
            let child =
                internal_submodule_repository(&folder).map_err(|_| "Cannot verify the existing Git link.")?;
            return check_checkout(&child, entry.id, row);
        }
        let p = probe_in(&self.parent, &self.index, &self.modules, folder, path, false)?;
        match p.info.action {
            "repair" => {
                let saved = Repository::open(p.storage.ok_or("Missing Git storage.")?)
                    .map_err(|_| "Cannot verify the original checkout.")?;
                let workdir = saved
                    .workdir()
                    .and_then(|d| d.canonicalize().ok())
                    .ok_or("Cannot verify the saved working directory.")?;
                if p.folder.canonicalize().ok().as_ref() != Some(&workdir) {
                    return Err("Saved Git data points to another directory.");
                }
                check_checkout(&saved, entry.id, row)?;
                if row.state == "local" {
                    return Ok(());
                }
                row.state = "repairable";
                row.reason = "Restore only the missing .git link. Keep all files in place.";
            }
            "initialize" => {
                row.state = "missing";
                row.reason = "Empty or absent folder. Check out the project commit.";
            }
            _ => return Err(p.info.reason),
        }
        // Bind the review to the project, registration, effective local URL,
        // checkout type, and revision. This is a stale-review guard only.
        let config = self.parent.config().map_err(|_| "Cannot read project configuration.")?;
        let local = config.get_string(&format!("submodule.{name}.url")).ok();
        let head = self.parent.head().ok().and_then(|r| r.target());
        let mut hash = DefaultHasher::new();
        (
            root,
            path,
            head,
            name,
            url,
            local,
            &row.expected,
            p.info.state,
            p.info.action,
        )
            .hash(&mut hash);
        row.token = Some(format!("{:016x}", hash.finish()));
        row.action = Some(p.info.action);
        Ok(())
    }
}

fn check_checkout(child: &Repository, expected: Oid, row: &mut Row) -> Result<(), &'static str> {
    if child.state() != git2::RepositoryState::Clean || regular_entry(&child.path().join("index.lock"))?.is_some()
    {
        return Err("Git operation in progress or unresolved changes.");
    }
    let head = child
        .head()
        .and_then(|h| h.peel_to_commit())
        .map_err(|_| "Cannot verify the checked-out commit.")?;
    let mut options = git2::StatusOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(false)
        .exclude_submodules(true)
        .update_index(false);
    let status = child
        .statuses(Some(&mut options))
        .map_err(|_| "Cannot verify local changes.")?;
    if !status.is_empty() {
        row.state = "local";
        row.reason = "Staged, unstaged or untracked changes. Left untouched.";
    } else if head.id() != expected {
        return Err("Different commit checked out. Kept in place to protect local work.");
    } else {
        row.state = "healthy";
        row.reason = "Checked out at the project commit.";
    }
    Ok(())
}

pub(super) fn scan(root: &str) -> Result<Vec<Row>, String> {
    let start = Instant::now();
    let project = Project::open(root)?;
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for entry in project.index.iter().filter(|e| e.mode == 0o160000) {
        let path = std::str::from_utf8(&entry.path).map_err(|_| "Unsupported submodule path. Scan stopped.")?;
        if seen.insert(path.to_owned()) {
            rows.push(project.row(root, path));
        }
    }
    let eligible = rows.iter().filter(|r| r.action.is_some()).count();
    perf_log(
        &format!("scan_submodule_health: total={} eligible={eligible}", rows.len()),
        start.elapsed(),
    );
    Ok(rows)
}

// Called inside the same repository write lock as the single-item operation.
pub(in crate::repository) fn verify(root: &str, path: &str, action: &str, token: &str) -> Result<String, String> {
    let fresh = Project::open(root)?.row(root, path);
    if fresh.action != Some(action) || fresh.token.as_deref() != Some(token) {
        return Err("Skipped. The module or project changed after review. Scan again.".into());
    }
    Ok(fresh.expected)
}

#[tauri::command]
pub async fn scan_submodule_health(repository_path: String) -> Result<Vec<Row>, String> {
    off_main_thread(move || scan(&repository_path)).await
}

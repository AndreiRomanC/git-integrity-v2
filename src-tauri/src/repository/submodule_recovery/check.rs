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
            if row.state != "link_blocked" {
                row.state = "attention";
            }
            row.reason = reason;
        }
        row
    }

    fn classify(&self, root: &str, path: &str, row: &mut Row) -> Result<(), &'static str> {
        let folder = checked_path(Path::new(root), path)?;
        let linked = regular_entry(&folder.join(".git"))?.is_some();
        if !linked && populated(&folder)? {
            // Preserve a missing marker even if registration/identity checks fail.
            row.state = "link_blocked";
        }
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
        if linked {
            let child = internal_submodule_repository(&folder).map_err(|_| "Cannot verify the existing Git link.")?;
            let (head, dirty) = checkout_facts(&child)?;
            if dirty {
                row.state = "local";
                row.reason = "Staged, unstaged or untracked changes. Left untouched.";
            } else if head != entry.id {
                return Err("Different commit checked out. Kept in place to protect local work.");
            } else {
                row.state = "healthy";
                row.reason = "Checked out at the project commit.";
            }
            return Ok(());
        }
        let mut p = probe_in(&self.parent, &self.index, &self.modules, folder, path, false)?;
        // probe_in is also the individual Repair gate. Changes are context
        // for the review, never a reason to run checkout instead of reconnect.
        let mut saved_facts = None;
        match p.info.action {
            "repair" => {
                row.state = "link_blocked";
                saved_facts = Some(p.review_link()?);
                row.state = "repairable";
                row.reason = p.info.reason;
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
            saved_facts,
        )
            .hash(&mut hash);
        row.token = Some(format!("{:016x}", hash.finish()));
        row.action = Some(p.info.action);
        Ok(())
    }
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
    let repo = anonymized_repository_id(root);
    for row in rows.iter().filter(|r| r.state != "healthy" && r.state != "local") {
        perf_log(
            &format!(
                "submodule_review: repo={repo} module={} state={} action={} reason={}",
                anonymized_repository_id(&row.path),
                row.state,
                row.action.unwrap_or("none"),
                row.reason
            ),
            Duration::ZERO,
        );
    }
    let count = |state: &str| rows.iter().filter(|r| r.state == state).count();
    let eligible = rows.iter().filter(|r| r.action.is_some()).count();
    perf_log(
        &format!("scan_submodule_health: total={} eligible={eligible} repo={repo} repairable={} link_blocked={} initialize={} local={} attention={} healthy={}", rows.len(),
            count("repairable"), count("link_blocked"), count("missing"), count("local"), count("attention"), count("healthy")),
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

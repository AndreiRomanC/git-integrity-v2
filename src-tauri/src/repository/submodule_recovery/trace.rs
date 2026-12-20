//! Best effort, local-only evidence. Never authorizes a write. No file contents,
//! URLs or raw paths, and no worktree/status scan during normal navigation.
use super::*;

static NEXT: AtomicU64 = AtomicU64::new(1);

type Markers = HashMap<String, &'static str>;

fn marker(root: &Path, path: &str) -> &'static str {
    let Ok(folder) = checked_path(root, path) else {
        return "unknown";
    };
    match regular_entry(&folder.join(".git")) {
        Ok(Some(m)) if m.is_file() => "file",
        Ok(Some(m)) if m.is_dir() => "directory",
        Ok(None) => match (folder.is_dir(), populated(&folder)) {
            (false, Ok(false)) => "no_folder",
            (true, Ok(false)) => "empty",
            (true, Ok(true)) => "missing",
            _ => "unknown",
        },
        _ => "unknown",
    }
}

fn capture(root: &Path) -> Option<Markers> {
    let repo = internal_submodule_repository(root).ok()?;
    let index = repo.index().ok()?;
    let mut markers = HashMap::new();
    for entry in index.iter().filter(|e| e.mode == 0o160000) {
        let path = std::str::from_utf8(&entry.path).ok()?;
        markers.insert(path.to_owned(), marker(root, path));
    }
    Some(markers)
}

pub(in crate::repository) struct LinkTrace {
    root: PathBuf,
    context: String,
    before: Option<Markers>,
    phase: &'static str,
}

impl LinkTrace {
    // A single-module action must not read hundreds of sibling directories.
    pub(in crate::repository) fn one(root: &str, path: &str, operation: &'static str) -> impl Drop {
        struct One(PathBuf, String, String, &'static str);
        impl Drop for One {
            fn drop(&mut self) {
                let after = marker(&self.0, &self.1);
                perf_log(&format!("{} before={} after={after}", self.2, self.3), Duration::ZERO);
            }
        }
        let path = path.replace('\\', "/");
        let context = format!(
            "submodule_links: repo={} op={operation} module={}",
            anonymized_repository_id(root),
            anonymized_repository_id(&path)
        );
        let before = marker(Path::new(root), &path);
        One(root.into(), path, context, before)
    }

    pub(in crate::repository) fn start(root: &str, operation: &'static str) -> Self {
        let started = Instant::now();
        let context = format!(
            "submodule_links: repo={} op={operation} id={}",
            anonymized_repository_id(root),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let root = PathBuf::from(root);
        let before = capture(&root);
        if let Some(markers) = &before {
            for (path, state) in markers.iter().filter(|(_, s)| **s == "missing") {
                perf_log(
                    &format!(
                        "{context} phase=before module={} marker={state}",
                        anonymized_repository_id(path)
                    ),
                    Duration::ZERO,
                );
            }
        }
        perf_log(
            &format!(
                "{context} phase=before checked={} readable={}",
                before.as_ref().map_or(0, HashMap::len),
                before.is_some()
            ),
            started.elapsed(),
        );
        Self {
            root,
            context,
            before,
            phase: "start",
        }
    }

    // Distinguish an intentional deinit from an interrupted or incomplete
    // update. Aggregate the expected mass transitions to keep logs small.
    pub(in crate::repository) fn checkpoint(&self) {
        let start = Instant::now();
        if let Some(snapshot) = capture(&self.root) {
            let count = |state: &str| snapshot.values().filter(|s| **s == state).count();
            perf_log(
                &format!(
                    "{} checkpoint={} checked={} linked={} empty={} no_folder={} missing={} unknown={}",
                    self.context,
                    self.phase,
                    snapshot.len(),
                    count("file") + count("directory"),
                    count("empty"),
                    count("no_folder"),
                    count("missing"),
                    count("unknown")
                ),
                start.elapsed(),
            );
            for (path, _) in snapshot.iter().filter(|(_, s)| **s == "missing") {
                perf_log(
                    &format!(
                        "{} checkpoint={} module={} marker=missing",
                        self.context,
                        self.phase,
                        anonymized_repository_id(path)
                    ),
                    Duration::ZERO,
                );
            }
        }
    }

    // Mark the current operation before invoking Git, including early exits.
    pub(in crate::repository) fn phase(&mut self, phase: &'static str) {
        self.phase = phase;
        perf_log(&format!("{} phase={phase}", self.context), Duration::ZERO);
    }
}

impl Drop for LinkTrace {
    fn drop(&mut self) {
        let started = Instant::now();
        let context = format!("{} phase=after last_step={}", self.context, self.phase);
        let Some(after) = capture(&self.root) else {
            perf_log(&format!("{context} readable=false"), started.elapsed());
            return;
        };
        let mut changed = 0;
        if let Some(before) = &self.before {
            for (path, state) in &after {
                let old = before.get(path).copied().unwrap_or("not_in_index");
                if old != *state {
                    changed += 1;
                    perf_log(
                        &format!(
                            "{context} module={} before={old} after={state}",
                            anonymized_repository_id(path)
                        ),
                        Duration::ZERO,
                    );
                }
            }
            // Removing a gitlink from the parent (e.g. conversion to a folder)
            // is distinct from losing a marker while it remains registered.
            for (path, old) in before.iter().filter(|(p, _)| !after.contains_key(*p)) {
                changed += 1;
                perf_log(
                    &format!(
                        "{context} module={} before={old} after=not_in_index marker={}",
                        anonymized_repository_id(path),
                        marker(&self.root, path)
                    ),
                    Duration::ZERO,
                );
            }
        }
        perf_log(
            &format!(
                "{context} checked={} changed={changed} missing={} baseline={}",
                after.len(),
                after.values().filter(|s| **s == "missing").count(),
                self.before.is_some()
            ),
            started.elapsed(),
        );
    }
}

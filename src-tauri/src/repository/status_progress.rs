//! Optional Explorer feedback during a single, serial status read. The caller
//! owns the usual scan gate, epoch checks and publication of the *final* result.
use super::*;

type Rows = Vec<(String, String, bool)>;
const FIRST_BATCH: usize = 32;
const PREVIEW_LIMIT: usize = 2000;

// Re-reading the parent metadata for lots of small batches is noticeable
// on a warm filesystem. Aim for roughly two seconds of sequential work
// between opportunities to promote the newly opened folder.
fn next_batch_size(size: usize, elapsed: Duration) -> usize {
    let ms = elapsed.as_millis().max(1);
    ((size as u128 * 2000 / ms) as usize).clamp(FIRST_BATCH, 768)
}

// Changes to the module list or the ignore settings between batches
// invalidate the whole combined result, just like a change to the index.
type FileStamp = Option<(u64, std::time::SystemTime)>;

fn config_stamp(repo: &Repository) -> Option<[FileStamp; 3]> {
    fn stamp(path: PathBuf) -> Option<FileStamp> {
        match fs::metadata(path) {
            Ok(info) => Some(Some((info.len(), info.modified().ok()?))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(None),
            Err(_) => None,
        }
    }
    Some([
        stamp(repo.workdir()?.join(".gitmodules"))?,
        stamp(repo.commondir().join("config"))?,
        stamp(repo.path().join("config.worktree"))?,
    ])
}

#[derive(serde::Deserialize)]
pub struct Preview {
    channel: tauri::ipc::JavaScriptChannelId,
    folder: String,
    head: String,
    branch: String,
}

#[derive(Serialize)]
struct Update {
    phase: &'static str,
    total: usize,
    checked: Vec<String>,
    changes: Vec<Change>,
    count: usize,
}

pub(super) struct Progress {
    channel: tauri::ipc::Channel<Update>,
    head: String,
    branch: String,
}

// The only shared hint is the latest folder for each live channel. No file
// paths supplied by the UI are ever opened or used as Git pathspecs.
fn folders() -> &'static Mutex<HashMap<u32, String>> {
    static FOLDERS: OnceLock<Mutex<HashMap<u32, String>>> = OnceLock::new();
    FOLDERS.get_or_init(|| Mutex::new(HashMap::new()))
}

impl Preview {
    pub(super) fn attach(self, webview: tauri::Webview) -> Progress {
        let channel = self.channel.channel_on(webview);
        folders().lock().unwrap().insert(channel.id(), self.folder);
        Progress {
            channel,
            head: self.head,
            branch: self.branch,
        }
    }
}

impl Drop for Progress {
    fn drop(&mut self) {
        folders().lock().unwrap().remove(&self.channel.id());
    }
}

#[tauri::command]
pub fn prioritize_status_folder(channel_id: u32, folder: String) {
    if let Some(current) = folders().lock().unwrap().get_mut(&channel_id) {
        *current = folder;
    }
}

fn inside(child: &str, parent: &str) -> bool {
    child
        .strip_prefix(parent)
        .is_some_and(|suffix| suffix.starts_with('/'))
}

// Preserve index order within each group. A navigation request can reorder
// the remaining work, never add extra paths, skip a path or restart a scan.
fn take_batch(pending: &mut Vec<String>, folder: &str, limit: usize) -> (Vec<String>, usize) {
    let direct = |path: &str| {
        path == folder
            || inside(folder, path)
            || path.rsplit_once('/').map_or("", |(dir, _)| dir) == folder
    };
    pending.sort_by_key(|path| {
        if direct(path) {
            0
        } else if !folder.is_empty() && inside(path, folder) {
            1
        } else {
            2
        }
    });
    let visible = pending.iter().take_while(|path| direct(path)).count();
    let count = if visible == 0 {
        limit
    } else {
        visible.min(limit)
    };
    (
        pending.drain(..count.min(pending.len())).collect(),
        visible.min(count),
    )
}

// Literal paths from a fresh index only. Require a positive acknowledgement
// even for unchanged gitlinks. A missing, extra or duplicate row cannot be
// interpreted as clean. The normal unscoped reader handles unusual layouts.
fn read_batch(repo: &Repository, paths: &[String]) -> Option<Rows> {
    if paths.is_empty() {
        return None;
    }
    let mut options = worktree_status_options();
    options
        .disable_pathspec_match(true)
        .include_unmodified(true);
    let mut expected = HashSet::new();
    for path in paths {
        options.pathspec(path.as_str());
        expected.insert(path.as_str());
    }
    let statuses = repo.statuses(Some(&mut options)).ok()?;
    let mut changes = Vec::new();
    for entry in statuses.iter() {
        if !expected.remove(entry.path()?) {
            return None;
        }
        if !entry.status().is_empty() {
            changes.push(status_row(entry)?);
        }
    }
    expected.is_empty().then_some(changes)
}

impl Progress {
    fn send(
        &self,
        phase: &'static str,
        total: usize,
        checked: Vec<String>,
        changes: &Rows,
        previous: usize,
    ) {
        let count = previous + changes.len();
        let changes = changes
            .iter()
            .take(PREVIEW_LIMIT.saturating_sub(previous))
            .map(|(path, status, staged)| Change {
                path: path.clone(),
                status: status.clone(),
                staged: *staged,
            })
            .collect();
        // Closing the window or dropping the listener must never poison a scan.
        let _ = self.channel.send(Update {
            phase,
            total,
            checked,
            changes,
            count,
        });
    }

    fn same_head(&self, repo: &Repository) -> bool {
        let Ok(head) = repo.head() else {
            return false;
        };
        head.target()
            .is_some_and(|oid| oid.to_string() == self.head)
            && if self.branch.is_empty() {
                matches!(repo.head_detached(), Ok(true))
            } else {
                head.is_branch() && head.shorthand() == Some(&self.branch)
            }
    }

    pub(super) fn scan(
        &self,
        repo: &Repository,
        path: &str,
        request: &str,
        epoch: u64,
    ) -> Result<Rows, String> {
        let started = Instant::now();
        let id = anonymized_repository_id(path);
        let fallback = |reason: &str| {
            perf_log(
                &format!("status_progress: repo={id} phase=fallback reason={reason}"),
                started.elapsed(),
            );
            self.send("fallback", 0, vec![], &Vec::new(), 0);
            internal_statuses_observed(repo, None, request)
        };
        if self.head.is_empty() || repo.state() != git2::RepositoryState::Clean {
            return fallback("repository_state");
        }
        let Ok(stamp) = status_diagnostics::snapshot(repo, path) else {
            return fallback("no_snapshot");
        };
        let Some(config) = config_stamp(repo) else {
            return fallback("config");
        };
        let check = || {
            if status_cache_epoch(path) != epoch
                || repo.state() != git2::RepositoryState::Clean
                || config_stamp(repo) != Some(config)
                || !self.same_head(repo)
                || status_diagnostics::snapshot(repo, path).ok().as_ref() != Some(&stamp)
            {
                perf_log(
                    &format!("status_progress: repo={id} phase=discard reason=repository_changed"),
                    started.elapsed(),
                );
                return Err(STATUS_SNAPSHOT_SUPERSEDED.to_string());
            }
            Ok(())
        };
        check()?;
        let fallback = |reason: &str| {
            check()?;
            let result = fallback(reason)?;
            check()?;
            Ok(result)
        };
        let Ok(mut index) = repo.index() else {
            return fallback("index");
        };
        if index.read(true).is_err() || index.has_conflicts() {
            return fallback("index_state");
        }
        let mut pending = Vec::new();
        for entry in index.iter().filter(|e| e.mode == 0o160000) {
            let Ok(name) = String::from_utf8(entry.path) else {
                return fallback("path");
            };
            if name.is_empty()
                || name.contains(['\\', '\0'])
                || name.split('/').any(|p| matches!(p, "" | "." | ".."))
            {
                return fallback("path");
            }
            pending.push(name);
        }
        drop(index);
        let total = pending.len();
        if total == 0 {
            return fallback("no_gitlinks");
        }

        // A staged deletion or conversion of a module disappears from the
        // current index AND can be omitted by EXCLUDE_SUBMODULES. Check the
        // index against HEAD (no worktree traversal) before splitting the job.
        // Let the original reader handle transitions, including file/folder
        // rows sharing a path with a removed gitlink.
        let mut staged = worktree_status_options();
        staged.show(git2::StatusShow::Index);
        let Ok(deltas) = repo.statuses(Some(&mut staged)) else {
            return fallback("index_diff");
        };
        if deltas.iter().any(|entry| {
            entry.head_to_index().is_some_and(|delta| {
                delta.old_file().mode() == git2::FileMode::Commit
                    && delta.new_file().mode() != git2::FileMode::Commit
            })
        }) {
            return fallback("removed_gitlink");
        }
        // Exclusion can suppress staged pointer changes too. Take every
        // indexed gitlink exclusively from its complete, non-excluding batch.
        let mut options = worktree_status_options();
        options.exclude_submodules(true);
        let mut rows = {
            let gitlinks: HashSet<_> = pending.iter().map(String::as_str).collect();
            let Ok(statuses) = repo.statuses(Some(&mut options)) else {
                return fallback("parent");
            };
            statuses
                .iter()
                .filter_map(status_row)
                .filter(|(p, _, _)| !gitlinks.contains(p.as_str()))
                .collect::<Rows>()
        };
        check()?;
        let first = started.elapsed();
        perf_log(
            &format!(
                "status_progress: repo={id} phase=parent changes={} modules={total} serial=true",
                rows.len()
            ),
            first,
        );
        self.send("parent", total, vec![], &rows, 0);
        let mut limit = FIRST_BATCH;
        let mut batches = 0;
        while !pending.is_empty() {
            let folder = folders()
                .lock()
                .unwrap()
                .get(&self.channel.id())
                .cloned()
                .unwrap_or_default();
            let (batch, visible) = take_batch(&mut pending, &folder, limit);
            let step = Instant::now();
            let Some(changes) = read_batch(repo, &batch) else {
                return fallback("incomplete_batch");
            };
            check()?;
            batches += 1;
            let elapsed = step.elapsed();
            limit = next_batch_size(batch.len(), elapsed);
            if visible > 0 || batches == 1 || elapsed >= Duration::from_secs(2) {
                perf_log(
                    &format!("status_progress: repo={id} phase=batch checked={} total={total} visible={visible} size={} changes={}",
                        total - pending.len(), batch.len(), changes.len()),
                    elapsed,
                );
            }
            self.send("batch", total, batch, &changes, rows.len());
            rows.extend(changes);
        }
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        check()?;
        let elapsed = started.elapsed();
        perf_log(
            &format!(
                "status_progress: repo={id} phase=complete modules={total} batches={batches} changes={} staged={} untracked={} parent_ms={:.1} total_ms={:.1} {request}",
                rows.len(),
                rows.iter().filter(|r| r.2).count(),
                rows.iter().filter(|r| r.1 == "??").count(),
                first.as_secs_f64() * 1000.0,
                elapsed.as_secs_f64() * 1000.0
            ),
            elapsed,
        );
        Ok(rows)
    }
}

#[cfg(test)]
mod tests;

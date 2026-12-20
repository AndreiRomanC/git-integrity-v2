//! Create/attach a local tracking branch with native Git. Discarding local work
//! is a separate, explicitly confirmed attempt, bound to the inspected refs.
use super::*;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct DiscardConfirmation {
    repository_path: String,
    remote_branch: String,
    head_ref: String,
    head: String,
    remote_revision: String,
    local_revision: Option<String>,
    replaced_submodule_worktrees: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct CheckoutError {
    pub message: String,
    pub discard_confirmation: Option<DiscardConfirmation>,
    pub refresh_required: bool,
}

impl From<String> for CheckoutError {
    fn from(message: String) -> Self { Self { message, discard_confirmation: None, refresh_required: false } }
}

impl From<&str> for CheckoutError {
    fn from(message: &str) -> Self { message.to_string().into() }
}

impl CheckoutError {
    fn after_git(message: String) -> Self {
        Self { message, discard_confirmation: None, refresh_required: true }
    }
}

fn failure_category(message: &str) -> &'static str {
    let text = message.to_ascii_lowercase();
    if text.contains("populated submodule folders") { "submodule-replacement" }
    else if (text.contains("local changes") || text.contains("untracked working tree"))
        && (text.contains("would be overwritten by") || text.contains("would be removed by")) {
        "local-changes"
    } else if text.contains("index.lock") || text.contains("cannot lock ref") { "git-lock" }
    else if text.contains("already used by worktree") || text.contains("already checked out") { "branch-in-use" }
    else if text.contains("filename too long") { "filename-too-long" }
    else if text.contains("permission") || text.contains("access is denied") { "access-denied" }
    else if text.contains("timed out") { "timeout" }
    else if text.contains("already tracks") || text.contains("has no upstream") { "upstream-mismatch" }
    else if text.contains("current merge/rebase") { "unfinished-operation" }
    else if text.contains("since the warning") { "stale-confirmation" }
    else { "git-error" }
}

fn inspect(path: &str, remote_branch: &str, local_name: &str) -> Result<DiscardConfirmation, String> {
    let repo = internal_repository(path)?;
    if repo.path().join("index.lock").try_exists().map_err(|e| format!("Cannot check Git index lock: {e}"))? {
        return Err("Git index is locked (index.lock). Finish the other Git operation or recover a confirmed stale lock before switching. The lock was not removed.".into());
    }
    if repo.state() != git2::RepositoryState::Clean {
        return Err("Finish or abort the current merge/rebase/cherry-pick before switching branches. Nothing was changed.".into());
    }
    let remote = repo.find_reference(&format!("refs/remotes/{remote_branch}"))
        .map_err(|_| format!("Remote branch \"{remote_branch}\" is not known locally. Fetch first, then try again."))?
        .peel_to_commit().map_err(|e| format!("Cannot resolve {remote_branch}: {}", e.message()))?.id().to_string();
    let local_revision = match repo.find_branch(local_name, BranchType::Local) {
        Ok(branch) => {
            let upstream = branch.upstream().ok().and_then(|b| b.get().name().map(str::to_string));
            match upstream {
                Some(ref name) if name == &format!("refs/remotes/{remote_branch}") => {}
                Some(name) => return Err(format!("Local branch \"{local_name}\" already tracks {}. It was not changed. Create a different local branch name if you want to track {remote_branch}.", name.strip_prefix("refs/remotes/").unwrap_or(&name))),
                None => return Err(format!("Local branch \"{local_name}\" already exists but has no upstream. It was not changed. Switch to that local branch directly, or configure its upstream explicitly before using {remote_branch}.")),
            }
            Some(branch.get().peel_to_commit().map_err(|e| e.message().to_string())?.id().to_string())
        }
        Err(e) if e.code() == git2::ErrorCode::NotFound => None,
        Err(e) => return Err(e.message().to_string()),
    };
    let head = repo.head().map_err(|e| e.message().to_string())?;
    let head_revision = head.peel_to_commit().map_err(|e| e.message().to_string())?.id().to_string();
    let replaced_submodule_worktrees = replaced_submodule_worktrees(&repo, &head_revision, local_revision.as_ref().unwrap_or(&remote))?;
    Ok(DiscardConfirmation {
        repository_path: path.into(), remote_branch: remote_branch.into(),
        head_ref: head.name().unwrap_or("HEAD").into(),
        head: head_revision,
        remote_revision: remote, local_revision, replaced_submodule_worktrees,
    })
}

// Even without --force/--recurse-submodules, Git can replace a populated
// gitlink directory with a regular file. Inspect only tree/index modes and
// the affected directory entries: no recursive child status scan is needed.
fn replaced_submodule_worktrees(repo: &Repository, head: &str, target: &str) -> Result<Vec<String>, String> {
    let read_tree = |revision: &str| repo.revparse_single(revision).and_then(|o| o.peel_to_tree()).map_err(|e| e.message().to_string());
    let head_tree = read_tree(head)?;
    let target_tree = read_tree(target)?;
    let mut candidates = HashSet::new();
    let diff = repo.diff_tree_to_tree(Some(&head_tree), Some(&target_tree), None).map_err(|e| e.message().to_string())?;
    for delta in diff.deltas() {
        if delta.old_file().mode() == git2::FileMode::Commit && delta.new_file().mode() != git2::FileMode::Commit {
            if let Some(path) = delta.old_file().path() { candidates.insert(path.to_path_buf()); }
        }
    }
    // Include newly staged gitlinks and staged removals of old gitlinks.
    let index = repo.index().map_err(|e| e.message().to_string())?;
    let diff = repo.diff_tree_to_index(Some(&target_tree), Some(&index), None).map_err(|e| e.message().to_string())?;
    for delta in diff.deltas() {
        if delta.new_file().mode() == git2::FileMode::Commit && delta.old_file().mode() != git2::FileMode::Commit {
            if let Some(path) = delta.new_file().path() { candidates.insert(path.to_path_buf()); }
        }
    }
    let workdir = repo.workdir().ok_or("Switching branches requires a working tree")?;
    let mut populated = Vec::new();
    for relative in candidates {
        let name = relative.to_str().ok_or("Cannot safely describe a submodule path that is not UTF-8")?;
        let absolute = workdir.join(safe_relative_path(name)?);
        match fs::symlink_metadata(&absolute) {
            Ok(metadata) if metadata.is_dir() => {
                let mut entries = fs::read_dir(&absolute).map_err(|e| format!("Cannot inspect submodule folder {name}: {e}"))?;
                if entries.next().transpose().map_err(|e| format!("Cannot inspect submodule folder {name}: {e}"))?.is_some() {
                    populated.push(name.replace('\\', "/"));
                }
            }
            Ok(_) => {},
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {},
            Err(e) => return Err(format!("Cannot inspect submodule folder {name}: {e}")),
        }
    }
    populated.sort();
    Ok(populated)
}

pub(super) fn checkout(path: String, remote_branch: String, confirmation: Option<DiscardConfirmation>) -> Result<RemoteTrackingCheckoutResult, CheckoutError> {
    let started = Instant::now();
    let discard = confirmation.is_some();
    let result = checkout_inner(&path, remote_branch.trim(), confirmation);
    perf_log(&format!("remote_branch_checkout: repo={} phase=total discard_local_changes={discard} result={} force_available={} reason={}",
        anonymized_repository_id(&path), if result.is_ok() { "ok" } else { "error" },
        result.as_ref().err().is_some_and(|e| e.discard_confirmation.is_some()),
        result.as_ref().err().map(|e| failure_category(&e.message)).unwrap_or("none")), started.elapsed());
    result
}

fn checkout_inner(path: &str, remote_branch: &str, confirmation: Option<DiscardConfirmation>) -> Result<RemoteTrackingCheckoutResult, CheckoutError> {
    validate_path(path)?;
    let Some((remote, local)) = remote_branch.split_once('/') else {
        return Err("Select a remote branch such as origin/feature-name.".into());
    };
    if remote.is_empty() || local.is_empty() || remote_branch.ends_with("/HEAD")
        || !git2::Reference::is_valid_name(&format!("refs/remotes/{remote_branch}")) {
        return Err("Select a valid remote branch, not the remote HEAD pointer.".into());
    }
    let queued = Instant::now();
    let lock_handle = repo_write_lock(path);
    let _lock = lock_handle.lock().unwrap();
    log_repo_write_lock_acquired(path, "checkout_remote_tracking_branch", queued.elapsed());
    let inspected_at = Instant::now();
    let inspected = inspect(path, remote_branch, local);
    perf_log(&format!("remote_branch_checkout: repo={} phase=inspect result={} reason={} replaced_submodule_folders={}",
        anonymized_repository_id(path), if inspected.is_ok() { "ok" } else { "error" },
        inspected.as_ref().err().map(|e| failure_category(e)).unwrap_or("none"),
        inspected.as_ref().map(|s| s.replaced_submodule_worktrees.len()).unwrap_or(0)), inspected_at.elapsed());
    let before = inspected?;
    if confirmation.as_ref().is_some_and(|approved| approved != &before) {
        return Err("Repository, HEAD, target branch or upstream changed since the warning. Nothing was discarded. Reopen the branch action.".into());
    }
    if confirmation.is_none() && !before.replaced_submodule_worktrees.is_empty() {
        return Err(CheckoutError {
            message: format!("Populated submodule folders may be removed or replaced by this checkout: {}. Confirm discarding local work before continuing.", before.replaced_submodule_worktrees.join(", ")),
            discard_confirmation: Some(before), refresh_required: false,
        });
    }
    let _links = submodule_recovery::LinkTrace::start(path, "remote_checkout");
    let created = before.local_revision.is_none();
    let target_revision = before.local_revision.as_ref().unwrap_or(&before.remote_revision).clone();
    let discard = confirmation.is_some();
    perf_log(&format!("remote_branch_checkout: repo={} phase=preflight action={} discard_local_changes={discard} target={target_revision} engine=git-cli recursive=false",
        anonymized_repository_id(path), if created { "create-and-switch" } else { "switch-existing" }), Duration::ZERO);

    // Let Git create the branch AND attach HEAD together. No branch or upstream
    // is written in advance of a checkout that might be refused. Never -C/-B:
    // an existing local branch keeps its own commits, even when ahead/behind.
    let remote_ref = format!("refs/remotes/{remote_branch}");
    let mut args = vec!["switch", "--no-recurse-submodules"];
    // --force also permits replacing an untracked blocking path after consent.
    // --discard-changes alone can still refuse that case on installed Git.
    if discard { args.push("--force"); }
    else { args.push("--no-overwrite-ignore"); }
    if created { args.extend(["--track", "-c", local, "--", &remote_ref]); }
    else { args.extend(["--", local]); }
    let git_started = Instant::now();
    let switched = git(path, &args);
    // Even a hook, filesystem failure or interruption may follow partial work.
    // Never automatically roll back, retry with force, or reuse old status.
    invalidate_git_metadata(path);
    invalidate_submodule_sync(path);
    perf_log(&format!("remote_branch_checkout: repo={} phase=git-switch result={} reason={} discard_local_changes={discard}",
        anonymized_repository_id(path), if switched.is_ok() { "ok" } else { "error" },
        switched.as_ref().err().map(|e| failure_category(e)).unwrap_or("none")), git_started.elapsed());
    if let Err(detail) = switched {
        let can_discard = !discard && failure_category(&detail) == "local-changes"
            && inspect(path, remote_branch, local).ok().as_ref() == Some(&before);
        return Err(CheckoutError {
            message: format!("Could not switch to local branch \"{local}\" tracking {remote_branch}.\n\n{detail}"),
            discard_confirmation: can_discard.then_some(before),
            // Protected refusals are known to have left refs/work unchanged.
            // Other errors (including a failing post-checkout hook) may follow
            // a successful switch, so the UI must reload before reporting them.
            refresh_required: !can_discard,
        });
    }
    let after = inspect(path, remote_branch, local).map_err(CheckoutError::after_git)?;
    if after.head_ref != format!("refs/heads/{local}") || after.head != target_revision {
        return Err(CheckoutError::after_git("Git finished, but the expected local branch and commit could not be verified. Refresh and inspect the repository before continuing; no automatic retry was made.".into()));
    }
    perf_log(&format!("remote_branch_checkout: repo={} phase=verified created={created} attached=true upstream_verified=true revision={}", anonymized_repository_id(path), after.head), Duration::ZERO);
    Ok(RemoteTrackingCheckoutResult { branch: local.into(), upstream: remote_branch.into(), revision: after.head, created })
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture { root: std::path::PathBuf, target: String }
    impl Fixture {
        fn new() -> Self {
            let id = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let root = std::env::temp_dir().join(format!("gdd-remote-checkout-{id}"));
            fs::create_dir_all(&root).unwrap();
            let mut f = Self { root, target: String::new() };
            f.git(&["init", "-b", "main"]);
            f.git(&["config", "user.name", "Checkout Test"]);
            f.git(&["config", "user.email", "checkout@example.test"]);
            f.write("file.txt", "base\n"); f.write("keep.txt", "keep\n");
            f.write(".gitignore", "collision.txt\n");
            f.git(&["add", "."]); f.git(&["commit", "-m", "Base"]);
            f.git(&["switch", "-c", "incoming"]);
            f.write("file.txt", "incoming\n"); f.write("collision.txt", "incoming new\n");
            f.git(&["add", "-f", "."]); f.git(&["commit", "-m", "Incoming"]);
            f.target = f.git(&["rev-parse", "HEAD"]);
            f.git(&["switch", "main"]);
            f.git(&["remote", "add", "team", "https://example.invalid/no-network-required.git"]);
            f.git(&["update-ref", "refs/remotes/team/feature/test", &f.target]);
            f.git(&["branch", "-D", "incoming"]);
            f
        }
        fn git(&self, args: &[&str]) -> String { Self::at(&self.root, args) }
        fn at(path: &Path, args: &[&str]) -> String {
            let output = Command::new("git").arg("-C").arg(path).args(args).env("LC_ALL", "C").output().unwrap();
            assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }
        fn write(&self, path: &str, data: &str) { fs::write(self.root.join(path), data).unwrap(); }
        fn checkout(&self, approved: Option<DiscardConfirmation>) -> Result<RemoteTrackingCheckoutResult, CheckoutError> {
            checkout(self.root.to_string_lossy().into(), "team/feature/test".into(), approved)
        }
        fn no_target_branch(&self) {
            assert!(Repository::open(&self.root).unwrap().find_branch("feature/test", BranchType::Local).is_err());
            assert!(!self.git(&["config", "--list"]).contains("branch.feature/test."));
        }
    }
    impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.root); } }

    #[test]
    fn remote_checkout_creates_tracks_non_origin_and_preserves_unrelated_staging() {
        let f = Fixture::new();
        f.write("keep.txt", "staged\n"); f.git(&["add", "keep.txt"]);
        f.write("keep.txt", "unstaged\n"); f.write("loose.txt", "keep local\n");
        let staged = f.git(&["rev-parse", ":keep.txt"]);
        let result = f.checkout(None).unwrap();
        assert!(result.created); assert_eq!(result.revision, f.target);
        assert_eq!(f.git(&["symbolic-ref", "--short", "HEAD"]), "feature/test");
        assert_eq!(f.git(&["rev-parse", "--abbrev-ref", "@{upstream}"]), "team/feature/test");
        assert_eq!(f.git(&["rev-parse", ":keep.txt"]), staged);
        assert_eq!(fs::read_to_string(f.root.join("keep.txt")).unwrap(), "unstaged\n");
        assert_eq!(fs::read_to_string(f.root.join("loose.txt")).unwrap(), "keep local\n");
    }

    #[test]
    fn remote_checkout_refusal_creates_nothing_and_discard_requires_explicit_confirmation() {
        for staged in [false, true] {
            let f = Fixture::new(); f.write("file.txt", "local edit\n");
            if staged { f.git(&["add", "file.txt"]); }
            f.write("loose.txt", "keep local\n");
            let refs = f.git(&["show-ref"]); let index = f.git(&["write-tree"]);
            let error = f.checkout(None).unwrap_err();
            assert!(error.message.contains("would be overwritten"), "{}", error.message);
            f.no_target_branch(); assert_eq!(f.git(&["show-ref"]), refs); assert_eq!(f.git(&["write-tree"]), index);
            assert_eq!(fs::read_to_string(f.root.join("file.txt")).unwrap(), "local edit\n");
            let approved = error.discard_confirmation.expect("local edits permit a separately confirmed discard");
            let result = f.checkout(Some(approved)).unwrap();
            assert!(result.created); assert_eq!(result.revision, f.target);
            assert_eq!(f.git(&["symbolic-ref", "--short", "HEAD"]), "feature/test");
            assert_eq!(fs::read_to_string(f.root.join("file.txt")).unwrap(), "incoming\n");
            assert_eq!(fs::read_to_string(f.root.join("loose.txt")).unwrap(), "keep local\n");
            assert!(f.git(&["diff", "--cached", "--name-only"]).is_empty());
        }
    }

    #[test]
    fn remote_checkout_untracked_and_ignored_obstructions_need_confirmation() {
        for ignored in [false, true] {
            let f = Fixture::new();
            if !ignored { f.write(".gitignore", ""); f.git(&["commit", "-am", "Stop ignoring collision"]); }
            f.write("collision.txt", "local collision\n");
            let error = f.checkout(None).unwrap_err();
            f.no_target_branch();
            assert_eq!(fs::read_to_string(f.root.join("collision.txt")).unwrap(), "local collision\n");
            let approved = error.discard_confirmation.expect(&error.message);
            f.checkout(Some(approved)).unwrap();
            assert_eq!(fs::read_to_string(f.root.join("collision.txt")).unwrap(), "incoming new\n");
        }
    }

    #[test]
    fn remote_checkout_existing_local_commits_are_never_reset_even_when_discarding() {
        let f = Fixture::new(); f.checkout(None).unwrap();
        f.write("file.txt", "local committed\n"); f.git(&["commit", "-am", "Local branch commit"]);
        let local = f.git(&["rev-parse", "HEAD"]);
        f.git(&["switch", "main"]); f.write("file.txt", "discard only this edit\n");
        let approval = f.checkout(None).unwrap_err().discard_confirmation.unwrap();
        let result = f.checkout(Some(approval)).unwrap();
        assert!(!result.created); assert_eq!(result.revision, local);
        assert_eq!(f.git(&["rev-parse", "HEAD"]), local);
        assert_eq!(f.git(&["rev-parse", "team/feature/test"]), f.target);
        assert_eq!(fs::read_to_string(f.root.join("file.txt")).unwrap(), "local committed\n");
    }

    #[test]
    fn remote_checkout_locks_and_unfinished_merges_never_offer_forced_retry() {
        for state_file in ["index.lock", "MERGE_HEAD"] {
            let f = Fixture::new(); let refs = f.git(&["show-ref"]);
            f.write(&format!(".git/{state_file}"), &format!("{}\n", f.target));
            let error = f.checkout(None).unwrap_err();
            assert!(error.discard_confirmation.is_none(), "{}", error.message);
            assert_eq!(f.git(&["show-ref"]), refs); f.no_target_branch();
            assert!(f.root.join(format!(".git/{state_file}")).exists(), "never remove Git locks or merge state");
        }
    }

    #[test]
    fn remote_checkout_confirmation_rejects_changed_head_source_and_local_target() {
        for change in ["head", "source", "local"] {
            let f = Fixture::new(); f.write("file.txt", "local edit\n");
            let approved = f.checkout(None).unwrap_err().discard_confirmation.unwrap();
            match change {
                "head" => { f.git(&["branch", "other", "HEAD"]); f.git(&["symbolic-ref", "HEAD", "refs/heads/other"]); }
                "source" => { f.git(&["update-ref", "refs/remotes/team/feature/test", "HEAD"]); }
                _ => { f.git(&["branch", "--track", "feature/test", "team/feature/test"]); }
            }
            let refs = f.git(&["show-ref"]); let index = f.git(&["write-tree"]);
            let error = f.checkout(Some(approved)).unwrap_err();
            assert!(error.message.contains("since the warning"), "{}", error.message);
            assert!(error.discard_confirmation.is_none());
            assert_eq!(f.git(&["show-ref"]), refs); assert_eq!(f.git(&["write-tree"]), index);
            assert_eq!(fs::read_to_string(f.root.join("file.txt")).unwrap(), "local edit\n");
        }
    }

    #[test]
    fn remote_checkout_respects_other_worktrees() {
        let f = Fixture::new(); f.checkout(None).unwrap(); f.git(&["switch", "main"]);
        let other = f.root.join("other-worktree");
        f.git(&["worktree", "add", other.to_str().unwrap(), "feature/test"]);
        let error = f.checkout(None).unwrap_err();
        assert!(error.discard_confirmation.is_none());
        assert_eq!(f.git(&["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(Fixture::at(&other, &["symbolic-ref", "--short", "HEAD"]), "feature/test");
    }

    #[test]
    fn remote_checkout_hook_failure_reports_changed_state_without_force_or_rollback() {
        let f = Fixture::new();
        f.write(".git/hooks/post-checkout", "#!/bin/sh\necho 'test hook failed after checkout' >&2\nexit 1\n");
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(f.root.join(".git/hooks/post-checkout"), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let error = f.checkout(None).unwrap_err();
        assert!(error.refresh_required);
        assert!(error.discard_confirmation.is_none());
        assert!(error.message.contains("test hook failed"), "{}", error.message);
        assert_eq!(f.git(&["symbolic-ref", "--short", "HEAD"]), "feature/test");
        assert_eq!(f.git(&["rev-parse", "HEAD"]), f.target);
        assert_eq!(f.git(&["rev-parse", "--abbrev-ref", "@{upstream}"]), "team/feature/test");
    }

    #[test]
    fn remote_checkout_never_recurses_into_dirty_submodule_worktrees() {
        let f = Fixture::new(); let source = f.root.join("child-source");
        fs::create_dir_all(&source).unwrap();
        Fixture::at(&source, &["init", "-b", "main"]);
        Fixture::at(&source, &["config", "user.name", "Test"]);
        Fixture::at(&source, &["config", "user.email", "test@example.test"]);
        fs::write(source.join("child.txt"), "one\n").unwrap();
        Fixture::at(&source, &["add", "."]); Fixture::at(&source, &["commit", "-m", "One"]);
        f.git(&["-c", "protocol.file.allow=always", "submodule", "add", source.to_str().unwrap(), "dep"]);
        f.git(&["commit", "-am", "Add submodule"]);
        let base = f.git(&["rev-parse", "HEAD"]); let child = f.root.join("dep");
        let child_head = Fixture::at(&child, &["rev-parse", "HEAD"]);
        Fixture::at(&child, &["config", "user.name", "Test"]); Fixture::at(&child, &["config", "user.email", "test@example.test"]);
        fs::write(child.join("child.txt"), "two\n").unwrap();
        Fixture::at(&child, &["commit", "-am", "Two"]);
        let next_child = Fixture::at(&child, &["rev-parse", "HEAD"]);
        f.git(&["add", "dep"]); f.write("file.txt", "remote change\n");
        f.git(&["commit", "-am", "Update submodule"]);
        f.git(&["update-ref", "refs/remotes/team/feature/test", "HEAD"]);
        f.git(&["reset", "--hard", &base]); Fixture::at(&child, &["reset", "--hard", &child_head]);
        fs::write(child.join("child.txt"), "precious child edits\n").unwrap();
        f.git(&["config", "submodule.recurse", "true"]); f.write("file.txt", "discard parent edit\n");
        let approved = f.checkout(None).unwrap_err().discard_confirmation.unwrap();
        f.checkout(Some(approved)).unwrap();
        assert_eq!(f.git(&["rev-parse", ":dep"]), next_child);
        assert_eq!(Fixture::at(&child, &["rev-parse", "HEAD"]), child_head);
        assert_eq!(fs::read_to_string(child.join("child.txt")).unwrap(), "precious child edits\n");
    }

    #[test]
    fn remote_checkout_requires_consent_before_replacing_populated_submodule_folders() {
        for layout in ["file", "folder", "ancestor-file", "staged-gitlink"] {
            let f = Fixture::new();
            let module_path = if layout == "ancestor-file" { "nested/dep" } else { "dep" };
            let source = f.root.join("child-source"); fs::create_dir_all(&source).unwrap();
            Fixture::at(&source, &["init", "-b", "main"]);
            Fixture::at(&source, &["config", "user.name", "Test"]);
            Fixture::at(&source, &["config", "user.email", "test@example.test"]);
            fs::write(source.join("child.txt"), "child base\n").unwrap();
            Fixture::at(&source, &["add", "."]); Fixture::at(&source, &["commit", "-m", "Child"]);
            f.git(&["switch", "-c", "conversion"]);
            let replacement = if layout == "folder" {
                fs::create_dir(f.root.join("dep")).unwrap(); "dep/child.txt"
            } else if layout == "ancestor-file" { "nested" } else { "dep" };
            f.write(replacement, "incoming replacement\n"); f.git(&["add", replacement]);
            f.git(&["commit", "-m", "Replace module"]);
            f.git(&["update-ref", "refs/remotes/team/feature/test", "HEAD"]);
            f.git(&["switch", "main"]);
            f.git(&["-c", "protocol.file.allow=always", "submodule", "add", source.to_str().unwrap(), module_path]);
            if layout != "staged-gitlink" { f.git(&["commit", "-am", "Add module"]); }
            let child_file = f.root.join(module_path).join("child.txt");
            fs::write(&child_file, "precious child edit\n").unwrap();
            let head = f.git(&["rev-parse", "HEAD"]); let index = f.git(&["write-tree"]);
            let error = f.checkout(None).unwrap_err();
            assert!(!error.refresh_required); f.no_target_branch();
            assert_eq!(f.git(&["rev-parse", "HEAD"]), head); assert_eq!(f.git(&["write-tree"]), index);
            assert_eq!(fs::read_to_string(&child_file).unwrap(), "precious child edit\n");
            let consent = error.discard_confirmation.unwrap();
            assert_eq!(consent.replaced_submodule_worktrees, vec![module_path.to_string()]);
            f.checkout(Some(consent)).unwrap();
            assert_eq!(fs::read_to_string(f.root.join(replacement)).unwrap(), "incoming replacement\n");
        }
    }
}

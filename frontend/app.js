window.GitDrillDownStartup?.preparing();

// Every command that mutates the repository (index, HEAD, branches, stashes,
// submodules, remotes, files on disk...) is refused centrally, right here,
// while state.statusReady is false — right after opening a repository,
// before its background status fetch completes. This used to be a manual
// `if (!state.statusReady) ...` check duplicated at the top of every
// individual action's own function; several were missing it entirely
// (delete, folder-scoped commit, stash actions, some branch/submodule
// actions) simply because nothing forced every future one to remember it.
// One list here, checked once, covers every call site — present and future —
// without relying on each new mutating action to add its own copy.
const MUTATING_COMMANDS = new Set([
  'restore_selected_from_head', 'trash_local_items', 'stage_files', 'unstage_files', 'stage_all', 'commit_files', 'commit_staged', 'commit_path', 'recover_index_lock',
  'remove_git_path', 'delete_local_path', 'switch_branch', 'checkout_remote_tracking_branch', 'create_branch', 'create_branch_at_commit', 'checkout_commit', 'rename_branch', 'delete_branch',
  'stash_changes', 'stash_file', 'apply_stash', 'pop_stash', 'drop_stash', 'restore_stash_paths', 'abort_stash_conflict',
  'restore_file', 'restore_remote_file', 'restore_folder', 'restore_exact_checkpoint', 'restore_exact_checkpoint_branch', 'clean_branch_from_upstream', 'reset_current_branch', 'add_submodule', 'init_submodule', 'repair_submodule_link', 'switch_submodule_version', 'reset_submodule', 'reset_submodule_branch_to_upstream', 'change_submodule_url',
  'commit_submodule', 'push_submodule', 'pull_submodule', 'force_push_submodule', 'fetch_submodule',
  'create_submodule_branch', 'merge_branch', 'apply_submodule_merge_revision', 'open_merge_tool', 'resolve_conflict', 'complete_merge', 'abort_merge',
  'sync_repository', 'publish_branch', 'combine_local_commits', 'fetch_remote', 'fetch_all_remotes', 'fetch_project', 'write_text_file', 'run_git_command', 'run_terminal_command',
]);
// While an embedded Terminal command is running, every mutation *and* switching to
// a different repository (which would otherwise let that command's delayed
// result try to reload/affect a repository the user isn't even looking at
// anymore) are refused the same centralized way. The two console commands are
// excluded here deliberately — runTerminalFromConsole's own check is what
// actually prevents a second console command from starting, before this
// wrapper is ever reached; blocking it here too would just refuse the
// legitimate call that's about to set consoleCommandRunning in the first place.
const REPO_SWITCH_COMMANDS = new Set(['load_repository', 'open_repository_fast']);
const EMBEDDED_CONSOLE_COMMANDS = new Set(['run_git_command', 'run_terminal_command']);
const STAGING_COMMANDS = new Set(['stage_files', 'unstage_files', 'stage_all']);
const RECOVER_ON_MUTATION_ERROR = new Set(['merge_branch', 'apply_submodule_merge_revision', 'resolve_conflict', 'open_merge_tool', 'complete_merge', 'abort_merge', 'stash_changes', 'stash_file', 'apply_stash', 'pop_stash', 'restore_stash_paths', 'abort_stash_conflict']);
// Measure the whole frontend -> Tauri -> frontend round trip, not just the
// backend phases that individual commands happen to log. Only slow calls and
// failures are recorded so ordinary navigation does not flood the diagnostic
// file. Arguments are deliberately excluded: they can contain repository
// paths, commit messages or credentials and are not needed to identify which
// command is slow. frontend_perf_log itself is excluded to avoid recursive
// logging.
const SLOW_INVOKE_LOG_THRESHOLD_MS = 250;
const DIAGNOSTIC_COMMANDS = new Set(['commit_staged', 'commit_files', 'commit_path', 'stage_files', 'unstage_files', 'stage_all', 'refresh_status', 'compare_file_contents', 'entry_details', 'entry_last_commit', 'open_repository_fast', 'load_repository', 'load_directory', 'capture_repository_return', 'resume_repository_return']);
for (const command of ['compare_git_revisions_directory', 'compare_git_revisions_file_list', 'compare_submodule_revisions_directory', 'compare_submodule_revisions_file_list', 'compare_github_module_revisions_directory', 'compare_github_module_revisions_file_list', 'compare_workspace_revision', 'submodule_comparison_details']) DIAGNOSTIC_COMMANDS.add(command);
for (const command of ['push_submodule_preview', 'open_status_check_url']) DIAGNOSTIC_COMMANDS.add(command);
for (const command of ['refresh_navigation_status', 'submodule_folder_status']) DIAGNOSTIC_COMMANDS.add(command);
DIAGNOSTIC_COMMANDS.add('inspect_submodule_checkout');
for (const command of ['stash_changes', 'stash_file', 'apply_stash', 'pop_stash', 'restore_stash_paths', 'drop_stash', 'abort_stash_conflict', 'stash_entry_details']) DIAGNOSTIC_COMMANDS.add(command);
let diagnosticRequestSequence = 0;
let inFlightRepositoryWrites = 0;
let inFlightBackendRequests = 0;
const ACTIVITY_OBSERVERS = new Set(['active_git_commands', 'recent_git_commands', 'stop_git_command', 'frontend_perf_log', 'comparison_diagnostic_log']);
// Match only this backend precondition, never a network/push error mentioning
// HEAD incidentally. The request still rejects and the Push button stays off.
function detachedPushPreviewBlocked(command, error) {
  return command === 'push_submodule_preview' && /^Push unavailable — detached HEAD at [0-9a-f]{8}\./.test(String(error?.message || error));
}
// Only fixed categories leave this function. A Git error can contain an
// entire command, credential, email, path or branch name.
function diagnosticErrorCategory(error, command = '') {
  const text = String(error?.message || error).toLowerCase();
  for (const category of ['validation', 'launch', 'wait', 'exit']) {
    if (text.startsWith(`[check-link:${category}]`)) return `check-link-${category}`;
  }
  if (command.includes('stash')) {
    if (text.startsWith('cannot apply the complete stash because this repository already has uncommitted work')) return 'stash-blocked-dirty-tree';
    if (text.startsWith("cannot restore because '") && text.includes('already has uncommitted work')) return 'stash-blocked-local-changes';
    if (text.startsWith("cannot restore '") && text.includes('because an untracked file is already there')) return 'stash-blocked-untracked';
    if (text.startsWith("cannot restore '") && text.includes('because an ignored file is already there')) return 'stash-blocked-ignored';
    if (text.startsWith("cannot restore '") && text.includes('because a file already exists there')) return 'stash-blocked-existing-file';
    if (text.startsWith('cannot restore through a symbolic-link folder')) return 'stash-blocked-symlink';
    if (text.startsWith('the destination branch or commit changed')) return 'stash-blocked-target-changed';
    if (/^(the stash list changed|this stash no longer exists|that stash entry no longer exists)/.test(text)) return 'stash-blocked-stale';
    if (text.startsWith('cannot ') && text.includes('while a merge, rebase, cherry-pick, or conflict resolution is in progress')) return 'stash-blocked-busy';
    if (text.startsWith('nothing to stash')) return 'stash-blocked-empty';
    if (text.startsWith('applied, but') || text.startsWith('applied successfully')) return 'stash-applied-kept';
    if (text.startsWith('stash apply did not complete')) return 'stash-apply-incomplete';
    if (text.includes('some selected files may already have been restored')) return 'stash-restore-incomplete';
    if (text.startsWith('stash did not complete')) return 'stash-save-incomplete';
  }
  if (text === 'the selected folder does not exist') return 'folder-missing';
  if (text === 'the selected path is not a folder') return 'not-a-folder';
  if (text === 'the selected folder is unavailable') return 'folder-unavailable';
  if (text.includes('comparison is incomplete')) return 'snapshot-read-failed';
  if (text.includes('is not a folder in')) return 'snapshot-type-mismatch';
  if (/binary files|files over 1 mb/.test(text)) return 'binary-or-size-limit';
  if (text.includes('no remote-tracking branch')) return 'missing-submodule-remote';
  if (text.includes('file does not exist in the selected remote')) return 'file-absent-in-remote';
  if (text.includes('cannot read local file')) return 'local-file-read-failed';
  if (text.startsWith('git push timed out')) return 'timeout';
  if (text.startsWith('git push stopped')) return 'stopped';
  if (/status.*changed|stale.*status|repository changed/.test(text)) return 'stale-status';
  if (/index\.lock|locked file|lock.*exists/.test(text)) return 'git-lock';
  if (/timed? ?out|has not finished/.test(text)) return 'timeout';
  if (/authentication failed|could not read username|publickey|invalid credentials/.test(text)) return 'authentication';
  if (/permission|access denied/.test(text)) return 'permission-denied';
  if (/could not resolve host|failed to connect|network is unreachable/.test(text)) return 'network';
  if (/would be overwritten by (checkout|merge|switch)/.test(text)) return 'local-changes';
  if (/cannot open git repository|not a git repository/.test(text)) return 'repository-open-failed';
  if (/not found|notfound|does not exist|invalid.*ref/.test(text)) return 'missing-ref-or-object';
  return 'unclassified';
}
const rawInvoke = window.__TAURI__?.core?.invoke;
const polarionConnection = window.GitDrillDownPolarionConnection?.create({ log: text => jsPerfLog(text, 0) });
const ipcDiagnostics = window.GitDrillDownIpcDiagnostics?.create({ log: (label, elapsed) => jsPerfLog(label, elapsed) });
const invoke = rawInvoke && ((command, args) => {
  if (!STAGING_COMMANDS.has(command) && (MUTATING_COMMANDS.has(command) || REPO_SWITCH_COMMANDS.has(command)) &&
      (activeStagingOperation || pendingToggleFlight || pendingToggles.size)) {
    return Promise.reject('Stage/Unstage is still pending. Wait for it to finish, then retry this action.');
  }
  if (REPO_SWITCH_COMMANDS.has(command) && inFlightRepositoryWrites) {
    return Promise.reject('A Git write is still running. Wait for it to finish before switching repositories.');
  }
  if (MUTATING_COMMANDS.has(command) && state.navigationStatusPending) {
    const recovery = command === 'init_submodule' || command === 'repair_submodule_link';
    if (!recovery || !navigationRefresh.allowsRecovery(args?.repositoryPath, args?.relativePath)) {
      jsPerfLog(`invoke wrapper REFUSED ${command} blocked_before_git=navigation_status`, 0);
      return Promise.reject('Git status is being verified or its refresh failed. Wait for verification or use Retry before changing the repository.');
    }
  }
  if (MUTATING_COMMANDS.has(command) && !state.statusReady) {
    const message = 'Still loading status — please wait a moment.';
    status(message, 'error');
    jsPerfLog(`invoke wrapper REFUSED ${command} (statusReady=false)`, 0);
    return Promise.reject(message);
  }
  if (!EMBEDDED_CONSOLE_COMMANDS.has(command) && state.consoleCommandRunning && (MUTATING_COMMANDS.has(command) || REPO_SWITCH_COMMANDS.has(command))) {
    const message = 'A Terminal command is still running — please wait for it to finish.';
    status(message, 'error');
    jsPerfLog(`invoke wrapper REFUSED ${command} (consoleCommandRunning)`, 0);
    return Promise.reject(message);
  }
  // Same idea as state.statusReady above, scoped to whichever submodule is
  // currently being browsed: the first entry into a submodule shows its
  // filesystem-only listing immediately (see openDirectory) while its one
  // real status scan runs in the background — mutating anything before that
  // scan lands would act on a status this app hasn't actually confirmed yet.
  if (MUTATING_COMMANDS.has(command) && state.activeSubmodule && !state.activeSubmodule.statusReady) {
    const message = 'Still checking this submodule\'s status — please wait a moment.';
    status(message, 'error');
    jsPerfLog(`invoke wrapper REFUSED ${command} (activeSubmodule status not ready)`, 0);
    return Promise.reject(message);
  }
  const startedAt = performance.now();
  const deliveryTrace = ipcDiagnostics?.wants(command);
  const diagnosticId = deliveryTrace || DIAGNOSTIC_COMMANDS.has(command) ? ++diagnosticRequestSequence : null;
  const delivery = deliveryTrace ? ipcDiagnostics.start(command, diagnosticId) : null;
  if (diagnosticId) jsPerfLog(`ipc_trace: request=${diagnosticId} command=${command} event=start at=${new Date().toISOString()}`, 0);
  const recoveryContext = RECOVER_ON_MUTATION_ERROR.has(command)
    ? { path: state.repository?.path, generation: repoOpenGeneration } : null;
  let pending;
  const write = MUTATING_COMMANDS.has(command);
  const observeActivity = !ACTIVITY_OBSERVERS.has(command);
  if (observeActivity) ++inFlightBackendRequests;
  if (write) ++inFlightRepositoryWrites;
  try {
    pending = rawInvoke(command, delivery ? { ...args, diagnosticRequestId: diagnosticId } : args);
  } catch (error) {
    ipcDiagnostics?.finish(delivery, false);
    if (observeActivity) --inFlightBackendRequests;
    if (write) --inFlightRepositoryWrites;
    if (diagnosticId) jsPerfLog(`ipc_trace: request=${diagnosticId} command=${command} event=throw category=${diagnosticErrorCategory(error, command)}`, performance.now() - startedAt);
    if (command !== 'frontend_perf_log') jsPerfLog(`invoke(${command}) ERROR before promise`, performance.now() - startedAt);
    throw error;
  }
  if (command === 'frontend_perf_log' || command === 'comparison_diagnostic_log') return pending;
  return Promise.resolve(pending).then(result => {
    polarionConnection?.observe(command, args, result);
    ipcDiagnostics?.finish(delivery, true, result);
    if (observeActivity) --inFlightBackendRequests;
    if (write) --inFlightRepositoryWrites;
    const elapsedMs = performance.now() - startedAt;
    if (diagnosticId) {
      // The stash commands resolve with true on conflicts. The saved copy is kept.
      const conflicts = (command === 'pop_stash' || command === 'apply_stash') && result === true;
      jsPerfLog(`ipc_trace: request=${diagnosticId} command=${command} event=${conflicts ? 'conflict category=stash-conflicts' : 'success'}`, elapsedMs);
    }
    if (elapsedMs >= SLOW_INVOKE_LOG_THRESHOLD_MS) jsPerfLog(`invoke(${command}) SUCCESS`, elapsedMs);
    return result;
  }, async error => {
    polarionConnection?.observe(command, args, null, error);
    ipcDiagnostics?.finish(delivery, false);
    if (observeActivity) --inFlightBackendRequests;
    if (write) --inFlightRepositoryWrites;
    const category = detachedPushPreviewBlocked(command, error) ? 'detached-head' : diagnosticErrorCategory(error, command);
    const blocked = category === 'detached-head' || category.startsWith('stash-blocked-');
    jsPerfLog(`invoke(${command}) ${blocked ? 'BLOCKED' : 'ERROR'}`, performance.now() - startedAt);
    if (diagnosticId) jsPerfLog(`ipc_trace: request=${diagnosticId} command=${command} event=${blocked ? 'blocked' : 'error'} category=${category}`, performance.now() - startedAt);
    else if (MUTATING_COMMANDS.has(command)) jsPerfLog(`git_failure: command=${command} event=error category=${category}`, performance.now() - startedAt);
    if (recoveryContext) await refreshAfterMutationFailure(recoveryContext);
    throw error;
  });
});
const $ = selector => document.querySelector(selector);
// Lane colors only — never branch identity, never commit state. Deliberately no
// red: that's reserved elsewhere in the app for danger/conflict/delete states,
// so a lane must never look like an error.
const palette = [
  '#58a6ff', '#39c5cf', '#48cc7e', '#f0b65a', '#b294ff', '#e17fd5',
  '#7ee787', '#d2a8ff', '#ffa657', '#79c0ff', '#a5d6ff', '#b4f1cf',
];
const directoryCache = new Map();
const parentReturnSnapshots = new Map(); // Session only; at most four nesting contexts.
let submoduleMenuData = null;
let submoduleMenuEntry = null;
let submoduleMenuRepositoryPath = '';
let submoduleCompareSelection = [];
let submoduleMenuSize = { width: 1060, height: 760 };
let drawerPolarionReferences = null;
let scopePolarionReferences = null;
let commitWriteRunning = false;
let versionFilter = 'branch';
let submoduleCrossSelected = null;
let submoduleBrowserState = { repositories: [], selectedRepository: null, allRefs: [], refs: [], selectedRef: null, selectedRefs: [] };
let submoduleBrowserSearchBusy = false;
let submoduleRefRequest = 0;
let finishSubmoduleRefRequest = null;
const submoduleBrowserRefCache = new Map();
const submoduleBrowserRepositoryCache = new Map();
const SUBMODULE_REPOSITORY_CACHE_TTL_MS = 5 * 60 * 1000;
const recentRepos = JSON.parse(localStorage.getItem('recentRepos') || '[]');
const REPOSITORY_ORIGINS_KEY = 'git-drilldown-repository-origins-v1';
let repositoryOrigins = loadRepositoryOrigins();
const SAVED_TERMINAL_COMMANDS_KEY = 'git-drilldown-saved-terminal-commands';
const SAVED_ACTIONS_KEY = 'git-drilldown-saved-actions';
const SEEDED_SAVED_ACTIONS_KEY = 'git-drilldown-seeded-saved-actions-v3';
const DEFAULT_SAVED_ACTIONS = [
  {
    name: 'Submodule update --init --recursive',
    commands: [
      'git submodule sync --recursive',
      'git submodule update --init --recursive',
      'git submodule status --recursive',
    ],
  },
  {
    name: 'DANGER: clean workspace to current HEAD/checkpoint',
    danger: true,
    warning: 'This discards local edits, staged changes and untracked files in the current repository and all recursive submodules. It does not switch branch, pull, push or commit.',
    commands: [
      'git status --short --branch',
      'git submodule sync --recursive',
      'git reset --hard HEAD',
      'git clean -fd -- :/',
      'git submodule update --init --recursive --force',
      'git submodule foreach --recursive "git reset --hard HEAD"',
      'git submodule foreach --recursive "git clean -fd"',
      'git status --short',
      'git submodule status --recursive',
    ],
  },
  {
    name: 'Compare branch with origin/main',
    commands: [
      'git diff --stat origin/main...HEAD',
      'git diff --name-status origin/main...HEAD',
      'git log --oneline --decorate --left-right origin/main...HEAD',
    ],
  },
  {
    name: 'Pre-merge check: origin/main into current branch',
    commands: [
      'git fetch --all --prune',
      'git status --short --branch',
      'git log --oneline --decorate --left-right --cherry-pick origin/main...HEAD',
      'git diff --stat origin/main...HEAD',
      'git diff --name-status origin/main...HEAD',
      'git diff --submodule=log origin/main...HEAD',
      'git merge-tree --write-tree HEAD origin/main',
    ],
  },
];
function normalizeSavedAction(item) {
  if (!item || typeof item.name !== 'string') return null;
  const commands = Array.isArray(item.commands) ? item.commands : typeof item.command === 'string' ? [item.command] : [];
  const cleaned = commands.map(command => String(command).trim()).filter(Boolean);
  if (!cleaned.length) return null;
  const normalized = { name: item.name.trim() || 'Untitled action', commands: cleaned };
  if (item.custom === true) normalized.custom = true;
  if (item.danger === true) normalized.danger = true;
  if (typeof item.warning === 'string' && item.warning.trim()) normalized.warning = item.warning.trim();
  return normalized;
}
function loadSavedActions() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SAVED_ACTIONS_KEY) || localStorage.getItem(SAVED_TERMINAL_COMMANDS_KEY) || '[]');
    const saved = Array.isArray(parsed) ? parsed.map(normalizeSavedAction).filter(Boolean) : [];
    if (localStorage.getItem(SEEDED_SAVED_ACTIONS_KEY) !== '1') {
      const withDefaults = [...saved];
      DEFAULT_SAVED_ACTIONS.map(normalizeSavedAction).filter(Boolean).forEach(defaultAction => {
        const exists = withDefaults.some(action => action.name.toLowerCase() === defaultAction.name.toLowerCase());
        if (!exists) withDefaults.push(defaultAction);
      });
      localStorage.setItem(SEEDED_SAVED_ACTIONS_KEY, '1');
      localStorage.setItem(SAVED_ACTIONS_KEY, JSON.stringify(withDefaults));
      return withDefaults;
    }
    return saved;
  } catch { return []; }
}
function saveSavedActions(actions = state.savedActions) {
  localStorage.setItem(SAVED_ACTIONS_KEY, JSON.stringify(actions));
}

function loadRepositoryOrigins() {
  try {
    const parsed = JSON.parse(localStorage.getItem(REPOSITORY_ORIGINS_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}
function saveRepositoryOrigins() {
  localStorage.setItem(REPOSITORY_ORIGINS_KEY, JSON.stringify(repositoryOrigins));
}
function normalizeRepositoryOrigin(origin, repositoryPath = '') {
  if (!origin?.parentPath || !origin?.submodulePath) return null;
  return {
    repositoryPath: repositoryPath || origin.repositoryPath || '',
    repositoryName: origin.repositoryName || origin.submoduleName || '',
    parentPath: origin.parentPath,
    parentName: origin.parentName || 'Parent repository',
    submodulePath: normalizeRepositoryRelativePath(origin.submodulePath),
    submoduleName: origin.submoduleName || origin.repositoryName || 'Submodule',
    openedAt: origin.openedAt || new Date().toISOString(),
  };
}
function setRepositoryOriginForPath(path, origin, { preserve = true } = {}) {
  const normalizedOrigin = normalizeRepositoryOrigin(origin, path);
  if (normalizedOrigin) {
    state.repositoryOrigin = normalizedOrigin;
    repositoryOrigins[path] = normalizedOrigin;
    saveRepositoryOrigins();
    return;
  }
  if (preserve && state.repositoryOrigin?.repositoryPath === path) return;
  state.repositoryOrigin = null;
  if (!preserve && repositoryOrigins[path]) {
    delete repositoryOrigins[path];
    saveRepositoryOrigins();
  }
}
function originForRecentRepo(repo) {
  return normalizeRepositoryOrigin(repo?.origin || repositoryOrigins[repo?.path], repo?.path);
}
function addRecentRepo(path, name) {
  const existing = recentRepos.findIndex(r => r.path === path);
  if (existing >= 0) recentRepos.splice(existing, 1);
  const origin = normalizeRepositoryOrigin(state.repositoryOrigin, path);
  const item = { path, name, date: new Date().toISOString() };
  if (origin) item.origin = origin;
  else if (repositoryOrigins[path]) {
    delete repositoryOrigins[path];
    saveRepositoryOrigins();
  }
  recentRepos.unshift(item);
  if (recentRepos.length > 10) recentRepos.pop();
  localStorage.setItem('recentRepos', JSON.stringify(recentRepos));
  renderRecentRepos();
}

const state = { repository: null, branches: [], commits: [], allCommits: [], changes: [], selectedCommit: null, view: 'explorer', currentPath: '', entries: [], selectedEntry: null, historyScope: '', historyKind: '', commanderPath: '', commanderRows: [], remoteRef: '', compareMode: 'local-drive', gitCompareMode: 'workspace', branchCompareLeftRef: '', branchCompareRightRef: '', branchCompareLeftRevision: '', branchCompareRightRevision: '', compareFlatMode: false, compareFlatFilter: 'all', subCompareFlatMode: false, subCompareFlatFilter: 'all', remotes: [], editingPath: '', editorOriginal: '', publish: null, changesScope: 'global', commanderFocus: '', comparingRow: null, hasStash: false, stashes: [], editingConflict: null, mergeTarget: null,
  // Set only while viewing a submodule's Submodule Map — holds *its own*
  // repository/branches/commits/changes/stashes/primaryBranch entirely
  // separately from the fields above, which always stay the parent
  // repository's. Explorer, Commander, Remotes and the breadcrumb read only
  // the fields above, never this — see activeGraphData(), openSubmoduleGraph
  // and leaveSubmoduleGraph.
  submoduleGraph: null, repositoryOrigin: null,
  consoleMode: 'console', consoleTranscript: [], consoleCmdHistory: [], consoleDrafts: { commands: '', console: '', saved: '' }, consoleScopeOverride: null, graphPrimaryBranch: null, graphOnlySearchMatches: false, graphOnlyRefMatches: false, graphBranchCompareAnchor: null, branchCompareSelection: null, graphCommitCompareAnchor: null, publishUpto: null, branchStartMarker: null, savedActions: loadSavedActions(), folderRestore: null,
  // False only right after openRepositoryFast, until its background
  // refresh_status completes — mutations (stage/unstage, delete, commit,
  // switching branch) are refused while this is false, since they'd act on
  // an index/status this app hasn't actually read yet. Every other load
  // path (loadRepository, used for Refresh and after any action) already
  // includes real status and leaves this true.
  // Non-null while state.currentPath is inside a submodule whose own status
  // hasn't been (or hasn't yet finished being) scanned this session:
  // { path: submodule's parent-relative path, statusReady: bool }. See
  // openDirectory's submodule branch and the invoke wrapper's gate above.
  // The repository's known submodule paths (from load_repository/
  // open_repository_fast's own index read, landed here by the same
  // Object.assign(state, data) every load already does — hence snake_case,
  // matching every other backend-sourced field name in this file) — purely
  // client-side lookup so recognizing "this navigation is inside a
  // submodule" costs nothing extra on ordinary (non-submodule) folder
  // clicks. See submoduleBoundaryFor.
  submodule_paths: [],
  drillDownNotes: {}, drillDownNotesRepositoryPath: '', drillDownNotesError: '', submoduleCompare: null, submoduleCompareAnchor: null, submoduleRevisionPicker: null, submoduleMergeReview: null,
  compareDiffRows: [], compareDiffBlocks: [], compareDiffActive: -1, compareRendered: null, compareSearchRows: [], compareSearchActive: -1,
  graphSearchCurrentId: null, graphSearchQuery: '',
  statusReady: true, consoleCommandRunning: false, activeSubmodule: null, localDriveGitRefreshPending: false };
const previewData = {
  repository: { name: 'vehicle-control', path: '/projects/vehicle-control', current_branch: 'feature/diagnostics' },
  branches: [
    { name: 'feature/diagnostics', current: true, remote: false },
    { name: 'main', current: false, remote: false },
    { name: 'release/2.4', current: false, remote: false },
    { name: 'origin/main', current: false, remote: true }
  ],
  commits: [
    { id: 'a39f21d', parents: ['9d2ac84'], subject: 'P:1842 Validate diagnostic event configuration', author: 'Andrei Pop', date: 'Today, 14:32', refs: ['HEAD', 'feature/diagnostics'], lane: 0 },
    { id: '9d2ac84', parents: ['eb81910'], subject: 'Add DEM configuration parser', author: 'Andrei Pop', date: 'Today, 11:08', refs: [], lane: 0 },
    { id: 'eb81910', parents: ['73da102', '24f5a88'], subject: 'Merge release/2.4 into main', author: 'Maria Ionescu', date: 'Yesterday', refs: ['main'], lane: 0 },
    { id: '24f5a88', parents: ['51bca30'], subject: 'Prepare release configuration', author: 'Victor Ene', date: 'Aug 12', refs: ['release/2.4'], lane: 1 },
    { id: '73da102', parents: ['51bca30'], subject: 'Refactor service dispatcher', author: 'Maria Ionescu', date: 'Aug 12', refs: [], lane: 0 },
    { id: '51bca30', parents: [], subject: 'Initial project structure', author: 'Maria Ionescu', date: 'Aug 09', refs: [], lane: 0 }
  ],
  changes: [
    { status: 'M', path: 'src/dem/configuration.c', staged: false },
    { status: 'A', path: 'tests/dem_configuration_test.c', staged: true }
  ],
  entries: [
    { name: 'src', relative_path: 'src', kind: 'folder', status: '•', tracked: true, size: 0, modified: 1786638900 },
    { name: 'diagnostics-core', relative_path: 'diagnostics-core', kind: 'submodule', status: '', tracked: true, size: 0, modified: 1786552500 },
    { name: 'tests', relative_path: 'tests', kind: 'folder', status: '•', tracked: true, size: 0, modified: 1786466100 },
    { name: 'Cargo.toml', relative_path: 'Cargo.toml', kind: 'file', status: 'M', tracked: true, size: 1834, modified: 1786638900 },
    { name: 'README.md', relative_path: 'README.md', kind: 'file', status: '', tracked: true, size: 5240, modified: 1786380000 },
    { name: 'vehicle-control.code-workspace', relative_path: 'vehicle-control.code-workspace', kind: 'file', status: '??', tracked: false, size: 386, modified: 1786638000 }
  ]
};
// Both windows mount the same navigation, history picker and version list.
for (const mount of document.querySelectorAll('[data-version-view]')) {
  mount.replaceWith($('#submoduleVersionView').content.cloneNode(true));
}
const refs = {
  inspectSubmoduleBrowser: $('#inspectSubmoduleBrowser'),
  folderRestoreUnstage: $('#folderRestoreUnstage'), folderRestoreStagedNotice: $('#folderRestoreStagedNotice'),
  repoName: $('#repoName'), repoPath: $('#repoPath'), branches: $('#branches'), graph: $('#graph'),
  graphView: $('#graphView'), emptyState: $('#emptyState'), laneLegend: $('#laneLegend'),
  details: $('#detailsPanel'), currentBranch: $('#currentBranch'), statusText: $('#statusText'),
  statusDot: $('#statusDot'), search: $('#search'), graphSubtitle: $('#graphSubtitle'),
  statusFooter: $('#statusFooter'), statusCommandHint: $('#statusCommandHint'), statusStopCommand: $('#statusStopCommand'), consoleStopCommand: $('#consoleStopCommand'), commandHistoryDialog: $('#commandHistoryDialog'), commandHistoryList: $('#commandHistoryList'), commandHistoryMaximize: $('#commandHistoryMaximize'),
  changeBadge: $('#changeBadge'), workspaceSubtitle: $('#workspaceSubtitle'), changes: $('#changes'),
  changesDrawer: $('#changesDrawer'), changesSummary: $('#changesSummary'), commitMessage: $('#commitMessage'),
  defaultCommitMessage: $('#defaultCommitMessage'), defaultCommitPolarionLink: $('#defaultCommitPolarionLink'),
  commitButton: $('#commitButton'), selectionText: $('#selectionText'), browserDialog: $('#browserDialog'),
  browserNotice: $('#browserNotice'), explorerView: $('#explorerView'), fileList: $('#fileList'),
  breadcrumbs: $('#breadcrumbs'), viewTitle: $('#viewTitle'), goUp: $('#goUp'), reloadFolder: $('#reloadFolder'), runCurrentUtrud: $('#runCurrentUtrud'),
  submoduleMenu: $('#submoduleMenu'), submoduleVersions: $('#submoduleMenu .version-list'), submoduleMenuName: $('#submoduleMenuName'), currentSubmoduleVersion: $('#currentSubmoduleVersion'), submoduleVersionSearch: $('#submoduleMenu .version-search'), submoduleOpenGraph: $('#submoduleMenu [data-version-map]'),
  commitScope: $('#commitScope'), showPathHistory: $('#showPathHistory'), commitScopeDialog: $('#commitScopeDialog'), commitScopeName: $('#commitScopeName'), scopeCommitMessage: $('#scopeCommitMessage'), confirmScopeCommit: $('#confirmScopeCommit'),
  folderRestoreDialog: $('#folderRestoreDialog'), folderRestorePath: $('#folderRestorePath'), folderRestoreSubtitle: $('#folderRestoreSubtitle'), folderRestoreModeHead: $('#folderRestoreModeHead'), folderRestoreModeCommit: $('#folderRestoreModeCommit'), folderRestoreCommitPicker: $('#folderRestoreCommitPicker'), folderRestoreCommitList: $('#folderRestoreCommitList'), refreshFolderRestoreCommits: $('#refreshFolderRestoreCommits'), loadOlderFolderRestoreCommits: $('#loadOlderFolderRestoreCommits'), folderRestoreHistoryStatus: $('#folderRestoreHistoryStatus'), folderRestoreClean: $('#folderRestoreClean'), folderRestorePreview: $('#folderRestorePreview'), folderRestoreStatus: $('#folderRestoreStatus'), previewFolderRestore: $('#previewFolderRestore'), confirmFolderRestore: $('#confirmFolderRestore'),
  commanderView: $('#commanderView'), commanderRows: $('#commanderRows'), commanderBreadcrumbs: $('#commanderBreadcrumbs'), remoteRef: $('#remoteRef'), gitWorkspaceCompareControls: $('#gitWorkspaceCompareControls'), gitBranchCompareControls: $('#gitBranchCompareControls'), branchCompareLeftRef: $('#branchCompareLeftRef'), branchCompareRightRef: $('#branchCompareRightRef'), branchCompareSwap: $('#branchCompareSwap'), branchCompareRefresh: $('#branchCompareRefresh'), gitCompareFlatControls: $('#gitCompareFlatControls'), gitCompareFlatToggle: $('#gitCompareFlatToggle'), gitCompareFlatFilter: $('#gitCompareFlatFilter'), gitCompareLeftLabel: $('#gitCompareLeftLabel'), gitCompareRightLabel: $('#gitCompareRightLabel'), gitComparePanel: $('#gitComparePanel'), localDrivePanel: $('#localDrivePanel'), compareModeGit: $('#compareModeGit'), compareModeDrive: $('#compareModeDrive'), compareModeSubmodule: $('#compareModeSubmodule'), submoduleComparePanel: $('#submoduleComparePanel'), subCompareSubmodule: $('#subCompareSubmodule'), subCompareSubmoduleOptions: $('#subCompareSubmoduleOptions'), subCompareLeftRef: $('#subCompareLeftRef'), subCompareRightRef: $('#subCompareRightRef'), subComparePickLeft: $('#subComparePickLeft'), subComparePickRight: $('#subComparePickRight'), subCompareSwap: $('#subCompareSwap'), subCompareRefresh: $('#subCompareRefresh'), subCompareDownload: $('#subCompareDownload'), subCompareFlatControls: $('#subCompareFlatControls'), subCompareFlatToggle: $('#subCompareFlatToggle'), subCompareFlatFilter: $('#subCompareFlatFilter'), subCompareExact: $('#subCompareExact'), subCompareCommits: $('#subCompareCommits'), subCompareBreadcrumbs: $('#subCompareBreadcrumbs'), subCompareRows: $('#subCompareRows'), subRevisionDialog: $('#subCompareRevisionDialog'), subRevisionDialogSide: $('#subRevisionDialogSide'), subRevisionDialogTitle: $('#subRevisionDialogTitle'), subRevisionSearch: $('#subRevisionSearch'), subRevisionSearchAll: $('#subRevisionSearchAll'), subRevisionResults: $('#subRevisionResults'), subRevisionHelp: $('#subRevisionHelp'), compareDialog: $('#compareDialog'), compareTitle: $('#compareTitle'), compareSubtitle: $('#compareSubtitle'), localCompare: $('#localCompare'), remoteCompare: $('#remoteCompare'), compareDiffStatus: $('#compareDiffStatus'), compareSearch: $('#compareSearch'), compareSearchStatus: $('#compareSearchStatus'), previousCompareSearch: $('#previousCompareSearch'), nextCompareSearch: $('#nextCompareSearch'), previousCompareDifference: $('#previousCompareDifference'), nextCompareDifference: $('#nextCompareDifference'),
  remotesView: $('#remotesView'), remoteCards: $('#remoteCards'), editorDialog: $('#editorDialog'), editorTitle: $('#editorTitle'), editorPath: $('#editorPath'), editorContent: $('#editorContent'), locationRepository: $('#locationRepository'), locationBranch: $('#locationBranch'), locationPath: $('#locationPath'), parentRepositoryButton: $('#parentRepositoryButton'), parentRepositoryName: $('#parentRepositoryName'), leaveSubmoduleGraph: $('#leaveSubmoduleGraph'), publishDialog: $('#publishDialog'), publishBranch: $('#publishBranch'), publishRemote: $('#publishRemote'), publishCommits: $('#publishCommits'), publishSummary: $('#publishSummary'), publishDestination: $('#publishDestination'), publishBadge: $('#publishBadge'), publishSubtitle: $('#publishSubtitle'), publishSafeMode: $('#publishSafeMode'), publishFastMode: $('#publishFastMode'), cloneDialog: $('#cloneDialog'), cloneUrl: $('#cloneUrl'), cloneParent: $('#cloneParent'), cloneName: $('#cloneName'), cloneBranch: $('#cloneBranch'), cloneRecurseSubmodules: $('#cloneRecurseSubmodules'), confirmClone: $('#confirmClone'), submoduleDialog: $('#submoduleDialog'), submoduleUrl: $('#submoduleUrl'), submoduleParent: $('#submoduleParent'), submoduleName: $('#submoduleName'), submoduleUsername: $('#submoduleUsername'), submoduleToken: $('#submoduleToken'), submoduleAddStatus: $('#submoduleAddStatus'), submoduleBrowseSelection: $('#submoduleBrowseSelection'), browseSubmoduleRepository: $('#browseSubmoduleRepository'), submoduleBrowserDialog: $('#submoduleBrowserDialog'), submoduleRepoSearch: $('#submoduleRepoSearch'), runSubmoduleRepoSearch: $('#runSubmoduleRepoSearch'), submoduleBrowserAuth: $('#submoduleBrowserAuth'), submoduleBrowserAuthText: $('#submoduleBrowserAuthText'), connectSubmoduleBrowser: $('#connectSubmoduleBrowser'), submoduleRepoResults: $('#submoduleRepoResults'), submoduleRefHint: $('#submoduleRefHint'), submoduleRefSearch: $('#submoduleRefSearch'), runSubmoduleRefSearch: $('#runSubmoduleRefSearch'), submoduleRefResults: $('#submoduleRefResults'), submoduleBrowserStatus: $('#submoduleBrowserStatus'), compareSubmoduleBrowser: $('#compareSubmoduleBrowser'), applySubmoduleBrowser: $('#applySubmoduleBrowser'), confirmAddSubmodule: $('#confirmAddSubmodule'), operationToast: $('#operationToast'), drawerScopeTitle: $('#drawerScopeTitle'),
  mergeBranchDialog: $('#mergeBranchDialog'), mergeBranchSubtitle: $('#mergeBranchSubtitle'), mergeBranchCurrent: $('#mergeBranchCurrent'), mergeBranchSource: $('#mergeBranchSource'), mergeBranchStatus: $('#mergeBranchStatus'), confirmMergeBranch: $('#confirmMergeBranch'),
  stashesDialog: $('#stashesDialog'), stashesList: $('#stashesList'),
  togglePrStatus: $('#togglePrStatus'), prStatusArrow: $('#prStatusArrow'), prStatusPanel: $('#prStatusPanel'),
  toggleSubmodulePrStatus: $('#toggleSubmodulePrStatus'), submodulePrStatusArrow: $('#submodulePrStatusArrow'), submodulePrStatusPanel: $('#submodulePrStatusPanel'), submodulePrStatusLabel: $('#submodulePrStatusLabel'),
  newBranchDialog: $('#newBranchDialog'), newBranchFrom: $('#newBranchFrom'), newBranchOriginStatus: $('#newBranchOriginStatus'), newBranchName: $('#newBranchName'), newBranchStatus: $('#newBranchStatus'), confirmNewBranch: $('#confirmNewBranch'),
  conflictsDialog: $('#conflictsDialog'), conflictsTitle: $('#conflictsTitle'), conflictsSubtitle: $('#conflictsSubtitle'), conflictsList: $('#conflictsList'), conflictsCommitMessage: $('#conflictsCommitMessage'), conflictsCommitMessageLabel: $('#conflictsCommitMessageLabel'), conflictsLocalNote: $('#conflictsLocalNote'), conflictsStatus: $('#conflictsStatus'), confirmCompleteMerge: $('#confirmCompleteMerge'), abortMergeButton: $('#abortMerge'), refreshConflictsButton: $('#refreshConflicts'),
  submoduleMergeReviewDialog: $('#submoduleMergeReviewDialog'), submoduleMergeReviewSubtitle: $('#submoduleMergeReviewSubtitle'), submoduleMergeReviewList: $('#submoduleMergeReviewList'), submoduleMergeCommitMessage: $('#submoduleMergeCommitMessage'), submoduleMergeReviewStatus: $('#submoduleMergeReviewStatus'), submoduleMergeReviewSummary: $('#submoduleMergeReviewSummary'), applySubmoduleMergeReviewOnly: $('#applySubmoduleMergeReviewOnly'), confirmSubmoduleMergeReview: $('#confirmSubmoduleMergeReview'), abortSubmoduleMergeReview: $('#abortSubmoduleMergeReview'),
  mergeConflictsBanner: $('#mergeConflictsBanner'), mergeConflictsSubtitle: $('#mergeConflictsSubtitle')
};

function esc(value = '') { return String(value).replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }
function commitSubjectHtml(subject = '') {
  // Commit messages carry Polarion work item IDs like "P:OMBMS-21610" (project
  // code, dash, number) — e.g. "P:OMBMS-21610 - 0ADOBD - DEM/FIM ...". The
  // Polarion URL needs the project code on its own (for the /project/ segment)
  // plus the full ID again for the workitem id. Project codes can start with
  // a digit too (e.g. "P:0ADOPM-1803"), so the first character must allow
  // digits, not just letters — a letter-only first character was silently
  // failing to recognize those as links.
  let cursor = 0; const parts = [];
  for (const match of subject.matchAll(/P:([A-Za-z0-9][A-Za-z0-9_]*-\d+)/g)) {
    parts.push(esc(subject.slice(cursor, match.index)));
    const workitemId = match[1]; const project = workitemId.split('-')[0];
    const url = `https://polarion.vitesco.io/polarion/#/project/${project}/workitem?id=${workitemId}`;
    parts.push(`<a class="polarion-link" href="${esc(url)}" target="_blank" rel="noreferrer" title="Open Polarion ${workitemId}">${esc(match[0])}</a>`);
    cursor = match.index + match[0].length;
  }
  parts.push(esc(subject.slice(cursor))); return parts.join('');
}
let footerStatusResetTimer = null;
function setFooterReady() {
  clearTimeout(footerStatusResetTimer); footerStatusResetTimer = null;
  refs.statusText.textContent = 'Ready';
  refs.statusText.title = '';
  refs.statusDot.className = 'status-dot';
  refreshCommandHint();
}
function resetFooterForContextChange() {
  // Never erase genuine progress just because the user navigated while an
  // operation is running. Once it finishes, status() below owns the result.
  if (refs.statusDot.classList.contains('busy')) return;
  setFooterReady();
}
function status(message, kind = '') {
  clearTimeout(footerStatusResetTimer); footerStatusResetTimer = null;
  const fullMessage = String(message ?? '');
  const compactMessage = fullMessage.replace(/\s+/g, ' ').trim();
  // Also timestamp high-level work implemented through libgit2, which has no
  // CLI subprocess to show in the adjacent command hint.
  refs.statusText.textContent = kind === 'busy' ? `${GitActivity.clock(Date.now())} · ${compactMessage || 'Working…'}` : compactMessage || 'Ready';
  refs.statusText.title = fullMessage !== compactMessage || compactMessage.length > 180 ? fullMessage : '';
  refs.statusDot.className = `status-dot ${kind}`;
  // Completed actions refresh immediately. Busy actions are refreshed by the
  // lightweight activity ticker below after the backend has registered the
  // exact Git subprocess; failures here never mask the real operation.
  if (kind !== 'busy') refreshCommandHint();
  // Ordinary completion messages are confirmations, not permanent state.
  // Errors and explicit notices stay until the next action/context change so
  // information that requires a decision is never silently removed.
  if (!kind && compactMessage) {
    footerStatusResetTimer = setTimeout(() => {
      if (refs.statusText.textContent === compactMessage && !refs.statusDot.classList.contains('busy')) setFooterReady();
    }, 7_000);
  }
}
let toastTimer; function showOperationToast(message, kind = '') { clearTimeout(toastTimer); refs.operationToast.textContent = message; refs.operationToast.className = `operation-toast ${kind}`; refs.operationToast.hidden = false; toastTimer = setTimeout(() => { refs.operationToast.hidden = true; }, 7000); }

function normalizeNotePath(path = '') {
  return String(path).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').split('/').filter(part => part && part !== '.').join('/');
}
function noteForPath(path) {
  return state.drillDownNotes?.[normalizeNotePath(path)] || '';
}
function entrySupportsPersonalNote(entry) {
  return entry && ['folder', 'submodule'].includes(entry.kind);
}
function entryHasPersonalNote(entry) {
  return entrySupportsPersonalNote(entry) && Boolean(noteForPath(entry.relative_path));
}
async function ensureDrillDownNotesLoaded(repositoryPath, force = false) {
  if (!repositoryPath) return;
  if (!force && state.drillDownNotesRepositoryPath === repositoryPath) return;
  state.drillDownNotesRepositoryPath = repositoryPath;
  state.drillDownNotes = {};
  state.drillDownNotesError = '';
  if (!invoke) return;
  try {
    const loaded = await invoke('load_drill_down_notes', { repositoryPath });
    state.drillDownNotes = loaded?.notes || {};
    state.drillDownNotesError = loaded?.error || '';
    if (state.drillDownNotesError) status(state.drillDownNotesError, 'error');
  } catch (error) {
    state.drillDownNotes = {};
    state.drillDownNotesError = String(error);
    status(`Notes unavailable: ${String(error)}`, 'error');
  }
}
async function editEntryPersonalNote(entry) {
  if (!entrySupportsPersonalNote(entry)) return;
  const current = noteForPath(entry.relative_path);
  const text = await customPrompt(entry.relative_path, current, { note: true, title: current ? 'Edit note' : 'Add note', okLabel: 'Save note', multiline: true });
  if (text === null || text === current) return;
  if (!invoke) {
    const key = normalizeNotePath(entry.relative_path);
    if (text.trim()) state.drillDownNotes[key] = text.trim(); else delete state.drillDownNotes[key];
    render(); renderEntryDetails({ ...entry });
    return;
  }
  try {
    const saved = await invoke('set_drill_down_note', { repositoryPath: state.repository.path, relativePath: entry.relative_path, note: text });
    state.drillDownNotes = saved?.notes || {};
    state.drillDownNotesError = saved?.error || '';
    render(); renderEntryDetails({ ...entry });
    status(text.trim() ? `${entry.name}: note saved` : `${entry.name}: note removed`);
  } catch (error) { const message = handleError(error); showOperationToast(message, 'error'); }
}
async function deleteEntryPersonalNote(entry) {
  if (!entrySupportsPersonalNote(entry) || !noteForPath(entry.relative_path)) return;
  if (!await customConfirm(`Delete the note for "${entry.relative_path}"?`, { title: 'Delete note', danger: true, okLabel: 'Delete note' })) return;
  if (!invoke) {
    delete state.drillDownNotes[normalizeNotePath(entry.relative_path)];
    render(); renderEntryDetails({ ...entry });
    return;
  }
  try {
    const saved = await invoke('delete_drill_down_note', { repositoryPath: state.repository.path, relativePath: entry.relative_path });
    state.drillDownNotes = saved?.notes || {};
    state.drillDownNotesError = saved?.error || '';
    render(); renderEntryDetails({ ...entry });
    status(`${entry.name}: note deleted`);
  } catch (error) { const message = handleError(error); showOperationToast(message, 'error'); }
}
function renderPersonalNoteSection(entry) {
  if (!entrySupportsPersonalNote(entry)) return '';
  const note = noteForPath(entry.relative_path);
  if (!note) {
    return `<div class="detail-section personal-note-section empty-note"><div class="personal-note-header"><h3>NOTES</h3><button class="personal-note-add" data-note-action="edit">＋ Add note</button></div></div>`;
  }
  const preview = note.length > 140 ? `${note.slice(0, 140).trimEnd()}…` : note;
  return `<div class="detail-section personal-note-section"><div class="personal-note-header"><h3>NOTES</h3><div class="personal-note-actions"><button data-note-action="edit">Edit</button><button data-note-action="delete">Delete</button></div></div><p>${esc(preview)}</p></div>`;
}

// One line of real process activity, with full output available on double-click.
// Poll only lightweight in-memory metadata; never add a Git/status scan here.
let commandHintRefreshGeneration = 0;
let commandHintRefreshPending = false;
let footerRunningCommands = [];
let stopConfirmationPending = false;
function currentFooterGitCommand() {
  // A short background inspection must not hide the Stop control for the
  // long foreground update. The text and warning always name the same job.
  return footerRunningCommands.find(entry => entry.stoppable) || footerRunningCommands[0];
}
function renderGitStopControls(running) {
  // A modal Terminal makes the footer inert, so expose the same confirmed,
  // exact-ID action there too. Both controls always refer to the shown job.
  for (const button of [refs.statusStopCommand, refs.consoleStopCommand]) {
    button.hidden = !running;
    button.disabled = !running?.stoppable || running.stop_requested || stopConfirmationPending;
    button.textContent = running?.stop_requested ? 'Stopping…' : button === refs.consoleStopCommand ? 'Stop Git…' : 'Stop…';
    button.title = !running ? '' : running.stoppable
      ? `${running.repo_hint}: ${running.command}\nRequest interruption of this command only. Completed changes are not rolled back.`
      : 'Stop is available for standalone Git Terminal commands and submodule init/update. This workflow cannot be interrupted here.';
  }
}
async function refreshCommandHint() {
  if (!invoke) { refs.statusCommandHint.hidden = true; return; }
  if (commandHintRefreshPending) return;
  commandHintRefreshPending = true;
  const generation = ++commandHintRefreshGeneration;
  try {
    const commands = await invoke('active_git_commands');
    // An older response must never overwrite a newer completion refresh. That
    // race previously left a finished command looking active indefinitely.
    if (generation !== commandHintRefreshGeneration) return;
    footerRunningCommands = commands.filter(entry => entry.running);
    const running = currentFooterGitCommand();
    renderGitStopControls(running);
    refs.statusFooter.classList.toggle('has-git-activity', !!running);
    if (!running) {
      refs.statusCommandHint.textContent = '';
      refs.statusCommandHint.title = '';
      refs.statusCommandHint.classList.remove('status-command-running', 'status-command-failed');
      refs.statusCommandHint.hidden = true;
      return;
    }
    const others = footerRunningCommands.length > 1 ? ` · +${footerRunningCommands.length - 1} running` : '';
    refs.statusCommandHint.textContent = `${GitActivity.clock(running.started_at_ms)} · ${running.repo_hint}: ${running.command}${others}`;
    refs.statusCommandHint.title = footerRunningCommands.map(entry =>
      `${GitActivity.clock(entry.started_at_ms)} · ${entry.repo_hint}: ${entry.command} · ${commandDurationText(entry)}`).join('\n');
    refs.statusCommandHint.classList.add('status-command-running');
    refs.statusCommandHint.classList.remove('status-command-failed');
    refs.statusCommandHint.hidden = false;
  } catch {
    // Unknown is not idle, and stale metadata must never enable Stop.
    footerRunningCommands = [];
    renderGitStopControls(null);
    refs.statusCommandHint.hidden = true;
    refs.statusFooter.classList.remove('has-git-activity');
  } finally { commandHintRefreshPending = false; }
}

async function stopFooterGitCommand() {
  const target = currentFooterGitCommand();
  if (!target?.stoppable || target.stop_requested || stopConfirmationPending) return;
  // Freeze the exact command ID before the warning. If it finishes while the
  // warning is open, the backend refuses that ID, never the next active job.
  const commandId = target.id;
  stopConfirmationPending = true;
  renderGitStopControls(target);
  try {
    const confirmed = await customConfirm(
      `Interrupt "${target.command}" in ${target.repo_hint}, started at ${GitActivity.clock(target.started_at_ms)}?\n\nThis stops the local process and its child processes. It does NOT undo completed changes. A submodule update can remain incomplete, and files, refs or Git lock files may remain. A server may already have accepted a push.\n\nReview repository status before continuing. No automatic reset, clean or rollback will run.`,
      { title: 'Stop Git command?', danger: true, okLabel: 'Stop command' });
    if (!confirmed) return;
    await invoke('stop_git_command', { commandId });
    showOperationToast('Stop requested. Waiting for the process to exit; completed changes are not rolled back.');
  } catch (error) { showOperationToast(String(error), 'error'); }
  finally {
    stopConfirmationPending = false;
    await refreshCommandHint();
  }
}
for (const button of [refs.statusStopCommand, refs.consoleStopCommand]) {
  button.addEventListener('click', event => { event.stopPropagation(); stopFooterGitCommand(); });
  button.addEventListener('dblclick', event => event.stopPropagation());
}

function commandDurationText(entry) {
  if (entry.running) return `running for ${entry.seconds_ago < 1 ? '<1s' : `${Math.round(entry.seconds_ago)}s`}`;
  const milliseconds = Number(entry.duration_ms || 0);
  if (milliseconds < 1_000) return `${Math.max(0, Math.round(milliseconds))}ms`;
  if (milliseconds < 60_000) return `${(milliseconds / 1_000).toFixed(milliseconds < 10_000 ? 1 : 0)}s`;
  return `${Math.floor(milliseconds / 60_000)}m ${Math.round((milliseconds % 60_000) / 1_000)}s`;
}

function commandHistoryRowHtml(entry) {
  const ago = entry.seconds_ago < 60 ? `${Math.max(0, Math.round(entry.seconds_ago))}s ago`
    : entry.seconds_ago < 3600 ? `${Math.round(entry.seconds_ago / 60)}m ago`
    : `${Math.round(entry.seconds_ago / 3600)}h ago`;
  const stateClass = entry.running ? 'running' : entry.success ? 'success' : 'failed';
  const stateLabel = entry.running ? 'RUNNING' : entry.success ? 'SUCCESS' : 'FAILED';
  const exitText = entry.running || entry.exit_code == null ? '' : ` · exit ${entry.exit_code}`;
  const streams = [];
  if (entry.stdout) streams.push(`<section><b>OUTPUT</b><pre>${esc(entry.stdout)}</pre></section>`);
  if (entry.stderr) streams.push(`<section class="stderr"><b>ERROR OUTPUT</b><pre>${esc(entry.stderr)}</pre></section>`);
  if (entry.error) streams.push(`<section class="stderr"><b>COMMAND ERROR</b><pre>${esc(entry.error)}</pre></section>`);
  const result = streams.length ? streams.join('')
    : `<div class="command-history-empty-output">${entry.running ? 'Waiting for Git to finish…' : entry.success ? 'Completed successfully — no output.' : 'The command failed without additional output.'}</div>`;
  return `<article class="command-history-row ${stateClass}">
    <div class="command-history-summary"><span class="command-history-state">${stateLabel}</span><span>${esc(GitActivity.clock(entry.started_at_ms))} · ${esc(entry.repo_hint)} · ${entry.running ? commandDurationText(entry) : `${ago} · ${commandDurationText(entry)}`}${exitText}</span></div>
    <code class="command-history-command">${esc(entry.command)}</code>
    <div class="command-history-output">${result}</div>
  </article>`;
}

let commandHistoryBounds = null;
let commandHistoryMaximized = false;
let commandHistoryGeneration = 0;
let commandHistoryRepositoryPath = null;

function placeCommandHistoryDialog(bounds) {
  const fitted = fitFloatingPanel(bounds, { width: innerWidth, height: innerHeight });
  Object.assign(refs.commandHistoryDialog.style, {
    width: `${fitted.width}px`, height: `${fitted.height}px`, left: `${fitted.left}px`, top: `${fitted.top}px`,
  });
  return fitted;
}
function layoutCommandHistoryDialog() {
  const normal = commandHistoryBounds || { width: 1060, height: 720, left: (innerWidth - 1060) / 2, top: (innerHeight - 720) / 2 };
  const fitted = placeCommandHistoryDialog(commandHistoryMaximized
    ? { width: innerWidth - 32, height: innerHeight - 32, left: 16, top: 16 } : normal);
  if (!commandHistoryMaximized) commandHistoryBounds = fitted;
  refs.commandHistoryMaximize.textContent = commandHistoryMaximized ? 'Restore size' : 'Maximize';
  refs.commandHistoryMaximize.setAttribute('aria-pressed', String(commandHistoryMaximized));
}
function toggleCommandHistorySize() {
  if (!refs.commandHistoryDialog.open) return;
  commandHistoryMaximized = !commandHistoryMaximized;
  layoutCommandHistoryDialog();
}
function resizeCommandHistoryDialog(rect, dx, dy) {
  commandHistoryMaximized = false;
  commandHistoryBounds = { left: rect.left, top: rect.top, width: rect.width + dx, height: rect.height + dy };
  layoutCommandHistoryDialog();
}
function commandHistoryStatusHtml() {
  // Preflight/libgit2 errors can happen without any Git subprocess. Preserve
  // the full footer message, including line breaks, above the CLI history.
  const message = refs.statusText.title || refs.statusText.textContent;
  if (!message || message === 'Ready') return '';
  const failed = refs.statusDot.classList.contains('error');
  return `<article data-command-app-message class="command-history-row ${failed ? 'failed' : ''}"><div class="command-history-summary"><span class="command-history-state">APP MESSAGE</span><span>Current footer message · not a Git command</span></div><div class="command-history-output"><section${failed ? ' class="stderr"' : ''}><pre>${esc(message)}</pre></section></div></article>`;
}
async function openCommandHistoryDialog() {
  if (refs.commandHistoryDialog.open) return;
  const generation = ++commandHistoryGeneration;
  const appMessage = commandHistoryStatusHtml();
  commandHistoryRepositoryPath = activeRepositoryContext().path || null;
  const recoveryButton = $('#recoverIndexLock');
  recoveryButton.hidden = !invoke || !commandHistoryRepositoryPath;
  recoveryButton.disabled = Boolean(invoke);
  recoveryButton.textContent = 'Check / recover index lock…';
  recoveryButton.title = commandHistoryRepositoryPath ? `Inspect index.lock in ${commandHistoryRepositoryPath}. No automatic cleanup or retry.` : '';
  const empty = '<div class="empty-change">No Git commands recorded yet this session.</div>';
  refs.commandHistoryList.innerHTML = appMessage + (invoke ? '<div class="loading-row"><i class="spinner"></i>Loading commands…</div>' : empty);
  refs.commandHistoryDialog.showModal();
  layoutCommandHistoryDialog();
  refs.commandHistoryList.scrollTop = 0;
  if (!invoke) return;
  try {
    const commands = await invoke('recent_git_commands');
    if (!refs.commandHistoryDialog.open || generation !== commandHistoryGeneration) return;
    refs.commandHistoryList.innerHTML = appMessage + (commands.length ? commands.map(commandHistoryRowHtml).join('') : empty);
  } catch (error) {
    if (!refs.commandHistoryDialog.open || generation !== commandHistoryGeneration) return;
    // Keep the original failure visible even when loading the CLI history fails.
    refs.commandHistoryList.innerHTML = appMessage + `<div class="empty-change">Could not load Git commands: ${esc(String(error))}</div>`;
  } finally {
    if (refs.commandHistoryDialog.open && generation === commandHistoryGeneration) recoveryButton.disabled = false;
  }
}
async function recoverIndexLockFromConsole() {
  const repositoryPath = commandHistoryRepositoryPath;
  const generation = commandHistoryGeneration;
  const current = () => refs.commandHistoryDialog.open && generation === commandHistoryGeneration
    && activeRepositoryContext().path === repositoryPath;
  if (!invoke || !repositoryPath || !current()) return;
  const button = $('#recoverIndexLock');
  if (button.disabled) return;
  const done = beginButtonOperation(button, 'Checking lock…');
  const display = (message, kind) => {
    status(message, kind);
    if (!current()) return;
    refs.commandHistoryList.querySelector('[data-command-app-message]')?.remove();
    refs.commandHistoryList.insertAdjacentHTML('afterbegin', commandHistoryStatusHtml());
    refs.commandHistoryList.scrollTop = 0;
  };
  try {
    const report = await invoke('inspect_index_lock', { repositoryPath });
    if (!current()) return;
    const consent = { label: 'I have stopped Git operations and closed other Git applications using this repository.', checked: false, required: true };
    const ok = await customConfirm(
      `Move this index lock to a backup?\n\n${report.lock_path}\n${report.bytes} bytes · last written ${Math.floor(report.age_seconds / 60)} minute(s) ago\n\nNo running Git process was detected and the lock did not change during inspection. This does not prove that it is abandoned: other applications may use Git internally. Close them before continuing.\n\nOnly index.lock will be moved to a backup inside the Git directory. The index (staging), files, branches and server will not be changed. No process will be killed. Replace/checkout will NOT restart automatically.`,
      { title: 'Recover index lock · local only', danger: true, okLabel: 'Back up & release lock', checkbox: consent });
    if (!ok || !current()) return;
    if (!consent.checked) { display('Recovery cancelled: first confirm that other Git operations and applications are closed. Nothing was changed.', 'notice'); return; }
    const result = await invoke('recover_index_lock', { repositoryPath, ticket: report.ticket, confirmed: true });
    if (!current()) return;
    display(`Index lock moved to backup:\n${result.backup_path}\n\nIndex, local files and branches were not changed. Review the repository, then retry your original action manually. Do not restore the backup over index.`, 'notice');
  } catch (error) { if (current()) display(String(error), 'error'); }
  finally { if (current()) done(); }
}
refs.statusFooter.addEventListener('dblclick', openCommandHistoryDialog);
// Also observe Terminal/background requests even when an unrelated status()
// message cleared the busy dot. Once idle, no IPC polling remains.
setInterval(() => {
  if (inFlightBackendRequests || footerRunningCommands.length || refs.statusDot.classList.contains('busy')) refreshCommandHint();
}, 750);

// Keep progress attached to the exact control the user pressed. The global
// status bar is useful context, but on a busy screen it is too easy to miss
// and the still-normal-looking button makes a slow Git operation look as if
// the click was ignored. This helper changes presentation only: it never
// starts, retries or cancels an operation, and restores the original control
// if the surrounding view was not replaced by the operation's refresh.
function beginButtonOperation(button, label) {
  if (!button) return () => {};
  const previous = { disabled: button.disabled, html: button.innerHTML, ariaBusy: button.getAttribute('aria-busy'), ariaLabel: button.getAttribute('aria-label'), title: button.title };
  const compact = button.textContent.trim().length <= 2;
  button.disabled = true;
  button.classList.add('action-running');
  button.classList.toggle('action-running-compact', compact);
  button.setAttribute('aria-busy', 'true');
  button.setAttribute('aria-label', label);
  button.title = label;
  button.innerHTML = `<i class="spinner" aria-hidden="true"></i>${compact ? '' : `<span>${esc(label)}</span>`}`;
  return () => {
    if (!button.isConnected) return;
    button.disabled = previous.disabled;
    button.classList.remove('action-running', 'action-running-compact');
    if (previous.ariaBusy == null) button.removeAttribute('aria-busy');
    else button.setAttribute('aria-busy', previous.ariaBusy);
    if (previous.ariaLabel == null) button.removeAttribute('aria-label');
    else button.setAttribute('aria-label', previous.ariaLabel);
    button.title = previous.title;
    button.innerHTML = previous.html;
  };
}

function localPathKey(path) {
  const value = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(value) ? value.toLowerCase() : value;
}

function localPathIsInside(parent, candidate) {
  const parentKey = localPathKey(parent);
  const candidateKey = localPathKey(candidate);
  return Boolean(parentKey) && (candidateKey === parentKey || candidateKey.startsWith(`${parentKey}/`));
}

async function refreshGitAfterLocalDriveMutation(paths) {
  directoryCache.clear();
  const repositoryPath = state.repository?.path;
  if (!repositoryPath || !paths.some(path => localPathIsInside(repositoryPath, path))) return;
  // Do not launch an expensive repository scan while the dual-pane workspace
  // is being used: it made both panes flash and contend with navigation after
  // every copy/delete/new-folder command. Project Explorer consumes this flag
  // once, when the user returns to Git, and performs one consolidated refresh.
  state.localDriveGitRefreshPending = true;
}

const localDriveWorkspace = globalThis.LocalDriveWorkspace?.create({
  root: refs.localDrivePanel,
  iconFor,
  invoke,
  notify: status,
  exportSnapshots: downloadSnapshots,
  confirm: (message, options) => customConfirm(message, options),
  prompt: (message, defaultValue, options) => customPrompt(message, defaultValue, options),
  onMutation: paths => refreshGitAfterLocalDriveMutation(paths).catch(error => handleError(error)),
  contextMenu: showFloatingMenu,
});

// Capture sources before opening the picker; navigation must not change what
// the user chose to export. This flow never refreshes or mutates Git state.
async function downloadSnapshots(name, sources, button) {
  if (!invoke || !sources?.length || button?.dataset.exporting) return;
  const captured = JSON.parse(JSON.stringify(sources));
  if (button) { button.dataset.exporting = 'true'; button.disabled = true; }
  try {
    const destinationPath = await invoke('choose_folder');
    if (!destinationPath) return;
    status('Downloading snapshots locally…', 'busy');
    const path = await invoke('export_snapshots', { name, sources: captured, destinationPath });
    status(`Snapshots downloaded: ${path}`);
    showOperationToast(`Snapshots downloaded:\n${path}`, 'success');
    return path;
  } catch (error) { handleError(error); showOperationToast(`Snapshot download failed: ${String(error)}`, 'error'); }
  finally { if (button) { delete button.dataset.exporting; button.disabled = false; } }
}

function fileComparisonDownloadSources(comparison, name) {
  if (Array.isArray(comparison.download_sources) && comparison.download_sources.length === 2) return comparison.download_sources;
  return [
    comparison.local_exists === false ? { kind: 'missing' } : { kind: 'text', name, content: comparison.local_content || '' },
    comparison.remote_exists === false ? { kind: 'missing' } : { kind: 'text', name, content: comparison.remote_content || '' },
  ];
}

function captureFileComparisonDownload(comparison) {
  const name = (comparison.relative_path || state.comparingRow?.relative_path || 'file.txt').split(/[\\/]/).pop();
  state.compareDownloadSnapshot = { name, sources: fileComparisonDownloadSources(comparison, name) };
  $('#compareDownload').disabled = false;
}

function commanderDownloadSnapshot(result, repositoryPath, branchCompareMode) {
  const relative = result.relative_path || '';
  const repository = result.repository_path || repositoryPath;
  const revision = sha => ({ kind: 'revision', repository_path: repository, revision: sha, relative_path: relative });
  const left = result.left_revision || result.leftRevision;
  const right = result.right_revision || result.rightRevision;
  if (branchCompareMode && (!left || !right)) return null;
  if (!branchCompareMode && !result.remote_revision) return null;
  return { name: relative.split('/').pop() || repository.split(/[\\/]/).filter(Boolean).pop() || 'folder',
    sources: branchCompareMode ? [revision(left), revision(right)] : [
      { kind: 'local', path: `${repository.replace(/[\\/]+$/, '')}/${relative}` }, revision(result.remote_revision),
    ] };
}

$('#compareDownload')?.addEventListener('click', async event => {
  const snapshot = state.compareDownloadSnapshot;
  if (!snapshot) return;
  await downloadSnapshots(snapshot.name, snapshot.sources, event.currentTarget);
  $('#compareDownload').disabled = !state.compareDownloadSnapshot;
});
$('#gitCompareDownload')?.addEventListener('click', async event => {
  const snapshot = state.commanderExportSnapshot;
  if (!snapshot || state.commanderComparisonLoading || state.commanderComparisonError) return;
  if (state.compareFlatMode && !commanderComparisonSpec().workspace) {
    const report = comparisonCsvExports.git.snapshot();
    const sources = ComparisonCsv.downloadSources(report);
    if (!sources) return status('Wait for the filtered List to finish, or select matching items.', 'error');
    await downloadSnapshots(snapshot.name, sources, event.currentTarget);
  } else await downloadSnapshots(snapshot.name, snapshot.sources, event.currentTarget);
  renderCommander();
});

function handleError(error) {
  const msg = String(error).toLowerCase();
  if (msg.includes('timed out')) {
    // The backstop is an absolute deadline, not proof of zero progress.
    // Stopping Git does not undo writes made before the interruption.
    const friendly = 'The operation exceeded its time limit. The workspace may be partially updated. Reloading its current state…';
    status(friendly, 'error'); showOperationToast(friendly, 'error');
    const repositoryPath = state.repository?.path;
    if (repositoryPath) setTimeout(() => {
      if (state.repository?.path !== repositoryPath) return;
      directoryCache.clear();
      loadRepository(repositoryPath, { keepPath: true, force: true }).catch(() => status('Could not refresh after the interruption. Refresh the project before continuing.', 'error'));
    }, 300);
    return friendly;
  }
  if (msg.includes('no changes to commit')) { const friendly = 'Nothing to commit — this selection has no uncommitted local changes.'; status(friendly, 'error'); return friendly; }
  const adviceMap = {
    'no upstream': 'Go to Branch Map (Ctrl+Shift+G) → Right-click branch → Set upstream',
    'the selected folder does not exist': 'Check that the drive is connected. If the project moved, use Open repository… to choose its new folder.',
    'the selected folder is unavailable': 'Check that the drive is connected and the folder can be opened, then retry.',
    'access denied to the selected folder': 'Check your access to this folder before retrying.',
    'not a git': 'Choose an existing Git folder with Open repository…',
    'merge conflict': 'Resolve conflicts manually in the files, then stage them',
    'diverged': 'To keep both histories, use “Merge branch…”. To throw away the local branch history, open “Change version” and use “Replace with remote…” on that branch.',
    'non-fast-forward': 'Use "Pull submodule" first. If it also refuses (diverged), resolve manually in a terminal: `git fetch`, `git merge origin/<branch>`, fix conflicts, commit, then push.',
    'authentication': 'Check your Git credentials and SSH keys',
    'permission denied (publickey)': 'Check which SSH key Git is using and whether it has access to this repository.',
    'permission denied': 'Check file permissions and access rights',
    'branch not found': 'Refresh (Ctrl+R) and verify the branch name',
    'remote not found': 'Add a remote in the Remotes view',
  };
  let advice = '';
  for (const [key, val] of Object.entries(adviceMap)) {
    if (msg.includes(key)) { advice = val; break; }
  }
  const fullMsg = advice ? `${error}\n💡 ${advice}` : String(error);
  status(fullMsg, 'error');
  return fullMsg;
}
function clearDetails(message) {
  refs.details.displayedEntry = null;
  refs.details.closest?.('.main-layout')?.classList.add('details-empty-state');
  refs.details.innerHTML = `<div class="details-empty"><svg class="ui-icon details-empty-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14 3H5v18h14V8l-5-5Zm0 0v5h5M8 12h8M8 16h5"/></svg><strong>${esc(message)}</strong><span>Select an item in this view to see only relevant details and actions.</span></div>`;
}

// window.confirm() / window.prompt() are unreliable inside Tauri's WKWebView (macOS) —
// they can silently no-op instead of showing anything, which looks like the app is
// broken. These custom dialogs use the same <dialog> element the rest of the app
// already relies on, so they are guaranteed to actually appear.
function customConfirm(message, options = {}) {
  return new Promise(resolve => {
    const dialog = $('#appConfirmDialog');
    $('#appConfirmTitle').textContent = options.title || 'Confirm';
    $('#appConfirmMessage').textContent = message;
    $('#appConfirmOptionRow').hidden = !options.checkbox;
    $('#appConfirmOptionText').textContent = options.checkbox?.label || '';
    $('#appConfirmOption').checked = !!options.checkbox?.checked;
    $('#appConfirmIcon').textContent = options.danger ? '!' : '?';
    const okButton = $('#appConfirmOk');
    okButton.textContent = options.okLabel || 'Confirm';
    okButton.className = options.danger ? 'danger' : 'confirm';
    const optionInput = $('#appConfirmOption');
    const updateConsent = () => { okButton.disabled = Boolean(options.checkbox?.required && !optionInput.checked); };
    updateConsent();
    const cleanup = (result) => { dialog.close(); okButton.removeEventListener('click', onOk); cancelButton.removeEventListener('click', onCancel); dialog.removeEventListener('cancel', onCancel); optionInput.removeEventListener('change', updateConsent); okButton.disabled = false; resolve(result); };
    const onOk = () => { if (okButton.disabled) return; if (options.checkbox) options.checkbox.checked = optionInput.checked; cleanup(true); };
    const onCancel = () => cleanup(false);
    const cancelButton = $('#appConfirmCancel');
    okButton.addEventListener('click', onOk); cancelButton.addEventListener('click', onCancel); dialog.addEventListener('cancel', onCancel); optionInput.addEventListener('change', updateConsent);
    dialog.showModal();
  });
}

function customPrompt(message, defaultValue = '', options = {}) {
  return new Promise(resolve => {
    const dialog = $('#appPromptDialog');
    $('#appPromptTitle').textContent = options.title || 'Enter value';
    $('#appPromptMessage').textContent = message;
    const singleInput = $('#appPromptInput');
    const textarea = $('#appPromptTextarea');
    dialog.classList.toggle('note-editor', !!options.note);
    textarea.placeholder = options.note ? 'Write a note…' : '';
    if (options.note) $('#appPromptShortcut').textContent = (/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl') + ' + Enter to save';
    singleInput.hidden = !!options.multiline;
    textarea.hidden = !options.multiline;
    const input = options.multiline ? textarea : singleInput;
    input.value = defaultValue;
    const okButton = $('#appPromptOk'); const cancelButton = $('#appPromptCancel');
    okButton.textContent = options.okLabel || 'OK';
    const blocker = $('#appPromptBlocker'); blocker.hidden = !options.blockingReason; blocker.textContent = options.blockingReason || '';
    okButton.disabled = Boolean(options.blockingReason);
    const references = createPolarionCommitReferences({ host: $('#appPromptPolarionRefs'), editor: input, invoke, log: text => jsPerfLog(text, 0), onChange: () => { okButton.disabled = Boolean(options.blockingReason) || !references.canSubmit(); } });
    references.setContext(options.polarionContext || null);
    const cleanup = (result) => { references.dispose(); dialog.close(); okButton.removeEventListener('click', onOk); cancelButton.removeEventListener('click', onCancel); input.removeEventListener('keydown', onKeydown); dialog.removeEventListener('cancel', onCancel); resolve(result); };
    const onOk = () => { if (!options.blockingReason && references.canSubmit()) cleanup(input.value.trim() ? references.message(input.value) : input.value); };
    const onCancel = () => cleanup(null);
    const onKeydown = (event) => { if (event.key === 'Enter' && (!options.multiline || event.metaKey || event.ctrlKey)) { event.preventDefault(); onOk(); } };
    okButton.addEventListener('click', onOk); cancelButton.addEventListener('click', onCancel); input.addEventListener('keydown', onKeydown); dialog.addEventListener('cancel', onCancel);
    dialog.showModal(); input.focus(); input.select();
    if (options.note) {
      const path = $('#appPromptMessage');
      path.scrollTop = path.scrollHeight;
    }
  });
}

function openRepository() {
  if (!invoke) { refs.browserDialog.showModal(); return; }
  status('Choose a repository folder…', 'busy');
  jsPerfLog('choose_folder START', 0);
  const startedAt = performance.now();
  invoke('choose_folder')
    .then(path => { jsPerfLog(`choose_folder result (${(performance.now() - startedAt).toFixed(0)}ms): ${path ? 'selected' : 'cancelled'}`, 0); return path && openRepositoryFast(path); })
    .catch(error => { jsPerfLog(`choose_folder ERROR (${(performance.now() - startedAt).toFixed(0)}ms) category=${diagnosticErrorCategory(error)}`, 0); handleError(error); });
}
function closeRepoPickerMenu() { $('#repoPickerMenu').hidden = true; }
function toggleRepoPickerMenu() { const menu = $('#repoPickerMenu'); menu.hidden = !menu.hidden; }
async function createRepositoryFromPicker() {
  if (!invoke) return refs.browserDialog.showModal();
  try { const path = await invoke('choose_folder'); if (path) { await invoke('init_repository', { path }); await openRepositoryFast(path); } } catch (error) { handleError(error); }
}

function validateCloneForm() { refs.confirmClone.disabled = !refs.cloneUrl.value.trim() || !refs.cloneParent.value.trim() || !refs.cloneName.value.trim(); }
function openCloneDialog() { refs.cloneUrl.value = ''; refs.cloneParent.value = ''; refs.cloneName.value = ''; refs.cloneBranch.value = ''; refs.cloneRecurseSubmodules.checked = false; refs.cloneName.dataset.edited = ''; validateCloneForm(); refs.cloneDialog.showModal(); refs.cloneUrl.focus(); }
async function chooseCloneParent() { if (!invoke) { refs.cloneParent.value = '/projects'; validateCloneForm(); return; } const path = await invoke('choose_folder'); if (path) { refs.cloneParent.value = path; validateCloneForm(); } }
async function confirmClone(event) {
  event.preventDefault(); const url = refs.cloneUrl.value.trim(); const parentPath = refs.cloneParent.value.trim(); const folderName = refs.cloneName.value.trim(); const branch = refs.cloneBranch.value.trim(); const recurseSubmodules = refs.cloneRecurseSubmodules.checked; if (!url || !parentPath || !folderName) return;
  if (!invoke) { refs.cloneDialog.close(); status(`Preview: cloned ${folderName}`); return; }
  refs.confirmClone.disabled = true; refs.confirmClone.textContent = 'Cloning…'; status(`Cloning ${folderName}…`, 'busy');
  try { const path = await invoke('clone_repository', { url, parentPath, folderName, branch: branch || null, recurseSubmodules }); refs.cloneDialog.close(); await openRepositoryFast(path); status(`Cloned and opened ${folderName}`); }
  catch (error) { status(String(error), 'error'); refs.confirmClone.disabled = false; }
  finally { refs.confirmClone.textContent = 'Clone repository'; }
}

function suggestedRepositoryName(url) { return url.trim().replace(/\/$/, '').split(/[/:]/).pop()?.replace(/\.git$/i, '') || ''; }
function resetSubmoduleBrowseSelection() {
  if (!refs.submoduleBrowseSelection) return;
  refs.submoduleBrowseSelection.hidden = true;
  refs.submoduleBrowseSelection.textContent = '';
  refs.submoduleBrowseSelection.dataset.revision = '';
  refs.submoduleBrowseSelection.dataset.kind = '';
  refs.submoduleBrowseSelection.dataset.name = '';
}
function selectedSubmoduleBrowseRevision() {
  const node = refs.submoduleBrowseSelection;
  if (!node || node.hidden || !node.dataset.revision) return { revision: '', kind: '', name: '' };
  return { revision: node.dataset.revision || '', kind: node.dataset.kind || '', name: node.dataset.name || '' };
}
function validateSubmoduleForm() { refs.confirmAddSubmodule.disabled = !refs.submoduleUrl.value.trim() || !refs.submoduleName.value.trim(); if (refs.submoduleDialog.open && refs.submoduleName.value.trim()) { const selected = selectedSubmoduleBrowseRevision(); const revisionNote = selected.revision ? ` · initial ${selected.kind || 'revision'} ${selected.name || revisionDisplay(selected.revision)}` : ''; refs.submoduleAddStatus.textContent = `Will add at /${state.currentPath ? `${state.currentPath}/` : ''}${refs.submoduleName.value.trim()}${revisionNote}`; refs.submoduleAddStatus.className = 'submodule-operation-status'; } }
function openAddSubmoduleDialog() {
  if (!state.repository || state.view !== 'explorer') return;
  const defaultSubmoduleUrl = '../../eng/';
  refs.submoduleUrl.value = defaultSubmoduleUrl; refs.submoduleName.value = ''; refs.submoduleUsername.value = ''; refs.submoduleToken.value = ''; refs.submoduleName.dataset.edited = '';
  resetSubmoduleBrowseSelection();
  refs.submoduleParent.value = state.currentPath ? `/${state.currentPath}` : '/ (repository root)';
  refs.submoduleAddStatus.textContent = `Destination: /${state.currentPath ? `${state.currentPath}/` : ''}…`; refs.submoduleAddStatus.className = 'submodule-operation-status';
  validateSubmoduleForm(); refs.submoduleDialog.showModal(); refs.submoduleUrl.focus(); refs.submoduleUrl.setSelectionRange(defaultSubmoduleUrl.length, defaultSubmoduleUrl.length);
}

function portableSubmoduleUrl(url) {
  const value = String(url || '').trim();
  const match = value.match(/^(?:https?:\/\/github\.vitesco\.io\/|ssh:\/\/(?:git@)?github\.vitesco\.io\/|git@github\.vitesco\.io:)([^/]+)\/([^/]+?)\/?$/i);
  if (!match) return value;
  return `../../${match[1]}/${match[2]}`;
}

function submoduleBrowserRefLabel(ref = {}) {
  const kind = (ref.kind || 'revision').toUpperCase();
  const name = ref.name || revisionDisplay(ref.revision || '');
  const sha = ref.revision ? revisionDisplay(ref.revision) : '';
  return `${kind} ${name}${sha ? ` @ ${sha}` : ''}`;
}
function submoduleRepoCacheKey(repo = {}) {
  return `${state.repository?.path || ''}|${repo.owner || 'eng'}/${repo.name || ''}`;
}
function cacheSubmoduleRefs(repo, refsList = []) {
  if (!repo?.name) return;
  submoduleBrowserRefCache.set(submoduleRepoCacheKey(repo), { refs: refsList, savedAt: Date.now() });
}
function cachedSubmoduleRefs(repo) {
  const cached = repo?.name ? submoduleBrowserRefCache.get(submoduleRepoCacheKey(repo)) : null;
  return cached && Date.now() - cached.savedAt < SUBMODULE_REPOSITORY_CACHE_TTL_MS ? cached.refs : null;
}
function invalidateSubmoduleRefRequest() {
  submoduleRefRequest++;
  finishSubmoduleRefRequest?.();
  finishSubmoduleRefRequest = null;
}
function submoduleRefCounts(refsList) {
  return `${refsList.filter(ref => ref.kind === 'branch').length} branches · ${refsList.filter(ref => ref.kind === 'tag').length} tags`;
}
function submoduleRefQueryLooksLikeSha(query = '') {
  return /^[0-9a-f]{7,40}$/i.test(String(query).trim());
}
function submoduleRefMatches(ref = {}, query = '') {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  return [ref.name, ref.kind, ref.revision, ref.subject, ref.date]
    .filter(Boolean)
    .some(value => String(value).toLowerCase().includes(needle));
}
function submoduleBrowserRefKey(ref = {}) {
  return `${ref.kind || ''}|${ref.name || ''}|${ref.revision || ''}`;
}
function submoduleBrowserSelectedCompareRefs() {
  const knownRefs = new Map((submoduleBrowserState.allRefs || []).map(ref => [submoduleBrowserRefKey(ref), ref]));
  return (submoduleBrowserState.selectedRefs || [])
    .map(ref => knownRefs.get(submoduleBrowserRefKey(ref)))
    .filter(Boolean);
}
function updateSubmoduleBrowserActions() {
  const selected = submoduleBrowserSelectedCompareRefs();
  refs.inspectSubmoduleBrowser.disabled = !submoduleBrowserState.selectedRepository;
  if (refs.compareSubmoduleBrowser) {
    refs.compareSubmoduleBrowser.disabled = !submoduleBrowserState.selectedRepository || !selected.length;
    refs.compareSubmoduleBrowser.textContent = selected.length >= 2 ? 'Compare selected revisions' : 'Compare with default';
    refs.compareSubmoduleBrowser.title = selected.length >= 2
      ? 'Compare the first two selected revisions'
      : 'Compare the selected revision with the repository default branch when available';
  }
  refs.applySubmoduleBrowser.disabled = !submoduleBrowserState.selectedRepository;
}
function resetSubmoduleBrowser() {
  invalidateSubmoduleRefRequest();
  refs.inspectSubmoduleBrowser.disabled = true;
  submoduleBrowserState = { repositories: [], selectedRepository: null, allRefs: [], refs: [], selectedRef: null, selectedRefs: [] };
  refs.submoduleBrowserAuth.hidden = true;
  refs.submoduleRepoResults.innerHTML = '<div class="version-loading">Search in github.vitesco.io/eng.</div>';
  refs.submoduleRefResults.innerHTML = '<div class="version-loading">No repository selected.</div>';
  refs.submoduleRefHint.textContent = 'Select a repository first.';
  refs.submoduleBrowserStatus.textContent = 'Nothing selected yet.';
  refs.applySubmoduleBrowser.disabled = true;
  if (refs.compareSubmoduleBrowser) refs.compareSubmoduleBrowser.disabled = true;
  refs.submoduleRefSearch.value = '';
}
function openSubmoduleBrowser() {
  if (!state.repository) return;
  resetSubmoduleBrowser();
  const current = refs.submoduleUrl.value.trim();
  const seed = current.replace(/^(\.\.\/\.\.\/eng\/|https:\/\/github\.vitesco\.io\/eng\/)/, '').replace(/\.git$/i, '').replace(/[^\w.-].*$/, '');
  refs.submoduleRepoSearch.value = seed && seed !== '../../eng/' ? seed : '';
  refs.submoduleBrowserDialog.showModal();
  refs.submoduleRepoSearch.focus();
  if (refs.submoduleRepoSearch.value.trim().length >= 2) searchSubmoduleRepositories(false, { allowCache: true });
}
function renderSubmoduleRepositoryResults() {
  const selected = submoduleBrowserState.selectedRepository;
  refs.submoduleRepoResults.innerHTML = submoduleBrowserState.repositories.map(repo => {
    const details = [repo.description, repo.default_branch ? `default ${repo.default_branch}` : ''].filter(Boolean).join(' · ');
    return `<button type="button" class="submodule-browser-row submodule-repo-row ${selected?.full_name === repo.full_name ? 'selected' : ''}" data-submodule-repo="${esc(repo.full_name)}">
      <span class="submodule-repo-main"><strong>${esc(repo.name)}</strong>${details ? `<small>${esc(details)}</small>` : ''}</span>
      <code>${esc(repo.portable_url)}</code>
      <span class="submodule-browser-row-action">${selected?.full_name === repo.full_name ? 'Selected' : 'Select'}</span>
    </button>`;
  }).join('') || '<div class="version-loading">No repositories found.</div>';
  refs.submoduleRepoResults.querySelectorAll('[data-submodule-repo]').forEach(button => button.addEventListener('click', () => {
    const repo = submoduleBrowserState.repositories.find(item => item.full_name === button.dataset.submoduleRepo);
    if (repo) selectSubmoduleRepository(repo);
  }));
}
function renderSubmoduleRefResults() {
  const selected = submoduleBrowserState.selectedRef;
  const compareKeys = new Set((submoduleBrowserState.selectedRefs || []).map(submoduleBrowserRefKey));
  refs.submoduleRefResults.innerHTML = submoduleBrowserState.refs.map((ref, index) => {
    const isSelected = selected?.kind === ref.kind && selected?.name === ref.name && selected?.revision === ref.revision;
    const isCompareSelected = compareKeys.has(submoduleBrowserRefKey(ref));
    const refKind = ref.kind || 'commit';
    const subject = ref.subject || (refKind === 'commit' ? 'Exact commit SHA' : `${refKind} tip`);
    return `<div class="submodule-browser-row submodule-ref-row ${isSelected ? 'selected' : ''} ${isCompareSelected ? 'compare-selected' : ''}" data-submodule-ref-index="${index}">
      <button type="button" class="submodule-ref-main" title="Click to use this revision. Cmd/Ctrl-click to add it to Compare selected.">
        <span class="submodule-browser-kind ${esc(refKind)}">${esc(refKind)}</span>
        <span class="submodule-ref-title"><strong>${esc(ref.name || revisionDisplay(ref.revision))}</strong><small>${esc(subject)}</small></span>
        <span class="submodule-ref-meta"><code>${esc(revisionDisplay(ref.revision))}</code>${ref.date ? `<small>${esc(ref.date)}</small>` : ''}</span>
      </button>
      <button type="button" class="submodule-ref-action" data-submodule-ref-download="${index}" title="Download this exact revision to a local folder"><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M10 2v10m-4-4 4 4 4-4M3 13v4h14v-4"/></svg><b>Export</b></button>
      <button type="button" class="submodule-ref-action" data-submodule-ref-compare="${index}" title="Compare this revision with the repository default branch, or with another selected revision"><span><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><use href="#gdd-swap"/></svg></span><b>Compare</b></button>
    </div>`;
  }).join('') || '<div class="version-loading">No refs found. Type a branch, tag or SHA and press Find.</div>';
  refs.submoduleRefResults.querySelectorAll('.submodule-ref-main').forEach(button => button.addEventListener('click', event => {
    const row = button.closest('[data-submodule-ref-index]');
    const ref = submoduleBrowserState.refs[Number(row?.dataset.submoduleRefIndex)];
    if (!ref) return;
    if (event.metaKey || event.ctrlKey) {
      const key = submoduleBrowserRefKey(ref);
      const selectedRefs = submoduleBrowserSelectedCompareRefs();
      submoduleBrowserState.selectedRefs = selectedRefs.some(item => submoduleBrowserRefKey(item) === key)
        ? selectedRefs.filter(item => submoduleBrowserRefKey(item) !== key)
        : [...selectedRefs, ref].slice(-2);
      refs.submoduleBrowserStatus.textContent = `${submoduleBrowserState.selectedRefs.length} revision${submoduleBrowserState.selectedRefs.length === 1 ? '' : 's'} selected for compare.`;
    } else {
      submoduleBrowserState.selectedRef = ref;
      submoduleBrowserState.selectedRefs = [ref];
      refs.submoduleBrowserStatus.textContent = `${submoduleBrowserState.selectedRepository?.full_name || ''} · ${submoduleBrowserRefLabel(ref)}`;
    }
    refs.applySubmoduleBrowser.disabled = false;
    updateSubmoduleBrowserActions();
    renderSubmoduleRefResults();
  }));
  refs.submoduleRefResults.querySelectorAll('[data-submodule-ref-download]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    const ref = submoduleBrowserState.refs[Number(button.dataset.submoduleRefDownload)];
    if (ref) exportGithubModuleRevisionFromBrowser(ref, button).catch(error => handleError(error));
  }));
  refs.submoduleRefResults.querySelectorAll('[data-submodule-ref-compare]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    const ref = submoduleBrowserState.refs[Number(button.dataset.submoduleRefCompare)];
    if (ref) openGithubModuleCompareFromBrowser(ref).catch(error => handleError(error));
  }));
  updateSubmoduleBrowserActions();
}
function filterLoadedSubmoduleRefs(query = refs.submoduleRefSearch.value.trim()) {
  const repo = submoduleBrowserState.selectedRepository;
  if (!repo) { refs.submoduleRefResults.innerHTML = '<div class="version-loading">Select a repository first.</div>'; return 0; }
  if (!submoduleBrowserState.refsComplete) {
    if (!finishSubmoduleRefRequest) refs.submoduleRefResults.innerHTML = '<div class="version-loading">Refs are not loaded yet. Press Find once.</div>';
    return 0;
  }
  const filtered = submoduleBrowserState.allRefs.filter(ref => submoduleRefMatches(ref, query));
  submoduleBrowserState.refs = filtered;
  submoduleBrowserState.selectedRef = filtered.some(ref => ref === submoduleBrowserState.selectedRef) ? submoduleBrowserState.selectedRef : null;
  refs.applySubmoduleBrowser.disabled = !submoduleBrowserState.selectedRepository || false;
  refs.submoduleBrowserStatus.textContent = query
    ? `${repo.full_name}: ${filtered.length} local matches · ${submoduleRefCounts(submoduleBrowserState.allRefs)} loaded.`
    : `${repo.full_name}: ${submoduleRefCounts(submoduleBrowserState.allRefs)} loaded from server. Filtering is local; refresh to check for new refs.`;
  renderSubmoduleRefResults();
  updateSubmoduleBrowserActions();
  return filtered.length;
}
function submoduleBrowserNeedsAuthentication(error) {
  return /GitHub API authentication is required|GitHub API authentication failed|GitHub repository search failed with HTTP (401|403)/i.test(String(error));
}
async function searchSubmoduleRepositories(interactiveAuth = false, options = {}) {
  if (submoduleBrowserSearchBusy) return;
  const query = refs.submoduleRepoSearch.value.trim();
  if (query.length < 2) { refs.submoduleRepoResults.innerHTML = '<div class="version-loading">Type at least 2 characters.</div>'; return; }
  invalidateSubmoduleRefRequest();
  const cacheKey = query.toLocaleLowerCase();
  const cached = submoduleBrowserRepositoryCache.get(cacheKey);
  if (!interactiveAuth && options.allowCache && cached && Date.now() - cached.savedAt < SUBMODULE_REPOSITORY_CACHE_TTL_MS) {
    submoduleBrowserState.repositories = cached.results;
    refs.submoduleBrowserAuth.hidden = true;
    refs.submoduleBrowserStatus.textContent = `${cached.results.length} repositories found · recent result. Search again to refresh.`;
    renderSubmoduleRepositoryResults();
    return;
  }
  submoduleBrowserSearchBusy = true;
  const repositoryPath = state.repository.path;
  const activeButton = interactiveAuth ? refs.connectSubmoduleBrowser : refs.runSubmoduleRepoSearch;
  const otherButton = interactiveAuth ? refs.runSubmoduleRepoSearch : refs.connectSubmoduleBrowser;
  const otherWasDisabled = otherButton.disabled;
  otherButton.disabled = true;
  const finish = beginButtonOperation(activeButton, interactiveAuth ? 'Connecting…' : 'Searching…');
  refs.submoduleBrowserAuth.hidden = !interactiveAuth;
  if (interactiveAuth) refs.submoduleBrowserAuthText.textContent = 'Complete the Git Credential Manager sign-in in your browser. Git DrillDown will then retry this search.';
  refs.submoduleRepoResults.innerHTML = `<div class="version-loading"><i class="spinner"></i>${interactiveAuth ? 'Waiting for Git Credential Manager sign-in…' : 'Searching github.vitesco.io/eng…'}</div>`;
  refs.submoduleRefResults.innerHTML = '<div class="version-loading">Select a repository first.</div>';
  submoduleBrowserState.selectedRepository = null; submoduleBrowserState.refs = []; submoduleBrowserState.selectedRef = null; submoduleBrowserState.selectedRefs = []; refs.applySubmoduleBrowser.disabled = true; updateSubmoduleBrowserActions();
  try {
    const results = invoke ? await invoke('search_github_modules', { repositoryPath, query, limit: 25, interactiveAuth }) : [
      { name: `sw-pkg-0G-${query}_demo`, full_name: `eng/sw-pkg-0G-${query}_demo`, owner: 'eng', portable_url: `../../eng/sw-pkg-0G-${query}_demo.git`, description: 'Preview repository', default_branch: 'main' }
    ];
    if (!refs.submoduleBrowserDialog.open || state.repository?.path !== repositoryPath) return;
    submoduleBrowserState.repositories = results || [];
    submoduleBrowserRepositoryCache.set(cacheKey, { savedAt: Date.now(), results: submoduleBrowserState.repositories });
    refs.submoduleBrowserAuth.hidden = true;
    refs.submoduleBrowserStatus.textContent = `${submoduleBrowserState.repositories.length} repositories found.`;
    renderSubmoduleRepositoryResults();
  } catch (error) {
    if (!refs.submoduleBrowserDialog.open || state.repository?.path !== repositoryPath) return;
    refs.submoduleBrowserAuth.hidden = !(interactiveAuth || submoduleBrowserNeedsAuthentication(error));
    if (!refs.submoduleBrowserAuth.hidden) refs.submoduleBrowserAuthText.textContent = interactiveAuth
      ? 'Sign-in or repository access is still unavailable. Check the error below, then retry if needed.'
      : 'No usable GitHub Enterprise credential was found. Connect through Git Credential Manager to retry this search.';
    refs.submoduleRepoResults.innerHTML = `<div class="version-loading">${esc(String(error))}</div>`;
    refs.submoduleBrowserStatus.textContent = String(error);
  } finally { finish(); otherButton.disabled = otherWasDisabled; submoduleBrowserSearchBusy = false; }
}
async function selectSubmoduleRepository(repo) {
  invalidateSubmoduleRefRequest();
  submoduleBrowserState.selectedRepository = repo;
  submoduleBrowserState.selectedRef = null;
  submoduleBrowserState.selectedRefs = [];
  const cached = cachedSubmoduleRefs(repo);
  submoduleBrowserState.refsComplete = cached !== null;
  submoduleBrowserState.allRefs = cached || [];
  submoduleBrowserState.refs = [];
  refs.applySubmoduleBrowser.disabled = false;
  updateSubmoduleBrowserActions();
  refs.submoduleRefHint.textContent = repo.full_name;
  refs.submoduleRefSearch.value = '';
  refs.submoduleBrowserStatus.textContent = `${repo.full_name} selected. Pick a branch/tag/commit, or use its default checkout.`;
  renderSubmoduleRepositoryResults();
  if (submoduleBrowserState.refsComplete) {
    filterLoadedSubmoduleRefs('');
  } else {
    await searchSubmoduleRefs('', { forceRemote: true });
  }
}
async function searchSubmoduleRefs(query = refs.submoduleRefSearch.value.trim(), options = {}) {
  const repo = submoduleBrowserState.selectedRepository;
  if (!repo) { refs.submoduleRefResults.innerHTML = '<div class="version-loading">Select a repository first.</div>'; return; }
  const trimmedQuery = options.forceRemote || !submoduleBrowserState.refsComplete ? '' : String(query || '').trim();
  if (!options.forceRemote && submoduleBrowserState.refsComplete) {
    const matches = filterLoadedSubmoduleRefs(trimmedQuery);
    if (matches || !submoduleRefQueryLooksLikeSha(trimmedQuery)) return;
  }
  invalidateSubmoduleRefRequest();
  const request = submoduleRefRequest;
  const model = submoduleBrowserState;
  const repositoryPath = state.repository.path;
  const current = () => request === submoduleRefRequest && model === submoduleBrowserState
    && model.selectedRepository === repo && refs.submoduleBrowserDialog.open && state.repository?.path === repositoryPath;
  const started = performance.now();
  finishSubmoduleRefRequest = beginButtonOperation(refs.runSubmoduleRefSearch, 'Finding…');
  submoduleBrowserState.refs = [];
  refs.submoduleRefResults.innerHTML = `<div class="version-loading"><i class="spinner"></i>${trimmedQuery ? 'Looking up exact revision…' : 'Reading branches and tags…'}</div>`;
  try {
    const refsList = invoke ? await invoke('github_module_refs', { repositoryPath: state.repository.path, owner: repo.owner || 'eng', repositoryName: repo.name, query: trimmedQuery, limit: trimmedQuery ? 180 : null }) : [
      { name: 'main', revision: '1111111111111111111111111111111111111111', kind: 'branch', subject: '', date: '' },
      { name: 'v1.0.0', revision: '2222222222222222222222222222222222222222', kind: 'tag', subject: '', date: '' }
    ];
    if (!current()) { jsPerfLog('submodule_browser_refs: stale response discarded', performance.now() - started); return; }
    if (!trimmedQuery) {
      submoduleBrowserState.allRefs = refsList || [];
      submoduleBrowserState.refsComplete = true;
      cacheSubmoduleRefs(repo, submoduleBrowserState.allRefs);
      submoduleBrowserState.refs = submoduleBrowserState.allRefs;
    } else {
      const known = new Map(submoduleBrowserState.allRefs.map(ref => [`${ref.kind}|${ref.name}|${ref.revision}`, ref]));
      for (const ref of refsList || []) known.set(`${ref.kind}|${ref.name}|${ref.revision}`, ref);
      submoduleBrowserState.allRefs = [...known.values()];
      submoduleBrowserState.refs = (refsList || []).length ? refsList : submoduleBrowserState.allRefs.filter(ref => submoduleRefMatches(ref, trimmedQuery));
    }
    submoduleBrowserState.selectedRef = null;
    const knownKeys = new Set(submoduleBrowserState.allRefs.map(submoduleBrowserRefKey));
    submoduleBrowserState.selectedRefs = submoduleBrowserSelectedCompareRefs().filter(ref => knownKeys.has(submoduleBrowserRefKey(ref)));
    // Apply the latest typed filter, not the query at the start of the request.
    filterLoadedSubmoduleRefs();
    jsPerfLog(`submodule_browser_refs: ${submoduleRefCounts(submoduleBrowserState.allRefs)} visible=${submoduleBrowserState.refs.length} lookup=${trimmedQuery ? 'sha' : 'complete'}`, performance.now() - started);
  } catch (error) {
    if (!current()) return;
    refs.submoduleRefResults.innerHTML = `<div class="version-loading">${esc(String(error))}</div>`;
    refs.submoduleBrowserStatus.textContent = String(error);
  } finally {
    if (request === submoduleRefRequest) {
      finishSubmoduleRefRequest?.();
      finishSubmoduleRefRequest = null;
      refs.submoduleBrowserDialog.dispatchEvent?.(new Event('module-refs-settled'));
    }
  }
}
function applySubmoduleBrowserSelection() {
  const repo = submoduleBrowserState.selectedRepository;
  if (!repo) return;
  refs.submoduleUrl.value = repo.portable_url || `../../${repo.owner || 'eng'}/${repo.name}.git`;
  if (!refs.submoduleName.dataset.edited) refs.submoduleName.value = suggestedRepositoryName(repo.name || refs.submoduleUrl.value);
  const ref = submoduleBrowserState.selectedRef;
  if (ref?.revision) {
    refs.submoduleBrowseSelection.hidden = false;
    refs.submoduleBrowseSelection.dataset.revision = ref.revision;
    refs.submoduleBrowseSelection.dataset.kind = ref.kind || 'commit';
    refs.submoduleBrowseSelection.dataset.name = ref.name || '';
    refs.submoduleBrowseSelection.textContent = `Initial checkout: ${submoduleBrowserRefLabel(ref)}. The .gitmodules URL stays portable: ${refs.submoduleUrl.value}`;
  } else {
    resetSubmoduleBrowseSelection();
  }
  refs.submoduleBrowserDialog.close();
  validateSubmoduleForm();
  refs.submoduleName.focus();
}

function browserRefCompareValue(ref = {}) {
  return ref.kind === 'commit' ? compactRevisionValue(ref.revision || ref.name || '') : (ref.name || compactRevisionValue(ref.revision || ''));
}
function defaultBrowserCompareRef() {
  const repo = submoduleBrowserState.selectedRepository;
  const refsList = submoduleBrowserState.allRefs || [];
  const defaultBranch = repo?.default_branch || 'main';
  return refsList.find(ref => ref.kind === 'branch' && ref.name === defaultBranch)
    || refsList.find(ref => ref.kind === 'branch' && ref.name === 'main')
    || refsList.find(ref => ref.kind === 'branch')
    || refsList[0]
    || null;
}
async function openGithubModuleCompareFromBrowser(anchorRef = null, inspectedPair = null, model = submoduleBrowserState) {
  const repo = model.selectedRepository;
  if (!repo) return status('Select a module repository first.', 'error');
  const selected = inspectedPair || submoduleBrowserSelectedCompareRefs();
  const pair = inspectedPair || (selected.length >= 2
    ? selected.slice(0, 2)
    : [defaultBrowserCompareRef(), anchorRef || selected[0]].filter(Boolean));
  if (pair.length < 2) return status('Select one revision and make sure the repository has a default branch, or Cmd/Ctrl-click two revisions.', 'error');
  const [left, right] = pair;
  const leftRef = inspectedPair ? left.revision : browserRefCompareValue(left);
  const rightRef = inspectedPair ? right.revision : browserRefCompareValue(right);
  if (!leftRef || !rightRef) return status('Could not resolve the selected revisions.', 'error');
  rememberComparisonSession();
  state.compareMode = 'submodule';
  state.subCompareFlatMode = false;
  state.comparisonContext = null; // This browser comparison has no local checkout scope.
  state.view = 'commander';
  state.commanderPath = '';
  state.submoduleCompare = {
    name: repo.name,
    submodulePath: '',
    externalOwner: repo.owner || 'eng',
    externalRepositoryName: repo.name,
    externalFullName: repo.full_name || `${repo.owner || 'eng'}/${repo.name}`,
    leftRef,
    rightRef,
    leftRevision: '',
    rightRevision: '',
    revisionOptions: submoduleRevisionOptionsFromVersions(model.allRefs || []),
    rows: [],
    leftOnlyCommits: [],
    rightOnlyCommits: [],
  };
  if (model === submoduleBrowserState) {
    refs.submoduleBrowserDialog.close();
    if (refs.submoduleDialog.open) refs.submoduleDialog.close();
  }
  render();
  await openSubmoduleCompareDirectory('');
}
async function exportGithubModuleRevisionFromBrowser(ref, button = null, revision = null, repo = submoduleBrowserState.selectedRepository) {
  if (!repo || !ref?.revision) return status('Select a module revision first.', 'error');
  if (!invoke) return status(`Preview: export ${repo.name} ${revisionDisplay(ref.revision)}`);
  status(`Choose where to export ${repo.name} ${revisionDisplay(ref.revision)}…`, 'busy');
  const destinationPath = await invoke('choose_folder');
  if (!destinationPath) return status('Snapshot export cancelled.');
  const finish = button ? beginButtonOperation(button, '…') : () => {};
  try {
    status(`Exporting ${repo.name} ${revisionDisplay(ref.revision)}…`, 'busy');
    const result = await invoke('export_github_module_revision_snapshot', {
      repositoryPath: state.repository.path,
      owner: repo.owner || 'eng',
      repositoryName: repo.name,
      revision: revision || browserRefCompareValue(ref),
      destinationPath,
    });
    const path = result.path || destinationPath;
    status(`Exported ${repo.name} ${revisionDisplay(result.revision || ref.revision)}`);
    showOperationToast(`Exported ${repo.name} snapshot to ${path}`, 'success');
  } catch (error) {
    const message = handleError(error);
    showOperationToast(`Could not export module snapshot: ${message}`, 'error');
  } finally {
    finish();
  }
}
async function confirmAddSubmodule() {
  const url = refs.submoduleUrl.value.trim(), folderName = refs.submoduleName.value.trim(), parentPath = state.currentPath, username = refs.submoduleUsername.value.trim(), accessToken = refs.submoduleToken.value;
  if (!url || !folderName || !state.repository) return;
  if (!invoke) { refs.submoduleDialog.close(); return status(`Preview: added ${folderName} in /${parentPath}`); }
  refs.confirmAddSubmodule.disabled = true; refs.confirmAddSubmodule.textContent = 'Adding…'; refs.submoduleAddStatus.textContent = `Cloning into /${parentPath ? `${parentPath}/` : ''}${folderName}…`; refs.submoduleAddStatus.className = 'submodule-operation-status busy'; status(`Cloning submodule ${folderName}…`, 'busy');
  try {
    const selected = selectedSubmoduleBrowseRevision();
    const addedPath = await invoke('add_submodule', { repositoryPath: state.repository.path, parentPath, url, folderName, username, accessToken, initialRevision: selected.revision || null, initialRevisionKind: selected.kind || null, initialRevisionName: selected.name || null });
    refs.submoduleDialog.close(); directoryCache.clear(); await loadRepository(state.repository.path, { reopenPath: parentPath }); selectEntry(addedPath);
    state.changesScope = 'global'; refs.changesDrawer.classList.add('open');
    const message = `${addedPath} added. Commit .gitmodules + the submodule link, then Publish/Push that commit to the server.`; status(message); showOperationToast(message);
  } catch (error) { const message = String(error); refs.submoduleAddStatus.textContent = `Not added: ${message}`; refs.submoduleAddStatus.className = 'submodule-operation-status error'; status(message, 'error'); showOperationToast(`Submodule was not added: ${message}`, 'error'); refs.confirmAddSubmodule.disabled = false; }
  finally { refs.confirmAddSubmodule.textContent = 'Add submodule'; }
}

// Shared by loadRepository and openRepositoryFast — whichever of the two
// runs *most recently* wins. Without this, opening a repository (fast phase
// shown immediately) followed quickly by some action that itself calls the
// full, synchronous loadRepository (e.g. Refresh, or any mutation's own
// reload) could have the fast-open's background status fetch finish *after*
// that fuller load and stomp its already-complete, more accurate state with
// stale data.
let repoOpenGeneration = 0;

async function loadRepository(path, options = {}) {
  rememberComparisonSession();
  let generation;
  // Everything here, including the flush below, is inside this try —
  // flushPendingTogglesNow used to be called *before* this try started, so
  // its safety-net timeout (or any other rejection) would propagate as an
  // unhandled promise rejection straight out of loadRepository: no status
  // message, no log, the caller silently never reaching load_repository at
  // all — exactly the symptom reported ("Open Repository" doing nothing,
  // no open_repository_fast in the log, no visible error).
  try {
    // Must happen before anything else here reads/mutates state.repository —
    // this flushes (or discards, per flushPendingTogglesNow's own guards)
    // whatever's pending against the repository that's *currently* open,
    // before this call potentially switches to a different one or refreshes
    // this one out from under a still-in-flight checkbox click.
    await flushPendingTogglesNow({}, 'the Stage operation');
    generation = ++repoOpenGeneration;
    status('Reading repository…', 'busy');
    const keepPath = options.keepPath ? state.currentPath : '';
    // Most callers already know exactly which folder they want open again after
    // the reload (the one the action just happened in) — without this, they'd
    // have to call openDirectory a second time themselves right after this
    // function's own internal one below, reloading the folder twice (once for
    // whatever keepPath resolves to, immediately discarded, then again for the
    // folder they actually wanted). Passing it here makes this the only load.
    const reopenPath = options.reopenPath !== undefined ? options.reopenPath : keepPath;
    // A plain refresh must not silently kick you out of whatever view you were
    // looking at (e.g. Branch Map) back to Project Explorer — that made a
    // just-refreshed history look unchanged when really you just weren't
    // looking at it anymore. Only reset the view for a genuine fresh open.
    const keepView = options.keepPath ? state.view : 'explorer';
    const data = await invoke('load_repository', { path, force: Boolean(options.force) });
    // A newer open/reload already started (and will do its own render) while
    // this one's backend call was in flight — applying this one now would
    // stomp whatever that newer one already showed.
    if (generation !== repoOpenGeneration) return false;
    // `data.commits` (assigned onto state.commits below) is always the full,
    // unscoped history — a scoped "History · <path>" view can't stay correctly
    // scoped through a refresh without re-querying that same scope, so it
    // falls back to the full Branch Map instead of showing stale-looking
    // scoped chrome over full data.
    directoryCache.clear(); Object.assign(state, data); setRepositoryOriginForPath(data.repository.path, options.origin || null, { preserve: true }); state.allCommits = data.commits; state.historyScope = ''; state.historyKind = ''; state.view = keepView; state.commanderPath = options.keepPath ? state.commanderPath : ''; state.commanderRows = options.keepPath ? state.commanderRows : [];
    // load_repository always includes real, complete status — whatever
    // openRepositoryFast's still-pending background fetch was doing is moot now.
    state.statusReady = true;
    state.remoteRef = data.branches.find(branch => branch.remote)?.name || '';
    await ensureDrillDownNotesLoaded(data.repository.path);
    // Keep the parent's stash count current. The sidebar exposes Stash and
    // Stashes as separate actions even when this is zero; submodules have
    // their own independently loaded lists.
    state.hasStash = state.stashes.length > 0; updateStashUI();
    await openDirectory(reopenPath, { force: true }); status(`${data.commits.length} commits loaded`);
    addRecentRepo(path, data.repository.name);
    updatePublishIndicator();
    await checkForMergeConflicts();
    return true;
  } catch (error) {
    // Post-action callers must distinguish a failed display refresh from a
    // failed Git operation. Keep the existing behaviour for ordinary opens.
    if (options.throwOnError) {
      if (generation !== undefined && generation !== repoOpenGeneration) return false;
      throw error;
    }
    handleError(error); return false;
  }
}

function showCompletedActionRefreshFailure(completionMessage, error) {
  const message = `${completionMessage}\nDisplay refresh failed. Use Refresh to reload the current state.\nDetails: ${String(error)}`;
  status(message, 'notice'); showOperationToast(message, 'error');
  jsPerfLog(`post_action_refresh: outcome=failed operation_completed=true category=${diagnosticErrorCategory(error)}`, 0);
}

async function refreshAfterCompletedAction(repositoryPath, completionMessage, options = {}, refreshRemotes = false) {
  if (state.repository?.path !== repositoryPath) return false;
  try {
    if (!await loadRepository(repositoryPath, { ...options, throwOnError: true })) return false;
    if (refreshRemotes && !await loadRemotes({ throwOnError: true })) return false;
    return true;
  } catch (error) {
    if (state.repository?.path === repositoryPath) showCompletedActionRefreshFailure(completionMessage, error);
    return false;
  }
}

async function refreshAfterFetch(repositoryPath, completionMessage) {
  const originalGeneration = repoOpenGeneration;
  let generation = originalGeneration;
  const sameContext = () => state.repository?.path === repositoryPath && repoOpenGeneration === generation;
  const startedAt = performance.now();
  try {
    if (!sameContext()) return false;
    // Scoped/embedded histories keep their specialized full refresh. Do not
    // replace a folder/child history with the parent's unscoped commit list.
    if (state.historyScope || state.submoduleGraph) {
      jsPerfLog('fetch_refresh: phase=full_fallback reason=scoped_history', 0);
      return await refreshAfterCompletedAction(repositoryPath, completionMessage, { keepPath: true }, true);
    }
    await flushPendingTogglesNow({}, 'the Stage operation');
    if (!sameContext()) return false;
    generation = ++repoOpenGeneration; // retire pre-Fetch reads, including status
    const folderRequest = explorerRequestSeq;
    const head = { head_oid: state.repository.head_oid, branch: state.repository.current_branch || '' };
    const target = { owner: repositoryPath, repositoryPath, generation, submodulePath: '',
      rootHead: head.head_oid, rootBranch: state.repository.current_branch, expectedHead: head };
    const metadata = (async () => {
      const [data, remotes] = await Promise.all([
        invoke('open_repository_fast', { path: repositoryPath }),
        invoke('list_remotes', { repositoryPath }),
      ]);
      if (!sameContext()) return 'obsolete';
      if (data.repository.head_oid !== head.head_oid || data.repository.current_branch !== head.branch ||
          state.repository.head_oid !== head.head_oid || (state.repository.current_branch || '') !== head.branch) return 'head-changed';
      // FastRepositoryData contains no changes. Keep the draft, staged rows,
      // folder, selection, compare setup and view while the scan catches up.
      state.repository = { ...data.repository, path: repositoryPath };
      state.branches = data.branches; state.allCommits = data.commits;
      // The user may have opened a scoped history while this read was pending.
      if (!state.historyScope && !state.submoduleGraph) {
        state.commits = data.commits; state.commits_truncated = data.commits_truncated;
      }
      state.stashes = data.stashes; state.hasStash = data.stashes.length > 0;
      state.submodule_paths = data.submodule_paths; state.remotes = remotes;
      if (!state.remoteRef) state.remoteRef = data.branches.find(branch => branch.remote)?.name || '';
      render();
      status(`${completionMessage} References updated; verifying local status…`, 'busy');
      jsPerfLog('fetch_refresh: phase=references_visible full_reload=false', performance.now() - startedAt);
      return 'applied';
    })();
    // The existing navigation job gates writes and keeps previous rows usable.
    // Folder clicks join it; keep the barrier until BOTH local reads settle.
    const verification = navigationRefresh.ensure(target, { readStatus: true, completeWith: metadata });
    // Observe both failures immediately. A fast refs result is painted without
    // waiting for status; a failed scan must never become "everything updated".
    const [refsResult, statusResult] = await Promise.allSettled([metadata, verification]);
    if (!sameContext()) return false;
    if (refsResult.status === 'fulfilled' && refsResult.value === 'head-changed') {
      jsPerfLog('fetch_refresh: phase=full_fallback reason=head_changed', performance.now() - startedAt);
      return await refreshAfterCompletedAction(repositoryPath, completionMessage, { keepPath: true, force: true }, true);
    }
    const failures = [refsResult, statusResult].filter(result => result.status === 'rejected');
    if (failures.length) throw new Error(failures.map(result => String(result.reason?.message || result.reason)).join('\n'));
    if (refsResult.value !== 'applied' || statusResult.value?.obsolete) return false;
    // Navigation during verification already repaints its own destination.
    // Only repaint here if no folder navigation has taken ownership meanwhile.
    if (state.view === 'explorer' && explorerRequestSeq === folderRequest) {
      await openDirectory(state.currentPath, { force: true, keepVisible: true, preserveSelection: true, explorerOnly: true });
    }
    if (!sameContext()) return false;
    updatePublishIndicator();
    await checkForMergeConflicts();
    if (!sameContext()) return false;
    jsPerfLog('fetch_refresh: phase=verified full_reload=false', performance.now() - startedAt);
    return true;
  } catch (error) {
    if (sameContext()) showCompletedActionRefreshFailure(completionMessage, error);
    jsPerfLog(`fetch_refresh: phase=failed category=${diagnosticErrorCategory(error)}`, performance.now() - startedAt);
    return false;
  }
}

async function refreshRepository(button = null) {
  if (!state.repository) return;
  const finishButton = beginButtonOperation(button, 'Refreshing…');
  try {
    status('Refreshing repository from disk…', 'busy');
    if (state.submoduleGraph) {
      const graph = state.submoduleGraph;
      await openSubmoduleGraph({ kind: 'submodule', relative_path: graph.relativePath, name: graph.name }, { refresh: true });
      if (state.submoduleGraph?.relativePath === graph.relativePath && state.repository?.path === graph.parentRepositoryPath) status(`${graph.name}: history refreshed from local refs. Use Fetch for new server versions.`);
      return;
    }
    const refreshed = await loadRepository(state.repository.path, { keepPath: true, force: true });
    if (!refreshed) return;
    const msg = `Repository refreshed — ${state.commits.length} commits loaded.`;
    status(msg);
    showOperationToast(msg, 'success');
  } finally {
    finishButton();
  }
}

// The fast, read-only first phase for *opening a repository specifically* —
// see open_repository_fast's own doc comment for the full reasoning
// (skips the two genuinely expensive parts: the submodule reconciliation
// scan and the full status scan, measured 62x faster on a synthetic
// combined-stress case). Shows structure — folders, files, branches,
// commits — immediately; Stage/Delete/Commit/switch branch stay refused
// (state.statusReady = false) until the background completion below applies
// real status. Explicit Refresh and mutation reloads keep using
// loadRepository above; post-Fetch refresh reuses only the fast backend
// read, not this initial-open function or its UI resets.
async function openRepositoryFast(path, options = {}) {
  rememberComparisonSession();
  // Real "Open Repository" — always a genuine backend call, never served
  // from directoryCache (that cache only ever holds *folder listings* inside
  // an already-open repository, keyed by relative path within it; opening a
  // repository, this one included, has no cache-hit path at all). Logged
  // explicitly so a missing open_repository_fast line in the log is never
  // ambiguous with "it was served from somewhere else".
  jsPerfLog('openRepositoryFast START', 0);
  const openStarted = performance.now();
  // Everything, including the flush, is inside this try — see loadRepository's
  // identical comment for why: this call used to happen before any try
  // started here, so its safety-net timeout (or any other rejection) would
  // silently abort this function with no status message and no log entry —
  // exactly the reported symptom (choosing "Open Repository" again did
  // nothing, open_repository_fast never appeared in the log, no error shown).
  try {
    await flushPendingTogglesNow({}, 'the Stage operation');
    const generation = ++repoOpenGeneration;
    status('Opening repository…', 'busy');
    jsPerfLog('invoke(open_repository_fast) START', 0);
    const invokeStarted = performance.now();
    const data = await invoke('open_repository_fast', { path }).then(
      result => { jsPerfLog(`invoke(open_repository_fast) SUCCESS (${(performance.now() - invokeStarted).toFixed(0)}ms)`, 0); return result; },
      error => {
        const category = diagnosticErrorCategory(error);
        jsPerfLog(`invoke(open_repository_fast) ERROR (${(performance.now() - invokeStarted).toFixed(0)}ms) category=${category}`, 0);
        if (generation === repoOpenGeneration && options.recent && ['folder-missing', 'not-a-folder', 'folder-unavailable', 'permission-denied'].includes(category)) {
          recentFolderIssues.set(options.recent, category === 'permission-denied' ? 'Access denied' : String(error?.message || error));
          syncRecentFolderIssues();
        }
        throw error;
      },
    );
    if (generation !== repoOpenGeneration) { jsPerfLog('openRepositoryFast generation mismatch, discarding result', 0); return; }
    directoryCache.clear();
    closeSubmoduleGraph(); // a stale submodule context must never survive switching repositories
    Object.assign(state, data);
    setRepositoryOriginForPath(data.repository.path, options.origin || null, { preserve: false });
    state.changes = []; state.statusReady = false; state.statusOpenFailed = false; state.activeSubmodule = null;
    state.graphPrimaryBranch = null; // a different repository's branches share nothing with the last one's picker choice
    state.allCommits = data.commits; state.historyScope = ''; state.historyKind = ''; state.view = 'explorer'; state.commanderPath = ''; state.commanderRows = [];
    state.remoteRef = data.branches.find(branch => branch.remote)?.name || '';
    await ensureDrillDownNotesLoaded(data.repository.path);
    state.hasStash = state.stashes.length > 0; updateStashUI();
    // Filesystem-only, no Git calls at all — see list_directory_fast's own
    // doc comment for exactly what this replaces: calling the *normal*
    // openDirectory('') here (root's scope is the empty string) was actually
    // triggering a full, unscoped status scan of its own, on top of the one
    // open_repository_fast was built to skip — a real perf log caught this
    // directly (2.67-4.58s). The root is now visible with zero Git work at all.
    await openDirectoryFast(normalizeRepositoryRelativePath(options.reopenPath || ''));
    if (generation !== repoOpenGeneration || state.repository?.path !== data.repository.path) return;
    jsPerfLog(`repository_open: initial_folder_loaded entries=${state.entries.length} branches=${data.branches.length} submodules=${data.submodule_paths.length}`, performance.now() - openStarted);
    status(`${data.commits.length} commits loaded — checking status…`, 'busy');
    addRecentRepo(path, data.repository.name);
    updatePublishIndicator();
    await checkForMergeConflicts();
    if (generation !== repoOpenGeneration || state.repository?.path !== data.repository.path) return;
    completeRepositoryOpenStatus(data.repository.path, generation, openStarted);
    jsPerfLog(`openRepositoryFast END (${(performance.now() - openStarted).toFixed(0)}ms)`, 0);
  } catch (error) { jsPerfLog(`openRepositoryFast ERROR (${(performance.now() - openStarted).toFixed(0)}ms) category=${diagnosticErrorCategory(error)}`, 0); handleError(error); }
}

async function completeRepositoryOpenStatus(path, generation, openStarted) {
  try {
    // One verification request, including any intermediate read-only updates.
    jsPerfLog('statusRefresh requested reason=fast_repository_open', 0);
    const preview = state.submodule_paths?.length ? startStatusPreview(path, generation, () => !state.statusReady) : null;
    let changes;
    try {
      changes = await invoke('refresh_status', { repositoryPath: path, ...preview?.args });
    } finally { preview?.close(); }
    // A newer open, or the real loadRepository, already ran (or is running)
    // since this fast-open started — its own state is what should stay on
    // screen, not this catching up a moment later and overwriting it.
    if (generation !== repoOpenGeneration || state.repository?.path !== path) return;
    state.changes = changes; state.statusReady = true;
    jsPerfLog(`repository_open: status_ready changes=${changes.length}`, performance.now() - openStarted);
    updateChangeBadge();
    // Reloads whatever folder is actually on screen with real status —
    // *not* a second full scan: refresh_status just populated the backend's
    // full-scan cache, and load_directory's own status lookup opportunistically
    // reuses a fresh full scan instead of running its own scoped one when
    // one's already sitting there (see worktree_status's own doc comment).
    if (state.view === 'explorer') await openDirectory(state.currentPath, { force: true, keepVisible: true, preserveSelection: true, explorerOnly: true });
    if (generation !== repoOpenGeneration || state.repository?.path !== path) return;
    render();
    status(`${state.commits.length} commits loaded`);
    ipcDiagnostics?.applied(changes);
  } catch (error) {
    if (generation !== repoOpenGeneration || state.repository?.path !== path) return;
    state.statusOpenFailed = !state.statusReady;
    paintStatusPreview(null);
    handleError(error);
  }
}

function startStatusPreview(owner, generation, valid) {
  const repository = state.repository;
  const started = performance.now();
  const current = () => generation === repoOpenGeneration && state.repository === repository && repository.path === owner && valid();
  const watch = window.GitDrillDownStatusProgress.watch({
    Channel: window.__TAURI__?.core?.Channel, repository, folder: state.currentPath, modules: state.submodule_paths,
    current, paint: paintStatusPreview, prioritize: args => invoke('prioritize_status_folder', args),
    log: label => jsPerfLog(`status_progress: ${label}`, performance.now() - started),
  });
  if (!watch) return null;
  state.statusWatch = watch;
  return { args: watch.args, close() {
    const displayed = watch.current();
    watch.close();
    if (state.statusWatch !== watch) return;
    state.statusWatch = null;
    if (displayed && state.statusReady) paintStatusPreview(null);
  } };
}

// Patch the badges, never replace a file button during a double-click or
// disturb selection, scroll, the details view or the user's commit message.
function paintStatusPreview(preview) {
  updateChangeBadge();
  if (state.view === 'explorer') {
    const rows = refs.fileList.querySelectorAll('[data-entry]');
    // A cached folder may have been drawn before its verification began.
    if (!explorerRenderState.visibleEntries && preview) {
      const shown = new Set([...rows].map(row => row.dataset.entry));
      explorerRenderState.visibleEntries = new Map(state.entries.filter(entry => shown.has(entry.relative_path)).map(entry => [entry.relative_path, entry]));
    }
    for (const row of rows) {
      const entry = explorerRenderState.visibleEntries?.get(row.dataset.entry);
      if (!entry) continue;
      const hint = preview?.hint(entry);
      const old = row.querySelector('.git-state');
      if (!old || (!hint && !old.hasAttribute('data-preview'))) continue;
      const next = hint ? (hint.status || 'checked') : null;
      if (next !== old.getAttribute('data-preview')) old.outerHTML = gitState(entry, hint);
    }
    updateFolderChangeCount();
  }
  if (refs.changesDrawer.classList.contains('open')) {
    if (!state.statusReady || preview) renderStatusPreview(preview);
    else renderChanges();
  }
}

async function rememberParentReturn(target) {
  if (!invoke || !state.statusReady || state.repository?.path !== target.parent_path) return;
  const generation = repoOpenGeneration;
  const stamp = await invoke('capture_repository_return', { repositoryPath: target.parent_path });
  if (generation !== repoOpenGeneration || state.repository?.path !== target.parent_path) return;
  if (!stamp) { jsPerfLog('repositoryReturn snapshot unavailable: cache is cold/expired or parent has an active Git operation', 0); return; }
  const keys = ['repository','repositoryOrigin','branches','commits','allCommits','selectedCommit','commits_truncated','changes','stashes','submodule_paths',
    'currentPath','entries','selectedEntry','remoteRef','remotes','graphPrimaryBranch','branchStartMarker','graphCommitCompareAnchor',
    'graphBranchCompareAnchor','graphRefFilter','graphOnlyRefMatches','graphOnlySearchMatches','graphSearchCurrentId','graphSearchQuery','drillDownNotes','drillDownNotesRepositoryPath','drillDownNotesError','changesScope'];
  const data = {}; keys.forEach(key => { data[key] = state[key]; });
  const snapshot = { stamp, parentPath: target.parent_path, submodulePath: target.submodule_path, data: structuredClone(data),
    directories: structuredClone([...directoryCache]), message: refs.commitMessage.value, search: refs.search.value,
    scroll: refs.fileList.parentElement?.scrollTop || 0 };
  parentReturnSnapshots.delete(target.path); parentReturnSnapshots.set(target.path, snapshot);
  while (parentReturnSnapshots.size > 4) parentReturnSnapshots.delete(parentReturnSnapshots.keys().next().value);
}

async function returnToParentRepository() {
  const origin = state.repositoryOrigin;
  if (!origin?.parentPath || state.consoleCommandRunning) return;
  try {
    await flushPendingTogglesNow({}, 'the Stage operation');
    if (state.consoleCommandRunning || commitWriteRunning || inFlightRepositoryWrites || activeStagingOperation || pendingToggleFlight || pendingToggles.size) {
      throw new Error('A Git write is still running. Wait for it to finish before returning to the parent repository.');
    }
    if (state.repositoryOrigin !== origin) return;
    const snapshot = parentReturnSnapshots.get(state.repository.path);
    if (!snapshot || snapshot.parentPath !== origin.parentPath || snapshot.submodulePath !== origin.submodulePath) {
      jsPerfLog(`repositoryReturn fallback: reason=${snapshot ? 'snapshot-context-mismatch' : 'no-saved-snapshot'} full_reopen=true`, 0);
      return openRepositoryFast(origin.parentPath, { reopenPath: parentPathOf(origin.submodulePath) });
    }
    parentReturnSnapshots.delete(state.repository.path);
    const generation = ++repoOpenGeneration;
    ++explorerRequestSeq; closeSubmoduleGraph(); resetFooterForContextChange();
    Object.assign(state, snapshot.data); state.view = 'explorer'; state.statusReady = false; state.activeSubmodule = null;
    state.historyScope = ''; state.historyKind = ''; state.commanderRows = []; state.submoduleCompare = null; state.submoduleMergeReview = null;
    directoryCache.clear(); snapshot.directories.forEach(([path, entries]) => directoryCache.set(path, entries));
    refs.commitMessage.value = snapshot.message; refs.search.value = snapshot.search;
    state.hasStash = state.stashes.length > 0; updateStashUI();
    render(); clearDetails('Parent repository restored · checking submodule status');
    if (refs.fileList.parentElement) refs.fileList.parentElement.scrollTop = snapshot.scroll;
    jsPerfLog('repositoryReturn cached-frame restored; validating parent and one gitlink', 0);
    const changes = await invoke('resume_repository_return', { repositoryPath: origin.parentPath, submodulePath: origin.submodulePath, stamp: snapshot.stamp });
    if (generation !== repoOpenGeneration || state.repository?.path !== origin.parentPath) return;
    if (!changes) {
      jsPerfLog('repositoryReturn fallback: saved metadata/cache no longer reusable', 0);
      return openRepositoryFast(origin.parentPath, { reopenPath: snapshot.data.currentPath, origin: snapshot.data.repositoryOrigin });
    }
    state.changes = changes; state.statusReady = true;
    // Only repaint the visible parent folder from the patched backend cache.
    // No branch/history reload, reconciliation or whole-repository scan.
    const folder = state.currentPath;
    if (state.view === 'explorer') await openDirectory(folder, { force: true, explorerOnly: true });
    else updateChangeBadge();
    if (generation !== repoOpenGeneration || state.repository?.path !== origin.parentPath) return;
    if (state.view === 'explorer' && state.currentPath === snapshot.data.currentPath && refs.fileList.parentElement) refs.fileList.parentElement.scrollTop = snapshot.scroll;
    addRecentRepo(origin.parentPath, state.repository.name); updatePublishIndicator();
    status('Returned to parent · submodule status updated');
    jsPerfLog('repositoryReturn complete full_reload=false full_status_scan=false', 0);
  } catch (error) {
    handleError(error);
    // Keep mutation guards closed on an unverified snapshot. Manual Refresh
    // uses the original complete verification path if this check failed.
  }
}

// Availability belongs to this session only. A successful open replaces the
// entry object, so a delayed probe can never mark a reopened checkout.
const recentFolderIssues = new WeakMap();
let recentCheckAt = -Infinity, checkingRecent = false;

function recentRepoKey(repo) {
  const clean = path => String(path || '').replace(/[\\/]+$/, '');
  const origin = originForRecentRepo(repo);
  return JSON.stringify([clean(repo.path), clean(origin?.parentPath), clean(origin?.submodulePath)]);
}

function removeRecentRepo(repo) {
  // Remove only this visible shortcut, including its trailing-slash aliases.
  // Leave the checkout, its saved parent navigation and other contexts alone.
  const key = recentRepoKey(repo);
  const remaining = recentRepos.filter(item => recentRepoKey(item) !== key);
  localStorage.setItem('recentRepos', JSON.stringify(remaining));
  recentRepos.splice(0, recentRepos.length, ...remaining);
  renderRecentRepos();
}

function syncRecentFolderIssues() {
  $('#recentReposList').querySelectorAll('.recent-repo-btn').forEach(button => {
    const repo = recentRepos[Number(button.dataset.recentIndex)];
    const issue = recentFolderIssues.get(repo);
    button.parentElement.classList.toggle('recent-unavailable', !!issue);
    const title = button.dataset.repoTitle;
    button.title = issue ? `${issue}. Click to retry.\n${title}` : title;
    button.setAttribute('aria-label', button.title);
  });
}

async function checkRecentFolders() {
  if (!invoke || checkingRecent || !recentRepos.length || $('#recentReposBar').hidden ||
      performance.now() - recentCheckAt < 60000) return;
  checkingRecent = true;
  recentCheckAt = performance.now();
  const snapshot = recentRepos.slice(0, 10);
  const previous = snapshot.map(repo => recentFolderIssues.get(repo));
  try {
    const issues = await invoke('check_recent_folders', { paths: snapshot.map(repo => repo.path) });
    if (!Array.isArray(issues) || issues.length !== snapshot.length) return;
    snapshot.forEach((repo, index) => {
      if (recentFolderIssues.get(repo) !== previous[index]) return;
      if (issues[index]) recentFolderIssues.set(repo, issues[index]);
      else recentFolderIssues.delete(repo);
    });
    syncRecentFolderIssues();
  } catch {
    // Optional hints must not disrupt an open or disable a shortcut.
  } finally { checkingRecent = false; }
}

function renderRecentRepos() {
  const list = $('#recentReposList');
  if (recentRepos.length === 0) { list.innerHTML = ''; $('#recentReposBar').hidden = true; return; }
  $('#recentReposBar').hidden = false;
  const nameCounts = new Map();
  recentRepos.forEach(repo => nameCounts.set(repo.name, (nameCounts.get(repo.name) || 0) + 1));
  const parts = recentRepos.map(repo => String(repo.path || '').split(/[\\/]/).filter(Boolean));
  // The same checkout can be opened with or without a trailing separator.
  // Keep the original indices and any distinct submodule return paths.
  const seen = new Set();
  list.innerHTML = recentRepos.map((repo, index) => {
    const origin = originForRecentRepo(repo);
    const key = recentRepoKey(repo);
    if (seen.has(key)) return '';
    seen.add(key);
    const subtitle = origin ? `Submodule of ${origin.parentName}` : repo.path;
    const pathParts = parts[index];
    const parentName = pathParts.at(-2) || '';
    let displayName = (nameCounts.get(repo.name) || 0) > 1 && parentName ? `${parentName} / ${repo.name}` : repo.name;
    // Keep the distinguishing folder first, even when two checkouts share
    // both the project name and the immediate parent directory.
    if ((nameCounts.get(repo.name) || 0) > 1) {
      let depth = 2;
      while (depth < pathParts.length && parts.some((other, i) => i !== index &&
        recentRepos[i].name === repo.name && other.join('/') !== pathParts.join('/') &&
        other.slice(-depth).join('/') === pathParts.slice(-depth).join('/'))) {
        depth++;
        displayName = pathParts.slice(-depth).join(' / ');
      }
    }
    const title = origin ? `${repo.path}\nSubmodule ${origin.submodulePath} of ${origin.parentPath}` : repo.path;
    return `<span class="recent-repo-item">
      <button type="button" class="recent-repo-btn ${origin ? 'submodule-recent' : ''}" data-recent-index="${index}" data-path="${esc(repo.path)}" data-repo-title="${esc(title)}"><strong>${esc(displayName)}</strong>${origin ? `<small>${esc(subtitle)}</small>` : ''}</button>
      <button type="button" class="recent-repo-remove" aria-label="Remove ${esc(repo.path)} from Recent" title="Remove from Recent only">×</button>
    </span>`;
  }).join('');
  list.querySelectorAll('.recent-repo-btn').forEach(btn => {
    const repo = recentRepos[Number(btn.dataset.recentIndex)];
    btn.addEventListener('click', () => openRepositoryFast(repo.path, { origin: originForRecentRepo(repo), recent: repo }));
    btn.nextElementSibling.addEventListener('click', () => {
      const index = [...list.children].indexOf(btn.parentElement);
      removeRecentRepo(repo);
      const next = list.children[index] || list.lastElementChild;
      next?.querySelector('.recent-repo-btn').focus({ preventScroll: true });
    });
  });
  syncRecentFolderIssues();
}

$('#recentReposList').addEventListener('pointerenter', checkRecentFolders);
$('#recentReposList').addEventListener('focusin', checkRecentFolders);
$('#closeRecentRepos').addEventListener('click', () => $('#recentReposBar').hidden = true);
refs.parentRepositoryButton.addEventListener('click', () => {
  returnToParentRepository();
});

// Drag & Drop - open files in editor
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  if (!e.dataTransfer?.files?.length) return;
  const files = Array.from(e.dataTransfer.files);
  files.slice(0, 1).forEach(file => {
    if (file.type.startsWith('text/') || file.name.endsWith('.md') || file.name.endsWith('.txt')) {
      const reader = new FileReader();
      // A dropped browser File has no verified repository-relative path.
      // Never save its basename over an unrelated file in the current repo.
      reader.onload = event => openEditorDocument({ title: `View ${file.name}`, relativePath: file.name, readOnly: true, previewContent: event.target.result });
      reader.readAsText(file);
    }
  });
});

const updatePublishIndicatorGuard = createRequestGuard();
function publishAheadBehindText(info) {
  if (!info) return '';
  if (!info.remote_branch_exists) return 'new remote branch';
  const ahead = Number(info.ahead) || 0;
  const behind = Number(info.behind) || 0;
  if (ahead && behind) return `${ahead} ahead / ${behind} behind`;
  if (ahead) return `${ahead} ahead`;
  if (behind) return `${behind} behind`;
  return 'in sync';
}

function detachedHeadWorkMessage(action = 'publish') {
  const sha = state.repository?.head_oid ? ` at ${state.repository.head_oid.slice(0, 8)}` : '';
  const repoLabel = state.repositoryOrigin
    ? `${state.repositoryOrigin.submoduleName} is open as a full repository`
    : 'This repository';
  const verb = action === 'commit' ? 'commit' : 'publish';
  return `${repoLabel}, but it is on Detached HEAD${sha}. Create or switch to a branch first, then ${verb}. Detached commits are easy to lose and cannot be shown as normal Unpublished branch commits.`;
}

function blockDetachedHeadWork(action = 'publish') {
  if (!state.repository?.head_detached) return false;
  const message = detachedHeadWorkMessage(action);
  status(message, 'error');
  showOperationToast(message, 'error');
  return true;
}

async function updatePublishIndicator() {
  if (!invoke || !state.repository) return;
  const stillCurrent = updatePublishIndicatorGuard();
  try {
    if (state.repository.head_detached) {
      refs.publishBadge.textContent = '!';
      refs.publishSubtitle.textContent = `Detached HEAD — create/switch to a branch before publishing ${state.repository.head_oid ? state.repository.head_oid.slice(0, 8) : 'this commit'}`;
      return;
    }
    state.remotes = await invoke('list_remotes', { repositoryPath: state.repository.path });
    if (!stillCurrent()) return;
    const remote = state.remotes[0]?.name, branch = state.repository.current_branch;
    if (!remote || !branch) { refs.publishBadge.textContent = '—'; refs.publishSubtitle.textContent = 'No remote or detached HEAD'; return; }
    const info = await invoke('publish_status', { repositoryPath: state.repository.path, branch, remote });
    if (!stillCurrent()) return;
    refs.publishBadge.textContent = info.commits.length;
    const comparison = publishAheadBehindText(info);
    refs.publishSubtitle.textContent = info.commits.length
      ? `${info.commits.length} commit${info.commits.length === 1 ? '' : 's'} to publish · ${comparison}`
      : `Everything is on the server · ${comparison}`;
  } catch (_) { if (stillCurrent()) { refs.publishBadge.textContent = '!'; refs.publishSubtitle.textContent = 'Cannot compare with server branch'; } }
}

// Never displays the literal string "HEAD" as if it were a branch name —
// see RepositoryInfo's own doc comment in repository.rs: current_branch is
// always "" when head_detached, specifically so callers can't accidentally
// do that. Shows the real commit instead, which is the only reliable
// "where am I" for a detached checkout (routine for a submodule right after
// `git submodule update` or "Reset submodule").
function describeBranch(repositoryInfo) {
  if (!repositoryInfo) return 'No branch';
  if (repositoryInfo.head_detached) return repositoryInfo.head_oid ? `Detached HEAD at ${repositoryInfo.head_oid.slice(0, 8)}` : 'Detached HEAD';
  return repositoryInfo.current_branch || 'No branch';
}

function renderCommitScope() {
  const activeScope = state.selectedEntry?.relative_path || state.currentPath;
  const activeName = state.selectedEntry?.name || (state.currentPath ? state.currentPath.split('/').pop() : state.repository?.name);
  refs.commitScope.textContent = state.selectedEntry ? `Commit ${activeName}` : state.currentPath ? 'Commit folder' : 'Commit repository';
  const scopeChangeCount = state.repository ? state.changes.filter(change => !activeScope || change.path === activeScope || change.path.startsWith(`${activeScope}/`)).length : 0;
  refs.commitScope.disabled = !scopeChangeCount;
  refs.commitScope.title = scopeChangeCount ? '' : 'Nothing to commit here — no uncommitted local changes in this scope';
}

function viewSearchCopy(view, compareMode) {
  if (view === 'explorer') return { placeholder: 'Filter this folder', description: 'Filter files and folders in the current folder' };
  if (view === 'commander') return { placeholder: 'Filter files…', description: compareMode === 'local-drive' ? 'Filter both local folders' : 'Filter the current comparison by file or folder name' };
  return { placeholder: 'Search history…', description: 'Search messages, authors, SHAs, branches and tags · Enter: next match · Shift+Enter: previous match' };
}

function render() {
  syncNavigationRefreshNotice();
  const loaded = Boolean(state.repository);
  document.body.classList.toggle('commander-mode', ['commander','remotes'].includes(state.view));
  document.body.classList.toggle('comparison-view', state.view === 'commander');
  if (loaded && !state.remoteRef) state.remoteRef = state.branches.find(branch => branch.remote)?.name || '';
  refs.emptyState.hidden = loaded; refs.explorerView.hidden = !loaded || state.view !== 'explorer'; refs.commanderView.hidden = !loaded || state.view !== 'commander'; refs.graphView.hidden = !loaded || state.view !== 'graph'; refs.remotesView.hidden = !loaded || state.view !== 'remotes';
  refs.repoName.textContent = loaded ? state.repository.name : 'Open a repository';
  refs.repoPath.textContent = loaded ? state.repository.path : 'Choose an existing Git folder';
  refs.currentBranch.textContent = loaded ? describeBranch(state.repository) : 'No branch';
  // "Submodule Reference Changes" (state.historyKind === 'submodule-refs')
  // gets its own explicit title, deliberately distinct from both "History
  // · <path>" (a plain folder/file's own path_history) and "Submodule
  // History · <name>" (the submodule's own Branch Map) — the whole point
  // of Message C's point 1 is that a user must never be unsure which of
  // these three they're looking at.
  refs.viewTitle.textContent = state.view === 'explorer' ? 'Project Explorer' : state.view === 'commander' ? 'Compare & Sync' : state.view === 'remotes' ? 'Remotes' : state.submoduleGraph ? `Submodule History · ${state.submoduleGraph.relativePath}` : state.historyKind === 'submodule-refs' ? `Submodule Reference Changes · ${state.historyScope}` : state.historyScope ? `History · ${state.historyScope}` : 'Repository History';
  refs.graphSubtitle.textContent = !loaded ? 'Navigate folders and inspect every item in your repository.' : state.view === 'explorer' ? `${state.entries.length} items in ${state.currentPath || state.repository.name}` : state.view === 'commander' ? (state.compareMode === 'local-drive' ? 'Two independent local folders. Copy safely without overwriting; delete through Trash/Recycle Bin.' : state.compareMode === 'history' ? 'Compare this folder’s local files or historical snapshots. No checkout or restore.' : state.compareMode === 'submodule' ? 'Compare two exact revisions of the same submodule without checking anything out.' : state.gitCompareMode === 'refs' ? 'Compare branches, tags or commits without checking anything out.' : 'Compare the workspace with a cached remote snapshot—no second checkout.') : state.view === 'remotes' ? 'Configured server locations and explicit fetch controls.' : state.historyKind === 'submodule-refs' ? `Parent-repository commits that changed this submodule's recorded version — not ${state.historyScope}'s own history` : state.historyScope ? `Commits touching ${state.historyScope}` : state.submoduleGraph ? 'Commits, branches and release tags for this submodule' : 'Commits, branches and release tags';
  const searchCopy = viewSearchCopy(state.view, state.compareMode);
  refs.search.placeholder = searchCopy.placeholder;
  refs.search.title = searchCopy.description;
  refs.search.setAttribute('aria-label', searchCopy.description);
  refs.search.closest('label').hidden = state.view === 'remotes';
  const localDriveMode = state.view === 'commander' && state.compareMode === 'local-drive';
  if (!localDriveMode) localDriveWorkspace?.deactivate();
  refs.goUp.hidden = refs.reloadFolder.hidden = !['explorer','commander'].includes(state.view) || localDriveMode; refs.goUp.disabled = state.view === 'explorer' ? !state.currentPath : !state.commanderPath;
  refs.showPathHistory.hidden = state.view !== 'explorer' || !loaded;
  // Folder/file commit is now an item action in the right-side details
  // panel, where the selected scope is explicit. Keeping it in the header
  // made the toolbar crowded and too easy to confuse with a repository-wide
  // commit.
  refs.commitScope.hidden = true;
  // UTRUD is intentionally kept in the selected item details panel only.
  // In the header it competed with History/Commit/Add submodule and pushed
  // the toolbar outside the page on narrower windows.
  refs.runCurrentUtrud.hidden = true;
  $('#showFolderChanges').hidden = state.view !== 'explorer' || !loaded;
  $('#addSubmodule').hidden = state.view !== 'explorer' || !loaded;
  updateFolderChangeCount();
  renderCommitScope();
  $('#navExplorer').classList.toggle('active', state.view === 'explorer'); $('#navGraph').classList.toggle('active', state.view === 'graph');
  $('#navCommander').classList.toggle('active', state.view === 'commander');
  $('#navRemotes').classList.toggle('active', state.view === 'remotes');
  refs.locationRepository.textContent = state.submoduleGraph?.name || state.repository?.name || '—'; refs.locationBranch.textContent = describeBranch(state.submoduleGraph ? state.submoduleGraph.repository : state.repository); refs.locationPath.textContent = state.view === 'commander' ? (state.compareMode === 'local-drive' ? 'Folder Compare' : state.compareMode === 'history' ? `Folder history /${state.commanderPath}` : state.compareMode === 'submodule' ? `Submodule compare /${state.commanderPath}` : state.gitCompareMode === 'refs' ? `Git compare /${state.commanderPath}` : `/${state.commanderPath}`) : state.view === 'explorer' ? `/${state.currentPath}` : state.view === 'graph' ? 'commit history' : 'remote configuration';
  const activeOrigin = loaded && state.repositoryOrigin?.repositoryPath === state.repository?.path ? state.repositoryOrigin : null;
  refs.parentRepositoryButton.hidden = !activeOrigin;
  if (activeOrigin) {
    refs.parentRepositoryName.textContent = `${activeOrigin.parentName} / ${activeOrigin.submodulePath}`;
    refs.parentRepositoryButton.title = `Return to ${activeOrigin.parentName}: ${activeOrigin.parentPath}`;
    if (!state.submoduleGraph) refs.locationPath.textContent = `${refs.locationPath.textContent} · submodule of ${activeOrigin.parentName}`;
  }
  refs.leaveSubmoduleGraph.hidden = !state.submoduleGraph;
  // Every view used to be rebuilt on every render() call regardless of which
  // one was actually visible — navigating folders in Explorer also rebuilt
  // the branch graph (up to 500 commits, plus a real layout pass reading
  // offsetTop/offsetHeight per row), the Commander comparison view, and the
  // Remotes view, none of which were even on screen. Only the view that's
  // actually active gets rebuilt now; switching to one calls render() again
  // right after anyway, which builds it fresh at that point.
  renderBranches();
  if (state.view === 'explorer') renderExplorer();
  if (state.view === 'commander') renderCommander();
  if (state.view === 'graph') renderGraph();
  if (state.view === 'remotes') renderRemotes();
  updateChangeBadge();
  updateStashUI();
  if (refs.changesDrawer.classList.contains('open')) renderChanges();
  // Independent of everything above: this only invalidates a displayed PR
  // result when its repository/branch changes. It never starts a network
  // request; Connect/Refresh inside the panel is the sole trigger.
  mainPrStatusPanel?.refreshIfContextChanged();
  renderSubmodulePrHeading();
  submodulePrStatusPanel?.refreshIfContextChanged();
}

function comparisonRepository() {
  return state.comparisonContext?.owner === state.repository?.path
    ? (state.comparisonContext.repository || { path: state.comparisonContext.repositoryPath, name: state.comparisonContext.name }) : state.repository;
}
function comparisonBranches() {
  return state.comparisonContext?.owner === state.repository?.path ? (state.comparisonContext.branches || []) : state.branches;
}
function setCompareOrigin(path = '', submodulePath = '') {
  const previous = comparisonRepository()?.path;
  state.comparisonContext = ComparisonNavigation.origin(state.repository, path, submodulePath);
  if (previous !== state.comparisonContext.repositoryPath) {
    state.branchCompareLeftRef = ''; state.branchCompareRightRef = ''; state.remoteRef = '';
  }
  if (!submodulePath) state.comparisonContext.branches = state.branches || [];
  state.commanderComparisonResult = null;
  state.commanderComparisonError = '';
}
async function ensureComparisonContext(context) {
  if (context.ready) return;
  if (!invoke) { context.ready = true; return; }
  context.pending ||= invoke('comparison_context', { repositoryPath: context.repositoryPath })
    .then(data => { context.repository = data.repository; context.branches = data.branches; context.ready = true; })
    .finally(() => { context.pending = null; });
  await context.pending;
}
function commanderComparisonSpec() {
  const history = state.compareMode === 'history';
  const selection = history ? folderHistoryComparison.selection() : null;
  const workspace = history ? selection.left === ComparisonNavigation.WORKTREE : state.gitCompareMode !== 'refs';
  return { repositoryPath: comparisonRepository()?.path, workspace,
    leftRef: history ? selection.left : workspace ? 'Working tree' : state.branchCompareLeftRef,
    rightRef: history ? selection.right : workspace ? state.remoteRef : state.branchCompareRightRef };
}
function renderComparisonLocation() {
  const context = state.comparisonContext;
  $('#compareGitInfo').hidden = !['git', 'history'].includes(state.compareMode);
  const node = $('#compareOrigin');
  if (!node) return;
  if (state.compareMode === 'submodule' && state.submoduleCompare?.externalFullName) {
    node.textContent = `External module · ${state.submoduleCompare.externalFullName} · no local checkout selected`;
    return;
  }
  node.textContent = context?.owner === state.repository?.path
    ? `Starting folder · ${context.name} /${context.originPath || ''} · ${context.repositoryPath}${context.submodulePath ? ' · submodule repository' : ''}`
    : `Repository · ${state.repository?.path || ''}`;
}

function renderCommanderBreadcrumbs() {
  const target = state.compareMode === 'submodule' ? refs.subCompareBreadcrumbs : refs.commanderBreadcrumbs;
  const rootName = state.compareMode === 'submodule' ? (state.submoduleCompare?.name || 'Submodule') : (comparisonRepository()?.name || 'Repository');
  const parts = state.commanderPath ? state.commanderPath.split('/') : []; let accumulated = '';
  target.innerHTML = `<button class="crumb root" data-commander-path=""><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true"><use href="#gdd-folder"/></svg> ${esc(rootName)}</button>` + parts.map(part => {
    accumulated = accumulated ? `${accumulated}/${part}` : part; return `<span class="crumb-separator">›</span><button class="crumb" data-commander-path="${esc(accumulated)}">${esc(part)}</button>`;
  }).join('');
  target.querySelectorAll('[data-commander-path]').forEach(button => button.addEventListener('click', () => state.compareMode === 'submodule' ? openSubmoduleCompareDirectory(button.dataset.commanderPath) : openCommanderDirectory(button.dataset.commanderPath)));
}

function branchCompareRefOptions() {
  const seen = new Set();
  const options = [];
  const add = (name, kind = 'ref') => {
    const value = String(name || '').trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    options.push({ value, label: value, kind });
  };
  if (comparisonRepository()?.head_oid) add('HEAD', 'current');
  (comparisonBranches() || []).forEach(branch => add(branch.name, branch.remote ? 'remote' : 'branch'));
  [state.branchCompareLeftRef, state.branchCompareRightRef].forEach(ref => add(ref, 'revision'));
  return options;
}

function defaultBranchCompareLeftRef() {
  return comparisonRepository()?.current_branch || (comparisonRepository()?.head_oid ? 'HEAD' : '') || branchCompareRefOptions()[0]?.value || '';
}

function defaultBranchCompareRightRef(leftRef = '') {
  const options = branchCompareRefOptions().map(option => option.value);
  const optionSet = new Set(options);
  const upstream = (comparisonBranches() || []).find(branch => branch.current)?.upstream;
  const candidates = [upstream, 'origin/main', 'main', state.remoteRef, options.find(name => name.startsWith('origin/')), options[0]]
    .filter(Boolean)
    .filter(name => optionSet.has(name));
  return candidates.find(name => name !== leftRef) || leftRef || '';
}

function ensureBranchCompareRefs() {
  if (!state.branchCompareLeftRef) state.branchCompareLeftRef = defaultBranchCompareLeftRef();
  if (!state.branchCompareRightRef) state.branchCompareRightRef = defaultBranchCompareRightRef(state.branchCompareLeftRef);
}

function renderBranchCompareSelectors() {
  ensureBranchCompareRefs();
  const options = branchCompareRefOptions();
  const kindLabel = option => option.kind === 'remote' ? ' (remote)' : option.kind === 'current' ? ' (current)' : option.kind === 'revision' ? ' (revision)' : '';
  $('#branchCompareRefOptions').innerHTML = options.map(option => `<option value="${esc(option.value)}" label="${esc(option.value + kindLabel(option))}"></option>`).join('');
  const draft = comparisonDraft();
  refs.branchCompareLeftRef.value = draft.left;
  refs.branchCompareRightRef.value = draft.right;
  syncComparisonRevisionTools();
}

function commanderSide(entry, side, matchingInside = 0) {
  if (!entry) return `<span class="commander-side empty ${side}">— not present —</span>`;
  const meta = matchingInside && ['folder', 'submodule'].includes(entry.kind) ? `${matchingInside} matching items inside`
    : entry.kind === 'submodule' && entry.revision ? `submodule · ${entry.revision.slice(0, 8)}`
    : entry.kind === 'file' ? formatSize(entry.size) : entry.kind === 'folder' ? '' : entry.kind;
  return `<span class="commander-side ${side}">${iconFor(entry)}<span class="commander-file-copy"><strong title="${esc(entry.name)}">${esc(entry.name)}</strong>${meta ? `<small title="${esc(entry.revision || meta)}">${esc(meta)}</small>` : ''}</span></span>`;
}
function flatCompareSide(entry, side, fallbackPath = '') {
  const sideLabel = side === 'local' ? 'left' : 'right';
  if (!entry) {
    return `<span class="flat-compare-cell ${side} missing"><span class="flat-file-path">—</span><small>not on ${esc(sideLabel)}</small></span>`;
  }
  const path = entry.relative_path || fallbackPath || entry.name || '';
  const meta = entry.kind === 'file' ? formatSize(entry.size) : entry.revision ? `submodule · ${entry.revision.slice(0,8)}` : entry.kind || 'item';
  return `<span class="flat-compare-cell ${side}"><span class="flat-file-path" title="${esc(path)}">${esc(path)}</span><small title="${esc(entry.revision || '')}">${esc(meta)}</small></span>`;
}
function flatCompareRowHtml(row, datasetName) {
  const path = row.relative_path || row.name || '';
  const status = compareStatusText(row.status);
  return `<button class="flat-compare-row ${row.relative_path === state.commanderFocus ? 'focused' : ''} ${esc(row.status)}" ${datasetName}="${esc(path)}" title="Open diff for ${esc(path)}">
    ${flatCompareSide(row.local, 'local', path)}
    <span class="flat-compare-status compare-state ${esc(row.status)}"><i></i>${esc(status)}</span>
    ${flatCompareSide(row.remote, 'remote', path)}
  </button>`;
}

const comparisonAuthorCache = createComparisonAuthorCache((command, args) => invoke(command, args));
const comparisonFolderFilter = createComparisonFolderFilter(() => renderCommander());
const comparisonSessions = ComparisonSession.createStore();
const comparisonSessionFields = ['compareRefLabels','comparisonContext','compareMode','gitCompareMode','commanderPath','commanderRows','commanderFocus',
  'commanderComparisonResult','commanderComparisonError','commanderExportSnapshot','workspaceCompareAuthorContext',
  'branchCompareLeftRef','branchCompareRightRef','branchCompareLeftRevision','branchCompareRightRevision','branchCompareDraft','remoteRef',
  'compareFlatMode','compareFlatFilter','subCompareFlatMode','subCompareFlatFilter','submoduleCompare','submoduleCompareDraft'];
function comparisonDraft(submodule = false) {
  const compare = state.submoduleCompare;
  const key = submodule ? 'submoduleCompareDraft' : 'branchCompareDraft';
  state[key] = ComparisonSession.draft(state[key], submodule ? compare : state.comparisonContext,
    submodule ? compare?.leftRef : state.branchCompareLeftRef, submodule ? compare?.rightRef : state.branchCompareRightRef);
  return state[key];
}
function syncComparisonRevisionTools(submodule = false) {
  const draft = comparisonDraft(submodule), compare = state.submoduleCompare;
  const result = submodule ? compare : state.commanderComparisonResult;
  const loading = submodule ? compare?.loading : state.commanderComparisonLoading;
  for (const side of ['left','right']) {
    const name = side === 'left' ? 'Left' : 'Right';
    const revision = ComparisonSession.copyRevision(result, side, draft[side], draft['applied' + name], loading);
    const branchLabel = $(`#${submodule ? 'subCompare' : 'branchCompare'}${name}BranchNames`);
    const names = (submodule ? compare?.refLabels : state.compareRefLabels)?.[draft[side].trim()] || [];
    if(branchLabel) {branchLabel.textContent=names.join(' · ');branchLabel.title=names.length ? `Branch refs at this commit when selected: ${names.join(', ')}` : '';branchLabel.hidden=!names.length;}
    const button = $(`#${submodule ? 'subCompare' : 'branchCompare'}Copy${name}`);
    if (button) { button.disabled = !revision; button.dataset.revision = revision;
      button.title = revision ? `Copy compared ${side} commit: ${revision}` : 'Compare this revision first to copy its full commit SHA'; }
    if (!submodule) {
      const pending = $(`#branchCompare${name}Pending`);
      if (pending) pending.hidden = draft[side].trim() === draft['applied' + name];
    }
  }
  const dirty = draft.left.trim() !== draft.appliedLeft || draft.right.trim() !== draft.appliedRight;
  (submodule ? refs.subCompareRefresh : refs.branchCompareRefresh)?.classList.toggle('pending-revisions', dirty);
}
function rememberComparisonSession() {
  if (state.view !== 'commander' || !state.repository?.path) return;
  const compare = state.submoduleCompare;
  const repositoryPath = state.compareMode === 'submodule'
    ? compare?.repositoryPath || (compare?.submodulePath ? `${state.repository.path}/${compare.submodulePath}` : compare?.externalFullName)
    : comparisonRepository()?.path;
  if (!repositoryPath) return;
  comparisonSessions.save(state.repository.path, repositoryPath, {
    data:Object.fromEntries(comparisonSessionFields.map(key => [key, state[key]])),
    search:refs.search.value, folders:comparisonFolderFilter.snapshot(),
    history:state.compareMode === 'history' ? folderHistoryComparison.snapshot() : null,
    scroll:state.compareMode === 'submodule' ? refs.subCompareRows.scrollTop : refs.commanderRows.scrollTop,
    pending:Boolean(state.commanderComparisonLoading || (state.compareMode === 'submodule' && compare?.loading)),
  });
}
function resumeComparisonSession(repositoryPath = '') {
  const saved = comparisonSessions.get(state.repository?.path, repositoryPath);
  if (!saved) return false;
  closeSubmoduleGraph(); resetFooterForContextChange();
  state.comparisonSession = (state.comparisonSession || 0) + 1;
  Object.assign(state, saved.data); state.view = 'commander'; state.commanderComparisonLoading = null;
  if (state.submoduleCompare) state.submoduleCompare.loading = null;
  comparisonFolderFilter.restore(saved.folders);
  if (saved.history) folderHistoryComparison.restore(saved.history);
  refs.search.value = saved.search;
  render();
  const session = state.comparisonSession;
  const restoreScroll = () => requestAnimationFrame(() => {
    if (state.view !== 'commander' || state.comparisonSession !== session) return;
    (state.compareMode === 'submodule' ? refs.subCompareRows : refs.commanderRows).scrollTop = saved.scroll || 0;
  });
  const mutable = state.compareMode === 'git' && state.gitCompareMode !== 'refs'
    || state.compareMode === 'history' && folderHistoryComparison.selection().left === ComparisonNavigation.WORKTREE;
  // A completed commit-to-commit comparison is immutable. Working files and
  // interrupted loads go through the existing guarded request once on return.
  if (saved.pending || mutable) {
    const request = state.compareMode === 'submodule' ? openSubmoduleCompareDirectory(state.commanderPath)
      : openCommanderDirectory(state.commanderPath, {refreshRefs:mutable});
    Promise.resolve(request).then(restoreScroll).catch(handleError);
  } else restoreScroll();
  if (state.compareMode === 'local-drive') localDriveWorkspace?.setFilter(saved.search);
  return true;
}
function applyGitComparisonInputs() {
  const draft = comparisonDraft();
  draft.left = refs.branchCompareLeftRef.value.trim(); draft.right = refs.branchCompareRightRef.value.trim();
  for (const side of ['left','right']) {
    const input = side === 'left' ? refs.branchCompareLeftRef : refs.branchCompareRightRef;
    input.setCustomValidity(draft[side] ? '' : 'Enter a branch, tag or commit SHA.');
    if (!draft[side]) { input.reportValidity(); return; }
  }
  state.branchCompareLeftRef = draft.left; state.branchCompareRightRef = draft.right;
  return openCommanderDirectory(state.commanderPath, {refreshRefs:true});
}

async function saveComparisonCsv(csv) {
  if (invoke) return invoke('export_comparison_csv', {csv});
  // Browser demo uses the same bytes; desktop uses the native Save dialog.
  const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
  const link = document.createElement('a'); link.href = url; link.download = 'GitDrillDown-comparison.csv';
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return link.download;
}
const comparisonCsvExports = Object.fromEntries([['git','gitCompareCsv'],['submodule','subCompareCsv']].map(([mode,id]) => [mode,
  ComparisonCsv.controller($('#'+id), {
    save:saveComparisonCsv,
    enrich:async report => {
      if (!invoke) return report;
      status(`Reading item commits for ${report.rows.length} displayed items…`, 'busy');
      const metadata = await invoke('comparison_export_commits', ComparisonCsv.metadataRequest(report));
      return ComparisonCsv.withMetadata(report,metadata);
    },
    // Search is debounced. Flush only when its field is ahead of the rendered List.
    prepare:report => { if (report && report.query !== refs.search.value.trim().toLowerCase()) renderCommander(); },
    success:(path,count) => status(`CSV exported: ${count} displayed items · ${path}`),
    cancel:() => status('CSV export cancelled.'),
    failure:error => handleError(error),
  })]));

// Dedicated temporary trace; use raw IPC so logging cannot trigger activity
// polling, status refreshes or recursive performance diagnostics.
const comparisonDiagnostics = ComparisonDiagnostics.create({
  authorMatches:comparisonAuthorMatches,
  send:records => rawInvoke ? rawInvoke('comparison_diagnostic_log', {records}) : Promise.resolve(),
  enabled:Boolean(rawInvoke) && ComparisonDiagnostics.ENABLED,
  onError:() => jsPerfLog('comparison_diagnostics: write_failed (comparison unaffected)', 0),
});

function bindComparisonConversion(node, row, submodule = false) {
  const kinds = [row?.local?.kind, row?.remote?.kind].filter(Boolean);
  if (!kinds.includes('folder') || !kinds.some(kind => kind !== 'folder')) return false;
  // One endpoint has no tree at this path. Use the existing leaf comparison
  // instead of asking the directory endpoint to descend into a file/gitlink.
  SubmoduleCompareDetails.bindRow(node, () => {
    state[submodule ? 'subCompareFlatMode' : 'compareFlatMode'] = true;
    return submodule ? openSubmoduleCompareDirectory(row.relative_path) : openCommanderDirectory(row.relative_path);
  });
  node.title = 'Folder conversion · double-click or Enter to inspect changed items in List';
  return true;
}
function renderComparisonScopedFilter(container, context, snapshot, options) {
  if (!context || !snapshot) return {model:renderComparisonAuthorFilter(container, null, {visible:true}), scopeRows:options.flat ? options.sourceRows : null};
  const includeSame = comparisonIncludesSame(options.filter);
  // Expanded leaves belong to this exact snapshot; default reads stay changes-only.
  const key = includeSame ? 'allFilesScope' : 'authorScope';
  const scope = snapshot[key] ||= {rows:options.flat && (!includeSame || snapshot.includesSame) ? options.sourceRows : null, error:'', pending:null};
  if (!includeSame && scope.rows === null && snapshot.allFilesScope?.rows) scope.rows = snapshot.allFilesScope.rows.filter(row => row.status !== 'same');
  if (scope.rows === null) {
    const model = comparisonAuthorCache.get(scopedComparisonAuthorContext(context, []));
    const filtered = comparisonAuthorMode(model) !== 'all';
    const needsScope = options.flat || filtered || !['all','all-files'].includes(options.filter) || Boolean(options.query);
    const load = retry => loadComparisonLeafScope(scope, async () => {
      const repositoryPath = snapshot.repository_path || snapshot.repositoryPath || context.repositoryPath;
      const result = options.workspace
        ? await invoke('compare_workspace_revision', {repositoryPath, relativePath:options.path, revision:context.rightRevision, flat:true, ...(includeSame ? {includeSame:true} : {})})
        : await invoke('compare_git_revisions_file_list', {repositoryPath, relativePath:options.path, leftRef:context.leftRevision, rightRef:context.rightRevision, ...(includeSame ? {includeSame:true} : {})});
      if (options.workspace && result.local_revision !== context.leftRevision) throw new Error('HEAD changed during analysis. Refresh the comparison.');
      return result;
    }, retry).then(() => { if (state.view === 'commander') renderCommander(); });
    container.classList.add('has-author-filter');
    let element = container.querySelector('.comparison-author-filter');
    if (!element) { element = document.createElement('div'); element.className = 'comparison-author-filter'; container.append(element); }
    element.hidden = false;
    element.innerHTML = `<button type="button" data-load-scope ${scope.pending ? 'disabled' : ''}>${scope.pending ? 'Loading compared items…' : scope.error ? (includeSame ? 'Retry compared items' : 'Retry contributor filters') : 'Contributor filters…'}</button>${scope.error ? `<small role="alert">${esc(scope.error)}</small>` : ''}${filtered ? '<button type="button" data-clear-scope-filter>Show all differences</button>' : ''}`;
    element.querySelector('[data-load-scope]')?.addEventListener('click', () => { scope.historyRequested = true; load(true); renderCommander(); });
    element.querySelector('[data-clear-scope-filter]')?.addEventListener('click', () => { comparisonAuthorCache.setMode(model,'all'); renderCommander(); });
    if (needsScope && !scope.pending && !scope.error) { load(false); }
    return {model:filtered ? {...model,error:scope.error,introductionError:scope.error} : null, scopeRows:null,
      scopeMessage:needsScope ? scope.error ? 'Compared items could not be loaded. Retry above or refresh the comparison.' : 'Loading compared items…' : ''};
  }
  const changedRows = scope.rows.filter(row => row.status !== 'same');
  const scopeContext = options.workspace ? {...context, comparisonPaths:changedRows.flatMap(comparisonRowPaths)} : context;
  const candidates = comparisonViewRows([], scope.rows, null, options).candidates;
  // Opening contributor filters from Drill-down is the same explicit action
  // as opening them from List; don't ask the user to press a second button.
  const model = renderComparisonAuthorFilter(container, scopeContext, {workspace:options.workspace, rows:candidates.filter(row => row.status !== 'same'), scopeRows:changedRows, loadHistory:scope.historyRequested, includeSame});
  return {model, scopeRows:scope.rows};
}
function comparisonEvidenceRowHtml(row, model) {
  if (row.status === 'same' || row.local?.kind === 'folder' || row.remote?.kind === 'folder') return '';
  if (!model?.authors && !model?.introductions) return '';
  const count = comparisonAuthorContributors(row, model).length;
  const structure = comparisonAuthorMode(model) === 'all' && comparisonStructuralEvidence(row, model).length > 0;
  if (!count && comparisonAuthorMode(model) === 'all' && !structure) return '';
  return `<details class="comparison-file-evidence" data-author-evidence="${esc(row.relative_path)}"><summary>${['touched','direct','introduced','merged'].includes(comparisonAuthorMode(model)) ? 'Why included?' : count ? `Contributors · ${count}` : 'History · reconfiguration'}</summary><div data-evidence-body></div></details>`;
}
function comparisonEvidenceCommitHtml(touch) {
  return `Commit <code title="${esc(touch.commit)}">${esc(touch.commit.slice(0, 8))}</code> · <time title="Commit date (UTC, same as history)">${esc(touch.date || 'Date unavailable')}</time>`;
}
function comparisonEvidenceContextHtml(touch, model) {
  const context = model.context || {};
  const side = touch.side === 'left' ? 'Left history' : touch.side === 'right' ? 'Right history' : 'Side unavailable';
  const arrival = touch.direct === false ? comparisonIsMergeWitness(touch)
    ? ' · <span title="This merge is in the incoming ancestry, not on the endpoint mainline.">Intermediate merge</span>'
    : ' · <span title="The qualifying non-merge commit is on a merged side branch. It keeps its original recorded author.">From merged history</span>' : '';
  const repository = touch.repository_path || touch.parent_repository
    || (context.submodulePath ? `${context.repositoryPath}/${context.submodulePath}` : context.repositoryPath) || '';
  const name = context.owner && !touch.repository_path && !touch.parent_repository
    ? `${context.owner}/${context.repositoryName}` : repository.replace(/\\/g,'/').replace(/\/$/,'').split('/').pop();
  return `<small class="comparison-evidence-context"><span>${esc(comparisonChangeDescription(touch).title)}</span>${arrival} · <span title="The commit is reachable only from this comparison side; this does not prove its edits survive.">${side}</span> · <span title="Repository: ${esc(repository)}">${esc(name || 'Repository unavailable')}</span></small>`;
}
function comparisonAuthorRowsHtml(rows, candidates, model, dataset) {
  const render = row => flatCompareRowHtml(row, dataset) + comparisonEvidenceRowHtml(row, model);
  if (!comparisonAuthorStrict(model) || !model.strictResult?.result) return rows.map(render).join('');
  const groups = comparisonAuthorPartition(candidates, model);
  let html = groups.content.map(render).join('');
  for (const [root, items] of groups.structural) {
    const touch = comparisonAuthorEvidence(items[0], model)[0];
    html += `<details class="comparison-structure-group"><summary>Reconfiguration · <code>${esc(root)}</code> · ${items.length} items</summary><p>Folder/submodule conversion recorded by this author. File contents may come from other authors.</p>${touch ? `<p>${comparisonEvidenceCommitHtml(touch)}</p>` : ''}<p>Open an item to inspect its complete comparison.</p>${items.map(row => flatCompareRowHtml(row, dataset)).join('')}</details>`;
  }
  return html + comparisonExcludedRowsHtml(candidates,model,dataset);
}
function comparisonExcludedRowsHtml(candidates, model, dataset) {
  if (!comparisonAuthorStrict(model) || !model.strictResult?.result) return '';
  const groups = comparisonAuthorPartition(candidates,model);
  if (!groups.excluded) return '';
  return `<details class="comparison-excluded-group"><summary>${groups.excluded} excluded · ${groups.inconclusive.length} inconclusive · ${groups.noContribution.length} without a surviving contribution</summary>`
    + groups.inconclusive.map(({row,reason}) => flatCompareRowHtml(row,dataset) + `<p><strong>Attribution could not be established.</strong> ${esc(reason)}</p>`).join('')
    + groups.noContribution.map(({row,reason}) => flatCompareRowHtml(row,dataset) + `<p>${esc(reason)}</p>`).join('') + '</details>';
}
function comparisonEvidenceBodyHtml(row, model, touches) {
  const contributors = comparisonAuthorContributors(row, model);
  const label = author => esc(author.name || author.email || author.key) + (author.email ? ` &lt;${esc(author.email)}&gt;` : '');
  const pointer = row.local?.kind === 'submodule' || row.remote?.kind === 'submodule';
  const mode = comparisonAuthorMode(model);
  if (mode === 'direct' || comparisonUsesIntroductions(model)) {
    const selected = (mode === 'direct' ? model.authors : model.introductions)?.find(author => author.key === model.selected);
    const evidence = touches.map((touch,index) => {
      const description = comparisonChangeDescription(touch);
      const location = description.structural || pointer || touch.parent_repository ? touch.witness_path || touch.path : '';
      const version = (kind, revision) => revision ? `Submodule <code title="${esc(revision)}">${esc(revision.slice(0,8))}</code>` : esc(kind === 'folder' ? 'Project folder' : kind === 'submodule' ? 'Submodule' : 'Absent');
      const transition = touch.before_revision || touch.after_revision
        ? `<p>${version(touch.before_kind, touch.before_revision)} → ${version(touch.after_kind, touch.after_revision)}</p>` : '';
      return `<div class="comparison-introduction"><div class="comparison-touch"><span>${comparisonEvidenceCommitHtml(touch)}${comparisonEvidenceContextHtml(touch, model)}</span><button type="button" data-evidence-diff="${index}" title="View this source commit against its parent; the main comparison stays unchanged" ${touch.parent ? '' : 'disabled'}>View change</button></div>${location ? `<p><code>${esc(location)}</code></p>` : ''}${transition}${description.note ? `<p>${esc(description.note)}</p>` : ''}${touch.parent_repository ? `<p>Parent repository: ${esc(touch.parent_repository)}</p>` : ''}${comparisonIsMergeWitness(touch) ? `<div class="comparison-merge-source" data-merge-source="${index}"><p>Merge recorded by ${selected ? label(selected) : 'selected author'}.</p><p role="status">Checking local merge source…</p></div>` : ''}</div>`;
    }).join('');
    return `<p><strong>${mode === 'merged' ? 'Merges only' : mode === 'direct' ? 'Author changes' : 'Author changes + merges'}</strong> · ${selected ? label(selected) : 'selected author'}</p>`
      + evidence
      + (contributors.length ? `<p>${pointer ? 'Pointer contributors' : 'File contributors in this comparison'}: ${contributors.map(label).join(', ')}.</p>` : '')
      + '<p>Full comparison between the selected versions. History records changes, not ownership of every line.</p>';
  }
  const reason = comparisonAuthorStrict(model) ? 'A contribution from this author remains in the comparison.'
    : mode === 'shared' ? 'At least two recorded authors touched this item in the comparison history.'
    : mode === 'direct' ? 'Changed in this author’s non-merge commit on a compared mainline. Commits reached only through merged side branches are excluded.'
    : mode === 'touched' ? 'Changed in this author’s non-merge commit within the comparison history.'
    : 'This item differs between the selected versions.';
  return `<p>${reason}</p><p>${pointer ? 'Contributors to this submodule pointer' : mode === 'direct' ? 'Authors in the full comparison (both sides)' : 'Contributors in this comparison'}: ${contributors.map(label).join(', ') || 'No separate non-merge touches identified'}.</p><p>${pointer ? 'Internal file authors are not analyzed here. Open the submodule comparison to inspect its contents.' : comparisonAuthorStrict(model) ? 'Full file comparison shown, including changes by other authors. At least one change by the selected author survives.' : 'Full file comparison shown, not only this author’s lines. Recorded edits may have been overwritten later.'}</p>`
    + (touches.length ? touches.map((touch, index) => `<div class="comparison-touch"><span>${['folder-submodule-conversion','unproven-structural-change'].includes(touch.kind) ? 'Reconfiguration · individual file edits not established. ' : ''}${touch.authorKey ? `${label({name:touch.authorName,email:touch.authorEmail,key:touch.authorKey})} · ` : ''}${comparisonEvidenceCommitHtml(touch)}${comparisonEvidenceContextHtml(touch, model)}</span><button type="button" data-evidence-diff="${index}" title="Compare this commit with its parent; the main comparison stays unchanged" ${touch.parent ? '' : 'disabled'}>View change</button></div>`).join('')
      : '<p>Commit evidence is unavailable in this cached result.</p>');
}
function comparisonMergeSourceHtml(data) {
  const revision = id => `<code title="${esc(id)}">${esc(id.slice(0,8))}</code>`;
  const author = value => esc(value.name || value.email || 'Unknown author') + (value.email ? ` &lt;${esc(value.email)}&gt;` : '');
  const date = (value, authored = false) => `<time title="${esc(`Author date: ${value.author_date || 'Unavailable'} · Commit date: ${value.date || 'Unavailable'} · Committer: ${value.committer_name || 'Unavailable'} ${value.committer_email || ''}`)}">${esc((authored ? value.author_date : value.date) || value.date || 'Date unavailable')}</time>`;
  const change = (value, prefix = '') => `<span>${prefix}${revision(value.revision)} · ${date(value,true)}</span>${value.parents?.[0] ? `<button type="button" data-source-change="${esc(value.revision)}" title="Compare this recorded commit with its first parent">View change</button>` : ''}`;
  const unresolved = {
    ambiguous:'Multiple source parents contain this version; a unique origin was not established.',
    limit:'Source history limit reached; origin remains incomplete.',
    unavailable:'Required source history is unavailable locally; origin remains incomplete.',
    shallow:'This repository is shallow; origin remains incomplete.',
    'absent-at-root':'This path was already absent at the start of the source history.',
  };
  const history = data.incoming_history;
  const imported = history ? `<div class="comparison-incoming-history"><p><strong>Incoming ${data.scope === 'submodule-pointer' ? 'pointer' : 'file'} history</strong> · ${history.contributors.length} recorded authors${history.status !== 'complete' ? ' · incomplete' : ''}</p>`
    + (history.status !== 'complete' ? `<p role="status">${esc(unresolved[history.status] || 'Source attribution is incomplete.')} Listed evidence is partial.</p>` : '')
    + history.contributors.map(value => `<details><summary>${author(value)} · ${value.changes} recorded ${value.changes === 1 ? 'change' : 'changes'}</summary>${value.examples.map(event => `<div class="comparison-touch">${change(event)}</div>`).join('')}${value.omitted_examples ? `<small>${value.omitted_examples} additional commits counted; only three examples shown.</small>` : ''}</details>`).join('')
    + (!history.contributors.length && history.status === 'complete' ? '<p>No non-merge file changes found in the newly reachable history. This does not establish who authored a merge resolution.</p>' : '')
    + (history.merges.length ? `<details><summary>Intermediate merges · ${history.merges.length + history.omitted_merges}</summary>${history.merges.map(event => `<div class="comparison-touch">${change(event,`Merge recorded by ${author(event)} · `)}</div>`).join('')}${history.omitted_merges ? `<small>${history.omitted_merges} additional merge events counted.</small>` : ''}</details>` : '')
    + (history.structural_changes.length ? `<details><summary>Folder/submodule conversions · ${history.structural_changes.length + history.omitted_structural_changes}</summary><p>Recorded structure changes; individual file edits are unproven.</p>${history.structural_changes.map(event => `<div class="comparison-touch">${change(event,`${author(event)} · `)}</div>`).join('')}</details>` : '')
    + '<small>Only history introduced by this merge is counted. Dates do not limit ancestry. These authors changed the path; this does not prove that each edit survives in the final comparison.</small></div>' : '';
  return `<p><strong>Merge recorded by ${author(data.merge)}</strong> · ${revision(data.merge.revision)} · ${date(data.merge)}</p>`
    + `<p>View change compares the receiving branch before merge ${revision(data.first_parent)} with the merge result ${revision(data.merge.revision)}.</p>`
    + (!data.changes_current ? '<p>This path is unchanged against the first parent; this merge alone does not qualify it.</p>' : '')
    + imported
    + (data.scope === 'submodule-pointer' ? '<p>These authors changed the parent’s pointer. Internal file authors require a submodule comparison.</p>' : '')
    + `<details class="comparison-source-versions"><summary>Source versions · ${data.sources.length}</summary>`
    + data.sources.map(source => `<div class="comparison-merge-parent"><p>Incoming parent ${revision(source.revision)}${source.subject ? ` · ${esc(source.subject)}` : ''}</p><p>${source.matches_result ? source.present ? 'The merge result matches this source version.' : 'The merge result matches this source deletion or absence.' : 'The merge result differs from this source; it may combine changes or resolve a conflict. This is not proof of a personal edit.'}</p>`
      + (source.history.change ? `<p>${source.history.change.is_merge ? 'Last changed in a source merge' : 'Last recorded path change on this source'}: ${author(source.history.change)}.</p><div class="comparison-touch">${change(source.history.change)}</div>`
        : `<p>${esc(unresolved[source.history.status] || 'Source attribution is incomplete.')}</p>`) + '</div>').join('')
    + (data.omitted_parents ? `<p>${data.omitted_parents} additional incoming parents were not inspected.</p>` : '')
    + '</details>'
    + (comparisonMergeSourceIncomplete(data) ? '<p>Reopen Why included? to retry. A large history may still exceed the analysis limit.</p>' : '')
    + '<small>Recorded author and committer metadata do not prove who performed the merge. Historical branch names and ownership of the whole file are not inferred.</small>';
}
function openComparisonEvidence(row, model, touch) {
  if (!touch?.parent) return;
  const evidence = {context:model.context, touch};
  if (touch.kind?.includes('submodule') || touch.kind === 'unproven-structural-change' || row.local?.kind === 'submodule' || row.remote?.kind === 'submodule') {
    openSubmoduleComparisonDetails({...row, relative_path:touch.path || row.relative_path}, state.compareMode === 'submodule', evidence);
  } else openGitRevisionFileCompare(row, evidence);
}
function bindComparisonMergeSources(body, model, touches, row) {
  if (typeof invoke !== 'function') return;
  body.querySelectorAll('[data-merge-source]').forEach(target => {
    const touch = touches[Number(target.dataset.mergeSource)];
    if (!touch) return;
    loadComparisonMergeSource(model, touch, invoke).then(data => {
      // A folder/filter/revision change can detach this exact evidence body.
      if (!target.isConnected || !data) return;
      target.innerHTML = comparisonMergeSourceHtml(data);
      const changes = new Map(comparisonMergeSourceChanges(data).map(change => [change.revision, change]));
      target.querySelectorAll('[data-source-change]').forEach(button => button.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        const change = changes.get(button.dataset.sourceChange);
        if (!row || !change?.parents?.[0]) return;
        const pointer = touch.kind?.includes('submodule');
        openComparisonEvidence(row, model, {commit:change.revision, parent:change.parents[0], date:change.date,
          path:touch.witness_path || touch.path || row.relative_path, kind:pointer ? 'submodule-update' : 'file-change',
          repository_path:touch.repository_path, parent_repository:touch.parent_repository, side:touch.side});
      }));
    }).catch(error => {
      if (target.isConnected) target.innerHTML = `<p>Merge source could not be established: ${esc(String(error))}. Reopen Why included? to retry.</p>`;
    });
  });
}
function bindComparisonEvidence(container, rows, model) {
  if (!model?.authors && !model?.introductions) return;
  const byPath = new Map(rows.map(row => [row.relative_path, row]));
  container.querySelectorAll('[data-author-evidence]').forEach(details => {
    details.addEventListener('toggle', () => {
      if (!details.open) return;
      const row = byPath.get(details.dataset.authorEvidence);
      if (!row) return;
      const touches = ['touched','direct','introduced','merged'].includes(comparisonAuthorMode(model)) ? comparisonAuthorEvidence(row, model)
        : [...comparisonContributorEvidence(row, model), ...(comparisonAuthorMode(model) === 'all' ? comparisonStructuralEvidence(row, model) : [])];
      const body = details.querySelector('[data-evidence-body]');
      body.innerHTML = comparisonEvidenceBodyHtml(row, model, touches);
      bindComparisonMergeSources(body, model, touches, row);
      touches.forEach(touch => jsPerfLog(comparisonEvidenceDiagnostic(row, model, touch), 0));
      body.querySelectorAll('[data-evidence-diff]').forEach(button => button.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        const touch = touches[Number(button.dataset.evidenceDiff)];
        openComparisonEvidence(row, model, touch);
      }));
    });
  });
}
function renderComparisonAuthorFilter(container, context, options = {}) {
  container.classList.toggle('has-author-filter', Boolean(context || options.visible));
  let element = container.querySelector('.comparison-author-filter');
  if (!element) { element = document.createElement('div'); element.className = 'comparison-author-filter'; container.append(element); }
  element.hidden = !(context || options.visible);
  if (!context) {
    element.innerHTML = options.visible ? '<button type="button" disabled>Contributor filters…</button><small>Available after loading a comparison with committed history.</small>' : '';
    return null;
  }
  const model = comparisonAuthorCache.get(scopedComparisonAuthorContext(context, options.scopeRows || options.rows || []));
  // The removed survival option must not remain active in a retained model.
  // The direct mode uses first-parent metadata already returned by the history walk.
  if (model.directOnly) comparisonAuthorCache.setDirectOnly(model, false);
  if (comparisonAuthorMode(model) === 'touched') comparisonAuthorCache.select(model, model.selected, 'direct');
  if (options.loadHistory && !model.authors && !model.pending && !model.error) comparisonAuthorCache.load(model).then(() => { if (state.view === 'commander') renderCommander(); });
  const mode = comparisonAuthorMode(model), filtered = mode !== 'all';
  const touchedAuthors = (model.authors || []).filter(author => comparisonBranchAuthorPaths(author).length);
  const helpOpen = element.querySelector('.comparison-author-help')?.open || false;
  const introductionOptions = `<optgroup label="Author changes + merges"><option value="@introduced">${model.introductions ? 'Choose author…' : 'Load author changes + merges…'}</option>${(model.introductions || []).filter(author => comparisonIntroducedAuthorPaths(author).length).map(author => `<option value="introduced:${esc(author.key)}">Author changes + merges: ${esc(author.name)}${author.email ? ` &lt;${esc(author.email)}&gt;` : ''}</option>`).join('')}${mode === 'introduced' && model.selected && !model.introductions?.some(author => author.key === model.selected && comparisonIntroducedAuthorPaths(author).length) ? `<option value="introduced:${esc(model.selected)}">Author changes + merges: ${esc(model.selected.replace(/^(email|name):/, ''))}${model.introductions ? ' — no matching items here' : ''}</option>` : ''}</optgroup>`;
  const mergeAuthors = (model.introductions || []).filter(author => comparisonMergeAuthorPaths(author).length);
  const mergeOptions = `<optgroup label="Merges only"><option value="@merged">${model.introductions ? 'Choose merge author…' : 'Load merges only…'}</option>${mergeAuthors.map(author => `<option value="merged:${esc(author.key)}">Merges only: ${esc(author.name)}${author.email ? ` &lt;${esc(author.email)}&gt;` : ''}</option>`).join('')}${mode === 'merged' && model.selected && !mergeAuthors.some(author => author.key === model.selected) ? `<option value="merged:${esc(model.selected)}">Merges only: ${esc(model.selected.replace(/^(email|name):/, ''))}${model.introductions ? ' — no matching items here' : ''}</option>` : ''}</optgroup>`;
  element.innerHTML = model.authors
    ? `<label class="comparison-author-select">Show <select data-author-select aria-label="Contributor filter"><option value="">${options.includeSame ? 'All authors' : 'All differences'}</option><option value="@shared">Files touched by multiple authors</option><optgroup label="Author changes">${touchedAuthors.map(author => `<option value="${esc(author.key)}">Author changes: ${esc(author.name)}${author.email ? ` &lt;${esc(author.email)}&gt;` : ' (no email)'}</option>`).join('')}${mode === 'direct' && !touchedAuthors.some(author => author.key === model.selected) ? `<option value="${esc(model.selected)}">Author changes: ${esc(model.selected.replace(/^(email|name):/, ''))} — no matching items here</option>` : ''}</optgroup>${introductionOptions}${mergeOptions}</select></label><details class="comparison-author-help" ${helpOpen ? 'open' : ''}><summary>Details</summary><div><p><strong>Author changes</strong> · file additions, edits and deletions, submodule changes and folder conversions in this author’s non-merge commits on the compared mainlines. Imported content is labelled separately; it is not claimed as personally written.</p><p><strong>Author changes + merges</strong> · the same Author changes, plus differences brought in through this author’s own merges. A merge by someone else is not credited to the selected author.</p><p><strong>Merges only</strong> · only changes introduced by merges recorded under the selected author, including intermediate merges. Ordinary commits and standalone submodule updates are excluded.</p><p>Author filters show differing items only. These are file-level history filters, not line ownership or surviving-change analysis. A file can qualify for multiple authors; its full endpoint diff is always shown.</p><p>All filters use the same interval: between ancestor/descendant versions, or the unique history on both sides of divergent branches. Swapping versions keeps the matching items. Opening an item shows its complete comparison.</p><p>Dates do not limit ancestry. Commits reached only through a merged side branch do not qualify on their own; Author changes + merges includes what this author’s merge brought in.</p><p>Git records commit authorship, not who typed each change. A normal commit that copies or restores someone else's content can still qualify. View change shows exactly what the recorded commit changed. Submodule pointer changes are separate from internal file edits. Merge-only edits and conflict resolutions are not classified as personal changes. Missing or shallow history is reported as incomplete.</p></div></details>`
    : `<button type="button" data-load-authors ${model.pending ? 'disabled' : ''}>${model.pending ? 'Loading contributor history…' : 'Contributor filters…'}</button>${model.error ? `<small role="alert">${esc(model.error)} ${filtered ? 'No filtered results were applied.' : 'Complete comparison remains visible.'} Retry to load history.</small>` : ''}`;
  if (model.authors) {
    const select = element.querySelector('[data-author-select]');
    select.value = comparisonUsesIntroductions(model) ? model.selected ? `${mode}:${model.selected}` : `@${mode}` : mode === 'shared' ? '@shared' : mode === 'direct' ? model.selected : '';
    const selectedAuthor = (comparisonUsesIntroductions(model) ? model.introductions : model.authors)?.find(author => author.key === model.selected);
    select.title = mode === 'merged' ? `Merges only: ${selectedAuthor?.name || 'selected author'} · recorded merge activity, not personal authorship` : mode === 'introduced' ? `Author changes + merges: ${selectedAuthor?.name || 'selected author'} · may include work by others` : mode === 'direct' ? `Author changes ${selectedAuthor?.name || 'selected author'} · non-merge mainline commits; merged side-branch history excluded` : mode === 'shared' ? 'Files touched by at least two recorded authors' : 'All differences';
    if (comparisonUsesIntroductions(model)) {
      if (!model.introductions && !model.introductionError && !model.introductionPending) comparisonAuthorCache.loadIntroductions(model).then(() => { if (state.view === 'commander') renderCommander(); });
      if (model.introductionError) {
        element.insertAdjacentHTML('beforeend', `<small role="alert">${esc(model.introductionError)} <button type="button" data-retry-introductions>Retry</button></small>`);
        element.querySelector('[data-retry-introductions]').addEventListener('click', () => {
          const request = comparisonAuthorCache.loadIntroductions(model,true); renderCommander();
          request.then(() => { if (state.view === 'commander') renderCommander(); });
        });
      } else if (!model.introductions) element.insertAdjacentHTML('beforeend', '<small role="status">Reading author changes + merges… No partial results shown.</small>');
      else {
        const count = (options.rows || []).filter(row => comparisonAuthorMatches(row,model)).length;
        element.insertAdjacentHTML('beforeend', `<small class="comparison-author-summary" role="status" title="${model.selected ? `${count} items shown · integrated by this author · may include work by others` : 'Choose an author under Author changes + merges.'}${model.context.parentComparison ? ' · parent pointer history included' : ''}">${model.selected ? `${count} items · ${mode === 'merged' ? 'merges only' : 'incl. merges'}` : 'Choose an author'}</small>`);
      }
    } else if (filtered) {
      const count = (options.rows || []).filter(row => comparisonAuthorMatches(row, model)).length;
      element.insertAdjacentHTML('beforeend', `<small class="comparison-author-summary" role="status" title="${count} items shown · ${mode === 'shared' ? 'touched by 2+ recorded authors' : 'non-merge author commits on the compared mainlines; merged side-branch history excluded'} · complete item diffs">${count} items · ${mode === 'shared' ? 'shared' : 'author changes'}</small>`);
    }
  }
  if (options.workspace) element.querySelector('.comparison-author-help > div')?.insertAdjacentHTML('beforeend', '<p>Uncommitted changes have no Git author. These are recorded history touches, not attribution of local edits.</p>');
  if (model.authors && touchedAuthors.length === 0 && mode === 'direct') element.insertAdjacentHTML('beforeend', `<small>No non-merge author commits on the compared mainlines for these items. ${filtered ? 'No matching items.' : 'All differences remain visible.'}</small>`);
  element.querySelector('[data-author-select]')?.addEventListener('change', event => {
    if (event.target.value === '@shared') comparisonAuthorCache.setMode(model, 'shared');
    else if (event.target.value === '@merged') comparisonAuthorCache.setMode(model, 'merged');
    else if (event.target.value.startsWith('merged:')) comparisonAuthorCache.select(model, event.target.value.slice('merged:'.length), 'merged');
    else if (event.target.value === '@introduced') comparisonAuthorCache.setMode(model, 'introduced');
    else if (event.target.value.startsWith('introduced:')) comparisonAuthorCache.select(model, event.target.value.slice('introduced:'.length), 'introduced');
    else comparisonAuthorCache.select(model, event.target.value, 'direct');
    jsPerfLog(`comparison_author_filter: mode=${comparisonAuthorStrict(model) ? 'strict' : comparisonAuthorMode(model)} selected=${!!model.selected} matched_paths=${model.paths?.size ?? 0}`, 0);
    renderCommander();
  });
  element.querySelector('[data-load-authors]')?.addEventListener('click', async () => {
    const request = comparisonAuthorCache.load(model);
    renderCommander();
    await request;
    // Render the CURRENT context, never install old rows/selections on completion.
    if (state.view === 'commander') renderCommander();
  });
  if (filtered && !model.authors && !model.pending && !model.error) {
    comparisonAuthorCache.load(model).then(() => { if (state.view === 'commander') renderCommander(); });
  }
  if (filtered && !model.authors) {
    if (!model.error) element.insertAdjacentHTML('beforeend', '<small role="status">Loading contributor history for this comparison…</small>');
    element.insertAdjacentHTML('beforeend', '<button type="button" data-clear-author>Show all differences</button>');
    element.querySelector('[data-clear-author]').addEventListener('click', () => { comparisonAuthorCache.select(model, ''); renderCommander(); });
  }
  return model;
}

function logComparisonAuthorDisplay(model, totalRows, shownRows, otherFilterActive) {
  const message = comparisonAuthorDiagnostic(model, totalRows, shownRows, otherFilterActive);
  if (message && model.lastDisplayDiagnostic !== message) {
    model.lastDisplayDiagnostic = message;
    jsPerfLog(message, 0);
  }
}

// The same path can occur in the directory result and in the contributor
// scope. Preserve the first directory record, including its file/gitlink type.
function indexComparisonRows(sourceRows, scopeRows) {
  const byPath = new Map();
  const lists = scopeRows && scopeRows !== sourceRows ? [sourceRows, scopeRows] : [sourceRows];
  for (const list of lists) {
    for (const row of list) {
      if (!byPath.has(row.relative_path)) byPath.set(row.relative_path, row);
    }
  }
  return byPath;
}

function renderCommander() {
  comparisonCsvExports.git.set(null, state.compareFlatMode);
  comparisonCsvExports.submodule.set(null, state.subCompareFlatMode);
  comparisonFolderFilter.hide();
  if (!state.repository) return;
  renderComparisonLocation();
  const download = $('#gitCompareDownload');
  if (download) download.disabled = !state.commanderExportSnapshot || !!state.commanderComparisonLoading || !!state.commanderComparisonError || !!download.dataset.exporting;
  const localDrive = state.compareMode === 'local-drive';
  const submoduleMode = state.compareMode === 'submodule';
  const historyMode = state.compareMode === 'history';
  const gitMode = !localDrive && !submoduleMode;
  refs.compareModeGit.classList.toggle('active', gitMode && !historyMode);
  refs.compareModeGit.setAttribute('aria-selected', String(gitMode && !historyMode));
  $('#compareModeHistory').classList.toggle('active', historyMode);
  $('#compareModeHistory').setAttribute('aria-selected', String(historyMode));
  $('#folderHistoryControls').hidden = !historyMode || !state.comparisonContext?.ready;
  $('#branchCompareKind').hidden = historyMode;
  $('#gitRevisionToolbar').hidden = historyMode;
  $('#branchCompareKindSelect').value = state.gitCompareMode;
  refs.compareModeDrive.classList.toggle('active', localDrive);
  refs.compareModeDrive.setAttribute('aria-selected', String(localDrive));
  refs.compareModeSubmodule.classList.toggle('active', submoduleMode);
  refs.compareModeSubmodule.setAttribute('aria-selected', String(submoduleMode));
  refs.gitComparePanel.hidden = !gitMode;
  refs.localDrivePanel.hidden = !localDrive;
  refs.submoduleComparePanel.hidden = !submoduleMode;
  if (localDrive) {
    localDriveWorkspace?.activate(comparisonRepository().path);
    return;
  }
  localDriveWorkspace?.deactivate();
  if (submoduleMode) {
    renderSubmoduleCompare();
    return;
  }
  renderCommanderBreadcrumbs();
  const spec = commanderComparisonSpec();
  const branchCompareMode = !spec.workspace;
  refs.gitWorkspaceCompareControls.hidden = historyMode || branchCompareMode;
  refs.gitBranchCompareControls.hidden = historyMode || !branchCompareMode;
  if (refs.gitCompareFlatControls) refs.gitCompareFlatControls.hidden = false;
  if (refs.gitCompareFlatToggle) {
    refs.gitCompareFlatToggle.classList.toggle('active', state.compareFlatMode);
    refs.gitCompareFlatToggle.setAttribute('aria-pressed', String(state.compareFlatMode));
    $('#gitCompareTree').classList.toggle('active', !state.compareFlatMode);
    $('#gitCompareTree').setAttribute('aria-pressed', String(!state.compareFlatMode));
  }
  if (refs.gitCompareFlatFilter) {
    refs.gitCompareFlatFilter.closest('label').hidden = false;
    refs.gitCompareFlatFilter.value = state.compareFlatFilter;
  }
  refs.gitCompareLeftLabel.textContent = branchCompareMode ? 'LEFT REVISION' : 'LEFT · WORKING TREE';
  refs.gitCompareRightLabel.textContent = historyMode || branchCompareMode ? 'RIGHT REVISION' : 'RIGHT · CACHED REMOTE';
  if (branchCompareMode && !historyMode) renderBranchCompareSelectors();
  const resolved = state.commanderComparisonResult;
  const head = resolved?.local_revision || (spec.leftRef === 'HEAD' ? resolved?.left_revision : spec.rightRef === 'HEAD' ? resolved?.right_revision : null) || comparisonRepository()?.head_oid;
  $('#compareSnapshotSummary').textContent = state.commanderComparisonLoading ? 'Resolving selected revisions…' : resolved
    ? `${spec.leftRef}${spec.workspace ? ' (may include uncommitted changes)' : ` · ${(resolved.left_revision || '').slice(0, 12)}`} ↔ ${spec.rightRef} · ${(resolved.right_revision || resolved.remote_revision || '').slice(0, 12)} · HEAD${resolved.local_revision || spec.leftRef === 'HEAD' || spec.rightRef === 'HEAD' ? '' : ' at context load'} ${head?.slice(0, 12) || 'unknown'} · No checkout`
    : 'Choose versions to compare. HEAD is the current commit. The working tree includes local edits.';
  if (state.commanderComparisonLoading) {
    refs.commanderRows.innerHTML = '<div class="loading-row"><i class="spinner"></i>Loading comparison…</div>';
    return;
  }
  if (state.commanderComparisonError) {
    refs.commanderRows.innerHTML = `<div class="loading-row">${esc(state.commanderComparisonError)}</div>`;
    return;
  }
  const authorContext = branchCompareMode
    ? (state.branchCompareLeftRevision && state.branchCompareRightRevision
      ? { repositoryPath: spec.repositoryPath, leftRevision: state.branchCompareLeftRevision, rightRevision: state.branchCompareRightRevision } : null)
    : state.workspaceCompareAuthorContext;
  const parentComparison = branchCompareMode && state.comparisonContext?.integration && comparisonParentContext(state.comparisonContext.integration, state.branchCompareLeftRevision, state.branchCompareRightRevision);
  if (authorContext && parentComparison) authorContext.parentComparison = parentComparison;
  const flatMode = state.compareFlatMode;
  const query = refs.search.value.trim().toLowerCase();
  const folderTerms = comparisonFolderFilter.activeTerms(flatMode && branchCompareMode);
  const viewOptions = {flat:flatMode, query, filter:state.compareFlatFilter, folderTerms, path:state.commanderPath, workspace:!branchCompareMode, sourceRows:state.commanderRows};
  const {model:authorModel, scopeRows, scopeMessage} = renderComparisonScopedFilter(refs.gitCompareFlatControls, authorContext, resolved, viewOptions);
  comparisonFolderFilter.render(refs.gitCompareFlatControls, flatMode && branchCompareMode, {rows:resolved?.allFilesScope?.rows || scopeRows || state.commanderRows, repositoryPath:resolved?.repository_path || spec.repositoryPath});
  const view = comparisonViewRows(state.commanderRows, scopeRows, authorModel, viewOptions);
  const {candidates, matching, descendants} = view, rows = scopeMessage ? [] : view.rows;
  comparisonDiagnostics.capture({channel:historyMode ? 'folder-history' : spec.workspace ? 'workspace' : 'git',
    snapshot:resolved, context:authorContext, model:authorModel, scopeRows, view, options:viewOptions, blocked:scopeMessage});
  const exportReport = !scopeMessage && resolved ? {
    rows, model:authorModel, repository:resolved.repository_path || spec.repositoryPath,
    path:resolved.relative_path ?? state.commanderPath,
    left:branchCompareMode ? resolved.left_revision : `Working tree (HEAD at comparison: ${resolved.local_revision || 'unavailable'})`,
    right:resolved.right_revision || resolved.remote_revision,
    folderTerms, query, changeFilter:state.compareFlatFilter,
  } : null;
  comparisonCsvExports.git.set(exportReport, flatMode);
  if (download) {
    const filtered = flatMode && branchCompareMode;
    if (filtered) download.disabled = !ComparisonCsv.ready(exportReport) || !!download.dataset.exporting;
    download.title = filtered ? 'Download only the displayed items · all active filters included · Old / New folders'
      : 'Download both complete folder versions';
    download.setAttribute('aria-label', filtered ? 'Download displayed items' : 'Download both folder versions');
  }

  const remoteBranches = (comparisonBranches() || []).filter(branch => branch.remote);
  refs.remoteRef.innerHTML = remoteBranches.map(branch => `<option value="${esc(branch.name)}" ${branch.name === state.remoteRef ? 'selected' : ''}>${esc(branch.name)}</option>`).join('') || '<option value="">No remote refs</option>';
  logComparisonAuthorDisplay(authorModel, scopeRows?.length || 0, matching.length, query || state.compareFlatFilter !== 'all' || folderTerms.length > 0);
  const upRow = state.commanderPath && !flatMode ? `<button class="commander-row commander-grid up-row" data-commander-up="1">
    <span class="commander-side local">${iconFor({kind:'up'})}<span class="commander-file-copy"><strong>..</strong><small>Parent folder</small></span></span><span class="compare-state"><i></i></span><span class="commander-side remote">${iconFor({kind:'up'})}<span class="commander-file-copy"><strong>..</strong><small>Parent folder</small></span></span>
  </button>` : '';
  const rowsHtml = flatMode
    ? comparisonAuthorRowsHtml(rows, candidates, authorModel, 'data-commander-entry')
    : rows.map(row => `<button class="commander-row commander-grid ${row.relative_path === state.commanderFocus ? 'focused' : ''}" data-commander-entry="${esc(row.relative_path)}">
    ${commanderSide(row.local, 'local', descendants.get(row.relative_path))}<span class="compare-state ${esc(row.status)}"><i></i>${esc(compareStatusText(row.status))}</span>${commanderSide(row.remote, 'remote', descendants.get(row.relative_path))}</button>${comparisonEvidenceRowHtml(row,authorModel)}`).join('');
  refs.commanderRows.innerHTML = (resolved?.scope_note ? `<p class="comparison-scope-note" role="note">${esc(resolved.scope_note)}</p>` : '') + upRow + (rowsHtml || `<div class="loading-row">${scopeMessage || (comparisonAuthorMode(authorModel) !== 'all' || flatMode ? comparisonAuthorEmptyMessage(authorModel) : 'No items to compare')}</div>`)
    + (!flatMode ? comparisonExcludedRowsHtml(candidates,authorModel,'data-commander-entry') : '');
  bindComparisonEvidence(refs.commanderRows, rows, authorModel);
  refs.commanderRows.querySelector('[data-commander-up]')?.addEventListener('click', () => { const parent = state.commanderPath.split('/').slice(0, -1).join('/'); openCommanderDirectory(parent); });
  const rowsByPath = indexComparisonRows(state.commanderRows, scopeRows);
  refs.commanderRows.querySelectorAll('[data-commander-entry]').forEach(rowNode => {
    const row = rowsByPath.get(rowNode.dataset.commanderEntry);
    if (bindComparisonConversion(rowNode,row)) return;
    if (row?.local?.kind === 'submodule' || row?.remote?.kind === 'submodule') {
      SubmoduleCompareDetails.bindRow(rowNode, () => openSubmoduleComparisonDetails(row));
      return;
    }
    rowNode.addEventListener('dblclick', () => { if (row?.local?.kind === 'folder' || row?.remote?.kind === 'folder') openCommanderDirectory(row.relative_path); });
    rowNode.addEventListener('click', () => { const localIsFile = !row?.local || row.local.kind === 'file'; const remoteIsFile = !row?.remote || row.remote.kind === 'file'; const eitherIsFile = row?.local?.kind === 'file' || row?.remote?.kind === 'file'; if (eitherIsFile && localIsFile && remoteIsFile) branchCompareMode ? openGitRevisionFileCompare(row) : state.compareMode === 'git' && !state.comparisonContext?.submodulePath ? openFileCompare(row) : openWorkspaceRevisionFileCompare(row); });
  });
  const focused = refs.commanderRows.querySelector('.commander-row.focused, .flat-compare-row.focused'); if (focused) requestAnimationFrame(() => focused.scrollIntoView({ block: 'center' }));
}

let submoduleDetailsPanel = null;
function openSubmoduleComparisonDetails(row, nested = false, evidence = null) {
  const snapshot = nested ? state.submoduleCompare : state.commanderComparisonResult;
  if (!snapshot || snapshot.loading || (!nested && state.commanderComparisonLoading)) return;
  const context = state.comparisonContext, session = state.comparisonSession;
  const spec = nested ? null : commanderComparisonSpec();
  const repositoryPath = evidence?.touch.repository_path || evidence?.touch.parent_repository || (nested ? snapshot.repositoryPath : spec.repositoryPath);
  const snapshotLeft = nested ? snapshot.leftRevision : spec.workspace ? null : snapshot.left_revision;
  const snapshotRight = nested ? snapshot.rightRevision : spec.workspace ? snapshot.remote_revision : snapshot.right_revision;
  const leftRef = evidence?.touch.parent || snapshotLeft;
  const rightRef = evidence?.touch.commit || snapshotRight;
  if (!repositoryPath || !rightRef || (!nested && !spec.workspace && !leftRef)) return;
  const isCurrent = () => state.view === 'commander' && state.comparisonContext === context && state.comparisonSession === session
    && (nested ? state.compareMode === 'submodule' && state.submoduleCompare === snapshot && !snapshot.loading && snapshot.leftRevision === snapshotLeft && snapshot.rightRevision === snapshotRight
      : state.commanderComparisonResult === snapshot && !state.commanderComparisonLoading);
  if (!submoduleDetailsPanel) submoduleDetailsPanel = SubmoduleCompareDetails.create({
    dialog: $('#submoduleDetailsDialog'), body: $('#submoduleDetailsBody'), compareButton: $('#submoduleDetailsCompare'),
    load: args => invoke ? invoke('submodule_comparison_details', args) : Promise.reject('Available in the desktop application.'),
    onCompare: async (details, isActive) => {
      const owner = state.repository?.path, context = state.comparisonContext, session = state.comparisonSession;
      const target = { owner, repositoryPath: details.compare_repository_path, originPath: '', submodulePath: '', name: details.relative_path.split('/').pop() };
      // Only immutable parent snapshots establish integration provenance. A
      // workspace pointer has no recorded author, and must not be inherited.
      if (/^[0-9a-f]{40}$/i.test(details.left.source) && /^[0-9a-f]{40}$/i.test(details.right.source)) {
        target.integration = { repositoryPath:details.repository_path, relativePath:details.relative_path,
          leftRevision:details.left.source, rightRevision:details.right.source,
          childLeft:details.left.revision, childRight:details.right.revision };
      }
      await ensureComparisonContext(target);
      if (!isActive() || state.repository?.path !== owner || state.comparisonContext !== context || state.comparisonSession !== session) return;
      await openRepositoryRevisionCompare(details.left.revision, details.right.revision, '', '', target);
    },
  });
  // The dialog also opens from a commit's evidence, even in a working tree comparison.
  const labels = !evidence && spec?.workspace
    ? ['Left · Working tree', state.compareMode === 'history' ? 'Right revision' : 'Right · Cached remote']
    : undefined;
  return submoduleDetailsPanel.open({ repositoryPath, relativePath: row.relative_path, leftRef, rightRef,
    workspaceRevision: !evidence && !nested && spec.workspace ? row.local?.revision || null : null }, isCurrent, labels);
}

function revisionDisplay(value = '') { return value ? value.slice(0, 8) : '—'; }
function compareRowVisible(row, query = '', filter = 'all') {
  const matchesFilter = filter === 'all' || row.status === filter;
  if (!matchesFilter) return false;
  if (!query) return true;
  const haystack = [row.name, row.relative_path, row.local?.relative_path, row.remote?.relative_path].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(query);
}
function compactRevisionValue(value = '') {
  const text = String(value || '').trim();
  return /^[0-9a-f]{16,40}$/i.test(text) ? text.slice(0, 12) : text;
}
// The wire status names are historical. The sides can be two local commits.
function compareStatusText(status = '') {
  switch (status) {
    case 'local-only': return 'Only left';
    case 'remote-only': return 'Only right';
    case 'modified': return 'Modified';
    case 'same': return 'Same';
    case 'type-changed': return 'Type changed';
    default: return String(status).replaceAll('-', ' ');
  }
}
function submoduleRevisionOptionLabel(item = {}) {
  const kind = item.kind === 'parent-current' ? 'parent + current' : item.kind === 'remote' ? 'remote branch' : item.kind || 'revision';
  const subject = item.subject ? ` · ${item.subject}` : '';
  const name = item.name && item.kind !== 'commit' ? `${item.name} · ` : '';
  return `${kind} · ${name}${revisionDisplay(item.revision)}${subject}`;
}
function submoduleRevisionOptionValue(item = {}) {
  return item.kind === 'commit' || item.kind === 'parent' || item.kind === 'current' || item.kind === 'parent-current'
    ? compactRevisionValue(item.revision || item.name || '')
    : item.name || compactRevisionValue(item.revision || '');
}
function submoduleRevisionOptionsFromVersions(versions = [], seenCommitRevisions = new Set()) {
  const seenKeys = new Set();
  const options = [];
  versions.forEach(item => {
    if (!item?.revision) return;
    if (item.kind === 'commit' && seenCommitRevisions.has(item.revision)) return;
    const value = submoduleRevisionOptionValue(item);
    const key = `${item.kind || 'revision'}|${value}|${item.revision}`;
    if (!value || seenKeys.has(key)) return;
    seenKeys.add(key);
    options.push({ value, label: submoduleRevisionOptionLabel(item), kind: item.kind || 'revision', revision: item.revision, subject: item.subject || '', name: item.name || '', author: item.author || '', date: item.date || '' });
  });
  return options;
}
function defaultSubmoduleCompareRightRef(data = {}) {
  return compactRevisionValue(data.current_revision || data.parent_revision || '');
}
function buildSubmoduleCompareOptions(data) {
  if (!data) return [];
  const options = [];
  const seenCommitRevisions = new Set();
  const parent = data.parent_revision || '';
  const current = data.current_revision || '';
  if (parent && current && parent === current) {
    options.push({ value: compactRevisionValue(parent), label: submoduleRevisionOptionLabel({ kind: 'parent-current', revision: parent }), kind: 'parent-current', revision: parent, subject: '' });
    seenCommitRevisions.add(parent);
  } else {
    if (parent) { options.push({ value: compactRevisionValue(parent), label: submoduleRevisionOptionLabel({ kind: 'parent', revision: parent }), kind: 'parent', revision: parent, subject: '' }); seenCommitRevisions.add(parent); }
    if (current) { options.push({ value: compactRevisionValue(current), label: submoduleRevisionOptionLabel({ kind: 'current', revision: current }), kind: 'current', revision: current, subject: '' }); seenCommitRevisions.add(current); }
  }
  return options.concat(submoduleRevisionOptionsFromVersions(data.versions || [], seenCommitRevisions));
}
function renderSubmoduleCompareOptions() {
  refs.subCompareSubmoduleOptions.innerHTML = submoduleCompareCandidates()
    .map(option => `<option value="${esc(option.path)}" label="${esc(option.label)}"></option>`)
    .join('');
}
function renderSubmoduleCompareCommitList(compare) {
  // The folder/file comparison is the primary task here. The commit-between
  // list made the pane visually noisy on real submodules; keep the data in
  // state for later use, but do not spend screen space on it here.
  refs.subCompareCommits.hidden = true;
  refs.subCompareCommits.innerHTML = '';
}
function renderSubmoduleCompare() {
  comparisonCsvExports.submodule.set(null, state.subCompareFlatMode);
  comparisonFolderFilter.hide();
  const compare = state.submoduleCompare;
  refs.subCompareSubmodule.value = compare?.submodulePath || compare?.externalFullName || '';
  refs.subCompareSubmodule.title = compare ? `${compare.name} · ${compare.submodulePath || compare.externalFullName || ''}` : 'Type a submodule name or path';
  const draft = comparisonDraft(true);
  refs.subCompareLeftRef.value = draft.left;
  refs.subCompareRightRef.value = draft.right;
  syncComparisonRevisionTools(true);
  renderSubmoduleCompareOptions();
  renderCommanderBreadcrumbs();
  refs.subCompareExact.textContent = compare?.loading ? 'Loading the selected comparison…' : compare?.leftRevision && compare?.rightRevision
    ? `Comparing ${revisionDisplay(compare.leftRevision)} → ${revisionDisplay(compare.rightRevision)}. These are exact Git revisions; no checkout is performed.`
    : compare?.externalFullName ? 'External module from Browse. Choose left and right revisions, then Compare.' : compare ? 'Choose left and right revisions, then Compare.' : 'Select a submodule and choose Compare submodule.';
  if (refs.subCompareDownload) {
    const ready = Boolean(!compare?.loading && !compare?.error && (compare?.submodulePath || compare?.externalRepositoryName) && compare?.leftRevision && compare?.rightRevision);
    refs.subCompareDownload.disabled = !ready || !!refs.subCompareDownload.dataset.exporting;
    refs.subCompareDownload.title = ready
      ? `Export ${revisionDisplay(compare.leftRevision)} and ${revisionDisplay(compare.rightRevision)} to folders on disk`
      : 'Compare two submodule revisions first';
    refs.subCompareDownload.setAttribute('aria-label', ready ? 'Export compared submodule revisions to disk' : 'Compare two submodule revisions first');
  }
  renderSubmoduleCompareCommitList(compare);
  if (refs.subCompareFlatToggle) {
    refs.subCompareFlatToggle.classList.toggle('active', state.subCompareFlatMode);
    refs.subCompareFlatToggle.setAttribute('aria-pressed', String(state.subCompareFlatMode));
    $('#subCompareTree').classList.toggle('active', !state.subCompareFlatMode);
    $('#subCompareTree').setAttribute('aria-pressed', String(!state.subCompareFlatMode));
  }
  if (refs.subCompareFlatFilter) {
    refs.subCompareFlatFilter.closest('label').hidden = false;
    refs.subCompareFlatFilter.value = state.subCompareFlatFilter;
  }
  if (compare?.loading) {
    refs.subCompareRows.innerHTML = '<div class="loading-row"><i class="spinner"></i>Loading comparison…</div>';
    return;
  }
  if (compare?.error) {
    refs.subCompareRows.innerHTML = `<div class="loading-row" role="alert">${esc(compare.error)}</div>`;
    return;
  }
  const rowsSource = compare?.rows || [];
  const query = refs.search.value.trim().toLowerCase();
  const folderTerms = comparisonFolderFilter.activeTerms(state.subCompareFlatMode);
  const viewOptions = {flat:state.subCompareFlatMode, query, filter:state.subCompareFlatFilter, folderTerms, path:state.commanderPath, sourceRows:rowsSource};
  const {model:authorModel, scopeRows, scopeMessage} = renderComparisonScopedFilter(refs.subCompareFlatControls,
    compare?.leftRevision && compare?.rightRevision
      ? { repositoryPath: state.repository.path, ...(compare.externalOwner ? { owner: compare.externalOwner, repositoryName: compare.externalRepositoryName } : { submodulePath: compare.submodulePath }), leftRevision: compare.leftRevision, rightRevision: compare.rightRevision } : null, compare, viewOptions);
  comparisonFolderFilter.render(refs.subCompareFlatControls, state.subCompareFlatMode, {rows:state.submoduleCompare?.allFilesScope?.rows || scopeRows || rowsSource, repositoryPath:state.submoduleCompare?.repositoryPath});
  const view = comparisonViewRows(rowsSource, scopeRows, authorModel, viewOptions);
  const {candidates, matching, descendants} = view, rows = scopeMessage ? [] : view.rows;
  comparisonDiagnostics.capture({channel:'submodule', snapshot:compare, model:authorModel, scopeRows, view,
    context:{repositoryPath:state.repository.path, submodulePath:compare?.submodulePath,
      repositoryName:compare?.externalRepositoryName, leftRevision:compare?.leftRevision, rightRevision:compare?.rightRevision},
    options:viewOptions, blocked:scopeMessage});
  const exportReport = !scopeMessage && compare?.leftRevision && compare?.rightRevision ? {
    rows, model:authorModel, repository:compare.repositoryPath || compare.externalFullName || compare.submodulePath,
    path:compare.relativePath ?? state.commanderPath, left:compare.leftRevision, right:compare.rightRevision,
    folderTerms, query, changeFilter:state.subCompareFlatFilter,
  } : null;
  comparisonCsvExports.submodule.set(exportReport, state.subCompareFlatMode);
  if (state.subCompareFlatMode && refs.subCompareDownload) {
    refs.subCompareDownload.disabled = !ComparisonCsv.ready(exportReport) || !!refs.subCompareDownload.dataset.exporting;
    refs.subCompareDownload.title = 'Download only the displayed items · all active filters included · Old / New folders';
    refs.subCompareDownload.setAttribute('aria-label','Download displayed items');
  }

  logComparisonAuthorDisplay(authorModel, scopeRows?.length || 0, matching.length, query || state.subCompareFlatFilter !== 'all' || folderTerms.length > 0);
  const upRow = state.commanderPath && !state.subCompareFlatMode ? `<button class="commander-row commander-grid up-row" data-commander-up="1">
    <span class="commander-side local">${iconFor({kind:'up'})}<span class="commander-file-copy"><strong>..</strong><small>Parent folder</small></span></span><span class="compare-state"><i></i></span><span class="commander-side remote">${iconFor({kind:'up'})}<span class="commander-file-copy"><strong>..</strong><small>Parent folder</small></span></span>
  </button>` : '';
  const rowsHtml = state.subCompareFlatMode
    ? comparisonAuthorRowsHtml(rows, candidates, authorModel, 'data-sub-compare-entry')
    : rows.map(row => `<button class="commander-row commander-grid ${row.relative_path === state.commanderFocus ? 'focused' : ''}" data-sub-compare-entry="${esc(row.relative_path)}">
    ${commanderSide(row.local, 'local', descendants.get(row.relative_path))}<span class="compare-state ${esc(row.status)}"><i></i>${esc(compareStatusText(row.status))}</span>${commanderSide(row.remote, 'remote', descendants.get(row.relative_path))}</button>${comparisonEvidenceRowHtml(row,authorModel)}`).join('');
  refs.subCompareRows.innerHTML = (compare?.scopeNote ? `<p class="comparison-scope-note" role="note">${esc(compare.scopeNote)}</p>` : '') + upRow + (rowsHtml || `<div class="loading-row">${scopeMessage || (comparisonAuthorMode(authorModel) !== 'all' || state.subCompareFlatMode ? comparisonAuthorEmptyMessage(authorModel) : 'No differences in this folder')}</div>`)
    + (!state.subCompareFlatMode ? comparisonExcludedRowsHtml(candidates,authorModel,'data-sub-compare-entry') : '');
  bindComparisonEvidence(refs.subCompareRows, rows, authorModel);
  refs.subCompareRows.querySelector('[data-commander-up]')?.addEventListener('click', () => { const parent = state.commanderPath.split('/').slice(0, -1).join('/'); openSubmoduleCompareDirectory(parent); });
  const rowsByPath = indexComparisonRows(rowsSource, scopeRows);
  refs.subCompareRows.querySelectorAll('[data-sub-compare-entry]').forEach(rowNode => {
    const row = rowsByPath.get(rowNode.dataset.subCompareEntry);
    if (bindComparisonConversion(rowNode,row,true)) return;
    if (row?.local?.kind === 'submodule' || row?.remote?.kind === 'submodule') {
      SubmoduleCompareDetails.bindRow(rowNode, () => openSubmoduleComparisonDetails(row, true));
      return;
    }
    rowNode.addEventListener('dblclick', () => {
      const left = row?.local, right = row?.remote;
      if (left?.kind === 'folder' || right?.kind === 'folder') openSubmoduleCompareDirectory(row.relative_path);
      else if ((left?.kind === 'file' || right?.kind === 'file') && (!left || left.kind === 'file') && (!right || right.kind === 'file')) openSubmoduleRevisionFileCompare(row);
    });
    rowNode.addEventListener('click', () => {
      const left = row?.local, right = row?.remote;
      const eitherIsFile = left?.kind === 'file' || right?.kind === 'file';
      if (eitherIsFile && (!left || left.kind === 'file') && (!right || right.kind === 'file')) openSubmoduleRevisionFileCompare(row);
    });
  });
  const focused = refs.subCompareRows.querySelector('.commander-row.focused, .flat-compare-row.focused'); if (focused) requestAnimationFrame(() => focused.scrollIntoView({ block: 'center' }));
}

const openCommanderDirectoryGuard = createRequestGuard();
async function openCommanderDirectory(path, options = {}) {
  if (state.compareMode === 'history') folderHistoryComparison.activate(state.comparisonContext, path);
  else if (state.gitCompareMode === 'refs') ensureBranchCompareRefs();
  const previous = state.commanderComparisonResult;
  const spec = commanderComparisonSpec();
  const branchCompareMode = !spec.workspace;
  const pinned = branchCompareMode && !options.refreshRefs && previous?.repository_path === spec.repositoryPath
    && previous.requestedLeftRef === spec.leftRef && previous.requestedRightRef === spec.rightRef ? previous : null;
  const readLeft = pinned?.left_revision || spec.leftRef, readRight = pinned?.right_revision || spec.rightRef;
  const mode = state.compareMode, context = state.comparisonContext, session = state.comparisonSession;
  // Invalidate even a previous valid request when the new selection is invalid.
  state.commanderPath = path;
  // Capture after the folder is updated; a late response belongs to this scope only.
  const sameRequest = openCommanderDirectoryGuard();
  state.commanderRows = []; state.commanderExportSnapshot = null;
  state.commanderComparisonResult = null; state.commanderComparisonError = '';
  state.branchCompareLeftRevision = ''; state.branchCompareRightRevision = '';
  if (!spec.leftRef || !spec.rightRef || spec.rightRef === ComparisonNavigation.WORKTREE) {
    state.commanderComparisonLoading = null;
    state.commanderComparisonError = spec.workspace && !spec.rightRef ? 'No cached remote ref selected. Fetch explicitly or choose Folder History to compare with HEAD.' : 'Choose both revisions. Working tree is available on the left only.';
    render(); return;
  }
  const loading = {};
  state.commanderComparisonLoading = loading;
  const download = $('#gitCompareDownload');
  if (download) download.disabled = true;
  if (!branchCompareMode) {
    state.workspaceCompareAuthorContext = null;
    renderComparisonAuthorFilter(refs.gitCompareFlatControls, null, { visible: state.compareFlatMode });
  }
  renderCommander();
  const flatMode = state.compareFlatMode;
  const includeSame = flatMode && comparisonIncludesSame(state.compareFlatFilter);
  const stillCurrent = () => {
    const now = commanderComparisonSpec();
    return sameRequest() && state.view === 'commander' && state.compareMode === mode
      && state.comparisonContext === context && state.comparisonSession === session
      && state.compareFlatMode === flatMode && now.workspace === spec.workspace
      && now.repositoryPath === spec.repositoryPath && now.leftRef === spec.leftRef && now.rightRef === spec.rightRef;
  };
  if (!invoke) { state.commanderComparisonLoading = null; state.commanderRows = previewCommanderRows(); render(); return; }
  try {
    const result = branchCompareMode
      ? await invoke(flatMode ? 'compare_git_revisions_file_list' : 'compare_git_revisions_directory', { repositoryPath: spec.repositoryPath, relativePath: path, leftRef: readLeft, rightRef: readRight, ...(includeSame ? {includeSame:true} : {}) })
      : await invoke('compare_workspace_revision', { repositoryPath: spec.repositoryPath, relativePath: path, revision: spec.rightRef, flat: flatMode, ...(includeSame ? {includeSame:true} : {}) });
    if (!stillCurrent()) return;
    if (!flatMode && branchCompareMode && previous?.relative_path === result.relative_path
      && previous.repository_path === result.repository_path && previous.left_revision === result.left_revision && previous.right_revision === result.right_revision) {
      result.authorScope = previous.authorScope;
      result.allFilesScope = previous.allFilesScope;
    }
    state.commanderComparisonLoading = null;
    state.commanderRows = result.rows;
    result.includesSame = includeSame;
    result.requestedLeftRef = spec.leftRef; result.requestedRightRef = spec.rightRef;
    state.commanderComparisonResult = result;
    state.commanderExportSnapshot = commanderDownloadSnapshot(result, spec.repositoryPath, branchCompareMode);
    if (branchCompareMode) {
      state.branchCompareLeftRevision = result.left_revision || result.leftRevision || '';
      state.branchCompareRightRevision = result.right_revision || result.rightRevision || '';
    } else state.workspaceCompareAuthorContext = workspaceComparisonAuthorContext(result);
    render(); status(`Compared ${spec.leftRef} with ${spec.rightRef}`);
  } catch (error) { if (stillCurrent()) { state.commanderComparisonLoading = null; state.commanderComparisonError = String(error); status(String(error), 'error'); render(); } }
  finally { if (state.commanderComparisonLoading === loading) state.commanderComparisonLoading = null; }
}

const openSubmoduleCompareDirectoryGuard = createRequestGuard();
async function openSubmoduleCompareDirectory(path = state.commanderPath || '', options = {}) {
  comparisonCsvExports.submodule.set(null, state.subCompareFlatMode);
  const compare = state.submoduleCompare;
  const previous = compare ? {path:compare.relativePath, left:compare.leftRevision, right:compare.rightRevision, scope:compare.authorScope, allFilesScope:compare.allFilesScope} : null;
  const external = Boolean(compare?.externalOwner && compare?.externalRepositoryName);
  if (!compare?.submodulePath && !external) { refs.subCompareRows.innerHTML = '<div class="loading-row">Select a submodule first.</div>'; return; }
  if (!compare.leftRef || !compare.rightRef) { refs.subCompareRows.innerHTML = '<div class="loading-row">Choose both revisions first.</div>'; return; }
  state.commanderPath = path;
  const loading = {};
  compare.loading = loading;
  compare.rows = [];
  compare.error = '';
  compare.scopeNote = '';
  compare.leftRevision = ''; compare.rightRevision = '';
  compare.leftOnlyCommits = []; compare.rightOnlyCommits = [];
  compare.authorScope = null; compare.allFilesScope = null;
  refs.subCompareRows.innerHTML = '<div class="loading-row"><i class="spinner"></i>Comparing submodule revisions…</div>';
  syncComparisonRevisionTools(true);
  const sameRequest = openSubmoduleCompareDirectoryGuard();
  const session = state.comparisonSession;
  const flatMode = state.subCompareFlatMode;
  const includeSame = flatMode && comparisonIncludesSame(state.subCompareFlatFilter);
  const leftRef = compare.leftRef, rightRef = compare.rightRef;
  const pinned = !options.refreshRefs && compare.resolvedLeftRef === leftRef && compare.resolvedRightRef === rightRef;
  const readLeft = pinned && previous?.left || leftRef, readRight = pinned && previous?.right || rightRef;
  const stillCurrent = () => sameRequest() && state.view === 'commander' && state.compareMode === 'submodule'
    && state.submoduleCompare === compare && state.subCompareFlatMode === flatMode
    && state.comparisonSession === session
    && compare.leftRef === leftRef && compare.rightRef === rightRef;
  if (!invoke) {
    compare.loading = null;
    compare.rows = previewCommanderRows();
    compare.leftRevision = compare.leftRef;
    compare.rightRevision = compare.rightRef;
    render();
    return;
  }
  try {
    const result = external
      ? await invoke(state.subCompareFlatMode ? 'compare_github_module_revisions_file_list' : 'compare_github_module_revisions_directory', {
        repositoryPath: state.repository.path,
        owner: compare.externalOwner,
        repositoryName: compare.externalRepositoryName,
        relativePath: path,
        leftRef: readLeft,
        rightRef: readRight,
        ...(includeSame ? {includeSame:true} : {}),
      })
      : await invoke(state.subCompareFlatMode ? 'compare_submodule_revisions_file_list' : 'compare_submodule_revisions_directory', {
        repositoryPath: state.repository.path,
        submodulePath: compare.submodulePath,
        relativePath: path,
        leftRef: readLeft,
        rightRef: readRight,
        ...(includeSame ? {includeSame:true} : {}),
      });
    if (!stillCurrent()) return;
    compare.loading = null;
    Object.assign(compare, {
      resolvedLeftRef:leftRef, resolvedRightRef:rightRef, includesSame:includeSame,
      repositoryPath: result.repository_path,
      relativePath: result.relative_path || path,
      rows: result.rows || [],
      scopeNote: result.scope_note || '',
      leftRevision: result.left_revision || result.leftRevision || '',
      rightRevision: result.right_revision || result.rightRevision || '',
      leftOnlyCommits: result.left_only_commits || result.leftOnlyCommits || [],
      rightOnlyCommits: result.right_only_commits || result.rightOnlyCommits || [],
    });
    if (!flatMode && previous?.path === path && previous.left === compare.leftRevision && previous.right === compare.rightRevision) { compare.authorScope = previous.scope; compare.allFilesScope = previous.allFilesScope; }
    state.commanderPath = result.relative_path || path;
    render();
    status(`Compared ${compare.name}: ${revisionDisplay(compare.leftRevision)} → ${revisionDisplay(compare.rightRevision)}`);
  } catch (error) {
    if (stillCurrent()) { compare.loading = null; compare.error = String(error); status(String(error), 'error'); render(); }
  } finally { if (compare.loading === loading) compare.loading = null; }
}

async function exportSubmoduleCompareSnapshots() {
  const compare = state.submoduleCompare;
  if (state.subCompareFlatMode) {
    if (compare?.loading || compare?.error) return;
    const report = comparisonCsvExports.submodule.snapshot();
    const sources = ComparisonCsv.downloadSources(report);
    if (!sources) return status('Wait for the filtered List to finish, or select matching items.', 'error');
    await downloadSnapshots(compare.name, sources, refs.subCompareDownload);
    renderSubmoduleCompare();
    return;
  }
  const external = Boolean(compare?.externalOwner && compare?.externalRepositoryName);
  if (!compare?.submodulePath && !external) return status('Select a submodule first.', 'error');
  const leftRef = compare.leftRevision || compare.leftRef;
  const rightRef = compare.rightRevision || compare.rightRef;
  if (!leftRef || !rightRef) return status('Compare two submodule revisions before downloading snapshots.', 'error');
  if (!invoke) return status(`Preview: export ${compare.name} snapshots`);
  status(`Choose where to export ${compare.name} snapshots…`, 'busy');
  const destinationPath = await invoke('choose_folder');
  if (!destinationPath) return status('Snapshot export cancelled.');
  const finish = beginButtonOperation(refs.subCompareDownload, 'Exporting…');
  try {
    status(`Exporting ${compare.name} snapshots…`, 'busy');
    const result = external
      ? await invoke('export_github_module_compare_snapshots', {
        repositoryPath: state.repository.path,
        owner: compare.externalOwner,
        repositoryName: compare.externalRepositoryName,
        leftRef,
        rightRef,
        destinationPath,
      })
      : await invoke('export_submodule_compare_snapshots', {
        repositoryPath: state.repository.path,
        submodulePath: compare.submodulePath,
        leftRef,
        rightRef,
        destinationPath,
      });
    const root = result.root_path || result.rootPath || destinationPath;
    const left = result.left_path || result.leftPath || '';
    const right = result.right_path || result.rightPath || '';
    const message = `Exported ${compare.name} snapshots to ${root}`;
    status(message);
    showOperationToast(`${message}${left && right ? `\nLeft: ${left}\nRight: ${right}` : ''}`, 'success');
  } catch (error) {
    const message = handleError(error);
    showOperationToast(`Could not export snapshots: ${message}`, 'error');
  } finally {
    finish();
  }
}

async function openSubmoduleCompareFromEntry(entry, overrides = {}) {
  if (!entry || entry.kind !== 'submodule') return;
  rememberComparisonSession();
  const { innerPath = '', presetCurrentRight = false, versionsData = null, ...revisionOverrides } = overrides;
  const hasExplicitLeftRef = Object.prototype.hasOwnProperty.call(revisionOverrides, 'leftRef');
  const hasExplicitRightRef = Object.prototype.hasOwnProperty.call(revisionOverrides, 'rightRef');
  if (state.comparisonContext?.owner !== state.repository.path || state.comparisonContext?.submodulePath !== entry.relative_path) setCompareOrigin(innerPath, entry.relative_path);
  state.compareMode = 'submodule';
  state.subCompareFlatMode = false;
  state.view = 'commander';
  refs.search.value = '';
  state.commanderPath = normalizeRepositoryRelativePath(innerPath);
  const existing = state.submoduleCompare?.ownerRepositoryPath === state.repository.path
    && state.submoduleCompare?.submodulePath === entry.relative_path ? state.submoduleCompare : null;
  state.submoduleCompare = existing || {
    name: entry.name,
    submodulePath: entry.relative_path,
    leftRef: '',
    rightRef: '',
    leftRevision: '',
    rightRevision: '',
    revisionOptions: [],
    rows: [],
    leftOnlyCommits: [],
    rightOnlyCommits: [],
  };
  Object.assign(state.submoduleCompare, { name: entry.name, submodulePath: entry.relative_path, ownerRepositoryPath: state.repository.path }, revisionOverrides);
  const comparison = state.submoduleCompare;
  const owner = state.repository.path;
  const request = (comparison.versionRequest || 0) + 1;
  comparison.versionRequest = request;
  render();
  if (!invoke) {
    const preview = {
      path: entry.relative_path,
      current_revision: revisionOverrides.rightRef || 'current-preview',
      current_branch: 'main',
      parent_revision: revisionOverrides.leftRef || 'parent-preview',
      versions: previewData.branches.map(branch => ({ name: branch.name, revision: branch.name === 'main' ? 'current-preview' : 'other-preview', kind: branch.remote ? 'remote' : 'branch', subject: 'Preview revision' })),
    };
    state.submoduleCompare.revisionOptions = buildSubmoduleCompareOptions(preview);
    if (presetCurrentRight) {
      state.submoduleCompare.leftRef = hasExplicitLeftRef ? (revisionOverrides.leftRef || '') : '';
      state.submoduleCompare.rightRef = hasExplicitRightRef ? (revisionOverrides.rightRef || '') : defaultSubmoduleCompareRightRef(preview);
      state.submoduleCompare.leftRevision = '';
      state.submoduleCompare.rightRevision = '';
      state.submoduleCompare.rows = [];
    }
    if (state.submoduleCompare.leftRef && state.submoduleCompare.rightRef) await openSubmoduleCompareDirectory(state.commanderPath);
    else renderSubmoduleCompare();
    return;
  }
  try {
    status(`Loading revisions for ${entry.name}…`, 'busy');
    const data = versionsData || await invoke('submodule_versions', { repositoryPath: state.repository.path, relativePath: entry.relative_path });
    if (state.repository?.path !== owner || state.submoduleCompare !== comparison || comparison.versionRequest !== request || state.compareMode !== 'submodule' || state.view !== 'commander') return;
    state.submoduleCompare.revisionOptions = buildSubmoduleCompareOptions(data);
    if (presetCurrentRight) {
      state.submoduleCompare.leftRef = hasExplicitLeftRef ? (revisionOverrides.leftRef || '') : '';
      state.submoduleCompare.rightRef = hasExplicitRightRef ? (revisionOverrides.rightRef || '') : defaultSubmoduleCompareRightRef(data);
      state.submoduleCompare.leftRevision = '';
      state.submoduleCompare.rightRevision = '';
      state.submoduleCompare.rows = [];
    } else {
      state.submoduleCompare.leftRef = hasExplicitLeftRef ? (revisionOverrides.leftRef || '') : (state.submoduleCompare.leftRef || '');
      state.submoduleCompare.rightRef = hasExplicitRightRef ? (revisionOverrides.rightRef || '') : (state.submoduleCompare.rightRef || '');
    }
    const shouldAutoCompare = Boolean(state.submoduleCompare.leftRef && state.submoduleCompare.rightRef);
    render();
    if (shouldAutoCompare) await openSubmoduleCompareDirectory(state.commanderPath);
  } catch (error) { handleError(error); }
}

async function openSubmoduleCompareFromGraphCommit(commitId, rightRef = '') {
  if (!state.submoduleGraph) return;
  const entry = { kind: 'submodule', name: state.submoduleGraph.name, relative_path: state.submoduleGraph.relativePath };
  await openSubmoduleCompareFromEntry(entry, { leftRef: commitId, rightRef: rightRef || state.submoduleGraph.repository.head_oid || 'HEAD' });
}

async function openSubmoduleRevisionFileCompare(row) {
  const compare = state.submoduleCompare;
  if (!compare) return;
  state.comparingRow = row;
  const stillCurrent = openFileCompareGuard();
  const leftMissing = !row.local; const rightMissing = !row.remote;
  refs.compareTitle.textContent = row.name;
  refs.compareSubtitle.textContent = `${compare.name}: ${revisionDisplay(compare.leftRevision || compare.leftRef)} compared with ${revisionDisplay(compare.rightRevision || compare.rightRef)} · read-only`;
  refs.localCompare.textContent = refs.remoteCompare.textContent = 'Loading…';
  resetCompareDiffNavigation();
  setCompareReadOnly(true, 'Read-only compare between two Git revisions. No file, index or checkout is changed.');
  refs.compareDialog.showModal();
  if (!invoke) { renderComparisonContents(leftMissing ? '' : 'left preview\n', rightMissing ? '' : 'right preview\n'); return; }
  try {
    const external = Boolean(compare.externalOwner && compare.externalRepositoryName);
    const comparison = external
      ? await invoke('compare_github_module_revision_file', {
        repositoryPath: state.repository.path,
        owner: compare.externalOwner,
        repositoryName: compare.externalRepositoryName,
        relativePath: row.relative_path,
        leftRef: compare.leftRevision || compare.leftRef,
        rightRef: compare.rightRevision || compare.rightRef,
      })
      : await invoke('compare_submodule_revision_file', {
        repositoryPath: state.repository.path,
        submodulePath: compare.submodulePath,
        relativePath: row.relative_path,
        leftRef: compare.leftRevision || compare.leftRef,
        rightRef: compare.rightRevision || compare.rightRef,
      });
    if (!stillCurrent() || state.comparingRow !== row) return;
    renderComparisonContents(comparison.local_content || (leftMissing ? '(file does not exist on left revision)' : ''), comparison.remote_content || (rightMissing ? '(file does not exist on right revision)' : ''), comparison);
  } catch (error) { if (stillCurrent() && state.comparingRow === row) { resetCompareDiffNavigation('Comparison could not be loaded.'); refs.localCompare.textContent = String(error); refs.remoteCompare.textContent = ''; } }
}

async function openFileHistoryCompare(repositoryPath, path, leftRef, rightRef) {
  const row = { name: path.split('/').pop(), relative_path: path, local: { kind: 'file' }, remote: { kind: 'file' } };
  await openGitRevisionFileCompare(row, null, { repositoryPath, leftRef, rightRef });
}

async function openGitRevisionFileCompare(row, evidence = null, explicitComparison = null) {
  state.comparingRow = row;
  const stillCurrent = openFileCompareGuard();
  const leftMissing = evidence ? evidence.touch.change === 'Added' : !row.local;
  const rightMissing = evidence ? evidence.touch.change === 'Deleted' : !row.remote;
  const spec = explicitComparison || commanderComparisonSpec();
  const contextAtStart = state.comparisonContext, session = state.comparisonSession;
  const leftRef = evidence?.touch.parent || explicitComparison?.leftRef || state.branchCompareLeftRevision || spec.leftRef;
  const rightRef = evidence?.touch.commit || explicitComparison?.rightRef || state.branchCompareRightRevision || spec.rightRef;
  refs.compareTitle.textContent = row.name;
  refs.compareSubtitle.textContent = evidence
    ? `Attribution evidence: parent ${leftRef.slice(0, 8)} → commit ${rightRef.slice(0, 8)} · not the complete comparison · read-only`
    : `${spec.leftRef} compared with ${spec.rightRef} · read-only`;
  refs.localCompare.textContent = refs.remoteCompare.textContent = 'Loading…';
  resetCompareDiffNavigation();
  setCompareReadOnly(true, 'Read-only compare between two repository refs. No file, index or checkout is changed.');
  if (explicitComparison) setCompareHeadLabels(`LEFT · ${leftRef.slice(0, 8)}`, `RIGHT · ${rightRef.slice(0, 8)}`);
  refs.compareDialog.showModal();
  if (!invoke) { renderComparisonContents(leftMissing ? '' : 'left ref preview\n', rightMissing ? '' : 'right ref preview\n'); return; }
  try {
    const context = evidence?.context;
    const command = context?.owner ? 'compare_github_module_revision_file'
      : context?.submodulePath ? 'compare_submodule_revision_file' : 'compare_git_revision_file';
    const comparison = await invoke(command, {
      repositoryPath: context?.repositoryPath || spec.repositoryPath,
      ...(context?.owner ? { owner: context.owner, repositoryName: context.repositoryName } : {}),
      ...(context?.submodulePath ? { submodulePath: context.submodulePath } : {}),
      relativePath: evidence?.touch.path || row.relative_path,
      leftRef,
      rightRef,
    });
    if (!stillCurrent() || state.comparingRow !== row || state.comparisonContext !== contextAtStart || state.comparisonSession !== session) return;
    renderComparisonContents(comparison.local_content || ((comparison.local_exists === false || leftMissing) ? '(file does not exist on start ref)' : ''), comparison.remote_content || ((comparison.remote_exists === false || rightMissing) ? '(file does not exist on compare ref)' : ''), comparison);
  } catch (error) { if (stillCurrent() && state.comparingRow === row) { resetCompareDiffNavigation('Comparison could not be loaded.'); refs.localCompare.textContent = String(error); refs.remoteCompare.textContent = ''; } }
}

function previewCommanderRows() {
  return previewData.entries.map((entry, index) => ({ name: entry.name, relative_path: entry.relative_path, local: index === 2 ? null : entry, remote: index === 5 ? null : { ...entry, size: index === 3 ? 1720 : entry.size }, status: index === 5 ? 'local-only' : index === 3 ? 'modified' : index === 2 ? 'remote-only' : 'same' }));
}

const openFileCompareGuard = createRequestGuard();
async function openWorkspaceRevisionFileCompare(row) {
  const spec = commanderComparisonSpec();
  const context = state.comparisonContext, session = state.comparisonSession;
  const revision = state.commanderComparisonResult?.remote_revision || spec.rightRef;
  state.comparingRow = row;
  const current = openFileCompareGuard();
  const stillCurrent = () => current() && state.comparingRow === row && state.comparisonContext === context && state.comparisonSession === session;
  refs.compareTitle.textContent = row.name;
  refs.compareSubtitle.textContent = `Working tree ↔ ${spec.rightRef} · ${revision.slice(0, 12)} · read-only`;
  refs.localCompare.textContent = refs.remoteCompare.textContent = 'Loading…';
  resetCompareDiffNavigation();
  setCompareReadOnly(true, 'Compare only. Local files, index, branch and HEAD stay unchanged.');
  setCompareHeadLabels('WORKING TREE', `${spec.rightRef} · SNAPSHOT`);
  refs.compareDialog.showModal();
  if (!invoke) { renderComparisonContents('local preview', 'snapshot preview'); return; }
  try {
    const result = await invoke('compare_workspace_revision_file', { repositoryPath: spec.repositoryPath, relativePath: row.relative_path, revision });
    if (!stillCurrent()) return;
    renderComparisonContents(result.local_content, result.remote_content, result);
  } catch (error) { if (stillCurrent()) { resetCompareDiffNavigation('Comparison could not be loaded.'); refs.localCompare.textContent = String(error); refs.remoteCompare.textContent = ''; } }
}

async function openFileCompare(row) {
  state.comparingRow = row;
  const stillCurrent = openFileCompareGuard();
  const localMissing = !row.local; const remoteMissing = !row.remote;
  refs.compareTitle.textContent = row.name;
  refs.compareSubtitle.textContent = localMissing ? `Only exists on ${state.remoteRef} — not fetched locally yet` : remoteMissing ? `Only exists locally — not on ${state.remoteRef}` : `Local workspace compared with ${state.remoteRef}`;
  refs.localCompare.textContent = refs.remoteCompare.textContent = 'Loading…';
  resetCompareDiffNavigation();
  setCompareReadOnly(false);
  setCompareActionStatus('Ready — choose one action for this file.');
  // Stage/Unstage/Discard need a local file; Restore-from-remote needs a remote file.
  $('#compareStage').disabled = localMissing; $('#compareUnstage').disabled = localMissing; $('#compareRestoreHead').disabled = localMissing; $('#compareRestoreRemote').disabled = remoteMissing;
  refs.compareDialog.showModal();
  if (!invoke) { renderComparisonContents('version = "0.2.0"\nfeatures = ["local"]', 'version = "0.1.0"\nfeatures = []'); return; }
  try {
    const comparison = await invoke('compare_file_contents', { repositoryPath: state.repository.path, relativePath: row.relative_path, remoteRef: state.remoteRef });
    if (!stillCurrent() || state.comparingRow !== row) return; // a newer file's compare (same guard) or the dialog moved on
    renderComparisonContents(comparison.local_content || (localMissing ? '(file does not exist locally)' : ''), comparison.remote_content, comparison);
  } catch (error) { if (stillCurrent() && state.comparingRow === row) { resetCompareDiffNavigation('Comparison could not be loaded.'); refs.localCompare.textContent = String(error); refs.remoteCompare.textContent = ''; } }
}

async function openIndexWorktreeCompare(change) {
  if (!change?.path || !state.repository) return;
  const row = { name: change.path.split('/').pop() || change.path, relative_path: change.path, local: { kind: 'file' }, remote: { kind: 'file' } };
  state.comparingRow = row;
  const stillCurrent = openFileCompareGuard();
  const staged = Boolean(change.staged);
  refs.compareTitle.textContent = change.path;
  refs.compareSubtitle.textContent = staged
    ? 'Staged/index version compared with the last commit · read-only'
    : 'Working file compared with the staged/index version · read-only';
  refs.localCompare.textContent = refs.remoteCompare.textContent = 'Loading…';
  resetCompareDiffNavigation();
  setCompareReadOnly(true, staged
    ? 'Read-only compare between the last committed file and the staged/index version.'
    : 'Read-only compare between the staged/index version and your working file.');
  setCompareHeadLabels(staged ? 'LAST COMMIT (HEAD)' : 'INDEX / LAST COMMIT', staged ? 'STAGED INDEX' : 'WORKING TREE');
  refs.compareDialog.showModal();
  if (!invoke) { renderComparisonContents('working tree preview\n', 'index preview\n'); return; }
  try {
    const comparison = await invoke('compare_working_area_file', { repositoryPath: state.repository.path, relativePath: change.path, staged });
    if (!stillCurrent() || state.comparingRow !== row) return;
    renderComparisonContents(comparison.local_content || '', comparison.remote_content || '', comparison);
  } catch (error) {
    if (stillCurrent() && state.comparingRow === row) {
      resetCompareDiffNavigation('Comparison could not be loaded.');
      refs.localCompare.textContent = String(error);
      refs.remoteCompare.textContent = '';
    }
  }
}

// A submodule root is not an ordinary file. Its parent repository stores one
// commit pointer, while any uncommitted files belong to the submodule's own
// index/worktree. Route double-click to the view that can represent the real
// difference instead of opening an empty text-file comparison for a gitlink.
async function openWorkingTreeChangeCompare(change) {
  if (!change?.path || !state.repository) return;
  const submodulePath = submoduleBoundaryFor(change.path);
  const isSubmoduleRoot = Boolean(submodulePath) && normalizeRepositoryRelativePath(change.path) === submodulePath;
  if (!isSubmoduleRoot) return openIndexWorktreeCompare(change);
  const entry = submoduleEntryForPath(submodulePath);
  const parentRepository = state.repository;
  status(`Inspecting ${entry.name}…`, 'busy');
  const target = await invoke('resolve_submodule_repository', { repositoryPath: parentRepository.path, relativePath: submodulePath });
  const [versions, internalChanges] = await Promise.all([
    invoke('submodule_versions', { repositoryPath: parentRepository.path, relativePath: submodulePath }),
    invoke('refresh_status', { repositoryPath: target.path }),
  ]);
  if (state.repository?.path !== parentRepository.path) return;
  if (internalChanges.length) {
    const opened = await openSubmoduleAsFullRepository(entry, null, { target, silent: true });
    if (!opened) return;
    state.changesScope = 'global'; applyDefaultCommitMessage(); renderChanges();
    refs.changesDrawer.classList.add('open'); refreshChangesLightweight();
    const message = `${entry.name} has uncommitted files inside it. Its own Working tree is open so you can inspect and commit those file differences; an exact-revision compare would omit them.`;
    status(message); showOperationToast(message);
    return;
  }
  const before = versions.parent_committed_revision || versions.parent_revision || '';
  const current = versions.current_revision || '';
  const indexed = versions.parent_revision || '';
  const after = current && current !== before ? current : indexed;
  if (!before || !after || before === after) {
    const message = `${entry.name} no longer has a difference to compare. Refreshing Working tree will remove the stale row.`;
    status(message); showOperationToast(message);
    await refreshChangesLightweight();
    return;
  }
  await openSubmoduleCompareFromEntry(entry, { leftRef: before, rightRef: after, versionsData: versions });
}

function setCompareActionStatus(message, kind = '') { const node = $('#compareActionStatus'); node.textContent = message; node.className = `compare-status-line ${kind}`.trim(); }
function setCompareHeadLabels(left = 'LOCAL', right = 'REMOTE') {
  const labels = document.querySelectorAll('.compare-head span');
  if (labels[0]) labels[0].textContent = labels[0].title = left;
  if (labels[1]) labels[1].textContent = labels[1].title = right;
}
function showComparisonEncodings(snapshot) {
  const encodings = [snapshot.local_encoding, snapshot.remote_encoding];
  const show = encodings.some(value => value && value !== 'utf-8');
  refs.compareDialog.querySelectorAll('.compare-head > span').forEach((label, index) => {
    label.querySelector('small')?.remove();
    const encoding = encodings[index];
    if (!show || !encoding) return;
    const badge = document.createElement('small');
    badge.textContent = encoding === 'windows-1252' ? 'Windows-1252' :
      encoding.toUpperCase().replace('-NO-BOM', ' (no BOM)').replace('-BOM', ' BOM');
    if (encoding === 'windows-1252') badge.title = 'Read as Windows-1252 because the bytes are not valid UTF-8. Downloads keep the original bytes.';
    label.append(badge);
  });
}
function setCompareReadOnly(readOnly, message = '') {
  document.querySelector('.compare-actionbar').hidden = !!readOnly;
  $('#recoveryHelp').hidden = !!readOnly;
  setCompareHeadLabels(readOnly ? 'LEFT REVISION' : 'LOCAL', readOnly ? 'RIGHT REVISION' : 'REMOTE');
  if (readOnly) setCompareActionStatus(message || 'Read-only comparison.', 'busy');
}
function resetCompareDiffNavigation(message = 'Loading differences…') {
  state.compareDownloadSnapshot = null;
  const download = $('#compareDownload');
  if (download) download.disabled = true;
  state.compareDiffRows = [];
  state.compareDiffBlocks = [];
  state.compareDiffActive = -1;
  state.compareRendered = null;
  state.compareSearchRows = [];
  state.compareSearchActive = -1;
  if (refs.compareSearch) { refs.compareSearch.value = ''; refs.compareSearch.disabled = false; }
  refs.localCompare?.classList?.remove('compare-preview-note');
  refs.remoteCompare?.classList?.remove('compare-preview-note');
  if (refs.compareSearchStatus) refs.compareSearchStatus.textContent = '';
  refs.compareDiffStatus.textContent = message;
  refs.previousCompareDifference.disabled = refs.nextCompareDifference.disabled = true;
  if (refs.previousCompareSearch) refs.previousCompareSearch.disabled = true;
  if (refs.nextCompareSearch) refs.nextCompareSearch.disabled = true;
}
function syncCompareVerticalScroll(source, target) {
  if (Math.abs(target.scrollTop - source.scrollTop) > 1) target.scrollTop = source.scrollTop;
}
function setCompareActionsDisabled(disabled) {
  if (disabled) { ['#compareRestoreRemote','#compareRestoreHead','#compareStage','#compareUnstage'].forEach(selector => { $(selector).disabled = true; }); return; }
  // Re-enabling must respect which side of the comparison actually exists.
  const row = state.comparingRow; const localMissing = !row?.local; const remoteMissing = !row?.remote;
  $('#compareStage').disabled = localMissing; $('#compareUnstage').disabled = localMissing; $('#compareRestoreHead').disabled = localMissing; $('#compareRestoreRemote').disabled = remoteMissing;
}

async function applyFileRecovery(forcedAction = '') {
  const action = forcedAction, row = state.comparingRow;
  if (!row) { setCompareActionStatus('No file is selected for comparison.', 'error'); return; }
  if (!action) { setCompareActionStatus('No action was received. Close Compare and open the file again.', 'error'); return; }
  const repositoryPath = state.repository?.path, remoteRef = state.remoteRef;
  const unstageChoice = { label: 'Remove this file from staging after restore; keep the restored content on disk', checked: false };
  const staged = (state.changes || []).some(change => change.path === row.relative_path && change.staged);
  const descriptions = { remote: `fetch ${remoteRef} and replace the working file with that server snapshot — may differ from your last local commit; existing staged content is kept unless you select the option below`, head: 'discard staged and working-file edits and restore your last local commit (HEAD) — this file is also removed from staging; does not fetch anything from the server', stage: 'add the current working-file content to the staging area', unstage: 'remove only the staging-area entry while keeping working-file edits' };
  if (['remote','head'].includes(action) && !await customConfirm(`${staged ? 'Warning: this file is currently staged.\n\n' : ''}This will ${descriptions[action]} for ${row.relative_path}. Other files are unchanged. Continue?`, { title: action === 'head' ? 'Restore from last commit (HEAD)' : 'Restore from server', danger: true, okLabel: 'Continue', checkbox: action === 'remote' ? unstageChoice : null })) return;
  if (state.repository?.path !== repositoryPath || state.comparingRow !== row || state.remoteRef !== remoteRef) return;
  if (!invoke) { setCompareActionStatus(`Preview complete: ${descriptions[action]}`, 'success'); return; }
  try {
    setCompareActionsDisabled(true); setCompareActionStatus(action === 'remote' ? `Contacting server and fetching ${state.remoteRef}…` : `Applying ${action} to ${row.name}…`, 'busy');
    status(action === 'remote' ? `Fetching ${state.remoteRef} and restoring ${row.name}…` : `Applying action to ${row.name}…`, 'busy');
    if (action === 'remote') {
      await invoke('restore_remote_file', { repositoryPath, relativePath: row.relative_path, remoteRef, leaveUnstaged: unstageChoice.checked });
      const comparison = await invoke('compare_file_contents', { repositoryPath: state.repository.path, relativePath: row.relative_path, remoteRef: state.remoteRef }); renderComparisonContents(comparison.local_content, comparison.remote_content, comparison); refs.compareSubtitle.textContent = `LOCAL NOW MATCHES ${state.remoteRef} · fetched from server`; directoryCache.clear();
      await requestRepositoryStatusRefresh(repositoryPath, { reason: 'file-restore' });
      const msg = `${row.name}: the file on disk was overwritten with the ${remoteRef} version.${unstageChoice.checked ? ' This file was removed from staging.' : ''}`;
      setCompareActionStatus(`Success: ${row.name} now contains the fetched server version.`, 'success'); status(msg); showOperationToast(msg, 'success'); return;
    }
    if (action === 'head') await invoke('restore_file', { repositoryPath: state.repository.path, relativePath: row.relative_path, sourceRef: 'HEAD' }); else await invoke(action === 'stage' ? 'stage_files' : 'unstage_files', { path: state.repository.path, files: [row.relative_path] });
    const folder = state.commanderPath; refs.compareDialog.close(); await loadRepository(state.repository.path); state.view = 'commander'; state.commanderPath = folder; state.commanderFocus = row.relative_path; await openCommanderDirectory(folder);
    const doneMsg = action === 'head' ? `${row.name}: reverted to HEAD. The project on disk was updated.` : action === 'stage' ? `${row.name}: staged.` : `${row.name}: unstaged, edits kept on disk.`;
    status(doneMsg); showOperationToast(doneMsg, 'success');
  }
  catch (error) { const message = String(error); setCompareActionStatus(`Failed: ${message}`, 'error'); status(message, 'error'); showOperationToast(`Failed: ${message}`, 'error'); }
  finally { setCompareActionsDisabled(false); }
}
function updateRecoveryHelp(action = '') { const help = { stage: '`git add` – Stage the current file content', unstage: 'UNSTAGE (`git restore --staged`) – unstages only, your edits on disk stay exactly as they are', head: 'RESTORE FROM LAST COMMIT (`git checkout HEAD -- file`) – no network access; discards edits using what you already have locally', remote: `RESTORE FROM SERVER – fetches ${state.remoteRef || 'remote'} first, then overwrites the file with that server version (can differ from your last local commit if the server has newer changes)` }; if (action) { $('#recoveryHelp').textContent = help[action]; } else { const allOptions = `Stage: ${help.stage} • Unstage: ${help.unstage} • Restore from last commit: ${help.head} • Restore from server: ${help.remote}`; $('#recoveryHelp').textContent = allOptions; } }

function comparisonBlocks(rows = []) {
  const blocks = [];
  rows.forEach((row, index) => {
    if (row.same) return;
    const previous = blocks.at(-1);
    if (previous && previous.end === index - 1) previous.end = index;
    else blocks.push({ start: index, end: index });
  });
  return blocks;
}

function compareHighlightedText(value, query = '') {
  const text = String(value ?? '');
  const needle = String(query || '').trim();
  if (!needle) return esc(text) || ' ';
  const lower = text.toLocaleLowerCase();
  const lowerNeedle = needle.toLocaleLowerCase();
  let cursor = 0, html = '', matches = 0;
  while (matches < 200) {
    const index = lower.indexOf(lowerNeedle, cursor);
    if (index < 0) break;
    html += esc(text.slice(cursor, index));
    html += `<mark class="compare-search-hit">${esc(text.slice(index, index + needle.length))}</mark>`;
    cursor = index + needle.length;
    matches++;
  }
  html += esc(text.slice(cursor));
  return html || ' ';
}

function renderComparisonRows() {
  const diff = state.compareRendered?.diff;
  if (!diff) return;
  const renderSide = (pane, side) => {
    const numberField = side === 'left' ? 'leftNumber' : 'rightNumber';
    const gutter = [];
    let lastTone, numbers;
    const lines = diff.rows.map(row => {
      const value = row[side];
      const kind = value === null ? 'filler-line' : row.same ? 'same-line' : side === 'right' ? 'diff-line remote-line' : 'diff-line';
      const tone = row.same || value === null ? '' : side;
      if (tone !== lastTone) { numbers = []; gutter.push({ tone, numbers }); lastTone = tone; }
      numbers.push(row[numberField] ?? ' ');
      return `<span class="${kind}">${value === null ? '' : esc(value.replace(/\r$/, ''))}</span>`;
    }).join('');
    // One sticky gutter per pane avoids creating a sticky layer for every line.
    const lineNumbers = gutter.map(run => `<span class="${run.tone}">${run.numbers.join('\n')}</span>`).join('');
    pane.innerHTML = `<span class="compare-lines"><span class="compare-gutter" aria-hidden="true">${lineNumbers}</span><span class="compare-line-body">${lines}</span></span>`;
  };
  renderSide(refs.localCompare, 'left');
  renderSide(refs.remoteCompare, 'right');
  updateCompareDiffNavigation();
  updateCompareSearchResults();
}

function comparePaneRow(pane, index) {
  return pane.firstElementChild?.lastElementChild?.children[index];
}

function updateCompareSearchResults() {
  const diff = state.compareRendered?.diff;
  if (!diff) return;
  const query = refs.compareSearch.value.trim();
  const needle = query.toLocaleLowerCase();
  if (!needle && !state.compareSearchRows.length) { updateCompareSearchNavigation(); return; }
  const previous = new Set(state.compareSearchRows);
  const matches = [];
  const panes = [['left', refs.localCompare], ['right', refs.remoteCompare]];
  diff.rows.forEach((row, index) => {
    let matched = false;
    for (const [side, pane] of panes) {
      const value = row[side];
      const hit = value != null && needle && value.toLocaleLowerCase().includes(needle);
      if (!hit && !previous.has(index)) continue;
      const line = comparePaneRow(pane, index);
      line.classList.remove('active-compare-search');
      if (value === null) continue;
      if (hit) {
        line.innerHTML = compareHighlightedText(value.replace(/\r$/, ''), query);
        matched = true;
      } else if (line.childElementCount) line.textContent = value.replace(/\r$/, '');
    }
    if (matched) matches.push(index);
  });
  state.compareSearchRows = matches;
  state.compareSearchActive = -1;
  updateCompareSearchNavigation();
}

function showComparisonPreviewUnavailable(note, snapshot) {
  resetCompareDiffNavigation('Text preview unavailable · download both versions');
  if (snapshot) captureFileComparisonDownload(snapshot);
  if (refs.compareSearch) refs.compareSearch.disabled = true;
  refs.localCompare.classList?.add('compare-preview-note');
  refs.remoteCompare.classList?.add('compare-preview-note');
  const describe = (exists, size) => exists === false ? 'Absent on this side.'
    : Number.isFinite(size) ? `${(size / 1024 / 1024).toFixed(2)} MiB · complete file available for download.` : 'Complete version available for download.';
  refs.localCompare.textContent = `${describe(snapshot?.local_exists, snapshot?.local_size)}\n\n${note}\n\nUse Download both versions in the comparison toolbar. No content is truncated or treated as identical.`;
  refs.remoteCompare.textContent = `${describe(snapshot?.remote_exists, snapshot?.remote_size)}\n\n${note}`;
}

function renderComparisonContents(localText, remoteText, snapshot = null) {
  if (snapshot?.preview_note) { showComparisonPreviewUnavailable(snapshot.preview_note, snapshot); return; }
  if (snapshot && [localText, remoteText].some(text => {
    let pos = -1;
    for (let count = 0; count < 12000; count++) {
      pos = (text ?? '').indexOf('\n', pos + 1);
      if (pos === -1) return false;
    }
    return true;
  })) {
    showComparisonPreviewUnavailable('More than 12,000 lines. Download the complete versions to compare externally.', snapshot);
    return;
  }
  if (snapshot) captureFileComparisonDownload(snapshot);
  const diffEngine = window.LocalDriveDiff || globalThis.LocalDriveDiff;
  const diff = diffEngine?.buildLineDiff
    ? diffEngine.buildLineDiff(localText, remoteText, undefined, 'exact')
    : fallbackComparisonDiff(localText, remoteText);
  // Bound the DOM too: the byte limit alone does not protect against many
  // short lines. Keep the complete download pair, never a truncated diff.
  if (snapshot && diff.rows.length > 12000) {
    showComparisonPreviewUnavailable('More than 12,000 aligned lines. Download both complete versions to compare externally.', snapshot);
    return;
  }
  if (snapshot?.local_encoding || snapshot?.remote_encoding) showComparisonEncodings(snapshot);
  const encodingChanged = !!(snapshot?.local_encoding && snapshot.remote_encoding && snapshot.local_encoding !== snapshot.remote_encoding);
  state.compareRendered = { localText, remoteText, diff, encodingChanged };
  state.compareDiffRows = diff.rows.map((row, index) => row.same ? null : index).filter(index => index !== null);
  state.compareDiffBlocks = comparisonBlocks(diff.rows);
  state.compareDiffActive = -1;
  state.compareSearchActive = -1;
  renderComparisonRows();
}

function updateCompareDiffNavigation() {
  const total = state.compareDiffBlocks.length;
  refs.previousCompareDifference.disabled = refs.nextCompareDifference.disabled = total === 0;
  refs.compareDiffStatus.textContent = total
    ? state.compareDiffActive >= 0
      ? `Changed block ${state.compareDiffActive + 1} of ${total}`
      : `${total} changed block${total === 1 ? '' : 's'} · ${state.compareDiffRows.length} aligned line${state.compareDiffRows.length === 1 ? '' : 's'}`
    : state.compareRendered?.encodingChanged ? 'Same text · different encodings' : 'No differences in this file.';
}

function goToCompareDifference(direction = 1) {
  const total = state.compareDiffBlocks.length;
  if (!total) return;
  const previous = state.compareDiffBlocks[state.compareDiffActive];
  state.compareDiffActive = state.compareDiffActive < 0
    ? (direction < 0 ? total - 1 : 0)
    : (state.compareDiffActive + direction + total) % total;
  updateCompareDiffNavigation();
  const active = state.compareDiffBlocks[state.compareDiffActive];
  for (const pane of [refs.localCompare, refs.remoteCompare]) {
    if (previous) for (let i = previous.start; i <= previous.end; i++) comparePaneRow(pane, i).classList.remove('active-compare-difference');
    for (let i = active.start; i <= active.end; i++) comparePaneRow(pane, i).classList.add('active-compare-difference');
  }
  comparePaneRow(refs.localCompare, active.start).scrollIntoView({ block: 'center', inline: 'nearest' });
}

function updateCompareSearchNavigation() {
  const total = state.compareSearchRows.length;
  if (refs.previousCompareSearch) refs.previousCompareSearch.disabled = total === 0;
  if (refs.nextCompareSearch) refs.nextCompareSearch.disabled = total === 0;
  if (refs.compareSearchStatus) refs.compareSearchStatus.textContent = refs.compareSearch?.value.trim()
    ? total ? state.compareSearchActive >= 0 ? `${state.compareSearchActive + 1}/${total}` : `${total}` : '0'
    : '';
}

function goToCompareSearch(direction = 1) {
  const total = state.compareSearchRows.length;
  if (!total) return;
  const previous = state.compareSearchRows[state.compareSearchActive];
  state.compareSearchActive = state.compareSearchActive < 0
    ? (direction < 0 ? total - 1 : 0)
    : (state.compareSearchActive + direction + total) % total;
  updateCompareSearchNavigation();
  const rowIndex = state.compareSearchRows[state.compareSearchActive];
  let target;
  for (const pane of [refs.localCompare, refs.remoteCompare]) {
    comparePaneRow(pane, previous)?.classList.remove('active-compare-search');
    const line = comparePaneRow(pane, rowIndex);
    line.classList.add('active-compare-search');
    target ??= line.querySelector('mark');
  }
  target?.scrollIntoView({ block: 'center', inline: 'nearest' });
}

function fallbackComparisonDiff(localText, remoteText) {
  const localLines = String(localText ?? '').split('\n');
  const remoteLines = String(remoteText ?? '').split('\n');
  const count = Math.max(localLines.length, remoteLines.length);
  let leftNumber = 0, rightNumber = 0;
  return {
    rows: Array.from({ length: count }, (_, index) => {
      const left = index < localLines.length ? localLines[index] : null;
      const right = index < remoteLines.length ? remoteLines[index] : null;
      const leftKey = left === null ? null : String(left).replace(/\r$/, '');
      const rightKey = right === null ? null : String(right).replace(/\r$/, '');
      if (left !== null) leftNumber++;
      if (right !== null) rightNumber++;
      return {
        left, right,
        leftNumber: left === null ? null : leftNumber,
        rightNumber: right === null ? null : rightNumber,
        same: left !== null && right !== null && leftKey === rightKey,
      };
    }),
  };
}

function formatSize(bytes) {
  if (!bytes) return '—'; if (bytes < 1024) return `${bytes} B`; if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`; return `${(bytes / 1048576).toFixed(1)} MB`;
}

function formatModified(seconds) {
  return (seconds && GitActivity.displayDate(seconds, true)) || '—';
}

// Use the same icon for a path in Explorer, Git Compare and Folder Compare.
function iconFor(entry) {
  const kind = ['folder', 'submodule', 'up', 'symlink'].includes(entry.kind)
    ? entry.kind : entry.kind?.startsWith('deleted') ? 'deleted' : 'file';
  return `<svg class="ui-icon item-icon ${kind}" viewBox="0 0 20 20" aria-hidden="true"><use href="#gdd-${kind}"/></svg>`;
}

// Only ever a real answer when the backend actually checked this submodule's
// own repository (submodule_checked) — a clean, fully-synced submodule
// deliberately skips that check to stay fast on a folder with many
// submodules, so it must fall back to the generic hint, not guess "detached"
// or a branch name it never verified.
function submoduleHeadHint(entry) {
  if (entry.submodule_initialized === false) return entry.status_known === false ? 'Submodule' : 'Submodule · no checkout';
  if (!entry.submodule_checked) return 'Submodule';
  return entry.submodule_current_branch ? `Submodule · ${entry.submodule_current_branch}` : 'Submodule · detached HEAD';
}

function untrackedItemLabel(entry) {
  if (!entry || entry.tracked) return '';
  if (entry.kind === 'folder') return 'New folder';
  if (entry.kind === 'symlink') return 'New symlink';
  if (entry.kind === 'submodule') return 'New submodule';
  return 'New file';
}

function entryKindHint(entry) {
  if (entry.status_known === false) return entry.kind === 'submodule' ? 'Submodule' : entry.kind;
  if (entry.kind === 'submodule') return submoduleHeadHint(entry);
  if (entry.kind === 'deleted-submodule') return 'Deleted Git submodule';
  if (entry.kind === 'deleted-folder') return 'Deleted tracked folder';
  if (entry.kind === 'deleted') return 'Deleted tracked file';
  return untrackedItemLabel(entry) || entry.kind;
}

function gitState(entry, preview) {
  if (preview) {
    const symbol = preview.checked ? '·' : ['•','M'].includes(preview.status) ? 'M' : preview.status === '??' ? '?' : preview.status;
    const label = preview.checked ? 'No change reported by the parent so far'
      : entry.kind === 'submodule' ? 'Submodule change detected' : 'Local change detected';
    const title = `${label}${preview.staged ? ' · Staged' : ''}. Preview only. Full Git verification is still running.`;
    return `<span class="git-state" data-preview="${esc(preview.status || 'checked')}" title="${esc(title)}"><b class="git-code-badge ${preview.checked ? 'loading' : preview.status === 'U' ? 'conflict' : 'changed'}" aria-label="${esc(title)}">${esc(symbol)}</b>${preview.staged ? '<b class="git-stage-label">Stg</b>' : ''}</span>`;
  }
  const statusStates = {
    M: { code: 'M', label: 'Modified', tone: 'changed', detail: 'Uncommitted changes in this file.' },
    A: { code: 'A', label: 'Added', tone: 'changed', detail: 'Added to Git for the next commit.' },
    D: { code: 'D', label: 'Deleted', tone: 'changed', detail: 'Tracked item deleted locally.' },
    R: { code: 'R', label: 'Renamed', tone: 'changed', detail: 'Tracked item renamed locally.' },
    U: { code: 'conflict', label: 'Conflict', tone: 'conflict', detail: 'Resolve the conflicting changes before committing.' },
    '??': { code: '?', label: 'Untracked', tone: 'untracked', detail: 'Not tracked by Git yet.' },
    '•': { code: 'local', label: 'Local changes', tone: 'changed', detail: 'Uncommitted changes in this folder.' },
  };
  const states = [];
  const addState = (code, label, tone = '', detail = label) => {
    if (!states.some(state => state.code === code && state.label === label)) states.push({ code, label, tone, detail });
  };
  // Fast directory listings contain placeholder status. Never present these
  // as untracked or clean before Git has actually checked the entry.
  if (entry.status_known === false) addState('loading', 'Loading…', 'loading', 'Git status has not been checked yet.');
  else if (!entry.tracked) addState('?', untrackedItemLabel(entry) || 'Untracked', 'untracked', 'Not tracked by Git yet.');
  else if (entry.kind === 'submodule') {
    const stateView = SubmoduleStateModel.presentation(entry.submodule_state || 'not_initialized');
    if (stateView.actionable) addState(entry.submodule_state || 'not_initialized', stateView.row, stateView.tone, stateView.detail);
    else if (entry.status) {
      const state = statusStates[entry.status] || { code: entry.status, label: entry.status, tone: 'changed' };
      addState(state.code, state.label, state.tone, entry.status === '•' ? 'Uncommitted changes in this submodule.' : state.detail);
    }
  } else if (entry.status) {
    const state = entry.kind === 'folder' && entry.status === 'M' ? statusStates['•']
      : entry.status === '??' ? { ...statusStates['??'], label: untrackedItemLabel(entry) || 'Untracked' }
      : statusStates[entry.status] || { code: entry.status, label: entry.status, tone: 'changed' };
    addState(state.code, state.label, state.tone, state.detail);
  }
  // Publishing, saved stashes and staging are independent of the change type.
  if (entry.kind !== 'submodule' && entry.unpushed) addState('unpushed', entry.kind === 'folder' ? 'Unpushed commits' : 'Unpushed', 'unpushed', 'Changes recorded in local commits have not reached the branch’s upstream.');
  const saved = entry.stash_hint;
  if (entry.stashed) addState('stash', 'Stash saved', 'stashed', saved
    ? `Saved in stash@{${saved.index}} · ${saved.branch}${saved.timestamp ? ' · ' + GitActivity.displayDate(saved.timestamp) : ''}. Open Stashes to compare with local files.`
    : 'A saved stash includes this item. Open Stashes in its repository.');
  if (!states.length) addState('tracked', 'Tracked', '', 'Tracked by Git.');

  const file = ['file', 'symlink', 'deleted'].includes(entry.kind);
  const staged = file && entry.status_known !== false && entry.staged === true;
  const stageHint = 'Changes are staged for commit. Further edits may also remain unstaged.';
  const stateHint = item => item.detail === item.label ? item.label : `${item.label}: ${item.detail}`;
  const title = states.map(stateHint).join(' · ') + (staged ? ` · ${stageHint}` : '');
  const tone = states.find(state => state.tone)?.tone || '';
  // Keep the full label and guidance on each badge, including the independent
  // staging, publication and stash indicators. Leave recovery warnings explicit.
  const shortcuts = {
    M: 'M', A: 'A', D: 'D', R: 'R', '?': '?', local: 'M', changes_inside: 'M',
    tracked: '•', loading: '…', unpushed: '↑', local_commit_push_needed: '↑',
    project_commit_push_needed: '↑ Parent', sync_needed: 'Sync', detached_choose_branch: 'Detached',
    on_origin_stage_project: 'Ref', on_origin_commit_project: 'Ref · Stg',
  };
  const primaryState = states.find(item => !['stash', 'unpushed'].includes(item.code)) || states[0];
  const extraStates = states.filter(item => item !== primaryState);
  const badgeFor = item => {
    const fileChange = file && ['M', 'A', 'D', 'R', '?'].includes(item.code);
    const symbol = item.code === 'stash'
      ? '<svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true"><use href="#gdd-archive"/></svg>'
      : esc(shortcuts[item.code] || item.label);
    return `<b class="git-code-badge ${fileChange ? 'primary-change ' : ''}${esc(item.tone)}" data-status="${esc(item.code)}" aria-label="${esc(item.label)}" title="${esc(stateHint(item))}">${symbol}</b>`;
  };
  const primary = badgeFor(primaryState);
  const content = primary + (staged ? `<b class="git-stage-label" aria-label="Staged" title="${stageHint}">Stg</b>` : '')
    + (extraStates.length ? `<span class="git-badge-tray">${extraStates.map(badgeFor).join('')}</span>` : '');
  return `<span class="git-state ${esc(tone)} ${states.length > 1 || staged ? 'combined' : ''}" title="${esc(title)}">${content}</span>`;
}

function entryHasKnownChanges(entry) {
  return entry.status_known !== false && !!(entry.status || !entry.tracked);
}

function entryGitSummary(entry) {
  if (!entry) return 'Unknown';
  if (entry.details_loading) return entry.details_error ? 'Unavailable' : 'Checking…';
  if (entry.status_known === false) return 'Loading Git status…';
  if (!entry.tracked) return `${untrackedItemLabel(entry)} — not tracked yet`;
  if (entry.kind === 'submodule') {
    if (entry.submodule_initialized === false) return SubmoduleStateModel.presentation(entry.submodule_state || 'not_initialized').short;
    const stateView = SubmoduleStateModel.presentation(entry.submodule_state);
    if (stateView?.actionable) return stateView.short;
  }
  if (entry.status === '??') return untrackedItemLabel(entry) || 'New file';
  if (entry.status === 'A') return entry.staged === true ? 'Added · Staged' : 'Added';
  if (entry.status === 'M') return entry.kind === 'folder' ? 'Local changes' : entry.staged === true ? 'Modified · Staged' : 'Modified';
  if (entry.status === 'D') return entry.staged === true ? 'Deleted · Staged' : 'Deleted';
  if (entry.status === 'R') return entry.staged === true ? 'Renamed · Staged' : 'Renamed';
  if (entry.status === 'U') return 'Conflict';
  if (entry.status === '•') return 'Local changes';
  if (entry.status) return entry.status;
  if (entry.unpushed) return entry.kind === 'folder' ? 'Unpushed commits' : 'Unpushed';
  return entry.status_known === true ? 'Tracked, clean' : 'Tracked';
}

function renderBreadcrumbs() {
  const parts = state.currentPath ? state.currentPath.split('/') : [];
  let accumulated = '';
  refs.breadcrumbs.innerHTML = `<button class="crumb root" data-path=""><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true"><use href="#gdd-folder"/></svg> ${esc(state.repository?.name || 'Repository')}</button>` + parts.map(part => {
    accumulated = accumulated ? `${accumulated}/${part}` : part;
    return `<span class="crumb-separator">›</span><button class="crumb" data-path="${esc(accumulated)}">${esc(part)}</button>`;
  }).join('');
  refs.breadcrumbs.querySelectorAll('[data-path]').forEach(crumb => crumb.addEventListener('click', () => openDirectory(crumb.dataset.path)));
}

// A folder with many thousands of entries used to build one real DOM node
// per entry unconditionally — fine up to a few hundred, but a genuinely
// enormous single folder (an unusual layout, but real ones exist: a flat
// asset dump, a generated-output directory) made this innerHTML assignment
// itself the dominant cost, freezing the window for it. True scroll
// virtualization (recycling a small pool of DOM rows as the user scrolls)
// would need a reliable fixed row height to do the scroll-offset math
// against, but .file-row is only min-height in CSS — close enough visually,
// not something worth trusting pixel-for-pixel. This caps how many rows
// this function ever hands to the DOM in one shot instead, the same
// explicit-continuation shape already used for a huge commit graph
// (GRAPH_COMMIT_WINDOW/"Load older", above) rather than an automatic
// infinite scroll: nothing here is silently hidden, it just isn't built
// into the DOM until asked for. Ordinary folders (the overwhelming common
// case) never come close to this and never notice it exists.
const EXPLORER_DOM_ROW_CAP = 500;

let explorerRenderState = { path: null, query: null, entries: null, showAll: false, pendingShowAll: false };
let lastExplorerClick = { path: null, time: 0 };
const EXPLORER_DOUBLE_CLICK_MS = 800;
// Show the summary immediately. Only debounce the more expensive details read.
const EXPLORER_DETAILS_DELAY_MS = 250;
function renderExplorer(pageStart) {
  if (!state.repository) return;
  syncNavigationRefreshNotice();
  renderBreadcrumbs();
  const query = refs.search.value.trim().toLowerCase();
  const samePlace = explorerRenderState.path === state.currentPath && explorerRenderState.query === query;
  // If nothing but the selection changed (a plain click, no folder reload,
  // no new search, and no "Show all" click either) — update just the
  // "selected" class in place instead of rebuilding every row's DOM node.
  // Rebuilding on every click replaces the very button the user just
  // clicked — on Windows/WebView2 that resets the browser's double-click
  // sequence (it requires both clicks to land on the same element), so a
  // folder needed two double-clicks to open. macOS's WebKit is more
  // lenient about this, which is why it only showed up there.
  if (pageStart === undefined && samePlace && explorerRenderState.entries === state.entries && !explorerRenderState.pendingShowAll) {
    refs.fileList.querySelectorAll('[data-entry]').forEach(row => row.classList.toggle('selected', state.selectedEntry?.relative_path === row.dataset.entry));
    return;
  }
  // A background refresh of the very same folder/search (a status scan
  // landing, a git operation completing) must not silently re-collapse an
  // already-expanded huge folder back under the cap; leaving this folder
  // (or starting a new search in it) is the only thing that should.
  const showAll = samePlace && (explorerRenderState.showAll || explorerRenderState.pendingShowAll);
  const requestedStart = samePlace ? (pageStart ?? explorerRenderState.offset ?? 0) : 0;
  const buildStarted = performance.now();
  const allEntries = state.entries.filter(entry => !query || entry.name.toLowerCase().includes(query));
  const capped = !showAll && allEntries.length > EXPLORER_DOM_ROW_CAP;
  const offset = capped ? Math.min(requestedStart, Math.floor((allEntries.length - 1) / EXPLORER_DOM_ROW_CAP) * EXPLORER_DOM_ROW_CAP) : 0;
  explorerRenderState = { path: state.currentPath, query, entries: state.entries, showAll, offset, pendingShowAll: false };
  const entries = capped ? allEntries.slice(offset, offset + EXPLORER_DOM_ROW_CAP) : allEntries;
  if (state.statusWatch || state.statusReady === false) explorerRenderState.visibleEntries = new Map(entries.map(entry => [entry.relative_path, entry]));
  const upRow = state.currentPath ? `<button class="file-row file-grid up-row" data-go-up="1">
    <span class="file-main">${iconFor({kind:'up'})}<span class="entry-copy"><span class="entry-name">..</span><span class="entry-hint">Parent folder</span></span></span>
    <span></span><span></span><span></span>
  </button>` : '';
  const rowsHtml = entries.map(entry => `<button class="file-row file-grid ${entryHasKnownChanges(entry) ? 'has-change' : ''} ${entryHasPersonalNote(entry) ? 'has-personal-note' : ''} ${state.selectedEntry?.relative_path === entry.relative_path ? 'selected' : ''}" data-entry="${esc(entry.relative_path)}">
    <span class="file-main">${iconFor(entry)}<span class="entry-copy"><span class="entry-name" title="${esc(entry.name)}">${esc(entry.name)}${entryHasPersonalNote(entry) ? '<b class="personal-note-dot" title="Personal note">✎</b>' : ''}</span><span class="${['file', 'folder'].includes(entry.kind) && (entry.tracked || entry.status_known === false) ? 'sr-only ' : ''}entry-hint">${esc(entryKindHint(entry))}</span></span>${['folder','submodule'].includes(entry.kind) ? '<span class="folder-arrow">›</span>' : ''}</span>
    ${gitState(entry, state.statusWatch?.current()?.hint(entry))}<span class="file-size">${entry.kind === 'file' ? formatSize(entry.size) : '—'}</span><span class="file-modified">${formatModified(entry.modified)}</span>
  </button>`).join('') || (state.currentPath ? '' : '<div class="empty-change">This folder is empty</div>');
  const showAllStub = capped ? `<div class="history-truncated-stub"><span>Showing ${offset ? (offset + 1) + '–' : ''}${offset + entries.length} of ${allEntries.length} items</span><button id="explorerShowAll">Show all ${allEntries.length}</button></div>` : '';
  jsPerfLog(`renderExplorer build HTML (${state.currentPath || '/'}, ${entries.length}${capped ? `/${allEntries.length}` : ''} rows)`, performance.now() - buildStarted);
  // Isolated from the string-building above and attachFileListDelegation
  // below, so a slow render can be attributed to whichever of the three it
  // actually is instead of one lump "renderExplorer" number (the caller,
  // fetchAndRenderDirectory, separately times the backend/IPC round trip
  // this runs after — see its own jsPerfLog calls).
  const domStarted = performance.now();
  refs.fileList.innerHTML = upRow + rowsHtml + showAllStub;
  jsPerfLog(`renderExplorer DOM write (${state.currentPath || '/'}, ${entries.length} nodes)`, performance.now() - domStarted);
  // Single delegated listener on the container instead of one click +
  // one contextmenu listener per row: attaching thousands of individual
  // listeners (one pair per entry) was itself a real, measurable cost on
  // folders with many items — this makes listener setup O(1) per render
  // instead of O(entries), same behavior either way since we only ever
  // care which row the event happened inside.
  attachFileListDelegation();
  if (capped) { $('#explorerShowAll')?.addEventListener('click', () => { explorerRenderState.pendingShowAll = true; renderExplorer(); }); }
}

// A Stage/Unstage changes only the status rows already being shown. Rebuilding
// the branch sidebar, graph state, stash UI and PR panels through global
// render() took another 2–3 seconds in the Windows log even though none of
// those can change here. Keep the Explorer's one relevant header count and
// listing live, without touching unrelated views.
function renderExplorerAfterStatusRefresh() {
  if (refs.graphSubtitle) refs.graphSubtitle.textContent = `${state.entries.length} items in ${state.currentPath || state.repository.name}`;
  if (refs.locationPath) refs.locationPath.textContent = `/${state.currentPath}${state.repositoryOrigin?.parentName ? ` · submodule of ${state.repositoryOrigin.parentName}` : ''}`;
  if (refs.goUp) refs.goUp.disabled = !state.currentPath;
  updateFolderChangeCount();
  renderExplorer();
  renderCommitScope();
}

function jumpToExplorerInitial(event) {
  if (state.view !== 'explorer' || !state.repository || event.defaultPrevented || event.isComposing ||
      event.ctrlKey || event.metaKey || event.altKey || !/^\p{L}$/u.test(event.key)) return;
  const target = event.target;
  if (target.isContentEditable || target.closest?.('input, textarea, select, [role="textbox"]')) return;
  // Navigating by toolbar, breadcrumb or recent repository can leave focus on that button.
  if (target !== document.body && target !== document.documentElement &&
      !target.closest?.('#explorerView, #contentHead, #recentReposBar, #locationStrip, #navExplorer, #openRepo')) return;
  if (document.querySelector('dialog[open], #submoduleMenu:not([hidden]), #repoPickerMenu:not([hidden]), .floating-action-menu, .changes-drawer.open')) return;
  const query = refs.search.value.trim().toLowerCase();
  const entries = query ? state.entries.filter(entry => entry.name.toLowerCase().includes(query)) : state.entries;
  const start = state.selectedEntry ? entries.findIndex(entry => entry.relative_path === state.selectedEntry.relative_path) : -1;
  const initial = event.key.toLocaleLowerCase();
  for (let step = 1; step <= entries.length; step++) {
    const index = (start + step) % entries.length;
    const entry = entries[index];
    if (!entry.name.toLocaleLowerCase().startsWith(initial)) continue;
    event.preventDefault();
    const offset = Math.floor(index / EXPLORER_DOM_ROW_CAP) * EXPLORER_DOM_ROW_CAP;
    if (!explorerRenderState.showAll && offset !== explorerRenderState.offset) renderExplorer(offset);
    lastExplorerClick = { path: null, time: 0 };
    selectEntry(entry.relative_path, { deferMs: EXPLORER_DETAILS_DELAY_MS });
    const row = refs.fileList.querySelector('[data-entry="' + CSS.escape(entry.relative_path) + '"]');
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return;
  }
}

document.addEventListener('keydown', jumpToExplorerInitial);
let fileListDelegationAttached = false;
function attachFileListDelegation() {
  if (fileListDelegationAttached) return;
  fileListDelegationAttached = true;
  refs.fileList.addEventListener('click', event => {
    const upRow = event.target.closest('[data-go-up]');
    if (upRow) {
      const now = Date.now();
      const isDoubleClick = lastExplorerClick.path === '..' && now - lastExplorerClick.time < EXPLORER_DOUBLE_CLICK_MS;
      lastExplorerClick = { path: '..', time: now };
      if (isDoubleClick) { lastExplorerClick = { path: null, time: 0 }; openDirectory(state.currentPath.split('/').slice(0, -1).join('/')); }
      return;
    }
    const row = event.target.closest('[data-entry]');
    if (!row) return;
    // Single click selects, double click opens a folder/submodule — the
    // familiar file-explorer convention. The browser's native `dblclick`
    // event requires both clicks to land on the very same DOM element within
    // its own timing window; since a click here re-renders (replacing rows
    // in the general case, and always doing real async work), Chromium/
    // WebView2 was unreliable about recognizing the second click as part of
    // the same double-click on Windows — macOS's WebKit is more lenient.
    // Detecting the double-click ourselves — by comparing the clicked path
    // and a timestamp, not the DOM node — sidesteps that entirely.
    const now = Date.now();
    const isDoubleClick = lastExplorerClick.path === row.dataset.entry && now - lastExplorerClick.time < EXPLORER_DOUBLE_CLICK_MS;
    lastExplorerClick = { path: row.dataset.entry, time: now };
    const entry = state.entries.find(item => item.relative_path === row.dataset.entry);
    if (isDoubleClick && entry && ['folder', 'submodule'].includes(entry.kind)) {
      lastExplorerClick = { path: null, time: 0 };
      const detailsPending = pendingEntryDetailsTimeout !== null;
      if (detailsPending) { clearTimeout(pendingEntryDetailsTimeout); pendingEntryDetailsTimeout = null; }
      // A disconnected folder has no Git status of its own. Use the same
      // read-only inspection as right-click, without a failed child refresh.
      if (entry.kind === 'submodule' && entry.submodule_initialized === false) {
        if (detailsPending || state.selectedEntry !== entry) selectEntry(entry.relative_path);
        openSubmoduleMenu(entry, event.clientX, event.clientY);
      } else openDirectory(entry.relative_path);
      return;
    }
    selectEntry(row.dataset.entry, { deferMs: entry && ['folder', 'submodule'].includes(entry.kind) ? EXPLORER_DETAILS_DELAY_MS : 0 });
  });
  refs.fileList.addEventListener('contextmenu', event => {
    const row = event.target.closest('[data-entry]');
    if (!row) return;
    const entry = state.entries.find(item => item.relative_path === row.dataset.entry);
    if (['folder', 'file', 'deleted'].includes(entry?.kind)) {
      event.preventDefault(); event.stopPropagation();
      openFolderComparisonHistory(entry).catch(handleError);
      return;
    }
    if (entry?.kind !== 'submodule') return;
    event.preventDefault(); selectEntry(entry.relative_path); openSubmoduleMenu(entry, event.clientX, event.clientY);
  });
}

// Bumped on every call and captured per-call below — if the user opens folder
// A then quickly folder B before A's backend call returns, A's result would
// otherwise arrive *after* B's and overwrite the (correct, already-showing)
// folder B listing with stale folder A data. Whichever call's result comes
// back is only applied if no newer navigation has started since.
// Fire-and-forget: writes into the same perf log the backend uses (see
// frontend_perf_log's doc comment in repository.rs). Never awaited and never
// throws into the caller — a logging failure (or running in browser-preview
// mode with no `invoke`) must never affect the actual operation being timed.
function jsPerfLog(label, elapsedMs) { if (invoke) invoke('frontend_perf_log', { label, elapsedMs }).catch(() => {}); }

// Measures gaps between Explorer requests, not OS focus or user inactivity.
// Uses wall time across sleep; it never starts a refresh or changes cache age.
let previousNavigationAt = null;
function navigationTraceFields() {
  const now = Date.now();
  const gap = previousNavigationAt === null ? null : Math.max(0, now - previousNavigationAt);
  previousNavigationAt = now;
  return `at=${new Date(now).toISOString()} since_previous_navigation_ms=${gap ?? 'none'} after_navigation_gap=${gap !== null && gap >= 300000}`;
}

// A full repository path can reveal more than a perf log needs to (usernames
// in home directory paths, internal project folder structure) — logs that
// need to identify *which* repository, not spell out exactly where it lives
// on disk, use just the last path segment (the folder/repo name) instead.
function anonymizeForLog(path) { if (!path) return '(none)'; return path.split(/[\\/]/).filter(Boolean).pop() || '(root)'; }

// The same staleness-guard idiom already used for Explorer folder loads
// (explorerRequestSeq below), generalized for every other async UI load
// whose result can outlive the context it was requested for. Call the
// returned begin() synchronously, before the first await — it captures a
// generation number *and* a snapshot of the identity fields a stale
// response must never be applied across (repository, submodule, folder,
// branch); call the function IT returns (stillCurrent()) after every await,
// before touching state or the DOM. Each caller keeps its own instance (a
// module-level `const xGuard = createRequestGuard();`) so one loader's
// requests never interfere with another's, and a *newer* call through the
// same instance invalidates an older one even if the identity fields
// happen to still match (for example, a duplicate click before the previous
// request returned).
function createRequestGuard() {
  let generation = 0;
  function snapshot() {
    const graphRepo = state.submoduleGraph ? state.submoduleGraph.repository : state.repository;
    return {
      repository: state.repository?.path || null,
      submodule: state.submoduleGraph?.repository?.path || null,
      folder: state.view === 'commander' ? state.commanderPath : state.currentPath,
      branch: graphRepo?.current_branch || null,
    };
  }
  return function begin() {
    const mine = ++generation;
    const context = snapshot();
    return function stillCurrent() {
      if (mine !== generation) return false;
      const now = snapshot();
      return context.repository === now.repository && context.submodule === now.submodule && context.folder === now.folder && context.branch === now.branch;
    };
  };
}

let explorerRequestSeq = 0;
// Purely client-side, no backend call: state.submodule_paths comes from
// load_repository/open_repository_fast's own index read, so this costs
// nothing beyond an array scan — every ordinary (non-submodule) folder click
// resolves to null here without ever reaching the backend for the question.
function normalizeRepositoryRelativePath(path = '') {
  return String(path || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}
function parentPathOf(relativePath = '') {
  return normalizeRepositoryRelativePath(relativePath).split('/').slice(0, -1).join('/');
}
function submoduleNameFromPath(path = '') {
  const parts = normalizeRepositoryRelativePath(path).split('/').filter(Boolean);
  return parts.at(-1) || 'Submodule';
}
function knownSubmodulePaths({ longestFirst = true } = {}) {
  const paths = new Set((state.submodule_paths || []).map(normalizeRepositoryRelativePath).filter(Boolean));
  (state.entries || []).forEach(entry => { if (entry.kind === 'submodule') paths.add(normalizeRepositoryRelativePath(entry.relative_path)); });
  const sorted = [...paths].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  return longestFirst ? sorted.sort((a, b) => b.length - a.length || a.localeCompare(b, undefined, { sensitivity: 'base' })) : sorted;
}
function submoduleBoundaryFor(path) {
  const normalizedPath = normalizeRepositoryRelativePath(path);
  return knownSubmodulePaths().find(sub => normalizedPath === sub || normalizedPath.startsWith(`${sub}/`)) || null;
}
function innerPathForSubmodule(submodulePath, path) {
  const sub = normalizeRepositoryRelativePath(submodulePath);
  const normalizedPath = normalizeRepositoryRelativePath(path);
  if (!sub || normalizedPath === sub || !normalizedPath.startsWith(`${sub}/`)) return '';
  return normalizedPath.slice(sub.length + 1);
}
function submoduleEntryForPath(path) {
  const submodulePath = normalizeRepositoryRelativePath(path);
  const existing = state.selectedEntry?.kind === 'submodule' && normalizeRepositoryRelativePath(state.selectedEntry.relative_path) === submodulePath
    ? state.selectedEntry
    : (state.entries || []).find(entry => entry.kind === 'submodule' && normalizeRepositoryRelativePath(entry.relative_path) === submodulePath);
  return existing || { kind: 'submodule', name: submoduleNameFromPath(submodulePath), relative_path: submodulePath };
}
function submoduleCompareCandidates() {
  return knownSubmodulePaths({ longestFirst: false }).map(path => ({ path, name: submoduleNameFromPath(path), label: `${submoduleNameFromPath(path)} · ${path}` }));
}
function currentSubmoduleCompareContext() {
  if (state.submoduleGraph?.relativePath) {
    return { entry: { kind: 'submodule', name: state.submoduleGraph.name || submoduleNameFromPath(state.submoduleGraph.relativePath), relative_path: state.submoduleGraph.relativePath }, innerPath: '' };
  }
  const selected = state.selectedEntry;
  const selectedPath = normalizeRepositoryRelativePath(selected?.relative_path || '');
  let submodulePath = selected?.kind === 'submodule' ? selectedPath : '';
  const folderPath = selected?.kind === 'file' ? parentPathOf(selectedPath) : selectedPath;
  if (!submodulePath && folderPath) submodulePath = submoduleBoundaryFor(folderPath);
  if (!submodulePath) submodulePath = submoduleBoundaryFor(state.currentPath);
  if (!submodulePath) return null;
  const openPath = folderPath && (folderPath === submodulePath || folderPath.startsWith(`${submodulePath}/`)) ? folderPath : state.currentPath;
  return { entry: submoduleEntryForPath(submodulePath), innerPath: innerPathForSubmodule(submodulePath, openPath) };
}

let navigationFeedbackTimer = null;
const navigationRefresh = window.GitDrillDownNavigationRefresh.create({
  invoke: (command, args) => invoke(command, args),
  current: target => state.repository?.path === target.owner && repoOpenGeneration === target.generation &&
    state.repository.head_oid === target.rootHead && state.repository.current_branch === target.rootBranch,
  changed: syncNavigationRefreshNotice,
  preview: (target, valid) => startStatusPreview(target.owner, target.generation, valid),
  refreshed: (target, changes) => {
    // Only expire listings belonging to the scanned repository. Keep the
    // currently displayed frame until its replacement is ready.
    for (const path of directoryCache.keys()) {
      if (!target.submodulePath || path === target.submodulePath || path.startsWith(`${target.submodulePath}/`)) directoryCache.delete(path);
    }
    if (!target.submodulePath) {
      state.changes = changes;
      updateChangeBadge();
      if (refs.changesDrawer.classList.contains('open')) renderChanges();
    }
  },
  log: (phase, target, elapsedMs) => jsPerfLog(`navigation_refresh: phase=${phase} repository=${anonymizeForLog(target.repositoryPath)} nonblocking=true`, elapsedMs),
});

function syncNavigationRefreshNotice() {
  if (navigationFeedbackTimer !== null) { clearTimeout(navigationFeedbackTimer); navigationFeedbackTimer = null; }
  const jobs = navigationRefresh.states();
  state.navigationStatusPending = jobs.length > 0;
  const notice = $('#navigationRefreshNotice');
  if (!notice) return;
  const error = jobs.find(job => job.phase === 'error');
  const ownUpdate = navigationRefresh.isUpdating(state.repository?.path);
  const updating = jobs.filter(job => job.phase === 'refreshing');
  const elapsed = updating.length ? Math.max(0, Math.floor((Date.now() - Math.min(...updating.map(job => job.refreshStartedAt))) / 1000)) : 0;
  const feedbackDelay = updating.length ? Math.max(0, 350 - (Date.now() - Math.min(...updating.map(job => job.refreshStartedAt)))) : 0;
  notice.hidden = !error && !ownUpdate && (!updating.length || feedbackDelay > 0);
  notice.classList.toggle('refresh-failed', !!error);
  notice.title = error
    ? `Git status not verified (${anonymizeForLog(error.target.repositoryPath)}). Previous data remain visible. ${error.error}`
    : ownUpdate ? 'Repository update in progress. Existing data remain available; status will be verified after the operation finishes.'
    : `Checking local Git status · ${elapsed} s. Previously displayed status is not yet verified; Git changes are unavailable until this finishes.`;
  notice.querySelector('span').textContent = error ? `Status not verified${error.target.submodulePath ? ' · ' + error.target.submodulePath.split('/').pop() : ''}` : ownUpdate ? 'Updating repository…' : 'Checking Git status…';
  notice.querySelector('button').hidden = !error;
  const entry = refs.details?.displayedEntry;
  const pending = state.view === 'explorer' && refs.details?.displayedRepositoryPath === state.repository?.path &&
    entry?.relative_path === state.selectedEntry?.relative_path && entry?.details_loading && !entry.details_error;
  const label = refs.details?.querySelector('[data-entry-progress]');
  if (pending && label) label.textContent = entryDetailsProgressText(entry);
  // UI-only clock while a read is pending. No polling, Git commands, cache
  // renewal or extra renders; stop as soon as no current operation needs it.
  if ((!error && updating.length) || pending) navigationFeedbackTimer = setTimeout(syncNavigationRefreshNotice, feedbackDelay || 1000);
}

function entryDetailsProgressText(entry, now = Date.now()) {
  if (navigationRefresh.isUpdating(state.repository?.path)) return 'Repository update in progress · details will refresh afterwards';
  if (entry.details_error) return 'Details could not be verified. Select this item again to retry.';
  const elapsed = Math.max(0, Math.floor((now - (entry.details_wait_started ?? now)) / 1000));
  const phase = entry.details_phase === 'waiting_status' ? 'Waiting for repository status verification'
    : entry.details_phase === 'reading_inspection' ? 'Reading local submodule information; Git status is still being verified'
    : 'Checking current Git details';
  return `${phase} · ${elapsed} s`;
}

function ensureNavigationStatus(path, { entry = false } = {}) {
  if (!invoke || !state.statusReady) return Promise.resolve({ refreshed: false });
  const owner = state.repository.path;
  let submodulePath = submoduleBoundaryFor(path) || '';
  if (entry && normalizeRepositoryRelativePath(path) === submodulePath) submodulePath = '';
  return navigationRefresh.ensure({
    owner, generation: repoOpenGeneration, submodulePath,
    rootHead: state.repository.head_oid, rootBranch: state.repository.current_branch,
    repositoryPath: submodulePath ? `${owner.replace(/[\\/]+$/, '')}/${submodulePath}` : owner,
    expectedHead: !submodulePath && state.repository.head_oid
      ? { head_oid: state.repository.head_oid, branch: state.repository.current_branch || '' } : null,
  });
}

$('#navigationRefreshNotice button').addEventListener('click', () => {
  navigationRefresh.retry();
  openDirectory(state.currentPath, { preserveSelection: true });
});

async function loadNavigableDirectory(path, requestId, options) {
  const repositoryPath = state.repository.path, generation = repoOpenGeneration;
  const current = () => requestId === explorerRequestSeq && state.repository?.path === repositoryPath &&
    generation === repoOpenGeneration && state.view === 'explorer';
  const existing = directoryCache.get(path);
  if (existing) {
    state.entries = existing;
    renderExplorerAfterStatusRefresh();
  }
  // Attach both success/failure handlers immediately: a slow filesystem list
  // must not turn a quick failed verification into an unhandled rejection.
  const verification = ensureNavigationStatus(path).then(result => ({ result }), error => ({ error }));
  if (!existing && !(options.preserveSelection && state.entries.length)) await paintDirectoryFast(path, requestId);
  const { result, error } = await verification;
  if (!current()) return;
  if (error) return; // Keep the navigable snapshot and the explicit Retry notice.
  if (result?.obsolete || result?.deferred) return;
  if (!result?.refreshed && !options.force && directoryCache.has(path)) return;
  await fetchAndRenderDirectory(path, requestId, { ...options, force: true, keepVisible: true, explorerOnly: true });
}

// Preserve the old frame while a read runs. Repaint only the current folder,
// with its current selection/scroll, never the whole repository shell.
async function fetchAndRenderDirectory(path, requestId, options) {
  const repositoryPath = state.repository?.path, generation = repoOpenGeneration;
  jsPerfLog(`navigation_ui: action=folder request=${requestId} source=${!options.force && directoryCache.has(path) ? 'directory_cache' : 'backend'} force=${!!options.force} invalidate_git=${!!options.invalidateGit} status_ready=${!!state.statusReady} ${navigationTraceFields()}`, 0);
  if (!options.force && directoryCache.has(path)) {
    state.entries = directoryCache.get(path);
    if (options.explorerOnly && state.view === 'explorer') renderExplorerAfterStatusRefresh(); else render();
    return;
  }
  if (!options.keepVisible) refs.fileList.innerHTML = '<div class="loading-row"><i class="spinner"></i>Loading folder…</div>';
  if (!invoke) { state.entries = previewData.entries; directoryCache.set(path, state.entries); render(); return; }
  try {
    const invokeStarted = performance.now();
    const entries = await invoke('load_directory', { repositoryPath: state.repository.path, relativePath: path, force: !!options.invalidateGit });
    jsPerfLog(`openDirectory invoke(load_directory) (${path || '/'})`, performance.now() - invokeStarted);
    if (requestId !== explorerRequestSeq) return;
    if (state.repository?.path !== repositoryPath || generation !== repoOpenGeneration || (options.keepVisible && state.view !== 'explorer')) return;
    directoryCache.set(path, entries);
    const renderStarted = performance.now();
    const selection = options.keepVisible ? state.selectedEntry?.relative_path : null;
    const scroll = refs.fileList.parentElement?.scrollTop;
    state.entries = entries;
    if (selection) state.selectedEntry = entries.find(entry => entry.relative_path === selection) || null;
    if (options.explorerOnly && state.view === 'explorer') renderExplorerAfterStatusRefresh(); else render();
    if (options.keepVisible && refs.fileList.parentElement) refs.fileList.parentElement.scrollTop = scroll;
    if (selection && state.selectedEntry) selectEntry(selection, { navigationVerified: true });
    else if (selection) clearDetails('The selected item is no longer in this folder.');
    jsPerfLog(`openDirectory ${options.explorerOnly ? 'explorer-only render' : 'render()'} (${path || '/'}, ${entries.length} entries)`, performance.now() - renderStarted);
  } catch (error) {
    if (requestId !== explorerRequestSeq || state.repository?.path !== repositoryPath || generation !== repoOpenGeneration) return;
    status(String(error), 'error');
    if (!options.keepVisible) refs.fileList.innerHTML = `<div class="empty-change">${esc(String(error))}</div>`;
  }
}

// options.force only bypasses the *frontend* directoryCache (re-read this
// folder from the backend instead of trusting whatever was cached from an
// earlier navigation) — it does NOT, by itself, mean "the backend's Git
// status is stale". Those are two different questions: right after
// refresh_status/load_repository just computed a full, current status scan,
// every caller here wants a repaint with that freshly-scanned data (bypass
// the frontend cache, since it may hold pre-mutation entries) but must NOT
// throw that same-second scan away and pay for a second one. Only
// options.invalidateGit (the explicit "Reload folder" button — the one
// place the user is explicitly saying "show me whatever's on disk right
// now, I don't trust anything cached") asks the backend to invalidate and
// rescan. Conflating the two here previously meant every post-mutation
// repaint re-triggered a full backend rescan a few hundred milliseconds
// after the mutation's own reload had just paid for one.
async function openDirectory(path, options = {}) {
  if (!state.repository) return;
  const changedContext = state.currentPath !== path;
  state.currentPath = path;
  if (changedContext) state.statusWatch?.focus(path);
  if (changedContext || !options.preserveSelection) state.selectedEntry = null;
  if (changedContext) { resetFooterForContextChange(); clearDetails('Select a file or folder'); }
  const requestId = ++explorerRequestSeq;

  if (navigationRefresh.isUpdating(state.repository.path) || (state.statusReady && !options.force && !options.invalidateGit)) {
    const boundary = submoduleBoundaryFor(path);
    state.activeSubmodule = boundary ? { path: boundary, statusReady: true } : null;
    return loadNavigableDirectory(path, requestId, options);
  }

  // During fast repository open, the expensive full status scan is already
  // running in the background. Do not let quick navigation into `work/` (or
  // any other folder) start its own `load_directory` status scan while that
  // first scan is still in flight; Windows logs showed exactly that turning a
  // normal folder click into a 20-48s wait. Keep navigation responsive with
  // the same filesystem-only listing used for the initial root paint. When
  // completeRepositoryOpenStatus finishes, it reloads the *current* folder
  // once with real Git status.
  if (!state.statusReady && !options.force && !options.invalidateGit) {
    const boundary = submoduleBoundaryFor(path);
    state.activeSubmodule = boundary ? { path: boundary, statusReady: false } : null;
    if (directoryCache.has(path)) { state.entries = directoryCache.get(path); renderExplorerAfterStatusRefresh(); return; }
    return paintDirectoryFast(path, requestId);
  }

  const boundary = submoduleBoundaryFor(path);
  if (!boundary) { state.activeSubmodule = null; return fetchAndRenderDirectory(path, requestId, options); }
  state.activeSubmodule = { path: boundary, statusReady: true };
  return fetchAndRenderDirectory(path, requestId, options);
}

// Filesystem-only variant of openDirectory used for the very first render of
// the repository root while opening it (see list_directory_fast's doc
// comment). It never populates directoryCache, so a later, real
// openDirectory(force:false) for the same folder can never accidentally
// serve this incomplete data back as if it were a real, status-complete
// listing.
async function paintDirectoryFast(path, requestId) {
  const repositoryPath = state.repository?.path, generation = repoOpenGeneration;
  // Do not leave the previous folder's rows active under a new breadcrumb.
  state.entries = [];
  if (!state.statusReady) render(); else renderExplorerAfterStatusRefresh();
  if (!invoke) { state.entries = previewData.entries; render(); return; }
  try {
    const submodulePaths = (state.submodule_paths || []).filter(sub => parentPathOf(sub) === path);
    const entries = await invoke('list_directory_fast', { repositoryPath: state.repository.path, relativePath: path, submodulePaths });
    if (requestId !== explorerRequestSeq || state.repository?.path !== repositoryPath || generation !== repoOpenGeneration || state.view !== 'explorer') return;
    const submodules = new Set(state.submodule_paths);
    state.entries = entries.map(entry => submodules.has(entry.relative_path)
      ? { ...entry, kind: 'submodule', submodule_checked: false, submodule_initialized: entry.submodule_state === 'no_marker' ? false : undefined } : entry);
    renderExplorerAfterStatusRefresh();
  } catch (error) {
    if (requestId !== explorerRequestSeq || state.repository?.path !== repositoryPath || generation !== repoOpenGeneration || state.view !== 'explorer') return;
    status(String(error), 'error'); refs.fileList.innerHTML = `<div class="empty-change">${esc(String(error))}</div>`;
  }
}

async function openDirectoryFast(path) {
  if (!state.repository) return;
  const changedContext = state.currentPath !== path;
  state.currentPath = path; state.selectedEntry = null;
  if (changedContext) resetFooterForContextChange();
  const requestId = ++explorerRequestSeq;
  await paintDirectoryFast(path, requestId);
}

const openSubmoduleMenuGuard = createRequestGuard();
function closeSubmoduleMenu() {
  openSubmoduleMenuGuard();
  refs.submoduleMenu.hidden = true;
  submoduleMenuData = null;
  submoduleCompareSelection = [];
  submoduleMenuRepositoryPath = '';
  document.querySelectorAll('[data-version-context]').forEach(menu => menu.remove());
}
async function inspectUnavailableSubmodule(entry, repositoryPath, stillCurrent, serverOnly = false) {
  const relativePath = entry.relative_path;
  const args = { repositoryPath, relativePath };
  const generation = repoOpenGeneration;
  const valid = () => state.repository?.path === repositoryPath && repoOpenGeneration === generation;
  const current = () => valid() && stillCurrent() && !refs.submoduleMenu.hidden && submoduleMenuEntry?.relative_path === relativePath;
  const { info, versions } = await invoke('inspect_submodule_recovery', args);
  if (!current()) return;
  const source = { repositoryPath, valid, readOnly: true, ready: () => true, loading: () => false };
  if (!serverOnly && versions.length) {
    const history = ({ revisions, offset = 0 }, details = false) => invoke('stored_module_history', { ...args, revisions, offset, details });
    closeSubmoduleMenu();
    moduleInspector.open({
      ...source, repo: { name: entry.name, full_name: entry.name }, versions: () => versions,
      location: GitDrillDownSubmoduleLocation.localPath(repositoryPath, relativePath),
      caption: 'Local history · no checkout', readHistory: history, readDetails: async query => (await history(query, true)).commits,
      download: (ref, button) => downloadSnapshots(entry.name, [{ kind: 'revision', repository_path: repositoryPath,
        submodule_path: relativePath, revision: ref.revision, relative_path: '' }], button),
      compare: pair => openSubmoduleCompareFromEntry(entry, { leftRef: pair[0].revision, rightRef: pair[1].revision,
        versionsData: { versions, parent_revision: info.expected } }).catch(handleError),
    });
    return;
  }
  if (!info.remote) throw new Error(`${info.reason} No local history or supported server source is available.`);
  const [owner, name] = info.remote;
  const repo = { name, owner, full_name: `${owner}/${name}`, html_url: `https://github.vitesco.io/${owner}/${name}` };
  if (!serverOnly) {
    refs.currentSubmoduleVersion.textContent = 'No local history';
    refs.submoduleVersions.innerHTML = `<div class="version-loading">${esc(info.reason)} <button type="button">Inspect ${esc(repo.full_name)} on server…</button></div>`;
    refs.submoduleVersions.querySelector('button').onclick = () => refreshSubmoduleMenu(null, true);
    return;
  }
  if (!current()) return;
  refs.currentSubmoduleVersion.textContent = 'Reading server refs…';
  const allRefs = await invoke('github_module_refs', { repositoryPath, owner, repositoryName: name, query: '', limit: null });
  if (!current()) return;
  closeSubmoduleMenu();
  moduleInspector.open({
    ...source, repo, versions: () => allRefs, caption: 'Server history · no checkout',
    compare: pair => openGithubModuleCompareFromBrowser(null, pair, { selectedRepository: repo, allRefs }).catch(handleError),
    download: (ref, button) => exportGithubModuleRevisionFromBrowser(ref, button, ref.revision, repo),
  });
}
async function refreshSubmoduleMenu(button = null, serverOnly = false) {
  if (!submoduleMenuEntry || refs.submoduleMenu.hidden) return;
  const entry = submoduleMenuEntry;
  const entryPath = entry.relative_path;
  const repositoryPath = state.repository.path;
  const stillCurrent = openSubmoduleMenuGuard();
  const finishButton = button ? beginButtonOperation(button, 'Refreshing versions…') : () => {};
  refs.currentSubmoduleVersion.textContent = 'Refreshing…';
  refs.submoduleVersions.innerHTML = '<div class="version-loading"><i class="spinner"></i>Refreshing branches, tags and commits…</div>';
  if (!invoke) { renderSubmoduleVersions(); finishButton(); return; }
  try {
    let data;
    if (!serverOnly && entry.submodule_initialized !== false) {
      try { data = await invoke('submodule_versions', { repositoryPath, relativePath: entryPath }); }
      catch (error) {
        if (!stillCurrent() || !String(error).includes('not initialized')) throw error;
      }
    }
    if (!data) {
      refs.submoduleMenu.classList.add('inspect-only');
      return await inspectUnavailableSubmodule(entry, repositoryPath, stillCurrent, serverOnly);
    }
    if (!stillCurrent() || state.repository?.path !== repositoryPath || refs.submoduleMenu.hidden || submoduleMenuEntry?.relative_path !== entryPath) return;
    refs.submoduleMenu.classList?.remove('inspect-only');
    submoduleMenuData = data;
    renderSubmoduleVersions();
    if (button) status(`${entry.name}: local versions refreshed. Use Fetch versions for new server refs.`);
  } catch (error) {
    if (stillCurrent() && !refs.submoduleMenu.hidden && submoduleMenuEntry?.relative_path === entryPath) {
      refs.currentSubmoduleVersion.textContent = 'Unavailable';
      refs.submoduleVersions.innerHTML = `<div class="version-loading">${esc(String(error))}</div>`;
    }
  } finally { finishButton(); }
}
async function openSubmoduleMenu(entry, x, y, serverOnly = false) {
  submoduleMenuEntry = entry;
  submoduleMenuRepositoryPath = state.repository?.path || '';
  submoduleCrossSelected = null;
  submoduleMenuData = null;
  submoduleCompareSelection = [];
  syncSubmoduleCompareSelection();
  openSubmoduleMenuGuard();
  refs.submoduleMenu.classList.toggle('inspect-only', serverOnly || entry.submodule_initialized === false);
  refs.submoduleMenu.hidden = false;
  refs.submoduleMenu.querySelector('.version-history-picker').hidden = true;
  placeSubmoduleMenu({ ...submoduleMenuSize, left: x, top: y });
  refs.submoduleMenuName.textContent = entry.name; refs.currentSubmoduleVersion.textContent = 'Loading…';
  GitDrillDownSubmoduleLocation.render($('#submoduleMenuLocation'), GitDrillDownSubmoduleLocation.localPath(submoduleMenuRepositoryPath, entry.relative_path), 'Local path', copyText);
  refs.submoduleVersionSearch.value = '';
  refs.submoduleVersions.innerHTML = '<div class="version-loading"><i class="spinner"></i>Reading branches, tags and commits…</div>';
  if (!invoke) {
    submoduleMenuData = { path: entry.relative_path, current_revision: 'a39f21d81ce0', current_branch: 'main', parent_revision: 'a39f21d81ce0', current_containing_branches: ['main', 'origin/main'], history_context_branch: 'main', history_limit: 100, versions: [
      { name: 'main', revision: 'a39f21d81ce0', kind: 'branch', current: true, subject: 'Stable diagnostics API', author: 'Andrei Pop', date: '2026-08-14' },
      { name: 'release/2.4', revision: 'bd51e40ca112', kind: 'branch', current: false, subject: 'Release configuration', author: 'Maria Ionescu', date: '2026-08-12' },
      { name: 'origin/feature/events', revision: 'de91822aef33', kind: 'remote', current: false, subject: 'Add event mapping', author: 'Victor Ene', date: '2026-08-11' },
      { name: 'v1.0', revision: 'a39f21d81ce0', kind: 'tag', current: true, subject: 'Stable diagnostics API', author: 'Andrei Pop', date: '2026-08-14', attached_branch: 'main' },
      { name: 'v0.9', revision: 'bd51e40ca112', kind: 'tag', current: false, subject: 'Release configuration', author: 'Maria Ionescu', date: '2026-08-12', attached_branch: null },
      { name: 'a39f21d', revision: 'a39f21d81ce0', kind: 'commit', current: true, subject: 'Stable diagnostics API', author: 'Andrei Pop', date: '2026-08-14' },
      { name: 'bd51e40', revision: 'bd51e40ca112', kind: 'commit', current: false, subject: 'Release configuration', author: 'Maria Ionescu', date: '2026-08-12' }
    ] }; renderSubmoduleVersions(); return;
  }
  await refreshSubmoduleMenu(null, serverOnly);
}

const installedVersionHistory = createInstalledVersionHistory($('#submoduleMenu .version-history-picker'), {
  current: data => data === submoduleMenuData && !refs.submoduleMenu.hidden && state.repository?.path === submoduleMenuRepositoryPath,
  read: revision => invoke ? invoke('submodule_history_from_revision', {
    repositoryPath: submoduleMenuRepositoryPath, relativePath: submoduleMenuEntry.relative_path, revision,
  }) : Promise.resolve(submoduleMenuData.versions.filter(ref => ref.kind === 'commit' && ref.revision === revision)),
  render: renderSubmoduleVersions,
});

function renderSubmoduleVersions() {
  if (!submoduleMenuData) return;
  const current = submoduleCurrentPresentation(submoduleMenuData);
  refs.currentSubmoduleVersion.textContent = current.text;
  refs.currentSubmoduleVersion.title = current.text;
  $('#submoduleVersionHelp').textContent = current.help;
  const newVersionButton = $('#submoduleMenuNewBranch');
  newVersionButton.textContent = versionFilter === 'tag' ? '＋ Tag current commit…' : '＋ New branch…';
  newVersionButton.title = versionFilter === 'tag' ? `Create a tag pointing exactly at the active commit ${String(submoduleMenuData.current_revision || '').slice(0, 8)}` : 'Create a new branch in this submodule, from its current commit';
  const query = refs.submoduleVersionSearch.value.trim().toLowerCase();
  refs.submoduleVersionSearch.placeholder = versionFilter === 'complete'
    ? 'Open the complete history map to search every branch and tag…'
    : versionFilter === 'commit' ? 'Search loaded history by SHA, message or author…' : versionFilter === 'tag' ? 'Search tags, SHAs or messages…' : 'Search branches, SHAs or messages…';
  const history = installedVersionHistory.show(submoduleMenuData, versionFilter === 'commit');
  const tips = indexSubmoduleRefTips(submoduleMenuData.versions);
  const matches = item => matchesSubmoduleVersion(item, query);
  const rowWithRelations = item => ({ ...item,
    related_refs: relatedSubmoduleVersionRefs(item, tips.get(item.revision)),
    cross_selected: submoduleCrossSelected?.kind === item.kind && submoduleCrossSelected?.name === item.name,
  });
  const currentContext = submoduleCurrentContextHtml(submoduleMenuData);
  const detached = !submoduleMenuData.current_branch;
  let html;
  if (versionFilter === 'branch') {
    // Point 3: a local branch and its own tracking remote are one thing, not
    // two confusing, duplicate-looking rows — only a remote-tracking branch
    // with no local counterpart gets its own "Remote only" section.
    const { local, remoteOnly } = groupSubmoduleBranchVersions(submoduleMenuData.versions);
    const localRows = local.filter(matches);
    const remoteRows = remoteOnly.filter(matches);
    // Reset to upstream's own gate also needs to know about a dirty working
    // tree, not just committed ahead/behind divergence — submodule_is_dirty
    // (already computed for this exact row by load_directory, whenever there
    // was anything here to explain) is the same signal the Explorer's own
    // "Modified"/"New version" distinction already relies on.
    const renderBranch = item => submoduleVersionRowHtml({ ...rowWithRelations(item), checkout_detached: detached, dirty: item.current && !!submoduleMenuEntry?.submodule_is_dirty });
    const rows = localRows.map(renderBranch).join('')
      + (remoteRows.length ? `<div class="version-section-heading">REMOTE TIPS NOT SHOWN ABOVE</div>${remoteRows.map(renderBranch).join('')}` : '');
    html = currentContext + (rows || `<div class="version-loading">${query ? 'No matches' : 'No branches found'}</div>`);
  } else if (versionFilter === 'complete') {
    html = `${currentContext}<div class="complete-history-card"><h3>Complete submodule history</h3><p>Branch history follows the branch you select. Open the map to see commits, branch tips and tags across this submodule. Use Fetch versions to include new server refs without changing the checkout.</p><button type="button" data-open-complete-history>Open complete history map ↗</button></div>`;
  } else {
    // containing_branches now comes straight from the backend for every
    // commit row (not just the active checkout) — see submodule_versions_inner.
    const isHistory = versionFilter === 'commit';
    const versions = isHistory ? history.page?.rows || [] : submoduleMenuData.versions.filter(ref => ref.kind === 'tag');
    const items = versions.filter(matches).map(item => submoduleVersionRowHtml(rowWithRelations(item))).join('');
    const empty = history.page?.loading && isHistory ? 'Loading branch history…' : isHistory && history.page?.error
      ? history.page.error : query ? 'No matches' : isHistory ? 'No commits found' : 'No tags in this submodule';
    const historyScope = isHistory && history.target
      ? `<div class="version-history-limit">From ${esc(history.target.name)} @ ${esc(history.target.revision.slice(0, 8))} · up to ${Number(submoduleMenuData.history_limit) || 100} commits</div>` : '';
    html = (isHistory ? currentContext + historyScope : '') + (items || `<div class="version-loading">${esc(empty)}</div>`);
  }
  refs.submoduleVersions.innerHTML = html;
  submoduleCompareSelection = submoduleCompareSelection.filter(id => (submoduleMenuData.versions.some(item => item.revision === id) || installedVersionHistory.includes(id)));
  bindSubmoduleVersionSelection();
  syncSubmoduleCompareSelection();
  refs.submoduleVersions.querySelectorAll('[data-download-version]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    if (!submoduleMenuEntry || !state.repository) return;
    downloadSnapshots(submoduleMenuEntry.name, [{ kind: 'revision', repository_path: state.repository.path,
      submodule_path: submoduleMenuEntry.relative_path, revision: button.closest('[data-revision]').dataset.revision, relative_path: '' }], button);
  }));
  refs.submoduleVersions.querySelectorAll('[data-related-version]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    revealSubmoduleVersion(refs.submoduleVersions, button, (tab, target) => {
      versionFilter = tab; submoduleCrossSelected = target;
      refs.submoduleVersionSearch.value = '';
      refs.submoduleMenu.querySelectorAll('[data-version-filter]').forEach(button => button.classList.toggle('active', button.dataset.versionFilter === tab));
      renderSubmoduleVersions();
    });
  }));
  refs.submoduleVersions.querySelector('[data-open-complete-history]')?.addEventListener('click', () => {
    if (submoduleMenuEntry) { closeSubmoduleMenu(); openSubmoduleGraph(submoduleMenuEntry); }
  });
  refs.submoduleVersions.querySelectorAll('[data-switch-version]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    const row = button.closest('[data-revision]');
    switchSubmoduleVersion(row.dataset.revision, row.dataset.versionKind, row.dataset.name, button);
  }));
  refs.submoduleVersions.querySelectorAll('[data-reset-upstream]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    discardSubmoduleBranchAndUseUpstream(button.dataset, button);
  }));
  // The active branch is exactly what submoduleMenuEntry already names —
  // reuses the same preview-then-confirm flow as "Push submodule" elsewhere
  // (Explorer context menu, command palette), not a second push path.
  refs.submoduleVersions.querySelectorAll('[data-push-version]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    if (submoduleMenuEntry) pushSubmodule(submoduleMenuEntry);
  }));
  refs.submoduleVersions.querySelectorAll('[data-copy-sha]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    navigator.clipboard?.writeText(button.dataset.copySha).then(() => status('Copied SHA to clipboard')).catch(() => {});
  }));
  refs.submoduleVersions.querySelectorAll('[data-tag-version]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    const row = button.closest('[data-revision]');
    if (submoduleMenuEntry && row) openCreateSubmoduleTagDialog(submoduleMenuEntry, row.dataset.revision, row.querySelector('.version-subject')?.textContent || '');
  }));
}

function bindSubmoduleVersionSelection() {
  refs.submoduleVersions.querySelectorAll('.version-row').forEach(row => {
    const select = event => {
      if (event.target.closest('button, [role="button"], summary, a')) return;
      submoduleCompareSelection = selectSubmoduleCompareRevision(submoduleCompareSelection, row.dataset.revision, event.ctrlKey || event.metaKey);
      syncSubmoduleCompareSelection();
    };
    row.addEventListener('click', select);
    row.addEventListener('keydown', event => {
      if (event.target !== row || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation(); select(event);
    });
    row.addEventListener('contextmenu', event => showSubmoduleVersionCompareMenu(event, row.dataset.revision));
  });
}

function syncSubmoduleCompareSelection() {
  refs.submoduleVersions.querySelectorAll('.version-row').forEach(row => {
    const position = submoduleCompareSelection.indexOf(row.dataset.revision);
    row.classList.toggle('version-compare-selected', position !== -1);
    row.setAttribute('aria-label', `${row.dataset.name} · ${row.dataset.revision}${position !== -1 ? ` · comparison ${position === 0 ? 'left' : 'right'}` : ''}`);
  });
  $('#compareSelectedVersions').disabled = submoduleCompareSelection.length !== 2;
  $('#submoduleVersionSelection').textContent = submoduleCompareSelection.length
    ? `${submoduleCompareSelection.map(id => id.slice(0, 8)).join(' → ')} · ${submoduleCompareSelection.length}/2 selected · Ctrl/Cmd-click to toggle`
    : 'Ctrl/Cmd-click two commits to compare · right-click for actions';
}

function compareSelectedSubmoduleVersions() {
  if (refs.submoduleMenu.hidden || !submoduleMenuData || submoduleCompareSelection.length !== 2 || state.repository?.path !== submoduleMenuRepositoryPath) return;
  const entry = submoduleMenuEntry, versionsData = submoduleMenuData;
  const [leftRef, rightRef] = submoduleCompareSelection;
  closeSubmoduleMenu();
  return openSubmoduleCompareFromEntry(entry, { leftRef, rightRef, versionsData });
}

function showSubmoduleVersionCompareMenu(event, revision) {
  if (!submoduleCompareSelection.includes(revision)) {
    submoduleCompareSelection = [revision]; syncSubmoduleCompareSelection();
  }
  const data = submoduleMenuData, repositoryPath = state.repository?.path;
  const selected = submoduleCompareSelection.join('|');
  showFloatingMenu(event, [{
    id: 'compare-selected-versions', label: 'Compare selected commits', kind: 'compare',
    detail: submoduleCompareSelection.length === 2 ? submoduleCompareSelection.map(id => id.slice(0, 8)).join(' → ') : 'Ctrl/Cmd-click a second commit first. No checkout.',
    disabled: submoduleCompareSelection.length !== 2,
    run: () => {
      if (state.repository?.path === repositoryPath && submoduleMenuData === data && submoduleCompareSelection.join('|') === selected) compareSelectedSubmoduleVersions();
    },
  }, { id: 'clear-version-selection', label: 'Clear selection', run: () => {
    if (submoduleMenuData === data) { submoduleCompareSelection = []; syncSubmoduleCompareSelection(); }
  } }]);
  document.querySelector('.floating-action-menu')?.setAttribute('data-version-context', '');
}

function placeSubmoduleMenu(rect, panel = refs.submoduleMenu) {
  const fitted = fitFloatingPanel(rect, { width: innerWidth, height: innerHeight });
  for (const key of ['width', 'height', 'left', 'top']) panel.style[key] = `${fitted[key]}px`;
  return fitted;
}

async function switchSubmoduleVersion(revision, kind, name, button = null) {
  if (!invoke) { refs.currentSubmoduleVersion.textContent = `preview · ${revision.slice(0, 8)}`; return; }
  const finishButton = beginButtonOperation(button, 'Switching…');
  try {
    status('Switching submodule version…', 'busy');
    await invoke('switch_submodule_version', { repositoryPath: state.repository.path, relativePath: submoduleMenuData.path, revision, versionKind: kind, name: name || '' });
    const folder = state.currentPath; const data = await invoke('load_repository', { path: state.repository.path, force: false });
    Object.assign(state, data); state.view = 'explorer'; directoryCache.clear(); closeSubmoduleMenu(); await openDirectory(folder, { force: true });
    const target = kind === 'branch' ? `branch "${name}"` : kind === 'remote' ? `remote branch "${name}" (detached at that commit)` : kind === 'tag' ? `tag "${name}" (detached at that commit)` : `commit ${revision.slice(0, 8)} (detached — not on any branch)`;
    const successMsg = `Submodule switched to ${target}. It now shows as "Modified" here — that's expected: the project hasn't recorded the new pointer yet. Select the submodule and use "Commit this item" to save it.`;
    status(successMsg); showOperationToast(successMsg, 'success');
  } catch (error) { const message = handleError(error); showOperationToast(`Could not switch version: ${message}`, 'error'); }
  finally { finishButton(); }
}

async function discardSubmoduleBranchAndUseUpstream({ name, upstream, ahead, behind }, button = null) {
  if (!submoduleMenuData) return;
  const counts = `${Number(ahead) || 0} ahead / ${Number(behind) || 0} behind`;
  const confirmed = await customConfirm(
    `Replace local branch "${name}" with ${upstream} (${counts})?\n\nThis is not Push, Pull, or the normal way to record a new submodule version. It is destructive recovery: it permanently deletes this branch's local-only commits, staged files, and uncommitted edits, deletes untracked and ignored files, then checks out the remote version.\n\nThe parent project's recorded submodule version is not changed automatically.`,
    { title: 'Replace local branch with remote', okLabel: `Replace with ${upstream}`, danger: true }
  );
  if (!confirmed) return;
  if (!invoke) return status(`Preview: discard local ${name} and use ${upstream}`);
  const finishButton = beginButtonOperation(button, 'Resetting…');
  try {
    status(`Fetching ${upstream} and replacing local ${name}…`, 'busy');
    const result = await invoke('reset_submodule_branch_to_upstream', { repositoryPath: state.repository.path, relativePath: submoduleMenuData.path, branchName: name });
    const folder = state.currentPath;
    const data = await invoke('load_repository', { path: state.repository.path, force: false });
    Object.assign(state, data); state.view = 'explorer'; directoryCache.clear(); closeSubmoduleMenu();
    await openDirectory(folder, { force: true });
    const message = `${submoduleMenuEntry?.name || 'Submodule'}: ${result.branch} now matches ${result.upstream} @ ${result.revision.slice(0, 8)}. Local-only commits and changes were discarded.`;
    status(message); showOperationToast(message, 'success');
  } catch (error) { const message = handleError(error); showOperationToast(`Could not replace the local branch: ${message}`, 'error'); }
  finally { finishButton(); }
}

// Cancelable handle for the deferred entry_details fetch below — shared so
// the double-click handler that navigates into a folder can cancel a
// still-pending one before it ever calls the backend.
let pendingEntryDetailsTimeout = null;
let entryDetailsTraceSequence = 0;
const selectEntryGuard = createRequestGuard();

async function selectEntry(path, options = {}) {
  if (refs.details) refs.details.displayedRepositoryPath = state.repository?.path;
  state.selectedEntry = state.entries.find(entry => entry.relative_path === path);
  const selected = state.selectedEntry;
  const selectionTrace = ++entryDetailsTraceSequence, selectionStarted = performance.now();
  const navigationTrace = navigationTraceFields();
  const traceSelection = phase => jsPerfLog(`entry_details_ui: selection=${selectionTrace} phase=${phase} kind=${selected?.kind || 'none'} ${navigationTrace}`, performance.now() - selectionStarted);
  const repositoryPath = state.repository?.path, repositoryGeneration = repoOpenGeneration;
  const contextCurrent = selectEntryGuard();
  const stillCurrent = () => contextCurrent() && repoOpenGeneration === repositoryGeneration &&
    state.view === 'explorer' && state.selectedEntry === selected;
  if (pendingEntryDetailsTimeout) { clearTimeout(pendingEntryDetailsTimeout); pendingEntryDetailsTimeout = null; }
  if (!selected) { clearDetails('Select a file or folder'); return; }
  if (state.selectedEntry?.kind === 'file' && refs.editorDialog.open) {
    openEditor(state.selectedEntry);
  }
  // Selection changes neither repository nor branch/status/PR context. Reuse
  // Explorer's selected-row fast path instead of rebuilding the whole shell.
  renderExplorer();
  renderCommitScope();
  // Deleted tracked paths are intentionally present as synthetic Explorer
  // rows (load_directory cannot discover them through read_dir because they
  // no longer exist). Do not ask entry_details to stat a path known to be
  // absent; render its useful Git actions immediately and fetch only the
  // history lookup, which works for a deleted path.
  if (['deleted', 'deleted-folder', 'deleted-submodule'].includes(state.selectedEntry?.kind)) {
    const deletedEntry = { ...state.selectedEntry, item_count: null, last_commit_id: undefined };
    renderEntryDetails(deletedEntry);
    if (invoke) (options.navigationVerified ? Promise.resolve() : ensureNavigationStatus(path, { entry: true })).then(verification => {
      if (!stillCurrent() || verification?.deferred || verification?.obsolete) return verification;
      return invoke('entry_last_commit', { repositoryPath, relativePath: path });
    })
      .then(last => {
        if (!stillCurrent() || last?.deferred || last?.obsolete) return;
        const section = $('#entryLastCommitSection'); if (!section) return;
        section.innerHTML = renderEntryLastCommitInner({ ...deletedEntry, last_commit_id: last?.id ?? null, last_commit_subject: last?.subject ?? null, last_commit_author: last?.author ?? null, last_commit_date: last?.date ?? null });
      })
      .catch(() => { const section = $('#entryLastCommitSection'); if (section && stillCurrent()) section.innerHTML = renderEntryLastCommitInner({ ...deletedEntry, last_commit_error: true }); });
    else renderEntryDetails({ ...deletedEntry, last_commit_id: null });
    return;
  }
  if (!invoke) return renderEntryDetails({ ...state.selectedEntry, item_count: state.selectedEntry.kind === 'folder' ? 12 : null, submodule_url: state.selectedEntry.kind === 'submodule' ? 'git@example.com:platform/diagnostics-core.git' : null, submodule_branch: state.selectedEntry.kind === 'submodule' ? 'main' : null, last_commit_id: 'a39f21d', last_commit_subject: 'P:423421431 test', last_commit_author: 'Andrei Pop', last_commit_date: '2026-08-14' });
  // Stage 1 is the listing we already have: no extra IPC, scan or cache.
  // Missing fields are explicitly pending, never inferred as clean/detached.
  let pendingDetails = { ...selected, details_loading: true, last_commit_id: undefined,
    details_phase: !options.navigationVerified || state.statusReady === false ? 'waiting_status' : 'reading_details', details_wait_started: Date.now() };
  renderEntryDetails(pendingDetails);
  traceSelection('basic_dom_ready');
  const fetchDetails = async () => {
    if (!stillCurrent()) return;
    let inspectionTimer = null, waitingForStatus = false;
    const inspectWhileWaiting = () => {
      if (!waitingForStatus || !stillCurrent() || selected.kind !== 'submodule') return;
      pendingDetails = { ...pendingDetails, details_phase: 'reading_inspection' };
      renderEntryDetails(pendingDetails);
      traceSelection('inspection_started');
      invoke('inspect_submodule_checkout', { repositoryPath, relativePath: path }).then(inspection => {
        if (!waitingForStatus || !stillCurrent()) { traceSelection('inspection_discarded'); return; }
        pendingDetails = { ...pendingDetails, ...inspection, details_inspection: true, details_phase: 'waiting_status' };
        renderEntryDetails(pendingDetails);
        traceSelection('inspection_dom_ready');
      }).catch(() => {
        if (!waitingForStatus || !stillCurrent()) return;
        // A deleted/unavailable child is not a clean or uninitialized child.
        // The normal verified path will provide the definitive result later.
        pendingDetails = { ...pendingDetails, details_phase: 'waiting_status' };
        renderEntryDetails(pendingDetails);
        traceSelection('inspection_unavailable');
      });
    };
    try {
      if (state.statusReady === false) {
        // Initial open already owns the full scan; do not launch another one.
        waitingForStatus = true;
        inspectWhileWaiting();
        return;
      }
      if (!options.navigationVerified) {
        waitingForStatus = true;
        // Warm navigation keeps its existing call count. Only a verification
        // still pending after 150 ms warrants this small read-only fallback.
        inspectionTimer = setTimeout(inspectWhileWaiting, 150);
        const verification = await ensureNavigationStatus(path, { entry: true });
        waitingForStatus = false;
        clearTimeout(inspectionTimer); inspectionTimer = null;
        if (!stillCurrent() || verification?.obsolete || verification?.deferred) return;
        if (verification?.refreshed) {
          await fetchAndRenderDirectory(state.currentPath, explorerRequestSeq, { force: true, keepVisible: true, explorerOnly: true });
          return; // The repaint continues the still-selected entry with fresh data.
        }
      }
      if (state.statusReady === false) return; // Initial open already owns the scan.
      if (pendingDetails.details_phase !== 'reading_details') {
        pendingDetails = { ...pendingDetails, details_phase: 'reading_details', details_wait_started: Date.now() };
        renderEntryDetails(pendingDetails);
      }
      traceSelection('request_started');
      const result = await invoke('entry_details', { repositoryPath, relativePath: path });
      if (!stillCurrent()) { traceSelection('details_discarded'); return; }
      // Stage 2 uses the unchanged complete response. Stage 3 is the existing
      // separate history lookup, which must not show "No commit" while pending.
      const details = { ...result, last_commit_id: undefined };
      if (details.submodule_recovery || (details.submodule_initialized && state.selectedEntry.submodule_initialized === false)) {
        const row = [...refs.fileList.querySelectorAll('[data-entry]')].find(el => el.dataset.entry === path);
        Object.assign(state.selectedEntry, { submodule_state: details.submodule_state, submodule_initialized: details.submodule_initialized,
          submodule_current_branch: details.submodule_current_branch, submodule_checked: true, submodule_recovery: details.submodule_recovery });
        if (row) {
          row.querySelector('.git-state').outerHTML = gitState(state.selectedEntry);
          row.querySelector('.entry-hint').textContent = entryKindHint(state.selectedEntry);
        }
      }
      renderEntryDetails(details);
      traceSelection('details_dom_ready');
      // "Last commit touching this path" is fetched separately — it can be a
      // genuinely heavy history walk on a large repository, and blocking the
      // whole details panel on it made clicking around a large folder feel
      // stuck. Only patch it in if this is still the selected entry — the
      // user may well have already clicked elsewhere by the time it resolves.
      invoke('entry_last_commit', { repositoryPath, relativePath: path })
        .then(last => {
          if (!stillCurrent()) { traceSelection('history_discarded'); return; }
          const section = $('#entryLastCommitSection'); if (!section) return;
          section.innerHTML = renderEntryLastCommitInner({ ...details, last_commit_id: last?.id ?? null, last_commit_subject: last?.subject ?? null, last_commit_author: last?.author ?? null, last_commit_date: last?.date ?? null });
          traceSelection('history_dom_ready');
        })
        .catch(() => {
          if (!stillCurrent()) { traceSelection('history_error_discarded'); return; }
          const section = $('#entryLastCommitSection');
          if (section) section.innerHTML = renderEntryLastCommitInner({ ...details, last_commit_error: true });
          traceSelection('history_failed');
        });
    } catch (error) {
      waitingForStatus = false;
      if (!stillCurrent()) { traceSelection('error_discarded'); return; }
      renderEntryDetails({ ...pendingDetails, details_error: true, last_commit_error: true });
      handleError(error);
      traceSelection('details_failed');
    } finally {
      if (inspectionTimer !== null) clearTimeout(inspectionTimer);
    }
  };
  // A fast double click cancels the timer. A slower one can arrive during a
  // read, so stillCurrent() also guards each repaint and the history lookup.
  if (options.deferMs) { pendingEntryDetailsTimeout = setTimeout(() => { pendingEntryDetailsTimeout = null; fetchDetails(); }, options.deferMs); }
  else { await fetchDetails(); }
}

function selectedScope() {
  return { path: state.selectedEntry?.relative_path || state.currentPath || '', name: state.selectedEntry?.name || (state.currentPath ? state.currentPath.split('/').pop() : state.repository?.name || 'repository') };
}

function scopeHasChanges(scope) {
  if (state.changes.some(change => !scope.path || change.path === scope.path || change.path.startsWith(`${scope.path}/`))) return true;
  // A file inside a submodule never shows up in state.changes — the parent's
  // own status scan can't see inside a submodule's own index at all, only the
  // submodule as one opaque entry. The currently selected entry's own status
  // (sourced correctly from the submodule's own repo when it's inside one) is
  // already accurate, so fall back to trusting that directly.
  const entry = state.selectedEntry;
  if (entry && entry.relative_path === scope.path) return Boolean(entry.status) || !entry.tracked;
  return false;
}

function openScopeCommit() {
  const scope = selectedScope();
  if (blockDetachedHeadWork('commit')) return;
  if (!scopeHasChanges(scope)) { const msg = `Nothing to commit — "${scope.name}" has no uncommitted local changes.`; status(msg); showOperationToast(msg, 'error'); return; }
  refs.commitScopeName.textContent = scope.name; refs.scopeCommitMessage.value = refs.defaultCommitMessage.value.trim();
  scopePolarionReferences?.dispose();
  scopePolarionReferences = createPolarionCommitReferences({ host: $('#scopePolarionRefs'), editor: refs.scopeCommitMessage, invoke, log: text => jsPerfLog(text, 0),
    onChange: () => { refs.confirmScopeCommit.disabled = !refs.scopeCommitMessage.value.trim() || !scopePolarionReferences.canSubmit(); } });
  scopePolarionReferences.setContext(scopeCommitReferenceContext(scope));
  refs.confirmScopeCommit.disabled = !refs.scopeCommitMessage.value.trim(); refs.commitScopeDialog.showModal(); refs.scopeCommitMessage.focus();
}

async function commitSelectedScope(event) {
  event.preventDefault(); const scope = selectedScope(); const message = refs.scopeCommitMessage.value.trim(); if (!message) return;
  if (scopePolarionReferences && !scopePolarionReferences.canSubmit()) return;
  if (blockDetachedHeadWork('commit')) return;
  if (!invoke) { refs.commitScopeDialog.close(); status(`Preview: committed ${scope.name}`); return; }
  if (!scopeHasChanges(scope)) { const msg = `Nothing to commit — "${scope.name}" has no uncommitted local changes.`; refs.commitScopeDialog.close(); status(msg); showOperationToast(msg, 'error'); return; }
  refs.confirmScopeCommit.disabled = true; refs.confirmScopeCommit.textContent = 'Committing…';
  const repositoryPath = state.repository.path, generation = repoOpenGeneration;
  try {
    await invoke('commit_path', { repositoryPath, relativePath: scope.path, message });
    if (state.repository?.path !== repositoryPath || generation !== repoOpenGeneration) return;
    const folder = state.currentPath; refs.commitScopeDialog.close();
    try {
      const data = await invoke('load_repository', { path: repositoryPath, force: false });
      if (state.repository?.path !== repositoryPath || generation !== repoOpenGeneration) return;
      Object.assign(state, data); state.allCommits = data.commits; state.selectedEntry = null; directoryCache.clear(); await openDirectory(folder, { force: true });
    } catch (error) {
      if (state.repository?.path === repositoryPath && generation === repoOpenGeneration) showCompletedActionRefreshFailure(`Commit for "${scope.name}" succeeded. Do not repeat the commit.`, error);
      return;
    }
    const successMsg = `Committed "${scope.name}". Push when you're ready to send it to the server.`;
    status(successMsg); showOperationToast(successMsg, 'success');
  } catch (error) { const message = handleError(error); showOperationToast(message, 'error'); }
  finally { refs.confirmScopeCommit.textContent = 'Commit selection'; refs.confirmScopeCommit.disabled = !refs.scopeCommitMessage.value.trim(); }
}

const showSelectedHistoryGuard = createRequestGuard();
async function showSelectedHistory() {
  const scope = selectedScope();
  // path_history walks the *parent* repository, filtered to commits whose
  // diff touched this path — for a path that is (or is inside) a submodule,
  // that only ever finds the parent's own gitlink-update commits, never a
  // single commit that actually happened inside the submodule's own
  // repository. This used to be exactly the "View history" bug already
  // fixed for the detail-action button (see handleDetailAction's own
  // comment) — this is the *other* way to reach the same call
  // (#showPathHistory, wired unconditionally below) that bug fix never
  // covered. submoduleBoundaryFor resolves both "a submodule row is
  // directly selected" and "currently browsing inside one" to the same
  // real submodule root.
  const submoduleRoot = submoduleBoundaryFor(scope.path);
  if (submoduleRoot) { return openSubmoduleGraph({ relative_path: submoduleRoot, name: submoduleRoot.split('/').pop() }); }
  const stillCurrent = showSelectedHistoryGuard();
  if (!invoke) { rememberComparisonSession(); state.historyScope = scope.name; state.historyKind = 'path'; state.view = 'graph'; render(); return; }
  try {
    status(`Loading history for ${scope.name}…`, 'busy');
    const commits = await invoke('path_history', { repositoryPath: state.repository.path, relativePath: scope.path });
    if (!stillCurrent()) return; // repository/folder/branch changed, or a newer history request superseded this one
    rememberComparisonSession();
    state.commits = commits; state.historyScope = scope.name; state.historyKind = 'path'; state.view = 'graph'; refs.search.value = ''; render(); status(`${state.commits.length} commits for ${scope.name}`);
  } catch (error) { if (stillCurrent()) handleError(error); }
}

// Message C's second, deliberately separate concept: "which commits in the
// *parent* project changed this submodule's recorded version" — a real,
// legitimate, but genuinely different question from "Submodule Branch
// Map" (the submodule's own history, resolved in its own repository).
// Reuses path_history exactly as it already worked (it's the parent
// scoped to this one gitlink path — correct for *this* question, unlike
// showSelectedHistory's now-fixed submodule guard which routes *away* from
// it), but through its own explicit action and its own explicit title
// (render()'s own viewTitle/graphSubtitle logic reads state.historyKind),
// so a user only ever lands here on purpose, never by accident while
// asking for the submodule's own history.
const showSubmoduleReferenceChangesGuard = createRequestGuard();
async function showSubmoduleReferenceChanges(entry) {
  const stillCurrent = showSubmoduleReferenceChangesGuard();
  const parentRepositoryPath = state.repository?.path;
  const relativePath = entry.relative_path;
  const name = entry.name;
  if (!invoke) { rememberComparisonSession(); state.historyScope = name; state.historyKind = 'submodule-refs'; state.view = 'graph'; render(); return; }
  try {
    status(`Loading parent-repository reference changes for ${name}…`, 'busy');
    const commits = await invoke('path_history', { repositoryPath: parentRepositoryPath, relativePath });
    if (!stillCurrent()) return;
    rememberComparisonSession();
    state.commits = commits; state.historyScope = name; state.historyKind = 'submodule-refs'; state.view = 'graph'; refs.search.value = ''; render();
    status(`${state.commits.length} parent-repository commit${state.commits.length === 1 ? '' : 's'} changed ${name}'s recorded version`);
  } catch (error) { if (stillCurrent()) handleError(error); }
}

const SPEC_ID_PATTERN = /(?:^|[^A-Z0-9])([A-Z0-9]{8}\.[A-Z0-9]{3})(?![A-Z0-9])/g;
function extractSpecIds(text = '') {
  const seen = new Set();
  const matches = [...String(text).matchAll(SPEC_ID_PATTERN)].map(match => match[1]);
  return matches.filter(value => {
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}
function specDetailRows(...texts) {
  const specs = extractSpecIds(texts.filter(Boolean).join(' '));
  if (!specs.length) return '';
  return `<span>Spec</span><strong class="spec-list">${specs.map(spec => `<code>${esc(spec)}</code>`).join(' ')}</strong>`;
}
function submoduleRepositoryLinkHtml(entry) {
  if (!entry.submodule_web_url) return esc(entry.submodule_url || 'Not configured');
  const remote = entry.submodule_url || entry.submodule_web_url;
  const href = /^https?:\/\//i.test(remote) ? remote : entry.submodule_web_url;
  return `<a href="${esc(href)}" class="submodule-repository-link" data-submodule-path="${esc(entry.relative_path)}" title="${esc(href)}">${esc(remote)} ↗</a>`;
}
function submoduleRepositoryRowsHtml(entry) {
  if (entry.details_loading && !entry.details_inspection) return `<span>Remote</span><strong>${entry.details_error ? 'Unavailable' : 'Checking…'}</strong>`;
  if (entry.details_loading && !entry.submodule_url && !entry.submodule_web_url) return '<span>Remote</span><strong>Unavailable locally</strong>';
  const remote = entry.submodule_web_url ? submoduleRepositoryLinkHtml(entry) : esc(entry.submodule_url || 'Not configured');
  return `<span>Remote</span><strong>${remote}</strong>`;
}
function tagListHtml(tags = []) {
  const visible = tags.slice(0, 3);
  const more = tags.length > visible.length ? ` <small>+${tags.length - visible.length} more</small>` : '';
  return `${visible.map(tag => `<code>${esc(tag)}</code>`).join(' ')}${more}`;
}

// "Last commit touching this path" can be a genuinely heavy history walk on
// a large repository — computed separately from the rest of entry_details
// (see selectEntry) so it never blocks the fast details from showing.
// `entry.last_commit_id === undefined` means "not fetched yet" (as opposed
// to `null`, a real "nothing found"), so this can tell "still loading" apart
// from "loaded, no commit".
function renderEntryLastCommitInner(entry) {
  const title = entry.kind === 'submodule' ? 'PROJECT COMMIT (gitlink update)' : 'LAST COMMIT';
  if (entry.last_commit_error) return `<h3>${title}</h3><div class="detail-grid"><span>Commit</span><strong>History unavailable · select again to retry</strong></div>`;
  if (entry.last_commit_id === undefined) return `<h3>${title}</h3><div class="detail-grid"><span>Commit</span><strong><i class="spinner"></i> Loading…</strong></div>`;
  return `<h3>${title}</h3><div class="detail-grid"><span>Commit</span><strong>${entry.last_commit_id ? `<a href="#" class="commit-server-link" data-commit-id="${esc(entry.last_commit_id)}" title="Open this commit on the server">${esc(entry.last_commit_id.slice(0, 8))} ↗</a>` : 'No commit'}</strong><span>Message</span><strong>${commitSubjectHtml(entry.last_commit_subject || '—')}</strong>${specDetailRows(entry.last_commit_subject)}<span>Author</span><strong>${esc(entry.last_commit_author || '—')}</strong><span>Date</span><strong>${esc(entry.last_commit_date || '—')}</strong></div>`;
}

function submoduleCheckoutBadgeHtml(entry) {
  if (entry.kind !== 'submodule') return '';
  if (entry.details_loading && !(entry.details_inspection && entry.inspection_checkout_available)) return `<span class="submodule-checkout-pill pending">${entry.details_error || entry.details_inspection ? 'Checkout unavailable' : 'Checking checkout…'}</span>`;
  if (!entry.details_loading && entry.submodule_initialized === false) return '<span class="submodule-checkout-pill not-initialized">No checkout</span>';
  const branch = entry.submodule_current_branch || '';
  return branch
    ? `<span class="submodule-checkout-pill attached" title="${esc(`This submodule is currently checked out on branch ${branch}`)}">On branch · ${esc(branch)}</span>`
    : '<span class="submodule-checkout-pill detached" title="This submodule is on a detached commit. Create or switch to a local branch before pushing.">Detached HEAD</span>';
}

function contextActionSectionHtml(label, actionsHtml, extraClass = '') {
  const actions = String(actionsHtml || '').trim();
  if (!actions) return '';
  return `<div class="context-action-section ${esc(extraClass)}">${label ? `<div class="context-action-section-title">${esc(label)}</div>` : ''}<div class="context-actions">${actions}</div></div>`;
}

// Presentation only: verified details or an explicitly unverified local
// checkout inspection. Neither presentation performs a history lookup.
function submoduleVersionSummaryHtml(entry) {
  if (entry.kind !== 'submodule') return '';
  const pending = entry.details_loading && !(entry.details_inspection && entry.inspection_checkout_available);
  if (entry.submodule_recovery) {
    const id = entry.submodule_recovery.expected;
    return id ? `<section class="submodule-version-summary"><div class="submodule-version-summary-head"><span>Project commit</span><strong title="${esc(id)}">${esc(id.slice(0, 8))}</strong></div></section>` : '';
  }
  const revision = pending ? (entry.details_error ? 'Unavailable' : entry.details_inspection ? 'Unavailable locally' : 'Checking…')
    : entry.submodule_commit_id ? `<a href="#" class="commit-server-link" data-commit-id="${esc(entry.submodule_commit_id)}" data-submodule-path="${esc(entry.relative_path)}" title="${esc(entry.submodule_commit_id)} · Open on the submodule's server">${esc(entry.submodule_commit_id.slice(0, 8))} ↗</a>`
    : entry.submodule_initialized === false ? 'Not initialized' : 'No commit';
  const subject = !pending && entry.submodule_commit_subject || '';
  return `<section class="submodule-version-summary" aria-label="Checked-out submodule version"><div class="submodule-version-summary-head"><span>Checked-out commit</span><strong>${revision}</strong></div>${subject ? `<div class="submodule-version-summary-message" title="${esc(subject)}">${commitSubjectHtml(subject)}</div>` : ''}<div class="submodule-version-summary-state">${esc(entryGitSummary(entry))}</div></section>`;
}

function renderEntryDetails(entry) {
  refs.details.displayedEntry = entry;
  refs.details.closest?.('.main-layout')?.classList.remove('details-empty-state');
  const pending = entry.details_loading === true;
  const checkoutPending = pending && !(entry.details_inspection && entry.inspection_checkout_available);
  const configPending = pending && !entry.details_inspection;
  const waiting = entry.details_error ? 'Unavailable' : 'Checking…';
  const deletedEntry = ['deleted', 'deleted-folder', 'deleted-submodule'].includes(entry.kind);
  const kindLabel = entry.kind === 'submodule' ? 'Git submodule' : entry.kind === 'deleted-submodule' ? 'Deleted Git submodule' : entry.kind === 'deleted-folder' ? 'Deleted tracked folder' : entry.kind === 'deleted' ? 'Deleted tracked file' : entry.kind.charAt(0).toUpperCase() + entry.kind.slice(1);
  const submoduleState = entry.kind === 'submodule' ? pending ? { short: waiting, actionable: false } : SubmoduleStateModel.presentation(entry.submodule_state || 'not_initialized') : null;
  const submoduleBranchName = entry.kind === 'submodule' ? (entry.submodule_current_branch || '') : '';
  const detachedDirtySubmodule = entry.kind === 'submodule' && entry.submodule_initialized !== false && !submoduleBranchName && entry.submodule_is_dirty;
  const changeBanner = pending ? '' : submoduleState?.actionable
    ? detachedDirtySubmodule
      ? `<div class="submodule-guidance" title="${esc(`${submoduleState.detail} Local changes remain safe on disk.`)}"><i></i><div><strong>Local changes · Detached HEAD</strong><span>Commit/Push needs a local branch.</span></div><button data-detail-action="subnewbranch">Create branch here…</button></div>`
      : `<div class="submodule-guidance" title="${esc(submoduleState.detail)}"><i></i><div><strong>${esc(submoduleState.short)}</strong><span>${esc(entry.submodule_recovery?.reason || submoduleState.detail)}</span></div></div>`
    : deletedEntry
      ? '<div class="local-change-banner"><i></i><div><strong>Deleted</strong><span>Git still tracks this item, but it no longer exists on disk. Commit this deletion to record it, or restore it from HEAD if the removal was accidental.</span></div></div>'
    : entry.status || !entry.tracked
      ? `<div class="local-change-banner"><i></i><div><strong>${entry.tracked ? entryGitSummary(entry) : untrackedItemLabel(entry)}</strong><span>${entry.tracked ? 'This item differs from the committed repository state.' : 'This item is new on disk. Stage it to include it in the next commit.'}</span></div></div>`
      : '';
  const canCommitInsideSubmodule = entry.kind === 'submodule' && entry.submodule_initialized !== false;
  const canStashInsideSubmodule = entry.kind === 'submodule' && entry.submodule_is_dirty;
  const canPushSubmodule = entry.kind === 'submodule' && entry.submodule_initialized !== false && Boolean(submoduleBranchName);
  const submoduleCommitTooltip = canCommitInsideSubmodule
    ? 'Open the commit message and optional StructDoc references. A local branch is required to create the commit.'
    : 'Initialize this submodule before opening its commit dialog';
  const submodulePushTooltip = canPushSubmodule
    ? `Push the checked-out branch "${submoduleBranchName}" to this submodule's own remote`
    : 'Push requires an attached local branch. Create or switch to a branch first; detached HEAD commits are blocked.';
  const submoduleInitButton = entry.kind === 'submodule' && entry.submodule_initialized === false
    ? '<button data-detail-action="subinit" data-tooltip="Clone/check out this submodule at the commit recorded by the parent project. Equivalent to git submodule update --init for this path.">Initialize submodule</button>'
    : '';
  const editAction = deletedEntry || entry.kind !== 'file' ? '' : '<button data-detail-action="edit">Edit local file</button>';
  const navigationActions = `${entry.kind === 'submodule' ? '' : '<button data-detail-action="server">Open on server ↗</button>'}${entry.kind === 'submodule' ? '' : '<button data-detail-action="history">View history</button>'}${['folder', 'file', 'deleted'].includes(entry.kind) ? '<button data-detail-action="folderhistory" data-tooltip="Select two commits to compare this path.">History &amp; compare…</button>' : ''}${['folder','submodule'].includes(entry.kind) ? '<button data-detail-action="utrud" data-tooltip="Launches UTRUD with this folder path. UTRUD decides whether the selected folder is valid. Windows only.">▶ Run UTRUD</button>' : ''}`;
  const folderActions = entry.kind === 'folder'
    ? '<button data-detail-action="restorefolder" class="danger-action-soft" data-tooltip="Restore only this folder from HEAD or a selected commit. Does not move HEAD or switch branch.">↶ Restore folder…</button><button data-detail-action="stashwork" data-tooltip="Save changes across the current repository, including other folders.">Stash repository changes</button>'
    : '';
  const commitAction = entry.status || !entry.tracked ? '<button data-detail-action="commit">Commit this item</button>' : '';
  const fileRestoreAction = ['file', 'deleted'].includes(entry.kind) && entry.tracked
    ? '<button data-detail-action="restorefolder" class="danger-action-soft" data-tooltip="Restore only this file from HEAD or a selected commit. Replaces staged and unstaged edits; branch and HEAD stay unchanged.">↶ Restore file…</button>' : '';
  // Keep the HEAD shortcut only where the source-selection dialog is unavailable.
  const headRestoreAction = fileRestoreAction ? '' : '<button data-detail-action="head" class="danger-action-soft" data-tooltip="Restore from your last local commit (HEAD) — git checkout HEAD -- file. Permanently discards ALL edits; the file on disk becomes identical to what you last committed. Cannot be undone.">↶ Restore from last commit (HEAD)</button>';
  const deletedRestoreAction = entry.kind === 'deleted' ? headRestoreAction : '';
  const fileGitActions = entry.kind === 'file' && (entry.status || !entry.tracked) ? `<button data-detail-action="stage" data-tooltip="git add — add this file's current content to staging">＋ Stage this file</button><button data-detail-action="unstage" data-tooltip="Remove from staging and keep your edits on disk.">− Unstage</button><button data-detail-action="stashfile" data-tooltip="Sets this file aside in this repository's own stash. Parent projects and submodules have separate stash lists.">⇕ Stash this file</button>${headRestoreAction}<button data-detail-action="compare" data-tooltip="Open side-by-side compare with restore options"><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><use href="#gdd-swap"/></svg> Compare with remote</button>` : '';
  const deleteAction = deletedEntry ? '' : '<button class="danger-action" data-detail-action="delete">Delete…</button>';
  const submoduleOpenActions = entry.kind === 'submodule' ? `${submoduleInitButton}<button data-detail-action="subopenfull" ${entry.submodule_initialized === false ? 'disabled' : ''} data-tooltip="${entry.submodule_initialized === false ? 'Initialize this submodule before opening it as a full repository.' : 'Open this submodule as a normal Git Drill Down repository. This does not modify the parent gitlink or push anything.'}">Open as Full Repository</button><button data-detail-action="subserver">Repository link ↗</button><button data-detail-action="subcompare" data-tooltip="Compare two exact revisions of this submodule without checkout">Compare submodule…</button><button data-detail-action="utrud" data-tooltip="Launches UTRUD with this folder path. UTRUD decides whether the selected folder is valid. Windows only.">▶ Run UTRUD</button>` : '';
  const submoduleHistoryActions = entry.kind === 'submodule' ? `<button data-detail-action="subgraph" data-tooltip="Open this submodule's own branch/commit history — never the parent project's">Submodule Branch Map</button><button data-detail-action="subrefchanges" data-tooltip="A different, narrower question: which commits in the PARENT project changed this submodule's recorded version. Not the submodule's own history.">Reference changes</button><button data-detail-action="versions">Change version</button><button data-detail-action="subnewbranch" data-tooltip="Create a new local branch in this submodule, starting from its current commit, and switch to it">＋ New branch…</button>` : '';
  const submoduleWorkActions = entry.kind === 'submodule' ? `<button data-detail-action="subcommit" ${canCommitInsideSubmodule ? '' : 'disabled'} data-tooltip="${esc(submoduleCommitTooltip)}">Commit submodule</button><button data-detail-action="substash" ${canStashInsideSubmodule ? '' : 'disabled'} data-tooltip="${canStashInsideSubmodule ? 'Set aside uncommitted files inside this submodule only. The parent project is untouched.' : 'No uncommitted local files inside this submodule to stash.'}">Stash changes</button><button data-detail-action="substashes" data-tooltip="View and restore this submodule's own stashes. The parent project's stash list is separate.">View stashes</button>` : '';
  const submoduleSyncActions = entry.kind === 'submodule' ? `<button data-detail-action="subfetch">Fetch submodule</button><button data-detail-action="subpull" data-tooltip="Fast-forward pull — brings in new commits from the submodule's remote. Refuses if it would require a manual merge.">Pull submodule</button><button data-detail-action="subpush" ${canPushSubmodule ? '' : 'disabled'} data-tooltip="${esc(submodulePushTooltip)}">Push submodule</button><button data-detail-action="submerge" data-tooltip="Merge a branch into this submodule's current branch, with conflict resolution if needed">Merge branch…</button>` : '';
  const submoduleDangerActions = entry.kind === 'submodule' ? `<button data-detail-action="subreset" class="danger-action-soft" ${entry.status ? '' : 'disabled'} data-tooltip="${entry.status ? 'Discard local changes and restore the exact submodule commit recorded by the parent project. This leaves detached HEAD, like git submodule update.' : 'The submodule already uses the version recorded by the parent project'}"><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><use href="#gdd-restore"/></svg> Restore project version…</button><button data-detail-action="subforcepush" ${canPushSubmodule ? '' : 'disabled'} class="danger-action-soft" data-tooltip="${canPushSubmodule ? '⚠️ Overwrites the remote branch with your local history, discarding any commits there are not in yours. Only safe if nobody else uses that remote.' : esc(submodulePushTooltip)}">Force push submodule…</button><button data-detail-action="location">Replace repository URL</button>${deleteAction}` : '';
  const recovery = entry.submodule_recovery;
  const detailActions = recovery
    ? contextActionSectionHtml('Inspect / recover', `<button data-detail-action="versions">Inspect versions…</button>${recovery.remote && recovery.local_history ? '<button data-detail-action="subinspectserver">Inspect on server…</button>' : ''}${recovery.action === 'initialize' ? submoduleInitButton : recovery.action === 'repair' ? '<button data-detail-action="subrepair">Repair Git link…</button>' : ''}<button data-detail-action="subrefchanges">Reference changes</button>${entry.submodule_web_url ? '<button data-detail-action="subserver">Repository link ↗</button>' : ''}`)
    : entry.kind === 'submodule'
    ? `${contextActionSectionHtml('Open / inspect', submoduleOpenActions, 'open-section')}${contextActionSectionHtml('History / version', submoduleHistoryActions)}${contextActionSectionHtml('Local work', submoduleWorkActions)}${contextActionSectionHtml('Remote sync', submoduleSyncActions)}${contextActionSectionHtml('Recovery / danger', submoduleDangerActions, 'danger-section')}`
    : `${contextActionSectionHtml('', `${editAction}${navigationActions}${folderActions}${fileRestoreAction}${commitAction}${deletedRestoreAction}${fileGitActions}${deleteAction}`)}`;
  refs.details.innerHTML = `<div class="entry-details ${entry.kind === 'submodule' ? 'submodule-details' : ''}"><div class="entry-heading"><div class="entry-preview ${esc(entry.kind)}">${iconFor(entry)}</div>
    <h2>${esc(entry.name)}</h2>${entry.kind === 'submodule' ? '<span class="entry-path" data-submodule-location></span>' : `<div class="entry-path">${esc(entry.relative_path)}</div>`}</div>${entry.kind === 'submodule' ? `<div class="submodule-badges"><span class="submodule-badge">◇ Git submodule</span>${submoduleCheckoutBadgeHtml(entry)}</div>` : ''}
    ${pending ? `<div class="entry-details-loading ${entry.details_error ? 'failed' : ''}" role="status">${entry.details_error ? '' : '<i class="spinner"></i> '}<span data-entry-progress>${esc(entryDetailsProgressText(entry))}</span><small>${entry.details_error ? 'Actions remain unavailable.' : entry.details_inspection ? 'Read-only local information. Changes and Git actions remain unverified.' : 'You can keep browsing. Git actions remain unavailable until verification completes.'}</small></div>` : ''}
    ${submoduleVersionSummaryHtml(entry)}
    ${changeBanner}
    ${detailActions}
    <div class="detail-section"><h3>GENERAL</h3><div class="detail-grid"><span>Type</span><strong>${kindLabel}</strong><span>Git</span><strong>${esc(entryGitSummary(entry))}</strong>
    ${pending && ['folder', 'submodule'].includes(entry.kind) ? `<span>Items</span><strong>${waiting}</strong>` : entry.item_count != null ? `<span>Items</span><strong>${entry.item_count}</strong>` : `<span>Size</span><strong>${formatSize(entry.size)}</strong>`}<span>Modified</span><strong>${formatModified(entry.modified)}</strong></div></div>
    ${renderPersonalNoteSection(entry)}
    ${entry.kind === 'submodule' ? `<div class="detail-section"><h3>SUBMODULE</h3><div class="detail-grid">${submoduleRepositoryRowsHtml(entry)}<span>Current checkout</span><strong>${checkoutPending ? entry.details_inspection ? 'Unavailable locally' : waiting : submoduleBranchName ? `On branch ${esc(submoduleBranchName)}` : !pending && entry.submodule_initialized === false ? 'No checkout' : 'Detached HEAD'}</strong><span>Default branch</span><strong>${esc(configPending ? waiting : entry.submodule_branch || 'Default')}</strong><span>Status</span><strong>${esc(submoduleState.short)}</strong></div>
    ${entry.submodule_unpushed_commits?.length ? `<div class="submodule-push-banner"><i></i><span>${entry.submodule_unpushed_commits.length} commit${entry.submodule_unpushed_commits.length === 1 ? '' : 's'} not yet pushed to its own remote:</span></div><div class="submodule-unpushed-list">${entry.submodule_unpushed_commits.map(commit => `<div class="submodule-unpushed-commit"><strong>${commitSubjectHtml(commit.subject)}</strong><small>${esc(commit.id.slice(0, 8))} · ${esc(commit.author)} · ${esc(commit.date)}</small></div>`).join('')}</div>` : entry.submodule_push_status ? `<div class="submodule-push-banner"><i></i><span>${esc(entry.submodule_push_status)}</span></div>` : ''}</div>` : ''}
    ${entry.kind === 'submodule' && !recovery ? `<div class="detail-section"><h3>SUBMODULE COMMIT (actual change)</h3><div class="detail-grid"><span>Commit</span><strong>${checkoutPending ? entry.details_inspection ? 'Unavailable locally' : waiting : entry.submodule_commit_id ? `<a href="#" class="commit-server-link" data-commit-id="${esc(entry.submodule_commit_id)}" data-submodule-path="${esc(entry.relative_path)}" title="Open this commit on the submodule's own server">${esc(entry.submodule_commit_id.slice(0, 8))} ↗</a>` : 'No commit'}</strong>${entry.submodule_commit_tags?.length ? `<span>Tags</span><strong class="spec-list">${tagListHtml(entry.submodule_commit_tags)}</strong>` : ''}<span>Message</span><strong>${commitSubjectHtml(entry.submodule_commit_subject || '—')}</strong>${specDetailRows(entry.submodule_commit_subject, ...(entry.submodule_commit_tags || []))}<span>Author</span><strong>${esc(entry.submodule_commit_author || '—')}</strong><span>Date</span><strong>${esc(entry.submodule_commit_date || '—')}</strong></div></div>` : ''}
    <div class="detail-section" id="entryLastCommitSection">${renderEntryLastCommitInner(entry)}</div></div>`;
  if (entry.kind === 'submodule') GitDrillDownSubmoduleLocation.render(refs.details.querySelector('[data-submodule-location]'), GitDrillDownSubmoduleLocation.localPath(state.repository?.path, entry.relative_path), 'Local path', copyText);
  refs.details.querySelectorAll('[data-detail-action]').forEach(button => {
    if (pending) {
      button.disabled = true; button.title = entry.details_error ? 'Details unavailable — select again to retry' : 'Checking current Git details';
      button.setAttribute('data-tooltip', button.title);
    }
    button.addEventListener('click', () => { if (button.disabled) return; Promise.resolve(handleDetailAction(button.dataset.detailAction, entry, button)).catch(error => handleError(error)); });
  });
  refs.details.querySelectorAll('[data-note-action]').forEach(button => button.addEventListener('click', () => { Promise.resolve(button.dataset.noteAction === 'delete' ? deleteEntryPersonalNote(entry) : editEntryPersonalNote(entry)).catch(error => handleError(error)); }));
  syncNavigationRefreshNotice();
}

function folderRestoreSourceRevision() {
  if (!refs.folderRestoreModeCommit.checked) return 'HEAD';
  return state.folderRestore?.selectedCommit || '';
}

function invalidateFolderRestorePreview() {
  const model = state.folderRestore;
  if (!model) return;
  model.previewRequest = (model.previewRequest || 0) + 1;
  model.preview = null;
  model.finishPreview?.();
  model.finishPreview = null;
  model.previewPending = false;
}

function changesForPathScope(scopePath) {
  const prefix = scopePath ? `${scopePath}/` : '';
  return (state.changes || []).filter(change => !scopePath || change.path === scopePath || change.path.startsWith(prefix));
}

function folderRestoreResultMessage(name, sourceLabel, remainingCount, isFile = false) {
  if (!remainingCount) return `${name}: restore finished. No local changes remain in this ${isFile ? 'file' : 'folder'}.`;
  if (sourceLabel === 'HEAD') {
    if (isFile) return `${name}: restore finished, but local changes still remain. Open “Working tree” to see what Git still reports.`;
    return `${name}: restore finished, but ${remainingCount} local change${remainingCount === 1 ? '' : 's'} still remain. Open “Folder changes” to see what Git still reports.`;
  }
  return `${name}: restored from ${sourceLabel}. ${remainingCount} local change${remainingCount === 1 ? '' : 's'} ${remainingCount === 1 ? 'is' : 'are'} expected until you commit this restored snapshot.`;
}

function updateFolderRestoreActionState() {
  const model = state.folderRestore;
  if (!model) return;
  const sourceRevision = folderRestoreSourceRevision();
  refs.confirmFolderRestore.disabled = !sourceRevision || model.loadingCommits || model.previewPending;
  refs.confirmFolderRestore.textContent = 'Restore';
}

function renderFolderRestoreCommits() {
  const model = state.folderRestore;
  if (!model) return;
  const start = model.compareStart;
  const comparisonStatus = refs.folderRestoreCommitPicker.querySelector('[data-restore-compare-status]');
  comparisonStatus.textContent = model.compareEnd && start ? `${start.id.slice(0, 8)} → ${model.compareEnd.id.slice(0, 8)} · 2 selected for comparison` : start ? `Compare start: ${start.id.slice(0, 8)} · Ctrl/Cmd-click a second commit` : 'Compare: set a start below, or Ctrl/Cmd-click two commits.';
  comparisonStatus.title = start ? `${start.id} · ${start.subject || 'No message'}` : 'Read-only comparison. No restore is performed.';
  refs.folderRestoreCommitPicker.querySelector('[data-restore-compare-clear]').hidden = !start;
  refs.folderRestoreCommitPicker.querySelector('[data-restore-compare-selected]').disabled = !start || !model.compareEnd;
  refs.refreshFolderRestoreCommits.disabled = model.loadingCommits;
  refs.loadOlderFolderRestoreCommits.hidden = !model.historyHasMore;
  refs.loadOlderFolderRestoreCommits.disabled = model.loadingCommits;
  refs.loadOlderFolderRestoreCommits.textContent = model.loadingCommits ? 'Loading…' : 'Load older';
  refs.folderRestoreHistoryStatus.textContent = model.historyError || (model.historyHead
    ? `${model.commits.length} shown · ${model.historyOffset} repository commits checked${model.historyHasMore ? ' · More history available' : ' · End of history'}`
    : 'History is checked in pages of up to 500 repository commits.');
  if (model.loadingCommits && !model.commits.length) {
    refs.folderRestoreCommitList.innerHTML = `<div class="folder-restore-empty"><i class="spinner"></i> Loading ${model.isFile ? 'file' : 'folder'} history…</div>`;
    return;
  }
  if (!model.commits.length) {
    refs.folderRestoreCommitList.innerHTML = `<div class="folder-restore-empty">${model.historyError ? 'History could not be loaded. Retry below.' : model.historyHasMore ? 'No matching commits in the loaded portion. Load older to continue searching.' : `No commits found for this ${model.isFile ? 'file path' : 'folder'}.`}</div>`;
    return;
  }
  refs.folderRestoreCommitList.innerHTML = model.commits.map(commit => {
    const selected = commit.id === model.selectedCommit;
    const isStart = start?.id === commit.id;
    const isEnd = model.compareEnd?.id === commit.id;
    return `<div class="folder-restore-commit-row ${isStart || isEnd ? 'compare-start' : ''}"><button type="button" class="folder-restore-commit ${selected ? 'selected' : ''}" data-folder-restore-commit="${esc(commit.id)}" aria-pressed="${selected}" title="Click to select this snapshot for restore · Ctrl/Cmd-click to select for comparison only"><span class="folder-restore-commit-marker" aria-hidden="true">${selected ? '●' : '○'}</span><span class="folder-restore-commit-content"><strong>${esc(commit.subject || 'No message')}</strong><span class="folder-restore-commit-meta">${isStart || isEnd ? `<b class="history-compare-side">${isStart ? 'LEFT' : 'RIGHT'}</b>` : ''}<code title="${esc(commit.id)}">${esc(commit.id.slice(0, 8))}</code><span>${esc(commit.author || 'Unknown')}</span><time>${esc(commit.date || '—')}</time></span></span></button><div class="folder-restore-compare-actions" aria-label="Read-only comparison"><button type="button" class="snapshot-download" data-restore-download="${esc(commit.id)}" title="Download this ${model.isFile ? 'file' : 'folder'} snapshot; no restore" aria-label="Download snapshot"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2v10m-4-4 4 4 4-4M3 13v4h14v-4"/></svg></button><button type="button" data-restore-compare-start="${esc(commit.id)}" aria-pressed="${isStart}" title="Set ${esc(commit.id.slice(0, 8))} as comparison start; does not change the restore selection">${isStart ? '✓ Start' : 'Set start'}</button>${start && !isStart ? `<button type="button" data-restore-compare-with="${esc(commit.id)}" title="Open Compare & Sync: ${esc(start.id.slice(0, 8))} → ${esc(commit.id.slice(0, 8))}. Nothing will be restored.">Compare</button>` : ''}</div></div>`;
  }).join('');
}

function setFolderRestoreCompareStart(commitId) {
  const model = state.folderRestore;
  if (!model || model.repositoryPath !== state.repository?.path) return;
  const commit = model.commits.find(item => item.id === commitId);
  if (!commit) return;
  model.compareStart = { id: commit.id, subject: commit.subject };
  model.compareEnd = null;
  renderFolderRestoreCommits();
}

function toggleFolderRestoreCompareCommit(commitId) {
  const model = state.folderRestore;
  if (!model || model.repositoryPath !== state.repository?.path || !model.commits.some(c => c.id === commitId)) return;
  const pair = ComparisonNavigation.selectCommitPair([model.compareStart?.id, model.compareEnd?.id].filter(Boolean), commitId, true);
  [model.compareStart, model.compareEnd] = pair.map(id => model.commits.find(c => c.id === id) || (model.compareStart?.id === id ? model.compareStart : model.compareEnd));
  renderFolderRestoreCommits();
  refs.folderRestoreCommitList.querySelector(`[data-folder-restore-commit="${commitId}"]`)?.focus?.();
}

async function compareFolderRestoreWithStart(commitId) {
  const model = state.folderRestore;
  if (!model || !refs.folderRestoreDialog.open || model.repositoryPath !== state.repository?.path) return;
  const start = model.compareStart?.id;
  if (!start || start === commitId || !model.commits.some(commit => commit.id === commitId)) return;
  // The history belongs to the restore repository, never a previously opened
  // submodule graph. Reuse the same read-only comparison as Branch Map.
  invalidateFolderRestorePreview();
  state.folderRestore = null;
  refs.folderRestoreDialog.close();
  if (model.isFile) await openFileHistoryCompare(model.targetRepositoryPath, model.targetPath, start, commitId);
  else await openRepositoryRevisionCompare(start, commitId, model.entry.relative_path, '');
}

function renderFolderRestorePreview(preview = state.folderRestore?.preview) {
  if (!preview) {
    refs.folderRestoreStagedNotice.hidden = true;
    refs.folderRestorePreview.innerHTML = '<p>Choose a restore source, then preview the exact scoped operation.</p>';
    updateFolderRestoreActionState();
    return;
  }
  const tracked = preview.tracked_changes || [];
  const staged = preview.staged_paths || [];
  refs.folderRestoreStagedNotice.hidden = !staged.length;
  refs.folderRestoreStagedNotice.textContent = staged.length ? `${staged.length} path${staged.length === 1 ? ' is' : 's are'} currently staged in this selection. Restore overwrites that staged snapshot too. Enable “Leave restored changes unstaged” below to remove this selection from staging; other paths stay unchanged.` : '';
  const clean = preview.clean_candidates || [];
  const trackedHtml = tracked.length
    ? `<ul>${tracked.slice(0, 40).map(change => `<li><b>${esc(change.status)}</b> ${esc(change.path)}</li>`).join('')}${tracked.length > 40 ? `<li>…and ${tracked.length - 40} more</li>` : ''}</ul>`
    : '<p>No tracked differences from this source were detected in the index or working tree at preview time.</p>';
  const cleanHtml = refs.folderRestoreClean.checked
    ? clean.length
      ? `<ul class="danger-list">${clean.slice(0, 40).map(path => `<li>${esc(path)}</li>`).join('')}${clean.length > 40 ? `<li>…and ${clean.length - 40} more</li>` : ''}</ul>`
      : '<p>No extra items detected now. Clean also removes items made untracked by restore.</p>'
    : '<p>Clean folder is off. Untracked files will be left in place.</p>';
  refs.folderRestorePreview.innerHTML = `<div class="folder-restore-preview-card"><span>SOURCE</span><strong>${esc(preview.source_revision === 'HEAD' ? 'HEAD' : preview.source_id.slice(0, 8))} · ${commitSubjectHtml(preview.source_subject || 'No message')}</strong><small>${esc(preview.source_author || 'Unknown')} · ${esc(preview.source_date || '—')}</small></div><div class="folder-restore-preview-grid"><section><h4>Tracked paths to restore</h4><p>Index or working-tree differences relative to the source. Restore replaces both with that snapshot.</p>${trackedHtml}</section>${state.folderRestore?.isFile ? '' : `<section><h4>Untracked clean preview</h4>${cleanHtml}</section>`}</div>`;
  updateFolderRestoreActionState();
}

async function loadFolderRestoreCommits(append = false) {
  const model = state.folderRestore;
  if (!model || model.repositoryPath !== state.repository?.path || !invoke || model.loadingCommits) return;
  append = append === true;
  if (append && !model.historyHasMore) return;
  const repositoryPath = state.repository.path;
  const request = (model.historyRequest || 0) + 1;
  model.historyRequest = request;
  const stillCurrent = () => state.folderRestore === model && state.repository?.path === repositoryPath && model.historyRequest === request;
  if (!append) { invalidateFolderRestorePreview(); renderFolderRestorePreview(null); }
  model.historyError = '';
  model.loadingCommits = true;
  renderFolderRestoreCommits();
  updateFolderRestoreActionState();
  try {
    const page = await invoke('restore_path_history', { repositoryPath: model.targetRepositoryPath, relativePath: model.targetPath, headId: append ? model.historyHead : null, offset: append ? model.historyOffset : 0 });
    if (!stillCurrent()) return;
    const previous = append ? model.commits : [];
    const knownIds = new Set(previous.map(commit => commit.id));
    model.commits = previous.concat((page.commits || []).filter(commit => !knownIds.has(commit.id)));
    model.historyHead = page.head_id;
    model.historyOffset = page.next_offset;
    model.historyHasMore = page.has_more;
    if (!model.commits.some(commit => commit.id === model.selectedCommit)) model.selectedCommit = model.commits[0]?.id || '';
  } catch (error) {
    if (stillCurrent()) model.historyError = `Could not load history: ${String(error)}. Retry with ${append ? 'Load older' : 'Refresh'}.`;
  } finally {
    if (stillCurrent()) {
      model.loadingCommits = false;
      renderFolderRestoreCommits();
      updateFolderRestoreActionState();
    }
  }
}

function openFolderRestoreDialog(entry) {
  const isFile = ['file', 'deleted'].includes(entry.kind) && entry.tracked;
  if (entry.kind !== 'folder' && !isFile) return;
  invalidateFolderRestorePreview();
  // Keep the Explorer owner for stale-response guards; run file operations in
  // the file's own repository, with a path relative to that repository.
  const submodulePath = isFile ? submoduleBoundaryFor(entry.relative_path) || '' : '';
  const targetRepositoryPath = ComparisonNavigation.origin(state.repository, '', submodulePath).repositoryPath;
  const targetPath = submodulePath ? innerPathForSubmodule(submodulePath, entry.relative_path) : entry.relative_path;
  state.folderRestore = { repositoryPath: state.repository.path, targetRepositoryPath, targetPath, entry, isFile, commits: [], selectedCommit: '', compareStart: null, compareEnd: null, loadingCommits: false, preview: null };
  const kind = isFile ? 'file' : 'folder';
  refs.folderRestoreDialog.querySelector('[data-restore-title]').textContent = `Restore ${kind}`;
  refs.folderRestoreDialog.querySelector('[data-restore-kind]').textContent = kind.toUpperCase();
  refs.folderRestoreDialog.querySelector('[data-restore-head-help]').textContent = `Discard local tracked changes in this ${kind} and match the current committed version.`;
  refs.folderRestoreDialog.querySelector('[data-restore-commit-help]').textContent = `Bring this ${kind}'s snapshot from a previous commit into the current branch.`;
  refs.folderRestoreDialog.querySelector('[data-restore-history-title]').textContent = `COMMITS TOUCHING THIS ${kind.toUpperCase()}`;
  refs.folderRestoreDialog.querySelector('[data-restore-history-help]').hidden = !isFile;
  refs.folderRestorePath.textContent = entry.relative_path;
  refs.folderRestorePath.title = entry.relative_path;
  refs.folderRestoreSubtitle.textContent = `Restore index + working tree for this ${kind} only${submodulePath ? ` in ${submodulePath}` : ''}. Branch and HEAD stay unchanged.`;
  refs.folderRestoreModeHead.checked = true;
  refs.folderRestoreModeCommit.checked = false;
  refs.folderRestoreCommitPicker.hidden = true;
  refs.folderRestoreClean.checked = !isFile;
  refs.folderRestoreUnstage.checked = false;
  refs.folderRestoreStagedNotice.hidden = true;
  refs.folderRestoreClean.closest('label').hidden = isFile;
  refs.folderRestoreStatus.textContent = '';
  renderFolderRestoreCommits();
  renderFolderRestorePreview(null);
  refs.folderRestoreDialog.showModal();
}

async function previewFolderRestore() {
  const model = state.folderRestore;
  if (!model || model.repositoryPath !== state.repository?.path) return;
  const sourceRevision = folderRestoreSourceRevision();
  if (!sourceRevision) { refs.folderRestoreStatus.textContent = 'Choose a commit first.'; return; }
  invalidateFolderRestorePreview();
  const request = model.previewRequest;
  const repositoryPath = state.repository.path;
  const cleanUntracked = refs.folderRestoreClean.checked;
  const stillCurrent = () => state.folderRestore === model && state.repository?.path === repositoryPath
    && model.previewRequest === request && folderRestoreSourceRevision() === sourceRevision
    && refs.folderRestoreClean.checked === cleanUntracked;
  if (!invoke) {
    model.preview = { folder: model.entry.relative_path, source_revision: sourceRevision, source_id: sourceRevision, source_subject: 'Preview only', source_author: 'Git DrillDown', source_date: '', tracked_changes: [], clean_candidates: [] };
    renderFolderRestorePreview();
    return;
  }
  const finishPreviewButton = beginButtonOperation(refs.previewFolderRestore, 'Previewing…');
  model.finishPreview = finishPreviewButton;
  model.previewPending = true;
  refs.confirmFolderRestore.disabled = true;
  refs.folderRestoreStatus.textContent = 'Preparing safe preview…';
  status(`Previewing restore for ${model.entry.name}…`, 'busy');
  try {
    const preview = await invoke('preview_folder_restore', { repositoryPath: model.targetRepositoryPath, relativePath: model.targetPath, sourceRevision, cleanUntracked: refs.folderRestoreClean.checked, itemKind: model.isFile ? 'file' : 'folder' });
    if (!stillCurrent()) return;
    model.preview = preview;
    refs.folderRestoreStatus.textContent = 'Preview ready. Review the scope before restoring.';
    renderFolderRestorePreview();
    status(`${model.entry.name}: restore preview ready`);
  } catch (error) {
    if (!stillCurrent()) return;
    model.preview = null;
    renderFolderRestorePreview(null);
    refs.folderRestoreStatus.textContent = String(error);
    status(`Restore preview failed for ${model.entry.name}`, 'error');
  } finally {
    if (model.finishPreview === finishPreviewButton) {
      finishPreviewButton();
      model.finishPreview = null;
      model.previewPending = false;
    }
    if (state.folderRestore === model) updateFolderRestoreActionState();
  }
}

async function confirmFolderRestore() {
  const model = state.folderRestore;
  if (!model || model.repositoryPath !== state.repository?.path) return;
  const repositoryPath = state.repository.path;
  const finishConfirmButton = beginButtonOperation(refs.confirmFolderRestore, model.preview ? 'Restoring…' : 'Previewing…');
  if (!model.preview) {
    refs.folderRestoreStatus.textContent = 'Preparing preview before restore…';
    await previewFolderRestore();
    if (!model.preview) { finishConfirmButton(); updateFolderRestoreActionState(); return; }
  }
  const preview = model.preview;
  const leaveUnstaged = refs.folderRestoreUnstage.checked;
  const cleanFolder = !model.isFile && refs.folderRestoreClean.checked;
  const stillCurrent = () => state.folderRestore === model && state.repository?.path === repositoryPath
    && model.preview === preview && folderRestoreSourceRevision() === preview.source_revision
    && refs.folderRestoreUnstage.checked === leaveUnstaged
    && (!model.isFile && refs.folderRestoreClean.checked) === cleanFolder;
  if (!stillCurrent()) { finishConfirmButton(); updateFolderRestoreActionState(); return; }
  const cleanPaths = !model.isFile && refs.folderRestoreClean.checked ? (model.preview.clean_candidates || []) : [];
  const sourceLabel = refs.folderRestoreModeCommit.checked ? model.preview.source_id.slice(0, 8) : 'HEAD';
  const cleanNote = cleanFolder ? `\n\nClean is ON: permanently delete ALL extra items in this folder after restore, including ignored files and obsolete nested repositories, even if they were previously tracked. This cannot be undone by Git. Submodules retained by the source keep their existing restore behavior; Clean does not recursively clean their contents.${cleanPaths.length ? `\n\nDetected extra items:\n${cleanPaths.slice(0, 12).join('\n')}${cleanPaths.length > 12 ? `\n…and ${cleanPaths.length - 12} more` : ''}` : ''}` : '';
  const restoreLabel = model.isFile ? 'Restore file' : 'Restore folder';
  const stagingNote = `${preview.staged_paths?.length ? `\n\nWarning: ${preview.staged_paths.length} selected path(s) are currently staged.` : ''}\n\n${leaveUnstaged ? 'After restore, this selection will be removed from staging. Restored content stays on disk; differences from HEAD remain unstaged.' : 'The restored snapshot will also be written to staging. When restoring HEAD, the selected staged changes are removed; an older snapshot can create staged changes.'}`;
  const ok = await customConfirm(`This will replace only:\n${model.entry.relative_path}\n\nSource: ${sourceLabel} — ${model.preview.source_subject}\n\nLocal staged and unstaged changes in this ${model.isFile ? 'file' : 'folder'} will be overwritten. Index and working tree will both be updated. HEAD, branch and other paths stay unchanged.${stagingNote}${cleanNote}`, { title: restoreLabel, danger: true, okLabel: restoreLabel });
  if (!ok || !stillCurrent()) { finishConfirmButton(); updateFolderRestoreActionState(); return; }
  if (!invoke) { finishConfirmButton(); refs.folderRestoreDialog.close(); status(`Preview: restore ${model.entry.relative_path}`); return; }
  const restoredPath = model.entry.relative_path;
  const restoredName = model.entry.name;
  refs.confirmFolderRestore.innerHTML = '<i class="spinner" aria-hidden="true"></i><span>Restoring…</span>';
  refs.confirmFolderRestore.setAttribute('aria-label', 'Restoring…');
  refs.confirmFolderRestore.title = 'Restoring…';
  refs.folderRestoreStatus.textContent = `Restoring selected ${model.isFile ? 'file' : 'folder'}…`;
  status(`Restoring ${restoredName} from ${sourceLabel}…`, 'busy');
  try {
    await invoke('restore_folder', { repositoryPath: model.targetRepositoryPath, relativePath: model.targetPath, sourceRevision: model.preview.source_id, cleanPaths, itemKind: model.isFile ? 'file' : 'folder', leaveUnstaged, cleanFolder });
    refs.folderRestoreDialog.close();
    const reopenPath = state.currentPath;
    directoryCache.clear();
    const refreshStarted = performance.now();
    await refreshStatusAndFolder(state.repository.path, reopenPath);
    jsPerfLog('restoreFolder refreshStatusAndFolder', performance.now() - refreshStarted);
    const freshEntry = state.entries.find(entry => entry.relative_path === restoredPath);
    if (freshEntry) await selectEntry(restoredPath);
    const insideSubmodule = model.targetRepositoryPath !== model.repositoryPath;
    const remainingCount = insideSubmodule ? 0 : changesForPathScope(restoredPath).length;
    // Parent status reports the gitlink, not the child's individual file state.
    const message = insideSubmodule ? `${restoredName}: restored from ${sourceLabel} in its submodule. The submodule HEAD and parent reference stay unchanged.`
      : folderRestoreResultMessage(restoredName, sourceLabel, remainingCount, model.isFile);
    status(message, sourceLabel === 'HEAD' && remainingCount ? 'error' : '');
    showOperationToast(`${message}${leaveUnstaged ? '\nThis selection was removed from staging.' : ''}\nNothing was committed or pushed.`, sourceLabel === 'HEAD' && remainingCount ? 'error' : 'success');
  } catch (error) {
    refs.folderRestoreStatus.textContent = String(error);
    handleError(error);
    try {
      await requestRepositoryStatusRefresh(state.repository.path, { reason: 'folder-restore-recovery' });
      render();
    } catch (_) {}
  } finally {
    finishConfirmButton();
    updateFolderRestoreActionState();
  }
}

async function initializeSubmodule(entry, button = null, repair = false) {
  if (!state.repository || entry?.kind !== 'submodule') return;
  const repositoryPath = state.repository.path;
  const relativePath = entry.relative_path;
  if (repair) {
    if (entry.submodule_recovery?.action !== 'repair') return;
    if (!await customConfirm(`Reconnect ${relativePath} to its stored Git data?\n\nOnly the missing .git link will be created. Files, staged changes and the stored commit will stay in place.`,
      { title: 'Repair Git link', okLabel: 'Reconnect' }) || state.repository?.path !== repositoryPath) return;
  }
  const finishButton = button ? beginButtonOperation(button, repair ? 'Reconnecting…' : 'Initializing…') : () => {};
  const success = repair ? `Git link restored for ${entry.name}.` : `Submodule ${entry.name} initialized.`;
  try {
    status(repair ? `Reconnecting ${relativePath}…` : `Initializing submodule ${relativePath}…`, 'busy');
    let failure = '';
    try {
      if (repair) await invoke('repair_submodule_link', { repositoryPath, relativePath, expected: entry.submodule_recovery.expected });
      else await invoke('init_submodule', { repositoryPath, relativePath: entry.relative_path });
    } catch (error) { failure = String(error); }
    if (state.repository?.path !== repositoryPath) return;
    if (!failure || /incomplete|new Git link/i.test(failure)) {
      directoryCache.clear();
      try {
        await refreshStatusAndFolder(repositoryPath, state.currentPath);
        if (state.repository?.path === repositoryPath && state.selectedEntry?.relative_path === relativePath) await selectEntry(relativePath);
      } catch (_) {
        failure ||= `${success} Status could not be refreshed. Use Refresh.`;
      }
    }
    if (state.repository?.path !== repositoryPath) return;
    status(failure || success, failure ? 'error' : undefined);
    showOperationToast(failure || success, failure ? 'error' : 'success');
  } finally { finishButton(); }
}

async function openSubmoduleAsFullRepository(entry, button = null, options = {}) {
  if (!state.repository || entry?.kind !== 'submodule') return;
  if (entry.submodule_initialized === false) {
    const message = `${entry.name} is not initialized yet. Initialize it first, then open it as a full repository.`;
    status(message, 'error'); showOperationToast(message, 'error');
    return;
  }
  if (!invoke) return status(`Preview: open ${entry.name} as a full repository`);
  const parentRepository = state.repository;
  const finishButton = button ? beginButtonOperation(button, 'Opening…') : () => {};
  try {
    status(`Opening ${entry.name} as a full repository…`, 'busy');
    const target = options.target || await invoke('resolve_submodule_repository', { repositoryPath: parentRepository.path, relativePath: entry.relative_path });
    await flushPendingTogglesNow({}, 'the Stage operation');
    if (state.repository?.path !== parentRepository.path) return false;
    await rememberParentReturn(target);
    if (state.repository?.path !== parentRepository.path) return false;
    await openRepositoryFast(target.path, {
      origin: {
        repositoryPath: target.path,
        repositoryName: target.name,
        parentPath: target.parent_path,
        parentName: target.parent_name,
        submodulePath: target.submodule_path,
        submoduleName: target.submodule_name,
      },
    });
    const message = `${target.name} is now open as a full repository. The parent gitlink was not changed.`;
    if (!options.silent) { status(message); showOperationToast(message, 'success'); }
    return true;
  } catch (error) {
    const message = handleError(error);
    showOperationToast(`Could not open submodule as repository: ${message}`, 'error');
    return false;
  } finally {
    finishButton();
  }
}

async function handleDetailAction(action, entry, button) {
  if (action === 'edit') return openEditor(entry);
  if (action === 'open' && entry.kind === 'submodule' && entry.submodule_initialized === false) return selectEntry(entry.relative_path);
  if (action === 'open') return openDirectory(entry.relative_path);
  // "View history" for a submodule used to run path_history against the
  // *parent* repository, scoped to the submodule's own path — which shows
  // which PARENT commits touched the gitlink pointer, not the submodule's
  // own branches/commits at all. That's a real, different, narrower
  // question nobody was actually asking here; what "View history" on a
  // submodule row means is its own branch map, same as the dedicated
  // "Submodule Branch Map" button already gives. Rather than leave two
  // identically-behaving buttons on the same row, "View history" itself is
  // hidden for a submodule entry (see the context-actions template above) —
  // this branch stays only as a defensive fallback in case something else
  // still dispatches 'history' for a submodule.
  if (action === 'history') return entry.kind === 'submodule' ? openSubmoduleGraph(entry) : showSelectedHistory();
  if (action === 'folderhistory') return openFolderComparisonHistory(entry);
  if (action === 'commit') return openScopeCommit();
  if (action === 'restorefolder') return openFolderRestoreDialog(entry);
  if (action === 'versions') return await openSubmoduleMenu(entry, innerWidth - 480, 110);
  if (action === 'subcompare') return openSubmoduleCompareFromEntry(entry, { presetCurrentRight: true });
  if (action === 'subgraph') return openSubmoduleGraph(entry);
  if (action === 'subrefchanges') return showSubmoduleReferenceChanges(entry);
  // A submodule isn't a folder inside the parent — "Open on server" on one
  // must go to the submodule's own repository (a sibling of the parent when
  // its .gitmodules URL is relative), never <parent-url>/tree/…/<path>. For a
  // submodule this behaves identically to the dedicated "Open submodule
  // repository ↗" button below, so "Open on server" itself is hidden there
  // (see the context-actions template above) rather than leave two
  // identical buttons on the same row; this branch stays only as a
  // defensive fallback.
  if (action === 'server') return openEntryOnServer(entry, entry.kind === 'submodule');
  if (action === 'subserver') return openEntryOnServer(entry, true);
  if (action === 'subopenfull') return openSubmoduleAsFullRepository(entry, button);
  if (action === 'subinit') return initializeSubmodule(entry, button);
  if (action === 'subrepair') return initializeSubmodule(entry, button, true);
  if (action === 'subinspectserver') return openSubmoduleMenu(entry, innerWidth - 480, 110, true);
  if (action === 'location') return replaceSubmoduleLocation(entry);
  if (action === 'delete') return deleteEntry(entry, button);
  if (action === 'utrud') return runUtrud(entry);
  if (action === 'compare') return compareEntryWithRemote(entry);
  if (action === 'subcommit') return commitSubmoduleChanges(entry);
  if (action === 'stashwork') return stashWork();
  if (action === 'substash') return stashSubmoduleWork(entry);
  if (action === 'substashes') return showSubmoduleStashes(entry);
  if (action === 'subreset') return resetSubmodule(entry);
  if (action === 'subpull') return pullSubmodule(entry);
  if (action === 'submerge') return openMergeBranchDialog(mergeTargetForSubmodule(entry));
  if (action === 'subpush') return pushSubmodule(entry);
  if (action === 'subforcepush') return forcePushSubmodule(entry);
  if (action === 'subfetch') return fetchSubmodule(entry);
  if (action === 'subnewbranch') return createSubmoduleBranch(entry);
  if (['head','stage','unstage'].includes(action)) return runEntryFileAction(entry, action);
  if (action === 'stashfile') return stashOneFile(entry.relative_path);
}

async function runUtrud(entry) {
  if (!['folder','submodule'].includes(entry.kind)) return;
  if (!invoke) return status(`Preview: launch UTRUD for ${entry.relative_path}`);
  try { const detail = await invoke('run_utrud', { repositoryPath: state.repository.path, relativePath: entry.relative_path }); status(detail); showOperationToast(detail, 'success'); }
  catch (error) { handleError(error); }
}

async function createSubmoduleBranch(entry) {
  if (entry.kind !== 'submodule') return;
  openNewBranchDialog(entry);
}

// Submodule-tag-creation report, point 4: reads submoduleMenuData (already
// loaded to open the version-selector popup this is triggered from) for the
// current branch/detached state and target SHA, instead of a fresh backend
// call — that data is already exactly current, and this dialog only ever
// opens right after it was fetched.
function openCreateSubmoduleTagDialog(entry, targetRevision = '', targetSubject = '') {
  if (entry.kind !== 'submodule' || !submoduleMenuData) return;
  state.newTagTarget = entry;
  state.newTagRevision = targetRevision || submoduleMenuData.current_revision;
  $('#newTagSubmoduleName').textContent = `${entry.name} (submodule)`;
  const isCurrent = state.newTagRevision === submoduleMenuData.current_revision;
  const branchState = isCurrent ? (submoduleMenuData.current_branch ? `active branch ⑂ ${submoduleMenuData.current_branch}` : 'active detached HEAD') : 'selected from History';
  $('#newTagContext').textContent = `${branchState} · tag will point to ${state.newTagRevision.slice(0, 8)}${targetSubject ? ` · ${targetSubject}` : ''}`;
  $('#newTagDirtyNotice').hidden = !entry.status;
  $('#newTagName').value = ''; $('#newTagMessage').value = ''; $('#newTagPush').checked = false;
  $('#newTagStatus').textContent = ''; $('#confirmNewTag').disabled = true;
  $('#newTagDialog').showModal();
  $('#newTagName').focus();
}
$('#newTagName').addEventListener('input', () => { $('#confirmNewTag').disabled = !$('#newTagName').value.trim(); });
$('#confirmNewTag').addEventListener('click', async () => {
  const target = state.newTagTarget; if (!target) return;
  const name = $('#newTagName').value.trim(); if (!name) return;
  const confirmButton = $('#confirmNewTag');
  confirmButton.disabled = true; confirmButton.textContent = 'Creating…';
  try {
    const result = await invoke('create_submodule_tag', { repositoryPath: state.repository.path, relativePath: target.relative_path, tagName: name, message: $('#newTagMessage').value.trim(), push: $('#newTagPush').checked, targetRevision: state.newTagRevision || null });
    $('#newTagDialog').close();
    directoryCache.clear(); if (state.selectedEntry?.relative_path === target.relative_path) await selectEntry(target.relative_path);
    if (!refs.submoduleMenu.hidden && submoduleMenuEntry?.relative_path === target.relative_path) await refreshSubmoduleMenu();
    const pushNote = !$('#newTagPush').checked ? '' : result.pushed ? ` ${result.push_detail}` : ` Not pushed: ${result.push_detail}`;
    const msg = `${target.name}: tag "${name}" created at ${result.target.slice(0, 8)} (${result.annotated ? 'annotated' : 'lightweight'}).${pushNote}`;
    status(msg); showOperationToast(msg, !$('#newTagPush').checked || result.pushed ? 'success' : '');
  } catch (error) { $('#newTagStatus').textContent = String(error); confirmButton.disabled = false; }
  finally { confirmButton.textContent = 'Create tag'; }
});

async function openEntryOnServer(entry, submodule) {
  if (!invoke) return status(`Preview: open ${entry.name} on server`);
  try {
    if (submodule) {
      await invoke('open_submodule_on_server', { repositoryPath: state.repository.path, relativePath: entry.relative_path });
    } else await invoke('open_repository_item', { repositoryPath: state.repository.path, relativePath: entry.relative_path, kind: entry.kind });
  } catch (error) { handleError(error); }
}

async function replaceSubmoduleLocation(entry) {
  const suggestedUrl = portableSubmoduleUrl(entry.submodule_url || '');
  const url = await customPrompt(`Portable .gitmodules URL for submodule ${entry.name}:`, suggestedUrl, { title: 'Fix or replace repository URL' });
  if (!url || url.trim() === (entry.submodule_url || '')) return;
  if (!await customConfirm(`Update the source for ${entry.relative_path}?\n\n.gitmodules keeps the portable URL. The submodule's local origin is resolved from the parent repository, then fetched.`, { title: 'Fix or replace repository URL', danger: true, okLabel: 'Update URL' })) return;
  if (!invoke) return status(`Preview: change submodule URL to ${url.trim()}`);
  try { status('Changing submodule repository and fetching refs…', 'busy'); await invoke('change_submodule_url', { repositoryPath: state.repository.path, relativePath: entry.relative_path, url: url.trim() }); const folder = state.currentPath; directoryCache.clear(); await loadRepository(state.repository.path, { reopenPath: folder }); status(`${entry.name}: repository location updated`); }
  catch (error) { handleError(error); }
}

async function commitSubmoduleChanges(entry) {
  if (entry.kind !== 'submodule') return;
  const repositoryPath = state.repository.path;
  const message = await customPrompt(`Commit message for changes in ${entry.name}:`, refs.defaultCommitMessage.value.trim(), {
    title: 'Commit submodule', okLabel: 'Commit', multiline: true, polarionContext: submoduleCommitReferenceContext(entry),
    blockingReason: !entry.submodule_current_branch
      ? 'Detached HEAD — you can inspect the commit message and StructDoc references here, but committing requires a local branch. Close this dialog and use Create branch here… or Change version to switch to a branch. Your local files are unchanged.' : '',
  });
  if (!message?.trim()) return;
  if (!entry.submodule_current_branch) return; // Inspection-only on detached HEAD; backend also verifies the live checkout.
  if (state.repository?.path !== repositoryPath) return;
  if (!invoke) return status(`Preview: committed changes in ${entry.name}`);
  const generation = repoOpenGeneration;
  try {
    status(`Committing changes in ${entry.name}…`, 'busy');
    // Push-submodule-workflow report, point 1: "Commit submodule" creates
    // only a local commit — it must not automatically push (also_push:
    // false). This used to also silently create a parent commit right here
    // regardless, whether or not anything had been pushed anywhere — exactly
    // how "Publish main project" could end up shipping a gitlink that
    // pointed at a commit that only ever existed on this machine. Push
    // remains its own separate, explicit action ("Push submodule").
    const result = await invoke('commit_submodule', { repositoryPath, relativePath: entry.relative_path, message: message.trim(), alsoPush: false });
    if (state.repository?.path !== repositoryPath || generation !== repoOpenGeneration) return;
    directoryCache.clear();
    if (!await refreshAfterCompletedAction(repositoryPath, `${entry.name}: commit succeeded inside the submodule. Do not repeat the commit.`, { reopenPath: state.currentPath })) return;
    const successMsg = `${entry.name}: committed inside the submodule. ${result.push_detail}`;
    status(successMsg); showOperationToast(successMsg);
  }
  catch (error) { const message2 = handleError(error); showOperationToast(`Commit failed: ${message2}`, 'error'); }
}

async function resetSubmodule(entry) {
  if (entry.kind !== 'submodule') return;
  const repositoryPath = state.repository.path;
  const choice = { label: 'Use parent HEAD and remove only this submodule pointer from staging', checked: false };
  const staged = (state.changes || []).some(change => change.path === entry.relative_path && change.staged);
  const confirmed = await customConfirm(`Restore "${entry.name}" to the exact commit recorded by the parent project?\n\n${staged ? 'Warning: this submodule pointer is currently staged.\n' : ''}By default, the source is the parent INDEX, including a staged version change. Select the option below to use the parent’s committed HEAD instead and unstage only this pointer. Staged files INSIDE the submodule will be discarded in either case.\n\nThis discards dirty edits, staged files and local-only commits, deletes untracked and ignored files, and leaves the submodule in detached HEAD. It does NOT make a local branch match origin. This cannot be undone from here.`, { title: 'Restore project version', okLabel: 'Restore project version', danger: true, checkbox: choice });
  if (!confirmed) return;
  if (state.repository?.path !== repositoryPath) return;
  if (!invoke) return status(`Preview: reset ${entry.name}`);
  try {
    status(`Restoring the project-recorded version of ${entry.name}…`, 'busy');
    await invoke('reset_submodule', { repositoryPath, relativePath: entry.relative_path, useParentHead: choice.checked });
    directoryCache.clear(); await loadRepository(state.repository.path, { reopenPath: state.currentPath });
    const successMsg = `${entry.name}: restored to the parent ${choice.checked ? 'HEAD; the selected pointer was unstaged' : 'index version; parent staging was preserved'} (detached HEAD). Local changes were discarded; no branch was matched to origin.`;
    status(successMsg); showOperationToast(successMsg, 'success');
  }
  catch (error) { const message2 = handleError(error); showOperationToast(`Reset failed: ${message2}`, 'error'); }
}

async function pullSubmodule(entry) {
  if (entry.kind !== 'submodule') return;
  if (!invoke) return status(`Preview: pulled ${entry.name}`);
  try {
    status(`Pulling ${entry.name} from its remote…`, 'busy');
    await invoke('pull_submodule', { repositoryPath: state.repository.path, relativePath: entry.relative_path });
    directoryCache.clear(); await loadRepository(state.repository.path, { reopenPath: state.currentPath });
    if (state.selectedEntry?.relative_path === entry.relative_path) await selectEntry(entry.relative_path);
    const successMsg = `${entry.name}: pulled the latest commits from its remote (fast-forward).`;
    status(successMsg); showOperationToast(successMsg, 'success');
  }
  catch (error) {
    const message = handleError(error);
    if (String(error).toLowerCase().includes('diverged')) {
      showOperationToast(`${message}\nKeep both histories with “Merge branch…”, or deliberately replace the local branch with the remote version via “Change version” → “Replace with remote…”.`, 'error');
    } else { showOperationToast(message, 'error'); }
  }
}

// ---- Merge & conflict resolution -----------------------------------------
// Works identically for the main repository and for a submodule — a submodule
// is just another repository at a different path, addressed the same way the
// rest of the app already does: (parent repositoryPath, submodule targetPath).
function mergeTargetForMain() { return { targetPath: '', label: state.repository.current_branch || 'current branch', isSubmodule: false }; }
function mergeTargetForSubmodule(entry) { return { targetPath: entry.relative_path, label: entry.name, isSubmodule: true }; }

let mergePreviewPanel = null;
function openMergePreview(target, sourceRef, expectedIncoming = null) {
  if (!state.repository || !sourceRef) return;
  const context = { owner:state.repository.path, generation:repoOpenGeneration,
    graphPath:state.view==='graph' ? activeGraphData().path : null };
  if (!mergePreviewPanel) mergePreviewPanel = MergePreview.create({
    dialog:$('#mergePreviewDialog'),
    invoke:(command,args)=>invoke ? invoke(command,args) : Promise.reject('Merge preview is available in the desktop application.'),
    current:c=>!!c && state.repository?.path===c.owner && repoOpenGeneration===c.generation &&
      (!c.graphPath || state.view==='graph' && activeGraphData().path===c.graphPath),
    onFile:openMergePreviewFile,
  });
  return mergePreviewPanel.open({repositoryPath:context.owner,targetPath:target.targetPath,sourceRef,expectedIncoming},context);
}

async function openMergePreviewFile(report, item, pair, isCurrent) {
  const selected=MergePreview.comparison(item,report,pair); if(!selected || !isCurrent())return;
  const row={name:item.path,relative_path:item.path};
  state.comparingRow=row;
  const guard=openFileCompareGuard();
  const valid=()=>guard() && isCurrent() && state.comparingRow===row && refs.compareDialog.open;
  refs.compareTitle.textContent=item.path;
  refs.compareSubtitle.textContent=`Merge preview · ${selected.label} · ${selected.description}`;
  refs.localCompare.textContent=refs.remoteCompare.textContent='Loading…';
  resetCompareDiffNavigation();
  setCompareReadOnly(true,`Read-only · local edits excluded.${item.outcome==='conflict' ? ' Unresolved conflict: there is no final result yet.' : ''}`);
  const versionLabel = (label,version) => label + (!version ? ' · Absent' :
    (label==='Proposed merge result' ? ` · object ${version.oid.slice(0,10)}` : '') +
    (version.mode===0o100755 ? ' · Executable' : version.mode===0o120000 ? ' · Symlink' : ''));
  setCompareHeadLabels(versionLabel(selected.leftLabel,selected.left),versionLabel(selected.rightLabel,selected.right));
  refs.compareDialog.querySelectorAll('.compare-head span').forEach((label,index)=>{
    const version=index===0 ? selected.left : selected.right;
    label.title=version ? `${label.textContent}\nFile object: ${version.oid}\nMode: ${version.mode.toString(8)}\nPath: ${version.path}` : label.textContent;
  });
  refs.compareDialog.showModal();
  try {
    const contents=await invoke('merge_preview_contents',{repositoryPath:report.repository_path,versions:[selected.left,selected.right]});
    if(!valid())return;
    jsPerfLog(`merge_preview_diff: pair=${pair} current=${report.current_revision} incoming=${report.incoming_revision} left=${selected.left?.oid || 'absent'} right=${selected.right?.oid || 'absent'} left_mode=${selected.left?.mode || 0} right_mode=${selected.right?.mode || 0} identical=${selected.identical} text_equal=${contents[0].content!==null && contents[0].content===contents[1].content} readable=${contents.map(c=>c.content!==null).join(',')}`,0);
    const versions = [selected.left, selected.right];
    const snapshot = {
      relative_path: item.path, local_exists: !!selected.left, remote_exists: !!selected.right,
      local_encoding: contents[0].encoding, remote_encoding: contents[1].encoding,
      download_sources: versions.map(version => version ? {
        kind: 'blob', repository_path: report.repository_path, oid: version.oid,
        name: version.path.split('/').pop(),
      } : { kind: 'missing' }),
    };
    if (contents.some(side => side.content === null)) {
      const notes = contents.flatMap((side, index) => side.content === null ? [`${index ? selected.rightLabel : selected.leftLabel}: ${side.note}`] : []);
      showComparisonPreviewUnavailable(notes.join('\n'), snapshot);
      return;
    }
    renderComparisonContents(contents[0].content, contents[1].content, snapshot);
    // Text alone cannot express adding/deleting an empty file or a chmod/type
    // change. Keep that distinction visible even when there are zero hunks.
    if(contents[0].content===contents[1].content) {
      const explanation = selected.identical ? 'The selected versions are identical.' :
        !selected.left ? 'An empty file is added; there are no text lines to highlight.' :
        !selected.right ? 'An empty file is removed; there are no text lines to highlight.' :
        selected.left.mode!==selected.right.mode ? 'File mode/type changes; the text content is identical.' :
        state.compareRendered?.encodingChanged ? 'Same text · different encodings' : 'The text content is identical.';
      setCompareActionStatus(explanation,'busy');
      refs.compareDiffStatus.textContent='No text differences · see version details';
    }
  }catch(error){if(valid()){resetCompareDiffNavigation('Could not load preview contents.');refs.localCompare.textContent=String(error);refs.remoteCompare.textContent='';}}
}

$('#previewMergeBranch').addEventListener('click',()=>openMergePreview(state.mergeTarget || mergeTargetForMain(),refs.mergeBranchSource.value));

function updateMergeDirectionPreview() {
  const source = refs.mergeBranchSource.value;
  const target = refs.mergeBranchCurrent.value || state.mergeTarget?.label || 'current branch';
  refs.mergeBranchStatus.textContent = source ? `Direction: ${source} → ${target}. The current branch is the only branch changed; nothing is pushed.` : '';
}

async function openMergeBranchDialog(target, preselectedSource = '') {
  state.mergeTarget = target;
  refs.mergeBranchCurrent.value = target.label;
  refs.mergeBranchSubtitle.textContent = target.isSubmodule ? `Merge a branch into "${target.label}" (submodule).` : "Bring another branch's commits into your current branch.";
  refs.mergeBranchStatus.textContent = '';
  refs.confirmMergeBranch.disabled = false; refs.confirmMergeBranch.textContent = 'Merge';
  if (!invoke) { refs.mergeBranchSource.innerHTML = '<option value="main">main</option>'; refs.mergeBranchDialog.showModal(); return; }
  try {
    const branches = target.isSubmodule
      ? (await invoke('submodule_repository', { repositoryPath: state.repository.path, relativePath: target.targetPath })).branches
      : state.branches;
    if (target.isSubmodule) {
      const current = branches.find(branch => branch.current);
      const currentName = current?.name || 'detached HEAD';
      refs.mergeBranchCurrent.value = `${currentName} · ${target.label}`;
      refs.mergeBranchSubtitle.textContent = `Merge a branch into the current checkout of submodule "${target.label}". Only this submodule repository changes.`;
    }
    const options = branches.filter(branch => !branch.current);
    refs.mergeBranchSource.innerHTML = options.map(branch => `<option value="${esc(branch.name)}">${esc(branch.name)}${branch.remote ? ' (remote)' : ''}</option>`).join('') || '<option value="" disabled>No other branches</option>';
    if (preselectedSource && options.some(branch => branch.name === preselectedSource)) refs.mergeBranchSource.value = preselectedSource;
    updateMergeDirectionPreview();
    refs.mergeBranchDialog.showModal();
  } catch (error) { handleError(error); }
}

async function refreshAfterMerge() {
  directoryCache.clear();
  await loadRepository(state.repository.path, { keepPath: true });
  await checkForMergeConflicts();
}

// Error-only recovery: Git may have written files/index/merge state before
// reporting failure. Never claim rollback and never refresh a different repo.
async function refreshAfterMutationFailure(context) {
  if (!context.path || state.repository?.path !== context.path || repoOpenGeneration !== context.generation) return;
  try {
    const loaded = await loadRepository(context.path, { keepPath: true });
    if (loaded === false || state.repository?.path !== context.path) return;
    await checkForMergeConflicts();
    if (refs.stashesDialog.open && stashDialogContext) await refreshStashesList();
  } catch (refreshError) {
    jsPerfLog(`mutation recovery refresh failed: ${String(refreshError)}`, 0);
    // The original Git error is still returned to the action's own handler.
  }
}

function parseChangedSubmodulePaths(rawDiff = '') {
  return [...new Set(rawDiff.split(/\r?\n/)
    .filter(line => /^:\d{6}\s+160000\s|^:160000\s+\d{6}\s/.test(line))
    .map(line => line.split('\t').slice(1).filter(Boolean).pop() || '')
    .filter(Boolean))];
}
async function currentHeadShaForMergePrompt() {
  if (!invoke || !state.repository?.path) return '';
  const result = await invoke('run_git_command', { repositoryPath: state.repository.path, args: 'show -s --format=%H HEAD' });
  return result?.success ? result.stdout.trim().split(/\s+/)[0] || '' : '';
}
async function changedSubmodulesBetweenRefs(fromRef, toRef = 'HEAD') {
  if (!invoke || !state.repository?.path || !fromRef || !toRef) return [];
  const result = await invoke('run_git_command', { repositoryPath: state.repository.path, args: `diff --raw --no-ext-diff ${fromRef} ${toRef} --` });
  if (!result?.success) return [];
  return parseChangedSubmodulePaths(result.stdout || '');
}
async function maybeOfferSubmoduleUpdateAfterMerge(target, beforeHead = '', operation = 'Merge') {
  if (!state.repository || target?.isSubmodule) return;
  let changed = [];
  try {
    changed = beforeHead
      ? await changedSubmodulesBetweenRefs(beforeHead, 'HEAD')
      : await changedSubmodulesBetweenRefs('HEAD^1', 'HEAD');
  } catch { changed = []; }
  if (!changed.length) return;
  const shown = changed.slice(0, 6).map(path => `- ${path}`).join('\n');
  const more = changed.length > 6 ? `\n- …and ${changed.length - 6} more` : '';
  const operationLabel = operation === 'Pull' ? 'pull' : 'merge';
  const ok = await customConfirm(
    `This ${operationLabel} changed ${changed.length} submodule version${changed.length === 1 ? '' : 's'}:\n${shown}${more}\n\nUpdate/init submodules now so the folders on disk match the updated project?\n\nThis runs:\ngit submodule update --init --recursive`,
    { title: `Update submodules after ${operationLabel}?`, okLabel: 'Update submodules' }
  );
  if (ok) await initAndUpdateSubmodulesFromActions();
  else status(`${operation} completed. Submodule folders were not updated; run “Init / Update Submodules” when you want to align them.`, 'notice');
}
async function maybeOfferSubmoduleUpdateBeforeMergeCommit(review) {
  if (!state.repository || review?.target?.isSubmodule) return;
  if (review?.repositoryPath && review.repositoryPath !== state.repository.path) return;
  const repositoryPath = state.repository.path;
  const generation = repoOpenGeneration;
  const items = review?.items || [];
  if (!items.length) return;
  const shown = items.slice(0, 6).map(item => `- ${item.path}`).join('\n');
  const more = items.length > 6 ? `\n- …and ${items.length - 6} more` : '';
  const ok = await customConfirm(
    `The merge result is applied locally, but the merge commit has not been created yet.\n\nSubmodule folders may still be empty or checked out at old commits:\n${shown}${more}\n\nUpdate/init submodule folders now before running the build?\n\nThis runs:\ngit submodule update --init --recursive`,
    { title: 'Update submodules before commit?', okLabel: 'Update submodules' }
  );
  if (state.repository?.path !== repositoryPath || repoOpenGeneration !== generation) return;
  if (ok) {
    const result = await initAndUpdateSubmodulesFromActions();
    if (!result?.success || result.refresh_failed || state.repository?.path !== repositoryPath) return;
    status('Submodules updated. Merge is still pending — run the build, then create the merge commit if it passes.', 'notice');
  } else {
    status('Merge is still pending. Submodule folders were not updated; run “Submodule update --init --recursive” before build if they are empty.', 'notice');
  }
}

function shortRevision(value) {
  return value ? String(value).slice(0, 8) : '—';
}
function normalizeReviewRevision(value) {
  const text = value === undefined || value === null ? '' : String(value).trim();
  return text || null;
}
function sameReviewRevision(left, right) {
  return normalizeReviewRevision(left) === normalizeReviewRevision(right);
}
function pointerRevisionLabel(value) {
  const revision = normalizeReviewRevision(value);
  return revision ? revision.slice(0, 8) : 'No submodule';
}
function submoduleReviewResultSource(item, revision = item?.result) {
  const selected = normalizeReviewRevision(revision);
  const current = normalizeReviewRevision(item?.current);
  const incoming = normalizeReviewRevision(item?.incoming);
  if (sameReviewRevision(selected, current) && sameReviewRevision(selected, incoming)) return selected ? 'same on both sides' : 'no submodule on both sides';
  if (sameReviewRevision(selected, current)) return selected ? 'Current Branch' : 'Current Branch removes it';
  if (sameReviewRevision(selected, incoming)) return selected ? 'Incoming' : 'Incoming removes it';
  return selected ? 'custom commit' : 'No submodule';
}

function submoduleReviewChoiceSource(item) {
  if (!item || !Object.prototype.hasOwnProperty.call(item, 'selectedRevision')) return 'No choice yet';
  // Describe the exact pointer that Apply will use, including an explicit removal.
  const selected = normalizeReviewRevision(item.selectedRevision);
  if (!selected) return 'Remove submodule';
  const current = sameReviewRevision(selected, item.current);
  const incoming = sameReviewRevision(selected, item.incoming);
  if (current && incoming) return 'Current = Incoming';
  if (current) return 'Current';
  if (incoming) return 'Incoming';
  return 'Other commit';
}

function submoduleReviewChoiceLabel(item) {
  return `Result: ${submoduleReviewChoiceSource(item)}`;
}

function submoduleReviewChoiceClass(item) {
  const source = submoduleReviewChoiceSource(item);
  if (source === 'Remove submodule') return 'removed';
  if (source === 'Incoming') return 'incoming';
  if (source === 'Current') return 'current';
  if (source === 'Other commit') return 'custom';
  return 'neutral';
}

function submoduleReviewLocalNotice(item, selected) {
  const local = normalizeReviewRevision(item?.local_checkout);
  if (!local || sameReviewRevision(local, selected)) return '';
  return `<div class="submodule-review-local-note">Folder on disk is at <code title="${esc(local)}">${esc(shortRevision(local))}</code>. ${selected ? 'Run update/init after applying to align it with the selected commit.' : 'Removing the gitlink keeps local submodule files.'}</div>`;
}

function submoduleReviewRowHtml(item) {
  const selected = normalizeReviewRevision(item.selectedRevision);
  const choiceLabel = submoduleReviewChoiceLabel(item);
  const pending = !sameReviewRevision(selected, item.result);
  const localDiffers = normalizeReviewRevision(item.local_checkout) && !sameReviewRevision(item.local_checkout, selected);
  const pointerRow = (label, value, absentLabel = 'No submodule') => {
    const revision = normalizeReviewRevision(value);
    return `<div class="${revision ? '' : 'absent'}"><span>${label}</span><code title="${esc(revision || absentLabel)}">${esc(revision ? pointerRevisionLabel(revision) : absentLabel)}</code></div>`;
  };
  const actionButton = (action, label, revision, title = '') => {
    const normalized = normalizeReviewRevision(revision);
    const revisionAttr = normalized ? `data-revision="${esc(normalized)}"` : 'data-revision-none="true"';
    const active = item.selectedSource === action;
    const revisionLabel = normalized ? shortRevision(normalized) : 'Remove';
    return `<button type="button" data-review-action="${action}" ${revisionAttr} class="${active ? 'active' : ''}" aria-pressed="${active}" title="${esc(`${title || label} · ${normalized || 'No submodule; local files are kept'}`)}"><span class="submodule-review-check" aria-hidden="true">${active ? '✓' : ''}</span>${label}<code>${esc(revisionLabel)}</code></button>`;
  };
  const registrationNotice = item.registration_issue
    ? `<div class="submodule-review-registration" role="note">${selected ? 'Blocked: no matching entry in staged .gitmodules. Remove the pointer or restore its registration.' : 'Removal selected to resolve the missing .gitmodules entry. Local files are kept.'}</div>`
    : '';
  return `<article class="submodule-review-item ${item.suspicious ? 'warning' : 'ok'}" data-path="${esc(item.path)}">
    <header><strong title="${esc(item.path)}">${esc(item.path)}</strong><div class="submodule-review-result ${esc(submoduleReviewChoiceClass(item))}"><b>${esc(choiceLabel)}</b>${selected ? `<code title="${esc(selected)}">${esc(shortRevision(selected))}</code>` : ''}<small>${pending ? 'Not applied yet' : item.selectedSource === 'result' ? 'Prepared in index' : 'Already matches index'}</small></div></header>
    <div class="submodule-review-actions">
      ${actionButton('result', 'Prepared', item.result, `Keep prepared result: ${submoduleReviewResultSource(item, item.result)}`)}
      ${actionButton('current', 'Current', item.current, 'Use Current Branch: the pointer before this merge')}
      ${actionButton('incoming', 'Incoming', item.incoming, 'Use Incoming: the pointer from the branch being merged')}
      ${item.registration_issue ? actionButton('remove', 'Remove gitlink', null, 'Remove only this parent-repository pointer; keep local submodule files') : ''}
      <span class="submodule-review-status">Prepared: ${esc(item.status)}</span>
    </div>
    ${registrationNotice}
    <details class="submodule-review-details"><summary>Details${localDiffers ? ' · folder on disk differs' : ''}</summary>
      <div class="submodule-review-pointers">${pointerRow('Merge base', item.base, item.base_is_ambiguous ? 'Multiple bases' : 'No submodule')}${pointerRow('Prepared result', item.result)}${pointerRow('Folder on disk', item.local_checkout, 'Not available')}</div>
      <p><b>Prepared result review.</b> ${esc(item.reason)}</p>
      ${submoduleReviewLocalNotice(item, selected)}
      <div class="submodule-review-actions"><button type="button" data-review-action="choose">Choose another commit…</button><button type="button" data-review-action="history">Open history</button></div>
    </details>
  </article>`;
}

function renderSubmoduleMergeReview() {
  const review = state.submoduleMergeReview;
  const items = review?.items || [];
  const list = refs.submoduleMergeReviewList;
  const scrollTop = list.scrollTop;
  const expanded = new Set([...list.querySelectorAll('.submodule-review-details[open]')].map(details => details.closest('.submodule-review-item').dataset.path));
  const active = list.ownerDocument?.activeElement;
  const focusPath = list.contains?.(active) ? active.closest('.submodule-review-item')?.dataset.path : null;
  const focusAction = active?.dataset?.reviewAction;
  list.innerHTML = items.map(submoduleReviewRowHtml).join('') || '<div class="empty-change">No submodule pointer changes need review.</div>';
  list.querySelectorAll('.submodule-review-item').forEach(row => {
    row.querySelector('details').open = expanded.has(row.dataset.path);
    if (row.dataset.path === focusPath) {
      [...row.querySelectorAll('[data-review-action]')].find(button => button.dataset.reviewAction === focusAction)?.focus({ preventScroll: true });
    }
  });
  list.scrollTop = scrollTop;
  const changed = items.filter(item => !sameReviewRevision(item.selectedRevision, item.result)).length;
  const warnings = items.filter(item => item.suspicious).length;
  refs.submoduleMergeReviewSummary.textContent = `${items.length} submodules · ${changed} pending choices · ${warnings} to review`;
  refs.submoduleMergeReviewStatus.textContent = '';
  list.querySelectorAll('[data-review-action]').forEach(button => button.addEventListener('click', async () => {
    if (refs.applySubmoduleMergeReviewOnly.disabled || refs.confirmSubmoduleMergeReview.disabled) return;
    const row = button.closest('.submodule-review-item');
    const item = items.find(candidate => candidate.path === row?.dataset.path);
    if (!item) return;
    const action = button.dataset.reviewAction;
    if (action === 'history') {
      refs.submoduleMergeReviewDialog.close();
      await openSubmoduleGraph(submoduleEntryForPath(item.path));
      return;
    }
    if (action === 'choose') {
      const value = await customPrompt(`Choose a commit SHA for ${item.path}:\n\nThis only changes the main repository gitlink. It does not push or rewrite the submodule.`, item.selectedRevision || item.result || item.incoming || item.current || '', { title: 'Choose submodule revision', okLabel: 'Use revision' });
      if (state.submoduleMergeReview !== review) return;
      if (!value?.trim()) return;
      item.selectedRevision = value.trim();
      item.selectedSource = 'custom';
    } else {
      item.selectedRevision = button.hasAttribute('data-revision-none') ? null : normalizeReviewRevision(button.dataset.revision);
      item.selectedSource = action;
    }
    renderSubmoduleMergeReview();
  }));
}

async function openSubmoduleMergeReviewDialog(target, message = '') {
  if (!invoke || target?.isSubmodule) return false;
  const repositoryPath = state.repository.path;
  const generation = repoOpenGeneration;
  const review = await invoke('submodule_merge_review', { repositoryPath, targetPath: target?.targetPath || '' });
  if (state.repository?.path !== repositoryPath || repoOpenGeneration !== generation) return false;
  const items = review?.items || [];
  if (!items.length) return false;
  state.mergeTarget = target;
  state.submoduleMergeReview = {
    target,
    repositoryPath,
    summary: review.summary,
    items: items.map(item => ({ ...item, selectedRevision: normalizeReviewRevision(item.result), selectedSource: 'result' })),
  };
  refs.submoduleMergeReviewSubtitle.textContent = review.summary || 'Review submodule pointers before the merge commit is created.';
  refs.submoduleMergeCommitMessage.value = message || `Merge into ${state.repository.current_branch || 'current branch'}`;
  renderSubmoduleMergeReview();
  if (refs.conflictsDialog.open) refs.conflictsDialog.close();
  if (refs.mergeBranchDialog.open) refs.mergeBranchDialog.close();
  refs.submoduleMergeReviewDialog.showModal();
  return true;
}

async function completeMergeAfterSubmoduleReview() {
  const review = state.submoduleMergeReview;
  if (!review?.target) return;
  const repositoryPath = review.repositoryPath || state.repository.path;
  const message = refs.submoduleMergeCommitMessage.value.trim();
  if (!message) { refs.submoduleMergeReviewStatus.textContent = 'A merge commit message is required.'; return; }
  refs.confirmSubmoduleMergeReview.disabled = true; refs.confirmSubmoduleMergeReview.textContent = 'Creating…';
  try {
    await applySubmoduleMergeReviewChoices(review);
    if (state.repository?.path !== repositoryPath) return;
    const oid = await invoke('complete_merge', { repositoryPath, targetPath: review.target.targetPath || '', message });
    refs.submoduleMergeReviewDialog.close();
    state.submoduleMergeReview = null;
    const msg = `Merge commit created (${String(oid).slice(0, 8)}).`;
    status(msg); showOperationToast(msg, 'success');
    await refreshAfterMerge();
  } catch (error) {
    refs.submoduleMergeReviewStatus.textContent = String(error);
    handleError(error);
  } finally {
    refs.confirmSubmoduleMergeReview.disabled = false; refs.confirmSubmoduleMergeReview.textContent = 'Commit merge';
  }
}

async function applySubmoduleMergeReviewChoices(review = state.submoduleMergeReview) {
  if (!review?.target) return 0;
  const repositoryPath = review.repositoryPath || state.repository?.path;
  const generation = repoOpenGeneration;
  if (state.repository?.path !== repositoryPath) throw new Error('Repository context changed. Reopen the merge review in the original repository.');
  const unregistered = review.items.filter(item => item.registration_issue && normalizeReviewRevision(item.selectedRevision));
  if (unregistered.length) throw new Error(`Submodule pointer(s) have no matching path in the staged .gitmodules: ${unregistered.map(item => item.path).join(', ')}. Choose No submodule / Remove gitlink if removed, or restore the matching registration and reopen this review. Update/init cannot fix this mismatch. No choices were applied.`);
  const changed = review.items.filter(item => !sameReviewRevision(item.selectedRevision, item.result));
  for (const item of changed) {
    if (state.repository?.path !== repositoryPath || repoOpenGeneration !== generation) throw new Error('Repository context changed while applying merge choices. Inspect the original repository before continuing; no choices were sent to another repository.');
    await invoke('apply_submodule_merge_revision', {
      repositoryPath,
      targetPath: review.target.targetPath || '',
      relativePath: item.path,
      revision: normalizeReviewRevision(item.selectedRevision) || '',
    });
    item.result = normalizeReviewRevision(item.selectedRevision);
    item.selectedSource = 'result';
  }
  return changed.length;
}

async function applySubmoduleMergeReviewOnly() {
  const review = state.submoduleMergeReview;
  if (!review?.target) return;
  const repositoryPath = review.repositoryPath || state.repository.path;
  refs.applySubmoduleMergeReviewOnly.disabled = true;
  refs.confirmSubmoduleMergeReview.disabled = true;
  refs.submoduleMergeReviewStatus.textContent = 'Applying selected submodule pointers…';
  try {
    const changed = await applySubmoduleMergeReviewChoices(review);
    if (state.repository?.path !== repositoryPath) return;
    refs.submoduleMergeReviewDialog.close();
    state.submoduleMergeReview = null;
    const msg = changed
      ? `Submodule choices applied. Merge is still pending — review/test, then create the merge commit.`
      : `Merge result left as prepared. Merge is still pending — review/test, then create the merge commit.`;
    status(msg); showOperationToast(msg, 'success');
    await refreshAfterMerge();
    await maybeOfferSubmoduleUpdateBeforeMergeCommit(review);
  } catch (error) {
    refs.submoduleMergeReviewStatus.textContent = String(error);
    handleError(error);
  } finally {
    refs.applySubmoduleMergeReviewOnly.disabled = false;
    refs.confirmSubmoduleMergeReview.disabled = false;
  }
}

async function openPendingMergeFromBanner() {
  const target = { ...mergeTargetForMain(), kind: 'merge' };
  const opened = await openSubmoduleMergeReviewDialog(target, `Merge into ${state.repository.current_branch || 'current branch'}`);
  if (!opened) openConflictsDialog(target, [], 'Merge is prepared and has no unresolved conflicts. Complete or abort it.');
}

refs.confirmMergeBranch.addEventListener('click', async () => {
  const sourceRef = refs.mergeBranchSource.value; if (!sourceRef) return;
  const target = state.mergeTarget;
  if (!invoke) { refs.mergeBranchDialog.close(); status(`Preview: merged ${sourceRef}`); return; }
  refs.confirmMergeBranch.disabled = true; refs.confirmMergeBranch.textContent = 'Merging…';
  try {
    const beforeHead = target.isSubmodule ? '' : await currentHeadShaForMergePrompt();
    const outcome = await invoke('merge_branch', { repositoryPath: state.repository.path, targetPath: target.targetPath, sourceRef });
    if (outcome.status === 'conflicts') {
      refs.mergeBranchDialog.close();
      await refreshAfterMerge();
      openConflictsDialog(target, outcome.conflicts, outcome.message);
    } else if (outcome.status === 'submodule_review') {
      refs.mergeBranchDialog.close();
      await refreshAfterMerge();
      const opened = await openSubmoduleMergeReviewDialog(target, `Merge ${sourceRef} into ${target.label}`);
      if (!opened) openConflictsDialog(target, [], outcome.message);
    } else {
      refs.mergeBranchDialog.close();
      status(outcome.message); showOperationToast(outcome.message, 'success');
      await refreshAfterMerge();
      await maybeOfferSubmoduleUpdateAfterMerge(target, beforeHead);
    }
  } catch (error) { refs.mergeBranchStatus.textContent = String(error); handleError(error); }
  finally { refs.confirmMergeBranch.disabled = false; refs.confirmMergeBranch.textContent = 'Merge'; }
});
refs.mergeBranchSource.addEventListener('change', updateMergeDirectionPreview);

function conflictTargetKey(target = {}) {
  return [conflictRepositoryPath(target) || '', target.targetPath || '', target.kind || 'merge'].join('::');
}
function normalizeConflictItem(conflict, resolved = false) {
  return {
    path: conflict.path,
    has_ours: Boolean(conflict.has_ours),
    has_theirs: Boolean(conflict.has_theirs),
    kind: conflict.kind || 'file',
    resolved,
  };
}
function startConflictSession(target, conflicts = []) {
  state.conflictSession = {
    key: conflictTargetKey(target),
    items: conflicts.map(conflict => normalizeConflictItem(conflict, false)),
    updatePromptShown: false,
  };
  return state.conflictSession.items;
}
function updateConflictSession(target, conflicts = []) {
  const key = conflictTargetKey(target);
  if (!state.conflictSession || state.conflictSession.key !== key) return startConflictSession(target, conflicts);
  const pending = new Map(conflicts.map(conflict => {
    const item = normalizeConflictItem(conflict, false);
    return [item.path, item];
  }));
  const previous = state.conflictSession.items || [];
  const next = [];
  const seen = new Set();
  previous.forEach(item => {
    const current = pending.get(item.path);
    if (current) next.push(current);
    else next.push({ ...item, resolved: true, has_ours: false, has_theirs: false });
    seen.add(item.path);
  });
  pending.forEach((item, path) => {
    if (!seen.has(path)) next.push(item);
  });
  state.conflictSession.items = next;
  return next;
}
function currentConflictItems(target, conflicts = null) {
  if (conflicts) return updateConflictSession(target, conflicts);
  if (state.conflictSession?.key === conflictTargetKey(target)) return state.conflictSession.items || [];
  return [];
}
function unresolvedConflictRows() {
  return Array.from(refs.conflictsList.querySelectorAll('.conflict-row')).filter(row => !row.classList.contains('resolved'));
}
function focusFirstUnresolvedConflict() {
  requestAnimationFrame(() => {
    const row = unresolvedConflictRows()[0];
    if (row) row.scrollIntoView({ block: 'nearest' });
  });
}
function renderConflictsList(target, conflicts = null) {
  const items = currentConflictItems(target, conflicts);
  refs.conflictsList.innerHTML = items.map(conflict => {
    const isSubmoduleConflict = conflict.kind === 'submodule';
    const itemLabel = isSubmoduleConflict ? 'submodule version' : 'file';
    const mineTip = isSubmoduleConflict ? 'Keep the submodule commit recorded by the current branch' : 'Keep your version of this file';
    const theirsTip = isSubmoduleConflict ? 'Use the submodule commit recorded by the incoming branch' : "Keep the incoming branch's version of this file";
    const removeTip = 'This side removes the submodule gitlink. Local submodule files are kept.';
    if (conflict.resolved) return `<div class="conflict-row resolved" data-path="${esc(conflict.path)}">
    <div class="conflict-head"><span class="conflict-path">${esc(conflict.path)}</span><span class="conflict-state done" data-tooltip="This ${esc(itemLabel)} is no longer reported as conflicted by Git">DONE</span></div>
    <div class="conflict-actions"><span class="conflict-resolved-note">Resolved and staged for the merge result.</span></div>
  </div>`;
    return `<div class="conflict-row" data-path="${esc(conflict.path)}">
    <div class="conflict-head"><span class="conflict-path">${esc(conflict.path)}</span><span class="conflict-state pending" data-tooltip="Git still reports this ${esc(itemLabel)} as unresolved in the index">${isSubmoduleConflict ? 'SUBMODULE VERSION' : 'UNRESOLVED'}</span></div>
    <div class="conflict-actions">
      <button data-resolve="ours" ${conflict.has_ours || isSubmoduleConflict ? '' : 'disabled'} data-tooltip="${esc(isSubmoduleConflict && !conflict.has_ours ? removeTip : mineTip)}">${isSubmoduleConflict && !conflict.has_ours ? 'Remove gitlink · Current' : '↤ Keep mine'}</button>
      <button data-resolve="theirs" ${conflict.has_theirs || isSubmoduleConflict ? '' : 'disabled'} data-tooltip="${esc(isSubmoduleConflict && !conflict.has_theirs ? removeTip : theirsTip)}">${isSubmoduleConflict && !conflict.has_theirs ? 'Remove gitlink · Incoming' : '↦ Keep theirs'}</button>
      <button data-resolve="mergetool" ${isSubmoduleConflict ? 'disabled' : ''} data-tooltip="Use Git's configured mergetool for this conflicted file">◇ Resolve with Git mergetool</button>
      <button data-resolve="manualmark" ${isSubmoduleConflict ? 'disabled' : ''} data-tooltip="After resolving this file in an external tool, stage it as resolved. Refuses if conflict markers are still present.">✓ Mark resolved</button>
      <button data-resolve="manual" ${isSubmoduleConflict ? 'disabled' : ''} data-tooltip="Open the file (with conflict markers) and edit it yourself">✎ Edit manually</button>
    </div>
  </div>`;
  }).join('') || '<div class="empty-change">No unresolved conflicts remain. Files resolved through this dialog have been staged in Git; complete the merge when you are ready.</div>';
  refs.conflictsList.querySelectorAll('[data-resolve]').forEach(button => button.addEventListener('click', () => {
    const path = button.closest('.conflict-row').dataset.path; const kind = button.dataset.resolve;
    if (kind === 'manual') editConflictFile(target, path);
    else if (kind === 'mergetool') resolveConflictWithMergeTool(target, path, button);
    else if (kind === 'manualmark') resolveConflictAction(target, path, 'manual', button);
    else resolveConflictAction(target, path, kind, button);
  }));
}

function conflictRepositoryPath(target) { return target?.repositoryPath || state.repository?.path; }

function openConflictsDialog(target, conflicts, introMessage) {
  state.mergeTarget = target;
  const isStash = target.kind === 'stash';
  refs.conflictsTitle.textContent = isStash ? 'Stash conflicts' : 'Merge conflicts';
  refs.conflictsSubtitle.textContent = introMessage || (isStash
    ? `${conflicts.length} file${conflicts.length === 1 ? '' : 's'} need resolution before the stashed changes are fully applied.`
    : `${conflicts.length} file${conflicts.length === 1 ? '' : 's'} need resolution before the merge can be completed.`);
  // A stash pop needs no merge commit — the resolved content just becomes
  // your regular working-tree changes, ready for your next normal commit —
  // so there's nothing to type a message for here.
  refs.conflictsCommitMessageLabel.hidden = isStash;
  refs.conflictsLocalNote.hidden = isStash;
  refs.conflictsCommitMessage.value = target.isSubmodule ? `Merge into ${target.label}` : `Merge into ${state.repository.current_branch}`;
  refs.confirmCompleteMerge.textContent = isStash ? 'Done' : 'Complete merge';
  refs.abortMergeButton.textContent = isStash ? 'Discard and keep the stash' : 'Abort merge';
  refs.conflictsStatus.textContent = '';
  refs.conflictsStatus.textContent = conflicts.length
    ? `${conflicts.length} unresolved file${conflicts.length === 1 ? '' : 's'}. Resolve each file, then complete or abort the merge.`
    : 'No unresolved conflicts remain. Complete the merge when ready.';
  startConflictSession(target, conflicts);
  renderConflictsList(target);
  refs.conflictsDialog.showModal();
}

async function maybeOfferSubmoduleReviewAfterConflictsResolved(target, conflicts = []) {
  if (target.kind === 'stash' || target.isSubmodule || conflicts.length || state.conflictSession?.updatePromptShown) return;
  if (!refs.conflictsDialog.open) return;
  if (state.conflictSession) state.conflictSession.updatePromptShown = true;
  // Review the prepared pointers first, then Apply offers init/update.
  // Never trigger a commit button automatically when conflicts are resolved.
  await openSubmoduleMergeReviewDialog(target, refs.conflictsCommitMessage.value.trim());
}
async function refreshConflictsDialog(target, options = {}) {
  let finishButton = null;
  try {
    finishButton = options.button ? beginButtonOperation(options.button, 'Checking…') : null;
    const conflicts = await invoke('list_conflicts', { repositoryPath: conflictRepositoryPath(target), targetPath: target.targetPath });
    updateConflictSession(target, conflicts);
    renderConflictsList(target);
    const isStash = target.kind === 'stash';
    refs.conflictsSubtitle.textContent = conflicts.length
      ? `${conflicts.length} file${conflicts.length === 1 ? '' : 's'} still need resolution.`
      : (isStash ? 'All conflicts resolved — the stashed changes are now in your working tree.' : 'All conflicts resolved — ready to complete the merge.');
    refs.conflictsStatus.textContent = conflicts.length
      ? `${conflicts.length} unresolved file${conflicts.length === 1 ? '' : 's'} remain.`
      : (isStash ? 'Resolved — no merge commit is required for a stash.' : 'Resolved/staged — ready to complete the merge.');
    await checkForMergeConflicts();
    if (options.focusNext) focusFirstUnresolvedConflict();
    if (options.offerUpdate) await maybeOfferSubmoduleReviewAfterConflictsResolved(target, conflicts);
    if (finishButton) finishButton();
    return conflicts;
  } catch (error) { if (finishButton) finishButton(); handleError(error); return null; }
}

async function resolveConflictAction(target, path, kind, button = null) {
  const finishButton = button ? beginButtonOperation(button, 'Resolving…') : null;
  try {
    status(`Resolving ${path}…`, 'busy');
    await invoke('resolve_conflict', { repositoryPath: conflictRepositoryPath(target), targetPath: target.targetPath, relativePath: path, resolution: kind });
    const msg = kind === 'manual'
      ? `${path}: marked as resolved.`
      : `${path}: kept ${kind === 'ours' ? 'your' : 'the incoming'} version.`;
    status(msg); showOperationToast(msg, 'success');
    await refreshConflictsDialog(target, { focusNext: true, offerUpdate: true });
  } catch (error) { handleError(error); }
  finally { if (finishButton) finishButton(); }
}

async function markConflictResolvedAfterExternalTool(target, path) {
  const conflicts = await invoke('list_conflicts', { repositoryPath: conflictRepositoryPath(target), targetPath: target.targetPath });
  if (!conflicts.some(conflict => conflict.path === path)) return { status: 'already_resolved' };
  try {
    await invoke('resolve_conflict', { repositoryPath: conflictRepositoryPath(target), targetPath: target.targetPath, relativePath: path, resolution: 'manual' });
    return { status: 'marked_resolved' };
  } catch (error) {
    return { status: 'still_pending', message: String(error) };
  }
}

async function resolveConflictWithMergeTool(target, path, button) {
  if (!invoke) { status(`Preview: open mergetool for ${path}`); return; }
  const finishButton = beginButtonOperation(button, 'Opening tool…');
  try {
    status(`Opening Git mergetool for ${path}…`, 'busy');
    const message = await invoke('open_merge_tool', { repositoryPath: conflictRepositoryPath(target), targetPath: target.targetPath, relativePath: path });
    const marked = await markConflictResolvedAfterExternalTool(target, path);
    await refreshConflictsDialog(target, { focusNext: true, offerUpdate: true });
    if (marked.status === 'still_pending') {
      const detail = `${message}\n\nGit still reports ${path} as unresolved: ${marked.message}\n\nSave the resolved file in the merge tool, then use “Mark resolved” or “Recheck conflicts”.`;
      status(`${path} is still unresolved after mergetool.`, 'error');
      showOperationToast(detail, 'error');
    } else {
      const detail = marked.status === 'marked_resolved'
        ? `${message}\n${path} was marked resolved automatically.`
        : `${message}\nGit already reports ${path} as resolved.`;
      status(`${path}: resolved by mergetool.`);
      showOperationToast(detail, 'success');
    }
  } catch (error) {
    const message = String(error);
    handleError(message);
    if (/merge\.tool|mergetool|tool-help|not configured|unknown tool|not available/i.test(message)) {
      const configure = await customConfirm(
        `Git could not start a merge tool for ${path}.\n\nConfigure Git's merge.tool for this repository and retry?\n\nCommon names:\n- bc = Beyond Compare\n- winmerge = WinMerge\n- meld = Meld\n- kdiff3 = KDiff3\n- opendiff = macOS FileMerge\n- vimdiff = Vim diff`,
        { title: 'Configure Git mergetool', okLabel: 'Configure tool' }
      );
      if (configure) {
        const tool = await customPrompt('Git mergetool name:\n\nRecommended for Beyond Compare: bc\nOther common values: winmerge, meld, kdiff3, opendiff, vimdiff', 'bc', { title: 'Set merge.tool', okLabel: 'Save and retry' });
        if (tool?.trim()) {
          const result = await invoke('run_git_command', { repositoryPath: conflictRepositoryPath(target), args: `config merge.tool ${tool.trim()}` });
          if (!result.success) throw new Error(result.stderr || result.stdout || `Could not configure merge.tool ${tool.trim()}`);
          showOperationToast(`Configured Git merge.tool = ${tool.trim()}. Retrying…`, 'success');
          await resolveConflictWithMergeTool(target, path, button);
        }
      }
    }
  }
  finally { finishButton(); }
}

refs.refreshConflictsButton.addEventListener('click', () => {
  const target = state.mergeTarget;
  if (target) refreshConflictsDialog(target, { button: refs.refreshConflictsButton, focusNext: true, offerUpdate: true });
});

function editConflictFile(target, path) {
  const joined = target.targetPath ? `${target.targetPath}/${path}` : path;
  return openEditorDocument({ title: `Resolve ${path}`, repositoryPath: conflictRepositoryPath(target), relativePath: joined, conflict: { target, path } });
}

refs.confirmCompleteMerge.addEventListener('click', async () => {
  const target = state.mergeTarget;
  if (target.kind === 'stash') {
    // No merge commit to make here — just confirm nothing is still
    // conflicted before letting the user walk away with it.
    try {
      const conflicts = await invoke('list_conflicts', { repositoryPath: conflictRepositoryPath(target), targetPath: target.targetPath });
      if (conflicts.length) { refs.conflictsStatus.textContent = `${conflicts.length} file${conflicts.length === 1 ? '' : 's'} still need resolution first.`; return; }
      refs.conflictsDialog.close();
      const msg = 'Stash conflicts resolved — the changes are in your working tree, ready to commit.';
      status(msg); showOperationToast(msg, 'success');
      if (target.stashContext) await refreshAfterStashContext(target.stashContext); else await refreshAfterMerge();
    } catch (error) { refs.conflictsStatus.textContent = String(error); }
    return;
  }
  const message = refs.conflictsCommitMessage.value.trim();
  if (!message) { refs.conflictsStatus.textContent = 'A merge commit message is required.'; return; }
  if (!target.isSubmodule) {
    try {
      const opened = await openSubmoduleMergeReviewDialog(target, message);
      if (opened) return;
    } catch (error) {
      refs.conflictsStatus.textContent = String(error);
      handleError(error);
      return;
    }
  }
  refs.confirmCompleteMerge.disabled = true; refs.confirmCompleteMerge.textContent = 'Completing…';
  try {
    await invoke('complete_merge', { repositoryPath: state.repository.path, targetPath: target.targetPath, message });
    refs.conflictsDialog.close();
    const msg = `Merge completed${target.isSubmodule ? ` in ${target.label}` : ''}.`;
    status(msg); showOperationToast(msg, 'success');
    await refreshAfterMerge();
  } catch (error) {
    refs.conflictsStatus.textContent = String(error);
    await refreshConflictsDialog(target, { focusNext: true });
  }
  finally { refs.confirmCompleteMerge.disabled = false; refs.confirmCompleteMerge.textContent = target.kind === 'stash' ? 'Done' : 'Complete merge'; }
});

refs.confirmSubmoduleMergeReview.addEventListener('click', () => completeMergeAfterSubmoduleReview());
refs.applySubmoduleMergeReviewOnly.addEventListener('click', () => applySubmoduleMergeReviewOnly());
refs.abortSubmoduleMergeReview.addEventListener('click', async () => {
  const target = state.submoduleMergeReview?.target || mergeTargetForMain();
  if (!await customConfirm('Abort this merge? The prepared merge result and submodule selections will be discarded.', { title: 'Abort merge', danger: true, okLabel: 'Abort merge' })) return;
  try {
    await invoke('abort_merge', { repositoryPath: state.repository.path, targetPath: target.targetPath || '' });
    refs.submoduleMergeReviewDialog.close();
    state.submoduleMergeReview = null;
    const msg = 'Merge aborted.';
    status(msg); showOperationToast(msg, 'success');
    await refreshAfterMerge();
  } catch (error) { handleError(error); }
});

refs.abortMergeButton.addEventListener('click', async () => {
  const target = state.mergeTarget;
  if (target.kind === 'stash') {
    if (!await customConfirm('Discard the conflict markers and restore your last commit? The stashed change stays in the stash list — nothing is lost, you can pop it again (or resolve it differently) later.', { title: 'Discard stash conflict', danger: true, okLabel: 'Discard' })) return;
    try {
      await invoke('abort_stash_conflict', { repositoryPath: conflictRepositoryPath(target) });
      refs.conflictsDialog.close();
      const msg = 'Discarded — your working tree is back to normal, and the stash is still there.';
      status(msg); showOperationToast(msg, 'success');
      if (target.stashContext) await refreshAfterStashContext(target.stashContext); else await refreshAfterMerge();
      state.hasStash = true; updateStashUI();
    } catch (error) { handleError(error); }
    return;
  }
  if (!await customConfirm('Abort this merge? All conflict resolutions made so far will be discarded and the repository will return to its pre-merge state.', { title: 'Abort merge', danger: true, okLabel: 'Abort merge' })) return;
  try {
    await invoke('abort_merge', { repositoryPath: state.repository.path, targetPath: target.targetPath });
    refs.conflictsDialog.close();
    const msg = `Merge aborted${target.isSubmodule ? ` in ${target.label}` : ''}.`;
    status(msg); showOperationToast(msg, 'success');
    await refreshAfterMerge();
  } catch (error) { handleError(error); }
});

// Detects a merge left mid-resolution (e.g. the app was closed before finishing)
// and surfaces it via the sidebar banner so it's never silently stuck.
const checkForMergeConflictsGuard = createRequestGuard();
async function checkForMergeConflicts() {
  if (!invoke || !state.repository) { refs.mergeConflictsBanner.hidden = true; return; }
  const stillCurrent = checkForMergeConflictsGuard();
  try {
    const conflicts = await invoke('list_conflicts', { repositoryPath: state.repository.path, targetPath: '' });
    if (!stillCurrent()) return;
    const inMerge = await invoke('merge_in_progress', { repositoryPath: state.repository.path, targetPath: '' }).catch(() => false);
    if (!stillCurrent()) return;
    refs.mergeConflictsBanner.hidden = conflicts.length === 0 && !inMerge;
    if (conflicts.length) {
      // The same conflicted-index state can come from a real merge or from a
      // stash pop that couldn't apply cleanly — they need different finishing
      // steps (a merge commit vs. nothing at all), so which one this banner
      // means has to be checked, not assumed.
      state.pendingConflictsKind = inMerge ? 'merge' : 'stash';
      refs.mergeConflictsSubtitle.textContent = `${conflicts.length} file${conflicts.length === 1 ? '' : 's'} to resolve${inMerge ? '' : ' (from a stash)'}`;
    } else if (inMerge) {
      state.pendingConflictsKind = 'merge-ready';
      refs.mergeConflictsSubtitle.textContent = 'Ready for submodule review / merge commit';
    }
    state.pendingMainConflicts = conflicts;
  } catch { if (stillCurrent()) refs.mergeConflictsBanner.hidden = true; }
}

refs.mergeConflictsBanner.addEventListener('click', () => {
  if (state.pendingConflictsKind === 'merge-ready') return openPendingMergeFromBanner().catch(error => handleError(error));
  openConflictsDialog({ ...mergeTargetForMain(), kind: state.pendingConflictsKind || 'merge' }, state.pendingMainConflicts || []);
});
$('#mergeCurrent').addEventListener('click', () => state.repository && openMergeBranchDialog(mergeTargetForMain()));

async function forcePushSubmodule(entry) {
  if (entry.kind !== 'submodule') return;
  const firstConfirm = await customConfirm(
    `⚠️ FORCE PUSH will OVERWRITE the remote branch for "${entry.name}" with your local history. Any commits on the remote that aren't in your local history will be PERMANENTLY LOST from the server.\n\nOnly do this if you're certain nobody else is using that remote. Continue?`,
    { title: 'Force push — destructive', danger: true, okLabel: 'I understand, continue' }
  );
  if (!firstConfirm) { status('Force push cancelled'); return; }
  const secondConfirm = await customConfirm(
    `Last check: force push submodule "${entry.name}" now? This cannot be undone from here.`,
    { title: 'Force push — final confirmation', danger: true, okLabel: 'Force push' }
  );
  if (!secondConfirm) { status('Force push cancelled'); return; }
  if (!invoke) return status(`Preview: force pushed ${entry.name}`);
  try {
    status(`Force pushing ${entry.name}…`, 'busy');
    const result = await invoke('force_push_submodule', { repositoryPath: state.repository.path, relativePath: entry.relative_path });
    directoryCache.clear(); await loadRepository(state.repository.path, { reopenPath: state.currentPath });
    const shortSha = (result?.revision || '').slice(0, 8);
    const successMsg = `${entry.name}: force pushed to branch "${result?.branch}" (now at ${shortSha}). The project's link to it was staged, not committed — commit the project when you're ready to share that.`;
    status(successMsg); showOperationToast(successMsg, 'success');
  }
  catch (error) { const message = handleError(error); showOperationToast(message, 'error'); }
}

// Shows the actual commits about to be pushed — before, this was a plain
// "push this submodule?" confirm with no list, which was the whole complaint:
// you had no way to see what you were about to send anywhere.
// Push-submodule-workflow report, point 1: show the actual destination
// before pushing — branch, remote URL, local/remote SHA, ahead/behind — not
// just the commit list. Always reads the submodule's own currently
// checked-out branch (push_submodule_preview_inner's own doc comment), so
// this can never show a stale or wrong destination.
function pushPreviewHtml(preview) {
  const shortSha = preview.local_sha.slice(0, 8);
  const destination = preview.will_create_remote_branch ? `${shortSha} → origin/${esc(preview.branch)} <i>(new branch)</i>` : `${shortSha} → ${esc(preview.upstream || `origin/${preview.branch}`)}`;
  const counts = preview.will_create_remote_branch
    ? 'No origin branch yet — push will create it'
    : preview.ahead === 0 && preview.behind === 0
      ? `Local ${preview.branch} and ${preview.upstream || `origin/${preview.branch}`} are in sync`
      : `Local ${preview.branch}: ${preview.ahead} ahead, ${preview.behind} behind ${preview.upstream || `origin/${preview.branch}`}`;
  return `<div class="push-preview">
    <div class="push-preview-row"><span>Current branch</span><code>${esc(preview.branch)}</code></div>
    <div class="push-preview-row"><span>Destination</span><code>${destination}</code></div>
    <div class="push-preview-row"><span>Remote</span><code>${esc(preview.remote_url)}</code></div>
    <div class="push-preview-row"><span>Ahead / behind</span><span>${esc(counts)}</span></div>
    ${preview.blocked_reason ? `<div class="push-preview-row"><span>Status</span><strong>${esc(preview.blocked_reason)}</strong></div>` : ''}
  </div>`;
}

async function pushSubmodule(entry) {
  if (entry.kind !== 'submodule') return;
  if (!invoke) return status(`Preview: pushed ${entry.name}`);
  $('#submodulePublishTitle').textContent = `Push ${entry.name}`;
  $('#submodulePublishCommits').innerHTML = '<div class="loading-row"><i class="spinner"></i>Checking what needs to be pushed…</div>';
  $('#submodulePublishSummary').textContent = 'Checking…'; $('#submodulePublishStatus').textContent = '';
  $('#confirmSubmodulePublish').disabled = true;
  $('#submodulePublishDialog').showModal();
  let commits = []; let preview = null;
  try {
    preview = await invoke('push_submodule_preview', { repositoryPath: state.repository.path, relativePath: entry.relative_path });
  }
  catch (error) {
    const detached = detachedPushPreviewBlocked('push_submodule_preview', error);
    $('#submodulePublishSummary').textContent = detached ? 'Detached HEAD · local branch required' : 'Push unavailable';
    $('#submodulePublishCommits').innerHTML = `<div class="publish-empty">${esc(String(error?.message || error))}</div>`;
    if (detached) $('#submodulePublishStatus').textContent = 'No fetch or push was attempted. Close this dialog, then use Change version or New branch.';
    return;
  }
  const pushState = submodulePushDialogState(preview);
  commits = pushState.commits;
  $('#submodulePublishCommits').innerHTML = pushPreviewHtml(preview) + (commits.map((commit, index) => `<div class="publish-commit"><span>${index + 1}</span><i></i><div><strong>${commitSubjectHtml(commit.subject)}</strong><small>${esc(commit.id.slice(0, 8))} · ${esc(commit.author)} · ${esc(commit.date)}</small></div><b>WILL PUSH</b></div>`).join('') || `<div class="publish-empty">${esc(pushState.emptyMessage)}</div>`);
  $('#submodulePublishSummary').textContent = pushState.summary;
  $('#confirmSubmodulePublish').disabled = !pushState.canPush;

  const confirmed = await new Promise(resolve => {
    const dialog = $('#submodulePublishDialog');
    const onClose = () => { dialog.removeEventListener('close', onClose); resolve(dialog.returnValue === 'default'); };
    dialog.addEventListener('close', onClose);
  });
  if (!confirmed) { status('Push cancelled'); return; }

  try {
    status(`Pushing ${entry.name} to its remote…`, 'busy');
    const menuWasOpenForEntry = !refs.submoduleMenu.hidden && submoduleMenuEntry?.relative_path === entry.relative_path;
    const result = await invoke('push_submodule', { repositoryPath: state.repository.path, relativePath: entry.relative_path });
    directoryCache.clear(); await loadRepository(state.repository.path, { reopenPath: state.currentPath });
    if (menuWasOpenForEntry) {
      submoduleMenuEntry = state.entries.find(item => item.relative_path === entry.relative_path) || submoduleMenuEntry;
      await refreshSubmoduleMenu();
    }
    const shortSha = (result?.revision || '').slice(0, 8);
    const successMsg = `${entry.name}: pushed to branch "${result?.branch}" on its remote (now at ${shortSha}). The project's link to it was staged, not committed — commit the project when you're ready to share that.`;
    status(successMsg); showOperationToast(successMsg, 'success');
  }
  catch (error) { const message = handleError(error); showOperationToast(message, 'error'); }
}

async function fetchSubmodule(entry, button = null) {
  if (entry.kind !== 'submodule') return;
  if (!invoke) return status(`Preview: fetched ${entry.name}`);
  const repositoryPath = state.repository.path;
  const relativePath = entry.relative_path;
  const graph = state.submoduleGraph;
  const menuEntry = submoduleMenuEntry;
  const finishButton = beginButtonOperation(button, 'Fetching…');
  try {
    status(`Fetching branches and tags for ${entry.name}…`, 'busy');
    let result, fetchError, fetchFailed = false;
    try { result = await invoke('fetch_submodule', { repositoryPath, relativePath }); }
    catch (error) { fetchFailed = true; fetchError = error; }
    // Git can update some refs before another ref/network operation fails.
    // Recapture the actual local state in both cases, retaining the original
    // error instead of presenting a partial fetch as a successful one.
    // Refresh only the view the request belongs to. A slow fetch must not
    // reopen this module after navigation to another module/repository.
    if (state.repository?.path !== repositoryPath) return;
    if (graph && state.submoduleGraph === graph && graph.relativePath === relativePath) await openSubmoduleGraph(entry, { refresh: true });
    if (state.repository?.path !== repositoryPath) return;
    if (!refs.submoduleMenu.hidden && submoduleMenuEntry === menuEntry && menuEntry?.relative_path === relativePath) await refreshSubmoduleMenu();
    if (fetchFailed) throw fetchError;
    const updatedTags = Number(result?.updated_tags) || 0;
    const tagNotice = updatedTags > 0 ? ` ${updatedTags} existing tag${updatedTags === 1 ? '' : 's'} updated from the server; previous targets saved as recovery refs.` : '';
    const message = `${entry.name}: branches and tags fetched.${tagNotice} Checkout unchanged.`;
    status(message);
    showOperationToast(message, 'success');
  }
  catch (error) { const message = handleError(error); showOperationToast(message, 'error'); }
  finally { finishButton(); }
}

async function removeEntryFromGit(entry) {
  const label = entry.kind === 'submodule' ? 'submodule, its working folder and its Git link' : entry.kind === 'folder' ? 'folder and all tracked files inside it' : 'file';
  if (!await customConfirm(`REMOVE FROM GIT: delete ${label} locally and stage the deletion of "${entry.relative_path}".\n\nNothing is removed from the server until you commit and push. Continue?`, { title: 'Remove from Git', danger: true, okLabel: 'Remove' })) return;
  if (!invoke) return status(`Preview: remove ${entry.name} from Git`);
  try { status(`Removing ${entry.name} from Git…`, 'busy'); const folder = state.currentPath; await invoke('remove_git_path', { repositoryPath: state.repository.path, relativePath: entry.relative_path }); directoryCache.clear(); await loadRepository(state.repository.path, { reopenPath: folder }); state.changesScope = 'global'; refs.changesDrawer.classList.add('open'); const message = `${entry.name} deleted locally. Commit the staged deletion, then Publish/Push it to update the server.`; status(message); showOperationToast(message); }
  catch (error) { handleError(error); }
}

async function deleteEntry(entry, button) {
  if (!button?.dataset.confirmed) {
    button.dataset.confirmed = 'true';
    button.textContent = `Confirm delete “${entry.name}”`;
    button.classList.add('confirm-danger');
    const consequence = entry.tracked ? 'The deletion will appear in Workspace, ready for Commit and Push.' : 'This item exists only locally, so no server change will be created.';
    status(`Press “Confirm delete ${entry.name}” once more. ${consequence}`, 'error');
    setTimeout(() => {
      if (!button.isConnected || button.dataset.confirmed !== 'true') return;
      delete button.dataset.confirmed;
      button.textContent = 'Delete…';
      button.classList.remove('confirm-danger');
    }, 8000);
    return;
  }
  // Without this, the button stayed on "Confirm delete X" for the entire
  // operation — deleting a submodule in particular means removing its own
  // real .git directory (a genuine, possibly large object database, not
  // just a pointer), which can take a real amount of time on a large one —
  // with nothing distinguishing "still waiting for a second click" from
  // "already working on it". A failure used to also leave the button
  // permanently disabled with no way to retry, since disabled was never
  // reset back on that path — restored in `finally` regardless of outcome.
  button.disabled = true; button.textContent = `Deleting “${entry.name}”…`;
  if (!invoke) { button.disabled = false; return status(`Preview: delete ${entry.name}`); }
  try { status(`Deleting ${entry.name} locally…`, 'busy'); const folder = state.currentPath; await invoke(entry.tracked ? 'remove_git_path' : 'delete_local_path', { repositoryPath: state.repository.path, relativePath: entry.relative_path }); directoryCache.clear(); await loadRepository(state.repository.path, { reopenPath: folder }); if (entry.tracked) { state.changesScope = 'global'; refs.changesDrawer.classList.add('open'); } const message = entry.tracked ? `${entry.name} deleted locally. Its deletion is in Workspace; commit it, then Push to update the server.` : `${entry.name} deleted locally. It was local-only, so no commit or push is needed.`; status(message); showOperationToast(message); }
  catch (error) { status(String(error), 'error'); showOperationToast(String(error), 'error'); }
  finally {
    // Only touch the button if it's still the one showing — a successful
    // delete already replaced/re-rendered the details panel by this point,
    // so `button` may no longer be in the document at all.
    if (button.isConnected) { button.disabled = false; delete button.dataset.confirmed; button.textContent = 'Delete…'; button.classList.remove('confirm-danger'); }
  }
}

async function compareEntryWithRemote(entry) {
  // Compare & Sync now opens on the Local Drive tab by default. Without
  // forcing Git mode here too, this landed the user on that unrelated
  // two-independent-folders panel while the actual git-compare data it
  // had just fetched sat hidden behind it — "took me to Compare & Sync and
  // didn't compare the file" from the outside, even though the row
  // lookup below did succeed.
  const submodule = submoduleBoundaryFor(entry.relative_path);
  const relativePath = submodule ? innerPathForSubmodule(submodule, entry.relative_path) : entry.relative_path;
  setCompareOrigin(parentPathOf(relativePath), submodule || '');
  state.comparisonSession = (state.comparisonSession || 0) + 1;
  const context = state.comparisonContext, session = state.comparisonSession;
  state.commanderFocus = relativePath; state.commanderPath = parentPathOf(relativePath); state.view = 'commander'; state.compareMode = 'git'; state.gitCompareMode = 'workspace'; state.compareFlatMode = false; state.commanderRows = []; render();
  try { await ensureComparisonContext(context); }
  catch (error) { if (state.comparisonContext === context) { state.commanderComparisonError = String(error); render(); } return; }
  if (state.comparisonContext !== context || state.comparisonSession !== session || state.view !== 'commander') return;
  if (!comparisonBranches().some(branch => branch.remote && branch.name === state.remoteRef)) {
    state.remoteRef = comparisonBranches().find(branch => branch.current)?.upstream || comparisonBranches().find(branch => branch.remote)?.name || '';
  }
  await openCommanderDirectory(state.commanderPath);
  if (state.comparisonContext !== context || state.comparisonSession !== session || state.view !== 'commander') return;
  const row = state.commanderRows.find(item => item.relative_path === relativePath);
  if (row?.local?.kind === 'file' && row.remote?.kind === 'file') submodule ? openWorkspaceRevisionFileCompare(row) : openFileCompare(row); else status('This file is not available on both local and selected remote', 'error');
}
async function runEntryFileAction(entry, action) {
  const staged = (state.changes || []).some(change => change.path === entry.relative_path && change.staged);
  const explanations = { head: `${staged ? 'Warning: this file is currently staged.\n\n' : ''}RESTORE: this permanently discards ALL staged and unstaged edits in this file. The file on disk and its index entry will become identical to the last commit (HEAD), removing this file from staging. Other files remain unchanged. This cannot be undone. Continue?`, stage: 'Add this file to the staging area?', unstage: 'UNSTAGE: remove this file from staging. Your edits on disk are kept exactly as they are — only the staging entry is removed. Continue?' };
  const successMessages = { head: `${entry.name}: restored from the last commit (HEAD) — edits on disk were discarded.`, stage: `${entry.name}: staged. It will be included in the next commit.`, unstage: `${entry.name}: unstaged — removed from staging, edits on disk were kept unchanged.` };
  const titles = { head: 'Restore file', stage: 'Stage file', unstage: 'Unstage file' };
  if (!await customConfirm(explanations[action], { title: titles[action], danger: action === 'head', okLabel: action === 'head' ? 'Discard everything' : 'Continue' })) return;
  if (!invoke) { status(`Preview: ${action} ${entry.name}`); showOperationToast(`Preview: ${action} ${entry.name}`); return; }
  try {
    if (action === 'head') await invoke('restore_file', { repositoryPath: state.repository.path, relativePath: entry.relative_path, sourceRef: 'HEAD' }); else await invoke(action === 'stage' ? 'stage_files' : 'unstage_files', { path: state.repository.path, files: [entry.relative_path] });
    // Stage/unstage/restore-from-HEAD only ever change status and this one
    // file's content — never branches, history, stashes, or a submodule
    // sync pass, so a full loadRepository isn't needed to reflect it.
    await refreshStatusAndFolder(state.repository.path, state.currentPath);
    if (state.selectedEntry?.relative_path === entry.relative_path) await selectEntry(entry.relative_path);
    status(successMessages[action]); showOperationToast(successMessages[action], 'success');
  } catch (error) { const message = handleError(error); showOperationToast(`Failed: ${message}`, 'error'); }
}

// Each read/save/blame response belongs to one immutable editor session.
// Closing/reopening or changing repositories cannot retarget it to another file.
let editorSession = null;
let editorOpenSequence = 0;
function editorSessionCurrent(session) {
  return !!session && editorSession === session && refs.editorDialog.open &&
    (session.readOnly || (session.workspacePath === state.repository?.path && session.repositoryGeneration === repoOpenGeneration));
}
function closeEditorSession(session) {
  if (editorSession !== session) return;
  editorSession = null; state.editingConflict = null; state.editingPath = ''; state.editorOriginal = '';
  refs.editorDialog.close();
}
async function requestEditorClose() {
  const session = editorSession;
  if (!session) { refs.editorDialog.close(); return true; }
  if (session.saving || session.confirmingClose) return false;
  if (session.ready && !session.readOnly && refs.editorContent.value !== session.original) {
    session.confirmingClose = true;
    let discard;
    try { discard = await customConfirm('Discard the unsaved edits in this editor? The file on disk will not be changed.', { title: 'Unsaved edits', okLabel: 'Discard edits', danger: true }); }
    finally { session.confirmingClose = false; }
    if (!discard || editorSession !== session) return false;
  }
  closeEditorSession(session); return true;
}
function openEditor(entry) {
  return openEditorDocument({ title: `Edit ${entry.name}`, repositoryPath: state.repository?.path, relativePath: entry.relative_path });
}
async function openEditorDocument(options) {
  const sequence = ++editorOpenSequence;
  const workspacePath = state.repository?.path, repositoryGeneration = repoOpenGeneration;
  if (refs.editorDialog.open && !await requestEditorClose()) return;
  if (sequence !== editorOpenSequence || workspacePath !== state.repository?.path || repositoryGeneration !== repoOpenGeneration) return;
  const session = { ...options, workspacePath, repositoryGeneration, ready: false, saving: false, original: '', blame: [], matches: [], matchIndex: -1, lineEnding: '\n' };
  editorSession = session; state.editingPath = session.relativePath; state.editingConflict = session.conflict || null; state.editorOriginal = '';
  refs.editorTitle.textContent = session.title; refs.editorPath.textContent = session.relativePath;
  refs.editorContent.value = ''; refs.editorContent.placeholder = 'Loading file…'; refs.editorContent.disabled = true; refs.editorContent.readOnly = !!session.readOnly;
  $('#editorError').hidden = true; $('#editorSearch').value = ''; $('#editorSearchStatus').textContent = '';
  $('#editorSearchPrevious').disabled = true; $('#editorSearchNext').disabled = true;
  $('#editorBlame').textContent = ''; $('#editorPosition').textContent = 'Ln 1, Col 1';
  refs.editorDialog.showModal(); updateEditorSaveState();
  try {
    const file = session.previewContent != null ? { content: String(session.previewContent) } : !invoke ? { content: 'Preview editor\n' } :
      await invoke('read_text_file', { repositoryPath: session.repositoryPath, relativePath: session.relativePath });
    if (!editorSessionCurrent(session)) return;
    // Textareas normalize CRLF to LF. Preserve uniform Windows line endings on save.
    session.lineEnding = file.content.includes('\r\n') && !file.content.replaceAll('\r\n', '').includes('\n') ? '\r\n' : '\n';
    refs.editorContent.value = file.content; session.original = refs.editorContent.value; state.editorOriginal = session.original;
    session.ready = true; refs.editorContent.disabled = false; refs.editorContent.placeholder = '';
    updateEditorSaveState(); updateEditorSearch(); updateEditorPosition(); refs.editorContent.focus(); addEditorBlameHints(session);
  } catch (error) {
    if (!editorSessionCurrent(session)) return;
    refs.editorContent.placeholder = 'File could not be loaded.';
    $('#editorError').textContent = `Cannot open this file: ${String(error?.message || error)}`; $('#editorError').hidden = false;
    jsPerfLog(`editor_read: result=error category=${editorErrorCategory(error)} session=${sequence}`, 0);
    updateEditorSaveState();
  }
}
function editorErrorCategory(error) {
  const message = String(error?.message || error).toLowerCase();
  if (/nul|binary/.test(message)) return 'binary-or-nul';
  if (/2 mb|too large/.test(message)) return 'size-limit';
  if (/utf-8/.test(message)) return 'unsupported-encoding';
  return diagnosticErrorCategory(error);
}
async function addEditorBlameHints(session = editorSession) {
  if (!invoke || !editorSessionCurrent(session) || session.conflict || session.readOnly) return;
  try {
    const blame = await invoke('file_blame', { repositoryPath: session.repositoryPath, relativePath: session.relativePath });
    if (!editorSessionCurrent(session)) return;
    session.blame = blame?.lines || []; updateEditorPosition();
  } catch (error) {
    if (!editorSessionCurrent(session)) return;
    $('#editorBlame').textContent = 'Line authors unavailable';
    jsPerfLog(`editor_blame: result=error category=${editorErrorCategory(error)}`, 0);
  }
}
function updateEditorPosition() {
  const before = refs.editorContent.value.slice(0, refs.editorContent.selectionStart || 0);
  const line = before.split('\n').length, column = before.length - before.lastIndexOf('\n');
  $('#editorPosition').textContent = `Ln ${line}, Col ${column}`;
  const session = editorSession;
  const info = session?.ready && refs.editorContent.value === session.original ? session.blame[line - 1] : null;
  $('#editorBlame').textContent = info?.author ? `${info.author} · ${info.date}` : '';
  $('#editorBlame').title = info?.message || '';
}
function updateEditorSearch() {
  const session = editorSession;
  if (!session) return;
  const query = $('#editorSearch').value, matchCase = $('#editorMatchCase').checked;
  session.matches = []; session.matchIndex = -1;
  // Bound bookkeeping for repeated single-character queries in large files.
  if (query) {
    // Escape literal text; native case-insensitive matching keeps offsets in
    // the original string even for characters whose lowercase form expands.
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), matchCase ? 'g' : 'gi');
    let match;
    while (session.matches.length < 10000 && (match = pattern.exec(refs.editorContent.value))) session.matches.push(match.index);
  }
  session.searchQuery = query; session.matchCase = matchCase;
  const count = session.matches.length;
  $('#editorSearchStatus').textContent = !query ? '' : count ? `${count}${count === 10000 ? '+' : ''} matches` : 'No matches';
  $('#editorSearchPrevious').disabled = !session.ready || !count; $('#editorSearchNext').disabled = !session.ready || !count;
}
function moveEditorSearch(direction = 1) {
  const session = editorSession;
  if (!session?.ready) return;
  if (session.searchQuery !== $('#editorSearch').value || session.matchCase !== $('#editorMatchCase').checked) updateEditorSearch();
  if (!session.matches.length) return;
  session.matchIndex = session.matchIndex < 0 ? (direction < 0 ? session.matches.length - 1 : 0) :
    (session.matchIndex + direction + session.matches.length) % session.matches.length;
  const offset = session.matches[session.matchIndex];
  const keepSearchFocus = document.activeElement === $('#editorSearch');
  refs.editorContent.focus(); refs.editorContent.setSelectionRange(offset, offset + session.searchQuery.length);
  // Keep the selected match visible without changing text or the undo history.
  const line = refs.editorContent.value.slice(0, offset).split('\n').length - 1;
  const lineHeight = parseFloat(getComputedStyle(refs.editorContent).lineHeight) || 19;
  refs.editorContent.scrollTop = Math.max(0, line * lineHeight - refs.editorContent.clientHeight / 2);
  $('#editorSearchStatus').textContent = `${session.matchIndex + 1} / ${session.matches.length}${session.matches.length === 10000 ? '+' : ''}`;
  updateEditorPosition();
  if (keepSearchFocus) $('#editorSearch').focus();
}
function updateEditorSaveState() {
  const session = editorSession, dirty = !!session?.ready && refs.editorContent.value !== session.original;
  const current = editorSessionCurrent(session);
  $('#saveFile').disabled = !current || !session.ready || session.readOnly || session.saving || (!dirty && !session.conflict);
  refs.editorContent.disabled = !session?.ready || !!session.saving;
  $('#editorSearch').disabled = !session?.ready;
  $('#closeEditor').disabled = !!session?.saving; $('#cancelEditor').disabled = !!session?.saving;
  $('#saveFile').textContent = session?.saving ? 'Saving…' : session?.conflict ? 'Save & mark resolved' : 'Save file';
  $('#editorSaveState').textContent = !current ? 'Repository changed — reopen this file before saving.' : session.readOnly ? 'Read-only preview · no repository path verified' :
    session.saving ? 'Saving locally…' : !session.ready ? ($('#editorError').hidden ? 'Loading file…' : 'File not loaded · saving disabled') :
    dirty ? 'Unsaved local edits' : `Saved locally · UTF-8 · ${session.lineEnding === '\r\n' ? 'CRLF' : 'LF'} · maximum 2 MB`;
  $('#editorSaveState').classList.toggle('warning', dirty || !current);
}
async function saveEditor(event) {
  event?.preventDefault();
  const session = editorSession;
  updateEditorSaveState();
  if ($('#saveFile').disabled) return;
  const folder = state.currentPath;
  session.saving = true; $('#editorError').hidden = true; updateEditorSaveState();
  try {
    await saveEditorContent(session);
    if (!editorSessionCurrent(session)) return;
    if (session.conflict && invoke) {
      const { target, path } = session.conflict;
      await invoke('resolve_conflict', { repositoryPath: session.repositoryPath, targetPath: target.targetPath, relativePath: path, resolution: 'manual' });
      if (!editorSessionCurrent(session)) return;
    }
    closeEditorSession(session);
    if (session.conflict) {
      status(`${session.conflict.path}: marked resolved.`); showOperationToast(`${session.conflict.path}: marked resolved.`, 'success');
      await refreshConflictsDialog(session.conflict.target);
    } else if (invoke) {
      directoryCache.clear(); await loadRepository(session.workspacePath, { reopenPath: folder }); status(`Saved ${session.relativePath}`);
    }
  } catch (error) {
    if (!editorSessionCurrent(session)) {
      // The write already succeeded and the editor closed; an error in the
      // existing post-save refresh must still be visible, not mistaken for
      // a failed write or silently swallowed as a stale editor response.
      if (!editorSession && state.repository?.path === session.workspacePath) handleError(error);
      return;
    }
    $('#editorError').textContent = `Could not complete save: ${String(error?.message || error)}`; $('#editorError').hidden = false;
    jsPerfLog(`editor_save: result=error category=${editorErrorCategory(error)}`, 0);
  } finally {
    session.saving = false;
    if (editorSession === session) updateEditorSaveState();
  }
}
async function saveEditorContent(session = editorSession) {
  if (!editorSessionCurrent(session) || !session.ready || session.readOnly) throw new Error('File is not ready for saving. Reopen it and retry.');
  const content = refs.editorContent.value;
  if (invoke) await invoke('write_text_file', { repositoryPath: session.repositoryPath, relativePath: session.relativePath,
    content: session.lineEnding === '\r\n' ? content.replaceAll('\n', '\r\n') : content });
  if (editorSessionCurrent(session)) { session.original = content; state.editorOriginal = content; }
}

// Deliberately never touches state.repository/branches/commits/changes/
// stashes — those stay the parent repository throughout, so Explorer,
// Commander, Remotes and the breadcrumb are unaffected by having a
// submodule's graph open. The submodule's own data lives only in
// state.submoduleGraph, read exclusively through activeGraphData() (see its
// own comment) by the graph view's own rendering code.
// Bumped by every openSubmoduleGraph call and by closeSubmoduleGraph — a
// response belonging to an older generation (a different submodule opened
// right after this one, or the user having left the graph view entirely
// before this request came back) must never overwrite whatever's on screen
// now. Without this, opening submodule A then quickly submodule B, with A's
// backend call happening to finish after B's, would silently replace B's
// graph with A's data.
let submoduleGraphGeneration = 0;

async function openSubmoduleGraph(entry, options = {}) {
  rememberComparisonSession();
  const refreshingGraph = options.refresh && state.submoduleGraph?.relativePath === entry.relative_path ? state.submoduleGraph : null;
  if (!refreshingGraph) clearDetails('Select a submodule commit');
  // Captured immutably, synchronously, before any await — entry (and
  // state.repository) could otherwise change while this is in flight, and
  // this request must keep addressing exactly the submodule it was asked
  // for, in exactly the parent repository it was asked from.
  const parentRepositoryPath = state.repository?.path;
  const relativePath = entry.relative_path;
  const name = entry.name;
  const generation = ++submoduleGraphGeneration;
  jsPerfLog(`openSubmoduleGraph request (parent=${anonymizeForLog(parentRepositoryPath)}, relativePath=${relativePath})`, 0);
  if (!invoke) { state.submoduleGraph = { name, parentRepositoryPath, relativePath, repository: { path: '', name, current_branch: '' }, branches: [], commits: [], changes: [], stashes: [], primaryBranch: null }; state.view = 'graph'; render(); return; }
  try {
    const data = await invoke('submodule_repository', { repositoryPath: parentRepositoryPath, relativePath });
    if (generation !== submoduleGraphGeneration || state.repository?.path !== parentRepositoryPath) { jsPerfLog(`openSubmoduleGraph IGNORED (superseded — generation was ${generation}, now ${submoduleGraphGeneration})`, 0); return; }
    // Belt-and-suspenders on top of the backend's own guarantee (submodule_repository
    // now refuses, rather than silently falling back to the parent, when the
    // submodule's own Git metadata is missing — see internal_submodule_repository):
    // never apply a result whose repository.path isn't genuinely the submodule's
    // own, distinct from the parent it was requested from.
    const resultPath = data.repository?.path || '';
    if (!resultPath || resultPath === parentRepositoryPath) {
      jsPerfLog(`openSubmoduleGraph IGNORED (result path did not resolve to a distinct submodule repository)`, 0);
      handleError('Could not open this submodule\'s own repository — its Git metadata may be missing or invalid. Initialize/reset the submodule first.');
      return;
    }
    // Temporary, deliberately verbose diagnostic for the "does the graph
    // ever show the wrong submodule" report — same shape as the backend's
    // own log line, so the two can be compared directly: a real
    // cross-contamination bug would show two different relativePath
    // requests resolving to the same HEAD/commit OIDs here.
    const firstThree = (data.commits || []).slice(0, 3).map(c => `${(c.id || '').slice(0, 8)}:${c.subject}`).join(' | ');
    // Message C, point 9: requested path, resolved workdir+gitdir,
    // repository identity, current ref, and the semantic shape of the
    // history walk that produced this — a genuine cross-contamination bug
    // (this resolving to the parent, or to a sibling submodule) would show
    // up here as a gitdir/head mismatch against what the backend's own
    // matching log line (submodule_repository, repository.rs) reports for
    // the same request.
    const refDescription = data.repository?.head_detached ? `detached at ${(data.repository.head_oid || '').slice(0, 8)}` : (data.repository?.current_branch || '(none)');
    jsPerfLog(`openSubmoduleGraph APPLIED (generation=${generation}, requested_relative_path=${relativePath}, name=${name}, resolved_workdir=${anonymizeForLog(resultPath)}, resolved_gitdir=${anonymizeForLog(data.repository?.gitdir)}, url=${data.repository?.submodule_url || '(none)'}, ref=${refDescription}, head=${(data.repository?.head_oid || '').slice(0, 8)}, history_walk=revwalk(seed=heads+remotes+tags, sort=topological+time, window=${GRAPH_COMMIT_WINDOW}), branches=${(data.branches || []).length}, commits=${(data.commits || []).length}, first_commits=[${firstThree}])`, 0);
    // Keep the same context identity on refresh so Story/Full Graph and the
    // selected primary branch survive. Opening a different module still
    // creates an isolated context with the existing default settings.
    state.submoduleGraph = Object.assign(refreshingGraph || { primaryBranch: null }, { name, parentRepositoryPath, relativePath, repository: data.repository, branches: data.branches, commits: data.commits, changes: data.changes, stashes: data.stashes || [], commits_truncated: !!data.commits_truncated });
    state.view = 'graph';
    jsPerfLog(`openSubmoduleGraph before renderGraph (generation=${generation}, submoduleGraph.name=${state.submoduleGraph.name}, submoduleGraph.repository.path=${anonymizeForLog(state.submoduleGraph.repository.path)}, submoduleGraph.commits.length=${state.submoduleGraph.commits.length})`, 0);
    render();
  }
  catch (error) { if (generation === submoduleGraphGeneration && state.repository?.path === parentRepositoryPath) { jsPerfLog(`openSubmoduleGraph ERROR category=${diagnosticErrorCategory(error)}`, 0); handleError(error); } }
}

// Closes the submodule context (see closeSubmoduleGraph below for the same
// thing without forcing the Explorer view) and returns to Project Explorer —
// the only difference from just navigating to Explorer directly is that this
// remembers state.currentPath is already correct (it was never touched) so
// no repository reload is needed, just a folder repaint.
function leaveSubmoduleGraph() { if (!state.submoduleGraph) return; resetFooterForContextChange(); closeSubmoduleGraph(); state.view = 'explorer'; render(); openDirectory(state.currentPath, { force: true }); }

// Any navigation away from the graph view that ISN'T the explicit "Back to
// parent repository" button above — Project Explorer, Compare & Sync,
// Remotes, or opening a different repository entirely — must still safely
// close the submodule context so it can never be silently combined with
// whatever's navigated to next (a stale "Back to parent" later restoring a
// repository that isn't even open anymore, or a leftover primaryBranch
// picked for a submodule bleeding into the parent's own Branch Map).
function closeSubmoduleGraph() { state.submoduleGraph = null; submoduleGraphGeneration++; }

// The one explicit source of truth for every repository-sensitive UI
// surface outside the graph view itself — the Branches sidebar and every
// branch action (switch/create/rename/delete/menu) — mirroring
// activeGraphData()'s own resolution exactly (same state.submoduleGraph
// check), so the sidebar and the graph header can never disagree about
// which repository is active. Fixes the reported bug directly: the
// sidebar used to always render state.branches (the parent's) and every
// branch action used to always target state.repository.path, regardless
// of whether a submodule's own Branch Map was open.
function activeRepositoryContext() {
  if (state.submoduleGraph) {
    const g = state.submoduleGraph;
    return {
      isSubmodule: true, path: g.repository.path, parentPath: g.parentRepositoryPath, relativePath: g.relativePath,
      name: g.repository.name, branches: g.branches || [], currentBranch: g.repository.current_branch,
      headDetached: !!g.repository.head_detached, headOid: g.repository.head_oid,
    };
  }
  return {
    isSubmodule: false, path: state.repository?.path, parentPath: null, relativePath: null,
    name: state.repository?.name, branches: state.branches || [], currentBranch: state.repository?.current_branch,
    headDetached: !!state.repository?.head_detached, headOid: state.repository?.head_oid,
  };
}

let renderedBranchListKey;
function renderBranches() {
  const context = activeRepositoryContext();
  const { rows, detached, detachedAt } = selectBranchRows(context);
  const compareAnchor = graphBranchCompareAnchorMatches(context) ? state.graphBranchCompareAnchor : null;
  const compareSelection = branchCompareSelectionMatches(context) ? state.branchCompareSelection : null;
  const selectedBranches = compareSelection?.branches || [];
  // Compare what the list displays, including in-place ref updates. Handlers
  // resolve their repository at click time, never from a cached context.
  const key = JSON.stringify([context.path, context.isSubmodule, context.relativePath,
    detached, detached && detachedAt, rows, compareAnchor?.branch, selectedBranches]);
  if (key === renderedBranchListKey) return;
  const selectedBranchSet = new Set(selectedBranches);
  // Point 2 of the report: a detached submodule (or parent) must show its
  // own explicit "Detached HEAD at <sha>" row/status — never leave the
  // sidebar merely *not* highlighting anything, which reads as "nothing is
  // checked out" rather than the real, different state "on a specific
  // commit, no branch".
  const detachedRow = detached ? `<div class="branch-row detached-head-row active"><span class="branch-bullet detached"></span><span class="branch-name">Detached HEAD at ${esc((detachedAt || '').slice(0, 8))}</span></div>` : '';
  // Message E, point 9: this bullet used to be colored by the row's index
  // into the same `palette` the graph's lanes are colored from
  // (palette[index % palette.length]) — two entirely unrelated indices
  // sharing one finite color set, which visually implied a branch-to-lane
  // correspondence that was never real (a lane is a topology-driven
  // rendering slot the graph model itself reuses across unrelated commits —
  // see buildGraphModel's own doc comment in graph-model.js — not a stable
  // per-branch identity a sidebar row could legitimately mirror). Left
  // neutral (the bullet's plain CSS default) instead of inventing a mapping
  // that would just be a different false correspondence.
  const compareSelectionBar = selectedBranches.length ? `<div class="branch-compare-selection" role="status">
    <span><b>Selected · ${selectedBranches.length}/2</b><small>${selectedBranches.length === 1 ? `${esc(selectedBranches[0])} · Cmd/Ctrl-click one more` : `${esc(selectedBranches[0])} ↔ ${esc(selectedBranches[1])}`}</small></span>
    <span class="branch-compare-selection-actions"><button type="button" data-clear-branch-compare title="Clear branch selection">×</button><button type="button" data-run-branch-compare ${selectedBranches.length !== 2 ? 'disabled' : ''}>Compare</button></span>
  </div>` : '';
  refs.branches.innerHTML = compareSelectionBar + detachedRow + rows.map(branch => `<div class="branch-row ${branch.isHead ? 'active' : ''} ${branch.remote ? 'remote-branch' : 'local-branch'} ${branch.name === 'origin/main' ? 'primary-remote' : ''} ${compareAnchor?.branch === branch.name ? 'compare-start' : ''} ${selectedBranchSet.has(branch.name) ? 'compare-selected' : ''}" data-branch="${esc(branch.name)}" data-is-remote="${branch.remote ? 'true' : 'false'}" ${selectedBranchSet.has(branch.name) ? `data-compare-order="${selectedBranches.indexOf(branch.name) + 1}" aria-selected="true"` : ''} title="Cmd/Ctrl-click to select this branch for comparison">
    <span class="branch-bullet"></span>
    <span class="branch-name" title="${esc(branch.name)}">${esc(branch.name)}</span>
    <div class="branch-row-actions">
      ${branch.isHead ? '<small title="Current branch">HEAD</small>' : branch.remote ? `<small title="${branch.name === 'origin/main' ? 'Primary remote branch' : 'Remote branch'}">${branch.name === 'origin/main' ? 'PRIMARY' : 'REMOTE'}</small>` : `<button class="switch-branch" data-branch="${esc(branch.name)}" title="Switch to ${esc(branch.name)}"><svg class="ui-icon switch-icon" viewBox="0 0 20 20" aria-hidden="true"><use href="#gdd-swap"/></svg></button>`}
      <button class="branch-menu" data-branch="${esc(branch.name)}" title="Branch actions"><svg class="ui-icon branch-more" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4h.01M10 10h.01M10 16h.01"/></svg></button>
    </div>
  </div>`).join('') || (detached ? '' : '<div class="empty-change">No branches</div>');
  refs.branches.querySelectorAll('.switch-branch').forEach(button => button.addEventListener('click', event => { event.stopPropagation(); switchBranch(button.dataset.branch, button); }));
  refs.branches.querySelectorAll('.branch-menu').forEach(button => button.addEventListener('click', event => { event.stopPropagation(); showBranchMenu(button.dataset.branch, event); }));
  refs.branches.querySelectorAll('.branch-row[data-branch]').forEach(row => {
    row.addEventListener('contextmenu', event => showBranchMenu(row.dataset.branch, event));
    row.addEventListener('click', event => {
      if ((!event.metaKey && !event.ctrlKey) || event.target.closest('button')) return;
      event.preventDefault();
      event.stopPropagation();
      toggleBranchCompareSelection(row.dataset.branch);
    });
  });
  refs.branches.querySelector('[data-clear-branch-compare]')?.addEventListener('click', clearBranchCompareSelection);
  refs.branches.querySelector('[data-run-branch-compare]')?.addEventListener('click', () => runSelectedBranchCompare().catch(error => handleError(error)));
  renderedBranchListKey = key;
}

// Message D, point 5: the "SUBMODULE PULL REQUEST" section exists at all
// only while a submodule's own Branch Map is actually open — never shown or
// queried the rest of the time, and always plainly labeled with
// *which* submodule so it can never be mistaken for the project's own PR
// section right above it.
function renderSubmodulePrHeading() {
  const active = !!state.submoduleGraph;
  refs.toggleSubmodulePrStatus.hidden = !active;
  refs.submodulePrStatusPanel.hidden = !active;
  if (active) { refs.submodulePrStatusLabel.textContent = `SUBMODULE PULL REQUEST · ${state.submoduleGraph.name}`; }
  else { submodulePrStatusPanel?.setExpanded(false); refs.submodulePrStatusArrow.classList.remove('expanded'); }
}

function showBranchMenu(branchName, event) {
  const context = activeRepositoryContext();
  const branch = (context.branches || []).find(item => item.name === branchName) || {};
  const anchor = graphBranchCompareAnchorMatches(context) ? state.graphBranchCompareAnchor : null;
  const isHead = !branch.remote && !!branch.current && !context.headDetached;
  const mutableLocal = !branch.remote && !isHead;
  const items = [
    { header: branch.remote ? 'Checkout · remote branch' : 'Checkout · local branch' },
    graphCheckoutBranchMenuItem(branchName, branch.remote ? 'remote_branch' : 'local_branch'),
  ];
  items.push(
    { separator: true },
    { header: 'Compare · read only' },
    { id: 'compare', label: `Compare ${branchName}…`, detail: 'Open a read-only branch comparison', kind: 'compare', run: () => openGraphBranchCompare(branchName) },
    { id: 'compare-start', label: 'Set as compare start', detail: branchName, kind: 'compare', run: () => { setGraphBranchCompareStart(branchName); renderBranches(); renderGraph(); } },
  );
  if (anchor && anchor.branch !== branchName) {
    items.push({ id: 'compare-with-start', label: 'Compare with selected start', detail: `${anchor.branch} → ${branchName}`, kind: 'compare', run: () => { const start = anchor.branch; state.graphBranchCompareAnchor = null; openGraphBranchCompare(start, branchName); } });
  }
  items.push(
    { separator: true },
    { header: 'Merge into current branch' },
    graphMergePreviewMenuItem(branchName),
    graphMergeMenuItem(branchName),
    { separator: true },
    { header: 'Reset / replace · moves current branch' },
    branchResetMenuItem(context, `refs/${branch.remote ? 'remotes' : 'heads'}/${branchName}`, branchName),
    ...cleanUpstreamMenuItems(context, [{ kind: branch.remote ? 'remote_branch' : 'local_branch', name: branchName }]),
  );
  if (mutableLocal) {
    items.push(
      { separator: true },
      { header: 'Manage selected local branch' },
      { id: 'rename', label: `Rename ${branchName}…`, detail: 'Rename this local branch', run: async () => { const newName = await customPrompt(`Rename branch "${branchName}" to:`, branchName, { title: 'Rename branch' }); if (newName && newName !== branchName) await renameBranch(branchName, newName); } },
      { id: 'delete', label: `Delete ${branchName}…`, detail: 'Delete the local branch reference', danger: true, run: async () => { if (await customConfirm(`Delete branch "${branchName}"?`, { title: 'Delete branch', danger: true, okLabel: 'Delete' })) await deleteBranch(branchName); } },
    );
  }
  showFloatingMenu(event, items);
}

// rename_branch/delete_branch are already fully generic on the backend —
// whatever repository_path they're given, parent or submodule's own — so
// the fix here is entirely about which path/refresh path this sends,
// never a backend change. Never state.repository.path unconditionally.
async function renameBranch(oldName, newName) {
  const context = activeRepositoryContext();
  if (!context.path) return;
  if (!invoke) { status(`Preview: renamed ${oldName} to ${newName}`); return; }
  try {
    status('Renaming branch…', 'busy');
    await invoke('rename_branch', { repositoryPath: context.path, oldName, newName });
    if (context.isSubmodule) await openSubmoduleGraph({ relative_path: context.relativePath, name: context.name });
    else await loadRepository(context.path, { keepPath: true });
    status(`Branch renamed to ${newName}`);
  }
  catch (error) { handleError(error); }
}

async function deleteBranch(branchName) {
  const context = activeRepositoryContext();
  if (!context.path) return;
  if (!invoke) { status(`Preview: deleted ${branchName}`); return; }
  try {
    status('Deleting branch…', 'busy');
    await invoke('delete_branch', { repositoryPath: context.path, branchName });
    if (context.isSubmodule) await openSubmoduleGraph({ relative_path: context.relativePath, name: context.name });
    else await loadRepository(context.path, { keepPath: true });
    status(`Branch ${branchName} deleted`);
  }
  catch (error) { handleError(error); }
}

function remoteUrlKind(url = '') {
  const value = String(url || '').trim();
  if (!value) return 'not configured';
  if (value.startsWith('http://') || value.startsWith('https://')) return 'HTTPS';
  if (value.startsWith('git@') || value.startsWith('ssh://')) return 'SSH';
  if (value.startsWith('file://') || value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('../') || value.startsWith('./')) return 'local path';
  return 'custom';
}

function remoteTrackingBranches(remoteName = '') {
  const prefix = `${remoteName}/`;
  return (state.branches || []).filter(branch => branch.remote && branch.name?.startsWith(prefix) && !branch.name.endsWith('/HEAD'));
}

function remoteCurrentBranchCandidate(remoteName = '') {
  const current = state.repository?.current_branch || '';
  if (!current) return '';
  const candidate = `${remoteName}/${current}`;
  return (state.branches || []).some(branch => branch.remote && branch.name === candidate) ? candidate : '';
}

function remoteBranchShortName(remoteBranch = '') {
  const parts = String(remoteBranch || '').split('/');
  return parts.length > 1 ? parts.slice(1).join('/') : remoteBranch;
}

function remoteTrackingSummary(remoteName = '') {
  const current = state.repository?.current_branch || '';
  if (state.repository?.head_detached) return { label: 'Current checkout', value: `Detached HEAD ${(state.repository?.head_oid || '').slice(0, 8)}`, detail: 'Detached HEAD does not track a remote branch.' };
  if (!current) return { label: 'Current checkout', value: 'No branch', detail: 'No local branch is checked out.' };
  const local = (state.branches || []).find(branch => !branch.remote && branch.name === current);
  const upstream = local?.upstream;
  return {
    label: 'Current local branch',
    value: current,
    detail: upstream ? `Tracks ${upstream}` : local && Object.hasOwn(local, 'upstream') ? 'No upstream available' : 'Upstream information not loaded yet',
    note: upstream ? '' : local && Object.hasOwn(local, 'upstream')
      ? 'No tracking branch could be resolved locally. A remote branch with the same name does not automatically establish tracking. Open Publish to choose a remote and review the destination; nothing is pushed until you confirm. If tracking was already configured, its remote reference may need to be fetched.'
      : '',
  };
}

function renderRemoteUrlRow(label, url) {
  if (!url) return '';
  return `<div class="remote-url-row"><span>${esc(label)}</span><code>${esc(url)}</code><button type="button" data-copy-remote-url="${esc(url)}">Copy</button></div>`;
}

function renderRemotes() {
  const totalRemoteBranches = (state.branches || []).filter(branch => branch.remote && !branch.name.endsWith('/HEAD')).length;
  const mainRemote = state.remotes[0]?.name || 'origin';
  const currentSummary = remoteTrackingSummary(mainRemote);
  const overview = `<article class="remote-overview">
    <div><h2>Remote overview</h2><p>Fetch downloads refs only. It never switches branch, merges, stages, commits or pushes.</p>${currentSummary.note ? `<p class="remote-tracking-note">${esc(currentSummary.note)}</p>` : ''}</div>
    <div class="remote-overview-grid">
      <span>${esc(currentSummary.label)}</span><strong>${esc(currentSummary.value)}</strong>
      <span>Upstream / tracking</span><strong>${esc(currentSummary.detail)}</strong>
      <span>Configured remotes</span><strong>${state.remotes.length}</strong>
      <span>Remote branches known locally</span><strong>${totalRemoteBranches}</strong>
    </div>
    <button type="button" data-fetch-all-remotes ${state.remotes.length ? '' : 'disabled'}>Fetch all remotes</button>
  </article>`;
  refs.remoteCards.innerHTML = overview + state.remotes.map(remote => {
    const trackingBranches = remoteTrackingBranches(remote.name);
    const currentCandidate = remoteCurrentBranchCandidate(remote.name);
    const urlRows = renderRemoteUrlRow(remote.fetch_url === remote.push_url ? 'FETCH + PUSH URL' : 'FETCH URL', remote.fetch_url)
      + (remote.push_url && remote.push_url !== remote.fetch_url ? renderRemoteUrlRow('PUSH URL', remote.push_url) : '');
    const orderedBranches = currentCandidate
      ? [currentCandidate, ...trackingBranches.map(branch => branch.name).filter(name => name !== currentCandidate)]
      : trackingBranches.map(branch => branch.name);
    const sampleBranches = orderedBranches.slice(0, 4).map(name => `<code title="${esc(name)}" class="${name === currentCandidate ? 'current-remote-candidate' : ''}">${esc(name)}</code>`).join('');
    const moreBranches = trackingBranches.length > 4 ? `<small>+${trackingBranches.length - 4} more</small>` : '';
    const remoteSummary = remoteTrackingSummary(remote.name);
    return `<article class="remote-card">
      <div class="remote-symbol"><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true"><use href="#gdd-cloud"/></svg></div>
      <div class="remote-card-main">
        <div class="remote-card-head"><h2>${esc(remote.name)}</h2><span>${esc(remoteUrlKind(remote.fetch_url))}</span></div>
        <div class="remote-facts">
          <span>${esc(remoteSummary.value)} · ${esc(remoteSummary.detail)}</span>
          ${currentCandidate ? `<span>Same-name remote branch: ${esc(currentCandidate)} (not proof of tracking)</span>` : ''}
          <span>${trackingBranches.length ? `${trackingBranches.length} remote branch${trackingBranches.length === 1 ? '' : 'es'} · checkout one to create a local tracking branch` : 'No remote branches listed locally'}</span>
        </div>
        <div class="remote-branch-strip">${sampleBranches}${moreBranches}</div>
        <div class="remote-url-list">${urlRows}</div>
      </div>
      <button type="button" class="remote-fetch-button" data-fetch-remote="${esc(remote.name)}">Fetch now</button>
    </article>`;
  }).join('') + (state.remotes.length ? '' : '<div class="remote-empty">No remote is configured. Add a remote before publishing; nothing is sent automatically.</div>');
  refs.remoteCards.querySelectorAll('[data-fetch-remote]').forEach(button => button.addEventListener('click', () => fetchRemote(button.dataset.fetchRemote, button)));
  refs.remoteCards.querySelector('[data-fetch-all-remotes]')?.addEventListener('click', event => fetchAllRemotes(event.currentTarget));
  refs.remoteCards.querySelectorAll('[data-copy-remote-url]').forEach(button => button.addEventListener('click', () => copyText(button.dataset.copyRemoteUrl || '', 'Remote URL copied.')));
}

const loadRemotesGuard = createRequestGuard();
async function loadRemotes(options = {}) {
  rememberComparisonSession();
  if (state.view !== 'remotes') resetFooterForContextChange();
  state.view = 'remotes'; refs.search.value = ''; clearDetails('Remote configuration');
  const stillCurrent = loadRemotesGuard();
  if (invoke) {
    try { const remotes = await invoke('list_remotes', { repositoryPath: state.repository.path }); if (!stillCurrent()) return false; state.remotes = remotes; }
    catch (error) { if (!stillCurrent()) return false; if (options.throwOnError) throw error; handleError(error); return false; }
  } else state.remotes = [{ name: 'origin', fetch_url: 'git@example.com:vehicle-control.git', push_url: 'git@example.com:vehicle-control.git' }];
  if (!stillCurrent()) return false;
  render(); return true;
}
async function fetchRemote(name, button = null) {
  const repositoryPath = state.repository.path, generation = repoOpenGeneration;
  const finishButton = beginButtonOperation(button, 'Fetching…');
  try {
    status(`Fetching ${name}…`, 'busy'); await invoke('fetch_remote', { repositoryPath, remote: name });
    if (state.repository?.path !== repositoryPath || generation !== repoOpenGeneration) return;
    if (!await refreshAfterFetch(repositoryPath, `Fetch from ${name} completed.`)) return;
    status(`${name} updated`);
  }
  catch (error) { if (state.repository?.path === repositoryPath && generation === repoOpenGeneration) handleError(error); }
  finally { finishButton(); }
}
async function fetchAllRemotes(button = null) {
  if (!state.repository) return;
  if (!invoke) return status('Preview: fetched all remotes');
  const repositoryPath = state.repository.path, generation = repoOpenGeneration;
  const finishButton = beginButtonOperation(button, 'Fetching…');
  const startedAt = performance.now();
  jsPerfLog('fetchAllRemotes START', 0);
  try {
    status('Fetching every remote…', 'busy'); await invoke('fetch_all_remotes', { repositoryPath });
    if (state.repository?.path !== repositoryPath || generation !== repoOpenGeneration) return;
    if (!await refreshAfterFetch(repositoryPath, 'Fetch from all remotes completed.')) return;
    const msg = `${state.remotes.length} remote${state.remotes.length === 1 ? '' : 's'} updated`;
    status(msg); showOperationToast(msg, 'success'); jsPerfLog('fetchAllRemotes SUCCESS', performance.now() - startedAt);
  }
  catch (error) {
    jsPerfLog(`fetchAllRemotes ERROR category=${diagnosticErrorCategory(error)}`, performance.now() - startedAt);
    if (state.repository?.path === repositoryPath && generation === repoOpenGeneration) handleError(error);
  }
  finally { finishButton(); }
}
function limitedFetchProjectDetails(label, list = []) {
  if (!list.length) return '';
  const visible = list.slice(0, 4).map(item => `- ${item}`).join('\n');
  const extra = list.length > 4 ? `\n- …and ${list.length - 4} more` : '';
  return `\n${label}:\n${visible}${extra}`;
}
async function fetchProjectAndSubmodules(button = null) {
  if (!state.repository) return;
  if (!invoke) return status('Preview: fetched parent repository and submodules');
  const repositoryPath = state.repository.path, generation = repoOpenGeneration;
  const finishButton = beginButtonOperation(button, 'Fetching…');
  const startedAt = performance.now();
  jsPerfLog('fetchProjectAndSubmodules START', 0);
  try {
    status('Fetching parent repository and initialized submodules…', 'busy');
    const result = await invoke('fetch_project', { repositoryPath });
    if (state.repository?.path !== repositoryPath || generation !== repoOpenGeneration) return;
    const parentText = result.parent_fetched ? 'Parent updated' : 'Parent not updated';
    const submoduleText = `${result.submodules_fetched}/${result.submodules_total} submodule${result.submodules_total === 1 ? '' : 's'} fetched`;
    const skippedText = result.submodules_skipped ? ` · ${result.submodules_skipped} skipped` : '';
    const msg = `${parentText} · ${submoduleText}${skippedText}`;
    const details = `${limitedFetchProjectDetails('Skipped', result.warnings)}${limitedFetchProjectDetails('Errors', result.errors)}`;
    if (!await refreshAfterFetch(repositoryPath, `Fetch finished: ${msg}${details}`)) return;
    status(msg, result.errors?.length ? 'error' : '');
    showOperationToast(`${msg}${details}`, result.errors?.length ? 'error' : 'success');
    jsPerfLog(`fetchProjectAndSubmodules SUCCESS (parent=${result.parent_fetched}, submodules=${result.submodules_fetched}/${result.submodules_total}, skipped=${result.submodules_skipped}, errors=${result.errors?.length || 0})`, performance.now() - startedAt);
  }
  catch (error) {
    jsPerfLog(`fetchProjectAndSubmodules ERROR category=${diagnosticErrorCategory(error)}`, performance.now() - startedAt);
    if (state.repository?.path === repositoryPath && generation === repoOpenGeneration) handleError(error);
  }
  finally { finishButton(); }
}

let stashDialogContext = null;

function stashBoundaryForCurrentView(path = state.currentPath) {
  if (state.submoduleGraph) return state.submoduleGraph.relativePath;
  return submoduleBoundaryFor(path) || state.activeSubmodule?.path || null;
}

async function resolveStashContext(path = state.currentPath, explicitSubmodulePath = null) {
  if (!state.repository) return null;
  const relativePath = explicitSubmodulePath || stashBoundaryForCurrentView(path);
  if (!invoke) {
    const name = relativePath ? relativePath.split('/').pop() : state.repository.name;
    return { repository_path: state.repository.path, repository_name: name, current_branch: state.repository.current_branch, is_submodule: Boolean(relativePath), relative_path: relativePath, stashes: [] };
  }
  return relativePath
    ? invoke('list_submodule_stashes', { repositoryPath: state.repository.path, relativePath })
    : invoke('list_stashes', { repositoryPath: state.repository.path });
}

async function refreshAfterStashContext(context) {
  if (!context || !state.repository) return;
  directoryCache.clear();
  if (context.is_submodule && state.submoduleGraph?.repository?.path === context.repository_path) {
    await openSubmoduleGraph({ relative_path: context.relative_path, name: context.repository_name });
    return;
  }
  await loadRepository(state.repository.path, { reopenPath: state.currentPath });
}

async function stashWork({ projectOnly = false } = {}) {
  if (!state.repository) return;
  const generation = repoOpenGeneration;
  try {
    const context = projectOnly && invoke
      ? await invoke('list_stashes', { repositoryPath: state.repository.path }) : await resolveStashContext();
    if (!context || generation !== repoOpenGeneration) return;
    if (!invoke) { status(`Preview: changes stashed in ${context.repository_name}`); return; }
    status(`Saving changes in ${context.repository_name}…`, 'busy');
    await invoke('stash_changes', { repositoryPath: context.repository_path });
    if (!context.is_submodule) refs.commitMessage.value = '';
    await refreshAfterStashContext(context);
    const message = `Changes in ${context.repository_name} were stashed. Open “Stashes” while browsing this same repository to restore them.`;
    status(message); showOperationToast(message, 'success'); updateStashUI();
  } catch (error) { handleError(error); }
}

async function stashSubmoduleWork(entry) {
  if (!state.repository || entry.kind !== 'submodule') return;
  try {
    const context = await resolveStashContext('', entry.relative_path); if (!context) return;
    if (!invoke) return status(`Preview: changes stashed in ${entry.name}`);
    status(`Saving changes inside ${entry.name}…`, 'busy');
    await invoke('stash_changes', { repositoryPath: context.repository_path });
    await refreshAfterStashContext(context);
    const message = `Uncommitted changes inside ${entry.name} were stashed. The parent project was not changed.`;
    status(message); showOperationToast(message, 'success'); updateStashUI();
  } catch (error) { handleError(error); }
}

let stashView = null;
function openStashesDialogForContext(context) {
  stashDialogContext = context;
  if (!stashView) stashView = StashesView.create({
    dialog: refs.stashesDialog, list: refs.stashesList, invoke,
    confirm: customConfirm, onMutation: refreshAfterStashContext, onError: handleError,
    loadCounts: (repositoryPath, stashIds) => invoke('stash_file_counts', { repositoryPath, stashIds }),
    notify: (message, conflicts) => { status(message); showOperationToast(message, conflicts ? '' : 'success'); },
    onScope: scope => {
      stashDialogContext = scope;
      if (state.repository?.path === scope.repository_path) { state.stashes = scope.stashes; state.hasStash = scope.stashes.length > 0; }
      if (state.submoduleGraph?.repository?.path === scope.repository_path) state.submoduleGraph.stashes = scope.stashes;
      updateStashUI();
    },
    onApplied: async (scope, conflicted) => {
      if (!conflicted) return;
      const conflicts = await invoke('list_conflicts', { repositoryPath: scope.repository_path, targetPath: '' });
      openConflictsDialog({kind:'stash', repositoryPath:scope.repository_path, targetPath:'', isSubmodule:scope.is_submodule, label:scope.repository_name, stashContext:scope}, conflicts);
    },
  });
  stashView.open(context);
}

async function showSubmoduleStashes(entry) {
  if (!state.repository || entry.kind !== 'submodule') return;
  try { const context = await resolveStashContext('', entry.relative_path); if (context) openStashesDialogForContext(context); }
  catch (error) { handleError(error); }
}

async function stashOneFile(path) {
  if (!state.repository) return;
  if (!invoke) { status(`Preview: ${path} stashed`); return; }
  try {
    const context = await resolveStashContext(path, submoduleBoundaryFor(path)); if (!context) return;
    status(`Setting ${path} aside…`, 'busy');
    await invoke('stash_file', { repositoryPath: state.repository.path, relativePath: path });
    await refreshAfterStashContext(context); updateStashUI();
    // The stashed file just went back to its committed state, so the details
    // panel (if it's the one showing) needs to drop its now-stale "Modified"
    // banner and action buttons rather than keep them around.
    if (state.selectedEntry?.relative_path === path) await selectEntry(path);
    const message = `${path} was moved to ${context.repository_name}'s stash. Open “Stashes” in that repository to restore it.`;
    status(message); showOperationToast(message, 'success');
  } catch (error) { handleError(error); }
}

// "Stashes" opens the full list rather than blindly restoring whatever
// happens to be most recent — with per-file stash making it common to have
// several at once, silently guessing which one you meant was the actual
// complaint ("I can't find the list of stashes anywhere").
async function popStash() {
  if (!state.repository) return;
  try {
    const context = await resolveStashContext(); if (!context) return;
    openStashesDialogForContext(context);
  } catch (error) { handleError(error); }
}

async function refreshStashesList() {
  if (refs.stashesDialog.open) await stashView?.refresh();
}

function updateStashUI() {
  const relativePath = stashBoundaryForCurrentView();
  const name = state.submoduleGraph?.repository?.name || relativePath?.split('/').pop() || state.repository?.name || 'project';
  const isSubmodule = Boolean(relativePath);
  // This is intentionally repository-scoped, not folder-scoped: it stashes
  // the main project or the submodule currently being browsed. Keep the
  // short visible label generic ("Stash changes") and explain the exact scope in
  // the tooltip so it cannot be mistaken for a folder-only operation.
  $('#stashWork').title = `Stash changes in the current repository — sets aside uncommitted changes only in ${isSubmodule ? `the ${name} submodule` : 'the main project'} you are currently browsing (not just this one folder). A parent project and each submodule have separate stashes.`;
  // Same rule as every other button in that row (Commit folder, Add
  // submodule, History, Changes in folder) — without this it was the one
  // button left stranded alone in an otherwise-empty toolbar the moment you
  // left Explorer for Graph/Compare & Sync/Remotes. The Ctrl+Shift+S shortcut
  // still works everywhere regardless — that's calling stashWork() directly,
  // never gated on this element's visibility.
  // Stashing is exposed from the selected item/details panel and the
  // sidebar's Stashes section; the header should stay focused on navigation
  // and repository-level actions.
  $('#stashWork').hidden = true;
  $('#stashListSubtitle').textContent = isSubmodule ? `View saved changes in ${name}` : 'View saved project changes';
  $('#stashWork').disabled = !state.repository || Boolean(state.activeSubmodule && !state.activeSubmodule.statusReady);
  $('#popStash').disabled = !state.repository;
}

// ---- Git DAG / topology model -------------------------------------------
// reachableFrom/buildGraphModel used to live here; they moved to their own
// file, graph-model.js (loaded by index.html right before this script), so
// they can be exercised by a real, automated test suite (tests/graph-model.
// test.js, run with `node --test`) instead of relying on hand-tracing
// documented in a comment. Nothing else changed: both are still ordinary
// globals by the time this file runs, called exactly as before.

const LANE_WIDTH = 30;
// Mirrors the backend's own GRAPH_COMMIT_WINDOW — used only as the page size
// for "Load older" requests; the backend is always the actual source of
// truth for whether more history exists (commitsTruncated/has_more).
const GRAPH_COMMIT_WINDOW = 500;
const laneX = lane => LANE_WIDTH / 2 + lane * LANE_WIDTH;

// Point 5 of the rework: a subtle, collapsible legend at the base of the
// graph — <details>/<summary> gives the collapse behavior natively (same
// pattern the Help panel already uses), no JS needed for it. Built once as
// a constant, not per-render: it never depends on anything in `state`.
const GRAPH_LEGEND_HTML = `<details class="graph-legend">
  <summary>How to read this map</summary>
  <div class="graph-legend-grid">
    <span><i class="legend-glyph">●</i>Commit — A saved point in repository history</span>
    <span><i class="legend-glyph">◎</i>HEAD — The commit currently checked out</span>
    <span><i class="legend-glyph">⑂</i>Branch point — A common ancestor or lane transition</span>
    <span><i class="legend-glyph legend-tag">◆</i>TAG — A named release or version</span>
    <span><i class="legend-swatch kind-local_branch"></i>Local branch — Cyan label</span>
    <span><i class="legend-swatch kind-remote_branch"></i>Remote branch — Slate label</span>
    <span><i class="legend-swatch primary-remote"></i>origin/main — Red primary-remote marker</span>
    <span><i class="legend-line"></i>Line — A real parent relationship between commits</span>
    <span><i class="legend-swatch legend-merge"></i>MERGE — Hollow node; a commit with multiple parents</span>
    <span><i class="legend-glyph">…</i>Older history is available but not loaded</span>
  </div>
  <p class="graph-legend-note">Lane colors are visual guides only; they do not permanently identify a branch.</p>
</details>`;

// Turns selectRefBadges' pure selection (graph-model.js) into markup. Badge
// color is by *kind* now, not by lane — lanes/colors are exclusively about
// the graph's own topology (point 1 of the rework: never inferred as
// meaning anything about a specific branch), while a badge's color is
// exactly the opposite: a fixed, stable signal for what *kind* of ref it
// is, the same on every row it ever appears on. A tag badge also carries
// its own click handler (see renderGraph) separate from the row's —
// clicking a tag shows *that tag's* detail (lightweight/annotated, full
// name), clicking anywhere else on the row selects the commit.
const REF_BADGE_ICON = { tag: '◆ ' };
function refsBadges(refList, isHead, currentBranchName) {
  const { badges, overflowTags, overflowBranches } = selectRefBadges(refList, { isHead, currentBranchName });
  if (!badges.length && !overflowTags.length && !overflowBranches.length) return '';
  const branchCompareAnchor = graphBranchCompareAnchorMatches(activeRepositoryContext()) ? state.graphBranchCompareAnchor : null;
  // Native hover text is not clipped by the graph's ellipsis/overflow containers.
  // Keep the full ref first, followed by the existing click/compare guidance.
  // HEAD already has a dedicated marker beside the commit subject.
  const badgeHtml = badges.filter(badge => badge.kind !== 'head').map(badge => {
    if (badge.kind === 'tag') return `<b class="ref-pill kind-tag" data-tag-name="${esc(badge.name)}" title="${esc(badge.name)}\nClick for tag details">${REF_BADGE_ICON.tag}${esc(badge.name)}</b>`;
    const compareSelected = branchCompareAnchor?.branch === badge.name ? ' compare-start' : '';
    const compareTip = compareSelected
      ? 'Compare start selected — click another branch to compare'
      : branchCompareAnchor
        ? `Click to compare ${branchCompareAnchor.branch} with this branch`
        : 'Click to select as compare start; right-click for actions';
    if (badge.kind === 'local_branch') return `<b class="ref-pill kind-local_branch branch-ref-pill${compareSelected}" data-graph-ref-kind="local_branch" data-graph-ref-name="${esc(badge.name)}" title="${esc(badge.name)}\n${esc(compareTip)}"><i>LOCAL</i>${esc(badge.name)}</b>`;
    if (badge.kind === 'remote_branch') return `<b class="ref-pill kind-remote_branch branch-ref-pill ${badge.name === 'origin/main' ? 'primary-remote' : ''}${compareSelected}" data-graph-ref-kind="remote_branch" data-graph-ref-name="${esc(badge.name)}" title="${esc(badge.name)}\n${esc(compareTip)}"><i>REMOTE</i>${esc(badge.name)}</b>`;
    return `<b class="ref-pill kind-${badge.kind}">${esc(badge.name)}</b>`;
  }).join('');
  const tagOverflow = overflowTags.length ? `<b class="ref-pill kind-tag ref-pill-more" title="${esc(overflowTags.map(t => t.name).join('\n'))}">+${overflowTags.length} tags</b>` : '';
  const branchOverflow = overflowBranches.length ? `<b class="ref-pill ref-pill-more" title="${esc(overflowBranches.map(b => b.name).join('\n'))}">+${overflowBranches.length}</b>` : '';
  return badgeHtml || tagOverflow || branchOverflow ? `<span class="ref-pills">${badgeHtml}${tagOverflow}${branchOverflow}</span>` : '';
}

// The graph view renders one of two entirely separate repositories: the
// parent (state.repository/branches/commits/stashes, untouched by entering a
// submodule's graph) or, while state.submoduleGraph is set, that submodule's
// own data — kept in its own namespace specifically so Explorer, Commander,
// Remotes and the breadcrumb never see anything but the parent repository,
// no matter what's on screen in the graph view. Every read the graph needs
// goes through this one accessor instead of state.repository/branches/
// commits/stashes directly, so there's exactly one place that decides which
// repository is "active" for graph purposes.
function activeGraphData() {
  if (state.submoduleGraph) {
    const g = state.submoduleGraph;
    return { path: g.repository.path, name: g.repository.name, gitdir: g.repository.gitdir, submoduleUrl: g.repository.submodule_url, currentBranch: g.repository.current_branch, headOid: g.repository.head_oid, headDetached: !!g.repository.head_detached, branches: g.branches, commits: g.commits, stashes: g.stashes || [], commitsTruncated: !!g.commits_truncated };
  }
  return { path: state.repository?.path, name: state.repository?.name, gitdir: state.repository?.gitdir, submoduleUrl: undefined, currentBranch: state.repository?.current_branch, headOid: state.repository?.head_oid, headDetached: !!state.repository?.head_detached, branches: state.branches, commits: state.commits, stashes: state.stashes, commitsTruncated: !!state.commits_truncated };
}
// state.graphPrimaryBranch (the parent's own "Primary" picker choice) must
// never leak into a submodule's graph, or vice versa — each submodule (and
// the parent) keeps its own choice, isolated in state.submoduleGraph.primaryBranch.
function activeGraphPrimaryBranch() { return state.submoduleGraph ? state.submoduleGraph.primaryBranch : state.graphPrimaryBranch; }
function setActiveGraphPrimaryBranch(name) { if (state.submoduleGraph) state.submoduleGraph.primaryBranch = name; else state.graphPrimaryBranch = name; }

// Branch Map-only presentation state. Separate choices preserve the original
// Full Graph primary/filter settings; new repository contexts default to Full.
const branchStoryViews = new WeakMap();
// Diagnostic facts only; no extra Git query or graph traversal.
function traceGraphStart(event, g, facts) {
  jsPerfLog(`graph_start: ${JSON.stringify({ event, scope: state.submoduleGraph ? 'submodule' : 'parent',
    head: g.headOid || null, detached: !!g.headDetached, loaded: g.commits?.length || 0,
    truncated: !!g.commitsTruncated, ...facts })}`, 0);
}
// One small reflog lookup per selected branch/tip and repository context.
// No history walk, status scan, ref mutation or fallback to current merge-base.
function ensureStoryCreation(g, view, kind, branch, tip) {
  if (!invoke || kind !== 'branch' || !tip) { view.creation = null; return null; }
  const key = `${g.path}::${branch}::${tip}`;
  if (view.creation?.key === key) return view.creation.id;
  const entry = { key, id: null, pending: true };
  view.creation = entry;
  invoke('branch_story_creation', { repositoryPath: g.path, branch, tip }).then(id => {
    entry.id = id;
    traceGraphStart('creation_result', g, { mode: view.mode, source: 'local_reflog', tip, creation: id || null,
      current_selection: view.creation === entry });
  }).catch(error => {
    entry.error = String(error);
    traceGraphStart('creation_error', g, { mode: view.mode, source: 'local_reflog', tip, category: diagnosticErrorCategory(error), current_selection: view.creation === entry });
  }).finally(() => {
    entry.pending = false;
    if (state.view === 'graph' && activeBranchStoryView() === view && view.creation === entry) {
      const selected = state.selectedCommit?.id;
      renderGraph();
      // Metadata completion must not clear the user's existing inspection.
      if (selected) graphCommitRow(selected)?.classList.add('selected');
    }
  });
  return null;
}
function activeBranchStoryView() {
  if (state.historyScope || state.historyKind) return null;
  const context = state.submoduleGraph || state.repository;
  if (!context) return null;
  if (!branchStoryViews.has(context)) branchStoryViews.set(context, { mode: 'full', selection: null, refFilter: 'all' });
  return branchStoryViews.get(context);
}

// Ref kinds dim context by default. Explicit "Only these" uses the same
// disconnected result-list presentation as search, never a shortened DAG.
function activeGraphRefFilter() { return (state.submoduleGraph ? state.submoduleGraph.refFilter : state.graphRefFilter) || 'all'; }
function setActiveGraphRefFilter(value) { if (state.submoduleGraph) state.submoduleGraph.refFilter = value; else state.graphRefFilter = value; }
function activeGraphOnlyRefMatches() {
  const view = activeBranchStoryView();
  return !!(view?.mode === 'story' ? view.onlyRefMatches : state.submoduleGraph ? state.submoduleGraph.onlyRefMatches : state.graphOnlyRefMatches);
}
function setActiveGraphOnlyRefMatches(value) {
  const view = activeBranchStoryView();
  if (view?.mode === 'story') view.onlyRefMatches = !!value;
  else if (state.submoduleGraph) state.submoduleGraph.onlyRefMatches = !!value;
  else state.graphOnlyRefMatches = !!value;
}
// Capture the visible selection before replacing the filtered rows. An id
// remains stable across Load older pages, unlike a filtered row index.
function renderGraphFollowingSelection(stillCurrent, behavior = 'smooth') {
  const view = activeBranchStoryView(), mode = view?.mode;
  const selection = state.graphCommitSelection, selected = selectedGraphCommitIds();
  const focused = selected.includes(state.selectedCommit?.id) ? state.selectedCommit.id : selected.at(-1);
  const anchor = focused && graphCommitRow(focused) ? focused : null;
  renderGraph();
  if (!anchor) return;
  requestAnimationFrame(() => {
    if (state.view !== 'graph' || state.graphCommitSelection !== selection
      || activeBranchStoryView() !== view || view?.mode !== mode || !stillCurrent()
      || !selectedGraphCommitIds().includes(anchor)) return;
    graphCommitRow(anchor)?.scrollIntoView({ block: 'center', inline: 'nearest', behavior });
  });
}

function changeGraphRefFilter(value) {
  const view = activeBranchStoryView();
  const current = () => view?.mode === 'story' ? view.refFilter : activeGraphRefFilter();
  const expanding = value === 'all' && current() !== 'all';
  if (view?.mode === 'story') view.refFilter = value;
  else setActiveGraphRefFilter(value);
  if (value === 'all') setActiveGraphOnlyRefMatches(false);
  if (expanding) renderGraphFollowingSelection(() => current() === 'all');
  else renderGraph();
}

function toggleGraphSearchMatches() {
  state.graphOnlySearchMatches = !state.graphOnlySearchMatches;
  if (state.graphOnlySearchMatches) { renderGraph(); return; }
  const query = refs.search.value;
  renderGraphFollowingSelection(() => !state.graphOnlySearchMatches && refs.search.value === query, 'instant');
}

function graphCommitMatchesRef(commit, filter) {
  return filter === 'all' || (commit.refs || []).some(ref => filter === 'branches'
    ? ref.kind === 'local_branch' || ref.kind === 'remote_branch' : ref.kind === 'tag');
}

// The one place that decodes activeGraphPrimaryBranch()'s stored value
// ("detached" / "branch:<name>" / "remote:<name>", or nothing yet — see the
// picker in renderGraph) into an actual {kind, name} — used by renderGraph
// itself and by ensureBranchDivergence's own staleness check below, so both
// always agree on what "primary" currently resolves to instead of the
// latter recomputing it with a different (and, after the picker started
// accepting detached HEAD and remote-tracking refs, no longer matching)
// scheme of its own.
function resolvePrimarySelection(g, selection = activeGraphPrimaryBranch()) {
  const localBranchNames = (g.branches || []).filter(b => !b.remote).map(b => b.name);
  const remoteBranchNames = (g.branches || []).filter(b => b.remote).map(b => b.name);
  if (selection === 'detached' && g.headDetached) return { kind: 'detached', name: null };
  if (selection?.startsWith('branch:') && localBranchNames.includes(selection.slice(7))) return { kind: 'branch', name: selection.slice(7) };
  if (selection?.startsWith('remote:') && remoteBranchNames.includes(selection.slice(7))) return { kind: 'remote', name: selection.slice(7) };
  if (g.headDetached) return { kind: 'detached', name: null };
  return { kind: 'branch', name: g.currentBranch };
}

// Both views share navigation; start verification needs only first-parent
// paths, not a second graph projection. Nothing here scans the Working Tree.
function graphNavigationTargets(g = activeGraphData(), view = activeBranchStoryView()) {
  const selection = resolvePrimarySelection(g, view?.mode === 'story' ? view.selection : activeGraphPrimaryBranch());
  const commits = g.commits || [];
  const tip = selection.kind === 'detached' ? g.headOid : commits.find(commit => (commit.refs || []).some(ref =>
    ref.name === selection.name && ref.kind === (selection.kind === 'remote' ? 'remote_branch' : 'local_branch')))?.id;
  const creation = view ? ensureStoryCreation(g, view, selection.kind, selection.name, tip) : null;
  const start = view ? branchStoryStart(commits, { tipId: tip }, creation)
    : { id: null, reason: 'Open the full repository history to identify the branch start.' };
  if (view?.creation?.pending) start.reason = 'Checking the selected branch’s local creation record…';
  if (view?.creation?.error) start.reason = 'Could not read the local creation record. Refresh history to retry.';
  return { selection, tip, start, merge: lastFirstParentMerge(commits, tip) };
}

// The 500-commit window load_repository/open_repository_fast return is never
// presented as "this is all of history" — activeGraphData().commitsTruncated
// (real, from the backend's own one-past-the-limit peek, never guessed from
// "exactly 500 came back") drives a "continues in older history" stub with
// an explicit, read-only "Load older" action; nothing here is ever fetched
// automatically. Read-only and side-effect-free beyond appending commits to
// whichever context (parent or submodule) actually asked for them.
let loadingOlderCommits = false;
async function loadOlderGraphCommits() {
  if (loadingOlderCommits || !invoke) return;
  const g = activeGraphData();
  if (!g.commits.length) return;
  const oldest = g.commits[g.commits.length - 1];
  // Identity, not just a path string — correctly distinguishes "still this
  // exact submodule graph" from "left it and came back" (a fresh object) or
  // "switched to a different submodule" (a different object), so a response
  // landing after either can never silently append onto the wrong context.
  const targetContext = state.submoduleGraph;
  const targetPath = g.path;
  const previousCommits = g.commits;
  const previousCommitCount = g.commits.length;
  loadingOlderCommits = true;
  if (state.view === 'graph') renderGraph();
  try {
    const page = await invoke('load_older_commits', { repositoryPath: targetPath, afterCommitId: oldest.id, limit: GRAPH_COMMIT_WINDOW });
    if (state.submoduleGraph !== targetContext || activeGraphData().path !== targetPath || activeGraphData().commits !== previousCommits) return false; // also reject a refresh in the same repository
    if (state.submoduleGraph) {
      state.submoduleGraph.commits = state.submoduleGraph.commits.concat(page.commits);
      state.submoduleGraph.commits_truncated = page.has_more;
    } else {
      state.commits = state.commits.concat(page.commits);
      state.allCommits = state.commits;
      state.commits_truncated = page.has_more;
    }
    return true;
  } catch (error) { status(String(error), 'error'); }
  finally {
    loadingOlderCommits = false;
    // Point 6 of the rework: append only the new page's own rows when it's
    // safe to (appendOlderGraphRows itself is the one place that decides
    // that, and falls back to a full renderGraph whenever it isn't sure).
    if (state.view === 'graph') appendOlderGraphRows(previousCommitCount);
  }
}

async function showStoryMergeParent(parentId) {
  const view = activeBranchStoryView();
  if (!view || view.mode !== 'story' || view.loadingParent || loadingOlderCommits) return;
  const context = state.submoduleGraph || state.repository;
  const selection = view.selection;
  const current = () => state.view === 'graph' && (state.submoduleGraph || state.repository) === context && activeBranchStoryView() === view && view.mode === 'story' && view.selection === selection;
  view.loadingParent = parentId;
  try {
    // Reuse normal history pagination, including its real Git parents and
    // ordering. Explicitly bounded: never walk an entire large repository
    // automatically merely because a merge row was rendered.
    for (let page = 0; page < 5 && current() && !graphCommitRow(parentId); page++) {
      if (!activeGraphData().commitsTruncated) break;
      if (!await loadOlderGraphCommits()) return;
    }
    if (!current()) return;
    const row = graphCommitRow(parentId);
    jsPerfLog(`branch_story_incoming: parent=${parentId} visible=${!!row} loaded=${activeGraphData().commits.length} truncated=${activeGraphData().commitsTruncated}`, 0);
    if (row) { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); selectCommit(parentId); }
    else status(activeGraphData().commitsTruncated
      ? 'Incoming history is still beyond the loaded pages. Click Load history again to continue.'
      : 'This incoming commit is not available in the loaded local history. Refresh the graph; a shallow or incomplete repository may need more history.', 'error');
  } finally { view.loadingParent = null; }
}

// Real, backend-computed ahead/behind + merge-base per local branch relative
// to whichever branch is currently "primary" in the graph view — see
// graph_branch_divergence's own doc comment for why this must never be
// inferred from lane/row layout. Cached per (repository path, primary
// branch) so switching the "Primary" picker or navigating away and back
// doesn't refetch needlessly; a real mutation (commit, merge, branch
// create/delete...) already triggers a full loadRepository reload, which
// resets state.commits and therefore this cache's key relevance naturally —
// nothing here needs its own separate invalidation hook.
let branchDivergenceCache = { key: null, data: null };
let branchDivergenceFetchKey = null; // the key currently in flight, so a second renderGraph() call for the same key doesn't fire a second request
let headMainMergeBaseCache = { key: null, data: null };
let headMainMergeBaseFetchKey = null;

function ensureBranchDivergence(repositoryPath, primaryBranchName) {
  if (!repositoryPath || !primaryBranchName) return null;
  const key = `${repositoryPath}::${primaryBranchName}`;
  if (branchDivergenceCache.key === key) return branchDivergenceCache.data;
  if (branchDivergenceFetchKey === key) return null; // already fetching this exact one
  if (!invoke) return null;
  branchDivergenceFetchKey = key;
  invoke('graph_branch_divergence', { repositoryPath, primaryBranch: primaryBranchName })
    .then(data => {
      branchDivergenceFetchKey = null;
      // Only apply/re-render if nothing changed while this was in flight —
      // a different repository (parent or submodule), a different primary
      // branch, or having left the graph view entirely must not have a late
      // result silently paint over what's on screen now.
      const g = activeGraphData();
      if (g.path !== repositoryPath) return;
      const resolved = resolvePrimarySelection(g);
      if (resolved.kind !== 'branch' || resolved.name !== primaryBranchName) return;
      branchDivergenceCache = { key, data };
      if (state.view === 'graph') renderGraph();
    })
    .catch(() => { branchDivergenceFetchKey = null; }); // graph still renders correctly without annotations
  return null;
}

function ensureHeadMainMergeBase(g) {
  if (!g?.path || !g.headOid) return null;
  const key = `${g.path}::${g.headOid}`;
  if (headMainMergeBaseCache.key === key) return headMainMergeBaseCache.data;
  if (headMainMergeBaseFetchKey === key) return null;
  if (!invoke) return null;
  headMainMergeBaseFetchKey = key;
  invoke('graph_head_main_merge_base', { repositoryPath: g.path })
    .then(data => {
      headMainMergeBaseFetchKey = null;
      const current = activeGraphData();
      const accepted = current.path === g.path && current.headOid === g.headOid;
      traceGraphStart('shared_base_result', g, { mode: 'full', source: 'current_head_merge_base',
        target: data?.oid || null, base_ref: data?.base_ref || null, accepted });
      if (!accepted) return;
      headMainMergeBaseCache = { key, data };
      if (state.view === 'graph') renderGraph();
    })
    .catch(error => {
      headMainMergeBaseFetchKey = null;
      traceGraphStart('shared_base_error', g, { mode: 'full', source: 'current_head_merge_base', category: diagnosticErrorCategory(error) });
    });
  return null;
}

// ---- Rendering -------------------------------------------------------------
// Every node/edge is drawn on a single continuous SVG overlaid across the whole
// list, using each row's *actual* rendered position (measured from the DOM
// after layout) rather than an assumed fixed row height — this is what
// guarantees a commit's dot always lines up exactly with its own row, and that
// a parent/child edge is one real line straight from one dot to the other,
// however many rows apart they end up being (instead of independent per-row
// segments that only look connected when every row happens to be the same
// height).

// The one real per-row template — shared by renderGraph's full build and
// appendOlderGraphRows' incremental one, so "Load older" can never drift
// into a second, slightly-different copy of what a commit row looks like.
// `ctx` bundles everything both need to read: model/lanesWidth/
// stashesByBase/aheadAnnotations/branchPointRows/query/matchesQuery/
// currentBranch/refFilter (see renderGraph, which builds the real one).
function mergeCommitPresentation(commit, ctx) {
  if ((commit.parents || []).length <= 1) return null;
  if (ctx.story) {
    const mainHistory = (commit.parents || []).slice(1).map(id => ctx.story.incoming.get(id)?.onBaseHistory).find(Boolean);
    return { label: mainHistory ? 'MERGE · MAIN HISTORY' : 'MERGE', tooltip: `Real merge with ${commit.parents.length} parents.${mainHistory ? ` An incoming parent is reachable from current ${mainHistory}.` : ''} This does not establish the historical source branch name.` };
  }
  const parentCommits = (commit.parents || []).map(parentId => ctx.commitById?.get(parentId)).filter(Boolean);
  const mainParent = parentCommits.find(parent => (parent.refs || []).some(ref => ref.kind === 'remote_branch' && (ref.name === 'origin/main' || ref.name === 'origin/master')));
  if (mainParent) {
    const mainRef = (mainParent.refs || []).find(ref => ref.kind === 'remote_branch' && (ref.name === 'origin/main' || ref.name === 'origin/master'))?.name || 'origin/main';
    return { label: 'MERGE MAIN', tooltip: `Merge commit — one direct parent is ${mainRef}. This is based on commit parents/refs, not lane color.` };
  }
  return { label: 'MERGE', tooltip: `Merge commit — this node has ${commit.parents.length} parents.` };
}

function buildCommitRowHtml(commit, index, ctx) {
  const node = ctx.model[index];
  const stashes = ctx.stashesByBase.get(commit.id) || [];
  const grouped = stashes.length > 1;
  const stashPills = !stashes.length ? '' : `<button type="button" class="stash-pill" aria-expanded="false" ${grouped ? 'data-stash-group' : `data-toggle-stash="${stashes[0].index}"`} title="${grouped ? 'Show saved changes on this commit' : `Show stash@{${stashes[0].index}}`}">Stash${grouped ? ` · ${stashes.length}` : ''}</button>`;
  const stashItems = stashes.map(stash => {
    const label = `stash@{${stash.index}} · ${esc(stash.message.replace(/^WIP on [^:]+:\s*[0-9a-f]+\s*/, 'WIP on ') || 'Saved changes')}`;
    return `${grouped ? `<button type="button" class="graph-stash-summary" data-toggle-stash="${stash.index}" aria-expanded="false">${label}</button>` : ''}
      <div class="stash-internals" data-stash-detail="${stash.index}" hidden>
        ${grouped ? '' : `<div>${label}</div>`}
        <div class="stash-file-list" data-stash-file-list="${stash.index}"></div>
      </div>`;
  }).join('');
  const stashDetails = grouped ? `<div class="graph-stashes" hidden>${stashItems}</div>` : stashItems;
  const ahead = ctx.aheadAnnotations.get(index);
  const aheadCount = ahead?.match(/^(?:↳ )?(\d+) commits? ahead of /)?.[1];
  const aheadLabel = aheadCount ? `↑ ${aheadCount} ahead` : ahead;
  const isBranchPoint = ctx.branchPointRows.has(index);
  const isCommonAncestorWithMain = ctx.commonAncestorRows?.has(index);
  const commonAncestorBaseRef = ctx.headMainBase?.base_ref || 'origin/main';
  const isMergeCommit = (commit.parents || []).length > 1;
  // A query highlights matches instead of removing anything from the
  // graph — a non-matching commit stays exactly where it is, still fully
  // connected, as the real context for whichever matches surround it.
  const isMatch = ctx.query && ctx.matchesQuery(commit);
  const isSearchCurrent = isMatch && state.graphSearchCurrentId === commit.id;
  const isSearchDimmed = ctx.query && !isMatch;
  // Without "Only these", ref filtering fades context like search.
  // With it, renderGraph has already selected a disconnected result list.
  // "Releases" means
  // "has a tag"; a merge or branch point is never dimmed regardless of
  // its own refs, since it's structural context for whatever nearby row
  // *does* match, the same reasoning search already applies.
  const refKinds = new Set((node.refs || []).map(r => r.kind));
  const hasLocalBranchRef = refKinds.has('local_branch');
  const hasRemoteBranchRef = refKinds.has('remote_branch');
  const hasPrimaryRemoteRef = (node.refs || []).some(ref => ref.kind === 'remote_branch' && ref.name === 'origin/main');
  const isCommandBranchStart = state.branchStartMarker?.repositoryPath === activeGraphData().path && state.branchStartMarker?.id === commit.id;
  const isCommitCompareStart = graphCommitCompareAnchorMatches(activeRepositoryContext()) && state.graphCommitCompareAnchor?.commitId === commit.id;
  const matchesFilter = isBranchPoint || graphCommitMatchesRef(commit, ctx.refFilter);
  const isFilterDimmed = !matchesFilter;
  const mergePresentation = mergeCommitPresentation(commit, ctx);
  const commitTime = GitActivity.commitTime(commit);
  const incomingHistory = ctx.story?.mergeParents.get(commit.id)?.map(parent => {
    const names = parent.refs.map(ref => ref.name).join(', ');
    const label = names ? `Current refs: ${names}` : 'Historical Path';
    return `<span class="story-merge-source"><span title="${esc(names || 'No current branch ref is loaded at this incoming commit; its original branch name is not established')}">Incoming · ${esc(label)}</span><button type="button" data-story-parent="${esc(parent.id)}" title="${esc(parent.id)}"><code>${esc(parent.id.slice(0, 8))}</code><span>${parent.loaded ? 'Show commit' : 'Load history'}</span><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M4 10h12m-5-5 5 5-5 5"/></svg></button>${parent.loaded ? '' : '<small>Not loaded yet</small>'}</span>`;
  }).join('') || '';
  const mergeBadge = !mergePresentation ? '' : incomingHistory
    ? `<details class="story-merge-details"><summary class="merge-badge" title="${esc(mergePresentation.tooltip)} Click for incoming history."><span>${esc(mergePresentation.label)}</span></summary><div class="story-merge-sources">${incomingHistory}</div></details>`
    : `<b class="merge-badge" title="${esc(mergePresentation.tooltip)}">${esc(mergePresentation.label)}</b>`;
  const headLocationPill = node.isHead
    ? `<b class="head-location-pill" data-tooltip="This is the commit currently checked out in ${esc(ctx.repositoryName || 'this repository')}">HEAD</b>`
    : '';
  const structuralBadges = [
    headLocationPill,
    ctx.story?.tipId === commit.id ? '<b class="head-location-pill" data-tooltip="Tip of the branch or revision selected for Branch Story, not necessarily the checked-out HEAD">Story tip</b>' : '',
    ctx.branchStart?.id === commit.id ? `<b class="branch-point-pill" data-tooltip="${esc(ctx.branchStart.reason)}">Branch Start</b>` : '',
    ctx.story?.baseId === commit.id ? `<b class="branch-point-pill" data-tooltip="Unique common ancestor with ${esc(ctx.story.baseRef)} proven by loaded commit parents. This is not necessarily the original branch creation point.">Shared base</b>` : '',
    ctx.story?.incoming.has(commit.id) ? `<b class="branch-point-pill" data-tooltip="Real incoming merge parent${ctx.story.incoming.get(commit.id).refs.length ? ' with current branch references shown below' : ' without a current branch reference; its historical name is unknown'}.${ctx.story.incoming.get(commit.id).onBaseHistory ? ` Also reachable from current ${esc(ctx.story.incoming.get(commit.id).onBaseHistory)}; this is ancestry, not an original branch name.` : ''}">${ctx.story.incoming.get(commit.id).refs.length ? 'Incoming path' : 'Historical Path'}</b>` : '',
    isCommonAncestorWithMain ? `<b class="branch-point-pill common-main-pill" data-tooltip="Real merge-base between HEAD and ${esc(commonAncestorBaseRef)} — current shared ancestor, not necessarily the original branch start">Shared base</b>` : '',
    !isCommonAncestorWithMain && isBranchPoint ? '<b class="branch-point-pill" data-tooltip="Common ancestor or lane transition — computed from commit parents, not lane color">⑂</b>' : '',
    isCommandBranchStart ? `<b class="branch-point-pill command-start-pill" data-tooltip="merge-base with ${esc(state.branchStartMarker.baseRef)} — shared ancestor found by the command, not necessarily the original branch start">Shared base · command</b>` : '',
    isCommitCompareStart ? '<b class="branch-point-pill compare-start-pill" data-tooltip="Commit compare start — right-click another commit to compare">Compare start</b>' : '',
  ].join('');

  return `<article class="commit-row ${node.isHead ? 'is-head' : ''} ${hasPrimaryRemoteRef ? 'has-primary-remote-tip' : hasLocalBranchRef ? 'has-local-branch-tip' : hasRemoteBranchRef ? 'has-remote-branch-tip' : ''} ${isBranchPoint ? 'is-branch-point' : ''} ${isCommonAncestorWithMain ? 'is-common-ancestor-main' : ''} ${isMergeCommit ? 'is-merge-commit' : ''} ${isCommandBranchStart ? 'is-command-branch-start' : ''} ${isCommitCompareStart ? 'is-commit-compare-start' : ''} ${isMatch ? 'is-search-match' : ''} ${isSearchCurrent ? 'is-search-current' : ''} ${isSearchDimmed || isFilterDimmed ? 'is-search-dimmed' : ''}"${ctx.story ? ` data-story-path="${ctx.story.spine.has(commit.id) ? 'first-parent' : 'incoming'}"` : ''} data-id="${esc(commit.id)}" data-lane="${node.lane}">
    <div class="graph-cell"></div>
    <div class="commit-body">
      <div class="commit-card"><div class="commit-main"><div class="commit-title-line">${structuralBadges}<span class="commit-title" title="${esc(commit.subject)}">${commitSubjectHtml(commit.subject)}</span></div><div class="commit-ref-line">${refsBadges(node.refs, node.isHead, ctx.currentBranch)}${stashPills}${ahead ? `<span class="ahead-annotation" title="${esc(ahead)}">${esc(aheadLabel)}</span>` : ''}</div></div><span class="commit-id-wrap"><button type="button" class="commit-copy-sha" data-copy-commit-sha="${esc(commit.id)}" title="Copy full commit SHA">${esc(commit.id.slice(0, 8))} <svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><use href="#gdd-copy"/></svg></button></span>
      <span class="commit-date" title="${esc(commitTime.title)}"><span>${esc(commitTime.date)}</span>${commitTime.time ? `<time datetime="${esc(commitTime.iso)}">${esc(commitTime.time)}</time>` : ''}</span><span class="topology-badges">${mergeBadge}</span><span class="commit-author" title="${esc(commit.author)}">${esc(commit.author)}</span></div>
      ${stashDetails}
    </div>
  </article>`;
}

function graphTruncationStubHtml(truncated) {
  return truncated ? `<div class="history-truncated-stub"><span>⋯ continues in older history</span><button id="loadOlderCommits" ${loadingOlderCommits ? 'disabled' : ''}>${loadingOlderCommits ? '<i class="spinner"></i> Loading…' : 'Load older'}</button></div>` : '';
}

function graphHeadBannerHtml(g, currentBranch, headVisible) {
  const label = g.headDetached ? `Detached at ${(g.headOid || '').slice(0, 8)}` : currentBranch;
  if (!label) return '';
  const visibility = headVisible ? '' : '<em>not in loaded rows</em>';
  return `<span class="head-banner ${headVisible ? 'head-visible' : 'head-missing'}" data-tooltip="HEAD is the commit currently checked out">HEAD <i>→</i> <b>${esc(label)}</b>${visibility}</span>`;
}

function jumpToGraphHead() {
  const row = refs.graph?.querySelector('.commit-row.is-head[data-id]');
  if (!row) {
    status('HEAD is not visible in the currently loaded history window. Load older commits or clear filters/search.', 'error');
    return;
  }
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  selectCommit(row.dataset.id);
  if (row.animate) row.animate([{ boxShadow: '0 0 0 0 rgba(126, 211, 255, .85)' }, { boxShadow: '0 0 0 12px rgba(126, 211, 255, 0)' }], { duration: 900, easing: 'ease-out' });
}

function graphCommitRow(commitId) {
  return Array.from(refs.graph?.querySelectorAll('.commit-row[data-id]') || []).find(row => row.dataset.id === commitId) || null;
}

function graphOriginMainTarget(g = activeGraphData()) {
  const commit = g.commits.find(commit => (commit.refs || []).some(ref => ref.kind === 'remote_branch' && ref.name === 'origin/main'));
  return { id: commit?.id || null, reason: commit
    ? 'Go to origin/main — local reference from the last Fetch. No checkout or Fetch.'
    : 'origin/main is not in the loaded history. Load more history if this repository has that remote branch.' };
}

function jumpToGraphOriginMain() {
  const target = graphOriginMainTarget();
  if (!target.id) { status(target.reason, 'error'); return; }
  // Reuse loaded commits; reveal the exact remote tip, never its merge base.
  if (state.graphOnlySearchMatches || activeGraphOnlyRefMatches()) {
    state.graphOnlySearchMatches = false;
    setActiveGraphOnlyRefMatches(false);
    renderGraph();
  }
  let row = graphCommitRow(target.id);
  const view = activeBranchStoryView();
  if (!row && view?.mode === 'story') {
    view.mode = 'full';
    setActiveGraphOnlyRefMatches(false);
    renderGraph();
    row = graphCommitRow(target.id);
  }
  if (row) {
    selectCommit(target.id);
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  } else status('origin/main is not visible in this history view.', 'error');
}

function jumpToGraphBranchStart() { jumpToGraphNavigation('start'); }
function jumpToGraphLastMerge() { jumpToGraphNavigation('merge'); }

function jumpToGraphNavigation(kind) {
  const g = activeGraphData(), view = activeBranchStoryView();
  const navigation = graphNavigationTargets(g, view), target = navigation[kind];
  const facts = { mode: view?.mode || 'full', source: kind === 'start' ? 'creation_and_first_parent' : 'first_parent_merge',
    target: target.id, selected_tip: navigation.tip || null, reason: target.reason };
  traceGraphStart('jump_requested', g, facts);
  if (!target.id) { status(target.reason, 'error'); return; }
  if (state.graphOnlySearchMatches || activeGraphOnlyRefMatches()) { state.graphOnlySearchMatches = false; setActiveGraphOnlyRefMatches(false); renderGraph(); }
  const row = graphCommitRow(target.id);
  if (row) { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); selectCommit(target.id); }
  else status('This commit is not in the visible history. Load older history or refresh the graph.', 'error');
  traceGraphStart(row ? 'jump_selected' : 'jump_unavailable', g, facts);
}

function activeGraphMergeTarget() {
  if (state.submoduleGraph) {
    return { targetPath: state.submoduleGraph.relativePath, label: state.submoduleGraph.repository.current_branch || state.submoduleGraph.name, isSubmodule: true };
  }
  return mergeTargetForMain();
}

function showFloatingMenu(event, items) {
  event.preventDefault();
  event.stopPropagation();
  document.querySelectorAll('.floating-action-menu').forEach(menu => menu.remove());
  const menu = document.createElement('div');
  menu.className = 'floating-action-menu';
  menu.style.left = `${Math.min(event.clientX, innerWidth - 280)}px`;
  menu.style.top = `${Math.min(event.clientY, innerHeight - 180)}px`;
  menu.innerHTML = items.map(item => {
    if (item.separator) return '<div class="floating-menu-separator" role="separator"></div>';
    if (item.header) return `<div class="floating-menu-section">${esc(item.header)}</div>`;
    const classes = ['floating-menu-button', item.kind ? `menu-${item.kind}` : '', item.danger ? 'menu-danger' : ''].filter(Boolean).join(' ');
    return `<button type="button" class="${esc(classes)}" data-action="${esc(item.id)}" ${item.disabled ? 'disabled' : ''}><strong>${esc(item.label)}</strong>${item.detail ? `<small>${esc(item.detail)}</small>` : ''}</button>`;
  }).join('');
  (event.currentTarget?.closest?.('dialog[open]') || event.target?.closest?.('dialog[open]') || document.body).appendChild(menu);
  menu.style.left = `${Math.max(8, Math.min(event.clientX, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(event.clientY, innerHeight - menu.offsetHeight - 8))}px`;
  menu.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => {
    const item = items.find(candidate => candidate.id === button.dataset.action);
    menu.remove();
    if (item && !item.disabled) item.run();
  }));
  setTimeout(() => document.addEventListener('click', click => { if (!menu.contains(click.target)) menu.remove(); }, { once: true }), 0);
}

function graphRefsForCommit(commitId) {
  const node = (lastGraphModel || []).find(candidate => candidate.commitId === commitId);
  return node?.refs || [];
}

function graphBranchRefsForCommit(commitId) {
  const seen = new Set();
  return graphRefsForCommit(commitId)
    .filter(ref => ref?.name && (ref.kind === 'local_branch' || ref.kind === 'remote_branch'))
    .sort((a, b) => {
      if (a.name === 'origin/main') return -1;
      if (b.name === 'origin/main') return 1;
      if (a.kind !== b.kind) return a.kind === 'local_branch' ? -1 : 1;
      return a.name.localeCompare(b.name);
    })
    .filter(ref => {
      if (seen.has(ref.name)) return false;
      seen.add(ref.name);
      return true;
    });
}

function graphMergeUnavailableReason(branchName) {
  const g = activeGraphData();
  if (!g.currentBranch) return g.headDetached ? 'Checkout or switch to a branch first — HEAD is detached.' : 'No current branch is checked out.';
  if (branchName === g.currentBranch) return 'Already on this branch.';
  return '';
}

function graphMergeMenuItem(branchName, id = 'merge') {
  const g = activeGraphData();
  const current = g.currentBranch || (g.headDetached ? `Detached HEAD ${(g.headOid || '').slice(0, 8)}` : 'current checkout');
  const unavailable = graphMergeUnavailableReason(branchName);
  return {
    id,
    label: `Merge ${branchName} into current branch`,
    detail: unavailable || `${branchName} → ${current}. Current branch is the only branch changed.`,
    kind: 'primary',
    disabled: !!unavailable,
    run: () => openMergeBranchDialog(activeGraphMergeTarget(), branchName),
  };
}

function graphMergePreviewMenuItem(branchName, id = 'preview-merge', expectedIncoming = null) {
  const target=activeGraphMergeTarget();
  const context={owner:state.repository?.path,generation:repoOpenGeneration,path:activeGraphData().path};
  return {id,label:`Preview merge with ${branchName}…`,kind:'compare',
    detail:`${branchName} → ${target.label}. Inspect files, conflicts and submodule choices; nothing is applied.`,
    run:()=>{
      if(state.repository?.path!==context.owner || repoOpenGeneration!==context.generation || activeGraphData().path!==context.path)return;
      return openMergePreview(target,branchName,expectedIncoming);
    }};
}

function graphCheckoutBranchMenuItem(branchName, kind = 'local_branch', id = 'checkout-branch') {
  const g = activeGraphData();
  const isRemote = kind === 'remote_branch';
  const localName = isRemote ? remoteBranchShortName(branchName) : branchName;
  const localBranch = isRemote
    ? (g.branches || []).find(branch => !branch.remote && branch.name === localName)
    : null;
  const existingUpstream = String(localBranch?.upstream || '');
  const alreadyTracksRemote = Boolean(localBranch && existingUpstream === branchName);
  const unavailable = !isRemote && branchName === g.currentBranch
    ? 'Already on this branch.'
    : localBranch && !alreadyTracksRemote
      ? existingUpstream
        ? `Local ${localName} already tracks ${existingUpstream}. Nothing will be changed automatically.`
        : `Local ${localName} has no upstream. Use the local branch directly or configure it explicitly; nothing will be changed automatically.`
      : '';
  return {
    id,
    label: isRemote
      ? localBranch
        ? alreadyTracksRemote ? `Switch to local ${localName}` : `Cannot connect ${localName} automatically`
        : `Create local ${localName} from ${branchName}`
      : `Checkout branch ${branchName}`,
    detail: unavailable || (isRemote
      ? localBranch
        ? `Already tracks ${branchName}. Switch only; no pull, reset, or push.`
        : `Create it at ${branchName}, track that remote branch, and switch to it. No pull or push.`
      : (g.headDetached ? 'Attach detached HEAD to this local branch.' : `Switch current checkout to ${branchName}.`)),
    kind: 'primary',
    disabled: !!unavailable,
    run: () => isRemote ? switchRemoteTrackingBranch(branchName) : switchBranch(branchName),
  };
}

function graphBranchCompareAnchorMatches(context, anchor = state.graphBranchCompareAnchor) {
  return Boolean(anchor && context && anchor.path === context.path && anchor.isSubmodule === context.isSubmodule && anchor.relativePath === context.relativePath);
}

// Cmd-click on macOS and Ctrl-click on Windows use a separate, explicit
// two-branch selection. This deliberately does not reuse the graph's
// one-shot compare anchor: selecting two sidebar rows must remain visible
// until the user presses Compare, and must never checkout or run Git merely
// because the second row was clicked.
function branchCompareSelectionMatches(context, selection = state.branchCompareSelection) {
  return Boolean(selection && context && selection.path === context.path && selection.isSubmodule === context.isSubmodule && selection.relativePath === context.relativePath);
}

function toggleBranchCompareSelection(branchName) {
  const context = activeRepositoryContext();
  if (!context.path || !branchName) return;
  const current = branchCompareSelectionMatches(context) ? [...state.branchCompareSelection.branches] : [];
  const existingIndex = current.indexOf(branchName);
  if (existingIndex >= 0) current.splice(existingIndex, 1);
  else if (current.length < 2) current.push(branchName);
  else {
    showOperationToast('Two branches are already selected. Clear one before selecting another.', 'info');
    return;
  }
  state.branchCompareSelection = current.length ? {
    branches: current,
    path: context.path,
    isSubmodule: context.isSubmodule,
    parentPath: context.parentPath,
    relativePath: context.relativePath,
    name: context.name,
  } : null;
  renderBranches();
  status(current.length === 2
    ? `${current[0]} and ${current[1]} selected. Press Compare to open a read-only comparison.`
    : current.length === 1
      ? `${current[0]} selected. Cmd/Ctrl-click one more branch.`
      : 'Branch comparison selection cleared.');
}

function clearBranchCompareSelection() {
  state.branchCompareSelection = null;
  renderBranches();
  status('Branch comparison selection cleared.');
}

async function runSelectedBranchCompare() {
  const context = activeRepositoryContext();
  if (!branchCompareSelectionMatches(context) || state.branchCompareSelection.branches.length !== 2) return;
  const [leftRef, rightRef] = state.branchCompareSelection.branches;
  state.branchCompareSelection = null;
  await openGraphBranchCompare(leftRef, rightRef);
}

function graphCommitCompareAnchorMatches(context, anchor = state.graphCommitCompareAnchor) {
  return Boolean(anchor && context && anchor.path === context.path && anchor.isSubmodule === context.isSubmodule && anchor.relativePath === context.relativePath);
}

function selectedGraphCommitIds() {
  const selection = state.graphCommitSelection;
  if (!selection || selection.generation !== repoOpenGeneration || !graphCommitCompareAnchorMatches(activeRepositoryContext(), selection)) return [];
  const loaded = new Set(activeGraphData().commits.map(commit => commit.id));
  return selection.ids.filter(id => loaded.has(id));
}

function refreshGraphCommitSelection() {
  const selected = new Set(selectedGraphCommitIds());
  refs.graph.querySelectorAll('.commit-row').forEach(row => row.classList.toggle('selected', selected.has(row.dataset.id)));
}

function handleGraphCommitRowClick(event, commitId) {
  const toggle = !!(event?.ctrlKey || event?.metaKey);
  selectCommit(commitId, { toggle });
  if (toggle) {
    const count = selectedGraphCommitIds().length;
    status(count === 2 ? '2 commits selected. Right-click either selected row to compare.'
      : `${count} commit${count === 1 ? '' : 's'} selected. Ctrl/Cmd-click to select exactly two for comparison.`);
  }
}

function setGraphBranchCompareStart(branchName) {
  const context = activeRepositoryContext();
  if (!context.path || !branchName) return;
  state.graphBranchCompareAnchor = {
    branch: branchName,
    path: context.path,
    isSubmodule: context.isSubmodule,
    parentPath: context.parentPath,
    relativePath: context.relativePath,
    name: context.name,
  };
  status(`Compare start set to ${branchName}. Right-click another branch and choose Compare with start.`);
}

async function handleGraphBranchCompareSelection(branchName) {
  const context = activeRepositoryContext();
  const anchor = graphBranchCompareAnchorMatches(context) ? state.graphBranchCompareAnchor : null;
  if (!anchor || anchor.branch === branchName) {
    setGraphBranchCompareStart(branchName);
    renderGraph();
    return;
  }
  const left = anchor.branch;
  state.graphBranchCompareAnchor = null;
  await openGraphBranchCompare(left, branchName);
}

function setGraphCommitCompareStart(commitId) {
  const context = activeRepositoryContext();
  if (!context.path || !commitId) return;
  state.graphCommitCompareAnchor = {
    commitId,
    path: context.path,
    isSubmodule: context.isSubmodule,
    parentPath: context.parentPath,
    relativePath: context.relativePath,
    name: context.name,
  };
  status(`Compare start set to ${commitId.slice(0, 8)}. Right-click any other commit and choose Compare with start.`);
}

async function handleGraphCommitCompareSelection(commitId) {
  const context = activeRepositoryContext();
  const anchor = graphCommitCompareAnchorMatches(context) ? state.graphCommitCompareAnchor : null;
  if (!anchor || anchor.commitId === commitId) {
    setGraphCommitCompareStart(commitId);
    renderGraph();
    return;
  }
  const left = anchor.commitId;
  state.graphCommitCompareAnchor = null;
  await openGraphRevisionCompare(left, commitId);
}

async function openGraphRevisionCompare(leftRef, rightRef = '') {
  const context = activeRepositoryContext();
  const refLabels = Object.fromEntries([leftRef,rightRef].map(ref=>[ref,graphBranchRefsForCommit(ref).map(item=>item.name)]));
  if (!context.path || !leftRef || !rightRef) return;
  if (context.isSubmodule) {
    const entry = { kind: 'submodule', name: context.name, relative_path: context.relativePath };
    return openSubmoduleCompareFromEntry(entry, { leftRef, rightRef, refLabels });
  }
  return openRepositoryRevisionCompare(leftRef, rightRef, '', '', null, refLabels);
}

async function openRepositoryRevisionCompare(leftRef, rightRef, path = '', focus = '', comparisonContext = null, refLabels = null) {
  rememberComparisonSession();
  if (!state.repository?.path || !leftRef || !rightRef) return;
  state.compareRefLabels = refLabels;
  if (comparisonContext) state.comparisonContext = comparisonContext;
  else setCompareOrigin(path);
  state.comparisonSession = (state.comparisonSession || 0) + 1;
  closeSubmoduleGraph();
  state.view = 'commander';
  state.compareMode = 'git';
  state.gitCompareMode = 'refs';
  state.compareFlatMode = false;
  state.commanderPath = path;
  state.commanderRows = [];
  state.commanderFocus = focus;
  state.branchCompareLeftRef = leftRef;
  state.branchCompareRightRef = rightRef;
  state.branchCompareLeftRevision = '';
  state.branchCompareRightRevision = '';
  refs.search.value = '';
  render();
  await openCommanderDirectory(path);
}

async function openGraphBranchCompare(branchName, rightRef = '') {
  rememberComparisonSession();
  const context = activeRepositoryContext();
  if (!context.path || !branchName) return;
  if (context.isSubmodule) {
    const entry = { kind: 'submodule', name: context.name, relative_path: context.relativePath };
    return openSubmoduleCompareFromEntry(entry, { leftRef: branchName, rightRef: rightRef || context.currentBranch || context.headOid || 'HEAD' });
  }
  setCompareOrigin('');
  state.comparisonSession = (state.comparisonSession || 0) + 1;
  closeSubmoduleGraph();
  state.view = 'commander';
  state.compareMode = 'git';
  state.gitCompareMode = 'refs';
  state.compareFlatMode = false;
  state.commanderPath = '';
  state.commanderRows = [];
  state.commanderFocus = '';
  state.branchCompareLeftRef = branchName;
  state.branchCompareRightRef = rightRef || defaultBranchCompareRightRef(branchName);
  state.branchCompareLeftRevision = '';
  state.branchCompareRightRevision = '';
  refs.search.value = '';
  render();
  await openCommanderDirectory('');
}

async function refreshAfterGraphCommitAction(repositoryPath) {
  directoryCache.clear();
  if (state.submoduleGraph && state.submoduleGraph.repository.path === repositoryPath) {
    const previous = state.submoduleGraph;
    await openSubmoduleGraph({ relative_path: previous.relativePath, name: previous.name });
    return state.submoduleGraph !== previous;
  } else {
    return loadRepository(repositoryPath, { keepPath: true });
  }
}

async function createBranchFromGraphCommit(commitId) {
  const context = activeRepositoryContext();
  if (!context.path) return;
  const shortId = commitId.slice(0, 8);
  const name = await customPrompt(`Create a new branch starting at commit ${shortId}:`, `branch-from-${shortId}`, { title: 'Create branch from commit', okLabel: 'Create branch' });
  if (!name?.trim()) return;
  if (!invoke) { status(`Preview: branch ${name.trim()} from ${shortId}`); return; }
  try {
    status(`Creating branch ${name.trim()} from ${shortId}…`, 'busy');
    await invoke('create_branch_at_commit', { repositoryPath: context.path, branch: name.trim(), commitId });
    await refreshAfterGraphCommitAction(context.path);
    const message = `Branch "${name.trim()}" created from ${shortId} and checked out.`;
    status(message); showOperationToast(message, 'success');
  } catch (error) { handleError(error); }
}

async function checkoutGraphCommit(commitId) {
  const context = activeRepositoryContext();
  if (!context.path) return;
  const shortId = commitId.slice(0, 8);
  const ok = await customConfirm(`Checkout commit ${shortId}?\n\nThis will detach HEAD in ${context.name}. Your current branch will not move. Git will refuse if local changes would be overwritten.`, { title: 'Checkout this commit', danger: true, okLabel: 'Checkout commit' });
  if (!ok) return;
  if (!invoke) { status(`Preview: checkout ${shortId}`); return; }
  try {
    status(`Checking out ${shortId}…`, 'busy');
    await invoke('checkout_commit', { repositoryPath: context.path, commitId });
    await refreshAfterGraphCommitAction(context.path);
    const message = `Checked out ${shortId}. HEAD is detached.`;
    status(message); showOperationToast(message, 'success');
  } catch (error) { handleError(error); }
}

async function refreshCleanContext(owner, target) {
  if (state.repository?.path !== owner) return false;
  if (state.submoduleGraph?.repository.path === target) return refreshAfterGraphCommitAction(target);
  // The user may have left the mutated child's graph while Clean was running.
  // Reload the open project, never switch the application into that child.
  const graph = state.submoduleGraph;
  const verified = await loadRepository(owner, { keepPath: true });
  if (verified && graph && state.submoduleGraph === graph && state.view === 'graph')
    await openSubmoduleGraph({ relative_path: graph.relativePath, name: graph.name }, { refresh: true });
  return verified;
}

async function finishCleanNavigation(endUpdate, owner, verified) {
  endUpdate();
  if (state.repository?.path !== owner) return;
  if (!verified) {
    // The operation may have changed HEAD even when it failed. Do not trust the
    // previous snapshot, or describe it as an external checkout. Refresh recovers.
    state.statusReady = false;
    return;
  }
  if (state.view !== 'explorer') return;
  await openDirectory(state.currentPath, { preserveSelection: true });
  const entry = refs.details?.displayedEntry;
  if (entry?.details_loading && state.selectedEntry?.relative_path === entry.relative_path)
    await selectEntry(entry.relative_path);
}

async function restoreExactCheckpointFromGraphCommit(commitId, branch = '') {
  const context = activeRepositoryContext();
  if (!context.path) return;
  const shortId = commitId.slice(0, 8);
  const ok = await customConfirm(
    `Clean checkout ${branch ? `branch ${branch}` : `commit ${shortId}`} in ${context.name}?\n\nThis is stronger than Checkout:\n• ${branch ? `attaches HEAD to local branch ${branch} at ${shortId}` : 'detaches HEAD at this exact commit'}\n• discards staged and unstaged local edits\n• removes untracked, non-ignored leftovers, including nested Git repositories and their local-only commits\n• forces submodules to the versions recorded by this checkpoint\n\nNested repositories being removed are deleted entirely, including ignored files inside them. Other ignored build artifacts are not removed. The selected branch's commits are kept; nothing is changed on the server. No backup or temporary copy is created. If Clean stops partway through, already deleted files are not restored. This cannot be undone from the app.`,
    { title: branch ? 'Clean checkout branch' : 'Restore exact checkpoint', danger: true, okLabel: branch ? 'Clean checkout branch' : 'Restore exact checkpoint' }
  );
  if (!ok) return;
  if (!invoke) { status(`Preview: restore exact checkpoint ${shortId}`); return; }
  const owner = state.repository.path, endUpdate = navigationRefresh.beginUpdate(owner);
  let verified = false;
  try {
    status(`Restoring exact checkpoint ${shortId}; updating submodules can take many minutes on large repositories…`, 'busy');
    await invoke(branch ? 'restore_exact_checkpoint_branch' : 'restore_exact_checkpoint', { repositoryPath: context.path, commitId, ...(branch ? { branch } : {}) });
    verified = await refreshCleanContext(owner, context.path);
    const message = branch ? `Workspace restored to ${shortId} on branch ${branch}.` : `Workspace restored exactly to checkpoint ${shortId} (detached HEAD).`;
    if (verified) { status(message); showOperationToast(message, 'success'); }
    else showCompletedActionRefreshFailure(message, 'Repository status could not be reloaded. Use Refresh repository before making further changes.');
  } catch (error) {
    if (state.repository?.path === owner) {
      try { verified = await refreshCleanContext(owner, context.path); } catch (_) { /* preserve operation error */ }
    }
    handleError(error);
  } finally { await finishCleanNavigation(endUpdate, owner, verified); }
}

function cleanUpstreamMenuItems(context, branchRefs) {
  const local = (context.branches || []).find(branch => !branch.remote && branch.name === context.currentBranch);
  if (context.headDetached || !local?.upstream || !context.headOid) return [];
  if (!branchRefs.some(ref => (ref.kind === 'local_branch' && ref.name === local.name)
    || (ref.kind === 'remote_branch' && ref.name === local.upstream))) return [];
  const selection = { path: context.path, branch: local.name, upstream: local.upstream, head: context.headOid, generation: repoOpenGeneration };
  return [{ id: 'clean-from-upstream', label: `Replace ${local.name} from ${local.upstream}…`,
    detail: `Fetch + clean · stay on ${local.name} · discards local work`, danger: true,
    run: () => cleanBranchFromUpstream(selection) }];
}

async function cleanBranchFromUpstream(selection) {
  const stillSelected = () => {
    const current = activeRepositoryContext();
    return selection.generation === repoOpenGeneration && current.path === selection.path
      && !current.headDetached && current.currentBranch === selection.branch && current.headOid === selection.head
      && current.branches.some(branch => !branch.remote && branch.name === selection.branch && branch.upstream === selection.upstream);
  };
  if (!stillSelected()) return;
  const ok = await customConfirm(
    `Replace local branch ${selection.branch} with the latest ${selection.upstream}?\n\nFetch runs first. If it fails, no cleanup is performed. After a successful fetch:\n• ${selection.branch} moves to the fetched commit and stays checked out\n• local-only commits are removed from this branch\n• staged and unstaged edits are discarded\n• untracked, non-ignored leftovers are deleted, including whole nested Git repositories and their local history\n• submodules are forced to the versions recorded by the fetched commit\n\nOther ignored build artifacts are kept. The local branch name and upstream are preserved. No Push; nothing on the server is changed. No backup or temporary copy is created. If Clean stops partway through, already deleted files are not restored. This cannot be undone from the app.`,
    { title: 'Replace branch from upstream · destructive', danger: true, okLabel: 'Fetch, replace & clean' }
  );
  if (!ok || !stillSelected() || !invoke) return;
  const owner = state.repository.path, endUpdate = navigationRefresh.beginUpdate(owner);
  let verified = false;
  try {
    status(`Fetching ${selection.upstream}, then cleaning ${selection.branch}; submodule updates may take many minutes…`, 'busy');
    const result = await invoke('clean_branch_from_upstream', { repositoryPath: selection.path, branch: selection.branch, upstream: selection.upstream, expectedHead: selection.head });
    if (state.repository?.path === owner) verified = await refreshCleanContext(owner, selection.path);
    const message = `${result.branch} replaced from ${result.upstream} at ${result.revision.slice(0, 8)}. Still on ${result.branch}; no Push performed.`;
    if (verified) { status(message); showOperationToast(message, 'success'); }
    else showCompletedActionRefreshFailure(message, 'Repository status could not be reloaded. Use Refresh repository before making further changes.');
  } catch (error) {
    // A failed recursive update can leave a partially restored/detached workspace.
    if (state.repository?.path === owner) {
      try { verified = await refreshCleanContext(owner, selection.path); } catch (_) { /* report the original operation error */ }
    }
    handleError(error);
  } finally { await finishCleanNavigation(endUpdate, owner, verified); }
}

function branchResetSelectionMatches(selection) {
  const context = activeRepositoryContext();
  return selection.generation === repoOpenGeneration && context.path === selection.path
    && !context.headDetached && context.currentBranch === selection.branch && context.headOid === selection.head;
}

function branchResetMenuItem(context, targetRef, targetLabel = 'this commit') {
  const selection = { path: context.path, name: context.name, isSubmodule: context.isSubmodule,
    branch: context.currentBranch, head: context.headOid, generation: repoOpenGeneration, targetRef };
  const disabled = !context.path || context.headDetached || !context.currentBranch || !context.headOid;
  return { id: 'reset-current-branch', label: `Reset ${context.currentBranch || 'current branch'} to ${targetLabel}…`, danger: true, disabled,
    detail: disabled ? 'Switch to a local branch first; detached HEAD is not reset here.' : `Moves ${context.currentBranch}, not the clicked branch · choose Soft, Mixed or Hard`,
    run: () => openBranchReset(selection) };
}

let branchResetActive = false;
async function openBranchReset(selection) {
  if (branchResetActive) return;
  if (!branchResetSelectionMatches(selection)) return;
  if (!invoke) { status('Reset is available in the desktop app with a local repository.'); return; }
  branchResetActive = true;
  try {
    let report;
    let resetAttempted = false;
    try {
      status('Checking reset target against local history…', 'busy');
      report = await invoke('preview_branch_reset', { repositoryPath: selection.path, branch: selection.branch, expectedHead: selection.head, targetRef: selection.targetRef });
      if (!branchResetSelectionMatches(selection)) return;
      status('Review the reset type and its effects. Nothing has been changed.');
      const mode = await window.GDDBranchReset.choose($('#branchResetDialog'), report, selection.name, selection.isSubmodule);
      if (!mode) return;
      if (!branchResetSelectionMatches(selection)) { status('Repository or branch changed. Reopen Reset; nothing was reset.', 'error'); return; }
      status(`Resetting ${selection.branch} to ${report.target.slice(0, 8)} (${mode})…`, 'busy');
      resetAttempted = true;
      await invoke('reset_current_branch', { repositoryPath: selection.path, branch: selection.branch,
        expectedHead: selection.head, targetCommit: report.target, mode });
    } catch (error) {
      if (resetAttempted && branchResetSelectionMatches(selection)) {
        try { await refreshAfterGraphCommitAction(selection.path); } catch (_) { /* preserve original error; never retry reset */ }
      }
      handleError(error); return;
    }
    const message = `${selection.branch} reset to ${report.target.slice(0, 8)}. Submodule folders were not updated; nothing was pushed.`;
    if (branchResetSelectionMatches(selection)) {
      try { await refreshAfterGraphCommitAction(selection.path); }
      catch (error) { status(`${message} Display refresh failed; refresh manually. ${String(error)}`, 'error'); return; }
      status(message); showOperationToast(message, 'success');
    }
  } finally { branchResetActive = false; }
}

function showGraphCommitContextMenu(event, commitId) {
  if (!selectedGraphCommitIds().includes(commitId)) selectCommit(commitId);
  const selectedIds = selectedGraphCommitIds();
  const selectionContext = { ...activeRepositoryContext(), generation: repoOpenGeneration };
  const branchRefs = graphBranchRefsForCommit(commitId);
  const context = activeRepositoryContext();
  const commitAnchor = graphCommitCompareAnchorMatches(context) ? state.graphCommitCompareAnchor : null;
  const commitCompareItems = [
    {
      id: 'compare-commit-head',
      label: 'Compare this commit with HEAD',
      detail: `${commitId.slice(0, 8)} ↔ HEAD`,
      kind: 'compare',
      run: () => openGraphRevisionCompare(commitId, 'HEAD'),
    },
    {
      id: 'compare-commit-start',
      label: 'Set commit as compare start',
      detail: commitId.slice(0, 8),
      kind: 'compare',
      run: () => { setGraphCommitCompareStart(commitId); renderGraph(); },
    },
  ];
  if (commitAnchor && commitAnchor.commitId !== commitId) {
    commitCompareItems.unshift({
      id: 'compare-commit-with-start',
      label: 'Compare with start',
      detail: `${commitAnchor.commitId.slice(0, 8)} → ${commitId.slice(0, 8)}`,
      kind: 'compare',
      run: () => { const start = commitAnchor.commitId; state.graphCommitCompareAnchor = null; openGraphRevisionCompare(start, commitId); },
    });
  }
  const localBranchesAtCommit = branchRefs.filter(ref => ref.kind === 'local_branch');
  const remoteBranchesAtCommit = branchRefs.filter(ref => ref.kind === 'remote_branch');
  // A local branch and its origin counterpart on this same commit are the
  // same merge input. Prefer the local name in that pair so the menu stays
  // compact, while a remote-only ref remains fully available for merge.
  const localNamesAtCommit = new Set(localBranchesAtCommit.map(ref => ref.name));
  const mergeRefs = [...localBranchesAtCommit, ...remoteBranchesAtCommit.filter(ref => !localNamesAtCommit.has(remoteBranchShortName(ref.name)))];
  const menuItems = [
    ...(selectedIds.length === 2 && selectedIds.includes(commitId) ? [
      { header: 'Selected commits · read only' },
      { id: 'compare-selected-commits', label: 'Compare selected commits', detail: `${selectedIds[0].slice(0, 8)} → ${selectedIds[1].slice(0, 8)} · selection order`, kind: 'compare',
        run: () => {
          if (selectionContext.generation !== repoOpenGeneration || !graphCommitCompareAnchorMatches(activeRepositoryContext(), selectionContext)) return;
          const current = selectedGraphCommitIds();
          if (current.length !== 2 || !current.every((id, index) => id === selectedIds[index])) return;
          return openGraphRevisionCompare(selectedIds[0], selectedIds[1]);
        } },
      { separator: true },
    ] : []),
    { header: 'Checkout / attach HEAD' },
    ...localBranchesAtCommit.map((ref, index) => graphCheckoutBranchMenuItem(ref.name, ref.kind, `checkout-local-${index}`)),
    ...remoteBranchesAtCommit.map((ref, index) => graphCheckoutBranchMenuItem(ref.name, ref.kind, `checkout-remote-${index}`)),
    { id: 'checkout', label: 'Checkout exact commit', detail: `${commitId.slice(0, 8)} · detached HEAD; branches stay unchanged`, kind: 'primary', run: () => checkoutGraphCommit(commitId) },
    { id: 'branch', label: 'Create new branch here…', detail: `${commitId.slice(0, 8)} · new attached local branch`, kind: 'primary', run: () => createBranchFromGraphCommit(commitId) },
  ];
  menuItems.push({ separator: true }, { header: 'Compare · read only' }, ...commitCompareItems);
  if (mergeRefs.length) {
    menuItems.push(
      { separator: true },
      { header: 'Merge into current branch' },
      ...mergeRefs.flatMap((ref, index) => [graphMergePreviewMenuItem(ref.name, `preview-merge-${index}`, commitId), graphMergeMenuItem(ref.name, `merge-${index}`)]),
    );
  }
  menuItems.push(
    { separator: true },
    { header: 'Clean checkout · keeps branch tips' },
    ...localBranchesAtCommit.map((ref, index) => ({ id: `clean-branch-${index}`, label: `Clean checkout branch ${ref.name}…`, detail: 'Discard local edits · switch branch · align submodule folders', danger: true, run: () => restoreExactCheckpointFromGraphCommit(commitId, ref.name) })),
    { id: 'restore-exact', label: 'Clean checkout exact commit…', detail: `${commitId.slice(0, 8)} · discard local edits · detached HEAD`, danger: true, run: () => restoreExactCheckpointFromGraphCommit(commitId) },
    { separator: true },
    { header: 'Reset / replace · moves current branch' },
    branchResetMenuItem(context, commitId),
    ...cleanUpstreamMenuItems(context, branchRefs),
  );
  showFloatingMenu(event, menuItems);
}

// Row click (select), tag-badge click (tag detail), and stash-pill click
// (expand/collapse) — shared so a fresh batch of rows, whether from a full
// renderGraph or an incremental appendOlderGraphRows, is wired up
// identically either way; attaching this twice to the *same* already-wired
// row (which double-toggling stash-pill state would immediately reveal)
// is exactly what keeping this to one shared function, called once per
// row per its own lifetime, avoids.
function wireGraphRowInteractions(rowElements) {
  rowElements.forEach(row => {
    row.title = 'Ctrl/Cmd-click: select · Right-click: actions / compare';
    row.addEventListener('click', event => {
      refs.graph.querySelectorAll('.story-merge-details[open]').forEach(detail => { detail.open = false; });
      handleGraphCommitRowClick(event, row.dataset.id);
    });
  });
  rowElements.forEach(row => row.addEventListener('contextmenu', event => showGraphCommitContextMenu(event, row.dataset.id)));
  rowElements.forEach(row => row.querySelectorAll('.story-merge-details').forEach(detail => {
    const summary = detail.querySelector('summary');
    summary.addEventListener('click', event => {
      event.stopPropagation();
      refs.graph.querySelectorAll('.story-merge-details[open]').forEach(other => { if (other !== detail) other.open = false; });
    });
    detail.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); detail.open = false; summary.focus(); }
    });
    detail.addEventListener('toggle', () => {
      if (!detail.open) return;
      const panel = detail.querySelector('.story-merge-sources'), card = detail.closest('.commit-card').getBoundingClientRect();
      const viewport = refs.graphView.getBoundingClientRect(), header = refs.laneLegend.getBoundingClientRect();
      const below = viewport.bottom - card.bottom - 8, above = card.top - Math.max(viewport.top, header.bottom) - 8;
      const openAbove = below < Math.min(240, panel.scrollHeight) && above > below;
      panel.classList.toggle('opens-above', openAbove);
      panel.style.maxHeight = `${Math.max(40, Math.min(240, openAbove ? above : below))}px`;
    });
  }));
  rowElements.forEach(row => row.querySelectorAll('[data-story-parent]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    button.closest('.story-merge-details')?.removeAttribute('open');
    showStoryMergeParent(button.dataset.storyParent).catch(handleError);
  })));
  rowElements.forEach(row => row.querySelectorAll('[data-copy-commit-sha]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    copyText(button.dataset.copyCommitSha || '', 'Commit SHA copied.');
  })));
  rowElements.forEach(row => row.querySelectorAll('[data-graph-ref-name]').forEach(pill => pill.addEventListener('click', event => {
    event.stopPropagation();
    if (event.ctrlKey || event.metaKey) { handleGraphCommitRowClick(event, row.dataset.id); return; }
    handleGraphBranchCompareSelection(pill.dataset.graphRefName).catch(error => handleError(error));
  })));
  rowElements.forEach(row => row.querySelectorAll('[data-tag-name]').forEach(pill => pill.addEventListener('click', event => { event.stopPropagation(); showTagDetails(pill.dataset.tagName); })));
  rowElements.forEach(row => row.querySelectorAll('[data-stash-group]').forEach(button => button.addEventListener('click', event => {
    event.stopPropagation();
    const group = row.querySelector('.graph-stashes');
    group.hidden = !group.hidden;
    button.setAttribute('aria-expanded', String(!group.hidden));
    scheduleGraphOverlayRedraw();
  })));
  rowElements.forEach(row => row.querySelectorAll('[data-toggle-stash]').forEach(pill => pill.addEventListener('click', event => {
    event.stopPropagation();
    const index = pill.dataset.toggleStash;
    const detail = row.querySelector(`[data-stash-detail="${index}"]`);
    if (!detail) return;
    detail.toggleAttribute('hidden');
    pill.setAttribute('aria-expanded', String(!detail.hidden));
    const fileList = detail.querySelector(`[data-stash-file-list="${index}"]`);
    // Load the file list lazily, only the first time this stash is expanded
    // — "what's actually in there?" answered without needing to pop it first.
    if (!detail.hidden && fileList && !fileList.dataset.loaded) {
      fileList.dataset.loaded = '1';
      fileList.innerHTML = '<i class="spinner"></i>';
      if (!invoke) fileList.innerHTML = '<div class="stash-file">preview.txt</div>';
      else invoke('stash_entry_files', { repositoryPath: activeGraphData().path, stashIndex: Number(index), stashId: (activeGraphData().stashes || []).find(stash => stash.index === Number(index))?.id })
        .then(files => { fileList.innerHTML = files.length ? files.map(file => `<div class="stash-file">${esc(file)}</div>`).join('') : '<div class="stash-file">(no files — this stash is empty)</div>'; })
        .catch(error => { fileList.innerHTML = `<div class="stash-file">${esc(String(error))}</div>`; })
        .finally(() => { if (fileList.isConnected && !detail.hidden) scheduleGraphOverlayRedraw(); });
    }
    // The stash toggle above changes this row's height without a full
    // renderGraph — the SVG lines/dots were positioned from row.offsetTop
    // measurements taken before that change, so they'd drift out of
    // alignment with every row below it otherwise.
    scheduleGraphOverlayRedraw();
  })));
  refreshGraphCommitSelection();
}
function renderGraph({ searchOnly = false } = {}) {
  const modelStarted = performance.now();
  const query = refs.search.value.trim().toLowerCase();
  if (!query && state.graphOnlySearchMatches) state.graphOnlySearchMatches = false;
  const g = activeGraphData();
  const allGraphCommits = g.commits || [];
  const storyView = activeBranchStoryView();
  const storyMode = storyView?.mode === 'story';
  const refFilter = storyMode ? storyView.refFilter : activeGraphRefFilter();
  const onlyRefMatches = refFilter !== 'all' && activeGraphOnlyRefMatches();
  // .refs is now Vec<{name, kind}> from the backend — search must still
  // find a tag (or branch) by name, exactly as it did with the old flat
  // string list, just reading the structured shape correctly now.
  const matchesQuery = c => !query || `${c.subject} ${c.author} ${c.id} ${(c.refs || []).map(r => r.name).join(' ')}`.toLowerCase().includes(query);
  // Default search stays topology-safe: it highlights matches but keeps the
  // full loaded DAG as context. "Only matches" is deliberately opt-in and
  // renders a disconnected result list — no parent/child edges — because a
  // filtered subset would otherwise imply ancestry relationships that the
  // hidden commits may be needed to explain.
  const onlySearchMatches = !!(query && state.graphOnlySearchMatches && !storyMode);
  const onlyFilteredCommits = onlySearchMatches || onlyRefMatches;
  // Ordinary searches change highlighting only. Filtered lists can change
  // membership and must still rebuild the disconnected result graph.
  const previous = lastGraphRenderContext;
  if (searchOnly && previous && !onlyFilteredCommits && !previous.onlyFilteredCommits &&
      previous.repositoryPath === g.path && previous.sourceCommits === allGraphCommits &&
      previous.refFilter === refFilter && !!previous.story === storyMode &&
      previous.model.length === previous.commitById.size &&
      (storyMode || previous.model.length === allGraphCommits.length)) {
    const rows = refs.graph.querySelectorAll('.commit-row[data-id]');
    if (rows.length === previous.model.length && previous.model.every((node, i) => rows[i].dataset.id === node.commitId)) {
      let count = 0;
      rows.forEach((row, i) => {
        const commit = previous.commitById.get(row.dataset.id);
        const hit = !!query && matchesQuery(commit);
        if (hit) count++;
        const filtered = !previous.branchPointRows.has(i) && !graphCommitMatchesRef(commit, refFilter);
        row.classList.toggle('is-search-match', hit);
        row.classList.toggle('is-search-current', hit && state.graphSearchCurrentId === commit.id);
        row.classList.toggle('is-search-dimmed', filtered || (!!query && !hit));
      });
      const counter = refs.laneLegend.querySelector('.search-match-count');
      if (counter) {
        counter.hidden = !query;
        counter.textContent = query ? `${count} match${count === 1 ? '' : 'es'}` : '';
        refs.laneLegend.querySelector('[data-graph-only-matches]').hidden = !query;
      }
      previous.query = query;
      previous.matchesQuery = matchesQuery;
      return;
    }
  }
  let commits = allGraphCommits;
  const currentBranch = g.currentBranch;
  // "Primary" drives which lane is lane 0 — defaults to whatever is
  // currently checked out (or, for a detached checkout, HEAD's exact
  // commit — there's no branch to default to). Any commit whose tip isn't
  // reachable from it (a sibling that's diverged, even if newer) gets
  // pushed to its own lane instead of ever sharing the primary one. The
  // picker accepts the detached HEAD itself, any local branch, or any
  // remote-tracking ref — encoded as "detached" / "branch:<name>" /
  // "remote:<name>" so all three can share the one <select>.
  const localBranchNames = (g.branches || []).filter(b => !b.remote).map(b => b.name);
  const remoteBranchNames = (g.branches || []).filter(b => b.remote).map(b => b.name);
  // Keep the Full Graph layout as the visual frame of reference even while
  // Branch Story projects a smaller commit set.  The selected Story branch
  // may use fewer lanes, but changing visualization must not make the commit
  // cards jump horizontally.
  const fullGraphPrimary = resolvePrimarySelection(g);
  const { kind: primaryKind, name: primaryName } = storyMode ? resolvePrimarySelection(g, storyView.selection) : fullGraphPrimary;
  // primaryName can be either a local branch or a remote-tracking ref (the
  // picker accepts both) — match against whichever structured ref kind it
  // actually is, by name.
  const hasRefNamed = (commit, name) => (commit.refs || []).some(r => (r.kind === 'local_branch' || r.kind === 'remote_branch') && r.name === name);
  const primaryTip = primaryKind === 'detached' ? commits.find(c => c.id === g.headOid) : primaryName ? commits.find(c => hasRefNamed(c, primaryName)) : null;
  const navigation = graphNavigationTargets(g, storyView);
  const originMain = graphOriginMainTarget(g);
  const story = storyMode ? buildBranchStory(allGraphCommits, primaryTip?.id) : null;
  if (story && (storyView.diagnosticCommits !== g.commits || storyView.diagnosticTip !== story.tipId)) {
    storyView.diagnosticCommits = g.commits; storyView.diagnosticTip = story.tipId;
    const merges = [...story.mergeParents];
    const missing = merges.filter(([, parents]) => parents.some(parent => !parent.loaded));
    jsPerfLog(`branch_story: tip=${story.tipId || 'unloaded'} loaded=${story.commits.length} merges=${merges.length} missing_incoming=${missing.length} truncated=${!!g.commitsTruncated}`, 0);
    // Bound diagnostics; include recent merges even when complete, so an
    // overlapping/redundant parent can be distinguished from missing data.
    merges.slice(0, 12).forEach(([id, parents]) => jsPerfLog(`branch_story_merge: commit=${id} incoming=${parents.map(parent => `${parent.id}:${parent.loaded ? 'loaded' : 'unloaded'}`).join(',')}`, 0));
  }
  if (story) story.start = navigation.start;
  if (story) commits = story.commits;
  const matchCount = query ? commits.filter(commit => matchesQuery(commit) && (!onlyRefMatches || graphCommitMatchesRef(commit, refFilter))).length : 0;
  if (onlyFilteredCommits) commits = commits.filter(commit => (!onlySearchMatches || matchesQuery(commit)) && (!onlyRefMatches || graphCommitMatchesRef(commit, refFilter)));
  const model = buildGraphModel(commits, primaryTip?.id);
  if (onlyFilteredCommits) model.forEach(node => { node.lane = 0; node.before = []; node.after = []; node.parents = []; });
  const nodeById = new Map(commits.map((commit, index) => [commit.id, model[index]]));
  const headEntry = g.headDetached ? commits.find(c => c.id === g.headOid) : currentBranch ? commits.find(commit => hasRefNamed(commit, currentBranch)) : null;
  if (headEntry) { nodeById.get(headEntry.id).isHead = true; }
  const headVisible = !!headEntry;
  const fullGraphPrimaryName = fullGraphPrimary.name;
  const fullGraphPrimaryTip = fullGraphPrimary.kind === 'detached'
    ? allGraphCommits.find(commit => commit.id === g.headOid)
    : fullGraphPrimaryName
      ? allGraphCommits.find(commit => hasRefNamed(commit, fullGraphPrimaryName))
      : null;
  const widthModel = storyMode || onlyFilteredCommits
    ? buildGraphModel(allGraphCommits, fullGraphPrimaryTip?.id)
    : model;
  const maxLanes = Math.max(1, ...widthModel.map(n => Math.max(n.before.length, n.after.length)));
  const lanesWidth = maxLanes * LANE_WIDTH;
  jsPerfLog(`renderGraph model build (${commits.length} commits)`, performance.now() - modelStarted);

  const pickerOptions = [
    ...(g.headDetached ? [{ value: 'detached', label: `Detached HEAD (${(g.headOid || '').slice(0, 8)})` }] : []),
    ...localBranchNames.map(name => ({ value: `branch:${name}`, label: name })),
    ...remoteBranchNames.map(name => ({ value: `remote:${name}`, label: name })),
  ];
  const selectedPickerValue = primaryKind === 'detached' ? 'detached' : `${primaryKind}:${primaryName}`;

  // Path/name stays visible here regardless of which repository is active —
  // the persistent global topbar (#repoPath) always shows the *parent*
  // project's own path, even while a submodule's Branch Map is open, so it
  // alone can't answer "which repository am I actually looking at right
  // now" (point 4 of the rework).
  const filterOptions = [['all', 'All'], ['branches', 'Branches'], ['releases', 'Releases']];
  const headMainBase = storyMode ? null : ensureHeadMainMergeBase(g);
  const startDiagnostic = {
    mode: storyMode ? 'story' : 'full', source: 'creation_and_first_parent',
    selected_kind: primaryKind, selected_tip: primaryTip?.id || null,
    selected_is_checkout: primaryKind === 'detached' ? !!g.headDetached : primaryKind === 'branch' && primaryName === g.currentBranch,
    target: navigation.start.id, base_ref: navigation.start.baseRef || null,
    story_shared_base: story?.baseId || null, creation: storyView?.creation?.id || null,
    last_merge: navigation.merge.id, lookup_pending: !!storyView?.creation?.pending,
    reason: navigation.start.reason,
  };
  // Log decisions only when their inputs/results change, not every redraw.
  const startDiagnosticKey = JSON.stringify([g.headOid, allGraphCommits.length, !!g.commitsTruncated, startDiagnostic]);
  if (storyView && storyView.startDiagnostic !== startDiagnosticKey) {
    storyView.startDiagnostic = startDiagnosticKey;
    traceGraphStart('candidate', g, startDiagnostic);
  }
  refs.graphView.style.setProperty('--lanes-width', `${lanesWidth}px`);
  // Message C, point 3's own literal example format ("Repository: X" /
  // "Branch: Y" or "Detached at Z" / "Parent: repo") — explicit, labeled
  // lines, not just the identity folded into the title/path badge above,
  // so there's no ambiguity even at a glance. Only submodule context ever
  // shows a "Parent" line — the parent repository's own graph has none by
  // definition.
  const identityBadges = `<span class="graph-identity-badge" data-tooltip="Repository name"><i>Repository:</i> ${esc(g.name || '')}</span>${state.submoduleGraph ? `<span class="graph-identity-badge" data-tooltip="Parent repository"><i>Parent:</i> ${esc(state.repository?.name || '')}</span>` : ''}`;
  refs.laneLegend.innerHTML = `<div class="graph-toolbar-row graph-toolbar-context">
      <div class="graph-toolbar-meta">
        <span class="time-direction"><b>NEWEST</b><i>↓</i><b>OLDEST</b></span>
        <span class="graph-path-badge" data-tooltip="${esc(g.path || '')}">${esc(g.path || '')}</span>
        ${identityBadges}
      </div>
      ${storyView ? `<div class="ref-filter-group graph-view-switch" role="group" aria-label="Graph visualization"><button type="button" class="ref-filter-btn ${!storyMode ? 'active' : ''}" data-graph-visualization="full" aria-pressed="${!storyMode}">Full Graph</button><button type="button" class="ref-filter-btn ${storyMode ? 'active' : ''}" data-graph-visualization="story" aria-pressed="${storyMode}">Branch Story</button></div>` : ''}
      <div class="graph-toolbar-head">
        ${graphHeadBannerHtml(g, currentBranch, headVisible)}
        ${!storyMode ? `<span class="search-match-count" ${query ? '' : 'hidden'}>${query ? `${matchCount} match${matchCount === 1 ? '' : 'es'}` : ''}</span><button type="button" ${query ? '' : 'hidden'} class="graph-search-toggle ${onlySearchMatches ? 'active' : ''}" data-graph-only-matches title="${onlySearchMatches ? 'Show full graph context again' : 'Show only matching commits without graph links'}">${onlySearchMatches ? 'Show context' : 'Only matches'}</button>` : ''}
      </div>
    </div>
    <div class="graph-toolbar-row graph-toolbar-controls">
      <div class="graph-toolbar-actions">
        <div class="graph-ref-controls"><div class="ref-filter-group" role="group" aria-label="Filter by ref kind">${filterOptions.map(([value, label]) => `<button type="button" class="ref-filter-btn ${refFilter === value ? 'active' : ''}" data-ref-filter="${value}">${label}</button>`).join('')}</div><label class="graph-ref-only ${refFilter === 'all' ? 'is-disabled' : ''}" title="${refFilter === 'all' ? 'Select Branches or Releases to show only those commits.' : `Show only commits with ${refFilter === 'branches' ? 'a local or remote branch label' : 'a release tag'}. Graph connections are hidden in this filtered list.`}"><input type="checkbox" data-graph-only-refs ${refFilter !== 'all' && onlyRefMatches ? 'checked' : ''} ${refFilter === 'all' ? 'disabled' : ''}>Only these</label></div>
        <div class="graph-navigation" role="group" aria-label="History navigation">
          <button type="button" class="graph-nav-button" aria-label="Go to HEAD" data-jump-head ${headVisible ? '' : 'disabled'} title="${headVisible ? 'Select the currently checked-out commit' : 'Current HEAD is not visible in this history'}"><span aria-hidden="true">⌖</span> HEAD</button>
          <button type="button" class="graph-nav-button" aria-label="Go to origin/main" data-jump-origin-main ${originMain.id ? '' : 'disabled'} title="${esc(originMain.reason)}">origin/main</button>
          <button type="button" class="graph-nav-button" aria-label="Go to last merge" data-jump-last-merge ${navigation.merge.id ? '' : 'disabled'} title="${esc(navigation.merge.reason)}"><span aria-hidden="true">⑂</span> Last merge</button>
          <button type="button" class="graph-nav-button" aria-label="Go to start" data-jump-branch-start ${navigation.start.id ? '' : 'disabled'} title="${esc(navigation.start.reason)}"><span aria-hidden="true">↤</span> Start</button>
        </div>
      </div>
      ${pickerOptions.length > 1 || storyMode ? `<label class="primary-branch-picker"><span>${storyMode ? 'Story branch' : 'Graph focus'}</span><select id="graphPrimaryBranch">${pickerOptions.map(opt => `<option value="${esc(opt.value)}" ${opt.value === selectedPickerValue ? 'selected' : ''}>${esc(opt.label)}</option>`).join('')}</select></label>` : ''}
    </div>`;
  $('#graphPrimaryBranch')?.addEventListener('change', event => { if (storyMode) storyView.selection = event.target.value; else setActiveGraphPrimaryBranch(event.target.value); renderGraph(); });
  refs.laneLegend.querySelectorAll('[data-graph-visualization]').forEach(button => button.addEventListener('click', () => {
    if (button.dataset.graphVisualization === 'story' && storyView.selection === null) storyView.selection = activeGraphPrimaryBranch();
    storyView.mode = button.dataset.graphVisualization;
    renderGraph();
  }));
  refs.laneLegend.querySelectorAll('[data-jump-head]').forEach(button => button.addEventListener('click', jumpToGraphHead));
  refs.laneLegend.querySelectorAll('[data-jump-origin-main]').forEach(button => button.addEventListener('click', jumpToGraphOriginMain));
  refs.laneLegend.querySelectorAll('[data-jump-branch-start]').forEach(button => button.addEventListener('click', jumpToGraphBranchStart));
  refs.laneLegend.querySelectorAll('[data-jump-last-merge]').forEach(button => button.addEventListener('click', jumpToGraphLastMerge));
  refs.laneLegend.querySelectorAll('[data-ref-filter]').forEach(button => button.addEventListener('click', () => changeGraphRefFilter(button.dataset.refFilter)));
  refs.laneLegend.querySelector('[data-graph-only-refs]')?.addEventListener('change', event => { setActiveGraphOnlyRefMatches(event.target.checked); renderGraph(); });
  refs.laneLegend.querySelectorAll('[data-graph-only-matches]').forEach(button => button.addEventListener('click', () => toggleGraphSearchMatches()));

  // Stash entries are informational pointers, not real DAG commits. Rendering
  // them as their own row used to insert a break in the middle of the vertical
  // chain, making a branch that's just one commit ahead look like it "floats"
  // disconnected from where it actually came from. They're attached instead as
  // a small lateral pill on their base commit's own row — secondary
  // information, never interrupting the parent/child line.
  const stashesByBase = new Map();
  (g.stashes || []).forEach(stash => { if (!stashesByBase.has(stash.base_commit)) stashesByBase.set(stash.base_commit, []); stashesByBase.get(stash.base_commit).push(stash); });

  // "N commits ahead" and the branch-point marker are real Git facts — from
  // graph_branch_divergence's merge-base/graph_ahead_behind, i.e. actual OIDs
  // and DAG walks — never guessed from which row/lane a ref happens to land
  // on. Two branches can share a lane (buildGraphModel reuses lanes for
  // unrelated branches on purpose) with no ancestry relationship at all; the
  // old lane-distance heuristic could and did label that as if it were one.
  // ensureBranchDivergence is non-blocking: it renders without annotations
  // immediately, fetches once per (repository, primary branch), and
  // re-renders itself when the real data lands. Only meaningful — and only
  // supported by the backend — when a real local branch is primary; a
  // detached HEAD or a remote-tracking ref has no "ahead of X" to compute
  // against itself.
  const divergence = !storyMode && !onlyFilteredCommits && primaryKind === 'branch' && primaryName ? ensureBranchDivergence(g.path, primaryName) : null;
  const aheadAnnotations = new Map(); // row index -> short text
  const branchPointRows = new Set(); // row indices that are a shared-ancestor base
  const commonAncestorRows = new Set(); // row indices that are merge-base(HEAD, origin/main/origin/master)
  const headMainBaseRow = !onlySearchMatches && headMainBase?.oid ? new Map(commits.map((c, i) => [c.id, i])).get(headMainBase.oid) : null;
  if (headMainBaseRow != null) { commonAncestorRows.add(headMainBaseRow); branchPointRows.add(headMainBaseRow); }
  if (!onlySearchMatches && divergence) {
    const rowByCommitId = new Map(commits.map((c, i) => [c.id, i]));
    for (const entry of divergence) {
      if (entry.name === primaryName) continue;
      const tipRow = rowByCommitId.get(entry.tip);
      if (tipRow != null && entry.ahead > 0) {
        aheadAnnotations.set(tipRow, `↳ ${entry.ahead} commit${entry.ahead === 1 ? '' : 's'} ahead of ${primaryName}`);
      }
      // The merge-base may be outside the currently loaded (newest-500)
      // window — only mark it when it's actually a row on screen.
      if (entry.merge_base) {
        const baseRow = rowByCommitId.get(entry.merge_base);
        if (baseRow != null) branchPointRows.add(baseRow);
      }
    }
  }
  // More generally: wherever an edge actually crosses lanes (a real diagonal
  // fork/merge line, not just a straight same-lane continuation), the commit
  // it lands on is a genuine branch/merge point — mark it the same way.
  const commitIdToRow = new Map(commits.map((c, i) => [c.id, i]));
  if (!onlyFilteredCommits) {
    model.forEach(node => node.parents.forEach(parent => {
      if (parent.targetLane === node.lane) return;
      const targetRow = commitIdToRow.get(parent.commitId);
      if (targetRow != null) branchPointRows.add(targetRow);
    }));
  }

  // The full per-row context, bundled so appendOlderGraphRows (below) can
  // recompute the exact same inputs for just the newly-arrived rows,
  // without a second, drifting copy of the actual row markup — both paths
  // call buildCommitRowHtml for the real template.
  lastGraphRenderContext = { repositoryPath: g.path, sourceCommits: allGraphCommits, model, lanesWidth, stashesByBase, aheadAnnotations, branchPointRows, commonAncestorRows, headMainBase, commitById: new Map(commits.map(commit => [commit.id, commit])), query, matchesQuery, currentBranch, refFilter, repositoryName: g.name, onlySearchMatches, onlyRefMatches, onlyFilteredCommits, story, branchStart: navigation.start, navigationMerge: navigation.merge };
  const rowsStarted = performance.now();
  const rows = commits.map((commit, index) => buildCommitRowHtml(commit, index, lastGraphRenderContext)).join('') || `<div class="empty-change">${onlyFilteredCommits ? 'No loaded commits match these filters.' : 'No commits in this history'}</div>`;

  // Real, backend-confirmed truncation (never "exactly 500 came back") —
  // never presented as if this were the whole history. Search filtering the
  // *visible* rows doesn't change this: the underlying loaded set is still
  // truncated at the same point regardless of what's currently matched.
  const truncationStub = graphTruncationStubHtml(g.commitsTruncated);

  const domStarted = performance.now();
  jsPerfLog(`renderGraph rows build (${commits.length} rows)`, domStarted - rowsStarted);
  const storySummary = story ? `<div class="branch-story-summary"><strong>${esc(primaryName || 'Detached HEAD')}</strong><span>${story.tipId ? `${commits.length} ${onlyFilteredCommits ? 'matching commits · graph connections hidden' : 'loaded commits · first-parent development path and incoming merge ancestry'}` : 'Selected tip is not in loaded history. Use Load older or select another branch.'}</span><span>${story.baseId ? `Shared base with ${esc(story.baseRef)}: ${esc(story.baseId.slice(0, 8))}` : 'Divergence point not established from loaded history.'} Graph paths are not branch identities; current refs are shown on their exact commits.${story.incomplete ? ' Some parents are outside loaded history.' : ''}</span></div>` : '';
  const startSummary = story ? `<div class="branch-story-summary"><span>${storyView.creation?.pending ? 'Checking local branch creation record…' : esc(storyView.creation?.error || story.start.reason)}</span></div>` : '';
  refs.graph.innerHTML = storySummary + startSummary + `<svg class="graph-overlay"></svg>` + rows + truncationStub + GRAPH_LEGEND_HTML;
  jsPerfLog(`renderGraph DOM render (${commits.length} rows)`, performance.now() - domStarted);
  wireGraphRowInteractions(refs.graph.querySelectorAll('.commit-row[data-id]'));
  $('#loadOlderCommits')?.addEventListener('click', loadOlderGraphCommits);
  lastGraphModel = model; lastGraphLanesWidth = lanesWidth; lastGraphDisconnected = onlyFilteredCommits;
  // Deferred to requestAnimationFrame: the overlay reads each row's real
  // offsetTop, which only reflects this render's *own* new rows once the
  // browser has actually laid them out — measuring synchronously, right
  // after the innerHTML assignment above, risks reading stale positions
  // from before layout on some engines. rAF also keeps this off the
  // critical path of the render itself, so the rows painting doesn't wait
  // on the overlay's own DOM reads.
  if (commits.length) requestAnimationFrame(() => {
    if (lastGraphModel !== model) return; // superseded by a newer render before this frame ran
    const overlayStarted = performance.now();
    drawGraphOverlay(model, lanesWidth, { disconnected: onlyFilteredCommits, branchStory: !!story });
    jsPerfLog(`renderGraph SVG overlay (${commits.length} commits)`, performance.now() - overlayStarted);
  });
}

// Redraws the SVG overlay against whatever the DOM's *current* row layout
// actually is, without rebuilding the graph model/rows themselves — for
// anything that changes row heights without a full renderGraph (a stash
// entry expanding/collapsing, or the window/pane being resized). Debounced
// so a burst of resize events collapses into one redraw, and guarded so it
// only ever touches a still-current graph, in a still-current view.
let graphOverlayRedrawTimer = null;
let lastGraphModel = null;
let lastGraphLanesWidth = 0;
let lastGraphRenderContext = null;
let lastGraphDisconnected = false;
function scheduleGraphOverlayRedraw() {
  clearTimeout(graphOverlayRedrawTimer);
  graphOverlayRedrawTimer = setTimeout(() => {
    if (state.view === 'graph' && lastGraphModel && lastGraphModel.length) drawGraphOverlay(lastGraphModel, lastGraphLanesWidth, { disconnected: lastGraphDisconnected, branchStory: !!lastGraphRenderContext?.story });
  }, 80);
}

// Point 6 of the rework: append only the new page's own rows — the rows
// already on screen are left completely untouched, since buildGraphModel
// never looks ahead (a row's lane/before/after is only ever a function of
// the rows *above* it, so appending more below can never retroactively
// change one that's already rendered). Falls back to a full renderGraph
// whenever that isn't obviously true or safe: no previous render context
// to build on, a search query active (dimming/highlighting could touch
// old rows too), or a ref filter other than "all" active (same reason).
function appendOlderGraphRows(previousCommitCount) {
  if (activeBranchStoryView()?.mode === 'story') { renderGraph(); return; }
  const g = activeGraphData();
  const commits = g.commits || [];
  const query = refs.search.value.trim().toLowerCase();
  const refFilter = activeGraphRefFilter();
  if (commits.length <= previousCommitCount || !lastGraphRenderContext || query || refFilter !== 'all') { renderGraph(); return; }

  const navigation = graphNavigationTargets(g);
  // Newly loaded evidence can enable Start/Last merge or add a marker to an
  // existing row. Rebuild only when these navigation facts actually change.
  if (JSON.stringify([navigation.start, navigation.merge]) !== JSON.stringify([lastGraphRenderContext.branchStart, lastGraphRenderContext.navigationMerge])) { renderGraph(); return; }

  const modelStarted = performance.now();
  const currentBranch = g.currentBranch;
  const hasRefNamed = (commit, name) => (commit.refs || []).some(r => (r.kind === 'local_branch' || r.kind === 'remote_branch') && r.name === name);
  const { kind: primaryKind, name: primaryName } = resolvePrimarySelection(g);
  const primaryTip = primaryKind === 'detached' ? commits.find(c => c.id === g.headOid) : primaryName ? commits.find(c => hasRefNamed(c, primaryName)) : null;
  const model = buildGraphModel(commits, primaryTip?.id);
  const nodeById = new Map(commits.map((commit, index) => [commit.id, model[index]]));
  const headEntry = g.headDetached ? commits.find(c => c.id === g.headOid) : currentBranch ? commits.find(commit => hasRefNamed(commit, currentBranch)) : null;
  if (headEntry) { nodeById.get(headEntry.id).isHead = true; }
  const maxLanes = Math.max(1, ...model.map(n => Math.max(n.before.length, n.after.length)));
  const lanesWidth = maxLanes * LANE_WIDTH;

  const divergence = primaryKind === 'branch' && primaryName ? ensureBranchDivergence(g.path, primaryName) : null;
  const headMainBase = ensureHeadMainMergeBase(g);
  const aheadAnnotations = new Map();
  const branchPointRows = new Set();
  const commonAncestorRows = new Set();
  const headMainBaseRow = headMainBase?.oid ? new Map(commits.map((c, i) => [c.id, i])).get(headMainBase.oid) : null;
  if (headMainBaseRow != null) { commonAncestorRows.add(headMainBaseRow); branchPointRows.add(headMainBaseRow); }
  if (divergence) {
    const rowByCommitId = new Map(commits.map((c, i) => [c.id, i]));
    for (const entry of divergence) {
      if (entry.name === primaryName) continue;
      const tipRow = rowByCommitId.get(entry.tip);
      if (tipRow != null && entry.ahead > 0) aheadAnnotations.set(tipRow, `↳ ${entry.ahead} commit${entry.ahead === 1 ? '' : 's'} ahead of ${primaryName}`);
      if (entry.merge_base) {
        const baseRow = rowByCommitId.get(entry.merge_base);
        if (baseRow != null) branchPointRows.add(baseRow);
      }
    }
  }
  const commitIdToRow = new Map(commits.map((c, i) => [c.id, i]));
  model.forEach(node => node.parents.forEach(parent => {
    if (parent.targetLane === node.lane) return;
    const targetRow = commitIdToRow.get(parent.commitId);
    if (targetRow != null) branchPointRows.add(targetRow);
  }));

  // Stashes are untouched by loading more history — the previous render's
  // own base-commit map is still exactly correct, including for a stash
  // based on a commit that only just became loaded.
  // Older history can easily introduce more simultaneous lanes than the
  // page already on screen ever needed — the header's own column width
  // (set once per full renderGraph) must be kept in sync here too, or the
  // "GRAPH | COMMIT" labels stop lining up with the wider rows below them.
  refs.graphView.style.setProperty('--lanes-width', `${lanesWidth}px`);
  const ctx = { repositoryPath: g.path, sourceCommits: g.commits, model, lanesWidth, stashesByBase: lastGraphRenderContext.stashesByBase, aheadAnnotations, branchPointRows, commonAncestorRows, headMainBase, commitById: new Map(commits.map(commit => [commit.id, commit])), query: '', matchesQuery: () => false, currentBranch, refFilter, repositoryName: g.name, branchStart: navigation.start, navigationMerge: navigation.merge };
  jsPerfLog(`appendOlderGraphRows model build (${commits.length} commits)`, performance.now() - modelStarted);

  const domStarted = performance.now();
  const rowsBefore = refs.graph.querySelectorAll('.commit-row[data-id]').length;
  const newRowsHtml = commits.slice(previousCommitCount).map((commit, i) => buildCommitRowHtml(commit, previousCommitCount + i, ctx)).join('');
  refs.graph.querySelector('.history-truncated-stub')?.remove();
  // The legend (GRAPH_LEGEND_HTML) is always the very last child — new rows
  // and the fresh stub go right before it, never after, or the legend
  // would end up stranded in the middle of the history instead of at the
  // base of it.
  const legend = refs.graph.querySelector('.graph-legend');
  const newTailHtml = newRowsHtml + graphTruncationStubHtml(g.commitsTruncated);
  if (legend) legend.insertAdjacentHTML('beforebegin', newTailHtml); else refs.graph.insertAdjacentHTML('beforeend', newTailHtml);
  jsPerfLog(`appendOlderGraphRows DOM append (${commits.length - previousCommitCount} new rows)`, performance.now() - domStarted);
  $('#loadOlderCommits')?.addEventListener('click', loadOlderGraphCommits);
  wireGraphRowInteractions(Array.prototype.slice.call(refs.graph.querySelectorAll('.commit-row[data-id]'), rowsBefore));

  lastGraphModel = model; lastGraphLanesWidth = lanesWidth; lastGraphRenderContext = ctx; lastGraphDisconnected = false;
  requestAnimationFrame(() => {
    if (lastGraphModel !== model) return; // superseded by a newer render before this frame ran
    const overlayStarted = performance.now();
    drawGraphOverlay(model, lanesWidth);
    jsPerfLog(`appendOlderGraphRows SVG overlay (${commits.length} commits)`, performance.now() - overlayStarted);
  });
}

function drawGraphOverlay(model, lanesWidth, options = {}) {
  const container = options.container || refs.graph;
  const positions = new Map(); // commitId -> {x, y}
  const mergeCommitIds = new Set();
  const containerTop = container.getBoundingClientRect?.().top ?? 0;
  container.querySelectorAll(options.rowSelector || '.commit-row[data-id]').forEach((row, index) => {
    const node = model[index];
    if (row.classList.contains('is-merge-commit')) mergeCommitIds.add(node.commitId);
    const card = row.querySelector?.('.commit-card');
    const rect = card?.getBoundingClientRect();
    // Notes, merge-source links and expanded stashes belong below the node.
    const y = rect ? rect.top - containerTop + rect.height / 2 : row.offsetTop + row.offsetHeight / 2;
    positions.set(node.commitId, { x: laneX(node.lane), y });
  });

  const parts = [];
  if (!options.disconnected) {
    model.forEach(node => {
      const from = positions.get(node.commitId); if (!from) return;
      node.parents.forEach((parent, parentIndex) => {
        const to = positions.get(parent.commitId);
        if (!to) {
          if (options.branchStory && node.parents.length > 1) {
            const x = laneX(parent.targetLane);
            const d = `M${from.x} ${from.y} Q${x} ${from.y} ${x} ${from.y + 16}`;
            parts.push(`<path class="graph-edge graph-missing-parent" d="${d}" fill="none" stroke="${palette[parent.targetLane % palette.length]}" stroke-width="2" stroke-dasharray="3 3"><title>Parent ${esc(parent.commitId)} is outside loaded history</title></path>`);
          }
          return;
        }
        if (options.branchStory && parentIndex > 0) {
          const d = branchStoryIncomingPath(from, to, laneX(parent.targetLane), LANE_WIDTH, lanesWidth);
          const incomingColor = palette[parent.targetLane % palette.length];
          parts.push(`<path class="graph-edge-underlay" d="${d}"/><path class="graph-edge graph-incoming-edge" d="${d}" stroke="${incomingColor}" stroke-width="2"/>`);
          return;
        }
        const color = palette[node.lane % palette.length];
        if (from.x === to.x) {
          const attrs = `x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}"`;
          parts.push(`<line class="graph-edge-underlay" ${attrs}/><line class="graph-edge" ${attrs} stroke="${color}" stroke-width="2"/>`);
        } else {
          const d = `M${from.x} ${from.y} C${from.x} ${(from.y + to.y) / 2} ${to.x} ${(from.y + to.y) / 2} ${to.x} ${to.y}`;
          parts.push(`<path class="graph-edge-underlay" d="${d}"/><path class="graph-edge" d="${d}" stroke="${color}" stroke-width="2"/>`);
        }
      });
    });
  }
  model.forEach(node => {
    const pos = positions.get(node.commitId); if (!pos) return;
    const color = palette[node.lane % palette.length];
    const nodeAttrs = `data-commit-id="${esc(node.commitId)}" cx="${pos.x}" cy="${pos.y}"`;
    if (node.isHead) {
      parts.push(`<circle class="graph-head-ring" cx="${pos.x}" cy="${pos.y}" r="8" fill="#0d131a" stroke="#9ed5ef" stroke-width="2"/><circle class="graph-node graph-node-head" ${nodeAttrs} r="4" fill="${color}"/>`);
    } else if (mergeCommitIds.has(node.commitId) || node.parents.length > 1) {
      parts.push(`<circle class="graph-node graph-node-merge" ${nodeAttrs} r="5" fill="#0d131a" stroke="${color}" stroke-width="2"/>`);
    } else {
      parts.push(`<circle class="graph-node" ${nodeAttrs} r="4.5" fill="${color}"/>`);
    }
  });

  // Point 8 of the report: a lane still open (unresolved) at the very last
  // loaded row must never just stop with no explanation — that reads as an
  // arbitrary colored line, not "this branch's real history continues past
  // what's loaded". Only drawn when there's real, backend-confirmed history
  // beyond this page (commitsTruncated) — a lane that simply reached its
  // own true root commit (the real end of that branch's history) gets no
  // such mark, since there genuinely is nothing more to continue into.
  if (!options.disconnected && (options.truncated ?? activeGraphData().commitsTruncated) && model.length) {
    const lastNode = model[model.length - 1];
    const lastPos = positions.get(lastNode.commitId);
    if (lastPos) {
      lastNode.after.forEach((commitId, lane) => {
        if (commitId == null) return;
        const color = palette[lane % palette.length];
        const x = laneX(lane);
        const attrs = `x1="${x}" y1="${lastPos.y + 12}" x2="${x}" y2="${lastPos.y + 26}"`;
        parts.push(`<line class="graph-edge-underlay graph-continuation" ${attrs} stroke-dasharray="1 5"/><line class="graph-edge graph-continuation" ${attrs} stroke="${color}" stroke-width="2" stroke-dasharray="1 5"/>`);
      });
    }
  }

  const svg = container.querySelector('.graph-overlay');
  const height = container.scrollHeight;
  svg.setAttribute('width', lanesWidth); svg.setAttribute('height', height);
  svg.setAttribute('viewBox', `0 0 ${lanesWidth} ${height}`);
  svg.innerHTML = parts.join('');
}

function selectCommit(id, options = {}) {
  const commit = activeGraphData().commits.find(commit => commit.id === id);
  if (!commit) return;
  const ids = options.toggle ? selectedGraphCommitIds() : [];
  // A completed pair is replaced when a third, different commit is picked.
  const selectedIds = ids.includes(id) ? ids.filter(value => value !== id) : ids.length < 2 ? [...ids, id] : [id];
  state.graphCommitSelection = { ...activeRepositoryContext(), generation: repoOpenGeneration, ids: selectedIds };
  refs.details.closest?.('.main-layout')?.classList.remove('details-empty-state');
  // Must search whichever repository's history is actually on screen — while
  // a submodule's graph is open, state.commits is still the *parent's* list
  // (see activeGraphData's own doc comment), so searching it directly here
  // would either find nothing (a submodule-only commit id) and throw right
  // below, or — worse — silently match an unrelated parent commit that
  // happens to share the same id prefix. This was a real, reproducible
  // crash: clicking a row in the Submodule Map's own graph.
  state.selectedCommit = commit;
  refreshGraphCommitSelection();
  const c = state.selectedCommit;
  // .refs is Vec<{name, kind}> now — shown here as "name (kind)" pairs,
  // kind spelled out in plain words rather than the raw wire value.
  const kindLabel = { local_branch: 'local branch', remote_branch: 'remote branch', tag: 'tag' };
  const refsSummary = (c.refs || []).map(r => `${r.name} (${kindLabel[r.kind] || r.kind})`).join(', ') || '—';
  const commitTime = GitActivity.commitTime(c);
  refs.details.innerHTML = `<div class="commit-details"><div class="large-node"></div><h2>${commitSubjectHtml(c.subject)}</h2><div class="hash"><a href="#" class="commit-server-link" data-commit-id="${esc(c.id)}" title="Open this commit on the server">${esc(c.id)} ↗</a></div>
    <div class="detail-grid"><span>Author</span><strong>${esc(c.author)}</strong><span>Date / time</span><strong title="${esc(commitTime.title)}">${esc(commitTime.date)} ${esc(commitTime.time)}</strong>
    <span>Parents</span><strong>${esc(c.parents?.join(', ') || 'First commit')}</strong><span>Refs</span><strong>${esc(refsSummary)}</strong></div></div>`;
}

// Point 3's last bullet: clicking a tag badge shows *that tag's* own
// detail — full name, the commit it resolves to, and whether it's
// lightweight or annotated — instead of (or as well as) selecting the
// commit row it sits on. A separate, on-demand backend call (tag_details)
// rather than something carried in every commit's own bulk payload; see
// that command's own doc comment in repository.rs.
async function showTagDetails(tagName) {
  refs.details.closest?.('.main-layout')?.classList.remove('details-empty-state');
  const repositoryPath = activeGraphData().path;
  refs.details.innerHTML = `<div class="commit-details"><div class="large-node"></div><h2>${esc(tagName)}</h2><p><i class="spinner"></i> Loading tag details…</p></div>`;
  if (!invoke) { refs.details.innerHTML = `<div class="commit-details"><div class="large-node"></div><h2>${esc(tagName)}</h2><div class="detail-grid"><span>Kind</span><strong>Annotated</strong><span>Commit</span><strong>preview-only</strong></div></div>`; return; }
  try {
    const tag = await invoke('tag_details', { repositoryPath, tagName });
    if (activeGraphData().path !== repositoryPath) return; // left this repository/submodule while the call was in flight
    refs.details.innerHTML = `<div class="commit-details"><div class="large-node"></div><h2>${esc(tag.name)}</h2><div class="hash"><a href="#" class="commit-server-link" data-commit-id="${esc(tag.commit_id)}" title="Open this commit on the server">${esc(tag.commit_id)} ↗</a></div>
      <div class="detail-grid"><span>Kind</span><strong>${tag.annotated ? 'Annotated tag' : 'Lightweight tag'}</strong>${tag.tagger ? `<span>Tagged by</span><strong>${esc(tag.tagger)}</strong>` : ''}${tag.date ? `<span>Date</span><strong>${esc(tag.date)}</strong>` : ''}</div>
      ${tag.message ? `<p class="tag-message">${esc(tag.message)}</p>` : ''}</div>`;
    refs.graph.querySelectorAll('.commit-row').forEach(row => row.classList.toggle('selected', row.dataset.id === tag.commit_id));
  } catch (error) {
    refs.details.innerHTML = `<div class="commit-details"><div class="large-node"></div><h2>${esc(tagName)}</h2><p>${esc(String(error))}</p></div>`;
  }
}

// The small always-visible sidebar badge/subtitle, split out from the full
// drawer rebuild below — these need to stay live even while the Working
// tree drawer is closed (or another view like Graph/Commander is active),
// but rebuilding every change row's HTML and re-attaching its listeners
// doesn't, since none of it is visible until the drawer is actually opened
// (which already calls renderChanges() itself, in full, when it happens).
function updateFolderChangeCount() {
  const preview = state.statusWatch?.current();
  const rows = preview?.rows || state.changes;
  const count = state.currentPath
    ? rows.filter(change => change.path === state.currentPath || change.path.startsWith(state.currentPath + '/')).length
    : preview?.count ?? rows.length;
  const label = preview || !state.statusReady ? (count ? `${count}+` : '…') : count;
  $('#showFolderChanges').textContent = `Folder changes · ${label}`;
}

function updateChangeBadge() {
  const preview = state.statusWatch?.current();
  if (preview || (!state.statusReady && state.statusOpenFailed)) {
    refs.workspaceSubtitle.textContent = preview?.label || 'Status not verified';
    refs.changeBadge.textContent = preview?.count ? `${preview.count}+` : '…';
    return;
  }
  refs.changeBadge.textContent = state.statusReady ? state.changes.length : '…';
  refs.workspaceSubtitle.textContent = !state.repository ? 'No repository loaded' : !state.statusReady ? 'Loading status…' : state.changes.length ? `${state.changes.length} changed files` : 'Everything committed';
}

function changeDisplayState(change, submoduleRoots = new Set(knownSubmodulePaths())) {
  if (!change) return 'Modified';
  const isSubmoduleRoot = submoduleRoots.has(normalizeRepositoryRelativePath(change.path));
  if (isSubmoduleRoot) return change.staged ? 'Submodule version staged' : 'Submodule changed';
  if (change.status === '??') return 'New file';
  if (change.status === 'A') return change.staged ? 'Staged new file' : 'New file';
  if (change.status === 'D') return change.staged ? 'Staged deletion' : 'Deleted locally';
  if (change.status === 'R') return change.staged ? 'Staged rename' : 'Renamed locally';
  if (change.status === 'U') return 'Conflict';
  return change.staged ? 'Staged' : 'Modified';
}

const workingTreeSelection = WorkingTreeSelection.create({
  selection: ItemSelection.create(), container: refs.changes,
  context: () => ({path:state.repository?.path,head:state.repository?.head_oid,generation:repoOpenGeneration,scope:state.changesScope === 'folder' ? state.currentPath : ''}),
  menu:showFloatingMenu, action:(...args)=>applyWorkingTreeSelection(...args).catch(handleError),
  summary:count=>{ const node=$('#workingTreeSelectedCount'); if(node) {node.textContent=count ? `${count} selected` : '';node.hidden=!count;} },
});
async function applyWorkingTreeSelection(kind, paths, context, current) {
  if (!invoke || !paths.length || !current()) return;
  const valid = () => current() && state.repository?.path === context.path && repoOpenGeneration === context.generation && state.repository.head_oid === context.head;
  let targets;
  const list = paths.slice(0,12).join('\n') + (paths.length > 12 ? `\n… and ${paths.length-12} more` : '');
  if (kind === 'trash') {
    targets = await invoke('preview_local_deletion',{paths:paths.map(path=>GitDrillDownSubmoduleLocation.localPath(context.path,path))});
    if (!valid()) return;
    if (!await customConfirm(`${list}\n\nMove these ${paths.length} selected items to Trash / Recycle Bin? Git deletion is not staged automatically.`,{title:'Delete selected files',danger:true,okLabel:`Move ${paths.length} to Trash`})) return;
  } else if (kind === 'restore' && !await customConfirm(`${list}\n\nReplace only these ${paths.length} files and their staged content with HEAD? Local edits to these files will be discarded. New files without a HEAD version cannot be restored; use Delete for those.`,{title:'Restore selected from HEAD',danger:true,okLabel:`Restore ${paths.length} files`})) return;
  if (!valid()) return;
  await flushPendingTogglesNow({skipReload:true},'the previous Stage/Unstage operation');
  if (!valid()) return;
  const refresh = async () => {
    directoryCache.clear();
    await requestRepositoryStatusRefresh(context.path,{reason:'working-tree-selection',folder:state.currentPath,repaintFolder:state.view==='explorer',isValid:()=>state.repository?.path===context.path && repoOpenGeneration===context.generation});
  };
  const staging = kind === 'stage' || kind === 'unstage';
  try {
    if (kind === 'stage' || kind === 'unstage') {
      const result = await runStagingOperation(async()=>{
        try { return await invoke(kind === 'stage' ? 'stage_files' : 'unstage_files',{path:context.path,files:paths}); }
        finally { await refresh(); }
      });
      const skipped = result?.skipped_dirty_submodules?.length || 0;
      status(skipped ? `${skipped} submodule(s) have internal edits; open them to stage their files.` : `${kind === 'stage' ? 'Staged' : 'Unstaged'} the selected files.`);
    } else if (kind === 'restore') {
      const count = await invoke('restore_selected_from_head',{repositoryPath:context.path,expectedHead:context.head,paths});
      status(`Restored ${count} selected files from HEAD.`);
    } else {
      const result = await invoke('trash_local_items',{targets});
      status(`${result.removed.length} moved to Trash.${result.failed.length ? ` Stopped: ${result.failed.join(' · ')}` : ''}`,result.failed.length ? 'error' : 'ready');
    }
  } finally {
    if (!staging) await refresh();
  }
}

function renderStatusPreview(preview) {
  const scope = state.changesScope === 'folder' ? state.currentPath : '';
  const rows = (preview?.rows || []).filter(row => !scope || row.path === scope || row.path.startsWith(`${scope}/`));
  const failed = !state.statusReady && state.statusOpenFailed;
  refs.drawerScopeTitle.textContent = scope ? `Changes in folder · /${scope}` : 'Working tree · entire repository';
  refs.changesSummary.textContent = failed ? 'Status not verified' : preview ? `Preview · ${preview.label}` : 'Checking Git status…';
  refs.selectionText.textContent = failed ? 'Refresh repository to retry' : 'Read-only until verification finishes';
  $('#stageAllButton').disabled = $('#unstageAllButton').disabled = refs.commitButton.disabled = true;
  workingTreeSelection.update([], new Set());
  const message = failed ? 'Refresh the repository to verify local changes.' : 'Checking for changes…';
  const limited = preview && preview.count > preview.rows.length;
  refs.changes.innerHTML = rows.map(row => `<div class="change-row-wrap"><div class="change-row" role="option" aria-disabled="true">
    <span></span><span class="status-code" data-status="${esc(row.status)}">${esc(row.status === '??' ? '?' : row.status)}</span>
    <span class="change-path" title="${esc(row.path)}">${esc(row.path)}</span><span class="change-state">${esc(changeDisplayState(row, preview.roots))}</span></div></div>`).join('')
    + (limited ? '<div class="empty-change">More changes will appear after verification.</div>' : rows.length ? '' : `<div class="empty-change">${message}</div>`);
}

function renderChanges() {
  syncDrawerPolarionReferences();
  updateChangeBadge();
  const preview = state.statusWatch?.current();
  if (state.statusReady === false || preview) return renderStatusPreview(preview);
  const scope = state.changesScope === 'folder' ? state.currentPath : ''; const scopedChanges = state.changes.filter(change => !scope || change.path === scope || change.path.startsWith(`${scope}/`));
  // One snapshot per list render, never one sorted submodule scan per row.
  // These are local lookups, not a cache: staging/status refreshes rebuild them.
  const submoduleRoots = new Set(knownSubmodulePaths());
  const changesByPath = new Map(scopedChanges.map(change => [change.path, change]));
  refs.drawerScopeTitle.textContent = state.changesScope === 'folder' ? `Changes in folder · /${scope}` : 'Working tree · entire repository';
  refs.changesSummary.textContent = scopedChanges.length ? `${scopedChanges.length} changed item${scopedChanges.length === 1 ? '' : 's'}` : `No changes in ${scope ? `/${scope}` : 'the repository'}`;
  $('#stageAllButton').disabled = state.consoleCommandRunning || scopedChanges.length === 0;
  $('#unstageAllButton').disabled = state.consoleCommandRunning || !scopedChanges.some(change => change.staged);
  refs.changes.innerHTML = scopedChanges.map(change => `<div class="change-row-wrap diffable" role="option" tabindex="0" aria-selected="false" data-change-compare-path="${esc(change.path)}" title="Ctrl/Cmd-click to select multiple · right-click for actions · double-click to compare"><div class="change-row"><input type="checkbox" data-change-path="${esc(change.path)}" aria-label="Stage ${esc(change.path)}" ${state.consoleCommandRunning ? 'disabled' : ''} ${change.staged ? 'checked' : ''}>
    <span class="status-code" data-status="${esc(change.status)}">${esc(change.status === '??' ? '?' : change.status)}</span><span class="change-path" title="${esc(change.path)}">${esc(change.path)}</span><span class="change-state">${esc(changeDisplayState(change, submoduleRoots))}</span></div>
    <button class="stash-file-btn" data-stash-path="${esc(change.path)}" title="Set aside just this file in its own repository's stash. Parent projects and submodules have separate stash lists."><svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true"><use href="#gdd-archive"/></svg> Stash</button></div>`).join('') || `<div class="empty-change">No changes inside /${esc(scope)}</div>`;
  refs.changes.querySelectorAll('[data-stash-path]').forEach(button => button.addEventListener('click', () => stashOneFile(button.dataset.stashPath)));
  refs.changes.querySelectorAll('[data-change-compare-path]').forEach(row => row.addEventListener('dblclick', event => {
    if (event.target.closest('input,button')) return;
    const change = changesByPath.get(row.dataset.changeComparePath);
    openWorkingTreeChangeCompare(change).catch(error => handleError(error));
  }));
  refs.changes.querySelectorAll('[data-change-path]').forEach(input => {
    // Belt-and-suspenders against a real Chromium/WebView2 quirk: a checkbox
    // just toggled by the user can have its *rendered* `checked` attribute
    // silently overridden by the browser's own form-state-restoration when
    // the surrounding HTML is replaced right after — the row would then show
    // the state from before the click. Setting the property explicitly right
    // after building the HTML always wins over that.
    const change = changesByPath.get(input.dataset.changePath);
    input.checked = Boolean(change?.staged);
    input.addEventListener('click', event => event.stopPropagation());
    input.addEventListener('change', () => toggleStage(input.dataset.changePath, input.checked));
  });
  workingTreeSelection.update(scopedChanges,submoduleRoots);
  const staged = scopedChanges.filter(change => change.staged).length;
  const detached = Boolean(state.repository?.head_detached);
  refs.selectionText.textContent = detached
    ? `${staged} file${staged === 1 ? '' : 's'} in staging area · checkout/create a branch before commit`
    : `${staged} file${staged === 1 ? '' : 's'} in staging area`;
  updateCommitMessageControls();
}

function updateCommitMessageControls() {
  // Typing (including paste/IME and StructDoc message updates) only validates
  // the action. Do not rebuild file rows, resolve submodules or start IPC here.
  const scope = state.changesScope === 'folder' ? state.currentPath : '';
  const staged = state.changes.some(change => change.staged && (!scope || change.path === scope || change.path.startsWith(`${scope}/`)));
  const detached = Boolean(state.repository?.head_detached);
  refs.commitButton.disabled = !staged || !refs.commitMessage.value.trim() || detached || state.statusReady === false || !!state.statusWatch?.current() || commitWriteRunning || (drawerPolarionReferences && !drawerPolarionReferences.canSubmit());
  refs.commitButton.title = detached ? detachedHeadWorkMessage('commit') : '';
}

async function openPublish({ projectOnly = false } = {}) {
  if (publishInFlight) return status('A publish operation is already running.', 'busy');
  if (!state.repository) return;
  if (blockDetachedHeadWork('publish')) return;
  // "Unpublished commits" only ever means the MAIN project — it has no
  // concept of a selected submodule, so clicking it while a submodule is
  // selected silently shows the main project's own history instead, which
  // reads as if the submodule's branch dumped its whole history "to push".
  // Make the scope explicit instead of guessing.
  if (!projectOnly && state.selectedEntry?.kind === 'submodule') {
    const entry = state.selectedEntry;
    const showMain = await customConfirm(`"${entry.name}" (a submodule) is currently selected, but "Unpublished commits" always shows the MAIN project — not the submodule. To push the submodule's own commits, cancel this and use "Push submodule" in ${entry.name}'s own details panel instead.`, { title: 'Unpublished commits — main project only', okLabel: 'Show main project anyway' });
    if (!showMain) return pushSubmodule(entry);
  }
  if (!state.remotes.length && invoke) state.remotes = await invoke('list_remotes', { repositoryPath: state.repository.path });
  if (!invoke && !state.remotes.length) state.remotes = [{ name: 'origin', fetch_url: 'git@example.com:vehicle-control.git', push_url: 'git@example.com:vehicle-control.git' }];
  const locals = state.branches.filter(branch => !branch.remote); refs.publishBranch.innerHTML = locals.map(branch => `<option value="${esc(branch.name)}" ${branch.current ? 'selected' : ''}>${esc(branch.name)}${branch.current ? ' (current)' : ''}</option>`).join('');
  refs.publishRemote.innerHTML = state.remotes.map(remote => `<option value="${esc(remote.name)}">${esc(remote.name)}</option>`).join('');
  if (refs.publishFastMode) refs.publishFastMode.checked = true;
  document.querySelector('[name="publishCommitMode"][value="all"]').checked = true;
  $('#publishCombinedMessage').value = '';
  $('#publishOperationStatus').textContent = '';
  updatePublishModeUi();
  refs.publishDialog.showModal(); await refreshPublish();
}

// Git can only push a contiguous range — there's no way to publish a newer
// commit while holding back an older one it depends on. So "leave this one
// out" can only mean "stop pushing at the commit before it": clicking a
// commit sets it as the cutoff (included, along with everything older);
// everything newer than it is left unpublished for now.
// Optional warnings above the outgoing list. Only Safe requests them; Fast
// retains its explicit warning/confirmation without doing the history scan.
let publishSubmoduleRisksHtml = '';
let publishInFlight = false;
let publishRiskGeneration = 0;

// Optional, local-only preview. Fast never starts it; the authoritative Safe
// preflight remains in publish_branch, regardless of preview success/failure.
async function refreshPublishRisks() {
  const ticket = ++publishRiskGeneration;
  publishSubmoduleRisksHtml = '';
  if (state.publish) renderPublishCommits();
  if (!invoke || !state.publish || !refs.publishDialog.open || refs.publishFastMode.checked || publishInFlight ||
      document.querySelector('[name="publishCommitMode"]:checked')?.value === 'combine_only') return;
  const publish = state.publish, repositoryPath = state.repository.path, generation = repoOpenGeneration;
  const uptoCommit = state.publishUpto || '';
  if (uptoCommit === '__none__') return;
  try {
    const risks = await invoke('submodule_publish_risks', { repositoryPath, branch: publish.branch, remote: publish.remote, uptoCommit });
    if (ticket !== publishRiskGeneration || publishInFlight || refs.publishFastMode.checked || !refs.publishDialog.open ||
        repoOpenGeneration !== generation || state.repository?.path !== repositoryPath || state.publish !== publish) return;
    publishSubmoduleRisksHtml = submodulePublishRisksHtml(risks);
    renderPublishCommits(); updatePublishModeUi();
  } catch (error) {
    if (ticket === publishRiskGeneration && state.publish === publish && refs.publishDialog.open && !refs.publishFastMode.checked && !publishInFlight) {
      publishSubmoduleRisksHtml = '<div class="publish-remote-ahead-warning">Submodule preview unavailable. Safe publish will still run the complete safety check before pushing.</div>';
      renderPublishCommits();
    }
  }
}
function submodulePublishRisksHtml(risks) {
  if (!risks.length) return '';
  const reasonText = risk => risk.risk === 'unpushed'
    ? 'has a commit not yet pushed to its own remote'
    : risk.risk === 'superseded_unpushed'
      ? `has an older intermediate project commit that points to a different local-only submodule commit; the final project commit points at ${esc((risk.target_submodule_oid || '').slice(0, 8) || 'another commit')}`
      : risk.risk === 'no_remote'
        ? 'has no remote configured at all'
        : risk.risk === 'local_only'
          ? `is only reachable from a local path or file:// URL (${esc(risk.configured_url || '?')})`
          : risk.risk === 'local_origin'
            ? 'has a local-filesystem origin; fetching it cannot verify availability on the configured server'
            : 'could not be checked locally';
  // The outgoing commit being checked can reference an older submodule
  // commit than what's actually checked out right now (the submodule moved
  // on locally after that parent commit was made) — spelled out here so a
  // fully-pushed, in-sync "Push submodule" preview for the *current*
  // checkout doesn't look like it silently disagrees with this warning.
  const currentNote = risk => risk.current_submodule_oid && risk.current_submodule_oid !== risk.submodule_oid
    ? ` — current checkout is <code>${esc(risk.current_submodule_oid.slice(0, 8))}</code>${risk.target_submodule_oid && risk.target_submodule_oid !== risk.submodule_oid ? ', so this warning is about an older parent commit, not the currently selected submodule version' : ''}`
    : '';
  const items = risks.map(risk => `<li><code>${esc(risk.relative_path)}</code> ${reasonText(risk)} — references <code>${esc(risk.submodule_oid.slice(0, 8))}</code> (${esc(risk.commit_subject)})${currentNote(risk)}</li>`).join('');
  const hardBlocking = risks.some(risk => risk.risk === 'unpushed');
  const headline = hardBlocking ? 'Publishing is blocked until the submodule below is pushed:' : 'Some older or local-only submodule references need your confirmation before publishing:';
  return `<div class="submodule-publish-safety-warning">⚠️ ${headline}<ul>${items}</ul></div>`;
}

function publishRemoteAheadWarningHtml(publish) {
  const behind = Number(publish?.behind) || 0;
  if (!behind) return '';
  const remoteBranch = publish.remote_branch || `${publish.remote}/${publish.branch}`;
  const diverged = (Number(publish?.ahead) || 0) > 0;
  return `<div class="publish-remote-ahead-warning">⚠️ ${esc(remoteBranch)} has ${behind} commit${behind === 1 ? '' : 's'} you do not have locally.${diverged ? ' Your local branch also has commits to publish, so the histories have diverged.' : ''} Fetch/pull or merge the remote changes before publishing if this branch is shared.</div>`;
}

function renderPublishCommits() {
  const commits = state.publish?.commits || [];
  const outgoingCount = Number(state.publish?.outgoing_count) || commits.length;
  const limited = outgoingCount > commits.length;
  const uptoIndex = state.publishUpto ? commits.findIndex(commit => commit.id === state.publishUpto) : commits.length - 1;
  const limitNotice = limited ? `<div class="publish-remote-ahead-warning">Showing ${commits.length} of ${outgoingCount} pending commits. Push All publishes every commit. Choosing a partial cutoff is unavailable while the list is incomplete.</div>` : '';
  refs.publishCommits.innerHTML = publishRemoteAheadWarningHtml(state.publish) + publishSubmoduleRisksHtml + limitNotice + (commits.map((commit, index) => {
    const willPush = index <= uptoIndex;
    return `<div class="publish-commit ${willPush ? '' : 'excluded'}" data-commit-id="${esc(commit.id)}">
      <span>${index + 1}</span><input type="checkbox" class="publish-check" data-index="${index}" ${willPush ? 'checked' : ''} ${limited ? 'disabled' : ''}>
      <div><strong>${esc(commit.subject)}</strong><small>${esc(commit.id.slice(0, 8))} · ${esc(commit.author)} · ${esc(commit.date)}</small></div>
      ${willPush ? (index === uptoIndex && index < commits.length - 1 ? '<b class="publish-cutoff-badge" data-tooltip="Everything above stays local for now">WILL PUSH · stop here</b>' : '<b>WILL PUSH</b>') : '<b class="publish-held-back">STAYS LOCAL</b>'}
    </div>`;
  }).join('') || (Number(state.publish?.ahead) > 0
    ? `<div class="publish-empty">${state.publish.ahead} commit${state.publish.ahead === 1 ? '' : 's'} ahead of ${esc(state.publish.remote_branch)}. These commits are already reachable through another remote ref; this branch pointer still needs publishing.</div>`
    : '<div class="publish-empty">This branch is already up to date on the server.</div>'));
  // Git can only push a contiguous range from the oldest pending commit
  // forward — unchecking one always means "and everything newer than it
  // too" (they were built on top of it), checking one always means "and
  // everything older than it too" (it needs them). So every checkbox here
  // really sets the same single cutoff point; ticking any box just moves it.
  refs.publishCommits.querySelectorAll('.publish-check').forEach(box => box.addEventListener('change', () => {
    const index = Number(box.dataset.index);
    // '__none__' is a deliberately non-matching id — distinct from `null`,
    // which means "no cutoff set yet, default to a full push".
    state.publishUpto = box.checked ? commits[index].id : (index > 0 ? commits[index - 1].id : '__none__');
    renderPublishCommits(); updatePublishSummary();
    refreshPublishRisks();
  }));
}

function updatePublishSummary() {
  const commits = state.publish?.commits || [];
  const outgoingCount = Number(state.publish?.outgoing_count) || commits.length;
  const limited = outgoingCount > commits.length;
  const uptoIndex = state.publishUpto ? commits.findIndex(commit => commit.id === state.publishUpto) : commits.length - 1;
  const willPushCount = limited ? outgoingCount : uptoIndex + 1;
  const heldBack = limited ? 0 : commits.length - willPushCount;
  const mode = document.querySelector('[name="publishCommitMode"]:checked')?.value || 'all';
  refs.publishSummary.textContent = mode === 'all'
    ? (!commits.length && Number(state.publish?.ahead) > 0 ? `Update ${state.publish.remote_branch} to include ${state.publish.ahead} existing commit${state.publish.ahead === 1 ? '' : 's'}` : `${willPushCount} commit${willPushCount === 1 ? '' : 's'} to publish${heldBack ? ` · ${heldBack} staying local for now` : ''}`)
    : `${state.publish?.ahead || commits.length} local commits → 1 new commit${mode === 'combine_only' ? ' (stays local)' : ' to publish'}`;
  $('#confirmPublish').disabled = mode === 'all' ? !willPushCount && !(Number(state.publish?.ahead) > 0 && !state.publishUpto) : !$('#publishCombinedMessage').value.trim();
  updatePublishModeUi();
}

function updatePublishModeUi() {
  const fast = refs.publishFastMode?.checked;
  const button = $('#confirmPublish');
  const mode = document.querySelector('[name="publishCommitMode"]:checked')?.value || 'all';
  if (button) button.textContent = mode === 'combine_only' ? 'Combine only' : mode === 'combine_push' ? 'Combine & push' : fast ? 'Fast publish' : 'Publish safely';
  $('#publishSafetyMode').hidden = mode === 'combine_only';
  const safetyExplanation = $('#publishSafetyExplanation');
  safetyExplanation.hidden = mode === 'combine_only';
  safetyExplanation.classList.toggle('fast', !!fast);
  safetyExplanation.textContent = fast
    ? 'Same normal push, without the submodule safety check or its fetches. Publish the referenced submodule commits first; otherwise another clone may receive the project commits but fail to check out those submodule versions. Fast publish is not a force push.'
    : 'Before pushing, checks added or updated submodule pointers across the outgoing commits, including intermediate versions. Normally fetches each affected submodule\'s origin and checks its remote-branch history. This can take time with many submodules; it does not change their working files.';
  $('#publishCombinedMessageLabel').hidden = mode === 'all';
  $('#publishCombineNotice').textContent = mode === 'all' ? '' : `Combine affects committed history only: ${state.publish?.ahead || state.publish?.commits?.length || 0} local-only commits become one. Existing staged, unstaged and untracked parent-repository changes remain untouched and are not included. A recovery reference is created before the branch moves. Changes inside a submodule must be handled first.`;
  const incompleteList = Number(state.publish?.outgoing_count) > (state.publish?.commits?.length || 0);
  refs.publishCommits.querySelectorAll('.publish-check').forEach(box => { box.disabled = publishInFlight || mode !== 'all' || incompleteList; });
  if (publishInFlight) $('#confirmPublish').disabled = true;
}

const refreshPublishGuard = createRequestGuard();
async function refreshPublish() {
  if (publishInFlight) return;
  const branch = refs.publishBranch.value, remote = refs.publishRemote.value;
  const stillCurrent = refreshPublishGuard();
  state.publish = null;
  state.publishUpto = null;
  publishSubmoduleRisksHtml = '';
  ++publishRiskGeneration;
  $('#confirmPublish').disabled = true;
  $('#publishCommitMode').hidden = true;
  document.querySelector('[name="publishCommitMode"][value="all"]').checked = true;
  $('#publishCombinedMessage').value = '';
  if (!branch || !remote) { refs.publishCommits.innerHTML = '<div class="publish-empty">Configure a remote before publishing.</div>'; refs.publishSummary.textContent = 'Nothing to publish'; $('#confirmPublish').disabled = true; return; }
  refs.publishDestination.textContent = `${branch} → ${remote}/${branch}`; refs.publishCommits.innerHTML = '<div class="loading-row"><i class="spinner"></i>Reading local commits and cached remote refs…</div>';
  refs.publishSummary.textContent = 'Checking…';
  let publish;
  try {
    if (invoke) {
      publish = await invoke('publish_status', { repositoryPath: state.repository.path, branch, remote });
    } else {
      publish = { branch, remote, commits: previewData.commits.slice(0, 2) };
    }
  } catch (error) {
    if (stillCurrent() && refs.publishBranch.value === branch && refs.publishRemote.value === remote) {
      refs.publishCommits.innerHTML = `<div class="publish-empty">Could not check ${esc(remote)}/${esc(branch)}: ${esc(String(error))}</div>`;
      refs.publishSummary.textContent = 'Publish unavailable — retry or change selection';
      status(`Publish preview failed: ${error}`, 'error');
    }
    return;
  }
  if (!stillCurrent() || refs.publishBranch.value !== branch || refs.publishRemote.value !== remote) return; // repository changed, or the dialog's own selection moved on
  state.publish = publish;
  const combineEligible = publish.remote_branch_exists && Number(publish.ahead) >= 2 && Number(publish.behind) === 0
    && state.repository.current_branch === branch && !state.repository.head_detached;
  $('#publishCommitMode').hidden = !combineEligible;
  if (!combineEligible) document.querySelector('[name="publishCommitMode"][value="all"]').checked = true;
  if (combineEligible && !$('#publishCombinedMessage').value.trim()) $('#publishCombinedMessage').value = publish.commits.at(-1)?.subject || `Combine ${publish.ahead} local commits`;
  const comparison = publishAheadBehindText(publish);
  refs.publishDestination.textContent = `${branch} → ${remote}/${branch}${comparison ? ` · ${comparison}` : ''}`;
  renderPublishCommits();
  const outgoingCount = Number(state.publish.outgoing_count) || state.publish.commits.length;
  refs.publishBadge.textContent = Math.max(outgoingCount, Number(state.publish.ahead) || 0);
  refs.publishSubtitle.textContent = outgoingCount
    ? `${outgoingCount} local commit${outgoingCount === 1 ? '' : 's'} to publish · ${comparison}`
    : Number(state.publish.ahead) > 0 ? `Branch update needed · ${comparison}` : `Everything is on the server · ${comparison}`;
  updatePublishSummary();
  refreshPublishRisks();
}

async function refreshAfterPublish(request, combined) {
  if (!request.isCurrent()) return;
  if (combined) {
    if (!await loadRepository(request.repositoryPath, { keepPath: true })) throw new Error('Repository reload failed');
    return;
  }
  updatePublishIndicatorGuard(); // retire any sidebar result captured before this push
  const data = await invoke('refresh_publish_metadata', { repositoryPath: request.repositoryPath, branch: request.publish.branch, remote: request.publish.remote });
  if (!request.isCurrent()) return;
  // An external checkout or another history-changing action is not a normal
  // push-only refresh. Do not patch its old visible commits or file badges.
  if (data.head_oid !== request.headOid || data.current_branch !== request.currentBranch || state.repository.head_oid !== request.headOid) {
    if (!await loadRepository(request.repositoryPath, { keepPath: true })) throw new Error('Repository changed; reload failed');
    return;
  }
  // Closing Publish and navigating while the push runs may leave an older
  // folder/details read in flight. Let the existing full-load generations
  // retire it instead of repainting old entries under the new folder name.
  if (state.view === 'explorer' && (refs.fileList?.querySelector('.loading-row') ||
      (refs.details.displayedEntry?.details_loading && state.selectedEntry))) {
    if (!await loadRepository(request.repositoryPath, { keepPath: true })) throw new Error('Concurrent navigation reload failed');
    return;
  }
  const remoteBranch = `${request.publish.remote}/${request.publish.branch}`;
  state.branches = state.branches.map(branch => !branch.remote && branch.name === request.publish.branch ? { ...branch, upstream: data.upstream } : branch);
  if (!state.branches.some(branch => branch.remote && branch.name === remoteBranch)) state.branches.push({ name: remoteBranch, remote: true, current: false, upstream: null });
  const updateRefs = commit => {
    const refs = (commit.refs || []).filter(ref => !(ref.kind === 'remote_branch' && ref.name === remoteBranch));
    if (commit.id === data.remote_tip) refs.push({ name: remoteBranch, kind: 'remote_branch' });
    return { ...commit, refs };
  };
  state.commits = state.commits.map(updateRefs);
  state.allCommits = state.allCommits.map(updateRefs);
  // Keep local/staged changes, graph pagination, selection and compare state.
  // Entries INSIDE a submodule belong to another repository: don't relabel them.
  const unpushed = new Set(data.unpushed_paths);
  const unpushedFolders = new Set();
  for (const path of unpushed) { const parts = path.split('/'); parts.pop(); while (parts.length) { unpushedFolders.add(parts.join('/')); parts.pop(); } }
  const patchEntry = entry => {
    const boundary = submoduleBoundaryFor(entry.relative_path);
    if (boundary && boundary !== entry.relative_path) return entry;
    const pending = unpushed.has(entry.relative_path) || (entry.kind === 'folder' && unpushedFolders.has(entry.relative_path));
    const submodule_state = entry.submodule_state === 'project_commit_push_needed' && !pending ? 'synced' : entry.submodule_state;
    return { ...entry, unpushed: pending, submodule_state };
  };
  directoryCache.clear(); // other folders must not retain old publication badges
  state.entries = state.entries.map(patchEntry);
  if (state.selectedEntry) Object.assign(state.selectedEntry, patchEntry(state.selectedEntry));
  const displayed = refs.details.displayedEntry;
  if (state.view === 'explorer' && displayed && displayed.relative_path === state.selectedEntry?.relative_path) {
    const historyHtml = $('#entryLastCommitSection')?.innerHTML;
    renderEntryDetails(patchEntry(displayed));
    if (historyHtml !== undefined && $('#entryLastCommitSection')) $('#entryLastCommitSection').innerHTML = historyHtml;
  }
  render();
  updatePublishIndicator();
  jsPerfLog('publish_refresh: targeted refs + badges applied; working-tree state retained', 0);
}

// Submodule-publish-safety report, point 3: Safe publish runs a backend
// preflight immediately before pushing, so the check cannot be bypassed by
// skipping the preview. Fast publish is the explicit advanced escape hatch:
// it asks once, then passes skipSubmoduleSafety to the backend. In safe mode,
// a submodule that DOES have a remote but simply hasn't been pushed yet
// hard-blocks (no override exists: push it, there's no other safe option),
// while a submodule with no remote at all (or one this app couldn't even open
// to check) is override-eligible, marked with a fixed prefix this function
// looks for and strips before showing anything.
const UNPUSHED_SUBMODULE_OVERRIDABLE_PREFIX = 'UNPUSHED_SUBMODULE_OVERRIDABLE::';
async function confirmPublish(event) {
  event.preventDefault(); if (!state.publish || publishInFlight) return;
  const publish = state.publish, repositoryPath = state.repository.path, generation = repoOpenGeneration;
  const request = {
    publish, repositoryPath, headOid: state.repository.head_oid, currentBranch: state.repository.current_branch,
    uptoCommit: state.publishUpto || '',
    commitMode: document.querySelector('[name="publishCommitMode"]:checked')?.value || 'all',
    skipSubmoduleSafety: !!refs.publishFastMode?.checked,
    message: $('#publishCombinedMessage').value.trim(), username: $('#publishUsername').value.trim(), accessToken: $('#publishToken').value,
    isCurrent: () => repoOpenGeneration === generation && state.repository?.path === repositoryPath,
  };
  publishInFlight = true;
  ++publishRiskGeneration;
  const controls = [$('#confirmPublish'), refs.publishBranch, refs.publishRemote, refs.publishFastMode, refs.publishSafeMode,
    $('#publishCombinedMessage'), $('#publishUsername'), $('#publishToken'),
    ...document.querySelectorAll('[name="publishCommitMode"], .publish-check')];
  const previousDisabled = controls.map(control => control.disabled);
  controls.forEach(control => { control.disabled = true; });
  try { await executePublish(request); }
  finally {
    request.accessToken = '';
    publishInFlight = false;
    controls.forEach((control, i) => { control.disabled = previousDisabled[i]; });
    if (request.isCurrent() && refs.publishDialog.open) {
      if (request.refreshPreview) await refreshPublish();
      else updatePublishSummary();
    }
  }
}

function watchPublishCredentials(request, operation) {
  const Channel = window.__TAURI__?.core?.Channel;
  if (request.skipSubmoduleSafety || !Channel) return { channel: null, close() {} };
  const channel = new Channel();
  const button = $('#stopPublishCredentialWait');
  const normalStatus = operation.textContent;
  let active = true, waitingId = null;
  const current = () => active && request.isCurrent() && state.publish === request.publish && refs.publishDialog.open;
  channel.onmessage = id => {
    if (!current()) return;
    waitingId = id;
    button.hidden = id == null;
    button.disabled = false;
    operation.textContent = id == null ? normalStatus : 'Git is waiting for credentials. Check the sign-in window or your browser.';
  };
  button.onclick = async () => {
    const id = waitingId;
    if (id == null || !current()) return;
    const confirmed = await customConfirm('Interrupt this push while Git is waiting for credentials? Check the destination branch before another push.', { title: 'Stop waiting for credentials?', danger: true, okLabel: 'Stop push' });
    if (!confirmed || waitingId !== id || !current()) return;
    button.disabled = true;
    try { await invoke('stop_git_command', { commandId: id }); }
    catch (error) { if (current() && waitingId === id) { operation.textContent = String(error); button.disabled = false; } }
  };
  return { channel, close() {
    active = false;
    button.hidden = true;
    button.onclick = null;
  } };
}

async function executePublish(request, overrideUnpushedSubmodules = false, alreadyCombined = null) {
  const { publish, repositoryPath, commitMode, skipSubmoduleSafety } = request;
  const combining = commitMode !== 'all';
  if (combining && !alreadyCombined && !overrideUnpushedSubmodules) {
    const proceed = await customConfirm(`Combine ${publish.ahead} local-only commits on ${publish.branch} into one new commit?\n\nOnly committed history is combined. The new commit preserves the exact committed files from the current HEAD. Existing staged, unstaged and untracked parent-repository changes remain untouched and are not included. Their commit IDs change, and a recovery reference to the original tip will be kept. ${commitMode === 'combine_only' ? 'Nothing will be pushed.' : 'The new commit will then be pushed.'}`, { title: commitMode === 'combine_only' ? 'Combine local commits' : 'Combine and push', danger: true, okLabel: commitMode === 'combine_only' ? 'Combine only' : 'Combine & push' });
    if (!proceed) return;
  }
  if (commitMode !== 'combine_only' && skipSubmoduleSafety && !overrideUnpushedSubmodules) {
    const proceed = await customConfirm(
      'Fast publish skips the submodule safety check and its fetches, including checks of intermediate versions in the outgoing history. If a project commit references an unpublished submodule commit, another clone may fail to check it out.\n\nUse this only when the referenced submodule commits are already published, or no outgoing commit changes a submodule pointer. This is a normal push, not a force push; authentication, non-fast-forward checks and server rules still apply.',
      { title: 'Fast publish without submodule safety', danger: true, okLabel: 'Fast publish' }
    );
    if (!proceed) return;
  }
  // Confirmation is not permission to publish a different selection if the
  // user changed repository while the confirmation window was open.
  if (!request.isCurrent() || state.publish !== publish || !refs.publishDialog.open) return;
  const operation = $('#publishOperationStatus'); operation.textContent = `${skipSubmoduleSafety ? 'Fast publishing' : 'Publishing'} ${publish.branch}…`; operation.className = 'submodule-operation-status busy';
  let combined = alreadyCombined;
  try {
    status(`${skipSubmoduleSafety ? 'Fast publishing' : 'Publishing'} ${publish.branch}…`, 'busy');
    if (combining && !combined) {
      combined = await invoke('combine_local_commits', { repositoryPath, branch: publish.branch, remote: publish.remote, expectedTip: publish.local_tip, message: request.message, username: request.username, accessToken: request.accessToken });
      if (commitMode === 'combine_only') {
        const message = `Combined ${combined.count} local commits into ${combined.revision.slice(0, 8)}. Nothing was pushed. Original commits: ${combined.backup_ref}`;
        await finishPublishUi(request, combined, message); return;
      }
    }
    const credentials = watchPublishCredentials(request, operation);
    try {
      await invoke('publish_branch', { repositoryPath, branch: publish.branch, remote: publish.remote, username: request.username, accessToken: request.accessToken, uptoCommit: combined ? '' : request.uptoCommit, overrideUnpushedSubmodules, skipSubmoduleSafety, credentialWait: credentials.channel });
    } finally { credentials.close(); }
    const msg = combined ? `Combined ${combined.count} commits and published ${combined.revision.slice(0, 8)}. Original commits: ${combined.backup_ref}` : request.uptoCommit ? `Published part of ${publish.branch} to ${publish.remote} (up to your chosen commit)${skipSubmoduleSafety ? ' — fast publish' : ''}.` : `Published ${publish.branch} to ${publish.remote}${skipSubmoduleSafety ? ' (fast publish)' : ''}`;
    await finishPublishUi(request, combined, msg);
  } catch (error) {
    const rawMessage = String(error);
    request.refreshPreview = true;
    const message = combined ? `Commits were combined locally at ${combined.revision.slice(0, 8)}, but push did not finish. Original history is saved at ${combined.backup_ref}. ${rawMessage}` : rawMessage;
    if (!request.isCurrent()) { showOperationToast(`${publish.branch}: ${message}`, 'error'); return; }
    if (rawMessage.startsWith(UNPUSHED_SUBMODULE_OVERRIDABLE_PREFIX)) {
      const detail = rawMessage.slice(UNPUSHED_SUBMODULE_OVERRIDABLE_PREFIX.length);
      const proceed = await customConfirm(`${detail}\n\nPublish anyway?`, { title: 'Local-only submodule commit', danger: true, okLabel: 'Publish anyway' });
      if (proceed) return executePublish(request, true, combined);
      const cancelled = combined ? `Push cancelled. ${combined.count} commits remain combined locally at ${combined.revision.slice(0, 8)}; original history: ${combined.backup_ref}` : 'Publish cancelled';
      operation.textContent = cancelled; operation.className = 'submodule-operation-status'; status(cancelled);
      return;
    }
    operation.textContent = message; operation.className = 'submodule-operation-status error'; status(message, 'error');
  }
}

async function finishPublishUi(request, combined, message) {
  $('#publishToken').value = '';
  if (request.isCurrent()) { refs.publishDialog.close(); status(message); }
  showOperationToast(message, 'success');
  ipcDiagnostics?.publishApplied();
  // A UI refresh failure must never report a completed server push as failed
  // (nor invite retrying it). Keep this separate from the Git operation.
  try { await refreshAfterPublish(request, combined); }
  catch (error) {
    jsPerfLog(`publish_refresh: failed after successful operation category=${diagnosticErrorCategory(error)}`, 0);
    if (state.repository?.path === request.repositoryPath) {
      const warning = `${message} Display refresh failed; use Refresh to update the project view.`;
      status(warning, 'error'); showOperationToast(warning, 'error');
    }
  }
}

// Rapid checkbox clicking (e.g. "Stage all" material, ticked one-by-one, or
// just working through a long change list) used to fire one stage_files/
// unstage_files call *and* one full repository reload per click, with
// nothing serializing them — a Windows perf log showed exactly this in the
// wild: 19 stage_files calls fired in quick succession, only 5 of them ever
// completed. The rest failed silently mid-way through (almost certainly
// libgit2 unable to acquire .git/index.lock against another concurrent
// call). The backend now serializes all of these per-repository regardless
// (see repo_write_lock), but that alone still means one real round trip and
// one full reload per click — grouping rapid clicks into a single batched
// call and a single reload is both faster and avoids relying on the lock to
// paper over a burst of many redundant round trips.
let pendingToggles = new Map(); // path -> desired checked state
let pendingToggleRepo = null; // which repository's index the queued paths belong to
let pendingToggleTimeout = null;
let pendingToggleGeneration = 0;
// Promise of the single currently-running flush loop, or null when none is
// active. Only ensureFlushRunning owns this promise and its settlement cleanup
// (starts one, then clears it once the loop is
// genuinely drained — nothing left queued, not just "this one batch done").
// No other code path touches it, specifically to close a real race that used
// to exist here: the debounce timer used to assign a fresh
// flushPendingToggles() call directly to this variable every time it fired —
// two toggles a little over 300ms apart, with the first batch's backend call
// still in flight, meant the second timer's assignment silently overwrote
// the first's promise reference here. A caller awaiting this variable at
// that exact moment would only ever wait for the second batch, with no way
// to know whether the first's backend call — and its own reload — had
// actually finished. flushLoop's while-loop below is what replaces that:
// one loop drains everything, including anything queued while it's already
// running, so there is never a second, overlapping flush to race with.
let pendingToggleFlight = null;
// Promise of whichever backend stage/unstage call — a checkbox flush, Stage
// all, or Unstage all — is currently in flight, regardless of which of the
// three it is. Commit awaits this (with visible "Waiting for staging…"
// feedback) instead of racing it, so a commit can never run against an
// index a moment away from still catching up with a click that already
// happened.
let activeStagingOperation = null;

// One queue for checkbox batches AND bulk actions. Workers must not rely on
// IPC delivery order to decide which index edit wins. The bulk actions include
// their existing refresh so Commit sees the resulting staged selection.
function runStagingOperation(action) {
  const previous = activeStagingOperation;
  const run = Promise.resolve(previous).then(action);
  activeStagingOperation = run;
  const clear = () => { if (activeStagingOperation === run) activeStagingOperation = null; };
  run.then(clear, clear);
  return run;
}

// A last-resort safety net for flushPendingTogglesNow, not a normal code
// path — under ordinary conditions a flush finishes in well under a second.
// If this ever fires, the real backend stage/unstage call is NOT cancelled
// and its eventual outcome is NOT assumed either way; it keeps running
// completely on its own. This only stops the *caller* from waiting forever
// and lets it refuse to proceed (e.g. switching repositories, committing)
// with a visible message instead of hanging silently with no explanation.
const STAGE_FLUSH_TIMEOUT_MS = 20000;

function toggleStage(path, checked) {
  if (!invoke || !state.repository) return;
  if (state.consoleCommandRunning) {
    renderChanges();
    status('Wait for the running Git command before changing staging. This click was not queued.', 'error');
    return;
  }

  // Defensive: the queue should never carry entries from a repository that's
  // no longer open (every path that switches repository/branch is expected
  // to flush first, via flushPendingTogglesNow — this only guards against
  // some other path having missed that).
  if (pendingToggleRepo && pendingToggleRepo !== state.repository.path) pendingToggles = new Map();
  pendingToggleRepo = state.repository.path;
  // Reflect the click immediately in state — the round trip to the backend
  // and back through a full repository reload takes a moment, and the
  // checkbox should never visibly sit in a stale state (still "Staged" right
  // after unchecking it) while that's in flight.
  const change = state.changes.find(item => item.path === path); if (change) change.staged = checked;
  renderChanges();
  pendingToggles.set(path, checked);
  jsPerfLog(`toggleStage queued ${path}=${checked} (pendingToggles.size=${pendingToggles.size})`, 0);
  if (pendingToggleTimeout) clearTimeout(pendingToggleTimeout);
  pendingToggleTimeout = setTimeout(() => { pendingToggleTimeout = null; ensureFlushRunning(); }, 300);
}

// Starts the single flush loop if none is currently running; a no-op if one
// already is — the running loop's own while-loop (see flushLoop) picks up
// anything just added to pendingToggles on its next iteration, so nothing
// queued while a flush is already in progress is ever dropped or needs a
// second, overlapping flush of its own.
function ensureFlushRunning(options = {}) {
  if (!pendingToggleFlight) {
    if (!pendingToggles.size) {
      jsPerfLog('staging_queue: empty debounce skipped', 0);
      return Promise.resolve();
    }
    // Publish ownership BEFORE running the loop. An empty/synchronously
    // failing loop used to clear itself before assignment, leaving its settled
    // promise installed forever and starving the UI inside the Commit barrier.
    const flight = Promise.resolve().then(() => flushLoop(options));
    pendingToggleFlight = flight;
    const clear = outcome => {
      if (pendingToggleFlight === flight) pendingToggleFlight = null;
      jsPerfLog(`staging_queue: flight ${outcome}; queued=${pendingToggles.size} backend_active=${!!activeStagingOperation}`, 0);
    };
    // Registered before any caller waits; both success and rejection release
    // ownership. Timer-started failures are handled without swallowing the
    // rejection seen by a waiting Commit/checkout.
    flight.then(() => clear('completed'), () => clear('failed'));
  }
  return pendingToggleFlight;
}

async function flushLoop(options) {
  const startedAt = performance.now();
  jsPerfLog(`flushLoop START (pendingToggles.size=${pendingToggles.size})`, 0);
  try {
    // Drains for as long as new toggles keep showing up — e.g. a click
    // arriving while the previous batch's backend call was still in flight.
    // Whoever is awaiting pendingToggleFlight is guaranteed every toggle
    // queued before or during this loop has actually reached the backend by
    // the time it resolves, not just whatever happened to be queued the
    // moment the loop started.
    while (pendingToggles.size) { await flushOneBatch(options); }
  } finally {
    // Ownership is released by ensureFlushRunning's settlement handlers.
    jsPerfLog(`flushLoop END (${(performance.now() - startedAt).toFixed(0)}ms)`, 0);
  }
}

async function flushOneBatch(options) {
  const batch = pendingToggles; pendingToggles = new Map();
  const repositoryPath = pendingToggleRepo; pendingToggleRepo = null;
  const toStage = [...batch].filter(([, checked]) => checked).map(([path]) => path);
  const toUnstage = [...batch].filter(([, checked]) => !checked).map(([path]) => path);
  const stillSameRepo = () => state.repository?.path === repositoryPath;
  const folder = state.currentPath;
  const generation = ++pendingToggleGeneration;
  jsPerfLog(`flushOneBatch START (stage=${toStage.length}, unstage=${toUnstage.length}, generation=${generation})`, 0);
  const batchStarted = performance.now();
  let stageResult = null;
  const run = runStagingOperation(async () => {
    if (toStage.length) stageResult = await invoke('stage_files', { path: repositoryPath, files: toStage });
    if (toUnstage.length) await invoke('unstage_files', { path: repositoryPath, files: toUnstage });
  });
  try {
    await run;
    if (activeStagingOperation === run) activeStagingOperation = null;
    if (stillSameRepo()) {
      // A bulk refresh may have repainted status while these later checkbox
      // edits waited in the queue. Apply the completed batch, but never replace
      // an even newer click still waiting for the next batch.
      for (const [path, checked] of batch) {
        if (pendingToggles.has(path)) continue;
        const change = state.changes.find(item => item.path === path);
        if (change) change.staged = checked;
      }
      renderChanges();
    }
    jsPerfLog(`flushOneBatch backend calls done (generation=${generation}, ${(performance.now() - batchStarted).toFixed(0)}ms)`, 0);
    // A parent repository can stage only a submodule's commit pointer. If
    // the submodule merely has uncommitted files inside it and HEAD has not
    // moved, stage_files deliberately returns it as skipped. Do not leave
    // the optimistic checkbox checked: that was the source of a misleading
    // "Nothing to commit" after the user appeared to stage the row.
    const skippedSubmodules = stageResult?.skipped_dirty_submodules || [];
    if (skippedSubmodules.length && stillSameRepo()) {
      skippedSubmodules.forEach(path => {
        const change = state.changes.find(item => item.path === path);
        if (change) change.staged = false;
      });
      renderChanges();
      // This refresh is mandatory even when Commit requested skipReload:
      // Commit reads state.changes immediately after this flush, so it must
      // see Git's authoritative index rather than the optimistic click.
      await requestRepositoryStatusRefresh(repositoryPath, {
        folder,
        repaintFolder: !options.skipReload,
        reason: 'skipped-dirty-submodule',
        isValid: stillSameRepo,
      });
      const names = skippedSubmodules.map(path => path.split('/').pop()).join(', ');
      const message = `${skippedSubmodules.length === 1 ? 'This submodule' : 'These submodules'} (${names}) ${skippedSubmodules.length === 1 ? 'has' : 'have'} uncommitted files inside, but no new submodule commit to record in the parent project. Open ${skippedSubmodules.length === 1 ? 'it' : 'them'}, stage and commit the internal files there first; then stage the resulting submodule version here.`;
      status(message, 'error'); showOperationToast(message, 'error');
      jsPerfLog(`flushOneBatch skipped dirty submodules: ${skippedSubmodules.join(', ')}`, 0);
    }
    // A newer batch already started (and will do its own reload) while this
    // one's backend calls were in flight — its reload covers this too.
    if (generation !== pendingToggleGeneration) { jsPerfLog(`flushOneBatch generation mismatch, skipping reload (was ${generation}, now ${pendingToggleGeneration})`, 0); return; }
    // Stage/unstage only ever changes status — never branches, history,
    // stashes, or anything a submodule-gitlink reconciliation pass would
    // catch, so a full loadRepository (which redoes all of that) was
    // unnecessary work paid on every single checkbox click. Commit calls
    // flushPendingTogglesNow({ skipReload: true }) right before doing its
    // own commit-then-reload, so a checkbox ticked just before Commit was
    // clicked doesn't trigger two reloads back to back.
    if (stillSameRepo() && !options.skipReload && !skippedSubmodules.length) {
      refreshStatusAndFolderInBackground(repositoryPath, folder, `checkbox generation=${generation}`);
      jsPerfLog(`flushOneBatch scheduled background refresh (generation=${generation})`, 0);
    }
  } catch (error) {
    if (activeStagingOperation === run) activeStagingOperation = null;
    jsPerfLog(`flushOneBatch ERROR (generation=${generation}) category=${diagnosticErrorCategory(error)}`, 0);
    // A partial failure inside this batch (the stage call succeeded but the
    // following unstage call then failed, say) means we genuinely don't know
    // which half actually landed on disk — blindly flipping every optimistic
    // bit in the batch back could just as easily show the wrong state as
    // leave it right. An authoritative status refresh replaces every guess
    // with whatever git actually has, instead — refreshStatusAndFolder
    // specifically, NOT loadRepository: loadRepository itself calls
    // flushPendingTogglesNow first, and pendingToggleFlight is still set to
    // *this exact flushLoop's own promise* at this point (only cleared once
    // the whole loop drains, in its settlement handler) — calling something
    // that awaits it here would deadlock this recovery on itself until the
    // safety-net timeout. Status is all a stage/unstage failure could ever
    // have left uncertain anyway, same as the success path just above.
    if (stillSameRepo()) { try { await refreshStatusAndFolder(repositoryPath, state.currentPath); } catch { /* handleError below still reports the original failure */ } }
    const message = handleError(error);
    showOperationToast(`Stage/Unstage failed: ${message}`, 'error');
    throw error; // a waiting Commit/checkout must not continue after failure
  }
}

// Call this before anything that must not race a still-pending stage/unstage
// batch — Commit, Stage all, Unstage all, switching branch, or opening a
// different repository. Cancels the debounce timer and waits for the flush
// loop (starting one first if a toggle is queued but no loop is running yet)
// to fully drain, so e.g. Commit never runs against an index that's missing
// a checkbox click from a moment ago just because 300ms hadn't elapsed yet.
//
// `context` only affects the message on the safety-net timeout below — it
// never changes normal behavior, and normal behavior (a flush that finishes
// in well under a second) is the only thing that runs in practice.
async function flushPendingTogglesNow(options = {}, context = 'the previous Stage/Unstage operation') {
  if (pendingToggleTimeout) { clearTimeout(pendingToggleTimeout); pendingToggleTimeout = null; }
  if (!pendingToggles.size && !pendingToggleFlight && !activeStagingOperation) {
    jsPerfLog('flushPendingTogglesNow END (nothing pending)', 0);
    return;
  }
  const startedAt = performance.now();
  jsPerfLog(`flushPendingTogglesNow START (queued=${pendingToggles.size}, hasFlight=${!!pendingToggleFlight}, backend_active=${!!activeStagingOperation}, skipReload=${!!options.skipReload})`, 0);
  const flight = (async () => {
    while (pendingToggles.size || pendingToggleFlight || activeStagingOperation) {
      const toggles = pendingToggles.size ? ensureFlushRunning(options) : pendingToggleFlight;
      await Promise.all([toggles, activeStagingOperation]);
    }
  })();
  let timedOut = false;
  let timeoutHandle;
  const timeoutPromise = new Promise(resolve => { timeoutHandle = setTimeout(() => { timedOut = true; resolve(); }, STAGE_FLUSH_TIMEOUT_MS); });
  try { await Promise.race([flight, timeoutPromise]); }
  catch (error) {
    jsPerfLog(`flushPendingTogglesNow ERROR category=${diagnosticErrorCategory(error)} queued=${pendingToggles.size} hasFlight=${!!pendingToggleFlight} backend_active=${!!activeStagingOperation}`, performance.now() - startedAt);
    throw error;
  }
  finally { clearTimeout(timeoutHandle); }
  jsPerfLog(`flushPendingTogglesNow END (${timedOut ? 'TIMEOUT' : 'done'}, queued=${pendingToggles.size}, hasFlight=${!!pendingToggleFlight}, backend_active=${!!activeStagingOperation})`, performance.now() - startedAt);
  if (timedOut) {
    // pendingToggleFlight is deliberately left exactly as it is — it still
    // points at the real, still-running flight, and nothing here knows its
    // outcome yet, so nothing here is "demonstrably stale" and safe to
    // clear. Only this caller is told to stop waiting and refuse to proceed.
    throw new Error(`Cannot continue: ${context} has not finished yet. Please wait a moment and try again.`);
  }
}

async function switchBranch(branch, button = null) {
  const context = activeRepositoryContext();
  if (!invoke || !context.path) return;
  const finishButton = beginButtonOperation(button, 'Switching…');
  try {
    // Must land before the checkout itself, not just before the reload after
    // it — a checkout racing a still-pending stage/unstage call is exactly
    // the kind of thing this exists to prevent. Inside this try (not before
    // it, as before): the safety-net timeout must surface as a visible
    // error, not an unhandled rejection that silently leaves the branch
    // switch never attempted.
    await flushPendingTogglesNow({}, 'the Stage operation');
    status(`Switching to ${branch}…`, 'busy');
    if (context.isSubmodule) {
      // Never the plain switch_branch here: a submodule's own checkout is
      // only half the operation — switch_submodule_version is what also
      // records the new commit in the parent's index right after,
      // otherwise the submodule would immediately show as "modified"
      // against a pointer the parent never actually asked for. Reusing
      // openSubmoduleGraph for the refresh keeps this on the exact same,
      // already-correct path that opening the Branch Map itself uses —
      // never a hand-rolled partial state update that could drift from it.
      await invoke('switch_submodule_version', { repositoryPath: context.parentPath, relativePath: context.relativePath, revision: branch, versionKind: 'branch', name: branch });
      await openSubmoduleGraph({ relative_path: context.relativePath, name: context.name });
    } else {
      await invoke('switch_branch', { path: context.path, branch });
      await loadRepository(context.path, { keepPath: true });
    }
  }
  catch (error) { handleError(error); }
  finally { finishButton(); }
}

async function switchRemoteTrackingBranch(remoteBranch, button = null) {
  const context = activeRepositoryContext();
  if (!invoke || !context.path) return;
  const generation = repoOpenGeneration;
  const sameRepository = () => repoOpenGeneration === generation && activeRepositoryContext().path === context.path;
  const localName = remoteBranchShortName(remoteBranch);
  const finishButton = beginButtonOperation(button, 'Switching…');
  let forcedAttempt = false;
  try {
    await flushPendingTogglesNow({}, 'the Stage operation');
    if (!sameRepository()) return;
    status(`Creating/switching local branch ${localName} tracking ${remoteBranch}…`, 'busy');
    if (context.isSubmodule) {
      await invoke('switch_submodule_version', {
        repositoryPath: context.parentPath,
        relativePath: context.relativePath,
        revision: remoteBranch,
        versionKind: 'remote',
        name: remoteBranch,
      });
      await openSubmoduleGraph({ relative_path: context.relativePath, name: context.name });
    } else {
      let result;
      try {
        result = await invoke('checkout_remote_tracking_branch', { repositoryPath: context.path, remoteBranch });
      } catch (error) {
        if (!error?.discard_confirmation || !sameRepository()) throw error;
        const replacedModules = error.discard_confirmation.replaced_submodule_worktrees || [];
        const moduleWarning = replacedModules.length
          ? `\n\n${replacedModules.length} submodule folder(s) may be removed or replaced, including local edits:\n${replacedModules.slice(0, 4).join('\n')}${replacedModules.length > 4 ? '\n…' : ''}` : '';
        const confirmed = await customConfirm(
          `Switching to ${localName} in ${context.name} can overwrite local work. The local branch will track ${remoteBranch}.\n\n• Discard staged and unstaged changes in this repository.\n• Overwrite or remove untracked or ignored files/folders blocking checkout.${moduleWarning}\n\nOther untracked files and existing local commits are kept. Submodules are not recursively updated.\n\nNo backup is created. Discarded local work cannot be recovered from the app.`,
          { title: 'Discard local changes & switch', danger: true, okLabel: 'Discard & switch' }
        );
        if (!confirmed) { status('Switch cancelled. No forced checkout was performed.'); return; }
        if (!sameRepository()) { status('Repository changed. Reopen the branch action; nothing was discarded.', 'error'); return; }
        forcedAttempt = true;
        status(`Discarding local changes and switching to ${localName}…`, 'busy');
        result = await invoke('checkout_remote_tracking_branch', { repositoryPath: context.path, remoteBranch, discardConfirmation: error.discard_confirmation });
      }
      if (!sameRepository()) return;
      await loadRepository(context.path, { keepPath: true });
      const verb = result?.created ? 'Created and switched to' : 'Switched to';
      showOperationToast(`${verb} ${result?.branch || localName} tracking ${result?.upstream || remoteBranch}.`, 'success');
    }
  }
  catch (error) {
    if ((forcedAttempt || error?.refresh_required) && sameRepository()) {
      try { await loadRepository(context.path, { keepPath: true }); } catch (_) { /* keep the original checkout error */ }
    }
    handleError(error?.message || error);
  }
  finally { finishButton(); }
}

$('#openRepo').addEventListener('click', (event) => { event.stopPropagation(); toggleRepoPickerMenu(); });
$('#repoMenuOpen').addEventListener('click', () => { closeRepoPickerMenu(); openRepository(); });
$('#repoMenuClone').addEventListener('click', () => { closeRepoPickerMenu(); openCloneDialog(); });
$('#repoMenuCreate').addEventListener('click', () => { closeRepoPickerMenu(); createRepositoryFromPicker(); });
document.addEventListener('click', (event) => { if (!event.target.closest('#openRepo') && !event.target.closest('#repoPickerMenu')) closeRepoPickerMenu(); });
$('#emptyOpen').addEventListener('click', openRepository);
$('#cloneRepo').addEventListener('click', openCloneDialog); $('#chooseCloneParent').addEventListener('click', () => chooseCloneParent().catch(error => status(String(error), 'error'))); refs.confirmClone.addEventListener('click', confirmClone);
refs.cloneUrl.addEventListener('input', () => { if (!refs.cloneName.dataset.edited) { const inferred = refs.cloneUrl.value.trim().split(/[\\/]/).pop()?.replace(/\.git$/, '') || ''; refs.cloneName.value = inferred; } validateCloneForm(); }); refs.cloneParent.addEventListener('input', validateCloneForm); refs.cloneName.addEventListener('input', () => { refs.cloneName.dataset.edited = refs.cloneName.value ? '1' : ''; validateCloneForm(); });
$('#addSubmodule').addEventListener('click', openAddSubmoduleDialog); refs.confirmAddSubmodule.addEventListener('click', confirmAddSubmodule);
refs.browseSubmoduleRepository.addEventListener('click', openSubmoduleBrowser);
const moduleInspector = createModuleInspector($('#moduleInspect'), {
  readDetails: args => invoke ? invoke('github_module_tip_details', args) : Promise.reject('Open the desktop app to load commit details.'),
  download: (ref, button) => exportGithubModuleRevisionFromBrowser(ref, button, ref.revision),
  readHistory: args => invoke ? invoke('github_module_history', args) : Promise.reject('Open the desktop app to load Git history.'),
  useRevision: ref => { submoduleBrowserState.selectedRef = ref; applySubmoduleBrowserSelection(); },
  compare: pair => openGithubModuleCompareFromBrowser(null, pair).catch(handleError),
});
refs.inspectSubmoduleBrowser.addEventListener('click', () => {
  const model = submoduleBrowserState, repo = model.selectedRepository, repositoryPath = state.repository?.path;
  if (!repo || !repositoryPath) return;
  moduleInspector.open({
    repo, repositoryPath,
    valid: () => refs.submoduleBrowserDialog.open && state.repository?.path === repositoryPath
      && submoduleBrowserState === model && model.selectedRepository === repo,
    versions: () => model.allRefs,
    ready: () => model.refsComplete,
    loading: () => !!finishSubmoduleRefRequest,
  });
});
refs.submoduleBrowserDialog.addEventListener('module-refs-settled', moduleInspector.refreshRefs);
refs.submoduleBrowserDialog.addEventListener('close', () => { if (!refs.submoduleBrowserDialog.open) moduleInspector.close(); });
$('#closeSubmoduleBrowser').addEventListener('click', () => refs.submoduleBrowserDialog.close());
$('#cancelSubmoduleBrowser').addEventListener('click', () => refs.submoduleBrowserDialog.close());
refs.runSubmoduleRepoSearch.addEventListener('click', () => searchSubmoduleRepositories());
refs.connectSubmoduleBrowser.addEventListener('click', () => searchSubmoduleRepositories(true));
refs.submoduleRepoSearch.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); searchSubmoduleRepositories(); } });
refs.runSubmoduleRefSearch.addEventListener('click', () => searchSubmoduleRefs());
$('#refreshSubmoduleRefs').addEventListener('click', () => searchSubmoduleRefs('', { forceRemote: true }));
refs.submoduleRefSearch.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); searchSubmoduleRefs(); } });
refs.submoduleRefSearch.addEventListener('input', () => filterLoadedSubmoduleRefs());
refs.applySubmoduleBrowser.addEventListener('click', applySubmoduleBrowserSelection);
refs.compareSubmoduleBrowser?.addEventListener('click', () => openGithubModuleCompareFromBrowser().catch(error => handleError(error)));
refs.submoduleUrl.addEventListener('input', () => { resetSubmoduleBrowseSelection(); if (!refs.submoduleName.dataset.edited) refs.submoduleName.value = suggestedRepositoryName(refs.submoduleUrl.value); validateSubmoduleForm(); });
refs.submoduleName.addEventListener('input', () => { refs.submoduleName.dataset.edited = refs.submoduleName.value ? '1' : ''; validateSubmoduleForm(); });
$('#refresh').addEventListener('click', event => refreshRepository(event.currentTarget));
// Opening the drawer with everything already selected (staged) is what most
// people expect from "here's what changed, commit it" — having to manually
// tick every file first before Commit even becomes clickable read as "commit
// doesn't work". This only stages what's genuinely unstaged in scope (real
// `git add`, so the checkbox state stays truthful); anything you uncheck
// afterward gets unstaged again, same as before.
async function stageAllInScope(scope) {
  if (!invoke || !state.repository) return;
  const repositoryPath = state.repository.path;
  const folder = state.currentPath;
  const button = $('#stageAllButton'); const label = button.textContent;
  let run = null;
  try {
    // A pending per-checkbox toggle must land first — otherwise it could
    // overlap with, or race, stage_all's own backend call. Before the button
    // is even disabled, and inside this try: if the flush can't finish (the
    // safety-net timeout), the button must never end up stuck disabled with
    // no explanation — the catch below reports it and the finally restores it.
    await flushPendingTogglesNow({}, 'the previous Stage operation');
    button.disabled = true; button.textContent = 'Staging…';
    // stage_all reads the real, current disk state itself (see its own doc
    // comment) instead of trusting state.changes, which can already be stale
    // by the time this button is pressed — files added or removed from
    // outside the app since the last load wouldn't be in it at all.
    run = runStagingOperation(async () => {
      try {
        const result = await invoke('stage_all', { repositoryPath, scope });
        if (result.staged_paths.length && state.repository?.path === repositoryPath) {
          const refreshStarted = performance.now();
          await refreshStatusAndFolder(repositoryPath, folder);
          jsPerfLog('stageAllInScope refreshStatusAndFolder', performance.now() - refreshStarted);
        }
        return result;
      }
      finally { button.textContent = label; }
    });
    // The backend tells apart what genuinely landed in the index
    // (staged_paths) from a submodule that was only dirty *inside* it, with
    // no real gitlink change to record (skipped_dirty_submodules) — a
    // parent-level Stage All can never stage a submodule's own uncommitted
    // content, only a new commit pointer, so this is never silently folded
    // into "success" the way a plain count used to.
    const result = await run;
    jsPerfLog(`stageAllInScope result (staged=${result.staged_paths.length}, skipped_dirty_submodules=${result.skipped_dirty_submodules.length})`, 0);
    if (!result.staged_paths.length && !result.skipped_dirty_submodules.length) return;
    let appliedMsg = null;
    if (!result.staged_paths.length && result.skipped_dirty_submodules.length) {
      const names = result.skipped_dirty_submodules.map(p => p.split('/').pop()).join(', ');
      appliedMsg = `${result.skipped_dirty_submodules.length} submodule${result.skipped_dirty_submodules.length === 1 ? '' : 's'} (${names}) contain${result.skipped_dirty_submodules.length === 1 ? 's' : ''} internal changes. Nothing was staged in the parent project. Open each submodule and use Stage/Commit submodule.`;
      status(appliedMsg, 'error'); showOperationToast(appliedMsg, 'error');
      jsPerfLog(`stageAllInScope UI message: ${appliedMsg}`, 0);
      return;
    }
    if (result.skipped_dirty_submodules.length) {
      const names = result.skipped_dirty_submodules.map(p => p.split('/').pop()).join(', ');
      appliedMsg = `Staged ${result.staged_paths.length} item${result.staged_paths.length === 1 ? '' : 's'}. ${result.skipped_dirty_submodules.length} submodule${result.skipped_dirty_submodules.length === 1 ? '' : 's'} (${names}) still ${result.skipped_dirty_submodules.length === 1 ? 'has' : 'have'} internal changes only — open ${result.skipped_dirty_submodules.length === 1 ? 'it' : 'them'} and use Stage/Commit submodule.`;
      status(appliedMsg); showOperationToast(appliedMsg);
    }
    if (appliedMsg) jsPerfLog(`stageAllInScope UI message: ${appliedMsg}`, 0);
  } catch (error) { handleError(error); }
  finally { if (activeStagingOperation === run) activeStagingOperation = null; button.disabled = false; renderChanges(); }
}

async function unstageAllInScope(scope) {
  if (!invoke || !state.repository) return;
  const repositoryPath = state.repository.path;
  const folder = state.currentPath;
  const button = $('#unstageAllButton'); const label = button.textContent;
  let run = null;
  try {
    // See stageAllInScope's identical comment: inside this try, before the
    // button is disabled, so the safety-net timeout can never leave it stuck.
    await flushPendingTogglesNow({}, 'the previous Stage operation');
    const files = state.changes.filter(change => change.staged && (!scope || change.path === scope || change.path.startsWith(`${scope}/`))).map(change => change.path);
    if (!files.length) return;
    button.disabled = true; button.textContent = `Unstaging ${files.length} file${files.length === 1 ? '' : 's'}…`;
    run = runStagingOperation(async () => {
      try {
        await invoke('unstage_files', { path: repositoryPath, files });
        if (state.repository?.path === repositoryPath) await refreshStatusAndFolder(repositoryPath, folder);
      } finally { button.textContent = label; }
    });
    await run;
  }
  catch (error) { handleError(error); }
  finally { if (activeStagingOperation === run) activeStagingOperation = null; button.disabled = false; renderChanges(); }
}
// Pre-fills the commit message box with whatever is in the "default commit
// message" field up top — e.g. a Polarion ID you're committing several
// pieces of work against — every time the Working tree drawer is opened.
// Only fills it in when the box is empty, so it never clobbers a message
// you're already partway through typing in a still-open drawer.
let lastAppliedDefaultCommitMessage = '';
function applyDefaultCommitMessage() {
  if (!refs.commitMessage.value.trim() && refs.defaultCommitMessage.value.trim()) {
    lastAppliedDefaultCommitMessage = refs.defaultCommitMessage.value.trim();
    refs.commitMessage.value = lastAppliedDefaultCommitMessage;
  }
}
function syncOpenDrawerDefaultCommitMessage() {
  if (!refs.changesDrawer.classList.contains('open')) return;
  const next = refs.defaultCommitMessage.value.trim();
  const current = refs.commitMessage.value.trim();
  // If the drawer is already open, keep it in sync only while it is still
  // using the old default (or is empty). A manually typed drawer message is
  // deliberately left alone.
  if (!current || current === lastAppliedDefaultCommitMessage) {
    lastAppliedDefaultCommitMessage = next;
    refs.commitMessage.value = next;
    updateCommitMessageControls();
  }
}

// Remembers every default commit message you've typed in, most recent
// first, capped at 10 — persisted in this browser profile so it survives a
// restart. Shown as a native dropdown under the field (no extra UI needed).
const COMMIT_MESSAGE_HISTORY_KEY = 'git-integrity-default-commit-message-history';
function loadCommitMessageHistory() { try { const list = JSON.parse(localStorage.getItem(COMMIT_MESSAGE_HISTORY_KEY) || '[]'); return Array.isArray(list) ? list.slice(0, 10) : []; } catch { return []; } }
state.commitMessageHistory = loadCommitMessageHistory();
function renderCommitMessageHistory() { $('#defaultCommitMessageHistory').innerHTML = state.commitMessageHistory.map(msg => `<option value="${esc(msg)}"></option>`).join(''); }
function recordDefaultCommitMessage() {
  const trimmed = refs.defaultCommitMessage.value.trim(); if (!trimmed) return;
  state.commitMessageHistory = [trimmed, ...state.commitMessageHistory.filter(item => item !== trimmed)].slice(0, 10);
  try { localStorage.setItem(COMMIT_MESSAGE_HISTORY_KEY, JSON.stringify(state.commitMessageHistory)); } catch { /* private-browsing or storage disabled — history just won't persist */ }
  renderCommitMessageHistory();
}
renderCommitMessageHistory();

function submoduleCommitReferenceContext(entry = null) {
  if (entry?.kind === 'submodule' && state.repository) return { repositoryPath: state.repository.path, moduleName: entry.name, commitKey: entry.relative_path };
  const origin = state.repositoryOrigin;
  if (origin?.repositoryPath === state.repository?.path && origin.parentPath) return { repositoryPath: origin.parentPath, moduleName: origin.submoduleName || submoduleNameFromPath(origin.submodulePath), commitKey: state.repository.path };
  return null; // Parent-project/global commit messages never receive these IDs.
}
function scopeCommitReferenceContext(scope) {
  const boundary = submoduleBoundaryFor(scope.path);
  // commit_path redirects only paths INSIDE a gitlink. Its root commits the
  // version pointer in the parent; never attach the inner module's IDs there.
  if (boundary && scope.path.startsWith(boundary + '/')) return { repositoryPath: state.repository.path, moduleName: submoduleNameFromPath(boundary), commitKey: scope.path };
  return submoduleCommitReferenceContext();
}
function syncDrawerPolarionReferences() {
  const host = $('#commitPolarionRefs');
  if (!host) return;
  if (!drawerPolarionReferences) drawerPolarionReferences = createPolarionCommitReferences({ host, editor: refs.commitMessage, invoke, log: text => jsPerfLog(text, 0), onChange: () => updateCommitMessageControls() });
  drawerPolarionReferences.setContext(submoduleCommitReferenceContext());
}
const polarionTaskPicker = createPolarionTaskPicker({ invoke, session: polarionConnection, log: text => jsPerfLog(text, 0), onDocumentChange() {
  // Re-opt in against the updated local source instead of committing IDs
  // previously checked in an already-open Working Tree drawer. No Git scan.
  drawerPolarionReferences?.reset();
  scopePolarionReferences?.reset();
  if (refs.changesDrawer.classList.contains('open')) updateCommitMessageControls();
}, addMessage(message) {
  refs.defaultCommitMessage.value = message;
  refs.defaultCommitMessage.dispatchEvent(new Event('input', { bubbles: true }));
  recordDefaultCommitMessage();
  showOperationToast('Polarion task added to saved commit messages. No commit was created.');
} });
document.querySelectorAll('[data-polarion-search]').forEach(button => button.addEventListener('click', () => {
  const mode = button.dataset.polarionSearch;
  const context = activeRepositoryContext();
  const path = mode === 'drawer' ? (state.changesScope === 'folder' ? state.currentPath : '')
    : mode === 'scope' ? selectedScope().path
    : context.isSubmodule ? '' : (state.selectedEntry?.relative_path || state.currentPath);
  const references = mode === 'context' && context.isSubmodule
    ? { repositoryPath: context.parentPath, moduleName: context.name, commitKey: context.relativePath }
    : mode === 'scope' ? scopeCommitReferenceContext(selectedScope()) : submoduleCommitReferenceContext(state.selectedEntry?.kind === 'submodule' ? state.selectedEntry : null)
      || (mode === 'context' ? scopeCommitReferenceContext({ path }) : null);
  polarionTaskPicker.open(mode === 'context' ? context.path : state.repository?.path, path, references);
}));

// Opening the drawer no longer auto-stages everything in it — it used to
// (every open silently staged every unstaged change in scope), which meant
// unstaging a file you didn't want in the commit was pointless the moment
// you closed and reopened the drawer, or ran any action that reopens it: it
// came right back. Staging is now only ever something you ask for, via the
// checkboxes or the explicit "Stage all" button below.
// The app can't watch the filesystem itself, so a file copied in from
// outside only ever showed up after a full manual Refresh or some unrelated
// action's own reload. This re-checks status — nothing else, no branches/
// commits/submodule sync — at the one moment it matters most: opening the
// drawer that's specifically about "what changed". Fires after the drawer
// is already shown with whatever data was already there (never blocks
// opening it), and fails silently — this is a best-effort background
// top-up, not a user-initiated action worth its own error toast.
const refreshChangesLightweightGuard = createRequestGuard();

const STATUS_REFRESH_CHANGES = 0;
const STATUS_REFRESH_FOLDER = 1;

function repositoryStatusRefreshScope({ folder = '', repaintFolder = false, reason = 'status', isValid = null } = {}) {
  return {
    generation: repoOpenGeneration,
    rank: repaintFolder ? STATUS_REFRESH_FOLDER : STATUS_REFRESH_CHANGES,
    folder,
    repaintFolder,
    reasons: [reason],
    // A mandatory refresh has its own valid vote. An obsolete optional
    // request must not veto it when the coordinator merges their scopes.
    validators: [typeof isValid === 'function' ? isValid : () => true],
  };
}

function mergeRepositoryStatusRefreshScopes(left, right) {
  if (!left) return right;
  if (!right) return left;
  // Requests from different opens/reloads must never share validation or
  // repaint targets, even when the user returns to the same repository path.
  if (left.generation !== right.generation) return left.generation > right.generation ? left : right;
  const rightOwnsFolder = right.repaintFolder; // '' is the repository root.
  return {
    generation: right.generation,
    rank: Math.max(left.rank, right.rank),
    folder: rightOwnsFolder ? right.folder : left.folder,
    repaintFolder: left.repaintFolder || right.repaintFolder,
    reasons: [...new Set([...(left.reasons || []), ...(right.reasons || [])])],
    validators: [...(left.validators || []), ...(right.validators || [])],
  };
}

function describeRepositoryStatusRefreshScope(scope) {
  return `${scope?.rank === STATUS_REFRESH_FOLDER ? 'status+folder' : 'status'}:${(scope?.reasons || []).join('+') || 'unspecified'}`;
}

// Coalesce only the lightweight `refresh_status` family. Full repository
// reloads, fast-open completion, fetch/push and submodule inspection retain
// their existing, specialized generation and invalidation semantics.
const repositoryStatusRefreshCoordinator = window.GitDrillDownRefresh.createRefreshCoordinator({
  execute: repositoryPath => invoke('refresh_status', { repositoryPath }),
  mergeScope: mergeRepositoryStatusRefreshScopes,
  describeScope: describeRepositoryStatusRefreshScope,
  log: (event, details) => jsPerfLog(`statusRefresh ${event} (scope=${details.scope || details.pendingScope || details.to || 'n/a'})`, 0),
  apply: async (repositoryPath, changes, scope) => {
    if (state.repository?.path !== repositoryPath || scope.generation !== repoOpenGeneration) {
      jsPerfLog('statusRefresh result ignored (repository/open generation changed)', 0);
      return false;
    }
    const validators = scope.validators || [];
    if (validators.length && !validators.some(isValid => {
      try { return isValid(); } catch { return false; }
    })) {
      jsPerfLog('statusRefresh result ignored (request generation superseded)', 0);
      return false;
    }
    state.changes = changes;
    state.statusReady = true;
    updateChangeBadge();
    if (refs.changesDrawer.classList.contains('open')) renderChanges();
    if (scope.repaintFolder && state.view === 'explorer' && state.currentPath === scope.folder) {
      await openDirectory(state.currentPath, { force: true, explorerOnly: true });
    }
    ipcDiagnostics?.applied(changes);
    return true;
  },
});

function requestRepositoryStatusRefresh(repositoryPath, options = {}) {
  return repositoryStatusRefreshCoordinator.request(repositoryPath, repositoryStatusRefreshScope(options));
}

async function refreshChangesLightweight() {
  // Opening the drawer during verification must not queue a second full scan
  // or make a failed initial check look successful.
  if (!invoke || !state.repository || !state.statusReady || state.statusWatch?.pending()) return;
  const repositoryPath = state.repository.path;
  const stillCurrent = refreshChangesLightweightGuard();
  try {
    await requestRepositoryStatusRefresh(repositoryPath, { reason: 'changes-drawer', isValid: stillCurrent });
  } catch { /* best-effort — a manual Refresh remains the explicit fallback */ }
}

let postStageRefreshSeq = 0;

async function refreshStatusAndFolderInBackground(repositoryPath, folder, reason = 'stage') {
  if (!invoke) return;
  const seq = ++postStageRefreshSeq;
  const startedAt = performance.now();
  jsPerfLog(`postStageRefresh START (${reason}, ${folder || '/'})`, 0);
  try {
    await requestRepositoryStatusRefresh(repositoryPath, {
      folder,
      repaintFolder: true,
      reason,
      isValid: () => seq === postStageRefreshSeq && state.repository?.path === repositoryPath,
    });
    jsPerfLog(`postStageRefresh END (${reason}, completed)`, performance.now() - startedAt);
  } catch (error) {
    jsPerfLog(`postStageRefresh ERROR (${reason}) category=${diagnosticErrorCategory(error)}`, performance.now() - startedAt);
  }
}

// What an ordinary Stage/Unstage/single-file-restore actually needs to
// reflect afterward: current status and the folder on screen — never
// branches, commit history, stashes, or a submodule-gitlink reconciliation
// pass, none of which a plain staging change can affect. Replaces a full
// loadRepository() in exactly those flows; anything that genuinely can
// touch history/refs (a commit, a branch switch, a fetch) keeps using
// loadRepository as before. openDirectory's own force (not invalidateGit)
// reuses the status this refresh_status call just computed instead of
// paying for a second backend scan right behind it — same reasoning as
// every other post-mutation repaint in this file.
async function refreshStatusAndFolder(repositoryPath, folder) {
  await requestRepositoryStatusRefresh(repositoryPath, { folder, repaintFolder: true, reason: 'mutation' });
}

$('#showChanges').addEventListener('click', () => { state.changesScope = 'global'; applyDefaultCommitMessage(); renderChanges(); refs.changesDrawer.classList.add('open'); refreshChangesLightweight(); });
$('#showFolderChanges').addEventListener('click', () => { state.changesScope = 'folder'; applyDefaultCommitMessage(); renderChanges(); refs.changesDrawer.classList.add('open'); refreshChangesLightweight(); });
$('#stageAllButton').addEventListener('click', () => stageAllInScope(state.changesScope === 'folder' ? state.currentPath : ''));
$('#unstageAllButton').addEventListener('click', () => unstageAllInScope(state.changesScope === 'folder' ? state.currentPath : ''));
refs.defaultCommitMessage.addEventListener('input', () => {
  const match = refs.defaultCommitMessage.value.match(/P:([A-Za-z0-9][A-Za-z0-9_]*-\d+)/);
  if (match) { const workitemId = match[1]; const project = workitemId.split('-')[0]; refs.defaultCommitPolarionLink.href = `https://polarion.vitesco.io/polarion/#/project/${project}/workitem?id=${workitemId}`; refs.defaultCommitPolarionLink.hidden = false; }
  else { refs.defaultCommitPolarionLink.hidden = true; }
  syncOpenDrawerDefaultCommitMessage();
});
refs.defaultCommitMessage.addEventListener('change', recordDefaultCommitMessage);
$('#showPublish').addEventListener('click', () => openPublish().catch(error => status(String(error), 'error')));
$('#stashWork').addEventListener('click', stashWork);
$('#popStash').addEventListener('click', popStash);
// Stash refresh is bound by StashesView.
function closeWorkingTree() {
  const restoreFocus = refs.changesDrawer.contains(document.activeElement);
  refs.changesDrawer.classList.remove('open');
  // Closing is purely visual: keep the draft and staged/unstaged state.
  if (restoreFocus) $('#showChanges').focus({ preventScroll: true });
}
$('#closeChanges').addEventListener('click', closeWorkingTree);
function cyclicSearchMatchId(ids, currentId, direction = 1) {
  if (!ids.length) return null;
  const current = ids.indexOf(currentId);
  if (current < 0) return direction < 0 ? ids.at(-1) : ids[0];
  return ids[(current + direction + ids.length) % ids.length];
}
function goToGraphSearchMatch(direction = 1) {
  const query = refs.search.value.trim();
  if (state.view !== 'graph' || !query) return;
  clearTimeout(searchTimeout);
  // Enter can arrive before the debounced search paints, or after a page
  // of history changed. Otherwise navigate the matches already on screen.
  const graph = activeGraphData();
  if (lastGraphRenderContext?.query !== query.toLowerCase() ||
      lastGraphRenderContext.repositoryPath !== graph.path || lastGraphRenderContext.sourceCommits !== graph.commits) {
    renderGraph({ searchOnly: true });
  }
  const rows = [...refs.graph.querySelectorAll('.commit-row.is-search-match[data-id]')];
  const ids = rows.map(row => row.dataset.id);
  const nextId = cyclicSearchMatchId(ids, state.graphSearchCurrentId, direction);
  if (!nextId) { status(`No loaded commit matches “${query}”`); return; }
  state.graphSearchCurrentId = nextId;
  refs.graph.querySelector('.is-search-current')?.classList.remove('is-search-current');
  const target = rows.find(row => row.dataset.id === nextId);
  target?.classList.add('is-search-current');
  target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  selectCommit(nextId);
  status(`Search result ${ids.indexOf(nextId) + 1} of ${ids.length} · Enter for next, Shift+Enter for previous`);
}
let searchTimeout; refs.search.addEventListener('input', () => {
  clearTimeout(searchTimeout);
  const nextQuery = refs.search.value.trim();
  if (nextQuery !== state.graphSearchQuery) { state.graphSearchQuery = nextQuery; state.graphSearchCurrentId = null; }
  if (!nextQuery) state.graphOnlySearchMatches = false;
  searchTimeout = setTimeout(() => { if (state.view === 'explorer') renderExplorer(); else if (state.view === 'commander' && state.compareMode === 'local-drive') localDriveWorkspace?.setFilter(refs.search.value); else if (state.view === 'commander') renderCommander(); else if (state.view === 'graph') renderGraph({ searchOnly: true }); }, 200);
});
refs.search.addEventListener('keydown', event => {
  if (event.key === 'Enter' && state.view === 'graph') { event.preventDefault(); goToGraphSearchMatch(event.shiftKey ? -1 : 1); }
});
refs.commitMessage.addEventListener('input', updateCommitMessageControls);
async function returnToProjectNavigator() {
  rememberComparisonSession();
  closeSubmoduleGraph();
  if (state.view !== 'explorer') resetFooterForContextChange();
  const selectedPath = state.selectedEntry?.relative_path;
  state.view = 'explorer'; state.selectedCommit = null; refs.search.value = ''; render();
  if (state.localDriveGitRefreshPending && invoke && state.repository) {
    state.localDriveGitRefreshPending = false;
    try {
      status('Refreshing Git after Local Drive changes…', 'busy');
      directoryCache.clear();
      await requestRepositoryStatusRefresh(state.repository.path, {
        folder: state.currentPath,
        repaintFolder: true,
        reason: 'local-drive',
      });
      status('Git status refreshed');
    } catch (error) { handleError(error); }
  }
  if (selectedPath) selectEntry(selectedPath); else clearDetails('Select a file or folder');
}
$('#navExplorer').addEventListener('click', returnToProjectNavigator);
function syncLocalDriveToCommanderPath() {
  if (state.repository && state.view === 'commander' && state.compareMode === 'local-drive') {
    localDriveWorkspace?.openRepositoryLocation(comparisonRepository().path, state.commanderPath || '');
  }
}
const folderHistoryComparison = ComparisonNavigation.createHistory({
  root: $('#folderHistoryControls'), invoke,
  onContextMenu: showFloatingMenu,
  onChange: () => { if (state.view === 'commander' && state.compareMode === 'history') openCommanderDirectory(state.commanderPath); },
});
const folderHistoryPicker = ComparisonNavigation.createHistory({
  root: $('#folderHistoryDialog'), invoke,
  onCompare: selection => compareSelectedFolderHistory(selection).catch(handleError),
});
function closeFolderComparisonHistory() {
  state.folderHistoryPicker = null;
  folderHistoryPicker.deactivate();
  $('#folderHistoryDialog').close();
}
async function compareSelectedFolderHistory({ context, path, left, right }) {
  const picker = state.folderHistoryPicker;
  if (!picker || !$('#folderHistoryDialog').open || picker.context !== context || !left || !right || left === right) return;
  if (state.repository?.path !== context.owner || state.repository.current_branch !== picker.branch || state.repository.head_oid !== picker.headOid) {
    status('Repository or branch changed. Reopen the history before comparing.', 'error');
    closeFolderComparisonHistory(); return;
  }
  closeFolderComparisonHistory();
  // Keep the existing comparison workflow and its exact folder/submodule scope.
  // No comparison request has been made while browsing this dialog.
  if (picker.isFile) await openFileHistoryCompare(context.repositoryPath, path, left, right);
  else await openRepositoryRevisionCompare(left, right, path, '', context);
}
$('#folderHistoryDialog').querySelectorAll('[data-history-close]').forEach(button => button.addEventListener('click', closeFolderComparisonHistory));
$('#folderHistoryDialog').addEventListener('cancel', closeFolderComparisonHistory);
$('#folderHistoryDialog').addEventListener('close', () => {
  if (!$('#folderHistoryDialog').open) { state.folderHistoryPicker = null; folderHistoryPicker.deactivate(); }
});
async function openFolderComparisonHistory(entry) {
  if (!state.repository || !['folder', 'file', 'deleted'].includes(entry?.kind)) return;
  const isFile = entry.kind !== 'folder';
  const submodulePath = submoduleBoundaryFor(entry.relative_path) || '';
  const path = submodulePath ? innerPathForSubmodule(submodulePath, entry.relative_path) : entry.relative_path;
  const context = ComparisonNavigation.origin(state.repository, path, submodulePath);
  if (!submodulePath) context.branches = state.branches || [];
  state.folderHistoryPicker = { context, isFile, branch: state.repository.current_branch, headOid: state.repository.head_oid };
  $('#folderHistoryDialogTitle').textContent = isFile ? 'File history' : 'Folder history';
  $('#folderHistoryDialog').querySelector('[data-history-search]').setAttribute('aria-label', isFile ? 'Filter file history' : 'Filter folder history');
  $('#folderHistoryDialogPath').textContent = `${context.name} / ${path || '(root)'}`;
  $('#folderHistoryDialogPath').title = $('#folderHistoryDialogPath').textContent;
  $('#folderHistoryDialogScope').textContent = `Commits touching this ${isFile ? 'file path' : 'folder'} in ${submodulePath ? 'the submodule’s current checkout' : state.repository.current_branch || 'the current detached checkout'}, including merged history.${isFile ? ' Earlier file names are not followed.' : ''}`;
  folderHistoryPicker.activate(context, path, isFile ? 'file' : 'folder');
  if (!$('#folderHistoryDialog').open) $('#folderHistoryDialog').showModal();
}

async function switchComparisonMode(mode, { fromExplorer = false } = {}) {
  rememberComparisonSession();
  const followExplorer = mode === 'local-drive' && fromExplorer;
  if (!state.repository || (!followExplorer && mode === state.compareMode && !state.commanderComparisonError)) return;
  if (!followExplorer && state.compareMode === 'submodule' && state.submoduleCompare?.externalOwner) {
    status('This comparison uses a remote-only repository. Open a local repository to use the other comparison modes.', 'error'); return;
  }
  // Returning to Compare restores its saved session. An explicit Folder Compare
  // click instead follows the Explorer selection, even when this tab is active.
  if (followExplorer) {
    const selected = state.selectedEntry;
    const path = selected?.kind === 'file' ? parentPathOf(selected.relative_path)
      : ['folder', 'submodule'].includes(selected?.kind) ? selected.relative_path : state.currentPath || '';
    const submodulePath = selected?.kind === 'submodule' ? selected.relative_path : submoduleBoundaryFor(path) || '';
    const innerPath = submodulePath ? innerPathForSubmodule(submodulePath, path) : path;
    setCompareOrigin(innerPath, submodulePath);
    state.commanderPath = innerPath; state.commanderFocus = '';
  } else if (!state.comparisonContext || state.comparisonContext.owner !== state.repository.path) setCompareOrigin(state.commanderPath || '');
  const context = state.comparisonContext;
  const session = state.comparisonSession = (state.comparisonSession || 0) + 1;
  state.compareMode = mode; state.compareFlatMode = false;
  state.commanderRows = []; state.commanderExportSnapshot = null; state.commanderComparisonResult = null;
  state.commanderComparisonError = ''; state.commanderComparisonLoading = null;
  refs.search.value = '';
  if (mode === 'local-drive') { syncLocalDriveToCommanderPath(); localDriveWorkspace?.setFilter?.(''); render(); return; }
  if (mode === 'submodule') {
    state.subCompareFlatMode = false;
    if (context.submodulePath) return openSubmoduleCompareFromEntry(submoduleEntryForPath(context.submodulePath), { innerPath: state.commanderPath });
    state.submoduleCompare = null;
    render(); return;
  }
  // Make the Branch tab deterministic on entry; the explicit selector allows
  // workspace/remote comparisons without a hidden mode inherited from history.
  if (mode === 'git') state.gitCompareMode = 'refs';
  state.commanderComparisonLoading = {};
  render();
  try {
    await ensureComparisonContext(context);
    if (state.comparisonContext !== context || state.comparisonSession !== session || state.compareMode !== mode || state.view !== 'commander') return;
    if (!state.remoteRef || !comparisonBranches().some(b => b.remote && b.name === state.remoteRef)) {
      state.remoteRef = comparisonBranches().find(b => b.current)?.upstream || comparisonBranches().find(b => b.remote)?.name || '';
    }
    if (mode === 'history') folderHistoryComparison.activate(context, state.commanderPath);
    await openCommanderDirectory(state.commanderPath);
  } catch (error) {
    if (state.comparisonContext !== context || state.comparisonSession !== session) return;
    state.commanderComparisonLoading = null; state.commanderComparisonError = String(error); render();
  }
}
$('#navCommander').addEventListener('click', () => {
  if (state.view === 'commander') return;
  if (resumeComparisonSession(state.submoduleGraph?.repository?.path || '')) return;
  const submoduleContext = currentSubmoduleCompareContext();
  closeSubmoduleGraph();
  if (state.view !== 'commander') resetFooterForContextChange();
  const selected = state.selectedEntry;
  const nextCommanderPath = selected?.kind === 'file' ? parentPathOf(selected.relative_path) : selected?.kind === 'folder' ? selected.relative_path : state.currentPath;
  setCompareOrigin(submoduleContext ? submoduleContext.innerPath : nextCommanderPath, submoduleContext?.entry.relative_path || '');
  state.comparisonSession = (state.comparisonSession || 0) + 1;
  state.commanderFocus = selected?.kind === 'file' ? (submoduleContext ? innerPathForSubmodule(submoduleContext.entry.relative_path, selected.relative_path) : selected.relative_path) : '';
  state.commanderRows = [];
  refs.search.value = '';
  if (submoduleContext) {
    state.compareMode = 'submodule';
    return openSubmoduleCompareFromEntry(submoduleContext.entry, { innerPath: submoduleContext.innerPath });
  }
  state.compareMode = 'local-drive';
  state.commanderPath = nextCommanderPath;
  state.view = 'commander';
  syncLocalDriveToCommanderPath();
  render();
});
refs.compareModeGit.addEventListener('click', () => switchComparisonMode('git'));
refs.compareModeDrive.addEventListener('click', () => switchComparisonMode('local-drive', { fromExplorer: true }));
refs.compareModeSubmodule.addEventListener('click', () => switchComparisonMode('submodule'));
$('#compareModeHistory').addEventListener('click', () => switchComparisonMode('history'));
$('#branchCompareKindSelect').addEventListener('change', () => {
  state.gitCompareMode = $('#branchCompareKindSelect').value;
  openCommanderDirectory(state.commanderPath);
});
$('#navGraph').addEventListener('click', () => { rememberComparisonSession(); closeSubmoduleGraph(); if (state.view !== 'graph') resetFooterForContextChange(); state.commits = state.allCommits.length ? state.allCommits : state.commits; state.historyScope = ''; state.historyKind = ''; state.selectedEntry = null; state.selectedCommit = null; state.view = 'graph'; refs.search.value = ''; clearDetails('Select a commit'); render(); });
$('#navRemotes').addEventListener('click', () => { closeSubmoduleGraph(); loadRemotes(); });
refs.leaveSubmoduleGraph.addEventListener('click', leaveSubmoduleGraph);
// Covers window/pane resizes (a narrower details panel, dragging the app
// window, DevTools opening) the same way the stash-toggle case above covers
// content-driven height changes — anything that could leave the SVG
// overlay's lines/dots pointing at stale row positions gets the same
// debounced redraw, never a full graph rebuild just to fix alignment.
if (typeof ResizeObserver !== 'undefined') { new ResizeObserver(() => scheduleGraphOverlayRedraw()).observe(refs.graph); }
(() => {
  const mainLayout = document.querySelector('.main-layout'); const toggle = $('#toggleDetailsPanel');
  const collapsed = localStorage.getItem('detailsPanelCollapsed') === '1';
  if (collapsed) { mainLayout.classList.add('details-collapsed'); toggle.title = 'Expand panel'; }
  toggle.addEventListener('click', () => {
    const isCollapsed = mainLayout.classList.toggle('details-collapsed');
    localStorage.setItem('detailsPanelCollapsed', isCollapsed ? '1' : '0');
    toggle.title = isCollapsed ? 'Expand panel' : 'Collapse panel';
    toggle.setAttribute('data-tooltip', isCollapsed ? 'Expand details panel' : 'Collapse details panel');
  });
})();
(() => {
  const heading = $('#toggleBranchList'); const arrow = heading.querySelector('.branch-heading-arrow');
  const expanded = localStorage.getItem('branchListExpanded') === '1';
  if (expanded) { refs.branches.classList.remove('collapsed'); arrow.classList.add('expanded'); }
  heading.addEventListener('click', event => {
    if (event.target.closest('#newBranch')) return;
    const isExpanded = refs.branches.classList.toggle('collapsed') === false;
    localStorage.setItem('branchListExpanded', isExpanded ? '1' : '0');
    arrow.classList.toggle('expanded', isExpanded);
  });
})();
$('#saveFile').addEventListener('click', saveEditor);
$('#closeEditor').addEventListener('click', requestEditorClose); $('#cancelEditor').addEventListener('click', requestEditorClose);
refs.editorDialog.addEventListener('cancel', event => { event.preventDefault(); requestEditorClose(); });
refs.editorDialog.addEventListener('close', () => {
  // Native close events are queued: an old close must not invalidate a newly opened editor.
  if (!refs.editorDialog.open) { editorSession = null; state.editingConflict = null; state.editingPath = ''; }
});
refs.editorContent.addEventListener('input', () => { updateEditorSaveState(); updateEditorSearch(); updateEditorPosition(); });
['click', 'keyup', 'select'].forEach(type => refs.editorContent.addEventListener(type, updateEditorPosition));
$('#editorSearch').addEventListener('input', updateEditorSearch);
$('#editorMatchCase').addEventListener('change', updateEditorSearch);
$('#editorSearchPrevious').addEventListener('click', () => moveEditorSearch(-1));
$('#editorSearchNext').addEventListener('click', () => moveEditorSearch(1));
$('#editorSearch').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); moveEditorSearch(event.shiftKey ? -1 : 1); }
});
$('#editorWrap').addEventListener('change', () => {
  refs.editorContent.classList.toggle('editor-wrap', $('#editorWrap').checked);
  refs.editorContent.wrap = $('#editorWrap').checked ? 'soft' : 'off';
});
refs.editorDialog.addEventListener('keydown', event => {
  if (event.isComposing || !(event.ctrlKey || event.metaKey)) return;
  if (event.key.toLowerCase() === 'f') { event.preventDefault(); $('#editorSearch').focus(); $('#editorSearch').select(); }
  if (event.key.toLowerCase() === 's') { event.preventDefault(); saveEditor(event); }
});
$('#fetchCurrent').addEventListener('click', event => {
  if (state.submoduleGraph) {
    const graph = state.submoduleGraph;
    return fetchSubmodule({ kind: 'submodule', relative_path: graph.relativePath, name: graph.name }, event.currentTarget);
  }
  const first = state.remotes[0]?.name || state.branches.find(branch => branch.remote)?.name.split('/')[0];
  if (first) fetchRemote(first, event.currentTarget); else status('No remote is configured', 'error');
});
$('#fetchAll').addEventListener('click', event => fetchAllRemotes(event.currentTarget));
$('#fetchProject').addEventListener('click', event => fetchProjectAndSubmodules(event.currentTarget));
async function syncCurrent(action, button = null) {
  if (!invoke || !state.repository) return;
  const finishButton = beginButtonOperation(button, action === 'pull' ? 'Pulling…' : 'Pushing…');
  try {
    const beforeHead = action === 'pull' ? await currentHeadShaForMergePrompt() : '';
    status(`${action === 'pull' ? 'Pulling' : 'Pushing'} ${state.repository.current_branch}…`, 'busy');
    await invoke('sync_repository', { repositoryPath: state.repository.path, action });
    await loadRepository(state.repository.path, { keepPath: true });
    status(`${action === 'pull' ? 'Pull' : 'Push'} complete`);
    if (action === 'pull') await maybeOfferSubmoduleUpdateAfterMerge({ isSubmodule: false }, beforeHead, 'Pull');
  }
  catch (error) {
    const message = handleError(error);
    if (action === 'pull' && String(error).toLowerCase().includes('requires a merge')) {
      showOperationToast(`${message}\nUse "Merge branch…" (⑂) instead — it can resolve conflicts here.`, 'error');
    } else { showOperationToast(message, 'error'); }
  }
  finally { finishButton(); }
}
$('#pullCurrent').addEventListener('click', event => syncCurrent('pull', event.currentTarget)); $('#pushCurrent').addEventListener('click', () => openPublish().catch(error => status(String(error), 'error')));
refs.publishBranch.addEventListener('change', refreshPublish); refs.publishRemote.addEventListener('change', refreshPublish);
for (const input of [refs.publishSafeMode, refs.publishFastMode]) input.addEventListener('change', () => { updatePublishModeUi(); refreshPublishRisks(); });
$('#confirmPublish').addEventListener('click', confirmPublish);
document.querySelectorAll('[name="publishCommitMode"]').forEach(input => input.addEventListener('change', () => {
  if (input.checked && input.value !== 'all') { state.publishUpto = null; renderPublishCommits(); }
  updatePublishSummary();
  refreshPublishRisks();
}));
$('#publishCombinedMessage').addEventListener('input', updatePublishSummary);
[['#compareRestoreRemote','remote'],['#compareRestoreHead','head'],['#compareStage','stage'],['#compareUnstage','unstage']].forEach(([selector, action]) => $(selector)?.addEventListener('click', event => { event.preventDefault(); updateRecoveryHelp(action); applyFileRecovery(action).catch(error => handleError(error)); }));
[refs.localCompare, refs.remoteCompare].forEach((pane, index, panes) => pane.addEventListener('scroll', () => syncCompareVerticalScroll(pane, panes[1 - index]), { passive: true }));
refs.previousCompareDifference?.addEventListener('click', () => goToCompareDifference(-1));
refs.nextCompareDifference?.addEventListener('click', () => goToCompareDifference(1));
refs.previousCompareSearch?.addEventListener('click', () => goToCompareSearch(-1));
refs.nextCompareSearch?.addEventListener('click', () => goToCompareSearch(1));
refs.compareSearch?.addEventListener('input', updateCompareSearchResults);
refs.compareSearch?.addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); goToCompareSearch(event.shiftKey ? -1 : 1); }
  else if (event.key === 'Escape' && refs.compareSearch.value) {
    event.preventDefault(); refs.compareSearch.value = ''; updateCompareSearchResults();
  }
});
document.addEventListener('click', event => { const link = event.target.closest('.polarion-link'); if (!link) return; event.preventDefault(); if (invoke) invoke('open_external_url', { url: link.href }).catch(error => status(String(error), 'error')); else window.open(link.href, '_blank', 'noopener'); });
document.addEventListener('click', event => {
  const link = event.target.closest('.submodule-repository-link'); if (!link) return; event.preventDefault();
  const path = link.dataset.submodulePath;
  const entry = state.selectedEntry?.relative_path === path ? state.selectedEntry : state.entries.find(item => item.relative_path === path);
  if (entry) return openEntryOnServer(entry, true);
  if (!invoke) window.open(link.href, '_blank', 'noopener');
});
document.addEventListener('click', event => {
  const link = event.target.closest('.commit-server-link'); if (!link || !state.repository) return; event.preventDefault();
  const commitId = link.dataset.commitId;
  const subPath = link.dataset.submodulePath;
  // The backend always resolves against the *parent* repository plus an
  // optional submodule path — so a submodule commit link goes to the
  // submodule's own remote (a sibling of the parent for a relative
  // .gitmodules URL), not <parent-url>/commit/<sha>. subPath comes from the
  // Explorer submodule detail panel; state.submoduleGraph covers the graph
  // view while a submodule's own history is on screen; otherwise it's the
  // parent's own commit.
  let repositoryPath, submodulePath = null;
  if (subPath) { repositoryPath = state.repository.path; submodulePath = subPath; }
  else if (state.submoduleGraph) { repositoryPath = state.submoduleGraph.parentRepositoryPath || state.repository.path; submodulePath = state.submoduleGraph.relativePath || null; }
  else { repositoryPath = state.repository.path; }
  if (!invoke) return status(`Preview: open commit ${commitId.slice(0, 8)} on server`);
  invoke('open_commit_on_server', { repositoryPath, commitId, submodulePath }).catch(error => handleError(error));
});
refs.goUp.addEventListener('click', () => { const commander = state.view === 'commander'; const parts = (commander ? state.commanderPath : state.currentPath).split('/').filter(Boolean); parts.pop(); if (!commander) return openDirectory(parts.join('/')); return state.compareMode === 'submodule' ? openSubmoduleCompareDirectory(parts.join('/')) : openCommanderDirectory(parts.join('/')); });
refs.reloadFolder.addEventListener('click', () => {
  if (state.view === 'commander' && state.compareMode === 'local-drive') return localDriveWorkspace?.reload();
  if (state.view === 'commander' && state.compareMode === 'submodule') return openSubmoduleCompareDirectory(state.commanderPath, {refreshRefs:true});
  if (state.view === 'commander') return openCommanderDirectory(state.commanderPath, {refreshRefs:true});
  return openDirectory(state.currentPath, { force: true, invalidateGit: true });
});
refs.runCurrentUtrud.addEventListener('click', () => {
  if (state.view !== 'explorer' || !state.repository) return;
  const name = state.currentPath ? state.currentPath.split('/').filter(Boolean).at(-1) : state.repository.name;
  runUtrud({ kind: 'folder', name, relative_path: state.currentPath });
});
function handleWorkspaceEscape(event) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
  // Native dialogs handle Escape themselves. Close just the top nonmodal layer.
  const menu = document.querySelector('.floating-action-menu');
  if (menu) menu.remove();
  else if (!$('#repoPickerMenu').hidden) $('#repoPickerMenu').hidden = true;
  else if (!refs.submoduleMenu.hidden) closeSubmoduleMenu();
  else if (refs.changesDrawer.classList.contains('open')) closeWorkingTree();
  else if (state.view === 'commander') returnToProjectNavigator();
  else return;
  event.preventDefault();
  event.stopImmediatePropagation();
}
document.addEventListener('keydown', handleWorkspaceEscape);
refs.remoteRef.addEventListener('change', () => { state.remoteRef = refs.remoteRef.value; if (state.compareMode === 'git' && state.gitCompareMode !== 'refs') openCommanderDirectory(state.commanderPath); });
[refs.branchCompareLeftRef, refs.branchCompareRightRef].forEach((input, index) => {
  input?.addEventListener('input', () => { comparisonDraft()[index ? 'right' : 'left'] = input.value; input.setCustomValidity(''); syncComparisonRevisionTools(); });
  input?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); applyGitComparisonInputs(); } });
});
refs.branchCompareSwap?.addEventListener('click', () => {
  const draft = comparisonDraft(); [draft.left, draft.right] = [draft.right, draft.left];
  refs.branchCompareLeftRef.value = draft.left; refs.branchCompareRightRef.value = draft.right;
  applyGitComparisonInputs();
});
refs.branchCompareRefresh?.addEventListener('click', applyGitComparisonInputs);
for (const prefix of ['branchCompare','subCompare']) for (const side of ['Left','Right']) {
  $(`#${prefix}Copy${side}`)?.addEventListener('click', event => {
    const button = event.currentTarget;
    if (!button.disabled && button.dataset.revision) copyText(button.dataset.revision, 'Full compared commit SHA copied.');
  });
}
function setComparisonListMode(submodule, enabled) {
  const key = submodule ? 'subCompareFlatMode' : 'compareFlatMode';
  if (state[key] === enabled) return;
  state[key] = enabled;
  if (submodule) { if (state.submoduleCompare) state.submoduleCompare.rows = []; }
  else state.commanderRows = [];
  renderCommander();
  return submodule ? openSubmoduleCompareDirectory(state.commanderPath) : openCommanderDirectory(state.commanderPath);
}
refs.gitCompareFlatToggle?.addEventListener('click', () => setComparisonListMode(false, true));
$('#gitCompareTree').addEventListener('click', () => setComparisonListMode(false, false));
refs.gitCompareFlatFilter?.addEventListener('change', () => { state.compareFlatFilter = refs.gitCompareFlatFilter.value || 'all'; renderCommander(); });
function applySubmoduleCompareRevisionInputs() {
  if (!state.submoduleCompare) return false;
  state.submoduleCompare.leftRef = refs.subCompareLeftRef.value.trim();
  state.submoduleCompare.rightRef = refs.subCompareRightRef.value.trim();
  return !!state.submoduleCompare.leftRef && !!state.submoduleCompare.rightRef;
}
function resolveSubmoduleCompareInput(value) {
  const query = normalizeRepositoryRelativePath(value);
  const candidates = submoduleCompareCandidates();
  if (!query) return { matches: candidates };
  const queryLower = query.toLowerCase();
  const exact = candidates.find(candidate => candidate.path.toLowerCase() === queryLower || candidate.name.toLowerCase() === queryLower);
  if (exact) return { candidate: exact };
  const matches = candidates.filter(candidate => candidate.path.toLowerCase().includes(queryLower) || candidate.name.toLowerCase().includes(queryLower));
  return matches.length === 1 ? { candidate: matches[0] } : { matches };
}
async function openSubmoduleCompareFromInput() {
  const result = resolveSubmoduleCompareInput(refs.subCompareSubmodule.value);
  if (result.candidate) return openSubmoduleCompareFromEntry(submoduleEntryForPath(result.candidate.path));
  const query = refs.subCompareSubmodule.value.trim();
  if (!query) return status('Type or choose a submodule first.', 'error');
  if (!result.matches.length) return status(`No submodule matched "${query}".`, 'error');
  return status(`${result.matches.length} submodules match "${query}". Keep typing or choose one from the dropdown.`, 'busy');
}
function submoduleRevisionOptionMatches(option, query) {
  if (!query) return true;
  const haystack = [option.value, option.label, option.kind, option.name, option.revision, option.subject, option.author, option.date]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}
function submoduleRevisionLooksSame(left = '', right = '') {
  const a = String(left || '').trim();
  const b = String(right || '').trim();
  if (!a || !b) return false;
  if (a === b) return true;
  return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
}
function optionMatchesSubmoduleRevisionRef(option = {}, ref = '') {
  if (!ref) return false;
  return [option.value, option.name, option.revision].some(value => submoduleRevisionLooksSame(value, ref) || String(value || '').trim() === String(ref || '').trim());
}
function renderSubmoduleRevisionPickerResults(results = null, note = '') {
  const picker = state.submoduleRevisionPicker;
  if (!picker) return;
  const query = refs.subRevisionSearch.value.trim().toLowerCase();
  const source = results || state.submoduleCompare?.revisionOptions || [];
  const otherRef = picker.side === 'left' ? state.submoduleCompare?.rightRef : state.submoduleCompare?.leftRef;
  const base = results ? source : source.filter(option => submoduleRevisionOptionMatches(option, query));
  const visible = base.filter(option => !optionMatchesSubmoduleRevisionRef(option, otherRef)).slice(0, 160);
  refs.subRevisionHelp.textContent = note || (results
    ? `${visible.length} result${visible.length === 1 ? '' : 's'} from explicit history search.`
    : otherRef
      ? 'Loaded suggestions are instant. The revision already selected on the other side is hidden here.'
      : 'Loaded suggestions are instant. Use “Search all history” only when you need older commits.');
  refs.subRevisionResults.innerHTML = visible.map((option, index) => {
    const kind = option.kind === 'parent-current' ? 'parent/current' : option.kind === 'remote' ? 'remote' : option.kind || 'revision';
    const title = option.name || option.value;
    const detail = [revisionDisplay(option.revision), option.subject, option.author, option.date].filter(Boolean).join(' · ');
    return `<button type="button" class="submodule-revision-result" data-revision-index="${index}">
      <span class="revision-kind">${esc(kind)}</span>
      <strong>${esc(title)}</strong>
      <small>${esc(detail || option.label || '')}</small>
      <code>${esc(option.value)}</code>
    </button>`;
  }).join('') || '<div class="version-loading">No matches. Try “Search all history” for older commits.</div>';
  refs.subRevisionResults.querySelectorAll('[data-revision-index]').forEach(button => button.addEventListener('click', () => {
    const option = visible[Number(button.dataset.revisionIndex)];
    if (option) selectSubmoduleRevisionOption(option);
  }));
}
function openSubmoduleRevisionPicker(side) {
  const compare = state.submoduleCompare;
  if (!compare?.submodulePath && !compare?.externalFullName) return status('Select a submodule first.', 'error');
  state.submoduleRevisionPicker = { side };
  refs.subRevisionDialogSide.textContent = side === 'left' ? 'LEFT REVISION' : 'RIGHT REVISION';
  refs.subRevisionDialogTitle.textContent = `${compare.name} · ${compare.submodulePath || compare.externalFullName}`;
  refs.subRevisionSearch.value = '';
  renderSubmoduleRevisionPickerResults();
  refs.subRevisionDialog.showModal();
  refs.subRevisionSearch.focus();
  refs.subRevisionSearch.select();
}
function selectSubmoduleRevisionOption(option) {
  const picker = state.submoduleRevisionPicker;
  if (!picker || !state.submoduleCompare) return;
  const input = picker.side === 'left' ? refs.subCompareLeftRef : refs.subCompareRightRef;
  input.value = option.value;
  if (picker.side === 'left') state.submoduleCompare.leftRef = option.value;
  else state.submoduleCompare.rightRef = option.value;
  refs.subRevisionDialog.close();
  state.submoduleRevisionPicker = null;
  if (applySubmoduleCompareRevisionInputs()) openSubmoduleCompareDirectory(state.commanderPath || '');
}
async function searchAllSubmoduleRevisions() {
  const compare = state.submoduleCompare;
  if ((!compare?.submodulePath && !compare?.externalFullName) || !invoke) return;
  const query = refs.subRevisionSearch.value.trim();
  if (query.length < 2) {
    refs.subRevisionHelp.textContent = 'Type at least 2 characters before searching all history.';
    return;
  }
  const original = refs.subRevisionSearchAll.textContent;
  refs.subRevisionSearchAll.disabled = true;
  refs.subRevisionSearchAll.textContent = 'Searching…';
  const external = Boolean(compare.externalOwner && compare.externalRepositoryName);
  refs.subRevisionResults.innerHTML = `<div class="version-loading"><i class="spinner"></i>${external ? 'Searching module branches, tags and exact SHA…' : 'Searching all reachable submodule history…'}</div>`;
  try {
    const versions = external
      ? await invoke('github_module_refs', { repositoryPath: state.repository.path, owner: compare.externalOwner, repositoryName: compare.externalRepositoryName, query, limit: 160 })
      : await invoke('search_submodule_revisions', { repositoryPath: state.repository.path, relativePath: compare.submodulePath, query, limit: 160 });
    const options = submoduleRevisionOptionsFromVersions(versions || []);
    renderSubmoduleRevisionPickerResults(options, `${external ? 'Searched loaded module refs' : 'Searched all reachable history'} for “${query}” · ${options.length} result${options.length === 1 ? '' : 's'}.`);
  } catch (error) {
    refs.subRevisionResults.innerHTML = `<div class="version-loading">${esc(String(error))}</div>`;
    handleError(error);
  } finally {
    refs.subRevisionSearchAll.disabled = false;
    refs.subRevisionSearchAll.textContent = original;
  }
}
refs.subCompareSubmodule.addEventListener('change', () => { openSubmoduleCompareFromInput().catch(error => handleError(error)); });
refs.subCompareSubmodule.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  openSubmoduleCompareFromInput().catch(error => handleError(error));
});
refs.subComparePickLeft.addEventListener('click', () => openSubmoduleRevisionPicker('left'));
refs.subComparePickRight.addEventListener('click', () => openSubmoduleRevisionPicker('right'));
$('#closeSubRevisionDialog').addEventListener('click', () => { refs.subRevisionDialog.close(); state.submoduleRevisionPicker = null; });
refs.subRevisionDialog.addEventListener('close', () => { state.submoduleRevisionPicker = null; });
refs.subRevisionSearch.addEventListener('input', () => renderSubmoduleRevisionPickerResults());
refs.subRevisionSearch.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  searchAllSubmoduleRevisions().catch(error => handleError(error));
});
refs.subRevisionSearchAll.addEventListener('click', () => searchAllSubmoduleRevisions().catch(error => handleError(error)));
refs.subCompareRefresh.addEventListener('click', () => {
  if (!applySubmoduleCompareRevisionInputs()) return status('Choose both submodule revisions first.', 'error');
  openSubmoduleCompareDirectory(state.commanderPath || '', {refreshRefs:true});
});
refs.subCompareDownload.addEventListener('click', () => exportSubmoduleCompareSnapshots().catch(error => handleError(error)));
refs.subCompareFlatToggle?.addEventListener('click', () => setComparisonListMode(true, true));
$('#subCompareTree').addEventListener('click', () => setComparisonListMode(true, false));
refs.subCompareFlatFilter?.addEventListener('change', () => { state.subCompareFlatFilter = refs.subCompareFlatFilter.value || 'all'; renderSubmoduleCompare(); });
refs.subCompareSwap.addEventListener('click', () => {
  if (!state.submoduleCompare) return;
  const left = refs.subCompareLeftRef.value.trim();
  const right = refs.subCompareRightRef.value.trim();
  state.submoduleCompare.leftRef = right;
  state.submoduleCompare.rightRef = left;
  refs.subCompareLeftRef.value = right;
  refs.subCompareRightRef.value = left;
  openSubmoduleCompareDirectory(state.commanderPath || '', {refreshRefs:true});
});
[refs.subCompareLeftRef, refs.subCompareRightRef].forEach(input => {
  input.addEventListener('input', () => { comparisonDraft(true)[input === refs.subCompareLeftRef ? 'left' : 'right'] = input.value; syncComparisonRevisionTools(true); });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (applySubmoduleCompareRevisionInputs()) openSubmoduleCompareDirectory(state.commanderPath || '', {refreshRefs:true});
  });
});
$('#closeSubmoduleMenu').addEventListener('click', closeSubmoduleMenu);
$('#compareSelectedVersions').addEventListener('click', compareSelectedSubmoduleVersions);
for (const dialog of [refs.compareDialog, $('#localDriveCompareDialog')]) bindComparisonWindow(dialog);
for (const panel of [refs.submoduleMenu, $('#moduleInspect')]) {
  const read = () => panel.getBoundingClientRect();
  const place = rect => {
    if (panel.tagName === 'DIALOG') { panel.style.margin = '0'; panel.style.right = 'auto'; panel.style.bottom = 'auto'; }
    return placeSubmoduleMenu(rect, panel);
  };
  bindPanelResize(panel.querySelector('.version-window-handle'), {
    canStart: event => !event.target.closest('button, input, select, a, [data-copy-text], .submodule-location'), read,
    resize: (rect, dx, dy) => place({ width: rect.width, height: rect.height, left: rect.left + dx, top: rect.top + dy }),
  });
  for (const handle of panel.querySelectorAll('.panel-resize-edge, .panel-resize-corner')) {
    bindPanelResize(handle, { read, resize(rect, dx, dy) {
      const widthOnly = handle.classList.contains('panel-resize-edge');
      const fitted = place({ left: rect.left, top: rect.top, width: rect.width + dx, height: rect.height + (widthOnly ? 0 : dy) });
      if (panel === refs.submoduleMenu) submoduleMenuSize = { width: fitted.width, height: fitted.height };
    }, reset() {
      if (panel === refs.submoduleMenu) submoduleMenuSize = { width: 1060, height: 760 };
      place({ width: 1060, height: 760, left: 16, top: 16 });
    } });
  }
}
function resizeWorkingTree(height) {
  const fitted = fitWorkingTreeHeight(height, innerHeight);
  refs.changesDrawer.style.height = `${fitted}px`;
  $('#workingTreeResize').setAttribute('aria-valuenow', String(Math.round(fitted)));
  $('#workingTreeResize').setAttribute('aria-valuemin', String(Math.min(220, innerHeight - 100)));
  $('#workingTreeResize').setAttribute('aria-valuemax', String(Math.max(1, innerHeight - 100)));
}
bindPanelResize($('#workingTreeResize'), {
  read: () => refs.changesDrawer.getBoundingClientRect(),
  resize: (rect, _dx, dy) => resizeWorkingTree(rect.height - dy),
  reset: () => resizeWorkingTree(280),
});
refs.commandHistoryMaximize.addEventListener('click', toggleCommandHistorySize);
$('#recoverIndexLock').addEventListener('click', recoverIndexLockFromConsole);
refs.commandHistoryDialog.addEventListener('close', () => { commandHistoryGeneration++; });
$('#copyCommandHistory').addEventListener('click', () => copyText(refs.commandHistoryList.innerText, 'Console output copied'));
bindPanelResize($('#commandHistoryResize'), {
  read: () => refs.commandHistoryDialog.getBoundingClientRect(),
  resize: resizeCommandHistoryDialog,
  reset: () => { commandHistoryBounds = null; commandHistoryMaximized = false; layoutCommandHistoryDialog(); },
  canStart: () => refs.commandHistoryDialog.open,
});
window.addEventListener('resize', () => {
  if (!refs.submoduleMenu.hidden) placeSubmoduleMenu(refs.submoduleMenu.getBoundingClientRect());
  const inspector = $('#moduleInspect');
  if (inspector.open && inspector.style.left) placeSubmoduleMenu(inspector.getBoundingClientRect(), inspector);
  if (refs.changesDrawer.classList.contains('open')) resizeWorkingTree(refs.changesDrawer.getBoundingClientRect().height);
  if (refs.commandHistoryDialog.open) layoutCommandHistoryDialog();
});
$('#refreshSubmoduleMenu').addEventListener('click', event => refreshSubmoduleMenu(event.currentTarget));
$('#fetchSubmoduleVersions').addEventListener('click', event => { if (submoduleMenuEntry) fetchSubmodule(submoduleMenuEntry, event.currentTarget); });
// Uses submoduleMenuEntry (the entry the popup was actually opened for), not
// state.selectedEntry — this panel isn't modal, so the selection elsewhere in
// the app can move on while it's still open; reusing that here would be
// exactly the "leaks into a previously selected submodule" mistake the
// submodule-branch-selector report warns against (submoduleOpenGraph, right
// below, already gets this right).
$('#submoduleMenuNewBranch').addEventListener('click', () => {
  if (!submoduleMenuEntry || submoduleMenuEntry.kind !== 'submodule') return;
  const entry = submoduleMenuEntry;
  // Keep the version selector behind the modal. Cancel must return to the
  // exact branch/tag/history context the user was inspecting, rather than
  // closing both the child action and its parent selector.
  if (versionFilter === 'tag') openCreateSubmoduleTagDialog(entry); else createSubmoduleBranch(entry);
});
refs.submoduleMenu.querySelectorAll('[data-version-filter]').forEach(button => button.addEventListener('click', () => {
  versionFilter = button.dataset.versionFilter; submoduleCrossSelected = null; refs.submoduleMenu.querySelectorAll('[data-version-filter]').forEach(item => item.classList.toggle('active', item === button)); renderSubmoduleVersions();
}));
refs.submoduleVersionSearch.addEventListener('input', renderSubmoduleVersions);
refs.submoduleOpenGraph.addEventListener('click', () => { if (submoduleMenuEntry) { closeSubmoduleMenu(); openSubmoduleGraph(submoduleMenuEntry); } });
document.addEventListener('click', event => {
  // A New branch/New tag/Push dialog is a child of the version selector in
  // the user's workflow even though <dialog> lives elsewhere in the DOM. Do
  // not mistake clicks in that modal (especially Cancel/X) for an outside
  // click on the parent selector — without this, clicking anything inside
  // the Push preview opened via this menu's own new Push button (including
  // just Cancel) would hide the versions menu underneath before the push
  // dialog itself even closes.
  const childActionOpen = refs.newBranchDialog.open || $('#newTagDialog').open || $('#submodulePublishDialog').open;
  if (!childActionOpen && !refs.submoduleMenu.hidden && !refs.submoduleMenu.contains(event.target) && !event.target.closest('[data-version-context]') && !event.target.closest('[data-entry]') && !event.target.closest('[data-detail-action="versions"],[data-detail-action="subinspectserver"]')) closeSubmoduleMenu();
});
refs.commitScope.addEventListener('click', openScopeCommit);
refs.showPathHistory.addEventListener('click', showSelectedHistory);
refs.scopeCommitMessage.addEventListener('input', () => { refs.confirmScopeCommit.disabled = !refs.scopeCommitMessage.value.trim() || Boolean(scopePolarionReferences && !scopePolarionReferences.canSubmit()); });
refs.commitScopeDialog.addEventListener('close', () => { scopePolarionReferences?.dispose(); scopePolarionReferences = null; });
refs.confirmScopeCommit.addEventListener('click', commitSelectedScope);
refs.folderRestoreModeHead.addEventListener('change', () => { refs.folderRestoreCommitPicker.hidden = true; invalidateFolderRestorePreview(); renderFolderRestorePreview(null); });
refs.folderRestoreModeCommit.addEventListener('change', () => { refs.folderRestoreCommitPicker.hidden = false; invalidateFolderRestorePreview(); renderFolderRestorePreview(null); loadFolderRestoreCommits(); });
refs.folderRestoreClean.addEventListener('change', () => { if (state.folderRestore) { invalidateFolderRestorePreview(); renderFolderRestorePreview(null); } });
refs.folderRestoreUnstage.addEventListener('change', () => updateFolderRestoreActionState());
refs.refreshFolderRestoreCommits.addEventListener('click', () => loadFolderRestoreCommits());
refs.loadOlderFolderRestoreCommits.addEventListener('click', () => loadFolderRestoreCommits(true));
refs.folderRestoreCommitList.addEventListener('click', event => {
  const download = event.target.closest('[data-restore-download]');
  if (download) {
    const model = state.folderRestore;
    if (model?.repositoryPath === state.repository?.path && model.commits.some(commit => commit.id === download.dataset.restoreDownload)) {
      downloadSnapshots(model.entry.name, [{ kind: 'revision', repository_path: model.targetRepositoryPath,
        revision: download.dataset.restoreDownload, relative_path: model.targetPath }], download);
    }
    return;
  }
  const start = event.target.closest('[data-restore-compare-start]');
  if (start) { setFolderRestoreCompareStart(start.dataset.restoreCompareStart); return; }
  const compare = event.target.closest('[data-restore-compare-with]');
  if (compare) { compareFolderRestoreWithStart(compare.dataset.restoreCompareWith).catch(error => handleError(error)); return; }
  const button = event.target.closest('[data-folder-restore-commit]');
  if (!button || !state.folderRestore) return;
  if (event.ctrlKey || event.metaKey) { toggleFolderRestoreCompareCommit(button.dataset.folderRestoreCommit); return; }
  state.folderRestore.selectedCommit = button.dataset.folderRestoreCommit;
  invalidateFolderRestorePreview();
  renderFolderRestoreCommits();
  renderFolderRestorePreview(null);
});
refs.folderRestoreCommitPicker.querySelector('[data-restore-compare-clear]').addEventListener('click', () => {
  if (state.folderRestore) { state.folderRestore.compareStart = null; state.folderRestore.compareEnd = null; renderFolderRestoreCommits(); }
});
refs.folderRestoreCommitPicker.querySelector('[data-restore-compare-selected]').addEventListener('click', () => {
  const end = state.folderRestore?.compareEnd?.id;
  if (end) compareFolderRestoreWithStart(end).catch(handleError);
});
refs.folderRestoreCommitList.addEventListener('keydown', event => {
  const button = event.target.closest('[data-folder-restore-commit]');
  if (!button || !(event.ctrlKey || event.metaKey) || !['Enter', ' '].includes(event.key)) return;
  event.preventDefault(); toggleFolderRestoreCompareCommit(button.dataset.folderRestoreCommit);
});
refs.previewFolderRestore.addEventListener('click', () => previewFolderRestore().catch(error => handleError(error)));
refs.confirmFolderRestore.addEventListener('click', () => confirmFolderRestore().catch(error => handleError(error)));
refs.folderRestoreDialog.addEventListener('cancel', () => { invalidateFolderRestorePreview(); state.folderRestore = null; });
refs.folderRestoreDialog.addEventListener('close', () => { if (!refs.folderRestoreDialog.open) { invalidateFolderRestorePreview(); state.folderRestore = null; } });
$('#initRepo').addEventListener('click', createRepositoryFromPicker);
$('#newBranch').addEventListener('click', async () => {
  if (!state.repository) return;
  // While a submodule's own Branch Map is actually open, this button is
  // unambiguous — there's no "which repository did you mean" the way
  // there is for a merely-*selected* submodule row in Explorer (handled
  // just below): the user is looking straight at the submodule's own
  // sidebar/graph, so the new branch goes there, not the parent.
  if (state.submoduleGraph) { return createSubmoduleBranch({ kind: 'submodule', relative_path: state.submoduleGraph.relativePath, name: state.submoduleGraph.name }); }
  // This button is easy to confuse with a per-submodule action when a
  // submodule happens to be selected — it always creates the branch (and
  // switches) on the MAIN project, never the submodule, so make that
  // unambiguous instead of silently doing the wrong-scope thing.
  if (state.selectedEntry?.kind === 'submodule') {
    const entry = state.selectedEntry;
    const onMain = await customConfirm(`"${entry.name}" (a submodule) is currently selected. This button creates the branch on the MAIN project — the whole project will switch to it. To create a branch inside the submodule instead, cancel this and use "＋ New branch…" in ${entry.name}'s own details panel.`, { title: 'Create branch — choose scope', okLabel: `Create on main project` });
    if (!onMain) return createSubmoduleBranch(entry);
  }
  openNewBranchDialog();
});

// Works for both the main project (submoduleEntry omitted) and a submodule
// (passed in) — same dialog either way, so branching inside a submodule
// gets exactly the same "where am I relative to origin/main" clarity the
// main project's "New branch" already has, instead of a bare text prompt.
async function openNewBranchDialog(submoduleEntry) {
  state.newBranchTarget = submoduleEntry || null;
  refs.newBranchName.value = ''; refs.newBranchStatus.textContent = ''; refs.confirmNewBranch.disabled = true;
  const targetLabel = submoduleEntry ? `${submoduleEntry.name} (submodule)` : (state.repository.current_branch || 'HEAD');
  refs.newBranchFrom.textContent = targetLabel;
  refs.newBranchOriginStatus.textContent = 'Checking origin/main…';
  refs.newBranchDialog.showModal();
  refs.newBranchName.focus();
  if (!invoke) { refs.newBranchOriginStatus.textContent = 'In sync with origin/main.'; return; }
  try {
    const context = await invoke('branch_creation_context', { repositoryPath: state.repository.path, targetPath: submoduleEntry?.relative_path || '' });
    refs.newBranchFrom.textContent = `${submoduleEntry ? `${submoduleEntry.name} — ` : ''}${context.current_branch} @ ${context.current_commit}`;
    if (!context.main_remote_branch) { refs.newBranchOriginStatus.textContent = 'No remote-tracking branch found — fetch first to compare.'; return; }
    if (context.ahead === 0 && context.behind === 0) { refs.newBranchOriginStatus.textContent = `✓ In sync with ${context.main_remote_branch} — the new branch will start from the latest.`; return; }
    const parts = [];
    if (context.ahead) parts.push(`${context.ahead} commit${context.ahead === 1 ? '' : 's'} ahead`);
    if (context.behind) parts.push(`${context.behind} commit${context.behind === 1 ? '' : 's'} behind`);
    refs.newBranchOriginStatus.textContent = `⚠ ${parts.join(', ')} of ${context.main_remote_branch} — the new branch starts from here, not from the latest ${context.main_remote_branch}.`;
  } catch (error) { refs.newBranchOriginStatus.textContent = String(error); }
}

refs.newBranchName.addEventListener('input', () => { refs.confirmNewBranch.disabled = !refs.newBranchName.value.trim(); });
refs.confirmNewBranch.addEventListener('click', async () => {
  const target = state.newBranchTarget;
  if (target) {
    const name = refs.newBranchName.value.trim(); if (!name) return;
    refs.confirmNewBranch.disabled = true; refs.confirmNewBranch.textContent = 'Creating…';
    try {
      await invoke('create_submodule_branch', { repositoryPath: state.repository.path, relativePath: target.relative_path, branch: name });
      refs.newBranchDialog.close();
      directoryCache.clear(); await loadRepository(state.repository.path, { keepPath: true }); await openDirectory(state.currentPath, { force: true });
      if (state.selectedEntry?.relative_path === target.relative_path) await selectEntry(target.relative_path);
      const msg = `${target.name}: branch "${name}" created and checked out.`;
      status(msg); showOperationToast(msg, 'success');
    } catch (error) { refs.newBranchStatus.textContent = String(error); refs.confirmNewBranch.disabled = false; }
    finally { refs.confirmNewBranch.textContent = 'Create branch'; }
    return;
  }
  const name = refs.newBranchName.value.trim(); if (!name) return;
  refs.confirmNewBranch.disabled = true; refs.confirmNewBranch.textContent = 'Creating…';
  try {
    await invoke('create_branch', { path: state.repository.path, branch: name });
    refs.newBranchDialog.close();
    await loadRepository(state.repository.path, { keepPath: true });
    status(`Branch "${name}" created`); showOperationToast(`Branch "${name}" created and checked out.`, 'success');
  } catch (error) { refs.newBranchStatus.textContent = String(error); refs.confirmNewBranch.disabled = false; }
  finally { refs.confirmNewBranch.textContent = 'Create branch'; }
});
refs.commitButton.addEventListener('click', async () => {
  if (commitWriteRunning) return;
  if (blockDetachedHeadWork('commit')) return;
  commitWriteRunning = true;
  const trace = ++diagnosticRequestSequence;
  const commitStartedAt = performance.now();
  let commitPhase = 'staging-barrier';
  jsPerfLog(`commit_ui: request=${trace} phase=${commitPhase} event=start at=${new Date().toISOString()}`, 0);
  // Without this, the button gave no sign anything was happening — for a
  // commit touching many files (real work happens on the backend: staging,
  // writing the tree, then a full status/history reload) that looked
  // indistinguishable from the app being frozen, and nothing stopped a
  // second click from firing a second commit while the first was still busy.
  // Disabled *before* the flush below too — a second click landing during
  // that flush (waiting on a checkbox toggle from a moment ago) must not be
  // able to fire a second, overlapping commit.
  refs.commitButton.disabled = true;
  refs.commitButton.textContent = (activeStagingOperation || pendingToggleFlight || pendingToggles.size) ? 'Waiting for staging…' : 'Committing…';
  status(refs.commitButton.textContent, 'busy');
  // Everything from here on is inside one try/finally — flushPendingTogglesNow
  // used to be called outside any try, so its safety-net timeout (or any
  // other rejection) would leave the button permanently disabled, showing
  // "Waiting for staging…" forever with no error and no way to click Commit
  // again, since the finally that resets it was never reached.
  try {
    // A checkbox ticked in the last 300ms may not have reached the backend
    // yet — committing now would silently leave it out, since the index on
    // disk wouldn't have caught up. state.changes is read *after* this so the
    // files list below reflects what will actually be in the index.
    // { skipReload: true } — this commit does its own reload right after
    // anyway, so a checkbox flush landing right here doesn't need to do one
    // of its own too; without this, ticking a box and immediately hitting
    // Commit did two full reloads back to back instead of one.
    await flushPendingTogglesNow({ skipReload: true }, 'the Stage operation');
    // A Stage all / Unstage all in flight (not the checkbox queue above, a
    // separate mechanism) still needs waiting for — its own reload isn't
    // skippable the same way (unlike a toggle flush, its caller doesn't know
    // in advance that a commit will follow), so this does mean two reloads in
    // that specific interleaving; correctness matters more than avoiding it.
    if (activeStagingOperation) { try { await activeStagingOperation; } catch { /* already reported by whichever button started it */ } }
    const folder = state.changesScope === 'folder' ? state.currentPath : '';
    const files = state.changes.filter(change => change.staged && (!folder || change.path === folder || change.path.startsWith(`${folder}/`))).map(change => change.path);
    jsPerfLog(`commit_ui: request=${trace} phase=index-ready files=${files.length} scope=${folder ? 'folder' : 'repository'}`, performance.now() - commitStartedAt);
    if (!files.length) {
      commitPhase = 'nothing-staged';
      const message = 'Nothing is staged. If the changed item is a submodule, open it and commit its internal files first; the parent project can record only the resulting submodule commit.';
      status(message, 'error'); showOperationToast(message, 'error');
      return;
    }
    refs.commitButton.textContent = `Committing ${files.length} file${files.length === 1 ? '' : 's'}…`;
    status(refs.commitButton.textContent, 'busy');
    // Global scope (no folder filter) means `files` is already exactly
    // everything staged — commit_staged skips rebuilding a scratch index for
    // that case (real work on a large repo/index) since the real on-disk
    // index already *is* the tree this commit needs. A folder-scoped commit
    // is a genuine subset, so it still goes through commit_files.
    commitPhase = 'write';
    jsPerfLog(`commit_ui: request=${trace} phase=write event=start`, performance.now() - commitStartedAt);
    const message = drawerPolarionReferences ? drawerPolarionReferences.message(refs.commitMessage.value) : refs.commitMessage.value;
    const repositoryPath = state.repository.path, generation = repoOpenGeneration;
    if (folder) await invoke('commit_files', { repositoryPath, files, message });
    else await invoke('commit_staged', { repositoryPath, message });
    commitPhase = 'refresh-after-successful-write';
    jsPerfLog(`commit_ui: request=${trace} phase=${commitPhase} event=start`, performance.now() - commitStartedAt);
    if (state.repository?.path !== repositoryPath || generation !== repoOpenGeneration) { commitPhase = 'completed-context-changed'; return; }
    refs.commitMessage.value = ''; drawerPolarionReferences?.reset(); refs.commitButton.textContent = 'Updating status…'; status(refs.commitButton.textContent, 'busy');
    if (!await refreshAfterCompletedAction(repositoryPath, 'Commit succeeded. Do not repeat the commit.', { reopenPath: folder })) { commitPhase = 'refresh-not-applied'; return; }
    const successMsg = `Committed ${files.length} file${files.length === 1 ? '' : 's'}${folder ? ` in "${folder}"` : ''}. Push when you're ready to send it to the server.`;
    status(successMsg); showOperationToast(successMsg, 'success');
    commitPhase = 'completed';
  }
  catch (error) {
    jsPerfLog(`commit_ui: request=${trace} phase=${commitPhase} event=error category=${diagnosticErrorCategory(error)}`, performance.now() - commitStartedAt);
    const message = handleError(error); showOperationToast(`Commit failed: ${message}`, 'error');
  }
  finally {
    commitWriteRunning = false;
    jsPerfLog(`commit_ui: request=${trace} phase=${commitPhase} event=end`, performance.now() - commitStartedAt);
    refs.commitButton.textContent = 'Commit changes'; renderChanges();
  }
});

// Actions and Terminal — app checks use the project (or the open submodule graph). A Terminal directory
// override belongs to the interactive prompt and must not retarget a project action.
function currentConsoleContext() {
  if (!state.repository) return { label: 'No repository open' };
  const entry = state.view === 'explorer' ? state.selectedEntry : null;
  const moduleGraph = state.view === 'graph' && !!state.submoduleGraph?.repository?.path;
  const target = consoleAvailableScopes().scopes.find(item => item.kind === (moduleGraph ? 'submodule' : 'root'));
  if (!target) return { label: 'No repository open' };
  const graph = moduleGraph ? activeGraphData() : {
    branches: state.branches, currentBranch: state.repository.current_branch, headDetached: state.repository.head_detached,
  };
  const branch = graph.headDetached ? 'Detached HEAD' : graph.currentBranch || 'HEAD';
  const label = `${moduleGraph ? 'Submodule' : 'Project'} · ${branch} · ${target.path}`;
  return { label, entry, graph, target, moduleGraph };
}

function defaultBranchStartBaseRef(graph) {
  const branchNames = (graph.branches || []).map(branch => branch.name);
  return ['origin/main', 'origin/master', 'main', 'master'].find(name => branchNames.includes(name));
}

async function findBranchStartCommit(target, baseRef) {
  // A branch name can contain shell syntax even when it came from a legitimate remote.
  if (!/^refs\/(heads|remotes)\/[\p{Letter}\p{Number}._/@+=-]+$/u.test(baseRef)) {
    return status('This branch name cannot be used safely in the Terminal shortcut.', 'error');
  }
  const generation = repoOpenGeneration;
  const current = () => generation === repoOpenGeneration && currentConsoleContext().target?.key === target.key;
  status(`Finding shared base against ${baseRef}…`, 'busy');
  const mergeBase = await runTerminalFromConsole(`git merge-base HEAD ${baseRef}`, { target });
  if (!current()) return;
  const sha = mergeBase?.stdout?.trim().split(/\s+/)[0];
  if (!mergeBase?.success || !/^[0-9a-f]{7,64}$/i.test(sha || '')) {
    status(`Could not find a shared base against ${baseRef}. Check your local tracking refs.`, 'error');
    return;
  }
  const details = await runTerminalFromConsole(`git show --no-patch --decorate --date=short --stat ${sha}`, { target });
  if (!current() || !details?.success) return;
  baseRef = baseRef.replace(/^refs\/(heads|remotes)\//, '');
  state.branchStartMarker = { repositoryPath: target.path, id: sha, baseRef };
  if (activeGraphData().path !== target.path) closeSubmoduleGraph();
  state.view = 'graph';
  refs.search.value = sha.slice(0, 8);
  render();
  const row = refs.graph.querySelector(`.commit-row[data-id="${CSS.escape(sha)}"]`);
  if (row) { row.scrollIntoView({ block: 'center' }); selectCommit(sha); }
  status(`Shared base found: ${sha.slice(0, 8)} against ${baseRef}. Not necessarily the original branch start. Commands are shown in Terminal.`);
}


function openSubmoduleHealth() {
  const repositoryPath = state.repository?.path, generation = repoOpenGeneration;
  if (!repositoryPath || !invoke) return status('Open a local repository first.', 'error');
  const current = () => generation === repoOpenGeneration && state.repository?.path === repositoryPath;
  return window.SubmoduleHealth.open({
    dialog: $('#submoduleHealth'), repositoryPath, invoke, current,
    refresh: async () => {
      if (!current()) return;
      directoryCache.clear();
      await refreshStatusAndFolder(repositoryPath, state.currentPath);
    },
  });
}

// The merge flow and the App actions review both obtain explicit confirmation first.
async function initAndUpdateSubmodulesFromActions() {
  if (!state.repository) return status('Open a repository first.', 'error');
  status('Initializing and updating submodules recursively… Large projects can take many minutes (up to 60 minutes).', 'busy');
  const target = { path: state.repository.path, label: 'Repository root', displayPath: state.repository.name || state.repository.path };
  const result = await runTerminalFromConsole('git submodule update --init --recursive', { target, skipDestructiveConfirm: true });
  if (result?.success && !result.refresh_failed) status('Git submodule update completed. Repository status refreshed; review any remaining local changes.');
  else if (result?.success) status('Git submodule update completed, but status could not be refreshed. Refresh the project before continuing.', 'error');
  else status('Submodule update did not complete. Some modules may already have changed; inspect the working tree and Terminal output before committing.', 'error');
  return result;
}

async function reviewProjectUpdate(target) {
  const generation = repoOpenGeneration;
  if (!await customConfirm(`Update submodules in ${target.path}?\n\nGit will initialize missing modules and may switch existing checkouts to their recorded revisions, including nested modules. Check local edits first. No force or clean option is used.\n\ngit submodule update --init --recursive`,
    { title: 'Update submodule checkouts?', okLabel: 'Update checkouts', danger: true })) return;
  if (generation !== repoOpenGeneration || state.repository?.path !== target.path) return;
  return initAndUpdateSubmodulesFromActions();
}

function contextKeyForActions(context) {
  const head = context.moduleGraph ? state.submoduleGraph?.repository : state.repository;
  return JSON.stringify([repoOpenGeneration, context.target?.key, context.entry?.relative_path,
    context.graph?.currentBranch, context.graph?.headDetached, head?.head_oid]);
}

let consoleCleanup;
function reviewBackupFiles(target) {
  consoleCleanup ??= LocalCleanup.create({
    invoke, confirm: customConfirm, notify: status,
    onMutation: async paths => {
      if (state.view === 'commander' && state.compareMode === 'local-drive') return refreshGitAfterLocalDriveMutation(paths);
      directoryCache.clear();
      const root = state.repository?.path;
      if (root && paths.some(path => localPathIsInside(root, path))) await refreshStatusAndFolder(root, state.currentPath);
    },
  });
  return consoleCleanup.open(target.path);
}

function buildCommands() {
  const context = currentConsoleContext();
  const { entry, target, graph, moduleGraph } = context;
  const key = contextKeyForActions(context);
  const current = () => key === contextKeyForActions(currentConsoleContext());
  const diagnostic = {
    id: 'status-diagnostic', name: 'Diagnose repository performance', icon: 'search', badge: 'Measure',
    keywords: 'slow status startup speed benchmark libgit2 scan log',
    description: target ? 'Time four read-only status checks and log the results.' : 'Choose a Git project to measure before opening it.',
    fn: async () => {
      if (!invoke || !current()) return;
      const repositoryPath = target?.path || await invoke('choose_folder');
      if (!repositoryPath || !current()) return;
      const available = () => current() && !inFlightRepositoryWrites && !state.consoleCommandRunning &&
        (!target || (state.statusReady && !state.navigationStatusPending && state.activeSubmodule?.statusReady !== false));
      if (!available()) return status('Wait for Git to finish checking the project and try again.', 'notice');
      ActionReview.diagnose({ repositoryPath, preOpen: !target, invoke, current: available, log: jsPerfLog });
    },
  };
  if (!target) return [{ id: 'open-repo', name: 'Open repository…', icon: 'folder', description: 'Choose a local Git project to enable repository checks.', fn: openRepository }, diagnostic];
  const branch = graph.currentBranch;
  const attached = !!branch && !graph.headDetached;
  const upstream = attached ? graph.branches?.find(b => b.current || (!b.remote && b.name === branch))?.upstream : null;
  const hasOther = graph.branches?.some(b => !b.current && (b.remote || b.name !== branch));
  const selectBranch = merge => ActionReview.chooseBranch({
    graph, merge, baseRef: defaultBranchStartBaseRef(graph),
    run: ref => {
      if (!current()) return status('The checkout changed. Choose a branch again.', 'notice');
      if (merge) return openMergePreview(moduleGraph ? activeGraphMergeTarget() : mergeTargetForMain(), ref);
      return findBranchStartCommit(target, ref).catch(handleError);
    },
  });
  const review = kind => ActionReview.review({
    kind, repositoryPath: target.path, branch, upstream, current, invoke, esc, risksHtml: submodulePublishRisksHtml,
  });
  const check = (id, name, description, command, emptyMessage) => ({
    id, name, description, command, badge: 'Run check', keepOpen: true,
    fn: () => runTerminalFromConsole(command, { target, emptyMessage }),
  });
  const list = [
    { id: 'pre-push', name: 'Pre-push check', icon: 'up', badge: 'Review', keywords: 'publish outgoing',
      description: attached ? 'Review outgoing commits and submodule reference warnings before publishing.' : 'Switch to a local branch to preview a push.',
      disabled: !attached, fn: () => review('publish') },
    { id: 'merge-preview', name: 'Pre-merge check', icon: 'branch', badge: 'Preview', keywords: 'merge preview conflicts',
      description: hasOther ? 'Choose a branch to preview files, conflicts and submodule changes.' : 'Fetch or create another branch to preview a merge.',
      disabled: !hasOther, fn: () => selectBranch(true) },
    { id: 'unpublished', name: 'Find unpublished work', icon: 'cloud', badge: 'Scan', keywords: 'ahead upstream outgoing',
      description: 'Check the current checkout and nested submodules against local remote refs.', fn: () => review('unpublished') },
    diagnostic,
    { id: 'workspace-health', name: 'Workspace health', icon: 'file', badge: 'Check', keywords: 'git status working tree index.lock',
      description: 'Check local changes, conflicts, unfinished operations and the index lock.', fn: () => review('health') },
    { id: 'branch-start', name: 'Find shared base', icon: 'commit', badge: 'Find', keepOpen: true, keywords: 'git merge-base parent branch start fork',
      description: hasOther ? 'Choose a branch and mark its common ancestor with HEAD in Branch Map.' : 'Fetch or create another branch to compare with HEAD.',
      disabled: !hasOther, fn: () => selectBranch(false) },
    { id: 'cleanup', name: 'Find backup & generated files', icon: 'search', badge: 'Review', keywords: 'cleanup bak tmp delete trash',
      description: 'Review possible leftovers and choose which files to move to Trash.', fn: () => reviewBackupFiles(target) },
    { id: 'module-versions', name: 'Review submodule versions', icon: 'swap', badge: 'Compare', keywords: 'gitlinks head index',
      description: 'Compare recorded commits with actual checkouts, including nested modules.', fn: () => review('versions') },

    check('staged', 'Review the next commit', 'List staged paths and change types before committing.', 'git diff --cached --name-status', 'No changes staged for commit.'),
    check('unstaged', 'Summarize unstaged edits', 'Show line counts for tracked files changed since staging.', 'git diff --stat', 'No unstaged changes to tracked files.'),
    check('untracked', 'Find untracked files', 'Include individual files inside new folders. Skip ignored paths.', 'git ls-files --others --exclude-standard', 'No untracked files outside the ignore rules.'),
    check('ignored', 'Find ignored files and folders', 'Check for generated output and other ignored paths without deleting anything.', 'git ls-files --others --ignored --exclude-standard --directory', 'No ignored untracked paths found.'),
    check('module-status', 'Check nested submodule versions', 'Find missing checkouts (−), different revisions (+) and conflicts (U).', 'git submodule status --recursive', 'No submodules reported by Git.'),
    check('module-diff', 'Review submodule changes against HEAD', 'Show changes to tracked files and list commits between submodule versions.', 'git diff --submodule=log HEAD', 'No tracked differences from HEAD.'),
    check('tracking', 'Check branch tracking', 'See which local branches track a remote and their last known ahead/behind counts.', 'git branch -vv'),
  ];
  // Common shortcuts open the same review/confirmation flows as the toolbar.
  list.push(
    { id: 'new-branch', name: 'New branch…', icon: 'branch', description: 'Create a local branch from the current checkout and switch to it.',
      keywords: 'create branch checkout switch', fn: () => openNewBranchDialog(moduleGraph ?
        { kind: 'submodule', relative_path: state.submoduleGraph.relativePath, name: state.submoduleGraph.name } : null) },
    { id: 'merge', name: 'Merge…', icon: 'branch', description: 'Choose a source branch and review the merge direction.',
      fn: () => openMergeBranchDialog(moduleGraph ? activeGraphMergeTarget() : mergeTargetForMain()) },
    { id: 'reset', name: 'Reset…', icon: 'restore', danger: true, badge: 'Preview',
      description: attached ? `Choose a target for ${branch}, then review Soft, Mixed or Hard reset.` : 'Switch to a local branch first.',
      disabled: !attached, fn: async () => {
        const owner = activeRepositoryContext();
        if (owner.path !== target.path) return status('The checkout changed. Reopen App actions.', 'notice');
        const ref = (await customPrompt(`Target commit or branch for ${branch}`, '', { title: 'Preview branch reset', okLabel: 'Review reset' }))?.trim();
        if (!ref || !current()) return;
        const action = branchResetMenuItem(owner, ref);
        return action.disabled ? status(action.detail, 'notice') : action.run();
      } },
  );
  if (!moduleGraph) {
    const confirmAction = async (label, text, run) => {
      if (await customConfirm(`${text}\n\n${target.path}`, { title: label, okLabel: label }) && current()) return run();
    };
    list.push(
      { id: 'commit', name: 'Commit…', icon: 'commit', description: 'Review changed files and prepare a commit in Working tree.',
        keywords: 'stage unstage', fn: () => { $('#showChanges').click(); refs.commitMessage.focus(); } },
      { id: 'push', name: 'Push…', icon: 'up', description: 'Open Publish to choose project commits and a destination.', keywords: 'publish',
        fn: () => openPublish({ projectOnly: true }) },
      { id: 'pull', name: 'Pull…', icon: 'down', badge: 'Confirm first', disabled: !attached,
        description: attached ? 'Update the current project branch from its remote.' : 'Switch to a local branch first.',
        fn: () => confirmAction('Pull', `Pull changes into ${branch}? This can update the working tree.`, () => syncCurrent('pull')) },
      { id: 'stash', name: 'Stash…', icon: 'archive', badge: 'Confirm first', description: 'Set aside uncommitted changes in the main project.',
        fn: () => confirmAction('Stash', 'Stash tracked and untracked changes in the main project and remove them from the working tree?',
          () => stashWork({ projectOnly: true })) },
      { id: 'fetch', name: 'Fetch', icon: 'down', badge: 'Fetch', description: 'Refresh remote refs from the first project remote.',
        fn: () => $('#fetchCurrent').click() },
      { id: 'fetch-all', name: 'Fetch all', icon: 'down', badge: 'Fetch', description: 'Refresh all configured project remotes.',
        fn: () => $('#fetchAll').click() },
    );
  }

  if (upstream) list.push(
    check('outgoing', 'Find unpublished commits', `Commits on HEAD missing from the local copy of ${upstream}.`, 'git log --oneline @{upstream}..HEAD', 'No local commits ahead of the stored upstream.'),
    check('incoming', 'Find incoming commits', `Commits in the local copy of ${upstream} missing from HEAD. Fetch for the latest state.`, 'git log --oneline HEAD..@{upstream}', 'No incoming commits in the stored upstream.'),
  );
  if (!moduleGraph) {
    list.push(
      { id: 'check-submodules', icon: 'submodule', name: 'Check & repair submodules', badge: 'Review', description: 'Find missing checkouts or Git links and review each proposed repair.', keywords: 'submodule init initialize missing empty metadata repair reconnect health check', fn: openSubmoduleHealth },
      { id: 'fetch-project', icon: 'refresh', name: 'Fetch project & submodules', badge: 'Fetch', description: 'Update remote refs for the project and initialized modules. Keep checkouts in place.', keywords: 'sync remote refresh server', fn: () => fetchProjectAndSubmodules() },
      { id: 'init-update-submodules', name: 'Update submodules recursively…', badge: 'Confirm first', description: 'Initialize missing modules and align checkouts to the parent index. Existing checkouts can change.', keywords: 'git submodule update --init --recursive initialize empty missing metadata', keepOpen: true, fn: () => reviewProjectUpdate(target) },
    );
    if (!refs.mergeConflictsBanner.hidden && (state.pendingMainConflicts?.length || state.pendingConflictsKind === 'merge-ready')) {
      list.push({ id: 'conflicts', name: state.pendingConflictsKind === 'merge-ready' ? 'Review pending merge' : 'Resolve conflicts',
        description: 'Review the pending operation and remaining paths.', badge: 'Review', tags: ['relevant'], fn: () => refs.mergeConflictsBanner.click() });
    }
  }
  if (entry?.kind === 'submodule') {
    list.push({ id: 'sub-inspect', name: 'Inspect branches, tags and history', description: entry.relative_path, keywords: 'submodule inspect versions', fn: () => openSubmoduleMenu(entry, innerWidth - 480, 110) });
    if (entry.submodule_initialized === false) {
      if (entry.submodule_recovery?.action === 'repair') list.push({ id: 'sub-repair', name: 'Repair Git link…', badge: 'Confirm first', description: `Reconnect ${entry.relative_path} without checkout.`, fn: () => initializeSubmodule(entry, null, true) });
      if (entry.submodule_recovery?.action === 'initialize') list.push({ id: 'sub-init', name: 'Review missing checkout…', description: `Scan the project and review initialization of ${entry.relative_path}.`, keywords: 'initialize', fn: openSubmoduleHealth });
    } else list.push({ id: 'sub-compare', name: 'Compare submodule revisions', description: `Compare two branches, tags or commits in ${entry.relative_path}.`, keywords: 'diff', fn: () => openSubmoduleCompareFromEntry(entry) });
  } else if (['file', 'folder', 'deleted'].includes(entry?.kind)) {
    list.push({ id: 'path-history', name: 'Compare versions from history', description: entry.relative_path, keywords: 'file folder HEAD commits', fn: () => openFolderComparisonHistory(entry) });
    if (entry.kind === 'file') list.push({ id: 'file-compare', name: 'Compare file with remote', description: entry.relative_path, keywords: 'diff', fn: () => compareEntryWithRemote(entry) });
  }
  // Keep personal shortcuts discoverable. Presets and execution live in Saved actions,
  // where the actual directory and all commands are visible before Run.
  state.savedActions.forEach((action, index) => {
    if (ConsoleTools.isPreset(action, DEFAULT_SAVED_ACTIONS)) return;
    list.push({ id: `saved-action-${index}`, source: 'personal', name: action.name, badge: 'Review saved',
      description: savedActionCommands(action).join(' → '), keepOpen: true, fn: () => {
        setConsoleMode('saved');
        setCommandInputValue(action.name);
        renderSavedActions(action.name);
        const row = $('#commandList').querySelector(`[data-saved-index="${index}"]`);
        $('#commandList .selected')?.classList.remove('selected');
        row?.classList.add('selected');
        row?.scrollIntoView({ block: 'nearest' });
      } });
  });
  return list;
}


let commandPaletteOpen = false;
let activeCommands = [];

let actionFilter = '';
function previewGitInput(value) {
  setConsoleMode('console');
  setCommandInputValue(value);
  $('#commandInput').focus();
  renderGitHints();
}

let actionContextKey = '';
async function activateAppAction(id) {
  const cmd = activeCommands.find(c => c.id === id);
  if (!cmd || cmd.disabled || state.consoleMode !== 'commands') return;
  if (state.consoleCommandRunning) return status('Wait for the current command to finish.', 'notice');
  if (actionContextKey !== contextKeyForActions(currentConsoleContext())) {
    setConsoleMode('commands');
    status('The project or selection changed. Review the refreshed actions.', 'notice');
    return;
  }
  if (!cmd.keepOpen) $('#commandPalette').close();
  try { return await cmd.fn(); } catch (error) { handleError(error); }
}

function renderCommandList(query) {
  const groups = ConsoleTools.groupActions(activeCommands, query);
  if (!groups.some(group => group.id === actionFilter)) actionFilter = '';
  const list = $('#commandList');
  const menu = $('#actionCategories');
  const category = (id, name, count) => `<button type="button" data-category="${id}" aria-pressed="${actionFilter === id}">${esc(name)}<span>${count}</span></button>`;
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  menu.innerHTML = category('', query.trim() ? 'All results' : 'All', total) + groups.map(group => category(group.id, group.title, group.items.length)).join('');
  const text = query.trim();
  const preview = !actionFilter && /^git(?:\s|$)/i.test(text);
  const hint = preview ? `<div class="command-item selected raw-git-item" data-raw-git-suggest="${esc(text)}">
    <div class="command-item-head"><span class="command-name">${esc(text)}</span><span class="command-keys">Fill Terminal ↵</span></div>
    <span class="command-desc">Review the command and its target in Terminal before running.</span></div>` : '';
  let selected = preview;
  list.innerHTML = hint + groups.filter(group => !actionFilter || group.id === actionFilter).map(group =>
    `<h3 class="action-section">${esc(group.title)}</h3>` + group.items.map(({ cmd }) => {
      const current = !selected && !cmd.disabled;
      selected ||= current;
      const icon = cmd.icon || (cmd.source === 'personal' ? 'archive' : 'search');
      return `<button type="button" class="command-item app-action-row ${current ? 'selected' : ''} ${cmd.danger ? 'danger-command-item' : ''}" data-cmd-id="${esc(cmd.id)}" ${cmd.disabled ? 'disabled' : ''}>
        <svg class="ui-icon" viewBox="0 0 20 20" aria-hidden="true"><use href="#gdd-${icon}"/></svg>
        <span class="action-copy"><span class="command-name">${esc(cmd.name)}</span>
        <span class="command-desc">${esc(cmd.description)}</span>
        ${cmd.command ? `<code>${esc(cmd.command)}</code>` : ''}</span>
        <span class="action-origin ${cmd.source || ''}">${cmd.disabled ? 'Unavailable' : esc(cmd.badge || 'Open')}</span>
      </button>`;
    }).join('')).join('') || '<div class="console-empty">No actions match this search.</div>';
  list.scrollTop = 0;
}
$('#actionCategories').addEventListener('click', event => {
  const item = event.target.closest('[data-category]');
  if (!item) return;
  actionFilter = item.dataset.category;
  renderCommandList($('#commandInput').value);
  $('#commandInput').focus();
});

function savedActionCommands(action) {
  return normalizeSavedAction(action)?.commands || [];
}
async function runSavedAction(action) {
  const normalized = normalizeSavedAction(action);
  if (!normalized) return status('Saved action has no commands to run.', 'error');
  if (normalized.danger) {
    const scope = consoleGitTarget();
    const warning = normalized.warning || 'This saved action may overwrite or delete data.';
    const ok = await customConfirm(`${warning}\n\nRun "${normalized.name}" in:\n${scope.label}\n${scope.displayPath || scope.path}\n\nCommands:\n${normalized.commands.map(command => `• ${command}`).join('\n')}`, { title: 'Dangerous saved action', danger: true, okLabel: 'Run dangerous action' });
    if (!ok) return { success: false, stdout: '', stderr: 'Cancelled.' };
  }
  setConsoleMode('console');
  status(`Running saved action: ${normalized.name}`, 'busy');
  for (const command of normalized.commands) {
    const result = await runTerminalFromConsole(command, { skipDestructiveConfirm: normalized.danger === true });
    if (!result?.success) {
      status(`Saved action stopped at failed command: ${command}`, 'error');
      return result;
    }
  }
  status(`Saved action completed: ${normalized.name}`);
  return { success: true };
}

function renderSavedActions(query = '') {
  const list = $('#commandList');
  list.classList.remove('console-transcript');
  const q = query.trim().toLowerCase();
  const rows = state.savedActions
    .map((item, index) => ({
      index, item, preset: ConsoleTools.isPreset(item, DEFAULT_SAVED_ACTIONS),
      danger: item.danger || item.commands.some(looksDestructiveTerminalCommand),
    }))
    .filter(({ item }) => !q || [item.name, ...item.commands].join(' ').toLowerCase().includes(q))
    .sort((a, b) => Number(!!a.danger) - Number(!!b.danger) || Number(a.preset) - Number(b.preset));
  list.innerHTML = rows.map(({ item, index, preset, danger }, rowIndex) => `<div class="command-item saved-command-item ${danger ? 'danger-saved-action' : ''} ${rowIndex === 0 ? 'selected' : ''}" data-saved-index="${index}">
    <div class="saved-command-main">
      <div class="command-item-head"><span class="command-name">${esc(item.name)}</span><span class="action-origin ${preset ? 'preset' : 'personal'}">${preset ? 'Preset' : 'Mine'}</span></div>
      <span class="command-desc" title="${esc(item.commands.join('\n'))}">${item.commands.length > 1 ? `${item.commands.length} commands · ` : ''}${esc(item.commands.join('  →  '))}</span>
      ${danger ? `<span class="saved-command-warning">${esc(item.warning || 'Review these commands before running.')}</span>` : ''}
    </div>
    <span class="saved-command-actions"><button type="button" data-saved-edit="${index}">Edit</button><button type="button" class="saved-run-primary ${danger ? 'danger-run-primary' : ''}" data-saved-run="${index}" title="Run in the directory shown above">Run</button><button type="button" class="danger" data-saved-delete="${index}">Delete</button></span>
  </div>`).join('') || `<div class="console-empty">${q ? 'No saved actions match this search.' : 'Choose New action to save your first command.'}</div>`;
  list.scrollTop = 0;
}

let editingAction = -1;
function updateActionEditor() {
  const commands = ConsoleTools.splitCommands($('#actionCommands').value);
  const existing = state.savedActions[editingAction];
  $('#actionCount').textContent = `${commands.length} command${commands.length === 1 ? '' : 's'}`;
  const warning = $('#actionWarning');
  warning.hidden = !existing?.danger && !commands.some(looksDestructiveTerminalCommand);
  warning.textContent = existing?.danger && existing.commands.join('\n') === $('#actionCommands').value && existing.warning ||
    'These commands may overwrite or delete data. Review them carefully before running.';
  $('#actionValidation').hidden = true;
}
function addOrEditSavedAction(index = -1) {
  const existing = state.savedActions[index];
  if (index >= 0 && !existing) return;
  editingAction = index;
  $('#editorTitle').textContent = existing ? 'Edit saved action' : 'New saved action';
  $('#actionName').value = existing?.name || '';
  $('#actionCommands').value = existing ? existing.commands.join('\n') : '';
  $('#consoleWorkspace').hidden = true;
  $('#actionEditor').hidden = false;
  updateActionEditor();
  $(existing ? '#actionCommands' : '#actionName').focus();
  $('#actionCommands').setSelectionRange(0, 0);
  $('#actionCommands').scrollTop = 0;
}
function closeActionEditor() {
  editingAction = -1;
  $('#actionEditor').hidden = true;
  $('#consoleWorkspace').hidden = false;
  if (commandPaletteOpen) $('#commandInput').focus();
}
$('#actionEditor').addEventListener('input', updateActionEditor);
$('#actionEditor').addEventListener('click', e => {
  if (e.target.closest('[data-cancel-editor]')) closeActionEditor();
});
$('#actionEditor').addEventListener('submit', event => {
  event.preventDefault();
  const existing = state.savedActions[editingAction];
  const name = $('#actionName').value.trim();
  const text = $('#actionCommands').value;
  const unchanged = existing && text === existing.commands.join('\n');
  const commands = unchanged ? existing.commands : ConsoleTools.splitCommands(text);
  const error = $('#actionValidation');
  if (!name || !commands.length) {
    error.textContent = name ? 'Enter commands to run.' : 'Enter an action name.';
    error.hidden = false;
    $(name ? '#actionCommands' : '#actionName').focus();
    return;
  }
  const item = { name, commands };
  if (!existing || existing.custom || !unchanged || existing.name !== name) item.custom = true;
  if (existing?.danger) item.danger = true;
  if (existing?.warning && unchanged) item.warning = existing.warning;
  const next = state.savedActions.slice();
  const index = existing ? editingAction : next.length;
  next[index] = item;
  try { saveSavedActions(next); }
  catch {
    error.textContent = 'Could not save this action. Check available local storage.';
    error.hidden = false;
    return;
  }
  state.savedActions = next;
  closeActionEditor();
  activeCommands = buildCommands();
  setCommandInputValue('');
  renderSavedActions();
  const saved = $('#commandList').querySelector(`[data-saved-index="${index}"]`);
  $('#commandList .selected')?.classList.remove('selected');
  saved.classList.add('selected');
  saved.scrollIntoView({ block: 'nearest' });
  status(existing ? 'Saved action updated.' : 'Saved action added.');
});

async function deleteSavedAction(index) {
  const item = state.savedActions[index];
  if (!item) return;
  const ok = await customConfirm(`Delete saved action "${item.name}"?`, { title: 'Delete saved action', danger: true, okLabel: 'Delete' });
  if (!ok) return;
  const remaining = state.savedActions.filter((_, i) => i !== index);
  try { saveSavedActions(remaining); }
  catch { return status('Could not delete the saved action.', 'error'); }
  state.savedActions = remaining;
  activeCommands = buildCommands();
  renderSavedActions($('#commandInput').value);
  status('Saved action deleted.');
}

// ---- Terminal — persistent shell transcript -------------------------------
// Deliberately separate from the app's own tested actions above: this is the
// explicit escape hatch for real shell commands. A known bare Git subcommand
// ("status") is normalized to "git status" for compatibility with the older
// Git Console, while an already-complete or non-Git command is left untouched.
const RAW_GIT_PREFIX = '$';
function isRawGitQuery(query) { return query.trimStart().startsWith(RAW_GIT_PREFIX); }
function rawGitArgs(query) { return query.trimStart().slice(1).trim(); }
const DESTRUCTIVE_TERMINAL_PATTERN = /(^|[\s;&|])(?:git\s+)?(?:reset\s+--hard|clean\s+-[a-z]*f|push\s+.*(?:--force|-f\b)|branch\s+-D|checkout\s+.*-f\b|rebase|filter-branch|gc\s+--prune|update-ref\s+-d)|(^|[\s;&|])(?:rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|del(?:ete)?\s|rmdir\s|remove-item\s|format\s|diskpart\b)/i;
function normalizeTerminalCommand(input) {
  const text = input.trim();
  const first = text.split(/\s+/, 1)[0]?.toLowerCase();
  return first && first !== 'git' && KNOWN_GIT_SUBCOMMANDS.includes(first) ? `git ${text}` : text;
}
function looksDestructiveTerminalCommand(command) {
  // Redirection writes to disk even when the program itself sounds read-only.
  return DESTRUCTIVE_TERMINAL_PATTERN.test(command) || />/.test(command) ||
    /^git\s+(?:stash\s+(?:drop|clear)\b|restore\s+(?:(?!.*--staged\b)|(?=.*--worktree\b))|checkout\s+--\s|tag\s+-d\b|commit\s+.*--amend\b|submodule\s+update\b)/i.test(command);
}

// Build a context-bound model of every valid working directory. The pure model
// stores concrete paths (not reusable "folder"/"submodule" tokens), so an
// explicit choice cannot leak after navigation or into another repository.
function consoleAvailableScopes() {
  return ConsoleContextModel.buildConsoleScopeModel({
    repository: state.repository,
    view: state.view,
    currentPath: state.currentPath,
    commanderPath: state.commanderPath,
    selectedSubmodule: state.selectedEntry?.kind === 'submodule'
      ? { relativePath: state.selectedEntry.relative_path, name: state.selectedEntry.name }
      : null,
    submoduleGraph: state.submoduleGraph
      ? { path: state.submoduleGraph.repository?.path, relativePath: state.submoduleGraph.relativePath, name: state.submoduleGraph.name }
      : null,
  });
}
function consoleGitTarget() {
  return ConsoleContextModel.resolveConsoleScope(consoleAvailableScopes(), state.consoleScopeOverride);
}
function selectConsoleScope(targetKey) {
  const model = consoleAvailableScopes();
  state.consoleScopeOverride = ConsoleContextModel.consoleScopeOverrideFor(model, targetKey);
  updateConsoleScopeLabel();
}
function updateConsoleScopeLabel() {
  const model = consoleAvailableScopes();
  const scope = consoleGitTarget();
  $('#commandScope').innerHTML = state.repository ? `<strong>${esc(scope.label)}</strong><small>${esc(scope.path)}</small>` : '<strong>No repository open</strong>';
  $('#commandScope').title = state.repository ? scope.path : '';
  const selector = $('#commandScopeSelect');
  selector.innerHTML = model.scopes.map(item => `<option value="${esc(item.key)}">${esc(item.label)} — ${esc(item.displayPath)}</option>`).join('') || '<option value="">No repository open</option>';
  selector.value = scope.key;
  selector.disabled = model.scopes.length < 2;
  if (state.consoleMode === 'console') {
    for (const button of document.querySelectorAll('#terminalQuickCommands [data-terminal-fill^="git "]')) {
      const row = ConsoleTools.suggestions(button.dataset.terminalFill)[0];
      if (!row?.current) continue;
      const guide = ConsoleGuide.explain(row, scope);
      button.title = [row.command, row.description, guide.scope, guide.path, '',
        ...guide.parts.map(([token, meaning]) => `${token}  ·  ${meaning}`)].join('\n');
    }
  }
  selector.title = model.scopes.length > 1 ? 'Choose the exact working directory' : 'No other working directory is available in this context';
}

// Lightly colorizes familiar Git output while leaving arbitrary command
// output untouched apart from HTML escaping.
function colorizeGitOutput(text) {
  return text.split('\n').map(line => {
    const escaped = esc(line);
    if (/^\+\+\+ /.test(line) || /^--- /.test(line)) return `<span class="git-out-meta">${escaped}</span>`;
    if (/^\+/.test(line)) return `<span class="git-out-add">${escaped}</span>`;
    if (/^-/.test(line)) return `<span class="git-out-del">${escaped}</span>`;
    if (/^@@.*@@/.test(line)) return `<span class="git-out-hunk">${escaped}</span>`;
    if (/^(diff --git|index [0-9a-f])/.test(line)) return `<span class="git-out-meta">${escaped}</span>`;
    if (/^\s*(modified|new file|deleted|renamed|copied):/.test(line)) return `<span class="git-out-changed">${escaped}</span>`;
    if (/^\s*\(use "git/.test(line)) return `<span class="git-out-hint">${escaped}</span>`;
    if (/^(On branch |Your branch)/.test(line)) return `<span class="git-out-branch">${escaped}</span>`;
    if (/^(Untracked files:|Changes (to be committed|not staged for commit):)/.test(line)) return `<span class="git-out-section">${escaped}</span>`;
    if (/^[0-9a-f]{7,40}\b/.test(line)) return `<span class="git-out-hash">${escaped}</span>`;
    return escaped;
  }).join('\n');
}

function renderConsoleTranscript() {
  if (state.consoleMode !== 'console') return;
  $('#commandRun').disabled = !!state.consoleCommandRunning;
  const list = $('#commandList'); list.classList.add('console-transcript');
  list.innerHTML = state.consoleTranscript.map((entry, index) => {
    const elapsed = entry.status === 'RUNNING' ? ((performance.now() - entry.startedAt) / 1000).toFixed(1) : (entry.elapsedMs / 1000).toFixed(1);
    const badge = { RUNNING: '<i class="spinner"></i> RUNNING', SUCCESS: 'SUCCESS', FAILED: 'FAILED', TIMED_OUT: 'TIMED OUT' }[entry.status];
    const badgeClass = { RUNNING: 'running', SUCCESS: 'ok', FAILED: 'fail', TIMED_OUT: 'fail' }[entry.status];
    const result = entry.result;
    const exitCodeLabel = result && result.exit_code != null ? ` · exit ${result.exit_code}` : '';
    return `<div class="raw-git-output">
    <div class="raw-git-cmd"><span class="raw-git-command-text">$ ${esc(entry.command)} <span class="raw-git-cwd" title="${esc(entry.targetPath || '')}">(in ${esc(entry.targetLabel)}${entry.targetDisplayPath ? ` · ${esc(entry.targetDisplayPath)}` : ''})</span></span> <b class="raw-git-status ${badgeClass}">${badge}</b><span class="raw-git-elapsed">${elapsed}s${exitCodeLabel}</span><span class="raw-git-actions"><button type="button" class="raw-git-action" data-console-reuse="${index}" title="Put this command back in the input so it can be edited">Use again</button><button type="button" class="raw-git-action" data-console-copy="${index}" title="Copy this command and its output">Copy</button></span></div>
    ${result?.stdout ? `<pre class="raw-git-stdout">${colorizeGitOutput(result.stdout)}</pre>` : ''}
    ${result?.stderr ? `<pre class="raw-git-stderr">${colorizeGitOutput(result.stderr)}</pre>` : ''}
    ${entry.status === 'SUCCESS' && !result?.stdout && !result?.stderr ? `<div class="raw-git-empty">${esc(entry.emptyMessage || 'Completed successfully — no output')}</div>` : ''}
  </div>`;
  }).join('') || '<div class="console-empty">Run a command in the working directory shown above — e.g. "git status", "git remote -v", "pwd", "ls" (macOS) or "dir" (Windows).</div>';
  $('#commandClearTranscript').hidden = state.consoleTranscript.length === 0;
  $('#commandCopyTranscript').hidden = state.consoleTranscript.length === 0;
  list.scrollTop = list.scrollHeight;
}

function consoleEntryAsText(entry) {
  const result = entry.result;
  const lines = [`$ ${entry.command}`, `# working directory: ${entry.targetPath || entry.targetLabel}`, `# ${entry.status}${result?.exit_code != null ? ` (exit ${result.exit_code})` : ''}`];
  if (result?.stdout) lines.push(result.stdout.trimEnd());
  if (result?.stderr) lines.push(result.stderr.trimEnd());
  return lines.join('\n');
}

async function copyText(text, successMessage) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const textarea = document.createElement('textarea'); textarea.value = text; textarea.style.position = 'fixed'; textarea.style.opacity = '0';
      document.body.appendChild(textarea); textarea.select(); document.execCommand('copy'); textarea.remove();
    }
    status(successMessage);
  } catch (error) { status(`Could not copy: ${String(error)}`, 'error'); }
}

function setCommandInputValue(value) {
  const input = $('#commandInput'); input.value = value;
  if (!value) $('#commandGitHints').hidden = true;
  state.consoleDrafts[state.consoleMode] = value;
  input.setSelectionRange(value.length, value.length);
}

let consoleHistoryPointer = -1;
let consoleHistoryDraft = '';
function recallConsoleHistory(direction) {
  const history = state.consoleCmdHistory; if (!history.length) return;
  const input = $('#commandInput');
  if (consoleHistoryPointer === -1) {
    if (direction > 0) return;
    consoleHistoryDraft = input.value;
    consoleHistoryPointer = history.length;
  }
  const next = Math.max(0, Math.min(history.length, consoleHistoryPointer + direction));
  if (next === history.length) { consoleHistoryPointer = -1; setCommandInputValue(consoleHistoryDraft); }
  else { consoleHistoryPointer = next; setCommandInputValue(history[next]); }
}

let consoleRunningTicker = null;

async function runTerminalFromConsole(input, options = {}) {
  if (!input) return;
  setConsoleMode('console');
  const command = normalizeTerminalCommand(input);
  if (!options.target) setCommandInputValue('');
  if (/^(clear|cls)$/i.test(command)) { state.consoleTranscript = []; renderConsoleTranscript(); return { success: true, stdout: '', stderr: '', exit_code: 0, read_only: true }; }
  if (!state.repository) { const result = { success: false, stdout: '', stderr: 'Open a repository first.' }; state.consoleTranscript.push({ command, targetLabel: '—', targetPath: '', targetDisplayPath: '', status: 'FAILED', elapsedMs: 0, result }); renderConsoleTranscript(); return result; }
  // Repeated Enter while one is already running is a no-op, not a queued-up
  // second command — only one Git command is ever active at a time, and the
  // centralized invoke wrapper enforces this the same way for every other
  // mutation too, not just another console command.
  if (state.consoleCommandRunning) { status('A Terminal command is already running — wait for it to finish.', 'error'); return { success: false, stdout: '', stderr: 'A Terminal command is already running.' }; }
  // Project checks pass the exact target shown in App actions. Never change
  // the user's Terminal directory or discard their draft to run a check.
  const target = options.target || consoleGitTarget();
  const capturedRepositoryPath = state.repository.path;
  if (!options.skipDestructiveConfirm && looksDestructiveTerminalCommand(command)) {
    const ok = await customConfirm(`This command may overwrite or delete data.\n\n${command}\n\nRun in ${target.path}?`, { title: 'Potentially destructive command', danger: true, okLabel: 'Run it anyway' });
    if (!ok) return { success: false, stdout: '', stderr: 'Cancelled.' };
    if (state.repository?.path !== capturedRepositoryPath || state.consoleCommandRunning ||
        (!options.target && consoleGitTarget().path !== target.path)) {
      status('Terminal context changed. Review the command before running it again.', 'error');
      return { success: false, stdout: '', stderr: 'Terminal context changed.' };
    }
  }
  if (state.consoleCmdHistory[state.consoleCmdHistory.length - 1] !== command) state.consoleCmdHistory.push(command);
  if (state.consoleCmdHistory.length > 100) state.consoleCmdHistory.splice(0, state.consoleCmdHistory.length - 100);
  consoleHistoryPointer = -1; consoleHistoryDraft = '';
  if (!invoke) { const result = { success: true, stdout: '(preview mode — not actually run)', stderr: '' }; state.consoleTranscript.push({ command, targetLabel: target.label, targetPath: target.path, targetDisplayPath: target.displayPath, status: 'SUCCESS', elapsedMs: 0, result }); renderConsoleTranscript(); return result; }

  const entry = { command, emptyMessage: options.emptyMessage, targetLabel: target.label, targetPath: target.path, targetDisplayPath: target.displayPath, status: 'RUNNING', startedAt: performance.now(), elapsedMs: 0, result: null };
  state.consoleTranscript.push(entry);
  renderConsoleTranscript();
  state.consoleCommandRunning = true;
  renderChanges();
  jsPerfLog(`frontend: runTerminal START (${target.label})`, 0);
  consoleRunningTicker = setInterval(renderConsoleTranscript, 200);
  try {
    const result = await invoke('run_terminal_command', { repositoryPath: target.path, commandText: command });
    entry.status = result.success ? 'SUCCESS' : 'FAILED';
    entry.result = result;
    entry.elapsedMs = performance.now() - entry.startedAt;
    jsPerfLog(`frontend: runTerminal ${entry.status} (read_only=${!!result.read_only})`, entry.elapsedMs);
  } catch (error) {
    const message = String(error);
    entry.status = message.toLowerCase().includes('timed out') ? 'TIMED_OUT' : 'FAILED';
    entry.result = { success: false, stdout: '', stderr: message, exit_code: null };
    entry.elapsedMs = performance.now() - entry.startedAt;
    jsPerfLog(`frontend: runTerminal ${entry.status}`, entry.elapsedMs);
  }
  clearInterval(consoleRunningTicker); consoleRunningTicker = null;
  state.consoleCommandRunning = false;
  renderChanges();
  renderConsoleTranscript();
  refreshCommandHint();
  // Failure/timeout is not rollback. Refresh possibly-mutated state on BOTH
  // outcomes. An IPC error has no trusted read_only classification, so it is
  // conservatively refreshed too. Successful read-only commands still skip it.
  if (!entry.result.read_only && state.repository?.path === capturedRepositoryPath) {
    directoryCache.clear();
    jsPerfLog(`frontend: runTerminal refresh after ${entry.status}`, 0);
    try { await loadRepository(capturedRepositoryPath, { keepPath: true, force: true }); }
    catch (_) {
      // Preserve the actual Git result and original error. A failed status
      // refresh must neither turn a timeout into success nor hide Git's output.
      entry.result.refresh_failed = true;
      entry.result.stderr = `${entry.result.stderr || ''}\nRepository status could not be refreshed. Refresh the project before continuing.`;
      renderConsoleTranscript();
      jsPerfLog('frontend: runTerminal status refresh failed', 0);
      status('Could not refresh repository status after the command. Refresh the project before continuing.', 'error');
    }
  }
  return entry.result;
}

// Live "what comes next" helper in the Terminal.
const KNOWN_GIT_SUBCOMMANDS = ConsoleTools.bare;

function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
  }
  return dp[a.length][b.length];
}
function closestGitSubcommand(word) {
  if (word.length < 2 || word.length > 24) return null;
  let best = null; let bestDist = Infinity;
  for (const name of ConsoleTools.names) {
    const dist = levenshtein(word, name);
    if (dist < bestDist) { bestDist = dist; best = name; }
  }
  // Only offer it as a correction when it's plausibly a typo, not just any
  // vaguely-similar word — scales with length so short typos still match.
  return bestDist <= Math.max(1, Math.ceil(word.length / 3)) ? best : null;
}

const consoleTypingHint = 'Hover for details. Click to fill the command, then press Enter or Run.';
let gitHintRows = [];
let activeGitHint = -1;
function showGitHint(index) {
  const row = gitHintRows[index];
  if (!row || activeGitHint === index) return;
  const items = $('#gitHintOptions').children;
  items[activeGitHint]?.classList.remove('inspected');
  items[index].classList.add('inspected');
  activeGitHint = index;
  const guide = ConsoleGuide.explain(row, consoleGitTarget());
  const panel = $('#gitHintGuide');
  panel.innerHTML = `<div class="git-guide-heading"><code>${esc(row.command)}</code><span class="git-effect${guide.effect === 'Caution' ? ' caution' : ''}">${esc(guide.effect)}</span></div>
    <p>${esc(guide.description)}</p>
    <div class="git-guide-target"><span>Run in</span><code>${esc(guide.path || 'No repository open')}</code></div>
    <p class="git-guide-scope">${esc(guide.scope)}</p>
    <dl>${guide.parts.map(([part, meaning]) => `<div><dt><code>${esc(part)}</code></dt><dd>${esc(meaning)}</dd></div>`).join('')}</dl>`;
  panel.scrollTop = 0;
}
function renderGitHints() {
  if (state.consoleMode === 'console') {
    $('#commandModeHint').textContent = consoleTypingHint;
    $('#commandModeHint').title = consoleTypingHint;
  }
  const box = $('#commandGitHints');
  const raw = $('#commandInput').value;
  const rows = state.consoleMode === 'console' ? ConsoleTools.suggestions(raw) : [];
  const typo = !rows.length && state.consoleMode === 'console' && raw.match(/^\s*git\s+([a-z-]{1,32})\s*$/i);
  if (typo && !ConsoleTools.names.includes(typo[1].toLowerCase())) {
    const name = closestGitSubcommand(typo[1].toLowerCase());
    if (name) rows.push({ ...ConsoleTools.suggestions('git ' + name)[0], current: false });
  }
  gitHintRows = rows;
  activeGitHint = -1;
  box.hidden = !rows.length;
  if (box.hidden) return;
  const partial = (!rows[0].current && /^\s*(?:git\s+)?[a-z-]+$/i.test(raw) && raw.trim() !== 'git') ||
    (/\s-[\w-]*$/.test(raw) && rows[0].custom);
  const list = $('#gitHintOptions');
  list.innerHTML = rows.map((row, i) => {
    const caution = row.warning || looksDestructiveTerminalCommand(row.command.replace(/<\w+>/g, ''));
    row.warning = caution;
    const summary = typo ? 'Possible spelling correction' : row.current && row.custom ? 'Current input · check the arguments' : row.description;
    const content = `<b>${esc(row.command)}</b><span>${caution ? 'Caution · ' : ''}${esc(summary)}</span>`;
    const style = `git-example${caution ? ' caution' : ''}`;
    if (row.current) return `<div class="${style} current" data-hint-index="${i}">${content}</div>`;
    const complete = partial && !caution && !typo && row.command.startsWith('git ' + raw.trim().replace(/^git\s+/i, '')) &&
      (i === 0 || (i === 1 && rows[0].current));
    return `<button type="button" class="${style}" data-hint-index="${i}" data-fill-sub="${esc(row.command)}" aria-controls="gitHintGuide" ${complete ? 'data-complete' : ''}>${content}</button>`;
  }).join('');
  list.scrollTop = 0;
  showGitHint(rows[0].custom && rows.length > 1 ? 1 : 0);
}
for (const type of ['mouseover', 'focusin']) {
  $('#gitHintOptions').addEventListener(type, event => {
    const option = event.target.closest('[data-hint-index]');
    if (option) showGitHint(Number(option.dataset.hintIndex));
  });
}
$('#gitHintOptions').addEventListener('click', event => {
  const button = event.target.closest('[data-fill-sub]');
  if (!button) return;
  // Keep the entire template. A truncated prefix like "git reset HEAD" could
  // otherwise run against every file when the user has not supplied a path yet.
  const text = button.dataset.fillSub;
  const field = ConsoleTools.templateField(text);
  setCommandInputValue(field ? text : text + ' ');
  const input = $('#commandInput');
  input.focus();
  if (field) input.setSelectionRange(field.index, field.index + field[0].length);
  renderGitHints();
});

function setConsoleMode(mode) {
  const input = $('#commandInput');
  const previousMode = state.consoleMode;
  input.type = mode === 'commands' ? 'search' : 'text';
  if (previousMode !== mode) {
    state.consoleDrafts[previousMode] = input.value;
    state.consoleMode = mode;
    input.value = state.consoleDrafts[mode] || '';
  }
  document.querySelectorAll('.command-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.mode === mode));
  $('#actionCategories').hidden = mode !== 'commands';
  if (previousMode !== mode) actionFilter = '';
  $('#terminalQuickCommands').hidden = mode !== 'console';
  $('#terminalScopeBar').hidden = mode === 'commands';
  $('#commandAddSaved').hidden = mode !== 'saved';
  $('#commandInputLabel').textContent = mode === 'console' ? 'Command' : mode === 'saved' ? 'Search saved actions' : 'Search app actions';
  $('#commandRun').hidden = mode !== 'console';
  $('#commandPrompt').hidden = mode !== 'console';
  if (mode === 'console') {
    input.placeholder = 'Type a command… e.g. git status, pwd, gh pr status';
    $('#commandHelp').textContent = '↑↓ History   ·   Tab Complete a partial command   ·   Enter Run   ·   Esc Close';
    updateConsoleScopeLabel(); renderConsoleTranscript(); renderGitHints();
  } else if (mode === 'saved') {
    $('#commandModeHint').textContent = 'Review or edit reusable commands. Run uses the directory below.';
    input.placeholder = 'Search saved actions…';
    $('#commandHelp').textContent = 'Select a row to edit   ·   Only Run executes commands';
    updateConsoleScopeLabel(); $('#commandGitHints').hidden = true; $('#commandClearTranscript').hidden = true; $('#commandCopyTranscript').hidden = true; renderSavedActions(input.value);
  } else {
    const context = currentConsoleContext();
    actionContextKey = contextKeyForActions(context);
    activeCommands = buildCommands();
    $('#commandModeHint').textContent = context.label;
    input.placeholder = 'Search actions or commands, e.g. commit, push, stash…';
    $('#commandHelp').textContent = '↑↓ Navigate   ·   Enter Open or run   ·   Esc Close';
    $('#commandList').classList.remove('console-transcript'); $('#commandGitHints').hidden = true; $('#commandClearTranscript').hidden = true; $('#commandCopyTranscript').hidden = true; renderCommandList(input.value);
  }
  $('#commandModeHint').title = $('#commandModeHint').textContent;
}

function openCommandPalette() {
  const input = $('#commandInput');
  commandPaletteOpen = true;
  actionFilter = '';
  state.consoleDrafts.commands = '';
  if (state.consoleMode === 'commands') input.value = '';
  setConsoleMode(state.consoleMode || 'console');
  $('#commandPalette').showModal();
  input.focus();
}
function filterCommands(query) {
  if (isRawGitQuery(query)) { const terminalText = rawGitArgs(query); setConsoleMode('console'); setCommandInputValue(terminalText); renderGitHints(); return; }
  actionFilter = '';
  renderCommandList(query);
}
function submitTerminalCommand() {
  if (state.consoleMode !== 'console' || state.consoleCommandRunning) return;
  const input = $('#commandInput'), command = input.value.trim();
  if (!command) return;
  // A template field must never reach the shell as a redirection or literal name.
  const field = ConsoleTools.templateField(command);
  if (field) {
    input.focus();
    const offset = input.value.indexOf(field[0]);
    input.setSelectionRange(offset, offset + field[0].length);
    $('#commandModeHint').textContent = `Replace ${field[0]} before running this command.`;
    $('#commandModeHint').title = $('#commandModeHint').textContent;
    return;
  }
  // Both the button and Enter use the existing target resolution,
  // destructive-command confirmation, execution and refresh flow.
  setCommandInputValue('');
  renderGitHints();
  input.focus();
  return runTerminalFromConsole(command);
}
$('#commandRun').addEventListener('click', submitTerminalCommand);
$('#commandInput').addEventListener('input', (e) => {
  state.consoleDrafts[state.consoleMode] = e.target.value;
  if (state.consoleMode === 'console') { consoleHistoryPointer = -1; consoleHistoryDraft = e.target.value; renderGitHints(); return; }
  if (state.consoleMode === 'saved') { renderSavedActions(e.target.value); return; }
  filterCommands(e.target.value);
});
$('#commandInput').addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (state.consoleMode === 'console') {
    if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return; }
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      const first = $('#commandGitHints:not([hidden]) [data-complete]');
      if (first && e.target.selectionStart === e.target.value.length) { e.preventDefault(); first.click(); }
      return;
    }
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitTerminalCommand(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); recallConsoleHistory(-1); renderGitHints(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); recallConsoleHistory(1); renderGitHints(); }
    return;
  }
  const items = Array.from($('#commandList').querySelectorAll('.command-item[data-cmd-id]:not(:disabled), [data-saved-index], [data-raw-git-suggest]'));
  const selected = items.find(i => i.classList.contains('selected'));
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!items.length) return;
    const target = items[(items.indexOf(selected) + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
    selected?.classList.remove('selected');
    target.classList.add('selected');
    target.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && state.consoleMode === 'saved') {
    e.preventDefault();
    if (selected) addOrEditSavedAction(Number(selected.dataset.savedIndex));
  }
  else if (e.key === 'Enter') {
    e.preventDefault();
    if (selected?.dataset.rawGitSuggest !== undefined) { previewGitInput(selected.dataset.rawGitSuggest); return; }
    if (!e.repeat) activateAppAction(selected?.dataset.cmdId);
  }
});
$('#commandList').addEventListener('click', (e) => {
  const reuse = e.target.closest('[data-console-reuse]');
  if (reuse) { const entry = state.consoleTranscript[Number(reuse.dataset.consoleReuse)]; if (entry) { setCommandInputValue(entry.command); $('#commandInput').focus(); renderGitHints(); } return; }
  const copy = e.target.closest('[data-console-copy]');
  if (copy) { const entry = state.consoleTranscript[Number(copy.dataset.consoleCopy)]; if (entry) copyText(consoleEntryAsText(entry), 'Command output copied.'); return; }
  const suggest = e.target.closest('[data-raw-git-suggest]');
  if (suggest) { previewGitInput(suggest.dataset.rawGitSuggest); return; }
  const savedRun = e.target.closest('[data-saved-run]');
  if (savedRun) { const item = state.savedActions[Number(savedRun.dataset.savedRun)]; if (item) runSavedAction(item); return; }
  const savedEdit = e.target.closest('[data-saved-edit]');
  if (savedEdit) { addOrEditSavedAction(Number(savedEdit.dataset.savedEdit)); return; }
  const savedDelete = e.target.closest('[data-saved-delete]');
  if (savedDelete) { deleteSavedAction(Number(savedDelete.dataset.savedDelete)); return; }
  const item = e.target.closest('.command-item');
  if (item?.dataset.savedIndex !== undefined) {
    addOrEditSavedAction(Number(item.dataset.savedIndex));
    return;
  }
  if (item?.dataset.cmdId) activateAppAction(item.dataset.cmdId);
});
document.querySelectorAll('.command-tab').forEach(tab => tab.addEventListener('click', () => { setConsoleMode(tab.dataset.mode); $('#commandInput').focus(); }));
$('#terminalQuickCommands').addEventListener('click', (e) => { const quick = e.target.closest('[data-terminal-fill]'); if (quick) { setCommandInputValue(quick.dataset.terminalFill); $('#commandInput').focus(); renderGitHints(); } });
$('#commandAddSaved').addEventListener('click', () => addOrEditSavedAction());
$('#commandScopeSelect').addEventListener('change', (event) => {
  selectConsoleScope(event.target.value);
  if (state.consoleMode === 'console') {
    renderConsoleTranscript();
    if (activeGitHint >= 0 && !$('#commandGitHints').hidden) {
      const current = activeGitHint;
      activeGitHint = -1;
      showGitHint(current);
    }
  }
});
$('#commandClearTranscript').addEventListener('click', () => { state.consoleTranscript = []; renderConsoleTranscript(); });
$('#commandCopyTranscript').addEventListener('click', () => copyText(state.consoleTranscript.map(consoleEntryAsText).join('\n\n'), 'Terminal transcript copied.'));
$('#closeCommandPalette').addEventListener('click', () => $('#commandPalette').close());
$('#commandPalette').addEventListener('cancel', event => {
  if (!$('#actionEditor').hidden) { event.preventDefault(); closeActionEditor(); }
});
$('#commandPalette').addEventListener('close', () => { commandPaletteOpen = false; closeActionEditor(); });
$('#openConsole').addEventListener('click', () => openCommandPalette());
$('#openHelp').addEventListener('click', () => $('#helpDialog').showModal());
window.GitDrillDownSettings?.create({
  invoke, polarionConnection,
  getRepositoryPath: () => state.submoduleGraph?.repository?.path || state.repository?.path || null,
  copy: copyText,
  rememberedPolarion: () => polarionRememberedUser(localStorage),
  rememberPolarion: user => polarionRememberedUser(localStorage, user),
});
document.addEventListener('keydown', (e) => {
  if (commandPaletteOpen && !$('#actionEditor').hidden) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); commandPaletteOpen ? $('#commandPalette').close() : openCommandPalette(); }
  else if ((e.ctrlKey || e.metaKey) && e.key === 'o') { e.preventDefault(); openRepository(); }
  else if ((e.ctrlKey || e.metaKey) && (e.shiftKey && e.key === 'C')) { e.preventDefault(); state.changesScope = 'global'; applyDefaultCommitMessage(); renderChanges(); refs.changesDrawer.classList.add('open'); refreshChangesLightweight(); refs.commitMessage.focus(); }
  else if ((e.ctrlKey || e.metaKey) && (e.shiftKey && e.key === 'P')) { e.preventDefault(); $('#pushCurrent').click(); }
  else if ((e.ctrlKey || e.metaKey) && (e.shiftKey && e.key === 'F')) { e.preventDefault(); $('#fetchCurrent').click(); }
  else if ((e.ctrlKey || e.metaKey) && (e.shiftKey && e.key === 'S')) { e.preventDefault(); stashWork(); }
  else if ((e.ctrlKey || e.metaKey) && (e.shiftKey && e.key === 'L')) { e.preventDefault(); $('#navCommander').click(); }
  else if ((e.ctrlKey || e.metaKey) && (e.shiftKey && e.key === 'G')) { e.preventDefault(); $('#navGraph').click(); }
  else if ((e.ctrlKey || e.metaKey) && e.key === 'f' && !['input','textarea'].includes(document.activeElement.tagName.toLowerCase())) { e.preventDefault(); refs.search.focus(); }
});

// ---- Pull request status panel (read-only, first incremental step) ----
//
// A self-contained factory, not a singleton tied to the sidebar: it owns its
// own DOM subtree, its own manual-connect lifecycle, and takes its repository
// path and branch through callbacks instead of reading global `state`
// directly — so a later "Project Status" view can create one instance per
// repository (the parent, and one per submodule) just by pointing each at a
// different root element and a different {path, branch} pair, with no
// changes needed here. `pr_status` never receives or returns a token. The
// backend prefers the optional `gh` CLI, and on systems without it (notably
// managed Windows machines) uses GitHub's API with the HTTPS credential held
// by Git Credential Manager. Credentials remain entirely outside this DOM.
//
// Loading is independent of the rest of the repository UI: this never awaits
// anything the explorer/graph/commander views depend on, and nothing here
// blocks them — a slow or failed PR check only ever affects this one panel.
// Network access is deliberately explicit: opening the section only reveals
// a Connect button. A request is made only when the user presses Connect,
// Refresh, or Retry. There is no timer/polling, including while expanded.
const PR_STATE_LABELS = {
  loading: 'Checking pull request status…',
  superseded: 'Checking pull request status…', // a newer check already superseded this one; about to be replaced
  no_remote: 'No remote configured for this repository.',
  detached_head: 'HEAD is detached — not on a branch, so there is no branch to check for a pull request.',
  no_branch: 'No branch is currently checked out.',
  unsupported_provider: null, // uses the backend's own detail message verbatim
  auth_missing: null,
  api_error: null,
  no_open_pr: null, // built from result.branch + result.queried_repo
  no_upstream: null,
  partial_result: null, // built the same way, with an "incomplete" note
};
const { prCardHtml } = window.GitDrillDownPr;

function githubPullsBrowserUrl(queriedRepo) {
  const parts = String(queriedRepo || '').split('/');
  if (parts.length !== 3 || !parts.every(Boolean)) return '';
  const [host, owner, repo] = parts;
  if (!(host === 'github.com' || host === 'github' || host.startsWith('github.'))) return '';
  return `https://${host}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
}

function createPrStatusPanel(root, options) {
  let expanded = false;
  let generation = 0;
  let lastKey = null;

  // A short "what is this panel showing right now" line — the submodule's
  // name when the Submodule Branch Map is open, so it's unmistakable the PR
  // context follows the view and isn't the parent's.
  function contextHeaderHtml() {
    const title = options.getContextTitle?.();
    return title ? `<div class="pr-status-context">${esc(title)}</div>` : '';
  }

  // Point 2 of the report: outgoing ("this branch is the PR's head/source")
  // and incoming ("this branch is the PR's base/target") are two genuinely
  // different relationships — shown as two clearly, separately labeled
  // sections rather than one merged list, which is exactly how a real
  // incoming PR (this branch as someone else's *target*) went unnoticed
  // before: there was nowhere for it to be shown as a different kind of
  // result at all.
  function prDirectionSectionHtml(label, prs) {
    if (!prs.length) return '';
    const heading = `<div class="pr-status-direction-heading">${esc(label)}${prs.length > 1 ? ` (${prs.length})` : ''}</div>`;
    return heading + prs.map(prCardHtml).join('');
  }

  function manualRefreshHtml() {
    return '<div class="pr-status-manual"><span>Connected on demand · no background checks</span><button class="pr-status-retry" data-pr-status-action="refresh">Refresh</button></div>';
  }

  function renderConnectPrompt() {
    root.innerHTML = contextHeaderHtml() + '<div class="pr-status-empty pr-status-disconnected"><span>Check pull requests only when needed. No request runs in the background.</span><button class="pr-status-retry" data-pr-status-action="refresh">Check pull requests</button></div>';
  }

  function renderState(result) {
    const ctx = contextHeaderHtml();
    if (result.state === 'loading' || result.state === 'superseded') { root.innerHTML = ctx + '<div class="pr-status-loading"><i class="spinner"></i>Checking pull request status…</div>'; return; }
    const outgoing = result.outgoing_pull_requests || [];
    const incoming = result.incoming_pull_requests || [];
    if (result.state === 'ok' && (outgoing.length || incoming.length)) {
      const partialNote = result.partial ? '<div class="pr-status-partial">Not every related repository could be checked — there may be more.</div>' : '';
      root.innerHTML = ctx + manualRefreshHtml() + partialNote + prDirectionSectionHtml('Pull requests from this branch', outgoing) + prDirectionSectionHtml('Pull requests into this branch', incoming);
      return;
    }
    const message = PR_STATE_LABELS[result.state] || result.detail || 'Pull request status unavailable.';
    const where = result.queried_repo ? ` in <code>${esc(result.queried_repo)}</code>` : '';
    const branchCode = `<code>${esc(result.branch || 'this branch')}</code>`;
    let detail;
    if (result.state === 'no_open_pr') detail = `No open pull request for ${branchCode}${where}.`;
    else if (result.state === 'no_upstream') detail = `No open pull request for ${branchCode}${where}. This branch has no upstream set — push it and set an upstream so it can be matched to a PR.`;
    else if (result.state === 'partial_result') detail = `No open pull request found for ${branchCode}${where} — but not every related repository could be checked, so this may be incomplete.`;
    else detail = esc(message);
    const retryable = ['api_error', 'auth_missing', 'partial_result'].includes(result.state);
    const browserUrl = githubPullsBrowserUrl(result.queried_repo);
    const browserFallback = browserUrl && retryable ? `<button class="pr-open-link" data-open-url="${esc(browserUrl)}">Open pull requests in browser ↗</button>` : '';
    const actionLabel = result.state === 'auth_missing' ? 'Sign in & retry' : retryable ? 'Retry' : 'Refresh';
    const action = result.state === 'auth_missing' ? 'connect' : 'refresh';
    root.innerHTML = ctx + `<div class="pr-status-empty pr-status-${esc(result.state)}">${detail}<button class="pr-status-retry" data-pr-status-action="${action}">${actionLabel}</button>${browserFallback}</div>`;
  }

  function contextKey() {
    return `${options.getRepositoryPath() || ''}::${options.getBranch() || ''}::${options.getContextLabel?.() || ''}`;
  }

  async function load(interactiveAuth = false) {
    const repositoryPath = options.getRepositoryPath();
    const branch = options.getBranch();
    const context = options.getContextLabel?.() || null;
    lastKey = contextKey();
    if (!repositoryPath) { renderState({ state: 'no_repository', detail: 'No repository open.', outgoing_pull_requests: [], incoming_pull_requests: [] }); return; }
    const myGeneration = ++generation;
    renderState({ state: 'loading', outgoing_pull_requests: [], incoming_pull_requests: [] });
    if (!invoke) { renderState({ state: 'no_open_pr', branch, outgoing_pull_requests: [], incoming_pull_requests: [] }); return; }
    try {
      const result = await invoke('pr_status', { repositoryPath, branch: branch || null, context, interactiveAuth });
      if (myGeneration !== generation) return; // a newer load (or context change) superseded this one
      renderState(result);
    } catch (error) {
      if (myGeneration !== generation) return;
      renderState({ state: 'api_error', detail: String(error), pull_requests: [] });
    }
  }

  function setExpanded(next) {
    expanded = next;
    root.classList.toggle('collapsed', !expanded);
    if (expanded && lastKey !== contextKey()) renderConnectPrompt();
  }

  // A context change invalidates the displayed server result, but never starts
  // a replacement request. The user explicitly connects for the new branch.
  function refreshIfContextChanged() {
    const key = contextKey();
    if (key === lastKey) return;
    generation += 1; // ignore a response still in flight for the old context
    lastKey = null;
    if (expanded) renderConnectPrompt();
  }

  root.addEventListener('click', event => {
    const action = event.target.closest('[data-pr-status-action]')?.dataset.prStatusAction;
    if (action) load(action === 'connect');
  });
  root.addEventListener('click', event => {
    const details = event.target.closest('[data-open-check-url]');
    if (!details) return;
    const url = details.dataset.openCheckUrl;
    if (invoke) invoke('open_status_check_url', { url }).catch(error => status(window.GitDrillDownPr.checkLinkErrorMessage(error), 'error'));
    else window.open(url, '_blank', 'noopener');
  });
  root.addEventListener('submit', async event => {
    const form = event.target.closest('[data-pr-comment-form]');
    if (!form) return;
    event.preventDefault();
    const input = form.querySelector('textarea');
    const feedback = form.querySelector('[role="status"]');
    const button = form.querySelector('button[type="submit"]');
    const body = input.value.trim();
    if (!body) { feedback.textContent = 'Write a comment first.'; input.focus(); return; }
    if (!invoke) { feedback.textContent = 'Desktop app required.'; return; }
    button.disabled = true; input.disabled = true; feedback.textContent = 'Sending…';
    try {
      await invoke('post_pull_request_comment', { repositoryPath: options.getRepositoryPath(), pullRequestUrl: form.dataset.prUrl, body });
      input.value = ''; feedback.textContent = 'Comment sent.'; showOperationToast('Pull request comment sent.', 'success');
    } catch (error) {
      feedback.textContent = String(error); showOperationToast(`Comment was not sent: ${String(error)}`, 'error');
    } finally { button.disabled = false; input.disabled = false; }
  });

  return { setExpanded, refreshIfContextChanged, isExpanded: () => expanded };
}

// Message D, point 5: "Project pull request" always means the PARENT
// project and its own checked-out branch — never silently replaced by a
// submodule's just because its Branch Map happens to be open. (It used to
// follow state.submoduleGraph the same way the sidebar's own branch list
// incorrectly did — same root cause, same fix: never let a repository-
// sensitive panel default to "whatever's currently on screen" instead of
// an explicit, named repository.) The separate submodulePrStatusPanel
// below is where a submodule's own PR status actually lives now.
const mainPrStatusPanel = createPrStatusPanel(refs.prStatusPanel, {
  getRepositoryPath: () => state.repository?.path || null,
  getBranch: () => (state.repository && !state.repository.head_detached) ? (state.repository.current_branch || null) : null,
  getContextLabel: () => 'parent',
  getContextTitle: () => null,
});
refs.togglePrStatus.addEventListener('click', () => {
  const next = !mainPrStatusPanel.isExpanded();
  refs.prStatusArrow.classList.toggle('expanded', next);
  mainPrStatusPanel.setExpanded(next);
});
refs.prStatusPanel.addEventListener('click', event => {
  const link = event.target.closest('[data-open-url]');
  if (!link || link.disabled) return;
  const url = link.dataset.openUrl;
  if (invoke) invoke('open_external_url', { url }).catch(error => status(String(error), 'error'));
  else window.open(url, '_blank', 'noopener');
});

// A separate, clearly-labeled section for the currently-open submodule's
// own PR status — only ever visible while state.submoduleGraph is set (see
// renderSubmodulePrHeading, called from render()). A detached submodule
// reports no branch here (getBranch returns null), which the existing
// panel/backend already render as an explicit "detached HEAD, no PR"
// state rather than silently showing nothing.
const submodulePrStatusPanel = createPrStatusPanel(refs.submodulePrStatusPanel, {
  getRepositoryPath: () => state.submoduleGraph?.repository?.path || null,
  getBranch: () => (state.submoduleGraph && !state.submoduleGraph.repository.head_detached) ? (state.submoduleGraph.repository.current_branch || null) : null,
  getContextLabel: () => (state.submoduleGraph ? `submodule:${state.submoduleGraph.name}` : 'none'),
  getContextTitle: () => null,
});
refs.toggleSubmodulePrStatus.addEventListener('click', () => {
  const next = !submodulePrStatusPanel.isExpanded();
  refs.submodulePrStatusArrow.classList.toggle('expanded', next);
  submodulePrStatusPanel.setExpanded(next);
});
refs.submodulePrStatusPanel.addEventListener('click', event => {
  const link = event.target.closest('[data-open-url]');
  if (!link || link.disabled) return;
  const url = link.dataset.openUrl;
  if (invoke) invoke('open_external_url', { url }).catch(error => status(String(error), 'error'));
  else window.open(url, '_blank', 'noopener');
});

if (!invoke) {
  refs.browserNotice.hidden = false;
  if (new URLSearchParams(location.search).has('demo')) Object.assign(state, previewData);
}
renderRecentRepos();
render();
// Mark the shell ready now. Its non-blocking visual exit never delays build
// info, repository opening, status scans, network requests or user actions.
window.GitDrillDownStartup?.ready();
if (invoke) invoke('build_info').then(sha => { $('#buildInfo').textContent = `build ${sha}`; }).catch(() => {});
if (invoke && recentRepos.length) setTimeout(checkRecentFolders, 1000);

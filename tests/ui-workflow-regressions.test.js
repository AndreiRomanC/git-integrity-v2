const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend/index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'frontend/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'frontend/styles.css'), 'utf8');
const repository = fs.readFileSync(path.join(root, 'src-tauri/src/repository.rs'), 'utf8');

test('Clean checkout confirms embedded-repository removal without an extra force mode', () => {
  const action = app.match(/async function restoreExactCheckpointFromGraphCommit\([^]*?\n}/)[0];
  assert.match(action, /discards staged and unstaged local edits/);
  assert.match(action, /including nested Git repositories and their local-only commits/);
  assert.match(action, /including ignored files inside them/);
  assert.match(action, /Other ignored build artifacts are not removed/);
  assert.match(action, /nothing is changed on the server/);
  assert.equal((action.match(/customConfirm\(/g) || []).length, 1);
  assert.match(action, /if \(!ok\) return;[\s\S]*?await invoke/);
});

test('slow backend round trips are measured without logging command arguments', () => {
  assert.match(app, /const SLOW_INVOKE_LOG_THRESHOLD_MS = 250/);
  assert.match(app, /if \(command === 'frontend_perf_log' \|\| command === 'comparison_diagnostic_log'\) return pending/);
  assert.match(app, /if \(elapsedMs >= SLOW_INVOKE_LOG_THRESHOLD_MS\) jsPerfLog\(`invoke\(\$\{command\}\) SUCCESS`, elapsedMs\)/);
  assert.match(app, /jsPerfLog\(`invoke\(\$\{command\}\) \$\{blocked \? 'BLOCKED' : 'ERROR'\}`, performance\.now\(\) - startedAt\)/);
  const invokeTiming = app.match(/const startedAt = performance\.now\(\);[\s\S]*?return Promise\.resolve\(pending\)\.then\([\s\S]*?\n  \}\);/)?.[0] || '';
  assert.doesNotMatch(invokeTiming, /JSON\.stringify\(args\)|\$\{args\}/);
});

test('Terminal is the first default command panel and has an explicit close button', () => {
  const terminalTab = html.indexOf('data-mode="console"');
  const actionsTab = html.indexOf('data-mode="commands"');
  const savedTab = html.indexOf('data-mode="saved"');
  assert.ok(terminalTab >= 0 && terminalTab < actionsTab);
  assert.ok(savedTab > actionsTab);
  assert.match(html, /id="closeCommandPalette"[^>]*>×<\/button>/);
  assert.match(html, /id="commandModeOptions"/);
  assert.match(app, /function openCommandPalette\(\)[\s\S]*?setConsoleMode\(state\.consoleMode \|\| 'console'\)/);
  const openPaletteBody = app.match(/function openCommandPalette\(\) \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.doesNotMatch(openPaletteBody, /setCommandInputValue\(''\)/);
});

test('Add submodule starts at the Vitesco engineering namespace', () => {
  assert.match(app, /const defaultSubmoduleUrl = '\.\.\/\.\.\/eng\/'/);
  assert.match(app, /setSelectionRange\(defaultSubmoduleUrl\.length, defaultSubmoduleUrl\.length\)/);
  assert.match(html, /PORTABLE REPOSITORY URL/);
  assert.match(html, /Use <code>\.\.\/\.\.\/ORG\/REPO<\/code>/);
});

test('Add submodule can browse GitHub Enterprise modules without changing the manual flow', () => {
  assert.match(html, /id="browseSubmoduleRepository"[^>]*>Browse…<\/button>/);
  assert.match(html, /id="submoduleBrowserDialog"/);
  assert.match(html, /GITHUB ENTERPRISE · ENG/);
  assert.match(app, /invoke\('search_github_modules', \{ repositoryPath, query, limit: 25, interactiveAuth \}\)/);
  assert.match(app, /const submoduleBrowserRefCache = new Map\(\)/);
  assert.match(app, /function filterLoadedSubmoduleRefs/);
  assert.match(app, /cachedSubmoduleRefs\(repo\)/);
  assert.match(app, /submoduleRefQueryLooksLikeSha/);
  assert.match(app, /invoke\('github_module_refs', \{ repositoryPath: state\.repository\.path, owner: repo\.owner \|\| 'eng', repositoryName: repo\.name, query: trimmedQuery, limit: trimmedQuery \? 180 : null \}\)/);
  assert.match(app, /refs\.submoduleUrl\.value = repo\.portable_url/);
  assert.match(app, /initialRevision: selected\.revision \|\| null/);
  assert.match(app, /resetSubmoduleBrowseSelection\(\); if \(!refs\.submoduleName\.dataset\.edited\)/);
});

test('GitHub module search offers an explicit GCM sign-in retry only after an authentication error', () => {
  assert.match(html, /id="submoduleBrowserAuth"[^>]*hidden/);
  assert.match(html, /id="connectSubmoduleBrowser"[^>]*>Connect to github\.vitesco\.io…<\/button>/);
  assert.match(app, /function submoduleBrowserNeedsAuthentication\(error\)/);
  assert.match(app, /refs\.submoduleBrowserAuth\.hidden = !\(interactiveAuth \|\| submoduleBrowserNeedsAuthentication\(error\)\)/);
  assert.match(app, /refs\.connectSubmoduleBrowser\.addEventListener\('click', \(\) => searchSubmoduleRepositories\(true\)\)/);
  assert.match(app, /const submoduleBrowserRepositoryCache = new Map\(\)/);
  assert.match(app, /searchSubmoduleRepositories\(false, \{ allowCache: true \}\)/);
  assert.match(app, /recent result\. Search again to refresh/);
  assert.match(css, /\.submodule-browser-auth\[hidden\] \{ display: none; \}/);
});

test('pull request checks authenticate explicitly once and reuse the shared session', () => {
  assert.match(app, /Check pull requests only when needed/);
  assert.match(app, />Check pull requests<\/button>/);
  assert.doesNotMatch(app, />Connect to GitHub<\/button>/);
  assert.match(app, /invoke\('pr_status', \{ repositoryPath, branch: branch \|\| null, context, interactiveAuth \}\)/);
  assert.match(app, /load\(action === 'connect'\)/);
});

test('submodule browser keeps long repository URLs and revision names readable', () => {
  assert.match(css, /\.submodule-repo-row \{[^}]*grid-template-areas: "identity action" "url url"/);
  assert.match(css, /\.submodule-repo-row code \{[^}]*overflow-wrap: anywhere/);
  assert.match(css, /\.submodule-browser-row \{[^}]*flex: 0 0 auto/);
  assert.match(css, /\.submodule-ref-main \{[^}]*height: auto;[^}]*margin: 0/);
  assert.match(css, /\.submodule-ref-row \.submodule-ref-title strong \{[^}]*overflow-wrap: anywhere/);
  assert.doesNotMatch(app, /repo\.description \|\| repo\.full_name/);
});

test('dirty-only submodules cannot remain falsely staged in the parent project', () => {
  const flush = app.match(/async function flushOneBatch\(options\) \{([\s\S]*?)\n\}\n\n\/\/ Call this before/)?.[1] || '';
  assert.match(flush, /stageResult = await invoke\('stage_files'/);
  assert.match(flush, /stageResult\?\.skipped_dirty_submodules \|\| \[\]/);
  assert.match(flush, /if \(change\) change\.staged = false/);
  assert.match(flush, /await requestRepositoryStatusRefresh\(repositoryPath, \{[\s\S]*?reason: 'skipped-dirty-submodule'/);
  assert.match(flush, /commit the internal files there first/);
  assert.match(app, /if \(!files\.length\) \{[\s\S]*?Nothing is staged[\s\S]*?return;/);
  assert.match(app, /Submodule version staged/);
  assert.match(app, /Submodule changed/);
});

test('Vitesco browser URLs are suggested as portable gitmodules URLs', () => {
  assert.match(app, /function portableSubmoduleUrl\(url\)/);
  assert.match(app, /return `\.\.\/\.\.\/\$\{match\[1\]\}\/\$\{match\[2\]\}`/);
  assert.match(app, /Portable \.gitmodules URL for submodule/);
});

test('cancelling a child branch or tag dialog preserves the submodule version selector', () => {
  assert.doesNotMatch(app, /const entry = submoduleMenuEntry;\s*refs\.submoduleMenu\.hidden = true;\s*if \(versionFilter === 'tag'\)/);
  assert.match(app, /const childActionOpen = refs\.newBranchDialog\.open \|\| \$\('#newTagDialog'\)\.open/);
  assert.match(app, /if \(!childActionOpen && !refs\.submoduleMenu\.hidden/);
});

test('slow Git actions expose progress on the exact button that was pressed', () => {
  assert.match(app, /function beginButtonOperation\(button, label\)[\s\S]*?button\.disabled = true;[\s\S]*?aria-busy[\s\S]*?spinner/);
  assert.match(app, /switchSubmoduleVersion\(row\.dataset\.revision, row\.dataset\.versionKind, row\.dataset\.name, button\)/);
  assert.match(app, /const finishButton = beginButtonOperation\(button, 'Switching…'\)/);
  assert.match(app, /async function refreshRepository\(button = null\)/);
  assert.match(app, /const finishButton = beginButtonOperation\(button, 'Refreshing…'\)/);
  assert.match(app, /Refreshing repository from disk…/);
  assert.match(app, /Repository refreshed — \$\{state\.commits\.length\} commits loaded\./);
  assert.match(html, /Refresh repository from disk — re-read branches, commits and working tree status; does not fetch from the server/);
  assert.match(app, /finally \{ finishButton\(\); \}/);
});

test('top bar has a safe project fetch that updates parent and submodule refs without pulling', () => {
  assert.match(html, /id="fetchProject"/);
  assert.match(html, /Fetch parent repository and initialized submodules — safe update only, no pull, checkout or branch change/);
  assert.match(app, /'fetch_project'/);
  assert.match(app, /async function fetchProjectAndSubmodules\(button = null\)/);
  assert.match(app, /invoke\('fetch_project', \{ repositoryPath \}\)/);
  assert.match(app, /Parent updated/);
  assert.match(app, /submodule\$\{result\.submodules_total === 1 \? '' : 's'\} fetched/);
  assert.match(app, /id: 'fetch-project'/);
  assert.match(app, /id: 'init-update-submodules'/);
  assert.match(app, /git submodule update --init --recursive/);
  assert.match(css, /\.repo-picker \{ flex: 0 1 350px;/);
});

test('sidebar branches support explicit Cmd/Ctrl multi-selection before comparison', () => {
  assert.match(app, /branchCompareSelection: null/);
  assert.match(app, /function toggleBranchCompareSelection\(branchName\)/);
  assert.match(app, /event\.metaKey.*event\.ctrlKey/);
  assert.match(app, /data-run-branch-compare/);
  assert.match(app, /async function runSelectedBranchCompare\(\)/);
  assert.match(app, /await openGraphBranchCompare\(leftRef, rightRef\)/);
  assert.match(app, /must never checkout or run Git merely/);
  assert.match(css, /\.branch-row\.compare-selected/);
  assert.match(css, /\.branch-compare-selection/);
});

test('fast repository open keeps folder navigation filesystem-only until the first status scan completes', () => {
  assert.match(app, /async function openDirectory\(path, options = \{\}\)/);
  assert.match(app, /if \(!state\.statusReady && !options\.force && !options\.invalidateGit\) \{/);
  assert.match(app, /return paintDirectoryFast\(path, requestId\)/);
  assert.match(app, /completeRepositoryOpenStatus\(data\.repository\.path, generation, openStarted\)/);
  assert.match(app, /await openDirectory\(state\.currentPath, \{ force: true \}\)/);
  assert.match(app, /completeRepositoryOpenStatus finishes, it reloads the \*current\* folder/);
});

test('UTRUD can be launched for any selected folder, not only folders named r', () => {
  assert.match(app, /data-detail-action="utrud"/);
  assert.match(app, /Launches UTRUD with this folder path/);
  assert.doesNotMatch(app, /entry\.name === 'r'/);
  assert.doesNotMatch(app, /currentPath\.split\('\/'\)\.filter\(Boolean\)\.at\(-1\) !== 'r'/);
  assert.match(app, /runUtrud\(\{ kind: 'folder', name, relative_path: state\.currentPath \}\)/);
  assert.match(html, /Launch UTRUD for the current folder/);
});

test('details panel extracts spec ids from loaded commit text and shows compact submodule repository links', () => {
  assert.match(app, /const SPEC_ID_PATTERN =/);
  assert.match(app, /function extractSpecIds\(text = ''\)/);
  assert.match(app, /\[A-Z0-9\]\{8\}\\\.\[A-Z0-9\]\{3\}/);
  assert.match(app, /matchAll\(SPEC_ID_PATTERN\)\]\.map\(match => match\[1\]\)/);
  assert.match(app, /function specDetailRows\(\.\.\.texts\)/);
  assert.match(app, /specDetailRows\(entry\.last_commit_subject\)/);
  assert.match(app, /specDetailRows\(entry\.submodule_commit_subject, \.\.\.\(entry\.submodule_commit_tags \|\| \[\]\)\)/);
  assert.match(app, /entry\.submodule_commit_tags\?\.length/);
  assert.match(app, /function tagListHtml\(tags = \[\]\)/);
  assert.match(app, /function submoduleRepositoryLinkHtml\(entry\)/);
  assert.match(app, /function submoduleRepositoryRowsHtml\(entry\)/);
  assert.match(app, /return `<span>Remote<\/span><strong>\$\{remote\}<\/strong>`/);
  assert.doesNotMatch(app, /<span>GitHub<\/span>/);
  assert.match(app, /class="submodule-repository-link"/);
  assert.match(app, /entry\.submodule_web_url/);
  assert.match(app, /event\.target\.closest\('\.submodule-repository-link'\)/);
  assert.match(css, /\.spec-list code/);
  assert.match(css, /\.submodule-repository-link/);
});

test('folder and submodule notes stay outside Git and are rendered from an in-memory map', () => {
  assert.match(app, /drillDownNotes: \{\}/);
  assert.match(app, /function ensureDrillDownNotesLoaded\(repositoryPath, force = false\)/);
  assert.match(app, /if \(!force && state\.drillDownNotesRepositoryPath === repositoryPath\) return;/);
  assert.match(app, /invoke\('load_drill_down_notes', \{ repositoryPath \}\)/);
  assert.match(app, /function noteForPath\(path\)/);
  assert.match(app, /function entrySupportsPersonalNote\(entry\)/);
  assert.match(app, /\['folder', 'submodule'\]\.includes\(entry\.kind\)/);
  assert.match(app, /function entryHasPersonalNote\(entry\)/);
  assert.match(app, /function renderPersonalNoteSection\(entry\)/);
  assert.match(app, /NOTES/);
  assert.doesNotMatch(app, /PERSONAL NOTE/);
  assert.match(app, /invoke\('set_drill_down_note', \{ repositoryPath: state\.repository\.path, relativePath: entry\.relative_path, note: text \}\)/);
  assert.match(app, /invoke\('delete_drill_down_note', \{ repositoryPath: state\.repository\.path, relativePath: entry\.relative_path \}\)/);
  assert.match(app, /class="personal-note-dot"/);
  assert.match(css, /\.personal-note-section/);
  assert.match(css, /\.personal-note-header \{ display: flex;/);
});

test('deleted tracked paths render without trying to stat a path that no longer exists', () => {
  assert.match(app, /\['deleted', 'deleted-folder', 'deleted-submodule'\]\.includes\(state\.selectedEntry\?\.kind\)/);
  assert.match(app, /Deleted tracked file/);
  assert.match(app, /Deleted tracked folder/);
});

test('Explorer marks paths preserved in a stash without hiding their current Git state', () => {
  assert.match(app, /if \(entry\.stashed\) addState\('stash'/);
  assert.match(app, /states\.length > 1/);
  assert.match(app, /primaryState = states\.find\(item => !\['stash', 'unpushed'\]\.includes\(item\.code\)\)/);
  assert.match(app, /git-badge-tray/);
  assert.match(css, /\.git-code-badge\.stashed/);
});

test('Git column separates compact file change codes from staging and other facts', () => {
  assert.match(app, /M: \{ code: 'M', label: 'Modified'/);
  assert.match(app, /'\?\?': \{ code: '\?', label: 'Untracked'/);
  assert.match(app, /A: \{ code: 'A', label: 'Added'/);
  assert.match(app, /function entryGitSummary\(entry\)/);
  assert.match(app, /if \(entry\.status === 'A'\) return entry\.staged === true \? 'Added · Staged' : 'Added';/);
  assert.match(app, /<span>Git<\/span><strong>\$\{esc\(entryGitSummary\(entry\)\)\}<\/strong>/);
  assert.match(app, /entry\.kind !== 'submodule' && entry\.unpushed/);
  assert.match(app, /if \(!states\.length\) addState\('tracked', 'Tracked'/);
  assert.match(app, /const content = primary \+ \(staged/);
});

test('brand-new untracked files and folders are labelled as new items in Explorer and details', () => {
  assert.match(app, /function untrackedItemLabel\(entry\)/);
  assert.match(app, /if \(entry\.kind === 'folder'\) return 'New folder';/);
  assert.match(app, /return 'New file';/);
  assert.match(app, /entryKindHint\(entry\)/);
  assert.match(app, /function changeDisplayState\(change, submoduleRoots = new Set\(knownSubmodulePaths\(\)\)\)/);
  assert.match(app, /if \(change\.status === '\?\?'\) return 'New file';/);
  assert.match(app, /if \(change\.status === 'A'\) return change\.staged \? 'Staged new file' : 'New file';/);
  assert.match(app, /This item is new on disk\. Stage it to include it in the next commit\./);
  assert.match(app, /\$\{untrackedItemLabel\(entry\)\} — not tracked yet/);
  assert.match(app, /entry\.status \|\| !entry\.tracked \? '<button data-detail-action="commit">Commit this item<\/button>'/);
});

test('a submodule row shows its attached branch or detached state, only when actually checked', () => {
  // Must never guess: a clean, fully-synced submodule skips the check
  // entirely (submodule_checked stays false) to avoid opening every
  // submodule's repository on every folder listing — this function must
  // fall back to the generic hint rather than claim "detached". A
  // registered-but-not-initialized submodule is the one exception because
  // that answer comes from a cheap `.git` existence check, not opening the
  // submodule repository.
  assert.match(app, /function submoduleHeadHint\(entry\) \{\s*if \(entry\.submodule_initialized === false\) return entry.status_known === false \? 'Submodule' : 'Submodule · no checkout';\s*if \(!entry\.submodule_checked\) return 'Submodule';/);
  assert.match(app, /entry\.submodule_current_branch \? `Submodule · \$\{entry\.submodule_current_branch\}` : 'Submodule · detached HEAD'/);
  assert.match(app, /if \(entry\.kind === 'submodule'\) return submoduleHeadHint\(entry\);/);
  assert.match(app, /entry-hint">\$\{esc\(entryKindHint\(entry\)\)\}/);
  assert.match(app, /function submoduleCheckoutBadgeHtml\(entry\)/);
  assert.match(app, /On branch ·/);
  assert.match(app, /Detached HEAD/);
  assert.match(app, /data-detail-action="subinit"/);
  assert.match(app, /async function initializeSubmodule\([\s\S]*?const repositoryPath = state\.repository\.path;[\s\S]*?invoke\('init_submodule', \{ repositoryPath, relativePath: entry\.relative_path \}\)/);
  assert.match(app, /entry\.submodule_initialized === false[\s\S]*?Initialize submodule/);
});

test('Explorer submodule navigation stays one coherent folder load', () => {
  // The fast-paint/background-scan experiment made Windows navigation feel
  // flickery and sometimes looked like the submodule had not opened. A
  // submodule folder click should go through the same load_directory path as
  // a normal folder, relying on the backend cache instead of a multi-phase
  // frontend repaint.
  assert.match(app, /const EXPLORER_DOUBLE_CLICK_MS = 800/);
  assert.doesNotMatch(app, /invoke\('submodule_folder_status'/);
  assert.doesNotMatch(app, /invoke\('submodule_navigation_status'/);
});

test('Reset to upstream is reachable for a submodule that is only dirty, not just ahead/behind', () => {
  // submodule_is_dirty is already computed by load_directory for this exact
  // row whenever there was anything to explain — reused here instead of a
  // second, new check, and only meaningful for whichever branch is actually
  // the active checkout right now.
  assert.match(app, /dirty: item\.current && !!submoduleMenuEntry\?\.submodule_is_dirty/);
});

test('a submodule row does not show a generic action next to its identically-behaving dedicated one', () => {
  // "View history"/"Open on server" and "Submodule Branch Map"/"Open
  // submodule repository ↗" call the exact same function with the exact
  // same arguments for a submodule entry — report: two buttons doing one
  // thing is confusing, keep only the more specifically labeled one.
  assert.match(app, /entry\.kind === 'submodule' \? '' : '<button data-detail-action="server">Open on server ↗<\/button>'/);
  assert.match(app, /entry\.kind === 'submodule' \? '' : '<button data-detail-action="history">View history<\/button>'/);
});

test('a selected submodule can be promoted to the normal full repository context', () => {
  assert.match(app, /function openSubmoduleAsFullRepository\(entry, button = null, options = \{\}\)/);
  assert.match(app, /invoke\('resolve_submodule_repository', \{ repositoryPath: parentRepository\.path, relativePath: entry\.relative_path \}\)/);
  assert.match(app, /openRepositoryFast\(target\.path, \{[\s\S]*?origin:/);
  assert.match(app, /The parent gitlink was not changed/);
  assert.match(app, /data-detail-action="subopenfull"[\s\S]*?Open as Full Repository/);
  assert.match(html, /id="parentRepositoryButton"/);
  assert.match(app, /refs\.parentRepositoryButton\.addEventListener\('click'/);
  assert.match(app, /openRepositoryFast\(origin\.parentPath, \{ reopenPath: parentPathOf\(origin\.submodulePath\) \}\)/);
  assert.match(app, /Submodule of \$\{origin\.parentName\}/);
  assert.match(css, /\.parent-repository-button/);
  assert.match(css, /\.recent-repo-btn\.submodule-recent/);
  assert.match(css, /\.recent-repos-bar \{[^}]*height: 24px/);
  assert.match(css, /\.recent-repo-btn \{[^}]*max-width: 156px/);
  assert.match(css, /button\[data-detail-action="subopenfull"\] \{ flex: 1 1 100%;/);
  assert.doesNotMatch(css, /button\[data-detail-action="subopenfull"\]::before/);
});

test('the footer stays one-line while double-click exposes complete Git command results', () => {
  assert.match(app, /function status\(message, kind = ''\) \{[\s\S]*?if \(kind !== 'busy'\) refreshCommandHint\(\);/);
  assert.match(app, /async function refreshCommandHint\(\)[\s\S]*?invoke\('active_git_commands'\)/);
  assert.match(app, /footerRunningCommands = commands\.filter\(entry => entry\.running\)/);
  assert.match(app, /const running = currentFooterGitCommand\(\)/);
  assert.doesNotMatch(app, /commands\.find\(entry => entry\.running\) \|\| commands\[0\]/, 'a completed command must stay in double-click history, not masquerade as current footer activity');
  assert.match(app, /generation !== commandHintRefreshGeneration/);
  assert.match(app, /refs\.statusCommandHint\.textContent = `\$\{GitActivity\.clock\(running\.started_at_ms\)\} · \$\{running\.repo_hint\}: \$\{running\.command\}/);
  assert.match(app, /if \(inFlightBackendRequests \|\| footerRunningCommands\.length \|\| refs\.statusDot\.classList\.contains\('busy'\)\) refreshCommandHint\(\)/);
  assert.match(app, /footerStatusResetTimer = setTimeout\([\s\S]*?7_000/);
  assert.match(app, /if \(changedContext\) resetFooterForContextChange\(\)/);
  assert.match(app, /refs\.statusFooter\.addEventListener\('dblclick', openCommandHistoryDialog\)/);
  assert.match(html, /id="commandHistoryDialog"/);
  assert.match(html, /id="statusCommandHint"/);
  assert.match(app, /function commandHistoryRowHtml\(entry\) \{[\s\S]*?entry\.stdout[\s\S]*?entry\.stderr[\s\S]*?entry\.error/);
  assert.match(app, /commandDurationText\(entry\)/);
  assert.match(css, /\.command-history-command \{[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere;[^}]*user-select: text/);
  assert.match(css, /#statusText \{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap/);
});

test('large Git errors stay inside the status footer instead of covering the application', () => {
  assert.match(app, /const compactMessage = fullMessage\.replace\(\/\\s\+\/g, ' '\)\.trim\(\)/);
  assert.match(app, /refs\.statusText\.title = fullMessage !== compactMessage/);
  assert.match(css, /#statusFooter \{[^}]*overflow: hidden/);
  assert.match(css, /#statusText \{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap/);
  assert.match(css, /\.operation-toast \{[^}]*max-height:[^}]*overflow: auto;[^}]*overflow-wrap: anywhere/);
});

test('stash and scoped commit are item-detail actions, not crowded toolbar actions', () => {
  // These actions depend on the selected file/folder/submodule. Keeping them
  // in the header made the scope unclear and pushed the toolbar outside the
  // page; they now live in the right-side details panel.
  assert.match(app, /refs\.commitScope\.hidden = true;/);
  assert.match(app, /\$\('#stashWork'\)\.hidden = true;/);
  assert.match(app, /data-detail-action="stashwork"/);
  assert.match(app, /data-detail-action="commit"/);
});

test('stashed paths are shown as compact Git-column state, not beside the folder name', () => {
  assert.doesNotMatch(app, /entry\.stashed \? `<b class="inline-stash-badge"/);
  assert.match(app, /if \(entry\.stashed\) addState\('stash'/);
});

test('the version selector\'s own Push button reuses the real push flow, not a second one, and never leaks the menu underneath it', () => {
  // data-push-version just names the active branch that submoduleMenuEntry
  // already is — no per-row data needed, unlike data-reset-upstream.
  assert.match(app, /refs\.submoduleVersions\.querySelectorAll\('\[data-push-version\]'\)\.forEach\(button => button\.addEventListener\('click', event => \{[\s\S]*?pushSubmodule\(submoduleMenuEntry\)/);
  // Its preview/confirm dialog is a *child* of the version selector exactly
  // like the New branch/New tag dialogs already were — without this, any
  // click inside it (Cancel included) would hide the menu underneath before
  // the dialog itself even closes, the same bug class the branch/tag dialog
  // fix already covered once.
  assert.match(app, /const childActionOpen = refs\.newBranchDialog\.open \|\| \$\('#newTagDialog'\)\.open \|\| \$\('#submodulePublishDialog'\)\.open;/);
  // A successful push makes the menu's own displayed data (e.g. "N commits
  // to push") stale; when it was launched from that menu, refresh it instead
  // of leaving stale rows underneath the push dialog.
  assert.match(app, /const menuWasOpenForEntry = !refs\.submoduleMenu\.hidden && submoduleMenuEntry\?\.relative_path === entry\.relative_path;/);
  assert.match(app, /await refreshSubmoduleMenu\(\);/);
});

test('branches containing a detached commit render as a compact bounded list', () => {
  assert.match(css, /\.version-containing-branches \{[^}]*display: flex/);
  assert.match(css, /\.version-containing-branches \{[^}]*flex-direction: column/);
  assert.match(css, /\.version-containing-group h5/);
  assert.match(css, /\.version-containing-branch \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto/);
  assert.match(css, /\.version-containing-branch strong \{[^}]*text-overflow: ellipsis/);
});

test('clone is reachable outside the empty state and sends explicit clone options', () => {
  assert.match(html, /id="repoPickerMenu"/, 'repository picker must offer a compact menu while a repository is already open');
  assert.match(html, /id="repoMenuClone"/, 'repository picker menu must include Clone');
  assert.match(html, /id="cloneBranch"/, 'clone dialog should support an optional branch');
  assert.match(html, /id="cloneRecurseSubmodules"/, 'clone dialog should make recursive submodule init an explicit opt-in');
  assert.match(app, /\$\('#repoMenuClone'\)\.addEventListener\('click', \(\) => \{ closeRepoPickerMenu\(\); openCloneDialog\(\); \}\)/);
  assert.match(app, /invoke\('clone_repository', \{ url, parentPath, folderName, branch: branch \|\| null, recurseSubmodules \}\)/);
});

test('App actions can find and mark the shared base via visible git commands', () => {
  assert.match(app, /id: 'branch-start'/);
  assert.match(app, /git merge-base HEAD \$\{baseRef\}/);
  assert.match(app, /git show --no-patch --decorate --date=short --stat \$\{sha\}/);
  assert.match(app, /branchStartMarker/);
  assert.match(app, /is-command-branch-start/);
});

test('Saved actions keep presets in their own tab and personal shortcuts open for review', () => {
  assert.match(html, /data-mode="saved"/);
  assert.match(html, /Saved actions/);
  assert.match(html, /id="commandAddSaved"/);
  assert.match(html, /Save action/);
  assert.match(app, /SAVED_ACTIONS_KEY/);
  assert.match(app, /DEFAULT_SAVED_ACTIONS/);
  assert.match(app, /git-drilldown-seeded-saved-actions-v3/);
  assert.match(app, /Submodule update --init --recursive/);
  assert.match(app, /git submodule sync --recursive/);
  assert.match(app, /git submodule update --init --recursive/);
  assert.match(app, /git submodule status --recursive/);
  assert.match(app, /DANGER: clean workspace to current HEAD\/checkpoint/);
  assert.match(app, /git reset --hard HEAD/);
  assert.match(app, /git clean -fd -- :\//);
  assert.match(app, /git submodule update --init --recursive --force/);
  assert.match(app, /git submodule foreach --recursive "git reset --hard HEAD"/);
  assert.match(app, /Dangerous saved action/);
  assert.match(app, /skipDestructiveConfirm/);
  assert.match(app, /Compare branch with origin\/main/);
  assert.match(app, /git diff --stat origin\/main\.\.\.HEAD/);
  assert.match(app, /git diff --name-status origin\/main\.\.\.HEAD/);
  assert.match(app, /git log --oneline --decorate --left-right origin\/main\.\.\.HEAD/);
  assert.match(app, /Pre-merge check: origin\/main into current branch/);
  assert.match(app, /git fetch --all --prune/);
  assert.match(app, /git log --oneline --decorate --left-right --cherry-pick origin\/main\.\.\.HEAD/);
  assert.match(app, /git diff --submodule=log origin\/main\.\.\.HEAD/);
  assert.match(app, /git merge-tree --write-tree HEAD origin\/main/);
  assert.match(app, /function renderSavedActions/);
  assert.match(app, /function addOrEditSavedAction/);
  assert.match(app, /function runSavedAction/);
  assert.match(app, /commands to run/i);
  assert.match(app, /state\.savedActions\.forEach/);
  assert.match(app, /if \(ConsoleTools\.isPreset\(action, DEFAULT_SAVED_ACTIONS\)\) return;/);
  assert.match(app, /source: 'personal'[\s\S]*?setConsoleMode\('saved'\)/);
  assert.match(html, /id="actionEditor"/);
  assert.match(html, /textarea id="actionCommands"/);
  assert.match(app, /data-saved-run/);
  assert.match(app, /saved-run-primary/);
  assert.match(css, /danger-saved-action/);
  assert.match(css, /danger-run-primary/);
  assert.match(app, /addOrEditSavedAction\(Number\(item\.dataset\.savedIndex\)\)/);
  assert.doesNotMatch(app.slice(app.indexOf('function addOrEditSavedAction'), app.indexOf('async function deleteSavedAction')), /customPrompt|runSavedAction\(/);
  assert.match(css, /\.saved-command-actions \.saved-run-primary/);
});

test('publish indicator surfaces ahead and behind, not only outgoing commit count', () => {
  assert.match(app, /function publishAheadBehindText\(info\)/);
  assert.match(app, /function publishRemoteAheadWarningHtml\(publish\)/);
  assert.match(app, /new remote branch/);
  assert.match(app, /\$\{ahead\} ahead \/ \$\{behind\} behind/);
  assert.match(app, /Everything is on the server · \$\{comparison\}/);
  assert.match(app, /local commit\$\{outgoingCount === 1 \? '' : 's'\} to publish · \$\{comparison\}/);
  assert.match(app, /has \$\{behind\} commit\$\{behind === 1 \? '' : 's'\} you do not have locally/);
  assert.match(app, /publishRemoteAheadWarningHtml\(state\.publish\) \+ publishSubmoduleRisksHtml/);
});

test('Publish dialog defaults to Fast publish and still asks for confirmation before skipping the submodule safety check', () => {
  assert.match(html, /id="publishFastMode" checked/);
  assert.doesNotMatch(html, /id="publishSafeMode" checked/);
  assert.match(app, /if \(refs\.publishFastMode\) refs\.publishFastMode\.checked = true;/);
  assert.match(repository, /skip_submodule_safety\.unwrap_or\(false\)/, 'omitting the backend flag must still default to Safe');
  assert.match(app, /skipSubmoduleSafety: !!refs\.publishFastMode\?\.checked/);
  assert.match(app, /if \(commitMode !== 'combine_only' && skipSubmoduleSafety && !overrideUnpushedSubmodules\) \{/);
  assert.match(app, /await customConfirm\(\s*\n\s*'Fast publish skips the submodule safety check and its fetches/);
  assert.match(html, /id="publishSafetyExplanation"/);
  assert.match(app, /checks added or updated submodule pointers across the outgoing commits, including intermediate versions\./);
  assert.match(html, /if fetch fails, saved local remote refs are used/);
  assert.match(html, /A tag alone does not establish availability for this check/);
  assert.match(html, /The safety check does not push submodules, update their checked-out files, merge, stage or commit/);
  assert.match(app, /Same normal push, without the submodule safety check or its fetches\./);
  assert.match(app, /Fast publish is not a force push\./);
  assert.match(app, /invoke\('publish_branch', \{ repositoryPath, branch: publish\.branch, remote: publish\.remote, username: request\.username, accessToken: request\.accessToken, uptoCommit: combined \? '' : request\.uptoCommit, overrideUnpushedSubmodules, skipSubmoduleSafety, credentialWait: credentials\.channel \}\)/);
});

test('opening Publish resets Fast as the UI default without starting a push', async () => {
  const vm = require('node:vm');
  let opened = 0, refreshed = 0;
  const refs = { publishFastMode: { checked: false }, publishBranch: {}, publishRemote: {},
    publishDialog: { showModal() { opened++; } } };
  const context = { refs, publishInFlight: false, state: { repository: { path: '/fixture' }, remotes: [{ name: 'origin' }], branches: [{ name: 'main', current: true }] },
    blockDetachedHeadWork: () => false, invoke() { assert.fail('must not push or run preflight when selecting the default'); },
    esc: String, document: { querySelector: () => ({}) }, $: () => ({}),
    updatePublishModeUi() { assert.equal(refs.publishFastMode.checked, true); },
    async refreshPublish() { refreshed++; } };
  vm.runInNewContext(app.match(/async function openPublish\([^\n]*\) \{[\s\S]*?\n\}/)[0], context);
  await context.openPublish();
  refs.publishFastMode.checked = false;
  context.state.selectedEntry = { kind: 'submodule' };
  await context.openPublish({ projectOnly: true });
  assert.equal(opened, 2); assert.equal(refreshed, 2); assert.equal(refs.publishFastMode.checked, true);
});

test('Publish distinguishes a local origin from the configured server URL', () => {
  const vm = require('node:vm');
  const context = { esc: String };
  vm.runInNewContext(app.match(/function submodulePublishRisksHtml\(risks\) \{[\s\S]*?\n\}/)[0], context);
  const rendered = context.submodulePublishRisksHtml([{ risk: 'local_origin', relative_path: 'modules/mine',
    configured_url: 'https://example.test/mine.git', submodule_oid: '123456789abcdef', commit_subject: 'Update my module' }]);
  assert.match(rendered, /modules\/mine/);
  assert.match(rendered, /local-filesystem origin/);
  assert.match(rendered, /cannot verify availability on the configured server/);
  assert.doesNotMatch(rendered, /is only reachable from a local path or file/);
});

test('publish explanations follow Safe/Fast selection and disappear for Combine Only without any backend calls', () => {
  const vm = require('node:vm');
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, { hidden: false, classes: new Map(), classList: { toggle(name, enabled) { node(id).classes.set(name, enabled); } } }); return nodes.get(id); };
  let mode = 'all';
  const refs = { publishFastMode: { checked: true }, publishCommits: { querySelectorAll: () => [] } };
  const context = { refs, publishInFlight: false, state: { publish: { ahead: 2, outgoing_count: 2, commits: [{}, {}] } }, $: node,
    document: { querySelector: () => ({ value: mode }) }, invoke() { assert.fail('changing explanatory text must not call the backend'); } };
  const fn = app.match(/function updatePublishModeUi\(\) \{[\s\S]*?\n\}/)[0];
  vm.runInNewContext(fn, context);
  context.updatePublishModeUi();
  assert.match(node('#publishSafetyExplanation').textContent, /not a force push/);
  const initial = html.match(/<p id="publishSafetyExplanation"[^>]*>([^<]*)<\/p>/)[1];
  assert.equal(initial, node('#publishSafetyExplanation').textContent, 'initial copy matches the live Fast explanation');
  refs.publishFastMode.checked = false; context.updatePublishModeUi();
  assert.match(node('#publishSafetyExplanation').textContent, /including intermediate versions/);
  assert.equal(node('#confirmPublish').textContent, 'Publish safely');
  refs.publishFastMode.checked = true; context.updatePublishModeUi();
  assert.match(node('#publishSafetyExplanation').textContent, /not a force push/);
  assert.equal(node('#publishSafetyExplanation').classes.get('fast'), true);
  mode = 'combine_only'; context.updatePublishModeUi();
  assert.equal(node('#publishSafetyMode').hidden, true); assert.equal(node('#publishSafetyExplanation').hidden, true);
  mode = 'combine_push'; refs.publishFastMode.checked = false; context.updatePublishModeUi();
  assert.equal(node('#publishSafetyMode').hidden, false); assert.equal(node('#publishSafetyExplanation').hidden, false);
  assert.equal(node('#publishSafetyExplanation').classes.get('fast'), false);
  assert.equal(node('#confirmPublish').textContent, 'Combine & push');
});

test('Combine explains that it rewrites committed history without consuming parent working-tree changes', () => {
  assert.match(app, /Combine affects committed history only:/);
  assert.match(app, /Existing staged, unstaged and untracked parent-repository changes remain untouched and are not included\./);
  assert.match(app, /The new commit preserves the exact committed files from the current HEAD\./);
  assert.match(app, /Changes inside a submodule must be handled first\./);
  const combineBackend = repository.match(/fn combine_local_commits_inner_with_auth[\s\S]*?\n\}\n\n\/\/ `GIT_TERMINAL_PROMPT/)?.[0] || '';
  assert.doesNotMatch(combineBackend, /\["status",\s*"--porcelain/ , 'Combine must not add a whole-repository status scan');
  assert.match(combineBackend, /let tree = old\.tree\(\)/, 'the combined commit must use the exact old HEAD tree by construction');
  assert.match(combineBackend, /repo\.index\(\)[\s\S]*?\.has_conflicts\(\)/, 'Combine must reject unresolved index conflicts');
  assert.match(combineBackend, /dirty_submodules_before_combine/, 'Combine must conservatively reject dirty submodules');
});

test('Publish preview clears stale selection and disables Push while loading or after an error', () => {
  const refresh = app.match(/async function refreshPublish\(\) \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.match(refresh, /state\.publish = null;/);
  assert.match(refresh, /\$\('#confirmPublish'\)\.disabled = true;/);
  assert.match(refresh, /try \{/);
  assert.match(refresh, /catch \(error\) \{/);
  assert.match(refresh, /Publish unavailable — retry or change selection/);
  assert.match(refresh, /refreshPublishRisks\(\);/);
  assert.doesNotMatch(refresh, /invoke\('submodule_publish_risks'/, 'the optional preview must be gated on Safe mode');
  assert.doesNotMatch(refresh, /await Promise\.all\(/, 'slow submodule warnings must not block the basic Publish preview');
});

test('a capped Publish preview shows the full count and cannot offer a misleading partial cutoff', () => {
  assert.match(app, /Showing \$\{commits\.length\} of \$\{outgoingCount\} pending commits/);
  assert.match(app, /box\.disabled = publishInFlight \|\| mode !== 'all' \|\| incompleteList/);
  assert.match(app, /const willPushCount = limited \? outgoingCount : uptoIndex \+ 1/);
  assert.match(app, /invoke\('combine_local_commits',[^\n]*accessToken: request\.accessToken/);
});

test('folder restore is an explicit right-panel action with preview and scoped backend commands', () => {
  assert.match(html, /id="folderRestoreDialog"/);
  assert.match(html, /Restore to HEAD/);
  assert.match(html, /Restore from commit/);
  assert.match(html, /id="folderRestoreClean" checked/);
  assert.match(app, /const folderActions = entry\.kind === 'folder'[\s\S]*?data-detail-action="restorefolder"/);
  assert.match(app, /if \(action === 'restorefolder'\) return openFolderRestoreDialog\(entry\)/);
  assert.match(app, /invoke\('preview_folder_restore', \{ repositoryPath: model\.targetRepositoryPath, relativePath: model\.targetPath, sourceRevision, cleanUntracked: refs\.folderRestoreClean\.checked, itemKind: model\.isFile \? 'file' : 'folder' \}\)/);
  assert.match(app, /invoke\('restore_folder', \{ repositoryPath: model\.targetRepositoryPath, relativePath: model\.targetPath, sourceRevision: model\.preview\.source_id, cleanPaths, itemKind: model\.isFile \? 'file' : 'folder', leaveUnstaged, cleanFolder \}\)/);
  assert.match(html, /This does not move HEAD, switch branch, commit or push/);
});

test('folder restore gives visible progress and rechecks the restored folder after refresh', () => {
  assert.match(app, /function updateFolderRestoreActionState\(\)/);
  assert.match(app, /refs\.confirmFolderRestore\.textContent = 'Restore'/);
  assert.match(app, /if \(!model\.preview\) \{[\s\S]*?await previewFolderRestore\(\);[\s\S]*?if \(!model\.preview\) \{ finishConfirmButton\(\); updateFolderRestoreActionState\(\); return; \}/);
  assert.match(app, /beginButtonOperation\(refs\.previewFolderRestore, 'Previewing…'\)/);
  assert.match(app, /status\(`Previewing restore for \$\{model\.entry\.name\}…`, 'busy'\)/);
  assert.match(app, /beginButtonOperation\(refs\.confirmFolderRestore, model\.preview \? 'Restoring…' : 'Previewing…'\)/);
  assert.match(app, /status\(`Restoring \$\{restoredName\} from \$\{sourceLabel\}…`, 'busy'\)/);
  assert.match(app, /await refreshStatusAndFolder\(state\.repository\.path, reopenPath\)/);
  assert.doesNotMatch(app, /await loadRepository\(state\.repository\.path, \{ reopenPath \}\);[\s\S]*?const freshEntry = state\.entries\.find\(entry => entry\.relative_path === restoredPath\)/);
  assert.match(app, /const freshEntry = state\.entries\.find\(entry => entry\.relative_path === restoredPath\);[\s\S]*?if \(freshEntry\) await selectEntry\(restoredPath\);/);
  assert.match(app, /function folderRestoreResultMessage\(name, sourceLabel, remainingCount, isFile = false\)/);
  assert.match(app, /restore finished, but \$\{remainingCount\} local change/);
  assert.match(app, /restored from \$\{sourceLabel\}\. \$\{remainingCount\} local change/);
  assert.match(app, /model\.loadingCommits = false;[\s\S]*?renderFolderRestoreCommits\(\)/);
});

test('graph exposes branch and commit context actions without relying on lane identity', () => {
  assert.match(app, /data-graph-ref-name="\$\{esc\(badge\.name\)\}"/);
  assert.match(app, /function graphBranchRefsForCommit\(commitId\)/);
  assert.match(app, /function graphMergeUnavailableReason\(branchName\)/);
  assert.match(app, /Checkout or switch to a branch first — HEAD is detached\./);
  assert.match(app, /Merge \$\{branchName\} into current branch/);
  assert.match(app, /\$\{branchName\} → \$\{current\}\. Current branch is the only branch changed\./);
  assert.match(app, /openMergeBranchDialog\(activeGraphMergeTarget\(\), branchName\)/);
  assert.match(app, /showGraphCommitContextMenu\(event, row\.dataset\.id\)/);
  assert.doesNotMatch(app, /function showGraphBranchContextMenu\(/);
  assert.match(app, /\.\.\.mergeRefs\.flatMap\(\(ref, index\) => \[graphMergePreviewMenuItem\(ref\.name, `preview-merge-\$\{index\}`, commitId\), graphMergeMenuItem\(ref\.name, `merge-\$\{index\}`\)\]/);
  assert.match(app, /Create new branch here…/);
  assert.match(app, /Checkout exact commit/);
  assert.match(app, /Clean checkout exact commit…/);
  assert.match(app, /Clean checkout · keeps branch tips/);
  assert.match(app, /invoke\('create_branch_at_commit', \{ repositoryPath: context\.path, branch: name\.trim\(\), commitId \}\)/);
  assert.match(app, /invoke\('checkout_commit', \{ repositoryPath: context\.path, commitId \}\)/);
  assert.match(app, /invoke\(branch \? 'restore_exact_checkpoint_branch' : 'restore_exact_checkpoint', \{ repositoryPath: context\.path, commitId/);
  assert.match(app, /forces submodules to the versions recorded by this checkpoint/);
  assert.match(app, /function updateMergeDirectionPreview\(\)/);
  assert.match(app, /Direction: \$\{source\} → \$\{target\}/);
  assert.match(app, /refs\.mergeBranchSource\.addEventListener\('change', updateMergeDirectionPreview\)/);
  assert.match(app, /Resolve with Git mergetool/);
  assert.match(app, /invoke\('open_merge_tool', \{ repositoryPath: conflictRepositoryPath\(target\), targetPath: target\.targetPath, relativePath: path \}\)/);
  assert.match(html, /id="refreshConflicts"/);
  assert.match(app, /data-resolve="manualmark"/);
  assert.match(app, /markConflictResolvedAfterExternalTool/);
  assert.match(app, /Save the resolved file in the merge tool, then use “Mark resolved” or “Recheck conflicts”/);
  assert.match(app, /maybeOfferSubmoduleReviewAfterConflictsResolved/);
  assert.doesNotMatch(app, /Complete the merge commit now\?/);
  assert.match(app, /await refreshConflictsDialog\(target, \{ focusNext: true \}\)/);
  assert.match(app, /Configured Git merge\.tool = \$\{tool\.trim\(\)\}\. Retrying…/);
  assert.match(app, /Recommended for Beyond Compare: bc/);
  assert.match(app, /Common names:[\s\S]*bc = Beyond Compare[\s\S]*winmerge[\s\S]*meld[\s\S]*kdiff3/);
  assert.doesNotMatch(app, /'bcomp'|"bcomp"/);
  assert.match(app, /function updateConflictSession\(target, conflicts = \[\]\)/);
  assert.match(app, /UNRESOLVED/);
  assert.match(app, /DONE/);
  assert.match(app, /Resolved and staged for the merge result\./);
  assert.match(app, /Resolved\/staged — ready to complete the merge/);
  assert.match(app, /invoke\('graph_head_main_merge_base', \{ repositoryPath: g\.path \}\)/);
  assert.match(app, /commonAncestorRows/);
  assert.match(app, />Shared base<\/b>/);
  assert.match(app, /class="commit-date"/);
  assert.match(app, /data-copy-commit-sha/);
  assert.match(css, /\.commit-copy-sha/);
  assert.match(app, /function graphHeadBannerHtml\(g, currentBranch, headVisible\)/);
  assert.match(app, /data-jump-head/);
  assert.match(app, /function jumpToGraphHead\(\)/);
  assert.match(app, /class="graph-nav-button"/);
  assert.match(app, /function jumpToGraphBranchStart\(\)/);
  assert.match(app, /data-jump-branch-start/);
  assert.match(app, /aria-label="History navigation"/);
  assert.match(app, /Go to last merge/);
  assert.match(app, /Go to start/);
  assert.match(app, /function graphNavigationTargets/);
  assert.match(app, /not necessarily the original branch start/);
  assert.doesNotMatch(app, />Branch start<\/b>|>Command start<\/b>/);
  assert.match(css, /\.graph-nav-button/);
  assert.match(app, />HEAD<\/b>/);
  assert.match(css, /\.head-location-pill/);
  assert.match(css, /\.graph-navigation/);
  assert.match(app, /Real merge-base between HEAD and \$\{esc\(commonAncestorBaseRef\)\}/);
  assert.match(app, /MERGE MAIN/);
  assert.match(app, /const palette = \[[\s\S]*?'#b4f1cf'[\s\S]*?\]/);
  assert.match(app, /class="graph-edge-underlay"/);
  assert.match(css, /\.graph-overlay \.graph-edge-underlay/);
});

test('graph search can optionally show only matches as a disconnected result list', () => {
  assert.match(app, /graphOnlySearchMatches: false/);
  assert.match(app, /data-graph-only-matches/);
  assert.match(app, /Only matches/);
  assert.match(app, /if \(onlyFilteredCommits\) model\.forEach\(node => \{ node\.lane = 0; node\.before = \[\]; node\.after = \[\]; node\.parents = \[\]; \}\)/);
  assert.match(app, /drawGraphOverlay\(model, lanesWidth, \{ disconnected: onlyFilteredCommits, branchStory: !!story \}\)/);
  assert.match(app, /if \(!options\.disconnected\) \{/);
  assert.match(css, /\.graph-search-toggle/);
});

test('submodule compare can export both exact compared revisions as snapshots', () => {
  assert.match(html, /id="subCompareDownload"/);
  assert.match(app, /subCompareDownload: \$\('#subCompareDownload'\)/);
  assert.match(app, /function exportSubmoduleCompareSnapshots\(\)/);
  assert.match(app, /invoke\('choose_folder'\)/);
  assert.match(app, /invoke\('export_submodule_compare_snapshots', \{/);
  assert.match(app, /leftRef: compare\.leftRevision \|\| compare\.leftRef|const leftRef = compare\.leftRevision \|\| compare\.leftRef/);
  assert.match(app, /function defaultSubmoduleCompareRightRef\(data = \{\}\)/);
  assert.match(app, /if \(action === 'subcompare'\) return openSubmoduleCompareFromEntry\(entry, \{ presetCurrentRight: true \}\)/);
  assert.match(app, /if \(presetCurrentRight\) \{[\s\S]*?state\.submoduleCompare\.leftRef = hasExplicitLeftRef \? \(revisionOverrides\.leftRef \|\| ''\) : '';/);
  assert.match(app, /state\.submoduleCompare\.rightRef = hasExplicitRightRef \? \(revisionOverrides\.rightRef \|\| ''\) : defaultSubmoduleCompareRightRef\(data\)/);
  assert.match(app, /const shouldAutoCompare = Boolean\(state\.submoduleCompare\.leftRef && state\.submoduleCompare\.rightRef\)/);
  assert.match(app, /refs\.subRevisionSearch\.value = ''/);
  assert.match(app, /function optionMatchesSubmoduleRevisionRef\(option = \{\}, ref = ''\)/);
  assert.match(app, /const otherRef = picker\.side === 'left' \? state\.submoduleCompare\?\.rightRef : state\.submoduleCompare\?\.leftRef/);
  assert.match(app, /filter\(option => !optionMatchesSubmoduleRevisionRef\(option, otherRef\)\)/);
  assert.doesNotMatch(app, /state\.submoduleCompare\.leftRef = revisionOverrides\.leftRef \|\| state\.submoduleCompare\.leftRef \|\| data\.parent_revision/);
});

test('repository branch compare reuses the Compare and Sync ref-diff flow', () => {
  assert.match(html, /id="branchCompareLeftRef"/);
  assert.match(html, /id="branchCompareRightRef"/);
  assert.match(app, /gitCompareMode: 'workspace'/);
  assert.match(app, /compare_git_revisions_directory/);
  assert.match(app, /const command = context\?\.owner \? 'compare_github_module_revision_file'[\s\S]*?: 'compare_git_revision_file';[\s\S]*?invoke\(command, \{/);
  assert.match(app, /label: `Compare \$\{branchName\}…`[\s\S]*?openGraphBranchCompare\(branchName\)/);
  assert.match(app, /state\.gitCompareMode = 'refs'/);
});

test('graph branch menu can compare two explicitly selected branches', () => {
  assert.match(app, /graphBranchCompareAnchor: null/);
  assert.match(app, /function setGraphBranchCompareStart\(branchName\)/);
  assert.match(app, /Right-click another branch and choose Compare with start/);
  assert.match(app, /function openGraphBranchCompare\(branchName, rightRef = ''\)/);
  assert.match(app, /state\.branchCompareRightRef = rightRef \|\| defaultBranchCompareRightRef\(branchName\)/);
  assert.match(app, /function handleGraphBranchCompareSelection\(branchName\)/);
  assert.match(app, /handleGraphBranchCompareSelection\(pill\.dataset\.graphRefName\)/);
  assert.match(app, /querySelectorAll\('\.branch-row\[data-branch\]'\)[\s\S]*?addEventListener\('contextmenu'/);
  assert.match(app, /id: 'compare-start'/);
  assert.match(app, /id: 'compare-with-start'/);
  assert.doesNotMatch(app, /Compare branches…/);
  assert.doesNotMatch(app, /compare-branch-from-commit/);
  assert.match(app, /compare-start/);
  assert.match(app, /label: 'Set as compare start'/);
  assert.match(app, /label: 'Compare with selected start'[\s\S]*?const start = anchor\.branch;[\s\S]*?openGraphBranchCompare\(start, branchName\)/);
  assert.match(css, /\.branch-ref-pill\.compare-start/);
  assert.match(css, /\.branch-row\.compare-start/);
});

test('graph commit menu can compare any two exact commits', () => {
  assert.match(app, /graphCommitCompareAnchor: null/);
  assert.match(app, /function graphCommitCompareAnchorMatches\(context, anchor = state\.graphCommitCompareAnchor\)/);
  assert.match(app, /function setGraphCommitCompareStart\(commitId\)/);
  assert.match(app, /Right-click any other commit and choose Compare with start/);
  assert.match(app, /function openGraphRevisionCompare\(leftRef, rightRef = ''\)/);
  assert.match(app, /state\.branchCompareLeftRef = leftRef/);
  assert.match(app, /state\.branchCompareRightRef = rightRef/);
  assert.match(app, /openSubmoduleCompareFromEntry\(entry, \{ leftRef, rightRef, refLabels \}\)/);
  assert.match(app, /label: 'Set commit as compare start'/);
  assert.match(app, /label: 'Compare this commit with HEAD'/);
  assert.match(app, /label: 'Compare with start'[\s\S]*?openGraphRevisionCompare\(start, commitId\)/);
  assert.match(app, /\[state\.branchCompareLeftRef, state\.branchCompareRightRef\]\.forEach\(ref => add\(ref, 'revision'\)\)/);
  assert.match(app, /is-commit-compare-start/);
  assert.match(css, /\.commit-row\.is-commit-compare-start/);
});

test('compare views can switch to a filtered flat changed-file overview', () => {
  assert.match(html, /id="gitCompareFlatToggle"/);
  assert.match(html, /id="subCompareFlatToggle"/);
  assert.match(html, /id="gitCompareFlatFilter"/);
  assert.match(html, /id="subCompareFlatFilter"/);
  assert.match(app, /compareFlatMode: false/);
  assert.match(app, /subCompareFlatMode: false/);
  assert.match(app, /function compareRowVisible\(row, query = '', filter = 'all'\)/);
  assert.match(app, /invoke\('compare_workspace_revision', \{[^\n]*flat: flatMode/);
  assert.match(app, /compare_git_revisions_file_list/);
  assert.match(app, /compare_submodule_revisions_file_list/);
  assert.match(app, /function flatCompareRowHtml\(row, datasetName\)/);
  assert.match(app, /flat-compare-row/);
  assert.match(css, /\.flat-compare-row/);
});

test('working tree drawer opens a staged-vs-HEAD or working-vs-index diff on double-click, depending on stage state', () => {
  assert.match(app, /function openIndexWorktreeCompare\(change\)/);
  assert.match(app, /const staged = Boolean\(change\.staged\)/);
  assert.match(app, /invoke\('compare_working_area_file', \{ repositoryPath: state\.repository\.path, relativePath: change\.path, staged \}\)/);
  assert.match(app, /data-change-compare-path/);
  assert.match(app, /Ctrl\/Cmd-click to select multiple · right-click for actions · double-click to compare/);
  assert.match(app, /setCompareHeadLabels\(staged \? 'LAST COMMIT \(HEAD\)' : 'INDEX \/ LAST COMMIT', staged \? 'STAGED INDEX' : 'WORKING TREE'\)/);
});

test('working tree submodule rows route to a meaningful compare instead of an empty gitlink diff', () => {
  assert.match(app, /async function openWorkingTreeChangeCompare\(change\)/);
  assert.match(app, /normalizeRepositoryRelativePath\(change\.path\) === submodulePath/);
  assert.match(app, /invoke\('refresh_status', \{ repositoryPath: target\.path \}\)/);
  assert.match(app, /openSubmoduleAsFullRepository\(entry, null, \{ target, silent: true \}\)/);
  assert.match(app, /versions\.parent_committed_revision \|\| versions\.parent_revision/);
  assert.match(app, /openSubmoduleCompareFromEntry\(entry, \{ leftRef: before, rightRef: after, versionsData: versions \}\)/);
  assert.match(app, /openWorkingTreeChangeCompare\(change\)\.catch/);
  assert.match(repository, /parent_committed_revision: String/);
  assert.match(repository, /parent_gitlink_oid\(&parent, &relative_path, false\)/);
});

test('main project merges and pulls ask before updating changed submodule working trees', () => {
  assert.match(app, /function parseChangedSubmodulePaths\(rawDiff = ''\)/);
  assert.match(app, /160000/);
  assert.match(app, /function maybeOfferSubmoduleUpdateAfterMerge\(target, beforeHead = '', operation = 'Merge'\)/);
  assert.match(app, /target\?\.isSubmodule\) return/);
  assert.match(app, /Update submodules after \$\{operationLabel\}\?/);
  assert.match(app, /git submodule update --init --recursive/);
  assert.match(app, /await maybeOfferSubmoduleUpdateAfterMerge\(target, beforeHead\)/);
  assert.match(app, /await maybeOfferSubmoduleUpdateAfterMerge\(\{ isSubmodule: false \}, beforeHead, 'Pull'\)/);
  assert.match(app, /await initAndUpdateSubmodulesFromActions\(\)/);
});

test('main project merge pauses for one consolidated submodule pointer review', () => {
  assert.match(html, /id="submoduleMergeReviewDialog"/);
  assert.match(html, /Submodule merge review/);
  assert.match(html, /id="submoduleMergeReviewList"/);
  assert.match(app, /submoduleMergeReview: null/);
  assert.match(app, /invoke\('submodule_merge_review'/);
  assert.match(app, /invoke\('apply_submodule_merge_revision'/);
  assert.match(app, /outcome\.status === 'submodule_review'/);
  assert.match(app, /function openSubmoduleMergeReviewDialog\(target, message = ''\)/);
  assert.match(app, /Keep prepared result/);
  assert.match(app, /function maybeOfferSubmoduleUpdateBeforeMergeCommit/);
  assert.match(app, /Update submodules before commit\?/);
  assert.match(app, /Use Current Branch/);
  assert.match(app, /Use Incoming: the pointer from the branch being merged/);
  assert.match(app, /pointerRevisionLabel/);
  assert.match(app, /submoduleReviewResultSource/);
  assert.match(app, /submoduleReviewChoiceSource/);
  assert.match(app, /return `Result: \$\{submoduleReviewChoiceSource\(item\)\}`/);
  assert.match(app, /Folder on disk is at/);
  assert.match(app, /Prepared result', item\.result/);
  assert.match(app, /No submodule/);
  assert.match(app, /selectedSource/);
  assert.match(app, /applySubmoduleMergeReviewOnly/);
  assert.match(html, /Apply · update submodules/);
  assert.match(html, /Commit merge/);
  assert.match(app, /Choose another commit/);
  assert.match(app, /Ready for submodule review \/ merge commit/);
  assert.match(css, /\.submodule-merge-review-dialog/);
  assert.match(css, /\.submodule-review-pointers/);
  assert.match(css, /\.submodule-review-pointers div\.absent/);
  assert.match(css, /\.submodule-review-actions button\.active/);
  assert.match(css, /\.submodule-review-local-note/);
});

test('every local frontend script and stylesheet carries the same cache-busting version', () => {
  // The WebView can keep serving an older cached copy of a same-named asset
  // after an app update. Every local <script src> / stylesheet href in
  // index.html therefore ends in ?v=<release tag>, and the tag must be identical
  // so a stale mix of old and new files can never load together. Bump the tag
  // in one place per release; a file added without it fails here.
  const refs = [...html.matchAll(/<(?:script[^>]*\ssrc|link[^>]*\shref)="([^"]+)"/g)].map(match => match[1])
    .filter(ref => !/^(?:https?:)?\/\//.test(ref) && /\.(?:js|css)(?:\?|$)/.test(ref));
  assert.ok(refs.length >= 9, `expected the local scripts and stylesheet, found ${refs.length}: ${refs.join(', ')}`);
  const versions = new Set();
  for (const ref of refs) {
    const match = ref.match(/^[\w./-]+\.(?:js|css)\?v=([\w.-]+)$/);
    assert.ok(match, `local asset "${ref}" must end with ?v=<release tag>`);
    versions.add(match[1]);
    assert.ok(fs.existsSync(path.join(root, 'frontend', ref.split('?')[0])), `"${ref}" points to a file that does not exist`);
  }
  assert.equal(versions.size, 1, `all assets must share one version tag, found: ${[...versions].join(', ')}`);
});

test('submodule stash is disabled without local changes, and stage/unstage failures are shown as a toast', () => {
  assert.match(app, /const canStashInsideSubmodule = entry\.kind === 'submodule' && entry\.submodule_is_dirty;/);
  assert.match(app, /data-detail-action="substash" \$\{canStashInsideSubmodule \? '' : 'disabled'\}/);
  const flush = app.match(/async function flushOneBatch\(options\) \{([\s\S]*?)\n\}\n/)?.[1] || '';
  assert.match(flush, /const message = handleError\(error\);\s*showOperationToast\(`Stage\/Unstage failed: \$\{message\}`, 'error'\);/);
});

test('checkbox stage flush waits only for index writes, not for the slow visual refresh', () => {
  assert.match(html, /<script src="refresh-coordinator\.js\?v=[^"]+"><\/script>/);
  assert.match(app, /const repositoryStatusRefreshCoordinator = window\.GitDrillDownRefresh\.createRefreshCoordinator/);
  assert.match(app, /async function refreshStatusAndFolderInBackground\(repositoryPath, folder, reason = 'stage'\)/);
  assert.match(app, /refreshStatusAndFolderInBackground\(repositoryPath, folder, `checkbox generation=\$\{generation\}`\)/);
  assert.match(app, /flushOneBatch scheduled background refresh/);
  assert.doesNotMatch(app, /await refreshStatusAndFolder\(repositoryPath, folder\);\n\s*jsPerfLog\(`flushOneBatch refresh/);
  assert.match(app, /scope\.repaintFolder && state\.view === 'explorer' && state\.currentPath === scope\.folder/);
  assert.match(app, /scope\.generation !== repoOpenGeneration/);
  assert.match(app, /await openDirectory\(state\.currentPath, \{ force: true, explorerOnly: true \}\)/);
  assert.match(app, /function renderExplorerAfterStatusRefresh\(\)/);
  assert.match(app, /if \(options\.explorerOnly && state\.view === 'explorer'\) renderExplorerAfterStatusRefresh\(\); else render\(\);/);
});

test('detached dirty submodules ask for a branch before commit or push', () => {
  assert.match(app, /const detachedDirtySubmodule = entry\.kind === 'submodule' && entry\.submodule_initialized !== false && !submoduleBranchName && entry\.submodule_is_dirty;/);
  assert.match(app, /Detached HEAD/);
  assert.match(app, /Commit\/Push needs a local branch/);
  assert.match(app, /data-detail-action="subnewbranch">Create branch here…/);
  assert.match(css, /\.submodule-guidance \{ min-height: 34px; display: grid;/);
  assert.match(css, /\.submodule-guidance button \{/);
  assert.match(app, /Detached HEAD — you can inspect the commit message and StructDoc references here, but committing requires a local branch/);
  assert.match(app, /Push requires an attached local branch/);
});

test('graph branch context menus can attach detached HEAD to a local branch', () => {
  assert.match(app, /function graphCheckoutBranchMenuItem\(branchName, kind = 'local_branch', id = 'checkout-branch'\)/);
  assert.match(app, /alreadyTracksRemote = Boolean\(localBranch && existingUpstream === branchName\)/);
  assert.match(app, /Switch to local \$\{localName\}/);
  assert.match(app, /Create local \$\{localName\} from \$\{branchName\}/);
  assert.match(app, /Local \$\{localName\} has no upstream\./);
  assert.match(app, /Cannot connect \$\{localName\} automatically/);
  assert.match(app, /no pull, reset, or push\./i);
  assert.match(app, /switchRemoteTrackingBranch\(remoteBranch, button = null\)/);
  assert.match(app, /checkout_remote_tracking_branch/);
  assert.match(app, /Attach detached HEAD to this local branch/);
  assert.match(app, /openGraphBranchCompare\(branchName\)/);
  assert.match(app, /function showBranchMenu\(branchName, event\)[\s\S]*?\{ header: branch\.remote \? 'Checkout · remote branch' : 'Checkout · local branch' \}[\s\S]*?graphCheckoutBranchMenuItem\(branchName, branch\.remote \? 'remote_branch' : 'local_branch'\)[\s\S]*?\{ header: 'Compare · read only' \}[\s\S]*?\{ header: 'Merge into current branch' \}[\s\S]*?graphMergeMenuItem\(branchName\)/);
  assert.match(app, /localBranchesAtCommit = branchRefs\.filter\(ref => ref\.kind === 'local_branch'\)/);
  assert.match(app, /Checkout \/ attach HEAD[\s\S]*?graphCheckoutBranchMenuItem\(ref\.name, ref\.kind,[\s\S]*?Checkout exact commit[\s\S]*?Create new branch here/);
  assert.match(app, /\{ header: 'Compare · read only' \},[\s\S]*?\.\.\.commitCompareItems/);
  assert.match(app, /Clean checkout branch \$\{ref\.name\}[\s\S]*?Clean checkout exact commit/);
  assert.match(app, /item\.separator[\s\S]*?floating-menu-separator/);
  assert.match(app, /if \(item\.header\) return `<div class="floating-menu-section">/);
  assert.match(css, /\.floating-menu-separator/);
  assert.match(css, /\.floating-menu-section/);
  assert.match(css, /\.floating-action-menu \.menu-compare strong/);
  assert.match(css, /\.floating-action-menu \.menu-danger strong/);
  assert.match(css, /\.floating-action-menu strong \{ display: block; font-size: 10\.5px;/);
  assert.match(app, /row\.addEventListener\('contextmenu', event => showGraphCommitContextMenu\(event, row\.dataset\.id\)\)/);
  assert.doesNotMatch(app, /showGraphBranchContextMenu/);
});

test('Remotes page shows a useful fetch-only overview without extra Git scans', () => {
  assert.match(app, /function remoteUrlKind\(url = ''\)/);
  assert.match(app, /function remoteTrackingBranches\(remoteName = ''\)/);
  assert.match(app, /function remoteCurrentBranchCandidate\(remoteName = ''\)/);
  assert.match(app, /function remoteTrackingSummary\(remoteName = ''\)/);
  assert.match(app, /Remote overview/);
  assert.match(app, /Fetch downloads refs only\. It never switches branch, merges, stages, commits or pushes\./);
  assert.match(app, /Upstream \/ tracking/);
  assert.match(app, /No upstream available/);
  assert.match(app, /nothing is pushed until you confirm/);
  assert.match(app, /checkout one to create a local tracking branch/);
  assert.match(app, /data-fetch-all-remotes/);
  assert.match(app, /fetchAllRemotes\(event\.currentTarget\)/);
  assert.match(app, /data-copy-remote-url/);
  assert.match(app, /copyText\(button\.dataset\.copyRemoteUrl \|\| '', 'Remote URL copied\.'\)/);
  assert.match(app, /FETCH \+ PUSH URL/);
  assert.match(css, /\.remote-overview/);
  assert.match(css, /\.remote-url-row/);
  assert.match(css, /\.remote-branch-strip/);
});

test('a submodule opened as a full repository cannot commit or publish from detached HEAD', () => {
  assert.match(app, /function detachedHeadWorkMessage\(action = 'publish'\)/);
  assert.match(app, /Detached commits are easy to lose and cannot be shown as normal Unpublished branch commits/);
  assert.match(app, /function blockDetachedHeadWork\(action = 'publish'\)/);
  assert.match(app, /if \(state\.repository\.head_detached\) \{/);
  assert.match(app, /Detached HEAD — create\/switch to a branch before publishing/);
  assert.match(app, /refs\.commitButton\.disabled = !staged \|\| !refs\.commitMessage\.value\.trim\(\) \|\| detached/);
  assert.match(app, /if \(blockDetachedHeadWork\('publish'\)\) return;/);
  assert.match(app, /if \(blockDetachedHeadWork\('commit'\)\) return;/);
});

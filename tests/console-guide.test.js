'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const tools = require('../frontend/console-tools.js');
const guide = require('../frontend/console-guide.js');
const model = require('../frontend/console-context.js');

const app = fs.readFileSync(require.resolve('../frontend/app.js'), 'utf8');
function section(from, to) {
  const start = app.indexOf(from), end = app.indexOf(to, start + 1);
  assert.ok(start >= 0 && end > start);
  return app.slice(start, end);
}
const folder = { kind: 'folder', path: '/repo/src' };
const explain = command => guide.explain(tools.suggestions(command)[0], folder);

test('all advertised Git examples have a guide down to each individual argument', () => {
  const commands = new Set();
  for (const verb of tools.names) {
    for (const row of tools.suggestions('git ' + verb)) {
      const current = tools.suggestions(row.command)[0];
      assert.ok(current.current && !current.custom, row.command);
      const info = guide.explain(row, folder);
      assert.equal(info.path, folder.path);
      assert.equal(info.parts.map(([token]) => token).join(' '), row.command);
      assert.ok(info.description && info.scope && info.effect);
      for (const [, meaning] of info.parts) {
        assert.doesNotMatch(meaning, /^Custom argument|^Git subcommand\./, row.command);
      }
      assert.ok(!commands.has(row.command), row.command);
      commands.add(row.command);
    }
  }
  assert.ok(commands.size >= 200);
});

test('same option, different meanings, effects and directory scopes', () => {
  assert.match(explain('git status').scope, /Entire repository/);
  assert.match(explain('git status -- .').scope, /under this directory/);
  assert.match(explain('git log --oneline HEAD..@{upstream}').scope, /local tracking/);
  assert.match(explain('git diff --cached --name-status').parts[2][1], /staged/);
  assert.match(explain('git rm --cached -- "<path>"').parts[2][1], /leave it on disk/);
  assert.equal(explain('git stash list').effect, 'Read only');
  assert.equal(explain('git stash').effect, 'Local changes');
  assert.equal(explain('git push --dry-run').effect, 'Remote preview');
  assert.equal(explain('git submodule update --init --recursive').effect, 'Caution');
  assert.equal(explain('git branch -vv extra').effect, 'Review input');
  assert.equal(explain('git log --output=local').effect, 'Review input');
  assert.equal(explain('git log --since="1 week ago" --oneline').parts.length, 4);
  assert.ok(!tools.bare.includes('grep'));
  assert.deepEqual(tools.suggestions('grep -n text'), []);
  assert.deepEqual(tools.suggestions('git status $(pwd)'), []);
  assert.deepEqual(tools.suggestions('git diff > result.txt'), []);
});

test('a command template cannot be run with missing arguments or become a broader command', () => {
  let selected, executed;
  const input = {
    value: '  git show <commit> -- "<path>"',
    focus() {}, setSelectionRange(start, end) { selected = this.value.slice(start, end); },
  };
  const ctx = {
    ConsoleTools: tools, state: { consoleMode: 'console' }, $: id => id === '#commandInput' ? input : {},
    setCommandInputValue(value) { input.value = value; }, renderGitHints() {},
    runTerminalFromConsole(value) { executed = value; },
  };
  vm.runInNewContext(section('function submitTerminalCommand()', "$('#commandRun').addEventListener"), ctx);
  for (const [field, replacement] of [['<commit>', 'HEAD'], ['<path>', 'my file.c']]) {
    ctx.submitTerminalCommand();
    assert.equal(selected, field);
    assert.equal(executed, undefined);
    input.value = input.value.replace(field, replacement);
  }
  ctx.submitTerminalCommand();
  assert.equal(executed, 'git show HEAD -- "my file.c"');
});

function palette() {
  const calls = [];
  const ctx = {
    ConsoleContextModel: model, ConsoleTools: tools, repoOpenGeneration: 1,
    refs: { mergeConflictsBanner: { hidden: true } },
    state: {
      repository: { path: '/project', name: 'project', current_branch: 'feature' },
      view: 'explorer', currentPath: 'work', consoleMode: 'commands',
      selectedEntry: { name: 'module', relative_path: 'work/module', kind: 'submodule' },
      branches: [{ name: 'feature', current: true, upstream: 'origin/feature' }, { name: 'origin/main', remote: true }],
      savedActions: [{ name: 'Preset', commands: ['git status'] }, { name: 'Mine', commands: ['git diff'], custom: true }],
    },
    DEFAULT_SAVED_ACTIONS: [{ name: 'Preset', commands: ['git status'] }],
    activeGraphData: () => ({ currentBranch: 'test', branches: [] }),
    normalizeSavedAction: action => action,
    runTerminalFromConsole(command, options) { calls.push([command, options.target.path]); },
    customConfirm: async () => false, status() {}, openRepository() {},
  };
  vm.createContext(ctx);
  vm.runInContext([
    section('function consoleAvailableScopes()', 'function consoleGitTarget()'),
    section('function currentConsoleContext()', 'let commandPaletteOpen'),
    section('function savedActionCommands(', 'async function runSavedAction('),
  ].join('\n'), ctx);
  return { ctx, calls, state: ctx.state, actions: () => new Map(ctx.buildCommands().map(cmd => [cmd.id, cmd])) };
}

test('actions are contextual, skip navigation and presets, and never run when listed', async () => {
  const { ctx, calls, state, actions } = palette();
  const items = actions();
  for (const id of ['graph', 'explorer', 'commander', 'remotes', 'refresh', 'search', 'saved-action-0', 'conflicts']) {
    assert.ok(!items.has(id), id);
  }
  for (const id of ['sub-inspect', 'sub-compare', 'merge-preview', 'outgoing', 'incoming', 'saved-action-1', 'check-submodules']) {
    assert.ok(items.has(id), id);
  }
  assert.equal(items.get('saved-action-1').badge, 'Review saved');
  assert.deepEqual(calls, []);
  await items.get('init-update-submodules').fn();
  assert.deepEqual(calls, [], 'declining updates must run nothing');
  state.selectedEntry = { kind: 'folder', relative_path: 'work/src' };
  assert.ok(actions().has('path-history'));
  state.view = 'remotes';
  assert.ok(!actions().has('path-history'), 'old Explorer selection');
  state.repository.head_detached = true;
  assert.ok(!actions().has('outgoing'));
  ctx.refs.mergeConflictsBanner.hidden = false;
  state.pendingMainConflicts = ['config'];
  assert.ok(actions().has('conflicts'));
  state.repository = null;
  assert.deepEqual([...actions().keys()], ['open-repo', 'status-diagnostic']);
});

test('project checks are bound to the displayed root, and a module graph uses the module', () => {
  const { ctx, state, calls, actions } = palette();
  const scopes = ctx.consoleAvailableScopes();
  state.consoleScopeOverride = model.consoleScopeOverrideFor(scopes, scopes.scopes.find(s => s.kind === 'submodule').key);
  actions().get('staged').fn();
  assert.deepEqual(calls[0], ['git diff --cached --name-status', '/project']);
  state.view = 'graph';
  state.submoduleGraph = { name: 'module', relativePath: 'work/module', repository: { path: '/project/work/module' } };
  const items = actions();
  assert.ok(!items.has('sub-inspect') && !items.has('init-update-submodules') && !items.has('fetch-project'));
  items.get('unstaged').fn();
  assert.deepEqual(calls[1], ['git diff --stat', '/project/work/module']);
});

test('manual terminal commands abort if the directory changes while confirming', async () => {
  let path = 'original';
  const ctx = {
    state: { repository: { path }, consoleCommandRunning: false },
    consoleGitTarget: () => ({ path }), normalizeTerminalCommand: text => text,
    looksDestructiveTerminalCommand: () => true,
    customConfirm: async text => { assert.match(text, /original/); path = 'changed'; return true; },
    setConsoleMode() {}, setCommandInputValue() {}, status() {},
    invoke() { assert.fail('must not launch after a directory change'); },
  };
  vm.runInNewContext(section('let consoleRunningTicker =', '// Live "what comes next" helper'), ctx);
  const result = await ctx.runTerminalFromConsole('git restore -- file.c');
  assert.equal(result.success, false);
  assert.match(result.stderr, /context changed/);
});

test('App actions keeps ordinary commands search-only and includes the manual status diagnostic', () => {
  const { ctx, calls, state, actions } = palette();
  const ids = query => tools.groupActions([...actions().values()], query).flatMap(g => g.items.map(i => i.cmd.id));
  const home = ['pre-push', 'merge-preview', 'unpublished', 'workspace-health', 'branch-start', 'cleanup', 'status-diagnostic',
    'check-submodules', 'module-versions', 'fetch-project'];
  assert.deepEqual(ids(''), home);
  assert.deepEqual(ids('  '), home);
  for (const id of ['commit', 'push', 'pull', 'stash', 'new-branch', 'reset', 'merge', 'fetch', 'fetch-all']) {
    assert.equal(ids(id.replace('-', ' '))[0], id);
  }
  assert.ok(ids('git status').includes('workspace-health'));
  assert.ok(ids('mine').includes('saved-action-1'));
  assert.ok(ids('inspect').includes('sub-inspect'));
  assert.deepEqual(ids(''), home);
  state.repository.head_detached = true;
  state.branches = [];
  assert.deepEqual(ids(''), home);
  for (const id of ['pre-push', 'merge-preview', 'branch-start', 'pull', 'reset']) assert.equal(actions().get(id).disabled, true);
  state.view = 'graph';
  state.submoduleGraph = { name: 'module', relativePath: 'work/module', repository: { path: '/project/work/module' } };
  for (const id of ['commit', 'push', 'pull', 'stash', 'fetch', 'fetch-all', 'init-update-submodules']) assert.ok(!actions().has(id));
  ctx.state.repository = null;
  assert.deepEqual(ids(''), ['open-repo', 'status-diagnostic']);
  assert.deepEqual(calls, []);
});

test('project-only commands confirm or open a review, and refuse a stale project', async () => {
  const { ctx, calls, state, actions } = palette();
  ctx.syncCurrent = () => calls.push('pull');
  ctx.stashWork = config => calls.push(['stash', config.projectOnly]);
  ctx.openPublish = config => calls.push(['publish', config.projectOnly]);
  const list = actions();
  await list.get('pull').fn();
  await list.get('stash').fn();
  assert.deepEqual(calls, []);
  ctx.customConfirm = async message => {
    assert.match(message, /\/project/);
    return true;
  };
  await list.get('push').fn();
  await list.get('stash').fn();
  assert.deepEqual(calls, [['publish', true], ['stash', true]]);
  ctx.customConfirm = async () => { state.repository.head_oid = 'different'; return true; };
  await list.get('pull').fn();
  assert.equal(calls.length, 2);
});

test('pre-merge and shared base use the chosen ref and honor the action target', async () => {
  const { ctx, calls, actions } = palette();
  ctx.ActionReview = { chooseBranch: ({ run }) => run('refs/remotes/upstream/release-2.1') };
  ctx.mergeTargetForMain = () => ({ targetPath: '' });
  ctx.openMergePreview = (target, ref) => calls.push([ref, target.targetPath]);
  ctx.handleError = assert.fail;
  await actions().get('merge-preview').fn();
  await actions().get('branch-start').fn();
  assert.deepEqual(calls, [
    ['refs/remotes/upstream/release-2.1', ''],
    ['git merge-base HEAD refs/remotes/upstream/release-2.1', '/project'],
  ]);
  await ctx.findBranchStartCommit({ path: '/project' }, 'refs/heads/not$SAFE');
  assert.equal(calls.length, 2);
});

test('workspace reports are scoped to the displayed checkout and launched on demand', () => {
  const { ctx, calls, state, actions } = palette();
  Object.assign(ctx, { invoke: assert.fail, esc: String, submodulePublishRisksHtml: String,
    ActionReview: { review: options => calls.push(options) } });
  const commands = actions();
  assert.deepEqual(calls, []);
  commands.get('pre-push').fn();
  assert.equal(calls[0].branch, 'feature');
  assert.equal(calls[0].upstream, 'origin/feature');
  assert.equal(calls[0].repositoryPath, '/project');
  state.view = 'graph';
  state.submoduleGraph = { name: 'module', relativePath: 'work/module', repository: { path: '/project/work/module' } };
  assert.equal(calls[0].current(), false);
  for (const id of ['workspace-health', 'unpublished', 'module-versions']) actions().get(id).fn();
  assert.deepEqual(calls.slice(1).map(c => c.kind), ['health', 'unpublished', 'versions']);
  assert.ok(calls.slice(1).every(c => c.repositoryPath === '/project/work/module' && c.current()));
});

test('pre-push reports use the Publish destination, handle stale results and never push or fetch', async () => {
  const { prePush } = require('../frontend/action-review.js');
  const calls = [];
  const invoke = async (command, args) => {
    calls.push(command);
    assert.deepEqual([args.repositoryPath, args.branch, args.remote], ['/project', 'local-name', 'server']);
    if (command === 'publish_status') return { commits: [{ id: 'abc123', subject: 'Demo' }], outgoing_count: 7,
      remote_branch_exists: true, remote_branch: 'server/local-name', ahead: 8, behind: 3 };
    if (command === 'submodule_publish_risks') {
      assert.equal(args.uptoCommit, '');
      throw new Error('incomplete history');
    }
    assert.fail(command);
  };
  const report = await prePush(invoke, '/project', 'local-name', 'server', () => true);
  assert.match(report.summary, /local-name → server\/local-name · 8 ahead · 3 behind/);
  assert.match(report.scope, /7 commits.*showing 1/);
  assert.equal(report.rows[0].head, 'abc123');
  assert.match(report.warning, /incomplete history/);
  assert.equal(await prePush(invoke, '/project', 'local-name', 'server', () => false), undefined);
  assert.deepEqual(calls, ['publish_status', 'submodule_publish_risks', 'publish_status']);
});

test('reports distinguish uncertainty, local tips, different revisions and active operations', () => {
  const { describe } = require('../frontend/action-review.js');
  const rows = (...kinds) => kinds.map(kind => ({ kind }));
  assert.match(describe('versions', rows('different', 'unknown', 'conflict', 'same')).summary, /1 different · 1 matching · 2 unverified/);
  assert.match(describe('unpublished', rows('local', 'ahead', 'tracked', 'unknown')).summary, /1 checkout ahead.*1 local.*1 unverified/);
  assert.match(describe('health', rows('operation', 'lock', 'conflict')).summary, /1 changed · 1 conflict · Operation in progress · Index locked/);
  assert.match(describe('health', rows('unknown')).summary, /Incomplete/);
});

test('performance checks require explicit launch, use the displayed project and never open a chosen folder', async () => {
  const { ctx, state, actions, calls } = palette();
  ctx.inFlightRepositoryWrites = 0;
  ctx.jsPerfLog = () => {};
  ctx.ActionReview = { diagnose: ({repositoryPath, preOpen}) => calls.push([repositoryPath, preOpen]) };
  ctx.invoke = async cmd => { calls.push(cmd); return '/unopened'; };
  const button = actions().get('status-diagnostic');
  await button.fn();
  assert.deepEqual(calls, [], 'initial scan still pending');
  state.statusReady = true;
  ctx.inFlightRepositoryWrites = 1;
  await button.fn();
  ctx.inFlightRepositoryWrites = 0;
  state.navigationStatusPending = true;
  await button.fn();
  assert.deepEqual(calls, []);
  state.navigationStatusPending = false;
  await button.fn();
  assert.deepEqual(calls, [['/project', false]]);
  state.view = 'graph';
  state.submoduleGraph = { name: 'module', relativePath: 'work/module', repository: { path: '/project/work/module' } };
  await button.fn();
  assert.equal(calls.length, 1, 'stale target');
  await actions().get('status-diagnostic').fn();
  assert.deepEqual(calls.pop(), ['/project/work/module', false]);
  state.repository = null;
  await actions().get('status-diagnostic').fn();
  assert.deepEqual(calls.slice(1), ['choose_folder', ['/unopened', true]]);
  assert.equal(state.repository, null);
  ctx.invoke = async () => null;
  await actions().get('status-diagnostic').fn();
  assert.equal(calls.length, 3, 'folder selection cancelled');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const tools = require('../frontend/console-tools.js');

test('partial Git and bare subcommands have explanations, including status vs stash', () => {
  for (const prefix of ['git sta', 'sta', ' git   sta']) {
    const rows = tools.suggestions(prefix);
    assert.deepEqual(rows.map(row => row.command), ['git status', 'git stash']);
    assert.match(rows[0].description, /untracked/);
    assert.match(rows[1].description, /Save local changes/);
  }
  assert.ok(tools.suggestions('git ').length > 30);
  for (const name of tools.names) assert.ok(tools.suggestions('git ' + name)[0].description);
});

test('explain options as they are typed and preserve earlier flags', () => {
  const matches = text => tools.suggestions(text).filter(r => !r.current).map(r => r.command);
  assert.deepEqual(matches('git diff --sta'), ['git diff --staged', 'git diff --stat']);
  assert.ok(matches('git status --short --b').includes('git status --short --branch'));
  assert.ok(matches('git submodule status --r').includes('git submodule status --recursive'));
  assert.match(tools.suggestions('git stash list')[0].description, /across branches/);
  assert.ok(tools.suggestions('git reset --hard HEAD')[0].warning);
  assert.ok(!matches('git status --short ').includes('git status --short --short'));
});

test('do not reinterpret shell programs, pipelines or arbitrary paths', () => {
  for (const input of ['pwd', 'restore', 'git status && echo ok', 'git diff | cat', 'git __proto__', 'git constructor']) {
    assert.deepEqual(tools.suggestions(input), []);
  }
  assert.equal(tools.suggestions('git diff -- my-file').length, 1);
  assert.ok(!tools.bare.includes('restore'));
});

test('presets and personal commands are distinguishable even with matching names', () => {
  const action = { name: 'Check', commands: ['git status'] };
  assert.ok(tools.isPreset(action, [action]));
  assert.ok(!tools.isPreset({ ...action, commands: ['git branch'] }, [action]));
  assert.ok(!tools.isPreset({ ...action, custom: true }, [action]));
});

test('selection and conflict actions rank high, dangerous actions last and search can match commands', () => {
  const commands = [
    { name: 'Clean', id: 'saved-action-0', danger: true, source: 'preset' },
    { name: 'Inspect', id: 'sub-inspect' }, { name: 'Commit', id: 'commit' },
    { name: 'Resolve', id: 'conflicts', tags: ['relevant'] },
    { name: 'Review', id: 'saved-action-1', source: 'personal', description: 'git status --short' },
  ];
  assert.deepEqual(tools.groupActions(commands, ''), []);
  const groups = tools.groupActions(commands.map(c => ({ ...c, keywords: 'match' })), 'match');
  assert.deepEqual(groups.map(g => g.id), ['context', 'work', 'personal', 'danger']);
  assert.equal(tools.groupActions(commands, 'status', [])[0].items[0].cmd.name, 'Review');
  assert.equal(groups.flatMap(g => g.items).length, commands.length);
});

test('save simple chains as steps but preserve quoted arguments and nested commands', () => {
  const nested = 'git submodule foreach "git status && git diff"';
  assert.deepEqual(tools.splitCommands('git status && git diff\r\n\n' + nested), ['git status', 'git diff', nested]);
});


const vm = require('node:vm');
const fs = require('node:fs');
const app = fs.readFileSync(require.resolve('../frontend/app.js'), 'utf8');
function section(from, to) {
  const start = app.indexOf(from), end = app.indexOf(to, start + 1);
  assert.ok(start >= 0 && end > start);
  return app.slice(start, end);
}

test('a late command result cannot replace the saved or built-in actions list', () => {
  for (const consoleMode of ['commands', 'saved']) {
    vm.runInNewContext(section('function renderConsoleTranscript()', 'function consoleEntryAsText') +
      '\nrenderConsoleTranscript();', { state: { consoleMode }, $() { assert.fail('inactive transcript touched DOM'); } });
  }
});

test('opening, cancelling and editing a dangerous preset never run it or remove confirmation', () => {
  const fields = new Map(), events = {};
  const $ = id => {
    if (!fields.has(id)) fields.set(id, {
      addEventListener(type, fn) { events[type] = fn; },
      focus() {}, setSelectionRange() {}, scrollIntoView() {},
      classList: { add() {}, remove() {} }, querySelector: () => $('#saved'),
    });
    return fields.get(id);
  };
  const preset = { name: 'Old', commands: ['git status', 'git clean -fd'], warning: 'Delete files', danger: true };
  const state = { savedActions: [preset] };
  let saved;
  const context = {
    $, state, ConsoleTools: tools, commandPaletteOpen: true, activeCommands: [],
    saveSavedActions: items => { saved = items; }, buildCommands: () => [],
    renderSavedActions() {}, status() {}, setCommandInputValue() {},
  };
  vm.createContext(context);
  vm.runInContext(section('let editingAction =', 'async function deleteSavedAction'), context);
  context.addOrEditSavedAction(0);
  assert.equal($('#actionCommands').value, preset.commands.join('\n'));
  assert.equal($('#actionWarning').hidden, false);
  $('#actionName').value = 'Temporary';
  context.closeActionEditor();
  assert.equal(saved, undefined);
  assert.equal(state.savedActions[0].name, 'Old');
  context.addOrEditSavedAction(0);
  $('#actionName').value = 'Edited';
  events.submit({ preventDefault() {} });
  assert.equal(saved[0].name, 'Edited');
  assert.equal(saved[0].custom, true);
  assert.equal(saved[0].warning, 'Delete files');
  assert.equal(saved[0].danger, true);
  assert.deepEqual(saved[0].commands, preset.commands);
});

test('restore is flagged destructive unless it only touches the index', () => {
  const context = {};
  vm.runInNewContext(section('const DESTRUCTIVE_TERMINAL_PATTERN', 'function consoleAvailableScopes'), context);
  const { looksDestructiveTerminalCommand: destructive } = context;
  assert.ok(destructive('git restore -- file.c'));
  assert.ok(destructive('git restore --source=HEAD -- file.c'));
  assert.ok(!destructive('git restore --staged -- file.c'));
  assert.ok(destructive('git restore --staged --worktree -- file.c'));
  assert.ok(destructive('git restore --worktree --staged -- file.c'));
});

test('reviewing a destructive preset and declining runs no commands', async () => {
  const context = {
    consoleGitTarget: () => ({ label: 'Selected submodule', path: '/repo/modules/example' }),
    normalizeSavedAction: value => value,
    customConfirm(text) {
      assert.match(text, /\/repo\/modules\/example/);
      assert.match(text, /git clean -fd/);
      return false;
    },
    runTerminalFromConsole() { assert.fail('should not execute'); },
  };
  vm.runInNewContext(section('async function runSavedAction(', 'function renderSavedActions('), context);
  const result = await context.runSavedAction({ name: 'Cleanup', danger: true, commands: ['git clean -fd'] });
  assert.equal(result.success, false);
  assert.equal(result.stderr, 'Cancelled.');
});


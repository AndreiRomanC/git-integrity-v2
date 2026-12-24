'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const app = fs.readFileSync(path.join(__dirname, '../frontend/app.js'), 'utf8');

function harness() {
  const calls = [], refreshes = [], logs = [];
  const context = { state: { repository: { path: 'repo' }, statusReady: true }, repoOpenGeneration: 1,
    activeStagingOperation: null, pendingToggleFlight: null, pendingToggles: new Map(),
    performance, status() {}, jsPerfLog: (message, elapsed) => logs.push({ message, elapsed }), refs: { stashesDialog: { open: false } }, stashDialogContext: null,
    window: { __TAURI__: { core: { invoke: (command, args) => new Promise((resolve, reject) => calls.push({ command, args, resolve, reject })) } } },
    loadRepository: async repo => { refreshes.push(repo); },
    checkForMergeConflicts: async () => { refreshes.push('conflicts'); },
    refreshStashesList: async () => { refreshes.push('stashes'); },
  };
  vm.createContext(context);
  vm.runInContext(app.slice(0, app.indexOf('const $ =')) +
    app.slice(app.indexOf('async function refreshAfterMutationFailure('), app.indexOf('function parseChangedSubmodulePaths(')) +
    '\nglobalThis.call = invoke;', context);
  return { context, calls, refreshes, logs };
}

test('targeted IPC diagnostics correlate start and completion without logging arguments', async () => {
  const h = harness();
  const pending = h.context.call('commit_staged', { message: 'PRIVATE_COMMIT_MESSAGE', path: 'PRIVATE_REPO_PATH' });
  h.calls[0].resolve({});
  await pending;
  const traces = h.logs.filter(item => item.message.startsWith('ipc_trace:'));
  assert.equal(traces.length, 2);
  assert.match(traces[0].message, /request=1 command=commit_staged event=start at=/);
  assert.match(traces[1].message, /request=1 command=commit_staged event=success/);
  assert.ok(traces.every(item => item.elapsed >= 0));
  assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE_/);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.refreshes, []);
});

test('comparison error diagnostics record categories, never raw sensitive errors', async () => {
  for (const [message, category] of [
    ['Binary files or files over 1 MB PRIVATE_TOKEN', 'binary-or-size-limit'],
    ['No remote-tracking branch PRIVATE_PATH', 'missing-submodule-remote'],
    ['File does not exist in the selected remote PRIVATE_PATH', 'file-absent-in-remote'],
    ['Cannot read local file PRIVATE_PATH', 'local-file-read-failed'],
    ['PRIVATE_TOKEN unexpected response', 'unclassified'],
  ]) {
    const h = harness();
    const pending = h.context.call('compare_file_contents', { path: 'PRIVATE_PATH' });
    const rejection = assert.rejects(pending, error => error.message === message);
    h.calls[0].reject(new Error(message));
    await rejection;
    assert.ok(h.logs.some(item => item.message === `ipc_trace: request=1 command=compare_file_contents event=error category=${category}`));
    assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE_/);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.refreshes, []);
  }
});

test('diagnostic logging itself is not traced recursively', async () => {
  const h = harness();
  const pending = h.context.call('frontend_perf_log', {});
  h.calls[0].resolve();
  await pending;
  assert.deepEqual(h.logs, []);
  assert.equal(h.calls.length, 1);
});

test('detached Push preview is a blocked precondition, while other push failures remain errors', async () => {
  const detached = 'Push unavailable — detached HEAD at 99d2b0b5. Use Change version or New branch. PRIVATE';
  for (const [command, message, blocked] of [
    ['push_submodule_preview', detached, true],
    ['push_submodule_preview', 'Push failed: PRIVATE network error mentioning detached HEAD', false],
    ['push_submodule', detached, false],
  ]) {
    const h = harness();
    const pending = h.context.call(command, { relativePath: 'PRIVATE_MODULE' });
    const rejected = assert.rejects(pending, error => error.message === message);
    h.calls[0].reject(new Error(message)); await rejected;
    assert.ok(h.logs.some(l => l.message === `invoke(${command}) ${blocked ? 'BLOCKED' : 'ERROR'}`));
    if (blocked) assert.ok(h.logs.some(l => /event=blocked category=detached-head$/.test(l.message)));
    assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE/);
    assert.equal(h.calls.length, 1); assert.deepEqual(h.refreshes, []);
  }
});

test('detached Push dialog explains the next step and cannot publish', async () => {
  const h = harness(), nodes = {};
  h.context.$ = id => nodes[id] ||= { textContent: '', innerHTML: '', disabled: false, showModal() { this.open = true; } };
  h.context.esc = value => String(value).replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  vm.runInContext(app.slice(app.indexOf('async function pushSubmodule('), app.indexOf('async function fetchSubmodule(')), h.context);
  const pending = h.context.pushSubmodule({ name: 'module', kind: 'submodule', relative_path: 'modules/module' });
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].command, 'push_submodule_preview');
  h.calls[0].reject('Push unavailable — detached HEAD at 99d2b0b5. Use Change version or New branch.');
  await pending;
  assert.equal(nodes['#confirmSubmodulePublish'].disabled, true);
  assert.equal(nodes['#submodulePublishDialog'].open, true);
  assert.match(nodes['#submodulePublishSummary'].textContent, /Detached HEAD.*local branch required/);
  assert.match(nodes['#submodulePublishStatus'].textContent, /No fetch or push was attempted/);
  assert.equal(h.calls.length, 1); assert.deepEqual(h.refreshes, []);
});

test('PR link IPC diagnostics distinguish validation, launch, wait and exit without logging the URL', async () => {
  for (const stage of ['validation', 'launch', 'wait', 'exit']) {
    const h = harness();
    const pending = h.context.call('open_status_check_url', { url: 'https://github.com/?token=PRIVATE' });
    const rejected = assert.rejects(pending);
    h.calls[0].reject(`[check-link:${stage}] PRIVATE_DETAILS`); await rejected;
    assert.ok(h.logs.some(l => l.message.endsWith(`event=error category=check-link-${stage}`)));
    assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE/);
    assert.equal(h.calls.length, 1); assert.deepEqual(h.refreshes, []);
  }
});

test('snapshot directory/list failures are correlated without arguments, raw errors or recovery writes', async () => {
  for (const command of ['compare_git_revisions_directory', 'compare_git_revisions_file_list',
    'compare_submodule_revisions_directory', 'compare_submodule_revisions_file_list',
    'compare_github_module_revisions_directory', 'compare_github_module_revisions_file_list',
    'compare_workspace_revision', 'submodule_comparison_details']) {
    const h = harness();
    const pending = h.context.call(command, { repositoryPath: 'PRIVATE_PATH', leftRef: 'PRIVATE_REF', rightRef: 'PRIVATE_REF' });
    const rejected = assert.rejects(pending, /Comparison is incomplete/);
    h.calls[0].reject(new Error('Cannot read left snapshot: PRIVATE_OBJECT. Comparison is incomplete; this is not an absent path.'));
    await rejected;
    assert.ok(h.logs.some(item => item.message === `ipc_trace: request=1 command=${command} event=error category=snapshot-read-failed`));
    assert.equal(h.logs.filter(item => item.message.startsWith('ipc_trace:')).length, 2);
    assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE_/);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.refreshes, []);
  }
});

test('Merge/Stash failure refreshes repository and conflicts but preserves original error', async () => {
  for (const command of ['merge_branch', 'resolve_conflict', 'open_merge_tool', 'pop_stash', 'apply_stash', 'restore_stash_paths', 'stash_changes', 'complete_merge']) {
    const h = harness();
    h.context.refs.stashesDialog.open = true;
    h.context.stashDialogContext = {};
    const pending = h.context.call(command, { repositoryPath: 'repo' });
    const rejected = assert.rejects(pending, /original failure/);
    h.calls[0].reject(new Error('original failure'));
    await rejected;
    assert.deepEqual(h.refreshes, ['repo', 'conflicts', 'stashes']);
  }
});

test('successful mutation does not introduce any recovery refresh', async () => {
  const h = harness();
  const pending = h.context.call('merge_branch', { repositoryPath: 'repo' });
  h.calls[0].resolve({ status: 'merged' });
  await pending;
  assert.deepEqual(h.refreshes, []);
});

test('late mutation failure cannot reload another repository or a reopened context', async () => {
  for (const differentRepo of [true, false]) {
    const h = harness();
    const pending = h.context.call('stash_changes', { repositoryPath: 'repo' });
    const rejected = assert.rejects(pending, /failure/);
    h.context.repoOpenGeneration++;
    if (differentRepo) h.context.state.repository.path = 'other';
    h.calls[0].reject(new Error('failure'));
    await rejected;
    assert.deepEqual(h.refreshes, []);
  }
});

test('recovery refresh failure never hides the original Git error', async () => {
  const h = harness();
  h.context.loadRepository = async () => { throw new Error('refresh failed'); };
  const pending = h.context.call('merge_branch', { repositoryPath: 'repo' });
  const rejected = assert.rejects(pending, /original failure/);
  h.calls[0].reject(new Error('original failure'));
  await rejected;
});

test('incompatible mutation and repository reload cannot overtake staging', async () => {
  const h = harness();
  h.context.activeStagingOperation = Promise.resolve();
  for (const command of ['checkout_commit', 'merge_branch', 'stash_changes', 'load_repository']) {
    await assert.rejects(h.context.call(command, {}), error => /Stage\/Unstage/.test(String(error)));
  }
  assert.equal(h.calls.length, 0);
  const read = h.context.call('path_history', {});
  h.calls[0].resolve([]);
  await read;
  const stage = h.context.call('stage_files', {});
  h.calls[1].resolve({});
  await stage;
});

test('stash refusals have safe reasons, keep their original error and never repeat the write', async () => {
  for (const [command, message, category] of [
    ['pop_stash', 'Cannot apply the complete stash because this repository already has uncommitted work (2 total, 1 untracked).', 'dirty-tree'],
    ['restore_stash_paths', "Cannot restore because 'PRIVATE/name' already has uncommitted work.", 'local-changes'],
    ['restore_stash_paths', "Cannot restore 'PRIVATE/index.lock' because an untracked file is already there.", 'untracked'],
    ['restore_stash_paths', "Cannot restore 'PRIVATE/name' because an ignored file is already there.", 'ignored'],
    ['restore_stash_paths', "Cannot restore 'PRIVATE/name' because a file already exists there.", 'existing-file'],
    ['restore_stash_paths', 'Cannot restore through a symbolic-link folder: PRIVATE', 'symlink'],
    ['apply_stash', 'The destination branch or commit changed. Refresh Stashes before continuing.', 'target-changed'],
    ['drop_stash', 'The stash list changed. Refresh it before restoring or deleting.', 'stale'],
    ['stash_entry_details', 'This stash no longer exists. Refresh the stash list.', 'stale'],
    ['apply_stash', 'Cannot apply a stash while a merge, rebase, cherry-pick, or conflict resolution is in progress.', 'busy'],
    ['stash_file', 'Nothing to stash in the selected scope.', 'empty'],
  ]) {
    const h = harness();
    const pending = h.context.call(command, { repositoryPath: 'PRIVATE', stashId: 'PRIVATE_ID', paths: ['PRIVATE/name'] });
    const caught = assert.rejects(pending, error => error === message);
    h.calls[0].reject(message); await caught;
    assert.equal(h.calls.length, 1);
    assert.ok(h.logs.some(l => l.message === `ipc_trace: request=1 command=${command} event=blocked category=stash-blocked-${category}`), message);
    assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE/);
  }
});
test('stash conflicts and partial outcomes are neither clean success nor preventive refusals', async () => {
  for (const command of ['apply_stash', 'pop_stash']) {
    for (const conflicts of [false, true]) {
      const h = harness(), pending = h.context.call(command, { stashId: 'PRIVATE_ID' });
      h.calls[0].resolve(conflicts);
      assert.equal(await pending, conflicts);
      const event = conflicts ? 'conflict category=stash-conflicts' : 'success';
      assert.equal(h.logs.at(-1).message, `ipc_trace: request=1 command=${command} event=${event}`);
      assert.equal(h.calls.length, 1);
    }
  }
  for (const [command, message, category] of [
    ['pop_stash', 'Applied, but the stash was kept because deletion failed: PRIVATE', 'stash-applied-kept'],
    ['apply_stash', 'Stash apply did not complete; some files may have changed. PRIVATE', 'stash-apply-incomplete'],
    ['restore_stash_paths', 'PRIVATE\nSome selected files may already have been restored.', 'stash-restore-incomplete'],
    ['stash_changes', 'Stash did not complete. Check the stash list. PRIVATE', 'stash-save-incomplete'],
  ]) {
    const h = harness(), pending = h.context.call(command, {});
    const caught = assert.rejects(pending, error => error === message);
    h.calls[0].reject(message); await caught;
    assert.ok(h.logs.some(l => l.message.endsWith('event=error category=' + category)));
    assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE/);
  }
});
test('Git failures distinguish unavailable directories, object lookup, access and locks without raw log text', async () => {
  for (const [command, message, category] of [
    ['open_repository_fast', 'The selected folder does not exist', 'folder-missing'],
    ['open_repository_fast', 'The selected path is not a folder', 'not-a-folder'],
    ['open_repository_fast', 'The selected folder is unavailable', 'folder-unavailable'],
    ['open_repository_fast', 'Access denied to the selected folder', 'permission-denied'],
    ['open_repository_fast', 'Cannot open Git repository: PRIVATE not found', 'repository-open-failed'],
    ['switch_branch', 'fatal: object PRIVATE not found', 'missing-ref-or-object'],
    ['checkout_commit', 'error: local changes would be overwritten by checkout: PRIVATE', 'local-changes'],
    ['switch_branch', 'fatal: Unable to create PRIVATE/.git/index.lock', 'git-lock'],
    ['push_submodule', 'fatal: Authentication failed for PRIVATE', 'authentication'],
    ['fetch_remote', 'fatal: Could not resolve host: PRIVATE', 'network'],
  ]) {
    const h = harness(), pending = h.context.call(command, { path: 'PRIVATE' });
    const caught = assert.rejects(pending, error => error.message === message);
    h.calls[0].reject(new Error(message)); await caught;
    assert.ok(h.logs.some(l => l.message.endsWith('event=error category=' + category)));
    assert.doesNotMatch(JSON.stringify(h.logs), /PRIVATE/);
  }
});

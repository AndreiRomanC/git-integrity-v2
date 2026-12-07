const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, '../frontend/app.js'), 'utf8');
const source = app.match(/async function switchRemoteTrackingBranch\([^]*?\n}/)[0];
const blocked = { message: 'Local changes would be overwritten by checkout: file.txt', discard_confirmation: { head: 'old', remote_revision: 'target', local_revision: null } };
const result = { branch: 'feature', upstream: 'team/feature', revision: 'target', created: true };
function harness(outcomes = [result]) {
  const calls = [], prompts = [], errors = [], statuses = [], reloads = [], toasts = [];
  const repository = { path: '/repo', name: 'project', isSubmodule: false };
  let finished = 0;
  const context = {
    repoOpenGeneration: 1, activeRepositoryContext: () => repository,
    remoteBranchShortName: name => name.split('/').slice(1).join('/'),
    beginButtonOperation: () => () => finished++, flushPendingTogglesNow: async () => {},
    status: (...args) => statuses.push(args), handleError: e => errors.push(e),
    loadRepository: async (...args) => reloads.push(args), showOperationToast: (...args) => toasts.push(args),
    openSubmoduleGraph: async (...args) => reloads.push(args),
    customConfirm: async (...args) => { prompts.push(args); return false; },
    invoke: async (name, args) => {
      calls.push({ name, args });
      const value = outcomes.shift();
      if (value?.message || typeof value === 'string') throw value;
      return value;
    },
  };
  vm.createContext(context); vm.runInContext(source, context);
  return { context, repository, calls, prompts, errors, statuses, reloads, toasts, finished: () => finished,
    run: () => context.switchRemoteTrackingBranch('team/feature') };
}
test('ordinary remote checkout is a single safe request followed by refresh', async () => {
  const h = harness(); await h.run();
  assert.equal(h.calls.length, 1); assert.equal(h.prompts.length, 0);
  assert.equal(h.calls[0].name, 'checkout_remote_tracking_branch');
  assert.equal(h.calls[0].args.discardConfirmation, undefined);
  assert.equal(h.reloads.length, 1); assert.match(h.toasts[0][0], /Created and switched/);
  assert.equal(h.finished(), 1);
});
test('declining the destructive warning never performs a forced checkout', async () => {
  const h = harness([blocked]); await h.run();
  assert.equal(h.calls.length, 1); assert.equal(h.reloads.length, 0);
  assert.equal(h.prompts.length, 1); assert.equal(h.prompts[0][1].danger, true);
  assert.match(h.prompts[0][0], /staged and unstaged/);
  assert.match(h.prompts[0][0], /untracked or ignored/);
  assert.match(h.prompts[0][0], /Submodules are not recursively updated/);
  assert.match(h.prompts[0][0], /No backup/);
  assert.match(h.statuses.at(-1)[0], /cancelled/); assert.equal(h.errors.length, 0);
});
test('accepting the warning passes the exact backend confirmation and no reset/clean command', async () => {
  const h = harness([blocked, result]);
  h.context.customConfirm = async () => true;
  await h.run();
  assert.deepEqual(h.calls.map(c => c.name), ['checkout_remote_tracking_branch', 'checkout_remote_tracking_branch']);
  assert.equal(h.calls[1].args.discardConfirmation, blocked.discard_confirmation);
  assert.equal(h.reloads.length, 1); assert.equal(h.errors.length, 0);
});
test('a replaced submodule warning names the affected folders and cancellation preserves them', async () => {
  const h = harness([{ ...blocked, discard_confirmation: { ...blocked.discard_confirmation, replaced_submodule_worktrees: ['vendor/module'] } }]);
  await h.run();
  assert.equal(h.calls.length, 1);
  assert.match(h.prompts[0][0], /submodule folder\(s\) may be removed or replaced, including local edits:\nvendor\/module/);
});
test('locks, generic errors and ambiguous upstreams never offer force', async () => {
  for (const error of ['index.lock exists', { message: 'branch already tracks another remote', discard_confirmation: null }]) {
    const h = harness([error]); await h.run();
    assert.equal(h.prompts.length, 0); assert.equal(h.calls.length, 1);
    assert.equal(h.errors[0], error.message || error);
  }
});
test('changing repository during confirmation or staging flush prevents a stale checkout', async () => {
  for (const phase of ['confirmation', 'staging']) {
    const h = harness([blocked, result]);
    if (phase === 'confirmation') h.context.customConfirm = async () => { h.context.repoOpenGeneration++; return true; };
    else h.context.flushPendingTogglesNow = async () => { h.repository.path = '/other'; };
    // The operation snapshots path by value through the real repository context.
    if (phase === 'staging') h.context.activeRepositoryContext = () => ({ ...h.repository });
    await h.run();
    assert.equal(h.calls.length, phase === 'confirmation' ? 1 : 0);
    assert.equal(h.reloads.length, 0); assert.equal(h.finished(), 1);
  }
});
test('a failed confirmed checkout refreshes partial state and does not retry', async () => {
  const h = harness([blocked, { message: 'Access denied during checkout', discard_confirmation: null }]);
  h.context.customConfirm = async () => true;
  await h.run();
  assert.equal(h.calls.length, 2); assert.equal(h.reloads.length, 1);
  assert.equal(h.errors[0], 'Access denied during checkout'); assert.equal(h.toasts.length, 0);
});
test('a hook failure after a normal switch refreshes actual state without retry or success toast', async () => {
  const h = harness([{ message: 'post-checkout hook failed', discard_confirmation: null, refresh_required: true }]);
  await h.run();
  assert.equal(h.calls.length, 1); assert.equal(h.reloads.length, 1);
  assert.equal(h.prompts.length, 0); assert.equal(h.toasts.length, 0);
  assert.equal(h.errors[0], 'post-checkout hook failed');
});
test('submodule branch switching keeps its existing dedicated workflow', async () => {
  const h = harness([result]); Object.assign(h.repository, { isSubmodule: true, parentPath: '/parent', relativePath: 'dep' });
  await h.run();
  assert.equal(h.calls[0].name, 'switch_submodule_version');
  assert.equal(h.calls[0].args.repositoryPath, '/parent');
  assert.equal(h.prompts.length, 0);
});

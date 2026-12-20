'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SubmoduleHealth: health } = require('../frontend/submodule-health.js');

const init = { state: 'missing', action: 'initialize', path: 'vendor/a', token: 'review-a', expected: 'a'.repeat(40) };
const link = { state: 'repairable', action: 'repair', path: 'vendor/b', token: 'review-b', expected: 'b'.repeat(40) };
const context = { repositoryPath: '/project', current: () => true, onProgress() {} };

test('only reviewed actions on eligible rows can reach Git', async () => {
  const protectedRows = [
    { ...init, token: null }, { ...link, expected: '' }, { ...init, action: 'repair' },
    { ...init, state: 'local' }, { ...link, state: 'attention' }, { ...init, state: 'healthy' },
  ];
  let count = 0;
  const results = await health.apply(protectedRows, { ...context, invoke: () => count++ });
  assert.equal(count, 0);
  assert.equal(results.length, protectedRows.length);
  assert.ok(results.every(row => row.result === 'Skipped'));
});

test('each selected path is rechecked with its own token, in order, never recursive', async () => {
  const calls = [];
  let running = 0, peak = 0;
  const results = await health.apply([link, init], {
    ...context, async invoke(command, args) {
      calls.push([command,args]);
      peak = Math.max(peak, ++running);
      await new Promise(resolve => setImmediate(resolve));
      running--;
    },
  });
  assert.deepEqual(calls, [
    ['repair_submodule_link', { repositoryPath: '/project', relativePath: 'vendor/b', reviewToken: 'review-b', expected: link.expected }],
    ['init_submodule', { repositoryPath: '/project', relativePath: 'vendor/a', reviewToken: 'review-a' }],
  ]);
  assert.equal(peak, 1);
  assert.deepEqual(results.map(r => r.result), ['Reconnected', 'Initialized']);
});

test('a stale review or Git error has a separate result and never triggers a fallback', async () => {
  let calls = 0;
  const results = await health.apply([init,link,{ ...init, path: 'vendor/c' }], {
    ...context, async invoke() {
      calls++;
      if (calls === 1) throw 'Skipped. Module changed.';
      if (calls === 2) throw 'Git error';
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(results.map(r => r.result), ['Skipped', 'Failed', 'Initialized']);
  assert.equal(results[1].reason, 'Git error');
});

test('stopping after the current item or switching repository skips the rest', async () => {
  let calls = 0;
  const results = await health.apply([init,link], {
    ...context, current: () => calls === 0, async invoke() { calls++; },
  });
  assert.equal(calls, 1);
  assert.deepEqual(results.map(r => r.result), ['Initialized', 'Skipped']);
});

test('all missing links stay visible above normal changes and only verified links can reconnect', async () => {
  const local = { ...link, state: 'local', action: null, token: null };
  const broken = { ...link, state: 'link_blocked', reason: 'Wrong URL' };
  const dirty = { ...link, reason: 'Local changes and different commit. Both will be kept.' };
  const rows = [local, { state: 'healthy' }, broken, dirty];
  const visible = health.visibleRows(rows, false);
  assert.deepEqual(visible, [dirty, broken, local]);
  assert.equal(health.visibleRows(rows, true).length, 4);
  const calls = [];
  const results = await health.apply(visible, { ...context, invoke: cmd => calls.push(cmd) });
  assert.deepEqual(calls, ['repair_submodule_link']);
  assert.deepEqual(results.map(r => r.result), ['Reconnected', 'Skipped', 'Skipped']);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { measureStatus } = require('../frontend/action-review.js');

function suite(overrides = {}) {
  const events = [], logs = [], calls = [];
  let active = 0, concurrent = 0;
  const args = { first: 'libgit2', repositoryPath: '/private/folder', preOpen: true,
    current: () => true, update: (probe, step, sample) => events.push([probe, step, sample?.result]),
    log: message => logs.push(message),
    invoke: async (name, data) => {
      active++;
      concurrent = Math.max(concurrent, active);
      calls.push({name, ...data});
      await Promise.resolve();
      active--;
      return { result: 'ok', logged: true, snapshot: 's1', signature: 'matching', ...overrides[data.probe] };
    } };
  return { run: options => measureStatus({...args, ...options}), calls, logs, events, concurrent: () => concurrent };
}

test('every first check runs each probe exactly once, in series, without refresh or real status writes', async () => {
  const probes = ['git', 'libgit2', 'no_submodules', 'no_untracked'];
  for (const first of probes) {
    const s = suite({no_submodules: {signature: 'filtered'}, no_untracked: {signature: 'different'}});
    assert.equal(s.calls.length, 0);
    const result = await s.run({first});
    assert.equal(s.calls[0].probe, first);
    assert.deepEqual(s.calls.map(c=>c.probe).sort(), probes);
    assert.deepEqual(s.calls.map(c=>c.step), [1,2,3,4]);
    assert.ok(s.calls.every(c=> c.name === 'diagnose_repository_performance' && c.preOpen &&
      c.repositoryPath === '/private/folder' && c.runId === s.calls[0].runId));
    assert.equal(s.concurrent(), 1);
    assert.deepEqual(result, {outcome:'complete', comparison:'match', logged:true});
    assert.equal(s.events.length, 8);
    assert.match(s.logs[0], /status_diagnostic: run=\d+ phase=end .* full_status=match/);
    assert.doesNotMatch(s.logs[0], /private|matching|filtered/);
  }
});

test('closing or cancelling the dialog never queues more work', async () => {
  const s = suite();
  const result = await s.run({current: () => !s.calls.length});
  assert.equal(result.outcome, 'stopped');
  assert.equal(s.calls.length, 1);
  assert.match(s.logs[0], /steps=1 result=stopped full_status=unknown/);
});

test('failed or stale samples cannot be reported as matching and Git errors do not hide libgit2 timings', async () => {
  for (const reason of ['busy','changed','unavailable','invalid_root']) {
    const s = suite({libgit2:{result:reason}});
    assert.equal((await s.run()).outcome, reason);
    assert.equal(s.calls.length, 1);
  }
  const changed = suite({git:{snapshot:'s2'}});
  assert.deepEqual(await changed.run(), {outcome:'changed',comparison:'unknown',logged:true});
  assert.equal(changed.calls.length, 2);
  const mismatch = suite({git:{signature:'other'}});
  assert.equal((await mismatch.run()).comparison, 'different');
  const failed = suite({git:{result:'git_failed',logged:false}});
  assert.deepEqual(await failed.run({first:'git'}), {outcome:'incomplete',comparison:'unknown',logged:false});
  assert.equal(failed.calls.length, 4);
  const ipc = suite();
  assert.equal((await ipc.run({invoke:async()=>{throw Error('private details');}})).outcome,'interrupted');
  assert.doesNotMatch(ipc.logs[0], /private/);
});

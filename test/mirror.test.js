// test/mirror.test.js — process tree history, projection revisions, and graceful shutdown checks
const test = require('node:test');
const assert = require('node:assert/strict');
const { accept } = require('../frame/ui-mirroring');
const { serve, shutdown } = require('../assembly');
const { buildTestSystem } = require('./fakes');
const POLLS = require('../polls/vocabulary');

const VOCABULARIES = [POLLS];
const KNOWN_TYPES = new Set([
  'App',
  ...VOCABULARIES.flatMap(v => Object.values(v.NODE_TYPES)),
]);

test('event history has no unknown status class, no unknown node types, and no unfinished work nodes', async () => {
  const { system, ctx } = buildTestSystem();
  try {
    const c = await system.actions['Polls.create'].call({
      title: 'Mirror test',
      options: 'Mon 10:00, Tue 14:00',
      quorum: 1,
    }, ctx);
    await system.actions['Polls.vote'].call({
      id: c.receipt.id,
      version: 1,
      participantId: 'alice',
      optionId: 'opt-1',
      choice: 'yes',
    }, ctx);
    await system.actions['Polls.finalize'].call({ id: c.receipt.id, version: 2 }, ctx);

    const snap = system.tree.getSnapshot();
    for (const ev of snap.eventsHistory) {
      assert.ok(KNOWN_TYPES.has(ev.node.nodeType), `unknown nodeType: ${ev.node.nodeType}`);
      const cls = system.tree.classify(ev.node.status, ev.node.namespace);
      assert.notEqual(cls, 'unknown', `unknown status: ${ev.node.status}`);
    }
    for (const node of Object.values(snap.nodesById)) {
      if (node.kind === 'work') {
        const cls = system.tree.classify(node.status, node.namespace);
        assert.ok(['completed', 'failed', 'cancelled'].includes(cls), `unfinished work node: ${node.nodeId}`);
      }
    }
  } finally {
    await shutdown(system);
  }
});

test('projection revisions are contiguous; accept distinguishes skip, duplicate, and gap', async () => {
  const { system, ctx } = buildTestSystem();
  const seen = [];
  const off = system.pollsMirror.subscribe(msg => seen.push(msg));
  try {
    const c = await system.actions['Polls.create'].call({
      title: 'Revisions',
      options: 'Mon 10:00, Tue 14:00',
    }, ctx);
    await system.actions['Polls.vote'].call({
      id: c.receipt.id,
      version: 1,
      participantId: 'alice',
      optionId: 'opt-1',
      choice: 'yes',
    }, ctx);
    assert.ok(seen.length >= 2);
    for (let i = 1; i < seen.length; i += 1) {
      assert.equal(seen[i].sync.prevRevision, seen[i - 1].sync.revision);
    }
    const snap = system.pollsMirror.getSnapshot();
    const r0 = accept(snap, undefined);
    assert.equal(r0.apply, true);
    assert.equal(accept(seen[0], r0.lastRevision).skip, 'already_in_snapshot');
    assert.equal(accept({ sync: { kind: 'live', revision: r0.lastRevision + 5, prevRevision: r0.lastRevision + 4 } }, r0.lastRevision).resync, 'revision_gap');
  } finally {
    off();
    await shutdown(system);
  }
});

test('shutdown closes intake, stops watchdog, and stops HTTP server', async () => {
  const { system, clock, ctx } = buildTestSystem();
  await serve(system);
  const addr = system.webServer.address();
  const health = await fetch(`${addr}/healthz`).then(r => r.json());
  assert.equal(health.ok, true);
  await shutdown(system);
  assert.equal(clock.pending(), 0);
  const deniedAfter = await system.actions['Polls.create'].call({
    title: 'After shutdown',
    options: 'Mon 10:00',
  }, ctx);
  assert.equal(deniedAfter.ok, false);
  assert.equal(deniedAfter.code, 'denied');
});

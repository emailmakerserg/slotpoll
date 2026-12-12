// test/slotpoll.test.js — SlotPoll domain tests (quorum, slot ranking, deadline expiration, notification filter + outbox, restore/shutdown)
const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryStore } = require('../world/store-memory');
const { assemble, boot, serve, shutdown } = require('../assembly');
const { tallyPoll } = require('../polls/quorum');
const { fakeClock, scriptedChance, OPERATOR, buildTestSystem } = require('./fakes');

test('poll creation, voting, and automatic transition open -> quorum_reached', async () => {
  const { system, ctx } = buildTestSystem();
  try {
    const created = await system.actions['Polls.create'].call({
      title: 'Sprint Planning',
      organizerId: 'org-1',
      options: '["Mon 10:00", "Tue 14:00", "Wed 16:00"]',
      quorum: 2,
    }, ctx);
    assert.equal(created.ok, true);
    assert.equal(created.receipt.kind, 'Created');
    assert.equal(created.receipt.state, 'open');
    assert.equal(created.receipt.options.length, 3);

    const id = created.receipt.id;

    // 1st participant votes — quorum not reached yet (1 < 2)
    const v1 = await system.actions['Polls.vote'].call({
      id,
      version: 1,
      participantId: 'alice',
      optionId: 'opt-1',
      choice: 'yes',
    }, ctx);
    assert.equal(v1.ok, true);
    assert.equal(v1.receipt.state, 'open');
    assert.equal(v1.receipt.quorumReached, false);

    // Second vote by the same participant on another slot does not increase unique voter count
    const v1b = await system.actions['Polls.vote'].call({
      id,
      version: 2,
      participantId: 'alice',
      optionId: 'opt-2',
      choice: 'if_need_be',
    }, ctx);
    assert.equal(v1b.ok, true);
    assert.equal(v1b.receipt.state, 'open');
    assert.equal(v1b.receipt.quorumReached, false);

    // 2nd participant votes — automatic transition open -> quorum_reached
    const v2 = await system.actions['Polls.vote'].call({
      id,
      version: 3,
      participantId: 'bob',
      optionId: 'opt-2',
      choice: 'yes',
    }, ctx);
    assert.equal(v2.ok, true);
    assert.equal(v2.receipt.state, 'quorum_reached');
    assert.equal(v2.receipt.arc, 'vote_reach_quorum');
    assert.equal(v2.receipt.quorumReached, true);

    const info = await system.actions['Polls.inspect'].call({ id }, ctx);
    assert.equal(info.receipt.kind, 'Poll');
    assert.equal(info.receipt.poll.state, 'quorum_reached');
    assert.equal(info.receipt.tally.votersCount, 2);
  } finally {
    await shutdown(system);
  }
});

test('pure quorum.js policy: best slot scoring (yes=2, if_need_be=1, no=0) and yes tie-breaker', () => {
  const options = [
    { id: 'opt-1', label: 'Mon 10:00' },
    { id: 'opt-2', label: 'Tue 14:00' },
    { id: 'opt-3', label: 'Wed 16:00' },
  ];
  // opt-1: 2 if_need_be = 2 points (0 yes)
  // opt-2: 1 yes = 2 points (1 yes) -> beats opt-1 on yes tie-breaker
  // opt-3: 1 yes + 1 if_need_be + 1 no = 3 points -> overall winner
  const tally = tallyPoll({
    options,
    quorum: 3,
    votes: {
      alice: { 'opt-1': 'if_need_be', 'opt-2': 'yes', 'opt-3': 'yes' },
      bob:   { 'opt-1': 'if_need_be', 'opt-2': 'no',  'opt-3': 'if_need_be' },
      carol: { 'opt-1': 'no',         'opt-2': 'no',  'opt-3': 'no' },
    },
  });

  assert.equal(tally.quorumReached, true);
  assert.equal(tally.bestOptionId, 'opt-3');
  assert.deepEqual(
    tally.ranking.map(r => ({ id: r.optionId, score: r.score, yes: r.yes })),
    [
      { id: 'opt-3', score: 3, yes: 1 },
      { id: 'opt-2', score: 2, yes: 1 },
      { id: 'opt-1', score: 2, yes: 0 },
    ],
  );
});

test('deadline expiration watchdog: open -> expired(warning) and extending expired -> open in ProcessTree', async () => {
  const { system, clock, ctx } = buildTestSystem({
    declaration: { watchdogIntervalMs: 1000 },
  });
  try {
    const startMs = clock.nowMs();
    const created = await system.actions['Polls.create'].call({
      title: 'Retrospective',
      options: 'Fri 11:00, Fri 15:00',
      quorum: 2,
      deadlineMs: startMs + 2500,
    }, ctx);
    const id = created.receipt.id;

    // Advance virtual clock until deadline expiration via PeriodicWatchdogLoop
    await clock.runUntil(() => system.polls.polls.get(id).state === 'expired', 'poll deadline expiration');

    // Verify ProcessTree classifies expired as non-terminal warning
    const pollNode = system.polls.nodes.get(id).snapshot();
    assert.equal(pollNode.status, 'expired');
    assert.equal(system.tree.classify('expired', 'polls'), 'warning');
    assert.equal(system.tree.isTerminal('expired', 'polls'), false);

    // Extending to a past timestamp is rejected
    const badExtend = await system.actions['Polls.extendDeadline'].call({
      id,
      version: 2,
      deadlineMs: clock.nowMs() - 100,
    }, ctx);
    assert.equal(badExtend.ok, false);
    assert.equal(badExtend.code, 'denied');

    // Extend deadline: expired(warning) -> open(running)
    const extended = await system.actions['Polls.extendDeadline'].call({
      id,
      version: 2,
      deadlineMs: clock.nowMs() + 10_000,
    }, ctx);
    assert.equal(extended.ok, true);
    assert.equal(extended.receipt.kind, 'DeadlineExtended');
    assert.equal(extended.receipt.state, 'open');
    assert.equal(extended.receipt.version, 3);

    // After extending, voting and finalizing work again
    const v = await system.actions['Polls.vote'].call({
      id,
      version: 3,
      participantId: 'alice',
      optionId: 'opt-2',
      choice: 'yes',
    }, ctx);
    assert.equal(v.ok, true);

    const fin = await system.actions['Polls.finalize'].call({ id, version: 4 }, ctx);
    assert.equal(fin.ok, true);
    assert.equal(fin.receipt.selectedOptionId, 'opt-2');
    assert.equal(fin.receipt.state, 'finalized');
  } finally {
    await shutdown(system);
  }
});

test('finalization with attention filter and retryable outbox: duplicate invite merging, channel failure, and retryNotification', async () => {
  let channelHealthy = true;
  const deliveredPayloads = [];
  const deliver = async payload => {
    if (!channelHealthy) return { delivered: false, reason: 'SMTP timeout' };
    deliveredPayloads.push(payload);
    return { delivered: true, messageId: `smtp-${deliveredPayloads.length}` };
  };

  const { system, ctx } = buildTestSystem({ deliver });
  try {
    // 1. Create a poll with a duplicate invitee — attention filter merges the duplicate (MERGED)
    const created = await system.actions['Polls.create'].call({
      title: 'Release Demo',
      organizerId: 'org-1',
      options: 'Thu 12:00, Fri 12:00',
      quorum: 2,
      invitees: 'alice, bob, alice',
    }, ctx);
    assert.equal(created.ok, true);
    assert.equal(created.receipt.notifications.delivered, 2);
    assert.equal(created.receipt.notifications.merged, 1);

    const id = created.receipt.id;
    await system.actions['Polls.vote'].call({ id, version: 1, participantId: 'alice', optionId: 'opt-1', choice: 'yes' }, ctx);
    await system.actions['Polls.vote'].call({ id, version: 2, participantId: 'bob', optionId: 'opt-1', choice: 'if_need_be' }, ctx);

    // 2. Drop the delivery channel before finalizing — notifications queue in RetryableOutboxQueue
    channelHealthy = false;
    const fin = await system.actions['Polls.finalize'].call({
      id,
      version: 3,
      organizerId: 'org-1',
    }, ctx);
    assert.equal(fin.ok, true);
    assert.equal(fin.receipt.state, 'finalized');
    assert.equal(fin.receipt.selectedOptionId, 'opt-1');
    assert.equal(fin.receipt.notifications.delivered, 0);
    assert.equal(fin.receipt.notifications.queued, 2);
    assert.equal(fin.receipt.notifications.queueIds.length, 2);

    const [q1, q2] = fin.receipt.notifications.queueIds;

    // 3. While the channel is down, retryNotification returns denied
    const failedRetry = await system.actions['Polls.retryNotification'].call({ queueId: q1 }, ctx);
    assert.equal(failedRetry.ok, false);
    assert.equal(failedRetry.code, 'denied');

    // 4. Restore the channel and retry both queued notifications
    channelHealthy = true;
    const r1 = await system.actions['Polls.retryNotification'].call({ queueId: q1 }, ctx);
    const r2 = await system.actions['Polls.retryNotification'].call({ queueId: q2 }, ctx);
    assert.equal(r1.ok, true);
    assert.equal(r1.receipt.kind, 'Retried');
    assert.equal(r2.ok, true);
    assert.equal(r2.receipt.kind, 'Retried');
    assert.equal(system.polls.outbox.explain().pending, 0);
    assert.equal(deliveredPayloads.filter(p => p.kind === 'finalized').length, 2);
  } finally {
    await shutdown(system);
  }
});

test('restore() recovers active polls and outbox queue after restart; shutdown() cleanly stops watchdog', async () => {
  const store = memoryStore();
  let failDelivery = true;
  const delivered = [];
  const deliver = async payload => {
    if (failDelivery) return { delivered: false, reason: 'offline' };
    delivered.push(payload);
    return { delivered: true, messageId: `ok-${delivered.length}` };
  };

  const makeSys = () => {
    const clock = fakeClock();
    const system = boot(assemble({ clock, chance: scriptedChance(), store, deliver }, { port: 0, watchdogIntervalMs: 5000 }));
    return { system, clock };
  };
  const ctx = { actor: OPERATOR };

  // Session 1: create 2 polls, finalize one while delivery is down (queued in outbox), leave the second open
  const run1 = makeSys();
  await serve(run1.system);
  let queuedId;
  try {
    const p1 = await run1.system.actions['Polls.create'].call({ title: 'Finalized Poll', options: 'Mon 10:00', quorum: 1 }, ctx);
    await run1.system.actions['Polls.vote'].call({ id: p1.receipt.id, version: 1, participantId: 'alice', optionId: 'opt-1', choice: 'yes' }, ctx);
    const fin = await run1.system.actions['Polls.finalize'].call({ id: p1.receipt.id, version: 2 }, ctx);
    queuedId = fin.receipt.notifications.queueIds[0];

    await run1.system.actions['Polls.create'].call({ title: 'Active After Restart', options: 'Tue 10:00, Wed 10:00', quorum: 2 }, ctx);
  } finally {
    await shutdown(run1.system);
    assert.equal(run1.clock.pending(), 0, 'no active watchdog timers should remain after shutdown');
  }

  // Session 2: restart with the same store and healthy delivery channel
  failDelivery = false;
  const run2 = makeSys();
  await serve(run2.system);
  try {
    // Active poll P-2 is restored; closed poll P-1 is not loaded into active memory
    assert.equal((await run2.system.actions['Polls.inspect'].call({ id: 'P-1' }, ctx)).receipt.kind, 'NotFound');
    const p2 = await run2.system.actions['Polls.inspect'].call({ id: 'P-2' }, ctx);
    assert.equal(p2.receipt.kind, 'Poll');
    assert.equal(p2.receipt.poll.state, 'open');

    // Outbox queue is restored and delivers the pending notification from P-1
    const retried = await run2.system.actions['Polls.retryNotification'].call({ queueId: queuedId }, ctx);
    assert.equal(retried.ok, true);
    assert.equal(retried.receipt.kind, 'Retried');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].pollId, 'P-1');
  } finally {
    await shutdown(run2.system);
    assert.equal(run2.clock.pending(), 0);
  }
});

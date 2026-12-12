// test/doors.test.js — automated contract tests for all ActionSpec endpoints
const test = require('node:test');
const assert = require('node:assert/strict');
const { shutdown } = require('../assembly');
const { buildTestSystem } = require('./fakes');

test('action contract: every action validates permissions (forbidden), raw input, extra fields, and oneOf', async () => {
  const { system, ctx } = buildTestSystem();
  try {
    assert.ok(system.allActions.length > 0, 'at least one action must be registered');

    for (const spec of system.allActions) {
      // 1. Missing permission -> forbidden
      const noRight = await spec.call({}, { actor: { name: 'guest', rights: [] } });
      assert.equal(noRight.ok, false, `${spec.name}: empty rights must be rejected`);
      assert.equal(noRight.code, 'forbidden', `${spec.name}: expected forbidden`);

      // 2. Non-object payload -> bad_input
      const rawBad = await spec.call('not-an-object', ctx);
      assert.equal(rawBad.ok, false);
      assert.equal(rawBad.code, 'bad_input', `${spec.name}: non-object input must return bad_input`);

      // 3. Unexpected field -> bad_input
      const extra = await spec.call({ __unexpectedField__: 123 }, ctx);
      assert.equal(extra.ok, false);
      assert.equal(extra.code, 'bad_input', `${spec.name}: unexpected field must return bad_input`);

      // 4. Invalid oneOf -> bad_input
      for (const [field, rule] of Object.entries(spec.input || {})) {
        if (!Array.isArray(rule.oneOf)) continue;
        const badOneOf = await spec.call({ [field]: '__invalid_enum_value__' }, ctx);
        assert.equal(badOneOf.ok, false);
        assert.equal(badOneOf.code, 'bad_input', `${spec.name}.${field}: invalid oneOf must return bad_input`);
      }
    }
  } finally {
    await shutdown(system);
  }
});

test('Polls: optimistic version locking and query distinguishing Poll vs NotFound', async () => {
  const { system, ctx } = buildTestSystem();
  try {
    const missing = await system.actions['Polls.inspect'].call({ id: 'P-999' }, ctx);
    assert.equal(missing.ok, true);
    assert.equal(missing.receipt.kind, 'NotFound');

    const created = await system.actions['Polls.create'].call({
      title: 'Team Sync',
      options: 'Mon 10:00, Tue 14:00',
      quorum: 2,
    }, ctx);
    assert.equal(created.ok, true);
    const id = created.receipt.id;

    const found = await system.actions['Polls.inspect'].call({ id }, ctx);
    assert.equal(found.receipt.kind, 'Poll');
    assert.equal(found.receipt.poll.version, 1);

    const voted = await system.actions['Polls.vote'].call({
      id,
      version: 1,
      participantId: 'alice',
      optionId: 'opt-1',
      choice: 'yes',
    }, ctx);
    assert.equal(voted.ok, true);
    assert.equal(voted.receipt.version, 2);

    // Retry with stale version 1 -> denied
    const stale = await system.actions['Polls.cancel'].call({ id, version: 1 }, ctx);
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'denied');
  } finally {
    await shutdown(system);
  }
});

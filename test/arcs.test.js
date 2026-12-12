// test/arcs.test.js — state machine transition checks and ProcessTree status classification verification
const test = require('node:test');
const assert = require('node:assert/strict');
const { orderProblems } = require('../frame/arcs');
const { ProcessTree } = require('../frame/process-tree');
const POLL = require('../polls/poll');
const POLLS_VOCAB = require('../polls/vocabulary');

const AUTOMATA = [
  { name: 'Poll', mod: POLL, vocab: POLLS_VOCAB },
];

test('orderProblems is empty for all entity state machines', () => {
  for (const { name, mod } of AUTOMATA) {
    assert.deepEqual(orderProblems(mod.AUTOMATON), [], `${name}: transition guard ordering problems found`);
  }
});

test('no non-terminal state machine state is classified as completed/cancelled/failed in ProcessTree', () => {
  const TERMINAL_CLASSES = new Set(['completed', 'cancelled', 'failed']);
  const tree = new ProcessTree({ now: () => '2026-01-01T00:00:00.000Z' });
  for (const { name, mod, vocab } of AUTOMATA) {
    tree.declareStatuses(vocab.STATUSES, vocab.NAMESPACE);
    const terminal = new Set(mod.AUTOMATON.terminal);
    for (const state of mod.AUTOMATON.states) {
      const cls = tree.classify(state, vocab.NAMESPACE);
      assert.notEqual(cls, 'unknown', `${name}: state "${state}" is not declared in STATUSES`);
      if (!terminal.has(state)) {
        assert.ok(
          !TERMINAL_CLASSES.has(cls),
          `${name}: non-terminal state "${state}" is classified as "${cls}" — ProcessTree would block outgoing transitions`,
        );
      }
    }
  }
});

test('Poll: every declared transition arc is reachable and matches the transition graph', () => {
  const hit = new Set();
  const track = (entity, input, facts) => {
    const from = entity.state;
    const step = entity.apply(input, facts);
    const decl = POLL.AUTOMATON.graph.find(g => g.arc === step.arc && g.from === from && g.to === step.to);
    assert.ok(decl, `step ${step.arc}: ${from} -> ${step.to} missing from graph`);
    hit.add(`${step.arc}@${from}`);
    return step;
  };

  const base = () => ({
    title: 'Team Sync',
    organizerId: 'org',
    options: [{ id: 'opt-1', label: 'Mon 10:00' }, { id: 'opt-2', label: 'Tue 14:00' }],
    quorum: 2,
    deadlineMs: 1000,
  });

  // open -> vote_open -> vote_reach_quorum -> vote_update -> finalize
  let p = new POLL.Poll('P-1', base());
  track(p, 'vote', { participantId: 'u1', optionId: 'opt-1', choice: 'yes' });
  track(p, 'vote', { participantId: 'u2', optionId: 'opt-2', choice: 'if_need_be' });
  track(p, 'vote', { participantId: 'u3', optionId: 'opt-1', choice: 'yes' });
  track(p, 'finalize', { selectedOptionId: 'opt-1' });
  assert.equal(p.isClosed(), true);

  // open -> expire -> extendDeadline -> finalize
  p = new POLL.Poll('P-2', base());
  track(p, 'expire', {});
  track(p, 'extendDeadline', { deadlineMs: 2000 });
  track(p, 'finalize', { selectedOptionId: 'opt-1' });
  assert.equal(p.isClosed(), true);

  // quorum_reached -> expire -> finalize
  p = new POLL.Poll('P-3', { ...base(), quorum: 1 });
  track(p, 'vote', { participantId: 'u1', optionId: 'opt-1', choice: 'yes' });
  track(p, 'expire', {});
  track(p, 'finalize', { selectedOptionId: 'opt-1' });
  assert.equal(p.isClosed(), true);

  // cancel from all live states: open, quorum_reached, expired
  p = new POLL.Poll('P-4', base());
  track(p, 'cancel', { reason: 'cancelled' });
  assert.equal(p.isClosed(), true);

  p = new POLL.Poll('P-5', { ...base(), quorum: 1 });
  track(p, 'vote', { participantId: 'u1', optionId: 'opt-1', choice: 'yes' });
  track(p, 'cancel', { reason: 'cancelled' });
  assert.equal(p.isClosed(), true);

  p = new POLL.Poll('P-6', base());
  track(p, 'expire', {});
  track(p, 'cancel', { reason: 'cancelled' });
  assert.equal(p.isClosed(), true);

  for (const g of POLL.AUTOMATON.graph) {
    assert.ok(hit.has(`${g.arc}@${g.from}`), `uncovered Poll arc: ${g.arc} from ${g.from}`);
  }
});

test('ProcessTree: non-terminal warning class for Poll.expired allows returning to open and finalizing', () => {
  const tree = new ProcessTree({ now: () => '2026-01-01T00:00:00.000Z' });
  tree.declareStatuses(POLLS_VOCAB.STATUSES, POLLS_VOCAB.NAMESPACE);
  const node = tree.scope(POLLS_VOCAB.NAMESPACE).root({ nodeType: 'Poll', kind: 'entity', title: 'P-1' });
  node.syncState({ state: 'open' });
  node.syncState({ state: 'expired' });
  assert.equal(tree.classify('expired', POLLS_VOCAB.NAMESPACE), 'warning');
  assert.equal(tree.isTerminal('expired', POLLS_VOCAB.NAMESPACE), false);
  node.syncState({ state: 'open' });
  node.syncState({ state: 'finalized' });
  assert.equal(tree.isTerminal('finalized', POLLS_VOCAB.NAMESPACE), true);
});

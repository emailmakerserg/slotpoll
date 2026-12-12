// polls/poll.js — Poll domain entity with declarative state machine transitions
const { ELSE, arc, derive, choose } = require('../frame/arcs');
const { tallyPoll } = require('./quorum');

const BIRTH = Object.freeze({ to: 'open', event: 'PollCreated' });
const LIVE = Object.freeze(['open', 'quorum_reached', 'expired']);

const QUORUM_MET = Object.freeze({
  name: 'quorum_met',
  holds: (_poll, facts) => facts.quorumReached === true,
});

function mergeVote(poll, facts) {
  const nextVotes = {};
  for (const [pid, map] of Object.entries(poll.votes)) {
    nextVotes[pid] = { ...map };
  }
  nextVotes[facts.participantId] = {
    ...(nextVotes[facts.participantId] || {}),
    [facts.optionId]: facts.choice,
  };
  return { votes: nextVotes, version: poll.version + 1 };
}

const ARCS = [
  arc('vote_reach_quorum', 'vote', ['open'], QUORUM_MET, 'quorum_reached', 'PollQuorumReached', mergeVote),
  arc('vote_open', 'vote', ['open'], ELSE, 'open', 'PollVoted', mergeVote),
  arc('vote_update', 'vote', ['quorum_reached'], ELSE, 'quorum_reached', 'PollVoted', mergeVote),
  arc('expire', 'expire', ['open', 'quorum_reached'], ELSE, 'expired', 'PollExpired',
    poll => ({ version: poll.version + 1 })),
  arc('extend_deadline', 'extendDeadline', ['expired'], ELSE, 'open', 'PollDeadlineExtended',
    (poll, f) => ({ deadlineMs: f.deadlineMs, version: poll.version + 1 })),
  arc('finalize', 'finalize', LIVE, ELSE, 'finalized', 'PollFinalized',
    (poll, f) => ({ selectedOptionId: f.selectedOptionId, version: poll.version + 1 })),
  arc('cancel', 'cancel', LIVE, ELSE, 'cancelled', 'PollCancelled',
    (poll, f) => ({ cancelReason: f.reason || '', version: poll.version + 1 })),
];

const AUTOMATON = derive(ARCS);

class Poll {
  constructor(id, fields) {
    Object.assign(this, {
      id,
      title: fields.title,
      organizerId: fields.organizerId || 'organizer',
      options: (fields.options || []).map(o => ({ id: o.id, label: o.label })),
      quorum: Number.isInteger(fields.quorum) && fields.quorum >= 1 ? fields.quorum : 1,
      deadlineMs: fields.deadlineMs,
      votes: {},
      selectedOptionId: null,
      cancelReason: null,
      version: 1,
      state: BIRTH.to,
    });
  }

  static fromSnapshot(snap) {
    const poll = new Poll(snap.id, snap);
    const votes = {};
    if (snap.votes && typeof snap.votes === 'object') {
      for (const [pid, map] of Object.entries(snap.votes)) {
        votes[pid] = { ...map };
      }
    }
    Object.assign(poll, {
      votes,
      selectedOptionId: snap.selectedOptionId ?? null,
      cancelReason: snap.cancelReason ?? null,
      version: Number.isFinite(snap.version) ? snap.version : 1,
      state: snap.state || BIRTH.to,
    });
    return poll;
  }

  hasOption(optionId) {
    return this.options.some(o => o.id === optionId);
  }

  tally() {
    return tallyPoll(this);
  }

  can(input) {
    return (AUTOMATON.from[input] || []).includes(this.state);
  }

  isClosed() {
    return AUTOMATON.terminal.includes(this.state);
  }

  apply(input, facts = {}) {
    let enrichedFacts = facts;
    if (input === 'vote' && facts.participantId && facts.optionId && facts.choice) {
      const candidateVotes = {
        ...this.votes,
        [facts.participantId]: {
          ...(this.votes[facts.participantId] || {}),
          [facts.optionId]: facts.choice,
        },
      };
      const candidateTally = tallyPoll({ options: this.options, votes: candidateVotes, quorum: this.quorum });
      enrichedFacts = { ...facts, quorumReached: candidateTally.quorumReached };
    }

    const next = choose(AUTOMATON, this.state, input, this, enrichedFacts);
    if (!next) throw new Error(`Poll ${this.id}: input "${input}" is not allowed from state "${this.state}"`);
    const from = this.state;
    Object.assign(this, next.body(this, enrichedFacts), { state: next.to });
    return { arc: next.name, event: next.event, from, to: next.to };
  }

  snapshot() {
    const {
      id, title, organizerId, options, quorum, deadlineMs,
      votes, selectedOptionId, cancelReason, version, state,
    } = this;
    return {
      id,
      title,
      organizerId,
      options: options.map(o => ({ ...o })),
      quorum,
      deadlineMs,
      votes: Object.fromEntries(Object.entries(votes).map(([k, v]) => [k, { ...v }])),
      selectedOptionId,
      cancelReason,
      version,
      state,
    };
  }

  explain() {
    const tally = this.tally();
    return {
      ...this.snapshot(),
      votersCount: tally.votersCount,
      quorumReached: tally.quorumReached,
      bestOptionId: tally.bestOptionId,
    };
  }
}

module.exports = { Poll, BIRTH, LIVE, QUORUM_MET, ARCS, AUTOMATON };

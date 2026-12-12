// polls/vocabulary.js — domain vocabulary for the Polls module
const NAMESPACE = 'polls';

const NODE_TYPES = Object.freeze({
  SCOPE: 'PollsScope',
  ROOT: 'Polls',
  POLL: 'Poll',
});

const STATUSES = Object.freeze({
  accepting: 'idle',
  closed: 'completed',
  open: 'running',
  quorum_reached: 'running',
  expired: 'warning',
  finalized: 'completed',
  // 'cancelled' is a built-in ProcessTree status already classified as 'cancelled'
});

const VOTE_CHOICES = Object.freeze(['yes', 'if_need_be', 'no']);

module.exports = { NAMESPACE, NODE_TYPES, STATUSES, VOTE_CHOICES };

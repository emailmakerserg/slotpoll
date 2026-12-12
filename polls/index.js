// polls/index.js — Polls domain controller for group meeting scheduling
const { ActionSpec, denied } = require('../frame/action-spec');
const { RetryableOutboxQueue } = require('../components/C10_retryable_outbox_queue');
const { createAttentionFilter, STATUS: ATTN_STATUS } = require('../components/C17_outbound_attention_filter');
const { PeriodicWatchdogLoop } = require('../components/C11a_periodic_watchdog_loop');
const { Poll } = require('./poll');
const { parseOptions, parseList, tallyPoll } = require('./quorum');
const { NODE_TYPES, VOTE_CHOICES } = require('./vocabulary');

const DEFAULT_DEADLINE_OFFSET_MS = 24 * 3600 * 1000;
const DEFAULT_WATCHDOG_MS = 60 * 1000;

const DOORS_BY_INPUT = Object.freeze({
  vote: ['Polls.vote'],
  extendDeadline: ['Polls.extendDeadline'],
  finalize: ['Polls.finalize'],
  cancel: ['Polls.cancel'],
});

function doorsFor(poll) {
  const out = [];
  for (const [input, names] of Object.entries(DOORS_BY_INPUT)) {
    if (poll.can(input)) out.push(...names);
  }
  return out;
}

class Polls {
  constructor({
    clock,
    store = null,
    deliver = null,
    watchdogIntervalMs = DEFAULT_WATCHDOG_MS,
    attentionConfig = {},
  } = {}) {
    if (!clock) throw new Error('Polls: clock capability is required');

    let msgSeq = 0;
    const defaultDeliver = async () => ({ delivered: true, messageId: `msg-${++msgSeq}` });

    const outbox = new RetryableOutboxQueue({
      deliver: deliver || defaultDeliver,
      onQueueChanged: async snap => {
        if (this.store?.saveSetting) await this.store.saveSetting('polls.outbox', snap);
        this._tell();
      },
    });

    const attentionFilter = createAttentionFilter(attentionConfig);

    const watchdog = new PeriodicWatchdogLoop({
      clock,
      intervalMs: watchdogIntervalMs,
      onTick: nowMs => this._expireDuePolls(nowMs),
    });

    Object.assign(this, {
      clock,
      store,
      outbox,
      attentionFilter,
      watchdog,
      node: null,
      seq: 0,
      notifSeq: 0,
      closed: false,
      polls: new Map(),
      nodes: new Map(),
      sentHistory: [],
    });
  }

  open(ctx) {
    this.node = ctx.parentNode.child({
      nodeType: NODE_TYPES.ROOT,
      kind: 'entity',
      title: 'Polls — Meeting Scheduler',
    });
    this.watchdog.start();
    this._tell();
    return this;
  }

  async restore() {
    if (!this.store) return { restored: 0, skippedClosed: 0, outboxPending: 0 };

    if (this.store.getSetting) {
      const outboxSnap = await this.store.getSetting('polls.outbox');
      if (outboxSnap) this.outbox.restore(outboxSnap);
      const historySnap = await this.store.getSetting('polls.sentHistory');
      if (Array.isArray(historySnap)) this.sentHistory = historySnap.map(x => ({ ...x }));
    }

    let restored = 0;
    let skippedClosed = 0;
    if (this.store.listRecords) {
      const rows = await this.store.listRecords('polls');
      for (const row of rows) {
        if (!row || typeof row.id !== 'string') continue;
        const m = /^P-(\d+)$/.exec(row.id);
        if (m) this.seq = Math.max(this.seq, Number(m[1]));
        const poll = Poll.fromSnapshot(row);
        if (poll.isClosed()) { skippedClosed += 1; continue; }
        if (this.polls.has(poll.id)) continue;
        this.polls.set(poll.id, poll);
        const node = this.node.child({
          nodeType: NODE_TYPES.POLL,
          kind: 'entity',
          title: `${poll.id}: ${poll.title}`,
        });
        this.nodes.set(poll.id, node);
        this._sync(poll);
        restored += 1;
      }
    }

    this._tell();
    return { restored, skippedClosed, outboxPending: this.outbox.explain().pending };
  }

  actions() {
    const idVer = {
      id: { required: true, maxLength: 20, fromNode: true },
      version: { type: 'number', fromNode: true },
    };
    return [
      new ActionSpec({
        name: 'Polls.create',
        title: 'Create poll',
        permission: 'polls.write',
        input: {
          title: { required: true, maxLength: 120, label: 'Meeting title' },
          organizerId: { maxLength: 60, label: 'Organizer' },
          options: { required: true, maxLength: 1000, label: 'Time slots (comma-separated or JSON array)' },
          quorum: { type: 'number', integer: true, min: 1, max: 1000, label: 'Quorum' },
          deadlineMs: { type: 'number', integer: true, min: 1, label: 'Deadline (ms)' },
          invitees: { maxLength: 1000, label: 'Invitees (comma-separated)' },
        },
        output: ['Created', 'Denied'],
        run: (input, ctx) => this._create(input, ctx),
      }),
      new ActionSpec({
        name: 'Polls.vote',
        title: 'Vote on a slot',
        permission: 'polls.write',
        input: {
          ...idVer,
          participantId: { required: true, maxLength: 60, label: 'Participant' },
          optionId: { required: true, maxLength: 40, label: 'Slot' },
          choice: { required: true, oneOf: VOTE_CHOICES, label: 'Vote' },
        },
        output: ['Voted', 'Denied'],
        run: input => this._vote(input),
      }),
      new ActionSpec({
        name: 'Polls.finalize',
        title: 'Finalize poll',
        permission: 'polls.write',
        input: {
          ...idVer,
          selectedOptionId: { maxLength: 40, label: 'Final slot' },
          organizerId: { maxLength: 60, label: 'Organizer' },
        },
        output: ['Finalized', 'Denied'],
        run: input => this._finalize(input),
      }),
      new ActionSpec({
        name: 'Polls.extendDeadline',
        title: 'Extend deadline',
        permission: 'polls.write',
        input: {
          ...idVer,
          deadlineMs: { required: true, type: 'number', integer: true, min: 1, label: 'New deadline (ms)' },
        },
        output: ['DeadlineExtended', 'Denied'],
        run: input => this._extendDeadline(input),
      }),
      new ActionSpec({
        name: 'Polls.cancel',
        title: 'Cancel poll',
        permission: 'polls.write',
        input: {
          ...idVer,
          reason: { maxLength: 160, label: 'Reason' },
        },
        output: ['Cancelled', 'Denied'],
        run: input => this._cancel(input),
      }),
      new ActionSpec({
        name: 'Polls.retryNotification',
        title: 'Retry notification',
        permission: 'polls.write',
        input: {
          queueId: { required: true, maxLength: 20, label: 'Queue ID' },
        },
        output: ['Retried', 'Denied'],
        run: input => this._retryNotification(input),
      }),
      new ActionSpec({
        name: 'Polls.inspect',
        kind: 'query',
        title: 'Inspect poll',
        permission: 'polls.read',
        input: {
          id: { required: true, maxLength: 20, label: 'Poll ID' },
        },
        output: ['Poll', 'NotFound'],
        run: ({ id }) => {
          const poll = this.polls.get(id);
          if (!poll) return { kind: 'NotFound', id };
          return {
            kind: 'Poll',
            poll: poll.explain(),
            tally: tallyPoll(poll),
            outbox: this.outbox.explain(),
          };
        },
      }),
    ];
  }

  explain() {
    const all = [...this.polls.values()];
    return {
      accepting: !this.closed,
      total: all.length,
      open: all.filter(p => p.state === 'open').length,
      quorumReached: all.filter(p => p.state === 'quorum_reached').length,
      expired: all.filter(p => p.state === 'expired').length,
      outboxPending: this.outbox.explain().pending,
      watchdog: this.watchdog.explain(),
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.watchdog.stop();
    this._tell();
  }

  async _create(input, ctx) {
    if (this.closed) return denied('poll creation is closed');
    const options = parseOptions(input.options);
    if (!options.length) return denied('at least one time slot is required');

    const nowMs = this.clock.nowMs();
    const deadlineMs = input.deadlineMs ?? (nowMs + DEFAULT_DEADLINE_OFFSET_MS);
    if (deadlineMs <= nowMs) return denied('deadline must be in the future');

    const id = `P-${++this.seq}`;
    const poll = new Poll(id, {
      title: input.title,
      organizerId: input.organizerId || ctx?.actor?.name || 'organizer',
      options,
      quorum: input.quorum ?? 1,
      deadlineMs,
    });
    this.polls.set(id, poll);

    const node = this.node.child({
      nodeType: NODE_TYPES.POLL,
      kind: 'entity',
      title: `${id}: ${poll.title}`,
    });
    this.nodes.set(id, node);
    this._sync(poll, null, ctx?.trace || id);
    if (this.store?.saveRecord) await this.store.saveRecord('polls', poll.snapshot());

    let notifications = null;
    const invitees = parseList(input.invitees);
    if (invitees.length) {
      notifications = await this._dispatchNotifications(
        invitees.map(recipientId => ({
          id: `N-${++this.notifSeq}`,
          recipientId,
          entityId: `${poll.id}:invite`,
          kind: 'invite',
          pollId: poll.id,
          title: poll.title,
        })),
        poll,
      );
    }

    this._tell();
    return {
      kind: 'Created',
      id,
      state: poll.state,
      version: poll.version,
      options: poll.options,
      deadlineMs: poll.deadlineMs,
      ...(notifications ? { notifications } : {}),
    };
  }

  async _vote(input) {
    if (this.closed) return denied('polls service is closed');
    const check = this._checkEntity(input, 'vote');
    if (check.error) return check.error;
    const { poll } = check;

    if (!poll.hasOption(input.optionId)) {
      return denied(`slot "${input.optionId}" not found in poll ${poll.id}`);
    }

    const step = poll.apply('vote', {
      participantId: input.participantId,
      optionId: input.optionId,
      choice: input.choice,
    });
    this._sync(poll, step);
    if (this.store?.saveRecord) await this.store.saveRecord('polls', poll.snapshot());
    this._tell();

    const tally = poll.tally();
    return {
      kind: 'Voted',
      id: poll.id,
      state: poll.state,
      arc: step.arc,
      version: poll.version,
      quorumReached: tally.quorumReached,
      bestOptionId: tally.bestOptionId,
    };
  }

  async _finalize(input) {
    if (this.closed) return denied('polls service is closed');
    const check = this._checkEntity(input, 'finalize');
    if (check.error) return check.error;
    const { poll } = check;

    if (input.organizerId && input.organizerId !== poll.organizerId) {
      return denied('only the organizer can finalize the poll');
    }

    const tally = poll.tally();
    const selectedOptionId = input.selectedOptionId || tally.bestOptionId;
    if (!selectedOptionId || !poll.hasOption(selectedOptionId)) {
      return denied(`slot "${selectedOptionId}" not found in poll ${poll.id}`);
    }

    const step = poll.apply('finalize', { selectedOptionId });
    this._sync(poll, step);
    if (this.store?.saveRecord) await this.store.saveRecord('polls', poll.snapshot());

    const recipients = Object.keys(poll.votes);
    const notifications = await this._dispatchNotifications(
      recipients.map(recipientId => ({
        id: `N-${++this.notifSeq}`,
        recipientId,
        entityId: `${poll.id}:finalize`,
        kind: 'finalized',
        pollId: poll.id,
        title: poll.title,
        selectedOptionId,
      })),
      poll,
    );

    this._tell();
    return {
      kind: 'Finalized',
      id: poll.id,
      state: poll.state,
      arc: step.arc,
      version: poll.version,
      selectedOptionId,
      notifications,
    };
  }

  async _extendDeadline(input) {
    if (this.closed) return denied('polls service is closed');
    const check = this._checkEntity(input, 'extendDeadline');
    if (check.error) return check.error;
    const { poll } = check;

    if (input.deadlineMs <= this.clock.nowMs()) {
      return denied('new deadline must be in the future');
    }

    const step = poll.apply('extendDeadline', { deadlineMs: input.deadlineMs });
    this._sync(poll, step);
    if (this.store?.saveRecord) await this.store.saveRecord('polls', poll.snapshot());
    this._tell();

    return {
      kind: 'DeadlineExtended',
      id: poll.id,
      state: poll.state,
      arc: step.arc,
      version: poll.version,
      deadlineMs: poll.deadlineMs,
    };
  }

  async _cancel(input) {
    if (this.closed) return denied('polls service is closed');
    const check = this._checkEntity(input, 'cancel');
    if (check.error) return check.error;
    const { poll } = check;

    const step = poll.apply('cancel', { reason: input.reason });
    this._sync(poll, step);
    if (this.store?.saveRecord) await this.store.saveRecord('polls', poll.snapshot());
    this._tell();

    return {
      kind: 'Cancelled',
      id: poll.id,
      state: poll.state,
      arc: step.arc,
      version: poll.version,
    };
  }

  async _retryNotification({ queueId }) {
    if (this.closed) return denied('polls service is closed');
    const res = await this.outbox.retry(queueId);
    if (!res.ok) return denied(res.reason);
    this._tell();
    return { kind: 'Retried', queueId: res.queueId, messageId: res.messageId };
  }

  async _expireDuePolls(nowMs) {
    if (this.closed) return 0;
    let expiredCount = 0;
    for (const poll of this.polls.values()) {
      if (!poll.can('expire')) continue;
      if (poll.deadlineMs <= nowMs) {
        const step = poll.apply('expire', {});
        this._sync(poll, step);
        if (this.store?.saveRecord) await this.store.saveRecord('polls', poll.snapshot());
        expiredCount += 1;
      }
    }
    if (expiredCount > 0) this._tell();
    return expiredCount;
  }

  async _dispatchNotifications(messages, poll) {
    const nowMs = this.clock.nowMs();
    const verdicts = this.attentionFilter.judgeBatch(messages, {
      nowMs,
      sentHistory: this.sentHistory,
      isStillRelevant: msg => {
        if (msg.kind === 'invite') return !poll.isClosed();
        return poll.state === 'finalized';
      },
    });

    let delivered = 0;
    let queued = 0;
    let merged = 0;
    let suppressed = 0;
    const queueIds = [];

    for (const v of verdicts) {
      if (v.status === ATTN_STATUS.MERGED) {
        merged += 1;
        continue;
      }
      if (v.status !== ATTN_STATUS.SENT) {
        suppressed += 1;
        continue;
      }
      this.sentHistory.push({
        id: v.id,
        recipientId: v.recipientId,
        entityId: v.message.entityId,
        kind: v.message.kind,
        atMs: nowMs,
      });
      const res = await this.outbox.sendOrEnqueue({
        notificationId: v.id,
        recipientId: v.recipientId,
        kind: v.message.kind,
        pollId: v.message.pollId,
        title: v.message.title,
        ...(v.message.selectedOptionId ? { selectedOptionId: v.message.selectedOptionId } : {}),
      });
      if (res.kind === 'Delivered') delivered += 1;
      else if (res.kind === 'Queued') {
        queued += 1;
        queueIds.push(res.queueId);
      }
    }

    if (this.store?.saveSetting) {
      await this.store.saveSetting('polls.sentHistory', this.sentHistory);
    }

    return { delivered, queued, merged, suppressed, queueIds };
  }

  _checkEntity(input, arcInput) {
    const poll = this.polls.get(input.id);
    if (!poll) return { error: denied(`poll ${input.id} not found`) };
    if (input.version !== undefined && input.version !== poll.version) {
      return { error: denied(`stale version: received ${input.version}, current ${poll.version}`) };
    }
    if (!poll.can(arcInput)) {
      return { error: denied(`transition "${arcInput}" from "${poll.state}" is not allowed`) };
    }
    return { poll };
  }

  _sync(poll, step = null, trace = null) {
    const node = this.nodes.get(poll.id);
    if (!node) return;
    node.syncState({
      ...poll.explain(),
      arc: step?.arc ?? null,
      ...(trace ? { trace } : {}),
      doors: doorsFor(poll),
    });
  }

  _tell() {
    if (!this.node) return;
    this.node.syncState({
      state: this.closed ? 'closed' : 'accepting',
      doors: !this.closed ? ['Polls.create', 'Polls.retryNotification'] : [],
      ...this.explain(),
    });
  }
}

module.exports = { Polls, doorsFor };

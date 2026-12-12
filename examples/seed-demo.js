// examples/seed-demo.js — zero-dependency script that seeds realistic demo meeting polls via HTTP API
const BASE_URL = (process.env.SLOTPOLL_URL || 'http://127.0.0.1:4400').replace(/\/+$/, '');
const TOKEN = process.env.OPERATOR_TOKEN || '';

async function post(path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`${path} failed (${data.code}): ${JSON.stringify(data.detail)}`);
  }
  return data.receipt;
}

async function seed() {
  const now = Date.now();
  const day = 24 * 3600 * 1000;

  // 1. Poll that reaches quorum (3 voters >= quorum 3)
  const arch = await post('/api/polls/create', {
    title: 'Q3 Architecture Review',
    organizerId: 'elena.chen',
    options: 'Tue Jul 14 10:00 UTC, Wed Jul 15 14:00 UTC, Thu Jul 16 16:00 UTC',
    quorum: 3,
    deadlineMs: now + 3 * day,
    invitees: 'marcus, priya, david',
  });
  let v = arch.version;
  v = (await post('/api/polls/vote', { id: arch.id, version: v, participantId: 'marcus', optionId: 'opt-1', choice: 'yes' })).version;
  v = (await post('/api/polls/vote', { id: arch.id, version: v, participantId: 'marcus', optionId: 'opt-2', choice: 'if_need_be' })).version;
  v = (await post('/api/polls/vote', { id: arch.id, version: v, participantId: 'priya', optionId: 'opt-1', choice: 'yes' })).version;
  v = (await post('/api/polls/vote', { id: arch.id, version: v, participantId: 'priya', optionId: 'opt-3', choice: 'no' })).version;
  v = (await post('/api/polls/vote', { id: arch.id, version: v, participantId: 'david', optionId: 'opt-1', choice: 'yes' })).version;
  console.log(`Seeded ${arch.id}: Q3 Architecture Review (quorum_reached)`);

  // 2. Open poll still collecting votes (1 voter < quorum 4)
  const offsite = await post('/api/polls/create', {
    title: 'Team Offsite Dates',
    organizerId: 'alex.rivera',
    options: 'Sep 14-16 Lisbon, Sep 21-23 Prague, Oct 5-7 Amsterdam',
    quorum: 4,
    deadlineMs: now + 7 * day,
    invitees: 'elena.chen, marcus, priya, sam',
  });
  v = offsite.version;
  v = (await post('/api/polls/vote', { id: offsite.id, version: v, participantId: 'sam', optionId: 'opt-1', choice: 'yes' })).version;
  v = (await post('/api/polls/vote', { id: offsite.id, version: v, participantId: 'sam', optionId: 'opt-2', choice: 'if_need_be' })).version;
  console.log(`Seeded ${offsite.id}: Team Offsite Dates (open)`);

  // 3. Finalized poll with a confirmed time slot
  const guild = await post('/api/polls/create', {
    title: 'Frontend Guild Sync',
    organizerId: 'priya.patel',
    options: 'Thu 15:00 UTC, Fri 11:00 UTC',
    quorum: 2,
    deadlineMs: now + 2 * day,
    invitees: 'alex.rivera, sam',
  });
  v = guild.version;
  v = (await post('/api/polls/vote', { id: guild.id, version: v, participantId: 'alex.rivera', optionId: 'opt-2', choice: 'yes' })).version;
  v = (await post('/api/polls/vote', { id: guild.id, version: v, participantId: 'sam', optionId: 'opt-2', choice: 'yes' })).version;
  await post('/api/polls/finalize', { id: guild.id, version: v, organizerId: 'priya.patel' });
  console.log(`Seeded ${guild.id}: Frontend Guild Sync (finalized)`);
}

seed().catch(err => {
  console.error(`Demo seed failed against ${BASE_URL}:`, err.message);
  process.exit(1);
});

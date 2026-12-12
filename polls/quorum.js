// polls/quorum.js — pure quorum evaluation, slot ranking, and option parsing logic

const VOTE_SCORES = Object.freeze({
  yes: 2,
  if_need_be: 1,
  no: 0,
});

function parseOptions(raw) {
  let labels = [];
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => {
      if (item && typeof item === 'object' && typeof item.id === 'string' && typeof item.label === 'string') {
        return { id: item.id, label: item.label };
      }
      const label = String(item ?? '').trim();
      return { id: `opt-${idx + 1}`, label };
    }).filter(opt => opt.label.length > 0);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          labels = parsed.map(x => String(x ?? '').trim()).filter(Boolean);
        }
      } catch {
        return [];
      }
    } else {
      labels = trimmed.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
    }
  }
  const seen = new Set();
  const options = [];
  for (const label of labels) {
    if (seen.has(label)) continue;
    seen.add(label);
    options.push({ id: `opt-${options.length + 1}`, label });
  }
  return options;
}

function parseList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map(x => String(x ?? '').trim()).filter(Boolean);
    } catch {
      return [];
    }
  }
  return trimmed.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
}

function tallyPoll({ options = [], votes = {}, quorum = 1 }) {
  const voterIds = Object.keys(votes);
  const votersCount = voterIds.length;
  const quorumReached = votersCount >= quorum;

  const ranking = options.map((opt, index) => {
    let yes = 0;
    let ifNeedBe = 0;
    let no = 0;
    for (const participantVotes of Object.values(votes)) {
      const choice = participantVotes?.[opt.id];
      if (choice === 'yes') yes += 1;
      else if (choice === 'if_need_be') ifNeedBe += 1;
      else if (choice === 'no') no += 1;
    }
    const score = yes * VOTE_SCORES.yes + ifNeedBe * VOTE_SCORES.if_need_be + no * VOTE_SCORES.no;
    return {
      optionId: opt.id,
      label: opt.label,
      yes,
      ifNeedBe,
      no,
      score,
      _order: index,
    };
  });

  ranking.sort((a, b) => (b.score - a.score) || (b.yes - a.yes) || (a._order - b._order));

  const cleanRanking = ranking.map(({ _order, ...rest }) => rest);
  const bestOption = cleanRanking[0] || null;

  return {
    votersCount,
    quorum,
    quorumReached,
    bestOptionId: bestOption ? bestOption.optionId : null,
    bestOption,
    ranking: cleanRanking,
  };
}

module.exports = { VOTE_SCORES, parseOptions, parseList, tallyPoll };

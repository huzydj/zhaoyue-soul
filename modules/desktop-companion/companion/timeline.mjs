import { bounded, scrubSensitive } from './sanitize.mjs';

const GAME_TTL_MS = 10 * 60_000;
const REWARD_BURST_MS = 15_000;
const SNAPSHOT_CHARS = 2000;
const OWNER_TIMELINE_CHARS = 1400;

// Text snapshots are complete, bounded replacements. Keep an earlier source only
// for a requested end-of-share recap, never as evidence of the current view.
export function updateObservations(grant, text) {
  if (!grant.local || typeof text !== 'string' || !text.trim()) return;
  // The client puts highlights first. Keep them even if a client exceeds
  // the snapshot budget, and never split a supplementary character.
  const sample = text.slice(0, 2200);
  const cleaned = sample.split(/\r?\n/).map(scrubSensitive).filter(Boolean).join('\n');
  grant.localText = cleaned.slice(0, SNAPSHOT_CHARS).replace(/[\uD800-\uDBFF]$/, '');
  grant.localTextTruncated = text.length > sample.length || cleaned.length > grant.localText.length;
}

export function observations(grant, live = true) {
  if (!grant.local) return '';
  return [live ? '' : grant.previousText, grant.localText].filter(Boolean).join('\n');
}

function formatRelMin(at, now) {
  const sec = Math.max(0, Math.round((now - at) / 1000));
  if (sec < 60) return `-${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `-${m}m${s < 10 ? '0' : ''}${s}s`;
}

function currentGame(grant, now) {
  if (grant.game && now - grant.game.at >= GAME_TTL_MS) grant.game = null;
  return grant.game;
}

// Only the observer's visual judgment establishes an outcome. A client round
// number can disambiguate two similar screens, but never supplies the result.
// Return true when this is a repeated settlement or a burst of rewards.
export function gameStep(grant, activity, event, roundId) {
  if (activity !== 'game') {
    if (['watching', 'study', 'work', 'other'].includes(activity)) grant.game = null;
    return false;
  }
  const now = Date.now();
  const game = currentGame(grant, now) ??
    { losses: 0, comeback: 0, roundId: 0, phase: '', rewardAt: -Infinity };
  if (event === 'battle') {
    if (game.phase === 'battle') return false;
    game.rewardAt = -Infinity;
  } else if (event === 'reward') {
    const duplicate = now - game.rewardAt < REWARD_BURST_MS ||
      (['win', 'loss'].includes(game.phase) && now - game.at < REWARD_BURST_MS);
    game.rewardAt = now;
    if (game.phase) return duplicate;
  } else if (event === 'win' || event === 'loss') {
    if (roundId !== undefined ? roundId <= game.roundId : game.phase === event) return true;
    if (roundId !== undefined) game.roundId = roundId;
    game.outcome = event;
    game.comeback = event === 'win' ? game.losses : 0;
    game.losses = event === 'loss' ? game.losses + 1 : 0;
    game.rewardAt = -Infinity;
  } else return false;
  game.phase = event;
  game.at = now;
  grant.game = game;
  return false;
}

// Derived context belongs only to live observation and Q&A. It is neither
// spoken dialogue nor a record to pass to the optional summary.
export function gameContext(grant) {
  const now = Date.now();
  const game = currentGame(grant, now);
  if (!game) return '';
  const facts = [];
  if (game.losses) facts.push(game.losses === 1 ? '刚才失手了一次' : `连续失利 ${game.losses} 次`);
  if (game.outcome === 'win') facts.push(game.comeback
    ? `前面失利 ${game.comeback} 次后终于赢了` : '刚才赢了');
  if (game.phase === 'battle') facts.push(game.outcome ? '又开了一局' : '刚才在战斗');
  if (now - game.rewardAt < REWARD_BURST_MS) facts.push('刚看到领奖，连续奖励一起回应就好');
  if (!facts.length) return '';
  return `[本次对局] ${formatRelMin(game.at, now)} ${facts.join('，')}。只在话题相关时接续，别替主人断言心情。失手时少说教，重开时陪着看，明确翻盘时可以一起松口气，不必报次数。`;
}

export function renderTimeline(grant, limit = 10, { live = true, forOwner = false } = {}) {
  const now = Date.now();
  const lines = [];
  const visible = item => item.view === grant.view && (item.activity !== 'game' || now - item.t < GAME_TTL_MS);
  // Keep timestamps on live highlights so compression cannot resurrect an
  // expired game. Preserve the original digest for an opted-in summary.
  const digest = live ? bounded(grant.liveHighlights.filter(visible).map(x => x.text).join('；'), 220) : grant.digest;
  if (digest) lines.push(`[早前阶段小结] ${digest}`);
  // The owner already has the original manual exchanges in DSH history.
  if (!forOwner && grant.older.length) lines.push('[早前对话摘记] ' + grant.older.join('；'));
  const recent = grant.timeline.slice(-limit);
  // Preserve who said what even when video changes have displaced the dialogue.
  for (const pair of grant.exchanges) {
    if (forOwner && pair.user.manual) continue;
    if (!recent.includes(pair.user) && !recent.includes(pair.reply))
      lines.push(`[较早的对话] 主人：${pair.user.text} / 伙伴：${pair.reply.text}`);
  }
  for (const item of recent) {
    if (forOwner && item.manual) continue;
    if (live && (item.kind === 'obs' || item.kind === 'said') && !visible(item)) continue;
    const t = formatRelMin(item.t, now);
    if (item.kind === 'obs') lines.push(`${t} [画面变化] ${item.text}`);
    else if (item.kind === 'said') lines.push(`${t} [伙伴说过] ${item.text}`);
    else if (item.kind === 'user') lines.push(`${t} [主人问] ${item.text}`);
    else if (item.kind === 'reply') lines.push(`${t} [伙伴答] ${item.text}`);
    else if (item.kind === 'signal') lines.push(`${t} [反馈] ${item.text}`);
  }
  return lines.join('\n');
}

// Keep the client's highlights, two-minute detail and older digest intact.
// The generated game hint is short by construction. Only the independently
// bounded timeline drops older entries, always as whole lines.
export function ownerClues(grant) {
  if (grant.userState.titleSensitive || grant.pausedReason === 'sensitive')
    return { recent: '', observationChars: 0, observationTruncated: false, timelineChars: 0, timelineTruncated: false };
  const local = observations(grant);
  const lines = renderTimeline(grant, 8, { forOwner: true }).split('\n').map(scrubSensitive).filter(Boolean);
  let timeline = '';
  let timelineTruncated = false;
  for (const line of lines.reverse()) {
    const next = timeline ? line + '\n' + timeline : line;
    if (next.length > OWNER_TIMELINE_CHARS) {
      timelineTruncated = true;
      break;
    }
    timeline = next;
  }
  return {
    recent: [gameContext(grant), local, timeline].filter(Boolean).join('\n'),
    observationChars: local.length, observationTruncated: grant.localTextTruncated,
    timelineChars: timeline.length, timelineTruncated,
  };
}

export function pushTimeline(grant, entry) {
  grant.timeline.push({ t: Date.now(), ...entry });
  if (grant.timeline.length > 30) {
    const dropped = grant.timeline.splice(0, 15);
    const highlights = dropped.filter(x => x.kind === 'obs').slice(-4);
    if (highlights.length) {
      grant.liveHighlights = [...grant.liveHighlights, ...highlights.filter(x => x.view === grant.view)].slice(-4);
      grant.digest = bounded([grant.digest, ...highlights.map(x => x.text)].filter(Boolean).join('；'), 220);
    }
  }
}


export function recordExchange(grant, text, answer, manual) {
  grant.spoken = true;
  grant.tokens = Math.min(2, grant.tokens + 0.5);
  pushTimeline(grant, { kind: 'user', manual, text: bounded(text, grant.local ? 400 : 120) });
  const user = grant.timeline.at(-1);
  pushTimeline(grant, { kind: 'reply', manual, text: bounded(answer, grant.local ? 600 : 120) });
  grant.exchanges.push({ user, reply: grant.timeline.at(-1) });
  if (grant.exchanges.length > (grant.local ? 6 : 3)) {
    const old = grant.exchanges.shift();
    if (grant.local) {
      grant.older.push('主人：' + bounded(old.user.text, 42) + ' / 伙伴：' + bounded(old.reply.text, 55));
      if (grant.older.length > 8) grant.older.shift();
    }
  }
}

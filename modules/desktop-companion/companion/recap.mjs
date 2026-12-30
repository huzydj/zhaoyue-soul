import { bounded, scrubSensitive } from './sanitize.mjs';
import { observations, renderTimeline } from './timeline.mjs';

function localRecap(grant) {
  const facts = [...observations(grant, false).split('\n'), ...grant.records]
    .map(x => scrubSensitive(x).replace(/^\s*[\[【]?\d+:\d+(?::\d+)?[\]】]?\s*/, ''))
    .filter(x => x.length >= 3 && !x.includes('[已隐藏]') && !/^(?:[【\[]?(?:本次共享重点|近30分钟摘要|近2分钟画面)[】\]]?[:：]?|未知|没有明显变化|未识别|无明显变化)$/.test(x));
  const distinct = [...new Set(facts)];
  const chosen = distinct.length > 4 ? [distinct[0], distinct[Math.floor(distinct.length / 2)], ...distinct.slice(-2)] : distinct;
  const seen = chosen.map(x => bounded(x, 58)).join('；');
  const talked = grant.exchanges.slice(-2).map(({ user, reply }) =>
    '主人说「' + bounded(scrubSensitive(user.text), 52) + '」伙伴答「' + bounded(scrubSensitive(reply.text), 65) + '」').join('。');
  return [seen && '画面观察（可能有误） · ' + seen, talked && '对话摘记 · ' + talked].filter(Boolean).join('\n');
}

function summaryPrompt(grant) {
  const tl = renderTimeline(grant, 16, { live: false });
  return grant.local ? JSON.stringify({
    本次画面观察: observations(grant, false), 本次陪伴时间线: tl.split('\n').map(scrubSensitive).join('\n')
  }) : [
    '共享已结束。把这次实际一起做过的事总结成一两句，最多 150 字。删除画面文字、路径、URL、凭据、账号和任何推断。如果没有值得记的具体内容，只输出 [跳过]。',
    tl ? `\n本次陪伴时间线：\n${tl}` : '',
  ].join('');
}

function summaryText(grant, answer, recap) {
  if (!grant.local) return bounded(scrubSensitive(answer), 150);
  let parts;
  try { parts = JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/gi, '')); } catch { /* use local recap */ }
  const seen = scrubSensitive(bounded(parts?.seen, 130));
  const talked = scrubSensitive(bounded(parts?.talked, 130));
  const fallback = parts || answer.trim() === '[跳过]' ? [] : recap.split('\n');
  return [
    (observations(grant, false) || grant.records.length) && (seen ? '画面观察 · ' + seen : fallback.find(x => x.startsWith('画面观察'))),
    grant.exchanges.length && (talked ? '对话摘记 · ' + talked : fallback.find(x => x.startsWith('对话摘记')))
  ].filter(Boolean).join('\n');
}

// Only completed exchanges count. Ending the share has already cancelled any
// extraction, observation or chat request that was still in progress.
export async function finishShare(grant, { reason, pending, mark, canRemember, persist, inferSummary }) {
  const { id } = grant;
  mark('skipped');
  const empty = grant.local ? { pending: false, remembered: false } : {};
  if (grant.discard || !canRemember(grant.identity)) return empty;
  const recap = grant.local ? localRecap(grant) : '';
  if (pending) {
    // No network or model call is needed to survive a lost connection.
    if (!recap) return empty;
    pending.stage(grant.identity, id, recap, {
      startedAt: grant.startedAt, reason: reason === 'lease_lost' ? 'disconnected' : reason
    });
    return { pending: true, remembered: false };
  }
  const hasContent = grant.local ? !!recap : grant.displayAck ? grant.exchanges.length > 0 :
    grant.records.length > 0 || grant.spoken || grant.timeline.some(x => x.kind === 'obs' || x.kind === 'user');
  if (!hasContent) return empty;
  let answer = '';
  try {
    answer = await inferSummary(summaryPrompt(grant));
  } catch (error) {
    if (!grant.local || grant.discard || error?.status === 410 || error?.status === 409) {
      mark(grant.discard || error?.status === 410 || error?.status === 409 ? 'aborted' : 'failed');
      return {};
    }
  }
  const summary = summaryText(grant, answer, recap);
  if (grant.discard || !canRemember(grant.identity)) {
    mark('aborted');
    return {};
  }
  if (!summary || summary === '[跳过]' || summary.length < 4) return empty;
  const elapsedMin = Math.max(1, Math.round((Date.now() - grant.startedAt) / 60_000));
  await persist(grant.identity, id, summary, { reason, goal: grant.goal, minutes: elapsedMin });
  mark('ok');
  return grant.local ? { summary, pending: false, remembered: true } : { summary };
}

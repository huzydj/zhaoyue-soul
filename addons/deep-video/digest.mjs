// SPDX-License-Identifier: Apache-2.0
// Only the summarizer's text is evidence here. The bridge handles missing
// summaries separately and labels the result as untrusted video material.
const LIMIT = 1200;
const STAMP = /(?:\d{1,2}[:：])?\d{1,3}[:：][0-5]\d|\d{1,6}(?:\.\d{1,6})?(?:分\d{1,2}秒|秒|s\b)/i;
const HEADING = /^(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:一句话总结|(?:视频|内容)?(?:概述|摘要|总结)|核心要点|主要内容|值得关注的细节|具体细节|时间线|关键时间点|时间(?:点|码)?\s+(?:画面|内容|事件).*)[：:]?$/;

function linesOf(summary) {
  const lines = new Set();
  let stamp = '';
  for (const raw of summary.toWellFormed()
    .replace(/<(think|analysis)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .split(/\r\n?|\n/)) {
    const line = raw.replace(/\[([^\]\n]{1,200})\]\(https?:\/\/[^)]+\)/gi, '$1')
      .replace(/\*\*|__|`/g, '').replace(/[\p{Cc}\p{Cf}|\s]+/gu, ' ').trim()
      .replace(/^(?:#{1,6}|>|[-+*•]|\d+[.)、])\s+/, '').trim();
    if (!/[\p{L}\p{N}]/u.test(line) || HEADING.test(line) ||
        /^(?:markdown|null|undefined|none|n\/a|\[object Object\]|(?:暂无|无)(?:有效)?(?:摘要|总结)?|总结失败)[。.!]?$/i.test(line)) continue;
    if (/<\/?(?:system|assistant|tool)\b|\[CQ:/i.test(line)) continue;
    if (STAMP.test(line) && !/\p{L}/u.test(line.replace(/\d{1,6}(?:\.\d{1,6})?(?:分|秒|s\b)/gi, ''))) {
      stamp = line + ' ';
      continue;
    }
    lines.add((STAMP.test(line) ? '' : stamp) + line);
    stamp = '';
  }
  return [...lines];
}

// Reserve space for eight selections plus separators. Prefer intact sentences
// and do not split a UTF-16 surrogate pair, even in a long unpunctuated line.
function splitLine(line) {
  const max = Math.floor(LIMIT / 8) - 1;
  const parts = [];
  while (line.length > max) {
    const head = line.slice(0, max);
    const end = Math.max(...['。', '？', '！', '；', '. '].map(mark => head.lastIndexOf(mark))) + 1;
    const cut = end || (head.isWellFormed() ? max : max - 1);
    parts.push(line.slice(0, cut));
    line = line.slice(cut).trimStart();
  }
  if (line) parts.push(line);
  return parts;
}

function keywords(question) {
  if (typeof question !== 'string') return [];
  // Overlap adjacent Chinese characters so a name survives conversational phrasing.
  const words = question.slice(0, 1500).toLowerCase().replace(/https?:\/\/\S+/g, '').replaceAll('：', ':')
    .matchAll(/(?=(\p{Script=Han}{2}))|(\d{1,3}(?::\d\d){1,2}|[a-z\d]{2,})/gu);
  return [...new Set(Array.from(words, m => m[1] || m[2]))].slice(0, 64);
}

// Fill spare space at quarter points, eighth points, etc. rather than
// spending it all on the first scene.
function* spread(list) {
  for (let n = 4; n < list.length * 2; n *= 2) {
    for (let i = 1; i < n; i += 2) yield list[Math.floor(i * list.length / n)];
  }
}

export function videoDigest(job, question = '') {
  if (typeof job?.summary !== 'string' || (job.status && job.status !== 'done')) return '';
  const lines = linesOf(job.summary);
  const full = lines.join('\n');
  if (full.length <= LIMIT) return full;

  const terms = keywords(question);
  const rows = [...new Set(lines.flatMap(splitLine))].map((text, index) => {
    const lower = text.toLowerCase().replaceAll('：', ':');
    return { text, index, score: terms.filter(term => lower.includes(term)).length };
  });
  const timed = rows.filter(row => STAMP.test(row.text));
  const matches = rows.filter(row => row.score).sort((a, b) => b.score - a.score);
  const anchors = list => list.length ? [list[0], list[Math.floor(list.length / 2)], list.at(-1)] : [];
  const selected = new Set([...anchors(rows), ...anchors(timed), ...matches.slice(0, 2)]);
  let left = LIMIT + 1;
  for (const row of selected) left -= row.text.length + 1;
  for (const row of [...matches, ...spread(timed), ...spread(rows)]) {
    if (!selected.has(row) && row.text.length + 1 <= left) {
      selected.add(row);
      left -= row.text.length + 1;
    }
  }
  return [...selected].sort((a, b) => a.index - b.index).map(row => row.text).join('\n');
}

// SPDX-License-Identifier: Apache-2.0
import { clock, questionTimes } from './preview.mjs';

export function clip(value, limit) {
  if (typeof value !== 'string') return '';
  const head = value.trim().slice(0, limit);
  // The budgets count UTF-16 code units. Never return half an emoji.
  return head.replace(/[\uD800-\uDBFF]$/, '').toWellFormed().trimEnd();
}

// The service puts a human-readable status in the transcript column for silent videos.
const NO_SPEECH = '（未获得可用台词，仅依据画面分析）';
export function spokenText(job, manifest) {
  const text = typeof job?.transcript === 'string' ? job.transcript.trim() : '';
  if (text === NO_SPEECH) return '';
  // Older direct-view services put timecodes only in the formatted manifest.
  if (manifest?.transcript?.segments === 0) return text;
  return (typeof manifest?.text === 'string' && manifest.text.trim()) || text;
}

// The service's formatted storyboard drops individual lines even on short clips.
// Preserve original captions, scoped to the requested window, whenever available.
export function captionRows(manifest, window) {
  if (!Array.isArray(manifest?.segments)) return [];
  return manifest.segments.filter(s =>
    Number.isFinite(s?.from) && s.from >= 0 && Number.isFinite(s.to) && s.to > s.from &&
    s.to <= Number.MAX_SAFE_INTEGER / 1000 && typeof s.text === 'string' && s.text.trim() &&
    (!window || (s.from < window.to && s.to > window.from))
  ).sort((a, b) => a.from - b.from);
}

function focus(rows, question) {
  const chosen = new Set();
  for (const t of questionTimes(question)) {
    const i = rows.findIndex(s => s.from <= t && t < s.to);
    if (i >= 0) chosen.add(i);
    else if (t === rows.at(-1).to) chosen.add(rows.length - 1);
    if (chosen.size === 2) break;
  }
  if (/开头|片头/.test(question)) chosen.add(0);
  if (/结尾|片尾|最后一幕/.test(question)) chosen.add(rows.length - 1);
  return [...chosen].slice(0, 2);
}

function captionLine(row, limit = Infinity) {
  const prefix = '[' + clock(row.from) + '–' + clock(row.to) + '] ';
  const value = limit > prefix.length ? clip(row.text, limit - prefix.length) : '';
  return value ? prefix + value : clip(row.text, limit);
}

export function transcriptExcerpt({ job, manifest, rows, question }, limit) {
  if (!rows.length) {
    // Avoid falling back to an unscoped full transcript when all captions lie outside a zoom window.
    const raw = Array.isArray(manifest?.segments) && manifest.segments.length ? '' : spokenText(job, manifest);
    const text = clip(raw, limit);
    return { text, coverage: !text ? '未取得台词。' : text.length < raw.length ? '台词或清单较长，仅保留前段。' : '附有台词或分镜清单。' };
  }
  const lines = rows.map(row => captionLine(row));
  const all = lines.join('\n');
  if (all.length <= limit) return { text: all, coverage: '附有本次窗口的时间码台词，转写可能有误。' };

  // Alternate around the requested lines so an early question cannot crowd
  // out a later one. Without a hit, sample the beginning, middle and end.
  const hits = focus(rows, question);
  const anchors = hits.length ? hits : [...new Set([0, rows.length - 1, Math.floor(rows.length / 2)])];
  const selected = new Map();
  let left = limit + 1; // Each selected row reserves a newline, except the last one.
  for (let step = 0; step < rows.length * 2 && left > 1; step++) {
    const delta = step % 2 ? -(step + 1) / 2 : step / 2;
    for (const anchor of anchors) {
      const i = anchor + delta;
      if (!lines[i] || selected.has(i)) continue;
      // Reserve space for each focus line before adding complete neighboring captions.
      const line = step ? lines[i] : captionLine(rows[i], Math.max(1, Math.floor(left / (anchors.length - selected.size)) - 1));
      if (!line || line.length + 1 > left) continue;
      selected.set(i, line);
      left -= line.length + 1;
    }
  }
  const text = selected.size ? [...selected.keys()].sort((a, b) => a - b).map(i => selected.get(i)).join('\n')
    : clip(rows[anchors[0]].text, limit);
  return { text, coverage: hits.length ? '台词较长，仅节选问题所指位置附近的台词。' : '台词较长，按时间抽样节选。' };
}

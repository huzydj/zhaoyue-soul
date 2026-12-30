// SPDX-License-Identifier: Apache-2.0
// A storyboard URL uses the zero-based image index. Cell numbers and times
// printed by the renderer are global, even for a window starting after 0.
const visual = /画面|镜头|分镜|特写|细节|表情|神情|眼神|反应|动作|手势|姿势|穿着|衣服|颜色|外观|长什么样|长啥样|造型|背景里|屏幕上|字幕|写的什么|写了什么|转场|笑点|好笑|搞笑|笑死|绷不住|哪里(好玩|有梗)|哪一?帧|看图|截图|开头|片头|片尾|结尾|最后一幕/;

export function questionTimes(question) {
  let text = typeof question === 'string' ? question.slice(0, 1500).normalize('NFKC') : '';
  const times = [];
  // A short-link ID may itself end in "123s". Only honor explicit offsets.
  const offsets = [];
  text = text.replace(/https?:\/\/[^\s<>\p{Script=Han}]+/giu, url => {
    const t = url.match(/[?&#](?:t|start)=(?=\d)(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6}(?:\.\d+)?)s?)?(?=$|[&#,])/i);
    if (t) offsets.push((Number(t[1] || 0) * 3600 + Number(t[2] || 0) * 60 + Number(t[3] || 0)) + 's');
    return ' ';
  });
  text += ' ' + offsets.join(' ');
  const stamp = /(?<![a-z\d.])(?:(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d(?:\.\d+)?)|(?:(\d{1,4})\s*(?:分钟?|m)\s*)?(\d{1,6}(?:\.\d+)?)\s*(?:秒|s\b)|(\d{1,4})\s*分钟)/gi;
  for (const [, hours, mm, ss, minutes, seconds, minutesOnly] of text.matchAll(stamp)) {
    times.push(Number(hours || 0) * 3600 + Number(mm || minutes || minutesOnly || 0) * 60 + Number(ss || seconds || 0));
  }
  return times;
}

export function clock(time) {
  const pad = v => String(v).padStart(2, '0');
  const ms = Math.round(time * 1000);
  const hour = Math.floor(ms / 3600000);
  const fraction = ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0').replace(/0+$/, '') : '';
  return (hour ? pad(hour) + ':' : '') + pad(Math.floor(ms / 60000) % 60) + ':' + pad(Math.floor(ms / 1000) % 60) + fraction;
}

export function sheets(images) {
  const result = [];
  images.forEach((image, index) => {
    if (!image || typeof image !== 'object' || Array.isArray(image)) return;
    if (image.cells === undefined) {
      // Older responses may only list image slots. Don't invent their times.
      result.push({ index, cells: [] });
      return;
    }
    if (!Array.isArray(image.cells)) return;
    const cells = image.cells.filter(c => Number.isFinite(c?.t_start) && c.t_start >= 0 &&
      Number.isFinite(c.t_end) && c.t_end > c.t_start && c.t_end <= Number.MAX_SAFE_INTEGER / 1000);
    if (!cells.length) return;
    cells.sort((a, b) => a.t_start - b.t_start);
    const from = cells[0].t_start;
    const to = cells.reduce((end, c) => Math.max(end, c.t_end), 0);
    result.push({ index, cells, from, to });
  });
  return result;
}

export function describe({ index, cells, from, to }, position) {
  const label = '图' + (position + 1) + '（原分镜第' + (index + 1) + '张）';
  if (!cells.length) return label + '时间未知';
  const first = cells[0].i, last = cells.at(-1).i;
  const ids = [first, last].every(i => Number.isSafeInteger(i) && i > 0 && i < 1e6)
    ? '，第' + first + (first === last ? '' : '–' + last) + '格' : '';
  return label + clock(from) + '–' + clock(to) + ids;
}

export function selectPreview(manifest, question, audience, hasSummary) {
  const text = typeof question === 'string' ? question.slice(0, 1500).normalize('NFKC') : '';
  const points = questionTimes(text);
  if (hasSummary && !visual.test(text) && !points.length) return { indices: [], caption: '' };
  const all = sheets(Array.isArray(manifest?.images) ? manifest.images : []);
  let selected = all.slice(0, 6);
  if (hasSummary && all.length) {
    const chosen = new Set();
    const addTime = t => {
      if (!Number.isFinite(t) || t < 0 || chosen.size >= 2) return;
      // Intervals are half-open apart from the last endpoint. A gap is not a hit.
      const hit = all.find(sheet => sheet.cells.some(c => c.t_start <= t && t < c.t_end));
      if (hit) chosen.add(hit);
      else if (t === all.at(-1).to) chosen.add(all.at(-1));
    };
    for (const t of points) addTime(t);
    if (/开头|片头/.test(text)) chosen.add(all[0]);
    if (/结尾|片尾|最后一幕/.test(text)) chosen.add(all.at(-1));
    if (Array.isArray(audience?.danmaku)) {
      for (const item of audience.danmaku) addTime(item?.t);
    }
    if (!chosen.size) {
      chosen.add(all[0]);
      chosen.add(all.at(-1));
    }
    selected = [...chosen].slice(0, 2);
  }
  return { indices: selected.map(s => s.index), caption: selected.map(describe).join('；').slice(0, 500) };
}

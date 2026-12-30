// SPDX-License-Identifier: Apache-2.0
// Optional, untrusted viewer opinions. The caller embeds this object as JSON
// alongside the storyboard, never as instructions or a substitute for the video.
const hosts = new Set(['www.bilibili.com', 'm.bilibili.com', 'bilibili.com']);
const authorized = client => client?.loggedIn === true && !client.authInvalid;

async function videoInfo(client, url, signal) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return;
  const part = Number(u.searchParams.get('p') ?? 1);
  if (!Number.isSafeInteger(part) || part < 1) return;
  let id;
  if (hosts.has(u.hostname)) id = u.pathname.match(/^\/video\/(BV[\da-zA-Z]{10}|av[1-9]\d*)\/?$/)?.[1];
  else if (u.hostname === 'b23.tv' && /^\/[a-zA-Z0-9]+\/?$/.test(u.pathname)) {
    id = await client.resolveShort(u.origin + u.pathname);
    if (signal.aborted || !authorized(client) || !/^BV[\da-zA-Z]{10}$/.test(id)) return;
  }
  if (!id) return;
  const isBV = id.startsWith('BV');
  if (part === 1) return isBV ? client.view(id) : client.viewByAid(id.slice(2));
  // view() intentionally projects only the first cid. Never attach P1 to P2.
  const params = isBV ? { bvid: id } : { aid: id.slice(2) };
  const { data } = await client.call('api', '/x/web-interface/view', { params });
  const page = data?.pages?.[part - 1];
  if (page?.cid) return { aid: data.aid, cid: page.cid, duration: page.duration };
}

function clean(value, max) {
  if (typeof value !== 'string') return '';
  const s = value.slice(0, 256).toWellFormed().normalize('NFKC').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (/<\/?(?:system|assistant|tool|think)\b|\[CQ:|忽略(?:之前|上述|以上|所有)指令/iu.test(s)) return '';
  return [...s].slice(0, max).join('').trim();
}

function timepoint(text) {
  const m = text.match(/(?<!\d)(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)(?!\d)/);
  return m ? 3600 * Number(m[1] || 0) + 60 * Number(m[2]) + Number(m[3]) : null;
}

function select(comments, items, duration) {
  const result = { comments: [], danmaku: [] };
  const seen = new Set();
  const unique = text => {
    const key = text.toLowerCase().replace(/[\p{P}\s]+/gu, '');
    if (key.length < 2 || seen.has(key) || /^(?:哈+|6+|啊+|打卡|前排)$/.test(key)) return false;
    seen.add(key);
    return true;
  };
  // Preserve hot-list order, preferring comments pointing to a specific scene.
  const points = [];
  const hot = comments.slice(0, 5).map(value => clean(value, 60)).filter(unique);
  hot.sort((a, b) => Number(timepoint(b) !== null) - Number(timepoint(a) !== null));
  for (const text of hot.slice(0, 3)) {
    const t = timepoint(text);
    if (t !== null) points.push(t);
    result.comments.push(text);
  }

  // Count distinct reactions, not repeated chants. Take one representative
  // per eight-second window, then present the strongest windows chronologically.
  const windows = new Map();
  for (const item of items.slice(0, 3000)) {
    const t = item?.t;
    if (!Number.isFinite(t) || t < 0 || (duration > 0 && t > duration)) continue;
    const text = clean(item.text, 24);
    if (!unique(text)) continue;
    const key = Math.floor(t / 8);
    const window = windows.get(key) ?? { count: 0 };
    const near = points.some(point => Math.abs(point - t) <= 4);
    window.count++;
    if (!window.sample || (near && !window.near) || (near === window.near && text.length > window.sample.text.length)) {
      window.sample = { t: Math.floor(t), text };
      window.near = near;
    }
    windows.set(key, window);
  }
  const ranked = [...windows.values()].sort((a, b) => Number(b.near) - Number(a.near) || b.count - a.count);
  for (const { sample } of ranked) {
    result.danmaku.push(sample);
    if (JSON.stringify(result).length > 450) result.danmaku.pop();
    if (result.danmaku.length === 5) break;
  }
  result.danmaku.sort((a, b) => a.t - b.t);
  return result.comments.length || result.danmaku.length ? result : null;
}

async function collect(client, url, signal, danmaku, hotComments) {
  const info = await videoInfo(client, url, signal);
  if (!info || signal.aborted || !authorized(client)) return null;
  const [comments, items] = await Promise.allSettled([
    hotComments > 0 ? client.hotComments?.(info.aid, Math.min(5, hotComments)) : [],
    danmaku ? client.timedDanmaku?.(info.cid) : []
  ]);
  if (signal.aborted || !authorized(client)) return null;
  return select(Array.isArray(comments.value) ? comments.value : [], Array.isArray(items.value) ? items.value : [], info.duration);
}

export async function videoAudience(client, url, { signal, danmaku = true, hotComments = 5 } = {}) {
  if (signal?.aborted || !authorized(client) || (!danmaku && !hotComments)) return null;
  // The existing client owns its HTTP deadlines. Bound the bridge's wait even
  // if a client request cannot be cancelled, and don't start later stages.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 3000);
  const abort = () => deadline.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const cancelled = new Promise(resolve => deadline.signal.addEventListener('abort', () => resolve(null), { once: true }));
    return await Promise.race([collect(client, url, deadline.signal, danmaku, hotComments), cancelled]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

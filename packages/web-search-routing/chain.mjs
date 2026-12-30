// Keep the registry key used by Fish Soul's host-search availability check.
export const PROVIDER_ID = 'parallel-deepseek-tavily';
export const ORDER = ['parallel', 'tavily'];
const labels = { parallel: 'Parallel', tavily: 'Tavily' };
const timeouts = { parallel: 14000, tavily: 12000 };
const quotaReached = Symbol('search quota reached');

function clip(value, max) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

export function mcpSources(result) {
  const possible = [result?.structuredContent];
  for (const block of result?.content ?? []) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    try {
      possible.push(JSON.parse(block.text));
    } catch {
      if (/rate.?limit|quota|too many requests|\b429\b/i.test(block.text)) {
        throw new Error('Search provider rate limit');
      }
    }
  }
  for (const payload of possible) {
    const rows = Array.isArray(payload) ? payload : payload?.results;
    if (!Array.isArray(rows) || rows.length === 0) continue;
    return rows.map(row => ({
      url: row?.url,
      title: row?.title,
      snippet: Array.isArray(row?.excerpts) ? row.excerpts.join(' ') : row?.content ?? row?.snippet,
      publishedAt: row?.publish_date ?? row?.published_date,
    }));
  }
  return [];
}

function usableSources(rows) {
  const seen = new Set();
  return (Array.isArray(rows) ? rows : []).flatMap((row) => {
    if (typeof row?.url !== 'string' || row.url.length > 1800) return [];
    let url;
    try { url = new URL(row.url); } catch { return []; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || seen.has(url.href)) return [];
    seen.add(url.href);
    const title = clip(row.title, 180);
    const snippet = clip(row.snippet, 560);
    const publishedAt = clip(row.publishedAt, 48);
    return [{ url: url.href, ...(title && { title }), ...(snippet && { snippet }), ...(publishedAt && { publishedAt }) }];
  });
}

export function createChain(backends, { trace = () => {}, clock = Date.now } = {}) {
  let parallelCooldownUntil = 0;
  return async (request, signal, after, reserve = () => true) => {
    const query = String(request.query ?? '').trim().slice(0, 250);
    if (!query) throw new Error('搜索词为空');
    const maxResults = Math.min(10, Math.max(1, request.maxResults ?? 6));
    const first = after ? ORDER.indexOf(after) + 1 : 0;
    let weak;
    const exhausted = [];
    for (const id of ORDER.slice(first)) {
      signal?.throwIfAborted();
      if (id === 'parallel' && clock() < parallelCooldownUntil) continue;
      try {
        const timeout = AbortSignal.timeout(timeouts[id]);
        const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const result = await backends[id]({ query, maxResults }, active, () => {
          active.throwIfAborted();
          if (id !== 'parallel' && !reserve(id)) throw quotaReached;
        });
        active.throwIfAborted();
        const sources = usableSources(result.sources);
        if (sources.length === 0) {
          trace(id, 'empty');
          continue;
        }
        const value = { content: `本次来源：${labels[id]}（${id}）`, sources: sources.slice(0, maxResults),
                        truncated: result.truncated === true || sources.length > maxResults };
        const described = sources.some(source => source.snippet || source.title);
        if (described) {
          trace(id, 'ok');
          return value;
        }
        weak ??= value;
        trace(id, 'links-only');
      } catch (error) {
        signal?.throwIfAborted();
        if (error === quotaReached) {
          exhausted.push(labels[id]);
          trace(id, 'quota');
          continue;
        }
        const rateLimited = /rate.?limit|quota|too many requests|\b429\b/i.test(String(error?.message ?? ''));
        if (id === 'parallel' && rateLimited) parallelCooldownUntil = clock() + 60_000;
        trace(id, rateLimited ? 'limited' : 'failed');
      }
    }
    signal?.throwIfAborted();
    const outcome = weak ?? { content: '本次可用后端未返回可引用的搜索结果。', sources: [], truncated: false };
    if (exhausted.length) outcome.content += ` ${exhausted.join('、')} 的今日搜索额度已用完。`;
    return outcome;
  };
}

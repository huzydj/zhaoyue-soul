import { SEARCH_SECONDS } from './web-search.mjs';

const names = { parallel: 'mcp__parallel__web_search', tavily: 'mcp__tavily__tavily_search' };
export function mcpBackend(ctx, id) {
  if (!Object.hasOwn(names, id)) return;
  try {
    const entry = ctx.get?.('mcpManager')?.list().find(server => server.name === id);
    if (entry && entry.status.state !== 'connected') return;
    const definition = ctx.tools?.get(names[id]);
    if (typeof definition?.execute === 'function') return definition;
  } catch { /* A server may be reloading. */ }
}

export function mcpBackends(ctx) {
  const search = id => async ({ query, maxResults }, signal, claim) => {
    const tool = mcpBackend(ctx, id);
    if (!tool) throw new Error('Search MCP is disabled or disconnected');
    const args = id === 'parallel' ? { objective: query, search_queries: [query] } :
      { query, max_results: maxResults, search_depth: 'basic' };
    claim();
    const result = await tool.execute(args, { signal });
    return { sources: mcpSources(result), truncated: false };
  };
  return { parallel: search('parallel'), tavily: search('tavily') };
}

// Unmanaged DSH sessions keep their profile's original MCP order. A managed
// session always supplies its own policy, including an explicitly empty one.
const standalone = () => ({ primary: 'parallel', secondary: 'tavily', engines: {
  parallel: { seconds: SEARCH_SECONDS.parallel, label: 'Parallel' },
  tavily: { seconds: SEARCH_SECONDS.tavily, label: 'Tavily' },
} });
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

// A transport may ignore its signal. Bound the caller's wait as well as
// cancelling the transport, and keep observing any late rejection.
export async function withTimeout(ms, signal, run) {
  signal?.throwIfAborted();
  const deadline = new AbortController();
  const active = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new DOMException('Request timed out', 'TimeoutError')), ms);
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(active.reason);
  active.addEventListener('abort', abort, { once: true });
  try {
    const result = await Promise.race([run(active), cancelled.promise]);
    active.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    active.removeEventListener('abort', abort);
  }
}

export function createChain(backends, { trace: log = () => {}, clock = Date.now } = {}) {
  const cooldown = new Map();
  return async (request, signal, { routing = standalone, reserve = () => true, trace = log } = {}) => {
    signal?.throwIfAborted();
    const query = String(request.query ?? '').trim().slice(0, 250);
    if (!query) throw new Error('搜索词为空');
    const maxResults = Math.min(10, Math.max(1, request.maxResults ?? 6));
    const { primary, secondary, engines } = routing();
    if (!primary) throw new Error('未选择第一优先，搜索已关闭。');
    let weak;
    const exhausted = [];
    for (const id of new Set([primary, secondary])) {
      signal?.throwIfAborted();
      if (!id) break;
      const current = routing();
      if (primary !== current.primary || (id !== primary && secondary !== current.secondary)) break;
      const engine = current.engines[id];
      if (!engine || !Object.hasOwn(backends, id)) continue;
      // Never send a pending query to a newly configured address or account.
      if (engines[id]?.baseURL !== engine.baseURL || engines[id]?.apiKey !== engine.apiKey) break;
      if (engine.limit === 0 || clock() < (cooldown.get(id) ?? 0)) {
        trace(id, engine.limit === 0 ? 'disabled' : 'limited');
        continue;
      }
      const label = engine.label || id;
      let started = false;
      try {
        const result = await withTimeout(engine.seconds * 1000, signal, active =>
          backends[id]({ query, maxResults, llmProvider: request.llmProvider }, active, () => {
            active.throwIfAborted();
            if (!reserve(id)) throw quotaReached;
            started = true;
          }, engine));
        signal?.throwIfAborted();
        const sources = usableSources(result.sources);
        const answer = clip(result.content, 1200);
        if (!sources.length && !answer) {
          trace(id, 'empty');
          continue;
        }
        const value = {
          provider: id,
          content: [`本次来源：${label}（${id}）· ${id === primary ? '首选' : '备用'}`, answer].filter(Boolean).join('\n'),
          sources: sources.slice(0, maxResults),
          truncated: result.truncated === true || sources.length > maxResults,
        };
        if (answer || sources.some(source => source.snippet || source.title)) {
          trace(id, 'ok');
          return value;
        }
        weak ??= value;
        trace(id, 'links-only');
      } catch (error) {
        signal?.throwIfAborted();
        if (error === quotaReached) {
          exhausted.push(label);
          trace(id, 'quota');
          continue;
        }
        const rateLimited = /rate.?limit|quota|too many requests|\b429\b/i.test(String(error?.message ?? ''));
        if (rateLimited) cooldown.set(id, clock() + 60_000);
        trace(id, rateLimited ? 'limited' : error?.name === 'TimeoutError' ? 'timeout' : started ? 'failed' : 'unavailable');
      }
    }
    signal?.throwIfAborted();
    const outcome = weak ?? { content: '本次可用后端未返回可引用的搜索结果。', sources: [], truncated: false };
    if (exhausted.length) outcome.content += ` ${exhausted.join('、')} 的今日搜索额度已用完。`;
    return outcome;
  };
}

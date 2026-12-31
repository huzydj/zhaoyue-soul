// Persist the historical DSH provider ID so existing profiles keep using this route.
export const SEARCH_ROUTE_ID = 'parallel-deepseek-tavily';
export const SEARCH_SECONDS = Object.freeze({ parallel: 14, tavily: 12 });
export const pageService = mode => mode === 'extract' || mode === 'remote' || mode === 'loader';

function isLocalOrLanHost(host) {
  const h = String(host ?? '').toLowerCase();
  if (h === '127.0.0.1' || h === '[::1]' || h === 'localhost') return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

// The extractor receives page contents and a local credential.
export function localExtractor(rawUrl) {
  const endpoint = URL.parse(rawUrl);
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) ||
      !isLocalOrLanHost(endpoint.hostname) || endpoint.port === '0' ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return;
  return endpoint.href;
}

export const SEARCH_GUIDANCE = '遇到时效事实、难题中需要核对的事实，或用户明确要求搜索，在推理过程中实际调用 web_search。别把「记下了」或「搜过了」当成检索结果。用一个具体的公开检索词，不带聊天原文、私人标识或凭据。';

// A custom cloud service must be explicitly configured and use its own credential.
export function fetchEndpoint(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length > 500 || /[?#]/.test(rawUrl)) return;
  const local = localExtractor(rawUrl);
  if (local) return local;
  const endpoint = URL.parse(rawUrl);
  if (endpoint?.protocol === 'https:' && endpoint.hostname.includes('.') &&
      !/^[\d.]+$|\.(?:localhost|local|lan|internal|home\.arpa)\.?$/i.test(endpoint.hostname) &&
      endpoint.port !== '0' && !endpoint.username && !endpoint.password) return endpoint.href;
}

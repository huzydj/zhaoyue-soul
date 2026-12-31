import { fetchEndpoint, localExtractor, pageService } from '@zhaoyue-soul/shared/web-search';
import { withTimeout } from '@zhaoyue-soul/shared/search-chain';
import { lookup } from 'node:dns/promises';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { importDshPackage, resolveDshPackagePath } from '@zhaoyue-soul/shared/hostdeps';

const httpProviderPath = resolveDshPackagePath('dsh-web-fetch-http');
if (!httpProviderPath) throw new Error('Unable to resolve @deepseek-ai/dsh-web-fetch-http (set DSH_APP_DIR or install @deepseek-ai/dsh)');
const { HttpFetchProvider } = await import(pathToFileURL(httpProviderPath));
const { WebError } = await importDshPackage('dsh-web');
const { proxyRouteFor } = await importDshPackage('dsh-http-proxy');
const hostRequire = createRequire(httpProviderPath);
const ipaddr = hostRequire('ipaddr.js');
const defaultExtractor = 'http://127.0.0.1:8039/extract';
const readsURL = mode => mode === 'remote' || mode === 'loader';

function readConfiguredExtractUrl(home) {
  if (!home) return '';
  try {
    const file = resolve(home, 'fish-soul-config.json');
    if (!lstatSync(file).isFile()) return '';
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const raw = parsed?.tools?.web?.extractURL;
    return typeof raw === 'string' ? raw.trim() : '';
  } catch { return ''; }
}

function localKey(home) {
  if (!home) return;
  const key = resolve(home, 'web-fetch.key');
  try {
    if (!lstatSync(key).isFile()) return;
    return readFileSync(key, 'utf8').trim();
  } catch { /* The native HTTP provider works without a local extractor. */ }
}

function fetchSettings(env, value, request) {
  const managed = value != null && typeof value === 'object';
  const home = env.DSH_HOME?.trim();
  const legacy = !managed || value.legacy === true;
  const mode = managed ? value.mode : 'extract';
  if (mode === 'http') return { mode, managed };
  if (!pageService(mode)) return { mode: 'off', managed };
  // A managed policy already resolved the environment. Never retarget its key.
  const url = managed ? value.url : env.ZHAOYUE_WEB_EXTRACT_URL?.trim() || (value ?? readConfiguredExtractUrl(home));
  const endpoint = legacy ? localExtractor(url || defaultExtractor) : fetchEndpoint(url);
  // A proxy resolves the target itself. Retain DSH's proxy policy and keep any
  // resulting HTML in the normal HTTP path instead of sending it to the cloud.
  if (mode === 'extract' && request && endpoint && !localExtractor(endpoint) && proxyRouteFor(targetURL(request.url)).proxied) {
    return { mode: 'http', managed, skipCloud: true };
  }
  let token = managed && url && value.keyURL === url ? value.apiKey?.trim() : undefined;
  const localFile = mode === 'loader' ? endpoint === new URL('/', defaultExtractor).href :
    mode === 'extract' && endpoint && (legacy || endpoint === defaultExtractor);
  if (!token && localFile) token = localKey(home);
  return { mode, managed, legacy, endpoint: legacy && !token ? undefined : endpoint, token };
}

export function createLocalFetch(getHttp, extract, fetchPage = (http, request, signal) => http.fetch(request, signal),
  settings = () => ({})) {
  return {
    id: 'fish-local-extract',
    available: () => getHttp()?.available() === true || readsURL(settings().mode),
    async fetch(request, signal) {
      signal?.throwIfAborted();
      const initial = settings(request);
      if (initial.mode === 'off') throw new WebError('网页读取已关闭。', 'WEB_PROVIDER_UNAVAILABLE');
      if (initial.skipCloud) console.warn('[fish-web-fetch] 网页经代理读取，无法固定公网地址，已跳过云端正文提取。');
      const check = () => {
        signal?.throwIfAborted();
        const current = settings(request);
        if (Object.keys(initial).some(key => current[key] !== initial[key])) {
          throw new WebError('网页读取设置已变更，本次读取已停止。', 'WEB_ABORTED');
        }
      };
      let page;
      try {
        page = await fetchPage(getHttp(), request, signal, initial, check);
      } finally { check(); }
      if (initial.mode === 'http' || page.body.kind !== 'html' || page.statusCode < 200 || page.statusCode >= 300) return page;
      let result;
      try {
        result = await extract(page, signal, initial);
      } catch { /* Extraction is optional. The original HTTP result remains usable. */ }
      check();
      if (typeof result?.text !== 'string' || !result.text.trim()) return page;
      return { ...page, body: { kind: 'text', content: result.text }, truncated: page.truncated || result.truncated === true };
    },
  };
}

function publicHostname(host) {
  return host.replace(/\.$/, '').includes('.') && !/\.(?:local|lan|internal|home\.arpa|test|invalid|localhost)\.?$/i.test(host);
}

export function canResolveFakeIp(host, addresses) {
  return publicHostname(host) && !isIP(host)
    && addresses.length > 0 && addresses.every(({ address, family }) => family === 4 && /^198\.(18|19)\./.test(address));
}

export function publicIpv4Answers(answer) {
  const rows = Array.isArray(answer?.Answer) ? answer.Answer.filter((row) => row?.type === 1) : [];
  if (answer?.Status !== 0 || !rows.length || rows.some(({ data }) => isIP(data) !== 4 || ipaddr.parse(data).range() !== 'unicast')) {
    throw new Error('Public DNS did not return a valid public IPv4 address set');
  }
  return rows.map(({ data }) => ({ address: data, family: 4 }));
}

const blocked = () => new WebError('只允许读取公开的 HTTP(S) 网页，本次未向网页服务转发。', 'WEB_BLOCKED_URL');

// DSH 0.4's HTTP provider accepts LAN targets. Enforce its URL restrictions
// plus a public-address check before giving an external service any input.
function targetURL(raw) {
  const url = typeof raw === 'string' && raw.length <= 2048 && URL.parse(raw);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port === '0') throw blocked();
  url.hash = '';
  return url;
}

async function publicAddresses(url, lookupImpl) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (!family && !publicHostname(host)) throw blocked();
  let rows;
  try {
    rows = family ? [{ address: host, family }] : await lookupImpl(host, { all: true });
  } catch {
    throw new WebError('无法解析目标网址，本次未向网页服务转发。', 'WEB_FETCH_DNS_FAILED');
  }
  if (!rows.length || rows.some(({ address, family }) => {
    if (!family || isIP(address) !== family) return true;
    const ip = ipaddr.parse(address);
    return ip.range() !== 'unicast' || (family === 6 && !ip.match(ipaddr.parse('2000::'), 3));
  })) throw blocked();
  return rows;
}

// The locked DSH provider no longer takes a DNS resolver in its constructor.
// Scope the pinned transport to this read. DSH still validates every redirect,
// checks the MIME type, caps the body and decodes the page.
async function pinnedPage(http, url, rows, signal, getImpl, check) {
  if (!http?.limits || typeof HttpFetchProvider.prototype.requestOnce !== 'function' || proxyRouteFor(url).proxied) throw blocked();
  const { Agent, fetch } = hostRequire('undici');
  const dispatcher = new Agent({ connect: { lookup(host, options, callback) {
    if (host !== url.hostname) return callback(blocked());
    if (options.all) return callback(null, rows);
    callback(null, rows[0].address, rows[0].family);
  } } });
  class PublicHttp extends HttpFetchProvider {
    requestOnce(target, active) {
      check();
      if (target.origin !== url.origin) throw blocked();
      return (getImpl ?? fetch)(target, { method: 'GET', redirect: 'manual', signal: active, dispatcher,
        headers: { 'user-agent': this.limits.userAgent, accept: 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8' } });
    }
  }
  try {
    const page = await new PublicHttp(http.limits).fetch({ url: url.href }, signal);
    if (targetURL(page.url).origin !== url.origin) throw blocked();
    return page;
  } finally { await dispatcher.destroy(); }
}

async function fetchWithFakeIpFallback(http, request, signal, check, { lookupImpl, fetchImpl, getImpl }) {
  try {
    return await http.fetch(request, signal);
  } catch (error) {
    if (error?.code !== 'WEB_BLOCKED_URL') throw error;
    check();
    const url = targetURL(request.url);
    const host = url.hostname;
    if (isIP(host) || host.startsWith('[')) throw error;
    const pinned = await withTimeout(4000, signal, async active => {
      const addresses = await lookupImpl(host, { all: true });
      active.throwIfAborted();
      check();
      if (!canResolveFakeIp(host, addresses)) throw error;
      const query = new URL('https://1.1.1.1/dns-query');
      query.search = new URLSearchParams({ name: host, type: 'A' });
      const res = await fetchImpl(query, { redirect: 'error', headers: { accept: 'application/dns-json' }, signal: active });
      return publicIpv4Answers(await boundedJson(res, active, 65_536));
    });
    return pinnedPage(http, url, pinned, signal, getImpl, check);
  }
}

async function boundedJson(response, signal, maxResponseBytes) {
  if (!response.ok || response.redirected || Number(response.headers.get('content-length')) > maxResponseBytes) {
    await response.body?.cancel();
    throw new Error('网页读取服务返回异常。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > maxResponseBytes) throw new Error('网页读取服务响应过大。');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}

async function serviceText(fetchImpl, { endpoint, token, mode }, payload, signal, limits = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetchImpl(endpoint, {
    method: 'POST', redirect: 'error', signal, headers, body: JSON.stringify(payload),
  });
  const { maxResponseBytes = 5_000_000, maxBodyChars = 100_000 } = limits;
  const data = await boundedJson(response, signal, maxResponseBytes);
  const loader = mode === 'loader';
  const text = loader ? data?.[0]?.page_content : data?.text;
  if (typeof text !== 'string' || !text.trim()) throw new Error('网页读取服务未返回正文。');
  const clipped = loader ? data[0].metadata?.truncated : data.truncated;
  return { text: text.slice(0, maxBodyChars), truncated: clipped === true || text.length > maxBodyChars };
}

export function registerLocalExtractor(web, { env = process.env, fetchImpl = fetch, configured, lookupImpl = lookup, getImpl } = {}) {
  const getHttp = () => web.fetchProviders.get('http');
  const extract = (page, signal, settings) => {
    if (!settings.endpoint) return;
    return withTimeout(5000, signal, active => serviceText(fetchImpl, settings,
      { url: page.url, html: page.body.content }, active, getHttp()?.limits));
  };
  const read = async (http, request, signal, settings, check) => {
    const remote = readsURL(settings.mode);
    if (!remote && (!settings.endpoint || localExtractor(settings.endpoint))) {
      return fetchWithFakeIpFallback(http, request, signal, check, { lookupImpl, fetchImpl, getImpl });
    }
    if (!settings.endpoint) throw new WebError('网页代抓服务地址无效。', 'WEB_PROVIDER_UNAVAILABLE');
    const url = targetURL(request.url);
    try {
      return await withTimeout(Math.min(http?.limits?.timeoutMs ?? 30_000, 30_000), signal, async active => {
        const rows = await publicAddresses(url, lookupImpl);
        active.throwIfAborted();
        check();
        if (!remote) return pinnedPage(http, url, rows, active, getImpl, check);
        const payload = settings.mode === 'loader' ? { urls: [url.href] } : { url: url.href };
        const result = await serviceText(fetchImpl, settings, payload, active, http?.limits);
        return { url: url.href, statusCode: 200, body: { kind: 'text', content: result.text }, truncated: result.truncated };
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof WebError) throw error;
      if (error?.name === 'TimeoutError') throw new WebError('网页读取服务超时。', 'WEB_FETCH_TIMEOUT');
      throw new WebError('网页读取服务失败，请检查地址、服务状态或凭据。', 'WEB_PROVIDER_ERROR');
    }
  };
  return web.registerFetchProvider(createLocalFetch(getHttp, extract, read, request => fetchSettings(env, configured?.(), request)));
}

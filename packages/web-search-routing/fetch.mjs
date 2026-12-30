import { lookup } from 'node:dns/promises';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDshPackagePath } from '@zhaoyue-soul/shared/hostdeps';

const httpProviderPath = resolveDshPackagePath('dsh-web-fetch-http');
if (!httpProviderPath) throw new Error('Unable to resolve @deepseek-ai/dsh-web-fetch-http (set DSH_APP_DIR or install @deepseek-ai/dsh)');
const { HttpFetchProvider } = await import(pathToFileURL(httpProviderPath));
const ipaddr = createRequire(httpProviderPath)('ipaddr.js');

function isLocalOrLanHost(host) {
  const h = String(host ?? '').toLowerCase();
  if (h === '127.0.0.1' || h === '[::1]' || h === 'localhost') return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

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

function extractorSettings(env) {
  // Only loopback or private LAN destinations may receive the local extractor
  // credential and page contents. An invalid override disables extraction.
  const home = env.DSH_HOME?.trim();
  const rawUrl = env.ZHAOYUE_WEB_EXTRACT_URL?.trim() || readConfiguredExtractUrl(home) || 'http://127.0.0.1:8039/extract';
  const endpoint = URL.parse(rawUrl);
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) ||
      !isLocalOrLanHost(endpoint.hostname) || endpoint.port === '0' ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return;
  if (!home) return;
  const key = resolve(home, 'web-fetch.key');
  try {
    if (!lstatSync(key).isFile()) return;
    const token = readFileSync(key, 'utf8').trim();
    if (token) return { token, endpoint: endpoint.href };
  } catch { /* The native HTTP provider works without a local extractor. */ }
}

export function createLocalFetch(getHttp, extract, fetchPage = (http, request, signal) => http.fetch(request, signal)) {
  return {
    id: 'fish-local-extract',
    available: () => getHttp()?.available() === true,
    async fetch(request, signal) {
      const page = await fetchPage(getHttp(), request, signal);
      if (page.body.kind !== 'html' || page.statusCode < 200 || page.statusCode >= 300) return page;
      try {
        const result = await extract(page, signal);
        signal?.throwIfAborted();
        if (typeof result?.text !== 'string' || !result.text.trim()) return page;
        return { ...page, body: { kind: 'text', content: result.text }, truncated: page.truncated || result.truncated === true };
      } catch {
        signal?.throwIfAborted();
        return page;
      }
    },
  };
}

export function canResolveFakeIp(host, addresses) {
  return host.includes('.') && !isIP(host) && !/\.(?:local|lan|internal|home\.arpa|test|invalid|localhost)\.?$/i.test(host)
    && addresses.length > 0 && addresses.every(({ address, family }) => family === 4 && /^198\.(18|19)\./.test(address));
}

export function publicIpv4Answers(answer) {
  const rows = Array.isArray(answer?.Answer) ? answer.Answer.filter((row) => row?.type === 1) : [];
  if (answer?.Status !== 0 || !rows.length || rows.some(({ data }) => isIP(data) !== 4 || ipaddr.parse(data).range() !== 'unicast')) {
    throw new Error('Public DNS did not return a valid public IPv4 address set');
  }
  return rows.map(({ data }) => ({ address: data, family: 4 }));
}

async function publicDns(host, signal) {
  const url = new URL('https://1.1.1.1/dns-query');
  url.search = new URLSearchParams({ name: host, type: 'A' });
  const timeout = AbortSignal.timeout(4000);
  const response = await fetch(url, { redirect: 'error', headers: { accept: 'application/dns-json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw new Error('Public DNS query failed');
  return publicIpv4Answers(await response.json());
}

async function fetchWithFakeIpFallback(http, request, signal) {
  try {
    return await http.fetch(request, signal);
  } catch (error) {
    if (error?.code !== 'WEB_BLOCKED_URL') throw error;
    const host = new URL(request.url).hostname;
    if (isIP(host) || host.startsWith('[')) throw error;
    const addresses = await lookup(host, { all: true });
    signal?.throwIfAborted();
    if (!canResolveFakeIp(host, addresses)) throw error;
    const pinned = await publicDns(host, signal);
    // Keep the original URL, TLS verification, same-origin redirects and byte caps.
    const publicHttp = new HttpFetchProvider(http.limits, (name) => {
      if (name !== host) throw error;
      return pinned;
    });
    return publicHttp.fetch(request, signal);
  }
}

export function registerLocalExtractor(web, { env = process.env, fetchImpl = fetch } = {}) {
  return web.registerFetchProvider(createLocalFetch(() => web.fetchProviders.get('http'), async (page, signal) => {
    const settings = extractorSettings(env);
    if (!settings) return null;
    const timeout = AbortSignal.timeout(5000);
    const res = await fetchImpl(settings.endpoint, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { authorization: `Bearer ${settings.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: page.url, html: page.body.content }),
    });
    if (!res.ok) return null;
    return res.json();
  }, fetchWithFakeIpFallback));
}

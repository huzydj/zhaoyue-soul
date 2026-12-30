/** Fetch untrusted attachment URLs without contacting local or reserved addresses. */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';

// Conservatively deny special-use IPv4 blocks. IPv6 is denied until it has an
// equally complete policy (including mapped, transition and scoped addresses).
export function publicIPv4(ip) {
 if (isIP(ip) !== 4) return false;
 const [a,b,c] = ip.split('.').map(Number);
 return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
  (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
  (a === 192 && b === 0 && (c === 0 || c === 2)) ||
  (a === 192 && b === 88 && c === 99) ||
  (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
  (a === 203 && b === 0 && c === 113));
}

function withAbort(promise, signal) {
 if (signal.aborted) return Promise.reject(signal.reason);
 return new Promise((resolve, reject) => {
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
 });
}

/**
 * Factory enables deterministic network tests; runtime uses only the defaults.
 *
 * 失败原因：返回值仍然是「字节 Buffer 或 null」，现有调用方不受影响；
 * 想要知道「为什么失败」的调用方可以传 `onFail({ reason, detail })`（可选，回调本身抛错也被吞掉）。
 * reason 取值：bad-options / bad-url / blocked-protocol / blocked-credentials / blocked-port /
 *   blocked-host / dns-failed / blocked-address / timeout / network-error / redirect /
 *   http-status / too-large / empty。
 * 注意 detail 里只放状态码、错误码这类不含凭据的信息，绝不放完整 URL。
 */
export function createSafeDownload({ lookup = dnsLookup, request = (url, opts, cb) => (url.protocol === 'https:' ? https : http).request(opts, cb) } = {}) {
 return async function safeDownload(input, { maxBytes, timeoutMs = 8000, maxRedirects = 3, onFail = null } = {}) {
  const fail = (reason, detail = '') => {
   if (typeof onFail === 'function') {
    try { onFail({ reason: String(reason), detail: String(detail ?? '') }); } catch { /* 报告失败不影响返回值 */ }
   }
   return null;
  };
  const errDetail = (error) => String(error?.code || error?.message || (error ?? ''));
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return fail('bad-options', 'maxBytes');
  const signal = AbortSignal.timeout(timeoutMs);
  try {
   let url;
   try { url = new URL(String(input)); } catch { return fail('bad-url'); }
   for (let n = 0; n <= maxRedirects; n++) {
    if (!['http:', 'https:'].includes(url.protocol)) return fail('blocked-protocol', url.protocol);
    if (url.username || url.password) return fail('blocked-credentials');
    if (!url.hostname) return fail('blocked-host');
    if (url.port && !['80','443'].includes(url.port)) return fail('blocked-port', url.port);
    const host = url.hostname;
    const literal = isIP(host.replace(/^\[|\]$/g, ''));
    let addresses;
    if (literal) addresses = [{ address: host.replace(/^\[|\]$/g, ''), family: literal }];
    else {
     try { addresses = await withAbort(lookup(host, { all: true, verbatim: true }), signal); }
     catch (error) { return signal.aborted ? fail('timeout', `${timeoutMs}ms`) : fail('dns-failed', errDetail(error)); }
    }
    // No fallback DNS resolution by the socket: every IPv4 answer must be allowed,
    // then connect to the chosen concrete address, with original TLS name/Host.
    const ipv4 = addresses.filter(x => x.family === 4);
    if (!ipv4.length || ipv4.some(x => !publicIPv4(x.address))) return fail('blocked-address');
    const opts = { protocol: url.protocol, hostname: ipv4[0].address, family: 4,
     port: url.port || (url.protocol === 'https:' ? 443 : 80), path: url.pathname + url.search,
     method: 'GET', headers: { host: url.host }, servername: host, signal, agent: false };
    let res;
    try {
     res = await new Promise((resolve, reject) => {
      const req = request(url, opts, resolve); req.once('error', reject); req.end();
     });
    } catch (error) { return signal.aborted ? fail('timeout', `${timeoutMs}ms`) : fail('network-error', errDetail(error)); }
    if ([301,302,303,307,308].includes(res.statusCode)) {
     const location = res.headers.location; res.destroy();
     if (!location) return fail('redirect', 'no-location');
     if (n === maxRedirects) return fail('redirect', 'too-many');
     url = new URL(location, url); continue;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) { const code = res.statusCode; res.destroy(); return fail('http-status', String(code)); }
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) { res.destroy(); return fail('too-large', `content-length=${declared}`); }
    const chunks = []; let size = 0;
    for await (const chunk of res) {
     size += chunk.length;
     if (size > maxBytes) { res.destroy(); return fail('too-large', 'streamed'); }
     chunks.push(chunk);
    }
    return size ? Buffer.concat(chunks, size) : fail('empty');
   }
  } catch (error) { return signal.aborted ? fail('timeout', `${timeoutMs}ms`) : fail('network-error', errDetail(error)); }
  return fail('redirect', 'exhausted');
 };
}
export const safeDownload = createSafeDownload();

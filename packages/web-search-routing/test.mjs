import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from './index.mjs';
import { canResolveFakeIp, createLocalFetch, publicIpv4Answers, registerLocalExtractor } from './fetch.mjs';

const calls = [];
const claims = [];
const remaining = { tavily: 1 };
let parallelWorks = true;
let hook;
let provider;
let more;
const rows = (name) => [{ url: `https://${name}.example/`, title: name }];
const tool = (name) => ({ async execute() {
  calls.push(name);
  return { structuredContent: { results: name === 'parallel' && !parallelWorks ? [] : rows(name) } };
} });
const gateway = { isOurSession: (id) => id === 'fish', soul: { reserveWebFallback(id) {
  claims.push(id);
  if (!remaining[id]) return false;
  remaining[id]--;
  return true;
} } };
apply({
  get: (name) => name === 'fishSoulGateway' ? gateway : undefined,
  effect: (fn) => fn(),
  on: (_event, handler) => { hook = handler; },
  web: {
    searchProviders: new Map([['deepseek-official', { available: () => true, async search() {
      calls.push('deepseek');
      return { sources: rows('deepseek') };
    } }]]),
    registerSearchProvider: (value) => { provider = value; },
    registerFetchProvider() {},
  },
  tools: {
    get: (name) => name.includes('parallel') ? tool('parallel') : tool('tavily'),
    register: (value) => { more = value; },
  },
  systemPrompt: { section() {} },
});
const search = (id) => hook({ name: 'web_search', agent: { id } }, () => provider.search({ query: 'fixture' }));
assert.deepEqual((await search('fish')).sources, rows('parallel'));
assert.deepEqual(claims, []);
parallelWorks = false;
const [fish, other] = await Promise.all([search('fish'), search('standalone')]);
assert.deepEqual(fish.sources, rows('tavily'));
assert.deepEqual(other.sources, rows('tavily'));
assert.deepEqual(claims, ['tavily']);
const limited = await more.execute({ query: 'fixture', after: 'parallel' }, { agent: { id: 'fish' } });
assert.match(limited, /本次可用后端未返回可引用的搜索结果。 Tavily 的今日搜索额度已用完/);
assert.deepEqual(claims, ['tavily', 'tavily']);
// An available legacy provider must be ignored even after Fish hits its quota.
assert.deepEqual((await search('standalone')).sources, rows('tavily'));
assert.deepEqual(claims, ['tavily', 'tavily']);
assert.equal(calls.filter((id) => id === 'deepseek').length, 0);
assert.equal(calls.filter((id) => id === 'tavily').length, 3);
parallelWorks = true;
assert.deepEqual((await search('fish')).sources, rows('parallel'));

const page = { statusCode: 200, url: 'https://example.org/', body: { kind: 'html', content: '<article>公开内容</article>' }, truncated: false };
const http = { available: () => true, fetch: async () => page };
const extractor = createLocalFetch(() => http, async (input) => {
  assert.equal(input, page);
  return { text: '公开内容', truncated: true };
});
assert.deepEqual(await extractor.fetch({ url: page.url }), { ...page, body: { kind: 'text', content: '公开内容' }, truncated: true });
const fallback = createLocalFetch(() => http, async () => { throw new Error('offline'); });
assert.equal(await fallback.fetch({ url: page.url }), page);
const dir = mkdtempSync(join(tmpdir(), 'zhaoyue-web-extract-'));
try {
  const sends = [];
  const web = { fetchProviders: new Map([['http', http]]), registerFetchProvider: value => value };
  const fetchImpl = async (url, options) => {
    sends.push([url, options.headers.authorization, options.redirect, JSON.parse(options.body)]);
    return Response.json({ text: 'extracted' });
  };
  const run = (home, endpoint) => registerLocalExtractor(web, {
    env: { DSH_HOME: home, ZHAOYUE_WEB_EXTRACT_URL: endpoint }, fetchImpl,
  }).fetch({ url: page.url });
  assert.equal(await run(dir), page);
  const key = join(dir, 'web-fetch.key');
  writeFileSync(key, 'test-instance\n', { mode: 0o600 });
  assert.equal(await run(undefined), page);
  assert.equal(await run('    '), page);
  assert.equal((await run(dir)).body.content, 'extracted');
  assert.deepEqual(sends[0], ['http://127.0.0.1:8039/extract', 'Bearer test-instance', 'error',
    { url: page.url, html: page.body.content }]);
  const alternate = 'http://[::1]:8090/local';
  assert.equal((await run(dir, alternate)).body.content, 'extracted');
  assert.equal(sends[1][0], alternate);
  for (const endpoint of ['https://example.org/extract', 'http://127.0.0.1.evil.example/extract',
    'http://127.0.0.1@other.example/', 'http://token@127.0.0.1/', 'file:///tmp/example',
    'http://127.0.0.1:8090/extract?token=example', 'not a url']) assert.equal(await run(dir, endpoint), page);
  const otherHome = mkdtempSync(join(dir, 'second-'));
  assert.equal(await run(otherHome), page);
  symlinkSync(key, join(otherHome, 'web-fetch.key'));
  assert.equal(await run(otherHome), page);
  assert.equal(sends.length, 2);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
const nativeRejection = new Error('native URL rejected');
http.fetch = async () => { throw nativeRejection; };
await assert.rejects(extractor.fetch({ url: page.url }), (error) => error === nativeRejection);
const fake = { address: '198.18.0.1', family: 4 };
assert.equal(canResolveFakeIp('example.org', [fake]), true);
assert.equal(canResolveFakeIp('home.lan', [fake]), false);
assert.equal(canResolveFakeIp('198.18.0.1', [fake]), false);
assert.equal(canResolveFakeIp('example.org', [fake, { address: '192.168.1.1', family: 4 }]), false);
assert.deepEqual(publicIpv4Answers({ Status: 0, Answer: [{ type: 1, data: '1.1.1.1' }] }), [{ address: '1.1.1.1', family: 4 }]);
assert.throws(() => publicIpv4Answers({ Status: 0, Answer: [{ type: 1, data: '127.0.0.1' }] }));
console.log('Verified Tavily quota, standalone isolation, and local extraction with native URL policy.');

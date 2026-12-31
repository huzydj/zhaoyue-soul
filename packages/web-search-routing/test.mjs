import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';
import * as routing from './index.mjs';
import { createChain, mcpBackend, mcpBackends } from '@zhaoyue-soul/shared/search-chain';
import { SEARCH_ROUTE_ID as PROVIDER_ID } from '@zhaoyue-soul/shared/web-search';
import { canResolveFakeIp, createLocalFetch, publicIpv4Answers, registerLocalExtractor } from './fetch.mjs';

const [{ Context }, { SystemPrompt }, { ToolRuntime }, { ToolStep }, { createScope }, native, web,
  { WebRuntime }, { createMcpToolDefinition }] = await Promise.all(['cordis', 'dsh-system-prompt', 'dsh-tools',
    'dsh-tools/pipeline', 'dsh-scope', 'dsh-tool-registry-native', 'dsh-tool-web', 'dsh-web',
    'dsh-mcp-client'].map(name => importDshPackage(name)));

const rows = name => [{ url: `https://${name}.example/`, title: name }];
const response = results => ({ content: [], structuredContent: { results } });

// Real Cordis, WebRuntime, tools middleware and MCP definitions. Only the
// upstream calls and the gateway's atomic quota counter are simulated.
async function fixture(t, config = {}) {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  root.provide('sessionProjections', { register: () => ({ stateOf: () => ({ sections: [] }) }) });
  await root.plugin(SystemPrompt, {});
  await root.plugin(ToolRuntime, {});
  await root.plugin(native, {});
  await root.plugin(WebRuntime, { searchProvider: PROVIDER_ID, fetchProvider: 'fish-local-extract' });
  const agent = id => {
    const value = { id, model: { current: () => ({ provider: 'synthetic' }) },
      session: { requestContext: () => ({ provider: 'synthetic' }) } };
    value.ctx = createScope(root, value).ctx;
    return value;
  };
  const managed = agent('managed'), standalone = agent('standalone');
  const settings = {
    primary: 'parallel', secondary: 'tavily', engines: {
      parallel: { label: 'Parallel', seconds: 14, limit: null },
      tavily: { label: 'Tavily', seconds: 12, limit: 20 },
    },
  };
  Object.assign(settings.engines.parallel, config);
  const used = { parallel: 0, tavily: 0 };
  const calls = [], claims = [], answers = {}, unplug = {}, states = {};
  root.provide('agents', { list: () => [managed, standalone] });
  root.provide('mcpManager', { list: () => Object.entries(states).map(([name, state]) => ({ name, status: { state } })) });
  const route = createChain(mcpBackends(root));
  const searchWeb = (request, signal) => route(request, signal, {
    routing: () => settings,
    reserve(id) {
      claims.push(id);
      if (used[id] >= (settings.engines[id].limit ?? Infinity)) return false;
      used[id]++;
      return true;
    },
  });
  const pageSettings = { mode: 'http' };
  root.provide('fishSoulGateway', { isOurSession: id => id === managed.id, soul: { searchWeb, webFetch: () => pageSettings } });
  root.web.registerFetchProvider({ id: 'http', available: () => true, fetch: ({ url }) => ({
    url, statusCode: 200, body: { kind: 'html', content: '<p>fixture-original</p>' }, truncated: false
  }) });
  root.web.registerSearchProvider({ id: 'deepseek-official', available: () => true,
    search() { calls.push('deepseek'); return { sources: rows('deepseek') }; } });
  for (const [id, rawName] of [['parallel', 'web_search'], ['tavily', 'tavily_search']]) {
    unplug[id] = root.tools.register(createMcpToolDefinition(root, {
      name: `mcp__${id}__${rawName}`, rawName, description: 'fixture', inputSchema: { type: 'object' },
      async call(args, { signal }) {
        calls.push(id);
        return answers[id] ? answers[id](args, signal) : response(rows(id));
      },
    }));
  }
  const plugin = root.plugin(routing);
  await plugin;
  await root.plugin(web, { fetch: true });
  for (const agent of [managed, standalone]) await root.serial('agent/created', { agent });
  const execute = async (agent, name, args) => {
    const batch = await root.tools.execute({ agent, toolStep: ToolStep.capture(root.tools, agent),
      signal: AbortSignal.timeout(5000), calls: [{ type: 'tool-call', id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }] });
    const { result } = batch.results[0];
    assert.notEqual(result.isError, true, result.content[0].text);
    return result.content[0].text;
  };
  const search = (agent = managed, queries = ['fixture']) => execute(agent, 'web_search', { queries });
  return { root, plugin, managed, standalone, calls, claims, used, states, settings, answers, unplug, search, searchWeb,
    pageSettings, readPage: () => execute(managed, 'web_fetch', { url: 'https://example.org/page' }) };
}

test('原生网页工具按当前会话选提取地址，切回直读不再提交 HTML，搜索用量不变', async t => {
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    posts.push([url, JSON.parse(options.body)]);
    return Response.json({ text: 'fixture-extracted' });
  });
  const f = await fixture(t);
  f.settings.primary = '';
  Object.assign(f.pageSettings, { mode: 'extract', url: 'http://127.0.0.1:8039/extract' });
  assert.match(await f.readPage(), /fixture-extracted/);
  f.pageSettings.url = 'http://localhost:8050/read';
  assert.match(await f.readPage(), /fixture-extracted/);
  f.pageSettings.mode = 'http';
  assert.match(await f.readPage(), /fixture-original/);
  assert.deepEqual(posts.map(([target]) => target), ['http://127.0.0.1:8039/extract', 'http://localhost:8050/read']);
  assert.deepEqual(posts[0][1], { url: 'https://example.org/page', html: '<p>fixture-original</p>' });
  assert.deepEqual(f.claims, []);
});

test('默认路由先查 Parallel，面板主备互换立即生效，非受管会话继续使用默认顺序和独立额度', async t => {
  const f = await fixture(t);
  assert.equal(f.root.web.selectSearchProvider().id, PROVIDER_ID);
  assert.match(await f.search(), /Parallel（parallel）/);
  assert.deepEqual(f.claims, ['parallel']);
  Object.assign(f.settings, { primary: 'tavily', secondary: 'parallel' });
  const [ours, other] = await Promise.all([f.search(), f.search(f.standalone)]);
  assert.match(ours, /Tavily（tavily）/);
  assert.match(other, /Parallel（parallel）/);
  assert.deepEqual(f.used, { parallel: 1, tavily: 1 });
  f.answers.tavily = () => response([]);
  assert.match(await f.search(), /Parallel（parallel）/);
  assert.deepEqual(f.claims, ['parallel', 'tavily', 'tavily', 'parallel']);
  f.settings.secondary = '';
  assert.match(await f.search(), /未返回可引用/);
  assert.equal(f.calls.length, 6);
  assert.equal(f.calls.includes('deepseek'), false);
});

test('禁用、用尽与并发多词按实际尝试分别计次，不调用其他宿主搜索服务', async t => {
  const f = await fixture(t, { limit: 1 });
  f.settings.engines.tavily.limit = 1;
  const result = await f.search(f.managed, ['one', 'one', 'two', 'three']);
  assert.match(result, /parallel\.example/);
  assert.match(result, /tavily\.example/);
  assert.match(result, /额度已用完/);
  assert.deepEqual(f.calls, ['parallel', 'tavily']);
  assert.deepEqual(f.used, { parallel: 1, tavily: 1 });
  f.settings.engines.parallel.limit = 0;
  f.settings.engines.tavily.limit = null;
  assert.match(await f.search(), /Tavily/);
  f.settings.secondary = '';
  assert.doesNotMatch(await f.search(), /example/);
  Object.assign(f.settings, { primary: 'tavily', secondary: 'parallel' });
  assert.match(await f.search(), /Tavily/);
  assert.deepEqual(f.calls, ['parallel', 'tavily', 'tavily', 'tavily']);
});

test('未安装与管理器记录的断线不扣次数，真正调用后失败照常计次', async t => {
  const f = await fixture(t);
  const service = { available: id => !!mcpBackend(f.root, id) };
  assert.equal(f.root.tools.getRegistration('web_search_more', f.managed), undefined);
  assert.equal(service.available('parallel'), true);
  f.states.parallel = 'reconnecting';
  assert.equal(service.available('parallel'), false);
  assert.match(await f.search(), /Tavily/);
  assert.deepEqual(f.claims, ['tavily']);
  f.states.parallel = 'connected';
  f.answers.parallel = () => { throw new Error('upstream failed'); };
  assert.match(await f.search(), /Tavily/);
  f.unplug.tavily();
  assert.equal(service.available('tavily'), false);
  assert.match(await f.search(), /未返回可引用/);
  assert.deepEqual(f.claims, ['tavily', 'parallel', 'tavily', 'parallel']);
  assert.deepEqual(f.claims, f.calls);
  await f.plugin.dispose();
  assert.equal(f.root.web.searchProviders.has(PROVIDER_ID), false);
});

test('空首选和单引擎不触发隐式搜索或额外的补查工具', async t => {
  const f = await fixture(t);
  assert.equal(f.root.tools.get('web_search_more', f.managed), undefined);
  f.settings.primary = '';
  await assert.rejects(f.searchWeb({ query: 'fixture' }), /关闭/);
  assert.deepEqual(f.calls, []);
  f.settings.primary = 'parallel';
  f.settings.secondary = '';
  f.answers.parallel = () => response([]);
  assert.match(await f.search(), /未返回可引用/);
  assert.deepEqual(f.calls, ['parallel']);
});

test('引导只提本步可见的工具，主备互换不会改变固定引导，额度耗尽不改变声明', async t => {
  const f = await fixture(t, { limit: 1 });
  const capture = () => ToolStep.capture(f.root.tools, f.managed).declarations;
  const prompt = async declarations => {
    const scope = f.managed;
    const result = await f.root.systemPrompt.assemble({ scope, toolStep: { agent: scope, declarations } });
    return result.sections.find(section => section.name === 'web-search-routing: use available evidence').text;
  };
  const tools = capture();
  const initial = await prompt(tools);
  assert.match(initial, /^遇到时效事实、难题/);
  assert.doesNotMatch(initial, /web_search_more/);
  assert.ok(!tools.some(t => t.name === 'web_search_more'));
  assert.doesNotMatch(initial, /parallel|tavily/i);
  assert.equal(await prompt([]), '');
  assert.doesNotMatch(await prompt(tools.filter(tool => tool.name !== 'web_search_more')), /web_search_more/);
  await f.search();
  Object.assign(f.settings, { primary: 'tavily', secondary: 'parallel' });
  assert.deepEqual(capture(), tools);
  assert.equal(await prompt(tools), initial);
  f.settings.secondary = '';
  assert.doesNotMatch(await prompt(tools), /web_search_more/);
});

test('首选等待期间关闭回退时不再转发查询，保留仅有链接的可用结果', async t => {
  const f = await fixture(t);
  f.answers.parallel = () => {
    f.settings.secondary = '';
    return response([{ url: 'https://fixture.example/' }]);
  };
  assert.match(await f.search(), /fixture\.example/);
  assert.deepEqual(f.calls, ['parallel']);
});

test('超时后即使调用未自行结束也能回退，外部取消不误触备用', { timeout: 4500 }, async t => {
  const f = await fixture(t);
  Object.assign(f.settings, { primary: 'tavily', secondary: 'parallel' });
  f.settings.engines.tavily.seconds = 1;
  let active;
  f.answers.tavily = (_args, signal) => { active = signal; return new Promise(() => {}); };
  assert.match(await f.search(), /Parallel/);
  assert.equal(active.aborted, true);
  const controller = new AbortController();
  const run = () => f.searchWeb({ query: 'extra' }, controller.signal);
  const pending = run();
  controller.abort(new Error('caller stopped'));
  await assert.rejects(pending, error => error === controller.signal.reason);
  await assert.rejects(run(), error => error === controller.signal.reason);
  assert.deepEqual(f.claims, ['tavily', 'parallel', 'tavily']);
  assert.deepEqual(f.calls, f.claims);
});

test('两家限流分别冷却一分钟，外部取消和晚到错误不能触发下一家', async () => {
  let now = 1, limited = true;
  const calls = [];
  const query = { query: 'fixture' };
  const backend = id => async () => {
    calls.push(id);
    if (limited) throw new Error('429 Too Many Requests');
    return { sources: rows(id) };
  };
  const search = createChain({ parallel: backend('parallel'), tavily: backend('tavily') }, { clock: () => now });
  await search(query);
  now += 59_999;
  limited = false;
  assert.deepEqual((await search(query)).sources, []);
  assert.deepEqual(calls, ['parallel', 'tavily']);
  now++;
  assert.deepEqual((await search(query)).sources, rows('parallel'));
  const controller = new AbortController();
  const late = Promise.withResolvers();
  const cancelled = createChain({ parallel: () => late.promise, tavily: backend('unexpected') })(query, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, error => error === controller.signal.reason);
  late.reject(new Error('late failure'));
  assert.deepEqual(calls, ['parallel', 'tavily', 'parallel']);
});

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
  let address = 'http://127.0.0.1:8012/content';
  const configured = () => address;
  const viaPanel = registerLocalExtractor(web, { env: { DSH_HOME: dir }, configured, fetchImpl });
  await viaPanel.fetch({ url: page.url });
  assert.equal(sends.at(-1)[0], address);
  address = 'http://127.0.0.1:8013/page';
  await viaPanel.fetch({ url: page.url });
  assert.equal(sends.at(-1)[0], address);
  await registerLocalExtractor(web, { env: { DSH_HOME: dir, ZHAOYUE_WEB_EXTRACT_URL: alternate },
    configured, fetchImpl }).fetch({ url: page.url });
  assert.equal(sends.at(-1)[0], alternate);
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
console.log('Verified local extraction with native URL policy.');

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';
import { registerLocalExtractor } from './fetch.mjs';

const { HttpFetchProvider } = await importDshPackage('dsh-web-fetch-http');
const local = 'http://127.0.0.1:8039/extract';
const lan = 'http://192.168.1.5:8080/page';
const cloud = 'https://reader.example/page';
const url = 'https://article.example/post?id=1';
const answer = [{ family: 4, address: '1.1.1.1' }];
const page = { url, statusCode: 200, body: { kind: 'html', content: '<p>网页</p>' }, truncated: false };
const extracted = () => Response.json({ text: '正文' });
const httpLimits = { maxResponseBytes: 2048, maxBodyChars: 100, timeoutMs: 2000, maxRedirects: 1, userAgent: 'fixture' };

function keyHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'fetch-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'web-fetch.key'), 'local-only\n', { mode: 0o600 });
  return home;
}

function fixture(policy, { env = {}, read = () => page, post = extracted, dns = () => answer,
  limits, http, getImpl } = {}) {
  const gets = [], posts = [], queries = [];
  const provider = http ?? { limits, available: () => true, fetch(request, signal) {
    gets.push(request.url);
    return read(request, signal);
  } };
  const web = { fetchProviders: new Map([['http', provider]]), registerFetchProvider: value => value };
  const reader = registerLocalExtractor(web, {
    env, configured: () => policy, getImpl,
    lookupImpl(host, options) {
      queries.push([host, options]);
      return dns(host);
    },
    fetchImpl(endpoint, options) {
      posts.push([endpoint, options.method, options.redirect, options.headers.authorization, JSON.parse(options.body)]);
      return post(options);
    },
  });
  return { gets, posts, queries, web, reader, run: (target = url, signal) => reader.fetch({ url: target }, signal) };
}

test('关闭时不读取，直连时忽略提取器地址与本地密钥', async t => {
  const env = { DSH_HOME: keyHome(t), ZHAOYUE_WEB_EXTRACT_URL: local };
  const policy = { mode: 'off', url: cloud };
  const f = fixture(policy, { env });
  await assert.rejects(f.run(), /关闭/);
  assert.deepEqual(f.gets, []);
  policy.mode = 'http';
  assert.equal(await f.run(), page);
  assert.deepEqual(f.gets, [url]);
  assert.deepEqual(f.posts, []);
});

test('旧配置仅在私网地址且有本机密钥时提取，字符串保留环境优先级', async t => {
  const env = { DSH_HOME: keyHome(t), ZHAOYUE_WEB_EXTRACT_URL: local };
  for (const legacy of [undefined, lan]) {
    const f = fixture(legacy, { env });
    assert.equal((await f.run()).body.content, '正文');
    assert.deepEqual(f.posts, [[local, 'POST', 'error', 'Bearer local-only', { url, html: page.body.content }]]);
  }
  assert.equal(await fixture({ mode: 'extract', legacy: true, url: local }).run(), page);
  assert.equal(await fixture({ mode: 'extract', legacy: true, url: cloud }, { env }).run(), page);
  assert.equal(await fixture(cloud, { env: { DSH_HOME: env.DSH_HOME } }).run(), page);
});

test('显式正文提取可免密钥，本机密钥只自动交给本机或原有私网服务', async t => {
  const env = { DSH_HOME: keyHome(t), ZHAOYUE_WEB_EXTRACT_URL: local };
  const policy = { mode: 'extract', url: lan };
  const f = fixture(policy, { env });
  await f.run();
  assert.deepEqual(f.posts[0], [lan, 'POST', 'error', undefined, { url, html: page.body.content }]);
  policy.legacy = true;
  await f.run();
  assert.equal(f.posts[1][3], 'Bearer local-only');
  policy.legacy = false;
  policy.url = local;
  await f.run();
  assert.equal(f.posts[2][3], 'Bearer local-only');
  policy.apiKey = 'dedicated';
  policy.keyURL = local;
  await f.run();
  assert.equal(f.posts[3][3], 'Bearer dedicated');
  assert.equal((await fixture({ mode: 'extract', url: local }).run()).body.content, '正文');
});

test('代抓只转发已检查的公开网址，服务无需直连 provider 或本地凭据', async t => {
  const env = { DSH_HOME: keyHome(t), ZHAOYUE_WEB_EXTRACT_URL: local };
  const policy = { mode: 'remote', url: cloud, apiKey: 'dedicated', keyURL: cloud };
  const f = fixture(policy, { env, post: () => Response.json({ text: '仅网页', truncated: true, url: local }) });
  f.web.fetchProviders.clear();
  assert.equal(f.reader.available(), true);
  assert.deepEqual(await f.run(), { url, statusCode: 200, body: { kind: 'text', content: '仅网页' }, truncated: true });
  assert.deepEqual(f.queries, [['article.example', { all: true }]]);
  assert.deepEqual(f.posts[0], [cloud, 'POST', 'error', 'Bearer dedicated', { url }]);
  for (const address of [local, lan, 'https://reader.example/other']) {
    policy.url = address;
    await f.run();
    assert.deepEqual(f.posts.at(-1), [address, 'POST', 'error', undefined, { url }]);
  }
  assert.deepEqual(f.gets, []);
});

test('Open WebUI 代读只传单个网址列表，默认本机服务沿用密钥，换地址不复用', async t => {
  const endpoint = new URL('/', local).href;
  const config = { mode: 'loader', url: endpoint };
  const f = fixture(config, { env: { DSH_HOME: keyHome(t) },
    post: () => Response.json([{ page_content: '提取完成', metadata: { truncated: true } }]) });
  assert.deepEqual(await f.run(), { url, statusCode: 200, body: { kind: 'text', content: '提取完成' }, truncated: true });
  assert.deepEqual(f.posts[0], [endpoint, 'POST', 'error', 'Bearer local-only', { urls: [url] }]);
  config.url = cloud;
  await f.run();
  assert.deepEqual(f.posts[1], [cloud, 'POST', 'error', undefined, { urls: [url] }]);
  assert.deepEqual(f.gets, []);
});

test('代抓拒绝凭据、超长、非 HTTP、内网或混合 DNS 地址，拒绝非法服务地址', async () => {
  const policy = { mode: 'remote', url: cloud };
  const f = fixture(policy, { dns: () => [...answer, { address: '::1', family: 6 }] });
  for (const target of [local, lan, 'http://[::ffff:127.0.0.1]/', 'http://[::1]/', 'file:///tmp/a',
    'http://user:password@article.example/', 'http://host.local/', 'https://localhost/', 'https://localhost./',
    url + 'a'.repeat(2048), url]) {
    await assert.rejects(f.run(target));
  }
  assert.equal(f.queries.length, 1);
  const failed = fixture(policy, { dns: () => { throw new Error('do-not-echo'); } });
  await assert.rejects(failed.run(), e => e.code === 'WEB_FETCH_DNS_FAILED' && /未向网页服务转发/.test(e.message) &&
    !e.message.includes('do-not-echo'));
  assert.deepEqual(failed.posts, []);
  for (policy.url of ['', 'http://public.example/page', 'https://user@reader.example/', local + '?key=a', cloud + '#a']) {
    await assert.rejects(f.run('https://1.1.1.1/'));
  }
  assert.deepEqual([f.gets, f.posts], [[], []]);
});

test('撤销、换地址、换凭据时，已读取的 HTML 和正在解析的网址都不会补发', async () => {
  for (const next of [{ mode: 'off' }, { mode: 'http' }, { url: lan }, { apiKey: '' }, { keyURL: lan }]) {
    const policy = { mode: 'extract', url: local, apiKey: 'previous', keyURL: local };
    const f = fixture(policy, { read() { Object.assign(policy, next); return page; } });
    await assert.rejects(f.run(), /变更|关闭/);
    assert.deepEqual(f.posts, []);
  }
  const policy = { mode: 'remote', url: cloud };
  const f = fixture(policy, { dns() { policy.url = local; return answer; } });
  await assert.rejects(f.run(), /变更/);
  assert.deepEqual(f.posts, []);
});

test('异常、重定向、空正文和过大响应不触发代抓直连，正文提取仍能降级', async () => {
  const limits = { maxResponseBytes: 40, maxBodyChars: 3 };
  for (const post of [
    () => { throw new Error('do-not-echo'); },
    () => Response.redirect('https://elsewhere.example/'),
    () => new Response('do-not-echo', { status: 502 }),
    () => new Response('do-not-echo'),
    () => Response.json({ text: '  ' }),
    () => new Response('{}', { headers: { 'content-length': '1024' } }),
    () => Response.json({ text: '大'.repeat(20) }),
  ]) {
    const remote = fixture({ mode: 'remote', url: cloud }, { limits, post });
    await assert.rejects(remote.run(), e => /代抓|读取服务/.test(e.message) && !e.message.includes('do-not-echo'));
    assert.deepEqual(remote.gets, []);
    assert.equal(remote.posts.length, 1);
    const extract = fixture({ mode: 'extract', url: local }, { limits, post });
    assert.equal(await extract.run(), page);
    assert.equal(extract.posts.length, 1);
  }
  const f = fixture({ mode: 'remote', url: cloud }, { limits, post: () => Response.json({ text: 'abcde' }) });
  assert.deepEqual(await f.run(), { url, statusCode: 200, body: { kind: 'text', content: 'abc' }, truncated: true });
});

test('等待 DNS、网络和正文期间取消均保留调用方的原因，代抓超时不直连', { timeout: 2000 }, async () => {
  for (const stage of ['dns', 'remote', 'extract', 'http']) {
    const control = new AbortController();
    const stopped = () => { control.abort(new Error('cancelled')); return new Promise(() => {}); };
    const policy = { mode: stage === 'dns' ? 'remote' : stage, url: local };
    const f = fixture(policy, { dns: stage === 'dns' ? stopped : undefined, post: stopped,
      read() { if (stage === 'http') control.abort(new Error('cancelled')); return page; } });
    await assert.rejects(f.run(url, control.signal), e => e === control.signal.reason);
    await assert.rejects(f.run(url, control.signal), e => e === control.signal.reason);
    assert.equal(f.posts.length, ['dns', 'http'].includes(stage) ? 0 : 1);
  }
  const f = fixture({ mode: 'remote', url: cloud }, { limits: { timeoutMs: 15 }, post: () => new Promise(() => {}) });
  await assert.rejects(f.run(), /超时/);
  assert.deepEqual(f.gets, []);
});

test('云端提取用 DSH 的同源跳转和正文限制，检查目标后才转发最终页面', async t => {
  const http = new HttpFetchProvider(httpLimits);
  http.fetch = () => { throw new Error('unexpected direct read'); };
  const policy = { mode: 'extract', url: cloud, apiKey: 'cloud-key', keyURL: cloud };
  const final = 'https://article.example/final';
  const reads = [];
  const f = fixture(policy, { http, env: { DSH_HOME: keyHome(t) }, getImpl(target, options) {
    reads.push([String(target), options.redirect, Boolean(options.dispatcher)]);
    return String(target) === url ? Response.redirect(final) :
      new Response(page.body.content, { headers: { 'content-type': 'text/html' } });
  } });
  assert.equal((await f.run()).body.content, '正文');
  assert.deepEqual(reads, [[url, 'manual', true], [final, 'manual', true]]);
  assert.deepEqual(f.posts, [[cloud, 'POST', 'error', 'Bearer cloud-key', { url: final, html: page.body.content }]]);
  policy.url = 'https://reader.example/new';
  await f.run();
  assert.equal(f.posts[1][3], undefined);
  const clipped = fixture(policy, { http, getImpl: () => new Response('x'.repeat(150),
    { headers: { 'content-type': 'text/html' } }) });
  assert.equal((await clipped.run()).truncated, true);
  assert.equal(clipped.posts[0][4].html.length, 100);
  const cross = fixture(policy, { http, getImpl: () => Response.redirect(local) });
  await assert.rejects(cross.run(), e => e.code === 'WEB_REDIRECT_BLOCKED');
  assert.deepEqual(cross.posts, []);
  const blocked = fixture(policy, { http, dns: () => [{ family: 4, address: '10.0.0.1' }],
    getImpl: () => { throw new Error('unexpected direct read'); } });
  await assert.rejects(blocked.run(), e => e.code === 'WEB_BLOCKED_URL');
  assert.deepEqual(blocked.posts, []);
});

test('代理环境保留 DSH 读取，不发送云端正文，提示不含服务地址和凭据', async t => {
  const { installProxyFromEnvironment } = await importDshPackage('dsh-http-proxy');
  const dispose = await installProxyFromEnvironment(new Map([['https_proxy', { value: 'http://proxy.example/' }]]), () => {});
  t.after(dispose);
  const warn = t.mock.method(console, 'warn', () => {});
  const f = fixture({ mode: 'extract', url: cloud, apiKey: 'do-not-echo', keyURL: cloud });
  assert.equal(await f.run(), page);
  assert.deepEqual(f.gets, [url]);
  assert.deepEqual([f.posts, f.queries], [[], []]);
  const note = warn.mock.calls[0].arguments.join(' ');
  assert.match(note, /跳过云端/);
  assert.doesNotMatch(note, /example|do-not-echo/);
});

test('仅旧直连的纯 Fake-IP 拒绝会复查公开 DNS，实际读取保持原域名和同源跳转保护', async () => {
  const fake = [{ family: 4, address: '198.18.0.1' }];
  const error = Object.assign(new Error('native rejection'), { code: 'WEB_BLOCKED_URL' });
  const http = { available: () => true, fetch() { throw error; }, limits: httpLimits };
  const web = { fetchProviders: new Map([['http', http]]), registerFetchProvider: value => value };
  const calls = [];
  const reader = registerLocalExtractor(web, {
    env: {}, configured: () => ({ mode: 'http' }), lookupImpl: () => fake,
    fetchImpl(query, options) {
      calls.push([query.hostname, query.searchParams.get('name'), options.redirect, options.headers.authorization]);
      return Response.json({ Status: 0, Answer: [{ type: 1, data: '1.1.1.1' }] });
    },
    getImpl(target, options) {
      calls.push([target.href, options.redirect, Boolean(options.dispatcher)]);
      return new Response('ok', { headers: { 'content-type': 'text/plain' } });
    },
  });
  assert.equal((await reader.fetch({ url })).body.content, 'ok');
  assert.deepEqual(calls, [['1.1.1.1', 'article.example', 'error', undefined], [url, 'manual', true]]);
  fake.push({ family: 4, address: '10.0.0.1' });
  await assert.rejects(reader.fetch({ url }), e => e === error);
  assert.equal(calls.length, 2);
  for (const mode of ['extract', 'remote']) {
    const f = fixture({ mode, url: cloud }, { dns: () => fake.slice(0, 1) });
    await assert.rejects(f.run(), e => e.code === 'WEB_BLOCKED_URL');
    assert.deepEqual([f.posts, f.gets], [[], []]);
  }
});

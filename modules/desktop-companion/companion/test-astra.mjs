import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Socket } from 'node:net';
import { companionRouting } from './routing.mjs';
import { Companion } from './service.mjs';
import {
  companionAstra, companionImage, consumeSiwcStep, importDshPackage, registerSiwc,
} from '@zhaoyue-soul/core/sdk';

function captureMetrics(t) {
  const lines = [];
  t.mock.method(console, 'info', line => lines.push(line));
  return () => lines.map(line => {
    assert.ok(line.startsWith('[fish-companion-metric] '));
    assert.doesNotMatch(line, /STAGING_PRIVATE|sha256:|base64|desktop-companion:/);
    const row = JSON.parse(line.slice('[fish-companion-metric] '.length));
    assert.equal(row.v, 1);
    assert.ok(Number.isSafeInteger(row.ms) && row.ms >= 0);
    return row;
  });
}

test('anonymous step counts SIWC input components once, ignores commentary and handles missing and aborted usage', async t => {
  const metrics = captureMetrics(t);
  const { service } = fixture(t);
  const controller = new AbortController();
  let mode = 'complete';
  service.adapter.stream = async function* (options) {
    assert.ok(consumeSiwcStep(service, options));
    yield { type: 'text-delta', index: 0, text: 'STAGING_PRIVATE' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'STAGING_PRIVATE' } };
    if (mode !== 'missing') {
      yield { type: 'usage', usage: { inputTokens: 20, cacheReadTokens: 55, cacheWriteTokens: 25, totalTokens: 110 } };
    }
    if (mode === 'failed') throw Error('STAGING_PRIVATE');
    if (mode === 'aborted') controller.abort();
    if (mode === 'complete') {
      yield { type: 'block-end', index: 1, block: { type: 'text', text: 'ok' } };
    }
    yield { type: 'finish', reason: { kind: 'stop' },
      replayState: { blocks: [{ item: { phase: 'commentary' } }] } };
  };
  assert.equal(await ask({ text: 'STAGING_PRIVATE' }), 'ok');
  mode = 'missing';
  await assert.rejects(ask());
  mode = 'failed';
  await assert.rejects(ask());
  mode = 'aborted';
  await assert.rejects(ask({ signal: controller.signal }));
  const rows = metrics();
  assert.deepEqual(rows.map(r=>[r.event,r.kind,r.step,r.status,r.input,r.read,r.write]), [
    ['step','CHAT',1,'ok',100,55,25],
    ['step','CHAT',1,'failed',null,null,null],
    ['step','CHAT',1,'failed',100,55,25],
    ['step','CHAT',1,'aborted',100,55,25],
  ]);
  assert.ok(Number.isSafeInteger(rows[0].firstTextMs));
  assert.equal(rows[1].firstTextMs, null);
});

test('per-request accounting distinguishes admission skips, silent observations, chat cancellation, and persisted summaries', async t => {
  const metrics = captureMetrics(t);
  const { service, requests } = fixture(t);
  const companion = new Companion({
    context: () => ({ seed: 'STAGING_PRIVATE' }),
    persist: () => {},
    infer: companionAstra,
  });
  t.after(() => companion.close());
  const { id } = await companion.start({ minutes: 15, deliveryVersion: 2 });
  companion.heartbeat(id, { sharedFg: false });
  assert.equal((await companion.observe(id, jpeg)).state, 'paused');
  assert.equal(requests.length, 0);
  companion.heartbeat(id, { sharedFg: true });
  const stream = service.adapter.stream;
  service.adapter.stream = async function* (options) {
    assert.ok(consumeSiwcStep(service, options));
    yield {type:'block-end', index:0, block:{type:'text',text:'{"activity":"game"}'}};
    yield {type:'usage', usage:{inputTokens:10}};
    yield {type:'finish', reason:{kind:'stop'}};
  };
  await companion.observe(id, jpeg);
  service.adapter.stream = stream;
  const client = new AbortController();
  service.beforeFinish = () => client.abort();
  await assert.rejects(companion.chat(id, 'STAGING_PRIVATE', jpeg, {signal:client.signal}));
  service.beforeFinish = undefined;
  await companion.chat(id, 'STAGING_PRIVATE', jpeg, {detail:true});
  service.adapter.stream = async function* (options) {
    assert.ok(consumeSiwcStep(service, options));
    yield {type:'block-end', index:0, block:{type:'text',text:'一同看了比赛。'}};
    yield {type:'finish', reason:{kind:'stop'}};
  };
  await companion.stop(id, true);
  const next = await companion.start({ minutes:15 });
  await companion.stop(next.id, false);
  const rows = metrics();
  assert.deepEqual(rows.filter(r=>r.event==='request').map(r=>[r.kind,r.status]), [
    ['OBS','skipped'],['OBS','ok'],['CHAT','aborted'],['DETAIL','ok'],['SUMMARY','ok'],['SUMMARY','skipped'],
  ]);
  assert.equal(rows.filter(r=>r.event==='step').length, 4);
  assert.equal(rows.find(r=>r.event==='step' && r.kind==='OBS').input, 10);
});

test('failed summary generation and failed persistence remain visible as distinct request failures', async t => {
  const metrics = captureMetrics(t);
  let failInference = true;
  const companion = new Companion({
    context: () => ({ seed: 'STAGING_PRIVATE' }),
    persist() { throw Error('STAGING_PRIVATE'); },
    infer({kind}) {
      if (kind === 'SUMMARY' && failInference) throw Error('STAGING_PRIVATE');
      return '我们一起玩了一局。';
    },
  });
  t.after(() => companion.close());
  for (failInference of [true, false]) {
    const {id} = await companion.start({ minutes: 15 });
    await companion.chat(id, 'STAGING_PRIVATE');
    if (failInference) assert.deepEqual(await companion.stop(id, true), {});
    else await assert.rejects(companion.stop(id, true));
  }
  assert.deepEqual(metrics().filter(r=>r.kind==='SUMMARY').map(r=>r.status), ['failed','failed']);
});

test('production SIWC parser passes through the actual usage shape without exposing the response', async t => {
  await import('../../../packages/soul-core/lib/siwc-runtime.js');
  const { parseStream } = await import('../../../packages/soul-core/vendor/siwc/provider/stream.js');
  const metrics = captureMetrics(t);
  const { service } = fixture(t);
  service.adapter.stream = options => {
    assert.ok(consumeSiwcStep(service,options));
    const event = { type:'response.completed', response:{
      status:'completed', id:'STAGING_PRIVATE', output:[{type:'message',role:'assistant',
        content:[{type:'output_text',text:'STAGING_PRIVATE'}]}],
      usage:{input_tokens:900, output_tokens:10,
        input_tokens_details:{cached_tokens:640,cache_write_tokens:128}},
    }};
    const sse = 'data: ' + JSON.stringify(event) + '\n\n';
    return parseStream(new Response(sse), new Map(), {model:options.model}, options.signal);
  };
  assert.equal(await ask(), 'STAGING_PRIVATE');
  const rows = metrics();
  assert.equal(rows.length, 1);
  const {status,input,read,write,firstTextMs} = rows[0];
  assert.deepEqual([status,input,read,write], ['ok',900,640,128]);
  assert.ok(Number.isSafeInteger(firstTextMs));
});

// 32 × 24 synthetic red JPEG. No attachment store, credentials or network.
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABgEBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAGAAgAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AiwEm38AAAAAB/9k=', 'base64');
const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');
const ask = overrides => companionAstra({
  sessionId: randomUUID(), kind: 'CHAT', system: '合成测试', text: '这是什么颜色？',
  jpeg, signal: new AbortController().signal, validate: () => true, ...overrides,
});

function fixture(t) {
  const requests = [];
  const service = {
    enabled: true, connected: true, connection: 'fixture', generation: 1, cooldownUntil: 0,
    preference: { model: 'gpt-6.3-astra', reasoningEffort: 'medium' },
    async ready() {
      await service.onReady?.();
      return service.enabled && service.connected && service.cooldownUntil <= Date.now();
    },
    success() {}, failure() {},
    adapter: {
      async *stream(options) {
        const userMsg = options.messages.find(m => m.role === 'user');
        const sysMsg = options.messages.find(m => m.role === 'system');
        const ref = userMsg.content.find(b => b.type === 'image')?.attachment;
        const entry = { options, ref, image: ref && companionImage(ref), authorized: consumeSiwcStep(service, options) };
        requests.push(entry);
        if (!entry.authorized) throw new Error('Invalid ticket');
        const sysText = sysMsg?.content?.[0]?.text ?? options.system ?? '';
        const reply = sysText === '观察测试' || /观察器/.test(sysText) ? '{"activity":"game"}' : '红色';
        yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
        await service.beforeFinish?.(entry);
        yield { type: 'finish', reason: service.reason ?? { kind: 'stop' } };
      },
    },
  };
  t.after(registerSiwc(service));
  return { service, requests };
}

test('live companion contract routes a full-screen observation, chat, detail and opt-in summary independently', async t => {
  const { requests } = fixture(t);
  const saved = [];
  const companion = new Companion({
    context: () => ({ seed: '离线测试', sessionId: 'private' }),
    canRemember: owner => owner.sessionId === 'private',
    persist: (...args) => saved.push(args),
    infer: companionAstra,
  });
  t.after(() => companion.close());
  const { id } = await companion.start({ minutes: 15, deliveryVersion: 2 });
  companion.heartbeat(id, { fullscreen: true, sharedFg: true });
  await companion.observe(id, jpeg);
  await companion.observe(id, jpeg);
  assert.equal((await companion.chat(id, '合成问题', jpeg)).answer, '红色');
  await companion.chat(id, '详情', jpeg, { detail: true });
  await companion.stop(id, true);
  assert.equal(requests.length, 5);
  const sysOf = r => r.options.messages[0]?.content?.[0]?.text ?? '';
  assert.equal(requests[0].options.system, undefined);
  assert.equal(requests[0].options.messages[0].role, 'system');
  // Consecutive SIWC observations reuse the same stable sessionId for WS/cache affinity.
  assert.equal(requests[0].options.sessionId, requests[1].options.sessionId);
  assert.match(sysOf(requests[0]), /观察器/);
  assert.match(sysOf(requests[2]), /离线测试/);
  assert.equal(sysOf(requests[3]), sysOf(requests[2]));
  assert.match(requests[3].options.messages[1].content[0].text, /细节/);
  assert.match(sysOf(requests[4]), /脱敏/);
  assert.equal(requests[4].image, undefined);
  assert.ok(requests.every(r => r.options.sessionId !== 'private' && r.authorized));
  const { id: next } = await companion.start({ minutes: 15, deliveryVersion: 2 });
  await companion.chat(next, '纯文本');
  assert.equal(requests.at(-1).image, undefined);
  await companion.stop(next, false);
  assert.equal(requests.length, 6);
  assert.equal(saved.length, 0); // short mock result is not a valid summary
});

test('chat, detail, observation and summary share the selected Astra subscription without tools and honor desktopEffort', async t => {
  const { requests } = fixture(t);
  for (const kind of ['CHAT', 'DETAIL', 'OBS', 'SUMMARY']) {
    const obs = kind === 'OBS';
    const image = kind !== 'SUMMARY';
    const system = obs ? '观察测试' : '合成测试';
    const reply = await ask({ kind, system, jpeg: image ? jpeg : undefined });
    assert.equal(reply, obs ? '{"activity":"game"}' : '红色');
    const { options, ref, authorized, image: inline } = requests.at(-1);
    assert.equal(authorized, true);
    assert.equal(options.provider, 'chatgpt-siwc');
    assert.equal(options.model, 'gpt-6.3-astra');
    assert.equal(options.reasoningEffort, 'medium');
    assert.equal(options.system, undefined);
    assert.equal(options.tools?.length ?? 0, 0);
    assert.equal(options.messages.length, 2);
    assert.equal(options.messages[0].role, 'system');
    assert.equal(options.messages[0].content[0].text, system);
    assert.equal(options.messages[1].role, 'user');
    assert.equal(options.messages[1].content[0].text, '这是什么颜色？');
    assert.equal(inline, image ? dataUrl : undefined);
    if (image) assert.equal(companionImage(ref), undefined);
  }
  // Configurable ownerBrain.desktopEffort overrides the default preference without hardcoding.
  assert.equal(await ask({ config: { ownerBrain: { route: 'siwc', effort: 'high', desktopEffort: 'low' } } }), '红色');
  assert.equal(requests.at(-1).options.reasoningEffort, 'low');
  assert.equal(requests.length, 5);
});

test('two scoped images expire together and background cannot request history', async t => {
  const { service } = fixture(t);
  let refs;
  service.beforeFinish = ({options}) => {
    refs = options.messages[1].content.filter(b => b.type === 'image').map(b => b.attachment);
    assert.equal(refs.length, 2);
    for (const ref of refs) assert.equal(companionImage(ref), dataUrl);
  };
  await ask({historyJpeg: jpeg});
  for (const ref of refs) assert.equal(companionImage(ref), undefined);
  await assert.rejects(ask({kind:'OBS', historyJpeg:jpeg}));
  await assert.rejects(ask({jpeg:undefined, historyJpeg:jpeg}));
});

test('overlapping calls for identical pixels have independent, short-lived image references', async t => {
  const { service, requests } = fixture(t);
  service.beforeFinish = async ({ ref }) => {
    service.beforeFinish = undefined;
    assert.equal(companionImage({ ...ref }), undefined);
    await ask({ kind: 'OBS', system: '观察测试' });
    assert.notEqual(ref, requests[1].ref);
    assert.equal(companionImage(requests[1].ref), undefined);
    assert.equal(companionImage(ref), dataUrl);
  };
  await ask();
  assert.equal(requests.length, 2);
  assert.equal(companionImage(requests[0].ref), undefined);
  assert.equal(consumeSiwcStep(service, requests[0].options), false);
});

test('missing authority, abort, cooldown and changed owner during readiness prevent dispatch', async t => {
  await assert.rejects(ask());
  const { service, requests } = fixture(t);
  await assert.rejects(ask({ validate: () => false }));
  await assert.rejects(ask({ signal: AbortSignal.abort() }));
  service.cooldownUntil = Date.now() + 60_000;
  await assert.rejects(ask());
  service.cooldownUntil = 0;
  service.enabled = false;
  await assert.rejects(ask());
  service.enabled = true;
  let bound = true;
  service.onReady = () => { bound = false; };
  await assert.rejects(ask({ validate: () => bound }));
  assert.equal(bound, false);
  assert.equal(requests.length, 0);
});

for (const failure of ['abort', 'rebind', 'quota']) {
  test(`partial output followed by ${failure} is discarded without replay and releases its frame`, async t => {
    const { service, requests } = fixture(t);
    const controller = new AbortController();
    let bound = true;
    service.beforeFinish = () => {
      if (failure === 'abort') controller.abort();
      if (failure === 'rebind') bound = false;
      if (failure === 'quota') service.reason = { kind: 'error', failure: { code: 'QUOTA' } };
    };
    await assert.rejects(ask({ signal: controller.signal, validate: () => bound }));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].authorized, true);
    assert.equal(requests[0].image, dataUrl);
    assert.equal(companionImage(requests[0].ref), undefined);
  });
}

const visual = { provider: 'openai', model: 'gpt-6.2-sol' };

function routed(t, cfg, llm) {
  const owner = { bound: true, api: visual, events: [] };
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
  t.after(() => db.close());
  owner.calls = () => JSON.parse(db.prepare('SELECT value FROM kv WHERE key = ?').get('models.latestCalls')?.value ?? '{}');
  const routing = companionRouting({
    db,
    getConfig: () => cfg,
    ownerAnchorSession: () => ({ channel_id: 'private:123' }),
    chatModelFor: () => owner.api,
    siwcHealth: {
      fail: reason => owner.events.push(reason),
      fallback: model => owner.events.push('api:' + model),
    },
  }, { get: key => key === 'llm' ? llm : undefined });
  const companion = new Companion({
    ...routing, context: () => ({ seed: '离线角色卡' }), canRemember: () => owner.bound,
    persist: () => {},
  });
  t.after(() => companion.close());
  return { owner, companion, lastVision: routing.lastVision, health: () => routing.health(companion.current?.route) };
}

test('share selects the saved vision subscription, checks capabilities before start and pins the grant', async t => {
  const { service, requests } = fixture(t);
  service.preference = { model: 'fixture-vision', reasoningEffort: 'high' };
  service.supports = () => true;
  service.catalog = [{ id: service.preference.model, imageInput: false, reasoningEfforts: ['high', 'low'] }];
  const { companion, health, owner, lastVision } = routed(t, { ownerBrain: { route: 'siwc', desktopEffort: 'low' } });
  const start = () => companion.start({ minutes: 15 });
  for (const [patch, code] of [
    [{ connected: false }, 'siwc_disconnected'],
    [{ connected: true, enabled: false }, 'siwc_not_enabled'],
    [{ enabled: true, cooldownUntil: Date.now() + 60_000 }, 'siwc_cooldown'],
    [{ cooldownUntil: 0 }, 'vision_unsupported'],
  ]) {
    Object.assign(service, patch);
    assert.equal((await health()).code, code);
    await assert.rejects(start(), { code, message: (await health()).reason });
    assert.equal(companion.current, null);
  }
  service.catalog[0].imageInput = true;
  const share = await start();
  assert.equal(share.model, 'fixture-vision');
  assert.equal(share.reasoningEffort, 'low');
  assert.equal(requests.length, 0);
  assert.deepEqual(owner.calls(), {});
  assert.equal((await companion.chat(share.id, '颜色', jpeg)).answer, '红色');
  assert.equal(requests[0].options.model, 'fixture-vision');
  assert.deepEqual(lastVision(), { at: lastVision().at, route: 'siwc', provider: 'chatgpt-siwc',
    model: 'fixture-vision', reasoningEffort: 'low', tier: 'primary', reason: '按共享授权选择' });
  assert.ok(lastVision().at > 0);
  assert.deepEqual(Object.keys(owner.calls()), ['companion']);
  assert.equal(owner.calls().companion.status, 'success');
  assert.equal(owner.calls().companion.model, 'fixture-vision');
  assert.equal(owner.calls().companion.reasoningEffort, 'low');
  service.preference = { model: 'other' };
  assert.equal((await health()).code, 'share_route_changed');
  await assert.rejects(companion.chat(share.id, '颜色', jpeg), { code: 'share_route_changed' });
  assert.equal(requests.length, 1);
  await companion.stop(share.id, false);
  service.preference = { model: 'fixture-vision' };
  service.onReady = () => { owner.bound = false; };
  await assert.rejects(start(), { code: 'owner_session_unavailable' });
});

test('explicit SIWC sharing survives a chat route change but immediately rejects a disabled subscription', async t => {
  const { service, requests } = fixture(t);
  service.supports = () => true;
  service.catalog = [{ id: service.preference.model, imageInput: true, reasoningEfforts: ['medium'] }];
  let config = { desktopPet: { share: { route: 'siwc' } }, ownerBrain: { route: 'siwc' } };
  const routing = companionRouting({ getConfig: () => config }, {});
  const companion = new Companion({ ...routing, context: () => ({ seed: 'fixture' }), mainChat: assert.fail });
  t.after(() => companion.close());
  const { id } = await companion.start({ minutes: 15 });
  const pinned = companion.current.route;
  config = { ...config, ownerBrain: { route: 'api' } };
  assert.equal(pinned.valid(), true);
  service.enabled = false;
  assert.equal(pinned.valid(), false);
  const status = await routing.health(pinned);
  assert.equal(status.available, false);
  assert.equal(status.code, 'siwc_not_enabled');
  await assert.rejects(companion.chat(id, '无图提问'), { status: 503, code: 'share_route_changed' });
  assert.equal(requests.length, 0);
});

test('following an API requires matching explicit image consent and ACP cannot silently see a screen', async t => {
  const cfg = { ownerBrain: { route: 'api' }, desktopPet: {} };
  const { companion, owner } = routed(t, cfg);
  const start = () => companion.start({ minutes: 15 });
  await assert.rejects(start(), { code: 'share_api_required' });
  cfg.desktopPet.share = { api: visual };
  owner.api = { ...visual, model: 'different' };
  await assert.rejects(start(), { code: 'share_api_required' });
  cfg.ownerBrain.route = 'acp';
  await assert.rejects(start(), { code: 'share_acp' });
  cfg.desktopPet.share = { route: 'typo' };
  await assert.rejects(start(), { code: 'share_invalid' });
});

async function visualApi(t) {
  const [{ Context }, { LlmRuntime }, pi] = await Promise.all(
    ['cordis', 'dsh-llm', 'dsh-llm-pi-ai'].map(name => importDshPackage(name)));
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const bodies = [];
  t.mock.method(Socket.prototype, 'connect', () => { throw Error('No network allowed'); });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const message = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: '红色' }] };
    const events = [
      { type: 'response.created', response: { id: 'resp_1' } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: '红色' },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response: { status: 'completed', model: visual.model, output: [message],
        usage: { input_tokens: 100, output_tokens: 2, total_tokens: 102 } } },
    ];
    return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await root.plugin(LlmRuntime, {});
  const llm = root.llm;
  const services = {
    credentials: { resolve: () => ({ value: 'sk-offline-test' }) },
    attachments: { readImageRequest: () => assert.fail('durable attachments accessed') },
  };
  const model = (id, input) => ({ id, name: id, input, contextWindow: 1050000, maxTokens: 128000 });
  for (const [name, service] of Object.entries(services)) root.provide(name, service);
  await root.plugin(pi, { providers: { openai: { api: 'openai-responses', apiKeyEnv: 'OFFLINE_TEST',
    models: [model(visual.model, ['text', 'image']), model('fixture-text', ['text'])] } } });
  return { llm, bodies, services };
}

test('real pi-ai uses temporary frames without tools, credentials or provider changes require a new grant', async t => {
  const { llm, bodies, services } = await visualApi(t);
  const cfg = { ownerBrain: { route: 'api' }, desktopPet: { share: { api: { ...visual, model: 'fixture-text' }, route: 'api' } } };
  const { owner, companion, health } = routed(t, cfg, llm);
  const start = () => companion.start({ minutes: 15, deliveryVersion: 2, displayAck: true, localObservation: true });
  await assert.rejects(start(), { code: 'vision_unsupported' });
  cfg.desktopPet.share = { api: visual };
  const saved = services.credentials.resolve;
  services.credentials.resolve = () => undefined;
  await assert.rejects(start(), { code: 'share_api_credentials' });
  assert.equal((await health()).available, false);
  services.credentials.resolve = saved;
  const { id, route, model } = await start();
  assert.equal(route, 'api');
  assert.equal(model, visual.model);
  assert.equal(bodies.length, 0);
  assert.equal((await companion.chat(id, '帮我点一下', jpeg, { historyJpeg: jpeg })).answer, '红色');
  assert.equal(bodies[0].tools?.length ?? 0, 0);
  assert.equal(bodies[0].input.flatMap(m => m.content).filter(b => b.image_url === dataUrl).length, 2);
  services.credentials.resolve = () => undefined;
  assert.equal((await health()).code, 'share_api_credentials');
  services.credentials.resolve = () => { owner.bound = false; return saved(); };
  await assert.rejects(companion.chat(id, '撤销绑定', jpeg));
  owner.bound = true;
  services.credentials.resolve = saved;
  owner.api = { ...visual, provider: 'other' };
  await assert.rejects(companion.chat(id, '换模型', jpeg), { code: 'share_route_changed' });
  assert.equal(bodies.length, 1);
});

test('only preflight may switch to the authorized backup, never replay a failed request', async t => {
  const { service, requests } = fixture(t);
  service.catalog = [{ id: service.preference.model, imageInput: true, reasoningEfforts: ['medium'] }];
  service.supports = () => true;
  const { llm, bodies } = await visualApi(t);
  const cfg = { desktopPet: { share: { api: visual, fallback: true } } };
  const { companion, owner, health, lastVision } = routed(t, cfg, llm);
  const primary = await companion.start({ minutes: 15 });
  assert.equal(lastVision(), null);
  assert.equal(primary.route, 'siwc');
  service.beforeFinish = () => { service.connected = false; };
  await assert.rejects(companion.chat(primary.id, '颜色', jpeg));
  assert.equal(bodies.length, 0);
  await companion.stop(primary.id, false);
  assert.equal((await health()).fallbackReason, 'siwc_disconnected');
  assert.deepEqual(owner.events, []);
  const backup = await companion.start({ minutes: 15 });
  assert.deepEqual(owner.events, ['disconnected']);
  assert.equal(backup.fallbackReason, 'siwc_disconnected');
  assert.equal(lastVision().route, 'siwc'); // Probing and starting the fallback does not send frames.
  assert.equal(backup.route, 'api');
  service.connected = true;
  await companion.chat(backup.id, '颜色', jpeg);
  await companion.stop(backup.id, true);
  assert.equal(requests.length, 1);
  assert.equal(bodies.length, 2);
  assert.deepEqual(owner.events, ['disconnected', 'api:' + visual.model]);
  assert.equal(lastVision().route, 'api');
  assert.equal(lastVision().tier, 'fallback');
  assert.equal(owner.calls().companion.tier, 'fallback');
  assert.equal(owner.calls().companion.status, 'success');
  assert.equal(owner.calls().companion.cause, 'vision');
  assert.doesNotMatch(JSON.stringify(owner.calls()), /颜色|红色|sessionId|data:image/);
  assert.equal(lastVision().model, visual.model);
  assert.match(lastVision().reason, /订阅未连接/);
  assert.doesNotMatch(JSON.stringify(lastVision()), /颜色|红色|sessionId|data:image/);
  assert.ok(bodies.every(b => b.model === visual.model && !b.tools?.length));
});

test('without a SIWC override only an explicit owner OpenAI choice can supply the subscription model', async t => {
  const { service, requests } = fixture(t);
  service.preference = null;
  service.supports = () => true;
  service.catalog = [{ id: visual.model, imageInput: true, reasoningEfforts: ['high'] }];
  const cfg = { ownerBrain: { route: 'siwc' }, desktopPet: {} };
  const { owner, companion, health } = routed(t, cfg);
  const start = () => companion.start({ minutes: 15 });
  for (const mode of ['follow', 'siwc']) {
    cfg.desktopPet.share = { route: mode };
    owner.api = { provider: 'other', model: 'desktop' };
    cfg.ownerBrain.fallbackApi = undefined;
    assert.equal((await health()).code, 'siwc_choice_required');
    await assert.rejects(start(), { code: 'siwc_choice_required' });
    cfg.ownerBrain.fallbackApi = { ...visual, model: 'not-in-catalog' };
    await assert.rejects(start(), { code: 'siwc_model_unavailable' });
    owner.api = visual;
    const first = await start();
    assert.deepEqual([first.provider, first.model, first.reasoningEffort], ['chatgpt-siwc', visual.model, 'high']);
    owner.api = null;
    await assert.rejects(companion.chat(first.id, '颜色', jpeg), { code: 'share_route_changed' });
    await companion.stop(first.id, false);
    cfg.ownerBrain.fallbackApi = visual;
    const second = await start();
    assert.equal((await companion.chat(second.id, '颜色', jpeg)).answer, '红色');
    await companion.stop(second.id, false);
  }
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ options }) => options.provider === 'chatgpt-siwc' && options.model === visual.model));
});

test('a missing or text-only subscription selection reports the first real visual API fallback', async t => {
  const { service } = fixture(t);
  service.catalog = [{ id: visual.model, imageInput: false, reasoningEfforts: ['medium'] }];
  service.preference = null;
  const { llm } = await visualApi(t);
  const cfg = { desktopPet: { share: { route: 'siwc', api: visual, fallback: true } } };
  const { companion, owner } = routed(t, cfg, llm);
  for (const [model, reason] of [[null, 'siwc_choice_required'], [visual, 'vision_unsupported']]) {
    owner.api = model;
    owner.events.length = 0;
    const share = await companion.start({ minutes: 15 });
    assert.equal(share.fallbackReason, reason);
    assert.deepEqual(owner.events, ['catalog']);
    await companion.chat(share.id, '颜色', jpeg);
    await companion.stop(share.id, false);
    assert.deepEqual(owner.events, ['catalog', 'api:' + visual.model]);
  }
});

test('visual routes reject tool attempts even with a live registry and an injected computer capability', async t => {
  const { service, requests } = fixture(t);
  service.catalog = [{ id: service.preference.model, imageInput: true, reasoningEfforts: ['medium'] }];
  service.supports = () => true;
  const routing = companionRouting({ getConfig: () => ({ ownerBrain: { route: 'siwc' } }) },
    { get: () => assert.fail('visual transport consulted a registry') });
  const pinned = await routing.prepare(new AbortController().signal);
  const name = 'mcp__openterminal__info';
  service.adapter.stream = async function* (options) {
    requests.push(options);
    assert.ok(consumeSiwcStep(service, options));
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id: 'call', arguments: '{}' } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  };
  const run = t.mock.fn();
  for (const kind of ['OBS', 'CHAT', 'DETAIL', 'SUMMARY']) {
    await assert.rejects(routing.infer({
      kind, sessionId: 'synthetic', system: '只提取', text: '看看', jpeg: kind === 'SUMMARY' ? undefined : jpeg,
      signal: new AbortController().signal, validate: () => true, computer: { enabled: true, catalog: [{ name }], run },
    }, pinned), /Screen companion subscription unavailable/);
  }
  assert.equal(requests.length, 4);
  assert.ok(requests.every(request => request.tools === undefined));
  assert.equal(run.mock.callCount(), 0);
});

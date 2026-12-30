// Real DSH tool execution, source checks and desktop bridge. No network,
// credentials, model or device are required, even for the screen-share tests.
import assert from 'node:assert/strict';
import { bridgeCredentials, newBridgeToken } from './credentials.mjs';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { apply as applySensors } from '../../addons/sensor-provider-example/index.mjs';
import { importDshPackage, wrapHostDefineTool } from '../../packages/shared/hostdeps.mjs';
import { insertChatSession } from '../../packages/soul-core/lib/storage/sessions.js';
import { openDatabase } from '../../packages/soul-core/lib/db.js';
import { resolveOrCreateBiliPerson } from '../../packages/soul-core/lib/storage/people.js';
import { ChatGateway } from '@zhaoyue-soul/core/gateway';
import { OWNER_WEB_CHANNEL_ID, registerSiwc } from '@zhaoyue-soul/core/sdk';
import { createToolPolicy } from '../../packages/soul-core/lib/tool-policy.js';
import { registerCoreTools } from '../../packages/soul-core/lib/tools-core.js';
import { createTurnContext } from '../../packages/soul-core/lib/turn-context.js';
import { installTurnEvents } from '../../packages/soul-core/lib/turn-events.js';
import { mountDshHost } from '../../packages/soul-core/test/dsh-host.mjs';
import { mountTerminal } from '../../packages/soul-core/test/terminal-fixture.mjs';
import { Companion } from './companion/service.mjs';
import { apply } from './index.mjs';

const [{ Context }, { defineTool }, { LlmAdapter, freezeMessage }] = await Promise.all([
  'cordis', 'dsh-tools', 'dsh-llm',
].map(name => importDshPackage(name)));

const action = 'mcp__openterminal__desktop_action';
const screenshot = 'mcp__openterminal__desktop_screenshot';
const browser = 'mcp__openterminal__browser_view';
const terminals = [action, screenshot, browser];
const look = 'screen_companion_look';
const light = 'fixture_light';
const climate = 'room_sensors';
const main = { host: 'main' };
const proof = { verified: true, score: .81, threshold: .5, mode: 'wake' };
const channels = ['dsh', 'qq-private', 'desktop-pet', 'room'];

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'owner-devices-'));
  const prior = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const root = new Context(), cleanups = [];
  const db = openDatabase(), clock = { now: Date.now };
  t.after(async () => {
    for (const dispose of cleanups.reverse()) await dispose();
    await root.fiber.dispose();
    db.close();
    if (prior === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
  await mountDshHost(root);

  const errors = [], calls = [], results = [];
  let pending, beforeDispatch, claimed;
  root.llm.registerAdapter(['fixture'], new class extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 1_000_000 } };
    }
    async *stream(options) {
      if (pending) {
        // The synthetic model can ignore the tool list. Denials must happen in the backend.
        const request = pending;
        pending = null;
        request.tools = options.tools;
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: randomUUID(),
          name: request.name, arguments: JSON.stringify(request.args) } };
      } else {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  });
  const { agent } = await root.agents.create({ sessionId: 'owner-devices', agentOptions: { provider: 'fixture', model: 'sim' } });
  const id = agent.id;
  const config = { masterQqUin: '12345', qq: { enabled: true },
    bili: { enabled: true, autoReply: true, masterUid: '67890' }, tools: { sessionAllow: 'master' },
    desktopPet: { trustedHosts: ['main', 'other'] } };
  const getConfig = () => config;
  const ctx = {
    tools: root.tools,
    on: (...args) => root.on(...args),
    get: key => key === 'sessionController' ? { resolveAgent: async () => ({ agent }) }
      : key === 'fishSoulGateway' ? gateway : root.get(key),
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
    },
  };
  const gateway = new ChatGateway({ ctx, db, clock, getConfig, channel: null, bili: { connected: true, ack() {} } });
  const row = insertChatSession(db, { channel: 'hub', channelId: OWNER_WEB_CHANNEL_ID,
    sessionId: id, workspacePath: home, nowMs: Date.now() });
  gateway.bound.set(id, row);
  gateway.applyChatModelFor = () => {};
  gateway.ensureSession = async () => agent;
  gateway.typing = gateway.judgeTurn = () => {};
  // Keep input admission and the real reply/recall ledger. Do not send an outbound reply.
  const onSessionEvent = gateway.onSessionEvent.bind(gateway);
  gateway.onSessionEvent = (session, event) => {
    if (event.type === 'user/message') onSessionEvent(session, event);
  };
  const person = resolveOrCreateBiliPerson(db, { biliUid: '67890', masterBiliUid: '67890',
    masterQqUin: '12345', nickname: 'fixture', nowMs: Date.now() });
  const turns = createTurnContext({ gateway, db, clock, getConfig, persona: { name: 'fixture' },
    journal: { recent: () => [], add() {} },
    life: { noteInteraction() {}, surfacePendingFor: () => [] } });
  const access = createToolPolicy({ gateway, getConfig, turns, search: { webConfig: () => ({}) } });
  root.on('agent/inbox/claimed', event => { claimed = event; });
  root.on('tools/execute', async (_exec, next) => {
    const before = beforeDispatch;
    beforeDispatch = null;
    try { await before?.(); }
    catch (error) { errors.push(error); throw error; }
    return next();
  });
  root.on('session/event', (_, e) => { if (e.type === 'tool/result') results.push(e.data.message); });
  root.on('agent/error', event => errors.push(event.error));
  access.install(ctx);
  installTurnEvents(ctx, { gateway, turns, channelTools: access.channelTools,
    routineTurns: { claim() {}, event() {}, close() {} }, log: (...args) => errors.push(args) });
  registerCoreTools({ ctx, gateway, getConfig, access, turns, defineTool: wrapHostDefineTool(defineTool) });
  gateway.start({ access, soul: { ...turns.bridgeTurns, beginTurn: turns.beginTurn, companionContext: () => ({
    seed: 'fixture', ownerId: 'user:master', bindingId: row.id, sessionId: id, channelId: row.channel_id,
  }) } });
  cleanups.push(() => gateway.stop());

  // Run a real owner addon against a temporary SQLite sensor fixture.
  const dbFile = join(home, 'climate.sqlite');
  const sensors = new DatabaseSync(dbFile);
  sensors.exec(`CREATE TABLE states_meta(metadata_id INTEGER, entity_id TEXT);
    CREATE TABLE states(state_id INTEGER, metadata_id INTEGER, state TEXT, last_updated_ts INTEGER);
    INSERT INTO states_meta VALUES (1, 'test.temperature');
    INSERT INTO states VALUES (1, 1, '21.5', unixepoch());`);
  sensors.close();
  applySensors(ctx, { dbFile, sensors: { temperature: { entityId: 'test.temperature' } } });

  // Exercise an addon registered from only one owner surface as well as host tools.
  gateway.registerOwnerTool({ name: light, channels: ['desktop-pet'] });
  gateway.registerOwnerTool({ name: look, capabilities: ['interactive'] });
  await mountTerminal(root, terminals);
  function recordCall(name, args, exec) {
    calls.push({ name, host: args.host, channel: access.channelTools.authority(exec)?.channel,
      owner: gateway.isOwnerTurnAuthorized(exec), session: exec.agent.id });
  }
  for (const name of [look, light]) {
    root.tools.register(defineTool({
      name, description: 'Synthetic ' + name,
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute(args, exec) {
        recordCall(name, args, exec);
        if (name === light) assert.equal(gateway.isOwnerToolAuthorized(exec, name), true);
        return 'simulated';
      },
    }));
  }

  writeFileSync(join(home, 'desktop-pet.token'), newBridgeToken(), { mode: 0o600 });
  writeFileSync(join(home, 'room-voice.token'), newBridgeToken(), { mode: 0o600 });
  const { desktop, room } = bridgeCredentials(home);
  let handle, service;
  const mock = t.mock.method(Server.prototype, 'listen', function () {
    [handle] = this.listeners('request');
    return this;
  });
  const start = Companion.prototype.start;
  t.mock.method(Companion.prototype, 'start', function (opts) {
    service = this;
    this.infer = assert.fail;
    this.roomPtt = undefined;
    return start.call(this, opts);
  });
  await gateway.agentSetup.mountTools(agent.ctx, OWNER_WEB_CHANNEL_ID, agent);
  apply(ctx, { stateDir: home });
  mock.mock.restore();
  // Observe only calls that passed both the core and desktop dispatch hooks.
  root.on('tools/execute', (exec, next) => {
    if (terminals.includes(exec.name)) recordCall(exec.name, exec.arguments, exec);
    return next();
  });
  async function request(url, token, body, method = 'PUT') {
    const input = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(input, { url, method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
    const output = new EventEmitter();
    output.writeHead = status => { output.status = status; };
    output.end = value => { output.data = JSON.parse(value); };
    await handle(input, output);
    return output;
  }

  let seq = 0;
  async function send(channel, name, args = main, { denied, before, shared, interrupted, frame, text = 'fixture' } = {}) {
    const key = randomUUID();
    const attempt = { name, args };
    const count = calls.length, priorResults = results.length;
    gateway.replies.finish(id);
    pending = attempt;
    beforeDispatch = before;
    if (shared) {
      assert.equal(channel, 'desktop-pet');
      const response = await request('/v1/companion/' + service.current.id + '/chat', desktop,
        { text, inputSource: shared, fromPreset: false, imageBase64: frame?.toString('base64') }, 'POST');
      if (interrupted) assert.equal(response.data.code, 'companion_busy');
      else {
        assert.equal(response.status, 200, JSON.stringify(response.data));
        assert.equal(response.data.answer, 'ok');
      }
    } else if (channel === 'room' || channel === 'desktop-pet') {
      const response = channel === 'room'
        ? await request('/v1/room/requests/' + key, room, { text, voiceAuth: proof })
        : await request('/v1/requests/' + key, desktop, { text });
      assert.equal(response.status, 202, JSON.stringify(response.data));
      await new Promise(resolve => setImmediate(resolve));
    } else if (channel === 'bili-video') {
      const channelId = 'bili:67890', binding = gateway.biliSummaryBinding(id, channelId);
      assert.ok(binding);
      const message = freezeMessage({ role: 'user', id: key, content: [{ type: 'text', text }],
        source: { kind: 'fish-soul/proactive', channelId, origin: 'video-analysis', videoRequestId: key } });
      assert.equal(await gateway.enqueueVideoReply(agent, message, {
        binding, requireTicket: true, speaker: { person, userId: '67890', text },
      }), true);
    } else if (channel === 'qq-private' || channel === 'bili-private') {
      const channelId = channel === 'bili-private' ? 'bili:67890' : 'private:12345';
      const userId = channelId.split(':')[1];
      const m = { channelId, chatType: 'private', userId, targetId: userId, messageId: String(++seq),
        timeMs: Date.now(), nickname: 'fixture', text };
      assert.equal(await gateway.dispatch(channelId, [{ m, person, received: Date.now() }]), true);
    } else {
      assert.equal(channel, 'dsh');
      agent.send(freezeMessage({ role: 'user', id: key, content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId: key } }), 'next-turn', true);
    }
    await agent.whenIdle();
    assert.deepEqual(errors, []);
    assert.equal(pending, null);
    if (before) assert.equal(beforeDispatch, null);
    const label = channel + ' ' + name;
    assert.equal(results.length, priorResults + 1, label);
    const result = results.at(-1);
    assert.equal(Boolean(result.isError), !!denied, label + ' ' + JSON.stringify(result.content));
    if (terminals.includes(name) && !denied)
      assert.deepEqual(JSON.parse(result.content[0].text), { name, host: args.host }, 'stdio MCP receipt');
    if (name === climate && !denied) assert.equal(JSON.parse(result.content[0].text).temperature.value, 21.5);
    else assert.deepEqual(calls.slice(count), denied ? [] : [{ name, channel, host: args.host, owner: true, session: id }], label);
    return attempt.tools;
  }
  async function openShare() {
    t.after(registerSiwc({
      enabled: true, connected: true, preference: { model: 'fixture-vision' },
      catalog: [{ id: 'fixture-vision', imageInput: true, reasoningEfforts: ['medium'] }],
      ready: async () => true, supports: () => true,
    }));
    const response = await request('/v1/companion/start', desktop,
      { minutes: 15, deliveryVersion: 2, displayAck: true, localObservation: true }, 'POST');
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return service;
  }
  const discard = () => root.emit('agent/inbox/discarded', claimed);
  const recall = () => gateway.replies.recall('private:12345', String(seq));
  return { send, openShare, config, agent, room, desktop, request, calls, discard, recall };
}

test('the same DSH device tools run for all verified owner entrances without a screen share', async t => {
  const { send, room, desktop, request, calls } = await fixture(t);
  const url = '/v1/room/requests/' + randomUUID();
  assert.equal((await request(url, desktop, { text: 'fixture', voiceAuth: proof })).status, 401);
  for (const voiceAuth of [undefined, { ...proof, verified: false }, { ...proof, score: .2 }])
    assert.equal((await request(url, room, { text: 'fixture', voiceAuth })).status, 403);
  assert.deepEqual(calls, []);
  const catalog = await send('dsh', action);
  const names = catalog.map(tool => tool.name);
  for (const tool of [action, screenshot, look, browser, light, climate]) assert.ok(names.includes(tool), tool);
  assert.deepEqual(names, names.toSorted());
  for (const channel of channels) {
    assert.deepEqual(await send(channel, action), catalog);
    assert.deepEqual(await send(channel, light, {}), catalog);
    assert.deepEqual(await send(channel, climate, {}), catalog);
    await send(channel, action, { host: 'unauthorized' }, { denied: true });
  }
  for (const channel of ['bili-private', 'bili-video'])
    for (const [name, args] of [[action, main], [light, {}], [climate, {}]])
      assert.deepEqual(await send(channel, name, args, { denied: true }), catalog);
  await send('desktop-pet', browser);
});

test('a recalled input, failed receipt or cancelled turn stops dispatch after the guard', async t => {
  const { send, agent, discard, recall } = await fixture(t);
  await send('qq-private', action, main, { denied: true, before: recall });
  for (const channel of ['room', 'desktop-pet'])
    await send(channel, action, main, { denied: true, before: discard });
  await send('dsh', action, main, { denied: true, before: () => agent.cancel({ kind: 'user' }) });
  await send('dsh', action);
});

test('changing the pinned visual route revokes screen tools even when heartbeats continue', async t => {
  const { send, openShare, config } = await fixture(t);
  const service = await openShare(), grant = service.current;
  await send('qq-private', screenshot, main, { denied: true, before() {
    config.desktopPet.share = { route: 'disabled' };
    service.heartbeat(grant.id);
    assert.equal(grant.route.valid(), false);
  } });
  await send('room', look, {}, { denied: true });
  await send('desktop-pet', screenshot, main, { denied: true });
  grant.route = undefined;
  await send('dsh', look, {}, { denied: true });
  await send('desktop-pet', action);
});

test('observation backoff preserves authorized manual screen tools and only visual success clears backoff', async t => {
  const { send, openShare, config } = await fixture(t);
  // Exercise the separate extractor below, including its empty evidence response.
  config.desktopPet.share = { route: 'siwc' };
  const service = await openShare(), grant = service.current;
  const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let evidence = '';
  service.infer = async ({ kind }) => {
    if (kind === 'OBS') throw new Error('fixture observation failed');
    return evidence;
  };
  await assert.rejects(service.observe(grant.id, frame), { status: 502 });
  assert.equal(service.stateOf(grant), 'degraded');
  await send('desktop-pet', screenshot, main, { shared: 'manual' });
  assert.equal((await service.observe(grant.id, frame)).state, 'degraded');
  await assert.rejects(service.chat(grant.id, '无效视觉结果', frame), { status: 502 });
  assert.equal(grant.failStreak, 1);
  for (const pause of [{ sharedFg: false }, { titleSensitive: true }]) {
    assert.equal(service.heartbeat(grant.id, pause).state, 'paused');
    await send('room', screenshot, main, { denied: true });
    assert.equal(service.heartbeat(grant.id, { sharedFg: true, titleSensitive: false }).state, 'degraded');
  }
  evidence = '窗口显示一个图标';
  await send('desktop-pet', screenshot, main, { shared: 'manual', frame });
  assert.equal(service.stateOf(grant), 'active');
  assert.equal(grant.failStreak, 0);
  assert.equal(grant.degradedUntil, 0);
  await assert.rejects(service.observe(grant.id, frame), { status: 502 });
  assert.equal(service.heartbeat(grant.id, { snoozeMinutes: 1 }).state, 'paused');
  await send('desktop-pet', screenshot, main, { denied: true });
});

test('desktop opt-out applies to this real turn only and keeps the tool catalog stable', async t => {
  const { send, openShare } = await fixture(t);
  const catalog = await send('desktop-pet', action);
  await openShare();
  for (const shared of ['manual', 'voice']) {
    for (const text of ['别操作电脑，只告诉我怎么做', '不用动我的电脑', '不要用 Open Terminal', '不用 OpenTerminal，给个建议就行']) {
      assert.deepEqual(await send('desktop-pet', action, main, { shared, text, denied: true }), catalog);
    }
    for (const text of ['不要调用工具，只告诉我怎么做', '不用工具，只解释一下', '无需任何工具，直接讲吧']) {
      await send('desktop-pet', light, {}, { shared, text, denied: true });
    }
    assert.deepEqual(await send('desktop-pet', action, main, { shared, text: '现在帮我操作' }), catalog);
  }
  await send('desktop-pet', action, main, { text: '这次别动电脑', denied: true });
  await send('room', action);
});

test('screen tools require the current grant on the shared host at dispatch', async t => {
  const { send, openShare, config } = await fixture(t);
  const denied = { denied: true };
  const catalog = await send('desktop-pet', screenshot, main, denied);
  await send('room', look, {}, denied);
  const service = await openShare(), grant = service.current;
  for (const shared of ['voice', 'manual']) {
    assert.deepEqual(await send('desktop-pet', action, main, { shared }), catalog);
    assert.deepEqual(await send('desktop-pet', screenshot, main, { shared }), catalog);
    await send('desktop-pet', screenshot, { host: 'other' }, { shared, denied: true });
  }
  for (const channel of channels) {
    assert.deepEqual(await send(channel, screenshot), catalog);
    await send(channel, look, {});
    await send(channel, screenshot, { host: 'other' }, denied);
  }
  await send('bili-private', screenshot, main, denied);
  await send('dsh', screenshot, main,
    { denied: true, before: () => service.heartbeat(grant.id, { sourceEpoch: 1 }) });
  service.heartbeat(grant.id, { sharedFg: false });
  await send('qq-private', screenshot, main, denied);
  await send('qq-private', action);
  service.heartbeat(grant.id, { sharedFg: true });
  service.infer = async () => '{"sensitive":true}';
  assert.equal((await service.observe(grant.id, Buffer.from('fixture'))).state, 'paused');
  await send('dsh', look, {}, denied);
  assert.equal(service.heartbeat(grant.id, { titleSensitive: false }).sensitive, true);
  await send('room', screenshot, main, denied);
  assert.equal(service.heartbeat(grant.id, { titleSensitive: false }).state, 'active');
  const expiresAt = grant.expiresAt;
  grant.expiresAt = Date.now() - 1;
  await send('room', look, {}, denied);
  grant.expiresAt = expiresAt;
  // A busy event loop can deliver a late timer after the last lease has expired.
  grant.leaseUntil = Date.now() - 1;
  await send('dsh', screenshot, main, denied);
  service.heartbeat(grant.id);
  config.desktopPet.trustedHosts.reverse();
  await send('room', screenshot, main, denied);
  await send('room', screenshot, { host: 'other' }, denied);
  config.desktopPet.trustedHosts.reverse();
  await send('desktop-pet', action, main, {
    shared: 'voice', denied: true, interrupted: true,
    before: () => service.heartbeat(grant.id, { sourceEpoch: 2 }),
  });
  await send('desktop-pet', screenshot, main,
    { denied: true, before: () => service.stop(grant.id, false, 'manual') });
  assert.deepEqual(await send('room', action), catalog);
});

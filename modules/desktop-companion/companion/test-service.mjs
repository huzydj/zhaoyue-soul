import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { Companion, companionRequest } from './service.mjs';
import { EventEmitter } from 'node:events';
import { listenWithRetry } from '../bridge.mjs';

function fixture(t) {
  const state = { saved: [], calls: [], released: [] };
  async function call(kind, input) {
    state.calls.push({ ...input, kind });
    if (kind === state.hang) {
      state.started.resolve(input);
      return new Promise(() => {});
    }
    if (kind === 'SUMMARY' && state.hold) {
      state.started.resolve(input);
      await state.hold.promise;
    }
    if (kind === 'OBS') return '{"record":"合成图片","activity":"game"}';
    if (kind === 'CHAT' || kind === 'DETAIL') return '画面证据';
    return '一起玩了一局。';
  }
  const service = new Companion({
    context: () => ({ seed: 'synthetic' }),
    roomPtt: { share() {}, release: grant => state.released.push(grant.id) },
    persist: (...args) => state.saved.push(args),
    prepare: () => ({ valid: () => true }),
    infer: input => call(input.kind, input),
    mainChat: input => call('OWNER', input),
  });
  t.after(() => service.close());
  return { service, state };
}

async function post(service, id, action, body, options) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  request.method = 'POST';
  return companionRequest(service, request, [null, id, action], options);
}

test('full-size desktop frame, escaped question and receipt batch fit in one chat', async t => {
  const { service, state } = fixture(t);
  const { id } = await service.start({ minutes: 15, deliveryVersion: 2, displayAck: true });
  const frame = Buffer.alloc(600000, 0xfb);
  frame.writeUInt16BE(0xffd8);
  const feedback = Array.from({ length: 16 }, () => ({ noteId:'a'.repeat(36), action:'shown', afterMs:3000 }));
  const payload = { text:'\x01'.repeat(4000), imageBase64:frame.toString('base64'), feedback };
  assert.ok((await post(service, id, 'chat', payload)).answer);
  assert.deepEqual(state.calls.map(c => c.kind), ['CHAT', 'OWNER']);
  assert.deepEqual(state.calls[0].jpeg, frame);
  assert.equal(state.calls[1].text, payload.text);
  assert.equal(state.calls[1].jpeg, undefined);
  assert.match(state.calls[1].context, /画面证据/);
  const tooBig = Buffer.concat([frame,Buffer.from([0])]);
  await assert.rejects(post(service, id, 'chat', { ...payload, imageBase64:tooBig.toString('base64') }),
    error => error.code === 'invalid_image');
});

test('displayAck HTTP feedback reaches chat and summary before prompts are assembled', async t => {
  const calls = [];
  const saved = [];
  const service = new Companion({
    context: () => ({ seed: '上次的私聊资料', observationSeed: '本次共享目标' }),
    persist: (...args) => saved.push(args),
    infer({ kind, system, text, sessionId }) {
      calls.push({ kind, system, text, sessionId });
      if (kind === 'OBS') return JSON.stringify({ note: '漂亮的超车！', activity: 'game' });
      return kind === 'SUMMARY' ? '一起看了比赛。' : '太精彩了！';
    },
  });
  t.after(() => service.close());
  for (const ackAt of ['chat', 'stop']) {
    const { id, displayAck } = await post(service, null, null, { minutes: 15, deliveryVersion: 2, displayAck: true });
    assert.equal(displayAck, true);
    await service.observe(id, Buffer.from('frame'));
    assert.match(calls.at(-1).system, /本次共享目标/);
    assert.doesNotMatch(calls.at(-1).system, /上次的私聊资料/);
    const { say } = await post(service, id, 'heartbeat', {});
    const feedback = [{ noteId: say.id, action: 'shown' }];
    await post(service, id, 'chat', { text: '刚才怎么样？', feedback: ackAt === 'chat' ? feedback : [] });
    assert.match(calls.at(-1).system, /上次的私聊资料/);
    assert.equal(calls.at(-1).text.includes('漂亮的超车！'), ackAt === 'chat');
    const stop = await post(service, id, 'stop', { remember: true, feedback });
    assert.equal(stop.summary, '一起看了比赛。');
    const summary = calls.at(-1);
    assert.equal(summary.kind, 'SUMMARY');
    assert.notEqual(summary.sessionId, id);
    assert.doesNotMatch(summary.system + summary.text, /上次的私聊资料/);
    assert.equal(summary.text.match(/漂亮的超车！/g)?.length, 1);
    assert.match(summary.text, /刚才怎么样/);
  }
  assert.equal(saved.length, 2);
});

test('displayAck requires an explicit opt-in and a completed exchange, legacy default remains unchanged', async t => {
  const { service, state } = fixture(t);
  const options = { minutes: 15, deliveryVersion: 2, displayAck: true };
  const passive = await service.start(options);
  await service.observe(passive.id, Buffer.from('frame'));
  assert.deepEqual(await post(service, passive.id, 'stop', { remember: true }), {});
  for (const body of [undefined, {}, { remember: false }, { remember: true }]) {
    const { id } = await service.start(options);
    await service.chat(id, '有问答');
    const stopped = await post(service, id, 'stop', body, { forceDiscard: body?.remember === true });
    assert.deepEqual(stopped, {});
  }
  assert.ok(!state.calls.some(c => c.kind === 'SUMMARY'));
  assert.equal(state.saved.length, 0);
  const legacy = await service.start({ ...options, displayAck: false });
  await service.observe(legacy.id, Buffer.from('frame'));
  assert.ok((await post(service, legacy.id, 'stop')).summary);
  assert.equal(state.saved.length, 1);
});

test('a pending displayAck summary can be cancelled without another opt-in', async t => {
  const { service, state } = fixture(t);
  const { id } = await service.start({ minutes: 15, deliveryVersion: 2, displayAck: true });
  await service.chat(id, '有问答');
  state.started = Promise.withResolvers();
  state.hold = Promise.withResolvers();
  const pending = service.stop(id, true);
  const summary = await state.started.promise;
  const veto = service.stop(id);
  assert.equal(summary.signal.aborted, true);
  state.hold.resolve();
  assert.deepEqual(await pending, {});
  assert.deepEqual(await veto, {});
  assert.equal(state.saved.length, 0);
});

for (const reason of ['lease_lost','expired','shutdown','privacy']) {
  test(reason+' neither requests nor persists a summary',async t=>{
    const {service,state} = fixture(t);
    t.mock.timers.enable({apis:['setTimeout']});
    const {id} = await service.start({minutes:15});
    await service.chat(id,'有内容');
    if (reason === 'expired') {
      clearTimeout(service.get(id).lease);
      t.mock.timers.tick(15*60_000);
    } else if (reason === 'lease_lost') t.mock.timers.tick(12_000);
    else if (reason === 'shutdown') await service.close();
    else await service.stop(id,false,reason);
    await service.stopping?.result;
    assert.equal(state.calls.length,1);
    assert.equal(state.saved.length,0);
    assert.deepEqual(state.released, [id]);
    assert.equal(service.current,null);
  });
}

for (const why of ['privacy','shutdown']) {
  test('pending voluntary stop can still be vetoed by '+why,async t=>{
    const {service,state} = fixture(t);
    const {id}=await service.start({minutes:15});
    await service.chat(id,'有内容');
    state.started = Promise.withResolvers();
    state.hold = Promise.withResolvers();
    const pending=service.stop(id);
    const summary = await state.started.promise;
    const veto=why==='privacy' ? service.stop(id,false,why) : service.close();
    assert.equal(summary.signal.aborted, true);
    state.hold.resolve();
    assert.deepEqual(await pending,{});
    assert.deepEqual(await veto,{});
    assert.equal(state.saved.length,0);
    assert.deepEqual(state.released, [id]);
  });
}

for (const stage of ['CHAT', 'OWNER']) {
  test('hung ' + stage + ' times out inside the original frame deadline and releases the next turn', async t => {
    const { service, state } = fixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { id } = await service.start({ minutes: 15 });
    state.hang = stage;
    state.started = Promise.withResolvers();
    const pending = service.chat(id, '画面没有响应', Buffer.from('frame'));
    const call = await state.started.promise;
    const rejection = assert.rejects(pending, { status: 504, code: 'companion_timeout' });
    for (let i = 0; i < 4; i++) {
      t.mock.timers.tick(10_000);
      service.heartbeat(id);
    }
    assert.equal(call.signal.aborted, false);
    t.mock.timers.tick(5000);
    await rejection;
    assert.equal(call.signal.aborted, true);
    assert.equal(service.get(id).controllers.size, 0);
    state.hang = null;
    assert.equal((await service.chat(id, '再试一下')).answer, '一起玩了一局。');
    await service.stop(id, false);
    assert.deepEqual(state.released, [id]);
  });
}

test('observation keeps one session and a bounded timeline, explicit stop saves once', async t => {
  const { service, state } = fixture(t);
  const { id } = await service.start({ minutes: 15 });
  for (let i = 0; i < 25; i++) await service.observe(id, Buffer.from('test'));
  assert.deepEqual([...new Set(state.calls.map(c => c.sessionId))], [id + ':obs']);
  assert.match(state.calls.at(-1).text, /合成图片/);
  assert.equal(service.get(id).records.length, 1);
  const first = service.stop(id);
  const second = service.stop(id);
  assert.equal(first, second);
  assert.equal((await first).summary, '一起玩了一局。');
  assert.equal(state.saved.length, 1);
  assert.deepEqual(state.released, [id]);
});

test('shutdown does not wait for an unresponsive owner model', async t => {
  const { service, state } = fixture(t);
  const { id } = await service.start({ minutes: 15 });
  state.hang = 'OWNER';
  state.started = Promise.withResolvers();
  const result = service.chat(id, '临时内容').catch(e => e);
  const call = await state.started.promise;
  await service.close();
  assert.equal((await Promise.race([result, delay(300, 'stuck', { ref: false })])).status, 410);
  assert.equal(call.signal.aborted, true);
  assert.equal(state.saved.length, 0);
  assert.deepEqual(state.released, [id]);
});

test('a binding change during summary generation vetoes the synchronous write', async t => {
  const { service, state } = fixture(t);
  const { id } = await service.start({ minutes: 15 });
  await service.chat(id, '合成');
  state.started = Promise.withResolvers();
  state.hold = Promise.withResolvers();
  const pending = service.stop(id);
  await state.started.promise;
  service.canRemember = () => false;
  state.hold.resolve();
  assert.deepEqual(await pending, {});
  assert.equal(state.saved.length, 0);
});

test('a failed preflight drops the grant and allows a fresh route selection', async t => {
  const { service, state } = fixture(t);
  const prepare = service.prepare;
  service.prepare = () => { throw Error('preflight failed'); };
  await assert.rejects(service.start({ minutes: 15 }), /preflight failed/);
  assert.equal(service.current, null);
  assert.equal(state.calls.length, 0);
  service.prepare = prepare;
  const { id } = await service.start({ minutes: 15 });
  assert.ok((await service.chat(id, '重试')).answer);
  assert.equal(state.calls[0].kind, 'OWNER');
});

test('opening a share requires a configured visual transport', async () => {
  const service = new Companion({ context: assert.fail, mainChat: assert.fail });
  await assert.rejects(service.start({ minutes: 15 }), { status: 503, code: 'vision_unavailable' });
  assert.equal(service.current, null);
});

for (const phase of ['context', 'prepare']) {
  test('a ' + phase + ' deadline returns share_timeout and frees the grant for retry', async t => {
    const { service, state } = fixture(t);
    const entered = Promise.withResolvers();
    const original = service[phase];
    service[phase] = () => {
      entered.resolve();
      return new Promise(() => {});
    };
    let deadline;
    t.mock.method(AbortSignal, 'timeout', ms => {
      assert.equal(ms, 10_000);
      deadline = new AbortController();
      return deadline.signal;
    });
    const opening = service.start({ minutes: 15 });
    await entered.promise;
    const first = service.current;
    const rejected = assert.rejects(opening, { status: 504, code: 'share_timeout' });
    deadline.abort(new DOMException('Timed out', 'TimeoutError'));
    await rejected;
    assert.equal(first.controllers.size, 0);
    assert.equal(service.current, null);
    assert.deepEqual(state.released, [first.id]);
    assert.equal(state.calls.length, 0);
    service[phase] = original;
    const next = await service.start({ minutes: 15 });
    assert.notEqual(next.id, first.id);
  });

  test('closing during ' + phase + ' cancels startup and leaves the next grant intact', async t => {
    const { service, state } = fixture(t);
    const options = { minutes: 15, deliveryVersion: 2, displayAck: true, localObservation: true };
    const entered = Promise.withResolvers();
    const stalled = Promise.withResolvers();
    const shared = [];
    service.roomPtt.share = (_, grant) => shared.push(grant.id);
    service.pending = { stage: assert.fail };
    service.canRemember = identity => identity.seed === 'synthetic';
    const original = service[phase];
    service[phase] = argument => {
      entered.resolve(argument);
      return stalled.promise;
    };
    const opening = service.start(options);
    const argument = await entered.promise;
    const first = service.current;
    const rejected = assert.rejects(opening, { status: 410, code: 'companion_closed' });
    await service.close();
    await rejected;
    if (phase === 'prepare') assert.equal(argument.aborted, true);
    assert.equal(first.controllers.size, 0);
    assert.deepEqual(state.released, [first.id]);
    assert.equal(service.current, null);
    assert.deepEqual(shared, []);
    service[phase] = original;
    const { id } = await service.start(options);
    stalled.resolve(original());
    await Promise.resolve();
    assert.deepEqual(shared, [id]);
    assert.equal(service.current.id, id);
    assert.equal(state.calls.length, 0);
  });
}

test('voluntary recap cancels an unfinished question and includes only earlier completed exchanges', async t => {
  const { service, state } = fixture(t);
  const { id } = await service.start({ minutes: 15, deliveryVersion: 2, displayAck: true });
  await service.chat(id, '上一局赢了吗？');
  state.started = Promise.withResolvers();
  state.hang = 'OWNER';
  const abandoned = assert.rejects(service.chat(id, '尚未完成的问题'), { code: 'companion_closed' });
  const { signal } = await state.started.promise;
  const result = await service.stop(id, true);
  await abandoned;
  assert.ok(signal.aborted);
  assert.equal(result.summary, '一起玩了一局。');
  const summary = state.calls.at(-1);
  assert.equal(summary.kind, 'SUMMARY');
  assert.match(summary.text, /上一局/);
  assert.doesNotMatch(summary.text, /尚未完成的问题/);
  assert.deepEqual(state.released, [id]);
  assert.equal(state.saved.length, 1);
});

test('private listener rejects remote addresses and invalid ports before binding', () => {
  for (const options of [{ host: '0.0.0.0' }, { host: 'example.org' }, { port: NaN }, { port: 0 }, { port: 65536 }]) {
    assert.throws(() => listenWithRetry(new EventEmitter(), options), /loopback host|bridge port/);
  }
});

test('private listener keeps the configured address across retries and cancels them on disposal', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const server = new EventEmitter();
  let attempts = 0;
  server.listening = false;
  server.close = () => { server.listening = false; };
  server.listen = (port, host) => {
    assert.equal(host, '127.0.0.1');
    assert.equal(port, 17748);
    if (++attempts < 3) server.emit('error', { code: 'EADDRINUSE' });
    else {
      server.listening = true;
      server.emit('listening');
    }
  };
  const errors = [];
  const listener = listenWithRetry(server, { host: 'localhost', port: 17748, report: code => errors.push(code) });
  assert.equal(listener.status().lastError, 'EADDRINUSE');
  t.mock.timers.tick(999);
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  t.mock.timers.tick(1999);
  assert.equal(attempts, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(listener.status(), { listening: true, lastError: null, retryAt: null });
  assert.equal(errors.length, 2);
  server.close();
  server.emit('error', { code: 'EADDRINUSE' });
  listener.stop();
  t.mock.timers.tick(31_000);
  assert.equal(attempts, 3);
});

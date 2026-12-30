import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Companion, companionRequest } from './service.mjs';

const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const options = { minutes: 60, deliveryVersion: 2, displayAck: true };

async function replay(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const saves = [];
  let answer;
  const service = new Companion({
    context: () => ({ seed: '合成测试', observationSeed: '合成试炼' }),
    persist: (...args) => saves.push(args),
    infer({ kind, text, signal }) {
      calls.push({ kind, text, signal });
      if (kind === 'OBS') return answer;
      return kind === 'SUMMARY' ? '一起看了合成试炼。' : '我看着呢。';
    },
  });
  t.after(() => service.close());
  const { id } = await service.start(options);
  return {
    service, id, calls, saves, grant: service.get(id),
    advance(ms) { now += ms; },
    event(gameEvent, meta = {}, fields = {}) {
      answer = JSON.stringify({ activity: 'game', gameEvent, ...fields });
      return service.observe(id, frame, meta);
    },
    pending(promise) {
      answer = promise;
      return service.observe(id, frame);
    },
    beat(signals) { return service.heartbeat(id, signals); },
    chat(opts) { return service.chat(id, '刚才怎么样？', frame, opts); },
    async post(action, body, headers = {}) {
      const image = action === 'observe';
      if (image) answer = JSON.stringify({ activity: 'game', ...body });
      const request = Readable.from([image ? frame : Buffer.from(JSON.stringify(body))]);
      request.method = 'POST';
      request.headers = { 'content-type': image ? 'image/jpeg' : 'application/json', ...headers };
      return companionRequest(service, request, [null, id, action]);
    },
  };
}

test('three losses and a comeback carry into the next observation, chat and detail without extra turns', async t => {
  const f = await replay(t);
  for (let roundId = 1; roundId <= 3; ++roundId) {
    await f.event('loss', { roundId });
    assert.equal(f.grant.game.losses, roundId);
  }
  await f.event('battle');
  assert.match(f.calls.at(-1).text, /连续失利 3 次/);
  await f.event('win', { roundId: 4 });
  assert.match(f.calls.at(-1).text, /连续失利 3 次，又开了一局/);
  assert.equal(f.grant.game.comeback, 3);
  assert.equal(f.grant.game.losses, 0);
  await f.event('none');
  await f.chat();
  await f.chat({ detail: true });
  assert.deepEqual(f.calls.map(c => c.kind), [...Array(6).fill('OBS'), 'CHAT', 'DETAIL']);
  for (const turn of f.calls.slice(-3)) assert.match(turn.text, /前面失利 3 次后终于赢了/);
  assert.equal(f.beat().say, null);
  assert.equal(f.grant.timeline.some(item => item.kind === 'obs' || item.kind === 'said'), false);
  await f.service.stop(f.id, true);
  assert.equal(f.calls.at(-1).kind, 'SUMMARY');
  assert.doesNotMatch(f.calls.at(-1).text, /本次对局|翻盘|失利/);
  assert.equal(f.saves.length, 1);
});

test('legacy frames require a fresh battle before counting the same result twice', async t => {
  const f = await replay(t);
  await f.event('loss');
  await f.event('none');
  const repeat = await f.event('loss', {}, { note: '再来！', record: '重复', emote: 'worried' });
  assert.equal(repeat.emote, undefined);
  assert.equal(f.beat().say, null);
  assert.deepEqual(f.grant.records, []);
  assert.equal(f.grant.game.losses, 1);
  await f.event('battle');
  await f.event('loss');
  assert.equal(f.grant.game.losses, 2);
  await f.event('win');
  assert.equal(f.grant.game.comeback, 2);
  await f.event('win');
  assert.equal(f.grant.game.comeback, 2);
  await f.event('loss');
  assert.equal(f.grant.game.losses, 1);
  assert.equal(f.grant.game.comeback, 0);
});

test('round IDs only disambiguate outcomes confirmed by game imagery', async t => {
  const f = await replay(t);
  const headers = { 'x-source-epoch': '0', 'x-game-round': '345678' };
  for (const result of [{}, { gameEvent: 'none' }, { gameEvent: 'win', activity: 'watching' },
    { gameEvent: 'loss', activity: 'unknown' }, { gameEvent: 'fake win' }]) {
    await f.post('observe', result, headers);
    assert.equal(f.grant.game, null);
  }
  await f.post('observe', { gameEvent: 'loss' }, headers);
  assert.equal(f.grant.game.roundId, 345678);
  await f.event('battle');
  await f.post('observe', { gameEvent: 'loss' }, headers);
  await f.event('win', { roundId: 345677 });
  assert.equal(f.grant.game.losses, 1);
  assert.equal(f.grant.game.phase, 'battle');
  await f.event('loss', { roundId: 345679 });
  assert.equal(f.grant.game.losses, 2);
  assert.ok(f.calls.every(c => !c.text.includes('34567')));
});

test('reward bursts produce one reaction and never count as wins', async t => {
  const f = await replay(t);
  const reward = () => f.event('reward', {}, { emote: 'cheer' });
  assert.equal((await reward()).emote, 'cheer');
  for (let i = 0; i < 3; ++i) {
    f.advance(9000);
    assert.equal((await reward()).emote, undefined);
  }
  assert.equal(f.grant.game.phase, 'reward');
  f.advance(15000);
  assert.equal((await reward()).emote, 'cheer');
  await f.event('loss');
  assert.equal((await reward()).emote, undefined);
  assert.equal(f.grant.game.losses, 1);
  await f.event('win');
  assert.equal((await reward()).emote, undefined);
  assert.equal(f.grant.game.comeback, 1);
});

test('receipts and cooldown still govern a new high-salience result', async t => {
  const f = await replay(t);
  const outcome = (roundId, note) => f.event('win', { roundId }, { note, salience: 3, emote: 'cheer' });
  await outcome(1, '这招漂亮！');
  const { say } = f.beat();
  assert.equal(say.text, '这招漂亮！');
  assert.equal(f.grant.lastNoteAt, 0);
  f.beat({ feedback: [{ noteId: say.id, action: 'shown' }] });
  assert.ok(f.grant.lastNoteAt > 0);
  f.advance(119999);
  assert.equal((await outcome(2, '再下一城！')).emote, 'cheer');
  assert.equal(f.beat().say, null);
  f.advance(1);
  await outcome(3, '又赢啦！');
  assert.equal(f.beat().say.text, '又赢啦！');
  assert.equal(f.grant.timeline.filter(item => item.kind === 'said').length, 1);
});

test('temporary loss of focus suspends observation and preserves the run, privacy clears it', async t => {
  const f = await replay(t);
  await f.event('loss', {}, { record: '第一关落败' });
  f.beat({ sharedFg: false });
  assert.equal((await f.event('win')).state, 'paused');
  f.beat({ sharedFg: true });
  await f.chat();
  assert.match(f.calls.at(-1).text, /刚才失手了一次/);
  f.beat({ titleSensitive: true });
  f.beat({ titleSensitive: false });
  await f.chat();
  assert.doesNotMatch(f.calls.at(-1).text, /本次对局|第一关落败/);
  await f.event('loss');
  assert.equal((await f.event('win', {}, { sensitive: true })).sensitive, true);
  assert.equal(f.grant.game, null);
  assert.equal(f.beat().sensitive, true);
  assert.equal(f.beat({ titleSensitive: false }).state, 'active');
  await f.chat();
  assert.doesNotMatch(f.calls.at(-1).text, /本次对局/);
});

test('a new source fences old observations, pending speech and stale epochs on all HTTP routes', async t => {
  const f = await replay(t);
  await f.event('win', { sourceEpoch: 0 }, { record: '旧画面', note: '旧句' });
  assert.equal((await f.post('heartbeat', { sourceEpoch: 1 })).say, null);
  await f.post('observe', { gameEvent: 'loss' }, { 'x-source-epoch': '1' });
  assert.doesNotMatch(f.calls.at(-1).text, /本次对局|旧画面/);
  await f.post('chat', { text: '新画面？', sourceEpoch: 2 });
  assert.doesNotMatch(f.calls.at(-1).text, /本次对局|旧画面/);
  const late = Promise.withResolvers();
  const pending = f.pending(late.promise);
  f.beat({ sourceEpoch: 3 });
  assert.equal(f.calls.at(-1).signal.aborted, true);
  late.resolve('{"activity":"game","gameEvent":"win","record":"晚到画面","note":"晚到搭话"}');
  assert.deepEqual(await pending, { state: 'active' });
  assert.equal(f.grant.game, null);
  assert.equal(f.beat().say, null);
  assert.ok(!f.grant.records.includes('晚到画面'));
  const n = f.calls.length;
  await assert.rejects(f.post('heartbeat', { sourceEpoch: 1 }), { status: 409 });
  await assert.rejects(f.post('observe', {}, { 'x-source-epoch': '0' }), { status: 409 });
  await assert.rejects(f.post('chat', { text: '旧问题', sourceEpoch: 1 }), { status: 409 });
  await assert.rejects(f.post('chat', { text: '错误', sourceEpoch: '4' }), { status: 400 });
  await assert.rejects(f.post('observe', {}, { 'x-game-round': '0' }), { status: 400 });
  await assert.rejects(f.post('observe', {}, { 'x-game-round': '7:win' }), { status: 400 });
  assert.equal(f.calls.length, n);
});

test('chat preempts a pending result and the next grant starts fresh', async t => {
  const f = await replay(t);
  await f.event('loss');
  const late = Promise.withResolvers();
  const pending = f.pending(late.promise);
  const aborted = assert.rejects(pending, { status: 409 });
  await f.chat();
  await aborted;
  late.resolve('{"activity":"game","gameEvent":"win"}');
  assert.equal(f.grant.game.phase, 'loss');
  await f.service.stop(f.id, false);
  const { id } = await f.service.start(options);
  await f.service.chat(id, '这局呢？');
  assert.doesNotMatch(f.calls.at(-1).text, /本次对局/);
  assert.deepEqual(f.saves, []);
});

test('ten minutes without a new event expires the run, repeated results do not refresh it', async t => {
  const f = await replay(t);
  await f.event('loss', {}, { record: '合成关卡失败' });
  f.advance(599999);
  await f.event('loss');
  assert.match(f.calls.at(-1).text, /本次对局/);
  f.advance(1);
  await f.chat();
  assert.doesNotMatch(f.calls.at(-1).text, /本次对局|合成关卡失败/);
  assert.equal(f.grant.game, null);
  await f.event('win');
  assert.equal(f.grant.game.comeback, 0);
  await f.event('none', {}, { activity: 'work' });
  assert.equal(f.grant.game, null);
});

test('a comeback carries into the next battle and drops after the next result', async t => {
  const f = await replay(t);
  await f.event('loss');
  await f.event('win');
  await f.event('battle');
  await f.chat();
  assert.match(f.calls.at(-1).text, /失利 1 次后终于赢了，又开了一局/);
  await f.event('loss');
  await f.chat();
  assert.doesNotMatch(f.calls.at(-1).text, /终于赢了/);
});

test('an old receipt remains valid for delivery without carrying speech into a new view', async t => {
  const f = await replay(t);
  await f.event('win', {}, { note: '旧画面的庆祝' });
  const { say } = f.beat();
  f.beat({ sourceEpoch: 1, feedback: [{ noteId: say.id, action: 'shown' }] });
  assert.ok(f.grant.lastNoteAt);
  assert.equal(f.grant.timeline.at(-1).kind, 'said');
  await f.chat({ sourceEpoch: 1 });
  assert.doesNotMatch(f.calls.at(-1).text, /旧画面的庆祝/);
  await f.service.stop(f.id, true);
  assert.match(f.calls.at(-1).text, /旧画面的庆祝/);
});

test('a compressed old game cannot return after expiry but remains in the opt-in timeline', async t => {
  const f = await replay(t);
  for (let i = 0; i < 31; i++) await f.event('none', {}, { record: '合成阶段' + i });
  assert.match(f.grant.digest, /合成阶段14/);
  f.advance(600000);
  await f.chat();
  assert.doesNotMatch(f.calls.at(-1).text, /合成阶段/);
  await f.service.stop(f.id, true);
  assert.match(f.calls.at(-1).text, /合成阶段14/);
});

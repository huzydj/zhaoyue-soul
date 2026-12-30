import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Companion, companionRequest } from './service.mjs';
import { gameStep, ownerClues, recordExchange } from './timeline.mjs';
import { pendingShares } from '@zhaoyue-soul/core/sdk';

const imageBase64 = Buffer.from([255,216,255,217]).toString('base64');
const observations = '本次共享重点\n[00:15] 游戏胜利，挑战完成\n近2分钟画面\n[00:32] 打开地图';
function call(service, id, action, data = {}, options) {
  const request = Readable.from([Buffer.from(JSON.stringify(data))]);
  request.method = 'POST';
  request.headers = { 'content-type': 'application/json; charset=utf-8' };
  return companionRequest(service, request, [,id,action], options);
}
async function scenario(t, { hub = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fish-share-test-'));
  const f = { now: Date.now(), saved: [], calls: [], user: 'fixture', dir, contexts: [] };
  f.owner = { ownerId: 'user:master', channelId: 'private:fixture', bindingId: 1 };
  const save = (...args) => { if (f.fail) throw Error('save failed'); f.saved.push(args); };
  if (hub) {
    f.user = '';
    f.binding = { status: 'active', id: 7, channel_id: 'owner:master', session_id: 'main-fixture' };
    f.owner = { ownerId: 'user:master', channelId: 'owner:master', bindingId: 7, sessionId: 'main-fixture' };
  }
  f.store = { dir, master: () => f.user, binding: hub ? () => f.binding : undefined, now: () => f.now, save };
  const pending = f.pending = pendingShares(f.store);
  const service = f.service = new Companion({ pending, persist: save,
    context(goal, question) {
      f.contexts.push(question);
      return { ...f.owner, stableSeed: '固定人格', seed: '固定人格\n私聊背景' + f.contexts.length };
    },
    canRemember: () => !f.revoked,
    infer(request) {
      f.calls.push(request);
      if (f.sensitive && request.kind === 'OBS') return '{"sensitive":true}';
      if (f.skip && request.kind === 'SUMMARY') return '{"seen":"","talked":""}';
      if (request.kind === 'OBS') return '{"activity":"game","record":"打开地图"}';
      if (request.kind === 'SUMMARY') {
        if (f.noModel) throw Error('simulated');
        return '{"seen":"挑战完成后打开地图","talked":"主人问了新路线"}';
      }
      return '一起看新路线。';
    }
  });
  t.after(async () => { await service.close(); pending.close(); rmSync(dir, { force:true, recursive:true }); });
  const start = await call(service, null, null, { minutes:15, deliveryVersion:2, displayAck:true, localObservation:true });
  assert.equal(start.pendingDays, 7);
  f.id = start.id;
  f.post = (action, data, options) => call(service, start.id, action, data, options);
  return f;
}

test('owner clues keep the full local snapshot alongside game state and recent timeline entries', async t => {
  const f = await scenario(t);
  const grant = f.service.current;
  const snapshot = ['本次共享重点', '[00:15] 精彩过关' + '星'.repeat(440),
    '近30分钟摘要', '[04:15] 寻找新路线' + '月'.repeat(520),
    '近2分钟画面', '[12:00] ' + '云'.repeat(870) + '打开地图'].join('\n');
  await f.post('heartbeat', { observations: snapshot });
  gameStep(grant, 'game', 'win');
  for (let i = 0; i < 4; i++)
    recordExchange(grant, '预设问题' + i, '答复' + i + '光'.repeat(510), false);
  const clues = ownerClues(grant);
  assert.ok(clues.recent.includes(snapshot));
  assert.equal(clues.observationChars, snapshot.length);
  assert.equal(clues.observationTruncated, false);
  assert.match(clues.recent, /本次对局.*赢了/);
  assert.ok(clues.timelineTruncated);
  const tail = clues.recent.split(snapshot + '\n')[1];
  assert.ok(tail.length <= 1400);
  assert.equal(clues.timelineChars, tail.length);
  assert.match(tail, /^-\d/);
  assert.match(tail, /答复3/);
  assert.doesNotMatch(tail, /答复0/);
});

test('snapshot overflow preserves leading highlights, a replacement or source change clears old counts', async t => {
  const f = await scenario(t);
  const grant = f.service.current;
  const empty = { recent: '', observationChars: 0, observationTruncated: false,
    timelineChars: 0, timelineTruncated: false };
  recordExchange(grant, '手动提问', '已在主会话', true);
  assert.deepEqual(ownerClues(grant), empty);
  const long = '本次共享重点\n队友抵达'.padEnd(1999, '云') + '🪁' + '花'.repeat(250);
  await f.post('heartbeat', { observations: long });
  const clues = ownerClues(grant);
  assert.equal(clues.observationTruncated, true);
  assert.equal(clues.observationChars, 1999);
  assert.equal(clues.recent, long.slice(0, 1999));
  await f.post('heartbeat', { observations: '新线索 https://example.invalid/a' });
  assert.deepEqual(ownerClues(grant), { ...empty, recent: '新线索', observationChars: 3 });
  await f.post('heartbeat', { observations: long });
  await f.post('heartbeat', { sourceEpoch: 1 });
  assert.deepEqual(ownerClues(grant), empty);
  await f.post('heartbeat', { titleSensitive: true, observations: long });
  assert.deepEqual(ownerClues(grant), empty);
  await f.post('heartbeat', { titleSensitive: false, observations: '切换后' });
  assert.equal(ownerClues(grant).recent, '切换后');
});

test('local text never calls Astra on heartbeats, observes and chat refresh cue, only manual chat has history', async t => {
  const f = await scenario(t);
  f.service.heartbeat(f.id, { observations });
  assert.equal(f.calls.length, 0);
  await f.post('observe', { imageBase64, observations });
  assert.equal(f.calls[0].kind, 'OBS');
  assert.match(f.calls[0].text, /挑战完成/);
  assert.match(f.calls[0].text, /私聊背景2/);
  assert.equal(f.calls[0].userText, undefined);
  await f.post('chat', { imageBase64, historyImageBase64: imageBase64, observations, text:'刚才呢？' });
  assert.deepEqual(f.contexts, [undefined, undefined, '刚才呢？']);
  assert.match(f.calls[1].text, /私聊背景3/);
  assert.match(f.calls[1].text, /挑战完成/);
  assert.equal(f.calls[1].userText, '刚才呢？');
  assert.ok(f.calls[1].historyJpeg);
  await assert.rejects(f.post('chat', { historyImageBase64:imageBase64, text:'旧图' }), {code:'invalid_image'});
  await f.post('chat', { text:'下一轮', sourceEpoch:1 });
  assert.doesNotMatch(f.calls[2].text, /挑战完成/);
  const saved = await f.post('stop', { remember:true });
  assert.equal(saved.remembered, true);
  assert.match(saved.summary, /挑战完成.*\n.*新路线/);
  const summary = f.calls.at(-1);
  assert.doesNotMatch(summary.text + summary.system, /私聊背景|固定人格/);
  assert.match(summary.text, /挑战完成/);
  assert.equal(summary.jpeg, undefined);
  assert.equal(f.saved.length, 1);
  assert.equal(f.pending.list().length, 0);
});

test('sensitive ruling prevents a rejected observation resurfacing at stop', async t => {
  const f = await scenario(t);
  f.sensitive = true;
  await f.post('heartbeat', { observations });
  const result = await f.post('observe', { imageBase64, observations });
  assert.ok(result.sensitive);
  await f.post('stop', { pending:true, observations });
  assert.deepEqual(f.pending.list(), []);
});

test('intentional empty summary never falls back to quoted private text', async t => {
  const f = await scenario(t);
  f.skip = true;
  await f.post('chat', {text:'无实际信息'});
  assert.equal((await f.post('stop', { remember:true, observations })).remembered, false);
  assert.equal(f.saved.length, 0);
});

test('manual save includes observation-only content even when summarizer unavailable', async t => {
  const f = await scenario(t);
  f.noModel = true;
  const saved = await f.post('stop', { remember:true, observations });
  assert.equal(saved.remembered, true);
  assert.match(saved.summary, /挑战完成/);
  assert.doesNotMatch(saved.summary, /对话摘记/);
  assert.equal(f.saved.length, 1);
});

for (const reason of ['locked','expired','disconnected','lease_lost','closed']) {
  test('interruption staged once, confirm is private and idempotent: ' + reason, async t => {
    const f = await scenario(t);
    await f.post('heartbeat', { observations: observations + '\n[00:39] 验证码 808012 https://example.invalid/a' });
    await f.post('chat', { text:'看看路线' });
    const result = reason === 'lease_lost' || reason === 'expired'
      ? await f.service.stop(f.id, false, reason)
      : await f.post('stop', { remember:false, pending:true, reason });
    assert.equal(result.pending, true);
    assert.equal((await f.post('stop', { pending:true, reason })).pending, true);
    assert.equal(f.saved.length, 0);
    assert.equal(f.calls.length, 1);
    const [item] = f.pending.list();
    assert.equal(item.expiresAt - item.endedAt, 7 * 86400000);
    assert.match(item.summary, /挑战完成.*\n.*看看路线/);
    const file = join(f.dir, f.id + '.json');
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
    assert.doesNotMatch(readFileSync(file,'utf8'), /808012|example.invalid|私聊背景|imageBase64|private:fixture/);
    f.user = 'someoneElse';
    assert.deepEqual(f.pending.list(), []);
    assert.equal(f.pending.decide(f.id, 'accept'), false);
    f.user = 'fixture';
    f.fail = true;
    assert.throws(() => f.pending.decide(f.id, 'accept'));
    assert.equal(f.pending.list().length, 1);
    f.fail = false;
    assert.equal(f.pending.decide(f.id, 'accept'), true);
    assert.equal(f.pending.decide(f.id, 'accept'), false);
    assert.equal(f.saved.length, 1);
    assert.equal(f.saved[0][2], item.summary);
    assert.deepEqual(readdirSync(f.dir), []);
  });
}

test('pending recap follows the hub through restart and QQ changes, never another binding', async t => {
  const f = await scenario(t, { hub:true });
  const { pending } = await f.post('stop', { pending:true, reason:'locked', observations });
  assert.equal(pending, true);
  const [item] = f.pending.list();
  assert.equal(item.id, f.id);
  assert.doesNotMatch(readFileSync(join(f.dir, f.id + '.json'), 'utf8'), /main-fixture|owner:master/);
  f.pending.close();
  const reopened = pendingShares(f.store);
  t.after(() => reopened.close());
  for (const user of ['101', '202', '']) {
    f.user = user;
    assert.deepEqual(reopened.list(), [item]);
  }
  const original = f.binding;
  for (const binding of [null, {...original, status:'retired'}, {...original, id:8}, {...original, session_id:'other'}]) {
    f.binding = binding;
    assert.deepEqual(reopened.list(), []);
    assert.equal(reopened.decide(f.id, 'accept'), false);
    assert.throws(() => reopened.stage(f.owner, f.id, 'stale', { reason:'closed', startedAt:f.now }));
  }
  f.binding = original;
  assert.equal(reopened.decide(f.id, 'discard'), true);
  assert.equal(reopened.decide(f.id, 'accept'), false);
  assert.deepEqual(f.saved, []);
});

for (const bound of [true, false]) {
  test(`legacy QQ recap requires the original account ${bound ? 'after binding' : 'while choosing a hub'}`, async t => {
    const f = await scenario(t);
    await f.post('stop', { pending:true, reason:'closed', observations });
    f.pending.close();
    const row = bound ? { status:'active', id:1, channel_id:'owner:master', session_id:'upgraded' } : null;
    const active = pendingShares({ ...f.store, binding:() => row });
    t.after(() => active.close());
    for (const user of ['someoneElse', '']) {
      f.user = user;
      assert.deepEqual(active.list(), []);
      assert.equal(active.decide(f.id, 'accept'), false);
    }
    f.user = 'fixture';
    assert.equal(active.list().length, 1);
    assert.throws(() => active.stage(f.owner, f.id, 'stale', { reason:'closed', startedAt:f.now }));
    assert.ok(active.decide(f.id, 'accept'));
    assert.equal(active.decide(f.id, 'accept'), false);
    assert.equal(f.saved.length, 1);
  });
}

test('expiry checked at the boundary even without cleanup tick, cannot revive', async t => {
  const f = await scenario(t);
  await f.post('stop', { pending:true, reason:'locked', observations });
  f.now += 7 * 86400000 - 1;
  assert.equal(f.pending.list().length, 1);
  f.now++;
  assert.equal(f.pending.decide(f.id, 'accept'), false);
  assert.deepEqual(readdirSync(f.dir), []);
  assert.equal(f.saved.length, 0);
});

test('late discard wins after server expiry', async t => {
  const f = await scenario(t);
  await f.post('heartbeat', { observations });
  await f.service.stop(f.id, false, 'expired');
  assert.equal(f.pending.list().length, 1);
  await f.post('stop', { remember:false });
  assert.deepEqual(f.pending.list(), []);
  assert.equal(f.saved.length, 0);
});

test('a stopped client cannot send late clues or questions into a new share', async t => {
  const f = await scenario(t);
  await f.post('heartbeat', { observations, sourceEpoch: 1 });
  await f.post('stop', { remember: false });
  const next = await call(f.service, null, null, {
    minutes: 15, deliveryVersion: 2, displayAck: true, localObservation: true,
  });
  const closed = { status: 410, code: 'companion_closed' };
  await assert.rejects(f.post('heartbeat', { sourceEpoch: 2, observations: '迟到的记录' }), closed);
  await assert.rejects(f.post('chat', { sourceEpoch: 2, text: '旧问题', imageBase64, observations }), closed);
  assert.equal(f.calls.length, 0);
  await call(f.service, next.id, 'chat', { text: '新问题', imageBase64, sourceEpoch: 0 });
  assert.equal(f.calls.length, 1);
  assert.doesNotMatch(f.calls[0].text, /挑战完成|迟到的记录|旧问题/);
});

test('panel discard never writes memory', async t => {
  const f = await scenario(t);
  await f.post('stop', { pending:true, observations });
  assert.equal(f.pending.decide(f.id, 'discard'), true);
  assert.equal(f.pending.decide(f.id, 'accept'), false);
  assert.deepEqual(f.saved, []);
});
for (const mode of ['empty','revoked','discard','disabled']) {
  test('no pending draft or long-term write: ' + mode, async t => {
    const f = await scenario(t);
    if (mode !== 'empty') await f.post('heartbeat', { observations });
    f.revoked = mode === 'revoked';
    await f.post('stop', { remember:false, pending:mode !== 'discard' }, {forceDiscard:mode === 'disabled'});
    assert.deepEqual(f.saved, []);
    assert.deepEqual(f.pending.list(), []);
    assert.equal(f.calls.length, 0);
  });
}
test('rebound owner cannot inject new conversations or save stale ones', async t => {
  const f = await scenario(t);
  f.owner.bindingId = 2;
  await assert.rejects(f.post('chat', { text:'问题' }), { code:'companion_busy' });
  assert.equal(f.calls.length, 0);
});

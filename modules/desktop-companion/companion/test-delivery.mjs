import assert from 'node:assert/strict';
import test from 'node:test';
import { Companion } from './service.mjs';

const line = '这次弯心走得真漂亮！';

async function fixture(t, legacy = false, reply = '收到。', displayAck = false) {
  // Advance the policy clock without sleeping or firing the lease timer.
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let observation;
  const prompts = [];
  const service = new Companion({
    context: () => ({ seed: 'synthetic' }),
    persist: () => assert.fail('unexpected persistence'),
    infer({ kind, text }) {
      prompts.push(text);
      return kind === 'OBS' ? JSON.stringify(observation) : reply;
    },
    mainChat({ context }) {
      prompts.push(context);
      return reply;
    },
  });
  t.after(() => service.close());
  const opened = await service.start({ minutes: 60, deliveryVersion: legacy ? undefined : 2, displayAck });
  const { id } = opened;
  const grant = service.get(id);
  return {
    opened, grant, prompts,
    advance(ms) { now += ms; },
    observe(overrides = {}) {
      observation = {
        activity: 'game', record: '', note: line, salience: 2, emote: 'cheer', sensitive: false, ...overrides,
      };
      return service.observe(id, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    },
    beat: signals => service.heartbeat(id, signals),
    chat: (text = '刚才怎么样？', image) => service.chat(id, text, image),
    said: () => grant.timeline.filter(item => item.kind === 'said').map(item => item.text),
  };
}

test('v2 delivers a line and its emote together exactly once on heartbeat', async t => {
  const f = await fixture(t);
  assert.equal(f.opened.deliveryVersion, 2);
  assert.equal(f.opened.displayAck, undefined);
  const tokens = f.grant.tokens;
  const result = await f.observe();
  assert.ok(!result.note && !result.emote);
  assert.equal(f.grant.tokens, tokens);
  assert.deepEqual(f.said(), []);
  const { say } = f.beat();
  assert.ok(say.id);
  assert.equal(say.text, line);
  assert.equal(say.emote, 'cheer');
  assert.equal(say.ttlMs, undefined);
  assert.equal(f.beat().say, null);
  assert.deepEqual(f.said(), [line]);
  assert.ok(f.grant.tokens < tokens);
  await f.chat();
  assert.ok(f.prompts.at(-1).includes(line));
});

test('legacy observe delivers text directly without v2 negotiation', async t => {
  const f = await fixture(t, true, undefined, true);
  assert.equal(f.opened.deliveryVersion, undefined);
  assert.equal(f.opened.displayAck, undefined);
  const result = await f.observe();
  assert.equal(result.note, line);
  assert.equal(result.emote, 'cheer');
  await f.observe({ note: '' });
  assert.equal(f.beat().say, null, 'observe already delivered the line');
  assert.deepEqual(f.said(), [line]);
});

test('displayAck reserves one line without spending until shown, including a delayed heartbeat', async t => {
  const f = await fixture(t, false, undefined, true);
  assert.equal(f.opened.displayAck, true);
  await f.observe();
  f.advance(6100);
  const { say } = f.beat();
  assert.equal(say.ttlMs, 900);
  const tokens = f.grant.tokens;
  assert.deepEqual(f.said(), []);
  assert.equal(f.grant.lastNoteAt, 0);
  assert.equal(f.beat().say, null);
  const shown = { noteId: say.id, action: 'shown' };
  const dismissed = { ...shown, action: 'dismissed', afterMs: 440 };
  f.advance(3500);
  f.beat({ feedback: [null, { ...shown, noteId: 'unknown' }, dismissed] });
  assert.deepEqual(f.said(), []);
  assert.equal(f.grant.tokens, tokens);
  assert.equal(f.grant.refillMultiplier, 1);
  for (let i = 0; i < 2; i++) {
    f.beat({ feedback: [shown, shown, dismissed, { ...shown, action: 'replied' }] });
  }
  assert.deepEqual(f.said(), [line]);
  assert.equal(f.grant.tokens, tokens - 1);
  assert.equal(f.grant.refillMultiplier, 2);
  await f.chat();
  assert.ok(f.prompts.at(-1).includes(line));
});

for (const action of ['suppressed', 'expired']) {
  test('displayAck ' + action + ' is terminal and never enters conversation', async t => {
    const f = await fixture(t, false, undefined, true);
    await f.observe();
    const { say } = f.beat();
    const tokens = f.grant.tokens;
    const feedback = [action, 'shown', 'replied'].map(action => ({ noteId: say.id, action }));
    f.beat({ feedback });
    assert.equal(f.grant.tokens, tokens);
    assert.deepEqual(f.said(), []);
    await f.observe();
    assert.equal(f.beat().say, null);
    await f.observe({ note: '这是另一个场景。' });
    assert.ok(f.beat().say);
    await f.chat();
    assert.ok(!f.prompts.at(-1).includes(line));
  });
}

test('displayAck lost receipt is neither replayed nor remembered, even after the grace period', async t => {
  const f = await fixture(t, false, undefined, true);
  await f.observe();
  const { say } = f.beat();
  const another = '新的一圈。';
  f.advance(20_000);
  f.beat({ feedback: [{ noteId: say.id, action: 'shown' }] });
  await f.observe({ note: another });
  assert.equal(f.beat().say, null);
  f.advance(100_000);
  await f.observe();
  assert.equal(f.beat().say, null);
  await f.observe({ note: another });
  assert.equal(f.beat().say.text, another);
  assert.equal(f.grant.lastNoteAt, 0);
  await f.chat();
  assert.deepEqual(f.said(), []);
  assert.ok(!f.prompts.at(-1).includes(line));
});

test('displayAck bounded offer history, replied credits only once and only after shown', async t => {
  const f = await fixture(t, false, undefined, true);
  for (let i = 0; i < 20; i++) {
    await f.observe({ note: '场景 ' + i });
    const { say } = f.beat();
    const feedback = [{ noteId: say.id, action: 'suppressed' }];
    f.beat({ feedback });
  }
  assert.equal(f.grant.offers.length, 6);
  await f.observe();
  const { say } = f.beat();
  const feedback = ['shown', 'replied'].map(action => ({ noteId: say.id, action }));
  const tokens = f.grant.tokens;
  f.beat({ feedback });
  f.beat({ feedback });
  assert.equal(f.grant.tokens, tokens);
  assert.deepEqual(f.said(), [line]);
});

test('v2 silent emotes supersede outdated speech and labels never become dialogue', async t => {
  const f = await fixture(t);
  await f.observe();
  for (const note of ['', 'game', 'watching', 'work', 'study', 'other', 'unknown', '[PASS]']) {
    const result = await f.observe({ note, emote: 'curious' });
    assert.equal(result.emote, 'curious');
    assert.ok(!result.note);
    assert.equal(f.beat().say, null);
  }
  assert.ok(!(await f.observe({ note: '', emote: 'invalid' })).emote);
  assert.deepEqual(f.said(), []);
});

for (const [reason, interrupt] of [
  ['sensitive title', f => f.beat({ titleSensitive: true })],
  ['background window', f => f.beat({ sharedFg: false })],
  ['long idle', f => f.beat({ idleSec: 600 })],
  ['user question', f => f.chat()],
  ['expiry', f => f.advance(7_000)],
]) {
  test('v2 drops pending speech without spending cooldown after ' + reason, async t => {
    const f = await fixture(t);
    await f.observe();
    const response = await interrupt(f);
    assert.ok(!response?.say);
    assert.equal(f.beat({ titleSensitive: false, sharedFg: true, idleSec: 0 }).say, null);
    assert.deepEqual(f.said(), []);
    assert.ok(!f.prompts.at(-1).includes(line));
    await f.observe();
    assert.equal(f.beat().say?.text, line);
  });
}

test('snooze removes a queued line and prevents model calls until it ends', async t => {
  const f = await fixture(t);
  await f.observe();
  const muted = f.beat({ snoozeMinutes: 30 });
  assert.equal(muted.say, null);
  assert.equal(muted.observeHint.paused, true);
  f.advance(30 * 60_000 - 1);
  assert.equal((await f.observe()).state, 'paused');
  assert.equal(f.prompts.length, 1);
  f.advance(1);
  assert.equal(f.beat().say, null);
  await f.observe();
  assert.equal(f.beat().say?.text, line);
});

test('normal cooldown and normalized dedupe apply even to high salience turns', async t => {
  const f = await fixture(t);
  async function attempt(note) {
    await f.observe({ note, salience: 3 });
    return f.beat().say;
  }
  const second = '这圈刷新纪录啦。';
  assert.equal((await attempt(line)).text, line);
  f.advance(119_999);
  assert.equal(await attempt(second), null);
  f.advance(1);
  assert.equal((await attempt(second)).text, second);
  f.advance(120_000);
  assert.equal(await attempt('这次弯心 走得真漂亮～'), null);
  assert.deepEqual(f.said(), [line, second]);
});

test('fullscreen game observations use ordinary speech cost and cooldown', async t => {
  const f = await fixture(t);
  f.beat({ fullscreen: true });
  const before = f.grant.tokens;
  await f.observe({ activity: 'game', salience: 2 });
  assert.equal(f.beat({ fullscreen: true }).say?.text, line);
  assert.equal(f.grant.tokens, before - 1);
  await f.observe({ note: '下一圈开始了！', salience: 3 });
  assert.equal(f.beat().say, null);
  assert.deepEqual(f.said(), [line]);
});

test('entering fullscreen does not block an already queued line', async t => {
  const f = await fixture(t);
  await f.observe({ activity: 'watching' });
  assert.equal(f.beat({ fullscreen: true }).say?.text, line);
  assert.equal(f.beat({ fullscreen: false }).say, null);
});

test('typing and snooze still suppress high salience speech in fullscreen', async t => {
  const f = await fixture(t);
  f.beat({ fullscreen: true, typing: true });
  await f.observe({ salience: 3 });
  assert.equal(f.beat({ typing: false }).say, null);
  await f.observe({ salience: 3 });
  assert.equal(f.beat({ snoozeMinutes: 30 }).say, null);
  assert.equal((await f.observe()).state, 'paused');
  assert.deepEqual(f.said(), []);
});

test('an observation crossing a pause and resume cannot deliver or record stale content', async t => {
  const f = await fixture(t);
  const pending = f.observe({ record: 'old scene' });
  f.beat({ titleSensitive: true });
  f.beat({ titleSensitive: false });
  const result = await pending;
  assert.ok(!result.note && !result.emote);
  assert.equal(f.beat().say, null);
  assert.deepEqual(f.grant.records, []);
});

test('model privacy flag drops prior speech and warns at least once before resuming', async t => {
  const f = await fixture(t);
  await f.observe();
  const result = await f.observe({ sensitive: true, note: 'do not say', record: 'do not store' });
  assert.equal(result.sensitive, true);
  assert.throws(() => f.chat('别发这张图', Buffer.from('frame')), { status: 409, code: 'companion_sensitive' });
  assert.equal(result.state, 'paused');
  assert.ok(!result.note && !result.emote);
  const warning = f.beat({ titleSensitive: false });
  assert.equal(warning.sensitive, true);
  assert.equal(warning.observeHint.paused, true);
  assert.equal(warning.say, null);
  const clear = f.beat({ titleSensitive: false });
  assert.equal(clear.sensitive, false);
  assert.equal(clear.say, null);
  assert.equal(clear.state, 'active');
  assert.deepEqual(f.grant.records, []);
  await f.chat();
  assert.doesNotMatch(f.prompts.at(-1), /do not say|do not store/);
  assert.deepEqual(f.said(), []);
});

test('a recent exchange survives a long stretch of scene changes', async t => {
  const f = await fixture(t);
  await f.chat('下次记得提醒我先换雨胎');
  for (let i = 0; i < 34; i++) await f.observe({ note: '', record: '场景 ' + i });
  assert.match(f.prompts.at(-1), /下次记得提醒我先换雨胎/);
  await f.chat();
  // The original manual exchange lives in the DSH conversation. Avoid duplicating it in extra context.
  assert.doesNotMatch(f.prompts.at(-1), /下次记得提醒我先换雨胎/);
});

test('gesture metadata stays out of visible answers and the shared timeline', async t => {
  const f = await fixture(t, false, '[cheer] 这次过啦！');
  assert.deepEqual(await f.chat(), { answer: '这次过啦！', emote: 'cheer' });
  assert.equal(f.grant.timeline.at(-1).text, '这次过啦！');
});

test('v2 uses an explicit voice cue for the avatar without overriding a different action', async t => {
  const f = await fixture(t, false, '【语气：害羞】这次过啦！');
  assert.deepEqual(await f.chat(), { answer: '这次过啦！', emote: 'amused',
    expression: { emotion: 'amused', intensity: .5, gesture: 'shy', mood: 'shy' } });
  assert.equal(f.grant.timeline.at(-1).text, '这次过啦！');
});

test('explicit neutral action takes priority over an inferred expression', async t => {
  const f = await fixture(t, false, '[neutral] 【语气：开心】收到。');
  assert.deepEqual(await f.chat(), { answer: '收到。', emote: 'neutral' });
});

test('legacy shares keep a plain answer even with a voice direction', async t => {
  const f = await fixture(t, true, '【语气：开心】收到。');
  assert.deepEqual(await f.chat(), { answer: '收到。' });
});

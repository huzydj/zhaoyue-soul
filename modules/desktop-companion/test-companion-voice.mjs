import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { serverFor } from './bridge.mjs';
import { Companion } from './companion/service.mjs';
import { DesktopVoice } from './voice.mjs';

const pcm = Buffer.from([0, 0, 1, 0]);
const frame = Buffer.from([255, 216, 255, 217]);

// Invoke the real HTTP handler with an in-memory stream. No listener or TTS provider.
async function fixture(t, voice = true) {
  const db = new DatabaseSync(':memory:');
  const bridge = { db, enabled: () => true };
  const runs = [], turns = [];
  const model = {
    getConfig: () => ({ enabled: true, ttsProvider: 'stepfun', ttsModel: 'stepaudio-3-tts', stepExpressive: true, maxChars: 60 }),
    availableQuota: () => 4, readyFor: () => true,
    async streamStepfun(parts, { signal, onAudio, onComplete, expressive, instruction }) {
      let text = '';
      const scripts = [];
      for await (const part of parts) { text += part.text; scripts.push(part.script ?? null); }
      runs.push({ text, signal, expressive, instruction, scripts });
      model.started?.resolve();
      if (model.wait) await model.wait.promise;
      await onAudio(pcm);
      return onComplete();
    },
  };
  const service = new Companion({
    context: () => ({ seed: 'mock', observationSeed: 'observer' }),
    canRemember: () => bridge.enabled(),
    persist: () => assert.fail('No implicit summary'),
    infer(request) {
      turns.push(request);
      if (request.kind === 'OBS') return JSON.stringify({ activity: 'game', note: '打得漂亮！' });
      return model.chat?.promise ?? '[cheer] 这局赢啦！';
    },
  });
  const desktop = new DesktopVoice(bridge, model);
  const server = serverFor(bridge, 'desktop', desktop, service, 'room');
  const [handle] = server.listeners('request');
  t.after(async () => {
    model.wait?.resolve();
    await service.close();
    assert.equal(db.prepare('SELECT count(*) AS n FROM voice_audio').get().n, 0);
    db.close();
  });
  let id;
  async function post(action, body, token = 'desktop', response = new EventEmitter()) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    req.url = '/v1/companion/' + (action === 'start' ? 'start' : id + '/' + action);
    req.headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    response.writeHead = (status, headers) => Object.assign(response, { status, headers });
    response.end = bytes => { response.data = typeof bytes === 'string' ? JSON.parse(bytes) : bytes; };
    await handle(req, response);
    return response;
  }
  const start = await post('start', { minutes: 15, deliveryVersion: 2, displayAck: true, voice });
  assert.equal(start.status, 200);
  assert.equal(start.data.voice, voice || undefined);
  id = start.data.id;
  return {
    id, db, service, bridge, model, turns, runs, post,
    ask: async (extra = {}) => (await post('chat', { text: '这一局呢？', ...extra })).data,
    speak: (voiceId, sourceEpoch = 0) => post('voice', { voiceId, sourceEpoch }),
    beat: data => service.heartbeat(id, data),
    remark: async () => {
      await service.observe(id, frame);
      return service.heartbeat(id).say;
    },
  };
}

test('only the negotiated desktop can redeem a current answer, with PCM and no replay cache', async t => {
  const f = await fixture(t);
  const { voiceId, answer } = await f.ask();
  assert.ok(voiceId);
  const body = { voiceId, sourceEpoch: 0 };
  assert.equal((await f.post('voice', body, 'room')).status, 401);
  assert.equal((await f.post('voice', { ...body, text: '外部文本' })).status, 400);
  assert.equal((await f.speak('not-an-answer')).status, 409);
  assert.equal((await f.speak(voiceId, 2)).status, 409);
  assert.equal(f.runs.length, 0);
  const audio = await f.speak(voiceId);
  assert.equal(audio.status, 200);
  assert.equal(audio.headers['Content-Type'], 'audio/pcm');
  assert.equal(audio.headers['Cache-Control'], 'no-store');
  assert.deepEqual(audio.data, pcm);
  assert.equal(f.runs[0].text, answer);
  assert.equal((await f.speak(voiceId)).status, 409);
  f.beat({ sharedFg: false });
  assert.equal((await f.speak((await f.ask({ detail: true })).voiceId)).status, 200);
  assert.equal(f.turns.at(-1).kind, 'DETAIL');
  assert.equal(f.runs.length, 2);
});

test('an older client does not receive voice IDs', async t => {
  const f = await fixture(t, false);
  assert.deepEqual(await f.ask(), { answer: '这局赢啦！', emote: 'cheer' });
  assert.equal((await f.speak((await f.remark()).id)).status, 503);
  assert.equal(f.runs.length, 0);
});

test('a displayed remark can speak immediately without inventing a shown receipt', async t => {
  const f = await fixture(t);
  const { id, text } = await f.remark();
  assert.equal((await f.speak(id)).status, 200);
  assert.equal(f.runs[0].text, text);
  assert.equal(f.service.get(f.id).lastNoteAt, 0);
  f.beat({ feedback: [{ noteId: id, action: 'shown' }] });
  assert.ok(f.service.get(f.id).lastNoteAt > 0);
  assert.equal((await f.speak(id)).status, 409);
});

test('suppressed remarks, old answers and expired clips cannot be synthesized', async t => {
  const f = await fixture(t);
  const { id } = await f.remark();
  f.beat({ feedback: [{ noteId: id, action: 'suppressed' }] });
  assert.equal((await f.speak(id)).status, 409);
  const first = await f.ask();
  const second = await f.ask();
  assert.equal((await f.speak(first.voiceId)).status, 409);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 31000);
  assert.equal((await f.speak(second.voiceId)).status, 409);
  assert.equal(f.runs.length, 0);
});

for (const [event, interrupt] of Object.entries({
  question: f => f.ask(),
  source: f => f.beat({ sourceEpoch: 1 }),
  sensitive: f => f.beat({ titleSensitive: true }),
  mute: f => f.beat({ snoozeMinutes: 30 }),
  stop: f => f.service.stop(f.id, false),
  disconnect: (f, response) => response.emit('close'),
})) {
  test('ongoing speech is cancelled on ' + event, async t => {
    const f = await fixture(t);
    const { voiceId } = await f.ask();
    f.model.wait = Promise.withResolvers();
    f.model.started = Promise.withResolvers();
    const response = new EventEmitter();
    const run = f.post('voice', { voiceId, sourceEpoch: 0 }, 'desktop', response);
    await f.model.started.promise;
    assert.equal((await f.speak(voiceId)).status, 409);
    await interrupt(f, response);
    assert.equal(f.runs[0].signal.aborted, true);
    assert.equal((await run).status, 409);
    f.model.wait.resolve();
    assert.equal(f.runs.length, 1);
  });
}

test('old binding, paused grant, quota failure and timeout return no audio', async t => {
  const f = await fixture(t);
  const { voiceId } = await f.ask();
  f.service.canRemember = () => false;
  assert.equal((await f.speak(voiceId)).status, 409);
  f.service.canRemember = () => true;
  f.beat({ titleSensitive: true });
  assert.equal((await f.ask()).voiceId, undefined);
  f.beat({ titleSensitive: false });
  f.model.availableQuota = f.model.quotaLeft = () => 0;
  assert.equal((await f.speak((await f.ask()).voiceId)).status, 429);
  assert.equal(f.runs.length, 0);
  f.model.availableQuota = () => 2;
  const timeout = new AbortController();
  const latest = await f.ask();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  f.model.wait = Promise.withResolvers();
  f.model.started = Promise.withResolvers();
  const run = f.speak(latest.voiceId);
  await f.model.started.promise;
  timeout.abort();
  assert.equal((await run).status, 504);
});

test('only the current handwritten question supplies a tool request and source changes invalidate it', async t => {
  const f = await fixture(t);
  await f.remark();
  assert.equal(f.turns[0].userText, undefined);
  f.model.chat = Promise.withResolvers();
  const pending = f.service.chat(f.id, '只看这个', frame, { detail: true });
  const request = f.turns.at(-1);
  assert.equal(request.userText, '只看这个');
  assert.equal(request.validate(), true);
  f.beat({ sourceEpoch: 1 });
  assert.equal(request.validate(), false);
  f.model.chat.resolve('看见了。');
  await assert.rejects(pending, { status: 409 });
  assert.equal(f.service.get(f.id).speech, null);
});

test('companion strips voice markup from visible answer while forwarding expressive instruction and <cot> to TTS', async t => {
  const f = await fixture(t);
  f.model.chat = { promise: Promise.resolve('[amused] 【语气：俏皮带笑】<cot text=轻笑>这招不错，</cot>差点看花眼。') };
  const res = await f.ask();
  assert.equal(res.emote, 'amused');
  assert.equal(res.answer, '这招不错，差点看花眼。');
  assert.ok(!res.answer.includes('【语气') && !res.answer.includes('<cot'));
  const audio = await f.speak(res.voiceId);
  assert.equal(audio.status, 200);
  assert.equal(f.runs.at(-1).expressive, true);
  assert.equal(f.runs.at(-1).instruction, '俏皮带笑');
  assert.deepEqual(f.runs.at(-1).scripts[0].spans, [
    { cue: '轻笑', text: '这招不错，' },
    { cue: '', text: '差点看花眼。' },
  ]);
});

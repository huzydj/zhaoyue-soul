import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Bridge, serverFor } from './bridge.mjs';
import { voiceHealthTargets } from './index.mjs';
import { DesktopVoice } from './voice.mjs';
import { VoiceService, pcmToMp3, voiceConfig } from '@zhaoyue-soul/core/sdk';

const directory = mkdtempSync(join(tmpdir(), 'desktop-pet-voice-'));
const receipts = join(directory, 'receipts.sqlite');
{
  const db = new DatabaseSync(receipts);
  db.exec("CREATE TABLE voice_audio (key TEXT PRIMARY KEY, audio BLOB NOT NULL); INSERT INTO voice_audio VALUES ('legacy', x'49443330')");
  db.close();
}
const database = new DatabaseSync(':memory:');
database.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
const clip = await pcmToMp3(Buffer.alloc(4800), 5000);
const config = voiceConfig({ enabled: true, apiKey: 'test', baseURL: 'http://example.invalid/v1',
  maxChars: 10, sttPerDay: 1, ttsPerDay: 2 });
const syntheses = [];
let recordings = 0;
let desktopEnabled = true;
const voice = new VoiceService({ db: database, getConfig: () => config, fetchImpl: async (url, init) => {
  if (url.endsWith('/transcriptions')) {
    if (url.startsWith('http://127.0.0.1:')) assert.equal(init.redirect, 'error');
    recordings++;
    const audio = Buffer.from(await init.body.get('file').arrayBuffer());
    assert.equal(audio.toString('ascii', 36, 40), 'data');
    assert.equal(audio.readUInt32LE(24), 16_000);
    assert.equal(audio.length, 44 + 32_000);
    return Response.json({ text: '<|zh|>你好。' });
  }
  syntheses.push(JSON.parse(init.body).input);
  return new Response(clip);
} });

function wav(samples, rate = 16_000) {
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(buf.length - 44, 40);
  return buf;
}

let bridge = new Bridge(receipts, () => 'owner', () => ({ agent: { id: 'owner', followup() {} } }), {}, () => desktopEnabled);
const desktop = new DesktopVoice(bridge, voice);
const server = serverFor(bridge, 'fixture', desktop, null, 'room');
const auth = { Authorization: 'Bearer fixture' };
const roomAuth = { Authorization: 'Bearer room' };
const headersFor = path => path.includes('/room/') ? roomAuth : auth;
const id = randomUUID(), waiting = randomUUID(), silent = randomUUID();

try {
  assert.equal(bridge.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(desktop.audioFor('legacy').toString(), 'ID30');
  const reader = new DatabaseSync(receipts, { readOnly: true });
  try {
    reader.exec('BEGIN');
    const count = () => reader.prepare('SELECT count(*) n FROM voice_audio').get().n;
    assert.equal(count(), 1);
    const start = performance.now();
    desktop.storeAudio('current', Buffer.from('ID31'));
    assert.ok(performance.now() - start < 300, 'held read transaction delayed the writer');
    assert.equal(count(), 1);
    reader.exec('COMMIT');
    assert.equal(count(), 2);
  } finally { reader.close(); }
  bridge.db.prepare("UPDATE voice_audio SET saved_at=? WHERE key='legacy'").run(Date.now()-31*86400000);
  assert.equal(desktop.audioFor('legacy'), undefined);
  const put = bridge.db.prepare('INSERT INTO voice_audio(key,audio,saved_at) VALUES (?, zeroblob(?), ?)');
  for (let i=0;i<260;i++) put.run('test-'+i, 16, Date.now()-10000+i);
  desktop.pruneAudio();
  const rows = () => bridge.db.prepare('SELECT count(*) n, sum(length(audio)) bytes FROM voice_audio').get();
  assert.equal(rows().n, 256);
  assert.equal(desktop.audioFor('test-0'), undefined);
  assert.equal(desktop.audioFor('current').toString(), 'ID31');
  for (let i=0;i<9;i++) desktop.storeAudio('big-'+i, Buffer.alloc(2*1024*1024));
  assert.equal(rows().bytes, 16*1024*1024);
  assert.equal(rows().n, 8);
  assert.equal(desktop.audioFor('big-0'), undefined);
  bridge.db.exec('DELETE FROM voice_audio');
  const insert = bridge.db.prepare('INSERT INTO request (id,session,digest,status,detail,created) VALUES (?, ?, ?, ?, ?, 0)');
  insert.run(id, 'owner', 'fixture', 'completed', '# **你好**！\n```js\nshould not read\n```\n[稍后再聊你好呀朋友](https://example.invalid)');
  insert.run(waiting, 'owner', 'fixture', 'waiting', null);
  insert.run(silent, 'owner', 'fixture', 'completed', '![图片](ignored)');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const preview = () => fetch(`${base}/voice/preview`, { headers: auth });
  const reply = (rid = id) => fetch(`${base}/requests/${rid}/voice`, { headers: auth });
  const stt = (body, type = 'audio/wav') => fetch(`${base}/voice/transcriptions`, {
    method: 'POST', headers: { ...auth, 'Content-Type': type }, body,
  });
  assert.equal((await fetch(`${base}/voice/preview`)).status, 401);
  assert.equal((await stt(wav(16_000), 'audio/mpeg')).status, 415);
  assert.equal((await stt(wav(16_000, 48_000))).status, 400);
  assert.equal((await stt(wav(480_001))).status, 413);
  assert.deepEqual(await (await stt(wav(16_000))).json(), { text: '你好。' });
  const over = await stt(wav(16_000));
  assert.equal(over.status, 429);
  assert.equal((await over.json()).code, 'voice_quota_exhausted');
  assert.equal(recordings, 1);
  assert.equal(bridge.db.prepare('SELECT COUNT(*) AS n FROM request').get().n, 3);
  assert.equal((await reply(waiting)).status, 409);
  assert.equal((await reply(randomUUID())).status, 404);
  assert.equal((await reply(silent)).status, 422);

  for (const response of await Promise.all([reply(), reply()])) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), clip);
  }
  assert.deepEqual(syntheses, ['你好！ 稍后再聊你好']);
  // Preview and uncompleted requests don't count as reply-cache lookups.
  const info = console.info;
  const events = [];
  try {
    console.info = line => events.push(line);
    for (const response of await Promise.all([preview(), preview()])) assert.equal(response.status, 200);
    assert.deepEqual(syntheses, ['你好！ 稍后再聊你好', '你好，语音测试正常。']);
    assert.equal(voice.quotaLeft('tts'), 0);
    assert.equal((await reply(waiting)).status, 409);
    assert.equal((await reply()).status, 200);
    assert.deepEqual(events,['[fish-companion-metric] {"v":1,"event":"audio","kind":"VOICE","status":"hit"}']);
  } finally { console.info = info; }
  // Legacy reply-only keys have no record of the voice or clipping limit.
  desktop.storeAudio('reply:' + id, clip);
  const originalVoice = config.ttsVoice;
  config.ttsVoice = 'changed';
  assert.equal((await preview()).status, 429);
  assert.equal((await reply()).status, 429);
  config.ttsVoice = originalVoice;
  config.maxChars = 20;
  assert.equal((await reply()).status, 429);
  config.maxChars = 10;
  const originalModel = config.ttsModel;
  config.ttsModel = 'different-cloud-model';
  assert.equal((await reply()).status, 429);
  config.ttsModel = originalModel;
  assert.equal((await reply()).status, 200);
  assert.equal(syntheses.length, 2);
  config.enabled = false;
  assert.equal((await (await reply()).json()).code, 'voice_disabled');
  config.enabled = true;
  desktopEnabled = false;
  assert.equal((await (await reply()).json()).code, 'desktop_pet_disabled');

  const roomId = randomUUID();
  const roomRequest = `${base}/room/requests/${roomId}`;
  const submit = (url, text) => fetch(url, {
    method: 'PUT', headers: { ...headersFor(url), 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voiceAuth: { verified: true, mode: 'wake', score: .68, threshold: .5 } }),
  });
  const roomStt = () => fetch(`${base}/room/voice/transcriptions`, {
    method: 'POST', headers: { ...roomAuth, 'Content-Type': 'audio/wav' }, body: wav(16_000),
  });
  const roomReply = () => fetch(roomRequest + '/voice', { headers: roomAuth });
  bridge.lastActivityAt = 123;
  assert.equal((await submit(roomRequest, '房间测试')).status, 202);
  assert.equal((await roomReply()).status, 409);
  bridge.state(roomId, 'completed', '房间回复。');
  assert.deepEqual(await (await submit(roomRequest, '房间测试')).json(), {status: 'completed', answer: '房间回复。'});
  assert.deepEqual(await (await fetch(roomRequest, { headers: roomAuth })).json(), {status: 'completed', answer: '房间回复。'});
  assert.equal(bridge.lastActivityAt, 123);
  assert.equal((await submit(`${base}/requests/${roomId}`, '房间测试')).status, 409);
  for (const url of [`${base}/requests/${roomId}`, `${base}/room/requests/${id}`]) {
    for (const suffix of ['', '/voice']) {
      const other = await fetch(url + suffix, { headers: headersFor(url) });
      assert.equal(other.status, 404);
      assert.equal((await other.json()).code, 'unknown_request');
    }
  }
  assert.equal((await roomReply()).status, 429);
  assert.equal((await (await roomStt()).json()).code, 'room_stt_not_local');
  const ASR = process.env.ZHAOYUE_LOCAL_ASR_PORTS;
  try {
    process.env.ZHAOYUE_LOCAL_ASR_PORTS = '18026';
    config.sttBaseURL = 'http://127.0.0.1:8027/v1';
    assert.equal(voiceHealthTargets(config).asrPort, 0);
    assert.equal((await (await roomStt()).json()).code, 'room_stt_not_local');
    config.sttBaseURL = 'http://localhost:18026/v1';
    assert.equal(voiceHealthTargets(config).asrPort, 18026);
    assert.equal((await roomStt()).status, 429);
  } finally {
    if (ASR === undefined) delete process.env.ZHAOYUE_LOCAL_ASR_PORTS;
    else process.env.ZHAOYUE_LOCAL_ASR_PORTS = ASR;
  }
  config.sttBaseURL = 'http://127.0.0.1:8027/v1';  // local GPU Paraformer ASR is also allowed
  assert.equal((await roomStt()).status, 429);
  config.sttBaseURL = 'http://127.0.0.1:8026/v1';  // fetchImpl stays inside this fixture
  assert.equal((await roomStt()).status, 429);
  config.sttPerDay++;
  config.ttsPerDay++;
  assert.deepEqual(await (await roomStt()).json(), {text: '你好。'});
  assert.equal(recordings, 2);
  for (const response of await Promise.all([roomReply(), roomReply()])) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), clip);
  }
  assert.equal(voice.quotaLeft('tts'), 0);
  assert.equal((await roomReply()).status, 200);
  assert.equal(syntheses.at(-1), '房间回复。');
  config.enabled = false;
  assert.equal((await (await roomStt()).json()).code, 'voice_disabled');
  assert.equal((await (await roomReply()).json()).code, 'voice_disabled');
  config.enabled = true;
  desktopEnabled = true;

  server.close();
  server.closeAllConnections();
  bridge.close();
  bridge = new Bridge(receipts, () => 'owner', () => {}, {});
  assert.deepEqual(await new DesktopVoice(bridge, voice).reply(id), clip);
  assert.deepEqual(await new DesktopVoice(bridge, voice).reply(roomId, 'room'), clip);
  assert.equal(syntheses.length, 3);

  // Local qwentts: auth-free, a shared PCM -> MP3 path, voice tiers, and isolated cache keys.
  const qwenCalls = [];
  const qwenCfg = voiceConfig({
    enabled: true,
    ttsProvider: 'qwentts',
    ttsBaseURL: 'http://127.0.0.1:17744/v1',
    ttsModel: 'qwen3-tts-0.6b-base-q8',
    ttsVoice: 'default',
    maxChars: 60,
    ttsPerDay: 10,
  });
  const qwenDb = new DatabaseSync(':memory:');
  qwenDb.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
  let holdSynthesis;
  const qwenVoice = new VoiceService({
    db: qwenDb,
    getConfig: () => qwenCfg,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:17744/v1/audio/speech');
      const payload = JSON.parse(init.body);
      qwenCalls.push(payload);
      if (holdSynthesis) await holdSynthesis.promise;
      if (payload.response_format === 'wav') {
        return new Response(wav(24_000, 24_000), { headers: { 'content-type': 'audio/wav' } });
      }
      assert.equal(payload.response_format, 'pcm');
      return new Response(Buffer.alloc(48_000), { headers: { 'content-type': 'audio/pcm' } });
    },
  });
  assert.equal(qwenVoice.readyFor('tts'), true);
  const qwenDesktop = new DesktopVoice(bridge, qwenVoice);
  const playfulId = randomUUID();
  bridge.db.prepare('INSERT INTO request (id,session,digest,status,detail,created) VALUES (?, ?, ?, ?, ?, 0)')
    .run(playfulId, 'owner', 'fixture', 'completed', '【语气：俏皮】嘿嘿，被你发现啦！');
  holdSynthesis = Promise.withResolvers();
  let leader, follower;
  try {
    events.length = 0;
    console.info = line => events.push(line);
    leader = qwenDesktop.reply(id);
    follower = qwenDesktop.reply(id);
    assert.deepEqual(events,['[fish-companion-metric] {"v":1,"event":"audio","kind":"VOICE","status":"miss"}']);
  } finally { console.info = info; }
  let replayPcm = 0;
  const followingStream = qwenDesktop.streamReply(id, 'desktop-pet', {
    onAudio: async chunk => { replayPcm += chunk.length; },
  });
  holdSynthesis.resolve();
  const [dailyMp3, followerMp3, streamMp3] = await Promise.all([leader, follower, followingStream]);
  holdSynthesis = null;
  assert.deepEqual(followerMp3, dailyMp3);
  assert.deepEqual(streamMp3, dailyMp3);
  assert.ok(replayPcm > 0);
  const playfulMp3 = await qwenDesktop.reply(playfulId);
  assert.equal(dailyMp3.toString('ascii', 0, 3), 'ID3');
  assert.equal(playfulMp3.toString('ascii', 0, 3), 'ID3');
  assert.equal(qwenCalls.length, 2);
  assert.equal(qwenCalls[0].voice, 'default');
  assert.equal(qwenCalls[0].seed, 541);
  assert.equal(qwenCalls[1].voice, 'playful');
  assert.equal(qwenCalls[1].seed, 137);
  assert.equal(qwenCalls[1].input, '嘿嘿，被你发现啦！');
  // Shared QQ-facing synthesis keeps its WAV path and its own configured limit.
  assert.equal(await qwenVoice.synthesize('长'.repeat(61)), null);
  assert.equal(qwenCalls.length, 2);
  assert.equal((await qwenVoice.synthesize('这是一段短语音。')).toString('ascii', 0, 3), 'ID3');
  assert.equal(qwenCalls[2].response_format, 'wav');
  // Returning to the same cloud configuration reuses its exact audio after restart.
  assert.deepEqual(await new DesktopVoice(bridge, voice).reply(id), clip);
  qwenDb.close();
} finally {
  server.close();
  server.closeAllConnections();
  bridge.close();
  database.close();
  rmSync(directory, { recursive: true, force: true });
}
console.log('Desktop voice validation, shared quota, Markdown cleanup, concurrent synthesis and persistent replay passed.');

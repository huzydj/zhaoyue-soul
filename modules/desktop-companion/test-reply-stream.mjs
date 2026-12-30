import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Bridge, serverFor } from './bridge.mjs';

let admitted;
const agent = { id: 'owner', followup(message) { admitted = message; } };
const bridge = new Bridge(':memory:', () => agent.id, async () => ({agent}), {});
const calls = [];
const callMeta = [];
const voice = {
  config: () => ({ maxChars: 80 }),
  async streamReply(id, channel, {onAudio}) {
    calls.push('complete');
    await onAudio(Buffer.from('full'));
  },
  async streamSentences(id, channel, {signal, onAudio, sentences, finalAnswer, instruction}) {
    for await (const part of sentences) {
      signal.throwIfAborted();
      calls.push(part.text);
      callMeta.push({ text: part.text, instruction, spans: part.script?.spans ?? null });
      await onAudio(Buffer.from(part.text));
    }
    assert.equal(finalAnswer(), bridge.get(id).detail);
  }
};
const server = serverFor(bridge, 'test', voice, null, 'room');
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port + '/v1/';
const headers = { Authorization: 'Bearer room' };
const signal = AbortSignal.timeout(6000);
async function open(path, audio = true, cancellation = signal) {
  const headers = { Authorization: path.startsWith('room/') ? 'Bearer room' : 'Bearer test' };
  const response = await fetch(base + path + '/voice/stream' + (audio ? '' : '?audio=0'), {headers, signal: cancellation});
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/);
  const stream = response.body.pipeThrough(new TextDecoderStream());
  return (async function* () {
    let buffer = '';
    for await (const chunk of stream) {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        yield JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
    }
    assert.equal(buffer, '');
  })();
}
const until = async (stream, type) => {
  for (;;) {
    const { value, done } = await stream.next();
    assert.ok(!done, 'premature EOF waiting for ' + type);
    if (value.type === type) return value;
    assert.notEqual(value.type, 'error', JSON.stringify(value));
  }
};
let turn = 0;
let attemptId;
async function start(channel = 'room') {
  const id = randomUUID();
  const proof = channel === 'room' ? { verified: true, mode: 'follow', score: .72, threshold: .5 } : null;
  await bridge.put(id, '请用两句回答', channel, proof);
  await delay(0);
  turn++;
  bridge.claimed({agent, message: admitted, turn});
  bridge.event(agent, {type:'user/message', data:admitted});
  for (const kind of ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context']) {
    bridge.event(agent, {type:'user/message', data:{source:{kind}}});
  }
  attemptId = 'attempt-' + turn;
  bridge.frame({agent, frame:{type:'start', turn, step:0, attemptId}});
  return { id, path: (channel === 'room' ? 'room/' : '') + 'requests/' + id };
}
const push = (type, text) => bridge.frame({agent, frame:{type:'chunk', attemptId, chunk:{type, text}}});
const finish = answer => {
  bridge.event(agent, {type:'assistant/message', data:{turn, message:{content:[{type:'text', text:answer}]}}});
  bridge.frame({agent, frame:{type:'end', attemptId, outcome:{eventType:'assistant/message'}}});
  bridge.event(agent, {type:'turn/end', data:{turn, reason:{kind:'completed'}}});
};
try {
  const {id, path} = await start();
  assert.equal((await fetch(base + path + '/voice/stream')).status, 401);
  assert.equal((await fetch(base + 'requests/' + id + '/voice/stream', {headers: { Authorization: 'Bearer test' }})).status, 404);
  const audio = await open(path);
  const text = await open(path, false);
  push('reasoning-delta', '不能对外的推理');
  push('text-delta', '早上好。今');
  assert.deepEqual(await until(text, 'text'), {type:'text', final:false, text:'早上好。今'});
  assert.equal(Buffer.from((await until(audio, 'audio')).pcm, 'base64').toString(), '早上好。');
  assert.equal(bridge.get(id).status, 'waiting');
  push('text-delta', '天见。');
  finish('早上好。今天见。');
  const rest = await Array.fromAsync(audio);
  assert.ok(rest.some(e => e.type === 'text' && e.final && e.text === '早上好。今天见。'));
  assert.deepEqual(rest.filter(e=>e.type === 'audio').map(e=>Buffer.from(e.pcm,'base64').toString()), ['今天见。']);
  assert.equal(rest.at(-1).type, 'done');
  assert.ok((await Array.fromAsync(text)).every(e => e.type !== 'audio'));
  assert.deepEqual(calls, ['早上好。','今天见。']);
  assert.equal(bridge.changes.listenerCount(id), 0);

  const replay = await open(path);
  assert.equal((await until(replay,'text')).final, true);
  assert.equal((await until(replay,'audio')).pcm, Buffer.from('full').toString('base64'));
  await until(replay, 'done');
  const revised = await start();
  const interrupted = await open(revised.path);
  push('text-delta', '第一句。续');
  await until(interrupted, 'audio');
  push('tool-call-delta', 'private tool arguments');
  const remaining = await Array.fromAsync(interrupted);
  assert.deepEqual(remaining.filter(e => e.type === 'audio'), []);
  assert.equal(remaining.at(-1).code, 'reply_revised');
  assert.equal(bridge.get(revised.id).status, 'waiting');
  attemptId += '-next';
  bridge.frame({agent, frame:{type:'start', turn, step:1, attemptId}});
  push('text-delta','新的结果。');
  finish('新的结果。');
  const receipt = await fetch(base + revised.path, {headers});
  assert.equal((await receipt.json()).answer, '新的结果。');

  const mixed = await start();
  const foreign = await open(mixed.path);
  bridge.event(agent, {type:'user/message', data:{source:{kind:'fish-soul/qq'}}});
  push('text-delta', '别的通道。不能出现');
  finish('别的通道。不能出现');
  const rejected = await Array.fromAsync(foreign);
  assert.ok(rejected.every(e => !['text','audio'].includes(e.type)));
  assert.equal(rejected.at(-1).code, 'request_failed');

  const hanging = await start();
  const cancel = new AbortController();
  const wait = await open(hanging.path, true, cancel.signal);
  await until(wait, 'status');
  cancel.abort();
  await wait.return().catch(() => {});
  for (let i = 0; i < 25 && bridge.changes.listenerCount(hanging.id); i++) await delay(10);
  assert.equal(bridge.changes.listenerCount(hanging.id), 0);

  // Expressive 【语气】 + closed <cot> commits early while unclosed <cot waits until closed
  callMeta.length = 0;
  const expressive = await start();
  const expStream = await open(expressive.path);
  push('text-delta', '【语气：轻声温柔】<cot text=轻笑>早安呀。');
  // Unclosed <cot> holds back audio until </cot> arrives
  await delay(20);
  assert.equal(callMeta.length, 0);
  push('text-delta', '</cot><cot text=轻声>今天');
  assert.equal(Buffer.from((await until(expStream, 'audio')).pcm, 'base64').toString(), '早安呀。');
  assert.equal(callMeta[0].instruction, '轻声温柔');
  assert.deepEqual(callMeta[0].spans, [{ cue: '轻笑', text: '早安呀。' }]);
  push('text-delta', '也加油哦。</cot>');
  finish('【语气：轻声温柔】<cot text=轻笑>早安呀。</cot><cot text=轻声>今天也加油哦。</cot>');
  const expRest = await Array.fromAsync(expStream);
  assert.deepEqual(expRest.filter(e => e.type === 'audio').map(e => Buffer.from(e.pcm, 'base64').toString()), ['今天也加油哦。']);
  assert.deepEqual(callMeta[1].spans, [{ cue: '轻声', text: '今天也加油哦。' }]);
  assert.equal(expRest.at(-1).type, 'done');
  assert.ok(expRest.every(e => !('expression' in e)), 'room streams retain their own mood recognition');

  const desktop = await start('desktop-pet');
  const desktopStream = await open(desktop.path, false);
  push('text-delta', '【语气：开心】第一稿');
  assert.deepEqual(await until(desktopStream, 'text'), { type: 'text', text: '【语气：开心】第一稿', final: false });
  finish('【语气：生气】确认结果。');
  const final = await until(desktopStream, 'text');
  assert.deepEqual(final, { type: 'text', text: '【语气：生气】确认结果。', final: true,
    expression: { emotion: 'focused', intensity: .7, gesture: 'thinking', mood: 'angry' } });
  await until(desktopStream, 'done');
  const durable = await fetch(base + desktop.path, { headers: { Authorization: 'Bearer test' } });
  assert.deepEqual((await durable.json()).expression, final.expression);
  const desktopReplay = await open(desktop.path);
  assert.deepEqual(await until(desktopReplay, 'text'), final);
  await until(desktopReplay, 'done');

  console.log('Live text, early audio, expressive <cot> streaming, text-only stream, revision, cross-channel isolation and disconnect passed.');
} finally {
  server.closeAllConnections();
  server.close();
  bridge.close();
}

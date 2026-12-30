import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { Bridge, serverFor } from './bridge.mjs';
import { DesktopVoice } from './voice.mjs';
import { RoomPtt } from './ptt.mjs';
import { Companion } from './companion/service.mjs';
import { VoiceService, voiceConfig } from '@zhaoyue-soul/core/sdk';

const id = randomBytes(16).toString('hex');
const spare = randomBytes(16).toString('hex');
async function fixture(t) {
  const path = '\0ptt-' + randomBytes(12).toString('hex'); // abstract socket, no production listener
  const f = { calls: [], audio: [], enabled: true, owner: true, pcm: Buffer.alloc(640), sockets: new Set() };
  const room = createServer(socket => {
    f.sockets.add(socket);
    socket.once('close', () => f.sockets.delete(socket));
    socket.on('error', () => {});
    socket.once('data', line => {
      assert.equal(line.at(-1), 10);
      const msg = JSON.parse(line);
      assert.deepEqual(Object.keys(msg).sort(), ['id','op']);
      f.calls.push(msg);
      if (f.mock?.(msg, socket)) return;
      const answer = msg.op === 'stop' ? {ok:true,pcm:f.pcm.toString('base64')} : {ok:true};
      socket.write('{"ok":');
      socket.end(JSON.stringify(answer).slice(6) + '\n');
    });
  });
  room.listen(path);
  await once(room, 'listening');
  const bridge = new Bridge(':memory:', () => f.owner ? 'owner' : null, () => {}, {}, () => f.enabled);
  bridge.db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT)');
  const config = f.config = voiceConfig({enabled:true, apiKey:'test', baseURL:'http://127.0.0.1:8027/v1', sttPerDay:50});
  const voice = f.voice = new VoiceService({db:bridge.db, getConfig:() => config, fetchImpl:async (url, init) => {
    f.audio.push({url, redirect:init.redirect, wav:Buffer.from(await init.body.get('file').arrayBuffer())});
    if (f.asr) return f.asr(init);
    return Response.json({text:'<|zh|>测试。'});
  }});
  const ptt = f.ptt = new RoomPtt(path);
  const companion = f.companion = new Companion({ roomPtt:ptt, context:() => ({seed:'测试'}), infer:() => '',
    canRemember:() => f.owner });
  const server = serverFor(bridge, 'desktop', new DesktopVoice(bridge, voice), companion, 'room');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.post = async (op, data = {id}, token='desktop', signal, family='ptt') => {
    const resp = await fetch('http://127.0.0.1:' + server.address().port + '/v1/voice/' + family + '/' + op, {
      method:'POST', headers:{'Content-Type':'application/json; charset=utf-8', Authorization:'Bearer '+token},
      body:JSON.stringify(data), signal,
    });
    return [resp.status, await resp.json()];
  };
  f.control = (op, data, token) => f.post(op, data, token, undefined, 'audio');
  f.begin = () => companion.start({ minutes:15, deliveryVersion:2, displayAck:true, localObservation:true });
  f.end = () => companion.stop(companion.current.id, false);
  f.commands = op => f.calls.filter(msg => msg.op === op);
  t.after(async () => {
    await companion.close();
    await wait(15);
    server.closeAllConnections();
    server.close();
    for (const socket of f.sockets) socket.destroy();
    room.close();
    bridge.close();
  });
  return f;
}

test('desktop-only, validated JSON and owner, shared local quota, no PCM in HTTP, maximum pre-roll', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('start'))[0], 409);
  await f.begin();
  assert.equal((await f.post('start', {id}, 'room'))[0], 401);
  for (const data of [{id:id.toUpperCase()}, {id, pcm:'no'}, {id:12}, {id:'x'}])
    assert.equal((await f.post('start', data))[0], 400);
  assert.equal((await f.post('start', {id:'a'.repeat(350)}))[0], 413);
  f.owner = false;
  assert.equal((await f.post('start'))[0], 409);
  f.owner = true;
  f.config.sttBaseURL = 'https://example.invalid/v1';
  assert.equal((await f.post('start'))[0], 503);
  f.config.sttBaseURL = 'http://127.0.0.1:8027/v1';
  assert.equal(f.commands('start').length, 0);
  assert.deepEqual(await f.post('start'), [200,{ok:true}]);
  assert.equal((await f.post('start',{id:spare}))[0], 409);
  assert.equal((await f.post('stop',{id:spare}))[0], 409);
  assert.deepEqual(await f.post('ping'), [200,{ok:true}]);
  f.pcm = Buffer.alloc(32*32000);
  assert.deepEqual(await f.post('stop'), [200,{ok:true,text:'测试。'}]);
  assert.equal(f.audio.length, 1);
  const [{url,redirect,wav}] = f.audio;
  assert.equal(url,'http://127.0.0.1:8027/v1/audio/transcriptions');
  assert.equal(redirect,'error');
  assert.equal(wav.length,44+f.pcm.length);
  assert.equal(wav.readUInt32LE(24),16000);
  assert.equal(wav.readUInt16LE(22),1);
  assert.equal(wav.readUInt16LE(34),16);
  assert.equal(f.voice.quotaLeft('stt'),49);
  assert.equal(f.commands('release').length,0);
  f.config.sttBaseURL='http://127.0.0.1:8026/v1';
  assert.equal((await f.post('start'))[0],200);
  assert.equal((await f.post('stop'))[0],200);
  assert.equal(f.audio[1].url,'http://127.0.0.1:8026/v1/audio/transcriptions');
  await f.end();
  f.enabled = false;
  assert.deepEqual(await f.post('cancel'),[200,{ok:true}]);
});

test('idle sharing never mutes room wake. Stopping a share still cancels borrowed room capture', async t => {
  const f = await fixture(t);
  const {id:grant} = await f.begin();
  assert.deepEqual(f.calls, []);
  await f.post('start');
  await f.post('cancel');
  f.companion.heartbeat(grant,{titleSensitive:true});
  assert.equal((await f.post('start'))[0],409);
  await f.end();
  await f.begin();
  await f.post('start',{id:spare});
  await f.companion.stop(f.companion.current.id,false,'lease_lost');
  await wait(30);
  assert.deepEqual(f.calls, [
    {op:'start',id}, {op:'cancel',id}, {op:'start',id:spare}, {op:'cancel',id:spare}
  ]);
  assert.equal((await f.post('stop',{id:spare}))[0],409);
});

test('desktop audio control never borrows room PCM and needs a desktop owner even without a share', async t => {
  const f = await fixture(t);
  assert.equal((await f.control('capture', {id}, 'room'))[0],401);
  assert.equal((await f.control('play', {id, pcm:'no'}))[0],400);
  f.owner = false;
  assert.equal((await f.control('play'))[0],503);
  f.owner = true;
  f.enabled = false;
  assert.equal((await f.control('capture'))[0],503);
  assert.deepEqual(f.calls, []);
  f.enabled = true;
  for (const op of ['capture','ping','stop','play','cancel']) {
    f.mock = (_,s) => s.end('{"ok":true,"pcm":"never forwarded"}\n');
    assert.deepEqual(await f.control(op),[200,{ok:true,coordinated:true}]);
    assert.deepEqual(f.calls.at(-1),{op:'audio_'+op,id});
  }
  assert.deepEqual(f.audio, []);
  f.mock = (_,s) => s.end('{"ok":false,"status":409,"error":"正在使用。"}\n');
  assert.deepEqual(await f.control('capture'),[409,{code:'audio_busy',error:'正在使用。'}]);
  f.mock = (_,s) => s.end('{"ok":false,');
  assert.equal((await f.control('play'))[0],503);
  f.ptt.path = '\0absent-'+id;
  assert.deepEqual(await f.control('play'),[200,{ok:true,coordinated:false}]);
});

test('denied, malformed, truncated, oversized and delayed room replies never trigger ASR', async t => {
  const f=await fixture(t);
  await f.begin();
  f.mock=({op},s)=>op==='start' && s.end('{"ok":false,"status":409,"error":"房间正在忙。"}\n');
  assert.deepEqual(await f.post('start'),[409,{code:'ptt_busy',error:'房间正在忙。'}]);
  for (const data of ['{}\n','{','{"ok":true,"pcm":"!!"}\n','{"ok":true,"pcm":"AQ=="}\n',
    JSON.stringify({ok:true,pcm:Buffer.alloc(32*32000+2).toString('base64')})+'\n']) {
    f.mock=({op},s)=>op==='stop' && s.end(data);
    assert.equal((await f.post('start'))[0],200);
    assert.equal((await f.post('stop'))[0],503);
  }
  f.mock=({op})=>op==='start';
  assert.equal((await f.post('start'))[0],503);
  assert.equal(f.audio.length,0);
});

test('cancel or lost client aborts recognition and never returns a late transcript',async t=>{
  const f=await fixture(t);
  await f.begin();
  for (const disconnect of [false,true]) {
    const begun=Promise.withResolvers();
    f.asr=async ({signal})=>{ begun.resolve(); await once(signal,'abort'); throw Error('aborted'); };
    assert.equal((await f.post('start'))[0],200);
    const c=new AbortController();
    const reply=f.post('stop',{id},'desktop',c.signal).catch(()=>null);
    await begun.promise;
    assert.equal((await f.post('start',{id:spare}))[0],409);
    if (disconnect) c.abort();
    else assert.equal((await f.post('cancel'))[0],200);
    const r=await reply;
    assert.ok(disconnect ? r===null : r[0]!==200);
    await wait(40);
    assert.equal(f.voice.pending.stt,0);
  }
});

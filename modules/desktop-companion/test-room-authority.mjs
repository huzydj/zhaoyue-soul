import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Bridge, serverFor } from './bridge.mjs';
import { reminderClaim } from '@zhaoyue-soul/core/sdk';

const messages = [];
const agent = { id: 'owner', followup: message => messages.push(message) };
const proof = { verified: true, score: .8, threshold: .5, mode: 'follow' };
const started = [], recorded = [], confirmed = [];
const soul = {
  beginRoomVoiceTurn: (_session, _body, id) => started.push(id),
  confirmLocalReply: (...args) => confirmed.push(args),
  recordRoomVoiceTurn: id => recorded.push(id),
  roomReminderTurn: (_session, _id, body) => body === '提醒我',
  roomReminderReply: (_session, _id, _body, answer) => answer === '办好了' ? '没有收到建单回执' : answer,
};
let bindings = 0;
const bridge = new Bridge(':memory:', () => { bindings++; return agent.id; }, async () => ({ agent }), soul);
const servers = [];
async function endpoint(roomToken) {
  const server = serverFor(bridge, 'fixture-desktop', null, null, roomToken);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}/v1/`;
}
function submit(url, token, data = {}) {
  return fetch(url, { method: 'PUT', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ text: '提醒我', voiceAuth: proof, ...data }) });
}
const roomToken = 'fixture-room';
const desktopToken = 'fixture-desktop';
try {
  const base = await endpoint(roomToken);
  bridge.health = () => ({ gateway: true, plugins: false, asrPort: 8027 });
  const health = (path, key, method = 'GET') => fetch(base + path, {method, headers: {Authorization: 'Bearer ' + key}});
  const lastActivity = bridge.lastActivityAt;
  assert.equal((await health('room/health', desktopToken)).status, 401);
  assert.equal((await health('health', roomToken)).status, 401);
  assert.equal((await health('room/health', roomToken, 'POST')).status, 405);
  for (const [path, key] of [['room/health', roomToken], ['health', desktopToken]]) {
    const response = await health(path, key);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { gateway: true, plugins: false, asrPort: 8027 });
  }
  assert.equal(bridge.lastActivityAt, lastActivity);
  assert.equal(bridge.db.prepare('SELECT count(*) AS n FROM request').get().n, 0);
  const id = randomUUID();
  const room = base + 'room/requests/' + id;
  assert.equal((await submit(room, desktopToken)).status, 401);
  assert.equal((await submit(base + 'requests/' + id, roomToken)).status, 401);
  for (const voiceAuth of [undefined, { ...proof, verified: false }, { ...proof, score: .49 },
    { ...proof, score: .2, threshold: .1 }, { ...proof, score: .42, threshold: .39, mode: 'follow' },
    { ...proof, score: .399, threshold: .40, mode: 'follow' },
    { ...proof, score: .8, threshold: .49, mode: 'wake' },
    { ...proof, mode: 'barge', threshold: .49 }, { ...proof, mode: 'barge', score: .499 },
    { ...proof, mode: 'barge', threshold: .65, score: .64 }, { ...proof, mode: 'trial' },
    { ...proof, threshold: '0.5' }, { ...proof, score: 1.1 }]) {
    const response = await submit(room, roomToken, { voiceAuth });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'room_voice_unverified');
  }
  assert.equal(bindings, 0);
  assert.equal(messages.length, 0);
  assert.equal(bridge.get(id), undefined);
  assert.equal((await submit(room, roomToken)).status, 202);
  const [message] = messages;
  assert.equal(message.id, id);
  assert.equal(message.source.rpcId, id);
  assert.deepEqual(message.source.voiceAuth, proof);
  assert.equal(bridge.isVerifiedRoomRequest('owner', id, proof), true);
  assert.equal(bridge.isVerifiedRoomRequest('owner', id, proof, message.content[0].text), true);
  assert.equal(bridge.isVerifiedRoomRequest('owner', id, proof, '另外一条'), false);
  assert.equal(bridge.isVerifiedRoomRequest('other', id, proof), false);
  assert.equal(bridge.isVerifiedRoomRequest('owner', id, { ...proof, score: .9 }), false);
  assert.equal((await submit(room, roomToken)).status, 202);
  assert.equal((await submit(room, roomToken, { voiceAuth: { ...proof, score: .76 } })).status, 409);
  assert.equal(messages.length, 1);
  bridge.claimed({ agent, message, turn: 1 });
  bridge.event(agent, { type: 'user/message', data: message });
  for (const name of ['codex_task', 'zhaoyue_draw',
    'mcp__openterminal__exec_command', 'schedule_list', 'screen_companion_look', 'unknown']) {
    assert.equal((await bridge.guard({agent, name, arguments: {host: '2'}}, assert.fail)).kind, 'deny');
  }
  bridge.trustedHosts = () => ['2'];
  for (const name of ['update_longterm_setting', 'remember', 'recall', 'send_elsewhere', 'subagent', 'mcp__openterminal__exec_command']) {
    assert.equal(await bridge.guard({agent, name, arguments: {host: '2'}}, () => 'next'), 'next');
  }
  bridge.frame({ agent, frame: { type: 'start', turn: 1, attemptId: 'a' } });
  assert.equal(bridge.active.get('owner').attempt, null);
  bridge.event(agent, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '办好了' }] } } });
  bridge.event(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(bridge.get(id).detail, '没有收到建单回执');
  assert.equal(bridge.isVerifiedRoomRequest('owner', id, proof), false);
  assert.ok(!bridge.get(id).voice_auth.includes('score'));
  assert.deepEqual(started, [id]);
  assert.deepEqual(confirmed, [['owner', '没有收到建单回执', 1]]);
  assert.deepEqual(recorded, [id]);
  bridge.claimed({ agent, message, turn: 2 });
  assert.equal(bridge.active.size, 0);

  let turn = 2;
  const other = { role: 'user', source: { kind: 'fish-soul/qq' } };
  const finish = () => bridge.event(agent, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
  for (const variant of ['unrelated', 'kind', 'proof', 'content', 'extra', 'stale', 'mixed-before', 'mixed-after']) {
    turn++;
    const request = randomUUID();
    assert.equal((await submit(base + 'room/requests/' + request, roomToken, {
      voiceAuth: { ...proof, mode: 'barge', threshold: .65, score: .65 },
    })).status, 202);
    const msg = structuredClone(messages.at(-1));
    if (variant === 'kind') msg.source.kind = 'user';
    if (variant === 'proof') delete msg.source.voiceAuth;
    if (variant === 'content') msg.content[0].text += '另一句';
    if (variant === 'extra') msg.content.push({ type: 'image' });
    if (variant === 'stale') bridge.db.prepare('UPDATE request SET created=0 WHERE id=?').run(request);
    if (variant === 'mixed-before') bridge.claimed({ agent, message: other, turn });
    bridge.claimed({ agent: variant === 'unrelated' ? { id: 'other' } : agent, message: msg, turn });
    bridge.event(agent, { type: 'user/message', data: msg });
    if (variant === 'mixed-after') {
      assert.equal(started.at(-1), request);
      bridge.claimed({ agent, message: other, turn });
      assert.equal((await bridge.guard({agent, name:'recall'}, assert.fail)).kind, 'deny');
    } else {
      assert.equal(bridge.active.size, 0);
      assert.ok(!started.includes(request));
    }
    finish();
    assert.notEqual(bridge.get(request).status, 'completed');
    assert.deepEqual(recorded, [id]);
  }

  // An interruption can enter conversation at .50, follow at .40, but reminder authority still requires .60.
  for (const [mode, threshold, score, canRemind] of [
    ['follow', .40, .42, false], ['follow', .40, .599, false], ['follow', .40, .60, true],
    ['barge', .50, .50, false], ['barge', .50, .599, false], ['barge', .50, .60, true],
  ]) {
    const request = randomUUID();
    const voiceAuth = { ...proof, mode, threshold, score };
    assert.equal((await submit(base + 'room/requests/' + request, roomToken, { voiceAuth })).status, 202);
    const msg = messages.at(-1);
    assert.equal(bridge.verifiedMessage(agent.id, request, msg), true);
    assert.deepEqual(msg.source.voiceAuth, voiceAuth);
    const claim = reminderClaim(null, ++turn, msg, 'fixture-owner', bridge.isVerifiedRoomRequest.bind(bridge, agent.id));
    assert.equal(claim.verified, canRemind);
    bridge.state(request, 'completed');
    assert.equal(bridge.verifiedMessage(agent.id, request, msg), false);
  }

  // Stale or proof-less queued rows from a prior version must not enter the owner's inbox at recovery.
  const waiting = Promise.withResolvers(), requests = [], removed = [];
  const pending = new Bridge(':memory:', () => agent.id, () => waiting.promise, soul);
  for (const [voiceAuth, created, admitted] of [[null, Date.now(), 0], [JSON.stringify(proof), 0, 0],
    [JSON.stringify(proof), Date.now(), 0], [JSON.stringify(proof), Date.now(), 1]]) {
    const request = randomUUID();
    requests.push(request);
    pending.db.prepare("INSERT INTO request (id,session,digest,body,channel,voice_auth,created,admitted) VALUES (?,?,?,'试录','room',?,?,?)")
      .run(request, agent.id, createHash('sha256').update('试录').digest('hex'), voiceAuth, created, admitted);
  }
  const admitted = requests.at(-1);
  assert.equal(pending.isVerifiedRoomRequest(agent.id, admitted, proof), true);
  const recovery = pending.recover();
  for (const request of requests) {
    assert.equal(pending.get(request).status, 'failed');
    assert.equal(pending.get(request).body, null);
    assert.equal(pending.isVerifiedRoomRequest(agent.id, request, proof), false);
  }
  waiting.resolve({agent:{...agent, inbox:{
    nextTurn:[{id:admitted, source:{kind:'fish-soul/room-voice',rpcId:admitted}}], remove:id=>removed.push(id),
  }}});
  await recovery;
  assert.deepEqual(removed,[admitted]);
  assert.ok(!messages.some(msg => requests.includes(msg.id)));
  pending.close();

  const desktop = base + 'requests/' + randomUUID();
  assert.equal((await submit(desktop, desktopToken)).status, 202);
  assert.equal(messages.at(-1).source.voiceAuth, undefined);
  for (const token of [null, '', desktopToken]) {
    const legacy = await endpoint(token);
    assert.equal((await submit(legacy + 'room/requests/' + randomUUID(), desktopToken)).status, 401);
    assert.equal((await fetch(legacy + 'room/requests/' + id, {
      headers: { Authorization: 'Bearer ' + desktopToken },
    })).status, 401);
  }
  // A transfer may keep the same DSH session. Pending work and the follow-up
  // window must still be scoped to the original chat_session row.
  const row = { id: 7, session_id: agent.id, status: 'active' };
  const delayed = Promise.withResolvers();
  const pinned = new Bridge(':memory:', () => row, async () => ({ agent }), soul, () => true, () => delayed.promise);
  try {
    const stale = [randomUUID(), randomUUID()];
    await pinned.put(stale[0], '测试桌宠');
    await pinned.put(stale[1], '测试房间', 'room', proof);
    row.id++;
    delayed.resolve();
    await new Promise(resolve => setImmediate(resolve));
    for (const id of stale) {
      assert.equal(pinned.get(id).status, 'failed');
      assert.ok(!messages.some(m => m.id === id));
    }
    const fresh = randomUUID();
    await pinned.put(fresh, '新的一轮', 'room', proof);
    await new Promise(resolve => setImmediate(resolve));
    const message = messages.at(-1);
    assert.equal(message.id, fresh);
    pinned.claimed({ agent, message, turn: 1 });
    pinned.event(agent, { type: 'user/message', data: message });
    pinned.event(agent, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '答复' }] } } });
    pinned.event(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(pinned.maySupplement(fresh, agent.id), true);
    row.id++;
    assert.equal(pinned.maySupplement(fresh, agent.id), false);
    assert.equal((await pinned.put(randomUUID(), '补充', 'room', { ...proof, after: fresh }))[1], 'supplement_expired');
    assert.equal(pinned.get(fresh).status, 'completed');
  } finally { pinned.close(); }

  console.log('Room proof, mixed turns, tool restrictions, recovery and final-only reminder replies passed.');
} finally {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  bridge.close();
}

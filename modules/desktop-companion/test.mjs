import { ReplyTurns } from '../../packages/soul-core/lib/reply-turns.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Bridge, serverFor } from './bridge.mjs';
import { ChatGateway } from '@zhaoyue-soul/core/gateway';
import { createExtensionRegistry, SOURCE_DESKTOP_PET } from '@zhaoyue-soul/core/sdk';

const directory = mkdtempSync(join(tmpdir(), 'desktop-pet-test-'));
const db = join(directory, 'receipts.sqlite');
const auth = { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' };
const queue = [];
const override = new Map();
const recorded = [], confirmed = [];
let binding = 'owner-1';
let enabled = true;
const original = { id: binding, followup: (message) => queue.push(message), inbox: { nextTurn: [], remove() {} } };
const nextOwner = { ...original, id: 'owner-2' };
const build = () => new Bridge(db, () => binding,
  async (id) => ({ agent: [original, nextOwner].find((agent) => agent.id === id) }), {
    beginDesktopPetTurn: (id, text) => override.set(id, text),
    clearDesktopPetTurn: (id) => override.delete(id),
    confirmLocalReply: (...args) => confirmed.push(args),
    recordDesktopPetTurn: (...args) => recorded.push(args),
  }, () => enabled);
let bridge = build();
bridge.trustedHosts = () => ['2'];
const server = serverFor(bridge, 'fixture', null, null, 'room-fixture');

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `http://127.0.0.1:${server.address().port}/v1/requests/`;
  const id = randomUUID();
  const get = (requestId = id) => fetch(address + requestId, { headers: auth });
  const put = (text, requestId = id) => fetch(address + requestId, { headers: auth, method: 'PUT', body: JSON.stringify({ text }) });
  assert.equal((await fetch(address + id)).status, 401);
  const unknown = await get();
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { code: 'unknown_request' });
  assert.equal((await put('  ')).status, 400);
  assert.equal((await put('你'.repeat(13_000))).status, 413);
  const previousZone = process.env.ZHAOYUE_TIME_ZONE;
  process.env.ZHAOYUE_TIME_ZONE = 'Europe/Paris';
  const duplicates = await Promise.all([put('看看窗口'), put('看看窗口')]);
  if (previousZone === undefined) delete process.env.ZHAOYUE_TIME_ZONE;
  else process.env.ZHAOYUE_TIME_ZONE = previousZone;
  for (const response of duplicates) {
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: 'queued' });
  }
  assert.equal((await put('另一条')).status, 409);
  assert.equal(queue.length, 1);
  enabled = false;
  const blocked = await put('只验证接入开关', randomUUID());
  assert.equal(blocked.status, 503);
  assert.deepEqual(await blocked.json(), { code: 'desktop_pet_disabled' });
  assert.equal((await put('看看窗口')).status, 202);
  assert.equal((await get()).status, 202);
  enabled = true;

  const [message] = queue;
  assert.equal(bridge.get(id).session, original.id);
  assert.equal(message.source.kind, SOURCE_DESKTOP_PET);
  assert.doesNotMatch(message.content[0].text, /host="2"|昭玥/);
  assert.equal(message.source.clientTimeZone, 'Europe/Paris');
  bridge.claimed({ agent: original, message, turn: 42 });
  assert.equal(override.get(original.id), '看看窗口');
  assert.deepEqual(await (await get()).json(), { status: 'waiting' });
  bridge.event(original, { type: 'user/message', data: message });
  bridge.event(original, { type: 'user/message', data: { source: { kind: 'runtime-context' } } });

  const exec = { agent: original, arguments: { host: '2' }, name: 'mcp__openterminal__desktop_screenshot', callId: 'call-1' };
  const allow = () => ({ kind: 'allow' });
  assert.equal((await bridge.guard(exec, allow)).kind, 'deny');
  assert.equal((await bridge.execute(exec, assert.fail)).isError, true);
  bridge.extensions = createExtensionRegistry();
  const endShare = bridge.extensions.registerChannelBridge('desktop-pet', {
    screenGrant: (sid, _, host) => sid === original.id && host === '2' && 'synthetic:0',
  });
  const otherHost = 'other-fixture';
  for (const host of [undefined, otherHost]) {
    assert.equal((await bridge.guard({ ...exec, arguments: { host } }, allow)).kind, 'deny');
  }
  assert.equal((await bridge.guard({ ...exec, arguments: { host: '2' } }, allow)).kind, 'allow');
  const pendingTool = Promise.withResolvers();
  const finishedTool = bridge.execute(exec, () => pendingTool.promise);
  assert.deepEqual(await (await get()).json(), { status: 'tool', tool: '正在看主力机屏幕', lastTool: exec.name });
  const browser = { ...exec, name: 'mcp__openterminal__browser_view', callId: 'call-2' };
  await bridge.execute(browser, async () => {});
  assert.deepEqual(await (await get()).json(), { status: 'tool', tool: '正在看主力机屏幕', lastTool: browser.name });
  pendingTool.resolve();
  await finishedTool;
  endShare();
  assert.equal((await bridge.guard(exec, allow)).kind, 'deny');
  assert.equal((await bridge.guard(browser, allow)).kind, 'allow');
  assert.deepEqual(await (await get()).json(), { status: 'waiting', lastTool: browser.name });

  const answer = (turn, text) => bridge.event(original, {
    type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } },
  });
  answer(43, '别的轮次');
  answer(42, '窗口看到了。');
  bridge.event(original, { type: 'turn/end', data: { turn: 42, reason: { kind: 'completed' } } });
  assert.equal(override.has(original.id), false);
  assert.deepEqual(await (await get()).json(), { status: 'completed', answer: '窗口看到了。', lastTool: browser.name });
  assert.equal(bridge.get(id).body, null);
  // Once the desktop turn ends, the next guard handles host selection.
  assert.equal((await bridge.guard({ ...exec, arguments: { host: otherHost } }, allow)).kind, 'allow');

  const outbound = [];
  const gateway = Object.assign(Object.create(ChatGateway.prototype), {
    bound: new Map([[original.id, {}]]), replies: new ReplyTurns(), waiters: new Map(),
    getConfig: () => ({ sessions: { replyTarget: 'qq' } }),
    sendReply: async (_, state) => { outbound.push([state.channelId, state.text]); return true; },
  });
  const relay = (type, data) => gateway.onSessionEvent(original, { type, data });
  const assistant = (text) => relay('assistant/message', { message: { content: [{ type: 'text', text }] } });
  const end = () => relay('turn/end', { reason: { kind: 'completed' } });
  relay('user/message', message);
  gateway.replies.open(original.id).channelId = 'private:test'; // QQ starts preparing a separate queued turn.
  assistant('桌宠答复');
  end();
  assert.deepEqual(outbound, []);
  relay('user/message', { source: { kind: 'fish-soul/qq', channelId: 'private:test' } });
  assistant('QQ 答复');
  end();
  assert.deepEqual(outbound, [['private:test', 'QQ 答复']]);
  relay('user/message', message);
  relay('user/message', { source: { kind: 'fish-soul/qq', channelId: 'private:test' } });
  assistant('混合回合');
  end();
  assert.deepEqual(outbound, [['private:test', 'QQ 答复']]);

  const bindings = new DatabaseSync(':memory:');
  bindings.exec(`CREATE TABLE chat_session (id INTEGER PRIMARY KEY, session_id TEXT, channel TEXT, channel_id TEXT, status TEXT);
    INSERT INTO chat_session (session_id, channel, channel_id, status) VALUES ('retired', 'hub', 'owner:master', 'retired'),
      ('bili-only', 'bili', 'bili:123', 'active'), ('qq-only', 'qq', 'private:12345', 'active');`);
  gateway.db = bindings;
  gateway.getConfig = () => ({ masterQqUin: '12345', qq: { enabled: true }, bili: { masterUid: '123' } });
  for (const channelId of ['bili:123', 'private:12345'])
    assert.equal(gateway.sessionOwnerChat({ channelId, chatType: 'private' }).channelId, 'owner:master');
  assert.equal(gateway.desktopPetBinding(), null);
  bindings.exec("INSERT INTO chat_session VALUES (4, 'shared', 'hub', 'owner:master', 'active')");
  assert.deepEqual(gateway.desktopPetBinding(), gateway.ownerAnchorSession());
  assert.equal(gateway.desktopPetBinding().session_id, 'shared');
  bindings.exec("UPDATE chat_session SET status = 'retired' WHERE session_id = 'shared'");
  assert.equal(gateway.desktopPetBinding(), null);
  bindings.close();

  // Only the final assistant text can select an expression. Voice cues stay
  // in the original TTS input and are omitted from the conversation journal.
  binding = nextOwner.id;
  const expressionId = randomUUID();
  const prompt = '晚安，今天怎么样？';
  const raw = '[语音]【语气：害羞】太棒了，你还记得呀。';
  const expected = { status: 'completed', answer: raw, expression: { emotion: 'amused', intensity: 0.5, gesture: 'shy', mood: 'shy' } };
  assert.deepEqual(await (await put(prompt, expressionId)).json(), { status: 'queued' });
  const input = queue.at(-1);
  bridge.claimed({ agent: nextOwner, message: input, turn: 44 });
  bridge.event(nextOwner, { type: 'user/message', data: input });
  bridge.event(nextOwner, { type: 'assistant/message', data: { turn: 44, message: { content: [{ type: 'text', text: raw }] } } });
  assert.deepEqual(await (await get(expressionId)).json(), { status: 'waiting' });
  bridge.event(nextOwner, { type: 'turn/end', data: { turn: 44, reason: { kind: 'completed' } } });
  assert.deepEqual(await (await get(expressionId)).json(), expected);
  assert.deepEqual(await (await put(prompt, expressionId)).json(), expected);
  assert.equal(bridge.get(expressionId).detail, raw);
  assert.deepEqual(recorded.at(-1), [expressionId, prompt, '太棒了，你还记得呀。']);
  assert.equal(recorded.length, 2);
  assert.equal(confirmed.length, 2);
  assert.deepEqual(confirmed.at(-1), [nextOwner.id, '太棒了，你还记得呀。', 44]);

  const seed = bridge.db.prepare(`INSERT INTO request (id, session, digest, status, detail, created, channel)
    VALUES (?, 'fixture', 'fixture', ?, ?, 0, ?)`);
  for (const [cue, mood, emotion] of [
    ['开心', 'happy', 'cheer'], ['俏皮', 'playful', 'amused'], ['轻声温柔', 'warm', 'amused'],
    ['轻声，害羞', 'shy', 'amused'], ['惊讶', 'surprised', 'curious'], ['悲伤', 'sad', 'worried'],
    ['生气', 'angry', 'focused'], ['困倦', 'sleepy', 'sleepy'], ['认真', 'focused', 'focused'],
  ]) {
    const rid = randomUUID();
    seed.run(rid, 'completed', `【语气：${cue}】收到。`, 'desktop-pet');
    const result = await (await get(rid)).json();
    assert.equal(result.expression.mood, mood);
    assert.equal(result.expression.emotion, emotion);
    assert.ok(result.expression.intensity > 0 && result.expression.intensity <= 1);
  }
  for (const [reply, emotion] of [
    ['太棒了，成功啦！', 'cheer'], ['哈哈哈，逗你的。', 'amused'], ['晚安，做个好梦。', 'sleepy'],
    ['别怕，我陪你。', 'worried'], ['<cot text=惊讶>真的呀？</cot>', 'curious'], ['【语气：认真】听到了。', 'focused'],
    ['「太棒了」是例句。'], ['> 晚安。'], ['晚安是一个词。'], ['太好了？'], ['说明：晚安。'],
    ['【语气：未知】太棒了！'], ['【语气：开心】'], ['<cot text=轻笑>嘿嘿！'], ['哈哈，`code`'],
    ['太棒了，\n```js\nconst sample = "晚安"\n```'], ['```\n【语气：开心】太棒了！\n```'],
  ]) {
    const rid = randomUUID();
    seed.run(rid, 'completed', reply, 'desktop-pet');
    const result = await (await get(rid)).json();
    assert.equal(result.answer, reply);
    assert.equal(result.expression?.emotion, emotion, reply);
    if (!emotion) assert.equal('expression' in result, false);
  }
  const roomId = randomUUID();
  seed.run(roomId, 'completed', raw, 'room');
  const room = await fetch(address.replace('/v1/', '/v1/room/') + roomId, { headers: { Authorization: 'Bearer room-fixture' } });
  assert.deepEqual(await room.json(), { status: 'completed', answer: raw });
  const failed = randomUUID();
  seed.run(failed, 'failed', '晚安。', 'desktop-pet');
  assert.deepEqual(await (await get(failed)).json(), { status: 'failed', error: '晚安。' });

  const second = randomUUID();
  assert.equal((await put('下一轮', second)).status, 202);
  assert.equal(bridge.get(second).session, nextOwner.id);
  bridge.close();
  bridge = build();
  await bridge.recover();
  assert.equal(bridge.get(id).status, 'completed');
  assert.equal(bridge.get(id).last_tool, browser.name);
  assert.equal(bridge.get(second).status, 'failed');
  assert.equal(queue.length, 3);
  assert.equal((await bridge.put(second, '下一轮'))[0].status, 'failed');
  assert.equal(queue.length, 3);
} finally {
  server.close();
  server.closeAllConnections();
  bridge.close();
  rmSync(directory, { recursive: true, force: true });
}
console.log('Desktop pet protocol, receipt recovery, Open Terminal scope and tool state checks passed.');

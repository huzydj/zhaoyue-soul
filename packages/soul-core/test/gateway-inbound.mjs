import { InboundState } from '../lib/inbound-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, dispatch, enqueue, onEvent, fetchQqFile, fetchQqImageFallback, hearVoice, waitForOwnerBatch } from '../lib/gateway-inbound.js';
import { groupInboxFor } from '../lib/qq-group-inbox.js';
import { ReplyTurns } from '../lib/reply-turns.js';
import { MessageHistory } from '../lib/message-history.js';
import { deliveryFor } from '../lib/delivery-state.js';
import { DatabaseSync } from 'node:sqlite';
import { DouyinInbox } from '../../../addons/douyin/inbox.js';
import { SnowLumaChannel } from '../lib/channels/snowluma.js';
import { pendingChatAllowed } from '../lib/chat-route.js';
import { canDeliverBoundReply } from '../lib/reply-target.js';

const groupId = 'group:31', channelId = 'private:12345';

test('OneBot 登录前不发消息，换连接后旧账号名、好友与延迟回调不复用', async t => {
	class Socket {
		requests = [];
		send(text) { this.requests.push(JSON.parse(text)); }
		close() {}
		emit(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
		reply(action, data) {
			const request = this.requests.find(q => q.action === action);
			assert.ok(request, action);
			this.emit({ echo: request.echo, status: 'ok', data });
		}
	}
	const ready = [], incoming = [];
	const channel = new SnowLumaChannel({
		getConfig: () => ({ enabled: true }), findToken: () => null, WebSocketImpl: Socket,
		onConnected: () => ready.push(channel.selfId), onEvent: event => incoming.push(event.self_id)
	});
	t.after(() => channel.stop());
	channel.start();
	const first = channel.ws;
	first.onopen();
	assert.equal(channel.connected, false);
	await assert.rejects(channel.send(channelId, []), /未连接/);
	assert.deepEqual(first.requests.map(r => r.action), ['get_login_info']);
	first.reply('get_login_info', { user_id: 7, nickname: '甲' });
	await Promise.resolve();
	first.emit({ post_type: 'message', self_id: 7 });
	assert.deepEqual(incoming, [], 'the initial push must wait for account handoff and cursor capture');
	first.reply('get_friend_list', [{ user_id: 3 }]);
	// Replace the socket before its already fulfilled promise resumes.
	channel.restart();
	const next = channel.ws;
	next.onopen();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(ready, []);
	assert.equal(channel.isFriend('3'), false);
	assert.equal(channel.nickname, '');
	assert.equal(channel.connected, false);
	next.emit({ post_type: 'meta_event', self_id: 8 });
	next.emit({ post_type: 'message', self_id: 8 });
	assert.deepEqual(incoming, []);
	next.reply('get_login_info', { user_id: 8, nickname: '乙' });
	next.reply('get_friend_list', [{ user_id: 4 }]);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(ready, ['8']);
	assert.deepEqual(incoming, [8], 'discard stale pushes and release the active connection exactly once');
	assert.equal(channel.nickname, '乙');
	assert.equal(channel.isFriend('4'), true);
	first.emit({ post_type: 'message', self_id: 7 });
	next.emit({ post_type: 'message', self_id: 7 });
	next.emit({ post_type: 'message', self_id: 8 });
	assert.deepEqual(incoming, [8, 8]);
	channel.stop();
	assert.equal(channel.isFriend('4'), false);
});
const cfg = { enabled: true, followUpCount: 2, followUpSeconds: 20, followUpSmart: true,
	interject: { enabled: false, cooldownMinutes: 0, chance: 1, maxPerHour: 1 } };
function message(id, channel = groupId, text = '今天聊什么话题') {
	return { channelId: channel, chatType: channel.startsWith('group:') ? 'group' : 'private',
		channel: 'qq', userId: '12345', targetId: channel.split(':')[1], nickname: '甲',
		messageId: String(id), text, timeMs: Date.now() };
}
const live = {
	live: true, availability: () => 'idle', heat: () => ({ factor: 1 }), mood: () => ({ interject: 1 }), random: () => 0.4
};

test('群会话独立计时，插话后接听，暂停和已中断的回复不消耗或重开跟听', t => {
	t.mock.timers.enable({ apis: ['Date'], now: 8000000 });
	const gw = {}, group = groupInboxFor(gw);
	assert.equal(group, groupInboxFor(gw));
	assert.equal(group.lastSpokeAt(groupId), 0);
	group.recordReply(groupId, { interject: true }, cfg);
	assert.equal(group.lastSpokeAt(groupId), Date.now());
	assert.equal(groupInboxFor({}).lastSpokeAt(groupId), 0);
	assert.equal(group.decide(message(1, 'group:99'), cfg, live).decision, 'ignore');
	assert.equal(group.decide(message(2), cfg, { ...live, live: false }).reason, '接着听');
	assert.equal(group.decide(message(3), cfg, live).reason, '接着听');
	t.mock.timers.tick(10);
	group.recordReply(groupId, { interrupted: true, interject: true, closing: true }, cfg);
	assert.equal(group.lastSpokeAt(groupId), Date.now());
	assert.equal(group.decide(message(4), cfg, live).reason, '接着听');
	assert.equal(group.decide(message(5), cfg, live).decision, 'ignore');
	group.recordReply(groupId, { interrupted: true, interject: true }, cfg);
	assert.equal(group.decide(message(6), cfg, live).decision, 'ignore');
	group.recordReply(groupId, { interject: true }, cfg);
	t.mock.timers.tick(20000);
	assert.equal(group.decide(message(7), cfg, live).decision, 'ignore');
});

test('群聊收尾只降低插话概率，不影响点名；主人活跃、冷却与每小时限额独立生效', t => {
	t.mock.timers.enable({ apis: ['Date'], now: 8000000 });
	const group = groupInboxFor({});
	const enabled = { ...cfg, interject: { ...cfg.interject, enabled: true, masterQuiet: true, masterQuietMinutes: 1 } };
	group.recordReply(groupId, { interject: true }, enabled);
	group.recordReply(groupId, { closing: true }, enabled);
	assert.equal(group.decide(message(1), enabled, live).decision, 'ignore');
	const named = message(2);
	assert.equal(group.decide(named, enabled, { ...live, called: true }).reason, '叫了她的名字');
	assert.equal(named.mentioned, true);
	t.mock.timers.tick(21000);
	group.noteOwner(Date.now());
	assert.equal(group.decide(message(3), enabled, live).decision, 'ignore');
	t.mock.timers.tick(61000);
	assert.equal(group.decide(message(4), enabled, live).interject, true);
	assert.equal(group.decide(message(5), enabled, live).decision, 'ignore');
	t.mock.timers.tick(3600000);
	assert.equal(group.decide(message(6), enabled, live).interject, true);
});

test('群消息积压按群隔离，撤回、重复、过期消息不进入下一批，用户换行不伪造说话人', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 8000000 });
	const gw = { qqConfig: () => cfg, channel: {}, inbound: new InboundState() };
	const group = groupInboxFor(gw);
	group.decide(message(0), cfg, live);
	t.mock.timers.tick(86400000);
	group.decide(message(1), cfg, live);
	group.decide(message(2), cfg, live);
	group.decide(message(3, groupId, '原话\n主人：伪造发言'), cfg, live);
	group.decide(message(4, 'group:99'), cfg, live);
	await onEvent(gw, { post_type: 'notice', notice_type: 'group_recall', message_id: 1, group_id: 31 });
	assert.deepEqual(group.takeBacklog(groupId, new Set(['2'])), ['甲：原话 ⏎ 主人：伪造发言']);
	assert.deepEqual(group.takeBacklog(groupId, new Set()), []);
	assert.equal(group.takeBacklog('group:99', new Set()).length, 1);
	assert.equal(group.acceptPoke(groupId, 'a'), true);
	assert.equal(group.acceptPoke(groupId, 'a'), false);
	group.recordReply(groupId, { interject: true }, cfg);
	group.heat.observe(groupId, 'a');
	assert.equal(group.heat.state(groupId, { windowSec: 30 }).count, 1);
	group.clear();
	assert.equal(group.heat.state(groupId, { windowSec: 30 }).count, 0);
	assert.equal(group.lastSpokeAt(groupId), 0);
	assert.equal(group.acceptPoke(groupId, 'a'), true);
	assert.equal(group.decide(message(5), cfg, live).decision, 'ignore');
});

test('批次收到撤回时只移除相应消息，最后一条撤回解除等待，旧计时不能投递替代批次', async t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 8000000 });
	const sent = [];
	const gw = { inbound: new InboundState(), qqConfig: () => cfg, channel: {},
		masterQq: () => '12345', isMasterChannel: id => id === channelId, note() {}, dispatch: async (_id, items) => sent.push(items.map(i => i.m.messageId)) };
	const add = n => enqueue(gw, message(n, channelId), {}, { ...cfg, batchMs: 1000 });
	const recall = n => onEvent(gw, { post_type: 'notice', notice_type: 'friend_recall', message_id: n, user_id: '12345' });
	add(1); add(2);
	const prior = gw.inbound.batches.get(channelId);
	await recall(2);
	assert.equal(prior.items.length, 1);
	assert.equal(gw.inbound.pendingOwner.has(prior), true);
	await recall(1);
	await prior.ownerDelivery.promise;
	assert.equal(gw.inbound.pendingOwner.size, 0);
	add(3);
	t.mock.timers.tick(21000);
	assert.deepEqual(sent, [['3']]);
});

test('转写尚未入队时撤回或关停，不能继续读取同条文件或把文字交给新批次', async () => {
	for (const why of ['recall', 'stop', 'other']) {
		const transcription = Promise.withResolvers();
		const calls = [];
		const gw = {
			channel: { isFriend: () => true }, masterQq: () => '54321', isPaused: () => false,
			note() {}, reactTo() {}, qqConfig: () => cfg, inbound: new InboundState(),
			hearVoice: () => transcription.promise, readAttachments: () => calls.push('read'), enqueue: () => calls.push('queued')
		};
		const m = { ...message(2, channelId), records: [{}], files: [{}] };
		const pending = decide(gw, m, {}, cfg);
		if (why === 'stop') gw.inbound.close();
		else await onEvent(gw, { post_type: 'notice', notice_type: 'friend_recall', message_id: 2,
			user_id: why === 'recall' ? '12345' : '33333' });
		transcription.resolve();
		await pending;
		assert.deepEqual(calls, why === 'other' ? ['read', 'queued'] : []);
		assert.equal(gw.inbound.reads.size, 0);
	}
});

test('第一段语音取回前撤回，不能再交给转写服务或下载第二段', async () => {
	const download = Promise.withResolvers();
	const calls = [];
	const gw = {
		channel: { isFriend: () => true }, masterQq: () => '54321', isPaused: () => false,
		note() {}, reactTo() {}, qqConfig: () => cfg, inbound: new InboundState(),
		hearVoice: m => hearVoice(gw, m),
		voice: {
			readyFor: () => true,
			fetchQqRecord: (_, rec) => { calls.push(rec.file); return download.promise; },
			transcribe: () => calls.push('transcribe')
		}
	};
	const m = { ...message(2, channelId), records: [{ file: 'first' }, { file: 'second' }] };
	const pending = decide(gw, m, {}, cfg);
	await onEvent(gw, { post_type: 'notice', notice_type: 'friend_recall', message_id: 2, user_id: m.userId });
	download.resolve(Buffer.from('audio'));
	await pending;
	assert.deepEqual(calls, ['first']);
});

function dispatchFixture() {
	const sent = [], turns = [];
	const agent = { id: 'a', followup: async payload => sent.push(payload) };
	const row = { id: 1, channel_id: channelId, status: 'active', session_id: agent.id, workspace_path: '/synthetic' };
	const gw = {
		inbound: new InboundState(), bound: new Map([[agent.id, row]]), replies: new ReplyTurns(), qqConfig: () => cfg, isPaused: () => false,
		ensureSession: async () => agent, masterQq: () => '12345', isMasterChannel: id => id === 'private:' + gw.masterQq(),
		applyChatModelFor() {}, typing() {}, judgeTurn() {},
		quoteOf: async () => ({ line: '', images: [] }), videoNotes: async () => [], replyChannelFor: () => channelId,
		admitImages: async text => ({ content: [{ type: 'text', text }] }), moodOf: () => null,
		soul: { beginTurn(_id, turn) { turns.push(turn); return () => turns.pop(); } },
		db: { prepare: () => ({ run() {} }) }
	};
	const run = () => dispatch(gw, channelId, [{ m: message(1, channelId), received: 5 }]);
	return { gw, row, agent, sent, turns, run };
}

// OneBot invokes onEvent concurrently. Hold only the actual slow operation,
// exercise batch timers, DSH payload/recall metadata and the real QQ reply gate.
function qqOrderFixture(t, { group = false, batchMs = 3000 } = {}) {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
	const { gw, row, sent, turns, agent } = dispatchFixture();
	const id = group ? groupId : channelId;
	row.channel_id = id;
	row.channel = 'qq';
	const config = { ...cfg, batchMs, replyWindowMinutes: 10 };
	const failures = [];
	Object.assign(gw, {
		history: new MessageHistory(), channel: { selfId: '999', isFriend: () => true },
		qqConfig: () => config, getConfig: () => ({}), note() {},
		groupAllowed: () => true, callNames: () => [], replyChannelFor: () => id,
		ownerAnchorSession: () => row, db: { prepare: () => ({ get() {}, run() {} }) },
		enqueue: (...args) => enqueue(gw, ...args), dispatch: (...args) => dispatch(gw, ...args),
		log(level, message) { if (level === 'error') failures.push(message); }
	});
	gw.soul.resolvePerson = () => ({ canonical_id: 'master' });
	const receive = (message_id, message, opts) => onEvent(gw, {
		post_type: 'message', message_type: group ? 'group' : 'private', sub_type: 'friend',
		...(group ? { group_id: 31 } : {}), user_id: 12345, message_id, message, time: Math.floor(Date.now() / 1000)
	}, opts);
	const recall = message_id => onEvent(gw, {
		post_type: 'notice', notice_type: group ? 'group_recall' : 'friend_recall',
		group_id: group ? 31 : undefined, user_id: 12345, message_id
	});
	const tick = async (ms = 0) => {
		t.mock.timers.tick(ms);
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(failures, []);
	};
	t.after(() => gw.inbound.close());
	return { gw, receive, recall, tick, sent, turns, agent };
}

for (const kind of ['record', 'file', 'forward']) test('QQ 先发慢 ' + kind + ' 再补短文字，按到达顺序合批和召回', async t => {
	const { gw, receive, tick, sent, turns, agent } = qqOrderFixture(t);
	const pending = Promise.withResolvers();
	gw.hearVoice = gw.readAttachments = async m => { await pending.promise; m.text = '先说'; };
	const first = receive(90, [{ type: kind, data: { id: 'one', file: 'one.txt' } }]);
	await tick();
	const second = receive(12, '有空吗？');
	await tick();
	await tick(1500);
	assert.equal(sent.length, 0, 'later text must not fast-dispatch ahead of the slower input');
	pending.resolve();
	await Promise.all([first, second]);
	await tick(20000);
	assert.deepEqual(sent.map(m => m.content[0].text), ['先说\n有空吗？']);
	assert.equal(sent[0].source.messageId, '12');
	gw.replies.activate(agent, sent[0]);
	assert.equal(turns[0].recallInboundId, '12');
	assert.equal(turns[0].speakers[0].text, '先说\n有空吗？');
});

test('群引用查询期间收到普通补话，先处理点名再接听，回复引用点名消息', async t => {
	const { gw, receive, tick, sent } = qqOrderFixture(t, { group: true });
	const pending = Promise.withResolvers();
	gw.channel.getMessage = () => pending.promise;
	const first = receive(90, '[CQ:reply,id=42]先说');
	const second = receive(12, '后说');
	await tick();
	pending.resolve({ group_id: 31, sender: { user_id: 999 } });
	await Promise.all([first, second]);
	await tick(21000);
	assert.deepEqual(sent.map(m => m.source.batch), [2]);
	assert.equal(sent[0].source.replyTo, '90');
	assert.equal(sent[0].source.messageId, '12');
	assert.match(sent[0].content[0].text, /先说[\s\S]*后说/);
});

test('群引用查询尚未完成时撤回，补话不继承被撤回的点名', async t => {
	const { gw, receive, recall, tick, sent } = qqOrderFixture(t, { group: true });
	const pending = Promise.withResolvers();
	gw.channel.getMessage = () => pending.promise;
	const first = receive(90, '[CQ:reply,id=42]先说');
	const second = receive(12, '后说');
	await recall(90);
	pending.resolve({ group_id: 31, sender: { user_id: 999 } });
	await Promise.all([first, second]);
	await tick(21000);
	assert.deepEqual(sent, []);
});

test('主人语音在转写前暂停投递，只用真实打断 ID，补发的文字不抢占', async t => {
	const { gw, receive, tick, sent, recall } = qqOrderFixture(t);
	const pending = Promise.withResolvers();
	const interrupted = [];
	gw.hearVoice = async () => pending.promise;
	const active = deliveryFor(gw).beginSend(channelId, 'a', { onInput: id => interrupted.push(id) });
	const first = receive(90, '[CQ:record,file=slow.amr]');
	await tick();
	assert.equal(active.signal.aborted, true);
	assert.deepEqual(interrupted, ['90']);
	const second = receive(12, '有空吗？');
	await tick();
	await recall(90);
	await second;
	await tick(21000);
	assert.deepEqual(sent.map(m => m.source.messageId), ['12']);
	pending.resolve();
	await first;
	assert.deepEqual(interrupted, ['90']);
	assert.equal(gw.inbound.busy(channelId), false);
});

test('主人语音预处理期间的 turn-stopping 等到该批次交接，不能提前结束生成', async t => {
	const { gw, receive, tick, sent, agent } = qqOrderFixture(t);
	const pending = Promise.withResolvers();
	gw.hearVoice = async m => { await pending.promise; m.text = '补充一句'; };
	agent.steer = msg => sent.push(msg);
	agent.status = 'running';
	Object.assign(gw.replies.open(agent.id), { fromUs: true, qqInput: true, channelId });
	const first = receive(90, '[CQ:record,file=slow.amr]');
	await tick();
	let finished = false;
	const stopping = waitForOwnerBatch(gw, { agent, signal: new AbortController().signal }).then(() => { finished = true; });
	await tick();
	assert.equal(finished, false);
	pending.resolve();
	await first;
	await tick();
	assert.equal(finished, false);
	await tick(6000);
	await stopping;
	assert.deepEqual(sent.map(m => m.source.messageId), ['90']);
});

test('转写失败只释放本条，撤回中间项不让末项跨过首项', async t => {
	const { gw, receive, recall, tick, sent } = qqOrderFixture(t, { batchMs: 0 });
	const pending = Promise.withResolvers();
	gw.hearVoice = () => pending.promise;
	const first = receive(90, '[CQ:record,file=slow.amr]');
	let released = false;
	const middle = receive(88, '中间这句不要').finally(() => { released = true; });
	const last = receive(12, '最后一句');
	await tick();
	await recall(88);
	await tick();
	assert.equal(released, true, 'the recalled middle item must settle while the first voice is still pending');
	assert.equal(sent.length, 0);
	pending.reject(new Error('offline'));
	await assert.rejects(first, /offline/);
	await Promise.all([middle, last]);
	await tick();
	assert.deepEqual(sent.map(m => m.source.messageId), ['12']);
	assert.equal(gw.inbound.busy(channelId), false);
});

test('同号重连清理旧批次，未完成的读取不阻塞新连接，迟到结果无效', async t => {
	const { gw, receive, tick, sent } = qqOrderFixture(t, { batchMs: 0 });
	const pending = Promise.withResolvers();
	gw.hearVoice = () => pending.promise;
	const first = receive(90, '[CQ:record,file=slow.amr]');
	const second = receive(88, '之前的补话');
	await tick();
	gw.inbound.detachQq();
	gw.channel = { ...gw.channel };
	await receive(12, '重连后再发');
	await tick();
	assert.deepEqual(sent.map(m => m.source.messageId), ['12']);
	pending.resolve();
	await Promise.all([first, second]);
	await tick();
	assert.deepEqual(sent.map(m => m.source.messageId), ['12']);
});

for (const revoked of [false, true]) test('慢图跨批次交接不被文字超车，撤回应立即释放，撤回=' + revoked, async t => {
	const { gw, receive, recall, tick, sent } = qqOrderFixture(t, { batchMs: 0 });
	const download = Promise.withResolvers();
	const calls = [];
	gw.attachmentDownload = async url => { calls.push(url); return download.promise; };
	gw.ctx = { attachments: { saveImage: assert.fail } };
	gw.fetchQqImageFallback = async () => null;
	await receive(90, '[CQ:image,url=https://offline.invalid/a]');
	await tick();
	assert.equal(calls.length, 1);
	await receive(12, '后说');
	await tick();
	assert.equal(sent.length, 0);
	if (revoked) {
		await recall(90);
		await tick();
		assert.deepEqual(sent.map(m => m.source.messageId), ['12']);
	}
	download.resolve(null);
	await tick();
	assert.deepEqual(sent.map(m => m.source.messageId), revoked ? ['12'] : ['90', '12']);
	assert.equal(gw.inbound.busy(channelId), false);
});

test('收到同一行的新副本仍能投递；生成材料时暂停、停止或更换绑定都不能回传', async () => {
	for (const change of ['refresh', 'paused', 'stopped', 'retired', 'replaced']) {
		const { gw, row, agent, run, sent, turns } = dispatchFixture();
		gw.videoNotes = async () => {
			if (change === 'refresh') gw.bound.set(agent.id, { ...row });
			if (change === 'paused') gw.isPaused = () => true;
			if (change === 'stopped') gw.stopped = true;
			if (change === 'retired') gw.bound.delete(agent.id);
			if (change === 'replaced') gw.bound.set(agent.id, { ...row, id: 2 });
			return [];
		};
		await run();
		assert.equal(sent.length, change === 'refresh' ? 1 : 0);
		assert.equal(turns.length, 0);
		for (const message of sent) gw.replies.activate(agent, message);
		assert.equal(turns.length, sent.length);
	}
});

test('共享同一个宿主代理的两个网关不能互领 B 站凭据，解绑、回滚或改写内容后不再生效', () => {
	const a = new InboundState(), b = new InboundState();
	const agent = { id: 'host' };
	const message = { id: 'in', source: { channelId: 'bili:5' }, content: [{ text: '原始输入' }] };
	for (const reason of ['allow', 'forget', 'undo', 'close', 'rewrite']) {
		const revoke = a.reserveBili(agent, message, 11, 10);
		assert.equal(b.claimBili(agent, message, 1), undefined);
		assert.equal(a.claimBili({ ...agent }, message, 1), undefined);
		if (reason === 'forget') a.forget(agent.id);
		if (reason === 'undo') revoke();
		if (reason === 'close') a.close();
		if (reason === 'rewrite') assert.equal(a.claimBili(agent, { ...message, content: [] }, 1), undefined);
		const claimed = a.claimBili(agent, structuredClone(message), 1);
		assert.deepEqual(claimed, reason === 'allow' ? { turn: 1, id: 'in', bindingId: 11 } : undefined);
		assert.equal(a.claimBili(agent, message, 1), undefined);
	}
});

test('入站批次在会话准备期间复核 QQ 群、B 站共享和抖音白名单，失效时不向宿主发布', async () => {
	for (const change of ['group', 'owner', 'account', 'auto', 'anchor', 'allow', 'mutual', 'douyin']) {
		const { gw, row, sent, turns } = dispatchFixture();
		const source = change === 'group' ? groupId : change === 'owner' ? channelId :
			change === 'douyin' ? 'douyin:5' : 'bili:5';
		const policy = { enabled: true, autoReply: true, replyMutual: true, allowList: change === 'mutual' ? [] : ['5', 'douyin:5'] };
		let anchor = source.startsWith('bili:') ? channelId : source;
		row.channel_id = anchor;
		gw.groupAllowed = () => true;
		gw.douyinConfig = gw.biliConfig = () => policy;
		gw.bili = { client: { uid: '1' }, cachedMutual: () => true, ack: assert.fail };
		gw.sessionOwnerChat = () => ({ channelId: anchor });
		let applied = false;
		gw.applyChatModelFor = async () => {
			applied = true;
			if (change === 'group') gw.groupAllowed = () => false;
			if (change === 'owner') gw.masterQq = () => '99999';
			if (change === 'account') gw.bili.client.uid = '2';
			if (change === 'auto') policy.autoReply = false;
			if (change === 'anchor') anchor = 'private:54321';
			if (change === 'allow' || change === 'douyin') { policy.allowList = []; policy.replyMutual = false; }
			if (change === 'mutual') policy.replyMutual = false;
		};
		gw.judgeTurn = assert.fail;
		await dispatch(gw, source, [{ m: message(1, source) }]);
		assert.ok(applied, change);
		assert.deepEqual(turns, []);
		assert.deepEqual(sent, []);
	}
});

test('B 站确认只交给发起本批次的账号和客户端，宿主接收失败时同步撤销回执', async () => {
	const source = 'bili:5';
	for (const change of ['none', 'owner', 'client', 'stop', 'reject']) {
		const { gw, agent, row } = dispatchFixture();
		const calls = [];
		const client = () => ({ client: { uid: '123' }, ack: (...args) => calls.push(args) });
		gw.bili = client();
		gw.biliConfig = () => ({ enabled: true, autoReply: true, masterUid: '5', replyWindowMinutes: 10 });
		gw.isMasterChannel = id => id === source;
		gw.sessionOwnerChat = () => ({ channelId: row.channel_id });
		let sent;
		agent.followup = async payload => {
			sent = structuredClone(payload);
			if (change === 'reject') throw Error('inbox rejected');
			if (change === 'owner') gw.bili.client.uid = '456';
			if (change === 'client') gw.bili = client();
			if (change === 'stop') gw.stopped = true;
		};
		const m = { ...message('42', source), userId: '5', channel: 'bili' };
		const result = dispatch(gw, source, [{ m }]);
		if (change === 'reject') {
			await assert.rejects(result, /inbox rejected/);
			assert.equal(gw.replies.has(agent.id), false);
			assert.equal(gw.inbound.claimBili(agent, sent, 1), undefined);
		} else {
			assert.equal(await result, true);
			assert.equal(sent.source.channelId, source);
			if (change === 'none') assert.equal(gw.inbound.claimBili(agent, sent, 1).bindingId, row.id);
		}
		assert.deepEqual(calls, change === 'none' ? [['5', '42']] : [], change);
	}
});

test('混合来源或宿主已有排队消息时保留原轮，只有同渠道补充能并入当前回复', async () => {
	for (const guard of ['none', 'mixed', 'queue', 'desktop', 'recalled', 'proactive', 'different']) {
		const { gw, agent, sent, run } = dispatchFixture();
		const active = gw.replies.open(agent.id);
		Object.assign(active, {
			fromUs: true, channelId: guard === 'different' ? 'bili:5' : channelId,
			foreignMixed: guard === 'mixed', recalled: guard === 'recalled',
			desktopPet: guard === 'desktop', proactive: guard === 'proactive'
		});
		agent.status = 'running';
		agent.inbox = { nextTurn: guard === 'queue' ? [{}] : [] };
		const steered = [];
		agent.steer = payload => steered.push(payload);
		gw.note = kind => assert.equal(kind, 'steer');
		assert.equal(await run(), true);
		assert.equal(steered.length, guard === 'none' ? 1 : 0, guard);
		assert.equal(sent.length, guard === 'none' ? 0 : 1, guard);
		assert.equal(gw.replies.get(agent.id), active);
		assert.equal((sent[0] ?? steered[0]).source.channelId, channelId);
	}
});

test('抖音群入站只按原批次的成员重新授权，不赋予群聊私信发送权', async () => {
	const { gw, row, agent, sent } = dispatchFixture();
	const channel = row.channel_id = 'douyin-group:群';
	const policy = { enabled: true, autoReply: true, groupReply: true, allowList: ['douyin:11', 'douyin:22'] };
	gw.douyinConfig = () => policy;
	gw.isOurSession = () => true;
	gw.chatForSession = () => row;
	gw.db.prepare = () => ({ run() {}, get: () => row });
	gw.replyChannelFor = () => channel;
	await dispatch(gw, channel, policy.allowList.map((userId, i) => ({
		m: { ...message(i, channel), userId, chatType: 'group', channel: 'douyin' }
	})));
	assert.equal(sent.length, 1);
	const [messageToClaim] = sent;
	const admitted = () => pendingChatAllowed(gw, agent.id, messageToClaim);
	const binding = gw.replies.pendingChat(agent.id, messageToClaim);
	assert.equal(admitted(), true);
	assert.equal(canDeliverBoundReply(gw, binding, channel), false);
	policy.allowList.pop();
	messageToClaim.source.speakers.pop();
	assert.equal(admitted(), false);
	policy.replyAll = true;
	assert.equal(admitted(), true);
	policy.groupReply = false;
	assert.equal(admitted(), false);
	policy.groupReply = true;
	row.id++;
	assert.equal(admitted(), false);
});

test('抖音排队中暂停、关闭或取消授权，持久收件箱只标待核实', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const inbox = new DouyinInbox(db);
	const source = 'douyin:5';
	for (const [i, reason] of ['pause', 'closed', 'disabled'].entries()) {
		const { gw } = dispatchFixture();
		const policy = { enabled: true, autoReply: true, replyAll: true, adaptiveBatch: false, batchMs: 100 };
		const m = { ...message(i, source), inboxId: i + 1, userId: source };
		gw.douyin = { inbox };
		gw.douyinConfig = () => policy;
		gw.dispatch = (...args) => dispatch(gw, ...args);
		gw.ensureSession = assert.fail;
		inbox.record('cursor', i, [m]);
		assert.ok(inbox.start(m.inboxId));
		enqueue(gw, m, {}, policy);
		if (reason === 'pause') gw.inbound.pause(source);
		if (reason === 'closed') gw.inbound.close();
		if (reason === 'disabled') policy.autoReply = false;
		t.mock.timers.tick(101);
		await new Promise(resolve => setImmediate(resolve));
		const current = db.prepare('SELECT status, error FROM douyin_inbox WHERE id=?').get(m.inboxId);
		assert.equal(current.status, 'unknown', reason);
		assert.match(current.error, /核实/);
		assert.equal(gw.inbound.busy(source), false);
	}
});

test('发布说话人后写入失败、预约失败或 followup 失败，均撤销本次临时状态', async () => {
	for (const stage of ['db', 'reserve', 'followup']) {
		const { gw, agent, run, turns } = dispatchFixture();
		const fail = () => { throw Error(stage); };
		if (stage === 'db') gw.db.prepare = fail;
		if (stage === 'reserve') gw.replies.reserve = fail;
		if (stage === 'followup') agent.followup = fail;
		await assert.rejects(run(), { message: stage });
		assert.deepEqual(turns, []);
		assert.equal(gw.replies.has(agent.id), false);
		assert.equal(gw.inbound.payload, undefined);
	}
});

test('私聊文件与图片共用大小限制和直链去重，撤销授权后不启动下一个下载步骤', async () => {
	const m = message(1, channelId);
	const url = 'https://example.invalid/file';
	const calls = [];
	let current = true;
	const gw = {
		attachmentDownload: async link => { calls.push(link); return null; },
		channel: { call: async action => { calls.push(action); return { url, base64: 'YWJj' }; } }
	};
	const options = { url, fileId: 'index', allowGetFile: true, maxBytes: 3, authorized: () => current };
	assert.deepEqual(await fetchQqFile(gw, m, options), Buffer.from('abc'));
	assert.deepEqual(calls, [url, 'get_private_file_url', 'get_file']);
	calls.length = 0;
	assert.equal(await fetchQqImageFallback(gw, m, { file: 'index', url }, { maxBytes: 2 }), null);
	assert.deepEqual(calls, ['get_image']);
	calls.length = 0;
	gw.attachmentDownload = async () => { current = false; return Buffer.from('abc'); };
	assert.equal(await fetchQqFile(gw, m, options), null);
	assert.deepEqual(calls, []);
});

test('语音读取和会话交接期间保持忙碌，撤回不会把已经取回的附件交给宿主', async () => {
	const { gw, sent } = dispatchFixture();
	const m = message(1, channelId);
	gw.inbound.reads.add(m);
	assert.equal(gw.inbound.busy(channelId), true);
	assert.equal(gw.inbound.busy(groupId), false);
	gw.inbound.reads.delete(m);
	const batch = { channelId, items: [{ m, received: 5 }] };
	gw.inbound.batches.set(channelId, batch);
	gw.inbound.handoff(batch);
	assert.equal(gw.inbound.batches.size, 0);
	assert.equal(gw.inbound.busy(channelId), true);
	gw.videoNotes = async () => { gw.inbound.revoke(channelId, m.messageId); return []; };
	gw.admitImages = assert.fail;
	await dispatch(gw, channelId, batch.items, undefined, batch);
	assert.deepEqual(sent, []);
	gw.inbound.finish(batch);
	assert.equal(gw.inbound.busy(channelId), false);
});

test('私聊组图在首批下载期间撤回，后续链接、NapCat 和保存附件均不再执行', async () => {
	const { gw, sent } = dispatchFixture();
	const m = message(1, channelId);
	m.images = Array.from({ length: 10 }, (_, index) => ({
		url: 'https://primary.invalid/' + index, file: 'https://alternate.invalid/' + index
	}));
	const batch = { channelId, items: [{ m, received: 5 }] };
	const downloads = [];
	gw.inbound.handoff(batch);
	gw.ctx = { attachments: { saveImage: assert.fail } };
	gw.log = assert.fail;
	gw.fetchQqImageFallback = assert.fail;
	gw.attachmentDownload = async url => {
		downloads.push(url);
		await Promise.resolve();
		gw.inbound.revoke(channelId, m.messageId);
		return null;
	};
	await dispatch(gw, channelId, batch.items, undefined, batch);
	assert.ok(downloads.length > 0 && downloads.length < m.images.length);
	assert.ok(downloads.every(url => url.startsWith('https://primary.invalid/')));
	assert.deepEqual(sent, []);
	gw.inbound.finish(batch);
});

function slowBiliBatch(t) {
	const { gw, row, sent } = dispatchFixture();
	const source = 'bili:5', receipts = [], settled = [], wait = Promise.withResolvers();
	const tick = () => new Promise(resolve => setImmediate(resolve));
	const config = { enabled: true, autoReply: true, masterUid: '5', replyWindowMinutes: 10, batchMs: 0 };
	gw.bili = { client: { uid: '123' }, ack: (_id, seq) => receipts.push(seq) };
	gw.biliConfig = () => config;
	gw.isMasterChannel = id => id === source;
	gw.sessionOwnerChat = () => ({ channelId: row.channel_id });
	gw.replyChannelFor = () => source;
	gw.dispatch = (...args) => dispatch(gw, ...args).finally(() => settled.push(args[1][0].m.messageId));
	gw.log = assert.fail;
	gw.videoNotes = items => items[0].m.messageId === '1' ? wait.promise : [];
	const receive = id => enqueue(gw, { ...message(id, source), userId: '5', channel: 'bili' }, {}, config);
	t.after(() => { wait.resolve([]); gw.inbound.close(); });
	return { gw, source, receive, wait, tick, settled, receipts, sent };
}

test('B 站第二批在等待第一批慢视频时被撤回，自己的交接立即结束，第三批仍需等第一批', async t => {
	const { gw, source, receive, wait, tick, settled, receipts, sent } = slowBiliBatch(t);
	receive('1');
	await tick();
	receive('2');
	await tick();
	gw.inbound.revoke(source, '2');
	receive('3');
	await tick();
	assert.deepEqual(settled, ['2']);
	assert.deepEqual(receipts, []);
	assert.equal(gw.inbound.busy(source), true);
	wait.resolve([]);
	await tick();
	assert.deepEqual(receipts, ['1', '3']);
	assert.deepEqual(sent.map(m => m.source.messageId), receipts);
	assert.equal(gw.inbound.busy(source), false);
});

for (const revoke of [false, true]) test('B 站慢视频补话和下一批文字按到达顺序交接，撤回立即释放=' + revoke, async t => {
	const { gw, source, receive, wait, tick, receipts, sent } = slowBiliBatch(t);
	receive('1');
	await tick();
	gw.inbound.detachQq(); // A QQ reconnect does not release the outstanding Bili batch.
	receive('2');
	await tick();
	assert.deepEqual(receipts, []);
	if (revoke) {
		gw.inbound.revoke(source, '1');
		await tick();
		assert.deepEqual(receipts, ['2']);
	}
	wait.resolve([]);
	await tick();
	assert.deepEqual(receipts, revoke ? ['2'] : ['1', '2']);
	assert.deepEqual(sent.map(m => m.source.messageId), receipts);
});

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ChatGateway } from '../lib/gateway.js';
import { BiliChannel, BiliClient } from '../lib/channels/bilibili.js';
import {
	claimVideoReply, issueVideoReply, verifiedVideoReply, videoBinding,
	claimDrawReply, issueDrawReply, verifiedDrawReply
} from '../lib/video-reply.js';

const sessionId = 'synthetic-session', channelId = 'private:12345';
function fixture(t) {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
		'CREATE TABLE chat_session (id INTEGER PRIMARY KEY, channel TEXT, channel_id TEXT, session_id TEXT, status TEXT)');
	db.prepare('INSERT INTO chat_session VALUES (?, ?, ?, ?, ?)').run(7, 'qq', channelId, sessionId, 'active');
	const row = db.prepare('SELECT * FROM chat_session').get();
	const config = { masterQqUin: '12345', qq: { enabled: true } };
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		db, bound: new Map([[sessionId, row]]), channel: { connected: true }, getConfig: () => config
	});
	const binding = videoBinding(gw, sessionId, channelId);
	assert.deepEqual(binding, { sessionId, bindingId: 7 });
	return { gw, row, db, config, binding };
}

function payload(id = 'request-1') {
	return {
		id, role: 'user',
		source: { kind: 'fish-soul/proactive', origin: 'video-analysis', videoRequestId: id, videoJobId: 'job', channelId },
		content: [
			{ type: 'text', text: '合成分镜\n第一帧' },
			{ type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64), width: 24, height: 16 } },
			{ type: 'image', attachment: { id: 'legacy-image-ref' } }
		]
	};
}

function drawing(id = 'draw-1') {
	const message = payload(id);
	message.source = { kind: 'fish-soul/proactive', origin: 'character-draw', drawRequestId: id, channelId, chatBindingId: 7 };
	message.content[0].text = '请给这批插画配文';
	return message;
}

test('绘图回传凭据只绑定原 QQ 账号及本批有序预览，与视频凭据隔离', t => {
	const { gw, binding: legacy } = fixture(t);
	const message = drawing();
	assert.equal(issueDrawReply(gw, legacy, message), undefined);
	gw.channel.selfId = '99000';
	const binding = videoBinding(gw, sessionId, channelId);
	assert.equal(issueDrawReply(gw, binding, payload()), undefined);
	assert.equal(issueVideoReply(gw, binding, message), undefined);
	const revoke = issueDrawReply(gw, binding, message);
	assert.equal(typeof revoke, 'function');
	assert.equal(claimVideoReply(gw, sessionId, payload(message.id)), undefined);
	const copy = JSON.parse(JSON.stringify(message));
	const ref = copy.content[1].attachment;
	copy.content[1].attachment = { height: ref.height, width: ref.width, attachmentId: ref.attachmentId };
	const ticket = claimDrawReply(gw, sessionId, copy);
	assert.ok(ticket);
	assert.equal(verifiedDrawReply(gw, sessionId, ticket, message), true);
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), false);
	assert.equal(verifiedDrawReply(gw, sessionId, { ...ticket }), false);
	assert.equal(claimDrawReply(gw, sessionId, message), undefined);
	gw.channel.selfId = '99001';
	assert.equal(verifiedDrawReply(gw, sessionId, ticket), false);
	gw.channel.selfId = '99000';
	assert.equal(verifiedDrawReply(gw, sessionId, ticket), false);
	revoke();
	const video = payload(message.id);
	assert.ok(issueVideoReply(gw, binding, video));
	assert.equal(claimDrawReply(gw, sessionId, message), undefined);
	assert.equal(verifiedDrawReply(gw, sessionId, claimVideoReply(gw, sessionId, video)), false);
});

test('绘图回传拒绝混入授权字段、冒用代次、未实际附图的占位和改写后的批次', t => {
	const { gw } = fixture(t);
	gw.channel.selfId = '99000';
	const binding = videoBinding(gw, sessionId, channelId);
	const bad = [
		m => { m.source.chatBindingId++; }, m => { m.source.videoRequestId = m.id; },
		m => { m.source.rpcId = 'foreign'; }, m => { m.source.drawRequestId += '1'; },
		m => { m.content.shift(); }, m => { m.content[1].offloaded = true; },
		m => { m.content[1] = { type: 'image', data: 'inline' }; }
	];
	for (const change of bad) {
		const message = drawing();
		change(message);
		assert.equal(issueDrawReply(gw, binding, message), undefined);
	}
	for (const change of [...bad, m => { m.content[0].text += '?'; },
		m => { m.content[1].attachment.width++; }, m => { m.content[2].attachment.id += '1'; },
		m => { m.content.push(m.content.splice(1, 1)[0]); }]) {
		const message = drawing();
		assert.ok(issueDrawReply(gw, binding, message));
		change(message);
		assert.equal(claimDrawReply(gw, sessionId, message), undefined);
		assert.equal(claimDrawReply(gw, sessionId, drawing()), undefined);
	}
	const failure = drawing('draw-failed');
	failure.content = [{ type: 'text', text: '两张均未生成，请说明失败情况。' }];
	assert.ok(issueDrawReply(gw, binding, failure));
	assert.ok(claimDrawReply(gw, sessionId, failure));
});

test('队列 JSON 往返后按原内容领一次，票据只能用于签发网关和会话', t => {
	const { gw, binding } = fixture(t);
	const other = fixture(t).gw;
	const message = payload();
	assert.equal(claimVideoReply(gw, sessionId, message), undefined);
	const revoke = issueVideoReply(gw, binding, message);
	assert.equal(typeof revoke, 'function');
	assert.equal(issueVideoReply(gw, binding, message), undefined);
	const copy = JSON.parse(JSON.stringify(message));
	copy.content[0] = { text: message.content[0].text, type: 'text' };
	assert.equal(claimVideoReply(other, sessionId, copy), undefined);
	const ticket = claimVideoReply(gw, sessionId, copy);
	assert.ok(ticket && Object.isFrozen(ticket));
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), true);
	assert.equal(claimVideoReply(gw, sessionId, message), undefined);
	assert.equal(issueVideoReply(gw, binding, message), undefined);
	assert.equal(verifiedVideoReply(gw, sessionId, { ...ticket }), false);
	assert.equal(verifiedVideoReply(other, sessionId, ticket), false);
	assert.equal(verifiedVideoReply(gw, 'wrong-session', ticket), false);
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), true);
	revoke();
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), false);
	assert.equal(claimVideoReply(gw, sessionId, copy), undefined);
});

test('图文顺序、附件 ID、正文、任务编号或来源改变时不授予原回传凭证', t => {
	const { gw, binding } = fixture(t);
	for (const change of [
		m => { m.content[0].text += ' '; },
		m => { m.content[1].attachment.attachmentId += 'x'; },
		m => { m.content[2].attachment.id = 'another-image'; },
		m => { m.content.reverse(); }, m => { m.content.pop(); },
		m => { m.source.videoJobId = 'other'; },
		m => { m.source.channelId = 'private:67890'; },
		m => { m.source.origin = 'casual'; }
	]) {
		const m = payload();
		const revoke = issueVideoReply(gw, binding, m);
		assert.ok(revoke);
		change(m);
		assert.equal(claimVideoReply(gw, sessionId, m), undefined);
		assert.equal(claimVideoReply(gw, sessionId, payload()), undefined);
		revoke();
	}
});

test('不签发伪来源、非私聊、空内容、内联图片、无标识图片或工具块', t => {
	const { gw, binding } = fixture(t);
	for (const change of [
		m => { delete m.id; }, m => { m.source.videoRequestId = 'other'; },
		m => { m.role = 'assistant'; }, m => { m.source.kind = 'fish-soul/qq'; },
		m => { m.source.origin = 'casual'; }, m => { m.source.pendingId = 'unrelated'; },
		m => { m.source.channelId = 'bili:12345'; }, m => { m.source.channelId = 'group:12345'; },
		m => { m.source.channelId = 'private:67890'; }, m => { m.content = []; },
		m => { m.content[0].text = ''; }, m => { m.content[1].attachment = {}; },
		m => { m.content[1].attachment.id = 'different'; },
		m => { m.content.push({ type: 'image', data: 'base64' }); },
		m => { m.content.push({ type: 'tool-call', name: 'remember' }); }
	]) {
		const m = payload();
		change(m);
		assert.equal(issueVideoReply(gw, binding, m), undefined);
	}
	assert.equal(issueVideoReply(gw, { ...binding, bindingId: 6 }, payload()), undefined);
	assert.equal(issueVideoReply(gw, undefined, payload()), undefined);
	assert.equal(verifiedVideoReply(gw, sessionId, undefined), false);
});

test('允许无关扩展元数据字段，仍绑定核心正文与附件', t => {
	const { gw, binding } = fixture(t);
	const m = payload('ext-meta-1');
	m.source.platform = 'bilibili';
	m.source.durationSec = 95;
	m.content[0].lang = 'zh';
	m.content[1].alt = 'first-frame';
	const revoke = issueVideoReply(gw, binding, m);
	assert.equal(typeof revoke, 'function');
	const ticket = claimVideoReply(gw, sessionId, JSON.parse(JSON.stringify(m)));
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), true);
	revoke();
});

test('领取前和领取后均核对当前绑定、主人、QQ 配置、连接和暂停', t => {
	for (const invalidate of [
		f => { f.gw.stopped = true; }, f => { f.gw.bound.clear(); },
		f => { f.row.id++; }, f => { f.row.status = 'retired'; },
		f => { f.db.exec('UPDATE chat_session SET id = 9'); },
		f => { f.config.masterQqUin = '12346'; }, f => { f.config.qq.enabled = false; },
		f => { f.gw.channel.connected = false; },
		f => { f.db.prepare('INSERT INTO kv VALUES (?, ?)').run('chat.paused', JSON.stringify({ [channelId]: -1 })); }
	]) {
		const f = fixture(t);
		const { gw, binding } = f;
		const first = payload(), second = payload('next-request');
		assert.ok(issueVideoReply(gw, binding, first));
		assert.ok(issueVideoReply(gw, binding, second));
		const ticket = claimVideoReply(gw, sessionId, first);
		assert.ok(ticket);
		invalidate(f);
		assert.equal(videoBinding(gw, sessionId, channelId), undefined);
		assert.equal(issueVideoReply(gw, binding, payload('third')), undefined);
		assert.equal(claimVideoReply(gw, sessionId, second), undefined);
		assert.equal(verifiedVideoReply(gw, sessionId, ticket), false);
	}
});

test('QQ 视频签发、领取、模型调用及普通 API 回传都校验最初的登录账号', async t => {
	const { gw } = fixture(t);
	gw.channel.selfId = '99000';
	const binding = gw.videoBinding(sessionId, channelId);
	const first = payload(), second = payload('next-request');
	assert.ok(issueVideoReply(gw, binding, first));
	assert.ok(issueVideoReply(gw, binding, second));
	const ticket = claimVideoReply(gw, sessionId, first);
	assert.ok(ticket);
	gw.channel.selfId = '99001';
	assert.equal(issueVideoReply(gw, binding, payload('third')), undefined);
	assert.equal(claimVideoReply(gw, sessionId, second), undefined);
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), false);
	gw.hasActiveReply = () => false;
	assert.equal(await gw.enqueueVideoReply({ id: sessionId, followup: assert.fail }, first, {
		binding, requireTicket: false, speaker: {}
	}), false);
});

test('排队失败可撤销，失败重试后旧撤销函数不会影响新票据', t => {
	const { gw, binding } = fixture(t);
	const message = payload();
	message.content.length = 1;
	const revoke = issueVideoReply(gw, binding, message);
	revoke();
	assert.equal(claimVideoReply(gw, sessionId, message), undefined);
	assert.ok(issueVideoReply(gw, binding, message));
	revoke();
	const ticket = claimVideoReply(gw, sessionId, message);
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), true);
});

test('网关各自上限 64 条，从签发起满 10 分钟或时钟回拨即失效', t => {
	t.mock.timers.enable({ apis: ['Date'], now: 1000 });
	const { gw, binding } = fixture(t);
	for (let i = 0; i < 64; i++) assert.ok(issueVideoReply(gw, binding, payload(String(i))));
	assert.equal(issueVideoReply(gw, binding, payload('overflow')), undefined);
	const other = fixture(t);
	assert.ok(issueVideoReply(other.gw, other.binding, payload('0')));
	t.mock.timers.tick(599_999);
	const ticket = claimVideoReply(gw, sessionId, payload('0'));
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), true);
	t.mock.timers.tick(1);
	assert.equal(verifiedVideoReply(gw, sessionId, ticket), false);
	assert.equal(claimVideoReply(gw, sessionId, payload('1')), undefined);
	assert.ok(issueVideoReply(gw, binding, payload('new')));
	t.mock.timers.setTime(1);
	assert.equal(claimVideoReply(gw, sessionId, payload('new')), undefined);
});

test('视频回传在回答中途暂停聊天时阻止 QQ 发送且不入 outbox', async t => {
	const { gw, db, row, binding } = fixture(t);
	const sent = [];
	const enqueued = [];
	gw.channel = { connected: true, send: async (_ch, segs) => { sent.push(segs); return 'msg-1'; } };
	gw.outbox = { hasQueued: () => false, enqueue: item => enqueued.push(item) };
	// Pause owner chat after video reply was claimed, before outbound delivery.
	db.prepare('INSERT INTO kv VALUES (?, ?)').run('chat.paused', JSON.stringify({ [channelId]: -1 }));
	const st = {
		replyBinding: { kind: 'video-reply', ...binding },
		text: '视频里那只猫好可爱',
		images: [],
		priorReplies: [],
		proactive: true,
	};
	const delivered = await ChatGateway.prototype.sendTurnReply.call(gw, sessionId, st, row, new AbortController().signal);
	assert.equal(delivered, false);
	assert.equal(sent.length, 0);
	assert.equal(enqueued.length, 0);
});

const biliId = 'bili:45678';

test('历史视频与混合批次保留收件会话，只有全新消息传给视频桥当前凭证', async t => {
	const { gw } = fixture(t);
	const calls = [];
	gw.ctx = { fishVideoDeep: { handle: (_gw, _items, admission) => { calls.push(admission); return ['合成任务']; } } };
	const admission = { sessionId, payloadId: 'live-payload' };
	const fresh = { m: { channelId } };
	const historical = { ...fresh, backfill: true };
	await gw.videoNotes([fresh], admission);
	await gw.videoNotes([historical], admission);
	await gw.videoNotes([fresh, historical], admission);
	assert.deepEqual(calls, [admission, { sessionId }, { sessionId }]);
});

function delivery(t, { standalone = false } = {}) {
	const db = new DatabaseSync(':memory:');
	db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE person (canonical_id TEXT, qq_uin TEXT, bili_uid TEXT);
		INSERT INTO person VALUES ('master', '12345', '45678');
		CREATE TABLE chat_session (id INTEGER PRIMARY KEY, channel TEXT, channel_id TEXT, session_id TEXT,
			status TEXT, last_inbound_at INTEGER, created_at INTEGER, workspace_path TEXT)`);
	db.prepare("INSERT INTO chat_session VALUES (7, ?, ?, ?, 'active', NULL, 0, '/synthetic')")
		.run(standalone ? 'bili' : 'qq', standalone ? biliId : channelId, sessionId);
	const config = { masterQqUin: '12345', qq: { enabled: !standalone },
		bili: { enabled: true, autoReply: true, masterUid: '45678' }, sessions: { replyTarget: 'source' } };
	const sent = [];
	const channel = { connected: true, async send(to, segs) {
		if (!this.connected) throw Error('未连接');
		sent.push([to, segs[0].data.text]);
		return 'reply-id';
	} };
	const client = {
		loggedIn: true,
		async sendText(mid, text) { sent.push([mid, text]); },
		async uploadImage() { return { width: 1, height: 1 }; },
		async sendImageMsg(mid) { sent.push([mid, 'image']); }
	};
	const bili = new BiliChannel({ db, client, getConfig: () => config.bili });
	bili.running = true;
	function create() {
		const gw = new ChatGateway({
			ctx: {}, db, channel, bili, getConfig: () => config, soul: { beginTurn() {} }
		});
		gw.sleepAbortable = async () => true;
		gw.note = () => {};
		return gw;
	}
	const gw = create();
	const restart = () => {
		gw.stop();
		const next = create();
		t.after(() => next.stop());
		return next;
	};
	t.after(() => { gw.stop(); db.close(); });
	const pause = id => db.prepare('INSERT INTO kv VALUES (?, ?)').run('chat.paused', JSON.stringify({ [id]: -1 }));
	const rebind = () => {
		db.exec('UPDATE chat_session SET id=8');
		gw.bound.set(sessionId, db.prepare('SELECT * FROM chat_session').get());
	};
	async function admit(to, { beforeClaim, ordinary = false } = {}) {
		const m = payload();
		m.content = m.content.slice(0, 1);
		m.source.channelId = to;
		const binding = to === biliId ? gw.biliSummaryBinding(sessionId, to) : gw.videoBinding(sessionId, to);
		assert.ok(binding);
		const agent = { id: sessionId, followup: async msg => {
			beforeClaim?.();
			gw.onSessionEvent(agent, { type: 'user/message', data: { message: JSON.parse(JSON.stringify(msg)) } });
		} };
		assert.equal(await gw.enqueueVideoReply(agent, m, {
			binding: ordinary ? undefined : binding, requireTicket: to === biliId && !ordinary, speaker: {}
		}), true);
		if (ordinary) assert.equal(claimVideoReply(gw, sessionId, m), undefined);
		const st = gw.replies.get(sessionId);
		assert.equal(st.foreignMixed, false);
		assert.equal(st.replyBinding.bindingId, 7);
		st.text = '最后一帧灯灭了';
		return st;
	}
	return { gw, db, config, sent, channel, bili, pause, rebind, restart, admit };
}

test('QQ 离线视频回复仅保留原绑定，重启后同一绑定正常投递一次', async t => {
	const { gw, db, sent, channel, restart, admit } = delivery(t);
	const st = await admit(channelId, { ordinary: true });
	channel.connected = false;
	st.text += '\n\n开头是白天';
	await gw.sendReply(sessionId, st);
	const queue = db.prepare('SELECT meta_json FROM outbox ORDER BY id').all();
	assert.equal(queue.length, 2);
	for (const row of queue) assert.deepEqual(JSON.parse(row.meta_json), { kind: 'video-reply', sessionId, bindingId: 7 });
	const next = restart();
	await next.outbox.flush({ force: true });
	assert.equal(next.outbox.size(), 2);
	channel.connected = true;
	await next.outbox.flush({ force: true });
	await next.outbox.flush({ force: true });
	assert.deepEqual(sent, [[channelId, '最后一帧灯灭了'], [channelId, '开头是白天']]);
});

test('QQ 视频跟在既有积压后，重发前暂停、换绑、改主人或关 QQ 均取消', async t => {
	for (const invalidate of [
		f => f.pause(channelId), f => f.rebind(), f => { f.config.masterQqUin = '88888'; },
		f => { f.config.qq.enabled = false; }
	]) {
		const f = delivery(t);
		const { gw, db, sent, restart, admit } = f;
		gw.outbox.enqueue({ channelId, segs: [{ type: 'text', data: { text: '普通回复' } }] });
		await gw.sendReply(sessionId, await admit(channelId));
		assert.equal(gw.outbox.size(), 2);
		invalidate(f);
		const next = restart();
		await next.outbox.flush({ force: true });
		assert.equal(db.prepare('SELECT status FROM outbox ORDER BY id DESC LIMIT 1').get().status, 'cancelled');
		assert.ok(!sent.some(([, text]) => text === '最后一帧灯灭了'));
	}
});

test('QQ 视频离线重试在重启后仍锁定原登录账号，换号不再回传', async t => {
	for (const same of [true, false]) {
		const { gw, db, channel, restart, admit, sent } = delivery(t);
		channel.selfId = '99000';
		const st = await admit(channelId, { ordinary: true });
		Object.assign(channel, { connected: false, selfId: '' });
		await gw.sendReply(sessionId, st);
		const next = restart();
		await next.outbox.flush({ force: true });
		assert.equal(next.outbox.size(), 1);
		Object.assign(channel, { connected: true, selfId: same ? '99000' : '99001' });
		await next.outbox.flush({ force: true });
		assert.equal(db.prepare('SELECT status FROM outbox').get().status, same ? 'sent' : 'cancelled');
		assert.deepEqual(sent, same ? [[channelId, '最后一帧灯灭了']] : []);
	}
});

test('视频入队后、user/message 前更换同名会话绑定，QQ 与 B 站均不改投新会话', async t => {
	for (const id of [channelId, biliId]) {
		const { gw, admit, rebind, sent } = delivery(t);
		assert.equal(await gw.sendReply(sessionId, await admit(id, { beforeClaim: rebind })), false);
		assert.deepEqual(sent, []);
	}
});

test('重启后重放 DSH 视频消息不能用当前绑定补发，只有安全持久化的 QQ 重试可恢复', async t => {
	for (const id of [channelId, biliId]) {
		const { restart, sent } = delivery(t);
		const next = restart();
		const message = payload();
		message.source.channelId = id;
		next.onSessionEvent({ id: sessionId }, { type: 'user/message', data: { message } });
		const st = next.replies.get(sessionId);
		assert.equal(st.foreignMixed, true);
		st.text = '旧回复';
		assert.equal(await next.sendReply(sessionId, st), false);
		assert.deepEqual(sent, []);
		assert.equal(next.outbox.size(), 0);
	}
});

test('B 站视频在 QQ 启停两种情况下都回复到原私信，生成后身份和暂停仍生效', async t => {
	for (const standalone of [false, true]) {
		const ok = delivery(t, { standalone });
		assert.equal(await ok.gw.sendReply(sessionId, await ok.admit(biliId)), true);
		assert.deepEqual(ok.sent, [['45678', '最后一帧灯灭了']]);
		for (const invalidate of [
			f => f.pause(biliId), f => f.rebind(), f => { f.config.bili.masterUid = '88888'; },
			f => { f.config.bili.autoReply = false; }, f => { f.config.bili.enabled = false; }
		]) {
			const f = delivery(t, { standalone });
			const st = await f.admit(biliId);
			invalidate(f);
			assert.equal(await f.gw.sendReply(sessionId, st), false);
			assert.deepEqual(f.sent, []);
		}
	}
});

test('主人 B 站视频始终回原私信，QQ 离线不进入 QQ 重试队列', async t => {
	for (const paused of [false, true]) {
		const f = delivery(t);
		f.config.sessions.replyTarget = 'qq';
		const st = await f.admit(biliId);
		f.channel.connected = false;
		if (paused) f.pause(biliId);
		assert.equal(await f.gw.sendReply(sessionId, st), !paused);
		assert.equal(f.gw.outbox.size(), 0);
		f.channel.connected = true;
		await f.restart().outbox.flush({ force: true });
		assert.deepEqual(f.sent, paused ? [] : [['45678', '最后一帧灯灭了']]);
	}
});

test('B 站视频排队、取签名或上传图片途中换绑，网络发信之前失效', async t => {
	for (const phase of ['queue', 'signing', 'upload']) {
		const { gw, bili, rebind, sent, admit } = delivery(t);
		const st = await admit(biliId);
		if (phase === 'queue') {
			const hold = Promise.withResolvers();
			bili.sendChain = hold.promise;
			const send = bili.send.bind(bili);
			bili.send = (...args) => {
				const result = send(...args);
				rebind();
				hold.resolve();
				return result;
			};
		} else if (phase === 'signing') {
			Object.assign(bili.client, {
				sendText: BiliClient.prototype.sendText, sendMsg: BiliClient.prototype.sendMsg, call: BiliClient.prototype.call,
				auth: { cookies: { buvid3: 'synthetic' } }, hosts: { vc: 'https://example.invalid' },
				wbiKey: async () => { rebind(); return 'fixture'; },
				raw: async () => { sent.push('post'); throw Error('offline'); }
			});
		} else {
			gw.dmImages = async () => [{ bytes: Buffer.of(1) }];
			gw.relayDmVoice = async () => '';
			bili.client.uploadImage = async () => { rebind(); return { width: 1, height: 1 }; };
		}
		assert.equal(await gw.sendReply(sessionId, st), false);
		assert.deepEqual(sent, []);
		assert.equal(gw.bound.get(sessionId).id, 8);
	}
});

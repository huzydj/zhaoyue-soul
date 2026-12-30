import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatGateway, SOURCE_BILI, SOURCE_QQ, SOURCE_ROOM_VOICE } from '../lib/gateway.js';
import { deliveryFor } from '../lib/delivery-state.js';
import { chatReplyBinding } from '../lib/chat-route.js';
import { PROACTIVE_TURN_TIMEOUT_MS } from '../lib/gateway-constants.js';
import { QqTiming } from '../lib/qq-timing.js';
import { prepareReply } from '../lib/reply-preparation.js';
import { StickerBox } from '../lib/stickers.js';
import { EmbeddingClient } from '../lib/retrieval.js';
import { ownerDeliveryFixture, session, qq, bili, web } from './owner-delivery-fixture.mjs';
import { DrawQueue } from '../../../addons/character-draw/jobs.mjs';

const message = (kind = SOURCE_QQ, channelId = qq, id = 'message-1') => ({
	id, role: 'user', source: { kind, channelId, chatType: 'private', userId: channelId.split(':')[1] },
	content: [{ type: 'text', text: '合成输入' }]
});

function emit(gw, type, data = {}) {
	gw.onSessionEvent({ id: session }, { type, data });
	return gw.replies.get(session);
}

function chat(gw, channel = qq, id) {
	return emit(gw, 'user/message', { message: message(channel === bili ? SOURCE_BILI : SOURCE_QQ, channel, id) });
}

function answer(gw, text = '合成回复') {
	return emit(gw, 'assistant/message', { message: { content: [{ type: 'text', text }] } });
}

async function finish(gw, id = 'message-1') {
	const result = deliveryFor(gw).waitFor(id);
	emit(gw, 'turn/end', { reason: { kind: 'completed' } });
	return await result.promise;
}

const queuedRows = db => db.prepare('SELECT status, channel_id, text, meta_json FROM outbox ORDER BY id').all();

const stickerGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const stickerImage = { type: 'image', data: { file: 'base64://' + stickerGif.toString('base64') } };
const stickerUnavailable = { type: 'text', data: { text: '这张贴图没能发出来。' } };
const stickerMiss = '![举杯](_stickers/@举杯)';
const albumImages = [{ relPath: '_generated/test.png', sha256: 'a'.repeat(64) }];

function drawingReply(t, hold) {
	const { gw, db, agent, config } = ownerDeliveryFixture(t);
	config.behavior = { outFilter: { enabled: false } };
	gw.channel.selfId = '88776';
	const inputIds = ['paint', 'more'];
	const binding = chatReplyBinding(gw, session, { channelId: qq });
	const followup = agent.followup;
	const caption = () => {
		answer(gw, '按顺序画好了。');
		emit(gw, 'turn/end', { reason: { kind: 'completed' } });
	};
	agent.followup = async m => {
		gw.replies.activate(agent, m);
		await followup(m);
		if (hold) hold.resolve(caption);
		else caption();
	};
	const recall = (message_id, user_id = '12345') =>
		gw.onEvent({ post_type: 'notice', notice_type: 'friend_recall', user_id, message_id });
	const deliver = (batch, signal, commit) => gw.deliverDrawReply(batch, signal, commit, async () => ({
		content: [{ type: 'text', text: '本批预览' }, { type: 'image', attachment: { id: 'preview' } }],
		images: [stickerGif], albumImages
	}));
	const draw = () => deliver({ id: 'batch', binding, inputIds }, new AbortController().signal, () => true);
	return { gw, db, draw, recall, inputIds, agent, binding, deliver };
}

function queuedDraw(t, hold) {
	const { gw, db, agent, binding, deliver, inputIds, recall } = drawingReply(t, hold);
	const dir = mkdtempSync(join(tmpdir(), 'qq-direct-draw-'));
	const options = { file: join(dir, 'jobs.json'), allowed: () => true, deliver };
	const queue = new DrawQueue(options);
	const off = gw.inbound.onRevoke((channel, id) => queue.revoke(channel, id));
	t.after(() => { off(); queue.close(); rmSync(dir, { recursive: true, force: true }); });
	queue.submit({ session: agent.session, turn: 1, callId: 'paint', binding, inputIds, valid: () => true },
		async () => ({ relPath: '_generated/synthetic.png' }));
	queue.finishTurn(agent.session, { turn: 1, reason: { kind: 'completed' } });
	return { gw, db, recall, status: () => queue.query(binding), restart() {
		queue.close();
		const restored = new DrawQueue(options);
		t.after(() => restored.close());
		return restored.query(binding);
	} };
}

for (const [label, result, status] of [
	['已确认送达', 61001, /QQ 回传已确认/],
	['没有消息 ID', null, /回传结果待核对/],
	['发送超时', Error('发送超时'), /回传结果待核对/],
	['明确拒绝', Error('retcode 100'), /已取消/]
]) test('QQ 绘图首次直发在途时撤回，按真实结果结案且不重发，' + label, async t => {
	const f = queuedDraw(t);
	const ack = Promise.withResolvers();
	const send = t.mock.method(f.gw.channel, 'send', () => ack.promise);
	await t.waitFor(() => assert.equal(send.mock.callCount(), 1));
	assert.deepEqual(send.mock.calls[0].arguments[1], [
		{ type: 'text', data: { text: '按顺序画好了。' } }, stickerImage
	]);
	await f.recall('more');
	assert.match(f.status(), /等待回执/);
	if (result instanceof Error) ack.reject(result);
	else ack.resolve(result);
	await t.waitFor(() => assert.match(f.status(), status));
	assert.match(f.restart(), status);
	assert.deepEqual(queuedRows(f.db), []);
	assert.equal(send.mock.callCount(), 1);
});

test('QQ 绘图配文未完成时撤回，取消批次并阻止迟到的首次发送', async t => {
	const hold = Promise.withResolvers();
	const f = queuedDraw(t, hold);
	const send = t.mock.method(f.gw.channel, 'send');
	const caption = await hold.promise;
	await f.recall('paint');
	await t.waitFor(() => assert.match(f.status(), /已取消/));
	caption();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(send.mock.callCount(), 0);
	assert.deepEqual(queuedRows(f.db), []);
	assert.equal(f.gw.delivery.pendingCount, 0);
});

test('QQ 绘图直发遇离线，转入重发队列后撤回，重连不再投递', async t => {
	const f = queuedDraw(t);
	const send = t.mock.method(f.gw.channel, 'send', async () => {
		f.gw.channel.connected = false;
		throw Error('QQ 未连接');
	});
	await t.waitFor(() => assert.match(f.status(), /已转 QQ 重发队列/));
	assert.deepEqual(queuedRows(f.db).map(row => row.status), ['queued']);
	await f.recall('paint');
	f.gw.channel.connected = true;
	await f.gw.outbox.flush({ force: true });
	assert.deepEqual(queuedRows(f.db).map(row => row.status), ['cancelled']);
	assert.equal(send.mock.callCount(), 1);
});

test('取消会话或等候超时会清除未被认领的绘图回传，也处理迟到的入队', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { gw, draw, agent } = drawingReply(t);
	const pending = new Set();
	agent.inbox = { remove: id => pending.delete(id) };
	for (const late of [false, true]) {
		const gate = Promise.withResolvers(), entered = Promise.withResolvers();
		agent.followup = async m => {
			entered.resolve();
			if (late) await gate.promise;
			pending.add(m.id);
		};
		const receipt = draw();
		await entered.promise;
		if (late) t.mock.timers.tick(PROACTIVE_TURN_TIMEOUT_MS);
		else gw.delivery.cancelSession(session);
		assert.equal(await receipt, 'unknown');
		gate.resolve();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(pending.size, 0);
		assert.equal(gw.hasActiveReply(session), false);
	}
});

test('QQ 绘图交给重发队列后，撤回本批任一原消息只取消该批，不干扰旁边的普通回复', async t => {
	const { gw, db, draw, recall, inputIds } = drawingReply(t);
	gw.channel.send = async () => { throw Error('retcode 100'); };
	assert.equal(await draw(), 'queued');
	const meta = JSON.parse(queuedRows(db)[0].meta_json);
	assert.equal(meta.drawRequestId, 'draw-batch');
	assert.deepEqual(meta.drawInputIds, inputIds);
	chat(gw);
	answer(gw, '下一轮正常回复');
	assert.equal(await finish(gw), true);
	await recall('more', '67890');
	await recall('other');
	assert.deepEqual(queuedRows(db).map(r => r.status), ['queued', 'queued']);
	await recall('more');
	const sent = [];
	gw.channel.send = async (_, parts) => { sent.push(parts); return 61001; };
	await gw.outbox.flush({ force: true });
	assert.deepEqual(queuedRows(db).map(r => r.status), ['cancelled', 'sent']);
	assert.deepEqual(sent, [[{ type: 'text', data: { text: '下一轮正常回复' } }]]);
});

for (const [label, result, status] of [
	['明确拒绝后取消排队', Error('retcode 100'), 'cancelled'],
	['仍承认已发出的真实回执', 61001, 'sent'],
	['无消息 ID 时保留未知', null, 'unknown'],
	['连接超时保留未知', Error('发送超时'), 'unknown']
]) test('QQ 绘图重发期间撤回原请求，' + label, async t => {
	const { gw, db, draw, recall } = drawingReply(t);
	gw.channel.send = async () => { throw Error('retcode 100'); };
	assert.equal(await draw(), 'queued');
	const send = t.mock.method(gw.channel, 'send', async () => {
		await recall('paint');
		if (result instanceof Error) throw result;
		return result;
	});
	await gw.outbox.flush({ force: true });
	await gw.outbox.flush({ force: true });
	assert.deepEqual(queuedRows(db).map(r => r.status), [status]);
	assert.equal(send.mock.callCount(), 1);
});

for (const late of ['真实 ID', '明确拒收']) test('QQ 绘图等待超时后才收到' + late + '，不补发也不干扰后来同名的等待者', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { gw, db, draw } = drawingReply(t);
	const started = Promise.withResolvers(), ack = Promise.withResolvers();
	gw.channel.send = () => { started.resolve(); return ack.promise; };
	const receipt = draw();
	await started.promise;
	t.mock.timers.tick(PROACTIVE_TURN_TIMEOUT_MS);
	assert.equal(await receipt, 'unknown');
	const next = gw.delivery.waitFor('draw-batch');
	if (late === '真实 ID') ack.resolve(61002);
	else ack.reject(Error('retcode 100'));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(gw.delivery.hasWaiter('draw-batch'), true);
	next.cancel();
	assert.equal(gw.delivery.isSending(qq), false);
	assert.deepEqual(queuedRows(db), []);
});

for (const scenario of ['直接送达', '明确失败后补发', '无回执', '撤回未发']) {
	test('私人相册仅记录有 QQ 回执的最终批次配文 · ' + scenario, async t => {
		const { gw, draw, recall, inputIds } = drawingReply(t);
		const recorded = [];
		const off = gw.registerOwnerTool({
			name: 'draw_fixture', role: 'draw', capabilities: ['interactive'],
			onDrawDelivered: (images, text) => recorded.push({ images, text }),
		});
		t.after(off);
		const queued = scenario === '明确失败后补发' || scenario === '撤回未发';
		gw.channel.send = async () => {
			if (queued) throw Error('retcode 100');
			return scenario === '无回执' ? null : 42;
		};
		assert.equal(await draw(), queued ? 'queued' : scenario === '无回执' ? 'unknown' : 'sent');
		if (queued) {
			assert.deepEqual(recorded, []);
			if (scenario === '撤回未发') await recall(inputIds[0]);
			gw.channel.send = async () => 43;
			await gw.outbox.flush({ force: true });
		}
		await gw.outbox.flush({ force: true });
		assert.deepEqual(recorded, ['直接送达', '明确失败后补发'].includes(scenario)
			? [{ images: albumImages, text: '按顺序画好了。' }] : []);
	});
}

test('QQ 绘图没有拿到消息 ID，不能报告送达或转交重发队列', async t => {
	const { gw, db, draw } = drawingReply(t);
	gw.channel.send = async () => null;
	assert.equal(await draw(), 'unknown');
	assert.equal(gw.delivery.pendingCount, 0);
	assert.deepEqual(queuedRows(db), []);
});

test('QQ 绘图验图轮次已认领但等待超时，之后才完成的配文不再发图', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const hold = Promise.withResolvers();
	const { gw, db, draw } = drawingReply(t, hold);
	const send = t.mock.method(gw.channel, 'send');
	const receipt = draw();
	const caption = await hold.promise;
	t.mock.timers.tick(PROACTIVE_TURN_TIMEOUT_MS);
	assert.equal(await receipt, 'unknown');
	caption();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(send.mock.callCount(), 0);
	assert.equal(gw.delivery.pendingCount, 0);
	assert.equal(gw.hasActiveReply(session), false);
	assert.deepEqual(queuedRows(db), []);
});

function stickerReplyFixture(t) {
	const { gw, config, db } = ownerDeliveryFixture(t);
	const workspace = mkdtempSync(join(tmpdir(), 'qq-sticker-reply-'));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const dir = join(workspace, '_stickers');
	mkdirSync(dir);
	writeFileSync(join(dir, '点头.gif'), stickerGif);
	db.prepare('UPDATE chat_session SET workspace_path = ?').run(workspace);
	gw.bound.set(session, db.prepare('SELECT * FROM chat_session').get());
	config.behavior = { outFilter: { enabled: false } };
	gw.stickers = new StickerBox({ db });
	const attempts = [];
	gw.channel.send = async (id, segs) => {
		attempts.push([id, segs]);
		return 'sticker-receipt';
	};
	const reply = async text => {
		chat(gw).profile = { sticker: 0, delay: 1 };
		answer(gw, text);
		return finish(gw);
	};
	return { gw, db, dir, attempts, reply };
}

test('QQ 私聊纯贴图无可用图片时只发一条提示，混发和明确沉默保留原行为', async t => {
	const { gw, db, dir, attempts, reply } = stickerReplyFixture(t);
	mkdirSync(join(dir, '空路径.gif'));
	for (const input of [stickerMiss, '![举杯](_stickers/不存在.gif)', '![占位](_stickers/空路径.gif)']) {
		const start = attempts.length;
		assert.equal(await reply(input), true);
		assert.deepEqual(attempts.slice(start), [[qq, [stickerUnavailable]]]);
	}
	assert.equal(await reply('先喝一口\n\n' + stickerMiss), true);
	assert.deepEqual(attempts.at(-1), [qq, [{ type: 'text', data: { text: '先喝一口' } }]]);
	const count = attempts.length;
	assert.equal(await reply('[不回]'), true);
	assert.equal(attempts.length, count);
	assert.deepEqual(queuedRows(db), []);

	gw.stickers.resolveFeelRefs = async () => { throw Error('合成选图异常'); };
	assert.equal(await reply(stickerMiss), true);
	assert.deepEqual(attempts.slice(count), [[qq, [stickerUnavailable]]]);
});

test('QQ 私聊按感觉命中、直传和部分命中的纯贴图都只发图片，混发仍按心情过滤', async t => {
	const { db, attempts, reply } = stickerReplyFixture(t);
	assert.equal(await reply('![点头](_stickers/@点头)'), true);
	assert.equal(await reply('![点头](_stickers/点头.gif)'), true);
	assert.equal(await reply(stickerMiss + '\n![点头](_stickers/点头.gif)'), true);
	assert.deepEqual(attempts, Array.from({ length: 3 }, () => [qq, [stickerImage]]));
	assert.equal(await reply('那就这样\n\n![点头](_stickers/点头.gif)'), true);
	assert.deepEqual(attempts.at(-1), [qq, [{ type: 'text', data: { text: '那就这样' } }]]);
	assert.deepEqual(queuedRows(db), []);
});

test('QQ 纯贴图仍按 OneBot 回执处理，明确拒绝只排一次，未知结果不补发', async t => {
	const { gw, db, attempts, reply } = stickerReplyFixture(t);
	const send = gw.channel.send;
	const input = '![点头](_stickers/点头.gif)';
	for (const error of [Error('send_private_msg 超时'), null]) {
		gw.channel.send = async (...args) => {
			await send(...args);
			if (error) throw error;
			return '';
		};
		assert.equal(await reply(input), false);
		assert.deepEqual(queuedRows(db), []);
	}
	assert.deepEqual(attempts, [[qq, [stickerImage]], [qq, [stickerImage]]]);

	gw.channel.send = async (...args) => {
		await send(...args);
		throw Error('OneBot 拒绝（retcode 100）');
	};
	assert.equal(await reply(input), true);
	assert.deepEqual(queuedRows(db).map(row => row.status), ['queued']);
	gw.channel.send = send;
	await gw.outbox.flush({ force: true });
	await gw.outbox.flush({ force: true });
	assert.deepEqual(attempts.slice(2), [[qq, [stickerImage]], [qq, [stickerImage]]]);
	assert.deepEqual(queuedRows(db).map(row => row.status), ['sent']);
});

async function queueReply(t, from = qq, text = '合成回复') {
	const f = ownerDeliveryFixture(t, from);
	const { gw, config, db } = f;
	config.behavior = { outFilter: { enabled: false } };
	if (from === bili) config.sessions = { replyTarget: 'qq' };
	const send = gw.channel.send;
	gw.channel.send = async () => { throw Error('QQ 未连接'); };
	chat(gw, from);
	answer(gw, text);
	assert.equal(await finish(gw), true);
	gw.channel.send = send;
	for (const it of queuedRows(db)) {
		const target = JSON.parse(it.meta_json);
		assert.deepEqual(target, {
			kind: 'chat-reply', sessionId: session, bindingId: 7, source: from, target: qq, owner: true, proactive: false
		});
		assert.equal(it.status, 'queued');
	}
	assert.ok(gw.outbox.size() > 0);
	return f;
}

test('普通 QQ 重试按原顺序恢复，每段单独保留原会话绑定', async t => {
	const { gw, db } = await queueReply(t, qq, '第一段\n\n第二段');
	assert.equal(gw.outbox.size(), 2);
	gw.stop();
	const sent = [];
	const next = new ChatGateway({
		ctx: {}, db, soul: {}, getConfig: gw.getConfig,
		channel: { connected: true, send: async (id, segs) => {
			sent.push([id, segs[0].data.text]);
			return 'test-' + sent.length;
		} }
	});
	t.after(() => next.stop());
	assert.equal(next.outbox.timer, null);
	const journal = [];
	next.start({ soul: { journalOut: (...args) => journal.push(args) } });
	await next.outbox.flush({ force: true });
	await next.outbox.flush({ force: true });
	assert.deepEqual(sent, [[qq, '第一段'], [qq, '第二段']]);
	assert.deepEqual(journal, [[qq, '第一段', { proactive: false }], [qq, '第二段', { proactive: false }]]);
	assert.deepEqual(queuedRows(db).map(r => r.status), ['sent', 'sent']);
});

test('普通 QQ 重发前四次明确失败、第五次超时只记结果未知，不误报全部失败', async t => {
	const { gw, db } = await queueReply(t, qq, '合成回复');
	const notes = [];
	gw.note = (kind, detail) => notes.push({ kind, ...detail });
	const timeout = 'send_private_msg 超时，连接已断开';
	let calls = 0;
	gw.channel.send = async () => {
		calls++;
		throw Error(calls < 5 ? 'QQ 未连接' : timeout);
	};
	for (let i = 0; i < 5; i++) await gw.outbox.flush({ force: true });
	const row = db.prepare('SELECT status, attempts, last_error FROM outbox').get();
	assert.equal(row.status, 'unknown');
	assert.equal(row.attempts, 5);
	assert.equal(calls, 5);
	assert.equal(gw.outbox.size(), 0);
	assert.equal(gw.outbox.hasQueued(qq), false);
	const failure = notes.filter(note => note.kind === 'unconfirmed').at(-1);
	assert.equal(notes.some(note => note.kind === 'failed'), false);
	assert.ok(failure?.reason);
	assert.match(failure.reason, /send_private_msg 超时/);
	assert.match(failure.reason, /结果未知/);
	assert.match(failure.reason, /不再重发/);
	assert.doesNotMatch(failure.reason, /重发\s*5\s*次都没成功/);
	await gw.outbox.flush({ force: true });
	assert.equal(calls, 5);
});

test('首段直发、次段重试时，跨端流水按确认顺序各记一次', async t => {
	const { gw, config } = ownerDeliveryFixture(t);
	config.behavior = { outFilter: { enabled: false } };
	const journal = [];
	gw.soul.journalOut = (...args) => journal.push(args);
	let calls = 0;
	gw.channel.send = async () => {
		if (++calls === 2) throw Error('QQ 未连接');
		return 'msg-' + calls;
	};
	chat(gw);
	answer(gw, '第一段\n\n第二段');
	assert.equal(await finish(gw), true);
	assert.deepEqual(journal, [[qq, '第一段', { proactive: false }]]);
	assert.equal(gw.outbox.size(), 1);
	await gw.outbox.flush({ force: true });
	await gw.outbox.flush({ force: true });
	assert.equal(calls, 3);
	assert.deepEqual(journal, [[qq, '第一段', { proactive: false }], [qq, '第二段', { proactive: false }]]);
});

test('确认返回前换绑，直发和重试均不会把旧消息记入新主人流水', async t => {
	for (const queued of [false, true]) {
		const { gw, db, rebind } = queued ? await queueReply(t) : ownerDeliveryFixture(t);
		const journal = [];
		gw.soul.journalOut = (...args) => journal.push(args);
		gw.channel.send = async () => { rebind(); return 'msg-1'; };
		if (queued) {
			await gw.outbox.flush({ force: true });
			assert.equal(queuedRows(db)[0].status, 'sent');
		} else {
			chat(gw);
			answer(gw);
			await finish(gw);
		}
		assert.deepEqual(journal, []);
	}
});

test('直发和重试都不把缺失回执当作已送达，也不会再重发', async t => {
	for (const queued of [false, true]) for (const id of ['', 0, 'unknown']) {
		const { gw, db } = queued ? await queueReply(t) : ownerDeliveryFixture(t);
		const journal = [];
		gw.soul.journalOut = (...args) => journal.push(args);
		gw.channel.send = async () => id;
		if (queued) {
			await gw.outbox.flush({ force: true });
			assert.equal(queuedRows(db)[0].status, 'unknown');
		} else {
			chat(gw);
			answer(gw);
			assert.equal(await finish(gw), false);
		}
		assert.equal(gw.outbox.size(), 0);
		assert.deepEqual(journal, []);
	}
});

test('重发只恢复有凭据的旧提醒，无来源或未知类型只记原因，不发出', async t => {
	const { gw, db, sent } = ownerDeliveryFixture(t);
	const enqueue = meta => gw.outbox.enqueue({
		channelId: qq, segs: [{ type: 'text', data: { text: '旧消息' } }], meta
	});
	enqueue({});
	enqueue({ kind: 'unrecognized' });
	const outboxId = enqueue({});
	db.prepare('INSERT INTO kv VALUES (?,?)').run('qq.scheduled-reminders.12345',
		JSON.stringify({ reminder: { at: Date.now(), outboxId } }));
	await gw.outbox.flush({ force: true });
	assert.deepEqual(queuedRows(db).map(r => r.status), ['cancelled', 'cancelled', 'sent']);
	assert.deepEqual(sent, [qq]);
	assert.match(db.prepare('SELECT last_error FROM outbox ORDER BY id LIMIT 1').get().last_error, /核实/);
});

test('升级前的无 kind QQ 提醒遇占位回执按未知处理，正常 ID 仍确认送达', async t => {
	for (const id of ['', 0, '0', 'unknown', null, undefined]) {
		const { gw, db } = ownerDeliveryFixture(t);
		const notes = [], history = [], calls = [];
		gw.note = (kind, detail) => notes.push({ kind, ...detail });
		gw.soul.journalOut = () => { throw Error('旧提醒占位回执不应触发发送流水'); };
		gw.history.noteSent = (...args) => history.push(args);
		gw.channel.send = async target => { calls.push(target); return id; };
		const outboxId = gw.outbox.enqueue({
			channelId: qq, title: 'QQ 定时提醒', text: '旧提醒',
			segs: [{ type: 'text', data: { text: '旧提醒' } }], meta: {}
		});
		db.prepare('INSERT INTO kv VALUES (?,?)').run('qq.scheduled-reminders.12345',
			JSON.stringify({ reminder: { at: Date.now(), outboxId } }));
		await gw.outbox.flush({ force: true });
		const row = db.prepare('SELECT status, attempts, last_error, meta_json FROM outbox').get();
		assert.equal(row.status, 'unknown', String(id));
		assert.equal(row.attempts, 1);
		assert.equal(row.last_error, '通道返回成功但缺少消息 ID');
		assert.deepEqual(JSON.parse(row.meta_json), {});
		assert.deepEqual(calls, [qq]);
		assert.equal(gw.outbox.size(), 0);
		assert.equal(gw.outbox.hasQueued(qq), false);
		assert.equal(notes.some(note => note.kind === 'sent'), false);
		assert.match(notes.filter(note => note.kind === 'unconfirmed').at(-1)?.reason ?? '', /缺少消息 ID.*不再重发/);
		assert.deepEqual(history, []);
		assert.match(gw.recentQqReminder(qq), /发送结果不确定/);
		assert.doesNotMatch(gw.recentQqReminder(qq), /已确认发送/);
		await gw.outbox.flush({ force: true });
		assert.deepEqual(calls, [qq]);
	}
	const { gw, db } = ownerDeliveryFixture(t);
	const notes = [], history = [], calls = [];
	gw.note = (kind, detail) => notes.push({ kind, ...detail });
	gw.history.noteSent = (...args) => history.push(args);
	gw.channel.send = async target => { calls.push(target); return 'legacy-message-id'; };
	const outboxId = gw.outbox.enqueue({
		channelId: qq, title: 'QQ 定时提醒', text: '旧提醒',
		segs: [{ type: 'text', data: { text: '旧提醒' } }], meta: {}
	});
	db.prepare('INSERT INTO kv VALUES (?,?)').run('qq.scheduled-reminders.12345',
		JSON.stringify({ reminder: { at: Date.now(), outboxId } }));
	await gw.outbox.flush({ force: true });
	assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'sent');
	assert.deepEqual(calls, [qq]);
	assert.equal(notes.filter(note => note.kind === 'sent').length, 1);
	assert.equal(history.length, 1);
	assert.match(gw.recentQqReminder(qq), /已确认发送/);
});

test('普通回复排队后暂停、换绑、关闭通道或改变主人，重试全部失效', async t => {
	for (const invalidate of [
		f => f.pause(qq), f => f.rebind(), f => { f.config.qq.enabled = false; },
		f => { f.config.masterQqUin = '12346'; },
		f => f.db.exec("UPDATE chat_session SET status='retired'"),
		f => f.gw.unbindSession(session)
	]) {
		const f = await queueReply(t);
		invalidate(f);
		await f.gw.outbox.flush({ force: true });
		assert.deepEqual(f.sent, []);
		assert.equal(queuedRows(f.db)[0].status, 'cancelled');
	}
});

test('QQ 离线期间保留重试，恢复后必须是原登录账号', async t => {
	for (const account of ['10001', '10002']) {
		const { gw, db, sent } = ownerDeliveryFixture(t);
		gw.channel.selfId = '10001';
		const send = gw.channel.send;
		gw.channel.send = async () => { throw Error('QQ 未连接'); };
		chat(gw);
		answer(gw);
		gw.channel.connected = false;
		gw.channel.selfId = '';
		await finish(gw);
		await gw.outbox.flush({ force: true });
		assert.equal(gw.outbox.size(), 1);
		Object.assign(gw.channel, { send, selfId: account, connected: true });
		await gw.outbox.flush({ force: true });
		assert.deepEqual(sent, account === '10001' ? [qq] : []);
		assert.equal(queuedRows(db)[0].status, account === '10001' ? 'sent' : 'cancelled');
	}
});

test('主人 B 站私信始终从原入口回复，换 B 站账号或撤销其身份后取消', async t => {
	for (const change of ['target', 'bili', 'qq', 'disabled', 'pause', 'identity', 'rebind']) {
		const { gw, config, sent, pause, rebind } = ownerDeliveryFixture(t);
		gw.bili.client = { uid: '1' };
		gw.channel.selfId = '2';
		config.sessions = { replyTarget: 'qq' };
		chat(gw, bili);
		if (change === 'target') config.sessions.replyTarget = 'source';
		if (change === 'bili') gw.bili.client.uid = '3';
		if (change === 'qq') { gw.channel.selfId = '4'; pause(qq); }
		if (change === 'disabled') config.bili.autoReply = false;
		if (change === 'identity') config.bili.masterUid = '';
		if (change === 'pause') pause(bili);
		if (change === 'rebind') rebind();
		answer(gw);
		const valid = change === 'qq' || change === 'target';
		assert.equal(await finish(gw), valid, change);
		assert.deepEqual(sent, valid ? [bili] : []);
	}
});

test('旧版主人 B 站排队回 QQ 的消息不再具备相同投递目标，不能换路重放', async t => {
	const { gw, config, db, sent } = ownerDeliveryFixture(t);
	config.sessions = { replyTarget: 'qq' };
	gw.outbox.enqueue({ channelId: qq, segs: [{ type: 'text', data: { text: '旧版回复' } }],
		meta: { kind: 'chat-reply', sessionId: session, bindingId: 7, source: bili, target: qq, owner: true, proactive: false }
	});
	await gw.outbox.flush({ force: true });
	assert.deepEqual(sent, []);
	assert.equal(queuedRows(db)[0].status, 'cancelled');
});

test('回复草稿和打字等待都保留原绑定，补问不能刷新旧消息的权限', async t => {
	for (const stage of ['before-answer', 'before-second-send']) {
		const { gw, rebind, sent } = ownerDeliveryFixture(t);
		chat(gw);
		if (stage === 'before-answer') {
			rebind();
			chat(gw, qq, 'second');
		} else {
			gw.sleepAbortable = async () => {
				if (sent.length) rebind();
				return true;
			};
		}
		answer(gw, '第一条\n\n第二条');
		assert.equal(await finish(gw), false);
		assert.deepEqual(sent, stage === 'before-answer' ? [] : [qq]);
		assert.equal(gw.outbox.size(), 0);
	}
});

test('发送确认后的记账异常不能把已送达的段落当成网络失败重发', async t => {
	const { gw, sent } = ownerDeliveryFixture(t);
	const journal = [];
	gw.soul.journalOut = (...args) => journal.push(args);
	gw.history.rememberOwn = () => { throw Error('retcode projection failure'); };
	chat(gw);
	answer(gw);
	await finish(gw);
	assert.deepEqual(sent, [qq]);
	assert.equal(gw.outbox.size(), 0);
	assert.deepEqual(journal, [[qq, '合成回复', { proactive: false }]]);
});

test('同会话后到的模型选择优先，旧目录查询不能覆盖它或越过解绑和停机', async t => {
	for (const change of ['new-model', 'unbind', 'stop']) {
		const { gw, agent, config } = ownerDeliveryFixture(t);
		delete gw.applyChatModelFor;
		const selected = [];
		const check = Promise.withResolvers();
		const old = { provider: 'api', model: 'old' };
		const next = { provider: 'api', model: 'new' };
		config.chatModels = { private: old };
		gw.ctx.llm = { resolveCallConfig: request => request.model === 'old' ? check.promise : request };
		gw.ctx.sessionController.agents = {
			selectionFor: () => ({ current: null }),
			selectForNextRequest: (target, model) => { selected.push([target.id, model]); }
		};
		const previous = gw.applyChatModelFor(agent, bili);
		if (change === 'new-model') {
			config.chatModels.private = next;
			await gw.applyChatModelFor(agent, qq);
			assert.deepEqual(selected, [[session, next]]);
		} else if (change === 'stop') gw.stop();
		else gw.unbindSession(session);
		check.resolve(old);
		await previous;
		assert.deepEqual(selected, change === 'new-model' ? [[session, next]] : []);
	}
});

test('主动消息在模型查询期间暂停、换绑或关闭开关，都不会继续跟进', async t => {
	for (const change of ['pause', 'rebind', 'off']) {
		const { gw, inbox, pause, rebind, config } = ownerDeliveryFixture(t);
		gw.applyChatModelFor = async () => {
			if (change === 'pause') pause(qq);
			else if (change === 'rebind') rebind();
			else config.proactive = { enabled: false };
		};
		assert.equal(await gw.triggerProactive(qq, '合成', { origin: 'routine' }), false);
		assert.deepEqual(inbox, []);
		assert.equal(deliveryFor(gw).pendingCount, 0);
		assert.equal(gw.replies.size, 0);
	}
});

test('宿主的 followup 长时间不返回，关闭网关仍能结束主动消息等待', { timeout: 3000 }, async t => {
	const { gw, agent } = ownerDeliveryFixture(t);
	const entered = Promise.withResolvers(), host = Promise.withResolvers();
	gw.soul.nowLabel = () => '中午';
	agent.followup = () => { entered.resolve(); return host.promise; };
	const waiting = gw.triggerProactive(qq, '合成', { origin: 'routine' });
	await entered.promise;
	gw.stop();
	assert.equal(await waiting, false);
	assert.equal(deliveryFor(gw).pendingCount, 0);
	host.reject(Error('delayed host rejection'));
});

function hubQq(t) {
	const f = ownerDeliveryFixture(t, web);
	const { gw, config } = f;
	config.masterQqUin = '12345';
	config.qq.enabled = true;
	// Simulate the router's hub support. The binding and the transport must
	// remain distinct at every progress and final delivery check.
	gw.canDeliverBoundReply = (binding, target) => binding.sessionId === session &&
		binding.bindingId === gw.bound.get(session)?.id && binding.source === qq && target === qq;
	return f;
}

test('hub 图片提示只在真实主人 QQ 私聊展示，不改绑定或借用其他入口', async t => {
	const { gw } = hubQq(t);
	const row = gw.bound.get(session);
	const msg = message();
	msg.source.qqImageNotice = { failed: 1, retained: 2 };
	const st = emit(gw, 'user/message', msg);
	const prepare = () => prepareReply(gw, { sessionId: session, st, row });
	assert.match((await prepare()).imageStatus, /1 张图片接收失败.*2 张图片已保存/);
	assert.equal(row.channel_id, web);
	st.channelId = 'private:54321';
	assert.equal(await prepare(), null);
	st.channelId = qq;
	st.foreignMixed = true;
	assert.equal(await prepare(), null);
});

test('hub 出站按 QQ 投递，段间被打断时以原始绑定保存尾段', async t => {
	const { gw, sent } = hubQq(t);
	function claim(id, turn, text) {
		const msg = message(SOURCE_QQ, qq, id);
		msg.source.speakers = [{ userId: '12345' }];
		msg.content[0].text = text;
		gw.replies.reserve(session, id, qq);
		gw.claimReminderAuthority(session, turn, msg);
		return msg;
	}
	emit(gw, 'user/message', claim('story', 1, '说个故事'));
	answer(gw, '开头已发\n\n还没说完的故事');
	gw.sleepAbortable = async (_, signal) => {
		if (sent.length) gw.cancelActiveSends(qq);
		return !signal.aborted;
	};
	assert.ok(await finish(gw, 'story'));
	assert.deepEqual(sent, [qq]);
	const next = claim('next', 2, '继续');
	const hint = gw.inbound.continuation.take({ sessionId: session, owner: gw.masterQq(), row: gw.bound.get(session),
		claim: gw.reminderAuthority(session), message: next });
	assert.match(hint, /还没说完的故事/);
	assert.doesNotMatch(hint, /开头已发/);
});

test('hub 工具进度和等待提示只发本轮 QQ，换绑、撤回和非 QQ 输入静默', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	for (const change of ['progress', 'timer', 'rebind', 'recall', 'foreign', 'no-source', 'other-owner', 'denied']) {
		const { gw, sent, config, rebind } = hubQq(t);
		config.behavior = { slowToolAckMs: 100, toolProgress: true };
		const st = chat(gw);
		if (change === 'progress') {
			await gw.sendProgressMessage(session, st, '我去看一下');
			assert.equal(st.progressSends[0].channelId, qq);
		} else {
			emit(gw, 'tool/call', { name: 'bash', callId: 'call' });
			if (change === 'rebind') rebind();
			if (change === 'recall') st.shortInput = { recalled: true };
			if (change === 'foreign') st.qqInput = false;
			if (change === 'no-source') st.channelId = null;
			if (change === 'other-owner') config.masterQqUin = '54321';
			if (change === 'denied') gw.canDeliverBoundReply = () => false;
			t.mock.timers.tick(101);
		}
		assert.deepEqual(sent, ['progress', 'timer'].includes(change) ? [qq] : [], change);
	}
});

const supplementId = 'aaaaaaaa-1111-2222-3333-444444444444';

function ownerBurst(t, anchor = web) {
	const { gw, config, rebind } = anchor === web ? hubQq(t) : ownerDeliveryFixture(t);
	const agent = { id: session };
	const sent = [];
	gw.channel.send = async (target, parts) => {
		assert.equal(target, qq);
		return String(sent.push(parts[0].data.text));
	};
	const claim = (key, text, turn = 1) => {
		const msg = message(SOURCE_QQ, qq, key);
		msg.source.speakers = [{ userId: '12345' }];
		msg.content[0].text = text;
		if (text === '【表情图】') msg.source.pureSticker = true;
		gw.replies.reserve(session, key, qq, { input: { agent, ids: [key] } });
		gw.replies.activate(agent, msg);
		gw.claimReminderAuthority(session, turn, msg);
		return msg;
	};
	const admit = (key, text) => emit(gw, 'user/message', claim(key, text));
	const final = (text, seq) => gw.onSessionEvent({ id: session }, { type: 'assistant/message', seq, data: { turn: 1, message: {
		role: 'assistant', content: [{ type: 'text', text }],
		source: { kind: 'model', provider: 'test', replyPhases: ['final_answer'] }
	} } });
	admit('first', '周六想去看展');
	return { gw, config, rebind, claim, admit, final, sent };
}

for (const anchor of [qq, web]) test(anchor + ' 主人表情补充保留已完成的前答，回执跟随原绑定', async t => {
	const { gw, config, rebind, sent, admit, final } = ownerBurst(t, anchor);
	const id = supplementId;
	final('前一条答复');
	const st = admit(id, '【表情图】');
	assert.equal(st.stepNotice, 'qq-answer-held');
	answer(gw, '[仅发前答]');
	assert.ok(await finish(gw, id));
	assert.deepEqual(sent, ['前一条答复']);
	assert.deepEqual(gw.heldReceipt(id), { pending: false, parts: [{ text: '前一条答复', voice: false }] });
	config.masterQqUin = '54321';
	assert.deepEqual(gw.heldReceipt(id).parts, []);
	config.masterQqUin = '12345';
	rebind();
	assert.deepEqual(gw.heldReceipt(id).parts, []);
});

test('主人文字连发只保留已完成的正文，三步按序投递，末步复述的段落只显示一次', async t => {
	const { gw, sent, admit, final } = ownerBurst(t);
	final('入口在北门');
	assert.equal(admit('second', '是不是要预约？').stepNotice, 'qq-answer-held');
	final('要提前预约');
	assert.equal(admit(supplementId, '几点闭馆呢？').stepNotice, 'qq-answer-held');
	final('要提前预约\n\n下午五点闭馆');
	assert.deepEqual(sent, []);
	assert.ok(await finish(gw, supplementId));
	assert.deepEqual(sent, ['入口在北门', '要提前预约', '下午五点闭馆']);
	assert.deepEqual(gw.heldReceipt(supplementId).parts, [{ text: '入口在北门', voice: false }]);
});

test('QQ 原稿事件号跟随实际分段，语音、复述去重和仅发前答不会占用末稿事件', async t => {
	const { gw, admit, final } = ownerBurst(t);
	const types = [];
	gw.voice = { getConfig: () => ({ speak: 'sometimes' }), readyFor: () => true, synthesize: async () => Buffer.from('voice') };
	gw.channel.send = async (_channel, parts) => types.push(parts[0].type);
	final('入口在北门\n\n[语音] 记得预约', 10);
	admit('more', '几点闭馆？');
	final('记得预约\n\n下午五点闭馆', 20);
	const st = admit(supplementId, '我知道了');
	st.profile = { voice: 1, delay: 0 };
	final('[仅发前答]', 30);
	assert.ok(await finish(gw, supplementId));
	assert.deepEqual(types, ['text', 'record', 'text']);
	assert.deepEqual(st.qqDelivery.texts, ['入口在北门', '记得预约', '下午五点闭馆']);
	assert.deepEqual(st.qqDelivery.origins, [10, 10, 20]);
	assert.deepEqual(st.qqDelivery.receipts, [1, 2, 3]);
});

test('QQ 图片接收提示不借用原稿，语音后的独立贴图不挤占正文回执', async t => {
	const { gw, final } = ownerBurst(t);
	const workspace = mkdtempSync(join(tmpdir(), 'qq-reply-origin-'));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	mkdirSync(join(workspace, '_stickers'));
	writeFileSync(join(workspace, '_stickers', '点头.gif'), stickerGif);
	gw.bound.set(session, { ...gw.bound.get(session), workspace_path: workspace });
	gw.resolveMissingStickers = async text => text;
	gw.voice = { getConfig: () => ({ speak: 'sometimes' }), readyFor: () => true, synthesize: async () => Buffer.from('voice') };
	const types = [];
	gw.channel.send = async (_channel, parts) => types.push(parts[0].type);
	const st = gw.replies.get(session);
	st.profile = { voice: 1, sticker: 1, delay: 0 };
	st.qqImageNotice = { failed: 1 };
	final('[语音] 晚安\n\n![点头](_stickers/点头.gif)', 19);
	assert.ok(await finish(gw, 'first'));
	assert.deepEqual(types, ['text', 'record', 'image']);
	assert.deepEqual(st.qqDelivery.texts, ['1 张图片接收失败或超过接收上限。', '晚安', undefined]);
	assert.deepEqual(st.qqDelivery.origins, [undefined, 19, 19]);
});

test('QQ 无事件号的末稿和混有子任务汇报的文本不能借用相邻正文的事件号', async t => {
	const { gw, admit, final } = ownerBurst(t);
	final('入口在北门', 10);
	const st = admit(supplementId, '几点闭馆？');
	final('下午五点闭馆');
	assert.ok(await finish(gw, supplementId));
	assert.deepEqual(st.qqDelivery.origins, [10, undefined]);
	const mixed = ownerBurst(t);
	const turn = mixed.gw.replies.get(session);
	turn.priorReplies.push({ text: '其他汇报' });
	mixed.final('当前回答', 30);
	assert.ok(await finish(mixed.gw, 'first'));
	assert.deepEqual(turn.qqDelivery.origins, [undefined, undefined]);
});

test('QQ 多稿段间插话，第一稿已确认，第二稿在途段迟到确认仍不挤占第三稿的续接位置', async t => {
	const { gw, admit, claim, final } = ownerBurst(t);
	final('入口在北门', 10);
	admit('more', '几点闭馆？');
	final('下午五点闭馆', 20);
	const st = admit(supplementId, '附近吃点什么？');
	final('下午五点闭馆\n\n出来去吃馄饨吧', 30);
	const snapshots = [];
	const buffer = gw.inbound.continuation;
	const track = buffer.track.bind(buffer);
	buffer.track = args => track({ ...args, onPartial(delivery) {
		snapshots.push(delivery.receipts.map((id, i) => [delivery.origins[i], id]));
		args.onPartial?.(delivery);
	} });
	let sends = 0;
	gw.channel.send = async () => {
		if (++sends === 2) deliveryFor(gw).cancelSends(qq, undefined, 'next');
		return sends;
	};
	await finish(gw, supplementId);
	assert.equal(sends, 2);
	assert.deepEqual(st.qqDelivery.origins, [10, 20, 30]);
	assert.deepEqual(snapshots, [[[10, 1], [20, null]], [[10, 1], [20, 2]]]);
	const next = claim('next', '附近还有什么？', 2);
	const hint = buffer.take({ sessionId: session, owner: gw.masterQq(), row: gw.bound.get(session),
		claim: gw.reminderAuthority(session), message: next, inputIds: new Set(['next']) });
	assert.deepEqual(JSON.parse(hint.split('\n')[1]), ['出来去吃馄饨吧']);
});

test('只预览不撤稿，同批补话正式接入后按事件号撤下两稿一次，工具消息不在其中', async t => {
	const { gw, sent, admit, claim, final } = ownerBurst(t);
	final('入口在北门', 10);
	const st = admit('more', '几点闭馆？');
	gw.onSessionEvent({ id: session }, { type: 'assistant/message', seq: 20, data: { turn: 1, message: {
		role: 'assistant', content: [{ type: 'tool-call', name: 'fixture', id: 'tool' }]
	} } });
	assert.equal(st.stepNotice, 'qq-answer-held');
	final('下午五点', 30);
	const additions = [claim(supplementId, '好哦'), claim('fix', '说错了，换成科技馆')];
	assert.equal(st.stepNotice, 'draft-replaced');
	assert.equal(st.discardedQqDrafts, undefined);
	for (const msg of additions) emit(gw, 'user/message', msg);
	assert.deepEqual(st.discardedQqDrafts, [10, 30]);
	final('科技馆下午六点闭馆', 40);
	assert.ok(await finish(gw, 'fix'));
	assert.deepEqual(sent, ['科技馆下午六点闭馆']);
});

test('末步拒绝采用前答时，退出历史的稿件与 QQ 投递相符', async t => {
	for (const [response, expected] of [
		['<think>过程</think>下午见', ['下午见']],
		['[整轮重答]\n改去南门', ['改去南门']],
		['[不回]', []], ['【收尾】[不回]', []], ['[存表情：笑][沉默]', []]
	]) {
		const { gw, sent, admit, final } = ownerBurst(t);
		final('入口在北门', 12);
		const st = admit(supplementId, '再补充一句');
		final(response, 26);
		await finish(gw, supplementId);
		assert.deepEqual(sent, expected);
		assert.deepEqual(st.discardedQqDrafts, [12], response);
		assert.deepEqual(gw.heldReceipt(supplementId).parts, []);
	}
});

test('同轮分段收到重复 QQ 回执时，只确认一次，不将重复回执计作成功或重发', async t => {
	const { gw, sent, admit, final } = ownerBurst(t);
	const trace = new QqTiming(0, 2, () => 300);
	gw.replies.get(session).qqTiming = trace;
	gw.channel.send = async (_id, parts) => {
		sent.push(parts[0].data.text);
		return sent.length === 1 ? 52 : ' 52 ';
	};
	final('入口在北门\n\n提前预约');
	admit(supplementId, '说完啦？');
	final('[仅发前答]');
	assert.equal(await finish(gw, supplementId), false);
	assert.deepEqual(sent, ['入口在北门', '提前预约']);
	assert.equal(trace.values.confirmedParts, 1);
	assert.equal(trace.values.unknownParts, 1);
	assert.equal(gw.outbox.size(), 0);
	assert.deepEqual(gw.heldReceipt(supplementId).parts, [{ text: '入口在北门', voice: false }]);
});

test('投递交给重试队列时被打断，已入队段不进入下一轮的未尝试正文', async t => {
	const { gw, claim, final } = ownerBurst(t);
	const trace = new QqTiming(0, 2, () => 300);
	gw.replies.get(session).qqTiming = trace;
	gw.channel.send = async () => { throw Error('QQ 未连接'); };
	const enqueue = gw.outbox.enqueue.bind(gw.outbox);
	gw.outbox.enqueue = item => {
		enqueue(item);
		deliveryFor(gw).cancelSends(qq, undefined, 'follow');
	};
	final('排队中的第一句\n\n还未尝试的第二句');
	await finish(gw, 'first');
	assert.equal(trace.values.queuedParts, 1);
	assert.equal(trace.values.confirmedParts, 0);
	assert.equal(trace.values.deferredParts, 1);
	assert.equal(gw.outbox.size(), 1);
	const next = claim('follow', '再等等', 2);
	const hint = gw.inbound.continuation.take({ sessionId: session, owner: gw.masterQq(), row: gw.bound.get(session),
		claim: gw.reminderAuthority(session), message: next, inputIds: new Set(['follow']) });
	assert.match(hint, /待确认/);
	assert.deepEqual(JSON.parse(hint.split('\n')[1]), ['还未尝试的第二句']);
});

test('同批文字改口或补充限制时整轮重答，表情前后的暂存内容一起撤销', async t => {
	for (const lines of [['下午我才有空'], ['还有呢\n刚才说错了'], ['【表情图】', '先别发'], ['等一下', '几点关门？']]) {
		const { gw, sent, claim, admit, final } = ownerBurst(t);
		final('早上十点有讲解');
		admit('sticker', '【表情图】');
		final('记得早点去');
		const pending = lines.map((line, i) => claim(i ? 'other' : supplementId, line));
		assert.equal(gw.replies.get(session).stepNotice, 'draft-replaced');
		for (const msg of pending) emit(gw, 'user/message', msg);
		final('那就下午再去');
		assert.ok(await finish(gw, supplementId));
		assert.deepEqual(sent, ['那就下午再去']);
		assert.deepEqual(gw.heldReceipt(supplementId).parts, []);
	}
});

test('主人补话尊重重答、仅发前答、沉默、撤回和中断，不下发过程草稿', async t => {
	for (const [action, expected] of [
		['[整轮重答]\n改去南门', ['改去南门']], ['[仅发前答]', ['入口在北门']],
		['[不回]', []], ['撤回', []], ['中断', []], ['无阶段', ['收到补充']]
	]) {
		const { gw, sent, admit, final } = ownerBurst(t);
		if (action === '无阶段') answer(gw, '未确认的文字');
		else final('入口在北门');
		const st = admit(supplementId, '再补充一句');
		assert.equal(st.stepNotice, action === '无阶段' ? 'draft-replaced' : 'qq-answer-held');
		if (action === '撤回') gw.replies.recall(qq, 'first');
		if (action === '中断') emit(gw, 'assistant/message', { interrupted: true, message: { content: [] } });
		else final(action.startsWith('[') ? action : '收到补充');
		await finish(gw, supplementId);
		assert.deepEqual(sent, expected, action);
	}
});

for (const stage of ['delay', 'between', 'timeout', 'no-id', 'queue']) {
	test('QQ 分段计时按实际回执区分暂存、在途未知和重试 · ' + stage, async t => {
		const { gw, sent, final } = ownerBurst(t);
		const trace = new QqTiming(0, 2, () => 300);
		const notes = [];
		gw.note = (kind, item) => notes.push({ kind, ...item });
		gw.replies.get(session).qqTiming = trace;
		if (stage === 'timeout') gw.channel.send = async () => { throw Error('timeout'); };
		if (stage === 'no-id') gw.channel.send = async () => 'unknown';
		if (stage === 'queue') gw.channel.send = async () => { throw Error('QQ 未连接'); };
		gw.sleepAbortable = async (_, signal) => {
			if (stage === 'delay' || (stage === 'between' && sent.length))
				deliveryFor(gw).cancelSends(qq, undefined, 'follow');
			return !signal.aborted;
		};
		final('一句正文\n\n下一段正文');
		await finish(gw, 'first');
		const v = trace.values;
		if (stage === 'between' || stage === 'delay') {
			assert.equal(v.interrupted, 300);
			assert.equal(v.deferredParts, 2 - sent.length);
			assert.equal(v.confirmedParts, sent.length);
			assert.equal(v.outcome, sent.length ? 'partial' : 'unsent');
		} else if (stage === 'queue') {
			assert.equal(v.queuedParts, 2);
			assert.equal(v.outcome, 'queued');
			assert.equal(gw.outbox.size(), 2);
		} else {
			assert.equal(v.unknownParts, 2);
			assert.equal(v.outcome, 'unknown');
			assert.equal(notes.at(-1).kind, 'unconfirmed');
			assert.match(notes.at(-1).reason, /未知/);
			assert.equal(gw.outbox.size(), 0);
		}
	});
}

test('正文带贴图，在找贴图时收到补话也能保留纯文字，不把贴图或语音控制符带进下一轮', async t => {
	const { gw, sent, claim, final } = ownerBurst(t);
	gw.resolveMissingStickers = async text => {
		deliveryFor(gw).cancelSends(qq, undefined, 'next');
		return text;
	};
	final('入口在北门\n\n[语音] 沿右侧阶梯上楼\n\n![问号](_stickers/question.png)');
	await finish(gw, 'first');
	assert.deepEqual(sent, []);
	const next = claim('next', '我还没到', 2);
	const hint = gw.inbound.continuation.take({ sessionId: session, owner: gw.masterQq(), row: gw.bound.get(session),
		claim: gw.reminderAuthority(session), message: next, inputIds: new Set(['next']) });
	assert.match(hint, /还没有确认送达/);
	assert.deepEqual(JSON.parse(hint.split('\n')[1]), ['入口在北门', '沿右侧阶梯上楼']);
});

test('分段正在发送时撤回原输入会截停后续，别人或无关撤回不干扰，也不留下旧稿', async t => {
	for (const [user, id, count] of [['12345', 'first', 1], ['12345', 'unrelated', 2], ['56789', 'first', 2]]) {
		const { gw, sent, final, claim } = ownerBurst(t);
		gw.sleepAbortable = async (_, signal) => {
			if (sent.length) await gw.onEvent({ post_type: 'notice', notice_type: 'friend_recall', user_id: user, message_id: id });
			return !signal.aborted;
		};
		final('第一段\n\n答复后半段');
		await finish(gw, 'first');
		assert.equal(sent.length, count);
		const next = claim('next', '继续', 2);
		const hint = gw.inbound.continuation.take({ sessionId: session, owner: gw.masterQq(), row: gw.bound.get(session),
			claim: gw.reminderAuthority(session), message: next });
		assert.equal(hint, '');
	}
});

test('显式启用文字整轮合并时仍保留旧策略', async t => {
	t.mock.property(process, 'env', { ...process.env, FISH_QQ_MERGE_TEXT: '1' });
	const { gw, sent, admit, final } = ownerBurst(t, qq);
	final('入口在北门');
	assert.equal(admit(supplementId, '还要预约吗？').stepNotice, 'draft-replaced');
	final('预约后去北门');
	assert.ok(await finish(gw, supplementId));
	assert.deepEqual(sent, ['预约后去北门']);
});

test('慢工具提示发送前重新核实权限、绑定与开关，混入其他通道时静默', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	for (const change of ['allow', 'pause', 'rebind', 'foreign', 'disable', 'stop']) {
		const { gw, config, rebind, pause, sent } = ownerDeliveryFixture(t);
		config.behavior = { slowToolAckMs: 100 };
		chat(gw);
		emit(gw, 'tool/call', { name: 'bash', callId: 'call' });
		switch (change) {
			case 'pause': pause(qq); break;
			case 'rebind': rebind(); break;
			case 'foreign': emit(gw, 'user/message', message(SOURCE_ROOM_VOICE, 'room:test', 'room')); break;
			case 'disable': config.behavior.slowToolAck = false; break;
			case 'stop': gw.stop(); break;
		}
		t.mock.timers.tick(101);
		assert.deepEqual(sent, change === 'allow' ? [qq] : [], change);
	}
});

test('插件按实际工具名声明等待提示，重载、卸载、返回结果后旧计时器不再发消息', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	for (const action of ['owner', 'ordinary', 'unload', 'reload', 'done', 'quiet']) {
		const { gw, config } = ownerDeliveryFixture(t);
		const notices = [];
		gw.channel.send = async (id, parts) => { notices.push([id, parts[0].data.text]); return 'notice'; };
		config.behavior = { toolProgress: false, slowToolAckMs: 50 };
		const spec = { name: 'custom_task', slow: true, quietProgress: action === 'quiet' };
		const off = action === 'ordinary' ? gw.registerToolProgress(spec) : gw.registerOwnerTool(spec);
		chat(gw);
		emit(gw, 'tool/call', { name: spec.name, callId: 'job' });
		t.mock.timers.tick(49);
		assert.deepEqual(notices, []);
		config.behavior.slowToolAckText = '还在处理';
		if (action === 'unload') off();
		if (action === 'reload') { gw.registerOwnerTool(spec); off(); }
		if (action === 'done') emit(gw, 'tool/result', { message: { toolCallId: 'job' } });
		t.mock.timers.tick(2);
		assert.deepEqual(notices, ['owner','ordinary'].includes(action) ? [[qq, '还在处理']] : [], action);
		gw.stop();
		assert.equal(gw.extensions.toolProgress(spec.name), undefined);
	}
});

test('插件的静默工具不会提前发草稿，普通工具使用实时进度开关', async t => {
	const { gw, config, sent } = ownerDeliveryFixture(t);
	gw.registerOwnerTool({ name: 'local_task', quietProgress: true });
	chat(gw);
	const draft = (...names) => emit(gw, 'assistant/message', { message: {
		content: [{ type: 'text', text: '我在查看' }, ...names.map(name => ({ type: 'tool-call', name }))]
	} });
	draft('local_task', 'recall');
	assert.deepEqual(sent, []);
	config.behavior = { toolProgress: false };
	draft('public_task');
	assert.deepEqual(sent, []);
	config.behavior = { toolProgress: true, slowToolAck: false };
	draft('local_task', 'public_task');
	assert.deepEqual(sent, [qq]);
});

const child = { id: 'callback', source: { kind: 'subagent-settled', senderSessionId: 'child-1' } };
function startChild(gw) {
	chat(gw);
	emit(gw, 'tool/call', { name: 'subagent', callId: 'task' });
	emit(gw, 'tool/result', { message: {
		toolCallId: 'task', content: [{ type: 'text', text: 'Started subagent child-1' }]
	} });
	gw.replies.finish(session);
}

test('工具返回的转录文字、错误和不匹配的调用都不能留下子任务回传权限', t => {
	for (const variant of ['other', 'mismatch', 'error', 'copied', 'replayed', 'rebind']) {
		const { gw, rebind } = ownerDeliveryFixture(t);
		chat(gw);
		emit(gw, 'tool/call', { name: variant === 'other' ? 'web_search' : 'subagent', callId: 'job' });
		if (variant === 'rebind') rebind();
		if (variant === 'replayed') emit(gw, 'tool/result', { message: { toolCallId: 'job', content: [] } });
		emit(gw, 'tool/result', { message: {
			toolCallId: variant === 'mismatch' ? 'else' : 'job', isError: variant === 'error',
			content: [{ type: 'text', text: (variant === 'copied' ? 'log: ' : '') + 'started subagent child-1' }]
		} });
		assert.equal(gw.matchSubagentCallback(session, child), null, variant);
	}
});

test('子任务回传保留父会话，跨回合只到原绑定，完成后凭据作废', async t => {
	const { gw, sent } = ownerDeliveryFixture(t);
	startChild(gw);
	assert.equal(gw.matchSubagentCallback('unrelated', child), null);
	assert.equal(gw.matchSubagentCallback(session, child).route.channelId, qq);
	const turn = emit(gw, 'user/message', child);
	assert.equal(turn.fromUs, true);
	answer(gw, '合成子任务结果');
	gw.replies.finish(session);
	assert.equal(gw.matchSubagentCallback(session, child), null);
	assert.equal(await gw.sendReply(session, turn), true);
	assert.deepEqual(sent, [qq]);
});

test('同名重新绑定、解绑或停机都会丢弃旧的子任务、临时补答与工具进度', async t => {
	for (const change of ['rebind', 'unbind', 'stop']) {
		const { gw, rebind, sent } = ownerDeliveryFixture(t);
		startChild(gw);
		const id = 'aaaaaaaa-1111-2222-3333-444444444444';
		const entry = gw.inbound.heldReceipts.begin(id, session, gw.bound.get(session));
		entry.parts.push({ text: '旧补答' });
		const row = gw.bound.get(session);
		const turn = chat(gw);
		if (change === 'rebind') rebind();
		if (change === 'unbind') { gw.unbindSession(session); gw.bound.set(session, row); }
		if (change === 'stop') gw.stop();
		assert.equal(gw.matchSubagentCallback(session, child), null);
		assert.deepEqual(gw.heldReceipt(id).parts, []);
		await gw.sendProgressMessage(session, turn, '合成过程说明');
		assert.deepEqual(sent, []);
	}
});

test('本地上下文不接管回复，跨渠道的第二个输入不能把草稿带给另一个人', async t => {
	const { gw, sent } = ownerDeliveryFixture(t);
	const st = chat(gw);
	for (const kind of ['model-selection', 'runtime-context']) emit(gw, 'user/message', message(kind));
	assert.equal(st.fromUs, true);
	assert.equal(st.foreignMixed, false);
	chat(gw, bili, 'second');
	assert.equal(st.foreignMixed, true);
	answer(gw, '不可转发的草稿');
	assert.equal(await finish(gw), false);
	assert.deepEqual(sent, []);
});

test('QQ 群的入站许可被撤销后不再续发，也不能借用主动目标白名单', async t => {
	const { gw, db, sent, config } = ownerDeliveryFixture(t);
	const channel = 'group:54321';
	db.prepare('UPDATE chat_session SET channel_id=?').run(channel);
	gw.bound.set(session, db.prepare('SELECT * FROM chat_session').get());
	config.qq.groupAllowList = ['54321'];
	config.proactive = { targets: { selfGroupChannelIds: [channel] } };
	const input = message(SOURCE_QQ, channel);
	input.source.chatType = 'group';
	emit(gw, 'user/message', input);
	answer(gw);
	config.qq.groupAllowList = [];
	assert.equal(await finish(gw), false);
	assert.deepEqual(sent, []);
});

test('主人 QQ 按感觉取用自绘表情，只发送所选的单张', async t => {
	const { gw, dir, attempts, reply } = stickerReplyFixture(t);
	const workspacePath = join(dir, '..');
	const result = gw.stickers.importImage({ workspacePath, bytes: stickerGif, mediaType: 'image/gif',
		from: '自绘', name: '自绘-好耶', tags: ['开心'] });
	assert.ok(result.ok);
	const selected = await gw.stickers.resolveFeelRefs('![开心](_stickers/@开心)', workspacePath);
	assert.equal(selected.resolved[0].file, result.file);
	await reply('![开心](_stickers/@开心)');
	assert.deepEqual(attempts, [[qq, [stickerImage]]]);
});

function stickerVectorFixture(t) {
	const f = stickerReplyFixture(t);
	const workspace = join(f.dir, '..');
	const box = f.gw.stickers;
	const config = { enabled: true, model: 'A', baseURL: 'https://synthetic.invalid/v1', apiKey: 'fixture' };
	f.gw.embeddingCfg = () => ({ ...config });
	const client = new EmbeddingClient(f.gw.embeddingCfg);
	f.gw.embedder = client;
	const requests = [];
	let pending;
	const hold = () => {
		pending = Promise.withResolvers();
		t.after(pending.resolve);
		return pending.resolve;
	};
	t.mock.method(globalThis, 'fetch', async (url, init) => {
		assert.equal(url, config.baseURL + '/embeddings');
		const { model, input } = JSON.parse(init.body);
		requests.push([model, input.length]);
		if (pending) {
			const { promise } = pending;
			pending = null;
			await promise;
		}
		if (config.offline) return new Response('', { status: 503 });
		// 两个模型维数相同，语义方向相反。只核对维数会挑到相反的表情。
		return Response.json({ data: input.map((text, index) => ({
			index, embedding: (text === '爱心' || text === '暖融融') === (model === 'B') ? [1, 0] : [0, 1]
		})) });
	});
	const add = i => {
		const bytes = Buffer.from(stickerGif);
		bytes[13] = i; // 改全局调色板，仍是有效 GIF
		assert.ok(box.importImage({ workspacePath: workspace, bytes, mediaType: 'image/gif',
			name: i ? '冰块' + i : '红心', tags: [i ? '冷漠' : '爱心'] }).ok);
	};
	const warm = () => box.embedStickers(workspace, client, { model: config.model });
	const pick = (feel = '暖融融') => box.pickByFeel(workspace, feel, client);
	return { ...f, box, config, requests, hold, add, warm, pick };
}

test('表情预热迟到不能覆盖新模型已写的向量，QQ 按感觉仍发送同一张图', async t => {
	const { box, config, requests, hold, add, warm, reply, attempts } = stickerVectorFixture(t);
	add(0);
	const release = hold();
	const old = warm();
	config.model = 'B';
	add(1);
	assert.equal(await warm(), 2);
	await reply('![暖融融](_stickers/@暖融融)');
	release();
	assert.equal(await old, 0);
	assert.deepEqual(box.collected().map(x => x.vecModel), ['B', 'B']);
	await reply('![暖融融](_stickers/@暖融融)');
	assert.deepEqual(attempts, [[qq, [stickerImage]], [qq, [stickerImage]]]);
	assert.deepEqual(requests, [['A', 1], ['B', 2], ['B', 1], ['B', 1]]);
});

test('热切模型时放弃旧表情批次，下一次语义取图用新模型完整补齐', async t => {
	const { box, config, requests, hold, add, warm, pick } = stickerVectorFixture(t);
	for (let i = 0; i < 17; i++) add(i);
	const release = hold();
	const old = warm();
	config.model = 'B';
	release();
	assert.equal(await old, 0);
	assert.deepEqual(requests, [['A', 16]]);
	assert.ok(box.collected().every(x => !x.vec));
	assert.equal((await pick()).file, '红心.gif');
	assert.ok(box.collected().every(x => x.vecModel === 'B'));
	assert.deepEqual(requests, [['A', 16], ['B', 16], ['B', 1], ['B', 1]]);
});

test('表情的语义查询不跨模型复用，补打部分缺失时保留有效向量，精确标签仍零请求', async t => {
	const { box, config, requests, hold, add, warm, pick, reply, attempts } = stickerVectorFixture(t);
	add(1);
	await warm();
	const release = hold();
	const old = pick();
	config.model = 'B';
	release();
	assert.equal((await old).ok, false);
	await warm();
	add(0);
	await reply('![爱心](_stickers/@爱心)');
	assert.deepEqual(attempts, [[qq, [stickerImage]]]);
	assert.deepEqual(requests, [['A', 1], ['A', 1], ['B', 1]]);
	assert.equal((await pick()).file, '红心.gif');
	assert.ok(box.collected().every(x => x.vecModel === 'B'));
	assert.deepEqual(requests, [['A', 1], ['A', 1], ['B', 1], ['B', 1], ['B', 1]]);
});

test('表情补打失败时不拿残缺向量库猜图，保留本地匹配，恢复后只补缺失的图', async t => {
	const { config, requests, add, warm, pick } = stickerVectorFixture(t);
	add(1);
	await warm();
	add(0);
	config.offline = true;
	assert.equal((await pick()).ok, false);
	assert.deepEqual(requests, [['A', 1], ['A', 1]]);
	config.enabled = false;
	assert.equal((await pick('爱心呀')).file, '红心.gif');
	assert.equal(requests.length, 2);
	config.enabled = true;
	config.offline = false;
	assert.equal((await pick()).file, '红心.gif');
	assert.deepEqual(requests, [['A', 1], ['A', 1], ['A', 1], ['A', 1]]);
});

test('表情预热等待期间改名、删除和新增均保留，迟到的同模型请求不覆盖已补好的结果', async t => {
	const { box, dir, hold, add, warm, pick } = stickerVectorFixture(t);
	const workspace = join(dir, '..');
	add(0);
	add(1);
	const release = hold();
	const old = warm();
	assert.ok(box.rename('红心.gif', '新名字', workspace).ok);
	assert.ok(box.remove('冰块1.gif', workspace));
	add(2);
	assert.equal(await warm(), 2);
	release();
	assert.equal(await old, 0);
	assert.deepEqual(box.collected().map(x => x.file), ['冰块2.gif', '新名字.gif']);
	assert.equal((await pick()).file, '新名字.gif');
});

for (const kind of ['subagent-settled', 'agent-message']) {
	for (const mode of ['保留正文', '无正文', '无正文同批更正']) {
		test('子任务结算后同轮补话更正，只保留已排队的正文和汇报 ' + kind + ' ' + mode, async t => {
			const { gw, admit, claim, sent } = ownerBurst(t);
			const publish = (seq, text) => gw.onSessionEvent({ id: session }, { type: 'assistant/message', seq, data: {
				turn: 1, message: { role: 'assistant', content: [{ type: 'text', text }],
					source: { kind: 'model', provider: 'test', replyPhases: ['final_answer'] } }
			} });
			emit(gw, 'tool/call', { name: 'subagent', callId: 'task' });
			emit(gw, 'tool/result', { message: {
				toolCallId: 'task', content: [{ type: 'text', text: 'Started subagent child-1' }]
			} });
			const visible = mode === '保留正文';
			if (visible) publish(10, '第一份回答');
			const callback = { ...child, source: { ...child.source, kind }, role: 'user', content: [{ type: 'text', text: '完成' }] };
			gw.claimReminderAuthority(session, 1, callback);
			const st = emit(gw, 'user/message', callback);
			assert.equal(st.reminderClaim.origin, 'mixed');
			assert.equal(st.qqAdmitted, undefined);
			const queued = visible && kind === 'subagent-settled' ? ['第一份回答'] : [];
			assert.deepEqual(st.priorReplies.map(x => x.text), queued);
			publish(20, visible ? '子任务汇报' : '[不回]');
			gw.inbound.payload = { session, id: 'next' };
			admit('next', '再看看');
			assert.equal(st.qqAdmitted, undefined);
			if (visible) queued.push('子任务汇报');
			assert.deepEqual(st.priorReplies.map(x => x.text), queued);
			publish(30, '未发出的旧结论');
			// Only the last incoming message holds the live QQ payload receipt.
			gw.inbound.payload = { session, id: 'last' };
			const inputs = mode === '无正文同批更正' ? [claim('more', '还有吗')] : [];
			inputs.push(claim('last', '说错了，换成南门'));
			for (const message of inputs) emit(gw, 'user/message', message);
			assert.equal(st.qqAdmitted, undefined);
			assert.equal(st.reminderClaim.verified, false);
			assert.deepEqual(st.discardedQqDrafts, visible && kind === 'agent-message' ? [10, 30] : [30]);
			publish(40, '最终答案');
			assert.ok(await finish(gw, 'last'));
			assert.deepEqual(sent, [...queued, '最终答案']);
		});
	}
}

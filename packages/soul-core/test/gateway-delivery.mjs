import { InboundState } from '../lib/inbound-state.js';
import { ReplyTurns } from '../lib/reply-turns.js';
import { chatReplyBinding } from '../lib/chat-route.js';
import { syncPrivateBindings } from '../lib/private-bindings.js';
import { mergeReplySteps } from '../lib/reply-content.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatGateway } from '../lib/gateway.js';
import { ownerDeliveryFixture, session, qq, bili, web, scheduleId, scheduledMessage } from './owner-delivery-fixture.mjs';
import { BiliChannel } from '../lib/channels/bilibili.js';
import { DouyinChannel } from '../../../addons/douyin/channel.js';
import { PROACTIVE_TURN_TIMEOUT_MS } from '../lib/gateway-constants.js';
import { deliveryFor } from '../lib/delivery-state.js';
import { sleepAbortable } from '../lib/time-util.js';

const channel = 'group:12345';

function fixture(overrides = {}) {
	const accepted = Promise.withResolvers();
	const agent = { id: session, followup: message => accepted.resolve(message) };
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		getConfig: () => ({ proactive: { targets: { selfGroupChannelIds: [channel] } } }),
		channel: { connected: true }, qqConfig: () => ({ enabled: true }), isPaused: () => false,
		ensureSession: async () => agent, applyChatModelFor() {}, replyTarget: () => 'source',
		soul: { beginTurn() {}, nowLabel: () => 'noon' }, moodOf() {}, note() {},
		bound: new Map([[session, { id: 1, status: 'active', session_id: session, channel_id: channel, workspace_path: '' }]]),
		replies: new ReplyTurns(), inbound: new InboundState(),
		...overrides
	});
	const delivery = deliveryFor(gw);
	const end = kind => gw.onSessionEvent({ id: session }, { type: 'turn/end', data: { reason: { kind } } });
	return { gw, agent, accepted: accepted.promise, delivery, end };
}

test('同频道取消所有分段发送，旧任务收尾不影响新任务或其他频道', async () => {
	const { gw, delivery } = fixture();
	const first = delivery.beginSend(channel);
	const second = delivery.beginSend(channel);
	const other = delivery.beginSend('group:22222');
	const delayed = sleepAbortable(5000, first.signal);
	let next;
	first.signal.addEventListener('abort', () => { next = delivery.beginSend(channel); });
	gw.cancelActiveSends(channel);
	assert.equal(await delayed, false);
	assert.equal(await sleepAbortable(0, second.signal), false);
	assert.equal(other.signal.aborted, false);
	first.finish();
	second.finish();
	assert.equal(delivery.isSending(channel), true);
	assert.equal(next.signal.aborted, false);
	next.finish();
	assert.equal(delivery.isSending(channel), false);
	assert.equal(delivery.isSending('group:22222'), true);
	other.finish();
});

test('QQ 发送失败释放回执，同一绑定的私信只响应自身频道中断或换绑', async () => {
	const { gw, delivery } = fixture({
		async sendTurnReply(_session, _turn, row, signal) {
			if (row.channel_id === channel) {
				assert.equal(delivery.isSending(channel), true);
				assert.equal(signal.aborted, false);
				throw new Error('synthetic send failure');
			}
			assert.equal(delivery.isSending(row.channel_id), true);
			gw.cancelActiveSends(channel);
			assert.equal(signal.aborted, false);
			gw.unbindSession(session);
			assert.equal(signal.aborted, true);
			return false;
		}
	});
	const heldReceipt = { pending: true };
	await assert.rejects(gw.sendReply(session, { heldReceipt }), /synthetic send failure/);
	assert.equal(heldReceipt.pending, false);
	assert.equal(delivery.isSending(channel), false);
	assert.equal(await gw.sendReply(session, { channelId: 'bili:12345' }), false);
	assert.equal(delivery.isSending('bili:12345'), false);
});

test('同一轮的主动消息按实际请求结算，晚到的发送结果只生效一次', async () => {
	const sent = Promise.withResolvers();
	const { gw, delivery, end } = fixture({ sendReply: () => sent.promise });
	const earlier = { origin: 'casual' };
	const pending = { pendingId: 'todo' };
	const casual = { origin: 'casual' };
	const results = [
		delivery.waitFor('first', earlier, { casual: { sessionId: session } }),
		delivery.waitFor('life', pending),
		delivery.waitFor('last', casual, { casual: { sessionId: session } })
	];
	const turn = Object.assign(gw.replies.open(session), {
		fromUs: true, messageIds: ['first', 'life', 'last', 'last'], casualRequestId: 'last', lifeRequestId: 'life'
	});
	end('completed');
	assert.equal(delivery.pendingCount, 3);
	assert.equal(delivery.casualCount, 2);
	turn.casualReceipt = 'sent';
	turn.lifeReceipt = 'queued';
	sent.resolve(true);
	assert.deepEqual(await Promise.all(results.map(w => w.promise)), [false, true, true]);
	assert.deepEqual([earlier.receipt, pending.receipt, casual.receipt], ['interrupted', 'queued', 'sent']);
	assert.equal(delivery.pendingCount, 0);
	assert.equal(delivery.casualCount, 0);
});

test('未完成、混入其他来源和桌宠回合不发出站，常规待办回执标记为中断', async () => {
	for (const [kind, flags] of [['failed', {}], ['completed', { foreignMixed: true }], ['completed', { desktopPet: true }]]) {
		const { gw, delivery, end } = fixture({ sendReply: () => assert.fail('unexpected send') });
		const meta = { pendingId: 'todo' };
		const result = delivery.waitFor('life', meta);
		Object.assign(gw.replies.open(session), { fromUs: true, messageIds: ['life'], lifeRequestId: 'life', ...flags });
		end(kind);
		assert.equal(await result.promise, false);
		assert.equal(meta.receipt, 'interrupted');
	}
});

test('超时保留已经记录的发送凭据，旧回执不能结算同名的新请求', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { delivery } = fixture();
	const meta = { origin: 'casual', sendId: 'receipt', receipt: 'sent' };
	const result = delivery.waitFor('id', meta, { casual: { sessionId: session } });
	const settle = delivery.captureSettlement({ fromUs: true, messageIds: ['id'], casualRequestId: 'id' }, true);
	t.mock.timers.tick(PROACTIVE_TURN_TIMEOUT_MS);
	assert.equal(await result.promise, false);
	assert.equal(meta.timedOut, true);
	assert.equal(meta.receipt, 'sent');
	assert.equal(delivery.casualEntry('id'), undefined);
	const next = delivery.waitFor('id');
	result.cancel();
	settle(true);
	assert.equal(delivery.hasWaiter('id'), true);
	assert.throws(() => delivery.waitFor('id'), /正在等待/);
	next.cancel();
	assert.equal(await next.promise, false);
});

test('主动跟进超时仅清理自己创建且尚未领取的轮次', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	for (const claimed of [false, true]) {
		const { gw, delivery, accepted } = fixture();
		const meta = { origin: 'routine' };
		const done = gw.triggerProactive(channel, '合成提醒', meta);
		const msg = await accepted;
		assert.equal(delivery.hasWaiter(msg.id), true);
		if (claimed) gw.replies.get(session).hadOurClaim = true;
		t.mock.timers.tick(PROACTIVE_TURN_TIMEOUT_MS);
		assert.equal(await done, false);
		assert.equal(meta.timedOut, true);
		assert.equal(meta.receipt, 'unknown');
		assert.equal(gw.replies.has(session), claimed);
		assert.equal(delivery.hasWaiter(msg.id), false);
	}
});

test('主机会话拒绝接收时回收等待者，且保留已有的会话轮次', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { gw, agent, delivery } = fixture();
	const turn = gw.replies.open(session);
	agent.followup = async () => { throw new Error('followup rejected'); };
	const meta = { origin: 'routine' };
	await assert.rejects(gw.triggerProactive(channel, '合成提醒', meta), /followup rejected/);
	assert.equal(delivery.pendingCount, 0);
	assert.equal(gw.replies.get(session), turn);
	t.mock.timers.tick(PROACTIVE_TURN_TIMEOUT_MS);
	assert.equal(meta.timedOut, undefined);
});

test('网关停止后撤销发送和随性冒泡权限，取消超时且不会重复结算', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { gw, delivery, accepted } = fixture();
	const send = delivery.beginSend(channel);
	const meta = { origin: 'casual' };
	const casual = delivery.waitFor('id', meta, { casual: { sessionId: session } });
	const pending = gw.triggerProactive(channel, '合成提醒', { origin: 'routine' });
	await accepted;
	gw.stop();
	gw.stop();
	assert.deepEqual(await Promise.all([casual.promise, pending]), [false, false]);
	assert.equal(send.signal.aborted, true);
	assert.equal(delivery.isSending(channel), false);
	assert.equal(delivery.pendingCount, 0);
	assert.equal(delivery.casualEntry('id'), undefined);
	assert.equal(gw.replies.has(session), false);
	t.mock.timers.tick(PROACTIVE_TURN_TIMEOUT_MS);
	assert.equal(meta.receipt, 'interrupted');
	assert.equal(meta.timedOut, undefined);
});

test('建立会话或切换模型期间停止，不再启动主动跟进', async () => {
	for (const stage of ['ensureSession', 'applyChatModelFor']) {
		const { gw, agent, delivery } = fixture();
		const entered = Promise.withResolvers();
		const pending = Promise.withResolvers();
		gw[stage] = () => { entered.resolve(); return pending.promise; };
		agent.followup = () => assert.fail('unexpected followup after stop');
		const done = gw.triggerProactive(channel, '合成提醒', { origin: 'routine' });
		await entered.promise;
		gw.stop();
		pending.resolve(agent);
		assert.equal(await done, false);
		assert.equal(delivery.pendingCount, 0);
		assert.equal(gw.replies.size, 0);
	}
});

test('排队的下一条不抢当前回复的路由、心情和插话资格', () => {
	const replies = new ReplyTurns();
	const first = { id: 'first', source: { channelId: channel } };
	const next = { id: 'later', source: { channelId: 'bili:9876' } };
	const release = replies.reserve(session, first.id, channel, { profile: 'warm', interject: true });
	const current = replies.open(session);
	current.fromUs = true;
	replies.admit(session, first);
	replies.reserve(session, next.id, next.source.channelId, { profile: 'quiet' });
	release();
	assert.equal(replies.channel(session), channel);
	assert.equal(current.profile, 'warm');
	assert.equal(current.interject, true);
	replies.finish(session);
	const later = replies.open(session);
	replies.admit(session, next);
	assert.equal(later.profile, 'quiet');
	assert.equal(later.interject, false);
	assert.equal(current.profile, 'warm');
});

test('先到的入队失败只能释放自己的预约，旧回调不能清掉重开的会话', () => {
	const replies = new ReplyTurns();
	const first = replies.reserve(session, 'one', channel);
	const other = replies.reserve(session, 'two', 'bili:12345');
	first();
	first();
	assert.equal(replies.channel(session), 'bili:12345');
	replies.discard(session);
	const fresh = replies.reserve(session, 'two', channel);
	other();
	assert.equal(replies.channel(session), channel);
	fresh();
	assert.equal(replies.size, 0);
});

test('后台任务回传入队失败会清理临时说话人和占位', async t => {
	const { gw, agent, job } = ownerDeliveryFixture(t);
	let rolledBack = false;
	gw.soul.beginTurn = () => () => { rolledBack = true; };
	agent.followup = async () => { throw Error('synthetic queue error'); };
	await assert.rejects(gw.deliverCodexResult(job, 'result'), /synthetic queue error/);
	assert.equal(rolledBack, true);
	assert.equal(gw.hasActiveReply(session), false);
});

test('CLI 回执保留 QQ 与两种 B 站私聊的原路由，Web 和本机回执只进原 agent', async t => {
	for (const [source, standalone] of [[qq], [bili], [bili, true], [web], ['']]) {
		const { gw, job, opened, inbox, sent } = ownerDeliveryFixture(t, source, standalone);
		assert.equal(await gw.deliverCodexResult(job, 'result'), true);
		const external = source === qq || source === bili;
		assert.deepEqual(opened, [external ? source : session]);
		assert.equal(inbox[0].source.channelId, external ? source : '');
		const st = gw.replies.get(session);
		assert.equal(st.fromUs, external);
		if (external) {
			st.text = '任务完成';
			assert.equal(await gw.sendReply(session, st), true);
		}
		assert.deepEqual(sent, external ? [source] : []);
	}
});

test('Web 与本机任务回传遇到 DSH 会话暂不可用先等待，不借用其他会话', async t => {
	for (const source of [web, '']) {
		const { gw, job, agent, inbox } = ownerDeliveryFixture(t, source);
		gw.ctx.sessionController.resolveAgent = async id => {
			assert.equal(id, session);
			return { error: { code: 'session/writer-held' } };
		};
		assert.equal(await gw.deliverCodexResult(job, 'reply'), false);
		gw.ctx.sessionController.resolveAgent = async () => ({ agent: { ...agent, id: 'wrong' } });
		assert.equal(await gw.deliverCodexResult(job, 'reply'), 'stale');
		assert.deepEqual(inbox, []);
		gw.ctx.sessionController.resolveAgent = async () => ({ agent });
		assert.equal(await gw.deliverCodexResult(job, 'reply'), true);
		assert.equal(inbox.length, 1);
	}
});

test('CLI 旧任务、错误会话、主人变更和代次替换不打开任何 agent，也不从旧渠道回退到本机', async t => {
	for (const source of [qq, bili, web, '']) {
		const { gw, job, agent, opened, rebind, claim } = ownerDeliveryFixture(t, source);
		for (const change of [
			{ bindingId: undefined }, { sessionId: undefined }, { sessionId: 'wrong' },
			{ channelId: 'group:12345' }, { channelId: undefined }
		]) assert.equal(await gw.deliverCodexResult({ ...job, ...change }, 'result'), 'stale');
		claim.human = false;
		assert.equal(gw.currentTurnRoute({ agent }), undefined);
		claim.human = true;
		rebind();
		assert.equal(gw.currentTurnRoute({ agent }), undefined);
		assert.equal(await gw.deliverCodexResult(job, 'result'), 'stale');
		assert.deepEqual(opened, []);
	}
	for (const source of [qq, bili]) {
		const { gw, config, job, opened } = ownerDeliveryFixture(t, source);
		if (source === qq) config.masterQqUin = '77777';
		else config.bili.masterUid = '77777';
		assert.equal(await gw.deliverCodexResult(job, 'result'), 'stale');
		assert.deepEqual(opened, []);
	}
});

test('CLI 正在等待开会话或应用模型时重新绑定，不把结果交给替代会话', async t => {
	for (const source of [qq, bili, web, '']) {
		const { gw, job, rebind, agent, inbox } = ownerDeliveryFixture(t, source);
		const open = async () => { rebind(); return agent; };
		gw.ensureSession = open;
		gw.ctx.sessionController.resolveAgent = async () => ({ agent: await open() });
		assert.equal(await gw.deliverCodexResult(job, 'result'), 'stale');
		assert.deepEqual(inbox, []);
	}
	const { gw, job, rebind, inbox } = ownerDeliveryFixture(t);
	gw.applyChatModelFor = async () => rebind();
	assert.equal(await gw.deliverCodexResult(job, 'result'), 'stale');
	assert.deepEqual(inbox, []);
});

test('CLI 暂停、断线、聊天忙时延后，同一绑定恢复后可投，发信前再暂停仍被拦下', async t => {
	for (const source of [qq, bili]) {
		const { gw, db, job, pause, opened, sent } = ownerDeliveryFixture(t, source);
		const driver = source === qq ? gw.channel : gw.bili;
		driver.connected = false;
		assert.equal(await gw.deliverCodexResult(job, 'result'), false);
		driver.connected = true;
		pause(source);
		assert.equal(await gw.deliverCodexResult(job, 'result'), false);
		db.exec('DELETE FROM kv');
		gw.replies.open(session);
		assert.equal(await gw.deliverCodexResult(job, 'result'), false);
		gw.replies.finish(session);
		assert.deepEqual(opened, []);
		assert.equal(await gw.deliverCodexResult(job, 'result'), true);
		const st = gw.replies.get(session);
		st.text = '任务完成';
		pause(source);
		assert.equal(await gw.sendReply(session, st), false);
		assert.deepEqual(sent, []);
	}
});

test('CLI 进 QQ 重试队列仍绑定原会话，换绑或重放 DSH 回调不可补发', async t => {
	const { gw, db, job, agent, inbox, rebind, sent } = ownerDeliveryFixture(t);
	assert.equal(await gw.deliverCodexResult(job, 'result'), true);
	const st = gw.replies.finish(session);
	st.text = '任务完成';
	gw.channel.send = async () => { throw Error('未连接'); };
	await gw.sendReply(session, st);
	assert.equal(gw.outbox.size(), 1);
	assert.deepEqual(JSON.parse(db.prepare('SELECT meta_json FROM outbox').get().meta_json),
		{ kind: 'cli-reply', sessionId: session, bindingId: 7 });
	rebind();
	gw.channel.send = async id => sent.push(id);
	await gw.outbox.flush({ force: true });
	assert.equal(db.prepare('SELECT status FROM outbox').get().status, 'cancelled');
	gw.onSessionEvent(agent, { type: 'user/message', data: { message: inbox[0] } });
	const stale = gw.replies.get(session);
	stale.text = '重放的任务结果';
	assert.equal(await gw.sendReply(session, stale), false);
	assert.deepEqual(sent, []);
});

test('CLI 从发起到回传沿用已知的 QQ 账号，临时掉线等待，换号后结束旧任务', async t => {
	for (const during of ['task', 'apply']) {
		const { gw, agent, job, inbox } = ownerDeliveryFixture(t);
		gw.channel.selfId = '99000';
		Object.assign(job, gw.currentTurnRoute({ agent }));
		assert.equal(job.qqOrigin.account, '99000');
		Object.assign(gw.channel, { connected: false, selfId: '' });
		assert.equal(await gw.deliverCodexResult(job, 'result'), false);
		Object.assign(gw.channel, { connected: true, selfId: '99000' });
		const switchLogin = () => { gw.channel.selfId = '99001'; };
		if (during === 'task') switchLogin();
		else gw.applyChatModelFor = async () => switchLogin();
		assert.equal(await gw.deliverCodexResult(job, 'result'), 'stale');
		assert.deepEqual(inbox, []);
	}
});

test('CLI 在 QQ 断线时沿用本轮真实入站账号，换号或关停重开后不接受旧轮次', async t => {
	const { gw, config, agent, job, inbox } = ownerDeliveryFixture(t);
	gw.channel.selfId = '99000';
	const st = gw.replies.open(session);
	st.chatBinding = chatReplyBinding(gw, session, { channelId: qq });
	Object.assign(gw.channel, { connected: false, selfId: '' });
	Object.assign(job, gw.currentTurnRoute({ agent }));
	assert.equal(job.qqOrigin.account, '99000');
	Object.assign(gw.channel, { connected: true, selfId: '99001' });
	assert.equal(gw.currentTurnRoute({ agent }), undefined);
	gw.replies.finish(session);
	gw.channel.selfId = '99000';
	config.qq.enabled = false;
	syncPrivateBindings(gw);
	config.qq.enabled = true;
	syncPrivateBindings(gw);
	assert.equal(await gw.deliverCodexResult(job, 'result'), 'stale');
	assert.deepEqual(inbox, []);
});

test('CLI 旧作业回传时也锁定 QQ 账号，离线重试只由原账号补发', async t => {
	for (const same of [true, false]) {
		const { gw, db, job, sent } = ownerDeliveryFixture(t);
		gw.channel.selfId = '99000';
		assert.equal(await gw.deliverCodexResult(job, 'result'), true);
		const st = gw.replies.finish(session);
		st.text = '任务完成';
		const send = gw.channel.send;
		gw.channel = { connected: false, selfId: '', send: async () => { throw Error('QQ 未连接'); } };
		await gw.sendReply(session, st);
		await gw.outbox.flush({ force: true });
		assert.equal(gw.outbox.size(), 1);
		gw.channel = { connected: true, selfId: same ? '99000' : '99001', send };
		await gw.outbox.flush({ force: true });
		assert.deepEqual(sent, same ? [qq] : []);
		assert.equal(db.prepare('SELECT status FROM outbox').get().status, same ? 'sent' : 'cancelled');
	}
});

test('QQ 提醒按原发生时间去重，在重试前核对原绑定代次', async t => {
	for (const stale of [false, true]) {
		const { gw, db, rebind, sent } = ownerDeliveryFixture(t);
		const message = scheduledMessage('【QQ提醒】午间休息');
		assert.ok(!gw.queueScheduledQqReminder('wrong', message));
		assert.ok(!gw.queueScheduledQqReminder(session, { ...message, source: { kind: 'user' } }));
		assert.equal(gw.queueScheduledQqReminder(session, message), 1);
		assert.equal(gw.queueScheduledQqReminder(session, message), 0);
		assert.match(gw.recentQqReminder(qq), /已入队.*午间休息/);
		assert.equal(gw.recentQqReminder('private:22222'), '');
		if (stale) rebind();
		await gw.outbox.flush({ force: true });
		const row = db.prepare('SELECT status, meta_json FROM outbox').get();
		assert.equal(JSON.parse(row.meta_json).bindingId, 7);
		assert.equal(row.status, stale ? 'cancelled' : 'sent');
		assert.deepEqual(sent, stale ? [] : [qq]);
	}
});

test('早安图跳过纯交互绘图，配置有歧义或插件重装时不能沿用旧回执', async t => {
	const { gw, config } = ownerDeliveryFixture(t);
	config.tools = { sessionAllow:'master' };
	const at = new Date(Date.now() - 100).toISOString(), prompt = '绘制早安图';
	const message = scheduledMessage(prompt, at);
	const task = { sessionId:session, status:'active', record:{ kind:'daily',prompt,id:scheduleId },
		lastDelivery:{ scheduledAt:at, deliveredAt:at, messageId:message.id } };
	gw.ctx.schedule = { getDomain:async () => ({ table:() => ({ get:() => task }) }) };
	gw.registerOwnerTool({ name:'interactive', role:'draw', capabilities:['interactive'], morningScheduleId:() => scheduleId });
	const register = name => gw.registerOwnerTool({ name, role:'draw', capabilities:['morning'], morningScheduleId:() => scheduleId });
	assert.equal(gw.morningTaskId(), undefined);
	const off = register('scheduled_draw');
	assert.equal(gw.morningTaskId(), scheduleId);
	const proof = await gw.morningReceipt(session, message);
	assert.ok(gw.verifiedMorning(session, proof, 7));
	assert.equal(gw.verifiedMorning(session, { ...proof }, 7), false);
	assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(proof)), 'drawTool'), false);
	const removeDuplicate = register('other_draw');
	assert.equal(gw.morningTaskId(), undefined);
	assert.equal(await gw.morningReceipt(session, message), undefined);
	assert.equal(gw.verifiedMorning(session, proof, 7), false);
	removeDuplicate();
	off();
	register('scheduled_draw');
	assert.equal(gw.verifiedMorning(session, proof, 7), false);
	assert.ok(gw.verifiedMorning(session, await gw.morningReceipt(session, message), 7));
});

test('早安图使用当前已注册插件的日程，热改配置、暂停、换绑、卸载立即失效', async t => {
	const { gw, rebind, config, pause, db } = ownerDeliveryFixture(t);
	config.tools = { sessionAllow: 'master' };
	const at = new Date(Date.now() - 400).toISOString();
	const prompt = '绘制早安图';
	const msg = scheduledMessage(prompt, at);
	const task = { sessionId: session, status: 'active', record: { kind:'daily', prompt, id:scheduleId },
		lastDelivery: { scheduledAt: at, deliveredAt:new Date().toISOString(), messageId:msg.id } };
	gw.ctx.schedule = { getDomain: async () => ({ table: () => ({ get: () => task }) }) };
	assert.equal(await gw.morningReceipt(session, msg), undefined);
	let id = scheduleId;
	const off = gw.registerOwnerTool({ name:'custom_draw', role:'draw', channels:['morning'], morningScheduleId: () => id });
	const proof = await gw.morningReceipt(session, msg);
	assert.ok(proof);
	assert.equal(gw.verifiedMorning(session, proof, 7), true);
	const closed = { ...proof, tasks: { get() { throw Error('scheduler closed'); } } };
	assert.equal(gw.verifiedMorning(session, closed, 7), false);
	id = 'broken';
	assert.equal(gw.verifiedMorning(session, proof, 7), false);
	id = scheduleId;
	pause(qq);
	assert.equal(gw.verifiedMorning(session, proof, 7), false);
	db.prepare("DELETE FROM kv WHERE key='chat.paused'").run();
	assert.equal(gw.verifiedMorning(session, proof, 7), true);
	gw.ctx.schedule.getDomain = async () => { rebind(); return {table: () => ({get: () => task})}; };
	const raced = await gw.morningReceipt(session, msg);
	assert.equal(gw.verifiedMorning(session, raced, 8), false);
	assert.equal(gw.verifiedMorning(session, proof, 7), false);
	off();
	assert.equal(gw.morningTaskId(), undefined);
});

test('原生早安图经同一 QQ 通道发送，发前拒绝和发后结果未知分开处理', async t => {
	const { gw, agent, pause } = ownerDeliveryFixture(t);
	const args = { owner:'12345', sessionId: session, caption: '早上好', bytes: Buffer.from([1,2,3]) };
	const exec = { agent };
	const sent = [];
	gw.channel.send = async (id, segs) => { sent.push({ id, segs }); return '7812'; };
	gw.isDrawTurnAuthorized = (tool, action) => tool === exec && action === 'send_morning';
	const unsent = e => e.unsent === true;
	for (const arg of [{owner:'23456'}, {sessionId:'wrong'}, {bytes:Buffer.alloc(0)}, {bytes:Buffer.alloc(10485761)}]) {
		await assert.rejects(gw.sendMorningImage(exec, { ...args, ...arg }), unsent);
	}
	await assert.rejects(gw.sendMorningImage({agent}, args), unsent);
	assert.equal(await gw.sendMorningImage(exec, args), '7812');
	assert.deepEqual(sent, [{id:qq, segs:[{type:'text',data:{text:args.caption}}, {type:'image',data:{file:'base64://AQID'}}]}]);
	gw.channel.send = async () => { throw Object.assign(new Error('sensitive error'), {unsent:true}); };
	await assert.rejects(gw.sendMorningImage(exec, args), error => !error.unsent && !/sensitive/.test(error.message));
	pause(qq);
	await assert.rejects(gw.sendMorningImage(exec, args), unsent);
});

test('跨步的隐藏标签不触发收藏和收尾，沉默只影响自己的那一步', () => {
	const reply = mergeReplySteps({
		priorReplies: [
			{ text: '第一段<think>[收藏表情:隐藏]【收尾】' },
			{ text: '还有隐藏内容</think>\n第二段' },
			{ text: '[沉默]不应显示的解释', images: [{ id: 'attachment' }] }
		],
		text: '[收藏表情:可见]\n第三段'
	});
	assert.equal(reply.text, '第一段\n第二段\n\n第三段');
	assert.deepEqual(reply.images, [{ id: 'attachment' }]);
	assert.deepEqual(reply.collected.map(item => item.name), ['可见']);
	assert.equal(reply.filtered, true);
	assert.equal(reply.closing, false);
	assert.equal(reply.silent, true);
	assert.equal(mergeReplySteps({ text: '好的【收尾】' }).closing, true);
	assert.equal(mergeReplySteps({ text: '<think>未闭合[收藏表情:不要]' }).collected.length, 0);
});

test('回复前缀按当前角色和当前渠道的别名清理，保留其他说话人的名字', () => {
	const { gw } = fixture({
		soul: { personaName: () => '阿岚' },
		getConfig: () => ({ qq: { callNames: ['小岚'] }, behavior: { outFilter: { enabled: false } } })
	});
	const text = '阿岚：你好\n小岚：到啦\n小鱼：我也在';
	assert.equal(gw.cleanOut(text, { channel_id: 'private:1' }), '你好\n到啦\n小鱼：我也在');
	assert.equal(gw.cleanOut(text, { channel_id: 'bili:1' }), '你好\n小岚：到啦\n小鱼：我也在');
});

test('B 站发送在排队中或图片上传后被取消，均不会开始下一次私信请求', async () => {
	const sends = [];
	const abort = new AbortController();
	const pending = Promise.withResolvers();
	const bili = Object.assign(Object.create(BiliChannel.prototype), {
		sendChain: pending.promise, lastSendAt: 0,
		client: {
			sendText: () => sends.push('text'),
			uploadImage() { abort.abort(); return { width: 1, height: 1 }; },
			sendImageMsg: () => sends.push('image')
		}
	});
	const queued = new AbortController();
	const text = bili.send('1', 'test', queued.signal);
	queued.abort();
	pending.resolve();
	await assert.rejects(text, { name: 'AbortError' });
	await assert.rejects(bili.sendImage('1', { bytes: Buffer.of(1) }, abort.signal), { name: 'AbortError' });
	assert.deepEqual(sends, []);
});

test('抖音私信保留已确认段落，取消后不再发第二段或补发文字表情', async () => {
	for (const emoji of [true, false]) {
		const abort = new AbortController();
		const sent = [];
		const douyin = Object.assign(Object.create(DouyinChannel.prototype), {
			sendChain: Promise.resolve(), typingDelay: () => 0,
			host: { running: true, exclusive: (_, run) => run() },
			log() {},
			driver: {
				sendEmoji() { sent.push('emoji'); abort.abort(); return { ok: false }; },
				sendText(_name, text) { sent.push(text); abort.abort(); return { ok: true, verified: true }; }
			}
		});
		const start = emoji ? { type: 'emoji', name: 'hi' } : { type: 'text', text: 'first' };
		const res = await douyin.send('test', [start, { type: 'text', text: 'next' }], '0:1:10001:10002', abort.signal);
		assert.equal(res.ok, false);
		assert.equal(res.delivered, !emoji);
		assert.deepEqual(sent, [emoji ? 'emoji' : 'first']);
		assert.equal(res.parts.length, 1);
	}
});

test('私信语音合成期间主会话换绑，不再将音频发往 QQ', async () => {
	const pending = Promise.withResolvers();
	const sent = [];
	const { gw, delivery } = fixture({
		voice: { getConfig: () => ({ speak: 'sometimes' }), synthesize: () => pending.promise },
		voiceRelayTarget: () => 'private:1', channel: { send: () => sent.push('record') }
	});
	const send = delivery.beginSend('bili:1', session);
	const relayed = gw.relayDmVoice({ channel_id: 'bili:1' }, '[语音] 测试语音', { signal: send.signal });
	gw.unbindSession(session);
	pending.resolve(Buffer.of(1));
	assert.equal(await relayed, '');
	assert.deepEqual(sent, []);
});

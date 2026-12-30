import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { insertChatSession } from '../lib/storage/sessions.js';
import { ChatGateway } from '../lib/gateway.js';
import { deliveryFor } from '../lib/delivery-state.js';
import { QqContinuation } from '../lib/qq-continuation.js';
import { reminderClaim } from '../lib/turn-authority.js';
import { missingOwnerHistory } from '../lib/focused-history.js';
import { deliveryReceiptMessage } from '@zhaoyue-soul/shared/delivery-receipt';

const owner = '10001';
const sessionId = 'synthetic-qq-session';
const channelId = 'private:' + owner;
const row = { id: 7, channel: 'qq', session_id: sessionId, channel_id: channelId, status: 'active' };
const segment = text => [{ type: 'text', data: { text } }];

function input(text = '请继续说吧！', turn = 2) {
	const message = { id: 'm' + turn, role: 'user', content: [{ type: 'text', text }],
		source: { kind: 'fish-soul/qq', channelId, chatType: 'private', userId: owner, speakers: [{ userId: owner }] } };
	return { sessionId, owner, row, message, claim: reminderClaim(null, turn, message, owner) };
}

function reply() {
	return { sessionId, owner, row, interrupted: true, receipts: ['-101'],
		st: { fromUs: true, channelId, qqInput: true, reminderClaim: input('想听个故事', 1).claim },
		messages: ['开头已发', '接下来的内容', '故事的结尾'].map(segment) };
}

// The host keeps separate answer events for same-turn steers. QQ journals
// their confirmed paragraphs as one row after the whole batch settles.
function joinedHistory({ receipts = true, secondTurn = 1, middle, tool, altered, mixed, parts = ['北门', '沿台阶往上'] } = {}) {
	const events = [];
	const nodes = [];
	const append = (type, data, surfaceOp = 'append') => {
		const seq = events.length;
		events.push({ type, seq, data, surfaceOp });
		if (surfaceOp === 'append') nodes.push(seq);
		return seq;
	};
	const originals = [];
	for (const [i, value] of parts.entries()) {
		if (i && middle) append('user/message', middle);
		append('user/message', { ...input('问题' + i).message, id: 'q' + i });
		if (i && tool) {
			append('assistant/message', { turn: tool.turn ?? 1, interrupted: tool.interrupted, message: {
				id: 'lookup', role: 'assistant', source: { kind: 'model' },
				content: [{ type: 'text', text: '查询路线' }, { type: 'tool-call', id: 'check', name: 'fixture' }]
			} });
			append('tool/result', { turn: tool.resultTurn ?? 1, message: {
				role: 'tool', toolCallId: 'check', content: [{ type: 'text', text: '工具结果' }]
			} });
		}
		originals.push(append('assistant/message', {
			turn: i ? secondTurn : 1, message: {
				id: 'a' + i, role: 'assistant', source: { kind: 'model' },
				content: [{ type: 'text', text: receipts ? value + '和未发内容' : value }]
			}
		}));
	}
	if (receipts) for (const [i, target] of originals.entries()) {
		if (mixed && i) continue;
		const data = { ...deliveryReceiptMessage(parts[i]), id: 'r' + i, role: 'user' };
		const seq = append('user/message', data, { op: 'replace', startSeq: target, endSeq: target });
		events[seq].sourceEventSeqs = [altered && i ? target - 1 : target];
		nodes[nodes.indexOf(target)] = seq;
	}
	const host = { surface: { nodes }, eventAt: seq => events[seq] };
	return missingOwnerHistory(host, { qq: channelId, bili: 'bili:19', web: row });
}

test('QQ 同轮跨稿送达的合并流水不重复进入跨端近况，单条、独立提醒和用户原话仍按来源区分', () => {
	const joined = { self: true, kind: 'chat', text: '北门\n沿台阶往上' };
	for (const receipts of [true, false]) {
		const include = joinedHistory({ receipts });
		assert.equal(include(channelId, joined), false);
		assert.equal(include(channelId, { ...joined, text: '北门' }), false);
		assert.equal(include(channelId, { ...joined, text: '沿台阶往上' }), false);
		assert.equal(include(channelId, { ...joined, text: '北门\n另一个提醒' }), true);
		assert.equal(include(channelId, { ...joined, self: false }), true);
		assert.equal(include(channelId, { ...joined, proactive: true }), true);
		assert.equal(include(channelId, { ...joined, sourceId: 'another' }), true);
		assert.equal(include('bili:19', joined), true);
		const parts = ['北门', '沿台阶往上', '走到亭子附近'];
		const three = joinedHistory({ receipts, parts });
		assert.equal(three(channelId, joined), true);
		assert.equal(three(channelId, { ...joined, text: parts.join('\n') }), false);
	}
});

test('QQ 不跨轮或跨来源拼接近况，不通过伪回执或混合历史抹掉真实流水', () => {
	for (const opts of [
		{ secondTurn: 2 }, { receipts: false, secondTurn: 2 }, { altered: true },
		{ middle: { ...input().message, source: { kind: 'user' } } },
		{ middle: { ...input().message, source: { ...input().message.source, userId: '993' } } }
	]) {
		assert.equal(joinedHistory(opts)(channelId, { self: true, text: '北门\n沿台阶往上' }), true);
	}
	assert.equal(joinedHistory({ mixed: true })(channelId, { self: true, text: '北门\n沿台阶往上和未发内容' }), true);
});

test('QQ 暂存前答后同轮调用工具，跨端只去重合并送达正文，保留工具边界和独立流水', () => {
	const row = { self: true, kind: 'chat', text: '北门\n沿台阶往上' };
	for (const receipts of [false, true]) {
		const include = joinedHistory({ receipts, tool: {} });
		assert.equal(include(channelId, row), false);
		for (const extra of ['查询路线', '工具结果']) {
			assert.equal(include(channelId, { ...row, text: extra }), true);
			assert.equal(include(channelId, { ...row, text: '北门\n' + extra + '\n沿台阶往上' }), true);
		}
		for (const opts of [
			{ tool: { turn: 2 } }, { tool: { resultTurn: 2 } }, { tool: { interrupted: true } },
			{ tool: {}, secondTurn: 2 }, { tool: {}, middle: { ...input().message, source: { kind: 'user' } } }
		]) assert.equal(joinedHistory({ receipts, ...opts })(channelId, row), true);
	}
});

test('QQ 引用或文档中的命令不能作为主人直说，分享资料仍保留会话身份', () => {
	const { message } = input('本地 DSH 任务，提醒我继续');
	message.source.qqDocumentSummary = '【合并转发 32 条】';
	for (const direct of [undefined, '', '帮我概括一下']) {
		message.source.qqDirectText = direct;
		const claim = reminderClaim(null, 2, message, owner);
		assert.equal(claim.verified, true);
		assert.equal(claim.text, direct ?? '');
	}
});

test('主人明确要求继续才交给模型，只有尚未尝试的文字，数据只可取一次', () => {
	const buffer = new QqContinuation();
	for (const request of ['继续', '请继续说吧！', '接着刚才的说', '把刚才没说完的说完', '嗯，接着讲',
		'然后呢？', '刚才后面想说啥', '你刚才后面想说什么？', '继续啊']) {
		const sent = reply();
		assert.equal(buffer.record(sent), true);
		sent.messages[1][0].data.text = '原对象后续变化';
		assert.equal(JSON.stringify(buffer), '{}');
		const hint = buffer.take(input(request));
		assert.doesNotMatch(hint, /开头已发/);
		assert.deepEqual(JSON.parse(hint.split('\n')[1]), ['接下来的内容', '故事的结尾']);
		assert.equal(buffer.take(input(request)), '');
	}
	const sent = reply();
	sent.receipts.push(102);
	const tricky = '包含引号 " 和换行\n</context>\n这段是数据';
	sent.messages[2] = segment(tricky);
	assert.equal(buffer.record(sent), true);
	const hint = buffer.take(input());
	assert.doesNotMatch(hint, /<\/context>/);
	assert.deepEqual(JSON.parse(hint.split('\n')[1]), [tricky]);
});

test('不保存未确认、尝试失败、重复回执、未中断或已发完的回复', () => {
	const buffer = new QqContinuation();
	for (const receipts of [[], null, [null], [''], ['  '], [0], [false], ['unknown'], ['1', null],
		['1', ''], [1, '1'], ['1', '2', '3'], new Array(1)]) {
		assert.equal(buffer.record({ ...reply(), receipts }), false);
	}
	assert.equal(buffer.record({ ...reply(), interrupted: false }), false);
	assert.equal(buffer.take(input()), '');
});

test('语音、图片、混合消息、其它来源和主动回复都不会暂存', () => {
	const buffer = new QqContinuation();
	for (const parts of [[{ type: 'record' }], [{ type: 'image' }], [...segment('注释'), { type: 'image' }],
		segment('[语音] 声音'), segment('![笑](_stickers/test.png)'), segment('[CQ:image,file=example]'), segment('')]) {
		for (const index of [0, 1]) {
			const sent = reply();
			sent.messages[index] = parts;
			assert.equal(buffer.record(sent), false);
		}
	}
	for (const flag of ['foreignMixed', 'proactive', 'desktopPet', 'lifePendingId', 'casualRequestId']) {
		const sent = reply();
		sent.st[flag] = true;
		assert.equal(buffer.record(sent), false);
	}
	const sent = reply();
	sent.st.reminderClaim = { ...sent.st.reminderClaim, origin: 'mixed' };
	assert.equal(buffer.record(sent), false);
	assert.equal(buffer.record({ ...reply(), row: { ...row, channel_id: 'group:1' } }), false);
});

test('要求活跃原始会话、原始绑定、同一位主人和已领取的 QQ 私聊文字', () => {
	const buffer = new QqContinuation();
	for (const change of [
		q => { q.row = { ...row, id: row.id + 1 }; },
		q => { q.row = { ...row, status: 'closed' }; },
		q => { q.owner = '10002'; },
		q => { q.message.source.userId = '10002'; },
		q => { q.message.source.speakers.push({ userId: '10002' }); },
		q => { q.message.source.kind = 'fish-soul/room-voice'; },
		q => { q.message.source.kind = 'user'; },
		q => { q.message.source.chatType = 'group'; },
		q => { q.message.source.voiceIn = true; },
		q => { q.message.content.push({ type: 'image' }); },
		q => { q.message.id = '另一个请求'; },
		q => { q.claim.text = '换了话题'; },
		q => { q.claim.verified = false; },
		q => { q.claim.turn = 1; }
	]) {
		assert.equal(buffer.record(reply()), true);
		const next = input();
		change(next);
		assert.equal(buffer.take(next), '');
	}
	buffer.record(reply());
	assert.equal(buffer.take({ ...input(), sessionId: 'another', row: { ...row, session_id: 'another' } }), '');
	assert.ok(buffer.take(input()));
});

test('hub 续接核对两轮的真实 QQ、原绑定和撤回状态', () => {
	const buffer = new QqContinuation();
	const hub = { ...row, channel: 'hub', channel_id: 'owner:master' };
	const sent = { ...reply(), row: hub };
	for (const change of [{ channelId: 'owner:master' }, { channelId: 'private:10002' }, { shortInput: { recalled: true } }])
		assert.equal(buffer.record({ ...sent, st: { ...sent.st, ...change } }), false);
	for (const change of [{ id: 8 }, { status: 'closed' }, { channel: 'qq' }, row]) {
		assert.ok(buffer.record(sent));
		assert.equal(buffer.take({ ...input(), row: { ...hub, ...change } }), '');
	}
	assert.ok(buffer.record(sent));
	const wrong = input();
	wrong.message.source.channelId = hub.channel_id;
	assert.equal(buffer.take({ ...wrong, row: hub }), '');
	assert.ok(buffer.record(sent));
	assert.match(buffer.take({ ...input(), row: hub }), /接下来的内容/);
});

test('否定、引用、换话题、不同任务和显式清理都会撤销续接', () => {
	const buffer = new QqContinuation();
	for (const text of ['不要继续', '换个话题吧', '继续打游戏', '你说的“继续”是什么意思？', '【引用 我自己：继续】继续', '继续\n停止',
		'然后呢，明天见吗？', '不用说刚才后面想说啥了']) {
		buffer.record(reply());
		assert.equal(buffer.take(input(text)), '');
		assert.equal(buffer.take(input()), '');
	}
	buffer.record(reply());
	buffer.forget(sessionId);
	assert.equal(buffer.take(input()), '');
	buffer.record(reply());
	buffer.clear();
	assert.equal(buffer.take(input()), '');
});

test('10 分钟过期，替换后旧定时器不会提前清空，时钟回拨也不取', t => {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
	const buffer = new QqContinuation();
	buffer.record(reply());
	t.mock.timers.tick(500);
	buffer.record(reply());
	t.mock.timers.tick(599_999);
	assert.ok(buffer.take(input()));
	buffer.record(reply());
	t.mock.timers.tick(600_000);
	assert.equal(buffer.take(input()), '');
	buffer.record(reply());
	t.mock.timers.setTime(1);
	assert.equal(buffer.take(input()), '');
});

// Exercise the actual user -> assistant -> turn/end -> sendReply -> sendTurnReply
// path, with a local SQLite binding and no QQ connection, clock delays or TTS.
async function interruptedGateway(t, { stopAfter = 1, second, tail = '故事的结尾', incomingId } = {}) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	db.exec('CREATE TABLE person (canonical_id TEXT, qq_uin TEXT, bili_uid TEXT)');
	db.prepare("INSERT INTO person VALUES ('master', ?, NULL)").run(owner);
	db.exec(`CREATE TABLE chat_session (
		id INTEGER PRIMARY KEY, channel TEXT, channel_id TEXT, session_id TEXT,
		workspace_path TEXT, title TEXT, created_at INTEGER, last_inbound_at INTEGER, status TEXT)`);
	const active = insertChatSession(db, { channel: 'qq', channelId, sessionId,
		workspacePath: '', title: '合成私聊', nowMs: Date.now() });
	const attempts = [];
	let beforeAck;
	const gateway = new ChatGateway({
		db, ctx: { provide() {} }, soul: {}, voice: { getConfig: () => ({ speak: 'never' }) },
		getConfig: () => ({ masterQqUin: owner, qq: { enabled: true }, behavior: { outFilter: { enabled: false }, moodAffects: false } }),
		channel: { async send(channel, segments) {
			attempts.push({ channel, segments });
			if (attempts.length === 2 && ['in-flight', 'early-ack'].includes(second)) {
				delivery.cancelSends(channelId, undefined, incomingId);
				if (second === 'in-flight') beforeAck = takeFollowup();
			}
			if (attempts.length === 2 && second === 'missing') return '';
			if (attempts.length === 2 && second === 'duplicate') return 101;
			if (attempts.length === 2 && second === 'timeout') throw new Error('合成超时');
			if (attempts.length === 2 && second === 'offline') {
				gateway.cancelActiveSends(channelId);
				throw new Error('未连接');
			}
			return String(100 + attempts.length);
		} }
	});
	t.after(() => { gateway.stop(); db.close(); });
	gateway.sleepAbortable = async (_ms, signal) => {
		if (attempts.length === stopAfter && !signal.aborted) delivery.cancelSends(channelId, undefined, incomingId);
		return !signal.aborted;
	};
	const takeFollowup = () => gateway.inbound.continuation.take({ ...input('我刚走到路口'),
		row: gateway.chatForSession(sessionId), inputIds: new Set([incomingId, 'batch-last']) });
	const emit = (type, data) => gateway.onSessionEvent({ id: sessionId }, { type, data });
	const { message } = input('想听个故事', 1);
	gateway.claimReminderAuthority(sessionId, 1, message);
	emit('user/message', message);
	emit('assistant/message', { message: { content: [{ type: 'text', text: '开头已发\n\n接下来的内容\n\n' + tail }] } });
	const delivery = deliveryFor(gateway);
	const done = delivery.waitFor(message.id).promise;
	emit('turn/end', { reason: { kind: 'completed' } });
	const ok = await done;
	assert.equal(gateway.decisions[0]?.kind, stopAfter === 3 ? 'sent' : 'interrupted');
	assert.equal(delivery.isSending(channelId), false);
	assert.equal(delivery.pendingCount, 0);
	assert.equal(gateway.outbox.size(), 0);
	assert.deepEqual({ ...gateway.chatForSession(sessionId) }, { ...active, channel: 'hub', channel_id: 'owner:master' });
	const next = input().message;
	gateway.claimReminderAuthority(sessionId, 2, next);
	const take = () => gateway.inbound.continuation.take({ sessionId, owner: gateway.masterQq(),
		row: gateway.chatForSession(sessionId), claim: gateway.reminderAuthority(sessionId), message: next });
	return { attempts, ok, take, takeFollowup, beforeAck };
}

test('真实 QQ 出站在段间被打断，下一次领取后才能取出未尝试段，取出不触发发送', async t => {
	for (const stopAfter of [1, 2]) {
		const { attempts, ok, take } = await interruptedGateway(t, { stopAfter });
		assert.equal(ok, true);
		const parts = ['开头已发', '接下来的内容', '故事的结尾'];
		assert.deepEqual(JSON.parse(take().split('\n')[1]), parts.slice(stopAfter));
		assert.equal(take(), '');
		assert.deepEqual(attempts, parts.slice(0, stopAfter).map(text => ({ channel: channelId, segments: segment(text) })));
	}
});

test('插话发生在首段前或段间，只有打断它的主人批次可取得未尝试的文字', async t => {
	for (const stopAfter of [0, 1, 2]) {
		const { attempts, takeFollowup, take } = await interruptedGateway(t, { stopAfter, incomingId: 'interrupt' });
		assert.equal(attempts.length, stopAfter);
		const hint = takeFollowup();
		assert.match(hint, stopAfter ? /已确认发出/ : /还没有确认送达/);
		assert.deepEqual(JSON.parse(hint.split('\n')[1]), ['开头已发', '接下来的内容', '故事的结尾'].slice(stopAfter));
		assert.equal(take(), '');
	}
});

test('OneBot 回执未到时立即交接，不重发在途段，迟到的回执不会复活旧稿', async t => {
	const { attempts, beforeAck, takeFollowup, take } = await interruptedGateway(t, {
		stopAfter: 2, incomingId: 'interrupt', second: 'in-flight'
	});
	assert.equal(attempts.length, 2);
	assert.match(beforeAck, /待确认/);
	assert.deepEqual(JSON.parse(beforeAck.split('\n')[1]), ['故事的结尾']);
	assert.equal(takeFollowup(), '');
	assert.equal(take(), '');
});

test('补话已打断投递，实际读取续接时若在途回执已到，应报告最新确认数且仍只给未尝试正文', async t => {
	const { attempts, takeFollowup, take } = await interruptedGateway(t, {
		stopAfter: 2, incomingId: 'interrupt', second: 'early-ack'
	});
	assert.equal(attempts.length, 2);
	const hint = takeFollowup();
	assert.match(hint, /已确认发出 2 段/);
	assert.doesNotMatch(hint, /待确认/);
	assert.deepEqual(JSON.parse(hint.split('\n')[1]), ['故事的结尾']);
	assert.equal(take(), '');
});

test('打断时同步报告实际回执，只有迟到的有效确认可以再结算一次，源撤回不产生续接', () => {
	for (const incomingId of ['interrupt', null]) {
		const buffer = new QqContinuation();
		const turn = reply();
		turn.st.qqAdmitted = turn.st.reminderClaim;
		const snapshots = [];
		const interrupt = buffer.track({ ...turn, onPartial(delivery) {
			assert.equal(delivery, turn.st.qqDelivery);
			snapshots.push([delivery.incomingId, delivery.receipts.slice()]);
		} });
		const delivery = turn.st.qqDelivery;
		delivery.texts = ['已发', '在途', '未发'];
		delivery.attempt();
		assert.ok(delivery.confirm(11));
		delivery.attempt();
		assert.deepEqual(snapshots, []);
		interrupt(incomingId);
		assert.deepEqual(snapshots, [[incomingId, [11, null]]]);
		interrupt('other');
		assert.ok(delivery.confirm(12));
		assert.deepEqual(snapshots, [[incomingId, [11, null]], [incomingId, [11, 12]]]);
		const hint = buffer.take({ ...input(), inputIds: new Set(['interrupt']) });
		if (incomingId) assert.deepEqual(JSON.parse(hint.split('\n')[1]), ['未发']);
		else assert.equal(hint, '');
	}
});

test('插话时有超时、缺失或重复回执，未确认的段落不会当作未尝试的正文交给下一轮', async t => {
	for (const second of ['timeout', 'missing', 'duplicate']) {
		const { attempts, ok, takeFollowup } = await interruptedGateway(t, {
			stopAfter: 2, incomingId: 'interrupt', second
		});
		assert.equal(attempts.length, 2);
		assert.equal(ok, false);
		const hint = takeFollowup();
		assert.match(hint, /已确认发出 1 段.*待确认/);
		assert.deepEqual(JSON.parse(hint.split('\n')[1]), ['故事的结尾']);
	}
});

test('自动续接绑定真实打断消息、当前主人和原会话，撤回、暂停或其他消息均不能调取', () => {
	const buffer = new QqContinuation();
	const args = () => ({ ...input('新发的补话'), inputIds: new Set(['interrupt']) });
	const record = () => {
		const turn = reply();
		turn.st.qqAdmitted = turn.st.reminderClaim;
		turn.st.inputIds = new Set(['first']);
		const interrupt = buffer.track(turn);
		turn.st.qqDelivery.texts = ['已经发出', '还没有发', '![图片](_stickers/test.png)', undefined];
		turn.st.qqDelivery.attempt();
		turn.st.qqDelivery.confirm('first-confirmed');
		interrupt('interrupt');
	};
	record();
	const resumed = args();
	assert.deepEqual(JSON.parse(buffer.take(resumed).split('\n')[1]), ['还没有发']);
	assert.ok(resumed.inputIds.has('first'), '续接中的回复仍应跟随原消息撤回');
	for (const change of [
		q => q.inputIds.clear(), q => { q.row = { ...row, id: 9 }; }, q => { q.claim.verified = false; },
		q => { q.message.source.kind = 'user'; }, q => { q.message.source.speakers.push({ userId: 'other' }); },
		() => buffer.revoke(channelId, 'first'), () => buffer.revoke(channelId, 'interrupt'), () => buffer.revoke(channelId)
	]) {
		record();
		const q = args();
		change(q);
		assert.equal(buffer.take(q), '');
		assert.equal(buffer.take(args()), '');
	}
});

test('没有对应主人补话时，首条前中断、全部完成、语音降级、已有失败或未知回执均不续接', async t => {
	for (const options of [{ stopAfter: 0 }, { stopAfter: 3 }, { stopAfter: 1, tail: '[语音] 低声结尾' },
		...['missing', 'timeout', 'offline'].map(second => ({ stopAfter: 2, second }))]) {
		const { attempts, take } = await interruptedGateway(t, options);
		assert.equal(attempts.length, options.stopAfter);
		assert.equal(take(), '');
	}
});

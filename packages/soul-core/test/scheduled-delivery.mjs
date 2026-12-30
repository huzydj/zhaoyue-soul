import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDshPackage } from '../../shared/hostdeps.mjs';
import { openDatabase } from '../lib/db.js';
import { insertChatSession } from '../lib/storage/sessions.js';
import { setKv } from '../lib/storage/kv.js';
import { ChatGateway } from '../lib/gateway.js';
import { compactOwnerTools } from '../lib/tools-prompt.js';
import { createQqReminder, dailyMorningRecord, movedOwnerSchedule } from '../lib/reminder-targets.js';
import { morningCandidate } from '../lib/scheduled-delivery.js';
import { civilDate, shiftDate, wallTimeMs } from '../lib/civil-time.js';

const { Context } = await importDshPackage('cordis');
const { ScheduleService, scheduleDomain } = await importDshPackage('dsh-schedule');
const { apply } = await importDshPackage('dsh-tool-schedule');
const first = 'private:12345', second = 'private:67890';
const wake = { title: '起床', prompt: '【QQ提醒】该起床了', target: 'this_session' };
function rule(at, recurrence = 'FREQ=DAILY;COUNT=1') {
	const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace('.000', '');
	return 'DTSTART:' + stamp + '\nRRULE:' + recurrence;
}
const once = (seconds = 60) => ({ ...wake, rrule: rule(Date.now() + seconds * 1000) });
const every = minutes => rule(Date.now() + minutes * 60_000, 'FREQ=MINUTELY;INTERVAL=' + minutes);
const target = sessionId => ({ kind: 'session', sessionId });

// Real DSH tools, schema, runtime, framing and receipts. No host, network,
// credentials or live transports. Advancing the test clock drives the queue.
async function fixture(t, initial = []) {
	const dir = mkdtempSync(join(tmpdir(), 'qq-schedule-'));
	const home = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const db = openDatabase();
	let now = Date.parse('2026-06-15T02:00:00Z'), gateway, turn = 0;
	t.mock.method(Date, 'now', () => now);
	const tasks = new Map(), inbox = [], sent = [], log = [];
	const sessions = new Map(['one', 'two', 'three', 'middle', 'unmerged', 'previous-role', 'other-channel', 'through-other']
		.map(id => [id, { id, header: { cwd: dir }, events: [] }]));
	const host = new Context();
	tasks.put = (id, task) => tasks.set(id, scheduleDomain.tables.tasks.valueSchema.parse(task));
	host.provide('storageDomain', { open: async () => ({ table: () => tasks, close() {} }) });
	for (const task of initial) tasks.put(task.record.id, task);
	host.provide('sessionPersistence', { stat: async id => sessions.get(id) });
	host.provide('agents', { get() {}, withoutInitiator: run => run() });
	host.provide('sessions', { flush: async () => true });
	host.provide('sessionController', {
		resolveAgent: async id => ({ agent: { session: sessions.get(id), inbox: { nextTurn: [], nextStep: [] }, whenIdle: async () => {}, followup(message) {
			inbox.push({ id, message });
			gateway.queueScheduledQqReminder(id, message);
		} } })
	});
	const schedule = new ScheduleService(host, {});
	await schedule.getDomain();
	t.after(async () => {
		await schedule.runtime.dispose();
		gateway?.stop();
		db.close();
		if (home === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = home;
		rmSync(dir, { recursive: true, force: true });
	});
	const tools = new Map();
	apply({ schedule, tools: { register: tool => tools.set(tool.name, tool) }, inject(_, mount) { mount(this); } });
	const config = { masterQqUin: '12345', qq: { enabled: true }, tools: { sessionAllow: 'master' } };
	const channel = { connected: true, async send(id, segs) {
		sent.push([id, segs[0].data.text]);
		return 'synthetic-message';
	} };
	function start() {
		gateway?.stop();
		gateway = new ChatGateway({ db, ctx: { schedule, sessions }, channel, soul: {},
			log: (level, text) => { if (level === 'warn') log.push(text); }, getConfig: () => config });
		return gateway;
	}
	async function advance(seconds) {
		now += seconds * 1000;
		await schedule.serialize(() => schedule.runtime.drive());
	}
	async function execute(name, args, beforeReturn) {
		const id = gateway.ownerAnchorSession().session_id;
		const exec = { name, arguments: args, agent: { id, options: {}, session: sessions.get(id) }, signal: new AbortController().signal };
		return gateway.executeReminder(exec, async () => {
			const value = await tools.get(name).execute(exec.arguments, exec);
			await beforeReturn?.();
			return { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] };
		});
	}
	async function qq(name, args, beforeReturn) {
		const userId = config.masterQqUin;
		gateway.claimReminderAuthority(gateway.ownerAnchorSession().session_id, ++turn, {
			id: 'input-' + turn, role: 'user', content: [{ type: 'text', text: '请设好叫醒提醒' }],
			source: { kind: 'fish-soul/qq', chatType: 'private', channelId: 'private:' + userId, userId, speakers: [{ userId }] }
		});
		const result = await execute(name, args, beforeReturn);
		assert.ok(result.value?.id && !result.value.code && !result.isError, JSON.stringify(result));
		return result.value;
	}
	function native(sessionId, { title, prompt, rrule }) {
		return schedule.create({ title, prompt, timing: { kind: 'rrule', rrule }, target: target(sessionId) }, sessionId);
	}
	return { dir, db, config, start, tools, schedule, native, tasks, inbox, sent, channel, log, advance, execute, qq };
}

test('Web 主人独立创建和编辑本地 DSH 日程，不能靠编辑正文改变投递方式', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const remote = await f.qq('schedule_create', once());
	const localClaim = turn => {
		const claim = gw.claimReminderAuthority('one', turn, {
			role: 'user', id: 'web-' + turn, source: { kind: 'user' },
			content: [{ type: 'text', text: '请在本地日程提醒我起床' }]
		});
		claim.localOwner = () => true; // bridge and Web verification covered by owner-tools
	};
	f.config.qq.enabled = false;
	localClaim(2);
	const local = (await f.execute('schedule_create', { ...once(), prompt: '起床' })).value;
	assert.ok(local?.id);
	assert.equal((await f.execute('schedule_edit', { action: 'update', id: local.id, prompt: '喝水' })).value.prompt, '喝水');
	assert.equal((await f.execute('schedule_create', { ...once(), prompt: '  ' + wake.prompt })).isError, true);
	const interrupted = f.execute('schedule_edit', { action: 'update', id: local.id, prompt: '已经撤回' });
	localClaim(3);
	assert.equal((await interrupted).isError, true);
	assert.equal(f.tasks.get(local.id).record.prompt, '喝水');
	f.config.qq.enabled = true;
	localClaim(4);
	assert.equal((await f.execute('schedule_edit', { action: 'update', id: remote.id, prompt: '本地正文' })).isError, true);
	assert.equal((await f.execute('schedule_edit', { action: 'update', id: local.id, prompt: wake.prompt })).isError, true);
	assert.equal((await f.execute('schedule_edit', { action: 'update', id: local.id, prompt: '  ' + wake.prompt })).isError, true);
	await f.advance(60);
	await gw.outbox.flush({ force: true });
	assert.ok(f.inbox.some(({ id, message }) => id === 'one' && message.content[0].text.includes('喝水')));
	assert.deepEqual(f.sent, [[first, '该起床了']]);
});

test('旧 QQ 提醒即使没有地址凭据，也不能通过修改正文变成本地日程', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const unbound = await f.native('one', once());
	gw.claimReminderAuthority('one', 1, {
		role: 'user', id: 'input', content: [{ type: 'text', text: '改成本地提醒' }],
		source: { kind: 'fish-soul/qq', chatType: 'private', channelId: first, userId: '12345', speakers: [{ userId: '12345' }] }
	});
	assert.equal((await f.execute('schedule_edit', { action: 'update', id: unbound.id, prompt: '本地' })).isError, true);
	assert.equal(f.tasks.get(unbound.id).record.prompt, wake.prompt);
});

test('单次 QQ 叫醒跨主会话与重启，离线入队、再切换、重连仅送达一次', async t => {
	const f = await fixture(t);
	let gw = f.start();
	await gw.bindOwnerSession('one');
	const task = await f.qq('schedule_create', once());
	assert.equal(task.prompt, wake.prompt);
	assert.equal((await gw.bindOwnerSession('two')).migratedSchedules, 1);
	gw = f.start();
	f.channel.connected = false;
	await f.advance(60);
	assert.equal(f.tasks.get(task.id).status, 'ended');
	assert.equal(f.inbox[0].id, 'two');
	assert.equal(gw.queueScheduledQqReminder('two', f.inbox[0].message), 0);
	await gw.outbox.flush({ force: true });
	assert.equal(gw.outbox.size(), 1);
	assert.deepEqual(f.sent, []);
	await gw.bindOwnerSession('three');
	f.channel.connected = true;
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
	assert.match(gw.recentQqReminder(first), /已确认发送/);
});

test('DSH 写入排队期间已到期的叫醒也只送一次', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const created = f.qq('schedule_create', once(), async () => {
		await f.advance(0); // The v3 service checks target existence before entering the write queue.
		assert.equal(f.inbox.length, 1);
		assert.equal(gw.outbox.size(), 0);
	});
	await f.advance(60);
	await created;
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
});

test('桌宠已获准后的写入边界沿用原生 DSH 计划，不能用相同正文给其他计划指定 QQ', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	// Start after the desktop tool policy, at the same writer used by voice.
	const exec = { agent: { id: 'one' }, arguments: once() };
	const result = await createQqReminder(gw, exec, first, async () => ({
		value: await f.native(exec.agent.id, exec.arguments)
	}));
	const unbound = await f.native('one', once());
	assert.equal((await gw.bindOwnerSession('two')).migratedSchedules, 2);
	const { target: original, involvedSessionIds, status, createdAt, updatedAt, ...record } = result.value;
	assert.deepEqual(original, target('one'));
	assert.deepEqual(f.tasks.get(result.value.id).record, record);
	assert.deepEqual(f.tasks.get(result.value.id).target, target('two'));
	await f.advance(60);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
	assert.ok(gw.decisions.some(d => d.kind === 'failed' && d.reason.includes(unbound.id)));
});

test('创建回执前换号、改正文、改期和批量投递均按各自原号，重试再次核对', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const recurring = { ...wake, rrule: every(1) };
	const a = await f.qq('schedule_create', recurring, () => { f.config.masterQqUin = '67890'; });
	await f.qq('schedule_edit', { action: 'update', id: a.id, prompt: '【QQ提醒】起床吃饭' });
	await f.qq('schedule_edit', { action: 'update', id: a.id, rrule: every(2) });
	await f.qq('schedule_create', { ...recurring, prompt: '【QQ提醒】喝水' });
	await f.native('one', { ...recurring, prompt: '普通 DSH 日程' });
	await gw.bindOwnerSession('two');
	await f.advance(120);
	assert.equal(f.inbox.length, 1);
	assert.match(f.inbox[0].message.content[0].text, /^\[SCHEDULE REMINDER BATCH\]/);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[second, '喝水']]);
	assert.ok(f.log.some(text => text.includes(a.id) && text.includes('恢复原主人 QQ')));
	f.config.masterQqUin = '12345';
	await f.advance(120);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[second, '喝水'], [first, '起床吃饭']]);
	await f.advance(120);
	f.config.masterQqUin = '67890';
	await gw.outbox.flush({ force: true });
	assert.equal(f.db.prepare('SELECT status FROM outbox ORDER BY id DESC LIMIT 1').get().status, 'cancelled');
	assert.equal(f.sent.length, 2);
});

test('旧主人私聊在迁移前留下证明，只给原有计划补一次目标，换号期间不改投', async t => {
	const f = await fixture(t);
	insertChatSession(f.db, { channel: 'qq', channelId: first, sessionId: 'one', workspacePath: f.dir, nowMs: Date.now() });
	setKv(f.db, 'chat.privateBindings', { [first]: { person: 'master', anchor: first, enabled: true } });
	const original = await f.native('one', { title: '起床', prompt: wake.prompt, rrule: every(1) });
	f.config.masterQqUin = '67890';
	let gw = f.start();
	assert.equal(gw.ownerAnchorSession().channel_id, 'owner:master');
	assert.equal((await gw.syncOwnerSchedules()).migrated, 0);
	const unknown = await f.native('one', { title: '无凭据', prompt: '【QQ提醒】私密内容', rrule: every(1) });
	await gw.bindOwnerSession('two');
	await f.advance(60);
	assert.equal(gw.outbox.size(), 0);
	assert.ok(f.log.some(line => line.includes(unknown.id) && line.includes('重新设置')));
	assert.ok(f.log.every(line => !line.includes('私密内容')));
	f.config.masterQqUin = '12345';
	gw = f.start();
	await f.advance(60);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
	assert.equal(f.tasks.get(original.id).deliveryHistory.records.length, 2);
});

test('原私聊与旧收条冲突时，消费迁移凭据或清理收条都不能改变结论', async t => {
	const f = await fixture(t);
	insertChatSession(f.db, { channel: 'qq', channelId: first, sessionId: 'one', workspacePath: f.dir, nowMs: Date.now() });
	setKv(f.db, 'owner.anchorSession', 'one');
	const task = await f.native('one', { title: '叫醒', prompt: wake.prompt, rrule: every(1) });
	setKv(f.db, 'qq.scheduled-reminders.67890', { [task.id]: { at: Date.now() - 1000, outboxId: 12 } });
	f.config.masterQqUin = '67890';
	const gw = f.start();
	await gw.bindOwnerSession('two');
	await f.advance(60);
	assert.equal(gw.outbox.size(), 0);
	setKv(f.db, 'qq.scheduled-reminders.67890', {});
	f.config.masterQqUin = '12345';
	await f.advance(60);
	assert.equal(gw.outbox.size(), 0);
	assert.deepEqual(f.sent, []);
});

test('旧发件箱只有收条时，迁移后仍检查历史绑定是否唯一', async t => {
	const f = await fixture(t);
	for (const sessionId of ['one', 'two']) {
		insertChatSession(f.db, { channel: 'qq', channelId: first, sessionId, workspacePath: f.dir, nowMs: Date.now() });
	}
	setKv(f.db, 'owner.anchorSession', 'two');
	const gw = f.start();
	const outboxId = gw.outbox.enqueue({ channelId: first, segs: [{ type: 'text', data: { text: '旧提醒' } }] });
	setKv(f.db, 'qq.scheduled-reminders.12345', { reminder: { at: Date.now(), outboxId } });
	await gw.outbox.flush({ force: true });
	const row = f.db.prepare('SELECT status, last_error FROM outbox').get();
	assert.equal(row.status, 'cancelled');
	assert.match(row.last_error, /无法确认.*核实/);
	assert.deepEqual(f.sent, []);
});

test('已迁移的 hub 只认同一日程唯一旧收条，冲突、无证据和普通日程不发', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const ok = await f.native('one', once());
	const other = await f.native('one', { ...once(), prompt: '【QQ提醒】冲突' });
	const missing = await f.native('one', { ...once(), prompt: '【QQ提醒】无凭据' });
	const at = Date.now() - 60_000;
	setKv(f.db, 'qq.scheduled-reminders.12345', { [ok.id]: { at, outboxId: 12 }, [other.id]: { at, outboxId: 13 } });
	setKv(f.db, 'qq.scheduled-reminders.67890', { [other.id]: { at, outboxId: 14 } });
	await gw.bindOwnerSession('two');
	await f.advance(60);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
	for (const id of [other.id, missing.id]) assert.ok(gw.decisions.some(d => d.kind === 'failed' && d.reason.includes(id)));
});

test('创建前换号也不能改投，原号恢复后只接受有效时限内的 DSH 投递', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	gw.claimReminderAuthority('one', 1, {
		role: 'user', id: 'verified-qq', content: [{ type: 'text', text: '一分钟后叫醒我' }],
		source: { kind: 'fish-soul/qq', chatType: 'private', channelId: first, userId: '12345', speakers: [{ userId: '12345' }] }
	});
	f.config.masterQqUin = '67890';
	await f.execute('schedule_create', once());
	await f.advance(60);
	assert.equal(gw.outbox.size(), 0);
	const { message } = f.inbox[0];
	f.config.masterQqUin = '';
	assert.equal(gw.queueScheduledQqReminder('one', message), 0);
	f.config.masterQqUin = '12345';
	f.config.qq.enabled = false;
	assert.equal(gw.queueScheduledQqReminder('one', message), 0);
	f.config.qq.enabled = true;
	setKv(f.db, 'chat.paused', { [first]: -1 });
	assert.equal(gw.queueScheduledQqReminder('one', message), 0);
	setKv(f.db, 'chat.paused', {});
	for (const invalid of [{ ...message, role: 'assistant' }, { ...message, source: { kind: 'user' } },
		{ ...message, content: [...message.content, ...message.content] }]) {
		assert.ok(!gw.queueScheduledQqReminder('one', invalid));
	}
	assert.equal(gw.queueScheduledQqReminder('one', message), 1);
	await f.advance(601);
	await gw.outbox.flush({ force: true });
	assert.equal(f.db.prepare('SELECT status FROM outbox').get().status, 'expired');
	assert.equal(gw.queueScheduledQqReminder('one', message), 0);
	assert.deepEqual(f.sent, []);
});

test('房间沿用本轮声纹复核、到达时间和单次回执，已设提醒切换后仍送原 QQ', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	f.config.routines = { allowVoiceScheduleWrite: true };
	const id = '00000000-1111-2222-3333-444444444444';
	const proof = { verified: true, score: 0.91 };
	let live = true;
	const received = Date.now() - 2000;
	gw.registerChannelBridge('room', {
		verifyRequest: (session, request, auth) => live && session === 'one' && request === id && auth === proof,
		receivedAt: () => received
	});
	gw.claimReminderAuthority('one', 1, {
		role: 'user', id, source: { kind: 'fish-soul/room-voice', rpcId: id, voiceAuth: proof },
		content: [{ type: 'text', text: '一分钟后叫我起床' }]
	});
	live = false;
	assert.equal((await f.execute('schedule_create', once())).isError, true);
	assert.equal(f.tasks.size, 0);
	live = true;
	const result = await f.execute('schedule_create', once());
	assert.equal(Date.parse(result.value.scheduledAt), received + 60_000);
	assert.equal((await f.execute('schedule_create', once())).isError, true);
	assert.equal(f.tasks.size, 1);
	assert.match(gw.roomReminderReply('one', id, '一分钟后叫我起床', ''), /会发你 QQ/);
	f.config.masterQqUin = '67890';
	assert.match(gw.roomReminderReply('one', id, '一分钟后叫我起床', '设好了。'), /原 QQ 投递暂不可用/);
	f.config.masterQqUin = '12345';
	await gw.bindOwnerSession('two');
	await f.advance(58);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
});

async function roomFixture(t, namedTimes = {}) {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	f.config.routines = { allowVoiceScheduleWrite: true, namedTimes };
	const proof = { verified: true, score: 0.91 };
	const received = Date.now() - 2000;
	const requests = new Set();
	let turn = 0;
	gw.registerChannelBridge('room', {
		verifyRequest: (session, request, auth) => session === 'one' && requests.has(request) && auth === proof,
		receivedAt: () => received
	});
	const claim = (body, { auth = proof, allow = true } = {}) => {
		const id = randomUUID();
		if (allow) requests.add(id);
		gw.claimReminderAuthority('one', ++turn, {
			role: 'user', id, source: { kind: 'fish-soul/room-voice', rpcId: id, voiceAuth: auth },
			content: [{ type: 'text', text: body }]
		});
		return id;
	};
	const create = async (body, args, options) => {
		const id = claim(body, options);
		return { id, result: await f.execute('schedule_create', args) };
	};
	const update = async (body, args, options) => {
		const id = claim(body, options);
		return { id, result: await f.execute('schedule_edit', { action: 'update', ...args }) };
	};
	return { ...f, gw, proof, received, claim, create, update };
}

const reminderArgs = (title, target) => ({
	title, prompt: '【QQ提醒】' + title, target: 'this_session', rrule: rule(target)
});

test('房间只说时段时按 routines.namedTimes 校验，模型填错会阻止并引导按配置创建', async t => {
	const f = await roomFixture(t, { morning: '08:30', noon: '12:15', afternoon: '15:20', evening: '20:40' });
	const tomorrow = shiftDate(civilDate(Date.now()), 1);
	const expected = wallTimeMs(tomorrow, '08:30');
	const wrong = wallTimeMs(tomorrow, '09:00');
	// No verified voiceprint or disabled write permission still cannot create.
	const unverified = await f.create('明天早上提醒我浇花', reminderArgs('浇花', expected), {
		auth: { verified: true, score: 0.55 }
	});
	assert.equal(unverified.result.isError, true);
	f.config.routines.allowVoiceScheduleWrite = false;
	const disabled = await f.create('明早提醒我浇花', reminderArgs('浇花', expected));
	assert.equal(disabled.result.isError, true);
	f.config.routines.allowVoiceScheduleWrite = true;
	assert.equal(f.tasks.size, 0);

	const denied = await f.create('明天早上提醒我浇花', reminderArgs('浇花', wrong));
	assert.equal(denied.result.isError, true);
	assert.match(denied.result.error.message, /08:30/);
	assert.match(denied.result.error.message, /设定|配置/);
	assert.equal(f.tasks.size, 0);
	const lie = f.gw.roomReminderReply('one', denied.id, '明天早上提醒我浇花', '好的，明天早上提醒你浇花。');
	assert.match(lie, /08:30/);
	assert.match(lie, /没有|未|还没/);
	const questionId = f.claim('明早提醒我浇花');
	assert.equal(f.gw.roomReminderReply('one', questionId, '明早提醒我浇花', '明早八点半提醒你浇花吗？'), undefined);

	const created = await f.create('明早提醒我浇花', reminderArgs('浇花', expected));
	assert.ok(!created.result.isError && created.result.value?.id);
	assert.equal(Date.parse(created.result.value.scheduledAt), expected);
	assert.equal(f.tasks.size, 1);
	assert.match(f.gw.roomReminderReply('one', created.id, '明早提醒我浇花', ''), /会发你 QQ/);

	const later = wallTimeMs(tomorrow, '15:20');
	const wrongUpdate = await f.update('改到明天下午提醒我浇花', { id: created.result.value.id, rrule: rule(wallTimeMs(tomorrow, '16:00')) });
	assert.equal(wrongUpdate.result.isError, true);
	assert.match(wrongUpdate.result.error.message, /15:20/);
	assert.equal(Date.parse(f.tasks.get(created.result.value.id).record.scheduledAt), expected);
	const updated = await f.update('改到明天下午提醒我浇花', { id: created.result.value.id, rrule: rule(later) });
	assert.ok(!updated.result.isError);
	assert.equal(Date.parse(f.tasks.get(created.result.value.id).record.scheduledAt), later);
});

test('房间只提时段且该时段留空时追问不创建，显式与相对时间不受标题时段词干扰', async t => {
	const f = await roomFixture(t, { morning: '', noon: '', afternoon: '', evening: '20:40' });
	const tomorrow = shiftDate(civilDate(Date.now()), 1);
	const guessed = await f.create('明天早上提醒我浇花', reminderArgs('浇花', wallTimeMs(tomorrow, '08:30')));
	assert.equal(guessed.result.isError, true);
	assert.match(guessed.result.error.message, /几点|具体/);
	assert.equal(f.tasks.size, 0);
	const lie = f.gw.roomReminderReply('one', guessed.id, '明天早上提醒我浇花', '好的，明天早上提醒你浇花。');
	assert.match(lie, /几点|具体/);
	assert.match(lie, /没有|未|还没/);
	const questionId = f.claim('明早提醒我浇花');
	assert.equal(f.gw.roomReminderReply('one', questionId, '明早提醒我浇花', '明早想几点提醒你呢？'), undefined);
	assert.equal(f.tasks.size, 0);

	const explicitAt = wallTimeMs(tomorrow, '15:00');
	const explicit = await f.create('明天下午三点提醒我准备晚上的会议', {
		title: '准备晚上的会议', prompt: '【QQ提醒】准备晚上的会议', target: 'this_session', rrule: rule(explicitAt)
	});
	assert.ok(!explicit.result.isError && explicit.result.value?.id);
	assert.equal(Date.parse(explicit.result.value.scheduledAt), explicitAt);
	const relative = await f.create('十分钟后提醒我看明早的天气', {
		title: '看明早的天气', prompt: '【QQ提醒】看明早的天气', target: 'this_session', rrule: rule(Date.now() + 600_000)
	});
	assert.ok(!relative.result.isError && relative.result.value?.id);
	assert.equal(Date.parse(relative.result.value.scheduledAt), f.received + 600_000);
});

test('房间时段与提醒内容分开解析，缺省日期和改口不接受模型猜测的时刻', async t => {
	const f = await roomFixture(t, { morning: '08:30', afternoon: '', evening: '20:40' });
	const tomorrow = shiftDate(civilDate(f.received), 1);
	const wrong = wallTimeMs(tomorrow, '09:00');
	for (const [body, reason] of [
		['明早提醒我准备晚上八点的会议', /08:30/],
		['下午提醒我休息', /几点/],
		['提醒我明早去买菜', /08:30/],
		['美东时间明早提醒我锻炼', /确认/]
	]) {
		const denied = await f.create(body, reminderArgs('测试', wrong));
		assert.equal(denied.result.isError, true, body);
		assert.match(denied.result.error.message, reason);
	}
	assert.equal(f.tasks.size, 0);
	const question = '明早提醒我看天气';
	assert.equal(f.gw.roomReminderReply('one', f.claim(question), question, '好的，明早的天气预报要记得看哦。'), undefined);
	const created = await f.create('明早提醒我准备晚上八点的会议', reminderArgs('会议', wallTimeMs(tomorrow, '08:30')));
	assert.ok(created.result.value?.id);
	const id = created.result.value.id;
	const later = wallTimeMs(tomorrow, '20:40');
	const updated = await f.update('改到晚上', { id, rrule: rule(later) });
	assert.ok(!updated.result.isError, updated.result.error?.message);
	assert.equal(Date.parse(f.tasks.get(id).record.scheduledAt), later);
});

test('仅迁移同渠道、同一主人身份内的已合并祖先日程并保留原 QQ 收件人', async t => {
	const f = await fixture(t);
	const add = (sessionId, channelId = first) => insertChatSession(f.db, {
		channel: 'qq', channelId, sessionId, workspacePath: f.dir, nowMs: Date.now()
	});
	const previous = add('previous-role');
	add('unmerged');
	add('other-channel', second);
	add('through-other');
	add('one');
	add('middle');
	add('two');
	const merged = f.db.prepare("UPDATE chat_session SET status='retired', merged_into=? WHERE session_id=?");
	merged.run('one', 'previous-role');
	merged.run('two', 'other-channel');
	merged.run('other-channel', 'through-other');
	merged.run('middle', 'one');
	merged.run('two', 'middle');
	setKv(f.db, 'chat.privateBindings', {
		[first]: { person: 'master', anchor: first, enabled: true, previousRoleThrough: previous.id }
	});
	const reminder = await f.native('one', { title: '起床', prompt: wake.prompt, rrule: every(1) });
	const task = await f.native('middle', { title: '日程', prompt: '普通日程', rrule: rule(Date.now() + 3600_000) });
	const unrelated = [];
	for (const id of ['previous-role', 'unmerged', 'other-channel', 'through-other']) {
		const created = await f.native(id, { title: '其他', prompt: '保持原样', rrule: rule(Date.now() + 3600_000) });
		unrelated.push([created.id, id]);
	}
	f.config.masterQqUin = '67890';
	let gw = f.start();
	assert.equal(gw.ownerAnchorSession().session_id, 'two');
	assert.equal((await gw.syncOwnerSchedules()).migrated, 2);
	assert.deepEqual([...gw.ownerSessionIds()].sort(), ['middle', 'one', 'two']);
	for (const id of ['one', 'middle']) {
		assert.equal(gw.chatForSession(id).status, 'retired');
		assert.equal(gw.isOurSession(id), false);
		assert.equal((await gw.bindOwnerSession(id)).ok, false);
	}
	assert.deepEqual((await gw.ownerBindingSummary()).recentMasterSessions.map(s => s.sessionId), ['two']);
	for (const [id, sid] of unrelated) assert.equal(f.tasks.get(id).target.sessionId, sid);
	assert.equal(f.tasks.get(reminder.id).target.sessionId, 'two');
	assert.equal(f.tasks.get(task.id).target.sessionId, 'two');
	await f.advance(60);
	assert.equal(gw.outbox.size(), 0);
	assert.deepEqual(f.sent, []);
	f.config.masterQqUin = '12345';
	gw = f.start();
	assert.equal((await gw.syncOwnerSchedules()).migrated, 0);
	await f.advance(60);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
});

test('冷启动读取旧 sessionId 单次任务，沿用原私聊凭据，重连后仅送一次', async t => {
	const id = 'schedule-' + randomUUID();
	const record = { id, kind: 'after', title: wake.title, prompt: wake.prompt, afterSeconds: 60, scheduledAt: '2026-06-15T02:01:00.000Z' };
	const f = await fixture(t, [{ sessionId: 'one', record, status: 'active' }]);
	assert.deepEqual(f.tasks.get(id).target, target('one'));
	insertChatSession(f.db, { channel: 'qq', channelId: first, sessionId: 'one', workspacePath: f.dir, nowMs: Date.now() });
	setKv(f.db, 'chat.privateBindings', { [first]: { person: 'master', anchor: first, enabled: true } });
	let gw = f.start();
	await gw.syncOwnerSchedules();
	f.channel.connected = false;
	await f.advance(60);
	assert.equal(f.tasks.get(id).status, 'ended');
	assert.match(f.inbox[0].message.content[0].text, /^\[SCHEDULE REMINDER\]/);
	assert.equal(gw.outbox.size(), 1);
	gw = f.start();
	assert.equal(gw.queueScheduledQqReminder('one', f.inbox[0].message), 0);
	f.channel.connected = true;
	await gw.outbox.flush({ force: true });
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
});

test('桌宠本地单次日程可查、改期和取消，QQ 开启也不转投', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const claim = gw.claimReminderAuthority('one', 1, {
		role: 'user', id: 'pet', source: { kind: 'fish-soul/desktop-pet' },
		content: [{ type: 'text', text: '在本地日程提醒我吃饭' }]
	});
	claim.localOwner = () => true;
	const local = { ...once(), prompt: '吃饭' };
	const { id } = (await f.execute('schedule_create', local)).value;
	assert.equal((await f.execute('schedule_view', { id })).value.prompt, '吃饭');
	assert.equal((await f.execute('schedule_edit', { id, action: 'update', rrule: once(120).rrule })).value.id, id);
	const extra = (await f.execute('schedule_create', { ...local, prompt: '取消这条' })).value;
	assert.deepEqual((await f.execute('schedule_edit', { id: extra.id, action: 'delete' })).value, { id: extra.id, deleted: true });
	assert.equal(f.tasks.has(extra.id), false);
	await f.advance(60);
	assert.equal(f.inbox.length, 0);
	await f.advance(60);
	assert.equal(f.inbox.length, 1);
	assert.match(f.inbox[0].message.content[0].text, /吃饭/);
	assert.equal(f.tasks.get(id).status, 'ended');
	assert.equal(gw.outbox.size(), 0);
	assert.deepEqual(f.sent, []);
});

test('宿主全局任务按目标会话隔离，分页、详情、改期和删除都不能跨会话', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const foreign = await f.native('two', { ...once(30), prompt: '其他会话的正文' });
	const { id } = await f.qq('schedule_create', once());
	const secondTask = await f.qq('schedule_create', { ...once(90), prompt: '【QQ提醒】喝水' });
	for (const [args, ids] of [[{}, [id, secondTask.id]], [{ limit: 1 }, [id]], [{ offset: 1, limit: 1 }, [secondTask.id]]]) {
		const result = await f.execute('schedule_list', args);
		assert.equal(result.value.total, 2);
		assert.equal(result.value.shown, ids.length);
		assert.deepEqual(result.value.items.map(task => task.id), ids);
		assert.deepEqual(JSON.parse(result.content[0].text), result.value);
		assert.doesNotMatch(JSON.stringify(result), /其他会话的正文|involvedSessionIds/);
	}
	for (const [name, args] of [
		['schedule_view', { id: foreign.id }],
		['schedule_edit', { id: foreign.id, action: 'update', rrule: every(1) }],
		['schedule_edit', { id: foreign.id, action: 'delete' }],
		['schedule_edit', { id, action: 'update', target: 'new' }],
		['schedule_edit', { id, action: 'update', target: 'new_once' }],
		['schedule_create', { ...once(), target: 'new' }],
		['schedule_create', { ...once(), target: 'new_once' }],
		['schedule_create', { ...once(), target: { kind: 'session', sessionId: 'two' } }]
	]) {
		const result = await f.execute(name, args);
		assert.equal(result.isError, true);
		assert.doesNotMatch(JSON.stringify(result), /其他会话的正文/);
	}
	assert.equal(f.tasks.size, 3);
	assert.deepEqual(f.tasks.get(id).target, target('one'));
	assert.deepEqual(await f.schedule.view({ id: foreign.id }), foreign);
});

test('房间拒绝周期、目标转移、停用、查阅和非本人指令，只能改期与明确取消刚建的单次提醒', async t => {
	const f = await roomFixture(t);
	const body = '一分钟后叫我起床';
	for (const args of [
		{ ...once(), rrule: every(1) },
		{ ...once(), rrule: rule(Date.now() + 60_000, 'FREQ=DAILY;COUNT=10') },
		{ ...once(), rrule: once().rrule + ';BYHOUR=9' },
		{ ...once(), target: 'new_once' },
		{ ...once(), after_seconds: 60 }
	]) assert.equal((await f.create(body, args)).result.isError, true);
	assert.equal(f.tasks.size, 0);
	const { id } = (await f.create(body, once())).result.value;
	f.claim('看看我的提醒');
	for (const name of ['schedule_list', 'schedule_view']) assert.equal((await f.execute(name, { id })).isError, true);
	for (const patch of [{ rrule: every(2) }, { active: false }, { target: 'new' }, { prompt: '本地' }]) {
		const edit = await f.update('改到两分钟后', { id, rrule: once(120).rrule, ...patch });
		assert.equal(edit.result.isError, true);
	}
	assert.equal(Date.parse(f.tasks.get(id).record.scheduledAt), f.received + 60_000);
	const changed = await f.update('改到两分钟后', { id, rrule: once(120).rrule });
	assert.equal(Date.parse(changed.result.value.scheduledAt), f.received + 120_000);
	assert.match(f.gw.roomReminderReply('one', changed.id, '改到两分钟后', ''), /改好了/);
	const cancel = { id, action: 'delete' };
	f.claim('不要取消刚才那条提醒');
	assert.equal((await f.execute('schedule_edit', cancel)).isError, true);
	const request = f.claim('取消刚才那条提醒');
	assert.equal((await f.execute('schedule_edit', { ...cancel, id: 'schedule-' + randomUUID() })).isError, true);
	assert.deepEqual((await f.execute('schedule_edit', cancel)).value, { id, deleted: true });
	assert.match(f.gw.roomReminderReply('one', request, '取消刚才那条提醒', ''), /已经取消/);
	assert.equal(f.tasks.size, 0);
	await f.advance(180);
	assert.equal(f.inbox.length, 0);
	assert.equal(f.gw.outbox.size(), 0);
});

test('核验与写入之间宿主改投其他会话，旧授权不能编辑或删除', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const task = await f.qq('schedule_create', once());
	const view = f.schedule.view.bind(f.schedule);
	t.mock.method(f.schedule, 'view', async request => {
		const before = await view(request);
		await f.schedule.edit({ id: request.id, action: 'update', patch: { target: target('two') } });
		return before;
	}, { times: 1 });
	const result = await f.execute('schedule_edit', { id: task.id, action: 'update', prompt: '【QQ提醒】改写' });
	assert.equal(result.value.code, 'schedule_conflict');
	assert.equal((await f.execute('schedule_edit', { id: task.id, action: 'delete' })).isError, true);
	assert.deepEqual(f.tasks.get(task.id).target, target('two'));
	assert.equal(f.tasks.get(task.id).record.prompt, wake.prompt);
});

test('Web 每日编辑器生成的时分字段保留晨间资格，单次、多次和非每日任务不给资格', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const start = 'DTSTART;TZID=Asia/Shanghai:20260615T100100\nRRULE:FREQ=DAILY';
	const rrule = start + ';INTERVAL=1;BYHOUR=10;BYMINUTE=1';
	const { id } = await f.native('one', { ...wake, prompt: '绘制早安图', rrule });
	t.after(gw.registerOwnerTool({ name: 'morning_draw', role: 'draw', channels: ['morning'], morningScheduleId: () => id }));
	await f.advance(60);
	const proof = await gw.morningReceipt('one', f.inbox[0].message);
	assert.ok(gw.verifiedMorning('one', proof, gw.ownerAnchorSession().id));
	assert.ok(dailyMorningRecord({ kind: 'rrule', rrule: rrule.replace('\n','\r\n') + ';BYSECOND=0' }));
	for (const rule of [rrule + ';COUNT=1', start + ';INTERVAL=2', start + ';BYHOUR=7,8',
		start + ';BYDAY=MO', start + ';BYMINUTE=20;BYMINUTE=30', start + ';BYHOUR=24']) {
		assert.equal(dailyMorningRecord({ kind: 'rrule', rrule: rule }), false, rule);
	}
});

test('晨间任务与普通提醒同批到达，按唯一任务和真实回执授权，QQ 提醒只发一次', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	await f.qq('schedule_create', once());
	const { id } = await f.native('one', { ...wake, prompt: '绘制早安图', rrule: rule(Date.now() + 60_000, 'FREQ=DAILY') });
	t.after(gw.registerOwnerTool({ name: 'morning_draw', role: 'draw', channels: ['morning'], morningScheduleId: () => id }));
	await f.advance(60);
	assert.equal(f.inbox.length, 1);
	const msg = f.inbox[0].message;
	assert.match(msg.content[0].text, /^\[SCHEDULE REMINDER BATCH\]/);
	const proof = await gw.morningReceipt('one', msg);
	assert.ok(gw.verifiedMorning('one', proof, gw.ownerAnchorSession().id));
	assert.equal(proof.item.schedule_id, id);
	assert.equal(gw.queueScheduledQqReminder('one', msg), 0);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.sent, [[first, '该起床了']]);
	const duplicate = msg.content[0].text.replace(/\]$/, ',' + JSON.stringify(proof.item) + ']');
	assert.equal(morningCandidate(gw, { ...msg, content: [{ type: 'text', text: duplicate }] }), undefined);
});

test('早安图须有原会话内每日规则的真实回执，历史参与会话不能代替投递目标', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const { id } = await f.native('one', { ...wake, prompt: '绘制早安图', rrule: rule(Date.now() + 60_000, 'FREQ=DAILY') });
	t.after(gw.registerOwnerTool({ name: 'morning_draw', role: 'draw', channels: ['morning'], morningScheduleId: () => id }));
	await f.advance(60);
	const proof = await gw.morningReceipt('one', f.inbox[0].message);
	assert.ok(proof);
	const binding = gw.ownerAnchorSession().id;
	assert.equal(gw.verifiedMorning('one', proof, binding), true);
	const task = f.tasks.get(id);
	assert.equal(task.lastDelivery.targetSessionId, 'one');
	const mismatched = { ...task, lastDelivery: { ...task.lastDelivery, targetSessionId: 'two' } };
	assert.equal(gw.verifiedMorning('one', { ...proof, tasks: { get: () => mismatched } }, binding), false);
	await f.schedule.edit({ id, action: 'update', patch: { target: target('two') } });
	assert.ok(f.tasks.get(id).involvedSessionIds.includes('one'));
	assert.equal(gw.verifiedMorning('one', proof, binding), false);
});

test('宿主任务迁移保留既有回执与收件人，排除仅参与、预留和非主人会话', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const { id } = await f.qq('schedule_create', { ...wake, rrule: every(1) });
	await f.advance(60);
	await gw.outbox.flush({ force: true });
	const original = f.tasks.get(id);
	const owners = new Set(['one', 'two']);
	for (const other of [target('three'), { kind: 'new_once', sessionId: 'one' }, { kind: 'new' }]) {
		assert.equal(movedOwnerSchedule({ ...original, target: other, sessionId: 'one' }, owners, 'two'), undefined);
	}
	assert.equal(movedOwnerSchedule(original, owners, 'three'), undefined);
	assert.equal(movedOwnerSchedule({ ...original, status: 'ended' }, owners, 'two'), undefined);
	assert.equal((await gw.bindOwnerSession('two')).migratedSchedules, 1);
	const moved = f.tasks.get(id);
	assert.ok(Date.parse(moved.updatedAt) > Date.parse(original.updatedAt));
	assert.deepEqual(moved.involvedSessionIds, ['one', 'two']);
	assert.deepEqual(moved.lastDelivery, original.lastDelivery);
	assert.equal(moved.lastDelivery.targetSessionId, 'one');
	assert.deepEqual(moved.deliveryHistory, original.deliveryHistory);
	assert.equal(movedOwnerSchedule(moved, owners, 'two'), undefined);
	await f.advance(60);
	await gw.outbox.flush({ force: true });
	assert.deepEqual(f.inbox.map(row => row.id), ['one', 'two']);
	assert.deepEqual(f.sent, [[first, '该起床了'], [first, '该起床了']]);
});

test('房间相对时长从收音时刻起算，过时的模型基准不会挡住仍有效的口述时间', async t => {
	const f = await roomFixture(t);
	const stale = reminderArgs('喝水', Date.now() - 60_000);
	const body = '十分钟后提醒我喝水';
	const bad = stale.rrule.replace(/T\d{6}Z/, 'T296000Z');
	assert.equal((await f.create(body, { ...stale, rrule: bad })).result.isError, true);
	assert.equal((await f.create('早上九点提醒我喝水', stale)).result.isError, true);
	assert.equal((await f.create(body, { ...stale, rrule: stale.rrule.replace('Z\n', '\n') })).result.isError, true);
	assert.equal(f.tasks.size, 0);
	const { result } = await f.create(body, stale);
	assert.equal(Date.parse(result.value?.scheduledAt), f.received + 600_000);
	await f.advance(65);
	const old = await f.create('一分钟后叫醒我', once());
	assert.equal(old.result.isError, true);
	assert.equal(f.tasks.size, 1);
});

test('房间按当地时区解析 DTSTART，拒绝无时区、无效日期和过期时间', async t => {
	const f = await roomFixture(t);
	const when = '20260616T083000';
	const at = start => ({ ...wake, rrule: start + '\nRRULE:FREQ=DAILY;COUNT=1' });
	const body = '明早八点半叫醒我';
	for (const start of ['DTSTART:' + when, 'DTSTART;TZID=Asia/Shanghai:' + when + 'Z',
		'DTSTART;TZID=Asia/Shanghai:20260631T083000', 'DTSTART:20260614T083000Z']) {
		assert.equal((await f.create(body, at(start))).result.isError, true);
	}
	assert.equal(f.tasks.size, 0);
	const { result } = await f.create(body, at('DTSTART;TZID=Asia/Shanghai:' + when));
	assert.equal(result.value.scheduledAt, '2026-06-16T00:30:00.000Z');
	await f.advance(24 * 3600);
	assert.equal(f.tasks.get(result.value.id).status, 'ended');
	await f.advance(24 * 3600);
	assert.equal(f.inbox.length, 1);
});

test('精简日程提示与真实工具定义一致，保留必填参数和枚举', async t => {
	const f = await fixture(t);
	const tools = [...f.tools.values()].map(({ name, parameters, description }) => ({ name, parameters, description }));
	const compact = compactOwnerTools(tools);
	for (const [i, tool] of compact.entries()) {
		assert.notEqual(tool, tools[i], tool.name);
		assert.deepEqual(tool.parameters.required, tools[i].parameters.required);
		assert.doesNotMatch(tool.description, /after_seconds|every_seconds|schedule_update|schedule_delete/);
	}
	const byName = Object.fromEntries(compact.map(tool => [tool.name, tool]));
	assert.match(byName.schedule_create.description, /this_session.*【QQ提醒】.*RRULE:FREQ=DAILY;COUNT=1/);
	assert.match(byName.schedule_edit.description, /省略 target.*action=update.*action=delete/);
	assert.deepEqual(byName.schedule_edit.parameters.properties.action.enum, ['update', 'delete']);
	assert.deepEqual(byName.schedule_create.parameters.properties.target.enum, ['this_session', 'new_once', 'new']);
});

test('主会话中的其他 QQ 发言人、B 站私信和自动化输入均不能读写日程', async t => {
	const f = await fixture(t);
	const gw = f.start();
	await gw.bindOwnerSession('one');
	const { id } = await f.qq('schedule_create', once());
	let turn = 1;
	for (const source of [
		{ kind: 'fish-soul/qq', chatType: 'private', channelId: first, userId: '12345', speakers: [{ userId: '67890' }] },
		{ kind: 'fish-soul/bili', chatType: 'private', channelId: 'bili:12345', userId: '12345' },
		{ kind: 'schedule' }
	]) {
		gw.claimReminderAuthority('one', ++turn, {
			role: 'user', id: randomUUID(), source, content: [{ type: 'text', text: '取消刚才那条提醒' }]
		});
		for (const [name, args] of [['schedule_create', once()], ['schedule_view', { id }],
			['schedule_list', {}], ['schedule_edit', { id, action: 'delete' }]]) {
			assert.equal((await f.execute(name, args, () => assert.fail('未授权调用进入宿主'))).isError, true);
		}
	}
	assert.deepEqual([...f.tasks.keys()], [id]);
});

import { isCasualChannelBusy } from '../lib/casual-delivery.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getKv, setKv } from '../lib/storage/kv.js';
import { insertChatSession } from '../lib/storage/sessions.js';
import { openDatabase } from '../lib/db.js';
import { ChatGateway, SOURCE_PROACTIVE, SOURCE_QQ } from '../lib/gateway.js';
import { Outbox } from '../lib/outbox.js';
import { LifeEngine } from '../lib/life.js';
import { claimOwnerAudience, useOwnerRelationship } from '../lib/owner-relationship.js';
import { noteTopicPreference, shareBlockReason } from '../lib/owner-social.js';
import {
	buildCasualPrompt,
	casualConfig,
	casualStatusSnapshot,
	evaluateCasualDue,
	evaluateCasualTiming,
	handleCasualMuteCommand,
	noteOwnerCasualInteraction,
	recentMorningReceiptAt,
	settleCasualAttempt
} from '../lib/casual-proactive.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TARGET = 'private:12345';

function makeEnv(t) {
	const home = mkdtempSync(join(tmpdir(), 'fish-casual-'));
	const prevHome = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const db = openDatabase();
	t.after(() => {
		if (db.isOpen) db.close();
		if (prevHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prevHome;
		rmSync(home, { recursive: true, force: true });
	});
	return { home, fishDir: join(home, 'fish-soul'), db };
}

function defaultProactiveCfg(overrides = {}) {
	return {
		enabled: true,
		activeHours: [8, 23],
		casual: {
			enabled: true,
			hours: [8, 23],
			minIdleMinutes: 75,
			maxIdleMinutes: 135,
			retryMinMinutes: 120,
			retryMaxMinutes: 180,
			maxPerDay: 5,
			maxUnanswered: 2,
			useSubscription: true,
			...overrides
		},
		targets: { masterCanonicalId: 'user:master', masterPrivateChannelId: TARGET }
	};
}

test('casualConfig clamps bounds and enforces safe defaults', () => {
	assert.equal(casualConfig({}).enabled, false);
	assert.deepEqual(casualConfig({}).hours, [8, 23]);
	const normalized = casualConfig({
		casual: { enabled: true, hours: [23, 8], minIdleMinutes: 5, maxIdleMinutes: 10, retryMinMinutes: 10, retryMaxMinutes: 20, maxPerDay: 99, maxUnanswered: 0, useSubscription: false }
	});
	assert.deepEqual(normalized.hours, [8, 23]);
	assert.equal(normalized.minIdleMinutes, 15);
	assert.equal(normalized.maxIdleMinutes, 15);
	assert.equal(normalized.retryMinMinutes, 30);
	assert.equal(normalized.retryMaxMinutes, 30);
	assert.equal(normalized.maxPerDay, 20);
	assert.equal(normalized.maxUnanswered, 1);
	assert.equal(normalized.useSubscription, false);
});

test('daytime window, randomized idle/retry cadence, 2-unanswered cap, reset on reply, and daily 5 cap', (t) => {
	const { db, fishDir } = makeEnv(t);
	const pCfg = defaultProactiveCfg();
	// Deterministic random: 0.5 -> midpoint of [75, 135] = 105 min; [120, 180] = 150 min
	const midRandom = () => 0.5;

	let now = Date.parse('2026-12-18T10:00:00+08:00');
	setKv(db, 'proactive.idleStreak', { count: 0, lastReplyAt: now, lastAttemptAt: 0 });

	// 60 min later: still waiting (rolled 105 min)
	const early = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: now + 60 * MINUTE, homeDir: fishDir, random: midRandom });
	assert.equal(early.due, false);
	assert.equal(early.reason, 'waiting');
	assert.equal(early.nextDueAt, now + 105 * MINUTE);

	// Re-checking with a tiny random later must NOT shift the already-rolled nextDueAt
	const stable = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: now + 80 * MINUTE, homeDir: fishDir, random: () => 0 });
	assert.equal(stable.due, false);
	assert.equal(stable.nextDueAt, now + 105 * MINUTE);

	// At 105 min: due!
	const due1 = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: now + 105 * MINUTE, homeDir: fishDir, random: midRandom });
	assert.equal(due1.due, true);
	assert.equal(due1.kind, 'idle');
	settleCasualAttempt(db, 'sent', { now: now + 105 * MINUTE, random: midRandom });

	// Unanswered = 1 -> next retry waits 120..180 min (mid = 150 min)
	const retryWait = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: now + 225 * MINUTE, homeDir: fishDir, random: midRandom });
	assert.equal(retryWait.due, false);
	assert.equal(retryWait.reason, 'waiting');
	assert.equal(retryWait.nextDueAt, now + 255 * MINUTE);

	const due2 = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: now + 255 * MINUTE, homeDir: fishDir, random: midRandom });
	assert.equal(due2.due, true);
	assert.equal(due2.kind, 'retry');
	settleCasualAttempt(db, 'sent', { now: now + 255 * MINUTE, random: midRandom });

	// Unanswered = 2 -> stops completely even 6 hours later
	const cappedUnanswered = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: now + 620 * MINUTE, homeDir: fishDir, random: midRandom });
	assert.equal(cappedUnanswered.due, false);
	assert.equal(cappedUnanswered.reason, 'unanswered_cap');

	// Owner replies -> resets unanswered to 0 and rolls fresh 75..135 min
	const replyAt = Date.parse('2026-12-18T15:00:00+08:00');
	setKv(db, 'proactive.idleStreak', { count: 0, lastReplyAt: replyAt, lastAttemptAt: 0 });
	noteOwnerCasualInteraction(db, replyAt);
	const afterReply = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: replyAt + 105 * MINUTE, homeDir: fishDir, random: midRandom });
	assert.equal(afterReply.due, true);

	// Simulate hitting daily cap of 5
	settleCasualAttempt(db, 'sent', { now: replyAt + 105 * MINUTE }); // 3
	noteOwnerCasualInteraction(db, replyAt + 110 * MINUTE);
	settleCasualAttempt(db, 'sent', { now: replyAt + 215 * MINUTE }); // 4
	noteOwnerCasualInteraction(db, replyAt + 220 * MINUTE);
	settleCasualAttempt(db, 'sent', { now: replyAt + 325 * MINUTE }); // 5
	noteOwnerCasualInteraction(db, replyAt + 330 * MINUTE);
	setKv(db, 'proactive.idleStreak', { count: 0, lastReplyAt: replyAt + 330 * MINUTE, lastAttemptAt: 0 });

	const dailyCap = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: Date.parse('2026-12-18T22:30:00+08:00'), homeDir: fishDir, random: midRandom });
	assert.equal(dailyCap.due, false);
	assert.equal(dailyCap.reason, 'daily_cap');

	// Quiet hours at 23:00
	const quiet = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: Date.parse('2026-12-18T23:00:00+08:00'), homeDir: fishDir, random: midRandom });
	assert.equal(quiet.due, false);
	assert.equal(quiet.reason, 'quiet_hours');

	// Next morning at 08:00 sharp: daily count resets, overnight anchor gets morning jitter (does not fire at 08:00 sharp)
	const next0800 = Date.parse('2026-12-19T08:00:00+08:00');
	const morningJitter = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: next0800, homeDir: fishDir, random: midRandom });
	assert.equal(morningJitter.due, false);
	assert.equal(morningJitter.reason, 'waiting');
	assert.ok(morningJitter.nextDueAt >= next0800 + 35 * MINUTE && morningJitter.nextDueAt <= next0800 + 95 * MINUTE);
	assert.equal(casualStatusSnapshot(db, pCfg, next0800).sentToday, 0);
});

test('owner timing survives missing QQ, disabled QQ and offline delivery without charging an attempt', async t => {
	const { db, fishDir } = makeEnv(t);
	const start = Date.parse('2026-12-18T10:00:00+08:00');
	const now = start + 100 * MINUTE;
	t.mock.method(Date, 'now', () => now);
	const clock = { now: () => now, getRoleDateParts: () => ({ dateStr: '2026-12-18', hour: 11, minute: 40 }) };
	const proactive = defaultProactiveCfg({ minIdleMinutes: 75, maxIdleMinutes: 75 });
	delete proactive.targets.masterPrivateChannelId;
	const config = { proactive, bili: { enabled: true, masterUid: '30303', proactive: true } };
	const calls = [];
	const opts = {
		db, clock, getConfig: () => config, casualHomeDir: () => fishDir,
		callLlm: (_, o) => { calls.push(o.task); return '{"dailyMoodTone":"平静","schedule":[]}'; },
		casualBlocked: id => { calls.push(id); return true; },
		deliver: target => { calls.push('sent ' + target); return true; }
	};
	const first = new LifeEngine(opts);
	first.noteInteraction('user:master', start);
	const life = new LifeEngine(opts);
	life.restoreInteractions();
	assert.equal(life.lastInteractionVirtualMs.get('user:master'), now);
	await life.tick();
	assert.deepEqual(calls, ['schedule']);
	assert.equal(getKv(db, 'proactive.casual').nextDueAt, start + 75 * MINUTE);
	const timing = evaluateCasualTiming({ db, proactiveCfg: proactive, now });
	assert.equal(timing.due, true);
	assert.equal(timing.idleMinutes, 100);
	assert.equal(evaluateCasualDue({ db, proactiveCfg: proactive, now }).reason, 'no_target');
	config.masterQqUin = '12345';
	config.qq = { enabled: false };
	assert.equal(await life.maybeCasualProactive(now), false);
	assert.deepEqual(calls, ['schedule']);
	config.qq.enabled = true;
	assert.equal(await life.maybeCasualProactive(now), false);
	assert.deepEqual(calls, ['schedule', TARGET]);
	const state = casualStatusSnapshot(db, proactive, now);
	assert.equal(state.sentToday, 0);
	assert.equal(state.unanswered, 0);
	assert.equal(state.lastAttemptAt, null);
	assert.equal(state.lastReceipt, null);
});

test('only an explicitly enabled Bili owner inbox receives its own pending messages without QQ', async t => {
	const { db } = makeEnv(t);
	const now = Date.now(), bili = 'bili:30303', web = 'owner:master';
	const clock = { now: () => now, getRoleDateParts: () => ({ dateStr: '2026-12-18', hour: 12 }) };
	const p = { enabled: true, activeHours: [0, 24],
		targets: { masterPrivateChannelId: web, selfGroupChannelIds: [web, bili, TARGET] } };
	const config = { proactive: p, bili: { enabled: true, masterUid: '30303' } };
	const calls = [];
	const life = new LifeEngine({
		db, clock, getConfig: () => config, deliver: (channel, reason, meta) => {
			calls.push([channel, reason]);
			meta.receipt = 'unknown';
			return false;
		}
	});
	const add = db.prepare("INSERT INTO pending(owner_id, channel, channel_id, due_at, reason, created_at, origin) VALUES (?,?,?,?,?,?,'user')");
	// A disabled account's older backlog cannot hide the available target.
	for (let i = 0; i < 51; ++i) add.run('user:master', 'qq-private', TARGET, now - 1, '旧 QQ 待办', now);
	for (const [source, channel] of [['dsh', web], ['bili-private', bili]])
		add.run('user:master', source, channel, now, '确认时间', now);
	add.run('user:other', 'bili-private', bili, now, '别人的待办', now);
	assert.equal(life.masterChannel(p), '');
	assert.equal(life.nextPendingVirtualDelay(), null);
	assert.equal(await life.flushDue(p), false);
	config.bili.proactive = true;
	config.bili.enabled = false;
	assert.equal(await life.flushDue(p), false);
	config.bili.enabled = true;
	config.bili.masterUid = '40404';
	assert.equal(await life.flushDue(p), false);
	assert.deepEqual(calls, []);
	config.bili.masterUid = '30303';
	assert.equal(life.nextPendingVirtualDelay(), 0);
	assert.equal(await life.flushDue(p), true);
	assert.deepEqual(calls, [[bili, '确认时间']]);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pending WHERE status='pending' AND attempts=0").get().n, 53);
	assert.equal(db.prepare("SELECT channel_id FROM pending WHERE status='unknown'").get().channel_id, bili);
	assert.equal(life.nextPendingVirtualDelay(), null);
});

test('an overnight timer and a live delay change cannot reuse an obsolete deadline', t => {
	const { db } = makeEnv(t);
	const config = defaultProactiveCfg();
	const evening = Date.parse('2026-12-18T22:30:00+08:00');
	const morning = Date.parse('2026-12-19T08:00:00+08:00');
	const check = now => evaluateCasualDue({ db, proactiveCfg: config, channelId: TARGET, now, random: () => 0 });
	setKv(db, 'proactive.idleStreak', { lastReplyAt: evening });
	assert.equal(check(evening).nextDueAt, evening + 75 * MINUTE);
	assert.equal(check(morning).nextDueAt, morning + 35 * MINUTE);
	assert.equal(check(morning + MINUTE).nextDueAt, morning + 35 * MINUTE);
	setKv(db, 'proactive.idleStreak', { lastReplyAt: morning });
	assert.equal(check(morning + MINUTE).nextDueAt, morning + 75 * MINUTE);
	config.casual.minIdleMinutes = 120;
	assert.equal(check(morning + 76 * MINUTE).nextDueAt, morning + 120 * MINUTE);
});

test('a pre-dawn mute covers today and stale backfill cannot undo unanswered limits', t => {
	const { db } = makeEnv(t);
	const config = defaultProactiveCfg();
	const now = Date.parse('2026-12-19T01:00:00+08:00');
	settleCasualAttempt(db, 'sent', { now: now - 4 * HOUR });
	noteOwnerCasualInteraction(db, now - 5 * HOUR);
	assert.equal(casualStatusSnapshot(db, config, now).unanswered, 1);
	assert.equal(handleCasualMuteCommand(db, '今天别主动找我了', config, now), true);
	const until = Date.parse('2026-12-20T08:00:00+08:00');
	assert.equal(casualStatusSnapshot(db, config, now).mutedUntil, until);
	assert.equal(evaluateCasualDue({ db, proactiveCfg: config, channelId: TARGET, now: now + 11 * HOUR }).reason, 'muted');
	assert.equal(casualStatusSnapshot(db, config, until).mutedUntil, 0);
});

test('no invented deadline before first owner activity, topic preference differs from a full pause', t => {
	const { db } = makeEnv(t);
	const cfg = defaultProactiveCfg();
	const now = Date.parse('2026-12-18T14:00:00+08:00');
	const probe = at => evaluateCasualDue({ db, proactiveCfg: cfg, channelId: TARGET, now: at, random: () => 0 });
	const life = new LifeEngine({ db, clock: { now: () => now }, getConfig: () => ({ proactive: cfg }) });
	life.restoreInteractions();
	assert.equal(getKv(db, 'proactive.idleStreak').lastReplyAt, 0);
	for (const offset of [0, 15, 180]) {
		assert.equal(probe(now + offset * MINUTE).reason, 'no_owner_activity');
		assert.equal(casualStatusSnapshot(db, cfg, now + offset * MINUTE).nextDueAt, null);
	}
	assert.equal(getKv(db, 'proactive.casual', null), null);
	setKv(db, 'proactive.idleStreak', { lastReplyAt: now - 3 * HOUR });
	noteTopicPreference(db, '别再提香菜了', TARGET, now);
	assert.equal(probe(now).due, true);
	assert.equal(casualStatusSnapshot(db, cfg, now).mutedUntil, 0);
	noteTopicPreference(db, '等我自己说', TARGET, now);
	assert.equal(probe(now).reason, 'muted');
	assert.equal(casualStatusSnapshot(db, cfg, now).mutedUntil, Number.MAX_SAFE_INTEGER);
	noteTopicPreference(db, '恢复主动找我', TARGET, now);
	assert.equal(probe(now).due, true);
});

test('explicit failed and skipped morning receipts cannot postpone casual chat', t => {
	const { db, fishDir } = makeEnv(t);
	const now = Date.parse('2026-12-18T11:00:00+08:00');
	const dir = join(fishDir, 'morning-receipts');
	mkdirSync(dir, { recursive: true });
	const file = join(dir, '20261218-' + 'c'.repeat(64) + '.json');
	setKv(db, 'proactive.idleStreak', { lastReplyAt: now - 3 * HOUR });
	for (const status of ['skipped', 'failed', 'pending', 'sent']) {
		writeFileSync(file, JSON.stringify({ status, at: new Date(now - MINUTE).toISOString() }));
		const reserved = ['pending', 'sent'].includes(status);
		assert.equal(recentMorningReceiptAt(fishDir, now), reserved ? now - MINUTE : 0);
		assert.equal(evaluateCasualDue({ db, proactiveCfg: defaultProactiveCfg(), channelId: TARGET,
			now, homeDir: fishDir }).due, !reserved);
	}
	writeFileSync(file, '{');
	assert.ok(recentMorningReceiptAt(fishDir, now) > 0);
});

test('observation-only bedroom sensors remain out of the casual prompt', t => {
	const { db, home } = makeEnv(t);
	const now = Date.parse('2026-12-18T11:00:00+08:00');
	const twinPath = join(home, 'snapshot.json');
	writeFileSync(twinPath, JSON.stringify({ generated_at: now / 1000, sensors: { temp_c: { status: 'recent', value: 33.4 } } }));
	const built = buildCasualPrompt({ db, now, twinPath });
	assert.doesNotMatch(built.prompt, /33\.4|实测室温/);
	assert.deepEqual(built.angleKeys, []);
});

test('avoidance guards: morning draw (60m), QQ reminder (15m), share (60m), reverse share block, and verbal mute', (t) => {
	const { db, fishDir } = makeEnv(t);
	const outbox = new Outbox({ db });
	t.after(() => outbox.stop());
	const pCfg = defaultProactiveCfg();
	const now = Date.parse('2026-12-18T09:10:00+08:00');
	setKv(db, 'proactive.idleStreak', { count: 0, lastReplyAt: now - 3 * HOUR, lastAttemptAt: 0 });

	// 1. Morning draw receipt 40 min ago -> blocked until 60 min after
	const receiptDir = join(fishDir, 'morning-receipts');
	mkdirSync(receiptDir, { recursive: true });
	const digest = createHash('sha256').update('img').digest('hex');
	writeFileSync(join(receiptDir, `20261218-${digest}.json`), JSON.stringify({ status: 'sent', at: '2026-12-18T08:30:00+08:00', messageId: 'm1' }));
	const mBlocked = evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now, homeDir: fishDir });
	assert.equal(mBlocked.due, false);
	assert.equal(mBlocked.reason, 'recent_morning');

	// At 09:35 (65 min after morning draw) -> morning guard passes
	const afterMorning = Date.parse('2026-12-18T09:35:00+08:00');
	// 2. QQ reminder within 15 min -> blocked
	outbox.enqueue({ channelId: TARGET, text: '提醒', segs: [], meta: { kind: 'qq-reminder' } });
	db.prepare("UPDATE outbox SET status = 'sent', created_at = ?").run(afterMorning - 5 * MINUTE);
	assert.equal(evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: afterMorning, homeDir: fishDir }).reason, 'recent_reminder');

	// 3. After reminder ages out (>15m), video share within 60 min -> blocked
	const later = afterMorning + 20 * MINUTE;
	db.prepare("INSERT INTO pending(character_id, owner_id, channel, channel_id, due_at, reason, status, created_at, origin, receipt_real_at) VALUES('feiyu','user:master','qq-private',?,?,?,'done',?,'share',?)")
		.run(TARGET, later, '好玩的视频', later - 10 * MINUTE, later - 10 * MINUTE);
	assert.equal(evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: later, homeDir: fishDir }).reason, 'recent_share');

	// 4. Reverse direction: after casual bubble sent, shareBlockReason defers video share for 60 min
	const shareNow = later + 2 * HOUR;
	settleCasualAttempt(db, 'sent', { now: shareNow - 20 * MINUTE });
	const bvid = 'BV1234567890';
	db.prepare('INSERT INTO bili_seen(bvid, title, impression, seen_at, seen_real_at, skipped) VALUES(?,?,?,?,?,0)')
		.run(bvid, '猫猫翻跟头', '笑死我了', shareNow, shareNow - 10 * MINUTE);
	const fullCfg = { masterQqUin: '12345', qq: { enabled: true }, bili: { enabled: true, browse: { enabled: true, share: true } }, proactive: pCfg };
	const blockMsg = shareBlockReason(db, {
		id: 999, channel_id: TARGET, share_url: `https://www.bilibili.com/video/${bvid}`,
		share_seen_real: shareNow - 10 * MINUTE, share_owner_at: now - 3 * HOUR
	}, fullCfg, shareNow);
	assert.match(blockMsg, /刚主动冒泡过/);

	// 5. Verbal mute & resume
	assert.equal(handleCasualMuteCommand(db, '今天别主动找我了', pCfg, shareNow), true);
	noteTopicPreference(db, '今天别主动找我了', TARGET, shareNow);
	assert.equal(evaluateCasualDue({ db, proactiveCfg: pCfg, channelId: TARGET, now: shareNow + 3 * HOUR, homeDir: fishDir }).reason, 'muted');
	assert.match(shareBlockReason(db, {
		id: 999, channel_id: TARGET, share_url: 'https://www.bilibili.com/video/' + bvid,
		share_seen_real: shareNow - 10 * MINUTE, share_owner_at: now - 3 * HOUR
	}, fullCfg, shareNow + 90 * MINUTE), /暂停/);
	assert.equal(handleCasualMuteCommand(db, '恢复主动找我', pCfg, shareNow + 3 * HOUR), true);
	assert.equal(casualStatusSnapshot(db, pCfg, shareNow + 3 * HOUR).mutedUntil, 0);
});

test('buildCasualPrompt grounds real diary/video clues, respects topic mutes, and includes anti-fabrication rules', (t) => {
	const { db } = makeEnv(t);
	const now = Date.parse('2026-12-18T14:30:00+08:00');
	setKv(db, 'diary.topics', {
		date: '2026-12-17', at: now - 12 * HOUR,
		items: [
			{ who: '主人', ownerId: 'user:master', topic: '想吐槽一下昨天那个猫耳耳机' },
			{ who: '主人', ownerId: 'user:master', topic: '香菜味薯片好怪' }
		]
	});
	noteTopicPreference(db, '别再提香菜了', TARGET, now);
	db.prepare('INSERT INTO bili_seen(bvid, title, impression, seen_at, seen_real_at, skipped) VALUES(?,?,?,?,?,0)')
		.run('BV0000000001', '猫咪踩键盘', '一爪子把文档关了', now, now - 2 * HOUR);

	const built = buildCasualPrompt({ db, now, virtualNow: now, ownerId: 'user:master', idleMinutes: 95, unanswered: 0 });
	assert.match(built.prompt, /猫耳耳机/);
	assert.doesNotMatch(built.prompt, /香菜/);
	assert.match(built.prompt, /猫咪踩键盘/);
	assert.match(built.prompt, /严禁编造出门/);
	assert.match(built.prompt, /不要催起床/);
	assert.match(built.prompt, /\[不回\]/);
	assert.ok(built.angleKeys.includes('diary:2026-12-17:0'));
	assert.ok(built.angleKeys.includes('bili:BV0000000001'));

	// Re-building with those angleKeys already used falls back cleanly to pure banter
	const banter = buildCasualPrompt({ db, now, virtualNow: now, ownerId: 'user:master', idleMinutes: 150, unanswered: 1, recentAngles: built.angleKeys });
	assert.match(banter.prompt, /随便瞎扯两句/);
	assert.match(banter.prompt, /上一条冒泡他还没回/);
});

function makeTurnEnv(t, time) {
	const { home, fishDir, db } = makeEnv(t);
	const prevNow = Date.now;
	const sim = { sendMode: 'ok', beginTurnArg: null, injectHumanMidTurn: false, nextReply: '下午犯困了，你这会儿在摸鱼吗' };
	Date.now = time;
	t.after(() => { Date.now = prevNow; });

	const clock = { now: time, getRoleDateParts: () => ({ dateStr: '2026-12-18', hour: 11, minute: 0 }), toRealIntervalMs: (n) => n };
	const cfg = {
		masterQqUin: '12345',
		qq: { enabled: true },
		proactive: defaultProactiveCfg(),
		behavior: {}
	};
	let msgSeq = 0;
	const sentLog = [];
	const channel = {
		connected: true,
		async send(channelId, segs) {
			sentLog.push({ channelId, segs });
			if (sim.sendMode === 'retry') throw new Error('retcode 1200');
			if (sim.sendMode === 'empty') return '';
			if (sim.sendMode === 'timeout') throw new Error('timeout');
			return String(++msgSeq);
		}
	};
	const gateway = new ChatGateway({
		ctx: { provide() {} }, db, clock, getConfig: () => cfg, channel,
		soul: {
			journalOut() {},
			beginTurn(_id, arg) { sim.beginTurnArg = arg; },
			nowLabel: () => '2026-12-18 11:00',
			recallInfo: () => ({ memories: [] })
		}
	});
	t.after(() => gateway.outbox.stop());

	const E = (type, data) => gateway.onSessionEvent({ id: 'sess-owner' }, { type, data });
	gateway.ensureSession = async () => ({
		id: 'sess-owner',
		async followup(msg) {
			// Verify verifiedCasualProactive is live during the turn and grants lover relationship without human/tool authority
			assert.equal(gateway.verifiedCasualProactive('sess-owner', msg.id), true);
			const claim = claimOwnerAudience(undefined, 1, msg, TARGET, (ch) => ch === TARGET);
			assert.equal(claim.audience, TARGET);
			assert.equal(claim.human, false);
			assert.equal(useOwnerRelationship({ name: '昭玥', ownerRelationship: 'longterm-partner' }, claim.audience, {
				channel: 'qq-private', channelId: TARGET, speakers: [{ ownerId: 'user:master' }]
			}), true);

			E('user/message', { message: msg });
			if (sim.injectHumanMidTurn) {
				E('user/message', { message: { id: 'qq-human-1', source: { kind: SOURCE_QQ, channelId: TARGET, chatType: 'private', userId: '12345' } } });
			}
			E('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: sim.nextReply }] } });
			E('turn/end', { reason: { kind: 'completed' } });
		}
	});
	gateway.applyChatModelFor = async () => {};
	gateway.bound.set('sess-owner', insertChatSession(db, {
		channel: 'hub', channelId: 'owner:master', title: '主人', sessionId: 'sess-owner', workspacePath: home, nowMs: time()
	}));
	gateway.moodOf = () => ({});
	gateway.replyChannelFor = () => TARGET;
	gateway.firstDelay = () => 0;
	gateway.sleepAbortable = async () => true;
	gateway.cleanOut = (s) => s;
	gateway.moodPick = () => [];

	const life = new LifeEngine({
		db, clock, getConfig: () => cfg,
		deliver: (...args) => gateway.triggerProactive(...args),
		casualBlocked: (ch) => isCasualChannelBusy(gateway, ch),
		casualHomeDir: () => fishDir
	});
	t.after(() => life.stop());

	// Seed last reply 2.5h ago
	life.noteInteraction('user:master', time() - 150 * MINUTE);
	return { home, db, clock, cfg, sentLog, channel, gateway, life, sim };
}

for (const result of ['ok', 'reject-second', 'timeout-first']) {
	test('a multi-paragraph delivery costs one attempt even with ' + result, async t => {
		let now = Date.parse('2026-12-18T11:00:00+08:00');
		const { db, cfg, life, gateway, sim, channel } = makeTurnEnv(t, () => now);
		sim.nextReply = '这一句先说\n\n然后是第二句';
		let sends = 0;
		const first = now;
		let reserved;
		channel.send = async () => {
			sends++;
			if (sends === 1) {
				reserved = getKv(db, 'proactive.casual').pendingSend;
				now += 100;
				if (result === 'timeout-first') throw new Error('timeout');
			} else if (result === 'reject-second') throw new Error('retcode 1200');
			return String(sends);
		};
		const ok = await life.maybeCasualProactive(now, () => 0);
		assert.equal(ok, result !== 'timeout-first');
		assert.equal(sends, result === 'timeout-first' ? 1 : 2);
		assert.equal(reserved.receipt, 'unknown');
		assert.equal(reserved.at, first);
		assert.equal(JSON.stringify(reserved).includes('这一句'), false);
		assert.equal(getKv(db, 'proactive.casual').pendingSend, null);
		// Late cleanup for an already finalized send must not bill twice.
		settleCasualAttempt(db, 'unknown', { now, sendId: reserved.id });
		const snap = casualStatusSnapshot(db, cfg.proactive, now);
		assert.equal(snap.lastSentAt, first);
		assert.equal(snap.sentToday, 1);
		assert.equal(snap.unanswered, 1);
		assert.equal(snap.lastReceipt, ok ? 'sent' : 'unknown');
		assert.equal(gateway.outbox.size(), 0);
	});
}

for (const when of ['before', 'sending', 'between', 'sending-close', 'between-close', 'next-day']) {
	test('stop during casual delivery counts exactly once at ' + when, async t => {
		let now = Date.parse('2026-12-18T11:00:00+08:00');
		const { db, clock, cfg, channel, gateway, life, sim } = makeTurnEnv(t, () => now);
		sim.nextReply = '刚想起了一个笑话\n\n过来戳一下';
		let sends = 0;
		let waits = 0;
		function stop() {
			gateway.stop();
			life.stop();
			if (when.endsWith('close') || when === 'next-day') db.close();
		}
		channel.send = async () => {
			sends++;
			if (when.startsWith('sending')) stop();
			return 'first';
		};
		gateway.sleepAbortable = async () => {
			waits++;
			if ((when === 'before' && waits === 1) || waits === 2) {
				stop();
				return false;
			}
			return true;
		};
		await life.maybeCasualProactive(now, () => 0);
		assert.equal(sends, when === 'before' ? 0 : 1);
		const first = now;
		now += when === 'next-day' ? DAY : MINUTE;
		const restored = db.isOpen ? db : openDatabase();
		if (restored !== db) t.after(() => restored.close());
		for (let n = 0; n < 2; n++) {
			const engine = new LifeEngine({ db: restored, clock, getConfig: () => cfg });
			engine.start();
			engine.stop();
			const snap = casualStatusSnapshot(restored, cfg.proactive, now);
			assert.equal(getKv(restored, 'proactive.casual').pendingSend, null);
			assert.equal(snap.sentToday, when === 'next-day' ? 0 : sends);
			assert.equal(snap.unanswered, sends);
			if (sends) {
				assert.equal(snap.lastReceipt, when.startsWith('sending') ? 'unknown' : 'sent');
				assert.equal(snap.lastSentAt, first);
			}
		}
	});
}

test('end-to-end casual turn receipts (sent, silent, interrupted, failed, unknown) and owner relationship scope', async (t) => {
	let now = Date.parse('2026-12-18T11:00:00+08:00');
	const { home, db, cfg, sentLog, gateway, life, sim } = makeTurnEnv(t, () => now);

	// Human activity while preparing the model owns the session. Do not even begin the casual turn.
	gateway.applyChatModelFor = async () => { gateway.inbound.batches.set(TARGET, {}); };
	const interrupted = { origin: 'casual', ownerAt: now - 150 * MINUTE };
	assert.equal(await gateway.triggerProactive(TARGET, 'idle', interrupted), false);
	assert.equal(interrupted.receipt, 'interrupted');
	assert.equal(sim.beginTurnArg, null);
	assert.equal(sentLog.length, 0);
	gateway.inbound.batches.delete(TARGET);
	gateway.applyChatModelFor = async () => {};

	// 1. Model outputs [不回] -> silent, does not burn daily quota or unanswered streak
	sim.nextReply = '[不回]';
	assert.equal(await life.maybeCasualProactive(now, () => 0.5), false);
	let snap = casualStatusSnapshot(db, cfg.proactive, now);
	assert.equal(snap.sentToday, 0);
	assert.equal(snap.unanswered, 0);
	assert.equal(snap.lastReceipt, 'silent');
	assert.equal(sentLog.length, 0);

	// 2. After silent cooldown (75m), normal send -> confirmed sent, activeCasual cleaned up
	now += 80 * MINUTE;
	sim.nextReply = '刚发了会儿呆，突然想过来戳你一下';
	assert.equal(await life.maybeCasualProactive(now, () => 0.5), true);
	assert.equal(gateway.verifiedCasualProactive('sess-owner', sim.beginTurnArg.casualProactiveId), false);
	snap = casualStatusSnapshot(db, cfg.proactive, now);
	assert.equal(snap.sentToday, 1);
	assert.equal(snap.unanswered, 1);
	assert.equal(snap.lastReceipt, 'sent');
	assert.equal(sentLog.length, 1);

	// 3. Retryable error -> failed, NOT queued in outbox, does NOT increment sentToday/unanswered
	now += 160 * MINUTE;
	sim.sendMode = 'retry';
	assert.equal(await life.maybeCasualProactive(now, () => 0.5), false);
	assert.equal(gateway.outbox.size(), 0);
	snap = casualStatusSnapshot(db, cfg.proactive, now);
	assert.equal(snap.sentToday, 1);
	assert.equal(snap.unanswered, 1);
	assert.equal(snap.lastReceipt, 'failed');

	// 4. Owner interrupts mid-turn -> interrupted, does NOT increment sentToday/unanswered
	now += 35 * MINUTE;
	sim.sendMode = 'ok';
	sim.injectHumanMidTurn = true;
	assert.equal(await life.maybeCasualProactive(now, () => 0.5), false);
	snap = casualStatusSnapshot(db, cfg.proactive, now);
	assert.equal(snap.sentToday, 1);
	assert.equal(snap.unanswered, 1);
	assert.equal(snap.lastReceipt, 'interrupted');

	// 5. Empty receipt (uncertain) -> unknown, conservatively increments sentToday & unanswered (hitting 2 -> stops)
	now += 20 * MINUTE;
	sim.injectHumanMidTurn = false;
	sim.sendMode = 'empty';
	assert.equal(await life.maybeCasualProactive(now, () => 0.5), false);
	snap = casualStatusSnapshot(db, cfg.proactive, now);
	assert.equal(snap.sentToday, 2);
	assert.equal(snap.unanswered, 2);
	assert.equal(snap.lastReceipt, 'unknown');

	// The gateway must check live policy after waiting and before every individual send.
	now += 5 * MINUTE;
	life.noteInteraction('user:master', now);
	now += 120 * MINUTE;
	sim.sendMode = 'ok';
	sentLog.length = 0;
	gateway.sleepAbortable = async () => { cfg.proactive.casual.enabled = false; return true; };
	assert.equal(await life.maybeCasualProactive(now, () => 0), false);
	assert.equal(sentLog.length, 0);
	assert.equal(casualStatusSnapshot(db, cfg.proactive, now).lastReceipt, 'interrupted');

	cfg.proactive.casual.enabled = true;
	now += 30 * MINUTE;
	let waits = 0;
	sim.nextReply = '突然想起一个笑话\n\n你也太可爱了吧';
	gateway.sleepAbortable = async () => {
		if (++waits === 2) {
			life.noteInteraction('user:master', ++now);
			handleCasualMuteCommand(db, '今天别主动找我了', cfg.proactive, now);
		}
		return true;
	};
	assert.equal(await life.maybeCasualProactive(now, () => 0), true);
	assert.equal(waits, 2);
	assert.equal(sentLog.length, 1);
	assert.equal(gateway.outbox.size(), 0);
	assert.equal(casualStatusSnapshot(db, cfg.proactive, now).sentToday, 3);
	assert.equal(casualStatusSnapshot(db, cfg.proactive, now).unanswered, 0, 'owner already answered the first segment');

	// A new active row may take over the same private channel while we type.
	handleCasualMuteCommand(db, '恢复主动找我', cfg.proactive, now);
	now += 185 * MINUTE;
	sentLog.length = 0;
	sim.nextReply = '突然想起一件事';
	gateway.sleepAbortable = async () => {
		insertChatSession(db, { channel: 'hub', channelId: 'owner:master', sessionId: 'new-owner', workspacePath: home, nowMs: now });
		return true;
	};
	assert.equal(await life.maybeCasualProactive(now, () => 0), false);
	assert.equal(sentLog.length, 0);
	assert.equal(casualStatusSnapshot(db, cfg.proactive, now).lastReceipt, 'interrupted');
});

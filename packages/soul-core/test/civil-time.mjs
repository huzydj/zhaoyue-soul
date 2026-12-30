import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { civilDate, dayStart, shiftDate, localInstant, localTimeZone, roleTimeZone, validTimeZone, wallTimeMs } from '../lib/civil-time.js';
import { VirtualClock } from '../lib/clock.js';
import { shanghaiParts, nextCasualWindowStart } from '../lib/casual-proactive.js';
import { windowFor } from '../lib/routine-engine.js';
import { roomTimeDenial, resolveRoomScheduleTime, spokenRoomTime } from '../lib/room-reminder-time.js';
import { shanghaiDayStart } from '../lib/browse-history.js';
import { getKv } from '../lib/storage/kv.js';
import { openDatabase } from '../lib/db.js';
import { insertMemory, nextBirthday, relTime } from '../lib/soul-memory.js';
import { parseTime } from '../lib/history-import.js';
import { weekStart, WeeklyCompressor } from '../lib/weekly.js';
import { moodDayOf } from '../lib/mood-guard.js';
import { ModelUsage } from '../lib/model-usage.js';
import { VoiceService } from '../lib/voice.js';

function env(t, key, value) {
	const old = process.env[key];
	t.after(() => {
		if (old === undefined) delete process.env[key];
		else process.env[key] = old;
	});
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function zones(t, real, role) {
	env(t, 'ZHAOYUE_TIME_ZONE', real);
	env(t, 'ZHAOYUE_ROLE_TIME_ZONE', role);
}

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), 'soul-calendar-'));
	env(t, 'DSH_HOME', home);
	const db = openDatabase();
	t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
	return db;
}

const NY = 'America/New_York';
const at = Date.parse;
const HOUR = 3_600_000;

test('Shanghai defaults and explicit role time preserve virtual speed, offset and edge dates', t => {
	zones(t);
	const base = at('2026-06-28T16:30:00Z');
	let real = base;
	t.mock.method(Date, 'now', () => real);
	const clock = new VirtualClock(3, base + HOUR);
	assert.equal(localTimeZone(), 'Asia/Shanghai');
	assert.equal(roleTimeZone(), 'Asia/Shanghai');
	assert.equal(weekStart(base), at('2026-06-28T16:00:00Z'));
	assert.deepEqual(clock.getRoleDateParts(), { dateStr:'2026-06-29', hour:1, minute:30 });
	real += HOUR;
	assert.equal(clock.now(), base + 4 * HOUR);
	process.env.ZHAOYUE_TIME_ZONE = NY;
	assert.equal(roleTimeZone(), NY);
	assert.equal(shanghaiParts(base).date, '2026-06-28');
	process.env.ZHAOYUE_ROLE_TIME_ZONE = 'Asia/Kathmandu';
	assert.deepEqual(clock.getRoleDateParts(), { dateStr:'2026-06-29', hour:2, minute:15 });
	assert.equal(moodDayOf(clock.now()), '2026-06-29');
	assert.equal(nextBirthday('6月29日', clock.now()), at('2026-06-29T03:15:00Z'));
	assert.equal(localInstant('2026-06-29T09:00:00'), at('2026-06-29T13:00:00Z'));
	assert.equal(localInstant('2026-06-29T09:00:00+08:00'), at('2026-06-29T01:00:00Z'));
	assert.equal(parseTime('2026-06-29 09:00:00'), at('2026-06-29T13:00:00Z'));
	assert.equal(parseTime('2026-06-29T09:00:00Z'), at('2026-06-29T09:00:00Z'));
});

test('invalid explicit zones cannot silently move calendar boundaries', t => {
	zones(t, 'Etc/UTC');
	for (const z of ['UTC', 'Asia/Shanghai', NY, 'Australia/Lord_Howe', 'Etc/GMT+7']) assert.ok(validTimeZone(z));
	for (const z of [null, 1, {}, '', ' UTC', 'CST', '+08:00', 'UTC+8', 'Mars/Olympus', 'Asia/Shanghai\n']) {
		assert.equal(validTimeZone(z), false);
	}
	process.env.ZHAOYUE_ROLE_TIME_ZONE = 'Mars/Olympus';
	assert.throws(roleTimeZone, /ZHAOYUE_ROLE_TIME_ZONE/);
	process.env.ZHAOYUE_TIME_ZONE = '';
	assert.throws(localTimeZone, /ZHAOYUE_TIME_ZONE/);
});

test('spring and autumn dates use wall calendars for browsing, routines, pauses and owner labels', t => {
	zones(t, NY);
	for (const [date, hours] of [['2026-03-08',23], ['2026-11-01',25]]) {
		const start = dayStart(date);
		const next = dayStart(shiftDate(date, 1));
		assert.equal(next - start, hours * HOUR);
		assert.equal(shanghaiDayStart('昨天', next), start);
		assert.equal(shanghaiDayStart('今天', next - 1), start);
		assert.equal(relTime(start, next), '昨天');
		assert.equal(nextCasualWindowStart({hours:[8,22]}, start + 1), next + 8 * HOUR);
	}
	assert.equal(shanghaiDayStart('2026-02-30', Date.now()), null);
	const cfg = { eveningWinddown:{ enabled:true, start:'22:00', end:'02:00' } };
	assert.equal(windowFor(cfg, 'eveningWinddown', at('2026-03-09T04:30:00Z')).serviceDate, '2026-03-08');
	const early = windowFor(cfg, 'eveningWinddown', at('2026-11-01T05:30:00Z'));
	const late = windowFor(cfg, 'eveningWinddown', at('2026-11-01T06:30:00Z'));
	assert.equal(early.occKey, late.occKey);
});

test('room reminders reject missing/repeated wall times, accept explicit offsets, and preserve elapsed durations', t => {
	zones(t, NY, 'Asia/Shanghai');
	const before = at('2026-03-08T06:30:00Z');
	const resolve = at => resolveRoomScheduleTime({ at }, before, before);
	for (const [date,time] of [['2026-03-08','02:30'],['2026-11-01','01:30']]) {
		assert.equal(wallTimeMs(date,time),null);
		assert.match(resolve({date,time,time_zone:NY}).error,/不存在或重复/);
		assert.ok(spokenRoomTime(date + ' ' + time, before).error);
	}
	assert.equal(resolve({date:'2026-03-08',time:'03:30',time_zone:NY}).target,before + HOUR);
	assert.equal(resolve('2026-11-01T01:30:00-05:00').target - resolve('2026-11-01T01:30:00-04:00').target,HOUR);
	assert.ok(resolve({ date:'2026-03-09',time:'08:30',time_zone:'Mars/Olympus' }).error);
	assert.equal(resolveRoomScheduleTime({after_seconds:3600}, before, before).target,before + HOUR);
	assert.equal(spokenRoomTime('一小时后提醒我',before).target,before + HOUR);
	const tomorrow = spokenRoomTime('明天早上八点提醒我',before);
	assert.equal(tomorrow.target,at('2026-03-09T12:00:00Z'));
	assert.equal(roomTimeDenial(tomorrow,{at:'2026-03-09T08:00:00-04:00'},before),undefined);
	assert.ok(roomTimeDenial(tomorrow,{at:'2026-03-09T08:00:00-05:00'},before));
	assert.ok(spokenRoomTime('北京时间明天早上八点提醒我',before).error);
});

test('weekly compression uses a complete role week and dates every row in that zone', async t => {
	zones(t, 'UTC', NY);
	const db = fixture(t);
	const end = at('2026-11-02T05:00:00Z');
	assert.equal(weekStart(end), end);
	assert.equal(end - weekStart(end - 1), 169 * HOUR);
	for (const [ms,content] of [[end - 169*HOUR,'周一开头'],[end - 1,'周日最后'],[end,'下周再看']]) {
		insertMemory(db,null,{ownerId:'self',channel:'self',channelId:'',kind:'fact',content},ms);
	}
	let prompt;
	const weekly = new WeeklyCompressor({ db, clock:{now:()=>end + 1}, getConfig:()=>({}),
		callLlm: async (_prompt,opts) => { prompt = opts.userPrompt; return '本周测试'; } });
	const result = await weekly.runOne();
	assert.equal(result.count,2);
	assert.match(prompt,/2026-10-26 至 2026-11-01/);
	assert.match(prompt,/2026-11-01 周日最后/);
	assert.doesNotMatch(prompt,/下周再看/);
	assert.equal(db.prepare('SELECT created_at FROM memory WHERE id=?').get(result.id).created_at,end - 1);
});

test('application quotas and cost estimates use real calendar days, independent of the role clock', t => {
	zones(t, NY, 'Asia/Shanghai');
	const db = fixture(t);
	let now = at('2026-03-09T03:59:59Z');
	t.mock.method(Date, 'now', () => now);
	const voice = new VoiceService({ db,getConfig:()=>({ttsPerDay:3}) });
	const usage = new ModelUsage({db,getConfig:()=>({}),log:assert.fail});
	voice.count('tts');
	usage.record('browse','fixture','api','fixture',{inputTokens:1,outputTokens:1});
	assert.equal(getKv(db,'voice.count.2026-03-08').tts,1);
	assert.equal(voice.quotaLeft('tts'),2);
	now += 1000;
	assert.equal(civilDate(now), '2026-03-09');
	assert.equal(voice.quotaLeft('tts'),3);
	assert.deepEqual(usage.usage(3).daily.map(d => [d.day,d.calls]), [['2026-03-07',0],['2026-03-08',1],['2026-03-09',0]]);
});

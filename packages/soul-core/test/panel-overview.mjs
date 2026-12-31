import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { openDatabase } from '../lib/db.js';
import { setKv } from '../lib/storage/kv.js';
import { buildLiveSnapshot, createHostReader } from '../lib/panel/host.js';
import { emitOwnerStep, noteOwnerSiwcWire, consumeOwnerSiwcDelta } from '../lib/owner-metric.js';
import { measureCompanionRequest } from '../lib/companion-metric.js';
import { panelOverview } from '../lib/panel/overview.js';

const at = Date.parse('2026-01-06T12:00:00+08:00');
const iso = n => new Date(n).toISOString();
const day = 86400_000;
const privateMarker = 'DO_NOT_SHOW_FIXTURE';
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'fish-dashboard-'));
	const prev = process.env.DSH_HOME;
	process.env.DSH_HOME = join(root, 'state');
	t.after(() => {
		if (prev === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prev;
		rmSync(root, { recursive: true, force: true });
	});
	function put(name, content) {
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
		return path;
	}
	const units = { room: 'demo-voice.service', backup: 'demo-backup.timer', healthJob: 'demo-health.service' };
	const read = (options = {}) => createHostReader({ root, units, query: async () => '', now: () => at, ...options });
	return { root, put, read };
}

test('cache windows are independently validated, recomputed and limited to the three aggregate channels', async t => {
	const { put, read } = fixture(t);
	const stats = { calls: 7, usageCalls: 6, cacheHits: 2, cacheReadTokens: 100, inputTokens: 300, cacheReadPct: 99,
		firstTextMs: { n: 5, p50: 252.6 }, text: privateMarker };
	const window = { since: iso(at-day), until: iso(at), total: stats,
		byChannel: { qq: stats, room: { ...stats, cacheReadTokens: 301 },
			desktop: { ...stats, calls: 0, usageCalls: 0, cacheHits: 0, inputTokens: 0, cacheReadTokens: 0 },
			other: privateMarker } };
	const path = 'state/channel-cache/latest.json';
	put(path, { last24h: window, sinceDeployment: { ...window, since: iso(at - 2 * day), until: iso(at - 3600_000) } });
	const state = await read()();
	assert.doesNotMatch(JSON.stringify(state), /DO_NOT_SHOW_FIXTURE/);
	const { sinceDeployment, last24h } = state.cache;
	assert.equal(last24h.total.cacheReadPct, 33.33);
	assert.equal(last24h.byChannel.qq.firstTextMs, 253);
	assert.equal(last24h.byChannel.room, null);
	assert.equal(last24h.byChannel.desktop.cacheReadPct, null);
	assert.equal(last24h.stale, false);
	assert.equal(sinceDeployment.stale, true);
	for (const invalid of [{ since: iso(at - 10) }, { until: iso(at + day) }, { total: { ...stats, cacheHits: 7 } }]) {
		put(path, { sinceDeployment: window, last24h: { ...window, ...invalid } });
		assert.equal((await read()()).cache.last24h, null);
	}
});

test('owner Bilibili phases are separate, reject invalid route totals and never pass raw fields',async t=>{
	const {put,read}=fixture(t);
	const base={calls:1,subscription:1,solApi:0,other:0,usageCalls:1,cacheHits:1,cacheReadTokens:70,inputTokens:100,text:privateMarker};
	const w={since:iso(at-day),until:iso(at),total:base,biliOwner:{first:base,next:{...base,subscription:0,solApi:1}}};
	const path='state/channel-cache/latest.json';
	put(path,{last24h:w});
	const x=(await read()()).cache.last24h;
	assert.equal(x.biliOwner.first.subscription,1);
	assert.equal(x.biliOwner.next.solApi,1);
	assert.equal(x.biliOwner.first.cacheReadPct,70);
	assert.equal(x.total.calls,1);
	assert.doesNotMatch(JSON.stringify(x),/DO_NOT_SHOW_FIXTURE/);
	w.biliOwner.first.other=1;
	put(path,{last24h:w});
	assert.equal((await read()()).cache.last24h.biliOwner,null);
});

test('missing, malformed, oversized and symlinked summaries stay unavailable without querying another DSH home', async t => {
	const { root, put, read } = fixture(t);
	assert.deepEqual(await createHostReader({ query: () => assert.fail() })(), {});
	assert.equal((await read()()).cache, null);
	const path = 'state/channel-cache/latest.json';
	put(path, '{');
	assert.equal((await read()()).cache, null);
	const total = { calls: 1, usageCalls: 1, cacheHits: 1, cacheReadTokens: 20, inputTokens: 20 };
	const valid = JSON.stringify({ last24h: { since: iso(at-day), until: iso(at), total } });
	put(path, valid + ' '.repeat(1024 * 1024));
	assert.equal((await read()()).cache, null);
	rmSync(join(root, path));
	symlinkSync(put('other', valid), join(root, path));
	assert.equal((await read()()).cache, null);
});

test('only a matching pair of local backup and receipt can show a completed destination', async t => {
	const { read, put } = fixture(t);
	const file = d => 'recovery/LOCAL/spool/fish-soul-2026-01-' + d + '.tar.gz.age';
	const hash = 'a'.repeat(64);
	const data = { captured_at: at/1000, sha256: hash, router: true, baidu: true, baidu_verified_sha256: hash,
		cold: true, room_screened: true, other: privateMarker };
	const archive = put(file('05'), 'fixture');
	utimesSync(archive, at/1000, at/1000);
	const write = patch => put(file('05') + '.json', { ...data, ...patch });
	write({});
	assert.deepEqual((await read()()).backup,
		{ valid: true, day: '2026-01-05', router: true, cold: true, cloud: 'verified', stale: false, capturedAt: at });
	write({ baidu_verified_sha256: 'b'.repeat(64) });
	assert.equal((await read()()).backup.cloud, 'mismatch');
	write({ baidu_pending_verification: true, cold_pending_verification: true });
	const pending = (await read()()).backup;
	assert.equal(pending.cloud, 'pending');
	assert.equal(pending.cold, false);
	write({ captured_at: at/1000 - 300 });
	assert.equal((await read()()).backup.valid, false);
	write({});
	put(file('06'), 'unfinished');
	assert.deepEqual((await read()()).backup, { day: '2026-01-06', valid: false });
});

test('room flags, timer and local Git refs have fixed names, types and no raw process arguments', async t => {
	const { read, put } = fixture(t);
	const revision = 'd'.repeat(40);
	for (const repo of ['', 'recovery/']) put(repo + '.git/HEAD', 'ref: refs/heads/main\n');
	put('.git/refs/heads/main', revision);
	put('recovery/.git/packed-refs', revision + ' refs/heads/main\n' + revision + ' refs/remotes/origin/main\n');
	let calls = 0;
	const unit = (name, extra) => `Id=${name}\nLoadState=loaded\nActiveState=active\n${extra}`;
	const reader = read({
		query: async () => {
			calls++;
			return [unit('demo-voice.service', 'MainPID=17'),
				unit('demo-backup.timer', 'NextElapseUSecRealtime=Tue 2026-01-06 23:15:00 CST'),
				unit(privateMarker, privateMarker)].join('\n\n');
		},
		command: async pid => {
			assert.equal(pid, '17');
			return ['python', '/test/assistant.py', 'serve', '--speaker-backend','eres2netv2','--array-channel','left',
				'--match-threshold','0.50','--follow-threshold','1.25','--extra',privateMarker].join('\0');
		}
	});
	const [state, again] = await Promise.all([reader(), reader()]);
	assert.equal(calls, 1);
	assert.equal(again, state);
	assert.equal(state.recovery.matchesTracking, true);
	assert.equal(state.project.matchesTracking, null);
	assert.equal(state.project.revision, revision.slice(0,10));
	assert.equal(state.services.backup.nextAt, Date.parse('2026-01-06T23:15:00+08:00'));
	assert.equal(state.services.room.settings.match, .5);
	assert.equal(state.services.room.settings.follow, null);
	assert.equal(state.services.room.settings.channel, 'left');
	assert.doesNotMatch(JSON.stringify(state), /DO_NOT_SHOW_FIXTURE|assistant\.py|MainPID|refs\//);
	const unavailable = await read({ query: async () => { throw Error(privateMarker); } })();
	assert.equal(unavailable.services, null);
	assert.deepEqual(unavailable.recovery, state.recovery);
});

test('morning report follows the registered addon, then standalone primary and legacy configuration', async t => {
	const { read, put } = fixture(t);
	put('state/storages/schedule.json', { tables:{ tasks:{ one:{ status:'active', record:{kind:'daily', id:'inline'} } } } });
	put('state/zhaoyue-draw.json', { morning: {scheduleId:'legacy'} });
	assert.equal((await read()()).morning.active, null);
	put('state/character-draw.json', { morning: {scheduleId:'inline'} });
	assert.equal((await read()()).morning.active, true);
	put('state/character-draw.json', { morning: {} });
	assert.equal((await read()()).morning, null);
	assert.equal((await read({morningScheduleId: () => 'inline'})()).morning.active, true);
});

test('an active morning plan does not stand in for a delivery, including at Shanghai midnight', async t => {
	const { read, put } = fixture(t);
	const start = Date.parse('2026-01-06T23:59:58+08:00');
	let now = start;
	const reader = read({ now: () => now });
	put('state/zhaoyue-draw.json', { morning: { scheduleId: privateMarker } });
	put('state/storages/schedule.json', { tables: { tasks: { task: {
		status: 'active', record: { kind:'daily', id: privateMarker, scheduledAt: iso(start + 3000), prompt: privateMarker }
	} } } });
	const receipt = 'state/fish-soul/morning-receipts/20260106-' + 'a'.repeat(64) + '.json';
	put(receipt, { status: 'sent', at: iso(start), messageId: '-8300567' });
	const first = await reader();
	assert.equal(first.morning.sentAt, start);
	assert.doesNotMatch(JSON.stringify(first), /DO_NOT_SHOW_FIXTURE|8300567/);
	now += 3000;
	const next = (await reader()).morning;
	assert.equal(next.sentAt, null);
	assert.equal(next.lastClaimAt, start);
	assert.equal(next.scheduledAt, now);
	put(receipt.replace('0106-', '0107-'), { status: 'pending', at: iso(now) });
	now += 11000;
	assert.equal((await reader()).morning.pending, true);
});

test('morning report recognizes daily DSH rules and excludes a one-shot alarm using the same frequency', async t => {
	const { read, put } = fixture(t);
	const start = 'DTSTART;TZID=Asia/Shanghai:20260106T083000\nRRULE:FREQ=DAILY';
	for (const [suffix, active] of [['', true], [';INTERVAL=1', true], [';COUNT=1', null], [';INTERVAL=3', null]]) {
		put('state/storages/schedule.json', { tables: { tasks: { task: {
			status: 'active', record: { id: 'daily', kind: 'rrule', rrule: start + suffix, scheduledAt: iso(at) },
			target: { kind: 'session', sessionId: 'owner' }
		} } } });
		const { morning } = await read({ morningScheduleId: () => 'daily' })();
		assert.equal(morning.active, active);
		assert.equal(morning.scheduledAt, active ? at : null);
	}
});

test('today’s pinned morning handoff stays visible when the daily plan has already advanced', async t => {
	const { read, put } = fixture(t);
	const scheduled = Date.parse('2026-01-06T08:30:00+08:00');
	const handoff = { scheduledAt: iso(scheduled), deliveredAt: iso(scheduled + 500), messageId: privateMarker };
	put('state/zhaoyue-draw.json', { morning: { scheduleId: 'daily' } });
	function plan(lastDelivery, id = 'daily') {
		put('state/storages/schedule.json', { tables: { tasks: { task: {
			status:'active', record:{ kind:'daily', id, scheduledAt:iso(scheduled + day) }, lastDelivery
		} } } });
	}
	plan(handoff);
	const inspect = async (time = at) => (await read({ now: () => time })()).morning;
	const beforeSend = await inspect();
	assert.equal(beforeSend.dispatchedAt, scheduled + 500);
	assert.equal(beforeSend.scheduledAt, scheduled + day);
	assert.equal(beforeSend.sentAt, null);
	assert.equal(beforeSend.lastClaimAt, null);
	assert.equal(beforeSend.pending, false);
	assert.doesNotMatch(JSON.stringify(beforeSend), /DO_NOT_SHOW_FIXTURE/);
	assert.equal((await inspect(scheduled + 200)).dispatchedAt, null);
	assert.equal((await inspect(Date.parse('2026-01-07T00:00:00+08:00'))).dispatchedAt, null);
	for (const change of [{ messageId: ' ' }, { deliveredAt: 'bad' }, { scheduledAt: iso(scheduled - day) },
		{ deliveredAt: iso(scheduled - 1) }, { scheduledAt: iso(scheduled + day) }]) {
		plan({ ...handoff, ...change });
		assert.equal((await inspect()).dispatchedAt, null);
	}
	plan(handoff, 'unrelated');
	assert.equal((await inspect()).dispatchedAt, null);
});

test('a pending or malformed morning receipt is never proof of QQ delivery', async t => {
	const { read, put } = fixture(t);
	put('state/zhaoyue-draw.json', { morning: { scheduleId: 'daily' } });
	const file = 'state/fish-soul/morning-receipts/20260106-' + 'c'.repeat(64) + '.json';
	for (const messageId of [null, {}, ['4581'], privateMarker, '0', '0001', '1'.repeat(21)]) {
		put(file, { status:'sent', at:iso(at), messageId });
		const { morning } = await read()();
		assert.equal(morning.sentAt, null);
		assert.equal(morning.pending, true);
	}
	put(file, { status:'pending', at:iso(at) });
	put(file.replace('c'.repeat(64), 'b'.repeat(64)), { status:'sent', at:iso(at - 20), messageId:'778899' });
	const { morning } = await read()();
	assert.equal(morning.sentAt, at - 20);
	assert.equal(morning.pending, true);
	assert.doesNotMatch(JSON.stringify(morning), /778899/);
});

test('a retained handoff cannot turn an inactive daily task into an expected send', async t => {
	const { read, put } = fixture(t);
	put('state/zhaoyue-draw.json', { morning: { scheduleId: 'daily' } });
	put('state/storages/schedule.json', { tables: { tasks: { task: {
		status: 'inactive', record: { id: 'daily', kind: 'daily', scheduledAt: iso(at + day) },
		lastDelivery: { scheduledAt: iso(at - 10), deliveredAt: iso(at), messageId: privateMarker }
	} } } });
	const morning = async () => (await read()()).morning;
	assert.equal((await morning()).active, false);
	assert.equal((await morning()).dispatchedAt, null);
	const file = 'state/fish-soul/morning-receipts/20260106-' + 'd'.repeat(64) + '.json';
	put(file, { status: 'pending', at: iso(at) });
	assert.equal((await morning()).pending, true);
	put(file, { status: 'sent', at: iso(at), messageId: '72381' });
	assert.equal((await morning()).sentAt, at);
});

test('语音提醒能力按 QQ 配置和暂停状态展示，临时掉线仍可排队，面板不返回收件人', () => {
	const config = { masterQqUin: '123456789', qq: { enabled: true }, routines: { allowVoiceScheduleWrite: true } };
	let paused = false;
	const read = () => panelOverview({
		getConfig: () => config, channel: { connected: false },
		gateway: { isPaused(id, opts) {
			assert.equal(id, 'private:123456789');
			assert.equal(opts.cleanup, false);
			return paused;
		} }
	}, {}, at, () => ({}));
	const state = read();
	assert.equal(state.voiceWrite, true);
	assert.equal(state.qqReminderReady, true);
	assert.doesNotMatch(JSON.stringify(state), /123456789/);
	paused = true;
	assert.equal(read().qqReminderReady, false);
	paused = false;
	config.qq.enabled = false;
	assert.equal(read().qqReminderReady, false);
	config.qq.enabled = true;
	config.masterQqUin = '';
	assert.equal(read().qqReminderReady, false);
});

test('opening the panel never draws a timer, changes a chat pause, or exposes identities, model URLs or text', t => {
	fixture(t);
	const db = openDatabase();
	t.after(() => db.close());
	setKv(db, 'digest.last', { at, channelId: privateMarker, summary: privateMarker });
	const master = 'private:' + privateMarker;
	const getConfig = () => ({ masterQqUin: privateMarker, qq: { enabled: true }, embedding: { model: 'Qwen/Qwen3-Embedding-8B' },
		conversation: { contextLimit:100000, other:privateMarker },
		growth: {}, proactive: { casual: { enabled:true } }, retrieval: { rerank: { maxCandidates: 3, baseURL: 'https://' + privateMarker + '.invalid/v1/rerank', model: 'bad model ' + privateMarker, apiKey: privateMarker } } });
	const deps = { db, getConfig, clock: { now: () => at }, worker: { coverageSnapshot: () => ({}) },
		persona: { name:'昭玥', ownerRelationship:'longterm-partner', staticText: privateMarker }, channel:{ connected:true },
		life: { masterChannel: () => master, cooledFor: () => true },
		gateway: { isPaused: (id, opts) => id !== master || opts.cleanup !== false },
		voice: { readyFor: () => true, state: () => ({ enabled:true, ttsModel:'bad model ' + privateMarker, tts:{ effectiveBaseURL:privateMarker } }) } };
	const run = () => panelOverview(deps, {}, at, () => ({ preference: { model:'deepseek-chat' } }));
	const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
	const before = changes();
	const state = run();
	assert.equal(state.partner, true);
	assert.equal(state.growth.lastDigestAt, at);
	assert.equal(state.voice.tts, '自定义模型');
	assert.equal(state.memory.model, 'Qwen/Qwen3-Embedding-8B');
	assert.equal(state.models.subscription.model, 'deepseek-chat');
	assert.equal(state.models.idleThreshold, 64000);
	assert.equal(state.models.pressureThreshold, 72000);
	assert.equal(state.models.emergencyThreshold, 80000);
	assert.equal(state.models.idleDelayMs, 900000);
	assert.equal(state.models.pressureDelayMs, 10000);
	assert.equal(state.memory.rerank.maxCandidates, 3);
	assert.equal(state.memory.rerank.model, '自定义模型');
	assert.equal(state.memory.rerank.baseURL, undefined);
	assert.equal(state.memory.rerank.hasApiKey, undefined);
	assert.equal(state.casual.reason, 'no_owner_activity');
	assert.equal(state.casual.recheckAt, null);
	assert.doesNotMatch(JSON.stringify(state), /DO_NOT_SHOW_FIXTURE|private:/);
	assert.deepEqual(run(), state);
	assert.equal(changes(), before);
	setKv(db, 'owner.social.topic-pause', { until: at + day, terms:[privateMarker] });
	assert.equal(run().casual.topicPaused, true);
	assert.equal(run().casual.reason, 'muted');
});

test('screen and backup check status are separate from primary token volume and timer state', async t => {
	const { put,read } = fixture(t);
	const stats = { calls:2, usageCalls:2, cacheHits:1, cacheReadTokens:80, inputTokens:400, toolCalls:1 };
	const c = { ...stats, requests:1, ok:1, skipped:0, aborted:0, failed:0, maxTools:8, failedSteps:0,
		abortedSteps:0, firstSteps:1, firstInput:200, firstRead:40, firstUsage:1, text:privateMarker,
		requestMs:{n:1,p50:520,p95:520},firstTextMs:{n:1,p50:120,p95:120} };
	const w = { since:iso(at-day),until:iso(at),total:stats,byPhase:{first:stats},firstByChannel:{qq:stats},
		qqDelivery:{settled:1,recallMs:{n:1,p50:42,p95:43,extra:privateMarker}},
		companion:{byKind:{CHAT:c,UNKNOWN:c,OBS:{...c,skipped:1}},audio:{hits:2,misses:1,secret:privateMarker},
			recent:[{...sample,kind:'CHAT',ms:520,question:privateMarker},{...sample,kind:privateMarker,ms:1},
				{...sample,kind:'DETAIL',ms:520,observationChars:privateMarker}]} };
	put('state/channel-cache/latest.json',{last24h:w});
	const unit = (status,result) => async () => 'Id=demo-health.service\nLoadState=loaded\nActiveState='+status+
		'\nResult='+result+'\nExecMainExitTimestamp=Tue 2026-01-06 11:45:00 CST';
	const x = await read({query:unit('failed','exit-code')})();
	assert.equal(x.services.healthJob.ok,false);
	assert.equal(x.services.healthJob.at,at-900000);
	assert.equal((await read({query:unit('inactive','success')})()).services.healthJob.ok,true);
	const p=x.cache.last24h;
	assert.deepEqual(Object.keys(p.companion.byKind),['CHAT']);
	assert.equal(p.companion.byKind.CHAT.cacheReadPct,20);
	assert.deepEqual(p.companion.recent,[{...sample,kind:'CHAT',ms:520}]);
	assert.equal(p.delivery.recall.p50,42);
	assert.equal(p.total.calls,2);
	assert.equal(p.firstByChannel.qq.toolCalls,1);
	assert.doesNotMatch(JSON.stringify(x), /DO_NOT_SHOW_FIXTURE/);
});

const sample = { visionMode:'direct', currentFrames:1, historyFrames:1, observationChars:2000,
	observationTruncated:false, timelineChars:1400, timelineTruncated:true };

test('manual vision results count once, preserve promise identity, bound history and never log private content', async t => {
	const lines = [];
	t.mock.method(console,'info',line=>lines.push(line));
	const success = Promise.resolve('done');
	for (const visionMode of ['extract','direct','fallback','unavailable','text']) {
		const part = measureCompanionRequest(visionMode === 'fallback' ? 'DETAIL' : 'CHAT', (_, visual) => {
			visual({ ...sample, visionMode, question:privateMarker, model:privateMarker,
				...(visionMode === 'text' && { currentFrames:0, historyFrames:0, observationChars:0 }) });
			return success;
		});
		assert.equal(part,success);
		await part;
	}
	assert.equal(lines.length,5);
	assert.doesNotMatch(lines.join(' '), /DO_NOT_SHOW_FIXTURE/);
	const stdout = lines.map((l,i)=>String(at/1000-6+i)+' host '+l).join('\n');
	const { liveScreen, liveAll } = buildLiveSnapshot(stdout,at);
	assert.deepEqual(liveScreen.recent, liveAll.companion.recent);
	assert.deepEqual(liveScreen.recent.map(r=>r.visionMode),['text','unavailable','fallback']);
	assert.equal(liveScreen.recent[0].observationChars,0);
	assert.equal(liveScreen.recent[2].timelineTruncated,true);
	assert.equal(liveScreen.recent[2].historyFrames,1);
	assert.equal(liveScreen.recent[2].kind,'DETAIL');
	assert.equal(liveScreen.byKind.CHAT.ok,4);
	assert.equal(liveScreen.byKind.CHAT.calls,0);
	assert.equal(liveAll.owner.total.calls,0);
});

test('old, failed and malformed screen samples cannot leak data or become successful recent readings', async t => {
	const lines=[];
	t.mock.method(console,'info',line=>lines.push(line));
	await measureCompanionRequest('CHAT',()=>Promise.resolve());
	await measureCompanionRequest('CHAT',(_,visual)=>{visual({...sample,visionMode:privateMarker}); return Promise.resolve();});
	await measureCompanionRequest('CHAT',(mark,visual)=>{visual(sample);mark('skipped');return Promise.resolve();});
	await assert.rejects(measureCompanionRequest('DETAIL',(_,visual)=>{visual(sample);return Promise.reject(Error(privateMarker));}));
	assert.throws(()=>measureCompanionRequest('CHAT',()=>{throw Object.assign(Error(privateMarker),{status:409});}));
	assert.equal(lines.length,5);
	assert.doesNotMatch(lines.join(' '), /DO_NOT_SHOW_FIXTURE|visionMode/);
	const tag='[fish-companion-metric] ';
	const forged = [{historyFrames:2}, {observationChars:-1}, {timelineChars:1401}, {observationChars:2001},
		{visionMode:'constructor'}, {observationTruncated:privateMarker}];
	for (const fields of forged) lines.push(tag+JSON.stringify({v:1,kind:'CHAT',event:'request',status:'ok',ms:320,...sample,...fields}));
	const { liveScreen } = buildLiveSnapshot(lines.map(l=>String(at/1000-2)+' host '+l).join('\n'),at);
	assert.deepEqual(liveScreen.recent,[]);
	assert.equal(liveScreen.invalid,forged.length);
	assert.equal(liveScreen.byKind.CHAT.skipped,2);
	assert.equal(liveScreen.byKind.CHAT.ok,2+forged.length);
	assert.equal(liveScreen.byKind.DETAIL.failed,1);
	assert.doesNotMatch(JSON.stringify(liveScreen), /DO_NOT_SHOW_FIXTURE/);
});

test('all-channel live snapshot aggregates owner channels, SIWC delta, QQ delivery and screen companion without leaking text', () => {
	const emitted = [];
	noteOwnerSiwcWire('sess-1', true);
	assert.equal(consumeOwnerSiwcDelta('sess-1'), 1);
	assert.equal(consumeOwnerSiwcDelta('sess-1'), null);
	emitOwnerStep({
		at: at - 60_000, channel: 'qq', route: 'siwc', model: 'gpt-6.3-astra', effort: 'medium',
		step: 1, first: 1, ms: 5200, firstTextMs: 3100, input: 20000, read: 19200, write: 0,
		delta: 1, tools: 19, calls: 0, errors: 0, batchMs: 1500, recallMs: 180, secret: privateMarker
	}, line => emitted.push(line));
	emitOwnerStep({
		at: at - 30_000, channel: 'room', route: 'siwc', model: 'gpt-6.3-astra', effort: 'medium',
		step: 1, first: 1, ms: 2800, firstTextMs: 2100, input: 10000, read: 5000, write: 0,
		delta: 0, tools: 6, calls: 1, errors: 1
	}, line => emitted.push(line));
	const sec = Math.floor(at / 1000);
	const stdout = [
		`${sec - 60}.123 host dsh[1]: ${emitted[0]}`,
		`${sec - 30}.456 host dsh[1]: ${emitted[1]}`,
		`${sec - 20}.000 host dsh[1]: [fish-owner-metric] {"v":1,"channel":"bad","text":"${privateMarker}"}`,
		`${sec - 10}.000 host dsh[1]: [fish-qq-timing] {"n":1,"steps":1,"last":0,"flush":1500,"recall":1600,"recallEnd":1780,"first":5000,"done":5200,"quickMs":1500,"outcome":"sent"}`,
		`${sec - 100}.000 host dsh[1]: [fish-companion-metric] {"v":1,"event":"step","kind":"CHAT","status":"ok","step":1,"ms":2400,"firstTextMs":1800,"tools":8,"calls":0,"errors":0,"input":8000,"read":6000,"write":0}`,
		`${sec - 600}.000 host dsh[1]: [fish-companion-metric] {"v":1,"event":"step","kind":"OBS","status":"ok","step":1,"ms":1200,"firstTextMs":900,"tools":0,"calls":0,"errors":0,"input":4000,"read":2000,"write":0}`
	].join('\n');
	const snap = buildLiveSnapshot(stdout, at, 60);
	assert.doesNotMatch(JSON.stringify(snap), /DO_NOT_SHOW_FIXTURE/);
	// 5m liveScreen sees CHAT (-100s) only; 60m liveAll sees both CHAT and OBS (-600s).
	assert.equal(snap.liveScreen.byKind.CHAT.calls, 1);
	assert.equal(snap.liveScreen.byKind.OBS.calls, 0);
	assert.equal(snap.liveAll.companion.byKind.OBS.calls, 1);
	assert.equal(snap.liveAll.owner.total.calls, 2);
	assert.equal(snap.liveAll.owner.total.cacheReadPct, 80.67);
	assert.equal(snap.liveAll.owner.total.deltaHits, 1);
	assert.equal(snap.liveAll.owner.total.deltaSteps, 2);
	assert.equal(snap.liveAll.owner.total.toolResultErrors, 1);
	assert.equal(snap.liveAll.owner.byChannel.qq.cacheReadPct, 96);
	assert.equal(snap.liveAll.owner.byChannel.room.cacheReadPct, 50);
	assert.equal(snap.liveAll.owner.recent.length, 2);
	assert.equal(snap.liveAll.owner.recent[0].channel, 'room');
	assert.equal(snap.liveAll.owner.recent[1].batchMs, 1500);
	assert.equal(snap.liveAll.owner.invalid, 1);
	assert.equal(snap.liveAll.delivery.settled, 1);
	assert.equal(snap.liveAll.delivery.short, 1);
	assert.equal(snap.liveAll.delivery.batch.p50, 1500);
});

test('a standalone checkout does not inspect user units without explicit mappings', async t => {
	const { root } = fixture(t);
	let calls = 0;
	const state = await createHostReader({ root, query() { calls++; } })();
	assert.equal(calls, 0);
	assert.equal(state.services, null);
	assert.equal(state.liveAll, null);
});

test('live SIWC diagnostics stay anonymous, bounded and independent of provider cache usage and archived windows', async t => {
	const { put, read } = fixture(t);
	const base = { v: 1, route: 'siwc', channel: 'desktop', model: 'gpt-6.3-astra', first: 1, step: 1,
		calls: 0, tools: 3, errors: 0, secret: privateMarker };
	const split = { transport: 'ws-full', transportReason: 'prefix-changed', firstDifference: 0, imagesDropped: 1, snapshotsRetired: 0 };
	const lines = [
		{ ...split, input: 100, read: 90, write: 0, delta: 0, documentsCollapsed: 2, documentsRestored: 0 },
		...Array.from({ length: 7 }, () => ({ delta: 0 })),
		{ transport: 'ws-incremental', transportReason: 'continued', input: 400, delta: 1 },
		{ ...split, route: 'api', transportReason: privateMarker, documentsCollapsed: 10, documentsRestored: 10 },
		{ ...split, transportReason: privateMarker, firstDifference: 35, imagesDropped: privateMarker, snapshotsRetired: -1,
			documentsCollapsed: 1_000_000_001, documentsRestored: privateMarker },
		{ ...split, channel: 'qq', firstDifference: 8, snapshotsRetired: 2, delta: 0, documentsCollapsed: 1, documentsRestored: 2 }
	].map((r, i) => {
		const time = at - (12 - i) * 1000;
		return time / 1000 + ' host test: [fish-owner-metric] ' + JSON.stringify({ ...base, at: time, ...r });
	});
	const archived = { calls: 1, usageCalls: 1, cacheHits: 0, cacheReadTokens: 0, inputTokens: 500, transportReasons: privateMarker };
	put('state/channel-cache/latest.json', { last24h: { since: iso(at-day), until: iso(at), total: archived } });
	const liveAll = time => buildLiveSnapshot(lines.join('\n'), time).liveAll;
	const host = await read({ liveAll })();
	const { total, recent } = host.liveAll.owner;
	assert.equal(host.cache.last24h.total.cacheReadPct, 0);
	assert.equal(host.cache.last24h.total.transportReasons, undefined);
	assert.equal(total.cacheReadPct, 90);
	assert.equal(total.calls, 12);
	assert.equal(recent.length, 10);
	assert.equal(total.transportSteps, 4);
	assert.deepEqual(total.transportReasons, { 'prefix-changed': 2, continued: 1 });
	assert.equal(total.imagesDropped, 2);
	assert.equal(total.snapshotsRetired, 2);
	assert.equal(total.documentsCollapsed, 3);
	assert.equal(total.documentsRestored, 2);
	assert.equal(host.liveAll.owner.byChannel.desktop.documentsRestored, 0);
	assert.equal(host.liveAll.owner.byChannel.qq.documentsRestored, 2);
	assert.equal(host.liveAll.owner.byChannel.room.documentsCollapsed, null);
	assert.deepEqual(recent.map(r => [r.documentsCollapsed, r.documentsRestored]), [
		[1, 2], ...Array.from({ length: 9 }, () => [null, null])
	]);
	assert.equal(recent[0].firstDifference, 8);
	assert.equal(recent[1].firstDifference, null);
	assert.equal(recent[1].transportReason, null);
	assert.equal(recent[2].transport, null);
	assert.equal(recent[3].input, 400);
	assert.equal(recent[3].cacheReadPct, null);
	assert.equal(recent[4].imagesDropped, null);
	assert.doesNotMatch(JSON.stringify(host), /DO_NOT_SHOW_FIXTURE/);
});

test('only the declared instance services are queried and shown', async t => {
	const { root } = fixture(t);
	const state = join(root, 'state');
	const units = { room: 'custom-voice.service' };
	const read = createHostReader({ root: null, state, units, query: async seen => {
		assert.deepEqual(seen, units);
		return 'Id=other.service\nLoadState=loaded\nActiveState=failed\n\nId=custom-voice.service\nLoadState=loaded\nActiveState=active';
	} });
	assert.deepEqual((await read()).services, { room: { status: 'active' } });
});

test('new encrypted daily archive needs matching local verification and remote readback receipts', async t => {
	const { root, put, read } = fixture(t);
	const name = 'zhaoyue-2026-01-05.tar.zst.age';
	const backupDir = join(root, 'vault');
	const receipt = { version: 1, size: 6, created: (at - day) / 1000, verified: true, sha256: 'b'.repeat(64) };
	const get = async () => (await read({ backupDir })()).backup;
	put('vault/' + name, 'cipher');
	put('vault/' + name + '.json', receipt);
	const first = await get();
	assert.equal(first.valid, true);
	assert.equal(first.router, false);
	assert.equal(first.cloud, 'pending');
	const item = { ...receipt, router: true, baidu: true, readback: { fs_id: privateMarker }, cold: true };
	const ledger = { version: 1, daily: { [name]: item }, cold: { '2026-01': { readback: true } }, failures: {} };
	put('vault/delivery.json', ledger);
	const complete = await get();
	assert.equal(complete.day, '2026-01-05');
	assert.equal(complete.cold, true);
	assert.equal(complete.cloud, 'verified');
	assert.ok(!JSON.stringify(complete).includes(privateMarker));
	ledger.failures.baidu = 'pending';
	put('vault/delivery.json', ledger);
	assert.equal((await get()).cloud, 'pending');
	item.sha256 = 'a'.repeat(64);
	put('vault/delivery.json', ledger);
	assert.equal((await get()).cloud, 'mismatch');
	put('vault/zhaoyue-2026-01-06.tar.zst.age', 'partial');
	assert.equal((await get()).valid, false);
});

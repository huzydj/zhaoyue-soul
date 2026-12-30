// Local, read-only inputs for the panel. Never serve a file, command output, job body or remote URL.
import { dailyMorningRecord } from '../reminder-targets.js';
import { civilDate, shiftDate, dayStart, localInstant, localTimeZone } from '../civil-time.js';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { companionSummary, visionReading } from '../companion-report.js';
import { dshHome } from '@zhaoyue-soul/shared/instance';
import { ownerLiveSummary, qqTimingLiveSummary } from '../owner-metric.js';

const ROOT = resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
const DAY = 86_400_000;
const receiptDay = time => civilDate(time).replaceAll('-', '');
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

async function optional(read) {
	try { return await read(); } catch { return null; }
}

// Bound the read itself, even if a producer replaces or grows the file between checks.
async function small(path, limit = 16 * 1024) {
	if (await realpath(dirname(path)) !== dirname(path)) return null;
	const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = await f.stat();
		if (!st.isFile() || st.size > limit || st.uid !== process.getuid()) return null;
		const buf = Buffer.alloc(limit + 1);
		const { bytesRead } = await f.read(buf, 0, buf.length, 0);
		return bytesRead > 0 && bytesRead <= limit ? buf.toString('utf8', 0, bytesRead).trim() : null;
	} finally { await f.close(); }
}
const json = (path, limit) => optional(async () => JSON.parse(await small(path, limit)));

async function names(dir, pattern) {
	if (await realpath(dir) !== dir) return null;
	const files = [];
	let scanned = 0;
	for await (const entry of await opendir(dir)) {
		if (++scanned > 1024) return null;
		if (pattern.test(entry.name)) files.push(entry.name);
	}
	return files.sort();
}

function stats(value) {
	if (!value || ['calls', 'usageCalls', 'cacheHits', 'cacheReadTokens', 'inputTokens'].some(k => count(value[k]) === null)) return null;
	const { calls, usageCalls, cacheHits, cacheReadTokens, inputTokens } = value;
	if (usageCalls > calls || cacheHits > usageCalls || cacheReadTokens > inputTokens || (!usageCalls && inputTokens)) return null;
	const latency = value.firstTextMs?.p50;
	return {
		calls, usageCalls, cacheHits, cacheReadTokens, inputTokens,
		cacheReadPct: inputTokens ? Math.round(10000 * cacheReadTokens / inputTokens) / 100 : null,
		firstTextMs: value.firstTextMs?.n > 0 && Number.isFinite(latency) && latency >= 0 ? Math.round(latency) : null,
		turn: timing(value.turnFirstTextMs), toolCalls: count(value.toolCalls), cacheWriteTokens:count(value.cacheWriteTokens),
		schemaMismatches: count(value.schemaMismatches),
		unexpectedToolCalls: count(value.unexpectedToolCalls), toolResultErrors: count(value.toolResultErrors)
	};
}

function ms(value) {
	return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}
function timing(value) {
	const n = count(value?.n);
	return n ? { n, p50:ms(value.p50), p95:ms(value.p95) } : null;
}
function subset(source, keys) {
	return Object.fromEntries(keys.map(k => [k, count(source?.[k])]));
}
function chatDelivery(value) {
	if (!value || count(value.settled) == null) return null;
	return { ...subset(value,['settled','failed','precomputed','reused','short','follow']),
		batch:timing(value.batchMs), recall:timing(value.recallMs),
		receipt:timing(value.lastInboundToFirstReceiptMs) };
}
function biliStats(value) {
	if (!value) return null;
	const result = {};
	for (const phase of ['first','next']) {
		const base = stats(value[phase]);
		const routes = subset(value[phase],['subscription','solApi','other']);
		if (!base || Object.values(routes).includes(null) ||
			routes.subscription + routes.solApi + routes.other !== base.calls) return null;
		result[phase] = { ...base, ...routes };
	}
	return result;
}
function screenStats(value) {
	if (!value?.byKind) return null;
	const byKind = {};
	for (const k of ['OBS','CHAT','DETAIL','SUMMARY']) {
		const v = value.byKind[k], base = stats(v);
		if (!base) continue;
		const counters = subset(v,['requests','ok','skipped','aborted','failed','maxTools',
			'failedSteps','abortedSteps','firstSteps','firstInput','firstRead','firstUsage']);
		if (Object.values(counters).includes(null) ||
			v.requests !== v.ok + v.skipped + v.aborted + v.failed ||
			v.firstRead > v.firstInput || v.firstInput > v.inputTokens || v.firstSteps > v.calls) continue;
		byKind[k] = { ...base,...counters, requestMs:timing(v.requestMs) };
	}
	const recent = Array.isArray(value.recent) ? value.recent.slice(0,3).map(visionReading).filter(Boolean) : [];
	return { byKind, recent, invalid:count(value.invalid), audio:subset(value.audio,['hits','misses']) };
}

// Parse a single bounded journalctl query (last 60m) into both the legacy 5m
// screen-companion slice and the 60m all-channel real-time monitor.
// No archive scan on the chat process. A missing journal stays unavailable.
function splitLiveLines(stdout, since5m) {
	const screen5m = [], screen60m = [], owner60m = [], qq60m = [];
	for (const raw of stdout.split('\n')) {
		if (!raw) continue;
		const space = raw.indexOf(' ');
		const sec = space > 0 ? Number(raw.slice(0, space)) : NaN;
		if (!Number.isFinite(sec)) continue;
		const cIdx = raw.indexOf('[fish-companion-metric] ');
		if (cIdx >= 0) {
			const payload = raw.slice(cIdx);
			screen60m.push(payload);
			if (sec >= since5m) screen5m.push(payload);
			continue;
		}
		const oIdx = raw.indexOf('[fish-owner-metric] ');
		if (oIdx >= 0) {
			owner60m.push(raw.slice(oIdx));
			continue;
		}
		const qIdx = raw.indexOf('[fish-qq-timing] ');
		if (qIdx >= 0) qq60m.push(raw.slice(qIdx));
	}
	return { screen5m, screen60m, owner60m, qq60m };
}

export function buildLiveSnapshot(stdout, now, windowMinutes = 60) {
	const untilSec = Math.floor(now / 1000);
	const sinceSec = untilSec - windowMinutes * 60;
	const { screen5m, screen60m, owner60m, qq60m } = splitLiveLines(stdout, untilSec - 300);
	const liveScreen = screenStats(companionSummary(screen5m));
	const companion = screenStats(companionSummary(screen60m));
	const owner = ownerLiveSummary(owner60m, { maxRecent: 10 });
	const delivery = qqTimingLiveSummary(qq60m);
	return {
		liveScreen,
		liveAll: {
			windowMinutes,
			since: sinceSec * 1000,
			until: untilSec * 1000,
			owner,
			companion,
			delivery,
		},
	};
}

async function readLiveBundle(now, unit) {
	const until = Math.floor(now / 1000);
	const since = until - 3600;
	const { stdout, stderr } = await run('/usr/bin/journalctl', [
		'--user', '-u', unit, '-o', 'short-unix', '--no-pager', '--quiet',
		'--grep=\\[(fish-companion-metric|fish-owner-metric|fish-qq-timing)\\] ',
		'--since=@' + since, '--until=@' + until
	], { env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, LC_ALL: 'C' }, timeout: 2000, maxBuffer: 2 * 1024 * 1024 }).catch(error => {
		if (error.code === 1 && !error.stderr && !error.stdout) return { stdout: '' };
		throw error;
	});
	return stderr ? { liveScreen: null, liveAll: null } : buildLiveSnapshot(stdout, now, 60);
}

function windowStats(value, now, rolling) {
	const since = instant(value?.since), until = instant(value?.until);
	if (!since || !until || until <= since || until > now + 60_000 || (rolling && until - since !== DAY)) return null;
	const total = stats(value.total);
	if (!total) return null;
	const byChannel = {};
	for (const name of ['qq', 'room', 'desktop']) byChannel[name] = stats(value.byChannel?.[name]);
	const firstByChannel = {};
	for (const name of Object.keys(byChannel)) firstByChannel[name] = stats(value.firstByChannel?.[name]);
	return { since, until, stale: now - until > 35 * 60_000, total, byChannel, firstByChannel,
		first:stats(value.byPhase?.first), next:stats(value.byPhase?.next), delivery:chatDelivery(value.qqDelivery),
		biliOwner:biliStats(value.biliOwner), companion:screenStats(value.companion) };
}

async function readCache(state, now) {
	const data = await json(join(state, 'channel-cache/latest.json'), 1024 * 1024);
	const sinceDeployment = windowStats(data?.sinceDeployment, now, false);
	const last24h = windowStats(data?.last24h, now, true);
	return sinceDeployment || last24h ? { sinceDeployment, last24h } : null;
}

async function readInstanceBackup(dir, now) {
	const entries = await names(dir, /^zhaoyue-\d{4}-\d{2}-\d{2}\.tar\.zst\.age(?:\.json)?$/);
	const name = entries?.at(-1)?.replace(/\.json$/, '');
	if (!name) return null;
	const day = name.slice(8, 18);
	const path = join(dir, name);
	const [file, receipt, ledger] = await Promise.all([
		optional(() => lstat(path)), json(path + '.json'), json(join(dir, 'delivery.json'), 1024 * 1024)
	]);
	const capturedAt = Math.round(receipt?.created * 1000);
	if (!file?.isFile() || file.uid !== process.getuid() || file.size <= 0 ||
		receipt?.version !== 1 || receipt?.verified !== true || receipt.size !== file.size ||
		!count(capturedAt) || capturedAt > now + 60_000 || !/^[a-f0-9]{64}$/.test(receipt.sha256))
		return { day, valid: false };
	const item = ledger?.version === 1 && ledger.daily?.[name];
	const month = ledger?.cold?.[day.slice(0, 7)];
	const match = item && item.size === file.size && item.sha256 === receipt.sha256 && item.created === receipt.created;
	const delivered = match && !ledger.failures?.baidu && item.baidu === true;
	return {
		day, valid: true, capturedAt, stale: now - capturedAt > 30 * 3600_000,
		router: !!match && !ledger.failures?.router && item.router === true,
		cloud: item && !match ? 'mismatch' : !delivered ? 'pending' : item.readback ? 'verified' : 'recorded',
		cold: !!(delivered && item.cold === true && month?.readback),
		localReview: receipt.quarantine === true || receipt.gaps > 0 || !!ledger?.failures?.local
	};
}

async function readBackup(root, now) {
	const dir = join(root, 'recovery/LOCAL/spool');
	const entries = await names(dir, /^fish-soul-\d{4}-\d{2}-\d{2}\.tar\.gz\.age(?:\.json)?$/);
	// Never fall through to an older successful receipt if the newest pair is incomplete.
	const latest = entries?.at(-1)?.replace(/\.json$/, '');
	if (!latest) return null;
	const day = latest.slice(10, 20);
	const archive = join(dir, latest);
	const file = await optional(() => lstat(archive));
	const receipt = await json(archive + '.json');
	const capturedAt = Math.round(receipt?.captured_at * 1000);
	if (!file?.isFile() || file.uid !== process.getuid() || file.size <= 0 || !count(capturedAt) ||
		Math.abs(file.mtimeMs - capturedAt) > 1000 || capturedAt > now + 60_000 ||
		receipt?.room_screened !== true || !/^[a-f0-9]{64}$/.test(receipt.sha256)) return { day, valid: false };
	const cloud = receipt.baidu === true && !receipt.baidu_pending_verification;
	return {
		day, valid: true, capturedAt, stale: now - capturedAt > 30 * 3600_000,
		router: receipt.router === true,
		cloud: !cloud ? 'pending' : receipt.baidu_verified_sha256 === receipt.sha256 ? 'verified'
			: Object.hasOwn(receipt, 'baidu_verified_sha256') ? 'mismatch' : 'recorded',
		cold: receipt.cold === true && !receipt.cold_pending_verification
	};
}

// Only the two fixed main refs matter. This checks the last locally recorded remote ref, never the network.
async function gitInfo(root, compare) {
	const git = join(root, '.git');
	const read = name => optional(() => small(join(git, name), 256));
	const head = await read('HEAD');
	if (!head) return null;
	let packed;
	const digest = value => /^[0-9a-f]{40}$/.test(value) ? value : null;
	async function ref(name) {
		const loose = await read(name);
		if (loose) return digest(loose);
		packed ??= await optional(() => small(join(git, 'packed-refs'), 256 * 1024));
		return digest(packed?.split('\n').find(line => line.endsWith(' ' + name))?.split(' ')[0]);
	}
	const main = head === 'ref: refs/heads/main';
	const revision = main ? await ref('refs/heads/main') : digest(head);
	if (!revision) return null;
	const remote = main && compare ? await ref('refs/remotes/origin/main') : null;
	return { revision: revision.slice(0, 10), main, matchesTracking: remote ? remote === revision : null };
}

async function readMorning(state, now, morningScheduleId) {
	// The running addon can override its config path and schedule in the instance.
	// The standalone report reads the same default and legacy names.
	let id;
	if (morningScheduleId) id = morningScheduleId();
	else {
		const primary = join(state, 'character-draw.json');
		const file = await optional(() => lstat(primary)) ? primary : join(state, 'zhaoyue-draw.json');
		id = (await json(file))?.morning?.scheduleId;
	}
	if (typeof id !== 'string' || !id) return null;
	const table = (await json(join(state, 'storages/schedule.json'), 1024 * 1024))?.tables?.tasks;
	const task = Object.values(table ?? {}).find(t => t?.record?.id === id && dailyMorningRecord(t.record));
	const day = receiptDay(now), yesterday = shiftDate(civilDate(now), -1).replaceAll('-', '');
	// DSH advances the next plan on handoff to the session, before QQ has a receipt.
	// A handoff must never start the morning cooldown or imply an attempted send.
	const delivery = task?.status === 'active' ? task.lastDelivery : null;
	const due = instant(delivery?.scheduledAt), handed = instant(delivery?.deliveredAt);
	const dispatchedAt = due && handed && due <= handed && handed <= now &&
		receiptDay(due) === day && receiptDay(handed) === day &&
		typeof delivery.messageId === 'string' && delivery.messageId.trim() ? handed : null;
	const dir = join(state, 'fish-soul/morning-receipts');
	const files = await optional(() => names(dir, /^\d{8}-[0-9a-f]{64}\.json$/));
	let sentAt = null, pending = false, lastClaimAt = null;
	for (const file of (files ?? []).filter(f => f.startsWith(day) || f.startsWith(yesterday)).slice(-24)) {
		const r = await json(join(dir, file), 4096);
		const at = localInstant(r?.at);
		const validTime = at && at <= now + 60_000 && file.startsWith(receiptDay(at));
		if (validTime && ['sent', 'pending'].includes(r?.status)) lastClaimAt = Math.max(lastClaimAt ?? 0, at);
		if (!file.startsWith(day)) continue;
		if (r?.status === 'sent' && validTime && typeof r.messageId === 'string' && /^-?[1-9]\d{0,19}$/.test(r.messageId)) {
			sentAt = Math.max(sentAt ?? 0, at);
		} else if (!['failed', 'skipped'].includes(r?.status)) pending = true;
	}
	return { active: !task ? null : task.status === 'active', scheduledAt: instant(task?.record?.scheduledAt),
		dispatchedAt, sentAt, pending, lastClaimAt };
}

const run = promisify(execFile);
// The systemctl wire format is always CST (+08) so parsing is independent
// of the owner's zone and of DST. Return instants for the UI to localize.
async function queryUnits(units) {
	const { XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
	const { stdout } = await run('/usr/bin/systemctl', [
		'--user', '--no-pager', 'show', '--property=Id,LoadState,ActiveState,SubState,MainPID,NextElapseUSecRealtime,Result,ExecMainExitTimestamp', ...Object.values(units)
	], { env: { XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, LC_ALL: 'C', TZ: localTimeZone() }, timeout: 2000, maxBuffer: 32768 });
	return stdout;
}

function roomSettings(line) {
	const args = line?.split('\0') ?? [];
	if (!args.some(arg => /(?:^|\/)assistant\.py$/.test(arg)) || !args.includes('serve')) return null;
	const flag = key => {
		const i = args.indexOf('--' + key);
		return i === -1 ? null : args[i + 1];
	};
	const num = (key, max) => {
		const raw = flag(key);
		return /^\d+(?:\.\d+)?$/.test(raw) && +raw <= max ? +raw : null;
	};
	const oneOf = (key, values) => values.includes(flag(key)) ? flag(key) : null;
	return {
		backend: oneOf('speaker-backend', ['eres2netv2', 'campplus']), channel: oneOf('array-channel', ['left', 'right']),
		match: num('match-threshold', 1), follow: num('follow-threshold', 1), followSeconds: num('follow-seconds', 600),
		wakeMin: num('min-wake-sec', 60), followMin: num('min-follow-sec', 60)
	};
}

async function readServices(units, query, command) {
	if (!Object.keys(units).length) return null;
	const output = await query(units);
	const states = {};
	for (const block of output.trim().split(/\n\s*\n/)) {
		const value = Object.fromEntries(block.split('\n').map(line => line.split('=')));
		const key = Object.keys(units).find(k => units[k] === value.Id);
		if (!key || value.LoadState !== 'loaded') continue;
		const status = ['active', 'failed', 'inactive', 'activating', 'deactivating'].includes(value.ActiveState) ? value.ActiveState : null;
		states[key] = { status };
		if (key === 'healthJob') {
			const at = /(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (?:CST|\+08)$/.exec(value.ExecMainExitTimestamp);
			states[key].at = at ? instant(at[1] + 'T' + at[2] + '+08:00') : null;
			states[key].ok = status === 'failed' ? false :
				status === 'inactive' && at && value.Result ? value.Result === 'success' : null;
		}
		if (value.Id.endsWith('.timer')) {
			const at = /(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (?:CST|\+08)$/.exec(value.NextElapseUSecRealtime);
			states[key].nextAt = status === 'active' && at ? instant(at[1] + 'T' + at[2] + '+08:00') : null;
		}
		if (key === 'room' && status === 'active' && /^[1-9]\d{0,8}$/.test(value.MainPID)) {
			states.room.settings = await optional(async () => roomSettings(await command(value.MainPID)));
		}
	}
	return states;
}

// Local reports stay scoped to this state directory. Reading systemd and the journal is opt-in.
export function createHostReader({
	root = dshHome() === join(ROOT, 'state') ? ROOT : null,
	state = root && join(root, 'state'), units = {}, backupDir, now = Date.now, query = queryUnits,
	live, liveAll, morningScheduleId,
	command = pid => small(join('/proc', pid, 'cmdline'))
} = {}) {
	let flight, expires = 0;
	return async () => {
		if (!state) return {};
		const time = now();
		if (!flight || time >= expires) {
			expires = Math.min(time + 10_000, dayStart(shiftDate(civilDate(time), 1)));
			const livePromise = live || liveAll
				? Promise.all([
					optional(() => live ? live(time) : null),
					optional(() => liveAll ? liveAll(time) : null)
				]).then(([liveScreen, all]) => ({ liveScreen, liveAll: all }))
				: units.gateway
					? optional(() => readLiveBundle(time, units.gateway)).then(v => v ?? { liveScreen: null, liveAll: null })
					: Promise.resolve({ liveScreen: null, liveAll: null });
			flight = Promise.all([
				optional(() => readCache(state, time)),
				backupDir ? optional(() => readInstanceBackup(backupDir, time)) : root && optional(() => readBackup(root, time)),
				root && optional(() => gitInfo(root, false)), root && optional(() => gitInfo(join(root, 'recovery'), true)),
				optional(() => readServices(units, query, command)), optional(() => readMorning(state, time, morningScheduleId)), livePromise
			]).then(([cache, backup, project, recovery, services, morning, { liveScreen, liveAll: all }]) =>
				({ cache, backup, project, recovery, services, morning, liveScreen, liveAll: all }));
		}
		return await flight;
	};
}

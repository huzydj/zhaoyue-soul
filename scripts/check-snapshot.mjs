// Audit a trusted, offline copy. SQLite only sees files under a private temporary DSH_HOME.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, createReadStream, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep, win32 } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { createZstdDecompress, zstdDecompressSync } from 'node:zlib';
import { openDatabase, readPersonaCard } from '@zhaoyue-soul/core/cli/snapshot';
import { projectKey, sessionKey } from './session-paths.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tables = [
	'memory', 'person', 'chat_session', 'day', 'pending', 'owner_stream', 'kv',
	'media_work', 'media_chunk', 'media_vec', 'media_ingest_job', 'vec', 'vec_meta',
	'weekly_source', 'growth_reflection_source', 'bili_seen', 'douyin_seen',
	'social_post', 'social_reply', 'outbox', 'routine_occurrence', 'routine_preference',
	'douyin_inbox', 'douyin_inbox_gap', 'douyin_inbox_read_intent', 'douyin_post_job',
	'room_reminder_action', 'import_job',
];
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const count = (db, table, condition = '1') => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${condition}`).get().n;
const has = (db, table) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
const counts = db => Object.fromEntries(tables.map(name => [name, has(db, name) ? count(db, name) : null]));
const inside = (base, candidate) => candidate === base || candidate.startsWith(base + sep);
let stage = 'arguments';
let strict = false;

function sourceDirectory(input) {
	if (!input?.trim()) throw Error();
	const source = realpathSync(input);
	const excluded = [resolve(root, 'state'), resolve(root, '../fish-soul/state'), join(homedir(), '.dsh')];
	if (process.env.DSH_HOME?.trim()) excluded.push(resolve(process.env.DSH_HOME));
	if (source === resolve(source, '..') || source !== resolve(input) || !stat(source)?.isDirectory() || inside(source, realpathSync(tmpdir())) ||
		excluded.some(dir => inside(dir, source) || (stat(dir)?.isSymbolicLink() && inside(realpathSync(dir), source)))) {
		throw Error();
	}
	return source;
}

// Refuse SQLite links and rollback journals. Never copy a stale SHM index.
function fingerprint(path, links = 1) {
	const info = lstatSync(path, { throwIfNoEntry: false, bigint: true });
	if (!info) return null;
	if (!info.isFile() || info.nlink !== BigInt(links)) throw Error();
	return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

function readJson(path) {
	const before = fingerprint(path);
	if (!before) throw Error();
	const value = JSON.parse(readFileSync(path, 'utf8'));
	if (fingerprint(path) !== before) throw Error();
	return value;
}

function copyDatabase(source, dest, required = false) {
	const files = [source, source + '-wal', source + '-journal'];
	const before = files.map(path => fingerprint(path));
	if (!before[0] && !before[1] && !before[2] && !required) return null;
	if (!stat(source)?.size || stat(files[2])?.size) throw Error();
	const wal = Boolean(stat(files[1])?.size);
	for (const suffix of wal ? ['', '-wal'] : ['']) {
		copyFileSync(source + suffix, dest + suffix);
		chmodSync(dest + suffix, 0o600);
	}
	if (files.some((file, i) => fingerprint(file) !== before[i])) throw Error();
	return wal;
}

function integrity(db) {
	const result = db.prepare('PRAGMA integrity_check').all();
	if (result.length !== 1 || result[0].integrity_check !== 'ok') throw Error();
	return { integrity: 'ok', foreignKeyViolations: db.prepare('SELECT COUNT(*) AS n FROM pragma_foreign_key_check').get().n };
}

function inspectCopy(path, wal, inspect) {
	const db = new DatabaseSync(path);
	try {
		const checks = integrity(db);
		// A damaged WAL can otherwise be silently ignored by SQLite.
		if (wal) {
			const { log, busy } = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
			const pageSize = db.prepare('PRAGMA page_size').get().page_size;
			const bytes = stat(path + '-wal')?.size;
			if (busy || log < 0 || bytes < 32 || (bytes - 32) % (pageSize + 24) !== 0 || (!log && bytes > 32)) throw Error();
			checks.walFrames = log;
		}
		return { ...checks, ...inspect(db) };
	} finally { db.close(); }
}

// openDatabase accepts failed additive migrations for older databases. Check the
// resulting shape against a newly created database from the same implementation.
function schemaGaps(db, temp) {
	process.env.DSH_HOME = join(temp, 'reference');
	const reference = openDatabase();
	try {
		let missingColumns = 0;
		const columns = (handle, table) => new Set(handle.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name));
		for (const table of tables) {
			const actual = columns(db, table);
			for (const name of columns(reference, table)) if (!actual.has(name)) missingColumns++;
		}
		const objects = reference.prepare("SELECT type,name FROM sqlite_schema WHERE type IN ('index','trigger') AND sql IS NOT NULL").all();
		const exists = db.prepare('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?');
		return { missingColumns, missingIndexesOrTriggers: objects.filter(row => !exists.get(row.type, row.name)).length };
	} finally {
		reference.close();
		process.env.DSH_HOME = temp;
	}
}

function optionalDatabase(source, temp, name, primaryTable, inspect = () => ({})) {
	const dest = join(temp, name);
	mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
	const wal = copyDatabase(join(source, name), dest);
	if (wal === null) return null;
	return inspectCopy(dest, wal, db => ({ records: count(db, primaryTable), ...inspect(db) }));
}

function directory(path) {
	const info = stat(path);
	if (!info) return [];
	if (!info.isDirectory()) throw Error();
	return readdirSync(path, { withFileTypes: true });
}

// Inspect durable content blocks only. A path or an "attachmentId" mentioned in
// chat text, a tool argument or a workspace is never opened or used as a path.
function collectBlocks(content, refs) {
	if (!Array.isArray(content)) return;
	for (const block of content) {
		if (!block?.attachment || !['file', 'image'].includes(block.type)) continue;
		const { attachmentId, name, bytes } = block.attachment;
		const hash = /^sha256:([a-f0-9]{64})$/.exec(attachmentId)?.[1];
		if (!hash || (block.type === 'file' && (!name || typeof name !== 'string' || /[/\\\0]/.test(name)))) {
			refs.unsupported++;
			continue;
		}
		const suffix = hash.slice(0, 2) + '/' + hash;
		const key = block.type === 'file' ? 'files/' + suffix + '/' + name : 'objects/' + suffix;
		if (refs.expected.has(key) && refs.expected.get(key) !== bytes) refs.conflicts++;
		refs.expected.set(key, bytes);
	}
}

function collectReferences(event, refs) {
	const data = event?.data;
	if (!data) return;
	const blocks = content => collectBlocks(content, refs);
	switch (event.type) {
		case 'user/message': case 'tool/ptc-dispatch': blocks(data.content); break;
		case 'agent/inbox/spliced': for (const m of data.inserted ?? []) blocks(m.content); break;
		case 'compaction/summary': blocks(data.summary); blocks(data.rawOutput); break;
		case 'assistant/attempt': case 'assistant/message':
			for (const item of data.stream ?? []) {
				if (item.type === 'chunk' && item.chunk?.type === 'block-end') blocks([item.chunk.block]);
			}
			blocks(data.message?.content);
			break;
		case 'system/message': case 'developer/message': case 'tool/result': case 'team/message/queued':
			blocks(data.message?.content);
	}
}

// DSH reads the first Zstandard frame independently when listing sessions.
// A single stream containing both metadata and events passes a full decode
// but cannot be used as a header. Only inspect a bounded header prefix.
function independentHeader(path) {
	const fd = openSync(path, 'r');
	try {
		const buf = Buffer.allocUnsafe(256 * 1024);
		const bytes = buf.subarray(0, readSync(fd, buf));
		if (bytes.length < 6 || bytes.readUInt32LE(0) !== 0xfd2fb528) return false;
		const flags = bytes[4], single = Boolean(flags & 32);
		const size = flags >>> 6;
		let offset = 5 + Number(!single) + [0, 1, 2, 4][flags & 3] + (size ? 1 << size : Number(single));
		while (offset + 3 <= bytes.length) {
			const block = bytes.readUIntLE(offset, 3);
			offset += 3 + (((block >>> 1) & 3) === 1 ? 1 : block >>> 3);
			if (!(block & 1)) continue;
			offset += flags & 4 ? 4 : 0;
			if (offset > bytes.length) return false;
			const raw = zstdDecompressSync(bytes.subarray(0, offset), { maxOutputLength: 1024 * 1024 });
			return raw.length > 1 && raw.indexOf(10) === raw.length - 1;
		}
		return false;
	} catch { return false; }
	finally { closeSync(fd); }
}

// Read all retained generations, including concatenated Zstandard frames. Do
// not activate DSH, recover a torn tail, materialize a history or write a cache.
async function inspectLog(path, version, refs) {
	const before = fingerprint(path);
	const decode = new TextDecoder('utf-8', { fatal: true });
	let header, rest = '';
	await pipeline(createReadStream(path), ...(path.endsWith('.zstd') ? [createZstdDecompress()] : []), async chunks => {
		for await (const chunk of chunks) {
			const text = decode.decode(chunk, { stream: true });
			let start = 0;
			for (let end; (end = text.indexOf('\n', start)) >= 0; start = end + 1) {
				const row = JSON.parse(rest + text.slice(start, end));
				rest = '';
				if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error();
				if (!header) {
					if (row.type !== 'session' || row.version !== version || !row.id || typeof row.id !== 'string' ||
						!Number.isSafeInteger(row.createdAt) || !Number.isSafeInteger(row.delegationDepth) ||
						(row.cwd !== undefined && typeof row.cwd !== 'string')) throw Error();
					header = row;
				} else collectReferences(row, refs);
			}
			rest += text.slice(start);
			if (rest.length > 64 * 1024 * 1024) throw Error();
		}
	});
	if (!header || rest || decode.decode() || fingerprint(path) !== before) throw Error();
	return header;
}

async function sessions(source, db, refs) {
	const result = { directories: 0, logs: 0, emptyLogs: 0, skippedLinks: 0, absolutePaths: 0,
		active: 0, activeAbsolutePaths: 0, missingLogs: 0, activeMissingLogs: 0, differentProject: 0, duplicateLocations: 0,
		activeDifferentProject: 0, activeDuplicateLocations: 0, invalidLogs: 0, headerMismatch: 0, workspaceMismatch: 0,
		sharedHeaderFrames: 0 };
	const locations = new Map();
	const workspaces = new Map();
	const base = join(source, 'sessions');
	for (const project of directory(base)) {
		if (project.isSymbolicLink()) result.skippedLinks++;
		if (!project.isDirectory()) continue;
		for (const session of directory(join(base, project.name))) {
			if (session.isSymbolicLink()) result.skippedLinks++;
			if (!session.isDirectory()) continue;
			result.directories++;
			const parent = join(base, project.name, session.name);
			for (const entry of directory(parent)) {
				if (entry.isSymbolicLink()) result.skippedLinks++;
				const match = /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/.exec(entry.name);
				if (!match || !entry.isFile()) continue;
				const path = join(parent, entry.name);
				if (!stat(path).size) { result.emptyLogs++; continue; }
				if (strict) {
					let header;
					try { header = await inspectLog(path, Number(match[1] ?? 0), refs); }
					catch { result.invalidLogs++; continue; }
					if (path.endsWith('.zstd') && !independentHeader(path)) result.sharedHeaderFrames++;
					if (sessionKey(header.id) !== session.name || (header.cwd ? projectKey(header.cwd) : '_no-cwd') !== project.name) {
						result.headerMismatch++;
						continue;
					}
					if (!workspaces.has(session.name)) workspaces.set(session.name, new Set());
					workspaces.get(session.name).add(header.cwd);
				}
				result.logs++;
				if (!locations.has(session.name)) locations.set(session.name, new Set());
				locations.get(session.name).add(project.name);
			}
		}
	}
	for (const row of db.prepare('SELECT session_id, workspace_path, status FROM chat_session').iterate()) {
		const absolute = win32.isAbsolute(row.workspace_path);
		const found = locations.get(sessionKey(row.session_id));
		result.absolutePaths += Number(absolute);
		if (!found) result.missingLogs++;
		else if (found.size > 1) result.duplicateLocations++;
		if (found && !found.has(projectKey(row.workspace_path))) result.differentProject++;
		if (strict && found && !workspaces.get(sessionKey(row.session_id)).has(row.workspace_path)) result.workspaceMismatch++;
		if (row.status === 'active') {
			result.active++;
			result.activeAbsolutePaths += Number(absolute);
			if (!found) result.activeMissingLogs++;
			else {
				if (!found.has(projectKey(row.workspace_path))) result.activeDifferentProject++;
				if (found.size > 1) result.activeDuplicateLocations++;
			}
		}
	}
	return { result, locations };
}

// DSH makes hard-linked file aliases under files/. Only hash an inode if all
// of its names are inside the attachment store. Never chase an external link.
async function checkObjects(v1, items, refs) {
	const result = { references: refs.expected.size, unsupported: refs.unsupported, conflicts: refs.conflicts,
		missing: 0, sizeMismatch: 0, missingFileObjects: 0, corrupt: 0, externalLinks: 0, unrecognized: 0 };
	const seen = new Map();
	for (const group of items.values()) {
		const [item] = group;
		if (item.links !== group.length) { result.externalLinks++; continue; }
		const before = fingerprint(item.path, item.links);
		const hash = createHash('sha256');
		for await (const chunk of createReadStream(item.path)) hash.update(chunk);
		if (fingerprint(item.path, item.links) !== before) throw Error();
		const digest = hash.digest('hex');
		for (const entry of group) {
			const key = relative(v1, entry.path).split(sep).join('/');
			const [kind, prefix, id, name, extra] = key.split('/');
			if (!/^[a-f0-9]{64}$/.test(id) || prefix !== id.slice(0, 2) || (kind === 'files') !== !!name || extra) {
				result.unrecognized++;
				continue;
			}
			if (digest !== id) result.corrupt++;
			seen.set(key, entry.size);
		}
	}
	for (const [key, bytes] of refs.expected) {
		if (!seen.has(key)) result.missing++;
		else if (Number.isSafeInteger(bytes) && bytes !== seen.get(key)) result.sizeMismatch++;
	}
	const missing = new Set();
	for (const key of seen.keys()) {
		if (!key.startsWith('files/')) continue;
		const parent = 'file-objects/' + key.split('/').slice(1, 3).join('/');
		if (!seen.has(parent)) missing.add(parent);
	}
	result.missingFileObjects = missing.size;
	return result;
}

async function attachments(source, refs) {
	const base = join(source, 'attachments');
	const report = { v1: false, objects: 0, files: 0, fileObjects: 0, empty: 0, skippedLinks: 0 };
	const items = new Map();
	directory(base);
	const v1 = join(base, 'v1');
	report.v1 = !!stat(v1);
	for (const entry of directory(v1)) {
		if (entry.isSymbolicLink()) report.skippedLinks++;
		if (!entry.isDirectory() || !['objects', 'files', 'file-objects'].includes(entry.name)) continue;
		const kind = entry.name === 'file-objects' ? 'fileObjects' : entry.name;
		const stack = [join(v1, entry.name)];
		while (stack.length) {
			const parent = stack.pop();
			for (const item of directory(parent)) {
				const path = join(parent, item.name);
				if (item.isDirectory()) stack.push(path);
				else if (item.isSymbolicLink()) report.skippedLinks++;
				else if (item.isFile()) {
					report[kind]++;
					const info = stat(path);
					if (!info.size) report.empty++;
					if (strict) {
						const inode = info.dev + ':' + info.ino;
						if (!items.has(inode)) items.set(inode, []);
						items.get(inode).push({ path, links: info.nlink, size: info.size });
					}
				}
			}
		}
	}
	if (strict) Object.assign(report, await checkObjects(v1, items, refs));
	return report;
}

function schedule(source, locations) {
	const dir = join(source, 'storages');
	directory(dir);
	const path = join(dir, 'schedule.json');
	if (!stat(path)) return null;
	const tasks = readJson(path)?.tables?.tasks;
	if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) throw Error();
	const report = { total: 0, active: 0, overdue: 0, activeMissingLogs: 0, invalid: 0 };
	const now = Date.now();
	for (const task of Object.values(tasks)) {
		report.total++;
		const due = Date.parse(task?.record?.scheduledAt);
		// DSH 0.4 writes explicit targets. A new/new_once destination does
		// not require a log before the first dispatch, even if it reserves an id.
		const legacy = task?.target === undefined;
		const target = legacy ? (task?.sessionId === undefined
			? { kind: 'new_once' } : { kind: 'session', sessionId: task.sessionId }) : task.target;
		const session = target?.sessionId;
		const validId = value => typeof value === 'string' && !!value.trim();
		const knownTarget = target?.kind === 'session' ? validId(session)
			: target?.kind === 'new' ? session === undefined
				: target?.kind === 'new_once' && (session === undefined ? validId(task?.record?.id) : validId(session));
		const status = task?.status === undefined ? 'active' : task.status;
		if (!Number.isFinite(due) || !knownTarget || !['active', 'inactive', 'paused', 'ended'].includes(status)) {
			report.invalid++; continue;
		}
		if (status !== 'active') continue;
		report.active++;
		if (due <= now) report.overdue++;
		if (target.kind === 'session' && !locations.has(sessionKey(session))) report.activeMissingLogs++;
	}
	return report;
}

function outstanding(db) {
	const optional = (name, condition) => has(db, name) ? count(db, name, condition) : null;
	return {
		pending: count(db, 'pending', "status IN ('pending','surfaced')"),
		unconfirmed: count(db, 'pending', "status IN ('drafting','queued','unknown')"),
		outboxQueued: optional('outbox', "status='queued'"),
		outboxSending: optional('outbox', "status='sending'"),
		outboxUnknown: optional('outbox', "status='unknown'"),
		routinesArmed: optional('routine_occurrence', "state='armed'"),
		mediaInProgress: count(db, 'media_ingest_job', "status IN ('queued','running')"),
		importInProgress: optional('import_job', "status IN ('running','interrupted')"),
		roomUnconfirmed: optional('room_reminder_action', "status IN ('pending','unknown')"),
		douyinInbox: optional('douyin_inbox', "status IN ('pending','processing','unknown')"),
		douyinReadIntents: optional('douyin_inbox_read_intent', '1'),
		douyinGaps: optional('douyin_inbox_gap', 'acknowledged=0'),
		douyinPosts: optional('douyin_post_job', "status IN ('preparing','submitting','unknown')"),
	};
}

function queuedJobs(home, refs) {
	const jobs = { cliRunning: 0, cliAwaitingReply: 0, videoPending: 0 };
	const video = join(home, 'deep-video-requests.json');
	if (stat(video)) {
		const state = readJson(video);
		if (state?.version !== 1 || !Array.isArray(state.requests)) throw Error();
		for (const request of state.requests) {
			if (request.status === 'queued_to_chat') continue;
			jobs.videoPending++;
			collectBlocks(request.result?.blocks, refs);
		}
	}
	const path = join(home, 'codex-jobs');
	for (const entry of directory(path)) {
		if (!/^cx_[a-z0-9_]+\.json$/i.test(entry.name)) continue;
		const job = readJson(join(path, entry.name));
		if (job?.id + '.json' !== entry.name || typeof job.status !== 'string') throw Error();
		if (job.status === 'running') jobs.cliRunning++;
		else if (job.delivered !== true && job.deliveryStatus !== 'stale') jobs.cliAwaitingReply++;
	}
	return jobs;
}

function persona(home) {
	const json = fingerprint(join(home, 'persona.json'));
	const png = fingerprint(join(home, 'persona.png'));
	if (!json && !png) return null;
	const parsed = readPersonaCard(home);
	const card = parsed?.card?.data ?? parsed?.card;
	const name = card?.name ?? card?.char_name;
	if (typeof name !== 'string' || !name.trim()) throw Error();
	return parsed.source;
}

async function audit(source, temp) {
	const name = 'fish-soul/soul.db';
	const path = join(temp, name);
	const home = join(source, 'fish-soul');
	stage = 'copy';
	if (!stat(home)?.isDirectory()) throw Error();
	mkdirSync(join(temp, 'fish-soul'), { mode: 0o700 });
	const wal = copyDatabase(join(source, name), path, true);
	stage = 'source-integrity';
	const before = inspectCopy(path, wal, db => {
		if (!['memory', 'person', 'chat_session'].every(table => has(db, table))) throw Error();
		return { counts: counts(db) };
	});
	stage = 'schema-upgrade';
	process.env.DSH_HOME = temp;
	const db = openDatabase();
	try {
		const after = { ...integrity(db), ...schemaGaps(db, temp), counts: counts(db) };
		const changedTables = tables.filter(table => (before.counts[table] ?? 0) !== (after.counts[table] ?? 0)).length;
		stage = 'sessions';
		const refs = { expected: new Map(), unsupported: 0, conflicts: 0 };
		const { result, locations } = await sessions(source, db, refs);
		result.duplicateActiveBindings = db.prepare("SELECT COUNT(*) n FROM (SELECT 1 FROM chat_session WHERE status='active' GROUP BY channel,channel_id HAVING COUNT(*)>1)").get().n;
		stage = 'delivery';
		const jobs = strict ? queuedJobs(home, refs) : {};
		const work = { ...outstanding(db), ...jobs };
		stage = 'attachments';
		const assets = await attachments(source, refs);
		stage = 'schedule';
		const tasks = schedule(source, locations);
		stage = 'archive-database';
		const archive = optionalDatabase(source, temp, 'fish-soul/chat-archive.db', 'chat_text');
		stage = 'desktop-database';
		const desktop = optionalDatabase(source, temp, 'desktop-pet.sqlite', 'request', other => ({
			inFlight: count(other, 'request', "status IN ('queued','waiting','tool')"),
			audio: has(other, 'voice_audio') ? count(other, 'voice_audio') : null,
		}));
		stage = 'observation-database';
		const dir = join(home, 'routine-observation');
		directory(dir); // refuse a link in the parent path before opening any children
		const observationEnabled = !!fingerprint(join(dir, 'enabled'));
		const observation = optionalDatabase(source, temp, 'fish-soul/routine-observation/observation.sqlite', 'samples', other => {
			if (other.prepare('PRAGMA application_id').get().application_id !== 0x46534331) throw Error();
			return { seen: count(other, 'seen') };
		});
		stage = 'persona';
		const card = strict ? persona(home) : undefined;
		return { strict, before, after, changedTables, sessions: result, attachments: assets,
			schedule: tasks, outstanding: work, archive, desktop, observation,
			observationEnabled, persona: card, restorePending: !!stat(join(home, 'restore-pending.json')) };
	} finally { db.close(); }
}

// Baselines belong to one immutable recovery point, not to another date or a
// later version. Compare aggregates only. The outer manifest verifies bytes.
function comparable(report) {
	const { sessions, attachments, schedule, outstanding, observationEnabled, persona } = report;
	const values = { counts: report.before.counts, sessions: { ...sessions, sharedHeaderFrames: undefined }, attachments, outstanding, observationEnabled, persona,
		schedule: schedule && { ...schedule, overdue: undefined } };
	for (const key of ['archive', 'desktop', 'observation']) {
		values[key] = report[key] && { ...report[key], walFrames: undefined };
	}
	return values;
}

function acceptance(report, baseline) {
	const { before, after, archive, desktop, observation, sessions: s, attachments: a, schedule, outstanding } = report;
	const errors = [], gaps = [], existingGaps = [], review = [];
	if (report.changedTables) errors.push('table-counts');
	if (after.missingColumns || after.missingIndexesOrTriggers) errors.push('schema');
	if ([before, after, archive, desktop, observation].some(item => item?.foreignKeyViolations)) errors.push('foreign-keys');
	if (report.restorePending) (strict ? errors : review).push('restore-pending');
	if (s.invalidLogs) errors.push('invalid-session-log');
	if (s.headerMismatch) errors.push('session-header');
	if (s.sharedHeaderFrames) review.push('shared-header-frames');
	if (a.corrupt || a.sizeMismatch || a.conflicts) errors.push('attachment-integrity');
	if (strict && (s.skippedLinks || a.skippedLinks || a.externalLinks)) errors.push('unsafe-links');
	if (strict && !report.persona) gaps.push('persona');
	if (report.observationEnabled && !observation) gaps.push('observation');
	if (s.activeMissingLogs) gaps.push('active-logs');
	if (s.missingLogs > s.activeMissingLogs) gaps.push('historical-logs');
	if (s.emptyLogs) gaps.push('empty-logs');
	if (s.differentProject || s.workspaceMismatch) gaps.push('workspace');
	if (s.duplicateLocations || s.duplicateActiveBindings) gaps.push('duplicate-bindings');
	if (a.missing || a.missingFileObjects) gaps.push('missing-attachments');
	if (a.unsupported || a.unrecognized) gaps.push('unknown-attachments');
	if (schedule?.invalid) gaps.push('invalid-schedules');
	if (schedule?.activeMissingLogs) gaps.push('schedule-logs');
	if (s.activeAbsolutePaths) review.push('absolute-workspaces');
	if (s.activeMissingLogs || s.activeDifferentProject || s.activeDuplicateLocations || s.duplicateActiveBindings) review.push('active-bindings');
	if (a.empty) review.push('empty-attachments');
	if (s.skippedLinks || a.skippedLinks) review.push('skipped-links');
	if (schedule?.active) review.push('active-schedules');
	if (schedule?.overdue) review.push('overdue-schedules');
	if (desktop?.inFlight) review.push('desktop-in-flight');
	for (const [key, value] of Object.entries(outstanding)) if (value) review.push(key);
	if (baseline) {
		stage = 'baseline';
		const prior = readJson(baseline);
		if (prior.strict !== true || !Array.isArray(prior.errors) || prior.errors.length ||
			s.sharedHeaderFrames > prior.sessions?.sharedHeaderFrames || !isDeepStrictEqual(comparable(report), comparable(prior))) {
			errors.push('baseline-mismatch');
		} else if (isDeepStrictEqual(gaps, [...prior.gaps, ...prior.existingGaps])) {
			existingGaps.push(...gaps.splice(0));
		} else errors.push('baseline-gaps');
	}
	return { ok: !errors.length && (!strict || !gaps.length), ...report, errors, gaps, existingGaps, review };
}

try {
	const { values } = parseArgs({ options: { from: { type: 'string' }, strict: { type: 'boolean' },
		baseline: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
	strict = values.strict === true;
	if (values.help) console.log('npm run check-snapshot -- --from <offline-copy-of-DSH_HOME> [--strict [--baseline <trusted-strict-report.json>]]');
	else {
		if (values.baseline !== undefined && (!strict || !values.baseline.trim())) throw Error();
		const source = sourceDirectory(values.from);
		const temp = mkdtempSync(join(tmpdir(), 'zhaoyue-snapshot-'));
		let result;
		try { result = acceptance(await audit(source, temp), values.baseline); }
		finally { rmSync(temp, { recursive: true, force: true }); }
		console.log(JSON.stringify(result, null, 2));
		if (!result.ok) process.exitCode = 1;
	}
} catch {
	// SQLite and filesystem exceptions can contain user content or private paths.
	console.error(JSON.stringify({ ok: false, stage, strict, errors: [stage], gaps: [], existingGaps: [], review: [] }));
	process.exitCode = 1;
}

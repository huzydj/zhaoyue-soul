import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { openDatabase } from '../packages/soul-core/lib/db.js';

const script = fileURLToPath(new URL('./check-snapshot.mjs', import.meta.url));
const secret = 'PERSONAL-SENTINEL';

function fixture(t) {
	const base = mkdtempSync(join(tmpdir(), 'snapshot-test-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const home = join(base, 'test-home');
	const source = join(base, secret);
	const temp = join(base, 'private-temp');
	const file = join(source, 'fish-soul/soul.db');
	mkdirSync(temp);
	mkdirSync(dirname(file), { recursive: true });
	const run = (args = ['--from', source], success = true) => {
		const processResult = spawnSync(process.execPath, [script, ...args], {
			cwd: base, encoding: 'utf8', env: { HOME: base, DSH_HOME: home, TMPDIR: temp, PATH: process.env.PATH },
		});
		if (processResult.error) throw processResult.error;
		const output = processResult.stdout + processResult.stderr;
		assert.equal(processResult.status, success ? 0 : 1, output);
		assert.ok(!output.includes(secret) && !output.includes(base), 'report exposed input data');
		assert.deepEqual(readdirSync(temp), [], 'temporary database leaked');
		return JSON.parse(output);
	};
	return { base, home, source, file, run };
}

function write(path, body = secret) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
}

function seed({ home, file }) {
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const db = openDatabase();
	try {
		// Recreate a pre-evidence schema. Its memory table predates the
		// growth triggers that now watch evidence on newer instances.
		db.exec(`
			DROP TRIGGER growth_source_changed_v2;
			DROP TRIGGER growth_source_deleted_v2;
			ALTER TABLE memory DROP COLUMN evidence;
			CREATE TABLE outbox (status TEXT);
			PRAGMA wal_autocheckpoint=0;
			PRAGMA wal_checkpoint(TRUNCATE);
			BEGIN;
			INSERT INTO memory(owner_id,channel,kind,content,created_at,updated_at) VALUES ('x','qq','chat','${secret}',1,1);
			INSERT INTO person(canonical_id,first_seen_at,last_seen_at) VALUES ('${secret}',1,1);
			INSERT INTO media_work(title,created_at,updated_at) VALUES ('${secret}',1,1);
			INSERT INTO media_chunk(work_id,content,created_at,updated_at) VALUES (1,'${secret}',1,1);
			INSERT INTO owner_stream(channel_id,text,at) VALUES ('x','${secret}',1);
			INSERT INTO chat_session(channel,channel_id,session_id,workspace_path,created_at) VALUES
				('qq','x','${secret}','/legacy/home',1), ('dsh','y','missing','C:\\old',2);
			INSERT INTO pending(owner_id,channel,channel_id,due_at,reason,status,created_at) VALUES
				('x','qq','x',1,'${secret}','pending',1), ('x','qq','y',1,'${secret}','unknown',1);
			INSERT INTO outbox VALUES ('queued'), ('sending'), ('done');
			COMMIT;
		`);
		// Freeze a deterministic fixture while the synthetic writer is idle. All rows live only in WAL.
		const writer = join(home, 'fish-soul/soul.db');
		for (const suffix of ['', '-wal']) copyFileSync(writer + suffix, file + suffix);
	} finally {
		db.close();
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
	}
}

test('offline replay retains WAL rows and counts risks without opening the source via SQLite', t => {
	const data = fixture(t);
	const { source, file, run } = data;
	seed(data);
	write(join(source, 'sessions/--legacy-home--', secret, 'session.v4.jsonl.zstd'));
	write(join(source, 'sessions/--legacy-home--/missing/session.jsonl'), '');
	write(join(source, 'attachments/v1/objects/bb/hash'));
	write(join(source, 'attachments/v1/files/bb/hash/sample.txt'));
	write(join(source, 'attachments/v1/file-objects/bb/hash'));
	symlinkSync(data.home, join(source, 'attachments/v1/objects/skip'));
	write(join(source, 'storages/schedule.json'), JSON.stringify({ tables: { tasks: {
		first: { sessionId: secret, record: { scheduledAt: '2000-01-01T00:00:00.000Z' } },
		second: { sessionId: 'missing', status: 'active', record: { scheduledAt: '2099-01-01T00:00:00.000Z' } },
		third: { sessionId: 'retired', status: 'inactive', record: { scheduledAt: '2000-01-01T00:00:00.000Z' } },
	} } }));
	const desktop = new DatabaseSync(join(source, 'desktop-pet.sqlite'));
	desktop.exec("CREATE TABLE request(status); INSERT INTO request VALUES ('queued'),('completed')");
	desktop.close();
	const archive = new DatabaseSync(join(source, 'fish-soul/chat-archive.db'));
	archive.exec("CREATE TABLE chat_text(content); INSERT INTO chat_text VALUES ('private')");
	archive.close();
	const bytes = [file, file + '-wal'].map(path => readFileSync(path));
	const listing = readdirSync(source, { recursive: true }).sort();
	const report = run();
	assert.equal(report.ok, true);
	assert.equal(report.changedTables, 0);
	assert.ok(report.before.walFrames > 0);
	for (const side of [report.before, report.after]) {
		assert.equal(side.integrity, 'ok');
		for (const table of ['memory', 'person', 'media_work', 'media_chunk', 'owner_stream']) assert.equal(side.counts[table], 1);
		assert.equal(side.counts.chat_session, 2);
	}
	assert.equal(report.sessions.activeMissingLogs, 1);
	assert.equal(report.sessions.activeAbsolutePaths, 2);
	assert.equal(report.sessions.differentProject, 0);
	assert.equal(report.sessions.emptyLogs, 1);
	assert.equal(report.attachments.objects, 1);
	assert.equal(report.attachments.files, 1);
	assert.equal(report.attachments.fileObjects, 1);
	assert.equal(report.attachments.skippedLinks, 1);
	assert.deepEqual(report.schedule, { total: 3, active: 2, overdue: 1, activeMissingLogs: 1, invalid: 0 });
	assert.equal(report.outstanding.pending, 1);
	assert.equal(report.outstanding.unconfirmed, 1);
	assert.equal(report.outstanding.outboxQueued, 1);
	assert.equal(report.outstanding.outboxSending, 1);
	assert.equal(report.desktop.inFlight, 1);
	assert.equal(report.archive.records, 1);
	assert.deepEqual(readdirSync(source, { recursive: true }).sort(), listing);
	assert.deepEqual([file, file + '-wal'].map(path => readFileSync(path)), bytes);
});

test('reject missing arguments, current DSH_HOME, SQLite links, non-soul databases and incomplete WAL', t => {
	const data = fixture(t);
	const { file, home, source, run } = data;
	seed(data);
	for (const args of [[], ['--from', home]]) assert.equal(run(args, false).stage, 'arguments');
	truncateSync(file + '-wal', 13);
	assert.equal(run(undefined, false).stage, 'source-integrity');
	const empty = join(data.base, 'empty');
	mkdirSync(join(empty, 'fish-soul'), { recursive: true });
	const path = join(empty, 'fish-soul/soul.db');
	const other = new DatabaseSync(path);
	other.exec('CREATE TABLE unrelated(value TEXT)');
	other.close();
	assert.equal(run(['--from', empty], false).stage, 'source-integrity');
	linkSync(path, join(source, 'linked'));
	assert.equal(run(['--from', empty], false).stage, 'copy');
	symlinkSync(home, join(data.base, 'linked-home'));
	assert.equal(run(['--from', join(data.base, 'linked-home')], false).stage, 'arguments');
});

test('standalone checkpointed DB opens without creating any sidecars in the copy', t => {
	const data = fixture(t);
	seed(data);
	const { home, file, run } = data;
	copyFileSync(join(home, 'fish-soul/soul.db'), file);
	rmSync(file + '-wal');
	const report = run();
	assert.equal(report.schedule, null);
	assert.equal(report.desktop, null);
	assert.equal(report.before.counts.memory, 1);
	assert.equal(report.sessions.missingLogs, 2);
	assert.deepEqual(readdirSync(dirname(file)), ['soul.db']);
});

test('refuse a partial upgrade even when integrity and row counts still pass', t => {
	const data = fixture(t);
	seed(data);
	const db = new DatabaseSync(data.file);
	db.exec('ALTER TABLE memory DROP COLUMN keywords');
	db.close();
	const report = data.run(undefined, false);
	assert.equal(report.ok, false);
	assert.equal(report.changedTables, 0);
	assert.equal(report.after.integrity, 'ok');
	assert.equal(report.after.missingColumns, 1);
});

function complete(t) {
	const data = fixture(t);
	const { source, base } = data;
	seed(data);
	const db = new DatabaseSync(data.file);
	db.exec("DELETE FROM chat_session WHERE session_id='missing'; INSERT INTO outbox VALUES ('unknown');");
	db.close();
	write(join(source, 'fish-soul/persona.json'), JSON.stringify({ data: { name: secret } }));
	const digest = createHash('sha256').update(secret).digest('hex');
	const header = { type: 'session', version: 4, id: secret, cwd: '/legacy/home', createdAt: 1, isSeeded: false, delegationDepth: 0 };
	const attachment = { attachmentId: 'sha256:' + digest, bytes: secret.length };
	const content = [{ type: 'image', attachment }, { type: 'file', attachment: { ...attachment, name: secret + '.txt' } }];
	const rows = [header, { type: 'user/message', data: { content } }];
	const log = join(source, 'sessions/--legacy-home--', secret, 'session.v4.jsonl.zstd');
	write(log, Buffer.concat(rows.map(row => zstdCompressSync(JSON.stringify(row) + '\n'))));
	const objects = join(source, 'attachments/v1');
	const image = join(objects, 'objects', digest.slice(0, 2), digest);
	const fileObject = join(objects, 'file-objects', digest.slice(0, 2), digest);
	const alias = join(objects, 'files', digest.slice(0, 2), digest, secret + '.txt');
	write(image);
	write(fileObject);
	mkdirSync(dirname(alias), { recursive: true });
	linkSync(fileObject, alias);
	write(join(source, 'storages/schedule.json'), JSON.stringify({ tables: { tasks: {
		task: { sessionId: secret, record: { scheduledAt: '2000-01-01T00:00:00.000Z' } }
	} } }));
	const baseline = join(base, 'baseline.json');
	const args = ['--from', source, '--strict'];
	return { ...data, header, rows, log, image, alias, fileObject, baseline, args, compare: [...args, '--baseline', baseline] };
}

test('strict verifies consecutive compressed frames and hard-linked DSH attachments, lists review without replaying jobs', t => {
	const { source, args, run } = complete(t);
	const obs = join(source, 'fish-soul/routine-observation');
	write(join(obs, 'enabled'), '');
	const db = new DatabaseSync(join(obs, 'observation.sqlite'));
	db.exec('PRAGMA application_id=0x46534331; CREATE TABLE samples(at); CREATE TABLE seen(token); INSERT INTO samples VALUES(1)');
	db.close();
	write(join(source, 'fish-soul/deep-video-requests.json'), JSON.stringify({ version: 1,
		requests: [{ status: 'pending', question: secret }, { status: 'queued_to_chat' }] }));
	for (const [id, job] of Object.entries({
		cx_live: { status: 'running' }, cx_pending: { status: 'done' },
		cx_old: { status: 'done', deliveryStatus: 'stale' }, cx_sent: { status: 'done', delivered: true }
	})) write(join(source, 'fish-soul/codex-jobs', id + '.json'), JSON.stringify({ id, ...job, summary: secret }));
	const report = run(args);
	assert.deepEqual(report.errors, []);
	assert.deepEqual(report.gaps, []);
	assert.equal(report.attachments.references, 2);
	assert.equal(report.observation.records, 1);
	for (const field of ['videoPending', 'cliRunning', 'cliAwaitingReply', 'outboxQueued', 'outboxSending', 'outboxUnknown']) {
		assert.equal(report.outstanding[field], 1);
		assert.ok(report.review.includes(field));
	}
	assert.ok(report.review.includes('overdue-schedules'));
});

test('snapshot checks both generations of DSH task targets, treating reservations separately from bound sessions', t => {
	const { source, args, run } = complete(t);
	const record = { id: 'entry', scheduledAt: '2099-12-01T00:00:00.000Z' };
	const path = join(source, 'storages/schedule.json');
	const tasks = {
		legacy: { record, sessionId: secret },
		active: { record, sessionId: 'stale', target: { kind: 'session', sessionId: secret } },
		paused: { record, target: { kind: 'session', sessionId: 'gone' }, status: 'paused' },
		ended: { record, target: { kind: 'session', sessionId: 'gone' }, status: 'ended' },
		each: { record, target: { kind: 'new' } },
		once: { record, target: { kind: 'new_once', sessionId: 'reserved' } },
		implicit: { record }
	};
	write(path, JSON.stringify({ version: 3, tables: { tasks } }));
	assert.deepEqual(run(args).schedule, { total: 7, active: 5, overdue: 0, invalid: 0, activeMissingLogs: 0 });
	tasks.missing = { record, sessionId: secret, target: { kind: 'session', sessionId: 'gone' } };
	tasks.broken = { record, sessionId: secret, target: { kind: 'session' } };
	tasks.invalid = { record, target: { kind: 'unsupported' } };
	write(path, JSON.stringify({ version: 3, tables: { tasks } }));
	const report = run(args, false);
	assert.deepEqual(report.schedule, { total: 10, active: 6, overdue: 0, invalid: 2, activeMissingLogs: 1 });
	assert.ok(report.gaps.includes('invalid-schedules'));
	assert.ok(report.gaps.includes('schedule-logs'));
});

test('strict counts only retained video blocks and ignores apparent references in user text', t => {
	const { source, args, run, rows, log } = complete(t);
	const block = { type: 'image', attachment: { attachmentId: 'sha256:' + 'b'.repeat(64), bytes: 12 } };
	const kept = { status: 'ready', result: { blocks: [block] } };
	const file = join(source, 'fish-soul/deep-video-requests.json');
	write(file, JSON.stringify({ version: 1, requests: [kept] }));
	const missing = run(args, false);
	assert.deepEqual(missing.gaps, ['missing-attachments']);
	assert.equal(missing.attachments.missing, 1);
	write(file, JSON.stringify({ version: 1, requests: [{ ...kept, status: 'queued_to_chat' }] }));
	rows[1].data.content.push({ type: 'text', text: JSON.stringify(block) + '字'.repeat(70000) });
	write(log, zstdCompressSync(rows.map(row => JSON.stringify(row) + '\n').join('')));
	assert.equal(run(args).attachments.references, 2);
});

test('strict replay accepts explicitly recorded historical gaps and fails if optional stores or schedules disappear', t => {
	const { source, args, compare, run, baseline, image, alias } = complete(t);
	const paths = ['fish-soul/chat-archive.db', 'desktop-pet.sqlite'];
	for (const name of paths) {
		const db = new DatabaseSync(join(source, name));
		db.exec(name.includes('chat-archive') ? 'CREATE TABLE chat_text(content)' : 'CREATE TABLE request(status)');
		db.close();
	}
	rmSync(image);
	const first = run(args, false);
	assert.deepEqual(first.errors, []);
	assert.deepEqual(first.gaps, ['missing-attachments']);
	assert.equal(first.attachments.missing, 1);
	write(baseline, JSON.stringify(first));
	assert.deepEqual(run(compare).existingGaps, first.gaps);
	for (const file of [...paths.map(name => join(source, name)), join(source, 'storages/schedule.json'), alias]) {
		const bytes = readFileSync(file);
		rmSync(file);
		assert.ok(run(compare, false).errors.includes('baseline-mismatch'));
		write(file, bytes);
	}
	write(baseline, JSON.stringify(run()));
	assert.ok(run(compare, false).errors.includes('baseline-mismatch'));
});

test('strict refuses a pending database replacement, a bad observation DB, corrupt files and external links', t => {
	const { args, source, image, fileObject, base, run } = complete(t);
	const pending = join(source, 'fish-soul/restore-pending.json');
	write(pending);
	assert.ok(run().review.includes('restore-pending'));
	assert.ok(run(args, false).errors.includes('restore-pending'));
	assert.equal(readFileSync(pending, 'utf8'), secret);
	rmSync(pending);
	const dir = join(source, 'fish-soul/routine-observation');
	write(join(dir, 'enabled'), '');
	assert.ok(run(args, false).gaps.includes('observation'));
	const db = new DatabaseSync(join(dir, 'observation.sqlite'));
	db.exec('CREATE TABLE samples(at); CREATE TABLE seen(token)');
	db.close();
	assert.equal(run(args, false).stage, 'observation-database');
	rmSync(dir, { recursive: true });
	symlinkSync(base, dir);
	assert.equal(run(args, false).stage, 'observation-database');
	rmSync(dir);
	write(image, 'different');
	assert.ok(run(args, false).errors.includes('attachment-integrity'));
	write(image);
	linkSync(fileObject, join(base, secret + '.external'));
	assert.ok(run(args, false).errors.includes('unsafe-links'));
});

test('strict identifies missing active bindings, incomplete JSONL, broken compression and mismatched workspace headers', t => {
	const { log, rows, args, run } = complete(t);
	truncateSync(log, 12);
	assert.ok(run(args, false).errors.includes('invalid-session-log'));
	rmSync(log);
	const missing = run(args, false);
	assert.ok(missing.gaps.includes('active-logs'));
	assert.ok(missing.gaps.includes('schedule-logs'));
	const plain = log.replace('.zstd', '');
	write(plain, JSON.stringify(rows[0]) + '\n{');
	assert.ok(run(args, false).errors.includes('invalid-session-log'));
	write(plain, rows.map(row => JSON.stringify(row) + '\n').join(''));
	assert.equal(run(args).attachments.references, 2);
	write(plain, JSON.stringify({ ...rows[0], cwd: '/other' }) + '\n');
	assert.ok(run(args, false).errors.includes('session-header'));
});

test('workspace relocation preserves DSH ids, schedule, body and older generations and separates the header', async t => {
	const { relocate } = await import('./relocate-workspace.mjs');
	const { zstdDecompressSync } = await import('node:zlib');
	const { base, source, run } = complete(t);
	const output = join(base, 'relocated');
	const path = 'storages/workspace.json';
	const file = join(source, 'sessions/--legacy-home--', secret, 'session.v4.jsonl.zstd');
	const raw = zstdDecompressSync(readFileSync(file));
	write(file, zstdCompressSync(raw)); // Legacy single-frame export.
	assert.equal(run(['--from', source, '--strict']).sessions.sharedHeaderFrames, 1);
	const registry = { global: { workspaceIds: ['w'] }, tables: { workspaces: { w: { path: '/legacy/home', sessionIds: [secret] } } } };
	write(join(source, path), JSON.stringify(registry));
	const plan = { state: source, output, from: '/legacy/home', to: '/new/work' };
	const report = await relocate(plan);
	assert.equal(report.bindings, 1);
	assert.equal(report.headers, 1);
	assert.equal(report.workspaces, 1);
	assert.deepEqual(JSON.parse(readFileSync(join(output, path))).tables.workspaces.w, { path: plan.to, sessionIds: [secret] });
	const target = join(output, 'sessions/--new-work--', secret, 'session.v4.jsonl.zstd');
	const next = zstdDecompressSync(readFileSync(target));
	assert.deepEqual(next.subarray(next.indexOf(10)), raw.subarray(raw.indexOf(10)));
	assert.deepEqual(zstdDecompressSync(readFileSync(file)), raw);
	const verify = run(['--from', output, '--strict'], false);
	assert.equal(verify.sessions.sharedHeaderFrames, 0);
	assert.equal(verify.sessions.workspaceMismatch, 0);
	assert.equal(verify.sessions.activeMissingLogs, 0);
	assert.deepEqual(verify.errors, []);
	await assert.rejects(() => relocate(plan), /EEXIST/);
	assert.ok(readFileSync(target).length);
	await assert.rejects(() => relocate({ ...plan, output: join(source, 'in-place') }), /outside/);
	registry.tables.workspaces.y = { path: '/new/work' };
	write(join(source, path), JSON.stringify(registry));
	await assert.rejects(() => relocate({ ...plan, output: join(base, 'collision') }), /collision/);
});

test('only the structured cwd event is changed when relocating a workspace', async t => {
	const { relocate } = await import('./relocate-workspace.mjs');
	const { base, source } = complete(t);
	const output = join(base, 'moved');
	const registry = { tables: { workspaces: { x: { path: '/elsewhere' } } } };
	write(join(source, 'storages/workspace.json'), JSON.stringify(registry));
	const log = 'sessions/--legacy-home--/' + secret + '/session.v3.jsonl';
	const event = { type: 'working-directory/change', data: { cwd: '/legacy/home/sub' } };
	const body = { type: 'user/message', data: { cwd: '/legacy/home/sub' } };
	const header = { type: 'session', version: 3, id: secret, cwd: '/legacy/home' };
	write(join(source, log), [header, event, body].map(x => JSON.stringify(x)).join('\n') + '\n');
	const summary = await relocate({ state: source, output, from: '/legacy/home', to: '/new' });
	assert.equal(summary.headers, 2);
	assert.equal(summary.cwdChanges, 1);
	const rows = readFileSync(join(output, log.replace('legacy-home', 'new')), 'utf8').trim().split('\n').map(JSON.parse);
	assert.equal(rows[1].data.cwd, '/new/sub');
	assert.deepEqual(rows[2], body);
});

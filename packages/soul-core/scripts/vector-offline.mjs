// node packages/soul-core/scripts/vector-offline.mjs build --db /private/soul.db \
//   --file /private/index.sqlite --model MODEL --base-url http://127.0.0.1:PORT/v1 --batch-size 16 --concurrency 4
// Stop the gateway before repeating with apply. Keep FILE.backup and the previous
// config together until verified. Restore backups only to an empty instance.
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { EmbeddingClient, VectorWorker, normalizeToBlob } from '../lib/retrieval.js';
import { readVecMeta, writeVecMeta } from '../lib/storage/vector-meta.js';
import { setKv } from '../lib/storage/kv.js';

function check(ok, message) {
	if (!ok) throw new Error(message);
}
function owned(path, directory, mask) {
	const stat = lstatSync(path);
	check((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
		stat.uid === process.getuid() && !(stat.mode & mask), 'Unsafe path, ownership or permissions');
	return stat;
}
function reserve(path) {
	closeSync(openSync(path, 'wx', 0o600));
}
function options(args) {
	const { positionals, values } = parseArgs({ args, allowPositionals:true, options:
		Object.fromEntries(['db','model','base-url','file','batch-size','concurrency'].map(k => [k,{type:'string'}])) });
	const [command] = positionals;
	const { db, file, model, 'base-url': baseURL } = values;
	const batch = Number(values['batch-size'] ?? 16), concurrency = Number(values.concurrency ?? 4);
	check(positionals.length === 1 && ['build','apply'].includes(command), 'Expected build or apply');
	check(isAbsolute(db ?? '') && isAbsolute(file ?? '') && model?.trim() && model === model.trim(), 'Specify absolute --db and --file and a --model');
	check(/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}\/v1$/.test(baseURL) && Number(new URL(baseURL).port) >= 1024, 'Expected loopback --base-url');
	check(Number.isInteger(batch) && batch >= 1 && batch <= 256 && Number.isInteger(concurrency) &&
		concurrency >= 1 && concurrency <= 32, 'Invalid batch size or concurrency');
	const source = owned(db, false, 0o022);
	owned(dirname(file), true, 0o077);
	if (realpathSync(dirname(db)) === realpathSync(dirname(file))) {
		check(!['','-journal','-wal','-shm'].some(suffix => basename(file) === basename(db) + suffix),
			'Choose a staging file distinct from the live database and its sidecars');
	}
	return { command, db, file, batch, concurrency, profile:{ model, baseURL, dev:source.dev, ino:source.ino } };
}

// Reuse the production rebuild formatter, including the parent title and UTF-8 cap.
// A null generation makes every live media item a gap, even for same-model rebuilds.
function snapshot(db, profile) {
	const previous = readVecMeta(db);
	const identity = JSON.stringify({ ...profile, generation:previous?.generation_id ?? 0, previous:previous?.model_id });
	const memories = db.prepare("SELECT id AS memoryId, content FROM memory WHERE status='active' AND valid_to IS NULL ORDER BY id").all();
	const worker = new VectorWorker({ db });
	const media = worker.findMediaVectorGaps({ generation_id:null, model_id:'', dim:0 }, Number.MAX_SAFE_INTEGER);
	return { identity, tasks:[...memories, ...media] };
}

const hash = text => createHash('sha256').update(JSON.stringify(text)).digest('hex');

function checksum(stage, header) {
	const sum = createHash('sha256').update(header);
	for (const { kind, id, digest, blob } of stage.prepare('SELECT * FROM vectors ORDER BY rowid').iterate()) {
		sum.update(JSON.stringify([kind,id,digest])).update(blob);
	}
	return sum.digest('hex');
}

async function build({ db, file, batch, concurrency, profile }) {
	const source = new DatabaseSync(db, { readOnly:true });
	let data;
	try {
		source.exec('BEGIN');
		data = snapshot(source, profile);
	} finally { source.close(); }
	const { tasks, identity } = data;
	check(tasks.length, 'No active documents');
	check(process.env.NODE_USE_ENV_PROXY !== '1' && !process.execArgv.includes('--use-env-proxy'),
		'Disable environment proxy forwarding before building a local index');
	const response = await fetch(profile.baseURL + '/models', { redirect:'error', signal:AbortSignal.timeout(10000) });
	const models = response.ok && (await response.json()).data;
	check(models?.some?.(m => m.id === profile.model), 'Model not advertised by local server');
	const client = new EmbeddingClient(() => ({ ...profile, enabled:true, apiKey:'local' }));
	reserve(file);
	const stage = new DatabaseSync(file);
	try {
		stage.exec(`BEGIN;
			CREATE TABLE vectors(kind TEXT, id INTEGER, digest TEXT, blob BLOB, PRIMARY KEY(kind,id));
			CREATE TABLE manifest(header TEXT, checksum TEXT);`);
		const insert = stage.prepare('INSERT INTO vectors VALUES(?,?,?,?)');
		let cursor = 0, dim, done = 0;
		const stop = new AbortController();
		async function worker() {
			try {
				while (!stop.signal.aborted && cursor < tasks.length) {
					const rows = tasks.slice(cursor, cursor + batch);
					cursor += rows.length;
					const result = await client.embedDetailed(rows.map(t => t.content), { timeoutMs:60000, signal:stop.signal });
					check(result.ok, 'Embedding failed ' + result.error);
					for (const [i, row] of rows.entries()) {
						const vector = result.vectors[i];
						dim ??= vector.length;
						const norm = vector.reduce((s, x) => s + x*x, 0);
						check(vector.length === dim && Number.isFinite(norm) && norm > 0, 'Invalid embedding');
						insert.run(row.targetType ?? 'memory', row.memoryId, hash(row.content), normalizeToBlob(vector));
					}
					done += rows.length;
					if (done % 500 < rows.length) console.error(JSON.stringify({ done, total:tasks.length }));
				}
			} catch (error) {
				stop.abort(error);
			}
		}
		await Promise.all(Array.from({length:concurrency}, worker));
		stop.signal.throwIfAborted();
		const header = JSON.stringify({ identity, dim, done });
		stage.prepare('INSERT INTO manifest VALUES(?,?)').run(header, checksum(stage, header));
		stage.exec('COMMIT');
		return { done, dim };
	} finally { stage.close(); }
}

async function saveBackup(db, path) {
	reserve(path);
	const reader = new DatabaseSync(db, { readOnly:true });
	try { await backup(reader, path); } finally { reader.close(); }
	owned(path, false, 0o077);
	const saved = new DatabaseSync(path, { readOnly:true });
	try {
		check(saved.prepare('PRAGMA quick_check').get().quick_check === 'ok', 'Backup check failed');
	} finally { saved.close(); }
}

async function apply({ db, file, profile }) {
	owned(file, false, 0o077);
	const stage = new DatabaseSync(file, { readOnly:true });
	try {
		stage.exec('BEGIN');
		const manifest = stage.prepare('SELECT * FROM manifest').get();
		check(manifest && checksum(stage, manifest.header) === manifest.checksum, 'Incomplete or corrupt build');
		const { identity, dim, done } = JSON.parse(manifest.header);
		check(Number.isSafeInteger(dim) && dim > 0 && done > 0 &&
			done === stage.prepare('SELECT count(*) AS n FROM vectors').get().n, 'Invalid build manifest');
		const target = new DatabaseSync(db);
		try {
			target.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
			const current = snapshot(target, profile);
			check(current.identity === identity, 'Database, generation, model or endpoint changed');
			const lookup = stage.prepare('SELECT digest FROM vectors WHERE kind=? AND id=?');
			const keep = current.tasks.filter(t => lookup.get(t.targetType ?? 'memory', t.memoryId)?.digest === hash(t.content));
			const missing = current.tasks.length - keep.length;
			check(keep.length > 0 && Math.max(done, current.tasks.length) - keep.length <= 32, 'Too much drift, rebuild first');
			await saveBackup(db, file + '.backup');
			const generation = (readVecMeta(target)?.generation_id ?? 0) + 1;
			target.exec('DELETE FROM vec; DELETE FROM media_vec');
			const memory = target.prepare('INSERT INTO vec(memory_id,model_id,dim,generation_id,blob) VALUES(?,?,?,?,?)');
			const media = target.prepare('INSERT INTO media_vec(target_type,target_id,model_id,dim,generation_id,blob) VALUES(?,?,?,?,?,?)');
			const get = stage.prepare('SELECT blob FROM vectors WHERE kind=? AND id=?');
			for (const { targetType = 'memory', memoryId } of keep) {
				const { blob } = get.get(targetType, memoryId);
				check(blob.length === dim * 4, 'Wrong vector dimension');
				const args = [memoryId, profile.model, dim, generation, blob];
				if (targetType === 'memory') memory.run(...args);
				else media.run(targetType, ...args);
			}
			const now = Date.now(), status = missing ? 'building' : 'ready';
			writeVecMeta(target, { model_id:profile.model, provider:'openai-compatible', dim,
				generation_id:generation, built_at:now, status }, now);
			setKv(target, 'vec.rebuildCursor', 0);
			target.exec('COMMIT');
			return { generation, dim, status, imported:keep.length, missing, skipped:done - keep.length };
		} finally {
			if (target.isTransaction) target.exec('ROLLBACK');
			target.close();
		}
	} finally { stage.close(); }
}

export function run(args) {
	const opts = options(args);
	return opts.command === 'build' ? build(opts) : apply(opts);
}

if (import.meta.main) {
	process.umask(0o077);
	try { console.log(JSON.stringify(await run(process.argv.slice(2)))); }
	catch (error) { console.error(error.message); process.exitCode = 1; }
}

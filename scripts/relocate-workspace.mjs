// Build replacement files from a trusted, offline state copy. Never edit or start the input.
import { DatabaseSync } from 'node:sqlite';
import {
	appendFileSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync,
	readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { constants, createZstdDecompress, zstdCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { projectKey, sessionKey } from './session-paths.mjs';

function requireOk(ok, reason) {
	if (!ok) throw Error(reason);
}
const nested = (path, root) => path === root || path.startsWith(root + sep);
const regular = path => lstatSync(path, { throwIfNoEntry: false })?.isFile();
const json = path => {
	requireOk(regular(path), 'missing or unsafe metadata');
	return JSON.parse(readFileSync(path, 'utf8'));
};
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const encode = data => zstdCompressSync(data, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });

function mapPath(path, from, to) {
	if (typeof path !== 'string' || !nested(path, from)) return path;
	requireOk(resolve(path) === path, 'ambiguous workspace path');
	return to + path.slice(from.length);
}

// A compressed DSH header must occupy exactly one checksummed frame. Preserve the
// original event bytes, except for structured working-directory/change events.
async function transformLog(file, tmp, remap, summary) {
	const compressed = file.endsWith('.zstd');
	const source = createReadStream(file);
	const decoded = compressed ? source.pipe(createZstdDecompress()) : source;
	if (compressed) source.on('error', err => decoded.destroy(err));
	const utf8 = new TextDecoder('utf-8', { fatal: true });
	let header, rest = '', buffer = '', changed = false;
	const flush = () => {
		if (buffer) appendFileSync(tmp, compressed ? encode(buffer) : buffer, { mode: 0o600 });
		buffer = '';
	};
	try {
		for await (const chunk of decoded) {
			const text = rest + utf8.decode(chunk, { stream: true });
			let i = 0, j;
			while ((j = text.indexOf('\n', i)) >= 0) {
				let line = text.slice(i, j);
				i = j + 1;
				const item = JSON.parse(line);
				const first = !header;
				if (first) {
					requireOk(item.type === 'session' && typeof item.id === 'string' && item.id, 'invalid header');
					requireOk(sessionKey(item.id) === dirname(file).split(sep).pop() &&
						projectKey(item.cwd) === dirname(dirname(file)).split(sep).pop(), 'misplaced log');
					header = item;
				}
				const data = first ? item : item.type === 'working-directory/change' ? item.data : undefined;
				if (data && remap(data.cwd) !== data.cwd) {
					data.cwd = remap(data.cwd);
					line = JSON.stringify(item);
					summary[first ? 'headers' : 'cwdChanges']++;
					changed = true;
				}
				buffer += line + '\n';
				if (first || buffer.length >= 1024 * 1024) flush();
			}
			rest = text.slice(i);
			requireOk(rest.length <= 64 * 1024 * 1024, 'record too large');
		}
		requireOk(header && !rest && !utf8.decode(), 'incomplete session log');
		flush();
	} finally {
		source.destroy();
	}
	return { id: header.id, cwd: header.cwd, changed };
}

function entries(dir, folders) {
	requireOk(lstatSync(dir).isDirectory(), 'missing or linked directory');
	const files = readdirSync(dir, { withFileTypes: true });
	requireOk(files.every(f => folders ? f.isDirectory() : f.isFile()), 'unexpected entry in session tree');
	return files.map(x => x.name);
}

async function copyLogs(state, out, remap, summary) {
	const sessions = new Map();
	const tmp = join(out, 'generation.tmp');
	for (const project of entries(join(state, 'sessions'), true)) {
		for (const key of entries(join(state, 'sessions', project), true)) {
			const src = join(state, 'sessions', project, key);
			let target;
			for (const name of entries(src, false)) {
				if (name === 'session.lock') continue;
				requireOk(/^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/.test(name), 'unknown session artifact');
				const file = join(src, name);
				const { id, cwd, changed } = await transformLog(file, tmp, remap, summary);
				if (!target) {
					requireOk(!sessions.has(id), 'session has multiple locations');
					sessions.set(id, cwd);
					target = join(out, 'sessions', projectKey(cwd), key);
					requireOk(!existsSync(target), 'session collision');
					mkdirSync(target, { recursive: true });
				}
				requireOk(sessions.has(id) && sessions.get(id) === cwd, 'generations disagree');
				if (changed) renameSync(tmp, join(target, name));
				else {
					rmSync(tmp);
					copyFileSync(file, join(target, name));
				}
				summary.generations++;
			}
			requireOk(target, 'session directory without logs');
		}
	}
	return sessions;
}

function registry(state, out, remap, summary) {
	const storage = join(state, 'storages');
	requireOk(lstatSync(storage).isDirectory(), 'unsafe storage directory');
	const registry = json(join(storage, 'workspace.json'));
	const rows = Object.values(registry.tables.workspaces);
	const paths = new Set();
	for (const row of rows) {
		const path = remap(row.path);
		if (path !== row.path) summary.workspaces++;
		requireOk(typeof path === 'string' && !paths.has(path), 'workspace collision');
		row.path = path;
		paths.add(path);
	}
	// Projection data is derived from log bytes. Do not carry stale identities or cwd values forward.
	mkdirSync(join(out, 'storages/session_projcache'), { recursive: true });
	write(join(out, 'storages/workspace.json'), registry);
}

function bindings(state, out, remap, sessions, summary) {
	const dir = join(state, 'fish-soul'), copy = join(out, 'fish-soul');
	requireOk(lstatSync(dir).isDirectory() && !existsSync(join(dir, 'soul.db-journal')), 'unsafe database source');
	mkdirSync(copy);
	for (const name of ['soul.db', 'soul.db-wal']) {
		const file = join(dir, name);
		if (name.endsWith('-wal') && !existsSync(file)) continue;
		requireOk(regular(file), 'missing or unsafe database');
		copyFileSync(file, join(copy, name));
	}
	const db = new DatabaseSync(join(copy, 'soul.db'));
	try {
		db.exec('BEGIN IMMEDIATE');
		const rows = db.prepare('SELECT id, session_id, workspace_path FROM chat_session').all();
		const update = db.prepare('UPDATE chat_session SET workspace_path = ? WHERE id = ?');
		for (const row of rows) {
			const cwd = remap(row.workspace_path);
			if (cwd === row.workspace_path) continue;
			requireOk(sessions.get(row.session_id) === cwd, 'binding has no matching log');
			summary.bindings += Number(update.run(cwd, row.id).changes);
		}
		db.exec('COMMIT');
		requireOk(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'database integrity');
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	} finally {
		db.close();
	}
}

export async function relocate({ state, from, to, output }) {
	requireOk([from, to].every(p => isAbsolute(p) && resolve(p) === p && p !== sep) &&
		!nested(from, to) && !nested(to, from), 'use separate absolute workspace paths');
	const root = realpathSync(state), out = resolve(output);
	requireOk(root === resolve(state) && !nested(out, root) && realpathSync(dirname(out)) === dirname(out),
		'output must be outside the offline state');
	const remap = path => mapPath(path, from, to);
	const summary = { workspaces: 0, bindings: 0, headers: 0, cwdChanges: 0, generations: 0 };
	mkdirSync(out, { mode: 0o700 });
	try {
		registry(root, out, remap, summary);
		const sessions = await copyLogs(root, out, remap, summary);
		bindings(root, out, remap, sessions, summary);
		requireOk(summary.workspaces || summary.headers || summary.cwdChanges, 'nothing to relocate');
		return summary;
	} catch (err) {
		rmSync(out, { recursive: true, force: true });
		throw err;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.umask(0o077);
	const str = { type: 'string' };
	const { values } = parseArgs({ options: { state: str, from: str, to: str, output: str } });
	try {
		console.log(JSON.stringify(await relocate(values)));
	} catch (err) {
		console.error('Cannot relocate offline state. Check paths, session headers, bindings and database integrity.',
			err.code || '');
		process.exitCode = 1;
	}
}

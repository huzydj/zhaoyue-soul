// Opt-in, private owner-QQ comparison. The recorder owns only its own SQLite file.
// No caller can obtain a hint, message, schedule change or delivery token here.
import { civilDate, shiftDate, dayStart } from './civil-time.js';
import { createHmac, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureRoutineSchema, observeRoutineInput, windowFor } from './routine-engine.js';
import { classifyObservation } from './routine-observation-rules.js';

const HOUR = 3600000, DAY = 24 * HOUR;
const slots = [['wake', 'workdayWakeup'], ['evening', 'eveningWinddown']];
const unavailable = { summary: () => ({ error: true }), record() {}, close() {} };

export function openObservation(home, personaName = () => '') {
	const dir = join(home, 'routine-observation');
	const flag = join(dir, 'enabled');
	if (!existsSync(flag)) return null;
	let db;
	try {
		const file = join(dir, 'observation.sqlite');
		if (!lstatSync(dir).isDirectory() || !lstatSync(flag).isFile()) return unavailable;
		chmodSync(dir, 0o700);
		const info = lstatSync(file, { throwIfNoEntry:false });
		if (!info) writeFileSync(file, '', { flag:'wx', mode:0o600 });
		else if (!info.isFile() || info.nlink !== 1) return unavailable;
		db = new DatabaseSync(file);
		// A renamed copy of the main database must never pass as a fresh pilot.
		if (info?.size && db.prepare('PRAGMA application_id').get().application_id !== 0x46534331) {
			db.close();
			return unavailable;
		}
		chmodSync(file, 0o600);
		db.exec('PRAGMA busy_timeout=25; PRAGMA journal_mode=WAL');
		if (!info?.size) db.exec('PRAGMA application_id=0x46534331');
		ensureRoutineSchema(db);
		db.exec(`
			CREATE TABLE IF NOT EXISTS run (
				singleton INTEGER PRIMARY KEY CHECK(singleton=1), seed TEXT, owner TEXT, started INTEGER
			);
			CREATE TABLE IF NOT EXISTS seen (token TEXT PRIMARY KEY, at INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS samples (
				at INTEGER NOT NULL, slot TEXT, baseline INTEGER, candidate INTEGER, study INTEGER, blocked TEXT
			);
			CREATE INDEX IF NOT EXISTS samples_at ON samples(at);
			CREATE TABLE IF NOT EXISTS control (slot TEXT PRIMARY KEY, disabled INTEGER DEFAULT 0, closed TEXT);
			CREATE TABLE IF NOT EXISTS invitation (starts INTEGER, expires INTEGER);
		`);
		db.prepare('INSERT OR IGNORE INTO run VALUES(1,?,NULL,?)').run(randomUUID(), Date.now());
		db.prepare('UPDATE run SET started=?').run(Date.now());
		const seed = db.prepare('SELECT seed FROM run').get().seed;
		const hash = (...values) => createHmac('sha256', seed).update(JSON.stringify(values)).digest('hex');
		function prune(now) {
			for (const [table, col] of [['samples','at'],['seen','at'],['routine_shadow_log','at'],['routine_occurrence','touched_at']]) {
				db.prepare('DELETE FROM ' + table + ' WHERE ' + col + ' < ?').run(now - 30 * DAY);
			}
			db.prepare('DELETE FROM invitation WHERE expires<=?').run(now);
		}
		prune(Date.now());
		let error = false, failures = 0;
		function failed() { error = true; failures++; }
		const timer = setInterval(() => { try { prune(Date.now()); } catch { failed(); } }, HOUR);
		timer.unref();
		function record(cfg, scope, parts, now = Date.now()) {
			try {
				if (cfg?.mode !== 'shadow' || !/^private:\d+$/.test(scope) || !parts?.size) return;
				const batch = [...parts.values()];
				const at = batch.at(-1).at;
				if (batch.some((v,i) => !Number.isSafeInteger(v.at) || v.at > now + 5000 ||
					now - v.at > 15 * 60000 || (i && v.at < batch[i-1].at))) return;
				const text = batch.map(v => v.text).join('\n').trim();
				if (!text || text.length > 4000) return;
				const tokens = [...parts.keys()].map(id => hash(scope, id));
				const owner = hash(scope);
				db.exec('BEGIN IMMEDIATE');
				if (db.prepare('SELECT owner FROM run').get().owner !== owner) {
					// A changed binding must not inherit even another owner's simulated choices.
					for (const table of ['control','invitation','samples','seen','routine_preference','routine_shadow_log','routine_occurrence']) {
						db.exec('DELETE FROM ' + table);
					}
					db.prepare('UPDATE run SET owner=?').run(owner);
				}
				const last = db.prepare('SELECT MAX(at) AS at FROM samples').get().at;
				if (last > at || tokens.some(t => !db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?)').run(t, at).changes)) {
					db.exec('ROLLBACK');
					return;
				}
				compare(db, cfg, at, text, personaName());
				db.exec('COMMIT');
				error = false;
			} catch {
				if (db?.isTransaction) { try { db.exec('ROLLBACK'); } catch {} }
				failed();
			}
		}
		function summary(now = Date.now()) {
			const health = failures ? { failures } : {};
			if (error) return { error, ...health };
			try {
				return { ...health, ...db.prepare(`SELECT COUNT(*) turns, TOTAL(slot='wake') wake, TOTAL(slot='evening') evening,
					TOTAL(baseline) baseline, TOTAL(candidate) candidate, TOTAL(study) study
					FROM samples WHERE at>=? AND at<=?`).get(now - 7 * DAY, now) };
			} catch { return { error: true, ...health }; }
		}
		return { record, summary, close() { clearInterval(timer); db.close(); } };
	} catch {
		try { db?.close(); } catch {}
		return unavailable;
	}
}

function compare(db, cfg, at, text, name) {
	// Reuse the production rules against separate empty tables, including their own budget.
	const before = db.prepare("SELECT COUNT(*) n FROM routine_shadow_log WHERE reason='would_chat' AND at=?").get(at);
	observeRoutineInput(db, cfg, { origin:'qq', text, now:at });
	const after = db.prepare("SELECT COUNT(*) n FROM routine_shadow_log WHERE reason='would_chat' AND at=?").get(at);
	const result = classifyObservation(text, name);
	let slot = 'outside', candidate = 0, blocked = result.block;
	const generalStop = result.block === 'decline' && result.plan !== 'cancel' &&
		!slots.some(([key]) => ['mute','disable'].includes(result[key]));
	for (const [key, name] of slots) {
		const win = windowFor(cfg, name, at);
		const action = result[key];
		const state = db.prepare('SELECT * FROM control WHERE slot=?').get(key) ?? { disabled:0, closed:null };
		if (action === 'disable' || action === 'resume') state.disabled = Number(action === 'disable');
		if (win && (action === 'mute' || (win.inside && (action === 'done' || generalStop)))) state.closed = win.serviceDate;
		if (win?.inside) {
			slot = key;
			if (action === 'cue' && result.block === 'none') {
				if (state.disabled || state.closed === win.serviceDate) blocked = 'closed';
				else if (db.prepare('SELECT 1 FROM samples WHERE candidate=1 AND at>? LIMIT 1').get(at - DAY)) blocked = 'budget';
				else candidate = 1;
			}
		}
		db.prepare('INSERT OR REPLACE INTO control VALUES(?,?,?)').run(key, state.disabled, state.closed);
	}
	// A study invitation can be consumed once, only on an explicit return in this chat.
	const plan = result.plan;
	let study = 0;
	db.prepare('DELETE FROM invitation WHERE expires<=?').run(at);
	if (['cancel','done','hold'].includes(plan) || ['decline','distress','hard','busy','travel'].includes(result.block)) {
		db.exec('DELETE FROM invitation');
	} else if (plan === 'invite' || plan === 'tomorrow') {
		const tomorrow = shiftDate(civilDate(at), 1);
		const midnight = dayStart(tomorrow);
		db.exec('DELETE FROM invitation');
		db.prepare('INSERT INTO invitation VALUES(?,?)').run(plan === 'invite' ? at : midnight,
			plan === 'invite' ? at + 6 * HOUR : Math.min(dayStart(shiftDate(tomorrow, 1)), at + 36 * HOUR));
	} else if (plan === 'return' && db.prepare('SELECT 1 FROM invitation WHERE starts<=?').get(at)) {
		db.exec('DELETE FROM invitation');
		if (!db.prepare('SELECT 1 FROM samples WHERE study=1 AND at>? LIMIT 1').get(at - DAY)) study = 1;
		else blocked = 'budget';
	}
	db.prepare('INSERT INTO samples VALUES(?,?,?,?,?,?)').run(at, slot, Number(after.n > before.n), candidate, study, blocked);
}

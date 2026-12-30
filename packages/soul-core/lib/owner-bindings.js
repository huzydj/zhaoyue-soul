/**
 * Owner binding policy and persistence for one gateway. Only a DSH adapter
 * inspects sessions or applies presets. This service owns anchor selection,
 * the binding transaction and the order of changes to the schedule domain.
 */
import { findChatSession, findChatSessionBySessionId } from './storage/sessions.js';
import { getKv, setKv } from './storage/kv.js';
import { OWNER_WEB_CHANNEL_ID, SESSION_ID_PATTERN } from './gateway-constants.js';
import { platformOf } from './gateway-util.js';
import { previousRoleThrough, previousPerson } from './private-bindings.js';
import { movedOwnerSchedule, recoverReminderTargets, rememberReminderOrigins, scheduleSession } from './reminder-targets.js';
import { anchorKey, chooseKey } from './owner-session.js';

const modelSourceKey = 'owner.legacyModelChannel';
const modelCandidatesKey = 'owner.legacyModelCandidates';

function canBind(row) {
	return !row || (!row.merged_into && row.channel === 'hub' && row.channel_id === OWNER_WEB_CHANNEL_ID);
}

// Follow each proven root backwards, checking *every* edge. A merge across
// an account or role boundary must also stop traversal to earlier sessions.
function mergedAncestors(db, roots) {
	if (!roots.length || !Object.hasOwn(roots[0], 'merged_into')) return [];
	const prior = db.prepare(`WITH RECURSIVE merged(sid) AS (
		VALUES (?)
		UNION
		SELECT p.session_id FROM chat_session p JOIN merged ON p.merged_into = merged.sid
		WHERE p.status = 'retired' AND p.channel = ? AND p.channel_id = ? AND p.id > ?
	) SELECT c.* FROM chat_session c JOIN merged ON c.session_id = merged.sid WHERE c.status = 'retired'`);
	return roots.flatMap(r => prior.all(r.session_id, r.channel, r.channel_id, previousRoleThrough(db, r.channel_id)));
}

// Convert old, *proven* owner rows once, before rebuilding the live map.
// Keep DSH history, the activation id and workspace intact. A current account
// setting alone is never evidence about the former holder of a private chat.
export function migrateOwnerAnchor(db, getConfig) {
	const old = getKv(db, 'chat.privateBindings', {});
	const pointer = getKv(db, anchorKey, null, false);
	const pending = getKv(db, chooseKey, false, true) || pointer === false;
	const rows = db.prepare(`SELECT * FROM chat_session WHERE status = 'active'
		AND channel IN ('qq','bili','hub')`).all();
	const hubs = rows.filter(r => r.channel === 'hub' && r.channel_id === OWNER_WEB_CHANNEL_ID && !r.merged_into);
	const legacy = rows.filter(r => !r.merged_into && /^(private|bili):/.test(r.channel_id) &&
		r.channel === platformOf(r.channel_id) && r.id > previousRoleThrough(db, r.channel_id) &&
		(old[r.channel_id]?.person ?? previousPerson(db, r.channel_id, r.session_id)) === 'master');
	// Older automatic hub opens did not persist a pointer. A unique active
	// hub can repair that omission, but never override an explicit choice.
	if (!legacy.length && (!hubs.length || (!pending && hubs.length === 1 && hubs[0].session_id === pointer))) return;
	const candidates = [...hubs, ...legacy];
	let selected;
	if (!pending) selected = pointer ? candidates.find(r => r.session_id === pointer)
		: candidates.length === 1 ? candidates[0] : null;
	db.exec('BEGIN IMMEDIATE');
	try {
		const ancestors = mergedAncestors(db, legacy);
		rememberReminderOrigins(db, [...legacy, ...ancestors]);
		// Keep merged_into and retired status. These rows are never candidates
		// for binding, only evidence for schedule recovery and its QQ target.
		if (ancestors.length) {
			const relabel = db.prepare(`UPDATE chat_session SET channel = 'hub', channel_id = ?
				WHERE id = ? AND status = 'retired' AND merged_into IS NOT NULL`);
			for (const row of ancestors) relabel.run(OWNER_WEB_CHANNEL_ID, row.id);
		}
		const promote = db.prepare(`UPDATE chat_session SET channel = 'hub', channel_id = ?, status = ?
			WHERE id = ? AND status = 'active'`);
		for (const row of candidates) promote.run(OWNER_WEB_CHANNEL_ID, row === selected ? 'active' : 'retired', row.id);
		// A storage-only migration must not revoke pending receipts if their
		// physical origin, target and owner have stayed the same.
		if (selected) {
			let changed = false;
			for (const binding of Object.values(old)) {
				if (binding.person !== 'master' || binding.anchor !== selected.channel_id || binding.anchor === OWNER_WEB_CHANNEL_ID) continue;
				binding.anchor = OWNER_WEB_CHANNEL_ID;
				changed = true;
			}
			if (changed) setKv(db, 'chat.privateBindings', old);
			setKv(db, anchorKey, selected.session_id);
			if (selected.channel_id !== OWNER_WEB_CHANNEL_ID) setKv(db, modelSourceKey, selected.channel_id);
		} else {
			setKv(db, chooseKey, true);
			// Freeze the original choice with the proven row. A later guest
			// override on the same physical channel must not follow it to hub.
			const overrides = getConfig && modelOverrides(getConfig());
			if (legacy.length) setKv(db, modelCandidatesKey, legacy.map(r => ({
				sessionId: r.session_id, bindingId: r.id, channelId: r.channel_id,
				original: overrides && overrideSignature(overrides, r.channel_id)
			})));
		}
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

function modelOverrides(config) {
	return Array.isArray(config?.chatModels?.overrides) ? config.chatModels.overrides : [];
}

function overrideSignature(overrides, channelId) {
	const item = overrides.find(o => o?.channelId === channelId);
	return item ? JSON.stringify([item.provider, item.model, item.reasoningEffort]) : null;
}

// Complete a one-time transfer *only* from the previous proven owner row.
// Leave a marker until the atomic panel write succeeds so a crash is safe.
export function migrateOwnerModel(db, config, saveConfig) {
	const source = getKv(db, modelSourceKey);
	if (!source) return;
	const candidates = getKv(db, modelCandidatesKey, []);
	const overrides = modelOverrides(config);
	const original = candidates.find(c => c.channelId === source)?.original;
	const current = overrideSignature(overrides, source);
	if (current && (original === undefined || current === original)) {
		const explicit = overrides.some(o => o?.channelId === OWNER_WEB_CHANNEL_ID);
		const next = overrides.filter(o => !explicit || o?.channelId !== source)
			.map(o => o?.channelId === source ? { ...o, channelId: OWNER_WEB_CHANNEL_ID } : o);
		saveConfig({ chatModels: { overrides: next } });
	}
	db.prepare('DELETE FROM kv WHERE key IN (?, ?)').run(modelSourceKey, modelCandidatesKey);
}

export class OwnerBindings {
	#pending = Promise.resolve();
	#lastSync;
	#migrateModel;

	constructor({ db, accounts, getSchedule, prepareSession, publish, stopped, log = () => {} }) {
		this.db = db;
		this.accounts = accounts;
		this.getSchedule = getSchedule;
		this.prepareSession = prepareSession;
		this.publish = publish;
		this.stopped = stopped;
		this.log = log;
	}

	attachModelMigration(getConfig, saveConfig) {
		this.#migrateModel = () => {
			try { migrateOwnerModel(this.db, getConfig(), saveConfig); }
			catch {
				const warning = '旧主会话模型覆盖尚未迁移，请检查配置写入权限后重新绑定或重启。';
				this.log('warn', warning);
				return warning;
			}
		};
		this.#migrateModel();
	}

	get qqChannel() {
		const { qq } = this.accounts;
		return /^\d{5,12}$/.test(qq) ? 'private:' + qq : '';
	}

	get targetChannel() { return OWNER_WEB_CHANNEL_ID; }
	get anchorChannel() { return OWNER_WEB_CHANNEL_ID; }

	isMasterChannel(channelId) {
		return !!channelId && (channelId === OWNER_WEB_CHANNEL_ID || channelId === this.qqChannel ||
			(!!this.accounts.bili && channelId === 'bili:' + this.accounts.bili));
	}

	anchorSession() {
		return findChatSession(this.db, 'hub', OWNER_WEB_CHANNEL_ID);
	}

	get needsSelection() {
		const pointer = getKv(this.db, anchorKey, null, false);
		return !!getKv(this.db, chooseKey, false, true) || pointer === false ||
			(!!pointer && this.anchorSession()?.session_id !== pointer);
	}

	sessionIds() {
		// Schedule recovery only follows proven owner sessions. Never discover
		// historical tasks by matching today's QQ/Bili account numbers.
		const rows = this.db.prepare(`WITH RECURSIVE owned(session_id) AS (
			SELECT session_id FROM chat_session WHERE channel = 'hub' AND channel_id = ? AND merged_into IS NULL
			UNION
			SELECT prior.session_id FROM chat_session prior JOIN owned ON prior.merged_into = owned.session_id
			WHERE prior.channel = 'hub' AND prior.channel_id = ?
		) SELECT session_id FROM owned`).all(OWNER_WEB_CHANNEL_ID, OWNER_WEB_CHANNEL_ID);
		return new Set(rows.map(row => row.session_id));
	}

	async summary() {
		let entries = [];
		try {
			const domain = await this.getSchedule()?.getDomain?.();
			entries = [...(domain?.table?.('tasks')?.entries?.() ?? [])];
		} catch (error) {
			this.log('warn', `[fish-soul] 读取主人定时任务失败：${error instanceof Error ? error.message : error}`);
		}
		const channelId = this.anchorChannel;
		const anchor = this.anchorSession({ remember: false });
		const anchorSessionId = anchor?.status === 'active' ? anchor.session_id : '';
		const recentMasterSessions = this.db.prepare(`SELECT * FROM chat_session
			WHERE channel = ? AND channel_id = ? AND merged_into IS NULL AND id > ?
			ORDER BY COALESCE(last_inbound_at, created_at) DESC, rowid DESC LIMIT 12`).all(platformOf(channelId), channelId, previousRoleThrough(this.db, channelId)).map(row => ({
			sessionId: row.session_id, title: row.title, status: row.status, createdAt: row.created_at,
			lastInboundAt: row.last_inbound_at, workspacePath: row.workspace_path, isAnchor: row.session_id === anchorSessionId
		}));
		const boundSchedules = [];
		const ids = this.sessionIds();
		if (anchorSessionId) ids.add(anchorSessionId);
		for (const [id, task] of entries) {
			const sessionId = scheduleSession(task);
			if (task?.status !== 'active' || !ids.has(sessionId)) continue;
			const record = task.record;
			boundSchedules.push({
				id, title: record?.title || id, kind: record?.kind || '',
				time: record?.time || record?.scheduledAt || '', sessionId,
				boundToAnchor: sessionId === anchorSessionId
			});
		}
		return {
			masterQq: this.accounts.qq, channelId, anchorSessionId, needsSelection: this.needsSelection,
			anchorTitle: anchor?.title || '', boundSchedules, recentMasterSessions
		};
	}

	// One queue per gateway. Explicit rebinds, automatic owner session opens
	// and scheduled maintenance share it. A failed job rejects only its caller.
	#serialize(job) {
		const result = this.#pending.then(job);
		this.#pending = result.catch(() => {});
		return result;
	}

	openSession(channelId, open) {
		if (!this.isMasterChannel(channelId)) return open();
		return this.#serialize(() => {
			if (this.stopped()) throw new Error('网关已停止');
			return open();
		});
	}

	async bind(sessionId, { expectedChannel } = {}) {
		sessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
		if (!SESSION_ID_PATTERN.test(sessionId)) return { ok: false, error: '会话 ID 无效' };
		// Pin consent before entering the queue, even for legacy callers.
		const channelId = this.targetChannel;
		if (expectedChannel && expectedChannel !== channelId) return { ok: false, error: '主会话目标已变更，请刷新后重试' };
		return this.#serialize(async () => {
			if (this.stopped()) return { ok: false, error: '网关已停止' };
			const existing = findChatSessionBySessionId(this.db, sessionId);
			if (!canBind(existing)) return { ok: false, error: '该会话已绑定到非主人聊天' };
			const prepared = await this.prepareSession(sessionId, channelId, existing?.workspace_path);
			if (prepared.error) return { ok: false, error: prepared.error };
			if (this.stopped()) return { ok: false, error: '网关已停止' };
			const row = this.#commit(sessionId, channelId, prepared.workspacePath);
			if (!row) return { ok: false, error: '会话归属已变更，请重新确认' };
			this.publish(row);
			const warning = this.#migrateModel?.();
			const { migrated } = await this.#sync(sessionId, true);
			if (!this.stopped() && this.isMasterChannel(channelId)) await prepared.apply?.();
			return { ok: true, sessionId, migratedSchedules: migrated, ...(warning && { warning }) };
		});
	}

	// The first owner turn may create a real DSH session. Recheck the
	// absence of an anchor under the same lock as the pointer write.
	createAnchor(sessionId, workspacePath, title) {
		const row = this.#commit(sessionId, this.anchorChannel, workspacePath, { initial: true, title });
		if (!row) throw new Error('主会话绑定已变更，请重新确认');
		return row;
	}

	#commit(sessionId, channelId, workspacePath, { initial = false, title = '' } = {}) {
		const channel = platformOf(channelId);
		const now = Date.now();
		this.db.exec('BEGIN IMMEDIATE');
		try {
			// Session observation and setup can await other DSH work. Re-read
			// ownership under the same write lock as the handoff.
			const row = findChatSessionBySessionId(this.db, sessionId);
			if (!canBind(row) || (initial && (row || this.anchorSession() || this.needsSelection))) {
				this.db.exec('ROLLBACK');
				return null;
			}
			this.db.prepare(`UPDATE chat_session SET status = 'retired'
				WHERE channel = ? AND channel_id = ? AND status = 'active' AND session_id <> ?`).run(channel, channelId, sessionId);
			if (row) {
				// A new activation must invalidate tickets for this DSH session's
				// previous binding, even if both channels have the same owner.
				this.db.prepare(`UPDATE chat_session SET
					id = CASE WHEN status = 'active' AND channel_id = ? THEN id ELSE (SELECT MAX(id) + 1 FROM chat_session) END,
					channel = ?, channel_id = ?, status = 'active',
					last_inbound_at = MAX(COALESCE(last_inbound_at, 0), ?) WHERE session_id = ?`).run(channelId, channel, channelId, now, sessionId);
			} else {
				this.db.prepare(`INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, created_at, last_inbound_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)`).run(channel, channelId, sessionId, workspacePath, title, now, initial ? null : now);
			}
			setKv(this.db, anchorKey, sessionId);
			if (getKv(this.db, chooseKey, false, true)) {
				const old = getKv(this.db, modelCandidatesKey, []).find(c =>
					c.sessionId === sessionId && c.bindingId === row?.id);
				if (old) setKv(this.db, modelSourceKey, old.channelId);
				else this.db.prepare('DELETE FROM kv WHERE key=?').run(modelCandidatesKey);
				setKv(this.db, chooseKey, false);
			}
			const current = findChatSessionBySessionId(this.db, sessionId);
			this.db.exec('COMMIT');
			return current;
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
	}

	syncSchedules(targetSessionId = '', { force = false } = {}) {
		return this.#serialize(() => this.#sync(targetSessionId, force));
	}

	async #sync(targetSessionId, force) {
		if (this.stopped()) return { migrated: 0, target: targetSessionId };
		const anchor = this.anchorSession({ remember: false });
		const target = String(targetSessionId || anchor?.session_id || '').trim();
		const unchanged = { migrated: 0, target };
		if (!target || anchor?.status !== 'active' || anchor.session_id !== target) return unchanged;
		const key = JSON.stringify([target, anchor.id]);
		if (!force && this.#lastSync === key) return { ...unchanged, skipped: true };
		this.#lastSync = undefined;
		const schedule = this.getSchedule();
		if (!schedule?.getDomain) return unchanged;
		const ids = this.sessionIds();
		const run = async () => {
			const domain = await schedule.getDomain();
			const tasks = domain?.table?.('tasks');
			if (!tasks?.entries || !tasks?.put) return 0;
			// The scheduler's own queue can delay admission. Never use a stale
			// binding after an await, including between task writes.
			const current = () => !this.stopped() && this.anchorSession({ remember: false })?.id === anchor.id;
			if (!current()) return 0;
			let count = 0;
			try {
				// A storage-only QQ -> hub migration keeps the same session id.
				recoverReminderTargets(this.db, tasks, ids, this.log);
				for (const [id, task] of tasks.entries()) {
					const moved = movedOwnerSchedule(task, ids, target);
					if (!moved) continue;
					await tasks.put(id, moved);
					count++;
					if (!current()) return count;
				}
				this.#lastSync = key;
			} finally {
				if (count) {
					try { schedule.emitChanged?.(); } catch {}
					try { schedule.runtime?.requestDrive?.(); } catch {}
				}
			}
			return count;
		};
		const migrated = typeof schedule.serialize === 'function' ? await schedule.serialize(run) : await run();
		if (migrated > 0) this.log('info', `[fish-soul] 已将 ${migrated} 个主人定时任务自动绑定到主会话 ${target}`);
		return { migrated, target };
	}
}

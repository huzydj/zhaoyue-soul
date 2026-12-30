import { biliIdentity } from '../account-identity.js';
import { getKv, setKv } from './kv.js';

/**
 * 人物印象（v0.6）：Dream 按这个人的记忆写的一段画像，进聊天上下文；主人在设置页改过就锁住（Dream 不再改）。
 * 存 kv `profile.<ownerId>` = { text, by: 'dream'|'user', locked, updatedAt }。
 */
export function getProfile(db, ownerId) {
	const v = getKv(db, `profile.${ownerId}`, null);
	return v !== null && typeof v === 'object' && typeof v.text === 'string' ? v : null;
}

export function setProfile(db, ownerId, { text, by = 'dream', locked = false, updatedAt }) {
	const clean = String(text ?? '').trim().slice(0, 400);
	if (clean === '') { db.prepare('DELETE FROM kv WHERE key = ?').run(`profile.${ownerId}`); return null; }
	const v = { text: clean, by, locked: locked === true, updatedAt: Number(updatedAt) || Date.now() };
	setKv(db, `profile.${ownerId}`, v);
	return v;
}

/** 只读查人（工具调用用）：不自增 interaction_count，避免关系阶段被工具调用刷高。 */
export function findPersonByQq(db, qqUin) {
	if (!qqUin) return null;
	return db.prepare('SELECT * FROM person WHERE qq_uin = ?').get(qqUin) ?? null;
}

export function findPersonByBili(db, uid) {
	if (!uid) return null;
	return db.prepare('SELECT * FROM person WHERE bili_uid = ?').get(String(uid)) ?? null;
}

export function findPersonByDouyin(db, name) {
	if (!name) return null;
	return db.prepare('SELECT * FROM person WHERE douyin_uid = ?').get(String(name)) ?? null;
}

const PLATFORM_COLUMN = { bili: 'bili_uid', douyin: 'douyin_uid', private: 'qq_uin' };

function accountTransaction(db, fn) {
	db.exec('BEGIN IMMEDIATE');
	try {
		const result = fn();
		db.exec('COMMIT');
		return result;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

// The optional text archive has no owner column. Its timestamps are wall
// time. Exclude even the boundary millisecond after a reassignment.
function rememberGuest(db, platform, uid, guest) {
	const key = 'account.guest.' + platform + ':' + uid;
	setKv(db, key, { guest: guest ?? getKv(db, key)?.guest, since: Date.now() + 1 });
}

// A guest's own identity can be parked during a link or promotion. Revoking
// the link restores that guest, not the QQ contact or master they last used.
function accountPerson(db, platform, uid, name, nowMs, target = null) {
	const col = PLATFORM_COLUMN[platform];
	const previous = db.prepare(`SELECT * FROM person WHERE ${col} = ?`).get(uid);
	const separate = row => row && row.canonical_id !== 'master' &&
		(platform === 'private' || (!row.qq_uin && !row[platform === 'bili' ? 'douyin_uid' : 'bili_uid']));
	if (previous && (target ? previous.canonical_id === target.canonical_id : separate(previous))) return previous;
	const guestKey = 'account.guest.' + platform + ':' + uid;
	// Old databases kept only the last Bili UID on a QQ contact. A missing
	// credential cannot establish who owned older, unlabelled transcripts.
	if (!previous && (platform === 'bili' || target?.canonical_id === 'master')) rememberGuest(db, platform, uid);
	if (previous) {
		rememberGuest(db, platform, uid, separate(previous) ? previous.canonical_id : undefined);
		// Removing a QQ credential must not convert its linked Bili account
		// into a standalone holder of the former QQ history.
		const detach = platform === 'private' && previous.canonical_id !== 'master' ? ', bili_uid=NULL' : '';
		if (detach && previous.bili_uid) rememberGuest(db, 'bili', previous.bili_uid);
		db.prepare(`UPDATE person SET ${col}=NULL${detach} WHERE canonical_id=?`).run(previous.canonical_id);
	}
	if (!target) {
		const parkedId = getKv(db, guestKey)?.guest;
		const parked = parkedId && db.prepare('SELECT * FROM person WHERE canonical_id=?').get(parkedId);
		if (separate(parked) && !parked[col] && !parked.deleted_at) target = parked;
	}
	if (!target) {
		return db.prepare(`
			INSERT INTO person (canonical_id, ${col}, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at)
			VALUES (?, ?, ?, 'stranger', 0, ?, ?) RETURNING *
		`).get(randomCanonicalId(), uid, name || uid, nowMs, nowMs);
	}
	if (target[col]) rememberGuest(db, platform, target[col]);
	return db.prepare(`UPDATE person SET ${col}=? WHERE canonical_id=? RETURNING *`).get(uid, target.canonical_id);
}

function interacted(db, person, nickname, nowMs) {
	return db.prepare(`
		UPDATE person SET interaction_count=interaction_count+1, last_seen_at=?,
		display_name=CASE WHEN ? <> '' THEN ? ELSE display_name END
		WHERE canonical_id=? RETURNING *
	`).get(nowMs, nickname, nickname, person.canonical_id);
}

export function resolveOrCreateBiliPerson(db, { biliUid, nickname, nowMs, masterBiliUid, masterQqUin, linkedQq }) {
	return resolveOrCreatePlatformPerson(db, { platform: 'bili', platformId: biliUid, nickname, nowMs, masterId: masterBiliUid, masterQqUin, linkedQq });
}

export function resolveOrCreatePlatformPerson(db, { platform, platformId, nickname, nowMs, masterId, masterQqUin, linkedQq }) {
	if (platform !== 'bili' && platform !== 'douyin') throw new Error(`未知平台 ${platform}`);
	const uid = String(platformId);
	const name = String(nickname ?? '');
	const identity = platform === 'bili' ? biliIdentity(uid, { masterUid: masterId, masterQqUin, linkedQq }) :
		{ owner: !!masterId && uid === String(masterId) };
	return accountTransaction(db, () => {
		let target;
		if (identity.owner) {
			target = ensureMasterPerson(db, nowMs);
			if (identity.qq) target = accountPerson(db, 'private', identity.qq, name, nowMs, target);
		} else if (identity.qq && (masterQqUin != null || findPersonByQq(db, identity.qq)?.canonical_id !== 'master')) {
			target = accountPerson(db, 'private', identity.qq, name, nowMs);
		}
		const person = accountPerson(db, platform, uid, name, nowMs, target);
		return interacted(db, person, target ? '' : name, nowMs);
	});
}

/** 8 位随机 canonical_id（p_xxxxxxxx，十六进制；importer 造新 person 也用同一套）。 */
export function randomCanonicalId() {
	return `p_${Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0')}`;
}

/** 桌面端 / 主人兜底：拿到 canonical_id='master' 的 person 行，没有就建一个。 */
export function ensureMasterPerson(db, nowMs) {
	const row = db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
	if (row) return row;
	db.prepare(`
		INSERT INTO person (canonical_id, display_name, relation_stage, interaction_count, first_seen_at, last_seen_at)
		VALUES ('master', '主人', 'close', 0, ?, ?)
	`).run(nowMs, nowMs);
	return db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
}

/** 主人换号或清空时只变更账号，不改动任何 canonical_id 或历史归属。 */
export function resolveOrCreatePerson(db, { qqUin, nickname, nowMs, masterQqUin }) {
	const uid = String(qqUin ?? '');
	const name = String(nickname ?? '');
	const owner = uid && uid === String(masterQqUin ?? '').trim();
	return accountTransaction(db, () => {
		const target = owner ? ensureMasterPerson(db, nowMs) : null;
		const person = accountPerson(db, 'private', uid, name, nowMs, target);
		return interacted(db, person, name, nowMs);
	});
}

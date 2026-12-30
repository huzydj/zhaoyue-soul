import { CHARACTER_ID } from './instance.js';

const channelId = 'companion:master';
const prefix = 'companion:';

function sourceOf(id) {
	// The memory writer limits source_session to 80 characters. Never let
	// truncation make different shares collide or defeat an exact retry.
	if (typeof id !== 'string' || !id.trim() || prefix.length + id.length > 80) throw new Error('共享记录 ID 无效');
	return prefix + id;
}

// The caller provides the synchronous memory writer with indexing disabled.
// Its normal tokenization and visibility rules still apply inside the lock.
export function companionSummaries(db, insert) {
	const existing = db.prepare(`
		SELECT 1 FROM memory WHERE character_id = ? AND owner_id = ? AND source_session = ? LIMIT 1
	`);
	const active = db.prepare(`
		SELECT content, created_at FROM memory
		WHERE character_id = ? AND owner_id = ? AND channel = 'companion'
			AND source_session GLOB 'companion:?*' AND status = 'active'
			AND valid_to IS NULL AND superseded_by IS NULL
		ORDER BY created_at DESC, id DESC LIMIT 2
	`);

	// Forgotten, expired or superseded memories are still receipts. Replaying
	// a pending file must never restore a recap that the owner removed.
	const saved = (ownerId, id) => Boolean(existing.get(CHARACTER_ID, ownerId, sourceOf(id)));
	function append(ownerId, id, content) {
		const sourceSession = sourceOf(id);
		db.exec('BEGIN IMMEDIATE');
		try {
			let added;
			if (!existing.get(CHARACTER_ID, ownerId, sourceSession)) {
				const memoryId = insert({
					ownerId, channelId, channel: 'companion', kind: 'event', content, importance: 2,
					private: true, sourceSession, evidence: '窗口陪伴小结'
				});
				added = { memoryId, channelId, sourceSession };
			}
			db.exec('COMMIT');
			return added;
		} catch (error) {
			if (db.isTransaction) db.exec('ROLLBACK');
			throw error;
		}
	}
	return { saved, append, recent: ownerId => active.all(CHARACTER_ID, ownerId) };
}

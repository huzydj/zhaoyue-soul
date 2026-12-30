/** 外部聊天 ↔ DSH 会话映射。 */
export function findChatSession(db, channel, channelId) {
	return db.prepare(`
		SELECT * FROM chat_session WHERE channel = ? AND channel_id = ? AND status = 'active'
		ORDER BY id DESC LIMIT 1
	`).get(channel, channelId) ?? null;
}

export function findChatSessionBySessionId(db, sessionId) {
	if (!sessionId) return null;
	return db.prepare('SELECT * FROM chat_session WHERE session_id = ?').get(String(sessionId)) ?? null;
}

export function insertChatSession(db, { channel, channelId, sessionId, workspacePath, title, nowMs }) {
	db.exec('BEGIN');
	try {
		// 同一个聊天只保留一个 active 会话
		db.prepare("UPDATE chat_session SET status = 'retired' WHERE channel = ? AND channel_id = ? AND status = 'active'")
			.run(channel, channelId);
		db.prepare(`
			INSERT INTO chat_session (channel, channel_id, session_id, workspace_path, title, created_at, status)
			VALUES (?, ?, ?, ?, ?, ?, 'active')
		`).run(channel, channelId, sessionId, workspacePath, title ?? '', nowMs);
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	return findChatSession(db, channel, channelId);
}

// Record only the activation that actually accepted this inbound turn.
export function recordSessionInbound(db, sessionId, bindingId, at = Date.now()) {
	db.prepare("UPDATE chat_session SET last_inbound_at = ? WHERE session_id = ? AND id = ? AND status = 'active'")
		.run(at, sessionId, bindingId);
}

export function listChatSessions(db, channel) {
	return db.prepare(`
		SELECT * FROM chat_session WHERE channel = ? AND status = 'active' ORDER BY COALESCE(last_inbound_at, created_at) DESC
	`).all(channel);
}

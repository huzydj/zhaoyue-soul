import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ChatGateway } from '../lib/gateway.js';
import { createToolPolicy } from '../lib/tool-policy.js';

export const session = 'test-session';
export const qq = 'private:12345', bili = 'bili:45678', web = 'owner:master';
export function ownerDeliveryFixture(t, channelId = qq, standalone = false) {
	const db = new DatabaseSync(':memory:');
	db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE person (canonical_id TEXT, qq_uin TEXT, bili_uid TEXT);
		INSERT INTO person VALUES ('master', '12345', '45678');
		CREATE TABLE chat_session (id INTEGER PRIMARY KEY, channel TEXT, channel_id TEXT, session_id TEXT,
			status TEXT, last_inbound_at INTEGER, created_at INTEGER, workspace_path TEXT)`);
	const anchor = channelId === web ? web : standalone ? bili : qq;
	db.prepare("INSERT INTO chat_session VALUES (7, ?, ?, ?, 'active', NULL, 0, '/synthetic')")
		.run(anchor === web ? 'hub' : standalone ? 'bili' : 'qq', anchor, session);
	const config = { masterQqUin: anchor === web ? '' : '12345', qq: { enabled: anchor === qq },
		bili: { enabled: true, autoReply: true, masterUid: '45678' } };
	const opened = [], inbox = [], sent = [];
	const agent = { id: session, session: { id: session, header: {} }, async followup(m) {
		inbox.push(m);
		gw.onSessionEvent(agent, { type: 'user/message', data: { message: JSON.parse(JSON.stringify(m)) } });
	} };
	const ctx = { sessionController: { resolveAgent: async id => { opened.push(id); return { agent }; } } };
	const soul = { beginTurn() {} };
	const gw = new ChatGateway({
		ctx, db, soul, getConfig: () => config,
		channel: { connected: true, send: async id => { sent.push(id); return 'msg-id'; } },
		bili: { connected: true, send: async id => { sent.push('bili:' + id); } }
	});
	gw.ensureSession = async chat => { opened.push(chat.channelId); return agent; };
	gw.applyChatModelFor = async () => {};
	gw.sleepAbortable = async () => true;
	gw.note = () => {};
	const origin = channelId === web ? 'dsh' : channelId === bili ? 'bili-private' : channelId === qq ? 'qq-private' : 'desktop-pet';
	const claim = {
		sourceKind: channelId === qq ? 'fish-soul/qq' : channelId === bili ? 'fish-soul/bili' :
			channelId === web ? 'user' : 'fish-soul/desktop-pet',
		audience: channelId === qq || channelId === bili ? channelId : channelId === web ? 'web-owner' : 'fish-soul/desktop-pet/local',
		human: true, bindingId: 7, turn: 1, toolOrigin: origin, web: channelId === web ? { agent } : undefined
	};
	const current = { channelId, speakers: [{ ownerId: 'user:master' }], channel: origin,
		ownerRequestId: 'local', recallInboundId: 'message' };
	const turns = {
		audienceFor: () => claim, roomTurn: () => false, isClaimedAgent: candidate => candidate === agent,
		recallFor: () => ({ session: current, turn: 1 }), promptSessionFor: () => current, sessionFor: () => current
	};
	const access = createToolPolicy({ gateway: gw, turns, search: {}, getConfig: () => config });
	access.channelTools.ready();
	gw.desktopPetVerified = (id, req) => id === session && req === 'local';
	gw.start({ soul, access });
	t.after(() => { gw.stop(); db.close(); });
	// Historical Bili jobs still have a delivery route, but a new DM cannot start one.
	const job = { id: 'cmd', channelId, bindingId: 7, sessionId: session };
	assert.deepEqual(gw.currentTurnRoute({ agent }), channelId === bili ? undefined : { channelId: channelId || web, bindingId: 7, sessionId: session });
	const rebind = () => {
		db.exec('UPDATE chat_session SET id=8');
		gw.bound.set(session, db.prepare('SELECT * FROM chat_session').get());
	};
	const pause = id => db.prepare("INSERT OR REPLACE INTO kv VALUES ('chat.paused', ?)").run(JSON.stringify({ [id]: -1 }));
	return { gw, db, config, agent, job, claim, opened, inbox, sent, rebind, pause, access };
}

export const scheduleId = 'schedule-11111111-2222-3333-4444-555555555555';
export function scheduledMessage(text, at = new Date(Date.now() - 100).toISOString()) {
	return {
		id: 'delivery-id', role: 'user', source: { kind: 'schedule' },
		content: [{ type: 'text', text: [
			'[SCHEDULE REMINDER]', 'This is a scheduled message from the user',
			'schedule_id_json: ' + JSON.stringify(scheduleId), 'occurrence_at: ' + at,
			'reminder_prompt_json: ' + JSON.stringify(text)
		].join('\n') }]
	};
}

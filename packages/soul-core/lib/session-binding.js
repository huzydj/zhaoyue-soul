import { findChatSession } from './storage/sessions.js';
import { OWNER_WEB_CHANNEL_ID, platformOf } from '@zhaoyue-soul/shared/channel-hints';

// Only the live map can supply a binding. A retired DSH session may still
// be available to chatForSession for history and recovery.
export function boundSession(gateway, sessionId) {
	if (sessionId == null) return;
	const runtime = gateway?.sessionRuntime;
	return runtime?.current ? runtime.current(sessionId) : gateway?.bound?.get(String(sessionId));
}

export function boundSessions(gateway) {
	return gateway?.sessionRuntime?.rows?.() ?? gateway?.bound?.values();
}

// A session ID may survive a rebind. Both maps must still refer to the row
// that was active when the human message or scheduled delivery was claimed.
export function activeSessionBinding(gateway, sessionId, bindingId) {
	if (gateway.stopped || !gateway.isOurSession(sessionId) || !Number.isSafeInteger(bindingId)) return;
	const row = gateway.sessionRuntime?.current || gateway.bound
		? boundSession(gateway, sessionId) : gateway.chatForSession(sessionId);
	if (row?.status !== 'active' || row.id !== bindingId || row.session_id !== sessionId) return;
	const live = findChatSession(gateway.db, platformOf(row.channel_id), row.channel_id);
	if (live?.id === bindingId && live.session_id === sessionId) return row;
}

export function activeOwnerBinding(gateway, sessionId, bindingId) {
	const row = activeSessionBinding(gateway, sessionId, bindingId);
	if (row && /^(?:private|bili|owner):/.test(row.channel_id) && gateway.isMasterChannel(row.channel_id)) return row;
}

// QQ is the verified origin / destination, never the key of the shared DSH
// session. Keep the physical QQ form for queued work from an older binding.
export function matchesOwnerQq(row, channelId, master) {
	return !!master && channelId === 'private:' + master &&
		(row?.channel_id === OWNER_WEB_CHANNEL_ID || row?.channel_id === channelId);
}

// A private address identifies a sender. Only its live mapping to the
// current owner anchor authorizes that sender on this DSH session.
export function ownerAnchor(gateway, anchor) {
	if (!anchor) return false;
	if (gateway.isOwnerAnchor) return Boolean(gateway.isOwnerAnchor(anchor));
	if (anchor === OWNER_WEB_CHANNEL_ID) return true;
	const master = gateway.masterQq?.();
	return Boolean(master && anchor === 'private:' + master);
}

// A physical sender may be the owner without being the DSH anchor.
// Only older installations can use a QQ row instead of the hub.
export function isOwnerAnchorRow(gateway, row) {
	const channel = row?.channel_id;
	if (!ownerAnchor(gateway, channel)) return false;
	if (gateway.ownerAnchorChannelId && gateway.ownerAnchorChannelId() !== channel) return false;
	if (channel === OWNER_WEB_CHANNEL_ID) return row.channel === undefined || row.channel === 'hub';
	return /^private:./.test(channel) && (row.channel === undefined || row.channel === 'qq') &&
		(!gateway.masterQq || channel === 'private:' + gateway.masterQq());
}

export function activeOwnerAnchor(gateway, sessionId, bindingId) {
	const row = activeOwnerBinding(gateway, sessionId, bindingId);
	if (isOwnerAnchorRow(gateway, row)) return row;
}

export function delegatedAgent(agent) {
	const header = agent?.session?.header;
	return Boolean(header?.parentSession || header?.delegationDepth > 0 || header?.origin === 'subagent');
}

export function independentOwnerAgent(agent) {
	return Boolean(agent?.id && agent.session?.id === agent.id && !agent.session.header?.isSeeded && !delegatedAgent(agent));
}

// Capture values, not a mutable row. A rebind can reuse the session ID.
export function bindingSnapshot(row) {
	return { binding: row.id, session: row.session_id, anchor: row.channel_id };
}

export function sameBinding(row, saved) {
	return row?.status === 'active' && row.id === saved.binding &&
		row.session_id === saved.session && row.channel_id === saved.anchor;
}

import { findPersonByBili, findPersonByQq } from './storage/people.js';
import { getKv, setKv } from './storage/kv.js';
import { biliChatInScope, qqChatInScope } from './channel-settings.js';
import { currentBiliIdentity } from './account-identity.js';
import { OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';
import { boundSessions } from './session-binding.js';
import { anchorKey } from './owner-session.js';

const key = 'chat.privateBindings';

export function previousRoleThrough(db, source) {
	return getKv(db, key)?.[source]?.previousRoleThrough ?? 0;
}

// Identity and the DSH anchor are separate. A linked contact still shares
// the QQ person's memory when the QQ transport is off.
function privateRoute(gateway, source) {
	if (source.startsWith('bili:')) {
		const cfg = gateway.biliConfig();
		const { owner, qq } = currentBiliIdentity(gateway, source.slice(5));
		return {
			person: owner ? 'master' : qq ? 'private:' + qq : source,
			anchor: owner ? OWNER_WEB_CHANNEL_ID : qq && gateway.qqConfig().enabled ? 'private:' + qq : source,
			enabled: cfg.enabled && cfg.autoReply && biliChatInScope(cfg, source.slice(5))
		};
	}
	const cfg = gateway.qqConfig();
	const owner = gateway.isMasterChannel(source);
	return { person: owner ? 'master' : source, anchor: owner ? OWNER_WEB_CHANNEL_ID : source,
		enabled: cfg.enabled && qqChatInScope(cfg, gateway.masterQq(), source) };
}

// Some hosts provide a live configuration independently of panel saves.
// Check before resolving a person so the previous role is still observable.
export function checkPrivateBinding(gateway, source) {
	if (!/^(private|bili):/.test(source)) return;
	const before = gateway.privateBindings?.[source];
	if (!before) return;
	const { person, anchor, enabled } = privateRoute(gateway, source);
	if (before.person !== person || before.anchor !== anchor || before.enabled !== enabled)
		syncPrivateBindings(gateway);
}

export function previousPerson(db, source, sessionId) {
	const bili = source.startsWith('bili:');
	const person = bili ? findPersonByBili(db, source.slice(5)) : findPersonByQq(db, source.slice(8));
	if (!person?.canonical_id) return getKv(db, anchorKey) === sessionId ? 'master' : undefined;
	if (person.canonical_id === 'master') return 'master';
	return person.qq_uin ? 'private:' + person.qq_uin : source;
}

// A channel can outlive the person it was bound to. Remember only active
// private routes, including Bili sources that borrow a QQ session. Never
// change an old person's records or move the source's DSH history.
export function syncPrivateBindings(gateway, published) {
	const active = boundSessions(gateway);
	if (!active || gateway.stopped) return;
	gateway.inbound.revokeStalePrivateRoutes();
	const rows = new Map();
	let hub = false;
	for (const row of active) {
		if (row.channel_id === OWNER_WEB_CHANNEL_ID) hub = true;
		else if (/^(private|bili):/.test(row.channel_id)) rows.set(row.channel_id, row);
	}
	const db = gateway.db;
	const first = !gateway.privateBindings;
	const old = gateway.privateBindings ?? getKv(db, key, {});
	// A pre-upgrade guest can have just retired DSH sessions. Check those
	// two specific owner accounts before considering any schedule recovery.
	const retired = new Map();
	for (const source of ['private:' + gateway.masterQq(), 'bili:' + gateway.biliConfig().masterUid]) {
		if (source.endsWith(':') || old[source] || rows.has(source)) continue;
		const last = db.prepare("SELECT session_id FROM chat_session WHERE channel_id=? AND status='retired' ORDER BY id DESC LIMIT 1").get(source);
		if (last) retired.set(source, last.session_id);
	}
	if (!hub && !rows.size && !retired.size && !Object.keys(old).length) {
		gateway.privateBindings = old;
		return;
	}
	const sources = new Set([...Object.keys(old), ...rows.keys(), ...retired.keys()]);
	if (hub && gateway.masterQq()) sources.add('private:' + gateway.masterQq());
	for (const id of [gateway.biliConfig().masterUid, ...gateway.biliLinks().keys()]) {
		if (id) sources.add('bili:' + id);
	}
	const next = {};
	for (const source of sources) {
		const row = rows.get(source);
		const { person, anchor, enabled } = privateRoute(gateway, source);
		const before = old[source];
		const legacySession = retired.get(source) ?? (first && row?.session_id);
		const priorPerson = before?.person ?? (legacySession && (previousPerson(db, source, legacySession) ?? 'unknown'));
		const changedPerson = priorPerson && priorPerson !== person;
		const changedAnchor = before && before.anchor !== anchor;
		const changed = changedPerson || changedAnchor || (before && before.enabled !== enabled);
		if (changed) {
			gateway.inbound.pause(source);
			if (row && row.session_id !== published && (changedPerson || changedAnchor)) {
				db.prepare("UPDATE chat_session SET status='retired' WHERE id=? AND status='active'").run(row.id);
				gateway.unbindSession(row.session_id);
			}
		}
		// Keep the revocation even when the same link is restored during a
		// retry. No orphaned Bili source can re-use the QQ binding's id.
		const epoch = (before?.epoch ?? 0) + (changed ? 1 : 0);
		const since = changedPerson ? Date.now() + 1 : before?.since;
		// DSH session ids can be explicitly rebound. SQLite's activation
		// number is monotonic, so old tasks can never silently follow a role.
		const cutoff = changedPerson
			? db.prepare("SELECT MAX(id) AS id FROM chat_session WHERE channel_id=? AND status='retired'").get(source).id
			: before?.previousRoleThrough;
		if (rows.has(source) || rows.has(anchor) || (hub && anchor === OWNER_WEB_CHANNEL_ID) || epoch) next[source] = {
			person, anchor, enabled, epoch, ...(since && { since }), ...(cutoff && { previousRoleThrough: cutoff })
		};
	}
	gateway.privateBindings = next;
	if (JSON.stringify(next) !== JSON.stringify(old)) setKv(db, key, next);
}

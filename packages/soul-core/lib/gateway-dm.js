// Bind the live transport, policy and recording operations at the gateway edge.
// Do not snapshot a client or its settings across an asynchronous handoff.
import { getKv } from './storage/kv.js';
import { resolveOrCreatePlatformPerson } from './storage/people.js';
import { isIdentityKey } from '@zhaoyue-soul/shared/douyin';
import { currentBiliIdentity } from './account-identity.js';
import { sourceRevision } from './chat-route.js';
import * as incoming from './gateway-dm-inbound.js';
import * as delivery from './gateway-dm-delivery.js';

function resolveDouyinPerson(db, msg, masterId, log) {
	try {
		return resolveOrCreatePlatformPerson(db, {
			platform: 'douyin', platformId: msg.userId, nickname: String(msg.nickname ?? ''),
			nowMs: Date.now(), masterId: masterId || ''
		});
	} catch (error) {
		log('warn', '[fish-soul] 抖音认人失败（按陌生人处理）：' + String(error instanceof Error ? error.message : error));
		return null;
	}
}

/** Stored by the verified conversation reader. Never infer membership from a nickname. */
export async function masterDouyinConvId(gateway) {
	const id = String(gateway.douyinConfig().masterUid ?? '').trim();
	if (!isIdentityKey(id)) return '';
	try { return String(getKv(gateway.db, 'douyin.convId.' + id, '') ?? '').trim(); }
	catch { return ''; }
}

function channel(gateway, platform) {
	return {
		client: () => gateway.stopped ? null : gateway[platform],
		settings: platform === 'bili' ? () => gateway.biliConfig() : () => gateway.douyinConfig(),
		isPaused: id => gateway.isPaused(id, { cleanup: false }),
		log: gateway.log
	};
}

function inbox(gateway, platform) {
	return {
		...channel(gateway, platform),
		isPaused: id => gateway.isPaused(id),
		markSeen: key => gateway.history.markSeen(key),
		remember: (person, msg) => gateway.soul.memorizeUnanswered(person, msg),
		noteInput: (id, text) => gateway.history.noteInput(id, text),
		note: (kind, info) => gateway.note(kind, info),
		enqueue: (msg, person, cfg) => gateway.enqueue(msg, person, cfg)
	};
}

export function onBiliMessage(gateway, msg) {
	return incoming.onBiliMessage({
		...inbox(gateway, 'bili'),
		identity: uid => ({ ...currentBiliIdentity(gateway, uid), revision: sourceRevision(gateway, 'bili:' + uid) }),
		identify: (input, masterUid) => gateway.soul.resolveBiliPerson(input, {
			masterUid, linkedQq: gateway.biliLinks().get(input.userId)
		})
	}, msg);
}

export function onDouyinMessage(gateway, msg) {
	return incoming.onDouyinMessage({
		...inbox(gateway, 'douyin'),
		identify: (input, masterId) => resolveDouyinPerson(gateway.db, input, masterId, gateway.log)
	}, msg);
}

export const sendBili = (gateway, ...args) => delivery.sendBili(channel(gateway, 'bili'), ...args);
export const sendDouyin = (gateway, ...args) => delivery.sendDouyin(channel(gateway, 'douyin'), ...args);

export function relayTo(gateway, platform, text, authorized) {
	return delivery.relayTo({
		...channel(gateway, platform),
		ownerConversation: () => gateway.masterDouyinConvId(),
		record: (id, said) => gateway.soul.journalOut?.(id, said),
		note: (kind, info) => gateway.note(kind, info)
	}, platform, text, authorized);
}

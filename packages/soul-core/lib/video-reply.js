import { SOURCE_PROACTIVE } from '@zhaoyue-soul/shared/channel-hints';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { boundSession, activeOwnerBinding, matchesOwnerQq } from './session-binding.js';
import { qqReplyOrigin, sameQqReplyOrigin } from './qq-reply-origin.js';

const lifetime = 10 * 60_000;
const capacity = 64;
const grants = new WeakMap();
// Conflicting routing/authority fields from other channels must never piggyback
// onto a video-reply source, while harmless metadata fields remain extensible.
const forbiddenSourceKeys = new Set(['pendingId', 'rpcId', 'voiceAuth', 'casualId', 'drawRequestId', 'biliPayloadId', 'speakers', 'userId', 'chatType']);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

/** Save the binding generation, since a session can subsequently be rebound. */
export function videoBinding(gateway, sessionId, channelId) {
	try {
		if (!nonempty(sessionId) || !/^private:\d+$/.test(channelId) ||
			channelId !== 'private:' + gateway.masterQq() || gateway.qqConfig()?.enabled !== true ||
			gateway.channel?.connected !== true || gateway.isPaused(channelId, { cleanup: false }) !== false) return;
		const bindingId = gateway.chatForSession(sessionId)?.id;
		const row = activeOwnerBinding(gateway, sessionId, bindingId);
		if (!matchesOwnerQq(row, channelId, gateway.masterQq())) return;
		const qqOrigin = qqReplyOrigin(gateway, channelId);
		return Object.freeze({ sessionId, bindingId, ...(qqOrigin && { qqOrigin }) });
	} catch { /* A disposed gateway or unavailable binding store grants nothing. */ }
}

// Bilibili summaries use the same one-use inbox check, but never a QQ ticket.
// The private Bilibili conversation and QQ can share the same owner session.
export function biliSummaryBinding(gateway, sessionId, channelId) {
	try {
		const cfg = gateway.biliConfig();
		if (!nonempty(sessionId) || !cfg.enabled || !cfg.autoReply || !cfg.masterUid ||
			channelId !== 'bili:' + cfg.masterUid || !gateway.bili?.connected ||
			gateway.isPaused(channelId, { cleanup: false })) return;
		const anchor = gateway.sessionOwnerChat({ channelId, chatType: 'private', targetId: cfg.masterUid });
		const bindingId = gateway.chatForSession(sessionId)?.id;
		const row = activeOwnerBinding(gateway, sessionId, bindingId);
		if (row && row.channel_id === anchor.channelId && !gateway.isPaused(row.channel_id, { cleanup: false }))
			return Object.freeze({ sessionId, bindingId, biliChannel: channelId });
	} catch { /* Binding unavailable. */ }
}

function current(gateway, binding, channelId) {
	if (!Number.isSafeInteger(binding?.bindingId)) return false;
	if (binding.draw) {
		const anchor = gateway.chatForSession(binding.sessionId);
		if (!anchor || !binding.qqOrigin || binding.biliChannel !== undefined ||
			gateway.isPaused(anchor.channel_id, { cleanup: false })) return false;
	}
	if (binding.biliChannel) return binding.biliChannel === channelId &&
		biliSummaryBinding(gateway, binding.sessionId, channelId)?.bindingId === binding.bindingId;
	return sameQqReplyOrigin(gateway, channelId, binding.qqOrigin) &&
		videoBinding(gateway, binding.sessionId, channelId)?.bindingId === binding.bindingId;
}

// DSH's inbox may round-trip through JSON. Bind the ordered, visible content,
// not the identity of its JS objects or the order of their properties.
function fingerprint(message, draw) {
	const { source, content, id, role } = message ?? {};
	if (role !== 'user' || !nonempty(id) || source?.kind !== SOURCE_PROACTIVE || !nonempty(source.channelId) ||
		!Array.isArray(content) || !content.length) return;
	if (draw) {
		// The gateway builds the full drawing prompt. Unlike video metadata,
		// only this exact local source and its ordered previews may be admitted.
		if (content[0]?.type !== 'text' || !Number.isSafeInteger(source.chatBindingId) ||
			!isDeepStrictEqual(source, { kind: SOURCE_PROACTIVE, origin: 'character-draw', drawRequestId: id,
				channelId: source.channelId, chatBindingId: source.chatBindingId })) return;
	} else if (source.videoRequestId !== id || source.origin !== 'video-analysis' ||
		(source.videoJobId !== undefined && typeof source.videoJobId !== 'string' && !Number.isSafeInteger(source.videoJobId)) ||
		Object.keys(source).some(key => forbiddenSourceKeys.has(key))) return;
	const blocks = [];
	for (const block of content) {
		if (draw && Object.keys(block ?? {}).length !== 2) return;
		if (block?.type === 'text' && nonempty(block.text) && block.data === undefined && block.attachment === undefined) {
			blocks.push(['text', block.text]);
		} else if (block?.type === 'image' && block.data === undefined) {
			const ref = block.attachment;
			const attachmentId = ref?.attachmentId ?? ref?.id;
			if (!nonempty(attachmentId) || (ref.id !== undefined && ref.id !== attachmentId)) return;
			blocks.push(['image', draw ? Object.keys(ref).sort().map(k => [k, ref[k]]) : attachmentId]);
		} else return;
	}
	return createHash('sha256').update(JSON.stringify([id, source.channelId, source.origin,
		draw ? source.chatBindingId : source.videoJobId, blocks])).digest('hex');
}

function entries(gateway) {
	const map = grants.get(gateway);
	if (map) {
		const now = Date.now();
		for (const [id, entry] of map) {
			if (now < entry.issuedAt || now - entry.issuedAt >= lifetime) map.delete(id);
		}
	}
	return map;
}

/** Called immediately before followup. Revoke on enqueue failure, not on success. */
export function issueVideoReply(gateway, binding, message) {
	return issue(gateway, binding, message, false);
}

export function issueDrawReply(gateway, binding, message) {
	if (!binding?.qqOrigin || binding.biliChannel !== undefined || binding.bindingId !== message?.source?.chatBindingId) return;
	return issue(gateway, binding, message, true);
}

function issue(gateway, binding, message, draw) {
	const channelId = message?.source?.channelId;
	if (!current(gateway, { ...binding, draw }, channelId)) return;
	if (binding.biliChannel && (message.content?.length !== 1 || message.content[0]?.type !== 'text')) return;
	const digest = fingerprint(message, draw);
	if (!digest) return;
	const map = entries(gateway) ?? new Map();
	const id = message.id;
	if (map.has(id) || map.size >= capacity) return;
	grants.set(gateway, map);
	const qqOrigin = binding.qqOrigin ? Object.freeze({ ...binding.qqOrigin }) : qqReplyOrigin(gateway, channelId);
	const entry = { draw, sessionId: binding.sessionId, bindingId: binding.bindingId, biliChannel: binding.biliChannel,
		qqOrigin, channelId, digest, issuedAt: Date.now() };
	map.set(id, entry);
	return () => {
		if (map.get(id) === entry) map.delete(id);
	};
}

/** Only the inbox claim can turn a pending entry into a live, opaque ticket. */
export function claimVideoReply(gateway, sessionId, message) {
	return claim(gateway, sessionId, message, false);
}

export function claimDrawReply(gateway, sessionId, message) {
	return claim(gateway, sessionId, message, true);
}

// Only for settling a rejected queue entry. Never route on a supplied
// channel or accept supplied inbox IDs when the signed source was edited.
export function pendingDrawInput(gateway, sessionId, id) {
	const entry = grants.get(gateway)?.get(id);
	if (entry?.draw && !entry.ticket && entry.sessionId === sessionId)
		return { id, source: { channelId: entry.channelId } };
}

function claim(gateway, sessionId, message, draw) {
	const map = entries(gateway);
	const entry = map?.get(message?.id);
	if (!entry || entry.draw !== draw || entry.ticket) return;
	if (sessionId !== entry.sessionId || !current(gateway, entry, entry.channelId) ||
		fingerprint(message, draw) !== entry.digest) {
		map.delete(message.id);
		return;
	}
	entry.ticket = Object.freeze({ sessionId, bindingId: entry.bindingId, channelId: entry.channelId, requestId: message.id });
	return entry.ticket;
}

export function verifiedVideoReply(gateway, sessionId, ticket) {
	return !!ticket?.channelId?.startsWith('private:') && verifiedTicket(gateway, sessionId, ticket);
}

export function verifiedBiliSummary(gateway, sessionId, ticket) {
	return !!ticket?.channelId?.startsWith('bili:') && verifiedTicket(gateway, sessionId, ticket);
}

export function verifiedDrawReply(gateway, sessionId, ticket, message) {
	return verifiedTicket(gateway, sessionId, ticket, true, message);
}

function verifiedTicket(gateway, sessionId, ticket, draw = false, message) {
	const map = entries(gateway);
	const entry = map?.get(ticket?.requestId);
	if (!entry || entry.draw !== draw || ticket !== entry.ticket || sessionId !== entry.sessionId) return false;
	if (current(gateway, entry, entry.channelId) && (!message || fingerprint(message, draw) === entry.digest)) return true;
	map.delete(ticket.requestId);
	return false;
}

// The addon supplies media and the original binding. Only the gateway can
// reserve the reply, associate its ticket with a speaker and undo a failure.
export async function enqueueVideoReply(gateway, agent, message, { binding, requireTicket, speaker }) {
	const channelId = message.source.channelId;
	if (gateway.stopped || gateway.hasActiveReply(agent.id) ||
		gateway.isPaused(channelId) || !gateway.isMasterChannel(channelId)) return false;
	// Even an ordinary API callback needs an immutable destination. A delivery
	// reservation alone never issues a model ticket, including after a restart.
	const destination = channelId.startsWith('bili:')
		? biliSummaryBinding(gateway, agent.id, channelId)
		: videoBinding(gateway, agent.id, channelId);
	if (!destination || (binding && (binding.sessionId !== agent.id || !sameQqReplyOrigin(gateway, channelId, binding.qqOrigin) ||
		binding.bindingId !== destination.bindingId || binding.biliChannel !== destination.biliChannel))) return false;
	const revoke = binding && gateway.issueVideoReply(binding, message);
	if (requireTicket && !revoke) return false;
	const release = gateway.replies.reserve(agent.id, message.id, channelId, {
		replyBinding: { kind: 'video-reply', ...destination }
	});
	let undo;
	try {
		undo = gateway.soul.beginTurn(agent.id, {
			channel: channelId.startsWith('bili:') ? 'bili-private' : 'qq-private',
			channelId, replyChannel: channelId, speakers: [speaker], proactive: true,
			videoRequestId: revoke ? message.id : undefined,
			workspacePath: boundSession(gateway, agent.id)?.workspace_path || gateway.workspacePath()
		});
		await agent.followup(message);
		return true;
	} catch (error) {
		if (revoke) revoke();
		release();
		undo?.();
		throw error;
	}
}

// Do not include bullet comments, viewer opinions or model instructions
// in the recall query. Leave the fingerprinted message untouched.
export function videoRecallQuery(rawText) {
	const qMatch = rawText.match(/原话：([^\n]{1,160})/);
	const jsonMatch = rawText.match(/\n(\{[\s\S]*\})\n按当前人设/);
	let title = '', summary = '';
	if (jsonMatch) {
		try {
			const parsed = JSON.parse(jsonMatch[1]);
			title = String(parsed.title ?? '').trim().slice(0, 100);
			summary = String(parsed.summary ?? parsed.material ?? parsed.transcript ?? '').trim().slice(0, 260);
		} catch { /* 非 JSON 回退原话 */ }
	}
	const qClean = (qMatch?.[1] ?? '').replace(/https?:\/\/\S+/g, '').trim();
	const combined = [title, qClean, summary].filter(Boolean).join('\n').slice(0, 420);
	return combined;
}

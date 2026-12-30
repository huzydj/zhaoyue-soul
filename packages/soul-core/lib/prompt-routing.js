// Project the live binding separately for the reusable system prefix and
// the per-turn developer context. Re-evaluate on every render, never cache
// a speaker, permission, video receipt or delivery route across a handoff.
import { OWNER_WEB_CHANNEL_ID } from '@zhaoyue-soul/shared/channel-hints';
import { currentChatPerson } from './session-identity.js';
import { sessionChannelOf } from './gateway-util.js';
import { ownerChatMatches } from './turn-authority.js';
import { qqReminderAddress, qqReminderReady } from './reminder-targets.js';
import { recentQqReminder, recentQqShare } from './scheduled-delivery.js';
import { voiceRelayTarget } from './gateway-dm-voice.js';
import { verifiedVideoReply, verifiedBiliSummary } from './video-reply.js';

export function createPromptRouting(gateway) {
	const { sessionRuntime: sessions } = gateway;
	const current = id => sessions ? sessions.current(id) : gateway.chatForSession(id);
	const replyTo = (id, source) => source && gateway.replyChannelFor({ id }, source);

	function companion(id, origin) {
		const row = current(id);
		if (row?.status !== 'active' || !gateway.isSlimOwner(row.channel_id)) return;
		if (origin && (!gateway.isSlimOwner(origin) || !ownerChatMatches(gateway, row.channel_id, origin))) return;
		return row;
	}

	function staticRoute(id, session, claim, toolChannel) {
		const bound = current(id)?.channel_id;
		const sharedOwner = Boolean(toolChannel) && gateway.isMasterChannel(bound);
		const channelId = (!sharedOwner && replyTo(id, claim?.replyOrigin)) || bound || session.channelId;
		const replyWhere = sharedOwner ? 'dsh' : channelId ? sessionChannelOf(channelId) : session.channel;
		const ownerChannel = gateway.isMasterChannel(channelId);
		const isMaster = replyWhere === 'dsh' ? session.speakers.some(sp => sp.ownerId === 'user:master')
			: ownerChannel || replyWhere === 'room' || replyWhere === 'desktop-pet';
		return { channelId, sharedOwner, replyWhere, ownerChannel, isMaster, boundPerson: currentChatPerson(gateway, channelId) };
	}

	function liveRoute(key, claim, toolChannel) {
		const boundChat = current(key);
		const bound = boundChat?.channel_id;
		const auth = toolChannel && gateway.reminderAuthority?.(key);
		const writable = toolChannel && gateway.reminderAllowed?.(key, 'schedule_create');
		const video = Boolean((claim?.videoReply && verifiedVideoReply(gateway, key, claim.videoReply)) ||
			(claim?.biliSummary && verifiedBiliSummary(gateway, key, claim.biliSummary)));
		return {
			boundChat, owner: !!bound && gateway.isMasterChannel(bound),
			replyChannel: replyTo(key, claim?.replyOrigin), video,
			memoryOnly: gateway.sessionOpenFor?.(bound) === false,
			anchorChannel: sessions?.bindings.anchorChannel ?? OWNER_WEB_CHANNEL_ID,
			matchesOwner: id => ownerChatMatches(gateway, bound, id),
			auth, writable, qqReady: !!auth && qqReminderReady(gateway, auth),
			get anchorId() {
				return (sessions ? sessions.bindings.anchorSession() : gateway.ownerAnchorSession?.({ remember: false }))?.session_id;
			}
		};
	}

	function qqHistory(id) {
		return { reminder: recentQqReminder(gateway, id), share: recentQqShare(gateway, id) };
	}

	return {
		companion, staticRoute, liveRoute, qqHistory,
		hasQqTarget: () => Boolean(qqReminderAddress(gateway)),
		voiceRelay: id => Boolean(voiceRelayTarget(gateway, id))
	};
}

import {
	OWNER_WEB_CHANNEL_ID, SOURCE_PROACTIVE, SOURCE_BILI, SOURCE_DESKTOP_PET, SOURCE_CODEX_RESULT
} from './gateway-constants.js';
import { claimOwnerAudience, matchesOwnerAudience } from './owner-relationship.js';
import { activeOwnerAnchor, matchesOwnerQq } from './session-binding.js';
import { toolOriginFor } from './turn-authority.js';
import { verifiedDrawReply, videoRecallQuery } from './video-reply.js';
import { messageText } from './turn-context.js';

// The same live receipt is required for the subscription and the display
// catalog. A proactive turn never acquires a human's execution authority.
export function verifiedCasualTurn(gateway, key, claim, session, anchor = activeOwnerAnchor(gateway, key, claim.bindingId)) {
	return claim.sourceKind === SOURCE_PROACTIVE && claim.replyOnly && !claim.human && claim.toolOrigin === 'blocked' &&
		claim.casualId && session?.proactive === true && session.channel === 'qq-private' &&
		session.casualProactiveId === claim.casualId && matchesOwnerAudience(claim.audience, session) &&
		matchesOwnerQq(anchor, claim.audience, gateway.masterQq()) && !gateway.isPaused(anchor.channel_id) &&
		gateway.verifiedCasualProactive?.(key, claim.casualId) === true &&
		gateway.qqConfig().enabled && !gateway.isPaused(claim.audience);
}

// The drawing grant is for inspecting this batch in the original conversation.
// Tool dispatch still requires a live human or an authorized morning schedule.
export function verifiedDrawTurn(gateway, key, claim, session, message) {
	const ticket = claim?.drawReply;
	if (!ticket || claim.sourceKind !== SOURCE_PROACTIVE || !claim.replyOnly || claim.human || claim.toolOrigin !== 'blocked' ||
		claim.otherQq || claim.mixedLocal || claim.room || claim.bindingId !== ticket.bindingId || claim.audience !== ticket.channelId ||
		session?.proactive !== true || session.channel !== 'qq-private' || session.drawRequestId !== ticket.requestId ||
		!matchesOwnerAudience(ticket.channelId, session)) return false;
	const reply = gateway.replies.get(key);
	return !!reply?.draw && reply.draw.pending() && !reply.draw.signal?.aborted && !reply.recalled && !reply.mixedInputs && !reply.foreignMixed &&
		verifiedDrawReply(gateway, key, ticket, message);
}

// Only source normalization lives here. A receipt used for recall or model
// selection must not confer permission to run a tool on a shared anchor.
export function claimTurnSource({ agent, message, turn }, {
	prior, binding, owner, room, wrongSource, biliReceipt,
	isMaster, verifyRoom, matchesOwner, isCasual, childTarget, claimVideo, currentVideoId, drawReply
}) {
	const kind = message.source?.kind;
	const bound = binding?.channel_id;
	const claim = claimOwnerAudience(prior, turn, message, bound,
		isMaster, verifyRoom);
	if (biliReceipt) claim.biliReceipt = biliReceipt;
	const replay = kind === SOURCE_BILI && message.source.chatBindingId !== undefined &&
		!biliReceipt && isMaster(message.source.channelId);
	if (!prior && drawReply) {
		claim.drawReply = drawReply;
		claim.audience = drawReply.channelId;
	}
	if (kind === SOURCE_PROACTIVE && message.source.origin === 'video-analysis') {
		const ticket = claimVideo();
		if (!prior && ticket && currentVideoId() === ticket.requestId) {
			if (ticket.channelId.startsWith('bili:')) claim.biliSummary = ticket;
			else {
				claim.videoReply = ticket;
				claim.audience = ticket.channelId;
			}
			const query = videoRecallQuery(messageText(message));
			if (query) claim.videoMediaQuery = query;
		}
	}
	const fromBili = !!claim.biliSummary || kind === SOURCE_BILI || message.source?.channelId?.startsWith?.('bili:');
	const managed = prior?.toolOrigin || room || owner || isMaster(bound) ||
		(fromBili && isMaster(message.source.channelId));
	if (managed) {
		claim.toolOrigin = claim.human ? toolOriginFor(kind) : 'blocked';
		// Keep the Bili execution veto independent of human identity, recall,
		// subscription receipts and the eventual outbound destination.
		claim.toolsBlocked = Boolean(prior?.toolsBlocked || fromBili || (prior && prior.sourceKind !== kind));
	}
	if (prior?.web || (owner && kind === 'user' && (bound === OWNER_WEB_CHANNEL_ID || claim.audience === 'web-owner'))) {
		// Web messages are claimed by DSH, without a gateway beginTurn.
		// Wait until the whole batch has been claimed before resolving a person.
		claim.web = { agent, inputs: [...(prior?.web?.inputs ?? []), message] };
	}
	if (kind === SOURCE_DESKTOP_PET && message.content?.length === 1 && message.content[0]?.type === 'text') {
		claim.claimedText = message.content[0].text;
	}
	if (wrongSource) Object.assign(claim, { room: true, human: false, audience: '' });
	if (claim.room && claim.audience) {
		claim.proof = message.source.voiceAuth;
		claim.claimedText = message.content[0].text;
	}
	const callback = kind === 'agent-message' || kind === 'subagent-settled';
	// Never let material delivered into the owner's session acquire the owner's
	// authority. A subsequent steer in the same turn cannot unmix that input.
	if (prior?.replyOnly || replay || callback || kind === SOURCE_CODEX_RESULT || kind === SOURCE_PROACTIVE ||
		(prior && (prior.sourceKind === 'schedule' || kind === 'schedule'))) {
		claim.replyOnly = true;
		claim.toolOrigin = 'blocked';
		claim.human = false;
	} else if (kind === 'schedule' && owner && !claim.toolsBlocked) {
		claim.toolOrigin = 'morning';
		claim.scheduleMessage = message;
	}
	// A child's route describes a delivery destination. Only a verified human claim grants the partner baseline.
	const replyOrigin = callback ? childTarget() :
		kind === SOURCE_CODEX_RESULT && /^(?:private|bili):/.test(String(message?.source?.channelId ?? '')) && isMaster(String(message.source.channelId))
			? String(message.source.channelId)
			: /^(?:private|bili):/.test(claim.audience) ? claim.audience : '';
	const sourceKind = prior?.sourceKind && prior.sourceKind !== kind ? 'mixed' : kind;
	const casualId = !prior && kind === SOURCE_PROACTIVE && message?.source?.origin === 'casual' &&
		matchesOwner(bound, claim.audience) && typeof message?.id === 'string' && message.id !== '' &&
		message.source.casualId === message.id &&
		isCasual(message.id)
		? message.id : undefined;
	return { replay, claim: { ...claim, replyOrigin, sourceKind, ...(casualId ? { casualId } : {}),
		bindingId: prior?.bindingId ?? binding?.id } };
}

import { isDeepStrictEqual } from 'node:util';
import { SOURCE_QQ } from '@zhaoyue-soul/shared/channel-hints';
import { QqQueryEmbedding } from '../qq-query-embedding.js';
import { QqShadow } from '../qq-shadow.js';
import { QqContinuation } from '../qq-continuation.js';
import { HeldReceipts } from '../qq-reply-gate.js';
import { admittedMessages } from '../turn-context.js';
import { claimedRecallSession } from '../automatic-recall.js';
import { claimOwnerAudience, matchesOwnerAudience } from '../owner-relationship.js';

// A new OneBot client starts with fresh timing, receipts and drafts.
// DSH, notices, other channels and the durable delivery queue live longer.
export function attachQqInput(inbound) {
	inbound.embedding = new QqQueryEmbedding();
	inbound.shadow = new QqShadow();
	inbound.continuation = new QqContinuation();
	inbound.heldReceipts = new HeldReceipts();
}

// Only the QQ adapter consumes a draft or confirms a pending video. A retained
// prompt session is not a second admission of the original private message.
export function createQqAdmission({
	current, isMaster, matchesOwner, owner, inbound, reminderFor, confirmVideo, turns
}) {
	const { recallFor, audienceFor } = turns;
	const claimedQq = new WeakSet();

	function checkClaim(actual, claim, bound) {
		if (actual?.session?.channel === 'qq-private' && actual.session.recallInboundId &&
			actual.session.speakers.some(sp => sp.ownerId === 'user:master') &&
			(!claim.human || claim.otherQq || claim.mixedLocal || !matchesOwner(bound, claim.audience) ||
				!matchesOwnerAudience(claim.audience, actual.session))) actual.session = null;
		// beginTurn may retain the previous payload for context. It can
		// identify only one inbox admission, not a later copied message.
		if (actual?.session?.channel === 'qq-private' && actual.session.recallPayloadId && claim.human) {
			if (claimedQq.has(actual.session)) {
				actual.session = null;
				Object.assign(claim, { human:false, audience:'', toolOrigin:'blocked', toolsBlocked:true });
			} else claimedQq.add(actual.session);
		}
	}

	async function admitQq({ agent, key, turn, messages, recall, reply, admit, live }) {
		const session = recall?.session;
		if (session?.channel !== 'qq-private' || !session.recallInboundId ||
			!session.speakers.some(sp => sp.ownerId === 'user:master') ||
			!messages?.some(m => m.source?.kind === SOURCE_QQ)) return admit();
		const job = recall.qqJob;
		delete recall.qqJob;
		const decision = await admit();
		if (decision?.kind !== 'enter') return decision;
		if (recallFor(key) !== recall) return { kind: 'reject' };
		const bound = current(key);
		const accepted = admittedMessages(decision);
		const original = messages.filter(m => m.source?.kind === SOURCE_QQ);
		const matches = bound?.status === 'active' && matchesOwner(bound.channel_id, session.channelId) &&
			accepted?.length === original.length && accepted.some(m => claimedRecallSession(session, m) === session) &&
			accepted.every((m,i) => {
				const prior = original[i];
				const sender = claimOwnerAudience(null, turn, m, bound.channel_id, isMaster);
				return m.source?.kind === SOURCE_QQ && isDeepStrictEqual(m, prior) &&
					sender.human && sender.audience === session.channelId;
			});
		if (!matches) {
			recall.session = null;
			turns.claimFrame(agent, turn).audience = { ...audienceFor(key), human: false, audience: '' };
		} else {
			if (accepted.length === 1) confirmVideo(key, accepted[0].id);
			if (job) {
				await job();
				if (!live() || recallFor(key) !== recall) return { kind: 'reject' };
			}
			// A steer replaces the recall job. The unsent text belongs to the
			// admitted reply turn, through tools and further owner supplements.
			if (reply && !reply.qqContinuation && !reply.foreignMixed && !reply.mixedInputs && !reply.recalled) {
				reply.qqContinuation = inbound.continuation?.take({ sessionId: key, owner: owner(),
					row: current(key), claim: reminderFor(key), message: accepted.at(-1), inputIds: reply.inputIds });
				if (reply.qqContinuation && reply.qqTiming) reply.qqTiming.values.resumed = 1;
			}
		}
		return decision;
	}

	return { checkClaim, admit: admitQq };
}

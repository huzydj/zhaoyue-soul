import { deliveryReceipt } from '@zhaoyue-soul/shared/delivery-receipt';
import {
	OWNER_WEB_CHANNEL_ID, SOURCE_QQ, SOURCE_BILI,
	SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE
} from './gateway-constants.js';
import { isDeepStrictEqual } from 'node:util';
import { webJournalPrefix } from './background-ownership.js';
import { claimDrawReply, claimVideoReply, pendingDrawInput } from './video-reply.js';
import { claimTurnSource, verifiedDrawTurn } from './turn-claim.js';
import { createQqAdmission } from './channels/qq-admission.js';
import { claimedRecallSession } from './automatic-recall.js';
import { roomProbe } from './room-probe.js';
import { admittedMessages, messageText } from './turn-context.js';
import { pendingChatAllowed } from './chat-route.js';
import { ownerAnchor, ownerChatMatches } from './turn-authority.js';

const drawSource = message => message.source?.origin === 'character-draw' || message.source?.drawRequestId !== undefined;

export function installTurnEvents(ctx, { gateway, turns, routineTurns, channelTools, log }) {
	const { sessionFor, audienceFor, recallFor, roomTurn, verifiedRoomSession, verifiedWebSession, recordLocalTurn } = turns;
	const { replies, inbound, sessionRuntime } = gateway;
	const current = id => sessionRuntime ? sessionRuntime.current(id) : gateway.chatForSession(id);
	const isMaster = id => gateway.isMasterChannel(id);
	const matchesOwner = (bound, channel) => ownerChatMatches(gateway, bound, channel);
	const qq = createQqAdmission({
		current, isMaster, matchesOwner, inbound, turns,
		owner: () => gateway.masterQq(), reminderFor: key => gateway.reminderAuthority(key),
		confirmVideo: (key, id) => ctx.get('fishVideoDeep')?.confirmOwnerReply?.(gateway, key, id)
	});
	ctx.on('agent/inbox/discarded', ({ agent, message }) => replies.discardInput(agent, message));
	ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
		const key = String(agent.id);
		const kind = message?.source?.kind;
		// Consume at ingress, even for a turn that will not use a subscription.
		const biliReceipt = kind === SOURCE_BILI ? inbound.claimBili(agent, message, turn) : undefined;
		const frame = turns.claimFrame(agent, turn);
		if (!frame) return;
		const drawing = pendingDrawInput(gateway, key, message.id);
		if (message.source?.chatBindingId !== undefined || drawing) {
			replies.claimChat(key, drawing ?? message);
			if (!pendingChatAllowed(gateway, key, message)) {
				frame.audience = { turn, human: false, audience: '', toolOrigin: 'blocked' };
				frame.recall = { turn, session: null };
				return;
			}
		}
		const prior = frame.audience;
		// The route and the one-use content grant must belong to the same
		// queued input. No steer, including another proactive, may join it.
		let drawReply;
		if (prior?.drawReply || drawing || drawSource(message)) {
			drawReply = claimDrawReply(gateway, key, message);
			if (prior || !drawReply || replies.pendingChat(key, message)?.drawRequestId !== drawReply.requestId) {
				replies.open(key).mixedInputs = true;
				frame.audience = { turn, human: false, audience: '', replyOnly: true, toolOrigin: 'blocked' };
				frame.recall = { turn, session: null };
				return;
			}
		}
		const inputChannel = message.source?.channelId;
		if (inputChannel && frame.inputChannel && (inputChannel !== frame.inputChannel || kind !== frame.inputKind))
			replies.open(key).mixedInputs = true;
		if (inputChannel) {
			frame.inputChannel ??= inputChannel;
			frame.inputKind ??= kind;
		}
		if (!replies.get(key)?.mixedInputs) replies.activate(agent, message);
		const rpcId = message?.source?.rpcId;
		const wrongSource = typeof rpcId === 'string' && (
			(kind !== SOURCE_ROOM_VOICE && gateway.hasRoomVoiceReceipt?.(rpcId)) ||
			(kind !== SOURCE_DESKTOP_PET && gateway.extensions?.bridge('desktop-pet')?.hasReceipt?.(rpcId)));
		const room = kind === SOURCE_ROOM_VOICE || wrongSource || prior?.room;
		if (room) {
			// A local proof is checked before looking up a person or the bound QQ session.
			frame.recall?.prefetch?.cancel();
			frame.recall?.serialRecall?.cancel();
			frame.recall = { turn, session: null };
		} else if (turns.hasSession(key)) {
			const current = sessionFor(key);
			const claimed = claimedRecallSession(current, message);
			const previous = frame.recall;
			// Mixed sources can be claimed together. Carry no speaker's private recall across them.
			const mixed = previous?.turn === turn && (!previous.session || previous.session.channelId !== claimed?.channelId);
			frame.recall = { turn, session: mixed ? null : claimed };
		}
		if (!sessionRuntime && !room && !gateway.isOurSession(key)) return;
		const binding = current(key);
		const bound = binding?.channel_id;
		if (!bound && !room) return;
		const reminder = gateway.claimReminderAuthority(key, turn, message);
		const { claim, replay } = claimTurnSource({ agent, message, turn }, {
			prior, binding, owner: ownerAnchor(gateway, bound), room, wrongSource, biliReceipt, drawReply,
			isMaster, matchesOwner, verifyRoom: (id, proof, text) => gateway.roomVoiceVerified(key, id, proof, text),
			isCasual: id => gateway.verifiedCasualProactive?.(key, id) === true,
			childTarget: () => gateway.matchSubagentCallback(key, message)?.route.channelId,
			claimVideo: () => claimVideoReply(gateway, key, message),
			currentVideoId: () => sessionFor(key)?.videoRequestId
		});
		if (replay) replies.open(key).foreignMixed = true;
		if (claim.web) frame.recall = { turn, session: null };
		frame.audience = claim;
		if (reminder && claim.human && (kind === 'user' || kind === SOURCE_DESKTOP_PET)) {
			// The desktop bridge resolves its receipt after this handler. Do not
			// turn a local request into a verified QQ reminder claim.
			const caller = frame.audience;
			reminder.localOwner = () => channelTools.verify(agent)?.claim === caller;
		}
		qq.checkClaim(frame.recall, claim, bound);
		const routineSession = frame.recall?.session;
		let origin = null, text = '';
		if (kind === 'user' && claim.audience === 'web-owner') {
			origin = 'web';
			text = messageText(message);
		} else if ((kind === SOURCE_DESKTOP_PET || kind === SOURCE_ROOM_VOICE) &&
			claim.audience === kind + '/' + message.id) {
			// The bridge registers its own claim handler after this plugin. Resolve the
			// verified local body at assembly, after both handlers have finished.
			const room = kind === SOURCE_ROOM_VOICE;
			origin = room ? 'room-voice' : 'desktop-pet';
			text = () => {
				const local = room ? turns.roomSession(key) : turns.desktopSession(key);
				if (local?.ownerRequestId !== message.id || (room && !gateway.roomVoiceVerified(key, message.id, message.source.voiceAuth))) return '';
				return local.speakers[0]?.query;
			};
		} else if (routineSession?.speakers?.length === 1 && routineSession.speakers[0].ownerId === 'user:master' && claim.audience) {
			if (kind === SOURCE_QQ && claim.audience === routineSession.channelId) origin = 'qq';
			text = routineSession.speakers[0].query;
		}
		routineTurns.claim(key, turn, origin, text, origin === 'qq' && routineSession.channel === 'qq-private'
			? { scope: routineSession.channelId, id: routineSession.recallInboundId, at: routineSession.routineReceivedAt } : null);
	});
	// The DSH loop assembles a prompt before this waterfall, then appends the
	// claimed messages to history only on admission. Never admit stale inbox
	// messages or a batch that combines a room request and another source.
	ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
		const key = String(agent.id);
		const live = () => !gateway.stopped && !signal.aborted && !turns.invalid(key) && turns.accepts(agent.session, turn) &&
			!replies.get(key)?.recalled && !replies.get(key)?.mixedInputs &&
			(!messages || messages.every(message => pendingChatAllowed(gateway, key, message)));
		if (!live()) return { kind: 'reject' };
		// Other host hooks can suspend admission. A rebind, shutdown or
		// replaced turn while suspended must also revoke the prepared prompt.
		const admit = async () => {
			const decision = await next();
			return decision?.kind === 'enter' && !live() ? { kind: 'reject' } : decision;
		};
		const trace = replies.trace(key);
		trace?.bind(signal);
		trace?.mark('preStep');
		const caller = audienceFor(key);
		if (caller?.drawReply || messages?.some(drawSource)) {
			// Later steps can follow a denied tool call, but never new material.
			// Recheck the signed preview after the admission hooks have settled.
			const valid = () => caller?.turn === turn && audienceFor(key) === caller &&
				messages.length === (step === 1 ? 1 : 0) &&
				verifiedDrawTurn(gateway, key, caller, sessionFor(key), messages[0]);
			if (!valid()) return { kind: 'reject' };
			const decision = await admit();
			if (decision?.kind === 'enter' && (!valid() || !isDeepStrictEqual(admittedMessages(decision), messages)))
				return { kind: 'reject' };
			return decision;
		}
		const web = audienceFor(key)?.web;
		if (web) {
			const current = verifiedWebSession(key);
			if (!current || web.agent !== agent || audienceFor(key).turn !== turn) return { kind: 'reject' };
			const decision = await admit();
			if (decision?.kind !== 'enter') return decision;
			if (verifiedWebSession(key) !== current || !isDeepStrictEqual(admittedMessages(decision), messages)) return { kind: 'reject' };
			return decision;
		}
		if (audienceFor(key)?.toolOrigin === 'desktop-pet' ||
			messages?.some(m => m.source?.kind === SOURCE_DESKTOP_PET && audienceFor(key)?.toolOrigin)) {
			const owner = channelTools.verify(agent);
			if (owner?.channel !== 'desktop-pet' || owner.claim.turn !== turn) return { kind:'reject' };
			const decision = await admit();
			if (decision?.kind !== 'enter') return decision;
			if (channelTools.verify(agent)?.claim !== owner.claim || !isDeepStrictEqual(admittedMessages(decision), messages))
				return { kind: 'reject' };
			return decision;
		}
		if (roomTurn(key) || messages?.some(m => m.source?.kind === SOURCE_ROOM_VOICE)) {
			const claim = audienceFor(key);
			const session = verifiedRoomSession(key);
			const recall = recallFor(key);
			const job = recall?.prefetch;
			if (claim?.turn !== turn || !session || (job && !job.accepts(agent, signal, messages))) {
				job?.cancel();
				return { kind: 'reject' };
			}
			const id = session.ownerRequestId;
			roomProbe('room_pre_step', id);
			try {
				const decision = await admit();
				roomProbe('room_pre_step_done', id);
				if (decision?.kind === 'enter' && (verifiedRoomSession(key) !== session ||
					!isDeepStrictEqual(admittedMessages(decision), messages))) return { kind: 'reject' };
				if (decision?.kind === 'enter' && job) {
					// The DSH step refreshes dynamic context before it commits messages.
					// Join here, while admission can still be rejected without a model call.
					const rows = await job.result;
					const accepted = decision.messages?.filter(msg => msg.source?.kind === SOURCE_ROOM_VOICE);
					if (!live() || !job.accepts(agent, signal, messages) || !job.accepts(agent, signal, accepted)) return { kind: 'reject' };
					job.speaker.approved = rows.memories;
					job.speaker.mediaApproved = rows.media;
					recall.quirks = rows.quirks;
				}
				return decision;
			} finally {
				if (job) {
					job.cancel();
					delete recall.prefetch;
				}
			}
		}
		const recall = recallFor(key);
		const bili = audienceFor(key)?.biliReceipt;
		if (bili && messages?.some(m => m.id === bili.id)) {
			const decision = await admit();
			const reply = replies.get(key);
			// A display receipt proves a live owner DM, never tool permission.
			if (decision?.kind === 'enter' && reply && audienceFor(key)?.biliReceipt === bili &&
				channelTools.view({ agent, turn, signal }) === 'bili-private' &&
				isDeepStrictEqual(admittedMessages(decision), messages)) {
				reply.biliAdmitted = bili.id;
			}
			return decision;
		}
		return qq.admit({ agent, key, turn, messages, recall, reply: replies.get(key), admit, live });
	});
	ctx.on('agent/request', async (event, next) => {
		const { agent, turn } = event;
		if (turns.accepts(agent.session, turn)) channelTools.request(event);
		const config = await next();
		const claim = recallFor(String(agent.id));
		if (claim?.turn === turn && claim?.session?.channel === 'room') roomProbe('room_request', claim.session.ownerRequestId);
		return config;
	});
	function recordWebReply(key, session, event) {
		const caller = audienceFor(key);
		if (caller?.web?.agent.session === session && caller.turn === event.data?.turn) {
			const web = caller.web;
			if (event.type === 'assistant/message') {
				const { message, interrupted } = event.data;
				web.answer = interrupted || message.content.some(b => b.type === 'tool-call') ? '' : messageText(message);
				const reply = replies.get(key);
				if (reply) reply.metricChannel = verifiedWebSession(key) ? 'web' : null;
			}
			if (event.type === 'turn/end' && event.data.reason?.kind === 'completed' && web.answer) {
				try {
					const current = verifiedWebSession(key);
					if (current) {
						gateway.quirks?.delivered?.(key, web.answer, caller.turn);
						recordLocalTurn(OWNER_WEB_CHANNEL_ID, webJournalPrefix(caller.bindingId, key) + current.recallInboundId,
							current.speakers[0].query, web.answer);
					}
				} catch {
					log('warn', '[fish-soul] Web 主会话记录失败，已结束本轮授权。');
				}
			}
		}
	}

	ctx.on('session/event', (session, event) => {
		if (deliveryReceipt(session, event)) return;
		const key = String(session.id);
		const turn = event.data?.turn;
		if (event.type === 'turn/start') {
			const current = gateway.agentsService?.()?.get?.(key);
			if ((current && current.session !== session) || !turns.start(session, turn)) return;
		} else if (!turns.accepts(session, turn)) return;
		const detached = turns.invalid(key);
		try {
			if (!detached) {
				channelTools.event(key, event);
				routineTurns.event(key, event);
				recordWebReply(key, session, event);
			}
		} catch (error) {
			log('error', `[fish-soul] 记录会话事件出错：${error?.message ?? error}`);
		} finally {
			if (event.type === 'turn/end') turns.finish(key);
		}
		if (detached) return;
		try { gateway.onSessionEvent(session, event); }
		catch (error) { log('error', `[fish-soul] 处理会话事件出错：${error?.message ?? error}`); }
	});

	function clear(key) {
		channelTools.clear(key);
		routineTurns.close(key, 'unknown');
	}

	ctx.on('agent/disposed', ({ agent }) => {
		const current = gateway.agentsService?.()?.get?.(String(agent.id));
		if (current && current !== agent) return;
		if (!turns.disposeAgent(agent)) return;
		const key = String(agent.id);
		gateway.discardReply(key);
		clear(key);
	});

	return key => {
		turns.invalidate(key);
		clear(key);
	};
}

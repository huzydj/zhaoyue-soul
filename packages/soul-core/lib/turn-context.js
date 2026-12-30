import { ownerChannel } from './together.js';
import { activeOwnerBinding } from './session-binding.js';
import { OWNER_WEB_CHANNEL_ID, SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE } from './gateway-constants.js';
import { localMessageBody } from '@zhaoyue-soul/shared/channel-hints';
import { matchesOwnerAudience } from './owner-relationship.js';
import { independentOwnerAgent, ownerAnchor, ownerChatMatches } from './turn-authority.js';
import { ensureMasterPerson } from './storage/people.js';
import { currentChatPerson } from './session-identity.js';
import { markMoodSaid } from './soul-memory.js';
import { splitChannelId, sessionChannelOf, platformOf } from './gateway-util.js';
import { automaticQuery } from './automatic-recall.js';
import { noteTopicPreference } from './owner-social.js';
import { handleCasualMuteCommand } from './casual-proactive.js';

const UNKNOWN_OWNER = 'user:unknown';

export const ownerOf = (person) => (person ? `user:${person.canonical_id}` : UNKNOWN_OWNER);

// DSH can prepend metadata while admitting a step. Only these three
// records may be ignored when matching the original inbox payload.
export function admittedMessages(decision) {
	return decision.messages?.filter(m => !['time-context', 'runtime-context', 'model-selection'].includes(m.source?.kind));
}

export function messageText(message) {
	const content = message?.content;
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
}

// Pending batches can change while DSH is processing an earlier message.
// Only a claimed input can open a turn. Readers never receive the maps.
export function createTurnContext({ gateway, db, clock, getConfig, journal, life, persona }) {
	// ── 会话上下文：按 DSH 会话 id 隔离，禁止"认不出就当主人" ──
	/**
	 * sessionId → 本轮上下文。speakers 是本轮（可能多人合批）的说话人，各自带召回 query。
	 * @type {Map<string, {channel:string, channelId:string, speakers:Array<{ownerId:string, person:object|null, userId:string, displayName:string, query:string, vec:object|null, vecQuery:string}>, dueReasons:string[], workspacePath:string, atReal:number}>}
	 */
	const sessions = new Map();
	const desktopPetSessions = new Map();
	const roomVoiceSessions = new Map();

	const frames = new Map();
	const audienceFor = key => frames.get(key)?.audience;
	const recallFor = key => frames.get(key)?.recall;
	const roomSession = key => roomVoiceSessions.get(key);
	const hasSession = key => sessions.has(key) || desktopPetSessions.has(key) || roomVoiceSessions.has(key);

	function cancelRecall(recall) {
		recall?.prefetch?.cancel();
		recall?.serialRecall?.cancel();
	}

	// DSH assigns monotonically increasing numbers within one live session.
	// A replacement agent may reuse its id, but never the previous authority.
	const ended = new WeakMap();

	function accepts(session, turn) {
		const frame = frames.get(String(session.id));
		if (frame?.session && frame.session !== session) return false;
		if (turn == null) return true;
		return (!frame || frame.turn === turn) && !(ended.get(session) >= turn);
	}

	function start(session, turn) {
		const key = String(session.id);
		const previous = frames.get(key);
		if (ended.get(session) >= turn || (previous?.session === session && previous.turn >= turn)) return false;
		finish(key);
		frames.set(key, { session, turn });
		return true;
	}

	function claimFrame(agent, turn) {
		const key = String(agent.id);
		let prev = frames.get(key);
		// A resumed host can deliver the first claim without replaying turn/start.
		if (prev?.agent === agent && prev.turn < turn) {
			finish(key);
			prev = undefined;
		}
		if (agent.session && !accepts(agent.session, turn)) return;
		if (prev?.invalid || (prev?.agent && prev.agent !== agent)) return;
		const frame = prev ?? { session: agent.session, turn };
		frame.agent = agent;
		frames.set(key, frame);
		return frame;
	}

	function finish(key) {
		const frame = frames.get(key);
		frames.delete(key);
		if (frame?.session) ended.set(frame.session, frame.turn);
		cancelRecall(frame?.recall);
	}

	function clearSessions(key) {
		sessions.delete(key);
		desktopPetSessions.delete(key);
		roomVoiceSessions.delete(key);
	}

	function invalidate(key) {
		const frame = frames.get(key);
		if (frame) {
			cancelRecall(frame.recall);
			frame.invalid = true;
			frame.audience = { turn: frame.turn, human: false, audience: '', toolOrigin: 'blocked' };
			frame.recall = null;
		}
		clearSessions(key);
	}

	function disposeAgent(agent) {
		const key = String(agent.id);
		const frame = frames.get(key);
		if (frame?.agent && frame.agent !== agent || frame?.session && frame.session !== agent.session) return false;
		finish(key);
		clearSessions(key);
		return true;
	}

	function close() {
		for (const key of frames.keys()) finish(key);
		sessions.clear();
		desktopPetSessions.clear();
		roomVoiceSessions.clear();
	}

	// A hub is the delivery address. Only its current, non-mixed Web claim
	// supplies a speaker, including after a rebind during admission or a tool.
	function verifiedWebSession(key) {
		const claim = audienceFor(key);
		const agent = claim?.web?.agent;
		const header = agent?.session?.header;
		const recall = recallFor(key);
		if (!header || !independentOwnerAgent(agent) || agent.id !== key ||
			claim.sourceKind !== 'user' || !claim.human || claim.audience !== 'web-owner' ||
			claim.room || claim.otherQq || claim.mixedLocal || claim.replyOnly || recall?.turn !== claim.turn) return;
		const binding = activeOwnerBinding(gateway, key, claim.bindingId);
		if (!ownerAnchor(gateway, binding?.channel_id) || gateway.isPaused(binding.channel_id)) return;
		if (!recall.session) {
			const inputs = claim.web.inputs;
			const person = ensureMasterPerson(db, clock.now());
			recall.session = beginTurn(key, {
				channel: 'dsh', channelId: OWNER_WEB_CHANNEL_ID, workspacePath: binding.workspace_path,
				recallInboundId: inputs.at(-1).id, recallSourceKind: 'user',
				speakers: [{ person, userId: 'master', text: inputs.map(messageText).join('\n') }]
			}, null);
			life.noteInteraction('user:master');
		}
		return recall.session;
	}

	// The bridge sees the claimed request after the core's inbox listener.
	// Its receipt covers the full DSH message, while recall uses the body only.
	function verifiedDesktopInput(key, id, text) {
		const claim = audienceFor(key);
		if (claim?.sourceKind !== SOURCE_DESKTOP_PET || !claim.human || claim.mixedLocal ||
			claim.audience !== SOURCE_DESKTOP_PET + '/' + id || typeof claim.claimedText !== 'string') return false;
		const body = localMessageBody(claim.sourceKind, claim.claimedText);
		return body === text && gateway.desktopPetVerified?.(key, id, claim.claimedText, claim.turn) === true;
	}

	function desktopSession(key) {
		const local = desktopPetSessions.get(key);
		if (local && recallFor(key)?.session === local &&
			verifiedDesktopInput(key, local.ownerRequestId, local.speakers[0]?.query)) return local;
	}

	function roomTurn(key) {
		return Boolean(audienceFor(key)?.room || roomVoiceSessions.has(key));
	}

	function verifiedRoomSession(key) {
		const local = roomVoiceSessions.get(key);
		const claim = audienceFor(key);
		if (local && claim?.room && matchesOwnerAudience(claim.audience, local) &&
			gateway.roomVoiceVerified(key, local.ownerRequestId, claim.proof, claim.claimedText)) return local;
		return null;
	}
	// Scope private material to the actual inbound owner chat, never a shared session's default speaker.
	function verifiedOwnerChannel(key, session) {
		if (session?.channel === 'dsh') return verifiedWebSession(key) === session ? OWNER_WEB_CHANNEL_ID : '';
		const channel = ownerChannel(getConfig());
		const caller = audienceFor(key);
		const recall = recallFor(key);
		if (!channel || !session || !caller?.human || caller.otherQq || caller.mixedLocal || caller.room ||
			caller.audience !== channel || session.proactive || session.channel !== 'qq-private' ||
			session.channelId !== channel || recall?.session !== session || recall.turn !== caller.turn ||
			session.speakers.length !== 1 || session.speakers[0].ownerId !== 'user:master' ||
			!gateway.reminderAuthority(key)?.verified ||
			!ownerChatMatches(gateway, activeOwnerBinding(gateway, key, caller.bindingId)?.channel_id, channel)) return '';
		return channel;
	}
	/** 网关在把一批 QQ 消息 / 主动触发递进会话之前调用：登记本轮说话人、预取向量、取到期约定。 */
	function beginTurn(sessionId, { channel: ch, channelId, replyChannel, speakers, workspacePath, backlog = [], interject = false, voiceIn = false, stickerIn = false, mixedPhotos = false, stickerOnly = false, stickerCollectible = false, proactive = false, casualProactiveId, videoRequestId, drawRequestId, ownerRequestId, recallInboundId, recallPayloadId, recallSourceKind, routineReceivedAt }, targetSessions = sessions) {
		const recentLines = drawRequestId ? [] : journal.recent(channelId, 4, ownerOf(speakers?.[0]?.person));
		const sp = (speakers ?? []).map((s) => ({
			ownerId: ownerOf(s.person), person: s.person ?? null, userId: String(s.userId ?? ''),
			displayName: s.displayName || s.person?.display_name || '对方',
			query: String(s.text ?? '')
		}));
		for (const one of sp) one.searchQuery = proactive ? '' : automaticQuery(one.query, recentLines, gateway.callNames?.());
		// 桌宠和房间语音等到轮次完成，再带请求编号写入问答。
		if (!proactive && ch !== 'dsh' && channelId && targetSessions === sessions) {
			for (const one of sp) journal.add(channelId, { who: one.displayName, ownerId: one.ownerId === UNKNOWN_OWNER ? null : one.ownerId, text: one.query });
		}
		const dueReasons = [];
		const dreamHints = [];
		const verifiedOwnerQq = !proactive && ch === 'qq-private' && sp.length === 1 && sp[0].ownerId === 'user:master' &&
			targetSessions === sessions && ownerChatMatches(gateway, gateway.chatForSession(sessionId)?.channel_id, channelId);
		for (const one of sp) {
			if (drawRequestId || one.ownerId === UNKNOWN_OWNER) continue;
			// 每轮只取一次到期约定（text() 可能被多次调用，不能在那里做有副作用的操作）
			if (!proactive && one.ownerId === 'user:master' && ['room', 'desktop-pet'].includes(ch)) {
				handleCasualMuteCommand(db, one.query, getConfig().proactive);
				noteTopicPreference(db, one.query, channelId);
			}
			dueReasons.push(...life.surfacePendingFor(one.ownerId, 2, { channelId, query: one.query, proactive, verifiedOwnerQq, dreamHints }));
			if (!proactive) one.moodFresh = markMoodSaid(db, one.ownerId, clock.now());
		}
		// replyChannel：这一轮的回复最终落到哪个通道（#78 第 3 步「一律回 QQ」时跟进来的通道不一样）。
		// 只有「回复规则」按它给；记忆 / 聊天日志 / 认人仍然按 channelId（话是在哪儿说的就记在哪儿）。
		const session = {
			channel: ch, channelId, replyChannel: replyChannel || channelId, speakers: sp, dueReasons, dreamHints, workspacePath: workspacePath ?? '', ownerRequestId, recallInboundId, recallPayloadId, recallSourceKind, proactive, casualProactiveId, videoRequestId, drawRequestId,
			atReal: Date.now(), routineReceivedAt, backlog, interject, voiceIn, stickerIn, mixedPhotos, stickerOnly, stickerCollectible, recalled: [], recentLines,
			// 动态页据此区分「瞬态块没跑」「认不出说话人」「跑了但没召回到」—— 空着的时候看不出来是哪一种（#78）
			recalledAt: 0,
			speakerUnknown: sp.length > 0 && sp.every((x) => x.ownerId === UNKNOWN_OWNER)
		};
		// The Web speaker lives only in the current turn, never in the reusable channel map.
		if (!targetSessions) return session;
		const key = String(sessionId);
		targetSessions.delete(key);
		targetSessions.set(key, session);
		if (targetSessions.size > 500) targetSessions.delete(targetSessions.keys().next().value);
		// A rejected enqueue must not seed the next prompt. A newer batch or
		// a host claim has its own lifetime and cannot be undone by this caller.
		return () => {
			if (targetSessions.get(key) === session && recallFor(key)?.session !== session) targetSessions.delete(key);
		};
	}

	/** 插件重启后会话 Map 是空的：从 chat_session 映射重建（私聊能认出人，群里只知道是哪个群）。 */
	function sessionFor(sessionId) {
		if (sessionId === undefined || sessionId === null || sessionId === '') return undefined;
		const key = String(sessionId);
		if (audienceFor(key)?.web) return verifiedWebSession(key);
		if (roomTurn(key)) return verifiedRoomSession(key) ?? { channel: 'room', channelId: '', speakers: [] };
		if (desktopPetSessions.has(key) || audienceFor(key)?.sourceKind === SOURCE_DESKTOP_PET)
			return desktopSession(key) ?? { channel: 'desktop-pet', channelId: '', speakers: [] };
		// 抖音会话一律当成「认不出说话人」：昵称和 senderId 都不能作为身份证据。
		// channel 必须按真实通道算 —— 硬写成 douyin-private 会让抖音群在提示词里按私聊规则写，
		// 身份恢复后就是群内容泄漏风险。workspacePath 也要带上：缺了它会退化成相对 cwd 的目录。
		const douyinView = (channelId) => ({
			channel: sessionChannelOf(channelId), channelId, speakers: [],
			workspacePath: gateway.chatForSession(key)?.workspace_path ?? gateway.workspacePath() ?? ''
		});
		const activeChannel = gateway.replies.channel(key);
		if (activeChannel && platformOf(activeChannel) === 'douyin') return douyinView(activeChannel);
		const hit = sessions.get(key);
		if (hit && /^(private|bili):/.test(hit.channelId) && hit.speakers.some(s => s.person)) {
			const person = currentChatPerson(gateway, hit.channelId);
			if (!person || hit.speakers.some(s => s.ownerId !== ownerOf(person))) return undefined;
		}
		if (hit !== undefined) return platformOf(hit.channelId) === 'douyin' ? douyinView(hit.channelId) : hit;
		const row = gateway.chatForSession(key);
		if (!row || row.status !== 'active' || row.channel_id === OWNER_WEB_CHANNEL_ID) return undefined;
		const [, id] = splitChannelId(row.channel_id);
		const person = currentChatPerson(gateway, row.channel_id);
		const rebuilt = {
			channel: sessionChannelOf(row.channel_id), channelId: row.channel_id,
			speakers: person !== null ? [{ ownerId: ownerOf(person), person, userId: id, displayName: person.display_name, query: '', searchQuery: '', vec: null, vecQuery: '' }] : [],
			dueReasons: [], workspacePath: row.workspace_path, atReal: Date.now()
		};
		sessions.set(key, rebuilt);
		return rebuilt;
	}

	// beginTurn can publish the next QQ batch before the loop has claimed it.
	// Keep using the actual same-owner claim until the steer is accepted. Never
	// fall back across channels, a changed binding or a cancelled room receipt.
	function promptSessionFor(sessionId) {
		const key = String(sessionId);
		const current = sessionFor(sessionId);
		const claim = audienceFor(key);
		const recall = recallFor(key);
		const previous = recall?.session;
		if (claim?.otherQq && current?.channel === 'qq-private' && current.speakers.some(sp => sp.ownerId === 'user:master'))
			return { channel: 'qq-private', channelId: '', speakers: [] };
		if (current?.channel === 'qq-private' && current.recallInboundId && previous?.recallInboundId &&
			current !== previous && claim?.human && !claim.mixedLocal && !claim.otherQq && !claim.room &&
			claim.turn === recall.turn && claim.audience === current.channelId && previous.channelId === current.channelId &&
			matchesOwnerAudience(claim.audience, previous) && matchesOwnerAudience(claim.audience, current)) {
			const row = gateway.chatForSession(key);
			if (row?.status === 'active' && ownerChatMatches(gateway, row.channel_id, claim.audience)) return previous;
		}
		return current;
	}
	function beginLocalTurn(sessionId, text, channel, targetSessions, ownerRequestId) {
		const row = gateway.chatForSession(sessionId);
		const userId = String(getConfig().masterQqUin ?? '');
		const person = ensureMasterPerson(db, clock.now());
		const channelId = `${channel}:master`;
		beginTurn(sessionId, {
			channel, channelId, replyChannel: channelId,
			speakers: [{ person, userId, text, displayName: person.display_name || '主人' }],
			workspacePath: row?.workspace_path || gateway.workspacePath(),
			voiceIn: channel === 'room', ownerRequestId
		}, targetSessions);
		life.noteInteraction('user:master');
	}

	function recordLocalTurn(channelId, sourceId, userText, answerText) {
		const person = ensureMasterPerson(db, clock.now());
		const ownerId = 'user:master';
		journal.add(channelId, { who: person.display_name || '主人', ownerId, text: userText, sourceId: `${sourceId}:u` });
		journal.add(channelId, { who: persona.name, ownerId, self: true, text: answerText, sourceId: `${sourceId}:a` });
	}

	const bridgeTurns = {
		// A completed bridge response is available to the client. It says
		// nothing about whether speakers played or a person heard it.
		confirmLocalReply(sessionId, answer, turn) {
			gateway.quirks?.delivered?.(sessionId, answer, turn);
		},
		beginDesktopPetTurn(sessionId, text, ownerRequestId, shareContext) {
			const key = String(sessionId);
			if (!verifiedDesktopInput(key, ownerRequestId, text)) return false;
			beginLocalTurn(sessionId, text, 'desktop-pet', desktopPetSessions, ownerRequestId);
			if (typeof shareContext === 'function') desktopPetSessions.get(key).shareContext = shareContext;
			const frame = frames.get(key);
			frame.recall = { turn: frame.turn, session: desktopPetSessions.get(key) };
			return true;
		},
		clearDesktopPetTurn(sessionId) {
			const key = String(sessionId);
			const local = desktopPetSessions.get(key);
			if (local && recallFor(key)?.session === local) frames.get(key).recall = null;
			desktopPetSessions.delete(key);
		},
		recordDesktopPetTurn(id, userText, answerText) {
			recordLocalTurn('desktop-pet:master', `pet:${id}`, userText, answerText);
		},
		roomReminderTurn(sessionId, id, text) { return gateway.roomReminderLedger.observe(sessionId, id, text, gateway.reminderAuthority(sessionId) ?? {}); },
		roomReminderReply(sessionId, id, text, answer) { return gateway.roomReminderReply(sessionId, id, text, answer); },
		beginRoomVoiceTurn(sessionId, text, ownerRequestId) {
			const key = String(sessionId);
			const claim = audienceFor(key);
			if (!claim?.room || claim.audience !== SOURCE_ROOM_VOICE + '/' + ownerRequestId ||
				!gateway.roomVoiceVerified(key, ownerRequestId, claim.proof)) return false;
			beginLocalTurn(sessionId, text, 'room', roomVoiceSessions, ownerRequestId);
			frames.get(key).recall = { turn: claim.turn, session: roomVoiceSessions.get(key) };
			return true;
		},
		clearRoomVoiceTurn(sessionId) {
			cancelRecall(recallFor(String(sessionId)));
			roomVoiceSessions.delete(String(sessionId));
		},
		recordRoomVoiceTurn(id, userText, answerText) {
			recordLocalTurn('room:master', `room:${id}`, userText, answerText);
		},

	};

	return {
		start, accepts, claimFrame, finish, disposeAgent, invalidate, close, audienceFor, recallFor,
		invalid: key => frames.get(key)?.invalid === true,
		isClaimedAgent: agent => !!agent && frames.get(String(agent.id))?.agent === agent,
		hasSession, desktopSession, roomSession, beginTurn, sessionFor, promptSessionFor,
		verifiedWebSession, roomTurn, verifiedRoomSession, verifiedOwnerChannel,
		bridgeTurns, recordLocalTurn,
		recallInfo(sessionId) {
			const se = sessions.get(String(sessionId));
			return { memories: se?.recalled ?? [], at: se?.recalledAt ?? 0, unknown: se?.speakerUnknown === true };
		}
	};
}

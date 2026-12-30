import { CHARACTER_ID } from './storage/instance.js';
import { verifiedVideoReply, verifiedBiliSummary } from './video-reply.js';
import { automaticQuery, claimedRecallSession, prepareCombinedAutomaticRecall, prepareVideoMediaRecall } from './automatic-recall.js';
import { ownerHistoryFocus, focusedQuery } from './focused-history.js';
import { roomProbe } from './room-probe.js';

const UNKNOWN_OWNER = 'user:unknown';

export function createTurnRecall({ db, clock, embedder, getConfig, retrievalCfg, embeddingCfg, gateway, turns }) {
	const { audienceFor, recallFor, verifiedWebSession, verifiedRoomSession, verifiedOwnerChannel, sessionFor } = turns;
	const parallelRoomRecall = process.env.ROOM_B4_PARALLEL === '1';
	const rankQuirks = ({ query, searchQuery }) => vector => {
		const ranked = gateway.quirks?.rank(vector);
		return ranked && { ...ranked, query, searchQuery };
	};
	// Only a room claim that survived the entire inbox batch can reach this point.
	// A prefetch cannot publish its results itself, even when it wins the race.
	function startRoomRecall(arg, key, claim, speaker) {
		const session = claim.session;
		const id = session.ownerRequestId;
		const audience = audienceFor(key);
		const { query: body, searchQuery: query, ownerId } = speaker;
		const controller = new AbortController();
		const signal = AbortSignal.any([arg.signal, controller.signal]);
		const valid = () => !signal.aborted && recallFor(key) === claim &&
			audienceFor(key) === audience && audience?.turn === claim.turn &&
			session.ownerRequestId === id && session.speakers[0] === speaker &&
			speaker.ownerId === ownerId && speaker.query === body && speaker.searchQuery === query &&
			verifiedRoomSession(key) === session;
		const probe = (event, ms) => roomProbe(event, id, ms);
		const started = performance.now();
		probe('room_recall_start');
		const result = prepareCombinedAutomaticRecall({
			db, embedder, clock, config: retrievalCfg(), characterId: CHARACTER_ID, ownerId, query,
			rankQuirks: rankQuirks(speaker),
			ownerRecall: ownerId === 'user:master', excludePrivate: false, embeddingCfg: embeddingCfg(), room: { signal, valid, probe },
			media: { ownerAuthorized: ownerId === 'user:master', ownerId, allowSelf: true, roomMode: true, maxCandidates: 2 }
		}).catch(() => ({ memories: [], media: [] })).finally(() => probe('room_recall_done', Math.round(performance.now() - started)));
		return {
			speaker, result, valid, cancel: () => controller.abort(),
			accepts(agent, stepSignal, messages) {
				if (agent !== arg.agent || stepSignal !== arg.signal || messages?.length !== 1 || !valid()) return false;
				const msg = messages[0];
				return claimedRecallSession(session, msg) === session && msg.content?.length === 1 &&
					msg.content[0]?.type === 'text' && msg.content[0].text === audience.claimedText &&
					gateway.roomVoiceVerified(key, id, msg.source.voiceAuth, msg.content[0].text);
			}
		};
	}

	// Synchronous prompt providers are rendered before the asynchronous assembly waterfall.
	async function waitForRecall(arg) {
		const key = String(arg?.agent?.id ?? '');
		if (!arg?.signal || arg.signal.aborted) return false;
		// 主人 QQ / B 站视频分析续答：独立只读检索作品与见闻库（不动普通 proactive/human 权限）
		const videoClaim = audienceFor(key);
		if (videoClaim && videoClaim.videoMediaQuery && !videoClaim.videoMediaDone) {
			const validQqVideo = videoClaim.videoReply && verifiedVideoReply(gateway, key, videoClaim.videoReply);
			const validBiliVideo = videoClaim.biliSummary && verifiedBiliSummary(gateway, key, videoClaim.biliSummary);
			if (validQqVideo || validBiliVideo) {
				videoClaim.videoMediaDone = true;
				const hits = await prepareVideoMediaRecall({
					db, embedder, clock, config: retrievalCfg(), embeddingCfg: embeddingCfg(),
					query: videoClaim.videoMediaQuery, ownerAuthorized: true, ownerId: 'user:master', allowSelf: true,
					signal: arg.signal
				}).catch(() => []);
				if (!arg.signal.aborted && audienceFor(key) === videoClaim) {
					videoClaim.videoMediaApproved = hits;
					return hits.length > 0;
				}
				return false;
			}
		}
		const claim = recallFor(key);
		const session = videoClaim?.web ? verifiedWebSession(key) : claim?.session;
		if (!session || session !== sessionFor(key)) return false;
		const focus = (session.channel === 'qq-private' || videoClaim?.web) &&
			ownerHistoryFocus(getConfig(), arg, gateway.chatForSession(key), session, videoClaim, claim);
		if (focus && !session.speakers[0].pendingRecall) {
			const sp = session.speakers[0];
			sp.searchQuery = focusedQuery(focus, sp);
		}
		const speakers = session.speakers.filter(sp => sp.ownerId !== UNKNOWN_OWNER && sp.searchQuery).slice(-3);
		if (session.channel === 'room') {
			const id = session.ownerRequestId;
			if (claim.prefetch || speakers[0]?.approved !== undefined) return false;
			if (speakers.length !== 1 || retrievalCfg().topK === 0) {
				roomProbe('room_recall_skip', id);
				return false;
			}
			if (parallelRoomRecall && typeof arg.agent?.ctx?.systemPrompt?.refreshContext === 'function') {
				claim.prefetch = startRoomRecall(arg, key, claim, speakers[0]);
				roomProbe('room_recall_parallel', id);
				return false;
			}
			const job = claim.serialRecall ??= startRoomRecall(arg, key, claim, speakers[0]);
			const rows = await job.result;
			if (job.valid()) {
				job.speaker.approved = rows.memories;
				job.speaker.mediaApproved = rows.media;
				claim.quirks = rows.quirks;
			}
			delete claim.serialRecall;
			return true;
		}
		if (speakers.every(sp => sp.approved !== undefined)) return false;
		const trace = gateway.replies.trace(key);
		trace?.mark('recall');
		const audience = audienceFor(key);
		const stagedOwner =
			session.channel === 'qq-private' && !session.proactive && speakers.length === 1 &&
			speakers[0].ownerId === 'user:master' && session.recallInboundId &&
			session.channelId === 'private:' + gateway.masterQq() &&
			audience?.human && audience.audience === session.channelId && !audience.otherQq && !audience.mixedLocal &&
			typeof arg.agent?.ctx?.systemPrompt?.refreshContext === 'function';
		const results = Promise.all(speakers.map(async sp => {
			const query = sp.searchQuery;
			const selfChannel = verifiedOwnerChannel(key, session);
			const isGroupChat = session.channel.endsWith('group');
			const ownerAuthorized = !isGroupChat && sp.ownerId === 'user:master' && (
				Boolean(selfChannel) ||
				session.channel === 'desktop-pet' ||
				(session.channel === 'bili-private' && audience?.human === true)
			);
			const allowSelf = !isGroupChat && ownerAuthorized;
			sp.pendingRecall ??= prepareCombinedAutomaticRecall({
				db, embedder, clock, config: retrievalCfg(), characterId: CHARACTER_ID, ownerId: sp.ownerId, query,
				rankQuirks: rankQuirks(sp),
				selfChannel, ownerRecall: ownerAuthorized && session.speakers.length === 1,
				takeEmbedding: session.channel === 'qq-private' && selfChannel ? (text, meta) => gateway.inbound?.embedding?.take(gateway, key, session, text, meta, trace) : undefined,
				trace, vectorQuery: focus ? automaticQuery(sp.query, [], gateway.callNames?.()) : query,
				excludePrivate: isGroupChat, embeddingCfg: embeddingCfg(),
				media: (ownerAuthorized || allowSelf) ? { ownerAuthorized, ownerId: sp.ownerId, allowSelf, maxCandidates: 3 } : null
			}).catch(() => ({ memories: [], media: [] }));
			const rows = await sp.pendingRecall;
			return { sp, query, rows };
		})).then(rows => { trace?.mark('recallEnd'); return rows; });
		const publish = rows => {
			if (arg.signal.aborted || recallFor(key) !== claim || session !== sessionFor(key)) return;
			for (const item of rows) if (item.sp.searchQuery === item.query) {
				item.sp.approved = item.rows.memories;
				item.sp.mediaApproved = item.rows.media;
				const ranked = item.rows.quirks;
				if (ranked && item.sp === session.speakers[0] && audienceFor(key) === audience &&
					item.sp.query === ranked.query && item.query === ranked.searchQuery) claim.quirks = ranked;
			}
		};
		if (stagedOwner) {
			// Like room recall, join at admission, then DSH refreshes the live
			// context. The initial assembly never receives unapproved memories.
			const safe = results.catch(() => []);
			if (process.env.FISH_QQ_PARALLEL_RECALL === '0') await safe;
			claim.qqJob = async () => {
				const rows = await safe;
				if (audienceFor(key) === audience) publish(rows);
			};
			return false;
		}
		publish(await results);
		return true;
	}

	return waitForRecall;
}

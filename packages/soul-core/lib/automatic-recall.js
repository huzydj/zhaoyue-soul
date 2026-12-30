import { localChannelSource, SOURCE_BILI, SOURCE_QQ } from '@zhaoyue-soul/shared/channel-hints';
import { CHARACTER_ID } from './storage/instance.js';
import { automaticEmbeddingTimeout, isHistoricalQuery, loadCandidates, prepareQueryVector, recallSync, vectorRanks } from './retrieval.js';
import { tokenizeForBm25 } from './segment.js';
import { ownerRecallLimits } from './recall-limits.js';
import { localScores, rerankConfig } from './rerank.js';
import { searchMediaCandidates } from './media-memory.js';

const COMMON = new Set('这个 那个 这些 那些 怎么 怎么样 什么 为啥 哪个 哪里 哪儿 时候 上次 刚才 昨天 之前 后来 可以 应该 知道 记得 记不记得 还有 我们 真的 一下 东西 问问 今天 现在'.split(' '));
const terms = text => new Set(tokenizeForBm25(text).split(' ').filter(w => w.length > 1 && !COMMON.has(w)));
const normalized = text => String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// Only an explicit continuation borrows a little same-channel history. A short new topic stands alone.
export function automaticQuery(text, recent = [], names = []) {
	let query = String(text ?? '').trim().slice(-420);
	for (const name of names) {
		if (!name || !query.startsWith(name) || !/^[，,、：:\s]/u.test(query.slice(name.length))) continue;
		query = query.slice(name.length).replace(/^[，,、：:\s]+/u, '');
		break;
	}
	if (!query || /^(?:[嗯哦啊喔唔好行哈嘻嘿喵嘛呀呢啦哇诶噢\s\p{P}\p{S}]|收到|晚安|早安|你好|拜拜|谢谢|哈哈)+$/u.test(query)) return '';
	if (/^(?:(?:那|这)(?:个|件事|次|边)?|它|后来|然后|上次|再|还记得|你记得|我说的|我刚说的|结果|怎么样|咋样|呢|吗|了|又|有|怎么了|继续|接着|说说|我们|聊的|什么|[\s\p{P}])+$/u.test(query)) {
		const previous = recent.slice(-2).map(line => String(line).replace(/^[^：]{1,40}：/, '').slice(0, 100)).join('\n');
		return previous ? `${query}\n${previous}` : '';
	}
	return /[\p{L}\p{N}]/u.test(query) ? query : '';
}

function strongLexicalMatch(query, row) {
	const wanted = terms(query);
	const doc = normalized(row.content);
	const matched = [...wanted].filter(term => doc.includes(term));
	return matched.length > 0 && (matched.length >= 2 && matched.length >= wanted.size / 2 ||
		matched.some(term => /[a-z].*\d|\d.*[a-z]/i.test(term)) ||
		matched.length === wanted.size && matched.some(term => term.length >= 2));
}

function alreadyCovered(text, previous) {
	const clean = normalized(text);
	const words = terms(text);
	return previous.some(other => {
		if (normalized(other).includes(clean)) return true;
		const known = terms(other);
		let common = 0;
		for (const word of words) if (known.has(word)) common++;
		// Directional coverage: keep a longer fact that adds concrete details to a brief episode.
		return words.size >= 4 && common >= words.size * 0.85;
	});
}



// For a present-day choice, earlier one-off meals, purchases, or games do not establish a preference.
function appliesToCurrentChoice(row, query, now) {
	if (!/(?:吃|喝|买|点|选|玩|看)(?:点|些|个)?(?:什么|啥|哪[个款种家部])|推荐.{0,6}(?:餐|吃|店|买|玩)/u.test(query)) return true;
	if (row.kind === 'fact' || row.created_at >= now - 16 * 3_600_000) return true;
	return /喜欢|爱吃|爱喝|偏好|偏爱|过敏|忌口|不吃|不喝|最爱|讨厌|习惯|常吃|经常|通常|最常/u.test(row.content);
}

// One bounded rerank for the current identified speaker. No minimum result count.
export async function prepareAutomaticRecall(options, rerank = localScores) {
	const r = await prepareCombinedAutomaticRecall({ ...options, media: null }, rerank);
	return r.memories;
}

/**
 * 主记忆 + 作品与见闻库统一异步召回：
 *  - 单次 prepareQueryVector，零额外 embedding 请求；
 *  - 主池为空时不早退跳过媒体库；
 *  - 普通渠道将主记忆候选（≤8）与紧凑媒体候选（≤3，每条 ≤240 字）合并成单次 /rerank 请求，消除单飞锁竞态；
 *  - 房间语音不扩大重排批次，媒体侧仅走共享 qf32 纯内存点积（<1ms）与词面精确命中。
 */
export async function prepareCombinedAutomaticRecall(options, rerank = localScores) {
	const { db, clock, config, characterId, ownerId, query, excludePrivate, selfChannel, embeddingCfg, embedder, room, media } = options;
	if (!query || config.topK === 0) return { memories: [], media: [] };
	const ownerLimits = options.ownerRecall === true && ownerId === 'user:master' && !excludePrivate ? ownerRecallLimits(config) : null;
	const memoryEnabled = ownerLimits?.topK !== 0;
	const mediaEnabled = Boolean(media && (media.ownerAuthorized || media.allowSelf));
	if (!memoryEnabled && !mediaEnabled) return { memories: [], media: [] };
	const vectorQuery = options.vectorQuery ?? query;
	const queryVector = vectorQuery ? await prepareQueryVector({
		db, embedder, query: vectorQuery, embeddingCfg, room,
		takeEmbedding: options.takeEmbedding, timeoutMs: automaticEmbeddingTimeout(embeddingCfg)
	}).catch(() => null) : null;
	const vec = memoryEnabled && queryVector ? await vectorRanks({
		db, embedder, characterId, ownerId, query: vectorQuery, excludePrivate, selfChannel, embeddingCfg, room, queryVector
	}).catch(() => null) : null;
	options.trace?.mark('vectorEnd');
	if (memoryEnabled && !vec && vectorQuery) options.trace?.mark('vectorFallback');
	if (room && !room.valid()) return { memories: [], media: [] };
	const started = room && performance.now();
	const ranking = rerankConfig(config.rerank);
	const historical = isHistoricalQuery(vectorQuery);
	// 融合前 24 之外仍可能有向量强命中。只在重排时查看完整的两路候选并集。
	const protect = ranking.enabled && vec?.ranks.size;
	const fused = !memoryEnabled ? [] : recallSync({ db, clock, config: { ...config, topK: protect ? Infinity : 24 }, characterId, ownerId, query, vec, excludePrivate, selfChannel, historical });
	const eligible = row => historical || appliesToCurrentChoice(row, query, clock.now());
	const pool = fused.slice(0, 24).filter(eligible).slice(0, 8);
	const reserved = protect ? fused.filter(row => vec.ranks.has(row.id) && eligible(row))
		.sort((a, b) => vec.ranks.get(a.id) - vec.ranks.get(b.id)).slice(0, 3) : [];
	const mediaLimit = media?.roomMode ? 2 : Math.min(3, Number(media?.maxCandidates ?? 3));
	const mediaPool = mediaEnabled ? searchMediaCandidates({
		db, clock, query, qf32: queryVector?.qf32 ?? null, vecMeta: queryVector?.meta ?? null,
		ownerAuthorized: Boolean(media.ownerAuthorized), ownerId: media.ownerId ?? ownerId,
		allowSelf: media.allowSelf !== false, includeChunks: !media.roomMode,
		limit: mediaLimit, historical
	}) : [];
	options.trace?.mark('searchEnd');
	room?.probe('room_search', Math.round(performance.now() - started));
	// Quirks are a pure in-memory consumer of the same normalized query.
	// Do this even when neither knowledge pool has a hit. No new requests.
	const quirks = queryVector && ownerLimits && options.rankQuirks?.(queryVector);
	const optional = quirks ? { quirks } : {};
	if (!pool.length && !reserved.length && !mediaPool.length) return { memories: [], media: [], ...optional };

	// 保底只影响送入重排的名单。重排失败仍从原融合池做词面降级。
	const memRows = [...reserved, ...pool.filter(row => !reserved.includes(row))].slice(0, ranking.maxCandidates);
	const rerankMedia = !media?.roomMode && mediaPool.length > 0;
	const combinedRows = [
		...memRows,
		...(rerankMedia ? mediaPool.map((m) => ({ content: m.rerankText })) : [])
	];

	const rankedAt = room && performance.now();
	const scores = ranking.enabled && combinedRows.length > 0
		? await rerank(query, combinedRows, room?.signal, ranking)
		: null;
	room?.probe(scores === null ? 'room_rerank_fallback' : 'room_rerank', Math.round(performance.now() - rankedAt));
	if (room && !room.valid()) return { memories: [], media: [] };

	let memories = [];
	if (memRows.length > 0) {
		if (scores === null) memories = pool.filter(row => strongLexicalMatch(query, row)).slice(0, ownerLimits?.fallbackTopK ?? 2);
		else memories = scores.filter(item => item.index < memRows.length && item.score >= ranking.minScore)
			.sort((a, b) => b.score - a.score).map(item => memRows[item.index]);
	}

	let approvedMedia = [];
	if (mediaPool.length > 0) {
		const mediaThreshold = Math.max(ranking.minScore, 0.48);
		if (rerankMedia && scores !== null) {
			approvedMedia = scores
				.filter(item => item.index >= memRows.length && item.score >= mediaThreshold)
				.sort((a, b) => b.score - a.score)
				.map(item => mediaPool[item.index - memRows.length]);
		} else {
			// 房间语音（不扩重排批）或重排不可用降级：仅标题/别名直命中或高向量相似度放行
			approvedMedia = mediaPool
				.filter(m => m.titleHit || (m.vecSim !== null && m.vecSim >= 0.62))
				.slice(0, media?.roomMode ? 1 : 2);
		}
	}
	return { memories, media: approvedMedia, ...optional };
}

/**
 * 专用于视频分析续答（QQ videoReply / B站主人私信 biliSummary）的只读作品与见闻召回。
 */
export async function prepareVideoMediaRecall({ db, embedder, clock, config, embeddingCfg, query, ownerAuthorized = true, ownerId = 'user:master', allowSelf = true, signal }, rerank = localScores) {
	const q = String(query ?? '').trim().slice(0, 420);
	if (!q || config?.topK === 0) return [];
	const queryVector = await prepareQueryVector({
		db, embedder, query: q, embeddingCfg, timeoutMs: automaticEmbeddingTimeout(embeddingCfg)
	}).catch(() => null);
	if (signal?.aborted) return [];
	const mediaPool = searchMediaCandidates({
		db, clock, query: q, qf32: queryVector?.qf32 ?? null, vecMeta: queryVector?.meta ?? null,
		ownerAuthorized, ownerId, allowSelf, includeChunks: true, limit: 4, historical: false
	});
	if (!mediaPool.length || signal?.aborted) return [];
	const ranking = rerankConfig(config?.rerank);
	const scores = ranking.enabled
		? await rerank(q, mediaPool.map((m) => ({ content: m.rerankText })), signal, ranking)
		: null;
	if (signal?.aborted) return [];
	const threshold = Math.max(ranking.minScore, 0.48);
	if (scores === null) return mediaPool.filter((m) => m.titleHit || (m.vecSim !== null && m.vecSim >= 0.62)).slice(0, 2);
	return scores.filter((item) => item.score >= threshold)
		.sort((a, b) => b.score - a.score)
		.map((item) => mediaPool[item.index])
		.slice(0, 2);
}

// Recheck current access, status and text after asynchronous work (also when tools modify a memory mid-turn).
export function visibleAutomaticRecall(db, ownerId, approved, { excludePrivate, selfChannel, shown, limit }) {
	if (!approved?.length || limit <= 0) return [];
	const ids = approved.map(row => row.id);
	const allowed = loadCandidates(db, CHARACTER_ID, ownerId, { excludePrivate, selfChannel, ids });
	const byId = new Map(allowed.map(row => [row.id, row]));
	const covered = shown?.size ? db.prepare('SELECT content FROM memory WHERE id IN (SELECT value FROM json_each(?))')
		.all(JSON.stringify([...shown])).map(row => row.content) : [];
	const selected = [];
	for (const prev of approved) {
		const row = byId.get(prev.id);
		if (!row || row.content !== prev.content || shown?.has(row.id) || alreadyCovered(row.content, covered)) continue;
		selected.push(row);
		covered.push(row.content);
		if (selected.length >= limit) break;
	}
	return selected;
}

// Bind each result to the ingress object that actually reached the model, including shared-session rebinds.
export function claimedRecallSession(session, message) {
	if (!session || session.proactive || message?.role !== 'user') return null;
	const src = message.source ?? {};
	const kind = localChannelSource(session.channel);
	if (kind) {
		return src.kind === kind && session.ownerRequestId && session.ownerRequestId === src.rpcId && src.rpcId === message.id ? session : null;
	}
	if (session.recallInboundId && (src.kind === SOURCE_QQ || src.kind === SOURCE_BILI)) {
		if (session.recallPayloadId && message.id !== session.recallPayloadId) return null;
		const platform = src.kind === SOURCE_QQ ? 'qq-' : 'bili-';
		return session.channel.startsWith(platform) && src.channelId === session.channelId && src.messageId != null &&
			String(src.messageId) === session.recallInboundId ? session : null;
	}
	return session.recallSourceKind && session.recallSourceKind === src.kind && message.id === session.recallInboundId ? session : null;
}

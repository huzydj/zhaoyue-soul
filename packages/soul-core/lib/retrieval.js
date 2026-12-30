/**
 * retrieval.js —— 远程向量、补偿 RRF 召回、单队列世代锁 Worker（设计方案 §8/§9，审查 #06/#08）。
 *
 *  - 本机 BGE 优先用私有 GPU 套接字，其余按配置请求 OpenAI 兼容 POST {baseURL}/embeddings；
 *  - 写入 vec.blob 前 L2 归一化 + Float32 小端序，检索时纯点积；
 *  - 点积前预过滤有效 memory_id（character/owner/status/valid_to），防脏向量混入；
 *  - 未向量化新记忆向量侧 0.85× 对称补偿（审查 #06，保验收第 2 条"下一轮能召回"）；
 *  - 单队列双优先级串行 Worker：实时队列高优不限速，重建存量 32 条/分钟（物理钟令牌）；
 *  - generation_id 世代锁：切换模型/端点/维度或重建时 +1 清表，Worker 写库前校验世代；
 *  - Fail-open 铁律：未配 Key / 网络异常 / 800ms 物理超时 → 立即降级纯 BM25，绝不断对话。
 */
import { MemoryTerms, memoryOrder, queryForBm25, CHAR_WEIGHT } from './segment.js';
import { retrievalIndex } from './retrieval-index.js';
import { decayFactor } from './soul-memory.js';
import { gpuBge, localBge, retrievalQuery } from './qq-bge.js';
import { bumpGeneration, readVecMeta, writeVecMeta } from './storage/vector-meta.js';
import { getKv, setKv } from './storage/kv.js';

const RRF_K = 60;
const PENDING_VEC_COMPENSATION = 0.85;
const REBUILD_RATE_PER_MIN = 32;
const REALTIME_BATCH = 32;
const REBUILD_MAX_BATCH = 8;
const REALTIME_MAX_ATTEMPTS = 5;
export const MIN_EMBEDDING_PROBE_MS = 3000;
export const automaticEmbeddingTimeout = cfg => Math.min(800, Math.max(1, Number(cfg?.timeoutMs) || 800));

/** number[] → L2 归一化后的 Float32 小端序 Buffer。 */
export function normalizeToBlob(vec) {
	let sumSq = 0;
	for (const v of vec) sumSq += v * v;
	const norm = Math.sqrt(sumSq) || 1;
	const f32 = new Float32Array(vec.length);
	for (let i = 0; i < vec.length; i++) f32[i] = vec[i] / norm;
	return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

/** Buffer → Float32Array（小端序，零拷贝视图）。 */
export function blobToF32(blob) {
	const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
	return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

/** 两个 L2 归一化向量的点积（= 余弦相似度）。 */
function dot(a, b) {
	const n = Math.min(a.length, b.length);
	let s = 0;
	for (let i = 0; i < n; i++) s += a[i] * b[i];
	return s;
}

export class EmbeddingClient {
	/** @param {() => object} getConfig 读取当前向量配置（enabled/baseURL/apiKey/model/timeoutMs/writeTimeoutMs） */
	constructor(getConfig) {
		this.getConfig = getConfig;
	}

	/**
	 * 远程 embedding（带失败原因）。超时用真实物理时钟：
	 * 查询路径默认 800ms（不拖慢回复），写入/重建路径用 writeTimeoutMs（默认 10s，批量 32 条 800ms 必超时）。
	 * @returns {Promise<{ok:true, vectors:number[][], latencyMs:number} | {ok:false, error:string, latencyMs:number}>}
	 */
	async embedDetailed(inputs, { timeoutMs, signal } = {}) {
		const cfg = this.getConfig();
		const started = Date.now();
		if (!cfg.enabled || !cfg.baseURL || !cfg.apiKey || !cfg.model) {
			return { ok: false, error: 'NOT_CONFIGURED', latencyMs: 0 };
		}
		const limit = timeoutMs ?? cfg.timeoutMs ?? 800;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), limit);
		try {
			const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
			if (localBge(cfg)) {
				const vectors = await gpuBge(inputs, combined);
				combined.throwIfAborted();
				if (vectors) return { ok:true, vectors, latencyMs: Date.now() - started };
			}
			const res = await fetch(`${cfg.baseURL.replace(/\/+$/, '')}/embeddings`, {
				method: 'POST', redirect: 'error',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
				body: JSON.stringify({ model: cfg.model, input: inputs }),
				signal: combined
			});
			if (!res.ok) return { ok: false, error: `HTTP_${res.status}`, latencyMs: Date.now() - started };
			const data = await res.json();
			const rows = Array.isArray(data?.data) ? data.data : [];
			const dim = rows[0]?.embedding?.length;
			if (!dim || rows.length !== inputs.length || rows.some(r => !Array.isArray(r?.embedding) ||
				r.embedding.length !== dim || !r.embedding.every(Number.isFinite))) {
				return { ok: false, error: 'BAD_RESPONSE', latencyMs: Date.now() - started };
			}
			// 按 index 排序：部分网关不保证返回顺序
			rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
			if (rows.some(r => r.index !== undefined) && rows.some((r, i) => r.index !== i)) {
				return { ok: false, error: 'BAD_RESPONSE', latencyMs: Date.now() - started };
			}
			return { ok: true, vectors: rows.map((r) => r.embedding), latencyMs: Date.now() - started };
		} catch (error) {
			const timedOut = controller.signal.aborted;
			return { ok: false, error: timedOut ? `TIMEOUT_${limit}MS` : 'NETWORK', latencyMs: Date.now() - started };
		} finally {
			clearTimeout(timer);
		}
	}

	/** 兼容旧接口：失败返回 null（fail-open）。 */
	async embed(inputs, opts) {
		const r = await this.embedDetailed(inputs, opts);
		return r.ok ? r : null;
	}

	/** 连通性探测：返回维度/延迟，失败时给出真实原因（401/超时/网络/响应格式）。 */
	async probe() {
		const cfg = this.getConfig();
		const r = await this.embedDetailed(['ping'], { timeoutMs: Math.max(cfg.timeoutMs ?? 800, MIN_EMBEDDING_PROBE_MS) });
		if (!r.ok) return { ok: false, latencyMs: r.latencyMs, errorCode: r.error };
		return { ok: true, latencyMs: r.latencyMs, detectedDim: r.vectors[0].length };
	}
}

/** 可检索的索引要求维度已知、模型一致且没有过期或报错。 */
export function vectorIndexUsable(meta, embeddingCfg) {
	return embeddingCfg?.enabled !== false && meta !== null && meta.dim > 0 && !['stale', 'error'].includes(meta.status) &&
		(embeddingCfg?.model ?? '') === meta.model_id;
}

/**
 * 有效候选集（召回过滤，审查 #07）：角色自身 + 当前说话人 + 别人说的关于当前说话人的事（不含私密的）。
 * excludePrivate：群里不拿私聊里说的私密记忆。
 */
const ACCESS = `(owner_id IN ('self', ?) OR (about = ? AND visibility = 'normal'))
	AND (? = 0 OR visibility = 'normal')
	AND (owner_id != 'self' OR CASE WHEN channel_id LIKE 'private:%' THEN channel_id = ?
		ELSE visibility = 'normal' OR ? = 'user:master' END)`;

function accessArgs(ownerId, excludePrivate, selfChannel) {
	const verified = !excludePrivate && ownerId === 'user:master' && /^private:[1-9]\d*$/.test(selfChannel);
	return [ownerId, ownerId, excludePrivate ? 1 : 0, verified ? selfChannel : '', ownerId];
}

export function loadCandidates(db, characterId, ownerId, { excludePrivate = false, ids, selfChannel = '' } = {}) {
	return db.prepare(`
		SELECT id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion,
		       created_at, updated_at, visibility, about, recall_count, last_recalled_at, evidence, source_session
		FROM memory ${ids ? 'NOT INDEXED' : ''}
		WHERE character_id = ? AND status = 'active' AND valid_to IS NULL
		  AND ${ACCESS}
		  ${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''}
	`).all(characterId, ...accessArgs(ownerId, excludePrivate, selfChannel), ...(ids ? [JSON.stringify(ids)] : []));
}

/** 截断文本使 UTF-8 字节不超过 maxBytes（避免超长文本令整批退出 BGE GPU 快路径）。 */
function clampEmbedUtf8(text, maxBytes = 1600) {
	const s = String(text ?? '');
	if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
	let lo = 0, hi = s.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	return s.slice(0, lo);
}

const MEDIA_KIND_TEXT = { game: '游戏', movie: '电影', tv: '剧集', anime: '番剧', book: '书籍', bili: 'B站', douyin: '抖音', other: '作品' };
const compactLine = (s, max) => String(s ?? '').replace(/\s+/gu, ' ').trim().slice(0, max);
function formatMediaWorkEmbed(w) {
	const parts = [
		`${MEDIA_KIND_TEXT[w.kind] ?? '作品'}《${compactLine(w.title, 80)}》`,
		w.aliases ? `别名/相关：${compactLine(w.aliases, 120)}` : '',
		w.creator ? `作者/UP：${compactLine(w.creator, 40)}` : '',
		w.impression ? `感想：${compactLine(w.impression, 160)}` : '',
		w.summary ? `简介：${compactLine(w.summary, 220)}` : ''
	].filter(Boolean);
	return clampEmbedUtf8(parts.join('；'), 1600);
}
function formatMediaChunkEmbed(row) {
	const parts = [
		row.work_title ? `《${compactLine(row.work_title, 60)}》` : '',
		row.arc ? `篇章/版本：${compactLine(row.arc, 40)}` : '',
		row.topic ? `主题：${compactLine(row.topic, 60)}` : '',
		row.triggers ? `关键：${compactLine(row.triggers, 80)}` : '',
		compactLine(row.content, 360)
	].filter(Boolean);
	return clampEmbedUtf8(parts.join('｜'), 1600);
}

/**
 * 统一查询向量准备（单次 take/embed，返回归一化 qf32 + vec_meta，供主记忆与作品见闻库共享，0 额外 embedding）。
 */
export async function prepareQueryVector({ db, embedder, query, embeddingCfg, timeoutMs, room, takeEmbedding }) {
	const meta = readVecMeta(db);
	if (!vectorIndexUsable(meta, embeddingCfg)) {
		room?.probe('room_embed_unavailable', 0);
		return null;
	}
	const input = retrievalQuery(meta.model_id, query);
	let embedded;
	if (room) {
		const result = await embedder.embedDetailed([input], { timeoutMs, signal: room.signal });
		room.probe(result.ok ? 'room_embed_ok' : result.error?.startsWith('TIMEOUT_') ?
			'room_embed_timeout' : 'room_embed_unavailable', result.latencyMs);
		if (!result.ok || !room.valid()) return null;
		embedded = result;
	} else {
		embedded = takeEmbedding?.(query, meta) ?? await embedder.embed([input], { timeoutMs });
	}
	if (embedded === null) return null;
	const current = readVecMeta(db);
	if (!vectorIndexUsable(current, embeddingCfg) || current.generation_id !== meta.generation_id) return null;
	const qf32 = blobToF32(normalizeToBlob(embedded.vectors[0]));
	if (qf32.length !== meta.dim) return null;
	return { qf32, meta };
}

/**
 * 向量路排名（异步，可预取）：query → memory_id → 1-based 排名。不可用时返回 null。
 * 可传入已预备的 queryVector（{ qf32, meta }）以共享单次查询向量。
 */
export async function vectorRanks({ db, embedder, characterId, ownerId, query, embeddingCfg, excludePrivate = false, selfChannel = '', timeoutMs, room, takeEmbedding, queryVector }) {
	const prepared = queryVector !== undefined
		? queryVector
		: await prepareQueryVector({ db, embedder, query, embeddingCfg, timeoutMs, room, takeEmbedding });
	if (!prepared) return null;
	const { qf32, meta } = prepared;
	const started = room && performance.now();
	const args = [characterId, ...accessArgs(ownerId, excludePrivate, selfChannel)];
	const model = [meta.generation_id, meta.dim, meta.model_id];
	const { vectors } = retrievalIndex(db, 'vectors', [...args, ...model], () => ({ vectors: new Map(), bytes: 0 }), (index, ids) => {
		for (const id of ids ?? []) {
			if (index.vectors.delete(id)) index.bytes -= meta.dim * 4 + 128;
		}
		const rows = db.prepare(`SELECT memory_id, blob FROM vec
			WHERE generation_id = ? AND dim = ? AND model_id = ? AND length(blob) = dim * 4
			AND memory_id IN (SELECT id FROM memory ${ids ? 'NOT INDEXED' : ''}
				WHERE character_id = ? AND status = 'active' AND valid_to IS NULL AND ${ACCESS}
				${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''})`)
			.iterate(...model, ...args, ...(ids ? [JSON.stringify(ids)] : []));
		for (const { memory_id, blob } of rows) {
			index.vectors.set(memory_id, blobToF32(blob));
			index.bytes += meta.dim * 4 + 128;
		}
	});
	// Exact top 50, with memory_id as the secondary key even after incremental edits.
	const sims = [];
	for (const [id, vector] of vectors) {
		const sim = dot(qf32, vector);
		let i = sims.length;
		if (i === 50 && (sim < sims[49].sim || (sim === sims[49].sim && id > sims[49].id))) continue;
		while (i && (sim > sims[i - 1].sim || (sim === sims[i - 1].sim && id < sims[i - 1].id))) i--;
		sims.splice(i, 0, { id, sim });
		if (sims.length > 50) sims.pop();
	}
	room?.probe('room_vector', Math.round(performance.now() - started));
	return { generationId: meta.generation_id, ranks: new Map(sims.map((r, i) => [r.id, i + 1])), qf32, meta };
}

/**
 * 同步召回（§8.2）：BM25（含衰减）+ 可选的已预取向量排名 → 补偿 RRF。
 * 同步是为了在 systemPrompt.context 的同步 text() 里拿到"本轮"结果，消除一轮滞后。
 */
// 分层只修正已匹配结果，不凭层级制造相关性；周记先识别，重要度优先于近期。
export function memoryTier(row, now) {
	if (row.kind === 'weekly') return 'weekly';
	if (Number(row.importance ?? 1) >= 3) return 'longTerm';
	return Number.isFinite(Number(row.created_at)) && now - Number(row.created_at) < 7 * 86_400_000 ? 'recent' : 'longTerm';
}
export function memoryTierWeight(tier, config = {}) {
	const defaults = { recent: 1.1, longTerm: 1.2, weekly: 0.9 };
	const n = Number(config.tierWeights?.[tier] ?? defaults[tier] ?? 1);
	return Number.isFinite(n) ? Math.min(2, Math.max(0.1, n)) : defaults[tier] ?? 1;
}

// 同时有过去的锚点和追问意图才暂停衰减。单说「以前」「还记得吗」、
// 拒绝回忆或从往事转向现在的选择，都沿用日常排序。
export function isHistoricalQuery(query) {
	const text = String(query ?? '').trim();
	if (!text || text.length > 500 || /[\r\n]/u.test(text)) return false;
	if (/(?<![分特区])别|不要|不想|不用|不许|不必|无需|不再|(?<!是)不是|(?<!记)不记得|忘掉|删除|撤回|清空/u.test(text)) return false;
	if (/现在|今天|今晚|明天|最近|下次|将来|以后|准备|打算|推荐|应该|要不要|该不该|需要|[想该要][吃喝买点选玩看带]/u.test(text)) return false;
	if (/我还?记得/u.test(text) && !/[吗?？]/u.test(text)) return false;
	const past = /以前|(?:^|(?<=[你我他她们得\s\p{P}]))之前|过去的|曾经|当初|当时|那时|那年|那天|那次|上一次|上次|上周|上个?月|去年|前年|昨天|前天|小时候|最初|最早|往事|[零一二两三四五六七八九十半几多\d]{1,6}个?(?:天|周|月|年)前/u;
	const remember = /还记得|记不记得|回忆|回顾|回想|翻翻|找找|查查|说说|讲讲/u;
	const question = /什么|怎么|如何|哪|谁|几[次年月天点]|多少|为何|为啥|啥|有没有|是不是|吗|[?？]/u;
	// 「第一次去海边要带什么」也可能是出行计划。
	if (!past.test(text) && !(/第一次/u.test(text) && /记得|回忆|回顾|回想|了|过|在哪|的是什么|是什么时候/u.test(text))) return false;
	if (!remember.test(text) && !question.test(text)) return false;
	const topic = text.replace(past, '').replace(remember, '').replace(question, '')
		.replace(/一下|[你我他她它们的是在有了吗呀啊呢吧嘛\p{P}\s]/gu, '');
	return topic.length >= 2 || /^[吃喝买点选玩看去]$/u.test(topic);
}

export function recallSync({ db, clock, config, characterId, ownerId, query, vec, excludePrivate = false, selfChannel = '', explain = false, historical = isHistoricalQuery(query) }) {
	const topK = config.topK ?? 5;
	const args = [characterId, ...accessArgs(ownerId, excludePrivate, selfChannel)];
	const index = retrievalIndex(db, 'terms', args, () => new MemoryTerms(), (terms, ids) => {
		for (const id of ids ?? []) terms.remove(id);
		const docs = db.prepare(`SELECT id, keywords, kind, created_at FROM memory ${ids ? 'NOT INDEXED' : ''}
			WHERE character_id = ? AND status = 'active' AND valid_to IS NULL AND ${ACCESS}
			${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''}`)
			.iterate(...args, ...(ids ? [JSON.stringify(ids)] : []));
		for (const doc of docs) terms.add(doc);
	});
	const now = clock.now();
	const bm25Top = index.search(queryForBm25(query), 50);
	const bm25Rank = new Map(bm25Top.map((r, i) => [r.id, i + 1]));
	const bm25Score = new Map(bm25Top.map((r) => [r.id, r.score]));
	// 只靠拆出来的单字对上的，RRF 里也按单字的权重算（排名靠前也不能挤掉真正对上的）
	const bm25Full = new Map(bm25Top.map((r) => [r.id, r.full !== false]));
	const vecActive = vec !== null && vec !== undefined;
	const vecRank = vecActive ? vec.ranks : new Map();
	// Recheck visibility and read fresh content, decay and reinforcement data only for
	// the union of both rankings. Explain also needs the zero-score rows.
	const ids = explain ? undefined : [...new Set([...bm25Rank.keys(), ...vecRank.keys()])];
	const rows = loadCandidates(db, characterId, ownerId, { excludePrivate, selfChannel, ids });
	rows.sort((a, b) => memoryOrder(a, b) || a.id - b.id);
	const vectorizedIds = vecActive && bm25Top.length
		? new Set(db.prepare(`SELECT memory_id FROM vec WHERE generation_id = ?
			AND memory_id IN (SELECT value FROM json_each(?))`)
			.all(vec.generationId, JSON.stringify([...bm25Rank.keys()])).map(r => r.memory_id))
		: new Set();

	const fusionMethod = config.fusionMethod ?? 'rrf';
	const maxB = bm25Top.length > 0 ? bm25Top[0].score : 1;
	const candidates = [];
	for (const row of rows) {
		const br = bm25Rank.get(row.id);
		const vr = vecRank.get(row.id);
		let score;
		if (fusionMethod === 'weighted') {
			const bNorm = br !== undefined ? (bm25Score.get(row.id) ?? 0) / maxB : 0;
			const vNorm = vr !== undefined ? (51 - vr) / 50 : 0;
			score = 0.5 * bNorm + 0.5 * vNorm;
		} else {
			const bm25Part = br !== undefined ? (bm25Full.get(row.id) ? 1 : CHAR_WEIGHT) / (RRF_K + br) : 0;
			let vecPart = 0;
			if (vr !== undefined) vecPart = 1 / (RRF_K + vr);
			else if (vecActive && !vectorizedIds.has(row.id) && br !== undefined) {
				// 仅在向量路真正参与时才补偿；向量路整体不可用时纯 BM25，不额外偏袒新记忆
				vecPart = PENDING_VEC_COMPENSATION * bm25Part;
			}
			score = bm25Part + vecPart;
		}
		if (!explain && score <= 0) continue;
		const tier = memoryTier(row, now);
		const tierWeight = memoryTierWeight(tier, config);
		const decay = historical ? 1 : decayFactor(row, now);
		const final = score * decay * tierWeight;
		if (explain) candidates.push([row, final, { bm25Rank: br ?? null, vecRank: vr ?? null, raw: score, decay, tier, tierWeight }]);
		else candidates.push([row, final]);
	}
	candidates.sort((a, b) => b[1] - a[1]);
	if (explain) {
		// 记忆调试器：每条候选的分数和"为什么没想起来"
		const hit = candidates.slice(0, topK).filter((c) => c[1] > 0);
		const view = ([row, final, d], i) => ({
			id: row.id, content: row.content, kind: row.kind, ownerId: row.owner_id, visibility: row.visibility, importance: row.importance,
			createdAt: row.created_at, rank: final > 0 ? i + 1 : null, score: Math.round(final * 1e5) / 1e5, raw: Math.round(d.raw * 1e5) / 1e5,
			decay: Math.round(d.decay * 100) / 100, tier: d.tier, tierWeight: d.tierWeight, bm25Rank: d.bm25Rank, vecRank: d.vecRank,
			why: i < hit.length ? '想起来了'
				: final <= 0 ? (vecActive ? '关键词和意思都对不上' : '关键词对不上（向量没开 / 还没算好）')
					: d.decay < 0.3 ? `排第 ${i + 1}，太久没提、淡了（×${Math.round(d.decay * 100) / 100}）` : `排第 ${i + 1}，只取前 ${topK} 条`
		});
		const others = candidates.slice(hit.length, hit.length + 30).map((candidate, i) => view(candidate, i + hit.length));
		return { recalled: hit.map(view), others, topK, vector: vecActive };
	}
	return candidates.slice(0, topK).map(([row]) => row);
}

/** 记忆调试器用：这个人在这个场合下根本不会参与检索的记忆（私密的在群里、已归档 / 失效的）。 */
export function excludedMemories(db, characterId, ownerId, { inGroup = false } = {}) {
	return db.prepare(`
		SELECT id, content, kind, visibility, status, valid_to FROM memory
		WHERE character_id = ? AND (owner_id = ? OR about = ?)
		  AND (status != 'active' OR valid_to IS NOT NULL OR (? = 1 AND visibility != 'normal') OR (owner_id != ? AND visibility != 'normal'))
		ORDER BY updated_at DESC LIMIT 20
	`).all(characterId, ownerId, ownerId, inGroup ? 1 : 0, ownerId).map((m) => ({
		id: m.id, content: m.content, kind: m.kind,
		why: m.status !== 'active' ? ({ archived: '已经归档（淡忘）了', superseded: '被新的说法替换了', outdated: '主人标成过时了' }[m.status] ?? `状态是 ${m.status}`)
			: m.valid_to !== null ? '已经被新的说法替换（失效）' : m.visibility !== 'normal' && inGroup ? '私聊里说的，群里不想起' : '别人私聊说的关于他的事，不拿出来'
	}));
}

/** 异步召回（recall 工具用）：先取向量排名再同步融合。 */
export async function recall({ db, embedder, clock, config, characterId, ownerId, query, embeddingCfg, excludePrivate = false, selfChannel = '', queryVector }) {
	const vec = await vectorRanks({ db, embedder, characterId, ownerId, query, embeddingCfg, excludePrivate, selfChannel, queryVector })
		.catch(() => null);
	return recallSync({ db, clock, config, characterId, ownerId, query, vec, excludePrivate, selfChannel });
}

/**
 * 单队列双优先级串行 Worker + 世代锁（审查 #08）。
 *
 *  - 实时队列：高优、不限速；失败带退避重试（最多 5 次），不再"失败即丢"；
 *  - 重建队列：按"条"计的 32 条/分钟物理令牌；只有写库成功才推进游标（失败不留空洞），
 *    游标落 kv，重启后 status='building' 自动续传；
 *  - 写库前校验世代 + 模型：配置模型与 vec_meta.model_id 不一致 → 置 stale，拒绝写入混模型向量；
 *  - vec_meta 为空或 dim=0 时，以首个成功响应自举（模型/维度），无需先点"测试连接"。
 */
export class VectorWorker {
	constructor({ db, embedder, clock, getEmbeddingConfig }) {
		this.db = db;
		this.embedder = embedder;
		this.clock = clock;
		this.getEmbeddingConfig = getEmbeddingConfig ?? (() => embedder.getConfig());
		/** @type {Array<{memoryId:number, content:string, generationId:number, attempts:number, notBefore:number}>} */
		this.realtimeQueue = [];
		const meta = readVecMeta(db);
		this.rebuildRunning = meta?.status === 'building';
		this.rebuildCursor = Number(getKv(db, 'vec.rebuildCursor', 0)) || 0;
		this.rebuildGen = meta?.generation_id ?? 1;
		this.rebuildBackoffUntil = 0;
		this.tokens = REBUILD_RATE_PER_MIN;
		this.lastTokenAt = Date.now();
		this.timer = null;
		this.lastError = null;
		this._busy = false;
	}

	start() {
		if (this.timer !== null) return;
		this.timer = setInterval(() => { void this.tick(); }, 500);
		this.timer.unref?.();
	}

	stop() {
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = null;
	}

	enqueueRealtime(memoryId, content) {
		const gen = readVecMeta(this.db)?.generation_id ?? 1;
		this.realtimeQueue.push({ targetType: 'memory', memoryId, content, generationId: gen, attempts: 0, notBefore: 0 });
	}

	enqueueMediaRealtime(targetType, targetId, content) {
		if (targetType !== 'work' && targetType !== 'chunk') return;
		const gen = readVecMeta(this.db)?.generation_id ?? 1;
		this.realtimeQueue.push({ targetType, memoryId: Number(targetId), content: clampEmbedUtf8(content, 1600), generationId: gen, attempts: 0, notBefore: 0 });
	}

	/** 物理钟令牌桶（按条计）。 */
	refillTokens() {
		const now = Date.now();
		this.tokens = Math.min(REBUILD_RATE_PER_MIN, this.tokens + ((now - this.lastTokenAt) / 60_000) * REBUILD_RATE_PER_MIN);
		this.lastTokenAt = now;
		return Math.floor(this.tokens);
	}

	async tick() {
		if (this._busy) return;
		this._busy = true;
		try {
			const now = Date.now();
			const ready = this.realtimeQueue.filter((t) => t.notBefore <= now);
			if (ready.length > 0) {
				const batch = ready.slice(0, REALTIME_BATCH);
				const ids = new Set(batch);
				this.realtimeQueue = this.realtimeQueue.filter((t) => !ids.has(t));
				const ok = await this.embedBatch(batch);
				if (!ok) {
					for (const t of batch) {
						t.attempts += 1;
						if (t.attempts < REALTIME_MAX_ATTEMPTS) {
							t.notBefore = Date.now() + Math.min(60_000, 2_000 * 2 ** t.attempts);
							this.realtimeQueue.push(t);
						}
						// 超过重试次数：留给"重建索引"兜底，覆盖率面板会显示未向量化条数
					}
				}
			} else if (this.rebuildRunning && Date.now() >= this.rebuildBackoffUntil) {
				await this.rebuildStep();
			} else if (!this.rebuildRunning && Date.now() >= this.rebuildBackoffUntil) {
				await this.mediaBackfillStep();
			}
		} catch (error) {
			this.lastError = String(error instanceof Error ? error.message : error);
		} finally {
			this._busy = false;
		}
	}

	/**
	 * 批量 embedding 并写 vec。返回是否成功（失败调用方决定重试/不推进游标）。
	 * @returns {Promise<boolean>}
	 */
	async embedBatch(tasks) {
		if (tasks.length === 0) return true;
		const cfg = this.getEmbeddingConfig();
		const before = readVecMeta(this.db);
		if (['stale', 'error'].includes(before?.status) || cfg.enabled === false) return true;
		const r = await this.embedder.embedDetailed(tasks.map((t) => t.content), {
			timeoutMs: cfg.writeTimeoutMs ?? 10_000
		});
		let meta = readVecMeta(this.db);
		// A response from the old model must never bootstrap a new generation, not even one with the same dimension.
		const current = this.getEmbeddingConfig();
		if (current.enabled === false || ['stale', 'error'].includes(meta?.status) || cfg.baseURL !== current.baseURL || cfg.model !== current.model ||
			!tasks.some(t => t.generationId === (meta?.generation_id ?? 1))) return true;
		if (!r.ok) {
			this.lastError = `embedding 失败（${r.error}），已排队重试；对话侧照常 BM25`;
			return false;
		}
		const dim = r.vectors[0].length;
		if (meta === null || meta.dim === 0) {
			// 自举：首个成功响应确定模型与维度
			meta = writeVecMeta(this.db, {
				model_id: cfg.model,
				dim,
				status: ['building', 'paused'].includes(meta?.status) ? meta.status : 'ready'
			}, this.clock.now());
			meta = readVecMeta(this.db);
		}
		if (cfg.model !== meta.model_id || dim !== meta.dim) {
			// 配置模型/维度与索引不一致：拒绝写入，标 stale 等用户重建（防同维度混模型）
			writeVecMeta(this.db, { status: 'stale' }, this.clock.now());
			this.lastError = `模型/维度与索引不一致（索引 ${meta.model_id}/${meta.dim}，当前 ${cfg.model}/${dim}），请重建索引`;
			return true; // 不是网络失败，不重试
		}
		const insertMem = this.db.prepare(`
			INSERT OR REPLACE INTO vec (memory_id, model_id, dim, generation_id, blob)
			VALUES (?, ?, ?, ?, ?)
		`);
		const insertMedia = this.db.prepare(`
			INSERT OR REPLACE INTO media_vec (target_type, target_id, model_id, dim, generation_id, blob)
			VALUES (?, ?, ?, ?, ?, ?)
		`);
		this.db.exec('BEGIN');
		try {
			for (let i = 0; i < tasks.length; i++) {
				const t = tasks[i];
				if (t.generationId !== meta.generation_id) continue; // 世代锁
				const kind = t.targetType ?? 'memory';
				if (kind === 'memory') {
					const alive = this.db.prepare("SELECT 1 FROM memory WHERE id = ? AND status = 'active' AND valid_to IS NULL AND content = ?")
						.get(t.memoryId, t.content);
					if (alive === undefined) continue; // 飞行期间被 forget
					insertMem.run(t.memoryId, meta.model_id, meta.dim, meta.generation_id, normalizeToBlob(r.vectors[i]));
				} else if (kind === 'work') {
					const alive = this.db.prepare("SELECT 1 FROM media_work WHERE id = ? AND row_status = 'active'").get(t.memoryId);
					if (alive === undefined) continue;
					insertMedia.run('work', t.memoryId, meta.model_id, meta.dim, meta.generation_id, normalizeToBlob(r.vectors[i]));
				} else if (kind === 'chunk') {
					const alive = this.db.prepare(`
						SELECT 1 FROM media_chunk c JOIN media_work w ON w.id = c.work_id
						WHERE c.id = ? AND c.row_status = 'active' AND w.row_status = 'active'
					`).get(t.memoryId);
					if (alive === undefined) continue;
					insertMedia.run('chunk', t.memoryId, meta.model_id, meta.dim, meta.generation_id, normalizeToBlob(r.vectors[i]));
				}
			}
			this.db.exec('COMMIT');
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
		this.lastError = null;
		return true;
	}

	/** 取出缺失向量的作品/细节块（按 budget 限额，供重建和同世代低优补齐共用）。 */
	findMediaVectorGaps(meta, budget) {
		const tasks = [];
		const works = this.db.prepare(`
			SELECT w.id, w.kind, w.title, w.aliases, w.creator, w.impression, w.summary
			FROM media_work w
			WHERE w.row_status = 'active' AND NOT EXISTS (
				SELECT 1 FROM media_vec v WHERE v.target_type = 'work' AND v.target_id = w.id
				  AND v.generation_id = ? AND v.model_id = ? AND v.dim = ? AND length(v.blob) = v.dim * 4
			)
			ORDER BY w.id LIMIT ?
		`).all(meta.generation_id, meta.model_id, meta.dim, budget);
		for (const w of works) tasks.push({ targetType: 'work', memoryId: w.id, content: formatMediaWorkEmbed(w), generationId: meta.generation_id });
		if (tasks.length < budget) {
			const chunks = this.db.prepare(`
				SELECT c.id, c.arc, c.topic, c.triggers, c.content, w.title AS work_title
				FROM media_chunk c JOIN media_work w ON w.id = c.work_id
				WHERE c.row_status = 'active' AND w.row_status = 'active' AND NOT EXISTS (
					SELECT 1 FROM media_vec v WHERE v.target_type = 'chunk' AND v.target_id = c.id
					  AND v.generation_id = ? AND v.model_id = ? AND v.dim = ? AND length(v.blob) = v.dim * 4
				)
				ORDER BY c.id LIMIT ?
			`).all(meta.generation_id, meta.model_id, meta.dim, budget - tasks.length);
			for (const c of chunks) tasks.push({ targetType: 'chunk', memoryId: c.id, content: formatMediaChunkEmbed(c), generationId: meta.generation_id });
		}
		return tasks;
	}

	/** 索引已 ready 时，按限速令牌低优补齐迁移或批量导入产生的 media_vec 缺口（不触发主记忆全量重建）。 */
	async mediaBackfillStep() {
		const cfg = this.getEmbeddingConfig();
		const meta = readVecMeta(this.db);
		if (!vectorIndexUsable(meta, cfg) || meta.status !== 'ready') return;
		const budget = Math.min(REBUILD_MAX_BATCH, this.refillTokens());
		if (budget < 1) return;
		const tasks = this.findMediaVectorGaps(meta, budget);
		if (tasks.length === 0) return;
		this.tokens -= tasks.length;
		const ok = await this.embedBatch(tasks);
		if (!ok) {
			this.tokens += tasks.length;
			this.rebuildBackoffUntil = Date.now() + 15_000;
		}
	}

	/** 重建推进一小步：按令牌数取批，成功才推进游标并持久化。 */
	async rebuildStep() {
		const meta = readVecMeta(this.db);
		if (this.getEmbeddingConfig().enabled === false) {
			this.pauseRebuild();
			return;
		}
		if (meta === null || meta.status !== 'building') {
			this.rebuildRunning = false;
			return;
		}
		const budget = Math.min(REBUILD_MAX_BATCH, this.refillTokens());
		if (budget < 1) return;
		// A fresh generation starts empty. On resume, retain valid vectors and include any gaps
		// behind the old cursor (restored memories, failed realtime writes or an interrupted batch).
		const rows = this.db.prepare(`
			SELECT m.id, m.content FROM memory m
			WHERE m.status = 'active' AND m.valid_to IS NULL AND NOT EXISTS (
				SELECT 1 FROM vec v WHERE v.memory_id = m.id AND v.generation_id = ? AND v.model_id = ? AND v.dim = ? AND length(v.blob) = v.dim * 4)
			ORDER BY m.id LIMIT ?
		`).all(meta.generation_id, meta.model_id, meta.dim, budget);
		const mediaTasks = rows.length === 0 ? this.findMediaVectorGaps(meta, budget) : [];
		if (rows.length === 0 && mediaTasks.length === 0) {
			this.rebuildRunning = false;
			this.rebuildCursor = 0;
			this.lastError = null;
			writeVecMeta(this.db, { status: 'ready', built_at: this.clock.now() }, this.clock.now());
			setKv(this.db, 'vec.rebuildCursor', 0);
			return;
		}
		const batch = rows.length > 0
			? rows.map((r) => ({ targetType: 'memory', memoryId: r.id, content: r.content, generationId: meta.generation_id }))
			: mediaTasks;
		this.tokens -= batch.length;
		const ok = await this.embedBatch(batch);
		const after = readVecMeta(this.db);
		if (after?.generation_id !== meta.generation_id) return;
		if (after.status !== 'building') { this.rebuildRunning = false; return; }
		if (!ok) {
			this.tokens += batch.length; // 失败不计入限速
			this.rebuildBackoffUntil = Date.now() + 15_000; // 不推进游标，15s 后重试同一批
			return;
		}
		if (rows.length > 0) {
			this.rebuildCursor = rows[rows.length - 1].id;
			setKv(this.db, 'vec.rebuildCursor', this.rebuildCursor);
		}
	}

	/** 启动重建：世代 +1、清空旧 vec、dim 置 0 由首个成功响应自举（换模型时维度可能变化）。 */
	startRebuild({ modelId }) {
		this.rebuildGen = bumpGeneration(this.db, { modelId, dim: 0, nowMs: this.clock.now() });
		this.rebuildCursor = 0;
		setKv(this.db, 'vec.rebuildCursor', 0);
		this.rebuildBackoffUntil = 0;
		this.lastError = null;
		this.rebuildRunning = true;
		// 实时队列中旧世代任务作废
		this.realtimeQueue = this.realtimeQueue.map((t) => ({ ...t, generationId: this.rebuildGen }));
		return { generationId: this.rebuildGen };
	}

	pauseRebuild() {
		if (readVecMeta(this.db)?.status !== 'building') return;
		this.rebuildRunning = false;
		writeVecMeta(this.db, { status: 'paused' }, this.clock.now());
	}

	resumeRebuild() {
		const meta = readVecMeta(this.db);
		const cfg = this.getEmbeddingConfig();
		if (meta && !['stale', 'error'].includes(meta.status) && cfg.enabled !== false && meta.model_id === cfg.model) {
			this.rebuildGen = meta.generation_id;
			this.rebuildBackoffUntil = 0;
			writeVecMeta(this.db, { status: 'building' }, this.clock.now());
			this.rebuildRunning = true;
			return true;
		}
		return false;
	}

	/** 覆盖率快照（路由 /retrieval/state 用）。 */
	coverageSnapshot() {
		const meta = readVecMeta(this.db);
		const gen = meta?.generation_id ?? 1;
		const total = this.db.prepare(
			"SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND valid_to IS NULL"
		).get().n;
		const unvectorizedNew = this.db.prepare(`
			SELECT COUNT(*) AS n FROM memory m
			WHERE m.status = 'active' AND m.valid_to IS NULL
			  AND NOT EXISTS (SELECT 1 FROM vec v WHERE v.memory_id = m.id AND v.generation_id = ? AND v.model_id = ? AND v.dim = ? AND length(v.blob) = v.dim * 4)
		`).get(gen, meta?.model_id ?? '', meta?.dim ?? 0).n;
		const mediaWorks = this.db.prepare("SELECT COUNT(*) AS n FROM media_work WHERE row_status = 'active'").get().n;
		const mediaChunks = this.db.prepare(`
			SELECT COUNT(*) AS n FROM media_chunk c JOIN media_work w ON w.id = c.work_id
			WHERE c.row_status = 'active' AND w.row_status = 'active'
		`).get().n;
		const mediaUnvecWorks = this.db.prepare(`
			SELECT COUNT(*) AS n FROM media_work w
			WHERE w.row_status = 'active' AND NOT EXISTS (
				SELECT 1 FROM media_vec v WHERE v.target_type = 'work' AND v.target_id = w.id
				  AND v.generation_id = ? AND v.model_id = ? AND v.dim = ? AND length(v.blob) = v.dim * 4
			)
		`).get(gen, meta?.model_id ?? '', meta?.dim ?? 0).n;
		const mediaUnvecChunks = this.db.prepare(`
			SELECT COUNT(*) AS n FROM media_chunk c JOIN media_work w ON w.id = c.work_id
			WHERE c.row_status = 'active' AND w.row_status = 'active' AND NOT EXISTS (
				SELECT 1 FROM media_vec v WHERE v.target_type = 'chunk' AND v.target_id = c.id
				  AND v.generation_id = ? AND v.model_id = ? AND v.dim = ? AND length(v.blob) = v.dim * 4
			)
		`).get(gen, meta?.model_id ?? '', meta?.dim ?? 0).n;
		const mediaTotal = mediaWorks + mediaChunks;
		const mediaUnvec = mediaUnvecWorks + mediaUnvecChunks;
		return {
			vectorizedCount: total - unvectorizedNew,
			totalActiveCount: total,
			unvectorizedNewCount: unvectorizedNew,
			media: {
				works: mediaWorks, chunks: mediaChunks, total: mediaTotal,
				vectorized: mediaTotal - mediaUnvec, unvectorized: mediaUnvec
			},
			rateLimitPerMin: REBUILD_RATE_PER_MIN,
			lastCursorMemoryId: this.rebuildCursor,
			rebuildRunning: this.rebuildRunning,
			waitingToRetry: this.rebuildRunning && Date.now() < this.rebuildBackoffUntil,
			isWorkerRunning: this.rebuildRunning || this.realtimeQueue.length > 0 || mediaUnvec > 0,
			realtimeQueueLength: this.realtimeQueue.length
		};
	}
}

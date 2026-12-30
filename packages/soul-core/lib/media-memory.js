/**
 * media-memory.js —— 独立「作品与见闻记忆库」（游戏 / 影视 / 文学 + 昭玥自主刷 B 站 / 抖音）。
 *
 * 与主记忆 memory 表彻底解耦：
 *  - 不进入周记压缩与主记忆 550 字/limit=1 池；
 *  - owner 作品零时间衰减、自带进度防剧透；self 浏览记录温和衰减（点赞/收藏加长半衰期）；
 *  - 明确区分「存储原文 / embedding 紧凑文本（≤2046B 保 GPU 快路径）/ rerank 紧凑文本 / 展示文本」；
 *  - 展示与工具输出使用 W<id> / C<id> 标识，绝不与主记忆 #id 混淆。
 */
import { bm25Search, queryForBm25, tokenizeForBm25, CHAR_WEIGHT } from './segment.js';
import { blobToF32 } from './retrieval.js';
import { CHARACTER_ID } from './storage/instance.js';
import { getKv, setKv } from './storage/kv.js';
import { relTime } from './soul-memory.js';

const DAY = 86_400_000;
const RRF_K = 60;
const PENDING_VEC_COMPENSATION = 0.85;
const SELF_HALF_LIFE_DAYS = 21;

export const MEDIA_KINDS = Object.freeze(['game', 'movie', 'tv', 'anime', 'book', 'bili', 'douyin', 'other']);
export const MEDIA_STATUSES = Object.freeze(['unknown', 'in_progress', 'completed', 'dropped', 'wishlist', 'watched']);

export const MEDIA_KIND_LABEL = Object.freeze({
	game: '游戏', movie: '电影', tv: '剧集', anime: '番剧', book: '书籍', bili: 'B站', douyin: '抖音', other: '作品'
});
export const MEDIA_STATUS_LABEL = Object.freeze({
	unknown: '了解/未标进度', in_progress: '在玩/在看', completed: '已通关/看完', dropped: '暂搁/弃坑', wishlist: '想玩/想看', watched: '刷到过'
});

const KIND_ALIASES = new Map([
	['游戏', 'game'], ['gal', 'game'], ['rpg', 'game'], ['网游', 'game'], ['手游', 'game'], ['单机', 'game'],
	['电影', 'movie'], ['影片', 'movie'], ['影视', 'movie'],
	['剧', 'tv'], ['剧集', 'tv'], ['电视剧', 'tv'], ['美剧', 'tv'], ['日剧', 'tv'], ['韩剧', 'tv'], ['纪录片', 'tv'],
	['番', 'anime'], ['番剧', 'anime'], ['动漫', 'anime'], ['动画', 'anime'], ['漫画', 'book'],
	['书', 'book'], ['书籍', 'book'], ['小说', 'book'], ['网文', 'book'], ['文学', 'book'], ['轻小说', 'book'],
	['b站', 'bili'], ['bilibili', 'bili'], ['哔哩哔哩', 'bili'],
	['抖音', 'douyin']
]);
const STATUS_ALIASES = new Map([
	['通关', 'completed'], ['已通关', 'completed'], ['打通', 'completed'], ['打完了', 'completed'], ['看完', 'completed'], ['已看完', 'completed'], ['读完', 'completed'],
	['在玩', 'in_progress'], ['玩到', 'in_progress'], ['在看', 'in_progress'], ['看到', 'in_progress'], ['在追', 'in_progress'], ['进行中', 'in_progress'],
	['弃坑', 'dropped'], ['退坑', 'dropped'], ['搁置', 'dropped'], ['暂搁', 'dropped'],
	['想玩', 'wishlist'], ['想看', 'wishlist'], ['计划', 'wishlist'], ['待看', 'wishlist'],
	['看过', 'watched'], ['刷到', 'watched']
]);

const oneLine = (s, max = 400) => String(s ?? '').replace(/\s+/gu, ' ').trim().slice(0, max);
export const normalizeWorkTitle = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[\s《》〈〉「」『』【】\[\]()（）:：·\-—_,.，。!！?？~～'‘’"“”]+/gu, '');

export function normalizeMediaKind(raw, fallback = 'other') {
	const s = String(raw ?? '').trim().toLowerCase();
	if (MEDIA_KINDS.includes(s)) return s;
	return KIND_ALIASES.get(s) ?? fallback;
}

export function normalizeMediaStatus(raw, fallback = 'unknown') {
	const s = String(raw ?? '').trim().toLowerCase();
	if (MEDIA_STATUSES.includes(s)) return s;
	return STATUS_ALIASES.get(s) ?? fallback;
}

/** 截断字符串使其 UTF-8 字节数不超过 maxBytes（保证 BGE GPU 快路径 ≤2046B）。 */
export function clampUtf8Bytes(text, maxBytes = 1600) {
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

/** 作品 L1 词面索引（标题与别名双倍加权）。 */
export function workKeywords(w) {
	const head = [w.title, w.aliases, w.creator].filter(Boolean).join(' ');
	const body = [w.impression, w.summary].filter(Boolean).join(' ');
	return tokenizeForBm25(`${head}\n${head}\n${body}`);
}

/** 作品 L2 细节块词面索引。 */
export function chunkKeywords(work, c) {
	const head = [work?.title, work?.aliases, c.arc, c.topic, c.triggers].filter(Boolean).join(' ');
	return tokenizeForBm25(`${head}\n${head}\n${c.content ?? ''}`);
}

/** 用于 embedding 的紧凑文本（严格 ≤1600 UTF-8 字节）。 */
export function workEmbedText(w) {
	const kindLabel = MEDIA_KIND_LABEL[w.kind] ?? '作品';
	const parts = [
		`${kindLabel}《${oneLine(w.title, 80)}》`,
		w.aliases ? `别名/相关：${oneLine(w.aliases, 120)}` : '',
		w.creator ? `作者/UP：${oneLine(w.creator, 40)}` : '',
		w.impression ? `感想：${oneLine(w.impression, 160)}` : '',
		w.summary ? `简介：${oneLine(w.summary, 220)}` : ''
	].filter(Boolean);
	return clampUtf8Bytes(parts.join('；'), 1600);
}

export function chunkEmbedText(work, c) {
	const parts = [
		work?.title ? `《${oneLine(work.title, 60)}》` : '',
		c.arc ? `篇章/版本：${oneLine(c.arc, 40)}` : '',
		c.topic ? `主题：${oneLine(c.topic, 60)}` : '',
		c.triggers ? `关键：${oneLine(c.triggers, 80)}` : '',
		oneLine(c.content, 360)
	].filter(Boolean);
	return clampUtf8Bytes(parts.join('｜'), 1600);
}

/** 用于 rerank 的超紧凑文本（≤240 字，保本机 GPU 重排低延迟）。 */
export function workRerankText(w) {
	const kindLabel = MEDIA_KIND_LABEL[w.kind] ?? '作品';
	return [
		`${kindLabel}《${oneLine(w.title, 50)}》`,
		w.aliases ? `(${oneLine(w.aliases, 50)})` : '',
		w.impression ? oneLine(w.impression, 80) : '',
		w.summary ? oneLine(w.summary, 100) : ''
	].filter(Boolean).join(' ').slice(0, 240);
}

export function chunkRerankText(work, c) {
	return [
		work?.title ? `《${oneLine(work.title, 40)}》` : '',
		c.arc ? `[${oneLine(c.arc, 24)}]` : '',
		c.topic ? oneLine(c.topic, 36) : '',
		c.triggers ? `(${oneLine(c.triggers, 40)})` : '',
		oneLine(c.content, 160)
	].filter(Boolean).join(' ').slice(0, 240);
}

export function isAntiSpoilerWork(work) {
	if (!work || work.scope !== 'owner') return false;
	return work.status === 'in_progress' || work.status === 'unknown' || work.status === 'wishlist';
}

export function chunkAllowedForWork(work, chunk) {
	if (!work || !chunk || chunk.row_status !== 'active') return false;
	if (work.scope === 'owner' && isAntiSpoilerWork(work) && Number(chunk.spoiler_safe) !== 1) return false;
	return true;
}

/** 渲染给模型动态上下文的一条作品/见闻。 */
export function formatMediaPromptLine(item, now, { compact = false } = {}) {
	const w = item.work ?? item;
	const c = item.chunk ?? null;
	const kindLabel = MEDIA_KIND_LABEL[w.kind] ?? '作品';
	if (w.scope === 'self') {
		const when = relTime(w.created_at, now);
		const tag = `你自己刷到的${kindLabel}${when ? ` · ${when}` : ''}`;
		const creator = w.creator ? `${w.creator}：` : '';
		const imp = oneLine(w.impression || w.summary, compact ? 90 : 140);
		return `- （${tag}）${creator}《${oneLine(w.title, 60)}》${imp ? `：${imp}` : ''}`;
	}
	const statusLabel = MEDIA_STATUS_LABEL[w.status] ?? '';
	const progressPart = w.progress ? `（${oneLine(w.progress, 32)}）` : '';
	const spoilerNote = isAntiSpoilerWork(w) ? ' · 勿剧透后续' : '';
	const header = `主人${statusLabel || '提过的'}${kindLabel}${progressPart}${spoilerNote}`;
	const parts = [`《${oneLine(w.title, 60)}》`];
	if (w.impression) parts.push(`感受：${oneLine(w.impression, compact ? 70 : 120)}`);
	if (c) {
		const tag = [c.arc ? oneLine(c.arc, 24) : '', c.topic ? oneLine(c.topic, 30) : ''].filter(Boolean).join('·');
		parts.push(`${tag ? `[${tag}] ` : ''}${oneLine(c.content, compact ? 110 : 240)}`);
	} else if (w.summary) {
		parts.push(`脉络：${oneLine(w.summary, compact ? 80 : 140)}`);
	}
	return `- （${header}）${parts.join('；')}`;
}

/** 渲染给 recall / work_memory 工具输出（用 W<id> / C<id>，避免与主记忆 #id 冲突）。 */
export function formatMediaToolLine(item, now) {
	const w = item.work ?? item;
	const c = item.chunk ?? null;
	const idTag = c ? `W${w.id}/C${c.id}` : `W${w.id}`;
	return `${idTag} ${formatMediaPromptLine(item, now).slice(2)}`;
}

// ───────────────────────── CRUD & 导入导出 ─────────────────────────

export function findWorkByNormalizedTitle(db, { ownerId = 'user:master', scope = 'owner', kind, title }) {
	const norm = normalizeWorkTitle(title);
	if (!norm) return null;
	const rows = db.prepare(`
		SELECT * FROM media_work
		WHERE character_id = '${CHARACTER_ID}' AND owner_id = ? AND scope = ? AND kind = ? AND row_status = 'active'
	`).all(ownerId, scope, kind);
	return rows.find((r) => normalizeWorkTitle(r.title) === norm) ?? null;
}

/**
 * 新增或更新一条作品/见闻主卡（L1）。
 * - 传 id 时按 id 更新；
 * - 传非空 sourceRef 时按 (character_id, source_ref) 幂等更新；
 * - mergeByTitle=true 时在同 owner/scope/kind 下按规范化标题合并更新。
 */
export function upsertMediaWork(db, worker, input, now, { enqueue = true, mergeByTitle = false, forceImpression = false } = {}) {
	const title = oneLine(input?.title, 120);
	if (!title) throw new Error('作品标题不能为空');
	const scope = input?.scope === 'self' ? 'self' : 'owner';
	const ownerId = scope === 'self' ? 'self' : String(input?.ownerId ?? input?.owner_id ?? 'user:master');
	const kind = normalizeMediaKind(input?.kind, scope === 'self' ? 'bili' : 'other');
	const sourceRef = oneLine(input?.sourceRef ?? input?.source_ref ?? '', 120);
	const aliasesRaw = Array.isArray(input?.aliases) ? input.aliases.map((x) => oneLine(x, 40)).filter(Boolean).join(' / ') : oneLine(input?.aliases ?? '', 240);
	const creator = oneLine(input?.creator ?? '', 80);
	const progress = oneLine(input?.progress ?? '', 80);
	const summary = oneLine(input?.summary ?? '', 800);
	const impression = oneLine(input?.impression ?? input?.ownerTake ?? input?.owner_take ?? '', 600);
	const hasStatus = input?.status !== undefined && input?.status !== null && String(input.status).trim() !== '';
	const defaultStatus = scope === 'self' ? 'watched' : (progress ? 'in_progress' : 'unknown');
	const status = hasStatus ? normalizeMediaStatus(input.status, defaultStatus) : defaultStatus;
	const pinned = input?.pinned === true || Number(input?.pinned) === 1 ? 1 : 0;
	const lockImpression = input?.impressionLocked === true || input?.impression_locked === true || Number(input?.impression_locked) === 1;
	const createdAt = Number.isFinite(Number(input?.createdAt ?? input?.created_at)) ? Number(input.createdAt ?? input.created_at) : now;
	const legacyMemoryId = Number.isSafeInteger(Number(input?.legacyMemoryId ?? input?.legacy_memory_id)) ? Number(input.legacyMemoryId ?? input.legacy_memory_id) : null;
	const recallCount = Number.isFinite(Number(input?.recallCount ?? input?.recall_count)) ? Math.max(0, Math.floor(Number(input.recallCount ?? input.recall_count))) : 0;
	const lastRecalledAt = Number.isFinite(Number(input?.lastRecalledAt ?? input?.last_recalled_at)) ? Number(input.lastRecalledAt ?? input.last_recalled_at) : null;

	let existing = null;
	if (Number.isSafeInteger(Number(input?.id)) && Number(input.id) > 0) {
		existing = db.prepare(`SELECT * FROM media_work WHERE id = ? AND character_id = '${CHARACTER_ID}'`).get(Number(input.id)) ?? null;
	}
	if (!existing && sourceRef) {
		existing = db.prepare(`SELECT * FROM media_work WHERE character_id = '${CHARACTER_ID}' AND source_ref = ?`).get(sourceRef) ?? null;
	}
	if (!existing && mergeByTitle) {
		existing = findWorkByNormalizedTitle(db, { ownerId, scope, kind, title });
	}

	if (existing) {
		const nextAliases = input?.aliases !== undefined ? aliasesRaw : existing.aliases;
		const nextCreator = input?.creator !== undefined ? creator : existing.creator;
		const nextStatus = hasStatus ? status : existing.status;
		const nextProgress = input?.progress !== undefined ? progress : existing.progress;
		const nextSummary = input?.summary !== undefined ? summary : existing.summary;
		const keepLocked = Number(existing.impression_locked) === 1 && !forceImpression;
		let nextImpression = existing.impression;
		if (input?.impression !== undefined || input?.ownerTake !== undefined || input?.owner_take !== undefined) {
			if (!keepLocked) {
				nextImpression = input?.appendImpression && existing.impression && impression && !existing.impression.includes(impression)
					? `${existing.impression}；${impression}`.slice(0, 600)
					: impression;
			}
		}
		const nextPinned = input?.pinned !== undefined ? pinned : existing.pinned;
		const nextLocked = input?.impressionLocked !== undefined || input?.impression_locked !== undefined
			? (lockImpression ? 1 : 0) : existing.impression_locked;
		const nextRowStatus = input?.rowStatus === 'archived' ? 'archived' : 'active';
		const next = {
			...existing, title, kind, aliases: nextAliases, creator: nextCreator, status: nextStatus,
			progress: nextProgress, impression: nextImpression, summary: nextSummary,
			pinned: nextPinned, impression_locked: nextLocked, row_status: nextRowStatus
		};
		const kw = workKeywords(next);
		db.prepare(`
			UPDATE media_work SET
				title = ?, kind = ?, aliases = ?, creator = ?, status = ?, progress = ?,
				impression = ?, summary = ?, keywords = ?, pinned = ?, impression_locked = ?,
				updated_at = ?, row_status = ?
			WHERE id = ?
		`).run(next.title, next.kind, next.aliases, next.creator, next.status, next.progress,
			next.impression, next.summary, kw, next.pinned, next.impression_locked, now, next.row_status, existing.id);
		const updated = db.prepare('SELECT * FROM media_work WHERE id = ?').get(existing.id);
		if (enqueue && updated.row_status === 'active') worker?.enqueueMediaRealtime?.('work', updated.id, workEmbedText(updated));
		return { id: updated.id, created: false, work: updated };
	}

	const draft = { title, aliases: aliasesRaw, creator, impression, summary, kind };
	const kw = workKeywords(draft);
	const r = db.prepare(`
		INSERT INTO media_work (
			character_id, owner_id, scope, kind, title, aliases, creator, status, progress,
			impression, summary, keywords, source_ref, pinned, impression_locked,
			legacy_memory_id, recall_count, last_recalled_at, created_at, updated_at, row_status
		) VALUES ('${CHARACTER_ID}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
	`).run(ownerId, scope, kind, title, aliasesRaw, creator, status, progress,
		impression, summary, kw, sourceRef, pinned, lockImpression ? 1 : 0,
		legacyMemoryId, recallCount, lastRecalledAt, createdAt, now);
	const id = Number(r.lastInsertRowid);
	const inserted = db.prepare('SELECT * FROM media_work WHERE id = ?').get(id);
	if (enqueue) worker?.enqueueMediaRealtime?.('work', id, workEmbedText(inserted));
	return { id, created: true, work: inserted };
}

export function upsertMediaChunk(db, worker, workId, input, now, { enqueue = true } = {}) {
	const work = db.prepare(`SELECT * FROM media_work WHERE id = ? AND character_id = '${CHARACTER_ID}'`).get(Number(workId));
	if (!work) throw new Error(`未找到作品 W${workId}`);
	const arc = oneLine(input?.arc ?? '', 60);
	const topic = oneLine(input?.topic ?? '', 80);
	const triggers = Array.isArray(input?.triggers)
		? input.triggers.map((x) => oneLine(x, 40)).filter(Boolean).join(' / ')
		: oneLine(input?.triggers ?? '', 180);
	const content = oneLine(input?.content ?? '', 1200);
	if (!content) throw new Error('细节内容不能为空');
	const spoilerSafe = input?.spoilerSafe === true || input?.spoiler_safe === true || Number(input?.spoiler_safe) === 1 ? 1 : 0;

	let existing = null;
	if (Number.isSafeInteger(Number(input?.id)) && Number(input.id) > 0) {
		existing = db.prepare('SELECT * FROM media_chunk WHERE id = ? AND work_id = ?').get(Number(input.id), work.id) ?? null;
	}
	if (!existing && topic) {
		existing = db.prepare("SELECT * FROM media_chunk WHERE work_id = ? AND arc = ? AND topic = ? AND row_status = 'active'").get(work.id, arc, topic) ?? null;
	}
	const kw = chunkKeywords(work, { arc, topic, triggers, content });
	if (existing) {
		db.prepare(`
			UPDATE media_chunk SET arc = ?, topic = ?, triggers = ?, content = ?, keywords = ?, spoiler_safe = ?, updated_at = ?, row_status = 'active'
			WHERE id = ?
		`).run(arc, topic, triggers, content, kw, spoilerSafe, now, existing.id);
		const updated = db.prepare('SELECT * FROM media_chunk WHERE id = ?').get(existing.id);
		if (enqueue && work.row_status === 'active') worker?.enqueueMediaRealtime?.('chunk', updated.id, chunkEmbedText(work, updated));
		return { id: updated.id, created: false, chunk: updated };
	}
	const r = db.prepare(`
		INSERT INTO media_chunk (work_id, arc, topic, triggers, content, keywords, spoiler_safe, created_at, updated_at, row_status)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
	`).run(work.id, arc, topic, triggers, content, kw, spoilerSafe, now, now);
	const id = Number(r.lastInsertRowid);
	const inserted = db.prepare('SELECT * FROM media_chunk WHERE id = ?').get(id);
	if (enqueue && work.row_status === 'active') worker?.enqueueMediaRealtime?.('chunk', id, chunkEmbedText(work, inserted));
	return { id, created: true, chunk: inserted };
}

export function archiveMediaWork(db, id, now) {
	const r = db.prepare("UPDATE media_work SET row_status = 'archived', updated_at = ? WHERE id = ? AND row_status = 'active'").run(now, Number(id));
	return r.changes > 0;
}

export function deleteMediaWork(db, id) {
	const r = db.prepare(`DELETE FROM media_work WHERE id = ? AND character_id = '${CHARACTER_ID}'`).run(Number(id));
	return r.changes > 0;
}

export function deleteMediaChunk(db, id) {
	const r = db.prepare('DELETE FROM media_chunk WHERE id = ?').run(Number(id));
	return r.changes > 0;
}

export function getMediaWork(db, id, { includeChunks = true, includeSpoilers = true } = {}) {
	const work = db.prepare(`SELECT * FROM media_work WHERE id = ? AND character_id = '${CHARACTER_ID}'`).get(Number(id)) ?? null;
	if (!work) return null;
	if (!includeChunks) return work;
	const chunks = db.prepare("SELECT * FROM media_chunk WHERE work_id = ? AND row_status = 'active' ORDER BY id").all(work.id)
		.filter((c) => includeSpoilers || chunkAllowedForWork(work, c));
	return { ...work, chunks };
}

export function listMediaWorks(db, { scope = 'all', kind = 'all', status = 'all', q = '', includeArchived = false, limit = 80, offset = 0 } = {}) {
	const where = [`w.character_id = '${CHARACTER_ID}'`];
	const params = [];
	if (!includeArchived) where.push("w.row_status = 'active'");
	if (scope === 'owner' || scope === 'self') { where.push('w.scope = ?'); params.push(scope); }
	if (kind && kind !== 'all' && MEDIA_KINDS.includes(kind)) { where.push('w.kind = ?'); params.push(kind); }
	if (status && status !== 'all' && MEDIA_STATUSES.includes(status)) { where.push('w.status = ?'); params.push(status); }
	const cleanQ = String(q ?? '').trim().slice(0, 80);
	if (cleanQ) {
		where.push('(instr(lower(w.title), lower(?)) > 0 OR instr(lower(w.aliases), lower(?)) > 0 OR instr(lower(w.creator), lower(?)) > 0 OR instr(lower(w.impression), lower(?)) > 0 OR instr(lower(w.summary), lower(?)) > 0)');
		params.push(cleanQ, cleanQ, cleanQ, cleanQ, cleanQ);
	}
	const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 80)));
	const off = Math.max(0, Math.floor(Number(offset) || 0));
	const total = db.prepare(`SELECT COUNT(*) AS n FROM media_work w WHERE ${where.join(' AND ')}`).get(...params).n;
	const rows = db.prepare(`
		SELECT w.*, (SELECT COUNT(*) FROM media_chunk c WHERE c.work_id = w.id AND c.row_status = 'active') AS chunk_count
		FROM media_work w
		WHERE ${where.join(' AND ')}
		ORDER BY w.pinned DESC, w.updated_at DESC, w.id DESC
		LIMIT ? OFFSET ?
	`).all(...params, lim, off);
	const counts = db.prepare(`
		SELECT scope, kind, COUNT(*) AS n FROM media_work
		WHERE character_id = '${CHARACTER_ID}' AND row_status = 'active'
		GROUP BY scope, kind
	`).all();
	return { total, items: rows, counts };
}

export function exportMediaWorks(db, { scope = 'all' } = {}) {
	const where = [`character_id = '${CHARACTER_ID}'`, "row_status = 'active'"];
	const params = [];
	if (scope === 'owner' || scope === 'self') { where.push('scope = ?'); params.push(scope); }
	const works = db.prepare(`SELECT * FROM media_work WHERE ${where.join(' AND ')} ORDER BY id`).all(...params);
	const chunksByWork = new Map();
	for (const c of db.prepare("SELECT * FROM media_chunk WHERE row_status = 'active' ORDER BY id").all()) {
		if (!chunksByWork.has(c.work_id)) chunksByWork.set(c.work_id, []);
		chunksByWork.get(c.work_id).push({
			arc: c.arc || '', topic: c.topic, triggers: c.triggers, content: c.content, spoilerSafe: c.spoiler_safe === 1
		});
	}
	return {
		version: 1,
		exportedAt: Date.now(),
		items: works.map((w) => ({
			scope: w.scope, ownerId: w.owner_id, kind: w.kind, title: w.title, aliases: w.aliases,
			creator: w.creator, status: w.status, progress: w.progress, impression: w.impression,
			summary: w.summary, sourceRef: w.source_ref, pinned: w.pinned === 1,
			impressionLocked: w.impression_locked === 1, createdAt: w.created_at,
			chunks: chunksByWork.get(w.id) ?? []
		}))
	};
}

/**
 * 批量导入作品/见闻（支持标准 JSON 对象/数组，以及「作品名 | 类型 | 状态/进度 | 感想」轻清单）。
 * 大批量导入默认不塞实时队列，交由 VectorWorker 同世代低优缺口补齐。
 */
export function parseWorksImportInput(raw) {
	if (Array.isArray(raw)) return raw;
	if (raw && typeof raw === 'object') {
		if (Array.isArray(raw.items)) return raw.items;
		if (raw.title) return [raw];
		throw new Error('JSON 须为数组或含 items 数组的对象');
	}
	const text = String(raw ?? '').replace(/^\uFEFF/, '').trim();
	if (!text) return [];
	if (text.startsWith('[') || text.startsWith('{')) return parseWorksImportInput(JSON.parse(text));
	// 轻清单：每行 "作品名 | 类型 | 状态或进度 | 感想 | 别名"（支持全角｜或竖线）
	const items = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim().replace(/^[-*•\d.、\s]+/, '').trim();
		if (!line || line.startsWith('#')) continue;
		const cols = line.split(/\s*[|｜]\s*/).map((x) => x.trim());
		const title = cols[0];
		if (!title) continue;
		const kind = normalizeMediaKind(cols[1], 'other');
		const statusOrProgress = cols[2] ?? '';
		const mappedStatus = STATUS_ALIASES.get(statusOrProgress.toLowerCase()) ?? (MEDIA_STATUSES.includes(statusOrProgress.toLowerCase()) ? statusOrProgress.toLowerCase() : null);
		const status = mappedStatus ?? (statusOrProgress ? 'in_progress' : 'unknown');
		const progress = mappedStatus ? '' : statusOrProgress;
		items.push({
			scope: 'owner', kind, title, status, progress,
			impression: cols[3] ?? '', aliases: cols[4] ?? '', summary: cols[5] ?? '',
			impressionLocked: Boolean(cols[3])
		});
	}
	return items;
}

export function importMediaWorks({ db, clock, worker, raw, dryRun = false }) {
	const items = parseWorksImportInput(raw);
	const now = clock?.now?.() ?? Date.now();
	const report = { total: items.length, created: 0, updated: 0, chunks: 0, skipped: 0, errors: [], dryRun };
	const enqueueImmediate = !dryRun && items.length <= 16;
	db.exec('BEGIN IMMEDIATE');
	try {
		items.forEach((it, idx) => {
			try {
				if (!it || typeof it !== 'object' || !String(it.title ?? '').trim()) { report.skipped++; return; }
				const r = upsertMediaWork(db, enqueueImmediate ? worker : null, {
					...it,
					impressionLocked: it.impressionLocked ?? it.impression_locked ?? Boolean(it.impression || it.ownerTake || it.owner_take)
				}, now, { enqueue: enqueueImmediate, mergeByTitle: !it.sourceRef && !it.source_ref, forceImpression: true });
				if (r.created) report.created++;
				else report.updated++;
				const chunks = Array.isArray(it.chunks) ? it.chunks : [];
				for (const c of chunks) {
					if (!c || !String(c.content ?? '').trim()) continue;
					upsertMediaChunk(db, enqueueImmediate ? worker : null, r.id, c, now, { enqueue: enqueueImmediate });
					report.chunks++;
				}
			} catch (err) {
				report.skipped++;
				report.errors.push(`#${idx + 1}: ${err instanceof Error ? err.message : String(err)}`);
			}
		});
		if (dryRun) db.exec('ROLLBACK');
		else db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	return report;
}

// ───────────────────────── 公共自主浏览读取（social.js & DiaryWriter） ─────────────────────────

/**
 * 读取昭玥自己刷到的 B 站 / 抖音见闻（严格仅 scope='self'，绝不碰 owner 作品卡）。
 * 供 social.js 自动发动态与 behavior.js 睡前日记复用。
 */
export function recentSelfBrowsed(db, { limit = 6, sinceMs = null, untilMs = null, preferLiked = false } = {}) {
	const where = [`character_id = '${CHARACTER_ID}'`, "scope = 'self'", "owner_id = 'self'", "row_status = 'active'", "kind IN ('bili', 'douyin')"];
	const params = [];
	if (Number.isFinite(sinceMs)) { where.push('created_at >= ?'); params.push(sinceMs); }
	if (Number.isFinite(untilMs)) { where.push('created_at < ?'); params.push(untilMs); }
	const order = preferLiked ? 'pinned DESC, created_at DESC, id DESC' : 'created_at DESC, id DESC';
	const rows = db.prepare(`
		SELECT id, kind, title, creator, impression, summary, pinned, created_at
		FROM media_work
		WHERE ${where.join(' AND ')}
		ORDER BY ${order}
		LIMIT ?
	`).all(...params, Math.max(1, Math.min(20, Number(limit) || 6)));
	return rows.map((r) => {
		const plat = r.kind === 'douyin' ? '抖音' : 'B站';
		const who = r.creator ? `${r.creator}的` : '';
		const body = oneLine(r.impression || r.summary, 160);
		return {
			...r,
			text: `我在${plat}刷到${who}视频《${oneLine(r.title, 60)}》${body ? `：${body}` : ''}`
		};
	});
}

// ───────────────────────── 存量 B 站记忆一次性安全迁移 ─────────────────────────

const MIGRATION_KEY = 'media.migration.bili.v1';

/**
 * 将 memory 表里存量 B 站自刷 event 与 weekly 安全迁入 media_work：
 *  1. 严格按 bili_seen 关联 + channel='bili' 核账；
 *  2. 仅归档全部来源均在迁移集合内的周记（绝不误伤混合来源周记）；
 *  3. 严格先归档 weekly 再归档 event（规避 weekly_source_changed / weekly_protect 触发器）；
 *  4. 清理旧 vec，保留 95 次累计召回统计，标记 invalid_kind='migrated'（幂等可重入）。
 */
export function migrateBiliMemories(db, now = Date.now(), { dryRun = false } = {}) {
	const seenRows = db.prepare(`
		SELECT bvid, title, owner_name, impression, liked, favorited, memory_id, seen_at, seen_real_at
		FROM bili_seen WHERE skipped = 0 ORDER BY seen_at ASC, bvid ASC
	`).all();
	const activeEvents = db.prepare(`
		SELECT id, channel_id, content, recall_count, last_recalled_at, created_at, updated_at
		FROM memory
		WHERE character_id = '${CHARACTER_ID}' AND owner_id = 'self' AND channel = 'bili' AND kind = 'event'
		  AND status = 'active' AND valid_to IS NULL
	`).all();
	const eventById = new Map(activeEvents.map((e) => [e.id, e]));
	const eventByBvid = new Map();
	for (const e of activeEvents) {
		const m = /^bili:video:(BV[0-9A-Za-z]+)$/.exec(String(e.channel_id ?? ''));
		if (m) eventByBvid.set(m[1], e);
	}

	const eventIds = new Set(activeEvents.map((e) => e.id));
	const activeWeeklies = db.prepare(`
		SELECT id, channel_id FROM memory
		WHERE character_id = '${CHARACTER_ID}' AND owner_id = 'self' AND channel = 'bili' AND kind = 'weekly'
		  AND status = 'active' AND valid_to IS NULL
	`).all();

	const safeWeeklyIds = [];
	const skippedMixedWeeklies = [];
	const srcStmt = db.prepare('SELECT source_id FROM weekly_source WHERE summary_id = ?');
	for (const w of activeWeeklies) {
		const sources = srcStmt.all(w.id).map((r) => r.source_id);
		if (sources.length === 0) {
			safeWeeklyIds.push(w.id);
			continue;
		}
		// 检查所有来源是否都是 B 站自刷事件（含可能已被早先归档的）
		const nonBili = db.prepare(`
			SELECT COUNT(*) AS n FROM memory
			WHERE id IN (SELECT value FROM json_each(?))
			  AND NOT (owner_id = 'self' AND channel = 'bili' AND kind = 'event')
		`).get(JSON.stringify(sources)).n;
		if (nonBili === 0) safeWeeklyIds.push(w.id);
		else skippedMixedWeeklies.push(w.id);
	}

	const report = {
		ok: true, dryRun,
		biliSeenActive: seenRows.length,
		migratedWorks: 0, createdWorks: 0, updatedWorks: 0,
		archivedWeeklies: safeWeeklyIds.length,
		archivedEvents: eventIds.size,
		skippedMixedWeeklies,
		residualVecBefore: 0, residualVecAfter: 0
	};

	const allLegacyIds = [...safeWeeklyIds, ...eventIds];
	if (allLegacyIds.length > 0) {
		report.residualVecBefore = db.prepare(
			'SELECT COUNT(*) AS n FROM vec WHERE memory_id IN (SELECT value FROM json_each(?))'
		).get(JSON.stringify(allLegacyIds)).n;
	}
	if (dryRun) return report;

	db.exec('BEGIN IMMEDIATE');
	try {
		for (const s of seenRows) {
			const ev = (s.memory_id ? eventById.get(s.memory_id) : null) ?? eventByBvid.get(s.bvid) ?? null;
			const r = upsertMediaWork(db, null, {
				scope: 'self', ownerId: 'self', kind: 'bili', status: 'watched',
				title: s.title || '无标题', creator: s.owner_name || '',
				impression: s.impression || '', sourceRef: `bili:${s.bvid}`,
				pinned: s.liked === 1 || s.favorited === 1,
				legacyMemoryId: ev?.id ?? s.memory_id ?? null,
				recallCount: ev?.recall_count ?? 0,
				lastRecalledAt: ev?.last_recalled_at ?? null,
				createdAt: s.seen_at || ev?.created_at || now
			}, now, { enqueue: false });
			report.migratedWorks++;
			if (r.created) report.createdWorks++;
			else report.updatedWorks++;
		}
		// 也兜底处理有 active bili event 但 bili_seen 缺行的情况
		for (const e of activeEvents) {
			const m = /^bili:video:(BV[0-9A-Za-z]+)$/.exec(String(e.channel_id ?? ''));
			if (!m) continue;
			const ref = `bili:${m[1]}`;
			const exists = db.prepare(`SELECT 1 FROM media_work WHERE character_id = '${CHARACTER_ID}' AND source_ref = ?`).get(ref);
			if (exists) continue;
			const r = upsertMediaWork(db, null, {
				scope: 'self', ownerId: 'self', kind: 'bili', status: 'watched',
				title: oneLine(e.content, 60), impression: oneLine(e.content, 300),
				sourceRef: ref, legacyMemoryId: e.id,
				recallCount: e.recall_count ?? 0, lastRecalledAt: e.last_recalled_at ?? null,
				createdAt: e.created_at || now
			}, now, { enqueue: false });
			report.migratedWorks++;
			if (r.created) report.createdWorks++;
		}

		// 关键顺序：1) 先归档 weekly，再归档 event（规避 weekly_source_changed 触发器）
		const archWeekly = db.prepare(`
			UPDATE memory SET status = 'archived', valid_to = ?, invalid_kind = 'migrated'
			WHERE id = ? AND status = 'active'
		`);
		for (const wid of safeWeeklyIds) archWeekly.run(now, wid);

		const archEvent = db.prepare(`
			UPDATE memory SET status = 'archived', valid_to = ?, invalid_kind = 'migrated'
			WHERE id = ? AND status = 'active'
		`);
		for (const eid of eventIds) archEvent.run(now, eid);

		// 清理所有已迁移记录在主表 vec 里的残留向量
		if (allLegacyIds.length > 0) {
			db.prepare('DELETE FROM vec WHERE memory_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(allLegacyIds));
			report.residualVecAfter = db.prepare(
				'SELECT COUNT(*) AS n FROM vec WHERE memory_id IN (SELECT value FROM json_each(?))'
			).get(JSON.stringify(allLegacyIds)).n;
		}

		setKv(db, MIGRATION_KEY, {
			at: Date.now(), migratedWorks: report.migratedWorks,
			archivedWeeklies: report.archivedWeeklies, archivedEvents: report.archivedEvents
		});
		db.exec('COMMIT');
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
	return report;
}

export function biliMigrationState(db) {
	return getKv(db, MIGRATION_KEY, null);
}

// ───────────────────────── 检索与召回（供 Phase 2 全端与 recall 工具共用） ─────────────────────────

function dot(a, b) {
	const n = Math.min(a.length, b.length);
	let s = 0;
	for (let i = 0; i < n; i++) s += a[i] * b[i];
	return s;
}

function mediaDecay(work, now) {
	if (work.scope === 'owner') return 1; // 你的游戏/影视/书永不淡忘
	const half = SELF_HALF_LIFE_DAYS * (Number(work.pinned) === 1 ? 2 : 1) * (1 + 0.3 * Math.min(5, Number(work.recall_count ?? 0)));
	const from = Math.max(Number(work.created_at ?? 0), Number(work.last_recalled_at ?? 0));
	const days = Math.max(0, (now - from) / DAY);
	return Math.exp((-Math.LN2 / half) * days);
}

/** 根据授权过滤可见作品集合。 */
export function loadVisibleMedia(db, { ownerAuthorized = false, ownerId = 'user:master', allowSelf = true, includeChunks = true } = {}) {
	const scopes = [];
	const params = [];
	if (ownerAuthorized) { scopes.push("(scope = 'owner' AND owner_id = ?)"); params.push(ownerId); }
	if (allowSelf) scopes.push("(scope = 'self' AND owner_id = 'self')");
	if (scopes.length === 0) return { works: [], workById: new Map(), chunks: [] };
	const works = db.prepare(`
		SELECT * FROM media_work
		WHERE character_id = '${CHARACTER_ID}' AND row_status = 'active' AND (${scopes.join(' OR ')})
	`).all(...params);
	const workById = new Map(works.map((w) => [w.id, w]));
	let chunks = [];
	if (includeChunks && works.length > 0) {
		const ids = JSON.stringify(works.map((w) => w.id));
		chunks = db.prepare(`
			SELECT * FROM media_chunk
			WHERE row_status = 'active' AND work_id IN (SELECT value FROM json_each(?))
		`).all(ids).filter((c) => chunkAllowedForWork(workById.get(c.work_id), c));
	}
	return { works, workById, chunks };
}

/** 标题/别名精确命中检查（用于判断强触发信号与无向量轻量匹配）。 */
export function titleAliasHit(work, text) {
	const low = String(text ?? '').normalize('NFKC').toLowerCase();
	if (!low) return false;
	const candidates = [work.title, ...String(work.aliases ?? '').split(/[/,，、;；\n]+/)]
		.map((s) => s.trim().normalize('NFKC').toLowerCase())
		.filter((s) => s.length >= 2);
	return candidates.some((term) => low.includes(term));
}

/**
 * 使用已算好的 qf32 向量做纯内存点积（0 额外 embedding 开销）。
 * 返回 Map<"work:id" | "chunk:id", { rank, sim }>
 */
export function rankMediaVectors(db, qf32, meta, { visibleWorkIds, visibleChunkIds }) {
	if (!qf32 || !meta || meta.dim <= 0 || qf32.length !== meta.dim) return null;
	const rows = db.prepare(`
		SELECT target_type, target_id, blob FROM media_vec
		WHERE generation_id = ? AND dim = ? AND model_id = ? AND length(blob) = dim * 4
		ORDER BY target_type, target_id
	`).all(meta.generation_id, meta.dim, meta.model_id);
	const sims = [];
	for (const r of rows) {
		if (r.target_type === 'work' && !visibleWorkIds.has(r.target_id)) continue;
		if (r.target_type === 'chunk' && !visibleChunkIds.has(r.target_id)) continue;
		sims.push({ key: `${r.target_type}:${r.target_id}`, sim: dot(qf32, blobToF32(r.blob)) });
	}
	sims.sort((a, b) => b.sim - a.sim);
	const ranks = new Map();
	sims.slice(0, 40).forEach((r, i) => ranks.set(r.key, { rank: i + 1, sim: r.sim }));
	return { generationId: meta.generation_id, ranks, vectorizedKeys: new Set(sims.map((s) => s.key)) };
}

/**
 * 同步混合初筛（BM25 + 可选 qf32 向量点积 RRF + 差异化衰减 + 标题/别名加权）。
 * 返回按综合分降序排列的候选条目：[{ key, targetType, work, chunk, score, titleHit, vecSim, rerankText }]
 */
export function searchMediaCandidates({ db, clock, query, qf32 = null, vecMeta = null, ownerAuthorized = false, ownerId = 'user:master', allowSelf = true, includeChunks = true, limit = 4, historical = false }) {
	const q = String(query ?? '').trim();
	if (!q) return [];
	const { works, workById, chunks } = loadVisibleMedia(db, { ownerAuthorized, ownerId, allowSelf, includeChunks });
	if (works.length === 0) return [];
	const now = clock?.now?.() ?? Date.now();
	const visibleWorkIds = new Set(works.map((w) => w.id));
	const visibleChunkIds = new Set(chunks.map((c) => c.id));
	const vecInfo = qf32 && vecMeta ? rankMediaVectors(db, qf32, vecMeta, { visibleWorkIds, visibleChunkIds }) : null;

	const docs = [
		...works.map((w) => ({ id: `work:${w.id}`, keywords: w.keywords, targetType: 'work', work: w, chunk: null })),
		...chunks.map((c) => ({ id: `chunk:${c.id}`, keywords: c.keywords, targetType: 'chunk', work: workById.get(c.work_id), chunk: c }))
	];
	const { terms: queryTerms, weights: queryWeights } = queryForBm25(q);
	const bm25Top = bm25Search(docs, queryTerms, now, 30, { decay: false, weights: queryWeights });
	const bm25Rank = new Map(bm25Top.map((r, i) => [r.id, i + 1]));
	const bm25Full = new Map(bm25Top.map((r) => [r.id, r.full !== false]));

	const scored = [];
	for (const d of docs) {
		const br = bm25Rank.get(d.id);
		const vi = vecInfo?.ranks.get(d.id);
		const tHit = titleAliasHit(d.work, q) || (d.chunk && d.chunk.triggers && titleAliasHit({ title: d.chunk.topic, aliases: d.chunk.triggers }, q));
		const bm25Part = br !== undefined ? (bm25Full.get(d.id) ? 1 : CHAR_WEIGHT) / (RRF_K + br) : 0;
		let vecPart = 0;
		if (vi !== undefined) vecPart = 1 / (RRF_K + vi.rank);
		else if (vecInfo && !vecInfo.vectorizedKeys.has(d.id) && br !== undefined) vecPart = PENDING_VEC_COMPENSATION * bm25Part;
		const titleBoost = tHit ? 0.018 : 0;
		const raw = bm25Part + vecPart + titleBoost;
		if (raw <= 0) continue;
		// 纯向量兜底且无词面命中时，要求较高余弦相似度，避免无关闲聊拉进重排
		if (!tHit && br === undefined && (vi?.sim ?? 0) < 0.56) continue;
		const decay = historical ? 1 : mediaDecay(d.work, now);
		const ownerBoost = d.work.scope === 'owner' ? 1.12 : 1;
		scored.push({
			key: d.id, targetType: d.targetType, work: d.work, chunk: d.chunk,
			score: raw * decay * ownerBoost, titleHit: tHit, bm25Rank: br ?? null,
			vecRank: vi?.rank ?? null, vecSim: vi?.sim ?? null,
			rerankText: d.chunk ? chunkRerankText(d.work, d.chunk) : workRerankText(d.work)
		});
	}
	scored.sort((a, b) => b.score - a.score);
	// 同一作品最多保留 2 条高分命中（方便长篇小说 / 多版本二游同时命中相关章节与角色块）
	const picked = [];
	const workCount = new Map();
	for (const item of scored) {
		const n = workCount.get(item.work.id) ?? 0;
		if (n >= 2) continue;
		// 同一作品第二条必须是不同的 chunk（不重复主卡）
		if (n === 1 && !item.chunk) continue;
		workCount.set(item.work.id, n + 1);
		picked.push(item);
		if (picked.length >= limit) break;
	}
	return picked;
}

/** 二次确认可见性 + 预算裁剪 + 去重，产出可直接放进 systemPrompt.context 的行（支持同作品最多 2 条细节块）。 */
export function selectMediaPromptLines(db, approved, now, { ownerAuthorized = false, ownerId = 'user:master', allowSelf = true, budgetChars = 480, maxWorks = 2, maxItems = 3, compact = false, excludeSourceRefs = null } = {}) {
	if (!Array.isArray(approved) || approved.length === 0 || budgetChars <= 0 || maxWorks <= 0) return { lines: [], usedWorkIds: [], summary: [] };
	const lines = [];
	const usedWorkIds = [];
	const seenWorks = new Set();
	const seenKeys = new Set();
	const summary = [];
	let spent = 0;
	for (const item of approved) {
		if (lines.length >= maxItems) break;
		const w = db.prepare(`SELECT * FROM media_work WHERE id = ? AND character_id = '${CHARACTER_ID}' AND row_status = 'active'`).get(item.work?.id ?? item.workId);
		if (!w) continue;
		if (!seenWorks.has(w.id) && seenWorks.size >= maxWorks) continue;
		if (w.scope === 'owner' && (!ownerAuthorized || w.owner_id !== ownerId)) continue;
		if (w.scope === 'self' && !allowSelf) continue;
		if (excludeSourceRefs?.size && w.source_ref && excludeSourceRefs.has(w.source_ref)) continue;
		let c = null;
		if (item.chunk?.id || item.chunkId) {
			const freshC = db.prepare("SELECT * FROM media_chunk WHERE id = ? AND work_id = ? AND row_status = 'active'").get(item.chunk?.id ?? item.chunkId, w.id);
			if (freshC && chunkAllowedForWork(w, freshC)) c = freshC;
		}
		const dedupKey = `${w.id}:${c?.id ?? 0}`;
		if (seenKeys.has(dedupKey)) continue;
		seenKeys.add(dedupKey);
		const alreadyMentionedWork = seenWorks.has(w.id);
		const line = alreadyMentionedWork && c
			? `  - 补充细节[${[c.arc, c.topic].filter(Boolean).join('·') || '续'}]：${oneLine(c.content, compact ? 100 : 220)}`
			: formatMediaPromptLine({ work: w, chunk: c }, now, { compact });
		if (spent + line.length > budgetChars && lines.length > 0) continue;
		if (line.length > budgetChars && lines.length === 0) {
			lines.push(line.slice(0, budgetChars));
			spent += budgetChars;
		} else {
			lines.push(line);
			spent += line.length;
		}
		seenWorks.add(w.id);
		usedWorkIds.push(w.id);
		summary.push(`W${w.id}${c ? `/C${c.id}` : ''} ${w.title.slice(0, 20)}`);
	}
	return { lines, usedWorkIds: [...new Set(usedWorkIds)], summary };
}

export function reinforceMedia(db, workIds, now) {
	if (!Array.isArray(workIds) || workIds.length === 0) return;
	const st = db.prepare(`
		UPDATE media_work SET recall_count = recall_count + 1, last_recalled_at = ?
		WHERE id = ? AND row_status = 'active' AND (last_recalled_at IS NULL OR last_recalled_at < ?)
	`);
	for (const id of new Set(workIds)) st.run(now, id, now - 6 * 3600_000);
}

// ───────────────────────── ChatDigester 主人私聊作品自动捕获 ─────────────────────────

export const ownerWorksDigestPrompt =
	'另可加可选字段 "works":[{"title":"作品全名","kind":"game|movie|tv|anime|book","status":"in_progress|completed|dropped|wishlist","progress":"具体进度或空","impression":"主人亲口说的感受或空","aliases":"常用简称/角色或空"}]（最多2条，没有就省略）。' +
	'只在主人亲口提到自己玩过/在玩/通关/看过/在看/读过某部具体游戏、影视、番剧或书籍时才写，标题或别名须出现在本批主人原话中，主人用简称时把原称呼写入 aliases，已知作品也可按主人回答的明确进度更新；没玩过、只听过、假设、玩笑、别人玩的不写。';

const WORK_NEG_RE = /没玩过|没看过|没读过|没打过|还没开始|不想玩|不想看|听说|别人玩|别人看|云通关|看直播/;

export function recordDigestedWorks(db, worker, { lines, now, parsed }) {
	const list = Array.isArray(parsed?.works) ? parsed.works.slice(0, 2) : [];
	if (list.length === 0 || !Array.isArray(lines)) return 0;
	const own = lines.filter(l => !l.self && !l.proactive && (!l.kind || l.kind === 'chat') &&
		l.ownerId === 'user:master' && typeof l.text === 'string');
	if (!own.length) return 0;
	let written = 0;
	for (const it of list) {
		const title = oneLine(it?.title, 80);
		if (!title || title.length < 2) continue;
		try {
			const kind = normalizeMediaKind(it?.kind, 'other');
			const progress = oneLine(it?.progress, 60);
			// 屏幕、视频分析或记忆里的作品不等于主人看过。允许简称、标点差异及追问后的明确进度。
			const norm = normalizeWorkTitle(title);
			const mentioned = (work, text) => titleAliasHit(work, text) || (norm.length >= 2 && normalizeWorkTitle(text).includes(norm));
			const work = { title, aliases: oneLine(it.aliases, 120) };
			const named = own.filter(l => mentioned(work, l.text));
			if (named.length && named.every(l => WORK_NEG_RE.test(l.text))) continue;
			if (!named.length) {
				const known = findWorkByNormalizedTitle(db, { title, kind });
				if (!known) continue;
				if (!own.some(l => {
					if (WORK_NEG_RE.test(l.text)) return false;
					if (mentioned(known, l.text)) return true;
					const prev = lines[lines.indexOf(l) - 1];
					return progress.length >= 2 && l.text.includes(progress) && prev?.self && !prev.proactive && mentioned(known, prev.text);
				})) continue;
			}
			const status = it?.status ? normalizeMediaStatus(it.status, progress ? 'in_progress' : 'unknown') : (progress ? 'in_progress' : 'unknown');
			const impression = oneLine(it?.impression, 200);
			const { aliases } = work;
			upsertMediaWork(db, worker, {
				scope: 'owner', ownerId: 'user:master', kind, title, status,
				...(progress ? { progress } : {}),
				...(impression ? { impression, appendImpression: true } : {}),
				...(aliases ? { aliases } : {})
			}, now, { enqueue: true, mergeByTitle: true, forceImpression: false });
			written++;
		} catch { /* 单条失败不影响主记忆整理 */ }
	}
	return written;
}

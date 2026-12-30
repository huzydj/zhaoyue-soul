/**
 * 「作品与见闻」记忆库面板接口：
 *   GET  /media/list         列表筛选（scope / kind / status / q / limit / offset）+ 向量覆盖率 + 迁移状态
 *   GET  /media/get          查单部作品及 L2 细节块
 *   POST /media/save         新增/编辑作品主卡（L1）
 *   POST /media/delete       删除/归档作品主卡
 *   POST /media/chunk/save   新增/编辑作品细节块（L2）
 *   POST /media/chunk/delete 删除细节块
 *   POST /media/import       批量导入（JSON 或轻清单，支持 dryRun）
 *   GET  /media/export       导出作品与见闻 JSON
 *   POST /media/test         只读召回测试（不触发 reinforce，不记录私密内容日志）
 *   POST /media/migrate-bili 存量 B 站记忆安全迁移（先强制整库快照）
 */
import { CHARACTER_ID } from '../../storage/instance.js';
import {
	MEDIA_KINDS, MEDIA_STATUSES, MEDIA_KIND_LABEL, MEDIA_STATUS_LABEL,
	upsertMediaWork, upsertMediaChunk, archiveMediaWork, deleteMediaWork, deleteMediaChunk,
	getMediaWork, listMediaWorks, exportMediaWorks, importMediaWorks,
	migrateBiliMemories, biliMigrationState, searchMediaCandidates, formatMediaPromptLine
} from '../../media-memory.js';
import { digestContentIntoWork } from '../../media-ingest.js';
import { prepareQueryVector, automaticEmbeddingTimeout } from '../../retrieval.js';
import { dateCompact } from '../../time-util.js';
import { localScores, rerankConfig } from '../../rerank.js';

const BODY_MAX = 8 * 1024 * 1024;

export async function handleMediaRoute({ method, path, url, req, res, send, readBody, sameOrigin, deps }) {
	if (!path.startsWith('/media/')) return false;
	const { db, clock, worker, embedder, storage, getConfig, mediaIngestor } = deps;
	const post = method === 'POST';
	const guard = () => { if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return false; } return true; };
	const body = async () => {
		const raw = await readBody(req);
		if (raw.length > BODY_MAX) throw new Error('请求体过大（上限 8 MB）');
		return JSON.parse(raw || '{}');
	};

	if (path === '/media/list' && method === 'GET') {
		const data = listMediaWorks(db, {
			scope: url.searchParams.get('scope') || 'all',
			kind: url.searchParams.get('kind') || 'all',
			status: url.searchParams.get('status') || 'all',
			q: url.searchParams.get('q') || '',
			limit: Number(url.searchParams.get('limit') || 80),
			offset: Number(url.searchParams.get('offset') || 0)
		});
		const legacyBili = db.prepare(`
			SELECT COUNT(*) AS n FROM memory
			WHERE character_id = '${CHARACTER_ID}' AND owner_id = 'self' AND channel = 'bili' AND status = 'active' AND valid_to IS NULL
		`).get().n;
		send(200, {
			ok: true, ...data,
			kinds: MEDIA_KINDS.map((k) => ({ id: k, label: MEDIA_KIND_LABEL[k] })),
			statuses: MEDIA_STATUSES.map((s) => ({ id: s, label: MEDIA_STATUS_LABEL[s] })),
			coverage: worker?.coverageSnapshot?.()?.media ?? null,
			migration: biliMigrationState(db),
			legacyBiliCount: legacyBili
		});
		return true;
	}

	if (path === '/media/get' && method === 'GET') {
		const id = Number(url.searchParams.get('id'));
		if (!Number.isSafeInteger(id) || id <= 0) { send(200, { ok: false, error: '作品 ID 不对' }); return true; }
		const work = getMediaWork(db, id, { includeChunks: true, includeSpoilers: true });
		if (!work) { send(200, { ok: false, error: `未找到作品 W${id}` }); return true; }
		send(200, { ok: true, work });
		return true;
	}

	if (path === '/media/export' && method === 'GET') {
		const scope = url.searchParams.get('scope') || 'all';
		const data = exportMediaWorks(db, { scope });
		const name = `fish-soul-works-${dateCompact()}.json`;
		res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="${name}"` });
		res.end(JSON.stringify(data, null, 2));
		return true;
	}

	if (path === '/media/ingest/list' && method === 'GET') {
		send(200, { ok: true, jobs: mediaIngestor?.list?.(25) ?? [] });
		return true;
	}

	if (!post) return false;
	if (!guard()) return true;
	const b = await body();

	if (path === '/media/save') {
		const r = upsertMediaWork(db, worker, {
			...b,
			impressionLocked: b.impressionLocked ?? b.impression_locked ?? (b.scope !== 'self' && Boolean(b.impression))
		}, clock.now(), { enqueue: true, forceImpression: true });
		send(200, { ok: true, id: r.id, created: r.created, work: getMediaWork(db, r.id) });
		return true;
	}

	if (path === '/media/delete') {
		const id = Number(b.id);
		const ok = b.hard === true ? deleteMediaWork(db, id) : archiveMediaWork(db, id, clock.now());
		send(200, ok ? { ok: true, id } : { ok: false, error: `未找到作品 W${id}` });
		return true;
	}

	if (path === '/media/chunk/save') {
		const r = upsertMediaChunk(db, worker, Number(b.workId ?? b.work_id), b, clock.now(), { enqueue: true });
		send(200, { ok: true, id: r.id, created: r.created, chunk: r.chunk });
		return true;
	}

	if (path === '/media/chunk/delete') {
		const ok = deleteMediaChunk(db, Number(b.id));
		send(200, ok ? { ok: true } : { ok: false, error: '未找到该细节块' });
		return true;
	}

	if (path === '/media/import') {
		const report = importMediaWorks({ db, clock, worker, raw: b.raw ?? b.items ?? '', dryRun: b.dryRun === true });
		send(200, { ok: true, ...report });
		return true;
	}

	if (path === '/media/migrate-bili') {
		const dryRun = b.dryRun === true;
		let snapshot = null;
		if (!dryRun && storage) {
			snapshot = await storage.snapshot({ force: true });
			if (!snapshot?.ok) { send(200, { ok: false, error: `迁移前整库快照失败：${snapshot?.error ?? '未知错误'}` }); return true; }
		}
		const report = migrateBiliMemories(db, clock.now(), { dryRun });
		send(200, { ...report, snapshot: snapshot ? { file: snapshot.file, size: snapshot.size } : null });
		return true;
	}

	if (path === '/media/ingest/start') {
		if (b.dryRun === true) {
			const preview = await digestContentIntoWork({
				db, clock, worker: null, callTextLlm: async () => '',
				title: b.title || '', kind: b.kind || 'other', arc: b.arc || '',
				source: b.source || '', rawText: b.rawText || '',
				allParts: b.allParts === true, parts: b.parts || '', dryRun: true
			});
			send(200, preview);
			return true;
		}
		if (!mediaIngestor) { send(200, { ok: false, error: '后台消化服务未就绪' }); return true; }
		const job = mediaIngestor.submit({
			title: b.title || '', kind: b.kind || 'other', arc: b.arc || '',
			status: b.status || '', progress: b.progress || '', impression: b.impression || '',
			aliases: b.aliases || '', source: b.source || '', rawText: b.rawText || '',
			allParts: b.allParts === true, parts: b.parts || ''
		});
		send(200, { ok: true, job });
		return true;
	}

	if (path === '/media/ingest/cancel') {
		const ok = mediaIngestor?.cancel?.(String(b.id ?? '')) === true;
		send(200, ok ? { ok: true } : { ok: false, error: '任务不在运行或队列中' });
		return true;
	}

	if (path === '/media/test') {
		const query = String(b.query ?? '').trim();
		if (!query) { send(200, { ok: false, error: '请输入要测试的话或视频摘要' }); return true; }
		const cfg = getConfig?.() ?? {};
		const embCfg = cfg.embedding ?? {};
		const qv = await prepareQueryVector({
			db, embedder, query, embeddingCfg: embCfg, timeoutMs: automaticEmbeddingTimeout(embCfg)
		}).catch(() => null);
		const candidates = searchMediaCandidates({
			db, clock, query, qf32: qv?.qf32 ?? null, vecMeta: qv?.meta ?? null,
			ownerAuthorized: b.includeOwner !== false, allowSelf: b.includeSelf !== false,
			includeChunks: true, limit: 6, historical: b.historical === true
		});
		const rcfg = rerankConfig(cfg.retrieval?.rerank);
		let rerankScores = null;
		if (rcfg.enabled && candidates.length > 0) {
			const rows = candidates.map((c) => ({ content: c.rerankText }));
			const scores = await localScores(query, rows, undefined, rcfg);
			if (scores) rerankScores = new Map(scores.map((s) => [s.index, s.score]));
		}
		const now = clock.now();
		send(200, {
			ok: true,
			vectorUsed: Boolean(qv),
			rerankUsed: Boolean(rerankScores),
			minScore: rcfg.minScore,
			hits: candidates.map((c, i) => ({
				id: c.work.id, chunkId: c.chunk?.id ?? null, scope: c.work.scope, kind: c.work.kind,
				title: c.work.title, status: c.work.status, progress: c.work.progress,
				topic: c.chunk?.topic ?? '', titleHit: c.titleHit,
				bm25Rank: c.bm25Rank, vecRank: c.vecRank,
				vecSim: c.vecSim !== null ? Math.round(c.vecSim * 1000) / 1000 : null,
				rerankScore: rerankScores ? Math.round((rerankScores.get(i) ?? 0) * 1000) / 1000 : null,
				preview: formatMediaPromptLine(c, now)
			}))
		});
		return true;
	}

	return false;
}

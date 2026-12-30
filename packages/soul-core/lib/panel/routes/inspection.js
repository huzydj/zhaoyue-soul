import { readBody, sameOrigin } from './http.js';
import { CHARACTER_ID } from '../../storage/instance.js';
import { readVecMeta } from '../../storage/vector-meta.js';
import { sourceLabel } from './soul.js';
import { importMemories } from '../../importer.js';
import { bulkMemory, filterWhere } from '../../memory-bulk.js';

export async function handleInspectionRoute({ method, path, url, req, res, send, deps }) {
	const { db, clock, worker, getConfig, gateway, persona } = deps;
	if (path === '/inspector/owner-notices') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		if (method !== 'GET') return send(405, { ok: false, error: 'method' });
		if (!gateway?.ownerNotices) return send(503, { ok: false, error: '通知服务未就绪' });
		return send(200, { ok: true, items: gateway.ownerNotices.history() });
	}

	if (path === '/inspector/companion-pending') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const pending = gateway?.soul?.pendingShares;
		if (!pending) return send(503, { ok: false, error: '共享暂存服务未就绪' });
		try {
			if (method === 'GET') return send(200, { ok: true, items: pending.list() });
			if (method !== 'POST') return send(405, { ok: false, error: 'method' });
			if (!/^application\/json\b/i.test(req.headers?.['content-type'] ?? ''))
				return send(415, { ok: false, error: '需要 JSON 请求' });
			const { id, action } = JSON.parse(await readBody(req));
			if (!pending.decide(id, action)) return send(409, { ok: false, error: '这条共享已处理或过期' });
			return send(200, { ok: true });
		} catch {
			return send(500, { ok: false, error: '操作失败，请刷新确认' });
		}
	}

	if (path === '/qq/held-receipt') {
		res.setHeader('cache-control', 'private, no-store');
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		if (method !== 'GET') return send(405, { ok: false, error: 'method' });
		return send(200, gateway?.heldReceipt?.(url.searchParams.get('id')) ?? { pending: false, parts: [] });
	}

	// ── 契约 7：记忆与人物检视 ──
	if (method === 'GET' && path === '/inspector/overview') {
		const ownerFilter = url.searchParams.get('ownerId');
		// 筛选：内容包含 q、来源 source、私密 visibility；limit 最多 500（批量操作要看得到更多）
		const listFilter = filterWhere({ ownerId: ownerFilter, q: url.searchParams.get('q') ?? '', source: url.searchParams.get('source') ?? '', visibility: url.searchParams.get('visibility') ?? '' });
		const listLimit = Math.min(500, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 100)) || 100));
		const meta = readVecMeta(db);
		const gen = meta?.generation_id ?? 1;
		const persons = db.prepare(`
			SELECT canonical_id, qq_uin, display_name, relation_stage, interaction_count, last_seen_at
			FROM person WHERE deleted_at IS NULL ORDER BY canonical_id = 'master' DESC, interaction_count DESC LIMIT 50
		`).all();
		const countByOwner = new Map(
			db.prepare(`
				SELECT owner_id, COUNT(*) AS n FROM memory
				WHERE character_id = '${CHARACTER_ID}' AND status = 'active' AND valid_to IS NULL
				GROUP BY owner_id
			`).all().map((r) => [r.owner_id, r.n])
		);
		if (url.searchParams.get('view') === 'people') {
			return send(200, { ok: true, persons: persons.map(p => {
				const ownerId = `user:${p.canonical_id}`;
				return { ownerId, displayName: p.display_name, memoryCount: countByOwner.get(ownerId) ?? 0 };
			}) });
		}
		const memRows = db.prepare(`SELECT * FROM memory WHERE ${listFilter.sql} ORDER BY created_at DESC LIMIT ${listLimit}`).all(...listFilter.params);
		const matchedTotal = db.prepare(`SELECT COUNT(*) AS n FROM memory WHERE ${listFilter.sql}`).get(...listFilter.params).n;
		const vecGenById = new Map(
			db.prepare(`SELECT memory_id, generation_id FROM vec WHERE memory_id IN (SELECT value FROM json_each(?))
				AND model_id = ? AND dim = ? AND length(blob) = dim * 4`)
				.all(JSON.stringify(memRows.map(m => m.id)), meta?.model_id ?? '', meta?.dim ?? 0)
				.map((r) => [r.memory_id, r.generation_id])
		);
		// failed 也要列出来：重试到放弃的提醒以前在界面上是看不见的，等于悄悄丢了（#80）
		const pendings = db.prepare(`
			SELECT * FROM pending WHERE character_id = '${CHARACTER_ID}' AND status IN ('pending', 'failed')
				AND (? IS NULL OR ? = 'all' OR owner_id = ?)
			ORDER BY status = 'failed', due_at ASC LIMIT 50
		`).all(ownerFilter, ownerFilter, ownerFilter);
		return send(200, {
			ok: true,
			currentGenerationId: gen,
			matchedTotal,
			persons: [
				{ canonicalId: CHARACTER_ID, ownerId: 'self', displayName: `${persona?.name || '伙伴'} (self)`, relationStage: 'close', interactionCount: 0, memoryCount: countByOwner.get('self') ?? 0 },
				...persons.map((p) => ({
					canonicalId: p.canonical_id,
					ownerId: `user:${p.canonical_id}`,
					qqUin: p.qq_uin,
					displayName: p.display_name,
					relationStage: p.relation_stage,
					interactionCount: p.interaction_count,
					lastSeenAt: p.last_seen_at,
					memoryCount: countByOwner.get(`user:${p.canonical_id}`) ?? 0
				}))
			],
			memories: memRows.map((m) => {
				const vg = vecGenById.get(m.id) ?? null;
				return {
					id: m.id, ownerId: m.owner_id, channel: m.channel, channelId: m.channel_id,
					kind: m.kind, content: m.content, keywords: m.keywords,
					importance: m.importance, importanceLocked: m.importance_locked === 1, importanceAutoRecalled: m.importance_auto_recalled === 1, emotion: m.emotion,
					evidence: m.evidence ?? '', source: sourceLabel(m.source_session, m.channel),
					decayExempt: m.importance >= 3,
					createdAt: m.created_at, visibility: m.visibility ?? 'normal', about: m.about ?? null, recallCount: m.recall_count ?? 0,
					vecStatus: vg === null ? 'unvectorized_compensated' : (vg === gen ? 'vectorized' : 'stale'),
					vecGenerationId: vg
				};
			}),
			pendings: pendings.map((p) => ({
				id: p.id, ownerId: p.owner_id, channel: p.channel, channelId: p.channel_id,
				dueAt: p.due_at, reason: p.reason, status: p.status, attempts: p.attempts ?? 0
			}))
		});
	}

	// ── 契约 8：删除记忆（级联 vec）或取消待办 ──
	if (method === 'POST' && path === '/inspector/forget') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		// 批量：ids[]（记忆）
		if (Array.isArray(body.ids) && body.targetType !== 'pending') {
			const r = bulkMemory({ db, clock, worker, ids: body.ids, action: 'forget' });
			if (!r.ok) return send(200, r);
			const remaining = db.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND valid_to IS NULL").get().n;
			return send(200, { ok: true, deletedIds: r.ids, deleted: r.changed, cascadedVecDeleted: true, remainingActiveCount: remaining });
		}
		const id = Number(body.id);
		if (!Number.isInteger(id)) return send(200, { ok: false, error: 'id 必须是整数' });
		if (body.targetType === 'pending') {
			db.prepare("UPDATE pending SET status = 'dropped' WHERE id = ?").run(id);
			return send(200, { ok: true, deletedId: id });
		}
		// memory：valid_to 标记 + 物理删 vec（ON DELETE CASCADE 之外的显式清理，双保险）
		const nowVirtual = clock.now();
		db.exec('BEGIN');
		try {
			db.prepare("UPDATE memory SET status = 'archived', valid_to = ?, updated_at = ? WHERE id = ?")
				.run(nowVirtual, nowVirtual, id);
			db.prepare('DELETE FROM vec WHERE memory_id = ?').run(id);
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
		const remaining = db.prepare(
			"SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND valid_to IS NULL"
		).get().n;
		return send(200, { ok: true, deletedId: id, cascadedVecDeleted: true, remainingActiveCount: remaining });
	}

	// ── #68：删除整个人物卡（不只是清空记忆）──
	// #66 的「全部删掉」只清空 memory 行，person 行还在 → 广告号占着一个记忆区。
	// 这里把 person 行软删除（deleted_at 标记，不可恢复），顺手清空这个人的
	// memory（走 forget 可恢复）/ pending / mood / profile。
	if (method === 'POST' && path === '/inspector/person/delete') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		const ownerId = String(body.ownerId ?? '');
		const cid = ownerId.replace(/^user:/, '');
		// 主人（master）和她自己（self）不能删
		if (cid === 'master' || ownerId === 'self' || cid === '' || cid === CHARACTER_ID) {
			return send(200, { ok: false, error: '这个人物卡不能删' });
		}
		const p = db.prepare('SELECT canonical_id FROM person WHERE canonical_id = ?').get(cid);
		if (!p) return send(200, { ok: false, error: '没有这个人' });
		const now = clock.now();
		db.exec('BEGIN');
		try {
			// person 行软删除：记忆区不再列出（不可恢复，但行还在 soul.db 里）
			db.prepare('UPDATE person SET deleted_at = ? WHERE canonical_id = ?').run(now, cid);
			// 这个人的 memory：走 forget（可恢复，在「改掉 / 过时的」里能看到）
			db.prepare("UPDATE memory SET status = 'archived', valid_to = ?, updated_at = ? WHERE owner_id = ? AND status = 'active'")
				.run(now, now, ownerId);
			// pending：标 dropped
			db.prepare("UPDATE pending SET status = 'dropped' WHERE owner_id = ? AND status = 'pending'").run(ownerId);
			// mood / profile kv：删干净（人没了，情绪印象也不留）
			db.prepare('DELETE FROM kv WHERE key IN (?, ?)').run(`mood.${ownerId}`, `profile.${ownerId}`);
			db.exec('COMMIT');
		} catch (error) {
			db.exec('ROLLBACK');
			throw error;
		}
		return send(200, { ok: true, deletedCanonicalId: cid, ownerId });
	}

	// ── 契约 9：记忆导入（迁移：dsh-fish-memory 导出 / 任意 JSON 数组）──
	// body: { items: [{ content, kind?, qqUin?|ownerId?, channel?, channelId?, createdAt?, importance?, emotion? }], dryRun? }
	if (method === 'POST' && path === '/import/memories') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		const items = Array.isArray(body.items) ? body.items : [];
		const result = importMemories({ db, clock, worker, items, dryRun: body.dryRun === true, masterQqUin: getConfig().masterQqUin ?? '' });
		return send(200, { ok: true, ...result });
	}
	return false;
}

/** 读取 vec_meta 单行；不存在时返回 null（首次使用由调用方写入）。 */
export function readVecMeta(db) {
	return db.prepare('SELECT * FROM vec_meta WHERE id = 1').get() ?? null;
}

/** 写入/覆盖 vec_meta 单行（部分字段更新，未提供的字段保持原值）。 */
export function writeVecMeta(db, patch, nowMs) {
	const cur = readVecMeta(db);
	const next = {
		model_id: patch.model_id ?? cur?.model_id ?? '',
		dim: patch.dim ?? cur?.dim ?? 0,
		provider: patch.provider ?? cur?.provider ?? 'openai-compatible',
		generation_id: patch.generation_id ?? cur?.generation_id ?? 1,
		built_at: patch.built_at ?? cur?.built_at ?? nowMs,
		status: patch.status ?? cur?.status ?? 'ready'
	};
	db.prepare(`
		INSERT INTO vec_meta (id, model_id, dim, provider, generation_id, built_at, status)
		VALUES (1, @model_id, @dim, @provider, @generation_id, @built_at, @status)
		ON CONFLICT(id) DO UPDATE SET
		  model_id = @model_id, dim = @dim, provider = @provider,
		  generation_id = @generation_id, built_at = @built_at, status = @status
	`).run(next);
	return next;
}

/**
 * 世代锁递增（审查 #08）：事务内 generation_id + 1 并清空旧 vec。
 * 飞行中的旧世代响应在 Worker 写库前校验 task.generation_id 时被丢弃。
 */
export function bumpGeneration(db, { modelId, dim, nowMs }) {
	db.exec('BEGIN');
	try {
		const cur = readVecMeta(db);
		// vec_meta 尚未初始化时建立首个世代 1，否则单调递增（审查 #08）。
		// 注意不能用 dim=0 判断：重建中途 dim 也是 0，回退到 1 会让旧世代飞行任务"复活"。
		const uninitialized = cur === null;
		const gen = uninitialized ? 1 : cur.generation_id + 1;
		db.prepare('DELETE FROM vec').run();
		db.prepare('DELETE FROM media_vec').run();
		writeVecMeta(db, {
			model_id: modelId ?? cur?.model_id ?? '',
			dim: dim ?? cur?.dim ?? 0,
			generation_id: gen,
			built_at: nowMs,
			status: 'building'
		}, nowMs);
		db.exec('COMMIT');
		return gen;
	} catch (error) {
		db.exec('ROLLBACK');
		throw error;
	}
}

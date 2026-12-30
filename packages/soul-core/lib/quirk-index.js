// A per-instance cache of entry vectors. The registered pack owns matching and
// cooldowns. Only the background writer can call the embedding client here.
import { createHash } from 'node:crypto';
import { getKv, setKv } from './storage/kv.js';
import { readVecMeta } from './storage/vector-meta.js';
import { isBgeM3, localEmbeddingTarget } from './qq-bge.js';
import { blobToF32, normalizeToBlob, vectorIndexUsable } from './retrieval.js';
import { loadPacks } from '@zhaoyue-soul/shared/quirk-store';

const prefix = 'quirk.vec.';
const digest = text => createHash('sha256').update(text).digest('hex');
const profile = (cfg, meta) => digest(JSON.stringify([cfg.baseURL, meta.provider, meta.model_id, meta.dim, meta.generation_id]));
const usable = (cfg, meta) => cfg?.enabled && cfg.baseURL && cfg.apiKey && (isBgeM3(cfg.model) || localEmbeddingTarget(cfg)) &&
	vectorIndexUsable(meta, cfg);
const vectorText = item => [item.meaning, ...(item.scenes.length ? item.scenes : [item.howToPlay])].filter(Boolean).join('\n');

function readVector(db, key, dim) {
	const data = getKv(db, key);
	if (typeof data !== 'string') return;
	const bytes = Buffer.from(data, 'base64');
	if (bytes.length !== dim * 4) return;
	const vector = blobToF32(bytes);
	if (vector.every(Number.isFinite) && vector.some(Boolean)) return vector;
}

export function createQuirkIndex({ db, embeddingCfg, retrievalCfg, embedder, log }) {
	let plugin, timer, controller, pending;
	let snapshot, model, warmFailed = false;
	let active = new Map();

	function reset() {
		clearInterval(timer);
		controller?.abort();
		controller = pending = plugin = snapshot = model = undefined;
		active = new Map();
		warmFailed = false;
	}

	function reconcile() {
		if (!plugin) return;
		const packs = loadPacks(plugin.dir);
		const cfg = embeddingCfg();
		const meta = readVecMeta(db);
		const available = usable(cfg, meta) && retrievalCfg().topK !== 0;
		const current = available ? profile(cfg, meta) : null;
		if (packs === snapshot && model === current) return;
		const next = new Map();
		if (available) {
			const retained = new Set();
			for (const row of packs.rows) {
				if (row.kind === 'taboo' || row.kind === 'preference') continue;
				const text = vectorText(row.item);
				const id = prefix + digest(current + '\n' + text);
				// Disabled/shadowed entries can reuse the same vector if restored.
				retained.add(id);
				if (!row.effective) continue;
				const prior = active.get(row.key);
				const vector = prior?.id === id ? prior.vector : readVector(db, id, meta.dim);
				next.set(row.key, { id, text, vector });
			}
			db.prepare("DELETE FROM kv WHERE key GLOB 'quirk.vec.*' AND key NOT IN (SELECT value FROM json_each(?))")
				.run(JSON.stringify([...retained]));
		}
		snapshot = packs;
		model = current;
		active = next;
		warmFailed = false;
	}

	async function warm(signal) {
		while (!signal.aborted && model) {
			const gaps = new Map();
			for (const row of active.values()) {
				if (!row.vector) gaps.set(row.id, row.text);
				if (gaps.size === 32) break;
			}
			if (!gaps.size) return;
			const requested = model;
			const { writeTimeoutMs = 10_000 } = embeddingCfg();
			const result = await embedder.embedDetailed([...gaps.values()], { timeoutMs: writeTimeoutMs, signal });
			if (signal.aborted) return;
			reconcile();
			if (model !== requested) continue;
			const dim = readVecMeta(db)?.dim;
			if (!result.ok || result.vectors?.length !== gaps.size) return fault();
			let incomplete = false;
			const keys = [...gaps.keys()];
			const remaining = new Map();
			for (const item of active.values()) if (gaps.has(item.id)) {
				if (!remaining.has(item.id)) remaining.set(item.id, []);
				remaining.get(item.id).push(item);
			}
			for (const [idx, values] of result.vectors.entries()) {
				const id = keys[idx];
				const current = remaining.get(id);
				// A late reply cannot resurrect deleted content or a stale model.
				if (!current) continue;
				if (values?.length !== dim || !values.every(Number.isFinite) || !values.some(Boolean)) {
					incomplete = true;
					continue;
				}
				const blob = normalizeToBlob(values);
				setKv(db, id, blob.toString('base64'));
				for (const row of current) row.vector = blobToF32(blob);
			}
			if (incomplete) return fault();
			warmFailed = false;
		}
	}

	function fault() {
		if (!warmFailed) log?.('warn', '[quirk-pack] 部分词条向量暂不可用，未就绪的词条继续使用关键词');
		warmFailed = true;
	}

	// Enqueue once on a catalog/config change. Retry unavailable services on
	// the background tick, never once per message or once per panel read.
	function sync(retry = false) {
		if (!plugin) return;
		try {
			reconcile();
			if (controller && !pending && (retry || !warmFailed) && [...active.values()].some(row => !row.vector)) {
				const signal = controller.signal;
				pending = Promise.resolve().then(() => {
					if (!signal.aborted) reconcile();
					return warm(signal);
				}).catch(() => { if (!signal.aborted) fault(); })
					.finally(() => { if (!signal.aborted) pending = undefined; });
			}
			return pending;
		} catch {
			// Failure to read the current catalog or model invalidates all scores.
			// A failed background request only pauses work on missing vectors.
			snapshot = model = undefined;
			active.clear();
			fault();
		}
	}

	function rank({ qf32, meta }) {
		if (!plugin || !qf32 || !meta) return;
		try {
			// No disk reads, writes or model calls on the query path. The caller
			// rechecks the catalog revision and model before exposing a hint.
			const cfg = embeddingCfg();
			if (!model || !usable(cfg, meta) ||
				meta.dim !== qf32.length || model !== profile(cfg, meta)) return;
			const scores = [];
			for (const [key, { vector }] of active) if (vector) {
				let score = 0;
				for (let i = 0; i < qf32.length; i++) score += qf32[i] * vector[i];
				if (score >= 0.5) scores.push({ key, score });
			}
			if (scores.length) return { revision: snapshot.revision, model, scores: scores.sort((a, b) => b.score - a.score) };
		} catch { fault(); }
	}

	return {
		get dir() { return plugin?.dir; },
		mount(dir, render, onDelivery) {
			reset();
			const owner = plugin = { dir, render, onDelivery };
			controller = new AbortController();
			void sync();
			timer = setInterval(() => { void sync(true); }, 30_000);
			timer.unref?.();
			return () => { if (owner === plugin) reset(); };
		},
		sync, rank, close: reset,
		delivered(sessionId, text, origin) {
			// Bookkeeping must never turn an acknowledged send into a retry.
			try { if (sessionId && text) plugin?.onDelivery?.(sessionId, text, origin); }
			catch { log?.('warn', '[quirk-pack] 已发送，词包冷却记录失败'); }
		},
		context(arg, candidate) {
			if (!plugin) return;
			// The next turn notices external file edits before the timer does.
			void sync();
			const packs = snapshot ?? loadPacks(plugin.dir);
			const valid = candidate && snapshot && model && candidate.revision === packs.revision && candidate.model === model &&
				!arg.signal?.aborted;
			return { entries: packs.entries, hints: plugin.render(arg, packs, valid ? candidate.scores : []) };
		},
		status(key) {
			if (!plugin || !model) return 'keywords';
			const item = active.get(key);
			return !item ? 'keywords' : item.vector ? 'ready' : warmFailed ? 'unavailable' : 'building';
		}
	};
}

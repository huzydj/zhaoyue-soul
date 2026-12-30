import { civilDate as dayKey, shiftDate } from './civil-time.js';
import { modelIdentifier } from './model-catalog.js';
import { getKv, setKv } from './storage/kv.js';

const KEEP_DAYS = 35;

// Daily estimates for this instance, not a provider settlement calendar.

/** 粗估 token：中文约 1 字 1 token，其余约 4 字符 1 token。 */
export function estimateTokens(text) {
	const s = String(text ?? '');
	let cjk = 0;
	for (const ch of s) if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk++;
	return Math.ceil(cjk + (s.length - cjk) / 4);
}

export class ModelUsage {
	#last = new Map();

	lastCall(feature, task) {
		return this.#last.get(task ? 'task/' + task : 'feature/' + feature);
	}

	constructor({ db, getConfig, log }) {
		Object.assign(this, { db, getConfig, log });
	}

	record(feature, task, route, model, { inputTokens, outputTokens, estimated, failed }) {
		try {
			// Keep only the last observed result, separately from persisted totals.
			const modelId = route === 'siwc' && typeof model === 'string' ? model.replace(/^siwc\//, '') : model;
			const last = Object.freeze({ route, at: Date.now(), failed,
				...(modelIdentifier(modelId) ? { model: modelId } : {}) });
			this.#last.set('feature/' + feature, last);
			if (task) this.#last.set('task/' + task, last);
			const key = `usage.${dayKey(Date.now())}`;
			const day = getKv(this.db, key, {}) ?? {};
			const f = day[feature] ?? { calls: 0, failed: 0, in: 0, out: 0, estimated: 0, models: {} };
			f.calls++;
			if (failed) f.failed++;
			if (estimated) f.estimated++;
			f.in += inputTokens; f.out += outputTokens;
			const m = Object.hasOwn(f.models, model) ? f.models[model] : { calls: 0, in: 0, out: 0 };
			m.calls++; m.in += inputTokens; m.out += outputTokens;
			f.models[model] = m;
			f.tasks ??= {};
			const id = task ?? feature;
			const item = f.tasks[id] ?? { api: 0, siwc: 0, failed: 0 };
			item[route]++;
			if (failed) item.failed++;
			f.tasks[id] = item;
			day[feature] = f;
			setKv(this.db, key, day);
			const days = getKv(this.db, 'usage.days', []) ?? [];
			const today = key.slice(6);
			if (!days.includes(today)) {
				days.push(today);
				days.sort();
				for (const old of days.splice(0, Math.max(0, days.length - KEEP_DAYS))) this.db.prepare('DELETE FROM kv WHERE key = ?').run(`usage.${old}`);
				setKv(this.db, 'usage.days', days);
			}
		} catch (error) {
			this.log('warn', `[fish-soul] 记用量失败：${String(error instanceof Error ? error.message : error)}`);
		}
	}

	/**
	 * 最近 n 天的用量：按功能、按模型汇总，按单价估花费（元）。
	 * @param {number} days
	 */
	usage(days = 7) {
		const prices = this.getConfig().modelPrices ?? {};
		const cost = (model, inTok, outTok) => {
			const p = prices[model];
			if (!p) return null;
			return (inTok * (Number(p.in) || 0) + outTok * (Number(p.out) || 0)) / 1e6;
		};
		const byFeature = {};
		const byModel = Object.create(null);
		const byTask = {};
		const daily = [];
		const today = dayKey(Date.now());
		for (let i = days - 1; i >= 0; i--) {
			const d = shiftDate(today, -i);
			const day = getKv(this.db, `usage.${d}`, {}) ?? {};
			let calls = 0; let tokens = 0; let dayCost = 0;
			for (const [feature, f] of Object.entries(day)) {
				const bf = byFeature[feature] ?? { calls: 0, failed: 0, in: 0, out: 0, estimated: 0, cost: 0 };
				bf.calls += f.calls; bf.failed += f.failed; bf.in += f.in; bf.out += f.out; bf.estimated += f.estimated ?? 0;
				for (const [task, counts] of Object.entries(f.tasks ?? {})) {
					const t = byTask[task] ??= { api: 0, siwc: 0, failed: 0 };
					t.api += counts.api; t.siwc += counts.siwc; t.failed += counts.failed;
				}
				for (const [model, m] of Object.entries(f.models ?? {})) {
					const bm = byModel[model] ?? { calls: 0, in: 0, out: 0, cost: null };
					bm.calls += m.calls; bm.in += m.in; bm.out += m.out;
					const c = cost(model, m.in, m.out);
					if (c !== null) { bm.cost = (bm.cost ?? 0) + c; bf.cost += c; dayCost += c; }
					byModel[model] = bm;
				}
				byFeature[feature] = bf;
				calls += f.calls; tokens += f.in + f.out;
			}
			daily.push({ day: d, calls, tokens, cost: dayCost });
		}
		const total = Object.values(byFeature).reduce((s, f) => ({ calls: s.calls + f.calls, in: s.in + f.in, out: s.out + f.out, cost: s.cost + f.cost }), { calls: 0, in: 0, out: 0, cost: 0 });
		return { days, byFeature, byTask, byModel, daily, total, prices };
	}
}

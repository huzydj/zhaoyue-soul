import { createInterface } from 'node:readline';
import { shadowTag } from './qq-shadow.js';

const outcomes = ['ok', 'busy', 'cold', 'quota', 'unavailable', 'timeout', 'invalid', 'error', 'cancelled'];
const gaps = ['single', 'short', 'mid', 'late', 'over', 'changed', 'recall'];
const counts = keys => Object.fromEntries(keys.map(k => [k, 0]));

export async function shadowReport(lines) {
	const result = counts(outcomes), gap = counts(gaps), latency = [];
	const strategies = [];
	for (const ms of [3000, 3600]) for (const policy of ['all', 'rule', 'model']) {
		strategies.push({ ms, policy, suggested: 0, wouldAdvance: 0, splits: 0, savedMs: 0 });
	}
	for await (const line of lines) {
		const i = line.indexOf(shadowTag);
		if (i < 0) continue;
		let r;
		try { r = JSON.parse(line.slice(i + shadowTag.length)); } catch { continue; }
		if (r?.v !== 1 || !gaps.includes(r.gap) || !outcomes.includes(r.result) ||
			![0, 1].includes(r.rule) || ![0, 1].includes(r.early) ||
			(r.result === 'ok' ? !(Number.isSafeInteger(r.ms) && r.ms >= 0 && r.ms <= 900) : r.early)) continue;
		result[r.result]++;
		gap[r.gap]++;
		if (r.result === 'ok') latency.push(r.ms);
		if (['recall', 'changed', 'over'].includes(r.gap)) continue;
		for (const s of strategies) {
			if (s.policy === 'rule' && !r.rule || s.policy === 'model' && !r.early) continue;
			s.suggested++;
			if (r.gap === 'single') s.savedMs += 4500 - s.ms;
			else if (r.gap === 'late' || r.gap === 'mid' && s.ms === 3000) s.splits++;
			else continue; // Second message was already queued by the projected deadline.
			s.wouldAdvance++;
		}
	}
	latency.sort((a, b) => a - b);
	const p = n => latency[Math.ceil(n * latency.length) - 1] ?? null;
	const evaluated = gap.single + gap.short + gap.mid + gap.late;
	for (const s of strategies) {
		s.avgSingleSavedMs = gap.single ? Math.round(s.savedMs / gap.single) : null;
		s.avgCandidateSavedMs = evaluated ? Math.round(s.savedMs / evaluated) : null;
	}
	return { result, gap, validMs: { p50: p(0.5), p95: p(0.95) }, evaluated, strategies };
}

if (import.meta.main) {
	const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
	console.log(JSON.stringify(await shadowReport(lines), null, 2));
}

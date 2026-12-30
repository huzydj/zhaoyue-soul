// Real-time, anonymous owner-channel telemetry. Only fixed enums and bounded
// non-negative integers may leave this module. Never log message text, IDs,
// tool arguments, session identifiers, or raw errors.
import { deliveryCounts, timingTag as qqTimingTag } from './qq-timing.js';
export const ownerMetricTag = '[fish-owner-metric] ';

const channels = new Set(['web', 'qq', 'desktop', 'room', 'bili']);
const routes = new Set(['siwc', 'api', 'acp', 'other']);
const models = new Set(['gpt-6.3-astra', 'gpt-6.2-sol', 'deepseek-flash', 'other']);
const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const whole = n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000;
const epochMs = n => Number.isSafeInteger(n) && n >= 1_600_000_000_000 && n <= 4_102_444_800_000;
const pct = (a, b) => b > 0 ? Math.round(10000 * a / b) / 100 : null;

const transportReasons = new Map([
	['ws-full', new Set(['cold-connection', 'no-baseline', 'unconfirmed-response', 'settings-changed',
		'prefix-changed', 'previous-response-missing'])],
	['ws-incremental', new Set(['continued'])],
	['http', new Set(['websocket-disabled', 'independent-call'])],
	['http-fallback', new Set(['ws-cooldown', 'socket-fallback', 'connection-limit'])],
]);

export function ownerTransport({ transport, transportReason, firstDifference } = {}) {
	const reasons = transportReasons.get(transport);
	const reason = reasons?.has(transportReason) ? transportReason : null;
	return {
		transport: reasons ? transport : null,
		transportReason: reason,
		firstDifference: reason === 'prefix-changed' && whole(firstDifference) ? firstDifference : null,
	};
}

const projectionFields = ['imagesDropped', 'snapshotsRetired', 'documentsCollapsed', 'documentsRestored'];
export function ownerProjection(fields) {
	const counts = {};
	for (const key of projectionFields) {
		const value = fields?.[key];
		counts[key] = whole(value) ? value : null;
	}
	return counts;
}

// Only the last actual send of the current attempt belongs to the assistant
// message. The session key never leaves this process or enters the payload.
const wires = new Map();
export function noteOwnerSiwcWire(sessionId, delta, fields) {
	if (!sessionId) return;
	const key = String(sessionId);
	const wire = { delta: delta ? 1 : 0, ...ownerTransport(fields), ...ownerProjection(fields) };
	wires.set(key, { wire, at: Date.now() });
	if (wires.size > 64) wires.delete(wires.keys().next().value);
}
export function consumeOwnerSiwcWire(sessionId) {
	if (!sessionId) return null;
	const key = String(sessionId);
	const entry = wires.get(key);
	wires.delete(key);
	if (!entry || Date.now() - entry.at > 300_000) return null;
	return entry.wire;
}
export function consumeOwnerSiwcDelta(sessionId) {
	return consumeOwnerSiwcWire(sessionId)?.delta ?? null;
}

function wireFields(fields) {
	const siwc = fields.route === 'siwc' ? fields : undefined;
	const delta = siwc?.delta === 0 || siwc?.delta === 1 ? siwc.delta : null;
	return { delta, ...ownerTransport(siwc), ...ownerProjection(siwc) };
}

export function normalizeRoute(provider) {
	if (provider === 'chatgpt-siwc') return 'siwc';
	if (provider === 'openai') return 'api';
	if (provider === 'antigravity-acp') return 'acp';
	return 'other';
}

export function normalizeModel(model) {
	return models.has(model) ? model : 'other';
}

export function normalizeEffort(effort) {
	return efforts.has(effort) ? effort : null;
}

export function emitOwnerStep(fields, emit = console.info) {
	try {
		if (!fields || !channels.has(fields.channel)) return;
		const payload = {
			v: 1,
			at: epochMs(fields.at) ? fields.at : Date.now(),
			channel: fields.channel,
			route: routes.has(fields.route) ? fields.route : 'other',
			model: normalizeModel(fields.model),
			effort: normalizeEffort(fields.effort),
			step: whole(fields.step) && fields.step >= 1 ? fields.step : 1,
			first: fields.first ? 1 : 0,
			ms: whole(fields.ms) ? fields.ms : null,
			firstTextMs: whole(fields.firstTextMs) ? fields.firstTextMs : null,
			input: whole(fields.input) ? fields.input : null,
			read: whole(fields.read) ? fields.read : null,
			write: whole(fields.write) ? fields.write : null,
			...wireFields(fields),
			tools: whole(fields.tools) ? fields.tools : 0,
			calls: whole(fields.calls) ? fields.calls : 0,
			errors: whole(fields.errors) ? fields.errors : 0,
			batchMs: whole(fields.batchMs) ? fields.batchMs : null,
			recallMs: whole(fields.recallMs) ? fields.recallMs : null,
		};
		emit(ownerMetricTag + JSON.stringify(payload));
	} catch { /* Telemetry must never affect chat delivery. */ }
}

function distribution(values) {
	const a = values.filter(whole).sort((x, y) => x - y);
	const n = a.length;
	return { n, p50: n ? Math.round((a[(n - 1) >> 1] + a[n >> 1]) / 2) : null, p95: n ? Math.round(a[Math.ceil(n * 0.95) - 1]) : null };
}

function summarizeRows(rows) {
	let firstSteps = 0, usageCalls = 0, cacheHits = 0, inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0;
	let deltaSteps = 0, deltaHits = 0, toolCalls = 0, toolResultErrors = 0;
	let transportSteps = 0;
	const projection = ownerProjection();
	const transportCounts = {}, reasons = {};
	const firstTexts = [], steps = [];
	for (const r of rows) {
		if (r.first) firstSteps++;
		if (r.metered) {
			usageCalls++;
			if (r.read > 0) cacheHits++;
			inputTokens += r.input;
			cacheReadTokens += r.read;
			cacheWriteTokens += r.write;
		}
		if (r.delta !== null) {
			deltaSteps++;
			if (r.delta === 1) deltaHits++;
		}
		if (r.transport) {
			transportSteps++;
			transportCounts[r.transport] = (transportCounts[r.transport] ?? 0) + 1;
			if (r.transportReason) reasons[r.transportReason] = (reasons[r.transportReason] ?? 0) + 1;
		}
		for (const key of projectionFields) {
			if (r[key] !== null) projection[key] = (projection[key] ?? 0) + r[key];
		}
		toolCalls += r.calls;
		toolResultErrors += r.errors;
		if (r.firstTextMs !== null) firstTexts.push(r.firstTextMs);
		if (r.ms !== null) steps.push(r.ms);
	}
	const ft = distribution(firstTexts);
	return {
		calls: rows.length,
		firstSteps,
		usageCalls,
		cacheHits,
		inputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		cacheReadPct: pct(cacheReadTokens, inputTokens),
		deltaSteps,
		deltaHits,
		deltaPct: pct(deltaHits, deltaSteps),
		transportSteps, transportCounts, transportReasons: reasons, ...projection,
		firstTextMs: ft.n ? ft.p50 : null,
		firstText: ft.n ? ft : null,
		stepMs: distribution(steps),
		toolCalls,
		toolResultErrors,
	};
}

export function ownerLiveSummary(lines, { maxRecent = 12 } = {}) {
	const rows = [];
	let invalid = 0;
	for (const line of lines) {
		const idx = typeof line === 'string' ? line.indexOf(ownerMetricTag) : -1;
		if (idx < 0) continue;
		let e;
		try { e = JSON.parse(line.slice(idx + ownerMetricTag.length)); } catch { invalid++; continue; }
		if (e?.v !== 1 || !epochMs(e.at) || !channels.has(e.channel) || !routes.has(e.route) || !models.has(e.model) ||
			(e.effort !== null && e.effort !== undefined && !efforts.has(e.effort)) ||
			!whole(e.step) || e.step < 1 || (e.first !== 0 && e.first !== 1) ||
			!whole(e.tools) || !whole(e.calls) || !whole(e.errors) || e.errors > e.calls) {
			invalid++;
			continue;
		}
		const metered = [e.input, e.read, e.write].every(whole) && e.input > 0 && e.read + e.write <= e.input;
		// SIWC may report input_tokens without cached_tokens. Keep the input
		// count for that step but exclude it from both sides of the cache ratio.
		const inputOnly = e.route === 'siwc' && whole(e.input) && e.input > 0 && e.read == null &&
			(e.write == null || (whole(e.write) && e.write <= e.input));
		if (!metered && !inputOnly && [e.input, e.read, e.write].some(v => v != null)) {
			invalid++;
			continue;
		}
		const ms = whole(e.ms) ? e.ms : null;
		const firstTextMs = whole(e.firstTextMs) && (ms === null || e.firstTextMs <= ms) ? e.firstTextMs : null;
		const batchMs = whole(e.batchMs) ? e.batchMs : null;
		const recallMs = whole(e.recallMs) ? e.recallMs : null;
		rows.push({
			at: e.at, channel: e.channel, route: e.route, model: e.model, effort: e.effort ?? null,
			step: e.step, first: e.first, ms, firstTextMs,
			metered, input: metered || inputOnly ? e.input : null, read: metered ? e.read : null, write: metered ? e.write : null,
			cacheReadPct: metered ? pct(e.read, e.input) : null,
			...wireFields(e),
			tools: e.tools, calls: e.calls, errors: e.errors, batchMs, recallMs,
		});
	}
	const recent = rows.slice(-maxRecent).reverse().map(({ metered: _m, write: _w, ...item }) => item);
	return {
		total: summarizeRows(rows),
		byChannel: Object.fromEntries([...channels].map(c => [c, summarizeRows(rows.filter(r => r.channel === c))])),
		byPhase: {
			first: summarizeRows(rows.filter(r => r.first === 1)),
			next: summarizeRows(rows.filter(r => r.first === 0)),
		},
		recent,
		invalid,
	};
}

// Parse recent [fish-qq-timing] lines into the same bounded summary shape used by overview.
export function qqTimingLiveSummary(lines) {
	const rows = [];
	for (const line of lines) {
		const idx = typeof line === 'string' ? line.indexOf(qqTimingTag) : -1;
		if (idx < 0) continue;
		let e;
		try { e = JSON.parse(line.slice(idx + qqTimingTag.length)); } catch { continue; }
		if (!e || !whole(e.n) || e.n < 1 || !whole(e.steps)) continue;
		rows.push(e);
	}
	const clean = rows.filter(r => r.continued == null && r.steps >= 1 && whole(r.first) &&
		whole(r.last) && whole(r.done) && r.first >= r.last && r.first <= r.done);
	const dur = (to, from) => distribution(clean.flatMap(r =>
		whole(r[to]) && whole(r[from]) && r[to] >= r[from] && r[to] <= r.done ? [r[to] - r[from]] : []));
	const ready = rows.filter(r => whole(r.embedPreMs));
	const batch = dur('flush', 'last');
	const recall = dur('recallEnd', 'recall');
	const receipt = distribution(clean.map(r => r.first - r.last));
	return {
		settled: rows.length,
		...deliveryCounts(rows),
		failed: rows.filter(r => r.outcome === 'failed').length,
		precomputed: ready.length,
		reused: ready.filter(r => r.embedPreHit === 1).length,
		short: rows.filter(r => r.n === 1 && [1200, 1500].includes(r.quickMs)).length,
		follow: rows.filter(r => r.quickFollow === 1).length,
		batch: batch.n ? batch : null,
		recall: recall.n ? recall : null,
		receipt: receipt.n ? receipt : null,
	};
}

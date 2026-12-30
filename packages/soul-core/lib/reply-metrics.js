import { consumeOwnerSiwcWire, emitOwnerStep, normalizeModel, normalizeRoute } from './owner-metric.js';

// All metrics are tied to a single turn. Tool errors can arrive between the
// assistant message and step/end, so emit the previous step on the boundary.
function flush(st) {
	if (st.metricPending) emitOwnerStep(st.metricPending);
	st.metricPending = undefined;
}

export function noteReplyMetric(st, event, sessionId) {
	const d = event.data ?? {};
	switch (event.type) {
		case 'request/header':
			st.metricHeader = d.header;
			break;
		case 'step/start':
			consumeOwnerSiwcWire(sessionId);
			st.metricStepStart = Number.isFinite(event.time) ? event.time : Date.now();
			st.metricStep = Number.isSafeInteger(d.step) && d.step >= 1 ? d.step : (st.metricStep ?? 0) + 1;
			break;
		case 'assistant/attempt':
			// A failed or retried attempt never owns the next model's reply.
			consumeOwnerSiwcWire(sessionId);
			break;
		case 'tool/result':
			if (d.message?.isError && st.metricPending) st.metricPending.errors++;
			break;
		case 'step/end':
		case 'turn/end':
			consumeOwnerSiwcWire(sessionId);
			flush(st);
			break;
	}
}

// DSH can omit request/header when the previous header is still in force.
// Read its incremental fold only for metrics, without replaying the session.
function reusedHeader(session) {
	try { return session.requestHeader?.(); }
	catch { return undefined; }
}

export function measureReply(session, st, event, calls) {
	const d = event.data;
	const wire = consumeOwnerSiwcWire(session.id);
	if (d?.interrupted) { st.metricPending = undefined; return; }
	if (!d || !st.metricChannel || st.foreignMixed || st.proactive) return;
	const src = d.message?.source;
	const hdr = st.metricHeader ?? reusedHeader(session);
	const cfg = hdr?.config;
	const sameModel = src?.provider && src?.model && cfg?.provider === src.provider && cfg.model === src.model;
	// An explicit header describes this turn's tools even on fallback. Never
	// borrow tools or effort from a different model's previous header.
	const tools = (st.metricHeader || sameModel) ? hdr?.tools : undefined;
	const at = Number.isFinite(event.time) ? event.time : Date.now();
	const step = Number.isSafeInteger(d.step) && d.step >= 1 ? d.step : (st.metricStep ?? 1);
	const start = st.metricStepStart;
	const ms = Number.isFinite(start) && at >= start ? Math.round(at - start) : null;
	const firstChunk = d.stream?.find?.(c => c.type === 'text-chunks')?.time0;
	const firstTextMs = Number.isFinite(start) && Number.isFinite(firstChunk) && firstChunk >= start && firstChunk <= at
		? Math.round(firstChunk - start) : null;
	const u = d.usage;
	const route = normalizeRoute(src?.provider);
	const read = u?.cacheReadTokens ?? (route === 'siwc' ? null : 0);
	const write = u?.cacheWriteTokens ?? 0;
	const input = Number.isSafeInteger(u?.inputTokens) && Number.isSafeInteger(read ?? 0) && Number.isSafeInteger(write)
		? u.inputTokens + (read ?? 0) + write : null;
	const tv = st.metricChannel === 'qq' && step === 1 ? st.qqTiming?.values : null;
	const batchMs = tv && Number.isSafeInteger(tv.flush) && Number.isSafeInteger(tv.last) && tv.flush >= tv.last ? tv.flush - tv.last : null;
	const recallMs = tv && Number.isSafeInteger(tv.recallEnd) && Number.isSafeInteger(tv.recall) && tv.recallEnd >= tv.recall ? tv.recallEnd - tv.recall : null;
	flush(st);
	st.metricPending = {
		at, channel: st.metricChannel, route,
		model: normalizeModel(src?.model),
		effort: sameModel ? cfg.reasoningEffort : null,
		step, first: step === 1 ? 1 : 0, ms, firstTextMs,
		input, read: input === null ? null : read, write: input === null ? null : write,
		...(route === 'siwc' && wire ? wire : { delta: null }), tools: Array.isArray(tools) ? tools.length : 0,
		calls, errors: 0, batchMs, recallMs
	};
}

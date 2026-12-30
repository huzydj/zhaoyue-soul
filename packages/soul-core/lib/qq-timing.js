// Use a process-local payload id only until inbox claim. Never attach timing
// metadata to DSH messages, conversations, prompts or outbox payloads.
const pending = new Map();
const bySignal = new WeakMap();
export const timingFor = signal => bySignal.get(signal);
export const timingTag = '[fish-qq-timing] ';
// Only count what the transport reported. A resumed draft is context for the
// next response, never a receipt for another outgoing message.
export function deliveryCounts(rows) {
	const valid = n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000;
	const parts = key => rows.reduce((total, row) => total + (valid(row[key]) ? row[key] : 0), 0);
	return {
		partial: rows.filter(r => r.outcome === 'partial').length,
		interrupted: rows.filter(r => valid(r.interrupted)).length,
		resumed: rows.filter(r => r.resumed === 1).length,
		confirmedParts: parts('confirmedParts'), deferredParts: parts('deferredParts'),
		queuedParts: parts('queuedParts'), unknownParts: parts('unknownParts')
	};
}
const marks = new Set(('last queued flush dispatch claim recall vectorEnd vectorFallback searchEnd recallEnd preStep step request catalog catalogEnd warmHit warmJoin gate gateEnd ' +
	'prepared stream firstChunk firstText modelEnd turnEnd progress send first done continued queuedOut interrupted dispatchFailed ' +
	'pressure pressureEnd pressureConnection pressureConnectionEnd pressureCatalog pressureCatalogEnd').split(' '));

export class QqTiming {
	constructor(start, count, now = () => performance.now()) {
		this.now = now;
		this.start = start;
		this.values = { n: count, steps: 0, renders: 0, renderMs: 0 };
	}
	mark(name, at = this.now()) {
		if (marks.has(name)) this.values[name] ??= Math.round(at - this.start);
	}
	render(ms) {
		this.values.renders++;
		this.values.renderMs += Math.round(ms);
	}
	bind(signal) {
		if (signal) bySignal.set(signal, this);
	}
	open(id) {
		this.mark('dispatch');
		this.pendingId = id;
		pending.set(id, this);
		if (pending.size > 64) pending.delete(pending.keys().next().value);
	}
	dispatchFailed() {
		if (this.claimed) return;
		if (pending.get(this.pendingId) === this) pending.delete(this.pendingId);
		this.mark('dispatchFailed');
		this.close(false);
	}
	static claim(id, st) {
		const trace = pending.get(id);
		if (!trace) return;
		pending.delete(id);
		trace.claimed = true;
		delete trace.pendingId;
		if (st.qqTiming) {
			if (trace.values.quickFollow) st.qqTiming.values.quickFollow = 1;
			if (trace.values.typingHeld) st.qqTiming.values.typingHeld = 1;
			if (trace.values.typingFollow) st.qqTiming.values.typingFollow = 1;
			return st.qqTiming.mark('continued');
		}
		st.qqTiming = trace;
		trace.mark('claim');
	}
	event(type, data) {
		if (type === 'step/start') {
			this.values.steps++;
			this.mark('step');
		}
		if (type === 'assistant/message' && this.values.steps === 1) {
			this.mark('modelEnd');
			const provider = data.message?.source?.provider;
			this.values.route = provider === 'chatgpt-siwc' ? 'siwc' : provider === 'openai' ? 'api' : 'other';
			const u = data.usage;
			if (Number.isSafeInteger(u?.inputTokens)) {
				this.values.cached = u.cacheReadTokens ?? 0;
				this.values.input = u.inputTokens + this.values.cached + (u.cacheWriteTokens ?? 0);
			}
		}
		if (type === 'turn/end') this.mark('turnEnd');
	}
	close(ok, emit = console.info) {
		if (this.closed) return;
		this.closed = true;
		this.mark('done');
		const v = this.values;
		if (v.first != null) v.outcome = ok && v.interrupted == null && v.queuedOut == null ? 'sent' : 'partial';
		else if (v.unknownParts) v.outcome = 'unknown';
		else if (v.queuedOut != null) v.outcome = 'queued';
		else v.outcome = ok || v.deferredParts ? 'unsent' : 'failed';
		// Emit only known labels and numeric measurements, including on error.
		try {
			emit(timingTag + JSON.stringify(v, (k, x) =>
				!k || k === 'route' || k === 'outcome' || Number.isSafeInteger(x) ? x : undefined));
		} catch { /* Logging must never interfere with delivery. */ }
	}
}

export function batchTiming(items, bge) {
	if (process.env.FISH_QQ_TIMING === '0' || !items.length || !items.every(i => Number.isFinite(i.received))) return;
	const times = items.map(i => i.received);
	const trace = new QqTiming(Math.min(...times), times.length);
	trace.mark('last', Math.max(...times));
	trace.mark('queued', items[0].queuedAt);
	times.sort((a,b) => a-b);
	trace.values.maxGap = Math.round(Math.max(0, ...times.slice(1).map((t,i) => t-times[i])));
	if (bge?.started) trace.values.bgeLoaded = Number(bge.ready === true);
	if (bge?.resident) trace.values.bgeResident = 1;
	trace.mark('flush');
	return trace;
}

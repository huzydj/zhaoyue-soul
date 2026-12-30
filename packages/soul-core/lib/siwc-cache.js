import { siwcQuestions, withBreakpoints } from './sol-cache.js';
import { timingFor } from './qq-timing.js';
import { noteOwnerSiwcWire, ownerProjection, ownerTransport } from './owner-metric.js';

// DSH reuses a signal across retries and tool steps. Each prepared owner
// request replaces the previous counts, including observed zeros.
const projections = new WeakMap();
export function noteOwnerProjection(signal, counts) {
	if (signal && !signal.aborted) projections.set(signal, ownerProjection(counts));
}

// DSH can replace options during projection. Keep no plan on the caller's
// messages or session. This is a hint only, never an authorization ticket.
const plans = new WeakMap();
export function stageSiwcPrefix(options, session, turn, owner, channel, onCommitted) {
	const { signal, sessionId, model, reasoningEffort, messages } = options;
	// protectedStream verified the current owner and the channel. The key is
	// independent of the text projection and must also work for visual turns.
	if (!['qq', 'bili', 'web', 'room', 'desktop-pet'].includes(channel) ||
		options.provider !== 'chatgpt-siwc' || !model || options.purpose !== undefined ||
		!signal || signal.aborted || !sessionId || sessionId !== session?.id) return;
	let plan;
	if (process.env.FISH_SIWC_BREAKPOINTS === '1') {
		const allowedModels = String(process.env.FISH_SIWC_BREAKPOINTS_MODELS ?? '').split(',').map(s => s.trim()).filter(Boolean);
		if (allowedModels.length ? allowedModels.includes(model) : /(?:^|[-_/])sol(?:$|[-_/])/i.test(model)) {
			try { plan = siwcQuestions(messages, session, turn, owner); }
			catch { /* Unsupported projections still use the ordinary session key. */ }
		}
	}
	const entry = { sessionId, model, reasoningEffort, plan, onCommitted };
	plans.set(signal, entry);
	return () => { if (plans.get(signal) === entry) plans.delete(signal); };
}

// The adapter asks only after validating the current connection and consuming
// the one-step ticket. Its wire session hash includes the grant, session and model.
export function siwcCacheHints(options, _connection, wireSession) {
	const { signal, sessionId, model, reasoningEffort } = options;
	if (options.purpose === 'fish-bg') {
		if (sessionId && !signal?.aborted && /^[0-9a-f]{64}$/.test(wireSession)) {
			return { cacheOptions: { cacheKey: wireSession } };
		}
		return;
	}
	const entry = plans.get(signal);
	const trace = timingFor(signal);
	const eligible = entry && entry.model === model && entry.sessionId === sessionId &&
		entry.reasoningEffort === reasoningEffort && options.provider === 'chatgpt-siwc' &&
		options.purpose === undefined && !signal.aborted &&
		/^[0-9a-f]{64}$/.test(wireSession);
	if (!eligible && !trace && !sessionId) return;
	const observe = sessionId && !options.purpose;
	const projection = observe ? projections.get(signal) : undefined;
	if (observe) projections.delete(signal);
	let transport;
	return {
		// A provider error can carry output but no valid usage chunk. Block
		// the owner's model fallback without inventing token counts.
		onCommitted: eligible ? entry.onCommitted : undefined,
		decorateFull: eligible ? body => {
			if (signal.aborted || plans.get(signal) !== entry || body.previous_response_id || body.prompt_cache_key) return body;
			const keyed = { ...body, prompt_cache_key: wireSession };
			return entry.plan ? withBreakpoints(keyed, entry.plan) : keyed;
		} : undefined,
		onDecision({ mode, reason, firstDifference }) {
			if (observe) transport = ownerTransport({ transport: mode, transportReason: reason, firstDifference });
		},
		onWire(body, enabled) {
			if (observe && !signal?.aborted) {
				noteOwnerSiwcWire(sessionId, !!body.previous_response_id, { ...transport, ...projection });
			}
			const v = trace?.values;
			if (!v || v.steps !== 1) return;
			v.siwcSends = (v.siwcSends ?? 0) + 1;
			v.siwcDelta = Number(!!body.previous_response_id);
			v.siwcBlocked = Number(!!eligible && !enabled);
			v.siwcKeyed = Number(!!body.prompt_cache_key);
			v.siwcMarks = body.input.filter(item =>
				item?.content?.[0]?.prompt_cache_breakpoint?.mode === 'explicit').length;
		},
		onPrefixRejected(keyRejected) {
			if (trace?.values.steps === 1) {
				trace.values.siwcRejected = 1;
				trace.values.siwcKeyRejected = Number(keyRejected);
			}
		}
	};
}

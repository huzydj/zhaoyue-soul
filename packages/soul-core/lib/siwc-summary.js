// Shared by the compactor and the DSH stream handler. Importing this contract
// does not install a router or load the gateway's turn/permission services.
const subscription = 'chatgpt-siwc';

export function mayFallback(failure) {
	if (failure?.status === 403) return false;
	return ['QUOTA', 'AUTH', 'SIWC_MODEL_UNAVAILABLE', 'SIWC_GATE_CLOSED'].includes(failure?.code) ||
		(failure?.code === 'SIWC_PROVIDER_ERROR' &&
			/\bsubscription_sharing_usage_(?:limit_exceeded|unavailable)\b/.test(failure.message));
}

export function denied(code = 'SIWC_DENIED', message = '本次请求未获准使用 ChatGPT 订阅。') {
	return { type: 'finish', reason: { kind: 'error', failure: { code, message } } };
}

// Only the caller's signal describes a timeout or cancellation. The adapter's
// combined signal also fires on grant revocation. DSH persists the message in
// compaction/end, so never include the caller's reason or a transport error.
export function summaryDenied(signal, started = true) {
	if (!signal.aborted) return denied();
	if (signal.reason?.name === 'TimeoutError') return denied('SIWC_COMPACTION_TIMEOUT', 'ChatGPT 订阅摘要超时。');
	return denied(started ? 'SIWC_COMPACTION_CANCELLED' : 'SIWC_DENIED', 'ChatGPT 订阅摘要已取消。');
}

export function partialSummary() {
	return { type:'finish', reason:{ kind:'error', failure:{
		code:'SIWC_COMPACTION_PARTIAL', message:'摘要已部分生成，未重发。'
	} } };
}

// The compaction engine opts in by passing a fresh, exact request object to
// the DSH waterfall. Neither purpose nor a copied session id grants access.
// Keep the original signal for recovery checks, but give the adapter a new
// signal and a separate WebSocket lane (derived from purpose by SIWC).
const summaries = new WeakMap();
export async function* streamOwnerSummary({ gateway, agent, options, validate }) {
	const { signal, sessionId, model, reasoningEffort, provider, purpose, messages, tools, toolHistory } = options;
	if (!signal || provider !== subscription || purpose !== 'compaction' ||
		!model || !sessionId || sessionId !== agent?.id || typeof validate !== 'function') return yield denied();
	// Keep the admission rejection code for a request cancelled before entry.
	if (signal.aborted) return yield summaryDenied(signal, false);
	const controller = new AbortController();
	const request = Object.freeze({
		provider, model, sessionId, purpose, messages, signal: AbortSignal.any([signal, controller.signal]),
		...(reasoningEffort === undefined ? {} : { reasoningEffort }),
		...(tools === undefined ? {} : { tools }), ...(toolHistory === undefined ? {} : { toolHistory })
	});
	summaries.set(request, { gateway, agent, signal, validate, controller });
	try { yield* agent.ctx.llm.stream(request); }
	finally { summaries.delete(request); }
}

export function consumeSummary(options, gateway) {
	const summary = summaries.get(options);
	if (!summary || summary.gateway !== gateway) return;
	summaries.delete(options);
	return summary;
}

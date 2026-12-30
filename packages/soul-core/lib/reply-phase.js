import { fingerprint } from '../vendor/siwc/provider/replay.js';

const PHASES = new Set(['commentary', 'final_answer']);

function siwcBlockPhase(block, saved, response) {
	const item = saved?.item;
	if (!item || item.type !== 'message' || item.role !== 'assistant' || item.status !== 'completed') return {};
	if (saved.fingerprint !== fingerprint(block)) return {};
	const phase = PHASES.has(item.phase) ? item.phase : undefined;
	if (!phase) return {};
	// Known v3 can confirm final_answer for draft holding; newer versions still filter
	// commentary safely without leaking process prose while degrading final to false.
	return { phase, trustedFinal: response.version === 3 };
}

function openaiBlockPhase(saved, response) {
	if (response.kind !== 'pi-ai' || response.provider !== 'openai' || response.stopReason !== 'stop' ||
		saved?.type !== 'text' || typeof saved.textSignature !== 'string') return {};
	try {
		const sig = JSON.parse(saved.textSignature);
		if (sig?.v === 1 && typeof sig.id === 'string' && sig.id && PHASES.has(sig.phase)) {
			return { phase: sig.phase, trustedFinal: response.version === 2 };
		}
	} catch { /* Opaque legacy signature. */ }
	return {};
}

const providerAdapters = {
	'chatgpt-siwc': (_source, block, saved, response) => siwcBlockPhase(block, saved, response),
	openai: (_source, _block, saved, response) => openaiBlockPhase(saved, response),
};

/**
 * Provider-isolated reply phase extraction.
 * Returns { phase?: 'commentary' | 'final_answer', trustedFinal?: boolean }.
 */
export function extractBlockPhase(source, block, index, size) {
	// Future normalized adapter shape: source.replyPhases[index] -> 'commentary' | 'final_answer'.
	if (Array.isArray(source?.replyPhases) && source.replyPhases.length === size) {
		const phase = source.replyPhases[index];
		if (PHASES.has(phase)) return { phase, trustedFinal: true };
	}
	const adapter = providerAdapters[source?.provider];
	if (!adapter) return {};
	const replay = source?.replayState;
	if (!Array.isArray(replay?.blocks) || replay.blocks.length !== size) return {};
	const saved = replay.blocks[index];
	const response = replay.response;
	if (!saved || !response || response.model !== source.model) return {};
	return adapter(source, block, saved, response);
}

export function supportsReplyPhase(provider, source) {
	return Boolean(Object.hasOwn(providerAdapters, provider) || Array.isArray(source?.replyPhases));
}

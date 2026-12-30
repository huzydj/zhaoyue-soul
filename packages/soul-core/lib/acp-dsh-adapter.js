/**
 * acp-dsh-adapter.js —— Isolated DSH runtime hook for external ACP turns.
 *
 * The DSH 0.4 agent loop has no public executor hook for external ACP turns.
 * All host-instance adaptation for Antigravity ACP is contained in this single file with
 * explicit runtime capability checks so upstream DSH upgrades fail safely back to API.
 */
import { isDeepStrictEqual } from 'node:util';

const CONTEXT_KINDS = new Set(['time-context', 'runtime-context', 'model-selection']);

export function acpInputMessages(messages) {
	return messages.filter((m) => !CONTEXT_KINDS.has(m.source?.kind));
}

export function supportsAcpDelegation(agent) {
	return Boolean(
		agent &&
		typeof agent.step === 'function' &&
		typeof agent.loopCtx?.systemPrompt?.refreshContext === 'function' &&
		Object.isExtensible(agent)
	);
}

/**
 * Scope a single-step override to one admitted live turn of the owner agent instance,
 * restoring the original `agent.step` descriptor BEFORE running async external work.
 */
export function delegateAcpStepOnce(event, accepted, run, onInterrupted) {
	const { agent, turn, step, signal } = event;
	if (!supportsAcpDelegation(agent) || agent.phase?.abort?.signal !== signal) return false;

	const original = agent.step;
	const descriptor = Object.getOwnPropertyDescriptor(agent, 'step');
	if (descriptor && !descriptor.configurable) return false;

	function restore() {
		signal.removeEventListener('abort', restore);
		if (agent.step !== delegate) return;
		if (descriptor) Object.defineProperty(agent, 'step', descriptor);
		else delete agent.step;
	}

	async function delegate(decision) {
		restore();
		const normal = () => original.call(agent, decision);
		const phase = agent.phase;
		if (phase?.turn !== turn || phase.step !== step || phase.abort?.signal !== signal || !decision.assembly) {
			return normal();
		}
		if (!isDeepStrictEqual(acpInputMessages(decision.messages), accepted)) {
			throw onInterrupted();
		}
		return run(decision, normal);
	}

	Object.defineProperty(agent, 'step', { configurable: true, writable: true, value: delegate });
	signal.addEventListener('abort', restore, { once: true });
	return restore;
}

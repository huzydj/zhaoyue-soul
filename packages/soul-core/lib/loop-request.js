// One waterfall per DSH request attempt. Plugins contribute in any order,
// but the actual request always flows through route -> history -> evidence.
import { prepareOwnerCall } from './sol-cache.js';
import { timingFor } from './qq-timing.js';

const slot = Symbol('owner request contributors');

// Keep the SDK calling convention. The gateway no longer owns mutable state.
export function onLoopRequest(ctx, _gateway, contribute, options) {
	return ctx.on('agent/request', async (event, next) => {
		const { agent, signal, attempt } = event;
		if (attempt?.version !== 1 || typeof attempt.register !== 'function')
			throw new Error('缺少 DSH 主循环扩展 v1，请在项目目录运行 npm ci 并检查宿主。');
		if (event[slot]) return contribute(event, next, event[slot]);

		const hooks = {};
		const plan = { agent, signal };
		for (const name of ['route', 'history', 'prepareEvidence', 'evidence']) {
			Object.defineProperty(plan, name, {
				get: () => hooks[name],
				set(fn) {
					if (hooks[name] || typeof fn !== 'function')
						throw new Error('Invalid or duplicate request contributor: ' + name);
					hooks[name] = fn;
				},
			});
		}
		const session = agent.session;
		let config;
		Object.defineProperty(event, slot, { value: Object.freeze(plan), configurable: true });
		try {
			config = await contribute(event, next, plan);
		} finally {
			delete event[slot];
			Object.freeze(hooks);
		}
		if (hooks.route || hooks.history || hooks.evidence)
			register(attempt, agent, session, signal, config, hooks);
		return config;
	}, options);
}

function register(attempt, agent, session, signal, config, { route, history, prepareEvidence, evidence }) {
	const policy = {};
	let phase = 'prepare';
	async function prepare(llm, seed, activeSignal) {
		if (phase !== 'prepare' || signal !== activeSignal || seed !== config || session !== agent.session)
			throw new Error('DSH changed the prepared request.');
		phase = 'closed';
		signal.throwIfAborted();
		const open = async selection => {
			// Resolve optional image capability for the actual attempt, never
			// the saved session header. The later projection stays synchronous.
			if (prepareEvidence) policy.vision = await prepareEvidence(llm, selection);
			signal.throwIfAborted();
			return history || policy.vision
				? prepareOwnerCall(llm, [selection, signal], policy)
				: llm.prepareCall(selection, signal);
		};
		const handle = await (route ? route(llm, open) : open(config));
		signal.throwIfAborted();
		if (history) timingFor(signal)?.mark('prepared');
		phase = 'project';
		return history ? Object.freeze({ ...handle, systemPromptUpdate: undefined }) : handle;
	}
	function project(request) {
		if (phase !== 'project' || request.signal !== signal || session !== agent.session || request.sessionId !== session.id)
			throw new Error('Wrong projection scope.');
		phase = 'closed';
		signal.throwIfAborted();
		const view = history?.(request);
		if (view !== undefined && !Array.isArray(view?.messages)) {
			if (view instanceof Promise) view.catch(() => {});
			throw new TypeError('Expected a synchronous history projection.');
		}
		let messages = view?.messages ?? request.messages;
		if (evidence) messages = evidence(request, messages, policy.vision);
		if (history && policy.supported) policy.plan = view?.breakpoints(messages);
		return messages;
	}
	attempt.register(prepare, history || evidence ? project : undefined);
}

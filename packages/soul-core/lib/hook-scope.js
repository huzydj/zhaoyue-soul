// Cordis owns registrations for the lifetime of their context. The core
// may also fail during setup, or reload while an agent context stays live.
// Keep just the disposers belonging to this installation.
function track(stack, off) {
	if (typeof off === 'function') {
		if (stack.disposed) off();
		else stack.defer(off);
	}
	return off;
}

export function hostHooks(ctx, stack) {
	return {
		get: name => ctx.get(name),
		tools: ctx.tools,
		on: (...args) => track(stack, ctx.on(...args)),
		effect: (...args) => track(stack, ctx.effect(...args))
	};
}

export class AgentScopes {
	#active = new Map();
	#closed = false;

	get(ctx) { return this.#active.get(ctx); }

	for(ctx) {
		if (this.#closed) throw new Error('会话服务已停止');
		const existing = this.#active.get(ctx);
		if (existing) return existing;
		const stack = new DisposableStack();
		const release = () => {
			if (this.#active.get(ctx) === scope) this.#active.delete(ctx);
		};
		const scope = {
			active: () => this.#active.get(ctx) === scope,
			keep: off => track(stack, off),
			dispose() { release(); stack.dispose(); }
		};
		this.#active.set(ctx, scope);
		// On normal agent disposal Cordis releases all agent-local effects.
		// The plugin then needs no strong reference to this context.
		scope.keep(ctx.effect?.(() => release, 'fish-soul: release agent scope'));
		return scope;
	}

	close() {
		this.#closed = true;
		for (const scope of this.#active.values()) scope.dispose();
		this.#active.clear();
	}
}

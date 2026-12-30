// One instance per gateway. Only simultaneous opens share a result. A new
// binding never inherits the previous room request's write permission.
export class SessionRuntime {
	#lifetime = new AbortController();
	#opening = new Map();
	#room = new Map();
	#warnings = new Set();

	constructor(bindings, { bound = new Map(), onForget } = {}) {
		this.bindings = bindings;
		this.bound = bound;
		this.onForget = onForget;
	}

	// Restore once after the owner migration. All later publications go
	// through activate, including re-opens of the same DSH id.
	restore(rows) {
		for (const row of rows) this.bound.set(row.session_id, row);
	}

	current(id) { return id == null ? undefined : this.bound.get(String(id)); }
	rows() { return this.bound.values(); }

	activate(row) {
		this.signal.throwIfAborted();
		const id = row.session_id;
		const prior = this.current(id);
		if (!prior || prior.id !== row.id || prior.channel_id !== row.channel_id) {
			for (const [key, old] of this.bound) {
				// Refreshing one activation must keep outstanding replies. A
				// different one must release them even when it reuses the id.
				if (key === id || old.channel_id === row.channel_id) this.forget(key);
			}
		}
		this.bound.set(id, row);
	}

	get signal() { return this.#lifetime.signal; }

	async open(channel, sourceIssue, start) {
		this.signal.throwIfAborted();
		const active = this.#opening.get(channel);
		if (active) {
			active.sources.push(sourceIssue);
			return active.job;
		}
		// DSH setup belongs to the common destination. If the first caller
		// loses its account, another admitted source can still finish opening
		// that same session. Each caller validates its own route on return.
		const sources = [sourceIssue];
		const check = () => {
			this.signal.throwIfAborted();
			let reason;
			for (const issue of sources) {
				reason = issue();
				if (!reason) return;
			}
			throw new Error(reason);
		};
		const job = this.bindings.openSession(channel, () => start(check));
		this.#opening.set(channel, { sources, job });
		try { return await job; }
		finally { this.#opening.delete(channel); }
	}

	warnPresetOnce(target, log) {
		if (this.#warnings.has(target)) return;
		this.#warnings.add(target);
		log('warn', `[fish-soul] 当前 DSH 未提供权限模式 ${target}`);
	}

	rememberRoom(session, request, allowed) {
		if (!allowed || this.signal.aborted) {
			this.#room.delete(request);
			return;
		}
		this.#room.set(request, session);
		if (this.#room.size > 256) this.#room.delete(this.#room.keys().next().value);
	}

	takeRoom(session, request) {
		if (this.#room.get(request) !== session || !session) return false;
		this.#room.delete(request);
		return true;
	}

	forget(session) {
		const row = this.current(session);
		this.bound.delete(String(session));
		for (const [request, id] of this.#room) if (id === session) this.#room.delete(request);
		this.onForget?.(session, row);
	}

	close() {
		this.#lifetime.abort(new Error('网关已停止'));
		this.#opening.clear();
		this.bound.clear();
		this.#room.clear();
		this.#warnings.clear();
	}
}

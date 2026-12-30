import { isDeepStrictEqual } from 'node:util';

// The timer, attachment reads and handoff to DSH belong to the same inbox.
// An empty timer queue does not mean the owner is free to receive a push.
export class InboundState {
	batches = new Map();
	pendingOwner = new Set();
	reads = new Set();
	qqHistory = new Map();
	#arrivals = new Set();
	#dispatching = new Set();
	#bili = new Map();
	#revocations = new Set();

	onRevoke(callback) {
		this.#revocations.add(callback);
		return () => this.#revocations.delete(callback);
	}

	constructor({ embedding, shadow } = {}) {
		this.embedding = embedding;
		this.shadow = shadow;
	}

	busy(channelId) {
		if (this.batches.has(channelId) || this.qqHistory.get(channelId)?.live.length) return true;
		for (const arrival of this.#arrivals) if (arrival.channelId === channelId) return true;
		for (const message of this.reads) if (message.channelId === channelId) return true;
		for (const batch of this.#dispatching) if (batch.channelId === channelId) return true;
		return false;
	}

	// Keep media reads concurrent but publish in receive order. A later
	// cancellation must not let a third item bypass a still-pending first.
	arriveQq({ channelId, messageId }) {
		const entry = { channelId, messageId, done: Promise.withResolvers() };
		this.#arrivals.add(entry);
		return entry;
	}

	async waitForEarlier(entry) {
		const pending = this.#dispatching.has(entry) ? this.#dispatching : this.#arrivals;
		for (const earlier of pending) {
			if (entry.revoked || entry === earlier) break;
			if (entry.channelId === earlier.channelId) {
				// Revoking this waiter must not depend on another media request finishing.
				await Promise.race([earlier.done.promise, entry.done.promise]);
			}
		}
		return !entry.revoked;
	}

	finishQq(entry) {
		if (!this.#arrivals.delete(entry)) return;
		entry.done.resolve();
		entry.ownerDelivery?.resolve(entry.handoff);
	}

	ownerHandoffs(channelId) {
		return [...this.pendingOwner, ...this.#arrivals].filter(entry =>
			entry.channelId === channelId && entry.ownerDelivery);
	}

	handoff(batch) {
		this.batches.delete(batch.channelId);
		if (/^(private|group|bili):/.test(batch.channelId)) batch.done = Promise.withResolvers();
		this.#dispatching.add(batch);
	}

	finish(batch) {
		this.#dispatching.delete(batch);
		batch.done?.resolve();
		if (this.pendingOwner.delete(batch)) batch.ownerDelivery.resolve();
	}

	discard(batch) {
		clearTimeout(batch.timer);
		this.batches.delete(batch.channelId);
		batch.onDrop?.();
		this.finish(batch);
	}

	// Withdraw an unread file or a batch still opening a session. The host
	// may already have claimed earlier input, which has a separate turn guard.
	revoke(channelId, messageId, { keepHistory = false } = {}) {
		this.embedding?.cancel(channelId, messageId);
		this.continuation?.revoke(channelId, messageId);
		for (const revoke of this.#revocations) {
			try { revoke(channelId, messageId); } catch { /* A plugin cannot prevent inbox withdrawal. */ }
		}
		if (messageId) this.qqHistory.get(channelId)?.recalled.add(messageId);
		else if (!keepHistory) this.qqHistory.delete(channelId);
		for (const entry of this.#arrivals) {
			if (entry.channelId !== channelId || (messageId && entry.messageId !== messageId)) continue;
			// A pause in the same replay page silences preceding undecided
			// messages. They still belong in history, unlike a withdrawal.
			if (keepHistory && entry.replaying) {
				entry.paused = true;
				continue;
			}
			entry.revoked = true;
			this.finishQq(entry);
		}
		for (const m of this.reads) {
			if (m.channelId === channelId && (!messageId || m.messageId === messageId)) this.reads.delete(m);
		}
		for (const batch of this.#dispatching) {
			if (batch.channelId === channelId && (!messageId || batch.items.some(({ m }) => m.messageId === messageId))) {
				batch.revoked = true;
				if (batch.done) this.finish(batch);
			}
		}
	}

	pause(channelId, options) {
		this.revoke(channelId, undefined, options);
		this.clearTyping(channelId);
		const batch = this.batches.get(channelId);
		if (batch) {
			this.shadow?.discard(batch);
			this.discard(batch);
		}
	}

	// A first batch can already be awaiting agents.create() without any
	// persisted session row. Revocation must reach that batch too.
	revokeStalePrivateRoutes() {
		for (const batch of [...this.batches.values(), ...this.#dispatching]) {
			if (/^(private|bili):/.test(batch.channelId) && batch.route && !batch.route.current(batch.items))
				this.pause(batch.channelId);
		}
	}

	cancelTypingWait(channelId) {
		this.clearTyping(channelId);
		const batch = this.batches.get(channelId);
		if (!batch?.typingHeld) return;
		this.embedding?.cancel(channelId);
		this.shadow?.discard(batch);
		this.discard(batch);
	}

	clearTyping(channelId) {
		const state = this.typing;
		if (!state || (channelId && state.channelId !== channelId)) return;
		this.typing = undefined;
		state.wake.abort();
	}

	claimOwner(session, id) {
		const active = Boolean(id && this.payload?.id === id && this.payload.session === session);
		if (active) this.payload = undefined;
		return active;
	}

	// DSH can deserialize a fresh copy. A receipt is single-use and tied
	// to this gateway, this agent, and the original source and contents.
	reserveBili(agent, payload, bindingId, minutes, draft) {
		const session = String(agent.id);
		const queue = this.#bili.get(session) ?? new Map();
		const now = Date.now();
		for (const [id, entry] of queue) if (entry.until < now || entry.agent !== agent) queue.delete(id);
		if (queue.size >= 64) queue.delete(queue.keys().next().value);
		const entry = { agent, bindingId, draft, source: structuredClone(payload.source),
			content: structuredClone(payload.content), until: now + minutes * 60_000 };
		queue.set(payload.id, entry);
		this.#bili.set(session, queue);
		return () => {
			if (queue.get(payload.id) !== entry) return;
			queue.delete(payload.id);
			if (!queue.size && this.#bili.get(session) === queue) this.#bili.delete(session);
		};
	}

	claimBili(agent, message, turn) {
		const session = String(agent.id);
		const queue = this.#bili.get(session);
		const entry = queue?.get(message?.id);
		if (!entry || entry.agent !== agent) return;
		queue.delete(message.id);
		if (!queue.size) this.#bili.delete(session);
		const now = Date.now();
		if (!(now <= entry.until) || !isDeepStrictEqual(entry.source, message.source) ||
			!isDeepStrictEqual(entry.content, message.content)) return;
		const receipt = { turn, id: message.id, bindingId: entry.bindingId };
		if (entry.draft && now >= entry.draft.at && now - entry.draft.at < 10 * 60_000)
			receipt.continuation = entry.draft.context;
		return receipt;
	}

	forget(session) {
		this.#bili.delete(String(session));
		this.continuation?.forget(session);
		if (this.payload?.session === session) this.payload = undefined;
		if (this.typing?.session === session) this.clearTyping();
	}

	detachQq() {
		this.clearTyping();
		this.embedding?.cancel();
		this.shadow?.stop();
		this.continuation?.clear();
		this.heldReceipts?.clear();
		this.shadow = this.embedding = this.continuation = this.heldReceipts = undefined;
		this.payload = this.quick = this.lastBurst = undefined;
		this.qqHistory.clear();
		for (const entry of this.#arrivals) {
			entry.revoked = true;
			this.finishQq(entry);
		}
		for (const message of this.reads) if (message.channel === 'qq') this.reads.delete(message);
		for (const id of this.batches.keys()) if (/^(private|group):/.test(id)) this.discard(this.batches.get(id));
		for (const batch of this.#dispatching) if (/^(private|group):/.test(batch.channelId)) {
			batch.revoked = true;
			this.finish(batch);
		}
	}

	close() {
		this.#revocations.clear();
		this.#bili.clear();
		this.detachQq();
		this.reads.clear();
		for (const batch of this.batches.values()) this.discard(batch);
		for (const batch of this.#dispatching) {
			batch.revoked = true;
			batch.onDrop?.();
			this.finish(batch);
		}
	}
}

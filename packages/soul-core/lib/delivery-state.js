import { PROACTIVE_TURN_TIMEOUT_MS } from './gateway-constants.js';

// A gateway owns its sends and its followup receipts. A casual grant only lives
// as long as the corresponding receipt, including while QQ is still typing.
export function deliveryFor(gateway) {
	return gateway.delivery ??= new DeliveryState();
}

export class DeliveryState {
	#sends = new Set();
	// Cancellation stops transmission immediately, but the journal is written
	// only after the in-flight transport resolves and the send is finished.
	#unsettledDeliveries = new Set();
	#waiters = new Map();

	isSending(channelId) {
		for (const send of this.#sends) if (send.channelId === channelId) return true;
		return false;
	}

	pendingDelivery(session) {
		if (!this.#unsettledDeliveries.size) return;
		const pending = new Map();
		for (const read of this.#unsettledDeliveries) read(session, pending);
		if (pending.size) return pending;
	}

	beginSend(channelId, sessionId, { inputIds, onInput, pendingDelivery } = {}) {
		const send = { channelId, sessionId, inputIds, onInput, controller: new AbortController() };
		if (pendingDelivery) this.#unsettledDeliveries.add(pendingDelivery);
		this.#sends.add(send);
		return {
			signal: send.controller.signal,
			finish: () => {
				if (pendingDelivery) this.#unsettledDeliveries.delete(pendingDelivery);
				return this.#sends.delete(send);
			}
		};
	}

	// A new message interrupts its channel. A binding handoff also revokes
	// pending replies from the same session going to a different transport.
	cancelSends(channelId, sessionId, incomingId) {
		let draft;
		for (const send of [...this.#sends]) {
			if (send.channelId !== channelId && (sessionId === undefined || send.sessionId !== sessionId)) continue;
			this.#sends.delete(send);
			send.controller.abort();
			// Snapshot before the next inbox claim, even with a transport receipt in flight.
			// A pause without a new message also needs a snapshot, not an automatic continuation.
			draft = send.onInput?.(incomingId);
		}
		return draft;
	}

	recallInput(channelId, messageId) {
		for (const send of this.#sends) {
			if (send.channelId !== channelId || !send.inputIds?.has(messageId)) continue;
			this.#sends.delete(send);
			send.controller.abort();
			send.onInput?.(null);
		}
	}

	get pendingCount() {
		return this.#waiters.size;
	}

	get casualCount() {
		return [...this.#waiters.values()].filter(w => w.casual).length;
	}

	hasWaiter(id) {
		return this.#waiters.has(id);
	}

	casualEntry(id) {
		return this.#waiters.get(id)?.casual;
	}

	receiptMeta(id) {
		return this.#waiters.get(id)?.meta;
	}

	waitFor(id, meta = {}, { casual, releaseUnclaimed, sessionId } = {}) {
		if (this.hasWaiter(id)) throw new Error('消息正在等待发送回执');
		const { promise, resolve } = Promise.withResolvers();
		const cancel = (timeout = false) => {
			if (!this.#take(waiter)) return;
			if (timeout) {
				meta.timedOut = true;
				if (meta.origin !== 'casual' || !meta.sendId) meta.receipt = 'unknown';
			}
			releaseUnclaimed?.();
			resolve(false);
		};
		const timer = setTimeout(() => cancel(true), PROACTIVE_TURN_TIMEOUT_MS);
		timer.unref?.();
		const waiter = { id, resolve, timer, meta, casual, sessionId, cancel };
		this.#waiters.set(id, waiter);
		return { promise, cancel, pending: () => this.#waiters.get(id) === waiter };
	}

	#take(waiter) {
		if (this.#waiters.get(waiter.id) !== waiter) return false;
		clearTimeout(waiter.timer);
		return this.#waiters.delete(waiter.id);
	}

	// Capture who was waiting at turn/end. Read the actual platform receipt
	// only once the send completes, and ignore late results after timeout/stop.
	captureSettlement(st, completed) {
		const pending = st.messageIds.map(id => this.#waiters.get(id)).filter(Boolean);
		return ok => {
			const interrupted = !completed || !st.fromUs || st.desktopPet;
			for (const waiter of pending) {
				if (!this.#take(waiter)) continue;
				const { id, meta, resolve } = waiter;
				if (meta?.origin === 'casual') {
					meta.receipt = interrupted || st.casualSuperseded || id !== st.casualRequestId
						? 'interrupted' : st.casualReceipt ?? (ok ? 'silent' : 'failed');
					resolve(meta.receipt === 'sent');
					continue;
				}
				if (meta?.pendingId) {
					meta.receipt = interrupted || id !== st.lifeRequestId
						? 'interrupted' : st.lifeReceipt ?? (ok ? 'silent' : 'failed');
				}
				resolve(ok);
			}
		};
	}

	cancelSession(id) {
		for (const waiter of this.#waiters.values()) {
			if (waiter.sessionId !== id) continue;
			waiter.meta.receipt ??= 'interrupted';
			waiter.cancel();
		}
	}

	stop() {
		for (const send of this.#sends) {
			send.controller.abort();
			send.onInput?.();
		}
		this.#sends.clear();
		this.#unsettledDeliveries.clear();
		for (const { meta, cancel } of this.#waiters.values()) {
			if (meta?.origin === 'casual') meta.receipt ??= 'interrupted';
			cancel();
		}
	}
}

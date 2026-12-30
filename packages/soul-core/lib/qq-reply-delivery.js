import { confirmedMessageId } from './outbox.js';

// An ID can confirm only one physical message in this reply, including when
// OneBot alternates between the integer and string forms of the same ID.
export function acceptQqReceipt(ids, id) {
	if (!confirmedMessageId(id)) return false;
	const key = String(id).trim();
	if (ids.has(key)) return false;
	ids.add(key);
	return true;
}

// Reserve each physical part before handing it to OneBot or the outbox.
// A late acknowledgment can update counts but cannot change the unsent tail.
export class QqDelivery {
	#ids = new Set();
	#handoff;
	#onPartial;
	#substituted = false;
	receipts = [];
	texts = [];
	origins = [];
	queued = 0;
	unknown = 0;
	reduced = false;

	constructor(onPartial) {
		this.#onPartial = onPartial;
	}

	get confirmed() { return this.#ids.size; }
	get interrupted() { return !!this.#handoff; }
	get incomingId() { return this.#handoff?.incomingId; }
	get unsent() { return this.#substituted ? [] : this.texts.slice(this.receipts.length); }
	get complete() {
		return !this.reduced && !this.#substituted && this.texts.length > 0 && this.confirmed === this.texts.length;
	}

	stage(parts) {
		this.#substituted = parts.some(part => part.substituted);
		this.texts = parts.map(part => part.text);
		this.origins = parts.map(part => part.origin);
	}

	attempt() {
		this.receipts.push(null);
	}

	confirm(id) {
		if (!acceptQqReceipt(this.#ids, id)) {
			this.unknown++;
			return false;
		}
		this.receipts[this.receipts.length - 1] = id;
		// The next input may be waiting for preprocessing. Until its admission
		// refresh only the counts. Never add text or create another handoff.
		if (this.#handoff) this.#updateCounts();
		return true;
	}

	// A completed send loop can still have missing IDs or queued segments.
	// The outbox journals a later success separately, never as a second draft.
	settle() {
		// Preparation can fail before stage() has produced any physical parts.
		if (!this.interrupted && !this.complete) this.#onPartial?.(this);
	}

	interrupt(incomingId) {
		this.#handoff = { incomingId };
		this.#updateCounts();
		return this.#handoff;
	}

	#updateCounts() {
		this.#handoff.confirmed = this.confirmed;
		this.#handoff.uncertain = this.receipts.length > this.confirmed;
		this.#onPartial?.(this);
	}
}

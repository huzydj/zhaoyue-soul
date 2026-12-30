import { SUBAGENT_ROUTE_TTL_MS, SUBAGENT_START_RE } from './gateway-constants.js';

// A queued followup is not yet a DSH turn. Keep its presentation with the
// message until user/message admits it, even when two channels share an agent.
export class ReplyTurns {
	#active = new Map();
	#queued = new Map();
	#children = new Map();

	get size() { return this.#active.size; }
	has(id) { return this.#active.has(String(id)) || this.#queued.has(String(id)); }
	get(id) { return this.#active.get(String(id)); }
	channel(id) { return this.get(id)?.channelId; }
	trace(id) { return this.get(id)?.qqTiming; }

	busy(channelId, { includeQueued = false } = {}) {
		for (const st of this.#active.values()) {
			if (st.channelId === channelId && (includeQueued || st.fromUs)) return true;
		}
		if (includeQueued) {
			for (const inputs of this.#queued.values())
				for (const input of inputs.values()) if (input.channelId === channelId) return true;
		}
		return false;
	}

	open(id) {
		const key = String(id);
		let st = this.#active.get(key);
		if (!st) {
			st = {
				text: '', images: [], priorReplies: [], lastStepSource: '', stepNotice: '',
				fromUs: false, foreignMixed: false, hadOurClaim: false, hadForeignClaim: false,
				messageIds: [], replyTo: null, proactive: false, channelId: null, convId: ''
			};
			this.#active.set(key, st);
		}
		return st;
	}

	// A failed enqueue or an expired proactive receipt can release only its
	// own reservation. A turn already claimed by the host stays alive.
	reserve(id, messageId, channelId, { profile, interject, replyBinding, chatBinding, prepare, input } = {}) {
		const key = String(id);
		const fresh = !this.get(key);
		const st = this.open(key);
		// Queueing a Bili message during Web / voice / QQ must not switch
		// the in-flight turn's destination or speaker.
		if (fresh) {
			st.reserved = true;
			st.channelId = channelId;
		}
		const queue = this.#queued.get(key) ?? new Map();
		const entry = { profile, interject, channelId, replyBinding, chatBinding, prepare, input };
		queue.set(messageId, entry);
		this.#queued.set(key, queue);
		// DSH can reject a queued message before emitting user/message.
		if (queue.size > 64) queue.delete(queue.keys().next().value);
		entry.release = () => {
			if (queue.get(messageId) !== entry || this.#queued.get(key) !== queue) return;
			queue.delete(messageId);
			if (!queue.size) this.#queued.delete(key);
			if (this.get(key) !== st || !st.reserved || st.fromUs || st.hadOurClaim ||
				st.hadForeignClaim || st.qqTiming || st.messageIds.length) return;
			if (!queue.size) this.finish(key);
			else st.channelId = queue.values().next().value.channelId;
		};
		return entry.release;
	}

	discardInput(agent, message) {
		const entry = this.#queued.get(String(agent.id))?.get(message.id);
		if (entry && !entry.claimed && (!entry.input || entry.input.agent === agent)) entry.release();
	}

	// DSH takes one queued turn plus any same-turn steers. Publish speaker,
	// journal and recall context only when the matching input is claimed.
	activate(agent, message) {
		const key = String(agent.id);
		const queue = this.#queued.get(key);
		if (!queue) return;
		const st = this.open(key);
		const entry = queue.get(message.id);
		if (st.reserved) {
			st.reserved = false;
			st.channelId = null;
		}
		if (!entry || entry.channelId !== message.source?.channelId || entry.claimed) return;
		if (entry.input && entry.input.agent !== agent) return;
		entry.claimed = true;
		st.channelId ??= entry.channelId;
		if (entry.input?.ids) {
			st.inputIds ??= new Set();
			for (const id of entry.input.ids) st.inputIds.add(id);
		}
		entry.prepare?.();
		delete entry.prepare;
	}

	recall(channelId, messageId) {
		for (const queue of this.#queued.values()) {
			for (const [id, entry] of queue) {
				if (entry.claimed || entry.channelId !== channelId || !entry.input?.ids.includes(messageId)) continue;
				// If a host has already removed the input, releasing the
				// reservation still makes pendingChatAllowed reject it.
				entry.release();
				entry.input.agent.inbox?.remove?.(id);
			}
		}
		for (const st of this.#active.values()) {
			if (st.channelId === channelId && st.inputIds?.has(messageId)) {
				st.recalled = true;
				clearSlowToolAcks(st);
			}
		}
	}

	pendingChat(id, message) {
		const entry = this.#queued.get(String(id))?.get(message.id);
		if (entry?.channelId === message.source?.channelId) return entry?.chatBinding;
	}

	// A host can claim input and reject it before appending user/message.
	// Keep those receipts with this turn so they can finish without a send.
	claimChat(id, message) {
		if (!this.pendingChat(id, message)) return;
		const st = this.open(id);
		(st.pendingInputs ??= new Map()).set(message.id, message.source.inboxIds ?? []);
	}

	admit(id, message) {
		const key = String(id);
		const queue = this.#queued.get(key);
		const entry = queue?.get(message.id);
		const st = this.get(key);
		if (st && message.source?.chatBindingId !== undefined &&
			this.pendingChat(id, message)?.bindingId !== message.source.chatBindingId) st.foreignMixed = true;
		if (!entry) return;
		queue.delete(message.id);
		if (!queue.size) this.#queued.delete(key);
		if (st && entry.channelId === message.source?.channelId) {
			st.pendingInputs?.delete(message.id);
			st.profile = entry.profile;
			st.interject = entry.interject === true;
			st.chatBinding ??= entry.chatBinding;
			return entry.replyBinding;
		}
	}

	// A child can outlive a turn, but never the session binding that launched it.
	trackSubagent(sessionId, st, event, bound) {
		// Only DSH's matching subagent result can grant a callback route.
		// Other tools can return arbitrary text, including copied transcripts.
		if (!st.subagentCalls?.delete(event?.message?.toolCallId) || event.message.isError || event.error) return;
		if (!bound || !st.fromUs || st.foreignMixed || st.lifePendingId || st.desktopPet) return;
		if (st.chatBinding && st.chatBinding.bindingId !== bound.id) return;
		const blocks = event?.message?.content;
		if (!Array.isArray(blocks)) return;
		const text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
		const child = SUBAGENT_START_RE.exec(text)?.[1];
		if (!child) return;
		const now = Date.now();
		for (const [key, route] of this.#children) {
			if (now - route.at > SUBAGENT_ROUTE_TTL_MS) this.#children.delete(key);
		}
		this.#children.set(child, {
			parentSessionId: String(sessionId), bindingId: bound.id, anchor: bound.channel_id,
			channelId: st.channelId || bound.channel_id, convId: st.convId || '', at: now
		});
	}

	matchSubagent(sessionId, msg, bound) {
		const senderId = String(msg?.source?.senderSessionId ?? '').trim();
		const route = this.#children.get(senderId);
		if (!route || route.parentSessionId !== String(sessionId)) return null;
		if (!bound || route.bindingId !== bound.id || route.anchor !== bound.channel_id ||
			Date.now() - route.at > SUBAGENT_ROUTE_TTL_MS) {
			this.#children.delete(senderId);
			return null;
		}
		return { senderId, route };
	}

	finish(id) {
		const key = String(id);
		const st = this.#active.get(key);
		if (st) clearSlowToolAcks(st);
		if (st?.pendingInputs?.size) {
			const queue = this.#queued.get(key);
			for (const [messageId, inboxIds] of st.pendingInputs) {
				queue?.delete(messageId);
				st.messageIds.push(messageId);
				if (inboxIds.length) (st.inboxIds ??= []).push(...inboxIds);
			}
			if (!queue?.size) this.#queued.delete(key);
			st.fromUs = false;
		}
		const settled = st?.settledSubagent;
		if (settled && this.#children.get(settled.senderId) === settled.route) this.#children.delete(settled.senderId);
		this.#active.delete(key);
		return st;
	}

	discard(id) {
		this.#queued.delete(String(id));
		for (const [key, route] of this.#children) {
			if (route.parentSessionId === String(id)) this.#children.delete(key);
		}
		return this.finish(id);
	}

	clear() {
		for (const id of this.#active.keys()) this.finish(id);
		this.#queued.clear();
		this.#children.clear();
	}
}

export function clearSlowToolAcks(st) {
	for (const timer of st.slowAckTimers?.values() ?? []) clearTimeout(timer);
	st.slowAckTimers?.clear();
}

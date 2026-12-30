import { automaticQuery } from './automatic-recall.js';
import { readVecMeta } from './storage/vector-meta.js';
import { automaticEmbeddingTimeout, vectorIndexUsable } from './retrieval.js';
import { localEmbeddingQuery, localEmbeddingTarget } from './qq-bge.js';
import { liveOwnerText } from './qq-batch.js';
import { ownerQqBinding } from './qq-owner-binding.js';
import { bindingSnapshot, sameBinding } from './session-binding.js';

// One revocable slot per gateway. Neither the text nor its vector is put in
// the DSH payload, journal, timing record or a cross-turn cache.
export class QqQueryEmbedding {
	#job;
	constructor(request = localEmbeddingQuery) {
		this.request = request;
	}

	cancel(channel, messageId) {
		const j = this.#job;
		if (!j || (channel && channel !== j.channel) || (messageId && !j.ids.includes(messageId))) return;
		this.#job = undefined;
		clearTimeout(j.start);
		clearTimeout(j.expire);
		j.controller.abort();
	}

	#current(gw, j) {
		if (this.#job !== j || gw.stopped || process.env.FISH_QQ_QUERY_EMBED === '0' ||
			gw.getConfig().embedding !== j.config || !localEmbeddingTarget(j.config) || !j.config.apiKey ||
			j.config.model !== j.model || j.config.baseURL !== j.endpoint || gw.getConfig().retrieval?.topK === 0 ||
			!gw.qqConfig().enabled || gw.isPaused(j.channel, { cleanup:false }) ||
			j.channel !== 'private:' + gw.masterQq()) return false;
		return sameBinding(ownerQqBinding(gw, j.channel), j) && sameBinding(gw.chatForSession(j.session), j);
	}

	schedule(gw, batch, delay) {
		this.cancel(batch.channelId);
		try {
			const config = gw.getConfig().embedding;
			const timeout = automaticEmbeddingTimeout(config);
			if (delay < timeout + 50 || !localEmbeddingTarget(config) || !config.apiKey ||
				!liveOwnerText(batch.items, gw.masterQq())) return;
			// Use the same speaker text as dispatch. Queries requiring previous
			// turns stay on the normal path; no journal or memories are read here.
			const query = automaticQuery(batch.items.map(({m}) => m.text).filter(Boolean).join('\n'), [], gw.callNames?.());
			if (!query) return;
			const row = ownerQqBinding(gw, batch.channelId);
			if (!Number.isSafeInteger(row?.id)) return;
			const j = this.#job = {
				channel:batch.channelId, items:batch.items, ids:batch.items.map(({m}) => m.messageId),
				...bindingSnapshot(row), config, model:config.model, endpoint:config.baseURL,
				deadline:performance.now() + delay, query, controller:new AbortController()
			};
			if (!this.#current(gw, j)) return this.cancel();
			// Wait for a quiet interval. At most one request for the current
			// revision, leaving a little slack for scheduling and JSON parsing.
			j.start = setTimeout(() => void this.#compute(gw, batch, j, timeout), Math.max(0, delay - timeout - 200));
			j.start.unref?.();
			j.expire = setTimeout(() => { if (this.#job === j) this.cancel(); }, delay + 10_000);
			j.expire.unref?.();
		} catch { this.cancel(batch.channelId); }
	}

	async #compute(gw, batch, j, timeout) {
		try {
			await batch.bgeWarm;
			if (j.deadline - performance.now() < timeout || !this.#current(gw, j) ||
				gw.inbound.batches.get(j.channel) !== batch) return;
			const meta = readVecMeta(gw.db);
			if (!vectorIndexUsable(meta, j.config)) return;
			j.generation = meta.generation_id;
			const signal = AbortSignal.any([j.controller.signal, AbortSignal.timeout(timeout)]);
			const start = performance.now();
			try {
				const vector = await this.request(j.config.model, j.query, signal, localEmbeddingTarget(j.config));
				if (!signal.aborted && Array.isArray(vector) && vector.length === meta.dim &&
					vector.every(Number.isFinite) && vector.some(x => x !== 0)) j.vector = vector;
			} finally {
				j.elapsed = Math.round(performance.now() - start);
			}
		} catch { /* No retry or wait here. The regular lookup has its full budget. */ }
	}

	// Never wait for speculation. Unknown or delayed dispatches simply miss.
	dispatch(items, key, payloadId, trace) {
		const j = this.#job;
		if (!j || j.items !== items) return;
		if (trace && j.elapsed != null) trace.values.embedPreMs = j.elapsed;
		if (!j.vector || key !== j.session || items.length !== j.ids.length ||
			items.some(({m}, i) => m.messageId !== j.ids[i])) return this.cancel();
		if (trace) trace.values.embedPreReady = 1;
		j.payloadId = payloadId;
		j.items = undefined;
	}

	// Called only after the normal owner claim and active binding checks.
	take(gw, key, session, query, meta, trace) {
		const j = this.#job;
		if (!j?.payloadId || j.payloadId !== session.recallPayloadId) return;
		try {
			if (j.session !== key || j.channel !== session.channelId || j.ids.at(-1) !== session.recallInboundId ||
				j.query !== query || j.generation !== meta.generation_id || j.vector.length !== meta.dim ||
				!this.#current(gw, j)) return;
			if (trace) trace.values.embedPreHit = 1;
			return { vectors:[j.vector] };
		} catch { return; }
		finally { this.cancel(); }
	}
}

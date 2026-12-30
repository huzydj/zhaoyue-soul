import { LocalShadowModel, RoomShadowModel } from './qq-shadow-local.js';
import { batchOwnerBinding, ordinaryOwnerBatch, ordinaryText } from './qq-batch.js';
export { ordinaryText };

export const shadowTag = '[fish-qq-shadow] ';
const budgetMs = 900;
const enabled = () => process.env.FISH_QQ_RHYTHM_SHADOW !== '0';
const lexical = text => /[?？!！]$|^(早上好|晚安|收到|早安|谢谢|好的)$|(?:怎么样|怎么办|怎么做|什么好)$/u.test(text);

function configured(gw, batch) {
	const cfg = gw.qqConfig();
	return enabled() && !gw.stopped && cfg.enabled && cfg.adaptiveBatch !== false && cfg.batchMs === 3000 &&
		batch.channelId === 'private:' + gw.masterQq();
}

// No callback into dispatch or timer management. Each record belongs to one batch object. Only a
// completed, in-budget prediction can contribute to a later counterfactual. Never rescore a revision.
export class QqShadow {
	constructor({ model, emit = console.info, now = () => performance.now() } = {}) {
		this.model = model ?? (process.env.FISH_QQ_SHADOW_BRAIN2B === '1' ? new RoomShadowModel() : new LocalShadowModel());
		this.emit = emit;
		this.now = now;
		this.samples = new Map();
		this.calls = [];
	}

	receive(batch) {
		// Cancel even while the new item is in slow media processing, or if a command won't enqueue.
		const s = this.samples.get(batch);
		if (s) {
			s.changed = true;
			this.cancel(s);
		}
	}

	queued(gw, batch, delayMs, wasSending) {
		try {
			const existing = this.samples.get(batch);
			if (existing) {
				existing.gap ??= batch.items[1].queuedAt - existing.start;
				this.cancel(existing);
				return;
			}
			if (this.closed || batch.items.length !== 1 || delayMs !== 4500 || wasSending || !enabled()) return;
			const { m, queuedAt } = batch.items[0];
			if (!ordinaryText(m.text) || !configured(gw, batch) || !ordinaryOwnerBatch(gw, batch, wasSending)) return;
			const s = { start: queuedAt, rule: Number(lexical(m.text)), result: 'pending', early: 0 };
			this.samples.set(batch, s);
			queueMicrotask(() => void this.predict(gw, batch, s).catch(() => { s.result = 'error'; }));
		} catch { /* Shadow failures must not reach QQ. */ }
	}

	async predict(gw, batch, s) {
		if (s.result !== 'pending' || this.samples.get(batch) !== s || !configured(gw, batch) || !batchOwnerBinding(gw, batch)) return;
		const now = this.now();
		this.calls = this.calls.filter(t => t > now - 3600_000);
		if (this.calls.length >= 12) { s.result = 'quota'; return; }
		if (this.running) { s.result = 'busy'; return; }
		if (now - s.start >= budgetMs) { s.result = 'timeout'; return; }
		const controller = s.controller = new AbortController();
		this.running = s;
		const timer = setTimeout(() => this.cancel(s, 'timeout'), budgetMs - (now - s.start));
		timer.unref?.();
		try {
			this.calls.push(now);
			const out = await this.model.classify(batch.items[0].m.text, controller.signal);
			if (s.result !== 'pending' || this.samples.get(batch) !== s || batch.items.length !== 1 ||
				gw.inbound.batches.get(batch.channelId) !== batch || !configured(gw, batch)) return;
			s.ms = Math.ceil(this.now() - s.start);
			if (s.ms > budgetMs) s.result = 'timeout';
			else if (out === 'A' || out === 'B') {
				s.result = 'ok';
				s.early = Number(out === 'A');
			} else s.result = ['busy', 'cold', 'invalid', 'unavailable'].includes(out) ? out : 'error';
		} catch {
			if (s.result === 'pending') s.result = 'error';
		} finally {
			clearTimeout(timer);
			this.running = null;
		}
	}

	cancel(s, reason = 'cancelled') {
		if (s.result !== 'pending') return;
		s.result = reason;
		s.controller?.abort();
	}

	discard(batch) {
		const s = this.samples.get(batch);
		if (!s) return;
		this.samples.delete(batch);
		this.cancel(s);
		return s;
	}

	finish(gw, batch, recalled = false) {
		const s = this.discard(batch);
		if (!s) return;
		try {
			if (!configured(gw, batch) || !batchOwnerBinding(gw, batch)) return;
			const gap = recalled ? 'recall' : s.gap == null ? (s.changed ? 'changed' : 'single') :
				s.gap < 3000 ? 'short' : s.gap < 3600 ? 'mid' : s.gap < 4500 ? 'late' : 'over';
			const row = { v: 1, gap, rule: s.rule, early: s.early, result: s.result };
			if (s.result === 'ok') row.ms = s.ms;
			this.emit(shadowTag + JSON.stringify(row));
		} catch { /* No exception, endpoint, API output, or identity in logs. */ }
	}

	stop() {
		this.closed = true;
		for (const s of this.samples.values()) this.cancel(s);
		this.samples.clear();
		this.model.stop();
	}
}

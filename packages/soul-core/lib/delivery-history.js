import { BILI_RECEIPT, assistantProse, deliveryReceipt, deliveryReceiptMessage } from '@zhaoyue-soul/shared/delivery-receipt';
import { importDshPackage } from './hostdeps.mjs';
import { SILENT_RE } from './gateway-constants.js';
import { service } from './gateway-util.js';

const { createUserMessage } = await importDshPackage('dsh-llm');

function confirmedText(delivery, seq) {
	return delivery.texts.filter((text, i) => delivery.origins[i] === seq &&
		delivery.receipts[i] != null && typeof text === 'string' && text.trim()).join('\n\n');
}

// The model turn is closed before delivery starts. After a partial send the
// original assistant events remain in the audit log, but their visible nodes
// must describe only what the client confirmed. Never rewrite a tool exchange.
export function partialQqHistory(gateway, sessionId, st) {
	const session = st.qqDraft?.session;
	if (!session || session.id !== sessionId || !st.qqDraft.events.length || st.priorReplies?.length) return;
	const turn = st.qqAdmitted?.turn;
	const drafts = [...st.qqDraft.events];
	return trackHistory(gateway, session, turn, drafts, () => st.qqDelivery, confirmedText);
}

// Bili reports each successful paragraph separately. Keep the confirmed texts
// themselves: an earlier request can fail and a later one can still succeed.
export function partialBiliHistory(gateway, sessionId, st) {
	const draft = st.biliDraft, progress = st.biliDelivery;
	if (!progress || draft?.session?.id !== sessionId || st.priorReplies?.length) return;
	const { session, turn, seq } = draft;
	const original = draft.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
	// A bare silence control already describes what happened. Removing it also
	// drops the preceding runtime snapshot, breaking an otherwise stable prefix.
	if (original.match(SILENT_RE)?.[0] === original) return;
	const delivered = progress.delivered = [];
	const history = trackHistory(gateway, session, turn, [seq], () => progress,
		() => delivered.join('\n\n'), BILI_RECEIPT);
	return {
		pendingDelivery: history.pendingDelivery,
		settle() {
			// Preserve the original history (and provider cache) for an intact answer.
			if (delivered.join('\n\n') !== original) history.onPartial(progress);
		},
	};
}

function trackHistory(gateway, session, turn, drafts, deliveryFor, confirmedText, kind) {
	const replacements = new Map();
	// Another entry can ask a question while a reply is still sending. This is a
	// request-local view only. Do not interrupt QQ or write interim receipts.
	function pendingDelivery(host, pending) {
		const delivery = deliveryFor();
		if (host !== session || !delivery) return;
		const active = new Set(session.surface.nodes);
		for (const seq of drafts) {
			const target = replacements.get(seq) ?? seq;
			if (!active.has(target)) continue;
			const original = session.eventAt(seq);
			if (!assistantProse(original) || original.data.turn !== turn) continue;
			// A provisional receipt is also pending until its last possible ACK.
			const id = target === seq ? original.data.message.id : session.eventAt(target).data.id;
			pending.set(id, pending.has(id) ? null : { original, text: confirmedText(delivery, seq) });
		}
	}

	function record(delivery) {
		try {
			if (!replacements.size && delivery.complete) return;
			const nodes = new Set(session.surface.nodes);
			const edits = [];
			const meter = service(gateway.ctx, 'tokenMeter');
			for (const seq of drafts) {
				const original = session.eventAt(seq);
				if (!assistantProse(original) || original.data.turn !== turn) continue;
				const target = replacements.get(seq) ?? seq;
				if (!nodes.delete(target)) continue; // Already compacted or edited by the user.
				const confirmed = confirmedText(delivery, seq);
				if (target !== seq) {
					const last = deliveryReceipt(session, session.eventAt(target));
					if (last?.original !== original || last.text === confirmed) continue;
				}
				const message = session.deriveEventMessage(session.eventAt(target));
				if (message && meter?.estimateMessage) edits.push(['compaction/prune', {
					shadowedRange: { start: target, end: target }, shadowedSeqs: [target],
					shadowedTokenCount: meter.estimateMessage(message),
				}]);
				edits.push(['user/message', createUserMessage(deliveryReceiptMessage(confirmed, kind)), {
					surfaceOp: { op: 'replace', startSeq: target, endSeq: target }, sourceEventSeqs: [target],
				}]);
			}
			if (!edits.length) return;
			for (const event of session.append(edits)) {
				const receipt = deliveryReceipt(session, event);
				if (receipt) replacements.set(receipt.original.seq, event.seq);
			}
		} catch {
			// A closed or replaced session cannot block the next incoming message.
			gateway.log('warn', '[投递] 中断投递历史未能更新，已保留原始事件。');
		}
	}
	// A sticker resolver can cancel inside the turn/end publication, where
	// DSH forbids a nested append. Defer only that synchronous path. After
	// this stack unwinds, even a zero-attempt send must settle immediately.
	let publishing = true;
	queueMicrotask(() => { publishing = false; });
	function onPartial(delivery) {
		if (publishing) queueMicrotask(() => record(delivery));
		else record(delivery);
	}
	return { pendingDelivery, onPartial };
}

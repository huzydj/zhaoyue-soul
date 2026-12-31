import { createHash } from 'node:crypto';
import { importDshPackage } from './hostdeps.mjs';
import { bindDrawPreviews } from './siwc-gate.js';
import { readBackgroundReply } from './siwc-background.js';

const { createUserMessage } = await importDshPackage('dsh-llm');

// DSH clones the content passed to createUserMessage. Bind each JPEG to the
// *resulting* reference only for this attempt, never to a replayable hash.
export function projectDrawReview(draw, requestId, authorized, plan, signal) {
	const { review } = draw;
	review.close?.();
	const content = [{ type: 'text', text: review.instructions }];
	const data = [];
	for (const { text, data: jpeg, width, height } of review.previews) {
		content.push({ type: 'text', text });
		if (!jpeg) continue;
		data.push(jpeg);
		content.push({ type: 'image', attachment: {
			attachmentId: 'sha256:' + createHash('sha256').update(jpeg).digest('hex'),
			mediaType: 'image/jpeg', bytes: jpeg.length, width, height,
		} });
	}
	const message = createUserMessage({ source: { kind: 'runtime-context' }, content });
	const pixels = new Map(message.content.filter(b => b.type === 'image').map(({ attachment }, i) => [attachment, data[i]]));
	let unbind;
	// A capability check or an offloaded attachment handle is not evidence
	// that the adapter actually received the pixels.
	const unread = new Set(pixels.keys());
	const active = () => !signal.aborted && pixels.size > 0 && authorized();
	const close = review.close = () => {
		unbind?.();
		pixels.clear();
	};
	plan.prepareEvidence = async (llm, selection) => {
		if (selection.provider === 'chatgpt-siwc' || !active()) return;
		// Share the in-memory pi-ai reader only. This grants no screen access
		// and never chooses a visual provider outside the owner's actual route.
		const { companionApi } = await import('./companion-api.js');
		const api = companionApi(llm, selection);
		// Pi-ai reads one version per distinct digest, including exact duplicate
		// batch items. Keep access bound to the original object even then.
		const reader = {
			get size() { return pixels.size; },
			has: ref => pixels.has(ref),
			get(ref) {
				const bytes = pixels.get(ref);
				if (bytes) for (const r of unread) if (r.attachmentId === ref.attachmentId) unread.delete(r);
				return bytes;
			},
		};
		return api.prepareFrame?.(llm, selection, { pixels: reader, route: { onRetry() {} } }, signal, active);
	};
	plan.evidence = (request, messages, vision) => {
		if (!active() || !messages.some(m => m.role === 'user' && m.id === requestId &&
			m.source?.origin === 'character-draw' && m.source.drawRequestId === requestId))
			throw new Error('绘图验收输入已失效。');
		if (request.provider === 'chatgpt-siwc')
			unbind = bindDrawPreviews(request.model, pixels, active, ref => unread.delete(ref));
		return unbind || vision?.matches(request) ? [...messages, message] : messages;
	};

	// The review protocol is private to this exchange. DSH, replay state,
	// memory and QQ all receive the same plain caption. Never release images
	// from a truncated stream, a speculative delta or a tool call.
	return async function* inspect(stream) {
		let terminal, usage;
		async function* checked() {
			for await (const chunk of stream) {
				if (chunk.type === 'usage') usage = chunk;
				if (chunk.type === 'finish') {
					terminal = chunk;
					if (chunk.replayState?.response?.kind === 'pi-ai') {
						yield { type: 'finish', reason: chunk.reason };
						continue;
					}
				}
				yield chunk;
			}
		}
		try {
			const response = await readBackgroundReply(checked(), active);
			if (usage) yield usage;
			if (terminal && ['error', 'aborted'].includes(terminal.reason?.kind)) {
				yield { type: 'finish', reason: terminal.reason };
				return;
			}
			if (!active()) {
				yield { type: 'finish', reason: { kind: 'aborted' } };
				return;
			}
			draw.decision = !unread.size ? review.decide(response?.text) :
				{ approved: [], caption: '这次主聊模型看不到预览，没法验图，我先不发了。' };
			const { caption } = draw.decision;
			yield { type: 'block-start', index: 0, blockType: 'text' };
			yield { type: 'text-delta', index: 0, text: caption };
			yield { type: 'block-end', index: 0, block: { type: 'text', text: caption } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		} finally { close(); }
	};
}

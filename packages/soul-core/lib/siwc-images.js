import { SOURCE_QQ } from '@zhaoyue-soul/shared/channel-hints';
import { qqDocument } from '@zhaoyue-soul/shared/qq-document';
import { importDshPackage } from './hostdeps.mjs';

const { requiredImageOffload } = await importDshPackage('dsh-llm');
const imageBudget = { representation: 'base64', maxBytes: 20 * 1024 * 1024, maxImages: 32 };

export function siwcImageExcess(messages) {
	return requiredImageOffload(messages, imageBudget, block => block.attachment.bytes);
}

// The live prefix planner and the final adapter use the same limit. Count
// repeated references separately, keep the newest and never reopen a block.
export function limitSiwcImages(messages) {
	// A folded QQ document can now have all its live images in a later tool result.
	if (!messages.some(m => m.source?.kind === SOURCE_QQ && m.source.chatType === 'private' &&
		(qqDocument(m.source) || m.content.some(b => b.type === 'image')))) return messages;
	let excess = siwcImageExcess(messages);
	if (!excess) return messages;
	return Object.freeze(messages.map(message => {
		if (!excess || !message.content.some(b => b.type === 'image' && !b.offloaded)) return message;
		const content = message.content.map(block => {
			if (!excess || block.type !== 'image' || block.offloaded) return block;
			excess--;
			return Object.freeze({ ...block, offloaded: true });
		});
		return Object.freeze({ ...message, content: Object.freeze(content) });
	}));
}

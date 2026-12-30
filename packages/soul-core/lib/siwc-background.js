// Background selection is confined to the live subscription catalog. A family
// alias can follow a catalog change, an explicit model or effort cannot.
const families = {
	astra: { model: 'gpt-6.3-astra', matches: /(?:^|[^a-z0-9])astra(?:$|[^a-z0-9])/i },
	sol: { model: 'gpt-6.2-sol', matches: /(?:^|[^a-z0-9])sol(?:$|[^a-z0-9])/i },
};

export function supportsBackgroundModel(service, choice, images) {
	const entry = service.catalog?.find(item => item.id === choice.model);
	if (service.catalog && !entry) return false;
	if (images && (entry?.imageInput ?? entry?.inputModalities?.includes('image')) !== true) return false;
	if (choice.reasoningEffort !== undefined && entry?.reasoningEfforts &&
		!entry.reasoningEfforts.includes(choice.reasoningEffort)) return false;
	return service.supports(choice) === true;
}

export function selectBackgroundModel(service, model, effort, images) {
	const pref = service.preference;
	if (model === 'preferred') {
		if (!pref?.model) return null;
		model = pref.model;
	}
	const family = Object.hasOwn(families, model) ? families[model] : undefined;
	const preferred = family && family.matches.test(pref?.model) ? pref.model : undefined;
	const ids = family ? [preferred, family.model] : [model];
	const catalog = service.catalog;
	if (family && Array.isArray(catalog)) {
		for (const entry of catalog) if (family.matches.test(entry.id)) ids.push(entry.id);
	}
	for (const id of new Set(ids)) {
		if (!id) continue;
		const levels = catalog?.find(item => item.id === id)?.reasoningEfforts;
		const saved = id === pref?.model ? pref.reasoningEffort : undefined;
		const reasoningEffort = effort ?? (levels
			? [saved, 'low', 'medium', levels[0]].find(level => levels.includes(level))
			: saved);
		const choice = { model: id, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) };
		if (supportsBackgroundModel(service, choice, images)) return choice;
	}
	return null;
}

// Only closed text blocks are authoritative. Stream deltas can include drafts
// whose phase isn't known until the provider supplies its terminal replay data.
export async function readBackgroundReply(stream, valid) {
	const blocks = new Map();
	const open = new Set();
	let finish, usage = null;
	for await (const chunk of stream) {
		if (!valid() || finish) return null;
		switch (chunk.type) {
			case 'block-start': case 'text-delta': case 'reasoning-delta':
				if (chunk.blockType === 'tool-call' || blocks.has(chunk.index)) return null;
				open.add(chunk.index);
				break;
			case 'block-end':
				if (!Number.isSafeInteger(chunk.index) || chunk.index < 0 || blocks.has(chunk.index) ||
					!['text', 'reasoning'].includes(chunk.block?.type)) return null;
				open.delete(chunk.index);
				blocks.set(chunk.index, chunk.block);
				break;
			case 'usage': usage = chunk.usage ?? null; break;
			case 'finish':
				if (open.size || chunk.reason?.kind !== 'stop') return null;
				finish = chunk;
				break;
			default: return null;
		}
	}
	if (!finish || !valid()) return null;
	const replay = finish.replayState?.blocks;
	const answer = [];
	for (const [index, block] of [...blocks].sort(([a], [b]) => a - b)) {
		if (block?.type !== 'text' || typeof block.text !== 'string') continue;
		const slot = replay?.[index];
		const item = slot?.item;
		if (replay && !item) return null;
		if (item?.status && item.status !== 'completed') return null;
		if ((item?.type && item.type !== 'message') || (item?.role && item.role !== 'assistant')) continue;
		// The vendor closes even orphaned deltas on response.completed. Require
		// the corresponding native text whenever we have its replay envelope.
		const part = item?.content?.[slot.partIndex ?? 0];
		if (finish.replayState?.response && (part?.type !== 'output_text' || part.text !== block.text)) return null;
		if ([block, item, part].some(part => part?.hidden || part?.redacted || part?.visibility === 'hidden' ||
			(part?.phase && part.phase !== 'final_answer'))) continue;
		answer.push(block.text);
	}
	const text = answer.join('\n').trim();
	return text ? { text, usage } : null;
}

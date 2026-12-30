// These are limits on automatic personal memory. Media and manual searches have
// separate budgets. The persisted tokenBudget is measured in rendered characters.
export const OWNER_RECALL_DEFAULTS = Object.freeze({ ownerTopK: 3, ownerCharBudget: 550, ownerFallbackTopK: 2 });

export function ownerRecallSettings(config) {
	const read = (key, max) => {
		const value = config?.[key];
		return Number.isInteger(value) && value >= 0 && value <= max ? value : OWNER_RECALL_DEFAULTS[key];
	};
	return {
		ownerTopK: read('ownerTopK', 8),
		ownerCharBudget: read('ownerCharBudget', 4000),
		ownerFallbackTopK: read('ownerFallbackTopK', 8)
	};
}

export function ownerRecallLimits(config) {
	const { ownerTopK, ownerCharBudget, ownerFallbackTopK } = ownerRecallSettings(config);
	const charBudget = Math.min(config?.tokenBudget ?? 1200, ownerCharBudget);
	const topK = charBudget > 0 ? Math.min(config?.topK ?? 5, ownerTopK) : 0;
	return { topK, charBudget, fallbackTopK: Math.min(topK, ownerFallbackTopK) };
}

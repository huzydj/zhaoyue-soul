// This check covers the numeric evidence only. Live callers must also match
// the exact room request, session, transcript and any reserved parent.
export function validRoomMatch(proof, { archived = false } = {}) {
	if (proof?.verified !== true) return false;
	const { mode, threshold, score } = proof;
	// Earlier records may omit the mode. Never infer a relaxed follow from the score.
	if (!(archived && mode === undefined) && !['wake', 'barge', 'follow'].includes(mode)) return false;
	if (proof.after !== undefined && mode !== 'follow' && mode !== undefined) return false;
	const minimum = mode === 'follow' ? .40 : .50;
	return Number.isFinite(threshold) && threshold >= minimum &&
		Number.isFinite(score) && score >= threshold && score <= 1;
}

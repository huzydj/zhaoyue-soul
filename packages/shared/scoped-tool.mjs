// DSH 0.4 collects tool declarations before rendering the prompt. Keep the
// unscoped catalog complete for registration checks, but expose this exact
// definition only to eligible sessions. Execution still requires a turn grant.
export function scopedTool(definition, allowed) {
	const visible = scope => scope === undefined || (scope?.id != null && allowed(scope.id) === true);
	return {
		get: (name, scope) => name === definition.name && visible(scope) ? definition : undefined,
		getAll: scope => visible(scope) ? [definition] : []
	};
}

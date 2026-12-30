import { importDshPackage } from '../lib/hostdeps.mjs';

// The same session data → store → projections stack as the 0.4 host. Tests
// opt in to disk storage separately by mounting a sessionPersistence service.
export async function mountDshHost(root, { includeHarnessIdentity = false } = {}) {
	const plugins = [
		'dsh-llm', 'dsh-session-data-persisted', 'dsh-session-store',
		'dsh-session-projection', 'dsh-agent', 'dsh-token-meter', 'dsh-system-prompt',
		...(!root.get('tools') ? ['dsh-tools', 'dsh-tool-registry-native', 'dsh-user-approval'] : []),
		'dsh-agent-loop',
	];
	for (const name of plugins) {
		const plugin = await importDshPackage(name);
		await root.plugin(plugin.default ?? plugin, name === 'dsh-system-prompt' ? { includeHarnessIdentity } : {});
	}
}

// Preserve registration identity across the core and extensions, but let
// the test settle each call through DSH's real batch scheduler without I/O.
export async function mockTools(root, prepare, guards = []) {
	const [{ NativeToolRegistry, executeToolBatch }, { Service }, { scopeOf }] = await Promise.all([
		'dsh-tools/pipeline', 'cordis', 'dsh-scope'
	].map(name => importDshPackage(name)));
	const entries = new NativeToolRegistry();
	const scopes = new Map();
	const changing = method => item => {
		const dispose = entries[method](item);
		root.emit('tools/change');
		return () => { dispose(); root.emit('tools/change'); };
	};
	const registry = {
		register: changing('register'),
		include: changing('include'),
		guard(fn) {
			guards.push(fn);
			return () => {
				const index = guards.indexOf(fn);
				if (index >= 0) guards.splice(index, 1);
			};
		},
		get: (name, scope) => (scopes.get(scope) ?? entries).get(name, scope),
		getRegistration: entries.get.bind(entries),
		getAll: scope => (scopes.get(scope) ?? entries).getAll(scope),
	};
	await root.plugin(class OfflineTools extends Service {
		constructor(ctx) {
			super(ctx, 'tools');
			Object.assign(this, registry);
		}
		setRoot(next) {
			const scope = scopeOf(this.ctx);
			if (scopes.has(scope)) throw Error('Duplicate test tool registry');
			const remove = next.include(entries);
			scopes.set(scope, next);
			return this.ctx.effect(() => () => { scopes.delete(scope); remove(); });
		}
		execute(input) {
			return executeToolBatch(input, {
				executionMode: () => ({ kind: 'exclusive' }),
				prepare,
				complete: (_exec, { result }) => result,
			});
		}
	});
	return registry;
}

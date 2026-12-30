// Load only the MIT backend modules. Use the same DSH classes as the running
// host, even after restoring a machine without an extra node_modules tree.
import { registerHooks } from 'node:module';
import { hostAnchorUrl } from '@zhaoyue-soul/shared/hostdeps';
const source = new URL('../vendor/siwc/', import.meta.url);
const host = hostAnchorUrl();
const deps = new Set(['jose', 'ws', 'zod', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-credentials']);
const hooks = registerHooks({
	resolve(specifier, context, next) {
		if (deps.has(specifier) && context.parentURL?.startsWith(source.href)) {
			return next(specifier, { ...context, parentURL: host.href });
		}
		return next(specifier, context);
	}
});
async function load() {
	try {
		const [auth, storage, adapter, durability] = await Promise.all(
			['auth/index.js','storage/state.js','provider/adapter.js','provider/durability.js']
				.map(path => import(new URL(path, source))));
		return { ...auth, ...storage, ...adapter, ...durability };
	} finally { hooks.deregister(); }
}
export const { SiwcAuth, ConnectionStore, connectionId, ChatGPTSiwcAdapter, confirmedResponses } = await load();

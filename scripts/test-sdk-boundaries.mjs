import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Exercise the actual ESM loader as well as the static graph. In particular,
// dynamic imports made at module scope can pull in an entire optional adapter.
test('offline tools, SDK and desktop adapter load without the application or channel runtimes', async t => {
	const loaded = new Set();
	const root = new URL('../', import.meta.url).href;
	const hooks = registerHooks({
		load(url, context, next) {
			if (url.startsWith(root)) loaded.add(url.slice(root.length));
			return next(url, context);
		}
	});
	t.after(() => hooks.deregister());
	const core = 'packages/soul-core/lib/';
	const has = file => loaded.has(core + file);

	const { readOwnerSession } = await import('@zhaoyue-soul/core/observer');
	assert.equal(typeof readOwnerSession, 'function');
	await import('./instance.mjs');
	assert.equal(has('persona.js'), true);
	assert.equal(has('voice.js') || has('soul-memory.js') || has('owner-brain.js'), false);
	await import('@zhaoyue-soul/core/cli/doctor');
	await import('@zhaoyue-soul/desktop-companion/room-stt');
	assert.equal(has('voice.js'), true);
	assert.equal(has('siwc-routing.js') || has('sdk.js'), false);
	assert.equal(loaded.has('modules/desktop-companion/companion/service.mjs'), false);

	const sdk = await import('@zhaoyue-soul/core/sdk');
	assert.equal(typeof sdk.activeOwnerBinding, 'function');
	assert.equal(Object.hasOwn(sdk, 'ChatGateway'), false);
	await import('@zhaoyue-soul/desktop-companion');
	assert.equal(loaded.has('modules/desktop-companion/companion/service.mjs'), true);
	for (const file of ['index.js', 'gateway.js', 'gateway-inbound.js', 'db.js', 'routes.js', 'channel-runtime.js']) {
		assert.equal(has(file), false, file);
	}
	assert.equal([...loaded].some(file => file.startsWith('addons/douyin/')), false);
	// Hosts that explicitly construct the gateway have a separate export.
	const { ChatGateway } = await import('@zhaoyue-soul/core/gateway');
	assert.equal(typeof ChatGateway, 'function');
	assert.equal(has('gateway.js'), true);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { handleSettingsRoute } from '../lib/panel/routes/settings.js';
import { readShareConfig } from '../lib/desktop-share.js';

const api = { provider: 'vision', model: 'example' };
const basic = { route: 'follow', api: null, fallback: false };
test('屏幕共享的来源和回退需要独立的明确授权', () => {
	assert.deepEqual(readShareConfig({ ownerBrain: { route: 'api', fallbackApi: api } }), basic);
	for (const share of [null, 'api', { route: 'x' }, { route: 'api' }, { fallback: true },
		{ route: 'api', api, fallback: true }, { route: 'api', api: { ...api, provider: 'chatgpt-siwc' } },
		{ api, fallback: 'false' }, { api, retryVision: 'true' }, { route: 'siwc', api, retryVision: true },
		{ ...basic, retryVision: true }]) {
		assert.equal(readShareConfig({ desktopPet: { share } }).route, 'disabled');
	}
});

test('共享设置只接受有效图片模型，拒绝过期确认与非同源提交，不改变主脑', async () => {
	const config = { ownerBrain: { route: 'siwc' }, desktopPet: { trustedHosts: ['example'] } };
	let image = true, saved = 0;
	const deps = {
		getConfig: () => config,
		saveConfig(patch) { saved++; Object.assign(config.desktopPet, patch.desktopPet); },
		llmRouter: {
			validateSelection: async selection => ({ ok: true, selection }),
			llm: () => ({ resolveModelInfo: () => ({ inputModalities: image ? ['image', 'text'] : ['text'] }) })
		}
	};
	async function post(share, expected = basic, origin = true) {
		let result;
		await handleSettingsRoute({ path: '/desktop-share/config', method: 'POST', deps,
			req: { headers: { 'content-type': 'application/json' } }, sameOrigin: () => origin,
			readBody: async () => JSON.stringify({ expected, share }), send: (code, body) => { result = body; } });
		return result.ok;
	}
	const next = { route: 'siwc', api, fallback: true };
	assert.equal(await post(next, basic, false), false);
	assert.equal(await post({ ...next, ignored: 'no' }), false);
	image = false;
	assert.equal(await post(next), false);
	image = true;
	assert.equal(await post(next), true);
	assert.equal(await post(basic), false);
	assert.equal(await post(basic, next), true);
	const retry = { ...basic, api, retryVision: true };
	assert.equal(await post(retry), true);
	assert.equal(await post(basic), false);
	assert.equal(await post(basic, retry), true);
	assert.equal(saved, 4);
	assert.deepEqual(config, { ownerBrain: { route: 'siwc' }, desktopPet: { trustedHosts: ['example'], share: basic } });
});

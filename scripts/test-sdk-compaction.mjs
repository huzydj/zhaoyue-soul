import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Start in a fresh test process. A previous SDK or gateway import would hide
// accidental dependencies behind the module cache.
test('desktop text and history projections do not start the runtime or load audio/model providers', async t => {
	const loaded = new Set();
	const core = new URL('../packages/soul-core/lib/', import.meta.url).href;
	const hooks = registerHooks({
		load(url, context, next) {
			if (url.startsWith(core)) loaded.add(url.slice(core.length));
			return next(url, context);
		}
	});
	t.after(() => hooks.deregister());

	const { companionAnswer } = await import('../modules/desktop-companion/companion/sanitize.mjs');
	assert.equal(companionAnswer('[语音] 【语气：轻松】你好').answer, '你好');
	const { buildPrompts } = await import('../modules/desktop-companion/companion/vision.mjs');
	const speech = buildPrompts({ local: true, voice: true }, () => ({ stepExpressive: true, ttsModel: 'stepaudio-3-tts' }));
	assert.match(speech.chatSystem, /<cot text=/);
	assert.deepEqual([...loaded], []);
	await import('../packages/owner-compaction/history.mjs');
	assert.ok(loaded.has('conversation-settings.js'));
	for (const file of ['siwc-gate.js', 'sol-cache.js', 'session-binding.js']) assert.ok(!loaded.has(file), file);

	await import('@zhaoyue-soul/owner-compaction');
	assert.ok(loaded.has('compaction.js'));
	for (const file of ['gateway-util.js', 'safe-download.js', 'agy-acp.js', 'sdk.js', 'behavior.js', 'voice.js', 'companion-frames.js', 'gateway.js', 'extensions.js',
		'tool-policy.js', 'siwc-routing.js', 'soul-memory.js', 'retrieval.js', 'video-reply.js', 'turn-authority.js']) {
		assert.ok(!loaded.has(file), file);
	}

	// Public aliases must refer to the same authorization and routing state.
	const compaction = await import('@zhaoyue-soul/core/compaction');
	const sdk = await import('@zhaoyue-soul/core/sdk');
	for (const [name, value] of Object.entries(compaction)) assert.equal(sdk[name], value, name);
	const text = await import('@zhaoyue-soul/shared/voice-text');
	for (const name of ['stripVoiceControls', 'stepExpressivePromptLines', 'isStepExpressiveModel', 'isStepfunTts'])
		assert.equal(sdk[name], text[name], name);
	assert.ok(!loaded.has('siwc-routing.js'));
});

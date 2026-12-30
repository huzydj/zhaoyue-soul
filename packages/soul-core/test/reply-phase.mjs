import test from 'node:test';
import assert from 'node:assert/strict';
import { qqAnswer } from '../lib/qq-reply-gate.js';
import { fingerprint } from '../vendor/siwc/provider/replay.js';

function siwcMessage(version) {
	const commentary = { type: 'text', text: '先查一下再答' };
	const answer = { type: 'text', text: '查好了，明天晴天。' };
	return {
		role: 'assistant',
		content: [commentary, answer],
		source: {
			kind: 'model',
			provider: 'chatgpt-siwc',
			model: 'gpt-6.3-astra',
			replayState: {
				response: { version, model: 'gpt-6.3-astra' },
				blocks: [
					{ fingerprint: fingerprint(commentary), item: { type: 'message', role: 'assistant', status: 'completed', phase: 'commentary' } },
					{ fingerprint: fingerprint(answer), item: { type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer' } },
				],
			},
		},
	};
}

function openaiMessage(version) {
	return {
		role: 'assistant',
		content: [
			{ type: 'text', text: '让我整理一下' },
			{ type: 'text', text: '最终回复在这里。' },
		],
		source: {
			kind: 'model',
			provider: 'openai',
			model: 'gpt-6.2-sol',
			replayState: {
				response: { kind: 'pi-ai', version, provider: 'openai', model: 'gpt-6.2-sol', stopReason: 'stop' },
				blocks: [
					{ type: 'text', textSignature: JSON.stringify({ v: 1, id: 'm1', phase: 'commentary' }) },
					{ type: 'text', textSignature: JSON.stringify({ v: 1, id: 'm2', phase: 'final_answer' }) },
				],
			},
		},
	};
}

test('known SIWC v3 and OpenAI v2 filter commentary and confirm final_answer', () => {
	assert.deepEqual(qqAnswer(siwcMessage(3), 'fallback'), { text: '查好了，明天晴天。', final: true });
	assert.deepEqual(qqAnswer(openaiMessage(2), 'fallback'), { text: '最终回复在这里。', final: true });
});

test('unknown future versions still strip commentary safely while degrading final to false', () => {
	assert.deepEqual(qqAnswer(siwcMessage(4), 'fallback'), { text: '查好了，明天晴天。', final: false });
	assert.deepEqual(qqAnswer(openaiMessage(3), 'fallback'), { text: '最终回复在这里。', final: false });
});

test('normalized source.replyPhases works without provider-specific wire format coupling', () => {
	const msg = {
		role: 'assistant',
		content: [
			{ type: 'text', text: '内部思考草稿' },
			{ type: 'text', text: '你好呀！' },
		],
		source: {
			kind: 'model',
			provider: 'future-provider',
			model: 'future-1',
			replyPhases: ['commentary', 'final_answer'],
		},
	};
	assert.deepEqual(qqAnswer(msg, 'fallback'), { text: '你好呀！', final: true });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importDshPackage } from '../lib/hostdeps.mjs';
import { onLoopRequest } from '../lib/loop-request.js';
import { mountDshHost } from './dsh-host.mjs';

const { Context } = await importDshPackage('cordis');
const { LlmAdapter, LlmError, createUserMessage, isAgentLoopRequest } = await importDshPackage('dsh-llm');
const text = value => [{ type: 'text', text: value }];

async function fixture(t) {
	const ctx = new Context();
	t.after(() => ctx.fiber.dispose());
	await mountDshHost(ctx);
	const calls = [], events = [];
	class Adapter extends LlmAdapter {
		async resolveModel(provider, model) {
			return { provider, name: model, id: model, context: { contextWindow: 100_000 } };
		}
		async *stream(request) {
			calls.push(request);
			yield { type: 'block-start', index: 0, blockType: 'text' };
			yield { type: 'text-delta', index: 0, text: 'reply' };
			yield { type: 'block-end', index: 0, block: text('reply')[0] };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	}
	ctx.llm.registerAdapter(['original', 'temporary'], new Adapter());
	const { agent } = await ctx.agents.create({
		sessionId: 'loop-test', agentOptions: { provider: 'original', model: 'fixture' },
	});
	ctx.on('session/event', (session, event) => {
		if (session.id === agent.id) events.push(event.type);
	});
	ctx.on('agent/step-settling', () => events.push('settling'));
	async function speak() {
		agent.send(createUserMessage({ source: { kind: 'user' }, content: text('hello') }), 'next-turn', true);
		await agent.whenIdle();
	}
	return { ctx, agent, calls, events, speak };
}

test('one claim per attempt, frozen request with transient messages, then synchronous settlement before step/end', async t => {
	const { ctx, agent, calls, events, speak } = await fixture(t);
	const attempts = [], projections = [], outgoing = [];
	ctx.on('agent/request', async ({ attempt }, next) => {
		attempts.push(attempt);
		// A retry in the same step should take the unmodified host path.
		if (attempts.length === 1) {
			attempt.register(async (llm, seed, signal) => {
				const handle = await llm.prepareCall({ ...seed, provider: 'temporary' }, signal);
				return { ...handle, stream(request) { outgoing.push(request); return handle.stream(request); } };
			}, request => {
				projections.push(request);
				return [...request.messages, createUserMessage({ source: { kind: 'user' }, content: text('ephemeral') })];
			});
			assert.throws(() => attempt.register(() => {}), /claimed/);
		}
		return next();
	});
	ctx.on('agent/request-finish', (_event, next) => attempts.length === 1 ? { kind: 'retry' } : next());
	await speak();
	assert.deepEqual(calls.map(c => c.provider), ['temporary', 'original']);
	assert.equal(attempts.length, 2);
	assert.notEqual(attempts[0], attempts[1]);
	for (const attempt of attempts) {
		assert.equal(attempt.version, 1);
		assert.ok(Object.isFrozen(attempt));
		assert.throws(() => attempt.register(() => {}), /closed/);
	}
	const [before] = projections, [after] = outgoing;
	assert.ok(isAgentLoopRequest(before) && isAgentLoopRequest(after));
	assert.equal(calls[0].signal, calls[1].signal);
	assert.notEqual(before, after);
	assert.equal(before.signal, after.signal);
	assert.equal(before.tools, after.tools);
	assert.ok([after, after.messages, after.messages.at(-1).content[0]].every(Object.isFrozen));
	assert.equal(calls[0].messages.at(-1).content[0].text, 'ephemeral');
	for (const list of [before.messages, calls[1].messages, agent.session.deriveMessages()])
		assert.doesNotMatch(JSON.stringify(list), /ephemeral/);
	assert.deepEqual(events.filter(e => ['assistant/message', 'settling', 'step/end'].includes(e)),
		['assistant/message', 'settling', 'step/end']);
});

for (const fault of ['throw', 'async', 'cancel', 'missing adapter', 'invalid hook']) {
	test('no outbound request after ' + fault + ', step closes and next request works', async t => {
		const { ctx, agent, calls, events, speak } = await fixture(t);
		let first = true;
		ctx.on('agent/request', async ({ attempt }, next) => {
			if (first) {
				first = false;
				if (fault === 'invalid hook') attempt.register(null);
				attempt.register((llm, seed, signal) => {
					if (fault === 'missing adapter') throw new LlmError('gone', 'NO_ADAPTER');
					return llm.prepareCall(seed, signal);
				}, fault === 'missing adapter' ? undefined : request => {
					if (fault === 'async') return Promise.reject(new Error('async projection'));
					if (fault === 'cancel') {
						agent.cancel({ kind: 'user' });
						return request.messages;
					}
					throw new Error('expired share');
				});
			}
			return next();
		});
		await speak();
		assert.deepEqual(calls, []);
		assert.deepEqual(events.filter(e => ['settling', 'step/end', 'turn/end'].includes(e)), ['settling', 'step/end', 'turn/end']);
		await speak();
		assert.equal(calls.length, 1);
	});
}

test('a failing settling observer cannot skip another observer or the durable step/end', async t => {
	const { ctx, calls, events, speak } = await fixture(t);
	ctx.on('agent/step-settling', () => { throw new Error('test observer'); }, { prepend: true });
	await speak();
	assert.equal(calls.length, 1);
	assert.deepEqual(events.slice(-3), ['settling', 'step/end', 'turn/end']);
});

test('compose in fixed order, reject duplicate contributions, stale scopes, late writes and reused callbacks', async () => {
	const agent = { session: { id: 'test' } };
	const controller = new AbortController();
	const { signal } = controller;
	const seed = { provider: 'api', model: 'fixture' };
	const llm = { prepareCall: config => ({ config }) };
	const ctx = new Context();
	try {
		let prepare, project, late;
		const attempt = { version: 1, register(a, b) { prepare = a; project = b; } };
		const event = { agent, signal, attempt };
		const request = { sessionId: 'test', signal, messages: ['original'] };
		const order = [];
		const addPlugin = (name, handler) => onLoopRequest(ctx, {}, async (_event, next, plan) => {
			late = plan;
			plan[name] = handler;
			return next();
		});
		addPlugin('evidence', (_, list) => { order.push('evidence'); return [...list, 'image']; });
		addPlugin('history', () => { order.push('history'); return { messages: ['filtered'] }; });
		addPlugin('route', (_, open) => { order.push('route'); return open(seed); });
		addPlugin('budget', handle => {
			assert.equal(handle.config, seed);
			order.push('budget');
			return (source, final) => {
				assert.equal(source, request);
				assert.deepEqual(final, ['filtered', 'image']);
				order.push('check');
			};
		});
		const start = payload => ctx.waterfall('agent/request', payload, () => Promise.resolve(seed));
		await assert.rejects(start({ ...event, attempt: undefined }), /主循环扩展/);
		await assert.rejects(start({ ...event, attempt: { version: 2 } }), /主循环扩展/);
		assert.equal(await start(event), seed);
		assert.equal(late.agent, agent);
		assert.equal(late.signal, signal);
		assert.throws(() => { late.history = () => {}; });
		assert.throws(() => project(request), /scope/);
		await prepare(llm, seed, signal);
		agent.session = { id: 'test' };
		assert.throws(() => project(request), /scope/);
		await start(event);
		await prepare(llm, seed, signal);
		assert.throws(() => project({ ...request, sessionId: 'other' }), /scope/);
		assert.deepEqual(project(request), ['filtered', 'image']);
		assert.deepEqual(order, ['route', 'budget', 'route', 'budget', 'history', 'evidence', 'check']);
		assert.throws(() => project(request), /scope/);
		await start(event);
		await prepare(llm, seed, signal);
		controller.abort();
		assert.throws(() => project(request), { name: 'AbortError' });
		addPlugin('history', () => {});
		await assert.rejects(start(event), /duplicate/);
	} finally {
		await ctx.fiber.dispose();
	}
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const id = 'ff237989-8a08-435a-b4c8-1ea3cb95ff77';
const event = {
	type: 'user/message', seq: 9, surfaceOp: 'append',
	data: {
		id, source: { kind: 'fish-soul/qq', chatType: 'private', messageId: '54321' },
		get content() { throw new Error('不应访问原始会话'); }
	}
};
const location = { kind: 'step', step: { step: 2 }, turn: { status: 'closed', end: { data: { reason: { kind: 'completed' } } } } };
const collapsed = { open: false, foldable: false, hasContent: true };
const flush = () => new Promise(resolve => setImmediate(resolve));

function mount(responses = [], legacy = false) {
	let definition, seat, settings, value, cleanup;
	const requests = [], timers = new Map();
	const react = {
		Component: class {},
		createElement: (type, props, ...children) => ({ type, props, children }),
		useState(initial) { return [value ??= initial, next => { value = next; }]; },
		useEffect(effect) { cleanup ??= effect(); }
	};
	const ctx = {
		effect: effect => effect(),
		inject: legacy ? undefined : (_, fn) => fn(ctx),
		configForms: { get(name) { assert.equal(name, 'ui-chat'); return {}; } },
		uiConversation: { events: { register(rule) { definition = rule; } } },
		slots: {
			inject(name, fn) { if (name === 'conversation.chat.node') Array.from(fn()); },
			register(options, component) {
				assert.equal(options.name, 'conversation.chat.node');
				settings = options.inject().hooks.qqChatSettings;
				seat = component;
			}
		}
	};
	const load = ({ factory }) => factory(name => name === 'react' ? react : null).apply(ctx);
	runInNewContext(source, {
		window: { __ModuleLoader__: { load } }, AbortController,
		setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
		clearTimeout: fn => timers.delete(fn),
		async fetch(url, { signal }) {
			requests.push({ url, signal });
			const result = responses.shift();
			if (result instanceof Error) throw result;
			return { json: async () => result };
		}
	});
	function node(at = location) {
		const start = { event, location: at };
		return definition.buildViewNode({ key: 'row', id, start, state: definition.start({}, start) });
	}
	function render(turnProcess = collapsed, mode = 'standard') {
		const slot = seat({ node: node(), turnProcess, useQqChatSettings: f => f({ ...settings, value: { transcriptView: mode } }) });
		return slot && slot.type(slot.props);
	}
	return {
		definition, render, node, timers, requests, unmount: () => cleanup(),
		async tick() {
			const [fn] = [...timers].sort((a, b) => a[1] - b[1])[0];
			timers.delete(fn);
			fn();
			await flush();
		}
	};
}

test('QQ 私聊追加生成独立节点，旧宿主、普通轮次、非正常结尾均不挂载', () => {
	assert.equal(mount([], true).definition, undefined);
	const { definition, node, render, requests } = mount();
	const match = definition.match['user/message'];
	assert.equal(match(event).id, id);
	assert.equal(match(event).exclusive, undefined);
	assert.equal(match({ ...event, surfaceOp: 'replace' }), null);
	for (const patch of [{ kind: 'runtime-context' }, { kind: 'user' }, { chatType: 'group' }, { messageId: 'poke-123' }]) {
		assert.equal(match({ ...event, data: { id, source: { ...event.data.source, ...patch } } }), null);
	}
	assert.equal(match({ ...event, data: { id: '54321', source: event.data.source } }), null);
	assert.equal(node({ ...location, step: { step: 1 } }), null);
	assert.equal(node({ ...location, turn: { status: 'open' } }), null);
	assert.equal(node({ ...location, turn: { status: 'closed', end: { data: { reason: { kind: 'aborted' } } } } }), null);
	assert.equal(node().groupTree, 'turn');
	assert.equal(node().anchorSeq, event.seq);
	assert.equal(render({ ...collapsed, open: true }), null);
	assert.equal(render({ ...collapsed, hasContent: false }), null);
	assert.equal(render(collapsed, 'verbose'), null);
	assert.equal(requests.length, 0);
});

test('只轮询 pending，使用 payload UUID，回执与语音按原序渲染成纯文本', async () => {
	const text = '![图](https://example.invalid/1) <b>文字</b>';
	const view = mount([
		{ pending: true, parts: [] },
		{ pending: false, parts: [{ text, voice: false }, { text: '你好', voice: true }, { text: '无效项' }] }
	]);
	assert.equal(view.render(), null);
	await flush();
	assert.equal(view.requests[0].url, '/api/plugins/fish-soul/qq/held-receipt?id=' + id);
	await view.tick();
	const [label, plain, voice] = view.render().children;
	assert.equal(label.children.join(''), '已发至 QQ');
	assert.equal(plain.children.join(''), text);
	assert.equal(voice.children.join(''), '〔语音〕你好');
	assert.equal(view.render().children.length, 3);
	assert.equal(view.timers.size, 0);
	assert.equal(view.requests.length, 2);
});

test('空回执、网络异常不重试，持续 pending 有界，展开卸载立即取消', async () => {
	for (const result of [{ pending: false, parts: [] }, new Error('offline')]) {
		const view = mount([result]);
		view.render();
		await flush();
		assert.equal(view.render(), null);
		assert.equal(view.timers.size, 0);
		assert.equal(view.requests.length, 1);
	}
	const pending = { pending: true, parts: [] };
	const busy = mount(Array(20).fill(pending));
	busy.render();
	await flush();
	for (let i = 0; i < 15 && busy.timers.size; i++) await busy.tick();
	assert.equal(busy.requests.length, 11);
	assert.equal(busy.timers.size, 0);
	const closing = mount([pending]);
	closing.render();
	closing.unmount();
	await flush();
	assert.equal(closing.requests[0].signal.aborted, true);
	assert.equal(closing.timers.size, 0);
});

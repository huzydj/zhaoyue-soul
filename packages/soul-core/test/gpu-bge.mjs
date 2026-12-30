import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gpuBge, localEmbeddingQuery, makeBgeWarmup } from '../lib/qq-bge.js';
import { EmbeddingClient } from '../lib/retrieval.js';

const cfg = { enabled:true, model:'bge-m3', baseURL:'http://127.0.0.1:11434/v1', apiKey:'test-only' };
const uid = 1001;
const socket = `/run/user/${uid}/zhaoyue-bge.sock`;
const vector = i => Array.from({ length:1024 }, (_, j) => Number(i === j));
const row = index => ({ index, embedding:vector(index) });

// Simulate both transports, including an aborted request while the server is busy.
function offline(t, reply = () => ({ data:[row(0)] })) {
	t.mock.property(process, 'env', { ...process.env, FISH_BGE_GPU:'1', FISH_QQ_BGE_WARM:'1' });
	t.mock.property(process, 'getuid', () => uid);
	const info = { uid, mode:0o140600, isSocket:() => true };
	const stat = t.mock.method(fs, 'lstatSync', () => info);
	const requests = [];
	t.mock.method(http, 'request', (opts, receive) => {
		const req = new EventEmitter();
		req.end = body => {
			const call = { ...opts, body:body && JSON.parse(body) };
			requests.push(call);
			const result = reply(call);
			if (result === undefined) {
				opts.signal.addEventListener('abort', () => req.emit('error', opts.signal.reason), { once:true });
			} else if (result instanceof Error) {
				req.emit('error', result);
			} else {
				const res = Readable.from([JSON.stringify(result)]);
				res.statusCode = 200;
				receive(res);
			}
		};
		return req;
	});
	const fallback = t.mock.method(globalThis, 'fetch', async (_, opts) => ({
		ok:true, json:async () => ({ data:JSON.parse(opts.body).input.map((_, index) => ({ index, embedding:[0,1] })) })
	}));
	const client = overrides => new EmbeddingClient(() => ({ ...cfg, ...overrides }));
	return { info, stat, requests, fallback, client };
}

test('local retrieval and QQ prefetch use the private socket without forwarding credentials', async t => {
	const h = offline(t, ({ body }) => ({ data:body.input.map((_, i) => row(i)).reverse() }));
	const input = ['第一句', '第二句'];
	const result = await h.client().embedDetailed(input);
	assert.deepEqual(result.vectors, [vector(0), vector(1)]);
	const loopback = { baseURL:'http://127.0.0.1:11434/v1/', model:'bge-m3:latest' };
	assert.deepEqual((await h.client(loopback).embed(input)).vectors, result.vectors);
	assert.deepEqual(await localEmbeddingQuery('bge-m3:latest', '预取'), vector(0));
	assert.equal(h.fallback.mock.callCount(), 0);
	assert.equal(h.requests.length, 3);
	for (const [i, req] of h.requests.entries()) {
		assert.equal(h.stat.mock.calls[i].arguments[0], socket);
		assert.equal(req.socketPath, socket);
		assert.equal(req.path, '/v1/embeddings');
		assert.equal(req.method, 'POST');
		assert.equal(req.agent, false);
		assert.equal(req.auth, undefined);
		assert.deepEqual(req.headers, { 'Content-Type':'application/json' });
		assert.deepEqual(req.body, { model:'bge-m3', input:i === 2 ? ['预取'] : input });
	}
});

test('nonlocal endpoints and other models keep their configured route, disabled or incomplete configs stay idle', async t => {
	const h = offline(t);
	for (const overrides of [{ baseURL:'http://example.invalid:11434/v1' }, { model:'other' }]) {
		const result = await h.client(overrides).embedDetailed(['query']);
		assert.deepEqual(result.vectors, [[0,1]]);
		const [url, opts] = h.fallback.mock.calls.at(-1).arguments;
		assert.equal(url, (overrides.baseURL ?? cfg.baseURL) + '/embeddings');
		assert.equal(opts.headers.authorization, 'Bearer ' + cfg.apiKey);
		assert.equal(JSON.parse(opts.body).model, overrides.model ?? cfg.model);
		await makeBgeWarmup()({ ...cfg, ...overrides });
	}
	for (const overrides of [{ enabled:false }, { apiKey:'' }]) {
		assert.equal((await h.client(overrides).embedDetailed(['query'])).error, 'NOT_CONFIGURED');
	}
	assert.equal(await localEmbeddingQuery('other', 'query'), undefined);
	assert.equal(h.fallback.mock.callCount(), 2);
	assert.equal(h.stat.mock.callCount(), 0);
	assert.deepEqual(h.requests, []);
});

test('reject foreign, non-socket, group/world accessible and missing sockets before sending text', async t => {
	const h = offline(t);
	for (const patch of [{ uid:h.info.uid + 1 }, { isSocket:() => false }, { mode:0o620 }, { mode:0o601 }]) {
		h.stat.mock.mockImplementationOnce(() => ({ ...h.info, ...patch }));
		assert.deepEqual((await h.client().embed(['query'])).vectors, [[0,1]]);
	}
	h.stat.mock.mockImplementationOnce(() => { throw Error('ENOENT'); });
	assert.deepEqual((await h.client().embed(['query'])).vectors, [[0,1]]);
	assert.deepEqual(h.requests, []);
});

test('GPU opt-out keeps the original retrieval and credential-free QQ loopback routes', async t => {
	const h = offline(t);
	process.env.FISH_BGE_GPU = '0';
	assert.deepEqual((await h.client().embed(['query'])).vectors, [[0,1]]);
	assert.deepEqual(await localEmbeddingQuery('bge-m3', 'query'), vector(0));
	assert.equal(h.stat.mock.callCount(), 0);
	assert.equal(h.requests.length, 1);
	const [req] = h.requests;
	assert.equal(req.hostname, '127.0.0.1');
	assert.equal(req.port, 11434);
	assert.equal(req.socketPath, undefined);
	assert.deepEqual(req.headers, { 'Content-Type':'application/json' });
});

test('oversize or blank inputs skip GPU without truncating or splitting the batch', async t => {
	const h = offline(t);
	assert.equal(await gpuBge([]), undefined);
	for (const input of [['ok', '长'.repeat(683)], [' '], Array(33).fill('query')]) {
		assert.ok((await h.client().embedDetailed(input)).ok);
		assert.deepEqual(JSON.parse(h.fallback.mock.calls.at(-1).arguments[1].body).input, input);
	}
	assert.equal(h.stat.mock.callCount(), 0);
	assert.deepEqual(h.requests, []);
});

test('invalid GPU vectors or indices invalidate the entire batch', async t => {
	const invalid = [
		[row(0)], [row(0), row(0)], [row(0), row(2)],
		...[ [1], Array(1024).fill(0), Array(1024).fill(1), [null, ...vector(1).slice(1)] ]
			.map(embedding => [row(0), { index:1, embedding }])
	];
	const h = offline(t, () => ({ data:invalid.shift() }));
	const count = invalid.length;
	for (let i = 0; i < count; i++) {
		assert.deepEqual((await h.client().embed(['a','b'])).vectors, [[0,1],[0,1]]);
	}
	assert.equal(h.requests.length, count);
	assert.equal(h.fallback.mock.callCount(), count);
});

test('QQ prefetch retries bad GPU data on loopback with the same query and cancellation signal', async t => {
	const h = offline(t, req => ({ data:req.socketPath ? [{ index:0, embedding:[1] }] : [row(0)] }));
	const { signal } = new AbortController();
	assert.deepEqual(await localEmbeddingQuery('bge-m3:latest', '原文', signal), vector(0));
	assert.equal(h.requests.length, 2);
	const [gpu, retry] = h.requests;
	assert.equal(gpu.socketPath, socket);
	assert.equal(gpu.signal, signal);
	assert.equal(retry.signal, signal);
	assert.equal(retry.hostname, '127.0.0.1');
	assert.equal(retry.port, 11434);
	assert.deepEqual(retry.body, { model:'bge-m3:latest', input:['原文'] });
	assert.equal(h.fallback.mock.callCount(), 0);
});

test('GPU failure and fallback share one deadline, even after most of the budget is spent', async t => {
	t.mock.timers.enable({ apis:['setTimeout'] });
	const h = offline(t, () => {
		t.mock.timers.tick(70);
		return Error('GPU busy');
	});
	h.fallback.mock.mockImplementation((_, { signal }) => new Promise((resolve, reject) => {
		signal.addEventListener('abort', () => reject(signal.reason), { once:true });
	}));
	const pending = h.client().embedDetailed(['query'], { timeoutMs:80 });
	await new Promise(resolve => setImmediate(resolve));
	const signal = h.fallback.mock.calls[0].arguments[1].signal;
	assert.equal(signal, h.requests[0].signal);
	t.mock.timers.tick(9);
	assert.equal(signal.aborted, false);
	t.mock.timers.tick(1);
	assert.equal(signal.aborted, true);
	assert.equal((await pending).error, 'TIMEOUT_80MS');
});

test('timeout and explicit cancellation stop GPU work without issuing a second request', async t => {
	t.mock.timers.enable({ apis:['setTimeout'] });
	const h = offline(t, () => undefined);
	const pending = h.client().embedDetailed(['query'], { timeoutMs:30 });
	t.mock.timers.tick(30);
	assert.equal((await pending).error, 'TIMEOUT_30MS');
	const controller = new AbortController();
	const { signal } = controller;
	const query = localEmbeddingQuery('bge-m3', 'query', signal);
	const lookup = h.client().embedDetailed(['query'], { signal });
	controller.abort();
	await assert.rejects(query, { name:'AbortError' });
	assert.equal((await lookup).ok, false);
	await assert.rejects(localEmbeddingQuery('bge-m3', 'query', signal), { name:'AbortError' });
	assert.equal(h.requests.length, 3);
	assert.ok(h.requests.every(r => r.signal.aborted && r.socketPath === socket));
	assert.equal(h.fallback.mock.callCount(), 0);
});

test('warmup probes GPU health and only warms Ollama with an empty array if needed', async t => {
	let healthy = true;
	const h = offline(t, req => {
		if (req.path === '/health') return healthy ? { status:'ok' } : Error('offline');
		if (req.path === '/api/ps') return { models:[] };
		return { model:'bge-m3', embeddings:[] };
	});
	const ready = {}, cold = {};
	await makeBgeWarmup()(cfg, ready);
	assert.deepEqual(ready, { resident:true });
	healthy = false;
	await makeBgeWarmup()(cfg, cold);
	assert.deepEqual(cold, { started:true, ready:true });
	assert.deepEqual(h.requests.map(r => r.path), ['/health', '/health', '/api/ps', '/api/embed']);
	assert.deepEqual(h.requests.map(r => r.socketPath), [socket, socket, undefined, undefined]);
	assert.deepEqual(h.requests.map(r => r.body), [undefined, undefined, undefined, { model:'bge-m3', input:[] }]);
	assert.equal(h.fallback.mock.callCount(), 0);
});

test('Qwen retrieval prefixes queries consistently and never reuses BGE vectors', async t => {
	const h = offline(t);
	const config = { ...cfg, model:'Qwen3-Embedding-0.6B-Q8_0', baseURL:'http://127.0.0.1:12345/v1' };
	const { localEmbeddingTarget } = await import('../lib/qq-bge.js');
	const { prepareQueryVector } = await import('../lib/retrieval.js');
	const query = '上次约好去哪里？';
	const target = localEmbeddingTarget(config);
	assert.deepEqual(target, { hostname:'127.0.0.1', port:12345 });
	assert.equal(localEmbeddingTarget({ ...config, baseURL:'https://example.org/v1' }), null);
	await makeBgeWarmup()(config);
	await localEmbeddingQuery(config.model, query, undefined, target);
	assert.equal(h.requests.length, 1);
	assert.equal(h.requests[0].socketPath, undefined);
	assert.equal(h.requests[0].port, target.port);
	const [input] = h.requests[0].body.input;
	assert.match(input, /^Instruct: .+\nQuery: 上次约好去哪里？$/);
	const meta = { dim:2, model_id:config.model, generation_id:3, status:'ready' };
	const db = { prepare:() => ({ get:() => meta }) };
	const embedder = h.client(config);
	for (const room of [null, { valid:()=>true, probe:()=>{} }]) {
		const result = await prepareQueryVector({ db, query, room, embeddingCfg:config, embedder });
		assert.equal(result.qf32.length, 2);
	}
	await embedder.embedDetailed([query]);
	assert.deepEqual(h.fallback.mock.calls.map(c => JSON.parse(c.arguments[1].body).input), [[input],[input],[query]]);
	assert.equal(h.requests.length, 1);
});

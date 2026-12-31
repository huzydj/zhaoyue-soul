import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { createDrawPanel } from './panel.mjs';
import { apply } from './index.mjs';
import { generateImage, imageDecoder, loadConfig, readHistory, resolvePaths } from './draw-engine.mjs';
import { keyFile, postDefaults, processImage } from './recipe.mjs';
import { notesFile } from './album-store.mjs';

const http = { type: 'http', url: 'https://service.example/v2/draw', auth: 'bearer',
	body: { text: '{{prompt}}', negative: '{{negative}}', scale: '{{cfg}}', width: '{{width}}', seed: '{{seed}}' } };
const auth = 'fixture-write-only-4512';
const preview = { mode: 'chat', prompt: 'a walk {{character}}', scene: 'cinematic', outfit: 'jacket' };

function fixture(t, raw, overrides = {}) {
	const base = mkdtempSync(join(tmpdir(), 'drawing-panel-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const paths = resolvePaths({ dshHome: base });
	if (raw) writeFileSync(paths.configPath, JSON.stringify(raw));
	const panel = createDrawPanel(paths, overrides);
	const request = async (op, data, current = () => true) => {
		const req = Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
		const result = await panel({ req, current, method: data ? 'POST' : 'GET', path: '/draw/' + op,
			send: (code, body) => ({ code, body }) });
		assert.equal(JSON.stringify(result).includes(auth), false);
		return result;
	};
	const state = async () => (await request('state')).body;
	const read = () => JSON.parse(readFileSync(paths.configPath, 'utf8'));
	return { base, paths, request, state, read };
}

function custom(id, provider) {
	return { providers: { [id]: provider }, chat: { engine: id, fallback: 'none' } };
}

test('drawing panel preserves hidden paths, schedule grants, inherited settings, credentials and other writers', async t => {
	const { paths, request, read, state } = fixture(t, {
		openaiBaseUrl: 'https://legacy.example/v1', refImage: 'identity-sheet.png',
		morning: { scheduleId: 'schedule-private' }, untouched: 'not-visible',
		scenes: { daily: { style: 'chalk', opaque: 4 } },
	}, { chat: { quality: 'high' }, scenes: { daily: { aspect: 'page' } } });
	const base = await state();
	assert.doesNotMatch(JSON.stringify(base), /legacy\.example|identity-sheet|schedule-private|not-visible|opaque/);
	assert.deepEqual(base.locked.sort(), ['chat.quality', 'scenes.daily.aspect']);
	assert.equal(base.config.chat.quality, 'high');
	const save = config => request('save', { revision: base.revision, config });
	for (const config of [{ chat: { quality: 'low' } }, { refImage: 'other' }, { morning: { scheduleId: 'change' } },
		{ paths: {} }, { timeoutMs: 100 }, { defaultScene: 'unknown' }, { sampling: { width: 8000, height: 8000 } },
		{ postprocess: { format: 'bmp' } }, { promptTemplate: '{{eval}}' }, { providers: { other: { ...http, keyId: 'private' } } },
		{ providers: { other: { ...http, body: { prompt: '{{prompt}}', api_key: auth } } } }]) {
		assert.equal((await save(config)).code, 400);
	}
	const result = await save({ ...base.config, scenes: { daily: { aspect: 'page' } }, characterName: 'demo' });
	assert.equal(result.code, 200);
	assert.equal(read().chat, undefined);
	assert.deepEqual(read().scenes.daily, { opaque: 4 });
	assert.equal(read().morning.scheduleId, 'schedule-private');
	assert.equal(read().untouched, 'not-visible');
	assert.equal(read().refImage, 'identity-sheet.png');
	assert.equal((await save({})).code, 409);
	const before = readFileSync(paths.configPath);
	assert.equal((await request('save', { revision: result.body.revision, config: {} }, () => false)).code, 409);
	assert.deepEqual(readFileSync(paths.configPath), before);
	if (process.platform !== 'win32') assert.equal(statSync(paths.configPath).mode & 0o777, 0o600);
});

test('HTTP recipe preview and actual request match, output converted before hashing and private notes', async t => {
	const { paths, request, state, read } = fixture(t);
	const base = await state();
	const config = { ...base.config, ...custom('pencil', http), characterName: 'Demo',
		promptTemplate: '{{character}} / {{outfit}} / {{prompt}}', negativePrompt: 'blur',
		sampling: { cfg: 4.5, seed: 201, steps: 23, width: 768, height: 1024 },
		postprocess: { format: 'webp', maxEdge: 128, quality: 80, stripMetadata: true, saveStickers: false } };
	const draft = { config, revision: base.revision };
	const { body } = await request('preview', { ...draft, sample: preview });
	assert.equal(body.ok, true, body.error);
	assert.deepEqual(body.preview.request.body, { text: 'Demo / jacket / a walk {{character}}', scale: 4.5,
		negative: 'blur', seed: 201, width: 768 });
	assert.equal(Object.hasOwn(body.preview, 'refImage'), false);
	for (const file of [paths.configPath, paths.generatedDir, paths.historyPath, notesFile(paths)]) assert.equal(existsSync(file), false);
	assert.equal((await request('save', draft)).code, 400);
	const saved = await request('save', { ...draft, keys: { pencil: auth } });
	assert.equal(saved.code, 200, saved.body.error);
	assert.deepEqual(saved.body.keyed, ['pencil']);
	assert.doesNotMatch(JSON.stringify(read()), /fixture-write-only/);
	assert.equal(JSON.stringify(saved.body).includes(read().providers.pencil.keyId), false);
	const sharp = imageDecoder();
	const image = await sharp({ create: { width: 256, height: 192, channels: 3, background: '#1199cc' } }).png().toBuffer();
	const sent = [];
	const res = await generateImage({ paths, ...preview, fetchImpl: async (url, options) => {
		sent.push(url);
		assert.deepEqual(JSON.parse(options.body), body.preview.request.body);
		assert.equal(options.headers.Authorization, 'Bearer ' + auth);
		return Response.json({ data: [{ b64_json: image.toString('base64') }] });
	} });
	assert.deepEqual(sent, [http.url]);
	assert.equal(res.engine, 'pencil');
	assert.match(res.relPath, /\.webp$/);
	// Keep libvips' file cache from holding the fixture open on Windows.
	const metadata = await sharp(readFileSync(res.absPath)).metadata();
	assert.deepEqual([metadata.width, metadata.height], [128, 96]);
	assert.equal(readHistory(paths.historyPath)[0].engine, 'pencil');
	const note = JSON.parse(readFileSync(notesFile(paths)));
	assert.equal(note.prompt, preview.prompt);
	assert.equal(note.sha256, res.sha256);
	assert.equal(note.outfit, 'jacket');
	assert.equal(note.creation.prompt, body.preview.request.body.text);
	assert.doesNotMatch(JSON.stringify({ ...note, creation: undefined }), /Demo \/ jacket/);
	assert.doesNotMatch(JSON.stringify(note), /fixture-write-only|service\.example/);
});

test('resize respects the metadata toggle, preserves visual orientation and never upscales', async () => {
	const sharp = imageDecoder();
	const bytes = await sharp({ create: { width: 128, height: 96, channels: 3, background: 'blue' } })
		.withExif({ IFD0: { Artist: 'demo-artist' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
	assert.equal(await processImage(sharp, bytes, postDefaults), bytes);
	for (const stripMetadata of [false, true]) {
		const output = await processImage(sharp, bytes, { ...postDefaults, maxEdge: 64, format: 'webp', stripMetadata });
		const info = await sharp(output).metadata();
		assert.deepEqual([info.width, info.height, info.orientation ?? 1], [48, 64, 1]);
		assert.equal(Boolean(info.exif?.includes('demo-artist')), !stripMetadata);
	}
	assert.equal(await processImage(sharp, bytes, { ...postDefaults, maxEdge: 256 }), bytes);
});

test('PNG workflow comments survive resizing only when metadata retention is requested', async () => {
	const sharp = imageDecoder();
	const png = await sharp({ create: { width: 120, height: 80, channels: 3, background: 'red' } }).png().toBuffer();
	// The same tEXt container as a ComfyUI workflow. Insert it just after IHDR.
	const body = Buffer.from('tEXtworkflow\0{"example":true}');
	const chunk = Buffer.alloc(8 + body.length);
	chunk.writeUInt32BE(body.length - 4);
	body.copy(chunk, 4);
	chunk.writeUInt32BE(crc32(body), body.length + 4);
	const bytes = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
	const comments = (await sharp(bytes).metadata()).comments;
	assert.equal(comments[0].keyword, 'workflow');
	for (const stripMetadata of [true, false]) {
		const result = await processImage(sharp, bytes, { ...postDefaults, maxEdge: 64, stripMetadata });
		const info = await sharp(result).metadata();
		assert.equal(info.width, 64);
		assert.deepEqual(info.comments ?? [], stripMetadata ? [] : comments);
	}
});

test('custom keys are write-only and bound to an ID, destination, adapter and auth mode', async t => {
	const { paths, request, state, read } = fixture(t);
	const make = async (provider, key) => request('save', {
		revision: (await state()).revision, config: custom('own', provider), keys: key ? { own: key } : {}
	});
	assert.equal((await make(http, auth)).code, 200);
	const first = read().providers.own;
	assert.equal((await make({ ...http, model: 'next' })).code, 200);
	const firstKey = keyFile(paths, first.keyId);
	assert.equal(existsSync(firstKey), true);
	if (process.platform !== 'win32') assert.equal(statSync(firstKey).mode & 0o777, 0o600);
	for (const altered of [{ url: 'https://second.example' }, { auth: 'x-api-key' },
		{ type: 'openai', model: 'image' }, { url: 'https://u:p@first.example' }])
		assert.equal((await make({ ...http, ...altered })).code, 400);
	assert.equal(read().providers.own.keyId, first.keyId);
	assert.equal((await make({ ...http, url: 'https://second.example' }, 'second-key')).code, 200);
	assert.equal(existsSync(firstKey), false);
	const config = read();
	config.providers.own.url = 'https://third.example';
	writeFileSync(paths.configPath, JSON.stringify(config));
	await assert.rejects(generateImage({ paths, prompt: 'test', fetchImpl: assert.fail }), /密钥/);
	assert.deepEqual((await state()).keyed, []);
});

test('custom OpenAI references opt in and credentials stay separate from legacy OpenAI', async t => {
	const { paths, state, request } = fixture(t, { refImage: 'identity.png' });
	mkdirSync(paths.workspace, { recursive: true });
	const image = await imageDecoder()({ create: { width: 16, height: 16, channels: 4, background: '#112233' } }).png().toBuffer();
	writeFileSync(join(paths.workspace, 'identity.png'), image);
	for (const useReferences of [false, true]) {
		const provider = { type: 'openai', url: 'https://images.example/v1/', auth: 'none', model: 'image', useReferences };
		const saved = await request('save', { revision: (await state()).revision, config: custom('mine', provider) });
		assert.equal(saved.code, 200);
		if (!useReferences) await assert.rejects(generateImage({ paths, prompt: 'test', extraRefs: ['identity.png'], fetchImpl: assert.fail }), /参考图/);
		const item = await generateImage({ paths, prompt: 'test', fetchImpl: async (url, options) => {
			assert.equal(options.headers.Authorization, undefined);
			assert.equal(url, 'https://images.example/v1/images/' + (useReferences ? 'edits' : 'generations'));
			assert.equal(options.body instanceof FormData, useReferences);
			return Response.json({ data: [{ b64_json: image.toString('base64') }] });
		} });
		assert.equal(item.usedRefImage, useReferences);
		assert.deepEqual(readFileSync(item.absPath), image);
	}
});

test('unknown submission does not trigger the configured alternate, failed settings never silently revert to defaults', async t => {
	const { paths } = fixture(t, { providers: { first: { ...http, auth: 'none' }, next: { ...http, auth: 'none' } },
		chat: { engine: 'first', fallback: 'next' } });
	let calls = 0;
	await assert.rejects(generateImage({ paths, prompt: 'test', fetchImpl: async () => { calls++; throw Error('network'); } }));
	assert.equal(calls, 1);
	writeFileSync(paths.configPath, '{');
	await assert.rejects(generateImage({ paths, prompt: 'test', fetchImpl: assert.fail }), /绘图配置/);
});

test('a missing required image never sends the prompt to another service, and the panel explains the problem', async t => {
	const simple = { ...http, auth: 'none' };
	const single = { ...simple, useReferences: true, body: { ...simple.body, image: '{{image}}' } };
	const config = { providers: { first: single, next: { ...simple, url: 'https://second.example/draw' } },
		chat: { engine: 'first', fallback: 'next' } };
	const { paths, state, request } = fixture(t, config);
	const revision = (await state()).revision;
	const calls = [];
	await assert.rejects(generateImage({ paths, prompt: 'ink', fetchImpl: async url => {
		calls.push(url);
		return new Response(null, { status: 400 });
	} }), /参考图/);
	assert.deepEqual(calls, []);
	const result = await request('preview', { config, revision, sample: preview });
	assert.equal(result.code, 400);
	assert.match(result.body.error, /一张参考图/);
	const invalid = await request('save', { config: custom('first', { ...single, useReferences: false }), revision });
	assert.equal(invalid.code, 400);
	assert.match(invalid.body.error, /参考图/);
	assert.equal((await state()).revision, revision);
});

test('reference permission without a slot is rejected before saving HTTP or ComfyUI recipes', async t => {
	const { request, state } = fixture(t);
	const { revision } = await state();
	for (const provider of [
		{ ...http, auth: 'none' },
		{ type: 'comfyui', url: 'http://localhost:8188', workflow: { 1: { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}' } } } },
	]) {
		const config = custom('custom', { ...provider, useReferences: true });
		const response = await request('save', { config, revision });
		assert.equal(response.code, 400);
		assert.match(response.body.error, /参考图/);
		assert.equal((await state()).revision, revision);
	}
});

test('same-origin download authentication is opt-in per service and revoked for queued requests', async t => {
	const { request, paths, state } = fixture(t);
	const image = await imageDecoder()({ create: { width: 32, height: 32, channels: 3, background: 'white' } }).png().toBuffer();
	const save = async provider => request('save', { revision: (await state()).revision,
		config: custom('studio', provider), keys: { studio: auth } });
	for (const provider of [
		{ ...http, downloadAuth: true, resultType: 'url' },
		{ type: 'openai', url: 'https://image.example/v1', auth: 'x-api-key', model: 'example', downloadAuth: true },
	]) {
		const result = await save(provider);
		assert.equal(result.code, 200, result.body.error);
		assert.equal(result.body.config.providers.studio.downloadAuth, true);
		const settings = loadConfig(paths);
		const calls = [];
		await generateImage({ paths, prompt: 'test', fetchImpl: async (url, init) => {
			calls.push(init.method);
			if (init.method === 'POST') return Response.json({ data: [{ url: '/download' }] });
			assert.equal(url, new URL('/download', provider.url).href);
			assert.equal(init.redirect, 'manual');
			assert.deepEqual(init.headers, provider.type === 'http' ? { Authorization: 'Bearer ' + auth } : { 'X-API-Key': auth });
			return new Response(image);
		} });
		assert.deepEqual(calls, ['POST', 'GET']);
		assert.equal((await request('save', { revision: result.body.revision,
			config: custom('studio', { ...provider, downloadAuth: false }) })).code, 200);
		await assert.rejects(generateImage({ paths, prompt: 'test', settings, fetchImpl: assert.fail }), /授权/);
	}
	for (const provider of [{ ...http, downloadAuth: true }, { ...http, resultType: 'url', downloadAuth: 'no' }])
		assert.equal((await save(provider)).code, 400);
});

test('the supplied ComfyUI graph preserves links, number types, and the output node in the actual saved recipe', async t => {
	const { paths, request, state } = fixture(t);
	const workflow = JSON.parse(readFileSync(new URL('./comfyui.example.json', import.meta.url), 'utf8'));
	const service = { type: 'comfyui', url: 'http://127.0.0.1:8188/api', workflow, outputNode: '9',
		bindings: { prompt: '6.text', negative: '7.text', width: '5.width', height: '5.height',
			cfg: '3.cfg', seed: '3.seed', steps: '3.steps' } };
	const config = { ...custom('local', service), negativePrompt: 'blurry', promptTemplate: '{{prompt}}',
		sampling: { cfg: 5.5, seed: 78, width: 512, height: 768, steps: 26 },
		scenes: { cinematic: { complexity: null } } };
	const body = { revision: (await state()).revision, config };
	const result = await request('save', body);
	assert.equal(result.code, 200);
	assert.equal(result.body.config.scenes.cinematic.complexity, null);
	const plan = await generateImage({ paths, ...preview, dryRun: true, fetchImpl: assert.fail });
	assert.equal(plan.request.url, service.url + '/prompt');
	const graph = plan.request.body.prompt;
	assert.deepEqual(graph[3].inputs, { ...workflow[3].inputs, seed: 78, cfg: 5.5, steps: 26 });
	assert.deepEqual(graph[5].inputs, { width: 512, height: 768, batch_size: 1 });
	assert.equal(graph[6].inputs.text, preview.prompt);
	assert.equal(graph[7].inputs.text, config.negativePrompt);
	assert.deepEqual(graph[9], workflow[9]);
});

test('QQ jobs keep their accepted route and prompt across panel edits, new jobs see the new selection', async t => {
	const service = { ...http, auth: 'none' };
	const services = { first: service, second: { ...service, url: 'https://other.example/draw' } };
	const { paths, request, state } = fixture(t, { chat: { engine: 'first', fallback: 'none' },
		providers: services, promptTemplate: 'before {{prompt}}' });
	const sent = [], results = [];
	const image = await imageDecoder()({ create: { width: 16, height: 16, channels: 3, background: 'blue' } }).png().toBuffer();
	const session = { id: 'test-owner-session' };
	const binding = { kind: 'chat-reply', owner: true, account: '1', sessionId: session.id, bindingId: 5,
		source: 'private:12345', target: 'private:12345' };
	let spec, tool, closeTurn, turn = 1;
	const gateway = {
		isDrawTurnAuthorized: () => true, isMasterPrivateToolSession: () => true,
		masterQq: () => '12345', canDeliverBoundReply: () => true,
		registerOwnerTool: value => { spec = value; }, extensions: { ownerTool: () => spec },
		inbound: { onRevoke: () => () => {} },
		captureDrawTurn: () => ({ binding, session, turn, inputIds: ['test'], callId: 'a' + turn, valid: () => true }),
		async deliverDrawReply(batch, _signal, commit) {
			results.push(batch.items[0]);
			return commit() ? 'sent' : 'failed';
		},
	};
	apply({ get: () => gateway, effect: fn => { const end = fn(); if (typeof end === 'function') t.after(end); },
		on: (topic, cb) => { if (topic === 'session/event') closeTurn = cb; },
		tools: { include: tools => { [tool] = tools.getAll(); } },
	}, { paths, deps: { fetch: async (url, init) => {
		sent.push([url, JSON.parse(init.body).text]);
		return Response.json({ data: [{ b64_json: image.toString('base64') }] });
	} } });
	async function submit(engine) {
		const response = await tool.execute({ action: 'draw', prompt: 'teapot', engine }, { sessionId: session.id });
		assert.match(response, /已受理后台绘图/);
	}
	async function finishTurn(failed) {
		closeTurn(session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
		await t.waitFor(() => assert.equal(results.length, turn), { timeout: 4000 });
		assert.equal(results[turn - 1].failed, failed);
		turn++;
	}
	await submit('auto');
	assert.deepEqual(sent, []);
	const saved = await request('save', { revision: (await state()).revision,
		config: { chat: { engine: 'second' }, promptTemplate: 'after {{prompt}}' } });
	assert.equal(saved.code, 200);
	await finishTurn();
	assert.deepEqual(sent, [[services.first.url, 'before teapot']]);
	// A legacy engine argument produced by the model cannot bypass a custom destination.
	await submit('flare');
	await finishTurn();
	assert.deepEqual(sent[1], [services.second.url, 'after teapot']);
	await submit('auto');
	const moved = await request('save', { revision: (await state()).revision, config: {
		providers: { ...services, second: { ...services.second, url: 'https://moved.example' } },
	} });
	assert.equal(moved.code, 200);
	await finishTurn(true);
	assert.equal(sent.length, 2);
	assert.doesNotMatch(readFileSync(join(paths.dshHome, 'fish-soul', 'draw-jobs.json'), 'utf8'), /teapot|example|{{prompt}}/);
});

test('创作偏好可单独修改，锁定项、未知字段与场景继承互不干扰', async t => {
	const { request, state, read } = fixture(t, {
		creativeGuide: { outfit: '原设', composition: '远景', opaque: 1 }, scenes: { daily: { style: '水彩' } },
	}, { creativeGuide: { outfit: '指定' } });
	const base = await state();
	assert.equal(base.config.creativeGuide.outfit, '指定');
	assert.equal(base.config.creativeGuide.composition, '远景');
	assert.ok(!Object.hasOwn(base.config.creativeGuide, 'opaque'));
	assert.ok(base.locked.includes('creativeGuide.outfit'));
	const save = (config, revision = base.revision) => request('save', { revision, config });
	for (const config of [{ enginePolicy: 'random' }, { promptMode: null }, { scenes: { daily: { enginePolicy: 'inherit' } } },
		{ creativeGuide: { outfit: '覆盖' } }, { creativeGuide: { opaque: 2 } }, { creativeGuide: { avoid: 12 } },
		{ creativeGuide: { aesthetic: 'a'.repeat(513) } }]) {
		assert.equal((await save(config)).code, 400);
	}
	const result = await save({ ...base.config, enginePolicy: 'panel', promptMode: 'concise',
		creativeGuide: { ...base.config.creativeGuide, composition: '', aesthetic: '自然', avoid: '重复' },
		scenes: { daily: { style: '水彩', enginePolicy: 'auto' } } });
	assert.equal(result.code, 200, result.body.error);
	assert.equal(result.body.config.promptMode, 'concise');
	assert.equal(result.body.config.enginePolicy, 'panel');
	assert.equal(result.body.config.scenes.daily.enginePolicy, 'auto');
	assert.deepEqual(read().creativeGuide, { outfit: '原设', opaque: 1, composition: '', aesthetic: '自然', avoid: '重复' });
	assert.equal((await save({ scenes: { daily: { style: '水彩' } } }, result.body.revision)).code, 200);
	assert.deepEqual(read().scenes.daily, { style: '水彩' });
});

test('QQ 返工策略按布尔值保存，非法值或实例锁定时拒绝覆盖', async t => {
	const { request, state, read } = fixture(t, {});
	const base = await state();
	assert.equal(base.config.autoRedraw, true);
	const save = autoRedraw => request('save', { revision: base.revision, config: { autoRedraw } });
	assert.equal((await save('false')).code, 400);
	assert.equal((await save(false)).code, 200);
	assert.equal(read().autoRedraw, false);
	const locked = fixture(t, {}, { autoRedraw:false });
	const blocked = await locked.state();
	assert.ok(blocked.locked.includes('autoRedraw'));
	assert.equal((await locked.request('save', { revision:blocked.revision, config:{ autoRedraw:true } })).code, 400);
});

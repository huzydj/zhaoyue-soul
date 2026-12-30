import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import {
	generateImage, imageDecoder, normalizeExtraRefs, readGeneratedImage, readHistory, readMorningImage, resolvePaths, sendMorning,
} from './draw-engine.mjs';

const first = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const second = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const inline = bytes => Response.json({ data: [{ b64_json: bytes.toString('base64') }] });
const remote = () => Response.json({ data: [{ url: 'https://fixture.invalid/private-image' }] });

function fixture(t) {
	const paths = resolvePaths({ dshHome: fs.mkdtempSync(join(tmpdir(), 'draw-concurrent-')) });
	t.after(() => fs.rmSync(paths.dshHome, { recursive: true, force: true }));
	for (const name of ['OPENAI_IMAGE_API_KEY', 'SEEDREAM_API_KEY']) {
		const prior = process.env[name];
		process.env[name] = 'fake-credential';
		t.after(() => {
			if (prior === undefined) delete process.env[name];
			else process.env[name] = prior;
		});
	}
	const draw = options => generateImage({
		paths, prompt: 'private prompt', nowMs: 1_800_000_000_000, fetchImpl: () => inline(first), ...options,
	});
	return { paths, draw };
}

test('同一秒并发出图按完成顺序追加画史，图片和标签互不覆盖', async t => {
	const { paths, draw } = fixture(t);
	const gate = Promise.withResolvers();
	const pending = draw({ tags: { pose: 'A' }, fetchImpl: () => gate.promise });
	const b = await draw({ tags: { pose: 'B' }, fetchImpl: () => inline(second) });
	gate.resolve(inline(first));
	const a = await pending;
	assert.notEqual(a.relPath, b.relPath);
	assert.deepEqual(readMorningImage(a.absPath), first);
	assert.deepEqual(readMorningImage(b.absPath), second);
	assert.equal(a.sha256, crypto.createHash('sha256').update(first).digest('hex'));
	assert.equal(b.sha256, crypto.createHash('sha256').update(second).digest('hex'));
	assert.deepEqual(fs.readdirSync(paths.generatedDir).sort(), [basename(a.absPath), basename(b.absPath)].sort());
	const rows = fs.readFileSync(paths.historyPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
	assert.deepEqual(rows.map(r => [r.tags.pose, r.relPath]), [['B', b.relPath], ['A', a.relPath]]);
});

test('后台可读取 10–20 MiB 的大图，早安发送保持 10 MiB 限制', async t => {
	const { paths } = fixture(t);
	const limit = 20 * 1024 * 1024;
	const bytes = await imageDecoder()({ create: { width: 2000, height: 2000, channels: 3, background: 'blue' } })
		.png({ compressionLevel: 0 }).toBuffer();
	assert.ok(bytes.length > limit / 2 && bytes.length <= limit);
	fs.mkdirSync(paths.generatedDir, { recursive: true });
	const file = join(paths.generatedDir, 'large.png');
	fs.writeFileSync(file, bytes);
	assert.throws(() => readMorningImage(file), /早安图片.*10 MiB/);
	assert.deepEqual(readGeneratedImage(file, limit), bytes);
	assert.throws(() => readGeneratedImage(file), RangeError);
	fs.truncateSync(file, limit + 1);
	assert.throws(() => readGeneratedImage(file, limit), /20 MiB/);
});

test('写入中断不留下半张图片或临时文件，不重画或记史', async t => {
	const { paths, draw } = fixture(t);
	const write = fs.writeSync;
	t.mock.method(fs, 'writeSync', (fd, bytes, ...args) => {
		if (!Buffer.isBuffer(bytes) || !bytes.equals(first)) return write(fd, bytes, ...args);
		write(fd, bytes, 0, 5);
		throw new Error('simulated full disk');
	});
	const fetchImpl = t.mock.fn(() => inline(first));
	await assert.rejects(draw({ fetchImpl }), /simulated full disk/);
	assert.equal(fetchImpl.mock.callCount(), 1);
	assert.deepEqual(fs.readdirSync(paths.generatedDir), []);
	assert.equal(fs.existsSync(paths.historyPath), false);
});

test('强制生成同名时旧图和原画史保持不变', async t => {
	const { paths, draw } = fixture(t);
	const random = t.mock.method(crypto, 'randomBytes', size => Buffer.alloc(size));
	syncBuiltinESMExports();
	try {
		const a = await draw();
		await assert.rejects(draw({ fetchImpl: () => inline(second) }), { code: 'EEXIST' });
		assert.deepEqual(fs.readFileSync(a.absPath), first);
		assert.deepEqual(fs.readdirSync(paths.generatedDir), [basename(a.absPath)]);
		assert.equal(readHistory(paths.historyPath).length, 1);
	} finally {
		random.mock.restore();
		syncBuiltinESMExports();
	}
});

test('早安确认先于贴纸裁切完成，简报仍将同一张图合为一条', async t => {
	const { paths, draw } = fixture(t);
	await draw({
		scene: 'sticker', tags: { pose: '挥手', lighting: '早晨' },
		onStickerSheet: async () => {
			const [file] = fs.readdirSync(paths.generatedDir);
			await sendMorning({
				paths, image: join(paths.generatedDir, file), caption: '早安', tags: { lighting: '窗边' },
				runQqSend: async () => '已发送 message_id=123',
			});
		},
	});
	const rows = readHistory(paths.historyPath);
	assert.equal(rows.length, 1);
	const [row] = rows;
	assert.deepEqual([row.status, row.scene, row.engine, row.aspect], ['sent', 'sticker', 'flare', 'square']);
	assert.deepEqual([row.caption, row.tags.pose, row.tags.lighting], ['早安', '挥手', '窗边']);
});

test('参考图快照独立于入队后的原文件与附件缓存', t => {
	const { paths } = fixture(t);
	fs.mkdirSync(paths.workspace, { recursive: true });
	const file = join(paths.workspace, 'sheet.png');
	fs.writeFileSync(file, first);
	const cached = Buffer.from(second);
	const refs = normalizeExtraRefs([file, { buffer: cached }], paths);
	fs.writeFileSync(file, second);
	cached.fill(0);
	assert.deepEqual(refs.map(r => r.buffer), [first, second]);
});

test('主请求返回外链后即使只丢失一次授权，也不得下载或转交备用引擎', async t => {
	const { paths, draw } = fixture(t);
	const timings = [];
	let revoked = false;
	const fetchImpl = t.mock.fn(() => {
		revoked = true;
		return remote();
	});
	await assert.rejects(draw({
		fetchImpl, onTiming: info => timings.push(info),
		authorized() {
			const allowed = !revoked;
			revoked = false;
			return allowed;
		},
	}), /授权已失效/);
	assert.equal(fetchImpl.mock.callCount(), 1);
	assert.deepEqual(timings.map(r => r.result), ['cancelled']);
	assert.equal(fs.existsSync(paths.historyPath), false);
});

test('取消前后不发新请求，预览和已取消的轮次不产生引擎计时', async t => {
	const { paths, draw } = fixture(t);
	const timings = [];
	const control = new AbortController();
	let requestSignal;
	const fetchImpl = t.mock.fn((_url, init) => {
		requestSignal = init.signal;
		control.abort();
		return new Response(null, { status: 503 });
	});
	const options = { fetchImpl, signal: control.signal, onTiming: info => timings.push(info) };
	await draw({ ...options, dryRun: true });
	await assert.rejects(draw(options), { name: 'AbortError' });
	await assert.rejects(draw(options), { name: 'AbortError' });
	assert.equal(fetchImpl.mock.callCount(), 1);
	assert.equal(requestSignal.aborted, true);
	assert.deepEqual(timings.map(r => r.result), ['cancelled']);
	assert.equal(fs.existsSync(paths.historyPath), false);
});

test('引擎自身超时仍走原先的备用引擎，不会误判为主人取消', async t => {
	const { draw } = fixture(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const timings = [];
	const control = new AbortController();
	const pending = draw({
		signal: control.signal, configOverrides: { timeoutMs: 15_000 },
		onTiming: info => timings.push(info),
		fetchImpl(_url, { signal }) {
			if (timings.length) return inline(second);
			return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
		},
	});
	t.mock.timers.tick(15_000);
	const result = await pending;
	assert.equal(control.signal.aborted, false);
	assert.equal(result.engine, 'seedream');
	assert.deepEqual(timings.map(r => r.result), ['error', 'ok']);
});

test('失败下载释放响应体后才允许回退，计时仅含尝试序号、结果与阶段耗时', async t => {
	const { draw } = fixture(t);
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	let released = false;
	const timings = [];
	const calls = [];
	const result = await draw({
		onTiming(info) {
			timings.push(info);
			if (info.attempt === 1) throw new Error('observer failed');
			return Promise.reject(new Error('async observer failed'));
		},
		fetchImpl(_url, init) {
			calls.push([init.method || 'GET', released]);
			if (calls.length === 1) {
				now += 11;
				return { ok: true, json() { now += 7; return remote().json(); } };
			}
			if (calls.length === 2) {
				now += 13;
				return { ok: false, status: 503, body: { async cancel() { await Promise.resolve(); released = true; } } };
			}
			now += 23;
			return { ok: true, json() { now += 3; return inline(second).json(); } };
		},
	});
	assert.equal(result.engine, 'seedream');
	assert.deepEqual(calls, [['POST', false], ['GET', false], ['POST', true]]);
	assert.deepEqual(timings, [
		{ attempt: 1, result: 'error', elapsedMs: 31, headersMs: 11, bodyMs: 7, downloadMs: 13 },
		{ attempt: 2, result: 'ok', elapsedMs: 26, headersMs: 23, bodyMs: 3 },
	]);
});

test('连接异常不披露原始错误，备用服务可通过外链下载', async t => {
	const { draw } = fixture(t);
	const timings = [];
	let calls = 0;
	const result = await draw({
		onTiming: info => timings.push(info),
		fetchImpl() {
			if (++calls === 1) throw new Error('private error text');
			return calls === 2 ? remote() : new Response(second);
		},
	});
	assert.equal(calls, 3);
	assert.deepEqual(readMorningImage(result.absPath), second);
	assert.deepEqual(timings[0], { attempt: 1, result: 'error', elapsedMs: timings[0].elapsedMs });
	assert.deepEqual(Object.keys(timings[1]).sort(), ['attempt', 'bodyMs', 'downloadMs', 'elapsedMs', 'headersMs', 'result']);
	assert.equal(timings[1].result, 'ok');
	for (const item of timings) {
		for (const [key, value] of Object.entries(item)) {
			if (key !== 'result') assert.ok(Number.isInteger(value) && value >= 0);
		}
	}
});

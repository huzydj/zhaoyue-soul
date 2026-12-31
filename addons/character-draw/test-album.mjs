import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { buildBrief, imageDecoder, resolvePaths } from './draw-engine.mjs';
import { creativeFeedback, handleAlbumRoute, recordAlbumEvent } from './album.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const headers = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
const old = 'demo-chat-20250513-132546-bcde.png';
const recent = 'demo-morning-20250601-061530-123456abcdef.png';
const solid = (color = 'coral') => imageDecoder()({ create: { width: 704, height: 528, channels: 3, background: color } })
	.withExif({ IFD0: { ImageDescription: 'fixture-only' } }).png().toBuffer();

async function sample(t) {
	const dshHome = mkdtempSync(join(tmpdir(), 'album-test-'));
	t.after(() => rmSync(dshHome, { recursive: true, force: true }));
	const paths = resolvePaths({ dshHome });
	mkdirSync(paths.generatedDir, { recursive: true });
	mkdirSync(paths.attachmentsDir, { recursive: true });
	const png = await solid();
	const image = name => join(paths.generatedDir, name);
	const add = (name, data = png) => {
		writeFileSync(image(name), data);
		return '_generated/' + name;
	};
	const history = row => appendFileSync(paths.historyPath, JSON.stringify(row) + '\n');
	const album = join(dshHome, 'fish-soul', 'private-album');
	const frame = join(dshHome, 'fish-soul', 'album-frame');
	const manifest = () => JSON.parse(readFileSync(join(frame, 'index.json')));
	async function ask(path, body, props = {}) {
		const url = new URL('/album/' + path, 'http://localhost');
		const response = { headers: {} };
		const handled = await handleAlbumRoute({
			path: url.pathname, method: body ? 'POST' : 'GET', url, req: { headers },
			res: {
				setHeader(key, value) { response.headers[key] = value; },
				writeHead(status, values) { response.status = status; Object.assign(response.headers, values); },
				end(data) { response.bytes = data; },
			},
			send(status, json) { Object.assign(response, { status, ...json }); return true; },
			readBody: async () => JSON.stringify(body),
			sameOrigin: req => req.headers['sec-fetch-site'] === 'same-origin',
			...props,
		}, paths);
		assert.equal(handled, true);
		assert.equal(response.headers['cache-control'], 'private, no-store');
		assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
		assert.equal(response.headers['x-content-type-options'], 'nosniff');
		return response;
	}
	return { paths, png, image, add, history, album, frame, manifest, ask };
}

test('both historical naming schemes are indexed without a ledger, unrelated images stay out', async t => {
	const { add, paths, ask, image, frame } = await sample(t);
	add(old);
	add(recent);
	add('manual.png');
	add('not-drawn-chat-20259931-133001-1234.png');
	add('other-20250601-061530-123456abcdef.png');
	add('example-wallpaper-20250401-150000-abcd.png', Buffer.alloc(24));
	add('sample-morning-20250401-150000-abcd.webp');
	const ref = 'ref-morning-20250401-150000-abcd.png';
	paths.excludeRefs = [add(ref)];
	writeFileSync(join(paths.attachmentsDir, old), readFileSync(image(old)));
	const list = await ask('list');
	assert.equal(list.total, 2);
	assert.deepEqual(list.items.map(i => i.date), ['2025-06-01', '2025-05-13']);
	assert.equal(list.frame.enabled, false);
	assert.equal(existsSync(frame), false);
	assert.equal(existsSync(paths.historyPath), false);
	const row = (await ask('photo?id=' + list.items[0].id)).item;
	assert.equal(row.mode, 'morning');
	assert.equal(row.ts, '2025-06-01T06:15:30');
	assert.equal(row.caption, undefined);
	assert.equal(row.prompt, undefined);
	assert.doesNotMatch(JSON.stringify([list, row]), /_generated|demo-|album-test-|ref-morning/);
});

test('scene filters include simple chat drawings and legacy categories even without a preset ID', async t => {
	const { history, add, ask } = await sample(t);
	for (const [name, category] of [['1.png', '四格漫画'], ['2.png', '日常插画'], ['3.png', '婚纱照']])
		history({ relPath: add(name), tags: { category }, status: 'generated', mode: 'chat' });
	history({ relPath: add('4.png'), scene: 'comic', status: 'generated' });
	const { options } = await ask('list');
	assert.equal(options.scenes.length, 3);
	for (const [label, count] of [['四格漫画', 2], ['日常插画', 1], ['婚纱照', 1]]) {
		const value = options.scenes.find(([, option]) => option === label)?.[0];
		assert.ok(value);
		const result = await ask('list?scene=' + encodeURIComponent(value));
		assert.equal(result.total, count);
		assert.ok(result.items.every(item => item.sceneLabel === label));
	}
});

test('refresh sees a restored file even when directory timestamps and size did not advance', async t => {
	const { paths, ask, add } = await sample(t);
	add('unrelated.png');
	// Two quick writes can have the same directory stamp on disk-backed filesystems.
	const stat = fs.lstatSync;
	const initial = stat(paths.generatedDir);
	const fake = t.mock.method(fs, 'lstatSync', (path, ...args) =>
		path === paths.generatedDir ? initial : stat(path, ...args));
	syncBuiltinESMExports();
	try {
		assert.equal((await ask('list')).total, 0);
		add(old);
		assert.equal((await ask('list')).total, 1);
	} finally {
		fake.mock.restore();
		syncBuiltinESMExports();
	}
});

test('new generation details, matching receipts and confirmed captions merge without exposing file names or extra fields', async t => {
	const { add, paths, ask, history, album, png } = await sample(t);
	const relPath = add('legacy.png');
	const first = { relPath, ts: '2025-05-01T02:03:04', engine: 'local', tags: { outfit_style: '白衬衫' } };
	history({ ...first, status: 'sent', caption: '初次配文', messageId: 'hidden-message-id' });
	appendFileSync(paths.historyPath, '\n{invalid json\n');
	history({ ...first, ts: '2025-05-01T02:03:01', status: 'generated', scene: 'cinematic', caption: '不应当显示的草稿' });
	assert.equal(recordAlbumEvent(paths, { ...first, model: 'my-model', mode: 'chat', sha256: digest(png),
		prompt: '星光下奔跑', text: '五月', image: '/tmp/private', apiKey: 'fixture-secret' }), true);
	const { items } = await ask('list');
	assert.equal(items.length, 1);
	assert.match(items[0].id, /^[a-f0-9]{64}$/);
	assert.equal(items[0].sceneLabel, '氛围插画');
	assert.equal(JSON.stringify(items).includes('五月'), false);
	const info = () => ask('photo?id=' + items[0].id);
	assert.equal((await info()).item.caption, '初次配文');
	assert.equal(recordAlbumEvent(paths, { relPath, caption: '看星星！ ![图](_generated/photo.png)', ts: '2025-07-10T12:00:00' }), true);
	const { item } = await info();
	assert.equal(item.ts, '2025-05-01T02:03:01');
	assert.equal(item.caption, '看星星！');
	assert.equal(item.prompt, '星光下奔跑');
	assert.equal(item.outfit, '白衬衫');
	assert.equal(item.model, 'my-model');
	assert.equal(item.text, '五月');
	assert.doesNotMatch(JSON.stringify(item), /legacy.png|hidden-message-id|_generated|fixture-secret|album-test-|sha256/);
	const notes = join(album, 'events.jsonl');
	assert.doesNotMatch(readFileSync(notes, 'utf8'), /fixture-secret|\/tmp\/private/);
	if (process.platform !== 'win32') assert.equal(statSync(notes).mode & 0o777, 0o600);
});

test('originals keep their bytes, downloaded names are opaque, and smaller previews strip EXIF', async t => {
	const { add, ask, png } = await sample(t);
	add(old);
	const { id } = (await ask('list')).items[0];
	const preview = await ask('thumb?id=' + id);
	assert.equal(preview.status, 200);
	assert.equal(preview.headers['content-type'], 'image/jpeg');
	const meta = await imageDecoder()(preview.bytes).metadata();
	assert.equal(meta.width, 480);
	assert.equal(meta.height, 360);
	assert.equal(meta.exif, undefined);
	const photo = await ask('image?id=' + id);
	assert.deepEqual(photo.bytes, png);
	assert.equal(photo.headers['content-type'], 'image/png');
	assert.equal(photo.headers['content-disposition'], undefined);
	const file = await ask('image?id=' + id + '&download=1');
	assert.deepEqual(file.bytes, png);
	assert.match(file.headers['content-disposition'], /^attachment; filename="photo-[0-9a-f]{12}\.png"$/);
});

test('date range, outfit text, scene and engine filtering retain options and stable pagination', async t => {
	const { add, ask, history, image } = await sample(t);
	for (let i = 1; i <= 5; i++) {
		history({ relPath: add('m' + i + '.png'), ts: '2025-05-0' + i + 'T09:00:00', scene: i === 4 ? 'sticker' : 'design',
			status: 'generated', engine: i % 2 ? 'custom' : 'local', tags: { outfit_style: i === 1 ? '正装' : '蓝色长裙' } });
	}
	const first = await ask('list?limit=2');
	assert.equal(first.total, 5);
	assert.deepEqual(first.items.map(x => x.date), ['2025-05-05', '2025-05-04']);
	assert.equal(first.next, first.items[1].id);
	const second = await ask('list?limit=3&after=' + first.next);
	assert.deepEqual(second.items.map(x => x.date), ['2025-05-03', '2025-05-02', '2025-05-01']);
	assert.equal(second.next, null);
	const filtered = await ask('list?from=2025-05-02&to=2025-05-04&outfit=长裙&scene=design&engine=custom');
	assert.equal(filtered.total, 1);
	assert.equal(filtered.items[0].id, second.items[0].id);
	assert.deepEqual(filtered.options.engines, ['custom', 'local']);
	assert.ok(filtered.options.outfits.includes('正装'));
	for (const q of ['limit=0', 'limit=61', 'from=2025-02-29', 'from=2025-01-01&to=2024-12-31', 'after=bogus']) {
		assert.equal((await ask('list?' + q)).status, 400);
	}
	unlinkSync(image('m4.png'));
	assert.equal((await ask('list?after=' + first.next)).status, 400);
	assert.equal((await ask('list')).total, 4);
});

test('parallel favorites survive reload, frame is opt-in and unpublishes removed photos immediately', async t => {
	const { add, ask, frame, manifest, album } = await sample(t);
	add(old);
	add(recent);
	const [a, b] = (await ask('list')).items;
	const star = (row, favorite) => ask('favorite', { id: row.id, favorite });
	await Promise.all([star(a, true), star(b, true)]);
	assert.equal((await ask('list?favorite=1')).total, 2);
	assert.equal(existsSync(frame), false);
	if (process.platform !== 'win32') assert.equal(statSync(join(album, 'settings.json')).mode & 0o777, 0o600);
	assert.equal((await star(a, false)).status, 200);
	assert.equal((await ask('list?favorite=1')).total, 1);
	assert.equal((await ask('photo?id=' + b.id)).item.favorite, true);
	assert.equal((await ask('frame', { enabled: true, intervalSeconds: 45 })).status, 200);
	assert.deepEqual(manifest(), { version: 1, enabled: true, intervalSeconds: 45, images: [b.id + '.jpg'] });
	assert.deepEqual(readdirSync(frame).sort(), [b.id + '.jpg', 'index.json'].sort());
	const rendered = await imageDecoder()(readFileSync(join(frame, b.id + '.jpg'))).metadata();
	assert.equal(rendered.exif, undefined);
	assert.equal(rendered.format, 'jpeg');
	await star(a, true);
	assert.equal(manifest().images.length, 2);
	await star(b, false);
	assert.equal(existsSync(join(frame, b.id + '.jpg')), false);
	assert.deepEqual(manifest().images, [a.id + '.jpg']);
	writeFileSync(join(frame, 'index.json'), '{bad-json');
	assert.equal((await ask('frame', { enabled: false, intervalSeconds: 10 })).status, 200);
	assert.deepEqual(manifest().images, []);
	assert.equal(manifest().enabled, false);
	assert.deepEqual(readdirSync(frame), ['index.json']);
	assert.equal((await ask('list')).favorites, 1);
});

test('a failed frame publish keeps prior favorites private, removes drafts and allows retry', async t => {
	const { add, ask, frame, manifest } = await sample(t);
	add(old);
	const [{ id }] = (await ask('list')).items;
	assert.equal((await ask('favorite', { id, favorite: true })).status, 200);
	const enable = () => ask('frame', { enabled: true, intervalSeconds: 60 });
	// Simulate a replacement failure after the JPEG was generated.
	const index = join(frame, 'index.json');
	mkdirSync(index, { recursive: true });
	assert.equal((await enable()).status, 500);
	const before = await ask('list');
	assert.equal(before.frame.enabled, false);
	assert.equal(before.favorites, 1);
	assert.deepEqual(readdirSync(frame), ['index.json']);
	renameSync(index, join(frame, 'old'));
	assert.equal((await enable()).status, 200);
	assert.deepEqual(manifest().images, [id + '.jpg']);
	assert.equal((await ask('list')).frame.enabled, true);
});

test('same-origin enforced for metadata, image, download and edits, request flags are typed', async t => {
	const { ask, add, frame } = await sample(t);
	add(old);
	const { id } = (await ask('list')).items[0];
	const cross = { req: { headers: { 'sec-fetch-site': 'cross-site' } } };
	for (const endpoint of ['list', 'photo?id=', 'thumb?id=', 'image?download=1&id=']) {
		assert.equal((await ask(endpoint + (endpoint === 'list' ? '' : id), undefined, cross)).status, 403);
	}
	assert.equal((await ask('favorite', { id, favorite: true }, cross)).status, 403);
	assert.equal((await ask('frame', { enabled: true, intervalSeconds: 10 }, cross)).status, 403);
	assert.equal((await ask('favorite', { id, favorite: 'yes' })).status, 400);
	assert.equal((await ask('frame', { enabled: true, intervalSeconds: 9 })).status, 400);
	assert.equal((await ask('frame', { enabled: true, intervalSeconds: 3601 })).status, 400);
	assert.equal((await ask('frame', { enabled: false, intervalSeconds: 11.2 })).status, 400);
	assert.equal((await ask('favorite', { id, favorite: true, junk: 'x'.repeat(2500) })).status, 413);
	assert.equal((await ask('favorite', { id, favorite: true }, { deps: { gateway: { stopped: true } } })).status, 409);
	let mounted = true;
	assert.equal((await ask('frame', {}, { current: () => mounted, readBody: async () => {
		mounted = false;
		return JSON.stringify({ enabled: true, intervalSeconds: 15 });
	} })).status, 409);
	assert.equal((await ask('image?id=..%2F..%2Ffoo.png')).status, 404);
	assert.equal((await ask('unknown')).status, 404);
	assert.equal(existsSync(frame), false);
	assert.equal((await ask('list')).favorites, 0);
});

test('malformed, mismatched and deleted images are never served or sent to the frame', async t => {
	const { ask, add, image, png, paths, manifest } = await sample(t);
	const relPath = add(old);
	recordAlbumEvent(paths, { relPath, sha256: digest(png) });
	const { id } = (await ask('list')).items[0];
	await ask('favorite', { id, favorite: true });
	writeFileSync(image(old), await solid('silver'));
	assert.equal((await ask('image?id=' + id)).status, 404);
	assert.equal((await ask('thumb?id=' + id)).status, 404);
	await ask('frame', { enabled: true, intervalSeconds: 15 });
	assert.deepEqual(manifest().images, []);
	unlinkSync(image(old));
	assert.equal((await ask('image?id=' + id)).status, 404);
	const damaged = add(recent, png.subarray(0, 40));
	assert.ok(damaged);
	const row = (await ask('list')).items[0];
	if (row) {
		assert.equal((await ask('image?id=' + row.id)).status, 404);
		assert.equal((await ask('favorite', { id: row.id, favorite: true })).status, 404);
	}
});

const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

test('ignore foreign history entries, references, linked files and linked generation roots', async t => {
	const { paths, add, ask, image, png, history } = await sample(t);
	const outside = join(paths.attachmentsDir, 'guest.png');
	writeFileSync(outside, png);
	try { symlinkSync(outside, image('link.png')); } catch (error) {
		if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
		t.diagnostic('File symlinks require Windows Developer Mode or elevated permissions. Testing hard links and junctions.');
	}
	linkSync(outside, image('hard.png'));
	paths.excludeRefs = [add('ref.png')];
	for (const relPath of ['_generated/hard.png', '_generated/link.png', '_generated/ref.png', outside, '../guest.png']) {
		history({ relPath, ts: '2025-04-02', status: 'generated', prompt: 'never visible' });
	}
	assert.equal((await ask('list')).total, 0);
	assert.equal(recordAlbumEvent(paths, { relPath: outside }), false);
	add(old);
	const { id } = (await ask('list')).items[0];
	renameSync(paths.generatedDir, paths.generatedDir + '.old');
	symlinkSync(paths.attachmentsDir, paths.generatedDir, directoryLink);
	writeFileSync(join(paths.attachmentsDir, recent), png);
	assert.equal((await ask('list')).total, 0);
	assert.equal((await ask('image?id=' + id)).status, 404);
	paths.generatedDir = paths.attachmentsDir;
	assert.equal((await ask('list')).total, 0);
});

test('linked album state cannot redirect private writes or reads', async t => {
	const { paths, add, ask, album, frame } = await sample(t);
	const relPath = add(old);
	symlinkSync(paths.attachmentsDir, album, directoryLink);
	assert.equal(recordAlbumEvent(paths, { relPath, prompt: 'do not follow' }), false);
	const request = await ask('frame', { enabled: true, intervalSeconds: 30 });
	assert.equal(request.status, 500);
	assert.doesNotMatch(JSON.stringify(request), /album-test-/);
	assert.equal(existsSync(frame), false);
	assert.deepEqual(readdirSync(paths.attachmentsDir), []);
});

test('creation trace is detail-only, digest-bound and never archives raw provider or reference data', async t => {
	const { paths, ask, add, album, png } = await sample(t);
	const relPath = add(recent);
	const creation = { prompt: 'final positive', negative: 'negative', outfit: 'layered', model: 'sun', engine: 'abc',
		size: '960x960', quality: 'high', complexity: 2, steps: 24, cfg: 4, seed: 0, seconds: 1.4, referenceCount: 0,
		attempts: [{ engine: 'other', status: 'failed', reason: 'http_503' }, { engine: 'abc', status: 'success' }] };
	assert.ok(recordAlbumEvent(paths, { relPath, sha256: digest(png), prompt: 'idea',
		creation: { ...creation, key: 'secret', refs: ['/tmp/secret'], attempts: [
			{ ...creation.attempts[0], response: 'secret' }, { ...creation.attempts[1], reason: 'raw secret' },
		] } }));
	assert.ok(recordAlbumEvent(paths, { relPath, sha256: digest(png), caption: 'caption' }));
	assert.doesNotMatch(readFileSync(join(album, 'events.jsonl'), 'utf8'), /secret/);
	const page = await ask('list');
	assert.doesNotMatch(JSON.stringify(page), /positive|negative|creation/);
	const { item } = await ask('photo?id=' + page.items[0].id);
	assert.deepEqual(item.creation, creation);
	assert.equal(item.prompt, 'idea');
	assert.equal(item.caption, 'caption');
	const other = await solid('blue');
	add(recent, other);
	assert.ok(recordAlbumEvent(paths, { relPath, sha256: digest(other), prompt: 'another' }));
	const row = (await ask('list')).items[0];
	assert.notEqual(row.id, item.id);
	const next = (await ask('photo?id=' + row.id)).item;
	assert.equal(next.creation, undefined);
	assert.equal(next.caption, undefined);
});

test('photo notes stay private, opt-in brief feedback respects scene, edits, favorites and revocation', async t => {
	const { paths, ask, add, frame } = await sample(t);
	const relPath = add(recent);
	recordAlbumEvent(paths, { relPath, scene: 'morning', prompt: 'do not copy', tags: { outfit_style: '暖色' } });
	add(old);
	const [{ id }, second] = (await ask('list')).items;
	const edit = (scope, text) => ask('feedback', { id, scope, text, scene: 'comic' });
	assert.equal((await edit('photo', '仅自己看')).status, 200);
	assert.equal((await ask('photo?id=' + id)).item.feedback.text, '仅自己看');
	assert.equal((await ask('photo?id=' + second.id)).item.feedback, undefined);
	assert.equal(await creativeFeedback(paths, 'morning'), '');
	await Promise.all([edit('scene', '逆光/清新 /tmp/secret /etc/private'), ask('favorite', { id, favorite: true })]);
	const brief = await creativeFeedback(paths, 'morning');
	assert.match(brief, /逆光\/清新/);
	assert.match(await buildBrief({ paths, mode: 'morning' }), /逆光\/清新/);
	assert.doesNotMatch(await buildBrief({ paths, scene: 'comic' }), /逆光|清新/);
	assert.match(brief, /暖色/);
	assert.doesNotMatch(brief, /tmp|secret|private|copy|自己|本机/);
	assert.equal(await creativeFeedback(paths, 'comic'), '');
	assert.doesNotMatch(JSON.stringify(await ask('list')), /逆光/);
	await edit('global', '柔和');
	assert.match(await creativeFeedback(paths, 'comic'), /柔和/);
	assert.doesNotMatch(await creativeFeedback(paths, 'morning'), /逆光/);
	assert.equal((await edit('any', 'abc')).status, 400);
	assert.equal((await edit('global', 'a'.repeat(121))).status, 400);
	assert.equal((await ask('feedback', { id, scope: 'global', text: '' }, { sameOrigin: () => false })).status, 403);
	assert.equal((await edit('global', '')).feedback, null);
	assert.match(await creativeFeedback(paths, 'morning'), /暖色/);
	await ask('favorite', { id, favorite: false });
	assert.equal(await creativeFeedback(paths, 'morning'), '');
	assert.equal(existsSync(frame), false);
});

async function deletion(ask, id, scope = 'album') {
	const { revision } = await ask('photo?id=' + id);
	return { id, revision, scope, confirm: true };
}

test('delete checks the original, clears only its records and unpublishes its slide', async t => {
	const { ask, add, paths, png, image, frame, manifest, history, album } = await sample(t);
	const relPath = add(recent), neighbor = add(old);
	const sha256 = digest(png);
	// Both photos have the exact same bytes. Preserve the other photo, old
	// versions with their own digest and unrelated ledger lines.
	history({ relPath: neighbor, status: 'sent', caption: 'neighbor' });
	history({ image: image(recent), status: 'sent', caption: 'remove' });
	history({ relPath, status: 'generated', caption: 'remove' });
	appendFileSync(paths.historyPath, '{broken row\n');
	recordAlbumEvent(paths, { relPath, sha256: digest('old'), caption: 'old-version' });
	recordAlbumEvent(paths, { relPath, sha256, caption: 'remove', scene: 'daily', tags: { outfit_style: 'delete-style' },
		drawRequestId: 'draw-123abc-attempt2', sessionId: 'local-test-session' });
	const file = join(album, 'events.jsonl');
	assert.match(readFileSync(file, 'utf8'), /draw-123abc-attempt2/);
	const [{ id }, b] = (await ask('list')).items;
	const info = await ask('photo?id=' + id);
	assert.doesNotMatch(JSON.stringify(info), /draw-123abc|local-test-session|_generated|drawRequestId/);
	await ask('favorite', { id, favorite: true });
	await ask('favorite', { id: b.id, favorite: true });
	await ask('frame', { enabled: true, intervalSeconds: 50 });
	await ask('feedback', { id, scope: 'global', text: 'delete-feedback' });
	assert.match(await creativeFeedback(paths, 'daily'), /delete-style/);
	const body = await deletion(ask, id, 'all');
	let calls = 0;
	const drawOps = { async beforeDelete(details) {
		calls++;
		assert.equal(details.relPath, relPath);
		assert.equal(details.sha256, sha256);
		assert.equal(details.scope, 'all');
		assert.equal(details.active(), true);
		assert.ok(existsSync(image(recent)));
		assert.match(readFileSync(file, 'utf8'), /local-test-session/);
		history({ relPath: neighbor, caption: 'added while waiting' });
		return { messages: 1, previews: 1, linked: true, hidden: 'never return this' };
	} };
	const [result, duplicate] = await Promise.all([ask('delete', body, { drawOps }), ask('delete', body, { drawOps })]);
	assert.equal(result.status, 200);
	assert.equal(result.messages, 1);
	assert.equal(result.previews, 1);
	assert.equal(result.linked, true);
	assert.equal(result.hidden, undefined);
	assert.equal(duplicate.status, 404);
	assert.equal(calls, 1);
	assert.ok(!existsSync(image(recent)) && existsSync(image(old)));
	assert.deepEqual((await ask('list')).items.map(x => x.id), [b.id]);
	assert.equal((await ask('photo?id=' + id)).status, 404);
	assert.equal((await ask('image?id=' + id)).status, 404);
	assert.equal((await ask('thumb?id=' + id)).status, 404);
	assert.equal((await ask('favorite', { id, favorite: true })).status, 404);
	assert.deepEqual(manifest().images, [b.id + '.jpg']);
	assert.ok(!existsSync(join(frame, id + '.jpg')) && existsSync(join(frame, b.id + '.jpg')));
	assert.doesNotMatch(readFileSync(join(album, 'settings.json'), 'utf8'), /delete-style|delete-feedback/);
	assert.equal(await creativeFeedback(paths, 'daily'), '');
	assert.doesNotMatch(readFileSync(file, 'utf8'), /remove|draw-123abc|local-test-session/);
	assert.match(readFileSync(file, 'utf8'), /old-version/);
	assert.doesNotMatch(readFileSync(paths.historyPath, 'utf8'), /remove/);
	assert.match(readFileSync(paths.historyPath, 'utf8'), /neighbor[^]*broken row[^]*added while waiting/);
	assert.equal(recordAlbumEvent(paths, { relPath, sha256, caption: 'late' }), false);
});

test('album-only deletion purges a stale frame copy even with the frame disabled', async t => {
	const { ask, add, image, frame } = await sample(t);
	add(old);
	const { id } = (await ask('list')).items[0];
	mkdirSync(frame);
	const slide = join(frame, id + '.jpg');
	writeFileSync(slide, 'stale');
	let scope;
	const result = await ask('delete', await deletion(ask, id), { drawOps: {
		beforeDelete: args => { scope = args.scope; return { linked: false }; },
	} });
	assert.equal(scope, 'album');
	assert.equal(result.status, 200);
	assert.equal(result.linked, false);
	assert.equal(existsSync(slide), false);
	assert.equal(existsSync(image(old)), false);
});

test('deletion requires a confirmed local photo version, fails closed on unsafe requests and unknown scope', async t => {
	const { ask, add, paths, image } = await sample(t);
	const relPath = add(old);
	const { id } = (await ask('list')).items[0];
	const body = await deletion(ask, id);
	assert.match(body.revision, /^[a-f0-9]{64}$/);
	assert.equal((await ask('delete')).status, 404);
	for (const invalid of [{ confirm: false }, { scope: 'drop' }, { id: relPath }, { revision: null }, { relPath }])
		assert.equal((await ask('delete', { ...body, ...invalid })).status, 400);
	assert.equal((await ask('delete', body, { sameOrigin: () => false })).status, 403);
	assert.equal((await ask('delete', body, { current: () => false })).status, 409);
	assert.equal((await ask('delete', { ...body, scope: 'all' })).status, 409);
	assert.equal((await ask('delete', { ...body, revision: digest('wrong') })).status, 409);
	paths.excludeRefs = [relPath];
	assert.equal((await ask('delete', body)).status, 404);
	assert.equal(existsSync(image(old)), true);
});

test('context busy, replaced images and stale IDs never remove another photo', async t => {
	const { ask, add, png, image, paths } = await sample(t);
	const relPath = add(recent);
	recordAlbumEvent(paths, { relPath, sha256: digest(png) });
	const { id } = (await ask('list')).items[0];
	const data = await deletion(ask, id, 'all');
	const attempt = beforeDelete => ask('delete', data, { drawOps: { beforeDelete } });
	const denied = await attempt(() => { throw Object.assign(new Error('会话正忙'), { status: 409 }); });
	assert.equal(denied.status, 409);
	assert.equal(denied.error, '会话正忙');
	assert.doesNotMatch((await attempt(() => { throw new Error(image(old)); })).error, /album-test-/);
	assert.ok(existsSync(image(recent)));
	const other = await solid('seagreen');
	const replaced = await attempt(args => {
		add(recent, other);
		assert.equal(args.active(), false);
		return { linked: false };
	});
	assert.equal(replaced.status, 409);
	let entered = false;
	assert.equal((await attempt(() => { entered = true; })).status, 409);
	assert.equal(entered, false);
	assert.deepEqual(readFileSync(image(recent)), other);
});

test('a linked ledger prevents cleanup, including the conversation hook', async t => {
	const { paths, ask, add, album, image } = await sample(t);
	add(old);
	const { id } = (await ask('list')).items[0];
	const body = await deletion(ask, id, 'all');
	mkdirSync(album);
	const foreign = join(paths.attachmentsDir, 'unchanged');
	writeFileSync(foreign, 'keep');
	linkSync(foreign, paths.historyPath);
	let called = false;
	assert.equal((await ask('delete', body, { drawOps: { beforeDelete: () => { called = true; } } })).status, 500);
	assert.equal(called, false);
	assert.equal(readFileSync(foreign, 'utf8'), 'keep');
	assert.equal(existsSync(image(old)), true);
});

test('locked original rolls back local records and the frame, then the panel can retry', async t => {
	const { paths, ask, add, history, album, image, frame } = await sample(t);
	const relPath = add(old);
	history({ relPath, status: 'generated' });
	recordAlbumEvent(paths, { relPath, caption: 'keep until deleted' });
	const { id } = (await ask('list')).items[0];
	await ask('favorite', { id, favorite: true });
	await ask('frame', { enabled: true, intervalSeconds: 30 });
	const body = await deletion(ask, id);
	const snapshot = () => [paths.historyPath, join(album, 'events.jsonl'), join(album, 'settings.json'),
		join(frame, 'index.json'), join(frame, id + '.jpg'), image(old)].map(file => digest(readFileSync(file)));
	const before = snapshot();
	const remove = fs.unlinkSync;
	const lock = t.mock.method(fs, 'unlinkSync', file => {
		if (file === image(old)) throw Object.assign(new Error(file), { code: 'EPERM' });
		return remove(file);
	});
	syncBuiltinESMExports();
	try {
		const failed = await ask('delete', body);
		assert.equal(failed.status, 500);
		assert.doesNotMatch(failed.error, /_generated|album-test-/);
		assert.deepEqual(snapshot(), before);
	} finally {
		lock.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal((await ask('delete', body)).status, 200);
	assert.equal((await ask('list')).total, 0);
});

test('an unlinked legacy conversation is reported and no untrusted paths reach the hook', async t => {
	const { paths, ask, add, image, png } = await sample(t);
	add(old);
	const { id } = (await ask('list')).items[0];
	const body = await deletion(ask, id, 'all');
	const result = await ask('delete', body, { drawOps: { beforeDelete: () => ({ linked: false }) } });
	assert.equal(result.ok, true);
	assert.equal(result.linked, false);
	assert.equal(result.messages, 0);
	assert.equal(result.previews, 0);
	assert.equal(existsSync(image(old)), false);
	add(recent);
	const next = await deletion(ask, (await ask('list')).items[0].id, 'all');
	const outside = join(paths.attachmentsDir, 'unrelated.png');
	writeFileSync(outside, png);
	unlinkSync(image(recent));
	linkSync(outside, image(recent));
	let called = false;
	assert.equal((await ask('delete', next, { drawOps: { beforeDelete: () => { called = true; } } })).status, 404);
	assert.equal(called, false);
	assert.deepEqual(readFileSync(outside), png);
});

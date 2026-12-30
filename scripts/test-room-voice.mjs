import { test } from 'node:test';
import childProcess from 'node:child_process';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { bridgeCredentials, newBridgeToken } from '../modules/desktop-companion/credentials.mjs';
import { voiceHealthTargets } from '../modules/desktop-companion/index.mjs';
import { DesktopVoice, roomSttPort } from '../modules/desktop-companion/voice.mjs';
import { VoiceService, voiceConfig } from '../packages/soul-core/lib/sdk.js';

test('bridge credentials reject short, public, linked and duplicate room files without disabling desktop', { skip: process.platform === 'win32' }, t => {
	const dir = mkdtempSync(join(tmpdir(), 'bridge-credentials-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const desktop = join(dir, 'desktop-pet.token');
	const room = join(dir, 'room-voice.token');
	const write = (file, value) => writeFileSync(file, value, { mode: 0o600 });
	write(desktop, 'a'.repeat(32));
	assert.deepEqual(bridgeCredentials(dir), { desktop: 'a'.repeat(32), room: null, duplicate: false });
	write(room, 'dpapi:v1:' + 'a'.repeat(120));
	assert.equal(bridgeCredentials(dir).room, null);
	write(room, 'b'.repeat(31));
	assert.equal(bridgeCredentials(dir).room, null);
	write(room, 'a'.repeat(32) + '\n');
	assert.equal(bridgeCredentials(dir).duplicate, true);
	write(room, 'b'.repeat(32));
	assert.equal(bridgeCredentials(dir).room, 'b'.repeat(32));
	chmodSync(room, 0o644);
	assert.equal(bridgeCredentials(dir).room, null);
	rmSync(room);
	symlinkSync(desktop, room);
	assert.equal(bridgeCredentials(dir).room, null);
	chmodSync(desktop, 0o644);
	assert.equal(bridgeCredentials(dir).desktop, null);
});

test('health, room and PTT agree on loopback, allowlist and OpenAI transcription protocol', async t => {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
	const make = (sttProvider, sttModel = 'paraformer', sttBaseURL = 'http://localhost:8027/v1') =>
		voiceConfig({ enabled: true, sttApiKey: 'fixture', sttBaseURL, sttProvider, sttModel });
	let config = make('openai'), wav, requests = 0;
	const voice = new VoiceService({ db, getConfig: () => config, fetchImpl: async (url, init) => {
		requests++;
		assert.equal(url, 'http://127.0.0.1:8027/v1/audio/transcriptions');
		assert.equal(init.redirect, 'error');
		wav = Buffer.from(await init.body.get('file').arrayBuffer());
		return Response.json({ text: '合成测试' });
	} });
	const bridge = new DesktopVoice({ db, enabled: () => true }, voice);
	const pcm = Buffer.alloc(32_000);
	const transcribeRoom = () => bridge.transcribe(Object.assign(Readable.from([wav]),
		{ headers: { 'content-type': 'audio/wav' } }), 'room');
	assert.equal(voiceHealthTargets(config).asrPort, 8027);
	assert.equal(roomSttPort(config, { ZHAOYUE_LOCAL_ASR_PORTS: '8026' }), undefined);
	assert.equal(await bridge.transcribePtt(pcm), '合成测试');
	config = make('', 'whisper-1');
	assert.equal(voiceHealthTargets(config).asrPort, 8027);
	assert.equal(await transcribeRoom(), '合成测试');
	for (const denied of [make('minimax', 'whisper-1'), make('dashscope', 'whisper-1'),
		make(''), make('', 'asr-1.0'), make('', 'qwen3-asr-flash'), make('openai', 'whisper', 'https://example.invalid/v1')]) {
		config = denied;
		assert.ok(!voiceHealthTargets(config).asrPort);
		await assert.rejects(transcribeRoom(), { code: 'room_stt_not_local' });
		await assert.rejects(bridge.transcribePtt(pcm), { code: 'room_stt_not_local' });
	}
	assert.equal(requests, 2);
});

test('room launcher waits for gateway startup, stops immediately on invalid credentials', async () => {
	const { waitForRoomBridge } = await import('./room.mjs');
	let n = 0, delays = 0;
	const result = await waitForRoomBridge(17000, 'fixture', async (url, opts) => {
		assert.equal(url, 'http://127.0.0.1:17000/v1/room/health');
		assert.equal(opts.redirect, 'error');
		assert.equal(opts.headers.authorization, 'Bearer fixture');
		if (++n === 1) throw new Error('not listening', { cause: { code: 'ECONNREFUSED' } });
		if (n === 2) return new Response('', { status: 503 });
		return Response.json({ gateway: n === 4 });
	}, () => delays++);
	assert.deepEqual(result, { gateway: true });
	assert.equal(delays, 3);
	await assert.rejects(waitForRoomBridge(17000, 'fixture', async () => new Response('', { status: 403 }),
		() => assert.fail('unexpected retry')), /credentials/);
});

test('bridge credentials round-trip the native format, reject duplication and keep a damaged room isolated', t => {
	const home = mkdtempSync(join(tmpdir(), 'bridge tokens '));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const win = process.platform === 'win32';
	const desktopFile = join(home, 'desktop-pet.token');
	const roomFile = join(home, 'room-voice.token');
	const desktopFileText = newBridgeToken(), roomFileText = newBridgeToken();
	writeFileSync(desktopFile, desktopFileText, { mode: 0o600 });
	writeFileSync(roomFile, roomFileText, { mode: 0o600 });
	const { desktop, room } = bridgeCredentials(home);
	assert.ok(/^[a-f0-9]{64}$/.test(desktop) && /^[a-f0-9]{64}$/.test(room) && room !== desktop);
	if (win) {
		assert.ok(desktopFileText.startsWith('dpapi:v1:') && !desktopFileText.includes(desktop));
		assert.ok(roomFileText.startsWith('dpapi:v1:') && !roomFileText.includes(room));
	} else {
		assert.ok(desktopFileText === desktop + '\n' && roomFileText === room + '\n');
	}
	writeFileSync(roomFile, desktopFileText);
	assert.ok(bridgeCredentials(home).duplicate);
	writeFileSync(roomFile, win ? room : 'short');
	const valid = bridgeCredentials(home);
	assert.ok(valid.desktop === desktop && !valid.room);
	if (win) {
		writeFileSync(desktopFile, 'dpapi:v1:' + Buffer.alloc(280).toString('base64'));
		assert.ok(!bridgeCredentials(home).desktop);
	}
});

test('Windows bridge fails closed for invalid DPAPI envelopes, output and unavailable PowerShell', t => {
	const home = mkdtempSync(join(tmpdir(), 'bridge-dpapi-'));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const file = join(home, 'desktop-pet.token');
	t.mock.property(process, 'platform', 'win32');
	t.mock.property(process, 'env', { SystemRoot: 'C:\\Windows' });
	let calls = 0, value, clear, failed = false;
	const opaque = Buffer.alloc(180, 17).toString('base64');
	t.mock.method(childProcess, 'spawnSync', (shell, args, options) => {
		calls++;
		assert.match(shell, /WindowsPowerShell\\v1\.0\\powershell\.exe$/);
		assert.ok(args.includes('-NonInteractive') && args.includes('-NoProfile'));
		assert.match(args.at(-1), /::CurrentUser/);
		assert.ok(!args.join(' ').includes(options.input));
		assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
		if (failed) return { status: 1, stdout: 'not-for-logs' };
		if (args.at(-1).includes('::Protect(')) {
			value = clear = options.input;
			return { status: 0, stdout: opaque };
		}
		assert.equal(options.input, opaque);
		return { status: 0, stdout: clear };
	});
	const text = newBridgeToken();
	assert.equal(text, 'dpapi:v1:' + opaque + '\n');
	assert.ok(/^[a-f0-9]{64}$/.test(value) && !text.includes(value));
	writeFileSync(file, text);
	assert.ok(bridgeCredentials(home).desktop === value);
	for (const bad of [value, 'dpapi:v1:', 'dpapi:v1:..', text + '\n', text + 'junk', 'dpapi:v2:' + opaque, 'x'.repeat(20000)]) {
		writeFileSync(file, bad);
		assert.equal(bridgeCredentials(home).desktop, null);
	}
	assert.equal(calls, 2, 'malformed input must not reach PowerShell');
	writeFileSync(file, text);
	for (clear of ['invalid', 'A'.repeat(64), value + '\n']) assert.equal(bridgeCredentials(home).desktop, null);
	failed = true;
	assert.equal(bridgeCredentials(home).desktop, null);
	assert.throws(() => newBridgeToken(), error => /DPAPI/.test(error.message) && !error.message.includes('not-for-logs'));
});

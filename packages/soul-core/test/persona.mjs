import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { loadPersona, normalizeCard, savePersonaCard, undoPersona } from '../lib/persona.js';

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), 'persona-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return { dir, json: join(dir, 'persona.json'), png: join(dir, 'persona.png') };
}

function pngCard(card) {
	function chunk(type, data) {
		const bytes = Buffer.alloc(data.length + 12);
		bytes.writeUInt32BE(data.length);
		bytes.write(type, 4);
		data.copy(bytes, 8);
		bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
		return bytes;
	}
	return Buffer.concat([
		Buffer.from('89504e470d0a1a0a', 'hex'),
		chunk('IHDR', Buffer.from('00000001000000010806000000', 'hex')),
		chunk('tEXt', Buffer.from('chara\0' + Buffer.from(JSON.stringify(card)).toString('base64'))),
		chunk('IDAT', deflateSync(Buffer.alloc(5))),
		chunk('IEND', Buffer.alloc(0))
	]);
}

test('JSON takes precedence over PNG, including when JSON is unreadable or lacks a valid identity', t => {
	const { dir, json, png } = fixture(t);
	writeFileSync(png, pngCard({ data: { name: '原角色' } }));
	assert.equal(loadPersona(dir).source, 'persona.png');
	for (const card of [null, [], {}, { data: null, name: '外层' }, { data: { name: '  ' } }, { name: 12 }, { char_name: {} }]) {
		writeFileSync(json, JSON.stringify(card));
		assert.throws(() => loadPersona(dir), /persona\.json.*name/);
		assert.throws(() => normalizeCard(card), /name/);
	}
	writeFileSync(json, '{');
	assert.throws(() => loadPersona(dir), /persona\.json.*解析失败/);
	writeFileSync(json, JSON.stringify({ char_name: '阿岚', char_persona: '{{char}}喜欢散步' }));
	assert.match(loadPersona(dir).staticText, /阿岚喜欢散步/);
});

test('undo validates both PNG and JSON backups before changing the active persona', t => {
	const { dir, json, png } = fixture(t);
	const original = pngCard({ data: { name: '原角色' } });
	writeFileSync(png, original);
	savePersonaCard(dir, { name: '新角色' });
	const saved = readFileSync(json);
	writeFileSync(png, 'broken');
	assert.throws(() => undoPersona(dir), /persona\.png/);
	assert.deepEqual(readFileSync(json), saved);
	writeFileSync(png, original);
	undoPersona(dir);
	assert.equal(loadPersona(dir).name, '原角色');
	writeFileSync(json, saved);
	savePersonaCard(dir, { name: '当前角色' });
	writeFileSync(join(dir, 'persona.prev.json'), '{');
	assert.throws(() => undoPersona(dir), /persona\.prev\.json/);
	assert.equal(loadPersona(dir).name, '当前角色');
});

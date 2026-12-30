import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyPatch, parsePatch, reversePatch } from 'diff';
import { checkLoop } from './dsh/loop.mjs';

const root = new URL('../', import.meta.url);
const scope = 'node_modules/@deepseek-ai';
const entry = scope + '/dsh-agent-loop/lib/index.js';
const installed = readFileSync(new URL(entry, root), 'utf8');
const patch = readFileSync(new URL('./dsh/agent-loop.patch', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), 'local DSH test '));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const appDir = join(dir, 'app');
	const home = join(dir, 'empty');
	const file = join(appDir, entry);
	mkdirSync(join(appDir, scope, 'dsh-agent-loop/lib'), { recursive: true });
	for (const name of ['dsh', 'dsh-agent-loop']) {
		const manifest = scope + '/' + name + '/package.json';
		cpSync(new URL(manifest, root), join(appDir, manifest));
	}
	cpSync(new URL('node_modules/diff', root), join(appDir, 'node_modules/diff'), { recursive: true });
	cpSync(new URL('./dsh/', import.meta.url), join(appDir, 'scripts/dsh'), { recursive: true });
	const original = applyPatch(installed, reversePatch(parsePatch(patch)[0]));
	assert.ok(original && original !== installed);
	writeFileSync(file, original);
	const run = (script, ...args) => spawnSync(process.execPath, [script, ...args], {
		cwd: appDir, encoding: 'utf8', timeout: 15_000,
		env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DSH_APP_DIR: appDir, DSH_HOME: home, HOME: dir },
	});
	const install = () => run('scripts/dsh/loop.mjs', '--install');
	return { dir, appDir, file, original, home, run, install };
}

test('DSH installation is local and repeatable, skipped scripts stop before any profile writes', t => {
	const { appDir, file, original, home, install, run } = fixture(t);
	assert.match(checkLoop(), /主循环扩展 v1/);
	assert.throws(() => checkLoop({ appDir }), /npm ci/);
	assert.throws(() => checkLoop({ env: { DSH_HOST_MODULES: join(appDir, scope) } }), /npm ci/);
	for (const command of ['init', 'doctor', 'start']) {
		const result = run(fileURLToPath(new URL('./' + command + '.mjs', import.meta.url)), '--dsh-home', home);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /DSH 主循环检查失败/);
	}
	assert.equal(existsSync(home), false);
	assert.equal(readFileSync(file, 'utf8'), original);
	const once = install();
	assert.equal(once.status, 0, once.stderr);
	assert.equal(install().status, 0);
	assert.equal(readFileSync(file, 'utf8'), installed);
	assert.equal(checkLoop({ appDir, env: { DSH_HOST_MODULES: join(appDir, 'node_modules') } }), checkLoop());
	assert.deepEqual(readdirSync(join(appDir, scope, 'dsh-agent-loop/lib')), ['index.js']);
});

test('unknown builds, damaged patches and changed versions never replace DSH', t => {
	const { appDir, file, install, original } = fixture(t);
	writeFileSync(file, original + '// vendor build');
	assert.match(install().stderr, /未知的 DSH/);
	assert.equal(readFileSync(file, 'utf8'), original + '// vendor build');
	writeFileSync(file, original);
	writeFileSync(join(appDir, 'scripts/dsh/agent-loop.patch'), patch.replace('version: 1,', 'version: 2,'));
	assert.match(install().stderr, /补丁校验失败/);
	const manifest = join(appDir, scope, 'dsh-agent-loop/package.json');
	const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
	writeFileSync(manifest, JSON.stringify({ ...pkg, version: '0.0.0' }));
	assert.match(install().stderr, /版本与主循环扩展不匹配/);
	assert.equal(readFileSync(file, 'utf8'), original);
});

test('DSH install does not follow a linked dependency directory outside the project', t => {
	const { dir, appDir, file, install, original } = fixture(t);
	const lib = join(appDir, scope, 'dsh-agent-loop/lib');
	const other = join(dir, 'other');
	mkdirSync(other);
	writeFileSync(join(other, 'index.js'), original);
	rmSync(lib, { recursive: true });
	symlinkSync(other, lib, 'junction');
	assert.match(install().stderr, /只允许更新本项目/);
	assert.equal(readFileSync(file, 'utf8'), original);
});

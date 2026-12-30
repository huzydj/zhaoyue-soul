import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hostAnchorUrl, importDshPackage, resolveDshPackagePath } from '../packages/shared/hostdeps.mjs';

function host(t) {
	const root = mkdtempSync(join(tmpdir(), 'dsh-layout-'));
	const saved = { DSH_APP_DIR: process.env.DSH_APP_DIR, DSH_HOST_MODULES: process.env.DSH_HOST_MODULES };
	t.after(() => {
		rmSync(root, { recursive: true, force: true });
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name]; else process.env[name] = value;
		}
	});
	process.env.DSH_APP_DIR = root;
	delete process.env.DSH_HOST_MODULES;
	writeFileSync(join(root, 'package.json'), '{}');
	return root;
}

function install(base, name, value) {
	const dir = join(base, 'node_modules', '@deepseek-ai', name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/' + name,
		type: 'module', exports: { '.': './index.js', './pipeline': './index.js' } }));
	writeFileSync(join(dir, 'index.js'), value);
	return dir;
}

test('plugin imports and the SIWC loader use the CLI dependency tree, including nested public subpaths', async t => {
	const root = host(t);
	const cli = install(root, 'dsh', '');
	const flat = install(root, 'dsh-tools', 'export const token = {}');
	assert.equal(resolveDshPackagePath('dsh-tools'), join(flat, 'index.js'));
	const nested = install(cli, 'dsh-tools', 'export const token = {}');
	assert.equal(fileURLToPath(hostAnchorUrl()), join(cli, 'package.json'));
	assert.equal(resolveDshPackagePath('@deepseek-ai/dsh-tools/pipeline'), join(nested, 'index.js'));
	const expected = createRequire(join(cli, 'package.json'))('@deepseek-ai/dsh-tools');
	assert.equal((await importDshPackage('dsh-tools')).token, expected.token);
	assert.equal((await importDshPackage('dsh-tools/pipeline')).token, expected.token);
});

test('explicit DSH module scope wins and a broken host import never switches registries', async t => {
	const root = host(t);
	install(root, 'dsh-tools', 'export const token = {}');
	const alt = join(root, 'alt');
	const cli = install(alt, 'dsh', '');
	install(cli, 'dsh-tools', "throw Error('broken synthetic registry')");
	for (const modules of [dirname(cli), dirname(dirname(cli))]) {
		process.env.DSH_HOST_MODULES = modules;
		assert.equal(fileURLToPath(hostAnchorUrl()), join(cli, 'package.json'));
		await assert.rejects(importDshPackage('dsh-tools'), /broken synthetic registry/);
		assert.equal(await importDshPackage('dsh-tools', { optional: true }), null);
	}
});

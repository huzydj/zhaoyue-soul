import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { importDshPackage } from '../packages/shared/hostdeps.mjs';
import { dshHome, instanceLayers, instancePanel, deepMerge, environmentSettings } from '../packages/shared/instance.mjs';
import { dshCommand, roomProcess, root, templates } from './instance.mjs';
import { hash } from './profile-files.mjs';
import { bridgeCredentials } from '@zhaoyue-soul/desktop-companion/credentials';

test('plugins resolve one state directory for both launcher and direct DSH use', () => {
	assert.equal(dshHome({}), join(homedir(), '.dsh'));
	assert.equal(dshHome({ DSH_HOME: '  ' }), dshHome({}));
	assert.equal(dshHome({ DSH_HOME: '  ./second instance  ' }), join(process.cwd(), 'second instance'));
});

test('DSH launcher uses the local Node entry on Windows and respects explicit binaries', t => {
	const app = mkdtempSync(join(tmpdir(), 'DSH app & test '));
	t.after(() => rmSync(app, { force: true, recursive: true }));
	const custom = join(app, 'my dsh.exe');
	assert.deepEqual(dshCommand(app, custom, 'win32'), { bin: custom, binArgs: [] });
	assert.deepEqual(dshCommand(app, '', 'linux'), { bin: join(app, 'node_modules/.bin/dsh'), binArgs: [] });
	const pkg = join(app, 'node_modules/@deepseek-ai/dsh');
	mkdirSync(pkg, { recursive: true });
	const manifest = join(pkg, 'package.json');
	writeFileSync(manifest, JSON.stringify({ bin: { dsh: 'bin/run me.js' } }));
	assert.deepEqual(dshCommand(app, '', 'win32'), { bin: process.execPath, binArgs: [join(pkg, 'bin/run me.js')] });
	writeFileSync(manifest, '{}');
	assert.throws(() => dshCommand(app, '', 'win32'), /DSH entry missing/);
});

function fixture(t) {
	const base = mkdtempSync(join(tmpdir(), 'companion config '));
	t.after(() => rmSync(base, { force: true, recursive: true }));
	const config = join(base, 'instance.json');
	const env = { PATH: process.env.PATH, HOME: base, ZHAOYUE_CONFIG: config };
	if (process.platform === 'win32') Object.assign(env, {
		SystemRoot: process.env.SystemRoot, USERPROFILE: base, TEMP: base, TMP: base
	});
	const set = obj => writeFileSync(config, JSON.stringify(obj), { mode: 0o600 });
	function cli(name, args = [], success = true) {
		const r = spawnSync(process.execPath, [join(root, 'scripts', name + '.mjs'), ...args], { cwd: base, env, encoding: 'utf8' });
		assert.equal(r.status === 0, success, r.stderr + r.stdout);
		return r.stdout + r.stderr;
	}
	return { base, config, set, env, cli };
}

test('search addon selects its providers even with usable host search, without overriding an instance overlay', async t => {
	const { base, cli, env, set } = fixture(t);
	const config = { addons: { 'web-search-routing': true } };
	function webConfig() {
		set(config);
		cli('init');
		const dsh = JSON.parse(cli('start', ['--print-cmd']));
		const dump = spawnSync(dsh.bin, [...dshCommand(root).binArgs, '--profile', 'web', '--dump-config'], {
			cwd: base, env: { ...env, DSH_HOME: dsh.dshHome }, encoding: 'utf8', timeout: 20_000
		});
		assert.equal(dump.status, 0, dump.stderr);
		// The dump also contains host-specific !!js tags on unrelated plugins.
		return parse(dump.stdout, { logLevel: 'error' }).find(row => row.id === 'web').config;
	}
	const { Context } = await importDshPackage('cordis');
	const { WebRuntime } = await importDshPackage('dsh-web');
	const ctx = new Context();
	t.after(() => ctx.fiber.dispose());
	await ctx.plugin(WebRuntime, webConfig());
	const web = ctx.get('web');
	for (const id of ['deepseek-official', 'deepseek-search-api', 'parallel-deepseek-tavily']) {
		web.registerSearchProvider({ id, available: () => true, search: async () => ({ sources: [{ title: id }] }) });
	}
	for (const id of ['http', 'fish-local-extract']) {
		web.registerFetchProvider({ id, available: () => true, fetch: async () => ({ id }) });
	}
	for (const llmProvider of ['deepseek-official', 'primary']) {
		const result = await web.search({ query: 'fixture', llmProvider });
		assert.equal(result.sources[0].title, 'parallel-deepseek-tavily');
	}
	assert.equal((await web.fetch({ url: 'https://example.invalid/' })).id, 'fish-local-extract');
	writeFileSync(join(base, 'overlay.yml'), '- id: web\n  config: { searchProvider: custom, fetchProvider: http }\n');
	config.dsh = { overlayFile: 'overlay.yml' };
	assert.deepEqual(webConfig(), { searchProvider: 'custom', fetchProvider: 'http' });
	delete config.dsh;
	config.addons['web-search-routing'] = false;
	assert.deepEqual(webConfig(), { fetchProvider: 'http' });
});

test('stock DSH profile and actual template loaders work without a private DSH installation', t => {
	const { set, cli, base } = fixture(t);
	set(JSON.parse(readFileSync(join(templates, 'instance.example.json'))));
	cli('init');
	assert.equal(JSON.parse(readFileSync(join(base, 'state/fish-soul/persona.json'))).data.name, '小汐');
	const entry = join(base, 'state/profiles/web/cordis.yml');
	const before = readFileSync(entry, 'utf8');
	const doctor = cli('doctor');
	assert.equal(readFileSync(entry, 'utf8'), before, 'diagnostics must not rewrite the running profile');
	const manifest = JSON.parse(readFileSync(join(root, 'package.json')));
	const host = JSON.parse(readFileSync(join(root, 'node_modules/@deepseek-ai/dsh/package.json')));
	assert.ok(doctor.includes('DSH ' + manifest.dependencies['@deepseek-ai/dsh'] + ' 与项目一致'));
	assert.equal(manifest.engines.node, host.engines.node);
	assert.match(doctor, /词条 3，禁词 2/);
	assert.match(doctor, /心情条目 5/);
	const cmd = JSON.parse(cli('start', ['--print-cmd', '--port', '0']));
	const launcher = dshCommand(root);
	assert.equal(cmd.bin, launcher.bin);
	assert.deepEqual(cmd.args, [...launcher.binArgs, '--profile', 'web', '--host', '127.0.0.1', '--port', '0', '--no-open']);
	assert.equal(cmd.dshHome, join(base, 'state'));
});

test('the launcher keeps new local DSH text private and respects stricter owner permissions', {
	skip: process.platform === 'win32'
}, t => {
	const { base, env, set, cli } = fixture(t);
	set({});
	cli('init');
	env.DSH_BIN = join(base, 'local-write.mjs');
	writeFileSync(env.DSH_BIN, `#!/usr/bin/env node
		import { importDshPackage } from ${JSON.stringify(import.meta.resolve('../packages/shared/hostdeps.mjs'))};
		const { Context } = await importDshPackage('cordis');
		const { LocalFileSystem } = await importDshPackage('dsh-fs-local');
		const ctx = new Context();
		await ctx.plugin(LocalFileSystem, {});
		const fs = ctx.get('fs');
		await fs.writeText(await fs.resolve(process.env.OUTPUT), 'private');
		await ctx.fiber.dispose();
	`, { mode: 0o700 });
	for (const [mask, mode] of [[0o022, 0o600], [0o222, 0o400]]) {
		env.OUTPUT = join(base, 'note-' + mask);
		const code = `process.umask(${mask}); await import(${JSON.stringify(import.meta.resolve('./start.mjs'))})`;
		const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		assert.equal(statSync(env.OUTPUT).mode & 0o777, mode);
	}
});

test('DSH Web welcome acknowledgement survives restart and model changes without adopting other edits', t => {
	const { base, set, cli } = fixture(t);
	set({});
	cli('init');
	const patch = join(base, 'state/profiles/web/cordis.patch.yml');
	const marker = join(base, 'state/.zhaoyue-instance');
	const generated = readFileSync(patch, 'utf8');
	// DSH writes this volatile entry on the first visit, leaving the
	// launcher's SHA-256 of the original generated patch unchanged.
	const welcome = '- id: ui-settings-general\n  name: "@deepseek-ai/dsh-client-ui-settings-general"\n' +
		'  config:\n    welcomeNoticeVersion: 2026-09-28.1\n';
	const digest = () => JSON.parse(readFileSync(marker)).profiles.web;
	assert.equal(digest(), hash(generated));
	writeFileSync(patch, generated + welcome);
	cli('start', ['--print-cmd']);
	cli('doctor', ['--sources', '--models']);
	cli('init');
	assert.equal(readFileSync(patch, 'utf8'), generated + welcome);
	assert.equal(digest(), hash(generated));

	set({ model: { id: 'another-model' } });
	assert.match(cli('start', ['--print-cmd'], false), /Profile settings changed/);
	cli('init');
	const updated = readFileSync(patch, 'utf8');
	assert.ok(updated.endsWith(welcome));
	assert.match(updated, /another-model/);
	assert.equal(digest(), hash(updated.slice(0, -welcome.length)));
	cli('start', ['--print-cmd']);
	const newer = updated.replace('2026-09-28.1', '2026-10-01.2');
	writeFileSync(patch, newer);
	cli('init');
	assert.equal(readFileSync(patch, 'utf8'), newer);

	for (const changed of [
		'# manual\n' + newer,
		newer + '    custom: true\n',
		newer.replace('ui-settings-general\n', 'other-plugin\n'),
		newer.replace('2026-10-01.2', 'custom'),
		newer + welcome
	]) {
		writeFileSync(patch, changed);
		assert.match(cli('init', [], false), /Manual profile changes detected/);
		assert.match(cli('start', ['--print-cmd'], false), /Profile settings changed/);
		assert.equal(readFileSync(patch, 'utf8'), changed);
	}
});

test('interrupted first init resumes imports and the generated profile without force', t => {
	for (const suffix of ['fish-soul/persona.json', 'quirks/taboos.json', 'profiles/web/cordis.patch.yml']) {
		const { base, set, env, cli } = fixture(t);
		set({ bridge: { enabled: true } });
		const home = join(base, 'state');
		mkdirSync(home);
		const hook = join(base, 'interrupt.cjs');
		writeFileSync(hook, `
			const fs = require('node:fs');
			for (const [name, index] of [['writeFileSync', 0], ['renameSync', 1], ['linkSync', 1]]) {
				const original = fs[name];
				fs[name] = (...args) => {
					const hit = args[index] === process.env.STOP_AT;
					if (hit && !args[index].endsWith('.yml')) process.exit(91);
					const result = original(...args);
					if (hit) process.exit(91);
					return result;
				};
			}
			require('node:module').syncBuiltinESMExports();
		`);
		const stopped = spawnSync(process.execPath, ['-r', hook, join(root, 'scripts/init.mjs')], {
			cwd: base, env: { ...env, STOP_AT: join(home, suffix) }, encoding: 'utf8'
		});
		assert.equal(stopped.status, 91, stopped.stderr);
		assert.equal(existsSync(join(home, '.zhaoyue-instance')), false);
		cli('start', ['--print-cmd'], false);
		cli('init');
		assert.deepEqual(readdirSync(join(home, 'quirks')).sort(), ['memes.json', 'taboos.json', 'tics.json']);
		assert.ok(existsSync(join(home, 'fish-soul/persona.json')));
		assert.ok(existsSync(join(home, 'room-voice.token')));
		cli('start', ['--print-cmd']);
		rmSync(join(home, 'quirks/taboos.json'));
		cli('init');
		assert.equal(existsSync(join(home, 'quirks/taboos.json')), false);
	}
});

function stopAfterPublish({ base, env }, suffix) {
	const hook = join(base, 'stop-after-publish.cjs');
	writeFileSync(hook, [
		"const fs = require('node:fs');",
		"for (const name of ['linkSync', 'renameSync']) {",
		"  const publish = fs[name];",
		"  fs[name] = (source, target) => {",
		"    const result = publish(source, target);",
		"    if (target !== process.env.STOP_AT) return result;",
		"    if (process.platform === 'win32') process.exit(91);",
		"    process.kill(process.pid, 'SIGKILL');",
		"  };",
		"}",
		"require('node:module').syncBuiltinESMExports();"
	].join('\n'));
	const stopped = spawnSync(process.execPath, ['-r', hook, join(root, 'scripts/init.mjs')], {
		cwd: base, env: { ...env, STOP_AT: join(base, 'state', suffix) }, encoding: 'utf8'
	});
	if (process.platform === 'win32') assert.equal(stopped.status, 91, stopped.stderr);
	else assert.equal(stopped.signal, 'SIGKILL', stopped.stderr);
}

test('resuming a first install cannot silently retain a removed overlay', t => {
	const f = fixture(t);
	const config = { dsh: { overlayFile: 'overlay.yml' } };
	const text = '- id: overlay-before-interruption\n';
	writeFileSync(join(f.base, 'overlay.yml'), text);
	f.set(config);
	stopAfterPublish(f, 'profiles/web/cordis.patch.yml');
	f.set({});
	f.cli('init', [], false);
	assert.equal(existsSync(join(f.base, 'state/.zhaoyue-instance')), false);
	assert.equal(readFileSync(join(f.base, 'state/cordis.patch.yml'), 'utf8'), text);
	f.set(config);
	f.cli('init');
	f.cli('start', ['--print-cmd']);
});

test('a crash after publishing the marker cannot grant another first import', t => {
	const f = fixture(t);
	f.set({});
	stopAfterPublish(f, '.zhaoyue-instance');
	const home = join(f.base, 'state');
	const pack = join(home, 'quirks/memes.json');
	rmSync(pack);
	f.cli('init');
	assert.equal(existsSync(pack), false);
	// A later incomplete restore without the marker must be unmanaged.
	rmSync(join(home, '.zhaoyue-instance'));
	f.cli('init', ['--force'], false);
	assert.equal(existsSync(pack), false);
});

test('resuming a partial import protects edited starter files even with --force', t => {
	const f = fixture(t);
	f.set({});
	stopAfterPublish(f, 'quirks/taboos.json');
	const pack = join(f.base, 'state/quirks/memes.json');
	const edited = '{"local":"keep"}\n';
	writeFileSync(pack, edited);
	f.cli('init', ['--force'], false);
	assert.equal(readFileSync(pack, 'utf8'), edited);
	assert.equal(existsSync(join(f.base, 'state/.zhaoyue-instance')), false);
});

test('interrupted bridge enablement on an existing instance never commits a partial token', t => {
	const { base, set, env, cli } = fixture(t);
	set({});
	cli('init');
	const desktop = join(base, 'state/desktop-pet.token');
	const room = join(base, 'state/room-voice.token');
	const original = 'd'.repeat(64) + '\n';
	writeFileSync(desktop, original, { mode: 0o600 });
	const hook = join(base, 'interrupt-token.cjs');
	writeFileSync(hook, [
		"const fs = require('node:fs'), write = fs.writeFileSync;",
		"fs.writeFileSync = (file, value, opts) => {",
		"  if (!/^(?:[0-9a-f]{64}|dpapi:v1:.+)$/.test(String(value).trim())) return write(file, value, opts);",
		"  write(file, value.slice(0, 3), opts); process.exit(91);",
		"};",
		"require('node:module').syncBuiltinESMExports();"
	].join('\n'));
	const stopped = spawnSync(process.execPath, ['-r', hook, join(root, 'scripts/init.mjs'), '--with-bridge'], {
		cwd: base, env, encoding: 'utf8'
	});
	assert.equal(stopped.status, 91, stopped.stderr);
	const report = cli('init', ['--with-bridge']);
	if (process.platform === 'win32') {
		assert.match(report, /WARN.*desktop-pet\.token.*DPAPI/);
		assert.match(cli('init', ['--force']), /已有文件未覆盖/);
		const diagnosis = cli('doctor', [], false);
		assert.match(diagnosis, /FAIL.*桌宠桥令牌.*DPAPI/);
		assert.ok(!(report + diagnosis).includes(original.trim()));
	}
	assert.equal(readFileSync(desktop, 'utf8'), original);
	assert.ok(/^[0-9a-f]{64}$/.test(bridgeCredentials(join(base, 'state')).room));
});

test('an interrupted concurrent init cannot replace a complete staged bridge token with a partial one', t => {
	const { base, set, env, cli } = fixture(t);
	set({});
	cli('init');
	writeFileSync(join(base, 'state/desktop-pet.token'), 'd'.repeat(64) + '\n');
	const hook = join(base, 'concurrent-init.cjs');
	writeFileSync(hook, `
		const fs = require('node:fs'), write = fs.writeFileSync, publish = fs.linkSync;
		if (process.env.INNER) {
			fs.writeFileSync = (file, value, opts) => {
				if (!/^(?:[0-9a-f]{64}|dpapi:v1:.+)$/.test(String(value).trim())) return write(file, value, opts);
				write(file, value.slice(0, 3), opts); process.exit(91);
			};
		} else {
			fs.linkSync = (file, dest) => {
				if (dest.endsWith('room-voice.token')) {
					const next = require('node:child_process').spawnSync(process.execPath, process.execArgv.concat(process.argv.slice(1)),
						{ env: { ...process.env, INNER: '1' } });
					if (next.status !== 91) throw Error('second init did not reach token write');
				}
				return publish(file, dest);
			};
		}
		require('node:module').syncBuiltinESMExports();
	`);
	const result = spawnSync(process.execPath, ['-r', hook, join(root, 'scripts/init.mjs'), '--with-bridge'], {
		cwd: base, env, encoding: 'utf8'
	});
	assert.equal(result.status, 0, result.stderr);
	assert.ok(/^[0-9a-f]{64}$/.test(bridgeCredentials(join(base, 'state')).room));
});

test('removing one, all or the entire directory of starter packs survives init and new profiles', t => {
	const { base, set, cli } = fixture(t);
	set({});
	cli('init');
	const packs = join(base, 'state/quirks');
	assert.deepEqual(readdirSync(packs).sort(), ['memes.json', 'taboos.json', 'tics.json']);
	rmSync(join(packs, 'memes.json'));
	writeFileSync(join(packs, 'tics.json'), '{}');
	cli('init', ['--force']);
	assert.deepEqual(readdirSync(packs).sort(), ['taboos.json', 'tics.json']);
	assert.equal(readFileSync(join(packs, 'tics.json'), 'utf8'), '{}');
	for (const name of readdirSync(packs)) rmSync(join(packs, name));
	cli('init', ['--profile', 'second']);
	assert.deepEqual(readdirSync(packs), []);
	rmSync(packs, { recursive: true });
	cli('init');
	assert.equal(existsSync(packs), false);
});

test('legacy instance markers never authorize importing missing files, even during relocation', t => {
	const { base, config, set, cli } = fixture(t);
	const home = join(base, 'state');
	const marker = join(home, '.zhaoyue-instance');
	const old = join(base, 'old.json');
	const card = join(home, 'fish-soul/persona.json');
	mkdirSync(join(home, 'fish-soul'), { recursive: true });
	writeFileSync(marker, JSON.stringify({ config: old, profiles: {}, other: 7 }));
	set({});
	const args = ['--relocate-from', old, '--force'];
	assert.match(cli('init', args, false), /角色卡.*persona\.json.*persona\.png/);
	assert.equal(existsSync(card), false);
	assert.equal(existsSync(join(home, 'profiles')), false);
	writeFileSync(card, '{"char_name":"阿岚"}');
	cli('init', args);
	assert.equal(JSON.parse(readFileSync(marker)).config, config);
	assert.equal(JSON.parse(readFileSync(marker)).other, 7);
	assert.equal(readFileSync(card, 'utf8'), '{"char_name":"阿岚"}');
	assert.equal(existsSync(join(home, 'quirks')), false);
});

test('invalid imports leave a clean first install and missing or damaged live cards block startup', t => {
	const { base, set, cli } = fixture(t);
	set({ personaFile: 'card.json' });
	const seed = join(base, 'card.json');
	const card = join(base, 'state/fish-soul/persona.json');
	writeFileSync(seed, '{"data":{"name":5}}');
	assert.match(cli('init', [], false), /card\.json.*name/);
	assert.equal(existsSync(join(base, 'state')), false);
	writeFileSync(seed, '{"name":"导入角色"}');
	cli('init');
	rmSync(card);
	assert.match(cli('init', ['--force'], false), /缺少角色卡/);
	assert.match(cli('start', ['--print-cmd'], false), /缺少角色卡/);
	assert.equal(existsSync(card), false);
	const broken = 'private-card-text';
	writeFileSync(card, broken);
	for (const report of [cli('init', [], false), cli('doctor', [], false), cli('start', ['--print-cmd'], false)]) {
		assert.match(report, /persona\.json.*解析失败/);
		assert.ok(!report.includes(broken));
	}
	assert.equal(readFileSync(card, 'utf8'), broken);
	assert.equal(existsSync(join(base, 'state/fish-soul/soul.db')), false);
});

test('init upgrades managed compaction paths and reports manual references without overwriting them', async t => {
	const { base, set, cli } = fixture(t);
	set({});
	cli('init');
	const patch = join(base, 'state/profiles/web/cordis.patch.yml');
	const marker = join(base, 'state/.zhaoyue-instance');
	const generated = readFileSync(patch, 'utf8');
	const preset = parse(generated).flatMap(p => p.insert || []).find(p => p.id === 'preset-companion');
	const engine = preset.config.plugins.find(p => p.id === 'compaction').config.find(p => p.id === 'compaction-basic');
	const entry = join(root, 'packages/owner-compaction/companion-compaction.mjs');
	assert.equal(engine.name, process.platform === 'win32' ? pathToFileURL(entry).href : entry);
	assert.equal((await import(engine.name)).default, (await import('../packages/owner-compaction/index.mjs')).WebCompanionCompactionEngine);
	const obsolete = join(root, 'packages/soul-core/lib/companion-compaction.js');
	assert.equal(existsSync(obsolete), false);
	const legacy = generated.replace(engine.name, obsolete);
	writeFileSync(patch, legacy);
	const meta = JSON.parse(readFileSync(marker));
	meta.profiles.web = hash(legacy);
	writeFileSync(marker, JSON.stringify(meta));
	rmSync(join(base, 'state/quirks/memes.json'));
	assert.match(cli('start', ['--print-cmd'], false), /companion-compaction\.js.*npm run init/);
	assert.match(cli('doctor', [], false), /companion-compaction\.js.*owner-compaction/);
	cli('init');
	assert.equal(readFileSync(patch, 'utf8'), generated);
	assert.equal(JSON.parse(readFileSync(marker)).profiles.web, hash(generated));
	assert.equal(existsSync(join(base, 'state/quirks/memes.json')), false);
	cli('start', ['--print-cmd']);
	writeFileSync(patch, legacy + '# manual\n');
	assert.match(cli('init', [], false), /Manual profile.*companion-compaction\.js/);
	assert.equal(readFileSync(patch, 'utf8'), legacy + '# manual\n');
	cli('init', ['--force']);
	const overlay = join(base, 'state/cordis.patch.yml');
	writeFileSync(overlay, `- name: ${obsolete}\n`);
	assert.match(cli('init', ['--force'], false), /cordis\.patch\.yml.*companion-compaction\.js/);
	assert.equal(readFileSync(overlay, 'utf8'), `- name: ${obsolete}\n`);
	writeFileSync(overlay, `# name: ${obsolete}\n[]\n`);
	cli('start', ['--print-cmd']);
});

test('the read-only diagnostic sees a home patch and keeps its contents private', t => {
	const { set, cli, base } = fixture(t);
	set({});
	cli('init');
	const secret = 'secret-only-in-an-invalid-overlay';
	const patch = join(base, 'state/cordis.patch.yml');
	const invalid = 'invalid: [' + secret;
	writeFileSync(patch, invalid);
	const report = cli('doctor', [], false);
	assert.match(report, /\[FAIL\] DSH 能合成/);
	assert.ok(!report.includes(secret));
	assert.equal(readFileSync(patch, 'utf8'), invalid);
});

test('stock template honors --with-bridge and preserves that choice until explicitly disabled', t => {
	const { base, set, cli } = fixture(t);
	const example = JSON.parse(readFileSync(join(templates, 'instance.example.json')));
	set(example);
	cli('init', ['--with-bridge']);
	const profile = join(base, 'state/profiles/web/cordis.patch.yml');
	const token = join(base, 'state/room-voice.token');
	const original = readFileSync(token, 'utf8');
	assert.match(readFileSync(profile, 'utf8'), /desktop-companion/);
	cli('init');
	cli('start', ['--print-cmd']);
	assert.match(readFileSync(profile, 'utf8'), /desktop-companion/);
	set({ ...example, bridge: { enabled: false } });
	assert.match(cli('init', ['--with-bridge'], false), /conflicts/);
	cli('init');
	assert.doesNotMatch(readFileSync(profile, 'utf8'), /desktop-companion/);
	assert.equal(readFileSync(token, 'utf8'), original);
});

test('a profile can be updated after one-time persona and quirk sources have moved', t => {
	const { base, set, cli } = fixture(t);
	const instance = { personaFile: 'imports/card.json', quirksDir: 'imports/quirks' };
	set(instance);
	assert.match(cli('init', [], false), /ENOENT/);
	assert.ok(!existsSync(join(base, 'state')));
	mkdirSync(join(base, 'imports/quirks'), { recursive: true });
	writeFileSync(join(base, 'imports/card.json'), '{"name":"seed"}');
	writeFileSync(join(base, 'imports/quirks/test.json'), '{"entries":[]}');
	cli('init');
	renameSync(join(base, 'imports'), join(base, 'moved'));
	set({ ...instance, model: { id: 'other' } });
	cli('init');
	cli('start', ['--print-cmd']);
	assert.match(readFileSync(join(base, 'state/fish-soul/persona.json'), 'utf8'), /seed/);
	assert.deepEqual(JSON.parse(readFileSync(join(base, 'state/quirks/test.json'))), { entries: [] });
	rmSync(join(base, 'state/quirks/test.json'));
	cli('init');
	renameSync(join(base, 'moved'), join(base, 'imports'));
	cli('init');
	assert.deepEqual(readdirSync(join(base, 'state/quirks')), []);
});

test('external state, addon, model, settings and secrets stay scoped on re-init', t => {
	const { base, set, env, cli } = fixture(t);
	const home = join(base, 'my state');
	const secret = 'test-secret-never-print';
	const config = {
		stateDir: './my state', bridge: { enabled: true, port: 45678 },
		model: { id: 'local-first', apiKeyEnv: 'MY_LOCAL_KEY', baseURL: 'http://127.0.0.1:1234/v1' },
		settingsSource: { path: './source.json', sections: ['voice'] },
		core: { voice: { speak: 'mirror' } },
		addons: { 'sensor-provider-example': { dbFile: 'sensor.sqlite', sensors: { temperature: { entityId: 'sensor.test' } } } },
	};
	set(config);
	writeFileSync(join(base, '.env'), 'MY_LOCAL_KEY=' + secret + '\nZHAOYUE_PRIMARY_MODEL=demo-local\n', { mode: 0o600 });
	writeFileSync(join(base, 'source.json'), JSON.stringify({ qq: { enabled: true }, voice: { enabled: true, sttApiKey: secret } }));
	const settings = instanceLayers(env).reduce(deepMerge, {});
	assert.equal(settings.voice.enabled, true);
	assert.equal(settings.voice.speak, 'mirror');
	assert.equal(settings.qq.enabled, false);
	cli('init');
	const token = join(home, 'room-voice.token');
	const before = readFileSync(token, 'utf8');
	if (process.platform === 'win32') assert.ok(before.startsWith('dpapi:v1:'));
	else assert.equal(statSync(token).mode & 0o777, 0o600);
	assert.notEqual(before, readFileSync(join(home, 'desktop-pet.token'), 'utf8'));
	const profile = join(home, 'profiles/web/cordis.patch.yml');
	const raw = readFileSync(profile, 'utf8');
	const patch = parse(raw);
	assert.ok(!raw.includes(secret));
	assert.equal(patch.find(p => p.id === 'agent-default-model').config.model, 'demo-local');
	assert.ok(!raw.includes('deepseek-flash'));
	const plugins = patch.flatMap(p => p.insert || []);
	assert.equal(plugins.find(p => p.id === 'desktop-companion').config.port, 45678);
	assert.equal(plugins.find(p => p.id === 'sensor-provider-example').config.dbFile, join(base, 'sensor.sqlite'));
	assert.equal(readFileSync(join(home, 'fish-soul-config.json'), 'utf8').trim(), '{}');
	writeFileSync(join(base, 'sensor.sqlite'), '');
	for (const cmd of [cli('doctor'), cli('start', ['--print-cmd'])]) assert.ok(!cmd.includes(secret));
	writeFileSync(join(home, 'fish-soul/persona.json'), '{"name":"edited"}');
	writeFileSync(profile, raw + '# manual\n');
	assert.match(cli('init', [], false), /Manual profile/);
	cli('init', ['--force']);
	assert.equal(readFileSync(token, 'utf8'), before);
	assert.equal(readFileSync(join(home, 'fish-soul/persona.json'), 'utf8'), '{"name":"edited"}');
	set({ ...config, settingsSource: { path: 'source.json', sections: ['qq'] } });
	assert.match(cli('init', [], false), /Unsupported/);
});

test('no initialization or start over an unrelated state directory, even with --force', t => {
	const { set, cli, base } = fixture(t);
	const home = join(base, 'state');
	mkdirSync(home);
	writeFileSync(join(home, 'soul.db'), 'sentinel');
	set({});
	assert.match(cli('init', ['--force'], false), /unmanaged/);
	assert.equal(existsSync(join(home, 'profiles')), false);
	assert.equal(readFileSync(join(home, 'soul.db'), 'utf8'), 'sentinel');
	set({ profile: '../web' });
	assert.match(cli('init', [], false), /Invalid profile/);
	set({ bridge: { enabled: true, host: '0.0.0.0' } });
	assert.match(cli('init', [], false), /loopback/);
});

test('room launcher forwards the same FFmpeg environment settings as the Node resolver', () => {
	const binary = env => roomProcess({ config: { room: {} }, env }).env.ZHAOYUE_FFMPEG_BIN;
	assert.equal(binary({}), undefined);
	assert.equal(binary({ FFMPEG_PATH: 'alternate' }), 'alternate');
	assert.equal(binary({ FISH_SOUL_FFMPEG: 'legacy', FFMPEG_PATH: 'alternate' }), 'legacy');
	assert.equal(binary({ ZHAOYUE_FFMPEG_BIN: 'explicit', FISH_SOUL_FFMPEG: 'legacy' }), 'explicit');
});

test('room doctor checks FFmpeg overrides without requiring display assets for voice', t => {
	const { set, cli, base, env } = fixture(t);
	const voice = { ffmpegPath: 'configured-ffmpeg' };
	const room = { voice, python: 'absent-python' };
	set({ bridge: { enabled: true }, room });
	cli('init');
	writeFileSync(join(base, voice.ffmpegPath), '', { mode: 0o700 });
	const standalone = cli('doctor', [], false);
	assert.match(standalone, /找不到房间 Python/);
	assert.match(standalone, /\[OK\] 音频工具 configured-ffmpeg/);
	assert.doesNotMatch(standalone, /Live2D|cubismAdapter/);
	env.ZHAOYUE_FFMPEG_BIN = join(base, 'override-ffmpeg');
	assert.match(cli('doctor', [], false), /\[FAIL\] 音频工具 override-ffmpeg/);
});

test('room doctor identifies missing display settings without printing local paths', t => {
	const python = process.env.ZHAOYUE_PYTHON || 'python3';
	if (spawnSync(python, ['--version']).status !== 0) return t.skip('requires Python');
	const { set, cli, env } = fixture(t);
	env.ZHAOYUE_PYTHON = python;
	set({ room: { display: {
		modelPath: 'absent-model.model3.json', cubismCore: 'absent-core.js', cubismAdapter: 'absent-adapter.js',
	} } });
	cli('init');
	const display = cli('doctor', [], false);
	assert.match(display, /缺少或为空的显示资源 room\.display\.modelPath、room\.display\.cubismCore、room\.display\.cubismAdapter/);
	assert.doesNotMatch(display, /absent-core\.js|absent-adapter\.js|Traceback/);
});

test('voice and display resolve the same instance without opening devices', t => {
	const { set, cli, base, env } = fixture(t);
	set({
		stateDir: 'profile-state', bridge: { enabled: true },
		room: { python: 'venv/bin/python', voice: {}, display: { kioskPosition: 'auto-hdmi' } },
	});
	cli('init');
	const voice = JSON.parse(cli('room', ['voice', '--print-cmd']));
	const screen = JSON.parse(cli('room', ['display', '--print-cmd']));
	assert.equal(voice.bin, join(base, 'venv/bin/python'));
	assert.equal(screen.bin, voice.bin);
	assert.equal(voice.args.at(-1), 'serve');
	const muted = JSON.parse(cli('room', ['voice', '--no-barge-in', '--print-cmd']));
	assert.deepEqual(muted.args.slice(-2), ['serve', '--no-barge-in']);
	assert.equal(voice.dshHome, join(base, 'profile-state'));
	assert.equal(screen.dshHome, voice.dshHome);
	assert.deepEqual(screen.args.slice(-3), ['--kiosk', 'auto-hdmi', join(base, 'profile-state/room-run')]);
	const result = JSON.parse(cli('room', ['display', '--no-open', '--print-cmd']));
	assert.equal(result.args.at(-1), '--no-open');
	// A shell left pointing at an unrelated running instance must never pass
	// that instance's token to the bridge or reuse its display discovery file.
	env.DSH_HOME = join(base, 'other');
	mkdirSync(env.DSH_HOME);
	writeFileSync(join(env.DSH_HOME, '.zhaoyue-instance'), JSON.stringify({ config: join(base, 'other.json') }));
	for (const kind of ['voice', 'display']) {
		assert.match(cli('room', [kind, '--print-cmd'], false), /do not match/);
	}
});

test('the managed profile follows model changes without replacing user settings', t => {
	const { set, env, cli, base } = fixture(t);
	set({ model: { provider: 'openai', id: 'example', api: 'openai-responses', baseURL: 'https://api.openai.com/v1' } });
	cli('init');
	const settings = join(base, 'state/fish-soul-config.json');
	const local = '{"voice":{"enabled":true}}';
	writeFileSync(settings, local);
	env.ZHAOYUE_PRIMARY_MODEL = 'another';
	assert.match(cli('start', ['--print-cmd'], false), /Profile settings changed/);
	cli('init');
	assert.equal(readFileSync(settings, 'utf8'), local);
	const patch = parse(readFileSync(join(base, 'state/profiles/web/cordis.patch.yml'), 'utf8'));
	assert.deepEqual(patch.find(p => p.id === 'agent-default-model').config, { provider: 'openai', model: 'another' });
	assert.equal(patch[0].config.providers.openai.models[0].id, 'another');
});

test('environment credentials override local settings without altering them', () => {
	const local = { embedding: { enabled: false }, voice: { enabled: true, sttApiKey: 'original' } };
	const effective = deepMerge(local, environmentSettings({
		ZHAOYUE_EMBEDDING_BASE_URL: 'http://127.0.0.1:11434/v1', ZHAOYUE_TTS_API_KEY: 'test-only',
	}));
	assert.equal(effective.embedding.enabled, true);
	assert.equal(effective.voice.ttsApiKey, 'test-only');
	assert.equal(effective.voice.sttApiKey, 'original');
	assert.equal(local.embedding.enabled, false);
	assert.equal(local.voice.ttsApiKey, undefined);
});

test('service status and journal access require the configured home and exact user unit names', t => {
	const { config, set, cli, base } = fixture(t);
	const state = join(base, 'mine');
	const units = { gateway: 'example.service', room: 'voice@one.service', backup: 'example.timer' };
	const data = { stateDir: 'mine', panel: { units } };
	assert.deepEqual(instancePanel(data, config, state), { state, units });
	assert.equal(instancePanel(data, config, join(base, 'other')), undefined);
	for (const bad of [{ gateway: '-one.service' }, { gateway: '*.service' }, { gateway: 'oops.timer' },
		{ room: '../unit.service' }, { alien: 'foo.service' }]) {
		assert.throws(() => instancePanel({ panel: { units: bad } }, config, state), /panel.units/);
	}
	set({ panel: { units: { room: '*.service' } } });
	assert.match(cli('init', [], false), /panel.units/);
});

test('room-only checks use the actual ASR adapter and refuse a reused credential before contacting a bridge', t => {
	const { set, cli, base } = fixture(t);
	const settings = {
		bridge: { enabled: true }, room: { voice: {}, python: 'no-python-in-this-fixture' },
		core: { desktopPet: { enabled: false }, voice: { enabled: true,
			sttApiKey: 'fake', sttProvider: 'openai', sttModel: 'paraformer',
			sttBaseURL: 'http://localhost:8027/v1' } },
	};
	set(settings);
	cli('init');
	// The fixture intentionally has no voice model, voiceprint, or Python binary.
	const report = cli('doctor', [], false);
	assert.match(report, /\[OK\] 房间桥已配置/);
	assert.match(report, /\[OK\] 本机 OpenAI 兼容转写协议/);
	assert.match(report, /\[OK\] 房间令牌为独立的 (?:0600|Windows DPAPI CurrentUser) 文件/);
	const fake = readFileSync(join(base, 'state/desktop-pet.token'), 'utf8');
	writeFileSync(join(base, 'state/room-voice.token'), process.platform === 'win32' ? fake : '  ' + fake + '\n');
	settings.core.voice.sttProvider = 'dashscope';
	set(settings);
	const duplicate = cli('doctor', [], false);
	assert.match(duplicate, /\[FAIL\] 本机 OpenAI 兼容转写协议/);
	assert.match(duplicate, /\[FAIL\] 房间与桌宠令牌不能相同/);
	assert.ok(!duplicate.includes(fake.trim()));
	assert.match(cli('room', ['voice'], false), /distinct, valid desktop and room credentials/);
});

test('a desktop-only bridge does not require room credentials or a voice stack', t => {
	const { set, cli, base } = fixture(t);
	set({ bridge: { enabled: true } });
	cli('init');
	rmSync(join(base, 'state/room-voice.token'));
	assert.match(cli('doctor'), /\[OK\] 桌宠桥令牌为有效的 (?:0600|Windows DPAPI CurrentUser) 文件/);
});

test('declared bundles, overlay and web flags survive a cold rebuild; manual edits are protected', t => {
	const { base, set, cli } = fixture(t);
	const dir = join(base, 'state/profiles/web');
	const bundle = join(base, 'resources/plugin');
	mkdirSync(bundle, { recursive: true });
	writeFileSync(join(bundle, 'package.json'), '{"name":"@example/local"}');
	const file = join(base, 'overlay.yml');
	const patch = join(base, 'state/cordis.patch.yml');
	writeFileSync(file, '[]\n');
	const config = {
		dsh: { bundles: { '@example/local': 'resources/plugin' }, overlayFile: './overlay.yml' },
		web: { publicUrl: 'https://chat.example.org/apps/', trustedHosts: ['chat.example.org', 'localhost:3080'],
			tlsCert: 'cert.pem', tlsKey: 'key.pem' }
	};
	set(config);
	cli('init');
	const pkg = join(dir, 'package.json');
	const data = JSON.parse(readFileSync(pkg));
	assert.equal(data.dependencies['@example/local'], 'link:' + bundle);
	assert.equal(data.dsh.profile.bundles.at(-1), '@example/local');
	const link = join(dir, 'node_modules/@example/local');
	assert.equal(readFileSync(join(link, 'package.json'), 'utf8'), '{"name":"@example/local"}');
	assert.deepEqual(JSON.parse(cli('start', ['--print-cmd'])).args.slice(dshCommand(root).binArgs.length + 7), [
		'--public-url', config.web.publicUrl, '--tls-cert', join(base, 'cert.pem'), '--tls-key', join(base, 'key.pem'),
		'--trusted-host', 'chat.example.org', '--trusted-host', 'localhost:3080'
	]);
	assert.deepEqual(JSON.parse(cli('start', ['--print-cmd', '--trusted-host', 'demo'])).args.slice(-2), ['--trusted-host', 'demo']);
	writeFileSync(file, '# changed\n[]\n');
	assert.match(cli('start', ['--print-cmd'], false), /Re-run/);
	cli('init');
	assert.equal(readFileSync(patch, 'utf8'), '# changed\n[]\n');
	writeFileSync(patch, '# manual\n[]\n');
	assert.match(cli('init', [], false), /Manual changes/);
	assert.equal(readFileSync(patch, 'utf8'), '# manual\n[]\n');
	cli('init', ['--force']);
	writeFileSync(pkg, JSON.stringify({ ...data, custom: true }));
	assert.match(cli('init', [], false), /Manual profile package/);
	assert.equal(JSON.parse(readFileSync(pkg)).custom, true);
	cli('init', ['--force']);
	set({ dsh: { bundles: {} } });
	cli('init');
	assert.equal(existsSync(link), false);
	assert.equal(existsSync(join(bundle, 'package.json')), true);
	assert.equal(readFileSync(patch, 'utf8'), '[]\n');
});

test('only explicit relocation adopts a moved state and translates declared package links', t => {
	const { base, config, set, cli, env } = fixture(t);
	const source = join(base, 'plugin');
	mkdirSync(source);
	writeFileSync(join(source, 'package.json'), '{"name":"addon"}');
	writeFileSync(join(base, 'patch.yml'), '- id: local\n  config:\n    cwd: __INSTANCE_DIR__/work\n');
	set({ dsh: { bundles: { addon: './plugin' }, overlayFile: 'patch.yml' } });
	cli('init');
	const moved = join(base, 'new');
	mkdirSync(moved);
	for (const name of ['state', 'plugin', 'instance.json', 'patch.yml']) renameSync(join(base, name), join(moved, name));
	env.ZHAOYUE_CONFIG = join(moved, 'instance.json');
	assert.match(cli('init', ['--force'], false), /different configuration/);
	assert.match(cli('init', ['--relocate-from', join(base, 'wrong.json')], false), /original/);
	cli('init', ['--relocate-from', config]);
	const dir = join(moved, 'state/profiles/web');
	assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'))).dependencies.addon, 'link:' + join(moved, 'plugin'));
	assert.ok(existsSync(join(dir, 'node_modules/addon/package.json')));
	assert.equal(parse(readFileSync(join(moved, 'state/cordis.patch.yml'), 'utf8'))[0].config.cwd, join(moved, 'work'));
	assert.equal(JSON.parse(cli('start', ['--print-cmd'])).dshHome, join(moved, 'state'));
});

test('offline restore blocks real launches, diagnostics explain field sources without values', t => {
	const { base, set, cli, env } = fixture(t);
	set({ timeZone: 'UTC', roleTimeZone: 'America/New_York', room: { voicee: {} }, retrieval: { rerankPort: 9200 },
		core: { memory: { autoExtrcat: true }, ownerBrain: { route: 'api' }, sessions: { workspacePath: 'room' } } });
	env.ZHAOYUE_RERANK_PORT = '9201';
	env.ZHAOYUE_TTS_API_KEY = 'value-hidden-in-doctor';
	cli('init');
	const marker = join(base, 'state/.zhaoyue-offline');
	writeFileSync(marker, '{}');
	writeFileSync(join(base, 'state/fish-soul-config.json'), '{"ownerBrain":{"route":"api"}}');
	const report = cli('doctor', ['--sources']);
	for (const expected of ['core.memory.autoExtrcat', 'room.voicee', '主人记忆上限 3 条、550 字符',
		'ownerBrain.route ← local ← instance.core ← template', 'voice.ttsApiKey ← env', '127.0.0.1:9201',
		'当地时区 UTC，角色时区 America/New_York', '隔离恢复状态']) assert.ok(report.includes(expected), expected);
	assert.ok(!report.includes(env.ZHAOYUE_TTS_API_KEY));
	assert.equal(instanceLayers(env).at(-1).sessions.workspacePath, join(base, 'room'));
	cli('start', ['--print-cmd']);
	assert.match(cli('start', [], false), /Offline restore/);
	assert.match(cli('room', ['voice'], false), /Offline restore/);
});

test('launcher validates local-only retrieval, time zones, command aliases, web options and trusted bundles', t => {
	const { set, cli } = fixture(t);
	for (const value of ['8123', 'http://example.org', 80, 65536, 2222.5, null]) {
		set({ retrieval: { rerankPort: value } });
		assert.match(cli('init', [], false), /retrieval.rerankPort/);
	}
	for (const [cfg, message] of [
		[{ timeZone: 'not-a-time-zone' }, /timeZone/],
		[{ roleTimeZone: 8 }, /roleTimeZone/],
		[{ core: { commandAliases: ['/bot'] } }, /commandAliases/],
		[{ web: { publicUrl: 'https://private:label@example.org/' } }, /web.publicUrl/],
		[{ web: { trustedHosts: 'any' } }, /web.trustedHosts/],
		[{ dsh: { bundles: { '../unsafe': 'plugin' } } }, /dsh.bundles/],
		[{ dsh: { bundles: { '@zhaoyue-soul/core': 'plugin' } } }, /dsh.bundles/]
	]) {
		set(cfg);
		assert.match(cli('init', [], false), message);
	}
});

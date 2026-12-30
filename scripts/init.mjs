#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { instance, renderProfile, root, run, templates } from './instance.mjs';
import { bridgeCredentials, newBridgeToken } from '@zhaoyue-soul/desktop-companion/credentials';
import { readObject } from '@zhaoyue-soul/shared/instance';
import { loadPersona, readPersonaFile } from '@zhaoyue-soul/core/cli';
import { compactionIssue, hash, json, planProfile, replace, splitProfilePatch } from './profile-files.mjs';

function create(path, value) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	// Stage beside the destination, including for later bridge opt-ins and
	// .env outside stateDir. A partial write is never a usable credential.
	const prefix = '.zhaoyue-create-' + hash(path) + '-';
	if (!existsSync(path)) {
		const file = join(dirname(path), prefix + randomBytes(12).toString('hex') + '.tmp');
		writeFileSync(file, typeof value === 'function' ? value() : value, { mode: 0o600, flag: 'wx', flush: true });
		try {
			linkSync(file, path); // Publish without overwriting a concurrent creation.
		} catch (e) {
			if (!['EEXIST', 'ENOENT'].includes(e.code) || !existsSync(path)) throw e;
		}
	}
	// A competing init may still be writing. Only discard staging files once
	// the destination exists, and never publish a different writer's data.
	for (const entry of readdirSync(dirname(path))) {
		if (entry.startsWith(prefix) && /^[0-9a-f]{24}\.tmp$/.test(entry.slice(prefix.length))) {
			rmSync(join(dirname(path), entry), { force: true });
		}
	}
}

function initialFiles({ config, fromBase, home }) {
	const persona = config.personaFile ? fromBase(config.personaFile) : join(templates, 'persona.example.json');
	const { bytes, source } = readPersonaFile(persona);
	const files = [[join(home, 'fish-soul', source), bytes]];
	const quirks = config.quirksDir ? fromBase(config.quirksDir) : join(templates, 'quirks');
	for (const n of readdirSync(quirks).filter(n => n.endsWith('.json')).sort()) {
		const name = config.quirksDir ? n : n.replace('.example.json', '.json');
		files.push([join(home, 'quirks', name), json(readObject(join(quirks, n)))]);
	}
	return files;
}

run(() => {
	const i = instance('init');
	const { dir, home, profile, bridge, patchFile, marker, saved: meta } = i;
	const { text } = renderProfile(i);
	const fresh = !existsSync(marker);
	const file = i.env.ZHAOYUE_CONFIG || '';
	const previous = i.opts['relocate-from'];
	const relocating = !!(previous && file && meta.config && resolve(previous) === meta.config);
	if (previous !== undefined && !relocating)
		throw new Error('Use --relocate-from with the original configuration path recorded in .zhaoyue-instance.');
	if (!fresh && !i.matchesInstance && !relocating) throw new Error('This state directory belongs to a different configuration.');
	// The marker predates one-time imports. Even an empty pack directory on
	// a legacy instance is intentional, including during profile relocation.
	if (!fresh) loadPersona(join(home, 'fish-soul'));
	const seeds = fresh ? initialFiles(i) : [];
	const plan = planProfile(i, root, relocating);
	// An interrupted import can only be resumed with the same plan. The
	// reservation itself becomes the final marker in one atomic rename.
	const intent = fresh && join(home, '.zhaoyue-init-' + hash(json([
		file, profile, text, plan.metadata, seeds.map(([path, data]) => [path, hash(data)])
	])));
	const resuming = fresh && lstatSync(intent, { throwIfNoEntry: false })?.isFile();
	if (fresh && !resuming && existsSync(home) && readdirSync(home).length)
		throw new Error('Refusing to initialize a nonempty, unmanaged state directory. For an interrupted install repeat the original init with the same configuration and seeds.');
	if (resuming) for (const [path, data] of seeds) {
		if (existsSync(path) && hash(readFileSync(path)) !== hash(data))
			throw new Error('Seed changed during interrupted install. Check ' + path);
	}
	const current = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : null;
	const { managed, welcome } = splitProfilePatch(current);
	if (current !== null && !i.opts.force && managed !== text && hash(managed) !== meta.profiles?.[profile])
		throw new Error('Manual profile changes detected. Back up the patch and use --force to regenerate it. ' +
			compactionIssue(current, patchFile));
	mkdirSync(home, { recursive: true, mode: 0o700 });
	if (fresh) {
		if (!resuming) writeFileSync(intent, '', { mode: 0o600, flag: 'wx' });
		for (const [path, data] of seeds) create(path, data);
	}
	mkdirSync(join(home, 'fish-soul/workspace'), { recursive: true, mode: 0o700 });
	plan.apply();
	create(join(dir, 'cordis.yml'), '[]\n');
	const digest = hash(text);
	if (managed !== text) replace(patchFile, text + welcome);
	// Local settings, learned packs, credentials and persona edits always survive re-init.
	create(join(home, 'fish-soul-config.json'), file ? '{}\n' : readFileSync(join(templates, 'config.example.json')));
	if (bridge.enabled) {
		for (const name of ['desktop-pet', 'room-voice']) create(join(home, name + '.token'), newBridgeToken);
		if (process.platform === 'win32') {
			const { desktop, room } = bridgeCredentials(home);
			if (!desktop) console.warn('[WARN] 桌宠桥未就绪。请用创建令牌的 Windows 用户核对 desktop-pet.token 的 DPAPI 保护。已有文件未覆盖。');
			if (!room) console.warn('[WARN] 房间入口已停用。请核对 room-voice.token 的 DPAPI 保护，不能与桌宠重复。已有文件未覆盖。');
		}
	}
	if (file || (!i.opts['dsh-home'] && !process.env.DSH_HOME)) create(i.envFile, readFileSync(join(root, '.env.example')));
	replace(intent || marker, json({ ...meta, ...plan.metadata, config: file, withBridge: bridge.enabled, profiles: { ...meta.profiles, [profile]: digest } }));
	if (fresh) renameSync(intent, marker);
	console.log(`Initialized ${profile} in ${home}. Run npm run doctor and npm start with the same configuration.`);
});

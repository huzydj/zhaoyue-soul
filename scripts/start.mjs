#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { instance, renderProfile, root, run } from './instance.mjs';
import { compactionIssue, planProfile, splitProfilePatch } from './profile-files.mjs';
import { loadPersona } from '@zhaoyue-soul/core/cli';

run(() => {
	const i = instance('start');
	const { opts, env, bin, host, port, profile, patchFile, home } = i;
	if (!existsSync(patchFile)) throw new Error('Profile missing. Run npm run init with the same configuration.');
	if (!i.matchesInstance)
		throw new Error('State directory and instance configuration do not match.');
	loadPersona(join(home, 'fish-soul'));
	const patch = readFileSync(patchFile, 'utf8');
	const issue = compactionIssue(patch, patchFile);
	if (issue) throw new Error(issue);
	if (i.file && splitProfilePatch(patch).managed !== renderProfile(i).text)
		throw new Error('Profile settings changed. Re-run npm run init with the same configuration.');
	if (!planProfile(i, root).ready)
		throw new Error('Profile links, bundles or overlay changed. Re-run npm run init before starting.');
	const args = [...i.binArgs, '--profile', profile, '--host', host, '--port', String(port), '--no-open', ...i.web];
	if (opts['print-cmd']) {
		console.log(JSON.stringify({ bin, args, dshHome: home, appDir: i.appDir }, null, 2));
		return;
	}
	// DSH 0.4.0-rc.2 requests 0644 for new text files. Keep local writes
	// private even when the launcher is run from a fresh terminal.
	if (process.platform !== 'win32') process.umask(process.umask() | 0o077);
	const child = spawn(bin, args, { cwd: join(home, 'fish-soul/workspace'), env, stdio: 'inherit' });
	for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
	child.on('error', e => {
		console.error('Could not start DSH. Run npm ci or check DSH_BIN.', e.code);
		process.exitCode = 1;
	});
	child.on('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143); });
});

#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { bridgeCredentials } from '@zhaoyue-soul/desktop-companion/credentials';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { instance, root, roomProcess } from './instance.mjs';

// systemd Type=exec signals that Node is running before DSH mounts its plugin.
// Wait only on a missing listener or the bridge's startup status. An authentication
// failure must never be retried with the other client's credentials.
export async function waitForRoomBridge(port, token, request = fetch, pause = delay) {
	const deadline = Date.now() + 20_000;
	do {
		const res = await request(`http://127.0.0.1:${port}/v1/room/health`, {
			headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(3000), redirect: 'error',
		}).catch(err => {
			if (err.cause?.code !== 'ECONNREFUSED') throw err;
		});
		if (res && res.status !== 503) {
			if (!res.ok) throw new Error('Room bridge did not accept this instance. Check the port and credentials.');
			const status = await res.json();
			if (status.gateway) return status;
		} else if (res) await res.body?.cancel();
		await pause(500);
	} while (Date.now() < deadline);
	throw new Error('The local room bridge did not become ready in 20 seconds.');
}

async function main() {
	const kind = process.argv.splice(2, 1)[0];
	if (!['display', 'voice'].includes(kind)) throw new Error('Expected display or voice');
	const i = instance('room:' + kind);
	const { config, opts, home, bridge, fromBase } = i;
	if (!i.file || !config.room?.[kind]) throw new Error(`Set ZHAOYUE_CONFIG and configure room.${kind} first.`);
	if (!i.matchesInstance) throw new Error('State directory and instance configuration do not match. Run npm run init with the same configuration.');
	const { bin, env } = roomProcess(i);
	if (kind === 'display') {
		const d = config.room.display;
		if (d.xDisplay) env.DISPLAY = d.xDisplay;
		if (d.xAuthority) env.XAUTHORITY = fromBase(d.xAuthority);
		const station = d.workstation;
		if (station?.enabled === true) {
			env.ZHAOYUE_WORKSTATION_LISTEN = station.listen;
			env.ZHAOYUE_WORKSTATION_SOURCE = station.source;
			if (station.tokenFile) env.ZHAOYUE_WORKSTATION_TOKEN_FILE = fromBase(station.tokenFile);
		} else if (station?.enabled === false) delete env.ZHAOYUE_WORKSTATION_LISTEN;
	}
	const script = join(root, 'modules/room-station', kind, kind === 'voice' ? 'assistant.py' : 'run.py');
	const args = ['-B', '-u', script];
	if (kind === 'voice') {
		args.push('serve');
		if (opts['no-barge-in']) args.push('--no-barge-in');
	} else if (opts['no-open']) args.push('--no-open');
	else if (config.room.display.kioskPosition) args.push('--kiosk', config.room.display.kioskPosition, join(home, 'room-run'));
	if (opts['print-cmd']) {
		console.log(JSON.stringify({ bin, args, dshHome: home }));
		return;
	}
	if (kind === 'voice') {
		if (!bridge.enabled) throw new Error('Set bridge.enabled and run init first.');
		const { desktop, room: token } = bridgeCredentials(home);
		if (!desktop || !token) throw new Error('Expected distinct, valid desktop and room credentials.');
		const status = await waitForRoomBridge(bridge.port, token);
		if (!status.owner || !status.stt || !status.tts || (!status.asrPort && !status.asrRemote))
			throw new Error('Bind a primary session and configure local ASR (or enable roomAllowRemoteStt) and speech synthesis before listening.');
	}
	const child = spawn(bin, args, { env, stdio: 'inherit' });
	for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
	child.on('error', err => { console.error('Cannot start room Python', err.code); process.exitCode = 1; });
	child.on('exit', code => { process.exitCode = code ?? 1; });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	main().catch(e => { console.error('[room]', e.message); process.exitCode = 1; });

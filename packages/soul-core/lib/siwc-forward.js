import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Only the port chosen by the local OAuth listener enters this command.
// Send a parameterless GET to test the round trip without consuming state.
function windowsProbe(port) {
	return [
		'$ErrorActionPreference = "Stop"',
		'$listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()',
		`$bound = @($listeners | Where-Object { $_.Port -eq ${port} })`,
		'if ($bound.Count -ne 1 -or $bound[0].Address.ToString() -ne "127.0.0.1") { exit 1 }',
		`$result = curl.exe --disable --silent --noproxy "*" --max-time 3 --write-out "%{http_code}" http://127.0.0.1:${port}/`,
		'if ($LASTEXITCODE -ne 0 -or $result -cne "Invalid sign-in callback.400") { exit 1 }',
		'[Console]::WriteLine("FISH_CALLBACK_READY")',
		'[void][Console]::ReadLine()'
	].join('; ');
}

export function mainForwardTarget(value = process.env.FISH_SIWC_FORWARD_HOST) {
	const target = String(value ?? '').trim();
	return /^[\w.][\w.-]*@[\w.][\w.-]*$/.test(target) ? target : '';
}

export async function forwardMainCallback(port, signal, onLost, launch = spawn, target) {
	if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new RangeError('Invalid callback port');
	const sshTarget = mainForwardTarget(target);
	if (!sshTarget) {
		throw new Error('SSH forward target not configured (set FISH_SIWC_FORWARD_HOST or use manual SSH forwarding)');
	}
	signal.throwIfAborted();
	const child = launch('/usr/bin/ssh', [
		'-T', '-a', '-x', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
		'-o', 'ControlPath=none', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=5',
		'-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
		'-R', `127.0.0.1:${port}:127.0.0.1:${port}`, sshTarget, windowsProbe(port)
	], { stdio: ['pipe', 'pipe', 'ignore'] });
	const lines = createInterface({ input: child.stdout });
	const ready = Promise.withResolvers();
	let started = false, closed = false;
	const timer = setTimeout(stop, 12_000);
	function stop() {
		if (closed) return;
		closed = true;
		clearTimeout(timer);
		signal.removeEventListener('abort', stop);
		lines.close();
		if (!started) ready.reject(new Error('Main callback unavailable'));
		if (child.exitCode === null && child.signalCode === null) child.kill();
	}
	function lost() {
		if (closed) return;
		stop();
		if (started) onLost();
	}
	child.once('error', lost);
	child.once('exit', lost);
	signal.addEventListener('abort', stop, { once: true });
	lines.on('line', line => {
		if (closed || started || line !== 'FISH_CALLBACK_READY') return;
		clearTimeout(timer);
		started = true;
		ready.resolve(stop);
	});
	return ready.promise;
}

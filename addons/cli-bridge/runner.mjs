#!/usr/bin/env node
/**
 * addons/cli-bridge/runner.mjs —— Detached CLI task runner & controlled service restarter.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { restartService } from './restart.mjs';

const DEFAULT_CODEX = process.env.CODEX_BIN?.trim() || 'codex';
const SERVICE_NAME = process.env.ZHAOYUE_SOUL_SERVICE?.trim() || process.env.FISH_SOUL_SERVICE?.trim() || 'zhaoyue-soul.service';
const restartOptions = {
	command: process.env.CODEX_BRIDGE_RESTART_CMD,
	healthUrl: process.env.ZHAOYUE_SOUL_HEALTH_URL ?? process.env.FISH_SOUL_HEALTH_URL,
};
// The coding process does not need the operator's recovery command or URL.
delete process.env.CODEX_BRIDGE_RESTART_CMD;
delete process.env.ZHAOYUE_SOUL_HEALTH_URL;
delete process.env.FISH_SOUL_HEALTH_URL;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redact = (s) => String(s ?? '').replace(/\?token=[^\s"'<>]+/g, '?token=REDACTED');

function readJob(file) {
	return JSON.parse(readFileSync(file, 'utf8'));
}

function sameRunningJob(current, job) {
	return current.status === 'running' && current.id === job.id &&
		current.startedAt === job.startedAt && current.unit === job.unit &&
		current.sessionId === job.sessionId && current.channelId === job.channelId && current.bindingId === job.bindingId &&
		isDeepStrictEqual(current.qqOrigin, job.qqOrigin);
}

function writeJob(file, data) {
	const current = readJob(file);
	if (!sameRunningJob(current, data)) return false;
	if (data.status !== 'running' && existsSync(file + '.cancel')) {
		data = { ...data, status: 'cancelled', summary: '已由主人取消。', delivered: true };
	}
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
	renameSync(tmp, file);
	return true;
}

function stopBeforeStart(file, job) {
	const current = readJob(file);
	if (!sameRunningJob(current, job)) return true;
	if (!existsSync(file + '.cancel')) return false;
	writeJob(file, { ...job, status: 'cancelled', finishedAt: Date.now(), delivered: true });
	return true;
}

function tailText(file, maxChars = 2500) {
	try {
		const raw = readFileSync(file, 'utf8').trim();
		if (!raw) return '';
		return raw.length > maxChars ? raw.slice(-maxChars) : raw;
	} catch {
		return '';
	}
}

function detectQuotaError(text) {
	const lines = String(text ?? '').split(/\r?\n/);
	const hit = lines.find((l) => /usage limit|rate limit|quota|429|try again|exceeded|额度|限流/i.test(l));
	return hit ? hit.trim().slice(0, 220) : '';
}

function gitChangedFiles(cwd) {
	try {
		const top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
			encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
		}).trim();
		if (!top) return [];
		const out = execFileSync('git', ['-C', top, 'status', '--short'], {
			encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
		}).trim();
		return out ? out.split(/\r?\n/).slice(0, 20) : [];
	} catch {
		return [];
	}
}

function spawnCodex(job, sandbox, lastMsgFile) {
	return spawn(job.codexBin || DEFAULT_CODEX, [
		'exec',
		'--ephemeral',
		'--skip-git-repo-check',
		'-m', job.model || 'gpt-5.4',
		'-c', `model_reasoning_effort="${job.reasoningEffort || 'high'}"`,
		'-s', sandbox,
		'--output-last-message', lastMsgFile,
		'-C', job.cwd,
		'--', job.prompt,
	], { cwd: job.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

function spawnAntigravity(job, sandbox, scratch) {
	const writable = 'write-file,remove-dir,remove-file,make-char,make-dir,make-reg,make-sock,make-fifo,make-block,make-sym,refer,truncate';
	const state = join(homedir(), '.gemini', 'antigravity-cli');
	if (!existsSync(state)) throw new Error('未找到 Antigravity CLI 用户目录，请先在宿主机登录 agy。');
	if (realpathSync(state) !== state || realpathSync(job.cwd) !== job.cwd) {
		throw new Error('Antigravity 状态目录或工作目录指向其他位置，已停止派发。');
	}
	const write = sandbox === 'workspace-write';
	const home = join(scratch, 'home');
	mkdirSync(join(home, '.gemini'), { recursive: true, mode: 0o700 });
	symlinkSync(state, join(home, '.gemini', 'antigravity-cli'), 'dir');
	const dirs = [state, scratch];
	if (write) dirs.push(job.cwd);
	return spawn('/usr/bin/setpriv', [
		'--no-new-privs', '--landlock-access', `fs:${writable}`,
		...dirs.flatMap((dir) => ['--landlock-rule', `path-beneath:${writable}:${dir}`]),
		'--landlock-rule', 'path-beneath:write-file,truncate:/dev/null',
		'--', job.agyBin || 'agy',
		'--no-server', '--sandbox', '--disable-slash-commands',
		`--mode=${write ? 'accept-edits' : 'plan'}`, '--output-format=text',
		`--print=${job.prompt}`,
	], {
		cwd: job.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env, TMPDIR: scratch, HOME: home,
			XDG_CONFIG_HOME: join(home, '.config'),
			XDG_CACHE_HOME: join(home, '.cache'),
		},
	});
}

async function runCli(job, jobFile, scratch) {
	const isAgy = job.type === 'antigravity';
	const lastMsgFile = `${jobFile}.last.txt`;
	const sandbox = job.mode === 'workspace-write' ? 'workspace-write' : 'read-only';
	const logStream = createWriteStream(job.logPath, { fd: openSync(job.logPath, 'a', 0o600) });
	let child;
	try {
		child = isAgy ? spawnAntigravity(job, sandbox, scratch) : spawnCodex(job, sandbox, lastMsgFile);
	} catch (err) {
		logStream.destroy();
		throw err;
	}

	let agyOutput = '';
	if (isAgy) child.stdout.setEncoding('utf8').on('data', (text) => { agyOutput = (agyOutput + text).slice(-3500); });
	child.stdout?.pipe(logStream, { end: false });
	child.stderr?.pipe(logStream, { end: false });

	let timedOut = false;
	let cancelled = false;
	let killTimer;
	const signalGroup = (signal) => {
		if (!Number.isInteger(child.pid) || child.pid <= 1) return;
		try { process.kill(-child.pid, signal); }
		catch { try { child.kill(signal); } catch { /* already stopped */ } }
	};
	const terminate = () => {
		if (killTimer) return;
		signalGroup('SIGTERM');
		killTimer = setTimeout(() => signalGroup('SIGKILL'), 5000);
		killTimer.unref();
	};
	let ioFailed = false;
	const logDone = finished(logStream).catch(() => {
		ioFailed = true;
		terminate();
	});
	const timeoutMs = Math.min(1800, Math.max(30, Number(job.timeoutSec) || 600)) * 1000;
	const timer = setTimeout(() => {
		timedOut = true;
		terminate();
	}, timeoutMs);
	timer.unref?.();

	const onSignal = () => {
		cancelled = true;
		terminate();
	};
	process.on('SIGTERM', onSignal);
	process.on('SIGINT', onSignal);
	job.runnerPid = process.pid;
	job.cliPid = child.pid ?? null;
	try {
		if (!writeJob(jobFile, job)) onSignal();
	} catch {
		ioFailed = true;
		terminate();
	}
	const checkCancellation = () => {
		if (!cancelled && existsSync(jobFile + '.cancel')) onSignal();
	};
	const cancelTimer = setInterval(checkCancellation, 500);
	cancelTimer.unref();
	checkCancellation();

	const exitCode = await new Promise((resolveExit) => {
		child.on('error', (err) => {
			logStream.write(`\n[runner error] ${String(err?.message ?? err)}\n`);
			resolveExit(127);
		});
		child.on('close', (code) => resolveExit(code ?? 1));
	});
	logStream.end();
	await logDone;
	clearTimeout(timer);
	if (killTimer) signalGroup('SIGKILL');
	clearTimeout(killTimer);
	clearInterval(cancelTimer);
	process.off('SIGTERM', onSignal);
	process.off('SIGINT', onSignal);
	if (ioFailed) throw new Error('任务日志或进度记录写入失败，已停止命令。');

	const lastMsg = isAgy ? agyOutput.trim() : tailText(lastMsgFile, 3500);
	if (!isAgy) {
		try { rmSync(lastMsgFile, { force: true }); } catch { /* ignore */ }
	}
	const succeeded = exitCode === 0 && !timedOut && (!isAgy || Boolean(lastMsg));
	const logTail = tailText(job.logPath, 2500);
	const quotaError = exitCode !== 0 ? detectQuotaError(`${lastMsg}\n${logTail}`) : '';
	const changedFiles = sandbox === 'workspace-write' ? gitChangedFiles(job.cwd) : [];

	const current = readJob(jobFile);
	if (!sameRunningJob(current, job)) return;
	if (existsSync(jobFile + '.cancel')) cancelled = true;

	const restart = !cancelled && succeeded && job.restartFishSoul === true && sandbox === 'workspace-write'
		? await restartService(job.serviceName || SERVICE_NAME, restartOptions) : null;

	const finalStatus = cancelled ? 'cancelled' : (succeeded && restart?.ok !== false) ? 'done' : 'failed';
	const summary = redact(lastMsg || logTail || (timedOut ? `任务超过 ${Math.round(timeoutMs / 1000)} 秒已超时中止` :
		isAgy && exitCode === 0 ? 'Antigravity 未返回结果' : `退出码 ${exitCode}`));
	writeJob(jobFile, {
		...current,
		status: finalStatus,
		finishedAt: Date.now(),
		exitCode,
		timedOut,
		...(quotaError ? { quotaError } : {}),
		...(changedFiles.length ? { changedFiles } : {}),
		...(restart && (restart.ok ? { restartStatus: 'ok', restartDetail: restart.detail }
			: { restartStatus: 'failed', restartError: restart.error })),
		summary,
		delivered: current.delivered === true,
	});
}

async function runRestartOnly(job, jobFile) {
	const serviceName = job.serviceName || SERVICE_NAME;
	job.runnerPid = process.pid;
	writeJob(jobFile, job);
	const delayMs = Number.isFinite(Number(job.restartDelayMs)) ? Math.max(0, Number(job.restartDelayMs)) : 1500;
	if (delayMs > 0) await sleep(delayMs);
	if (stopBeforeStart(jobFile, job)) return;
	const r = await restartService(serviceName, restartOptions);
	const current = readJob(jobFile);
	if (!sameRunningJob(current, job)) return;
	writeJob(jobFile, {
		...current,
		status: r.ok ? 'done' : 'failed',
		finishedAt: Date.now(),
		exitCode: r.ok ? 0 : 1,
		restartStatus: r.ok ? 'ok' : 'failed',
		...(r.ok ? { restartDetail: r.detail } : { restartError: r.error }),
		summary: `${serviceName} ${r.ok ? r.detail : r.error}`,
	});
}

let initialJob;
async function main() {
	const jobFile = process.argv[2];
	if (!jobFile || !existsSync(jobFile)) {
		console.error('[cli-runner] missing job file');
		process.exit(2);
	}
	const job = readJob(jobFile);
	initialJob = job;
	if (stopBeforeStart(jobFile, job)) return;
	if (job.type === 'restart_self') return runRestartOnly(job, jobFile);
	if (job.type === 'codex') return runCli(job, jobFile);
	if (job.type !== 'antigravity') throw new Error('不支持的 CLI 任务类型');
	const scratch = mkdtempSync(join(tmpdir(), 'fish-agy-'));
	try {
		await runCli(job, jobFile, scratch);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

main().catch((err) => {
	try {
		const jobFile = process.argv[2];
		if (initialJob && jobFile && existsSync(jobFile)) {
			writeJob(jobFile, {
				...initialJob,
				status: 'failed',
				finishedAt: Date.now(),
				exitCode: 1,
				summary: `运行器异常：${String(err instanceof Error ? err.message : err)}`,
			});
		}
	} catch { /* ignore */ }
	process.exit(1);
});

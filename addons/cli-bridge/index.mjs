/**
 * addons/cli-bridge/index.mjs —— Owner-only async CLI task runner (Codex / Antigravity) & detached restart bridge.
 *
 *  - Exposes `codex_task` (action: start / status / cancel / restart_self);
 *  - Visible and callable only in verified owner private turns;
 *  - Configurable allowedRoots / defaultCwd / CLI binary names / service name with realpath escape prevention;
 *  - Runs in its own user unit when possible, otherwise as a detached child;
 *  - Persists job status under `<DSH_HOME>/fish-soul/codex-jobs/` for crash-safe result delivery across restarts.
 */
import { execFile, spawn } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { dshHome } from '@zhaoyue-soul/shared/instance';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scopedTool } from '@zhaoyue-soul/shared/scoped-tool';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';

const { defineTool } = await importDshPackage('dsh-tools');

export const name = 'dsh-codex-bridge';
export const inject = ['fishSoulGateway', 'tools'];

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(PLUGIN_DIR, '..', '..');
const RUNNER_PATH = join(PLUGIN_DIR, 'runner.mjs');

const parseEnvRoots = () => String(process.env.ZHAOYUE_CLI_ALLOWED_ROOTS ?? '')
	.split(':')
	.map((s) => s.trim())
	.filter(Boolean);

const DEFAULT_ALLOWED_ROOTS = parseEnvRoots().length > 0 ? parseEnvRoots() : [ROOT_DIR];
const DEFAULT_CWD = process.env.ZHAOYUE_CLI_DEFAULT_CWD?.trim() || DEFAULT_ALLOWED_ROOTS[0];
const DEFAULT_CODEX_BIN = process.env.CODEX_BIN?.trim() || 'codex';
const DEFAULT_AGY_BIN = process.env.AGY_BIN?.trim() || 'agy';
const DEFAULT_SERVICE_NAME = process.env.ZHAOYUE_SOUL_SERVICE?.trim() || process.env.FISH_SOUL_SERVICE?.trim() || 'zhaoyue-soul.service';
const CLI_NAMES = { codex: 'Codex', antigravity: 'Antigravity' };
const MAX_CONCURRENT = 2;
const POLL_INTERVAL_MS = 2000;
const executeFile = promisify(execFile);
const STALE_RUNNING_MS = 35 * 60_000;

const jobsDirOf = (overrideDir) => overrideDir
	? resolve(overrideDir)
	: join(dshHome(), 'fish-soul', 'codex-jobs');

function atomicWriteJson(file, data) {
	const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
	renameSync(tmp, file);
}

/** 校验目标目录必须真实落在 allowedRoots 内（防 `..` 与符号链接逃逸）。 */
export function resolveAllowedCwd(rawCwd, allowedRoots = DEFAULT_ALLOWED_ROOTS, defaultCwd = DEFAULT_CWD) {
	const target = String(rawCwd ?? '').trim() || defaultCwd;
	const roots = allowedRoots.map((r) => {
		try { return realpathSync(resolve(r)); } catch { return resolve(r); }
	});
	const candidate = target.startsWith('/') ? resolve(target) : resolve(roots[0], target);
	if (!existsSync(candidate)) throw new Error(`目录不存在：${candidate}`);
	const real = realpathSync(candidate);
	if (!statSync(real).isDirectory()) throw new Error(`不是目录：${real}`);
	const inside = roots.some((root) => {
		const rel = relative(root, real);
		return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
	});
	if (!inside) throw new Error(`目录超出允许范围（仅允许 ${roots.join('、')} 及其子目录）`);
	return real;
}

export function loadJobs(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const f of readdirSync(dir)) {
		if (!/^cx_[a-z0-9_]+\.json$/i.test(f)) continue;
		try {
			const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
			if (j && typeof j.id === 'string' && f === j.id + '.json') out.push({ ...j, file: join(dir, f) });
		} catch { /* skip corrupt/partial */ }
	}
	return out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch { return false; }
}

const unitFor = (id) => 'fish-codex-' + id;
const hasUnit = (job) => job.unit === unitFor(job.id) || job.unit === unitFor(job.id) + '.service';

async function isUnitActive(unit) {
	try {
		const { stdout } = await executeFile('/usr/bin/systemctl', ['--user', 'is-active', unit],
			{ timeout: 2000, maxBuffer: 4096 });
		return ['active', 'activating', 'reloading', 'deactivating'].includes(stdout.trim()) ? true : null;
	} catch (error) {
		return ['inactive', 'failed', 'unknown'].includes(error.stdout?.trim()) ? false : null;
	}
}

function ownsRunner(job) {
	if (!isPidAlive(job.runnerPid)) return false;
	try {
		const [, runner, file] = readFileSync('/proc/' + job.runnerPid + '/cmdline', 'utf8').split('\0');
		return runner === RUNNER_PATH && file === job.file;
	} catch (error) { return error.code === 'ENOENT' ? false : null; }
}

export async function reconcileStaleJobs(dir, now = Date.now(), check = isUnitActive) {
	await Promise.all(loadJobs(dir).map(async (job) => {
		if (job.status !== 'running' || now - job.startedAt <= 8000) return;
		if (job.unit && !hasUnit(job)) return;
		const alive = job.unit ? await check(job.unit) : ownsRunner(job);
		if (alive !== false) return;
		let latest;
		try { latest = JSON.parse(readFileSync(job.file, 'utf8')); } catch { return; }
		if (latest.status !== 'running' || latest.id !== job.id || latest.startedAt !== job.startedAt ||
			latest.unit !== job.unit || latest.runnerPid !== job.runnerPid || ownsRunner(job) !== false) return;
		const cancelled = existsSync(job.file + '.cancel');
		const timedOut = now - job.startedAt > STALE_RUNNING_MS;
		atomicWriteJson(job.file, {
			...latest, status: cancelled ? 'cancelled' : 'failed', finishedAt: now,
			delivered: cancelled, timedOut, exitCode: 1,
			summary: cancelled ? '已由主人取消。' : timedOut ? '后台任务运行超时已结束' : '后台任务进程已意外退出（未生成完整结果）',
		});
	}));
	return loadJobs(dir);
}

const inherited = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'PATH', 'TZ', 'TMPDIR',
	'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'DBUS_SESSION_BUS_ADDRESS',
	'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'];
const configurable = new Set([...inherited, 'CODEX_HOME', 'ZHAOYUE_SOUL_SERVICE', 'FISH_SOUL_SERVICE',
	'ZHAOYUE_SOUL_HEALTH_URL', 'FISH_SOUL_HEALTH_URL', 'CODEX_BRIDGE_RESTART_CMD']);

export async function spawnDetachedRunner(job, jobFile, { useSystemdRun = true, env = {}, run = executeFile } = {}) {
	const runEnv = Object.fromEntries(inherited.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
	const names = Object.keys(env).filter((key) => configurable.has(key) && typeof env[key] === 'string');
	for (const key of names) runEnv[key] = env[key];
	const unit = useSystemdRun && existsSync('/usr/bin/systemd-run') ? unitFor(job.id) : '';
	atomicWriteJson(jobFile, { ...job, unit, runnerPid: null });
	if (unit) {
		await run('/usr/bin/systemd-run', [
			'--user', '--unit=' + unit, '--collect', '--service-type=exec', '--expand-environment=no',
			'--property=RuntimeMaxSec=2100', '--working-directory=' + job.cwd,
			'--description', 'Zhaoyue Soul ' + (CLI_NAMES[job.type] || 'Restart') + ' Job ' + job.id,
			...names.map((key) => '--setenv=' + key), '--', process.execPath, RUNNER_PATH, jobFile,
		], { timeout: 8000, maxBuffer: 8192, env: runEnv });
		return { unit };
	}
	const child = spawn(process.execPath, [RUNNER_PATH, jobFile], {
		cwd: job.cwd, detached: true, stdio: 'ignore', env: runEnv,
	});
	await once(child, 'spawn');
	child.unref();
	return { unit: '', runnerPid: child.pid };
}

export async function stopRunningJob(job) {
	if (job.unit && !hasUnit(job)) return false;
	const latest = { ...JSON.parse(readFileSync(job.file, 'utf8')), file: job.file };
	if (latest.status !== 'running' || latest.id !== job.id || latest.startedAt !== job.startedAt ||
		latest.unit !== job.unit) return false;
	writeFileSync(job.file + '.cancel', '', { mode: 0o600, flag: 'a' });
	if (job.unit) {
		try { await executeFile('/usr/bin/systemctl', ['--user', 'stop', job.unit], { timeout: 5000 }); }
		catch { /* runner also checks the private cancellation marker */ }
	} else if (ownsRunner(latest) === true) {
		try { process.kill(latest.runnerPid, 'SIGTERM'); } catch { /* already exited */ }
	}
	return true;
}

function tailLog(logPath, maxChars = 600) {
	try {
		const txt = readFileSync(logPath, 'utf8').trim();
		return txt.length > maxChars ? txt.slice(-maxChars) : txt;
	} catch {
		return '';
	}
}

function restartInfo(job) {
	if (!job.restartStatus) return '';
	return job.restartStatus === 'ok' ? job.restartDetail || '重启命令已执行，旧记录未说明健康检查结果'
		: job.restartError || '重启失败，请查日志';
}

export function formatCodexCallbackText(job) {
	const elapsedSec = Math.max(1, Math.round(((job.finishedAt ?? Date.now()) - (job.startedAt ?? Date.now())) / 1000));
	const serviceName = job.serviceName || DEFAULT_SERVICE_NAME;
	if (job.type === 'restart_self') {
		return [
			`【CLI 独立重启${job.status === 'done' ? '完成' : '失败'}】任务 ${job.id}（耗时 ${elapsedSec}s）`,
			`${serviceName}：${restartInfo(job) || job.summary || '未取得重启结果'}`,
			'请按实际检查结果简短告诉主人，未验证应用健康时不要声称已就绪。',
		].join('\n');
	}
	const cli = CLI_NAMES[job.type] || 'Codex';
	const lines = [
		`【${cli} 后台任务结果】任务 ${job.id}（目录 ${job.cwd}，模式 ${job.mode}，耗时 ${elapsedSec}s）`,
		`状态：${job.status === 'done' ? '成功' : job.status === 'cancelled' ? '已取消' : '失败'}${job.timedOut ? '（超时）' : ''}，退出码 ${job.exitCode ?? '未知'}`,
	];
	if (job.quotaError) lines.push(`额度/限流提示：${job.quotaError}`);
	if (Array.isArray(job.changedFiles) && job.changedFiles.length > 0) {
		lines.push(`变更文件：\n${job.changedFiles.join('\n')}`);
	}
	if (job.restartStatus) {
		lines.push(`${serviceName} 重启状态：${restartInfo(job)}`);
	}
	lines.push(`${cli} 输出摘要：\n${String(job.summary ?? '').slice(0, 2200)}`);
	lines.push('请用你平时的口吻简洁向主人汇报结论、改动要点或失败原因，不要照念系统标签。');
	return lines.join('\n');
}

export function apply(ctx, config = {}) {
	const toolName = String(config.toolName || 'codex_task').trim() || 'codex_task';
	const denied = `${toolName} 只能在已验证的主人私聊里使用。`;
	const jobsDir = jobsDirOf(config.jobsDir);
	const allowedRoots = Array.isArray(config.allowedRoots) && config.allowedRoots.length > 0
		? config.allowedRoots : DEFAULT_ALLOWED_ROOTS;
	const defaultCwd = config.defaultCwd || process.env.ZHAOYUE_CLI_DEFAULT_CWD?.trim() || allowedRoots[0];
	const codexBin = config.codexBin || DEFAULT_CODEX_BIN;
	const agyBin = config.agyBin || DEFAULT_AGY_BIN;
	const serviceName = config.serviceName || config.runnerEnv?.ZHAOYUE_SOUL_SERVICE ||
		config.runnerEnv?.FISH_SOUL_SERVICE || DEFAULT_SERVICE_NAME;
	const useSystemdRun = config.useSystemdRun !== false;
	const model = config.model || process.env.CODEX_MODEL || 'gpt-5.4';
	const reasoningEffort = config.reasoningEffort || 'high';
	const runnerEnv = {
		ZHAOYUE_SOUL_SERVICE: serviceName,
		CODEX_BRIDGE_RESTART_CMD: '',
		...(config.runnerEnv && typeof config.runnerEnv === 'object' ? config.runnerEnv : {}),
	};
	runnerEnv.ZHAOYUE_SOUL_HEALTH_URL = config.healthUrl ?? runnerEnv.ZHAOYUE_SOUL_HEALTH_URL ??
		runnerEnv.FISH_SOUL_HEALTH_URL ?? process.env.ZHAOYUE_SOUL_HEALTH_URL ?? process.env.FISH_SOUL_HEALTH_URL ?? '';
	if (typeof runnerEnv.ZHAOYUE_SOUL_HEALTH_URL !== 'string') throw new TypeError('cli-bridge.healthUrl 必须是字符串');
	if (typeof runnerEnv.CODEX_BRIDGE_RESTART_CMD !== 'string') throw new TypeError('CODEX_BRIDGE_RESTART_CMD 必须是字符串');

	const gateway = () => ctx.get('fishSoulGateway');
	const isMasterSession = (sessionId) => {
		const gate = gateway();
		if (!gate || sessionId == null) return false;
		if (typeof gate.isMasterPrivateToolSession === 'function') return gate.isMasterPrivateToolSession(sessionId);
		const row = gate.chatForSession?.(String(sessionId));
		return Boolean(row && (row.status === undefined || row.status === 'active') && gate.isMasterChannel?.(row.channel_id));
	};
	const isAuthorizedTurn = (exec) => gateway()?.isOwnerTurnAuthorized?.(exec) === true;

	const delivering = new Set();
	let polling;
	function pollCompletedJobs() {
		return polling ??= poll().catch((error) => {
			console.warn('[cli-bridge] poll failed', error.code ?? error.name);
		}).finally(() => { polling = null; });
	}
	async function poll() {
		const gate = gateway();
		if (!gate || typeof gate.deliverCodexResult !== 'function') return;
		const jobs = await reconcileStaleJobs(jobsDir);
		for (const job of jobs) {
			if (job.status === 'running' || job.delivered === true || job.deliveryStatus === 'stale' || delivering.has(job.id)) continue;
			delivering.add(job.id);
			try {
				const text = formatCodexCallbackText(job);
				const result = await gate.deliverCodexResult(job, text);
				if (result !== true && result !== 'stale') continue;
				if (!existsSync(job.file)) continue;
				const latest = JSON.parse(readFileSync(job.file, 'utf8'));
				if (latest.id !== job.id || latest.startedAt !== job.startedAt || latest.sessionId !== job.sessionId ||
					latest.channelId !== job.channelId || latest.bindingId !== job.bindingId ||
					!isDeepStrictEqual(latest.qqOrigin, job.qqOrigin) || latest.delivered) continue;
				atomicWriteJson(job.file, result === 'stale'
					? { ...latest, deliveryStatus: 'stale', deliveryStoppedAt: Date.now() }
					: { ...latest, delivered: true, deliveredAt: Date.now() });
			} catch (error) {
				console.warn('[cli-bridge] delivery failed', error.code ?? error.name);
			} finally {
				delivering.delete(job.id);
			}
		}
	}

	async function launch(job, jobFile) {
		try {
			await spawnDetachedRunner(job, jobFile, { useSystemdRun, env: runnerEnv });
			return true;
		} catch (error) {
			console.warn('[cli-bridge] launch unconfirmed', error.code ?? error.name);
			return false;
		}
	}

	ctx.effect(() => {
		const timer = setInterval(() => { void pollCompletedJobs(); }, config.pollIntervalMs || POLL_INTERVAL_MS);
		timer.unref?.();
		const boot = setTimeout(() => { void pollCompletedJobs(); }, Math.min(1500, config.pollIntervalMs || POLL_INTERVAL_MS));
		boot.unref?.();
		return () => { clearInterval(timer); clearTimeout(boot); };
	}, 'dsh-codex-bridge: poller');

	const definition = defineTool({
		name: toolName,
		description: '仅限本轮获授权的主人。把开发、改代码、深度排障或审仓库异步派给宿主机 Codex CLI（默认），主人点名 Antigravity / agy 时指定 engine="antigravity"。' +
			'立即返回任务号，完成后自动把结论回传到当前会话。默认只读，需改代码才用 mode="workspace-write"。' +
			`改完需要重启生效时可设 restart_fish_soul=true，或直接 action="restart_self" 独立重启 ${serviceName}。`,
		parameters: {
			action: { type: 'string', enum: ['start', 'status', 'cancel', 'restart_self'], required: true, description: `start=派发新任务，status=查进度，cancel=中止任务，restart_self=独立安全重启 ${serviceName}` },
			engine: { type: 'string', enum: Object.keys(CLI_NAMES), default: 'codex', description: '仅 start 时选择执行端，默认 codex，Antigravity CLI 用 antigravity' },
			prompt: { type: 'string', description: 'action=start 时必填，提供清晰任务说明与验收标准' },
			cwd: { type: 'string', description: `工作目录，默认 ${defaultCwd}，须在允许的工作区根目录内` },
			mode: { type: 'string', enum: ['read-only', 'workspace-write'], default: 'read-only', description: 'read-only=只读查代码/评审，workspace-write=允许改代码和跑测试' },
			restart_fish_soul: { type: 'boolean', default: false, description: `仅 mode=workspace-write 时有效，CLI 成功退出后由独立进程重启 ${serviceName} 并回报检查结果` },
			timeout_sec: { type: 'integer', default: 600, description: '超时秒数（60~1800，默认 600）' },
			job_id: { type: 'string', description: 'action=status 或 cancel 时指定任务号（如 cx_...）' },
		},
		output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
		async execute(args, exec) {
			if (!isAuthorizedTurn(exec)) return denied;
			mkdirSync(jobsDir, { recursive: true, mode: 0o700 });
			const action = String(args.action ?? '');

			if (action === 'status') {
				const jobs = await reconcileStaleJobs(jobsDir);
				if (!isAuthorizedTurn(exec)) return denied;
				if (args.job_id) {
					const hit = jobs.find((j) => j.id === String(args.job_id).trim());
					if (!hit) return `没有找到任务 ${args.job_id}。`;
					const sec = Math.max(0, Math.round(((hit.finishedAt ?? Date.now()) - hit.startedAt) / 1000));
					const tail = hit.status === 'running' ? tailLog(hit.logPath, 400) : (hit.summary || '').slice(0, 600);
					const details = [restartInfo(hit), hit.type !== 'restart_self' || !hit.restartStatus ? tail : ''].filter(Boolean).join('\n');
					return `任务 ${hit.id}：${hit.status}（${CLI_NAMES[hit.type] || '独立重启'} ${hit.mode || ''}，目录 ${hit.cwd}，已耗时 ${sec}s）${details ? `\n最近输出：\n${details}` : ''}`;
				}
				const recent = jobs.slice(0, 5);
				if (recent.length === 0) return '目前没有后台任务记录。';
				return recent.map((j) => {
					const sec = Math.max(0, Math.round(((j.finishedAt ?? Date.now()) - j.startedAt) / 1000));
					return `${j.id} [${j.status}] ${j.type === 'restart_self' ? '独立重启' : `${CLI_NAMES[j.type]} ${j.mode} @ ${j.cwd}`}（${sec}s）${restartInfo(j)}`;
				}).join('\n');
			}

			if (action === 'cancel') {
				const id = String(args.job_id ?? '').trim();
				if (!id) return '请提供要取消的 job_id。';
				const jobs = await reconcileStaleJobs(jobsDir);
				if (!isAuthorizedTurn(exec)) return denied;
				const hit = jobs.find((j) => j.id === id);
				if (!hit) return `没有找到任务 ${id}。`;
				if (hit.status !== 'running') return `任务 ${id} 当前状态为 ${hit.status}，无需取消。`;
				return await stopRunningJob(hit) ? `已请求取消任务 ${id}。` : `任务 ${id} 状态已变化，请刷新。`;
			}

			const route = gateway()?.currentTurnRoute?.(exec);
			if (!route?.sessionId || typeof route.channelId !== 'string' ||
				!Number.isSafeInteger(route.bindingId) || route.bindingId <= 0) return denied;

			if (action === 'restart_self') {
				const cwd = resolveAllowedCwd(defaultCwd, allowedRoots, defaultCwd);
				const id = `cx_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`;
				const jobFile = join(jobsDir, `${id}.json`);
				const logPath = join(jobsDir, `${id}.log`);
				const job = {
					id,
					type: 'restart_self',
					serviceName,
					sessionId: route.sessionId,
					channelId: route.channelId,
					bindingId: route.bindingId,
					qqOrigin: route.qqOrigin,
					cwd,
					status: 'running',
					startedAt: Date.now(),
					logPath,
					delivered: false,
					...(config.restartDelayMs !== undefined ? { restartDelayMs: config.restartDelayMs } : {}),
				};
				if (!await launch(job, jobFile)) return `任务 ${id} 启动未确认，请先核对状态，勿重复派发。`;
				return `已安排独立重启任务 ${id}，马上重启 ${serviceName}，网关会回传重启和检查结果。`;
			}

			if (action === 'start') {
				const engine = args.engine ?? 'codex';
				if (typeof engine !== 'string' || !Object.hasOwn(CLI_NAMES, engine)) return '不支持的 engine（仅支持 codex / antigravity）。';
				const prompt = String(args.prompt ?? '').trim();
				if (prompt.length < 4) return `请写清楚要交给 ${CLI_NAMES[engine]} 做的具体任务（prompt）。`;
				let cwd;
				try {
					cwd = resolveAllowedCwd(args.cwd, allowedRoots, defaultCwd);
				} catch (error) {
					return `目录校验未通过：${String(error instanceof Error ? error.message : error)}`;
				}
				const mode = args.mode === 'workspace-write' ? 'workspace-write' : 'read-only';
				const restartFishSoul = args.restart_fish_soul === true;
				if (restartFishSoul && mode !== 'workspace-write') {
					return '只有在 mode="workspace-write"（允许改代码）时才能开启 restart_fish_soul。';
				}
				const running = loadJobs(jobsDir).filter((j) => j.status === 'running' && Object.hasOwn(CLI_NAMES, j.type));
				if (running.length >= MAX_CONCURRENT) {
					return `当前已有 ${running.length} 个 CLI 任务在运行（${running.map((j) => j.id).join('、')}），请等其中一个结束或先 cancel。`;
				}
				const timeoutSec = Math.min(1800, Math.max(60, Number(args.timeout_sec) || 600));
				const id = `cx_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`;
				const jobFile = join(jobsDir, `${id}.json`);
				const logPath = join(jobsDir, `${id}.log`);
				const job = {
					id,
					type: engine,
					serviceName,
					sessionId: route.sessionId,
					channelId: route.channelId,
					bindingId: route.bindingId,
					qqOrigin: route.qqOrigin,
					cwd,
					mode,
					restartFishSoul,
					timeoutSec,
					prompt,
					...(engine === 'antigravity' ? { agyBin } : { model, reasoningEffort, codexBin }),
					status: 'running',
					startedAt: Date.now(),
					logPath,
					delivered: false,
				};
				if (!await launch(job, jobFile)) return `任务 ${id} 启动未确认，请先核对状态，勿重复派发。`;
				return `已派给 ${CLI_NAMES[engine]} 后台执行（任务 ${id}，目录 ${cwd}，模式 ${mode}${restartFishSoul ? `，成功后自动重启 ${serviceName}` : ''}）。不用等它，先自然回主人一句，完成后会自动把结果送回来。`;
			}

			return '不支持的 action（仅支持 start / status / cancel / restart_self）。';
		},
	});
	ctx.effect(() => ctx.tools.include(scopedTool(definition, isMasterSession)), `dsh-codex-bridge: ${toolName}`);
	ctx.effect(() => {
		const gate = gateway();
		if (typeof gate?.registerOwnerTool !== 'function') return undefined;
		return gate.registerOwnerTool({
			name: toolName, definition,
			role: 'cli',
			quietProgress: true,
			capabilities: ['interactive'],
			compactPrompt: `${toolName}: start/status/cancel/restart_self（宿主机 Codex/Antigravity CLI 异步任务，默认 read-only；修改代码时用 workspace-write）`,
		});
	}, 'dsh-codex-bridge: owner tool registry');

	console.info(`[cli-bridge] ${toolName} registered (roots=${allowedRoots.join(',')})`);
	return { pollCompletedJobs };
}

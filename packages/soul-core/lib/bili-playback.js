/**
 * bili-playback.js —— 用真实 Chromium 播放在 B 站留下观看历史与完播/半途退出信号。
 *
 * - 独立 profile + `--remote-debugging-port=0`，通过 DevToolsActivePort 的端口与 ws 路径自证归属，绝不劫持无关浏览器；
 * - 无头 Linux（无 DISPLAY / WAYLAND_DISPLAY）优先通过 xvfb-run 提供虚拟显示，以真实非 headless 形态播放，
 *   保持 B 站 heartbeat 计时器与播放器指纹正常；无 xvfb-run 时降级 `--headless=new`；
 * - 与自主选片 / 深度看片并行启动，模型判 [划走] 时立刻关标签模拟「看一半退出」；
 * - 任意一步失败只记日志、绝不拖垮看片主流程。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { detectBrowsers, pickBrowser } from './browsers.js';
import { dshHome } from '@zhaoyue-soul/shared/instance';
import { fishSoulDir } from './storage/instance.js';

const CDP_READY_TIMEOUT_MS = 15_000;
const VIDEO_READY_TIMEOUT_MS = 25_000;
const POLL_MS = 1000;
const DEVTOOLS_PORT_FILE = 'DevToolsActivePort';
const BVID_RE = /^BV[0-9A-Za-z]{10}$/;
const XVFB_RUN_PATHS = ['/usr/bin/xvfb-run', '/usr/local/bin/xvfb-run'];

/** 极简 CDP 客户端：连浏览器的 webSocketDebuggerUrl，按 sessionId 收发。 */
export class Cdp {
	constructor(ws) {
		this.ws = ws;
		this.nextId = 1;
		this.pending = new Map();
		this.closed = false;
		ws.addEventListener('message', (ev) => {
			let msg = null;
			try { msg = JSON.parse(String(ev.data)); } catch { return; }
			if (!msg?.id || !this.pending.has(msg.id)) return;
			const { resolve, reject, timer } = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			clearTimeout(timer);
			if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
			else resolve(msg.result ?? {});
		});
		const disconnect = () => {
			if (this.closed) return;
			this.closed = true;
			this.rejectAll(new Error('CDP 连接已关闭'));
		};
		ws.addEventListener('close', disconnect);
		ws.addEventListener('error', disconnect);
	}

	rejectAll(error) {
		for (const { reject, timer } of this.pending.values()) {
			clearTimeout(timer);
			reject(error);
		}
		this.pending.clear();
	}

	send(method, params = {}, sessionId, { timeoutMs = 15_000 } = {}) {
		if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
		const id = this.nextId++;
		const msg = { id, method, params };
		if (sessionId) msg.sessionId = sessionId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP ${method} 超过 ${timeoutMs}ms 未响应`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, { resolve, reject, timer });
			try { this.ws.send(JSON.stringify(msg)); } catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error);
			}
		});
	}

	close() {
		this.closed = true;
		this.rejectAll(new Error('CDP 连接已关闭'));
		try { this.ws.close(); } catch { /* 已经关了 */ }
	}
}

const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

/** 启动播放用浏览器的参数（故意不传 --enable-automation，避免触发 webdriver 标识）。 */
export function playbackBrowserArgs(port, dir, { platform = process.platform } = {}) {
	const args = [
		`--remote-debugging-port=${port}`,
		`--user-data-dir=${dir}`,
		'--window-position=-20000,0',
		'--no-first-run',
		'--no-default-browser-check',
		'--disable-sync',
		'--mute-audio',
		'--autoplay-policy=no-user-gesture-required',
		'--disable-backgrounding-occluded-windows',
		'--disable-renderer-backgrounding',
		'--disable-background-timer-throttling',
		'--window-size=800,600'
	];
	if (platform === 'linux') {
		args.push('--disable-dev-shm-usage', '--disable-gpu', '--disable-crash-reporter');
	}
	args.push('about:blank');
	return args;
}

/**
 * 解析 Linux 无显示环境下的启动命令：
 * 有 DISPLAY/WAYLAND_DISPLAY 直接起浏览器；无显示且存在 xvfb-run 时挂虚拟 X11；否则兜底 `--headless=new`。
 */
export function resolveLaunchCommand(exe, args, { platform = process.platform, env = process.env, xvfbPath } = {}) {
	if (platform !== 'linux') return { command: exe, args, mode: 'direct' };
	const hasDisplay = Boolean(String(env?.DISPLAY ?? '').trim() || String(env?.WAYLAND_DISPLAY ?? '').trim());
	if (hasDisplay) return { command: exe, args, mode: 'direct' };
	const xvfb = xvfbPath !== undefined
		? String(xvfbPath || '')
		: (XVFB_RUN_PATHS.find((p) => existsSync(p)) ?? '');
	if (xvfb !== '') {
		return {
			command: xvfb,
			args: ['--auto-servernum', '--server-args=-screen 0 1280x800x24', exe, ...args],
			mode: 'xvfb'
		};
	}
	const nextArgs = args.slice();
	const last = nextArgs[nextArgs.length - 1];
	if (last === 'about:blank') nextArgs.splice(nextArgs.length - 1, 0, '--headless=new');
	else nextArgs.push('--headless=new');
	return { command: exe, args: nextArgs, mode: 'headless' };
}

function cookiePairs(header) {
	const out = [];
	for (const part of String(header ?? '').split(';')) {
		const i = part.indexOf('=');
		if (i <= 0) continue;
		const name = part.slice(0, i).trim();
		const value = part.slice(i + 1).trim();
		if (name !== '' && value !== '') out.push([name, value]);
	}
	return out;
}

/** 读本插件 profile 下浏览器写出的 DevToolsActivePort（两行：端口、ws 路径）。 */
export function readDevToolsRecord(dir) {
	try {
		const [portLine = '', pathLine = ''] = readFileSync(join(dir, DEVTOOLS_PORT_FILE), 'utf8').split(/\r?\n/);
		const port = Number(portLine.trim());
		const path = pathLine.trim();
		if (!Number.isInteger(port) || port <= 0 || port >= 65536 || !path.startsWith('/')) return { port: 0, path: '' };
		return { port, path };
	} catch {
		return { port: 0, path: '' };
	}
}

/** 校验 CDP /json/version 返回的端点是否精确匹配本插件 profile 的记录。 */
export function recordMatchesEndpoint(record, info) {
	if (!record || record.port <= 0 || !record.path) return false;
	try {
		const url = new URL(String(info?.webSocketDebuggerUrl ?? ''));
		return Number(url.port) === record.port && url.pathname === record.path;
	} catch {
		return false;
	}
}

export class BiliPlayback {
	constructor({ getConfig, client, log = () => {}, homedirOverride = '', spawnImpl = spawn, platform = process.platform, env = process.env, xvfbPath } = {}) {
		this.getConfig = getConfig;
		this.client = client;
		this.log = log;
		this.spawn = spawnImpl;
		this.platform = platform;
		this.env = env;
		this.xvfbPath = xvfbPath;
		this.homeOverride = homedirOverride;
		this.home = homedirOverride !== '' ? homedirOverride : dshHome();
		this.browserPath = '';
		this.launching = null;
		this.closing = null;
		this.lastChild = null;
		this.active = 0;
		this.cdpReadyTimeoutMs = CDP_READY_TIMEOUT_MS;
		this.readyPollMs = 700;
		this.pollMs = POLL_MS;
		this.stallTimeoutMs = 15_000;
	}

	/** 收已切片的 `bili` 配置（{ browse: { playback: {...} } }）。 */
	cfg() {
		const sliced = this.getConfig?.() ?? {};
		const browse = sliced.browse ?? {};
		return browse.playback ?? {};
	}

	userDataDir() {
		const configured = String(this.cfg().userDataDir ?? '').trim();
		if (configured !== '') return configured;
		if (this.homeOverride !== '') return join(this.home, 'fish-soul', 'bili-playback');
		return join(fishSoulDir(), 'bili-playback');
	}

	async resolveBrowser() {
		if (this.browserPath !== '') return this.browserPath;
		const cfg = this.cfg();
		const list = await detectBrowsers();
		const picked = pickBrowser(list, { kind: cfg.browserKind ?? '', customPath: cfg.customPath ?? '' });
		const path = picked?.path ?? picked?.exePath ?? picked?.file ?? '';
		if (path === '') throw new Error('没找到可用的 Chromium 系浏览器');
		this.browserPath = path;
		return path;
	}

	async cdpVersion(port) {
		const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
		if (!res.ok) throw new Error(`CDP ${res.status}`);
		return res.json();
	}

	async openCdp(wsUrl) {
		const ws = new WebSocket(wsUrl);
		await new Promise((resolve, reject) => {
			ws.addEventListener('open', resolve, { once: true });
			ws.addEventListener('error', () => {
				try { ws.close(); } catch { /* 已经关了 */ }
				reject(new Error('CDP 连接失败'));
			}, { once: true });
		});
		return new Cdp(ws);
	}

	async ensureBrowser() {
		if (this.closing !== null) {
			try { await this.closing; } catch { /* 忽略收尾错误 */ }
		}
		if (this.launching !== null) return this.launching;
		const dir = this.userDataDir();
		const record = readDevToolsRecord(dir);
		if (record.port > 0) {
			try {
				const info = await this.cdpVersion(record.port);
				if (recordMatchesEndpoint(record, info)) return info.webSocketDebuggerUrl;
				this.log('warn', `[fish-soul] ${record.port} 端口上的实例对不上本插件 profile 的记录，不复用`);
			} catch { /* 旧实例已退出，往下拉新实例 */ }
		}
		if (this.launching !== null) return this.launching;
		this.launching = (async () => {
			const exe = await this.resolveBrowser();
			mkdirSync(dir, { recursive: true });
			rmSync(join(dir, DEVTOOLS_PORT_FILE), { force: true });
			const rawArgs = playbackBrowserArgs(0, dir, { platform: this.platform });
			const launch = resolveLaunchCommand(exe, rawArgs, { platform: this.platform, env: this.env, xvfbPath: this.xvfbPath });
			const spawnEnv = this.platform === 'linux'
				? { ...this.env, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir }
				: this.env;
			const child = this.spawn(launch.command, launch.args, { detached: true, stdio: 'ignore', windowsHide: true, env: spawnEnv });
			child.unref?.();
			this.lastChild = child;
			let exited = null;
			let spawnErr = null;
			child.once?.('error', (err) => { spawnErr = err; if (this.lastChild === child) this.lastChild = null; });
			child.once?.('exit', (code, signal) => { exited = { code, signal }; if (this.lastChild === child) this.lastChild = null; });
			this.log('info', `[fish-soul] 起了 B站播放留痕浏览器：${exe}（模式 ${launch.mode}）`);
			const deadline = Date.now() + this.cdpReadyTimeoutMs;
			while (Date.now() < deadline) {
				if (spawnErr !== null) throw new Error(`播放用浏览器启动失败（${launch.command}）：${String(spawnErr?.message ?? spawnErr)}`);
				await sleep(500);
				if (spawnErr !== null) throw new Error(`播放用浏览器启动失败（${launch.command}）：${String(spawnErr?.message ?? spawnErr)}`);
				const now = readDevToolsRecord(dir);
				if (now.port <= 0) continue;
				try {
					const info = await this.cdpVersion(now.port);
					if (recordMatchesEndpoint(now, info)) return info.webSocketDebuggerUrl;
				} catch { /* 还没就绪 */ }
			}
			if (spawnErr !== null) {
				throw new Error(`播放用浏览器启动失败（${launch.command}）：${String(spawnErr?.message ?? spawnErr)}`);
			}
			if (exited !== null) {
				throw new Error(`播放用浏览器启动后立刻退出（code ${exited.code ?? exited.signal}），${this.cdpReadyTimeoutMs / 1000}s 内没等到 CDP 端口（profile：${dir}）`);
			}
			// CDP 超时未就绪时主动清理刚拉起的子进程，避免残留孤儿浏览器
			try { child.kill?.(); } catch { /* 已退出 */ }
			if (this.lastChild === child) this.lastChild = null;
			throw new Error(`播放用浏览器 ${this.cdpReadyTimeoutMs / 1000}s 内没开 CDP 端口`);
		})();
		try {
			return await this.launching;
		} finally {
			this.launching = null;
		}
	}

	async shutdown(cdp) {
		if (!cdp) return false;
		const run = (async () => {
			try {
				if (this.active > 0) return true;
				const { targetInfos } = await cdp.send('Target.getTargets');
				for (const t of (targetInfos ?? []).filter((x) => x.type === 'page')) {
					try { await cdp.send('Target.closeTarget', { targetId: t.targetId }); } catch { /* 已关 */ }
				}
				await cdp.send('Browser.close');
				return true;
			} catch {
				return false;
			}
		})();
		this.closing = run;
		try {
			return await run;
		} finally {
			if (this.closing === run) this.closing = null;
		}
	}

	/**
	 * 后台开始播放一条 B站视频，立刻返回 handle（含 abort() 与 done Promise）。
	 * @param {string} bvid
	 * @param {{duration?: number, rate?: number}} [opts]
	 */
	start(bvid, { duration = 0, rate } = {}) {
		const id = String(bvid ?? '').trim();
		if (!BVID_RE.test(id)) {
			return { bvid: id, seconds: 0, rate: 0, abort: () => {}, done: Promise.resolve({ ok: false, bvid: id, error: '无效的 BV 号' }) };
		}
		const cfg = this.cfg();
		const rawRate = Number(rate ?? cfg.rate ?? 2);
		const speed = Number.isFinite(rawRate) && rawRate > 0 ? Math.min(4, Math.max(0.5, rawRate)) : 2;
		const maxSeconds = Math.max(10, Math.min(180, Number(cfg.maxMinutes ?? 60) || 60) * 60);
		const fromDuration = Number(duration) > 0 ? Number(duration) / speed : Number(cfg.seconds ?? 30);
		const seconds = Math.round(Math.min(maxSeconds, Math.max(10, fromDuration || 30)));
		const state = { aborted: false, targetId: '', sessionId: '', cdp: null, wsUrl: '', played: 0, closed: false };

		const closeTarget = async () => {
			if (state.closed || state.targetId === '') return;
			state.closed = true;
			try { await state.cdp?.send('Target.closeTarget', { targetId: state.targetId }); } catch { /* 已关 */ }
		};

		const release = async (cdp) => {
			this.active = Math.max(0, this.active - 1);
			if (this.active > 0) return;
			let closedViaCdp = false;
			if (cdp) {
				closedViaCdp = await this.shutdown(cdp);
			} else if (state.wsUrl) {
				// 如果在建立 CDP 之前就被提前中止，主动连一次 CDP 关闭刚拉起的浏览器
				let temp = null;
				try {
					temp = await this.openCdp(state.wsUrl);
					closedViaCdp = await this.shutdown(temp);
				} catch {
					closedViaCdp = false;
				} finally {
					temp?.close();
				}
			}
			// 无论 CDP 连接失败、Browser.close 失败还是启动阶段未拿到 wsUrl，兜底结束残留子进程
			if (!closedViaCdp && this.active === 0 && this.lastChild) {
				try { this.lastChild.kill?.(); } catch { /* 已退出 */ }
				this.lastChild = null;
			}
		};

		const done = (async () => {
			this.active += 1;
			try {
				const wsUrl = await this.ensureBrowser();
				state.wsUrl = wsUrl;
				if (state.aborted) return { ok: false, aborted: true, bvid: id };
				const cdp = await this.openCdp(wsUrl);
				state.cdp = cdp;
				const attach = async (tid) => cdp.send('Target.attachToTarget', { targetId: tid, flatten: true });
				let targetId = (await cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
				state.targetId = targetId;
				let sessionId;
				try {
					({ sessionId } = await attach(targetId));
				} catch (error) {
					if (!String(error instanceof Error ? error.message : error).includes('-32001')) throw error;
					targetId = (await cdp.send('Target.createTarget', { url: 'about:blank' })).targetId;
					state.targetId = targetId;
					({ sessionId } = await attach(targetId));
				}
				state.sessionId = sessionId;
				await cdp.send('Page.enable', {}, sessionId);
				await cdp.send('Runtime.enable', {}, sessionId);
				await cdp.send('Network.enable', {}, sessionId);
				for (const [name, value] of cookiePairs(this.client?.cookieHeader?.() ?? '')) {
					try {
						await cdp.send('Network.setCookie', {
							name, value, domain: '.bilibili.com', path: '/', secure: true, sameSite: 'None'
						}, sessionId);
					} catch { /* 单个 cookie 失败不致命 */ }
				}
				if (state.aborted) return { ok: false, aborted: true, bvid: id };
				await cdp.send('Page.navigate', { url: `https://www.bilibili.com/video/${id}` }, sessionId);

				const evalJs = async (expression) => {
					const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
					return r?.result?.value;
				};
				const readyDeadline = Date.now() + VIDEO_READY_TIMEOUT_MS;
				let started = false;
				while (Date.now() < readyDeadline && !started && !state.aborted) {
					await sleep(this.readyPollMs);
					started = Boolean(await evalJs(`(() => {
						const v = document.querySelector('video');
						if (!v) return false;
						v.muted = true;
						v.playbackRate = ${speed};
						if (v.paused) { const p = v.play(); if (p && p.catch) p.catch((e) => { window.__playErr = String(e); }); }
						return !v.paused || v.currentTime > 0;
					})()`));
				}
				if (state.aborted) return { ok: false, aborted: true, bvid: id };
				if (!started) return { ok: false, error: '播放器没起来', bvid: id };

				const deadline = Date.now() + seconds * 1000 + 5000;
				const knownDuration = Number(duration) > 0 ? Number(duration) : 0;
				const targetAdvance = knownDuration > 0 ? Math.min(knownDuration, seconds * speed) : seconds * speed;
				let initialTime = null;
				let lastProgressTime = null;
				let last = 0;
				let lastProgressAt = Date.now();
				let sawPlaying = false;
				let gone = false;
				let reachedTarget = false;
				let stalled = false;
				while (Date.now() < deadline) {
					await sleep(this.pollMs);
					if (state.aborted) break;
					const info = await evalJs(`(() => {
						const v = document.querySelector('video');
						return v ? { t: v.currentTime, p: v.paused, d: v.duration, err: window.__playErr || null } : { gone: true };
					})()`);
					if (!info || info.gone) { gone = true; break; }
					const playingClean = !info.p && !info.err;
					if (playingClean) sawPlaying = true;
					const cur = Number(info.t ?? last);
					if (initialTime === null) {
						initialTime = cur;
						lastProgressTime = cur;
						last = cur;
					} else {
						// 仅在无播放错误且未处于纯报错暂停跳变时计入有效进度推进；用累计水位避免慢推进误判停滞
						if (!info.err && (playingClean || sawPlaying) && cur >= lastProgressTime + 0.5) {
							lastProgressTime = cur;
							lastProgressAt = Date.now();
						}
						last = cur;
					}
					const advanced = Math.max(0, last - initialTime);
					const videoDur = Number(info.d) > 0 ? Number(info.d) : knownDuration;
					// 完播/达标必须观测到真实的无报错播放过程且有推进，防暂停+报错下的时间跳变误判成功
					const hasPlayEvidence = sawPlaying && !info.err && advanced >= 1;
					if (videoDur > 0 && last >= videoDur - 0.5 && hasPlayEvidence) { reachedTarget = true; break; }
					if (advanced >= targetAdvance - 0.5 && hasPlayEvidence) { reachedTarget = true; break; }
					if (Date.now() - lastProgressAt >= this.stallTimeoutMs) { stalled = true; break; }
				}
				state.played = last;
				if (state.aborted) {
					return { ok: true, bvid: id, seconds, rate: speed, played: Math.round(last), aborted: true };
				}
				if (gone && !reachedTarget) {
					return { ok: false, bvid: id, seconds, rate: speed, played: Math.round(last), error: '播放器中途消失' };
				}
				const advanced = initialTime === null ? 0 : Math.max(0, last - initialTime);
				if (!reachedTarget && (stalled || !sawPlaying || advanced < 1 || (Date.now() - lastProgressAt >= 5_000 && advanced < targetAdvance - 0.5))) {
					return { ok: false, bvid: id, seconds, rate: speed, played: Math.round(last), error: '播放进度停滞' };
				}
				return { ok: true, bvid: id, seconds, rate: speed, played: Math.round(last), aborted: false };
			} catch (error) {
				this.log('warn', `[fish-soul] 播放留痕失败（${id}）：${String(error instanceof Error ? error.message : error)}`);
				return { ok: false, bvid: id, error: String(error instanceof Error ? error.message : error) };
			} finally {
				try { await closeTarget(); } catch { /* 已关 */ }
				try { await release(state.cdp); } catch { /* 已退 */ }
				state.cdp?.close();
			}
		})();

		return {
			bvid: id,
			seconds,
			rate: speed,
			abort: () => {
				state.aborted = true;
				void closeTarget();
			},
			done
		};
	}
}

import { describeHealth } from './session-health.js';
import { DouyinSocial } from './social.js';
import { DouyinHost, DouyinChannel } from './channel.js';
import { DouyinBrowser } from './browse.js';
import { DouyinHttp, douyinSessionHealth } from './http.js';
import { douyinFrames } from './frames.js';

// Imported only for an enabled channel. The module is cached, the clients are per activation.
export function createDouyinRuntime({
	db, clock, getConfig, log, notify, onDouyin, llmRouter, worker, persona, share, note,
	stickers, embedder, workspacePath, testHooks
}) {
	const hook = testHooks.douyin ?? {};
	const douyinHost = new DouyinHost({ db, getConfig, log, notify, detect: hook.detect, launch: hook.launch });
	const { signal } = douyinHost;
	const fetchImpl = (url, options = {}) => {
		signal.throwIfAborted();
		return (hook.fetch ?? globalThis.fetch)(url, {
			...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal
		});
	};
	// 纯 HTTP 客户端：刷视频 / 读评论不开浏览器。cookie 优先从落盘读，没有才去浏览器的 CDP 抓一次。
	const douyinHttp = new DouyinHttp({ getConfig, log, cdpPort: hook.douyinCdpPort ?? douyinHost.port ?? 47890, fetchImpl, signal });
	const douyin = new DouyinChannel({
		host: douyinHost, db, getConfig, log, notify,
		onMessage: onDouyin,
		driver: hook.driver?.(douyinHost), pollRangeMs: hook.pollRangeMs, typingMs: hook.typingMs, firstPollMs: hook.firstPollMs
	});
	const douyinBrowser = new DouyinBrowser({
		db, clock, host: douyinHost, getConfig, callLlm: llmRouter.bound('browse'), worker, log,
		dwellMs: hook.dwellMs, settleMs: hook.settleMs, readDetail: hook.readDetail, fetchImpl,
		// 纯 HTTP 客户端（刷视频 / 读评论走这条路；cookie 从浏览器 CDP 抓一次落盘，之后浏览器可以关）
		http: douyinHttp,
		// 抽帧看画面（douyin.browse.frames 开才用）：play_addr 直链 → ffmpeg 九宫格。
		// 超时 90 秒（抖音 CDN 会挂）；一条失败不影响她看完这条，照旧只看文字。
		frames: (v) => douyinFrames(v.urls, { id: v.id, durationMs: v.durationMs, signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]) }),
		share, note,
		persona
	});
	// 抖音自己发图文 / 回评论（默认都关；走专用浏览器，尽力而为）
	const douyinSocial = new DouyinSocial({
		db, clock, host: douyinHost, getConfig, callLlm: llmRouter.bound('social'), worker, log, notify,
		// 图片评论：发她自己 _stickers 库里的表情包（模型挑），上传走已验证的 ImageX 链路。
		stickers: () => stickers, embedder, workspacePath,
		note,
		persona,
		...(testHooks.douyinSocial ?? {})
	});

	return {
		douyin, douyinHost, douyinBrowser, douyinSocial,
		sessionStatus() {
			const health = douyinSessionHealth();
			return { ...describeHealth(health, { warnHours: 24 }), hasSession: health != null };
		},
		start() {
			douyinSocial.start();
			douyin.start();
		},
		stop(options) {
			douyin.stop();
			douyinSocial.stop();
			return douyinHost.dispose(options);
		},
		async configure({ windowChanged, browserChanged }) {
			if (!browserChanged && !windowChanged) return;
			if (douyinHost.starting) await douyinHost.starting;
			if (signal.aborted || douyinHost.paused || getConfig().enabled !== true) return;
			if (browserChanged) {
				await douyinHost.quitBrowser();
				if (!signal.aborted && getConfig().enabled === true) void douyinHost.start();
			} else if (douyinHost.running) {
				if (getConfig().window === 'background') await douyinHost.hideWindow();
				else { await douyinHost.showWindow(); douyinHost.windowShown = false; }
			}
		}
	};
}

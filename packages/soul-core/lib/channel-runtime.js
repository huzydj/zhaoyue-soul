import { VoiceService, voiceConfig } from './voice.js';
import { StickerBox, stickerConfig } from './stickers.js';
import { BiliEmotes } from './bili-emotes.js';
import { SlangLearner, slangConfig } from './slang.js';
import { ownerSources } from './background-ownership.js';
import { createQqRuntime } from './channels/qq-runtime.js';
import { BiliClient } from './channels/bilibili.js';
import { BiliChannel } from './channels/bili-inbox.js';
import { BiliBrowser } from './browse.js';
import { videoFrames } from './video-frames.js';
import { BiliSocial } from './social.js';
import { loadSharp, sharpReady } from './imageconv.js';

export function createChannels({
	ctx, db, clock, getConfig, log, embedder, embeddingCfg, worker, llmRouter, persona, testHooks,
	onQq, onQqChange, onConnected, onBili, onDouyin, notifyMaster, note, titleOf, workspacePath, share
}) {
	const personaBrief = () => String(persona.staticText ?? '').replace(/\s+/g, ' ').slice(0, 300);
	const voice = new VoiceService({ db, getConfig: () => voiceConfig(getConfig().voice, getConfig().embedding), fetchImpl: (...args) => (testHooks.voiceFetch ?? globalThis.fetch)(...args), allowWs: () => !testHooks.voiceFetch, log });
	const stickers = new StickerBox({ db, getConfig: () => stickerConfig(getConfig().stickers), log });
	const qq = createQqRuntime({ db, getConfig, log, onEvent: onQq, onConnected, notifyMaster, onChange: onQqChange });
	// ── B站：私信轮询渠道 + 自己刷视频 ──
	const biliCfg = () => getConfig().bili ?? {};
	const biliClient = new BiliClient({ log });
	const biliEmotes = new BiliEmotes({ getConfig, client: biliClient, log });
	const bili = new BiliChannel({
		client: biliClient, db, getConfig: biliCfg, log, notify: notifyMaster,
		onMessage: onBili
	});
	const browser = new BiliBrowser({
		db, clock, client: biliClient, getConfig: biliCfg, callLlm: llmRouter.bound('browse'), worker, log,
		share, note,
		analyze: v => ctx.get('fishVideoDeep')?.browse(v) ?? null,
		persona: () => ({ name: persona.name, brief: personaBrief() }),
		// 抽帧看画面（bili.browse.frames 开才用）：一条失败不影响她看完这条视频
		// 超时 60s：CDN 卡住时 ffmpeg 永久挂起会拖死整轮 watch()，到点 kill 退回纯文字
		frames: (v) => videoFrames(biliClient, { bvid: v.bvid, cid: v.cid, signal: AbortSignal.timeout(60_000) })
	});
	// 自己发动态 / 回评论区（默认都关）
	const biliSocial = new BiliSocial({
		db, clock, client: biliClient, getConfig: biliCfg, callLlm: llmRouter.bound('social'), worker, log,
		// 回评论时能带的 B站 小表情码（面板开着才有）—— 和 stickers 一样用 getter 惰性解
		emotes: () => biliEmotes,
		note,
		persona: () => ({ name: persona.name, brief: personaBrief() }),
		...(testHooks.biliSocial ?? {})
	});
	// ── 抖音：专用浏览器 + 私信轮询 + 自己刷视频 ──
	const douyinCfg = () => getConfig().douyin ?? {};
	let active = null;
	let disposed = false;
	let changes = Promise.resolve();
	let generation = 0;
	const getDouyin = () => douyinCfg().enabled === true ? active : null;

	// 串行切换，上一套浏览器退出后才复用端口。导入期间关掉或卸载时不再创建客户端。
	function syncDouyin(options = {}) {
		const enable = douyinCfg().enabled === true;
		if (!enable) generation++;
		const current = generation;
		const run = async () => {
			if (disposed) return;
			if (!enable) {
				const previous = active;
				active = null;
				await previous?.stop({ quit: true });
				return;
			}
			if (current !== generation) return;
			if (active) return active.configure(options);
			const { createDouyinRuntime } = await import('@zhaoyue-soul/addon-douyin').catch(error => {
				if (error.code === 'ERR_MODULE_NOT_FOUND' && error.message.includes("'@zhaoyue-soul/addon-douyin'")) {
					throw Object.assign(new Error('未安装抖音插件，请在项目根目录执行 npm ci 后重试', { cause: error }),
						{ code: 'DOUYIN_NOT_INSTALLED' });
				}
				throw error;
			});
			if (disposed || current !== generation || douyinCfg().enabled !== true) return;
			active = createDouyinRuntime({
				db, clock, getConfig: douyinCfg, log, notify: notifyMaster, onDouyin, llmRouter, worker,
				persona: () => ({ name: persona.name, brief: personaBrief() }), share, note,
				stickers, embedder, workspacePath, testHooks
			});
			try { active.start(); }
			catch (error) {
				const failed = active;
				active = null;
				await failed.stop({ quit: true });
				throw error;
			}
		};
		const result = changes.then(run);
		changes = result.catch(error => log('error', `[fish-soul] 切换抖音失败：${error.message}`));
		return result;
	}

	void loadSharp().then(s => {
		if (!s) log('warn', '[fish-soul] 未找到 sharp，无法转换 WebP 表情包');
	});
	const slang = new SlangLearner({
		db, callLlm: llmRouter.bound('slang'), getConfig: () => slangConfig(getConfig().slang), log,
		masterChannelId: () => ownerSources(getConfig()).qq,
		personaName: () => persona.name, titleOf
	});

	let emoteTimer = null, emoteAuth, emoteLimit = 0;
	function syncBiliEmotes() {
		const panel = biliEmotes.cfg(getConfig());
		const limit = !disposed && biliCfg().enabled === true && biliClient.loggedIn && panel.enabled ? panel.limit : 0;
		const auth = limit ? biliClient.auth : undefined;
		if (limit === emoteLimit && auth === emoteAuth) return;
		emoteLimit = limit;
		emoteAuth = auth;
		clearInterval(emoteTimer);
		biliEmotes.clear();
		biliSocial.emojiHint = '';
		if (!limit) return;
		const warm = () => {
			if (!disposed && emoteAuth === auth && emoteLimit === limit) void biliEmotes.list().catch(() => {});
		};
		warm();
		emoteTimer = setInterval(warm, 3600_000);
		emoteTimer.unref?.();
	}

	// Activate clients last. No incoming message can arrive before tool
	// guards, per-agent sections and delivery receipts are ready.
	function start(resources) {
		resources.defer(qq.stop);
		resources.defer(() => slang.stop());
		resources.defer(() => bili.stop());
		resources.defer(() => biliSocial.stop());
		resources.defer(() => {
			disposed = true;
			active?.stop();
			active = null;
		});
		slang.start();
		// 启动后后台预打表情包标签向量（不阻塞启动；离线/关嵌入时直接跳过）
		const stickerEmbedTimer = setTimeout(() => {
			const emb = embeddingCfg();
			if (!emb?.enabled) return;
			void stickers.embedStickers(workspacePath(), embedder, { model: String(emb.model ?? '') })
				.then((n) => { if (n > 0) log('info', `[fish-soul] 表情包向量预热完成：${n} 张`); })
				.catch(() => {});
		}, 2000);
		stickerEmbedTimer.unref?.();
		resources.defer(() => clearTimeout(stickerEmbedTimer));
		qq.sync();
		biliClient.onAuthorizationChange = syncBiliEmotes;
		if (biliCfg().enabled === true) bili.start();
		syncBiliEmotes();
		resources.defer(() => {
			biliClient.onAuthorizationChange = null;
			clearInterval(emoteTimer);
			biliEmotes.clear();
		});
		biliSocial.start();
		if (douyinCfg().enabled === true) {
			// 可选渠道启动失败仍保留面板，允许再次保存重试。
			void syncDouyin();
			return changes;
		}
	}

	return {
		get channel() { return qq.channel; }, syncQq: qq.sync,
		bili, biliClient, biliCfg, browser, biliSocial, biliEmotes, syncBiliEmotes,
		douyinCfg, getDouyin, syncDouyin,
		get douyin() { return getDouyin()?.douyin ?? null; },
		get douyinHost() { return getDouyin()?.douyinHost ?? null; },
		get douyinBrowser() { return getDouyin()?.douyinBrowser ?? null; },
		get douyinSocial() { return getDouyin()?.douyinSocial ?? null; },
		canConvertWebp: sharpReady, voice, stickers, slang, start
	};
}

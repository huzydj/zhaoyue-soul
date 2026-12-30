// DSH plugin entry. Construct first, install policies and hooks, then accept traffic.
import { ownerChannel } from './together.js';
import { installSiwcRouting } from './siwc-routing.js';
import { installOwnerAcp } from './owner-acp.js';
import * as siwcGate from './siwc-gate.js';
import { loadHostDeps } from './hostdeps.mjs';
import { openDatabase } from './db.js';
import { fishSoulDir } from './storage/instance.js';
import { readVecMeta } from './storage/vector-meta.js';
import { getKv, setKv } from './storage/kv.js';
import { applyPendingRestore } from './backup.js';
import { LlmRouter } from './llm.js';
import { debugRecall } from './behavior.js';
import { fishSoulConfigSchema } from './config-schema.js';
import { ChatGateway } from './gateway.js';
import { VirtualClock } from './clock.js';
import { EmbeddingClient, VectorWorker } from './retrieval.js';
import { registerRoutes, mountApiGate } from './routes.js';
import { pluginVersion } from './update-check.js';
import { loadPersona } from './persona.js';
import { WorldBooks } from './worldinfo.js';
import { registerCoreTools } from './tools-core.js';
import { createPromptRouting } from './prompt-routing.js';
import { createPromptContext } from './prompt-context.js';
import { createCoreSettings } from './core-settings.js';
import { attachQqInput } from './channels/qq-admission.js';
import { createChannels } from './channel-runtime.js';
import { createMemoryServices } from './memory-runtime.js';
import { createSearch } from './search-runtime.js';
import { createTurnContext } from './turn-context.js';
import { createToolPolicy } from './tool-policy.js';
import { createTurnRecall } from './turn-recall.js';
import { createQuirkIndex } from './quirk-index.js';
import { createAgentSections, registerAgentHooks } from './agent-sections.js';
import { createGatewaySoul } from './gateway-soul.js';
import { hostHooks } from './hook-scope.js';
import { installTurnEvents } from './turn-events.js';
import { setLocalVideoLimits, setVideoSummarizerUrl } from '@zhaoyue-soul/shared/video';
import { localVideoPolicy } from '@zhaoyue-soul/shared/video-policy';

// schemastery / dsh-tools 从宿主树解析（hostdeps 模式，fish-memory 同款）：
// 裸 import 在桌面 profile（autoInstallPeers:false）下会让整条插件不激活。
const hostDeps = await loadHostDeps();
const z = hostDeps.z;
const defineTool = hostDeps.defineTool;

export const name = 'dsh-fish-soul';

/** 只给测试用：换掉抖音专用浏览器的启动 / 页面驱动（抖音网页在测试里打不开）。正式运行时是空的。 */
export const testHooks = { douyin: null, memory: null };
// agents / workspaceRegistry：给每个 QQ 聊天建会话；sessionTitle / attachments / agentPresets /
// agentDefaultModel 是可选的，运行时用 ctx.get 取，缺了就降级（不写进 inject，免得整个插件不激活）。
export const inject = ['webServer', 'tools', 'systemPrompt', 'llm', 'agents', 'workspaceRegistry'];

// schemastery 彻底拿不到时省略 Config（插件照常加载，fish-memory 同款降级）
export const Config = z === null ? undefined : fishSoulConfigSchema(z);

export { readConfigFile, saveConfigFile } from './core-settings.js';

const phases = {
	base: '实例设置与角色卡',
	storage: '数据库、虚拟钟、检索与模型',
	services: '渠道、网关与记忆',
	turns: '会话上下文与工具权限',
	host: '宿主事件与工具',
	start: '启用网关和后台任务',
	routes: '设置页与渠道'
};

export async function apply(ctx, config) {
	const log = (level, msg) => ctx.logger?.[level]?.(msg);
	const gate = mountApiGate(ctx, log);
	gate.setTotal(Object.keys(phases).length);
	const resources = new DisposableStack();
	const dispose = () => {
		try { resources.dispose(); }
		catch (error) { log('warn', '[fish-soul] 释放实例资源失败：' + (error?.message ?? error)); }
	};
	ctx.effect(() => dispose, 'fish-soul: instance');
	try {
		await startup(ctx, config, { log, gate, resources });
	} catch (error) {
		// The API gate stays available for diagnostics. No polling, session
		// restore or queued send should survive an incomplete installation.
		gate.fail(error);
		const { index, total, step } = gate.state;
		log('error', `[fish-soul] 启动失败：第 ${index}/${total} 步「${step}」：${error?.stack ?? error}`);
		dispose();
	}
}

function scheduleSync(gateway, resources, log) {
	const sync = () => {
		if (gateway.stopped) return;
		void gateway.syncOwnerSchedules().catch(err => log('warn', `[fish-soul] 同步主人定时任务失败：${err.message}`));
	};
	queueMicrotask(sync);
	const timer = setTimeout(sync, 1500);
	timer.unref?.();
	resources.defer(() => clearTimeout(timer));
}

async function startup(ctx, config, { log, gate, resources }) {
	const step = (name) => {
		gate.step(name);
		log('debug', `[fish-soul] 启动第 ${gate.state.index}/${gate.state.total} 步：${name}`);
	};

	step(phases.base);
	const persona = loadPersona(fishSoulDir());
	log('info', `[fish-soul] 人格来源 ${persona.source}：${persona.name}，世界书关键词条目 ${persona.lore.length}`);
	const { getConfig, saveConfig, ownerPreferences, embeddingCfg, retrievalCfg, hostPanel } = createCoreSettings(config, log);
	const initWeb = getConfig().tools?.web;
	if (typeof initWeb?.videoSummarizerURL === 'string' && initWeb.videoSummarizerURL.trim()) {
		setVideoSummarizerUrl(initWeb.videoSummarizerURL);
	}
	setLocalVideoLimits(localVideoPolicy({}, process.env, initWeb));
	step(phases.storage);
	// 设置页选了「恢复到这份」：打开库之前换上去（当前的库先另存）
	let restored = null;
	try { restored = applyPendingRestore({ log }); } catch (error) { log('error', `[fish-soul] 恢复备份失败，继续用原来的库：${String(error instanceof Error ? error.message : error)}`); }
	const db = openDatabase();
	resources.defer(() => db.close());
	if (restored !== null) setKv(db, 'backup.restored', restored);
	const clock = new VirtualClock(undefined, Number(getKv(db, 'clock.virtualMs', 0)) || 0);

	const worldBooks = new WorldBooks({ db, log });
	function reloadPersona() {
		Object.assign(persona, loadPersona(fishSoulDir()));
		log('info', `[fish-soul] 人格已重新加载（${persona.source}）：${persona.name}，世界书关键词条目 ${persona.lore.length}`);
	}
	const embedder = new EmbeddingClient(embeddingCfg);
	embedder.probeWith = async (probeCfg) => new EmbeddingClient(() => probeCfg).probe();
	const worker = new VectorWorker({ db, embedder, clock, getEmbeddingConfig: embeddingCfg });
	resources.defer(() => worker.stop());
	const llmRouter = new LlmRouter({ ctx, db, getConfig, log });
	resources.defer(() => llmRouter.close());

	if (resources.disposed) return;
	step(phases.services);
	// Network clients are idle until start(). Only callbacks cross back
	// from channels into the gateway and the life engine.
	const channels = createChannels({
		ctx, db, clock, getConfig, log, embedder, embeddingCfg, worker, llmRouter, persona, testHooks,
		onQq: event => gateway.onEvent(event),
		onQqChange(channel, groupAdmin) {
			if (gateway.channel) {
				gateway.inbound.detachQq();
				gateway.groupInbox?.clear();
			}
			gateway.channel = channel;
			gateway.groupAdmin = groupAdmin;
			if (channel) attachQqInput(gateway.inbound);
		},
		notifyMaster: (...args) => gateway.ownerNotices.report(...args),
		onConnected: () => gateway.onQqConnected(),
		onBili: m => gateway.onBiliMessage(m),
		onDouyin: m => gateway.onDouyinMessage(m),
		note: (kind, detail) => gateway.note(kind, detail),
		titleOf: id => gateway.titleOf(id),
		workspacePath: () => gateway.workspacePath(),
		share: item => memory.life.queueShare(item)
	});
	const quirks = createQuirkIndex({ db, embeddingCfg, retrievalCfg, embedder, log });
	// Bind the optional client through its live accessor. Do not invoke the
	// channel getters while assembling an instance with that channel disabled.
	const { bili, browser, getDouyin, voice, stickers, slang } = channels;
	const gateway = new ChatGateway({
		ctx, db, clock, getConfig, log, embedder, embeddingCfg, quirks,
		bili, browser, getDouyin, voice, stickers, slang
	});
	resources.defer(() => gateway.stop());
	gateway.sessionRuntime.bindings.attachModelMigration(getConfig, saveConfig);
	const memory = createMemoryServices({
		db, clock, getConfig, log, worker, llmRouter, persona, channels, gateway, testHooks, resources
	});
	const { life, routineTurns, journal, diary, storage, chatArchive, mediaIngestor } = memory;
	const search = createSearch({ ctx, db, getConfig, gateway, testHooks });
	const { webConfig, runWebSearch } = search;

	step(phases.turns);
	const turns = createTurnContext({ gateway, db, clock, getConfig, journal, life, persona });
	resources.defer(turns.close);
	const access = createToolPolicy({ gateway, getConfig, turns, search });
	const { channelTools } = access;
	const waitForRecall = createTurnRecall({ db, clock, embedder, getConfig, retrievalCfg, embeddingCfg, gateway, turns });
	const prompt = createPromptContext({
		db, clock, routing: createPromptRouting(gateway), life, worldBooks, search, channels, turns,
		extensions: gateway.extensions, replies: gateway.replies, quirks, roomReminderLedger: gateway.roomReminderLedger,
		toolChannelFor: channelTools.view, getConfig, persona, journal, storage, diary, routineTurns, retrievalCfg
	});
	const { agentSections, noteInteraction } = createAgentSections({
		gateway, db, clock, getConfig, life, log, turns, persona, prompt, waitForRecall
	});
	const soul = createGatewaySoul({
		db, clock, worker, getConfig, gateway, persona, turns, memory, channels, search, prompt, resources,
		watchVideo: request => llmRouter.watchVideo(request)
	});

	step(phases.host);
	const hooks = hostHooks(ctx, resources);
	access.install(hooks);
	const onUnbind = installTurnEvents(hooks, { gateway, turns, routineTurns, channelTools, log });
	const { audienceFor, recallFor, sessionFor } = turns;
	installSiwcRouting(hooks, { gateway, audienceFor, recallFor, sessionFor }, siwcGate);
	installOwnerAcp(hooks, { gateway, channelTools });
	registerAgentHooks(hooks, { noteInteraction, log });
	registerCoreTools({
		ctx: hooks, defineTool, log, getConfig, embeddingCfg, db, clock, embedder, worker, gateway, life,
		webConfig, runWebSearch, turns, access, chatArchive, retrievalCfg, memoryLabel: prompt.memoryLabel, mediaIngestor
	});

	step(phases.start);
	gateway.start({ soul, agentSections, access, onUnbind });
	worker.start();
	memory.start();
	scheduleSync(gateway, resources, log);

	step(phases.routes);
	gateway.ownerNotices.reconcile();
	await channels.start(resources);
	if (resources.disposed) return;
	registerRoutes(ctx, {
		gate, hostPanel, db, clock, embedder, worker, getConfig, saveConfig, ownerPreferences, log,
		gateway, channels, memory, search, worldBooks, llmRouter, persona, reloadPersona,
		debugRecall: (o) => debugRecall({ db, clock, embedder, embeddingCfg: embeddingCfg(), config: retrievalCfg(), ...o, selfChannel: ownerChannel(getConfig()) })
	});
	ctx.provide('fishSoulGateway', gateway);
	// Plugins may initialize in either order. A later provider also announces
	// itself directly. Allow startup to settle before declaring it missing.
	const restoreSubscription = () => siwcGate.restoreSiwcStatus(gateway.siwcHealth.status().lastSuccessAt);
	const subscription = restoreSubscription();
	if (subscription.available) gateway.siwcHealth.start(subscription);
	else {
		const check = setTimeout(() => gateway.siwcHealth.start(restoreSubscription()), 15_000);
		check.unref();
		resources.defer(() => clearTimeout(check));
	}
	log('info', `[fish-soul] 插件启动 v${pluginVersion()}：soul.db 就绪，VirtualClock ×` + clock.scale +
		`，Worker 运行中，世代 gen #${readVecMeta(db)?.generation_id ?? 1}`);
}

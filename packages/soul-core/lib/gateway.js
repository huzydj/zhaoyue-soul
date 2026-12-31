// ChatGateway owns one instance and its public operations. Algorithms and
// state specific to each channel live with the handlers that use them.
import { sleepAbortable } from './time-util.js';
import { MessageHistory } from './message-history.js';
import { createAgentSetup } from './agent-setup.js';
import { ReplyTurns } from './reply-turns.js';
import { DeliveryState, deliveryFor } from './delivery-state.js';
import { InboundState } from './inbound-state.js';
import { captureDrawTurn, deliverDrawReply } from './draw-reply.js';
import { videoBinding, biliSummaryBinding, issueVideoReply, enqueueVideoReply } from './video-reply.js';
import { listChatSessions } from './storage/sessions.js';
import { attachQqInput } from './channels/qq-admission.js';
import { RoomReminderLedger } from './turn-authority.js';
import { typingDelayMs, interjectScore, interjectConfig, platformOf, splitChannelId, sessionChannelOf } from './gateway-util.js';
import * as schedules from './scheduled-delivery.js';
import { createGatewayOutbox } from './gateway-outbox.js';
import { boundSession } from './session-binding.js';
import { migrateOwnerAnchor } from './owner-bindings.js';
import { syncPrivateBindings } from './private-bindings.js';
import { createExtensionRegistry } from './extensions.js';
import { createOwnerNotices } from './owner-notices.js';
import { createSiwcHealth } from './siwc-health.js';

import * as settings from './channel-settings.js';
import * as sessions from './gateway-session.js';
import * as inbound from './gateway-inbound.js';
import * as media from './gateway-media.js';
import * as direct from './gateway-dm.js';
import * as models from './session-models.js';
import * as behavior from './gateway-behavior.js';
import * as proactive from './gateway-proactive.js';
import * as outbound from './gateway-outbound.js';

export { activeOwnerBinding } from './session-binding.js';
export { dedicatedWorkspacePath } from './session-workspace.js';
export { normalizeStickerLine } from './stickers.js';
export { typingDelayMs, interjectScore, interjectConfig, platformOf, splitChannelId, sessionChannelOf };
export {
	OWNER_WEB_CHANNEL_ID, SOURCE_QQ, SOURCE_PROACTIVE, SOURCE_BILI, SOURCE_DOUYIN, SOURCE_DESKTOP_PET,
	SOURCE_ROOM_VOICE, SOURCE_CODEX_RESULT, VALID_PERMISSION_PRESETS
} from './gateway-constants.js';
export {
	QQ_SESSION_TOOLS, RELAY_TOOL, CHAT_SEARCH_TOOL, BROWSE_HISTORY_TOOL, CHAT_TOOLS, WEB_TOOLS, OWN_WEB_TOOL,
	LONGTERM_SETTING_TOOL, WORK_MEMORY_TOOL, CODEX_TASK_TOOL, ZHAOYUE_DRAW_TOOL, MASTER_COMPANION_GLOBAL_ALLOW,
	SCHEDULE_TOOLS
} from './tool-catalog.js';
export {
	DESKTOP_TERMINAL_TOOLS, isDesktopTerminalTool, requiresScreenGrant, DEFAULT_DESKTOP_TERMINAL_HOSTS,
	desktopTerminalHosts
} from './device-policy.js';
export { roomToolAllowed } from './owner-host-tools.js';

// Cordis subscriptions may dispose synchronously or return a promise.
// A failed host teardown must not leave the other listeners or timers live.
async function release(off, log) {
	try { await off?.(); }
	catch (error) { log?.('warn', '[fish-soul] 释放网关资源失败：' + (error?.message ?? error)); }
}

export class ChatGateway {
	#access;
	started = false;
	stopped = false;
	extensions = createExtensionRegistry();
	inbound = new InboundState();
	replies = new ReplyTurns();
	delivery = new DeliveryState();
	history = new MessageHistory(detail => this.note('filtered', detail));
	decisions = [];
	random = Math.random;

	heldReceipt(id) {
		return this.inbound.heldReceipts?.read(id, this.masterQq(), sid => boundSession(this, sid))
			?? { pending: false, parts: [] };
	}

	/**
	 * @param {object} deps
	 * @param {object} deps.ctx 插件 Cordis 上下文
	 * @param {import('node:sqlite').DatabaseSync} deps.db
	 * @param {import('./clock.js').VirtualClock} deps.clock
	 * @param {() => object} deps.getConfig
	 * @param {(level: string, msg: string) => void} deps.log
	 * @param {import('./channels/snowluma.js').SnowLumaChannel|null} [deps.channel]
	 * @param {import('./channels/bili-inbox.js').BiliChannel|null} [deps.bili]
	 * @param {import('./browse.js').BiliBrowser|null} [deps.browser]
	 * @param {object|null} [deps.douyin]
	 * @param {object|null} [deps.douyinBrowser]
	 * @param {Function} [deps.getDouyin] 读取当前启用的抖音客户端
	 * @param {object} [deps.quirks] 当前实例的词包索引
	 * @param {object} [deps.soul] 人格与记忆回调，可在 start 时接入
	 * @param {(agentCtx: object) => void} [deps.agentSections] 为单个 agent 挂载角色卡和本轮上下文
	 */
	constructor({
		ctx, db, clock, getConfig, log, channel, bili = null, browser = null,
		douyin = null, douyinBrowser = null, getDouyin = null, soul, agentSections = null,
		voice = null, stickers = null, slang = null, groupAdmin = null, embedder = null, embeddingCfg = null, quirks = null
	}) {
		Object.assign(this, {
			ctx, db, clock, getConfig, log: log ?? (() => {}), channel, bili, browser,
			soul, agentSections, voice, stickers, slang, groupAdmin, embedder, embeddingCfg, quirks
		});
		if (channel) attachQqInput(this.inbound);
		if (getDouyin) {
			// 启停会替换实例。每次读取都返回当前客户端，保留投递时的对象身份复核。
			Object.defineProperties(this, {
				douyin: { get: () => getDouyin()?.douyin ?? null },
				douyinBrowser: { get: () => getDouyin()?.douyinBrowser ?? null }
			});
		} else {
			this.douyin = douyin;
			this.douyinBrowser = douyinBrowser;
		}
		this.roomReminderLedger = new RoomReminderLedger(db, () => this.soul?.personaName?.());
		migrateOwnerAnchor(this.db, this.getConfig);
		const runtime = sessions.sessionRuntimeFor(this);
		runtime.restore(this.allSessions());
		this.bound = runtime.bound; // Compatibility for older host integrations.
		syncPrivateBindings(this);
		this.outbox = createGatewayOutbox(this);
		this.inbound.onRevoke((channelId, messageId) => this.outbox.cancelDraw(channelId, messageId));
		this.agentSetup = createAgentSetup({
			ctx, getConfig, log: this.log,
			webConfig: () => this.soul?.webConfig?.(),
			isMasterChannel: id => this.isMasterChannel(id),
			isSlimOwner: id => this.isSlimOwner(id),
			sessionOpenFor: id => this.sessionOpenFor(id),
			extensions: this.extensions,
			toolCatalog: (agent, definitions) => this.#access.channelTools.forAgent(agent, definitions),
			reminderAllowed: (id, name) => this.reminderAllowed(id, name),
			attachSections: agentCtx => this.agentSections?.(agentCtx)
		});
	}

	// Construct all per-turn policies before admitting a session or resuming
	// queued deliveries. No network activity or host subscriptions in new().
	start({ soul = this.soul, agentSections = this.agentSections, access, onUnbind } = {}) {
		if (this.started || this.stopped) throw new Error('Gateway cannot be started twice');
		this.started = true;
		this.soul = soul;
		this.agentSections = agentSections;
		this.#access = access;
		this.onUnbind = onUnbind;
		const { ctx } = this;
		try {
			// The detector registers its policy on this instance's existing ledger.
			// Both must be ready before a restored session can choose a fallback.
			this.ownerNotices = createOwnerNotices(this);
			this.siwcHealth = createSiwcHealth(this);
			this.offAgentCreated = ctx.on?.('agent/created', ({ agent }) => this.restoreBoundAgent(agent));
			this.offTurnStopping = ctx.on?.('agent/turn-stopping', event => this.waitForOwnerBatch(event));
			if (typeof ctx.inject === 'function') {
				this.controllerSubscription = ctx.inject(['sessionController'], () => {
					if (!this.stopped) void this.syncLiveChatModels();
				});
			}
			this.outbox.start();
		} catch (error) {
			this.stop();
			throw error;
		}
	}

	discardReply(id) {
		const st = this.replies.discard(id);
		this.inbound?.forget(id);
		st?.qqTiming?.close(false);
		deliveryFor(this).cancelSession(id);
	}

	unbindSession(id) { sessions.sessionRuntimeFor(this).forget(id); }

	releaseSession(id, row) {
		this.inbound?.heldReceipts?.forgetSession(id);
		this.sessionModels?.forget(id);
		if (!row) return;
		this.discardReply(id);
		deliveryFor(this).cancelSends(row.channel_id, id);
		this.onUnbind?.(id);
	}

	stop() {
		if (this.stopped) return;
		this.stopped = true;
		// Teardown starts synchronously, including when start() only got partway.
		for (const off of [
			this.offAgentCreated, this.offTurnStopping, () => this.controllerSubscription?.dispose?.(),
			() => this.siwcHealth?.close(), () => this.ownerNotices?.close(), () => this.quirks?.close(),
			() => this.sessionRuntime?.close(), () => this.sessionModels?.clear(), () => this.groupInbox?.clear(),
			() => this.inbound?.close(),
			() => this.outbox?.stop(), () => deliveryFor(this).stop(), () => this.replies.clear(),
			() => this.agentSetup?.close(), () => this.extensions?.close()
		]) void release(off, this.log);
	}

	allSessions() {
		return ['qq', 'bili', 'douyin', 'hub'].flatMap(channel => listChatSessions(this.db, channel));
	}

	qqConfig() { return settings.qqConfig(this.getConfig()); }
	biliConfig() { return settings.biliConfig(this.getConfig()); }
	douyinConfig() { return settings.douyinConfig(this.getConfig()); }
	biliLinks() { return settings.biliLinks(this.getConfig()); }
	masterQq() { return settings.masterQq(this.getConfig()); }
	desktopPetEnabled() { return settings.desktopPetEnabled(this.getConfig()); }
	groupAllowed(groupId, cfg = this.qqConfig()) { return settings.groupAllowed(groupId, cfg); }

	onQqConnected() {
		if (this.stopped || !this.qqConfig().enabled) return;
		void this.ownerNotices?.flush(true);
		void this.outbox.flush({ force: true });
		return this.backfill();
	}

	/** 叫她的名字：设置页填的称呼；没填就用人格卡的名字（单字容易误触，跳过）。 */
	callNames(cfg = this.qqConfig()) {
		if (cfg.callNames?.length > 0) return cfg.callNames;
		const name = String(this.soul?.personaName?.() ?? '').trim();
		return [...name].length >= 2 ? [name] : [];
	}

	// Public plugin surface. The gateway owns its policy for its entire lifetime.
	isMasterPrivateToolSession(id) { return this.#access.isMasterPrivateToolSession(id); }
	ownerToolChannel(arg) { return this.#access.channelTools.view(arg); }
	isOwnerTurnAuthorized(exec) { return this.#access.canEditLongtermSetting(exec); }
	isOwnerToolAuthorized(exec, name) { return this.#access.isOwnerToolAuthorized(exec, name); }
	isDrawTurnAuthorized(exec, action) { return this.#access.canUseZhaoyueDraw(exec, action); }
	morningTaskId() { return schedules.morningTaskId(this); }
	morningReceipt(id, message, signal) { return schedules.morningReceipt(this, id, message, signal); }
	verifiedMorning(id, proof, bindingId) { return schedules.verifiedMorning(this, id, proof, bindingId); }
	queueScheduledQqReminder(id, message) { return schedules.queueScheduledQqReminder(this, id, message); }
	buildScheduledQqReminder(text, workspace) { return schedules.buildScheduledQqReminder(this, text, workspace); }
	recentQqReminder(channel) { return schedules.recentQqReminder(this, channel); }
	drawReferenceScope(exec, message, turn) { return this.#access.drawReferenceScope(exec, message, turn); }
	currentTurnRoute(exec) { return this.#access.currentTurnRoute(exec); }
	captureDrawTurn(exec) { return captureDrawTurn(this, exec); }
	deliverDrawReply(...args) { return deliverDrawReply(this, ...args); }
	hasActiveReply(id) { return this.replies.has(id); }
	enqueueVideoReply(agent, message, options) { return enqueueVideoReply(this, agent, message, options); }
	videoBinding(id, channel) { return videoBinding(this, id, channel); }
	biliSummaryBinding(id, channel) { return biliSummaryBinding(this, id, channel); }
	issueVideoReply(binding, message) { return issueVideoReply(this, binding, message); }

	// ── Clean extension registration API (replaces cross-plugin monkey-patching) ──
	registerOwnerTool(spec) {
		return this.extensions.registerOwnerTool(spec);
	}

	registerToolProgress(spec) {
		return this.extensions.registerToolProgress(spec);
	}

	registerChannelBridge(name, adapter) {
		return this.extensions.registerChannelBridge(name, adapter);
	}

	registerSensorProvider(spec) {
		return this.extensions.registerSensorProvider(spec);
	}

	registerNoticeHook(name, fn) {
		return this.extensions.registerNoticeHook(name, fn);
	}

	roomVoiceVerified(...args) {
		return this.extensions.bridge('room')?.verifyRequest?.(...args) === true;
	}

	desktopPetVerified(...args) {
		return this.extensions.bridge('desktop-pet')?.verifyRequest?.(...args) === true;
	}

	roomVoiceReceivedAt(id) {
		return this.extensions.bridge('room')?.receivedAt?.(id);
	}

	hasRoomVoiceReceipt(id) {
		return this.extensions.bridge('room')?.hasReceipt?.(id) === true;
	}

	desktopPetStatus() {
		return this.extensions.bridge('desktop-pet')?.status?.() ?? null;
	}

	// 会话、权限和工作区
	isPaused(channelId, options) { return sessions.isPaused(this, channelId, options); }
	setPaused(channelId, minutes) { return sessions.setPaused(this, channelId, minutes); }
	pausedMap() { return sessions.pausedMap(this); }
	titleOf(channelId, fallback) { return sessions.titleOf(this, channelId, fallback); }
	note(kind, detail) { return sessions.note(this, kind, detail); }
	applyOwnerPermissionNow(preset) { return sessions.applyOwnerPermissionNow(this, preset); }
	desktopPetBinding(options) { return sessions.desktopPetBinding(this, options); }
	ownerAnchorSession(options) { return sessions.ownerAnchorSession(this, options); }
	ownerSessionIds(channel) { return sessions.ownerSessionIds(this, channel); }
	ownerBindingTarget() { return sessions.ownerBindingTarget(this); }
	ownerAnchorChannelId() { return sessions.ownerAnchorChannelId(this); }
	isOwnerAnchor(channelId) { return sessions.isOwnerAnchor(this, channelId); }
	isMasterChannel(channelId) { return sessions.isMasterChannel(this, channelId); }
	bindOwnerSession(id, options) { return sessions.bindOwnerSession(this, id, options); }
	syncOwnerSchedules(id, options) { return sessions.syncOwnerSchedules(this, id, options); }
	ownerBindingSummary() { return sessions.ownerBindingSummary(this); }
	sessionOwnerChat(chat) { return sessions.sessionOwnerChat(this, chat); }
	ownerChannelOf(agent) { return sessions.ownerChannelOf(this, agent); }
	replyTarget() { return sessions.replyTarget(this); }
	replyChannelFor(agent, channelId) { return sessions.replyChannelFor(this, agent, channelId); }
	isOurSession(sessionId) { return sessions.isOurSession(this, sessionId); }
	chatForSession(sessionId) { return sessions.chatForSession(this, sessionId); }
	workspacePath() { return sessions.workspacePath(this); }
	listWorkspaces() { return sessions.listWorkspaces(this); }
	ensureWorkspace(path) { return sessions.ensureWorkspace(this, path); }
	stickerManifest(workspacePath) { return sessions.stickerManifest(this, workspacePath); }
	resolveMissingStickers(text, row) { return sessions.resolveMissingStickers(this, text, row); }
	agentsService() { return sessions.agentsService(this); }
	modelSelection() { return models.modelSelection(this); }
	sessionOpenFor(channelId) { return sessions.sessionOpenFor(this, channelId); }
	claimReminderAuthority(sessionId, turn, message) { return sessions.claimReminderAuthority(this, sessionId, turn, message); }
	reminderAuthority(sessionId) { return sessions.reminderAuthority(this, sessionId); }
	reminderAllowed(sessionId, name) { return sessions.reminderAllowed(this, sessionId, name); }
	scheduleToolDenial(exec) { return sessions.scheduleToolDenial(this, exec); }
	executeReminder(exec, next) { return sessions.executeReminder(this, exec, next); }
	roomReminderReply(session, request, text, answer) { return sessions.roomReminderReply(this, session, request, text, answer); }
	isSlimOwner(channelId) { return sessions.isSlimOwner(this, channelId); }
	restoreBoundAgent(agent) { return sessions.restoreBoundAgent(this, agent); }
	ensureSession(chat) { return sessions.ensureSession(this, chat); }
	migrateAll() { return sessions.migrateAll(this); }

	// 收件和批次
	onEvent(event, options) { return inbound.onEvent(this, event, options); }
	hearVoice(m) { return inbound.hearVoice(this, m); }
	readAttachments(m) { return inbound.readAttachments(this, m); }
	fetchQqFile(m, options) { return inbound.fetchQqFile(this, m, options); }
	fetchQqImageFallback(m, img, options) { return inbound.fetchQqImageFallback(this, m, img, options); }
	cancelActiveSends(channelId) { return inbound.cancelActiveSends(this, channelId); }
	sleepAbortable(ms, signal) { return sleepAbortable(ms, signal); }
	enqueue(m, person, cfg, options) { return inbound.enqueue(this, m, person, cfg, options); }
	waitForOwnerBatch(event) { return inbound.waitForOwnerBatch(this, event); }
	quoteOf(replyId, chat) { return this.history.quoteOf(this.channel, replyId, chat); }
	dispatch(channelId, items, timing, batch) { return inbound.dispatch(this, channelId, items, timing, batch); }
	backfill() { return inbound.backfill(this); }

	// 媒体与私信
	fetchQqVideo(req, video, maxBytes) { return media.fetchQqVideo(this, req, video, maxBytes); }
	sendMorningImage(exec, image) { return media.sendMorningImage(this, exec, image); }
	onBiliMessage(m) { return direct.onBiliMessage(this, m); }
	onDouyinMessage(m) { return direct.onDouyinMessage(this, m); }
	masterDouyinConvId() { return direct.masterDouyinConvId(this); }
	videoNotes(items, admission, current) { return media.videoNotes(this, items, admission, current); }
	admitImages(text, items, sessionId, options) { return media.admitImages(this, text, items, sessionId, options); }
	dmImages(row, refs, st) { return media.dmImages(this, row, refs, st); }
	voiceRelayTarget(channelId) { return media.voiceRelayTarget(this, channelId); }
	relayDmVoice(row, input, options) { return media.relayDmVoice(this, row, input, options); }
	sendBili(row, text, images, options) { return direct.sendBili(this, row, text, images, options); }
	sendDouyin(row, text, images, convId, peerName, signal, canSend) { return direct.sendDouyin(this, row, text, images, convId, peerName, signal, canSend); }
	relayTo(platform, text, authorized) { return direct.relayTo(this, platform, text, authorized); }

	// 聊天模型、互动与回复风格
	behavior() { return behavior.behavior(this); }
	moodOf(person) { return behavior.moodOf(this, person); }
	chatModelFor(channelId, options) { return models.chatModelFor(this, channelId, options); }
	validGuestModelFor(channelId) { return models.validGuestModelFor(this, channelId); }
	validateChatModelCandidate(sel) { return models.validateChatModelCandidate(this, sel); }
	applyChatModelFor(agent, channelId, opts) { return models.applyChatModelFor(this, agent, channelId, opts); }
	syncLiveChatModels(options) { return models.syncLiveChatModels(this, options); }
	judgeTurn(channelId, speakers) { return behavior.judgeTurn(this, channelId, speakers); }
	cleanOut(text, row, onReduced) { return behavior.cleanOut(this, text, row, onReduced); }
	moodPick(profile, 图, row) { return behavior.moodPick(this, profile, 图, row); }
	firstDelay(profile) { return behavior.firstDelay(this, profile); }

	// 主动联系与任务结果
	verifiedCasualProactive(sessionId, casualId) { return proactive.verifiedCasualProactive(this, sessionId, casualId); }
	triggerProactive(channelId, reason, meta) { return proactive.triggerProactive(this, channelId, reason, meta); }
	deliverCodexResult(job, text) { return proactive.deliverCodexResult(this, job, text); }

	// 回合事件与投递
	sendProgressMessage(sessionId, st, text) { return outbound.sendProgressMessage(this, sessionId, st, text); }
	matchSubagentCallback(sessionId, msg) { return this.replies.matchSubagent(sessionId, msg, boundSession(this, sessionId)); }
	onSessionEvent(session, event) { return outbound.onSessionEvent(this, session, event); }
	sendReply(sessionId, st) { return outbound.sendReply(this, sessionId, st); }
	canDeliverBoundReply(binding, channelId) { return outbound.canDeliverBoundReply(this, binding, channelId); }
	sendTurnReply(sessionId, st, row, signal) { return outbound.sendTurnReply(this, sessionId, st, row, signal); }
}

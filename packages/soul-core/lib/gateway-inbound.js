// OneBot admission. Keep channel policy here and hand accepted messages to
// the shared batcher. File expansion, group state and DSH delivery have their
// own boundaries and can be exercised without constructing a ChatGateway.
import { listChatSessions } from './storage/sessions.js';
import { acceptQqMessage, cursorOf, replayableHistory, mergeQqHistory } from './channels/qq-history.js';
import { deliveryFor } from './delivery-state.js';
import { currentChatPerson } from './session-identity.js';
import { noteOwnerArrival } from './qq-batch.js';
import { noteOwnerTyping } from './qq-input-status.js';
import { normalizeMessageEvent, sanitizeName } from './channels/onebot.js';
import { noteTopicPreference } from './owner-social.js';
import { handleCasualMuteCommand } from './casual-proactive.js';
import { parseCommand } from './command-aliases.js';
import { pokeBack, reactTo } from './qq-interactions.js';
import { groupInboxFor } from './qq-group-inbox.js';
import { expandQqMessage } from './qq-inbound-files.js';
import { recallInbound } from './inbound-batches.js';
import { qqChatInScope } from './channel-settings.js';
import { inboundRoute, ordinaryChatAllowed } from './chat-route.js';

export { fetchQqFile, fetchQqImageFallback, hearVoice, readAttachments } from './qq-inbound-files.js';
export { enqueue, waitForOwnerBatch, cancelActiveSends } from './inbound-batches.js';
export { dispatch } from './gateway-dispatch.js';

function friendOrOwner(channel, message, owner) {
	return message.subType === 'friend' || channel.isFriend(message.userId) || message.userId === owner;
}

/** OneBot 事件入口（实时推送和断线补拉共用）。 */
export async function onEvent(gateway, event, { backfill = false, received = performance.now(), recalled = false, paused, pauseChanged, replaying = false } = {}) {
	if (gateway.stopped) return;
	const { channel, history, inbound } = gateway;
	const cfg = gateway.qqConfig();
	if (!cfg.enabled || !channel) return;
	if (channel.selfId && event?.self_id != null && String(event.self_id) !== String(channel.selfId)) return;
	if (cfg.ownerOnly) {
		const uid = event?.user_id ?? (event?.post_type === 'notice' ? event.sender_id : event?.sender?.user_id);
		if (event?.group_id != null || event?.message_type === 'group' || event?.notice_type === 'group_recall' ||
			!qqChatInScope(cfg, gateway.masterQq(), 'private:' + uid)) return;
	}
	if (event?.post_type === 'notice') { await onNotice(gateway, event, cfg, { backfill }); return; }
	// 按当前事件所属通道做作用域隔离，避免私聊/其他群的自发消息 ID 命中本群点名。
	const evChannelId = event?.message_type === 'group' && event?.group_id != null
		? `group:${event.group_id}`
		: (event?.user_id != null ? `private:${event.user_id}` : '');
	const scopedOwnIds = { has: id => history.hasOwn(id, evChannelId) };
	const m = normalizeMessageEvent(event, { selfId: channel.selfId, ownMessageIds: scopedOwnIds });
	if (m === null || m.userId === '' || m.userId === String(channel.selfId)) return;
	const gap = !backfill && inbound.qqHistory.get(m.channelId);
	if (gap && !(m.userId === gateway.masterQq() && parseCommand(m.text, gateway.getConfig?.()?.commandAliases))) {
		gap.live.push({ event, received, backfill: false, paused: gateway.isPaused(m.channelId) });
		void gap.start();
		return;
	}
	if (m.messageId !== '' && !history.markSeen(`${channel.selfId}:${m.channelId}#${m.messageId}`)) return;
	// Advance the cursor for a recalled message too: the next history page
	// can contain the same id at the same second as its neighbours.
	if (!acceptQqMessage(gateway.db, m, channel.selfId) || recalled) return;
	const entry = inbound.arriveQq(m);
	entry.replaying = replaying;
	entry.paused = paused;
	entry.ignorePauseCommand = backfill && pauseChanged;
	try {
		await processQq(gateway, m, event, cfg, { backfill, received, entry });
	} finally {
		inbound.finishQq(entry);
	}
}

async function processQq(gateway, m, event, cfg, { backfill, received, entry }) {
	const { channel, history, inbound } = gateway;
	// 引用了我 → 算点名。自发消息缓存只在内存里，宿主重启后是空的，认不出「引用的是我自己」，
	// 群里引用她说话就没人理了。这会儿问一次 QQ：被引用的那条是不是她发的。
	if (m.chatType === 'group') {
		if (!gateway.groupAllowed(m.groupId, cfg)) return;
		const self = channel.selfId;
		const src = !m.mentioned && m.replyId ? await channel.getMessage?.(m.replyId) : null;
		// Group follow-up eligibility depends on the previous mention.
		if (!await inbound.waitForEarlier(entry)) return;
		cfg = gateway.qqConfig();
		if (entry.revoked || gateway.stopped || !cfg.enabled || cfg.ownerOnly || gateway.channel !== channel || channel.selfId !== self) return;
		const srcGroup = src?.group_id !== undefined && src?.group_id !== null ? String(src.group_id) : '';
		if (srcGroup === String(m.groupId) && String(src?.sender?.user_id ?? '') === String(channel.selfId)) m.mentioned = true;
	}
	if (m.chatType === 'private' && m.userId === gateway.masterQq()) {
		const pending = inbound.batches.get(m.channelId);
		inbound.embedding?.cancel(m.channelId);
		noteOwnerArrival(pending, m, event.message ?? event.raw_message);
		inbound.shadow?.receive(pending);
	}
	// 仅在收到实质新消息时把旧记录标成 stale，防止「嗯」「好」/纯图/短时重复入站冲掉复读守卫。
	history.noteInput(m.channelId, m.text);
	if (m.chatType === 'group' && !gateway.groupAllowed(m.groupId, cfg)) return;
	if (m.chatType === 'group' && !backfill) {
		gateway.slang?.observe(m.channelId, m.nickname || m.userId, m.text);
		groupInboxFor(gateway).heat.observe(m.channelId, m.userId);
	} else if (m.chatType === 'private' && !backfill && friendOrOwner(channel, m, gateway.masterQq())) {
		gateway.slang?.observe(m.channelId, m.nickname || m.userId, m.text); // 好友私聊也学说话方式（只在这个私聊里用）
	}

	const person = gateway.soul.resolvePerson(m);
	await decide(gateway, m, person, cfg, { backfill, received, entry });
}

/** QQ 入站消息（真消息和戳一戳共用）：回 / 只记 / 不理 / 插话。 */
export async function decide(gateway, m, person, cfg, { backfill = false, received, entry } = {}) {
	const { channel } = gateway;
	const account = channel?.selfId;
	const sameAccount = () => channel === gateway.channel && channel?.selfId === account;
	const owner = gateway.masterQq();
	const isMaster = !!owner && m.userId === owner;
	if (cfg.ownerOnly && !qqChatInScope(cfg, owner, m.channelId)) return;
	const stale = Date.now() - m.timeMs > cfg.replyWindowMinutes * 60_000;
	const who = m.nickname || person?.display_name || m.userId;
	if (!backfill && !stale && m.chatType === 'private' && isMaster) {
		handleCasualMuteCommand(gateway.db, m.text, gateway.getConfig().proactive);
		noteTopicPreference(gateway.db, m.text, m.channelId);
	}
	if (isMaster) groupInboxFor(gateway).noteOwner(m.timeMs);
	const pausedAtArrival = entry?.paused || gateway.isPaused(m.channelId);
	if (!stale && isMaster && await handleCommand(gateway, m, entry?.ignorePauseCommand)) return;
	if (entry?.revoked || gateway.stopped || !sameAccount() || (isMaster && (m.userId !== gateway.masterQq() || !qqChatInScope(gateway.qqConfig(), m.userId, m.channelId)))) return;
	const paused = pausedAtArrival || entry?.paused;
	if (entry) entry.replaying = false;

	let decision;
	let reason = '';
	let interject = false;
	if (m.chatType === 'private') {
		const friend = friendOrOwner(gateway.channel, m, owner);
		decision = friend ? 'reply' : 'memorize';
		if (!friend) reason = '不是好友';
	} else {
		const called = !m.mentioned && gateway.callNames(cfg).some((n) => m.text.includes(n));
		const inbox = groupInboxFor(gateway);
		({ decision, reason, interject } = inbox.decide(m, cfg, {
			called, live: !stale && !paused, relation: person?.relation_stage ?? 'stranger', isMaster,
			availability: () => gateway.soul.availability?.(), heat: () => inbox.heatOf(m.channelId, gateway.behavior().heat),
			mood: () => gateway.moodOf(person), random: () => gateway.random()
		}));
	}
	if (decision === 'reply' && stale) { decision = 'memorize'; reason = '超过回复时限的旧消息'; }
	if (decision === 'reply' && paused) { decision = 'memorize'; reason = '这个聊天暂停着'; }
	if (decision === 'ignore') return;
	if (decision === 'memorize') {
		gateway.soul.memorizeUnanswered(person, m);
		gateway.note(paused && reason === '这个聊天暂停着' ? 'paused' : 'memorize', { channelId: m.channelId, who, text: m.text, reason, title: m.chatType === 'private' ? `QQ·${sanitizeName(who, m.userId)}` : '' });
		return;
	}
	let interrupted = false;
	if (entry && isMaster && !backfill && m.chatType === 'private') {
		const delivery = deliveryFor(gateway);
		interrupted = delivery.isSending(m.channelId);
		if (interrupted) delivery.cancelSends(m.channelId, undefined, m.messageId);
		if (cfg.adaptiveBatch !== false && cfg.batchMs > 0) {
			entry.ownerDeadline = Date.now() + Math.max(cfg.batchMs, cfg.batchMaxMs ?? 20000);
			entry.ownerDelivery = Promise.withResolvers();
		}
	}
	if (!await expandQqMessage(gateway, m)) return;
	if (entry && m.chatType === 'private' && !await gateway.inbound.waitForEarlier(entry)) return;
	if (entry?.revoked || gateway.stopped || gateway.isPaused(m.channelId)) return;
	if (!sameAccount() || isMaster !== (m.userId === gateway.masterQq()) || !ordinaryChatAllowed(gateway, m.channelId)) return;
	if (!interject) void reactTo(gateway, m, person);
	gateway.note(interject ? 'interject' : 'reply', { channelId: m.channelId, who, text: m.text, reason });
	gateway.enqueue(m, person, gateway.qqConfig(), { interject, backfill, received, interrupted, preparing: entry });
}

/** 主人的暂停与恢复命令只对当前 QQ 会话生效，直接回一句确认。 */
export async function handleCommand(gateway, m, ignorePauseCommand = false) {
	const command = parseCommand(m.text, gateway.getConfig?.()?.commandAliases);
	if (!command) return false;
	const { channel } = gateway;
	const account = channel?.selfId;
	const permitted = () => channel === gateway.channel && channel?.selfId === account &&
		!!m.userId && m.userId === gateway.masterQq() && ordinaryChatAllowed(gateway, m.channelId);
	if (!permitted()) return false;
	const { alias, verb, duration, hours } = command;
	// 入群申请：主人拍板（群管理没开就不算这条命令，交给模型回）
	if (/同意|通过|允许|拒绝|不准/.test(verb)) {
		if (gateway.groupAdmin === null) return false;
		const approve = !/拒绝|不准/.test(verb);
		const text = await gateway.groupAdmin.decide(approve);
		if (!permitted()) return true;
		gateway.note('command', { channelId: m.channelId, who: m.nickname || '主人', text: m.text, reason: approve ? '同意入群' : '拒绝入群' });
		try { await gateway.channel.send(m.channelId, [{ type: 'text', data: { text } }]); } catch { /* 发不出去也算生效 */ }
		return true;
	}
	if (ignorePauseCommand) return true;
	const resume = /继续|恢复|说话/.test(verb);
	const minutes = duration === undefined ? -1 : Number(duration) * (hours ? 60 : 1);
	gateway.setPaused(m.channelId, resume ? 0 : minutes);
	const text = resume ? '好，我回来了' : minutes > 0 ? `好，我先安静 ${duration}${hours ? ' 小时' : ' 分钟'}` : `好，我先不说话了（发"/${alias} 继续"叫我回来）`;
	gateway.note('command', { channelId: m.channelId, who: m.nickname || '主人', text: m.text, reason: resume ? '恢复' : '暂停' });
	try { await gateway.channel.send(m.channelId, [{ type: 'text', data: { text } }]); } catch { /* 发不出去也算生效 */ }
	return true;
}

/** 输入通知仅影响等待，戳一戳和撤回按原消息规则处理。 */
async function onNotice(gateway, ev, cfg, { backfill = false } = {}) {
	if (ev.notice_type === 'notify' && ev.sub_type === 'input_status') {
		if (!backfill) noteOwnerTyping(gateway, ev, cfg);
		return;
	}
	const selfId = String(gateway.channel.selfId ?? ev.self_id ?? '');
	const userId = String(ev.user_id ?? ev.sender_id ?? '');
	if (ev.notice_type === 'notify' && ev.sub_type === 'poke') {
		if (String(ev.target_id ?? '') !== selfId || userId === '' || userId === selfId) return;
		const groupId = ev.group_id !== undefined && ev.group_id !== null ? String(ev.group_id) : null;
		if (groupId !== null && !gateway.groupAllowed(groupId, cfg)) return;
		const channelId = groupId !== null ? `group:${groupId}` : `private:${userId}`;
		if (!groupInboxFor(gateway).acceptPoke(channelId, userId)) return;
		const known = currentChatPerson(gateway, 'private:' + userId);
		const nickname = known?.display_name ?? '';
		const m = {
			channel: 'qq', chatType: groupId !== null ? 'group' : 'private', channelId, targetId: groupId ?? userId, groupId,
			userId, nickname, subType: gateway.channel.isFriend(userId) ? 'friend' : '', messageId: `poke-${userId}-${Number(ev.time) || Date.now()}`,
			mentioned: true, replyId: null, text: '【戳了戳你】', images: [], links: [],
			timeMs: Number(ev.time) > 0 ? Number(ev.time) * 1000 : Date.now()
		};
		const person = gateway.soul.resolvePerson(m);
		if (!nickname) m.nickname = person?.display_name ?? '';
		void pokeBack(gateway, groupId, userId);
		await decide(gateway, m, person, cfg, { backfill });
		return;
	}
	if (ev.notice_type === 'group_recall' || ev.notice_type === 'friend_recall') {
		const channelId = ev.notice_type === 'group_recall' ? `group:${ev.group_id}` : `private:${userId}`;
		const messageId = String(ev.message_id ?? '');
		groupInboxFor(gateway).recall(channelId, messageId);
		recallInbound(gateway, channelId, messageId, userId);
	}
}

async function loadQqHistory(gateway, source, gap) {
	const gaps = gateway.inbound.qqHistory;
	if (gaps.get(source) !== gap) return;
	let page = [];
	try {
		if (!gap.accepted()) return;
		const list = await gateway.channel.fetchHistory(source, 20);
		if (gap.accepted())
			page = replayableHistory(gateway.db, source, gateway.channel.selfId, gap.since, gap.cursor, list);
	} finally {
		if (gaps.get(source) === gap) {
			gaps.delete(source);
			// Claim all positions synchronously, even if only live pushes remain.
			if (gap.accepted()) {
				// Otherwise apply commands from the page itself in chronological order.
				const preserve = gap.pauseChanged || (gap.paused && !gateway.isPaused(source));
				await Promise.all(mergeQqHistory(page, gap).map(({ event, paused, ...options }) =>
					onEvent(gateway, event, { ...options, replaying: true, paused: preserve && (paused ?? gap.paused),
						pauseChanged: gap.pauseChanged, recalled: gap.recalled.has(String(event.message_id)) })));
			}
		}
	}
}

/** 断线重连 / 启动后：补拉每个已建会话的聊天最近 20 条，交给 onEvent 按 10 分钟规则处理。 */
export async function backfill(gateway) {
	if (gateway.stopped || !gateway.qqConfig().enabled || !gateway.channel) return;
	const channel = gateway.channel, self = channel.selfId;
	const current = () => !gateway.stopped && gateway.channel === channel &&
		channel.selfId === self && gateway.qqConfig().enabled;
	const sources = new Set(listChatSessions(gateway.db, 'qq').map(row => row.channel_id));
	// A hub has no physical QQ row. A prior inbound cursor distinguishes
	// reconnect from the first time QQ is linked to an existing Web session.
	const owner = 'private:' + gateway.masterQq();
	const hub = gateway.masterQq() && gateway.ownerAnchorSession();
	if (hub && cursorOf(gateway.db, owner)) sources.add(owner);
	// Freeze every eligible cursor before the first await. Normally requests
	// stay sequential, but a live push starts its own chat's fetch immediately.
	const gaps = gateway.inbound.qqHistory;
	const jobs = [];
	for (const source of sources) {
		if (!current()) return;
		if (gaps.has(source)) continue;
		const warn = error => gateway.log('warn', `[fish-soul] 补拉 ${source} 历史失败：${String(error instanceof Error ? error.message : error)}`);
		try {
			const cursor = cursorOf(gateway.db, source);
			if (cursor?.account && cursor.account !== self) continue;
			const route = inboundRoute(gateway, source);
			const accepted = () => current() && route.current() &&
				(source !== owner || !hub || gateway.ownerAnchorSession()?.id === hub.id);
			if (!accepted()) continue;
			const since = gateway.privateBindings?.[source]?.since ?? 0;
			const gap = { live: [], recalled: new Set(), accepted, since, cursor, paused: gateway.isPaused(source) };
			let job;
			gap.start = () => job ??= loadQqHistory(gateway, source, gap).catch(warn);
			gaps.set(source, gap);
			jobs.push(gap.start);
		} catch (error) {
			warn(error);
		}
	}
	for (const start of jobs) await start();
}

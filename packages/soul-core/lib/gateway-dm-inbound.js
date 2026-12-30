/** B站私信、抖音私信和抖音群入站。通道验证身份，网关按实时设置决定记忆与回复。 */
import { isIdentityKey } from '@zhaoyue-soul/shared/douyin';
import { sanitizeName } from './channels/onebot.js';
import { biliChatInScope } from './channel-settings.js';
import { peerAllowed } from './chat-route.js';

const stale = (message, cfg) => Date.now() - message.timeMs > cfg.replyWindowMinutes * 60_000;

function skipReason(msg, cfg, paused, trusted, label) {
	if (paused) return msg.chatType === 'group' ? '这个群暂停着' : '这个聊天暂停着';
	if (!cfg.autoReply) return '自动回复关着';
	if (stale(msg, cfg)) return '超过回复时限的旧消息';
	if (trusted) return '';
	return label === 'B站' ? '不是主人 / 白名单 / 互关' : '不在白名单（身份未授权）';
}

function routeMessage(inbox, msg, person, cfg, trusted, label) {
	const { channelId, text } = msg;
	const who = msg.nickname || msg.peerName || person?.display_name || msg.userId;
	const paused = inbox.isPaused(channelId);
	const reason = skipReason(msg, cfg, paused, trusted, label);
	if (reason) {
		inbox.remember(person, msg);
		inbox.note(paused ? 'paused' : 'memorize', { channelId, who, text, title: label + '·' + sanitizeName(who, msg.userId), reason });
		return { done: true, review: '只记不回' };
	}
	inbox.noteInput(channelId, text);
	inbox.note('reply', { channelId, who, text });
	inbox.enqueue(msg, person, cfg);
	return { queued: true, review: '已交给模型' };
}

export async function onBiliMessage(inbox, msg) {
	const bili = inbox.client();
	if (!bili) return;
	let cfg = inbox.settings();
	const { userId, messageId, channelId } = msg;
	const self = bili.client.uid;
	if (!cfg.enabled || !biliChatInScope(cfg, userId) || !/^[1-9]\d{0,19}$/.test(userId) || userId === self || channelId !== 'bili:' + userId ||
		(msg.targetId != null && msg.targetId !== userId) || (msg.chatType && msg.chatType !== 'private')) return;
	// msg_seqno is scoped to this pair, just like the persisted Bili cursor.
	if (messageId && !inbox.markSeen(self + ':' + channelId + '#' + messageId)) return;

	let mutual = false;
	if (cfg.autoReply && cfg.replyMutual && !peerAllowed(userId, cfg) && !stale(msg, cfg) && !inbox.isPaused(channelId)) {
		const before = inbox.identity(userId);
		mutual = await bili.isMutual(userId);
		// The relation lookup can outlive the client, a pause, or an edit of
		// the allowlist. Resolve identity and decide on the current settings.
		if (inbox.client() !== bili || bili.client.uid !== self) return;
		cfg = inbox.settings();
		if (!cfg.enabled || !biliChatInScope(cfg, userId)) return;
		const after = inbox.identity(userId);
		if (before.revision !== after.revision || before.owner !== after.owner || before.qq !== after.qq) return;
	}
	const person = inbox.identify(msg, cfg.masterUid);
	routeMessage(inbox, msg, person, cfg, peerAllowed(userId, cfg) || (cfg.replyMutual && mutual), 'B站');
}

// A DM is keyed by a verified peer UID. Group batches retain the group's key.
// Keep a display name for the browser UI, never use it as authority.
function douyinMessage(msg) {
	if (msg.chatType === 'group') return msg;
	const peerName = String(msg.peerName || msg.nickname || String(msg.channelId ?? '').replace(/^douyin:/, '')).trim();
	return msg.channelId === msg.userId && msg.peerName === peerName ? msg : { ...msg, channelId: msg.userId, peerName };
}

export async function onDouyinMessage(inbox, input) {
	if (!inbox.client()) return { review: '抖音通道没开' };
	const group = input?.chatType === 'group';
	const cfg = inbox.settings();
	if (!group && !cfg.enabled) return { review: '抖音接入关着' };
	if (!isIdentityKey(input?.userId)) {
		return { review: group ? '抖音群成员身份未确认，消息已保留，暂不处理'
			: '抖音会话身份未确认（缺会话 ID），消息已保留，暂不处理' };
	}
	// 旧收件箱也可能只有群渠道标记，不能改写成发言者私信。
	if (String(input?.channelId ?? '').startsWith('douyin-group:') && !group) return { review: '抖音群消息不能按私信处理' };
	if (group && (!cfg.enabled || !cfg.groupReply)) return { review: '当前不支持抖音群回复' };
	const msg = douyinMessage(input);
	// The durable inbox owns its own uniqueness constraint and manual retries.
	if (!msg.inboxId && msg.messageId && !inbox.markSeen(msg.channelId + '#' + msg.messageId)) {
		return { done: true, review: '重复消息' };
	}
	const person = inbox.identify(msg, cfg.masterUid);
	return routeMessage(inbox, msg, person, cfg, cfg.replyAll || peerAllowed(msg.userId, cfg), group ? '抖音群' : '抖音');
}

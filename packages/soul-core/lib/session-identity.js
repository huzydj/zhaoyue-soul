// Identity and reply destinations are resolved from live account settings.
// A link permits sharing a private conversation. It never promotes a sender.
import { boundSession } from './session-binding.js';
import { findChatSessionBySessionId } from './storage/sessions.js';
import { findPersonByBili, findPersonByQq } from './storage/people.js';
import { platformOf, splitChannelId } from './gateway-util.js';
import { sanitizeName } from './channels/onebot.js';
import { OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';
import { currentBiliIdentity } from './account-identity.js';

/** 只按当前配置认人。旧账号列保留的是历史痕迹，不能据此取得共享权限。 */
export function currentChatPerson(gateway, channelId) {
	const [kind, id] = splitChannelId(channelId);
	if (!id || (kind !== 'private' && kind !== 'bili')) return null;
	if (kind === 'private') {
		const person = findPersonByQq(gateway.db, id);
		return person && (person.canonical_id === 'master') === (id === gateway.masterQq()) ? person : null;
	}
	const { owner, qq } = currentBiliIdentity(gateway, id);
	if (!owner && qq) {
		// Multiple Bili accounts can be explicitly linked to a single guest.
		// The single bili_uid column only remembers the most recent one.
		const person = findPersonByQq(gateway.db, qq);
		return person && person.canonical_id !== 'master' ? { ...person, bili_uid: id } : null;
	}
	const person = findPersonByBili(gateway.db, id);
	if (!person || (person.canonical_id === 'master') !== owner) return null;
	if (!owner && (person.qq_uin || person.douyin_uid)) return null;
	return person;
}

export function sessionOwnerChat(gateway, chat) {
	const [kind, id] = splitChannelId(chat?.channelId);
	if (!id || chat.chatType === 'group' || (kind !== 'private' && kind !== 'bili')) return chat;
	if ((chat.userId && chat.userId !== id) || (chat.targetId && chat.targetId !== id)) return chat;
	const identity = kind === 'bili' ? currentBiliIdentity(gateway, id) : null;
	const owner = identity ? identity.owner && !identity.conflict : id === gateway.masterQq();
	if (owner) return { channelId: OWNER_WEB_CHANNEL_ID, chatType: 'private', targetId: 'master', title: '主人主会话' };
	const qq = identity?.qq;
	if (!qq || !gateway.qqConfig().enabled) return chat;
	return { channelId: `private:${qq}`, chatType: 'private', targetId: qq, title: '' };
}

/** 会话归属用于模型选择。回复目的地由本轮入口决定。 */
export function ownerChannelOf(gateway, agent) {
	return chatForSession(gateway, agent?.id)?.channel_id ?? '';
}

export function replyTarget(gateway) {
	return String(gateway.getConfig().sessions?.replyTarget ?? 'source') === 'qq' ? 'qq' : 'source';
}

/** 这一轮的回复该发到哪个通道（提示词里的回复规则也按它给，见 index.js）。 */
export function replyChannelFor(gateway, agent, channelId) {
	if (gateway.replyTarget() !== 'qq') return channelId;
	const target = gateway.ownerChannelOf(agent);
	return target && target !== OWNER_WEB_CHANNEL_ID ? target : channelId;
}

export function isOurSession(gateway, sessionId) {
	return Boolean(boundSession(gateway, sessionId));
}

/** 会话 id → 聊天信息（插件重启后 index.js 用它重建"当前说话人"）。 */
export function chatForSession(gateway, sessionId) {
	return boundSession(gateway, sessionId) ?? findChatSessionBySessionId(gateway.db, sessionId) ?? null;
}

export async function chatTitle(gateway, chat) {
	if (chat.channelId === OWNER_WEB_CHANNEL_ID) return '主人主会话';
	if (platformOf(chat.channelId) === 'douyin') {
		const name = chat.targetId;
		if (chat.chatType === 'group') return `抖音群·${sanitizeName(name, '抖音群')}`;
		return `抖音·${sanitizeName(name, '抖音用户')}`;
	}
	if (platformOf(chat.channelId) === 'bili') {
		const person = currentChatPerson(gateway, chat.channelId);
		const name = chat.title || (person?.bili_uid === chat.targetId && !person?.qq_uin ? person.display_name : '') || chat.targetId;
		return `B站·${sanitizeName(name, chat.targetId)}${chat.targetId === gateway.biliConfig().masterUid ? '（主人）' : ''}`;
	}
	if (chat.chatType === 'group') {
		const name = chat.title || await gateway.channel?.groupName?.(chat.targetId).catch(() => '');
		return `QQ群·${sanitizeName(name || chat.targetId, chat.targetId)}`;
	}
	const person = currentChatPerson(gateway, chat.channelId);
	const name = chat.title || person?.display_name || chat.targetId;
	return `QQ·${sanitizeName(name, chat.targetId)}${chat.targetId === gateway.masterQq() ? '（主人）' : ''}`;
}

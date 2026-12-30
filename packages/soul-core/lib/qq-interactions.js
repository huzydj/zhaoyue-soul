import { qqChatInScope } from './channel-settings.js';

/** 表情回应用的 QQ 表情 id：赞 / OK / 微笑；开心时爱心 / 笑哭；难过时流泪；生气时不回应 */
const REACT_IDS = { '': ['76', '124', '14'], 开心: ['66', '76', '182'], 感动: ['66'], 想念: ['66'], 担心: ['76'], 委屈: ['5'], 失落: ['5'] };

/** 调一个可能不支持的 OneBot 扩展接口；明确不支持的记住，以后不再调。 */
async function tryCall(gateway, action, params) {
	const { channel } = gateway;
	if (gateway.stopped || !channel?.connected || typeof channel.call !== 'function') return false;
	// A replacement adapter can support actions refused by the previous one.
	if (gateway.qqActions?.channel !== channel) gateway.qqActions = { channel, unsupported: new Set() };
	const { unsupported } = gateway.qqActions;
	if (unsupported.has(action)) return false;
	try {
		await channel.call(action, params, 8000);
		return !gateway.stopped && gateway.channel === channel;
	} catch (error) {
		if (/1404|不支持|not ?(found|support)|unknown|未知|不存在/i.test(String(error instanceof Error ? error.message : error))) unsupported.add(action);
		return false;
	}
}

/** 被戳了：按概率戳回去（群里 / 私聊）。 */
export async function pokeBack(gateway, groupId, userId) {
	const cfg = gateway.behavior().interactions;
	if (!cfg.pokeBack || gateway.random() >= cfg.pokeBackChance) return false;
	const uid = Number(userId);
	const calls = groupId !== null
		? [['send_poke', { group_id: Number(groupId), user_id: uid }], ['group_poke', { group_id: Number(groupId), user_id: uid }]]
		: [['send_poke', { user_id: uid }], ['friend_poke', { user_id: uid }]];
	const target = groupId !== null ? 'group:' + groupId : 'private:' + userId;
	for (const [action, params] of calls) {
		if (!qqChatInScope(gateway.qqConfig(), gateway.masterQq(), target)) return false;
		if (await tryCall(gateway, action, params)) {
			gateway.note('poke', { channelId: groupId !== null ? `group:${groupId}` : `private:${userId}`, reason: '戳了回去' });
			return true;
		}
	}
	return false;
}

/** 群里叫她的那条：按概率点个表情回应（生气的时候不点）。 */
export async function reactTo(gateway, m, person) {
	if (m.chatType !== 'group' || !gateway.channel?.connected) return false;
	const cfg = gateway.behavior().interactions;
	if (!cfg.react || !/^\d+$/.test(String(m.messageId)) || gateway.random() >= cfg.reactChance) return false;
	const ids = REACT_IDS[gateway.moodOf(person).mood] ?? null;
	if (!ids) return false;
	const emoji = ids[Math.floor(gateway.random() * ids.length) % ids.length];
	const ok = await tryCall(gateway, 'set_msg_emoji_like', { message_id: Number(m.messageId), emoji_id: emoji });
	if (ok) gateway.note('react', { channelId: m.channelId, who: m.nickname, text: m.text, reason: `点了个表情回应（${emoji}）` });
	return ok;
}

/** QQ 私聊：显示"对方正在输入"（支持的实现才有）。 */
export function typing(gateway, m) {
	if (m.chatType !== 'private' || m.channel !== 'qq' || !gateway.channel?.connected || !gateway.behavior().interactions.typing) return;
	void tryCall(gateway, 'set_input_status', { user_id: Number(m.userId), event_type: 1 });
}

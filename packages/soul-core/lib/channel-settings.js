// Resolve channel options from a single config snapshot. No live clients,
// session records or SDK context are needed to read the settings.
import { interjectConfig } from './gateway-util.js';
import { parseBiliLinks } from './account-identity.js';

export function masterQq(config) {
	return String(config.masterQqUin ?? '').trim();
}

export function desktopPetEnabled(config) {
	return config.desktopPet?.enabled !== false;
}

function stringList(values) {
	return Array.isArray(values) ? values.map(value => String(value).trim()).filter(Boolean) : [];
}

function numberOr(value, fallback) {
	const number = Number(value);
	return Number.isFinite(number) ? number : fallback;
}

export function qqConfig(config) {
	const q = config.qq ?? {};
	return {
		enabled: q.enabled === true,
		ownerOnly: q.ownerOnly === true,
		groupAllowList: Array.isArray(q.groupAllowList) ? q.groupAllowList.map(String) : [],
		allGroups: q.allGroups === true,
		followUpCount: numberOr(q.followUpCount, 3),
		followUpSeconds: numberOr(q.followUpSeconds, 120),
		followUpSmart: q.followUpSmart === true,
		batchMs: numberOr(q.batchMs, 3000),
		batchMaxMs: numberOr(q.batchMaxMs, 20000),
		adaptiveBatch: q.adaptiveBatch !== false,
		replyWindowMinutes: numberOr(q.replyWindowMinutes, 10),
		callNames: stringList(q.callNames),
		interject: interjectConfig(q.interject)
	};
}

export function groupAllowed(groupId, cfg) {
	return !cfg.ownerOnly && (cfg.allGroups === true || cfg.groupAllowList.includes(String(groupId)));
}

// These restrictions precede all trust shortcuts. Neither a friend, a linked
// identity, an allowlist nor an owner speaking in a group grants an exception.
export function qqChatInScope(cfg, master, channelId) {
	return cfg.ownerOnly !== true || (/^[1-9]\d{0,11}$/.test(master) && channelId === 'private:' + master);
}

export function biliChatInScope(cfg, uid) {
	return cfg.ownerOnly !== true || (/^[1-9]\d{0,19}$/.test(uid) && uid === String(cfg.masterUid ?? '').trim());
}

export function biliConfig(config) {
	const b = config.bili ?? {};
	return {
		enabled: b.enabled === true,
		ownerOnly: b.ownerOnly === true,
		autoReply: b.autoReply === true,
		masterUid: String(b.masterUid ?? '').trim(),
		allowList: stringList(b.allowList),
		replyMutual: b.replyMutual !== false,
		proactive: b.proactive === true,
		batchMs: numberOr(b.batchMs, 3000),
		replyWindowMinutes: numberOr(b.replyWindowMinutes, 10)
	};
}

export function douyinConfig(config) {
	const d = config.douyin ?? {};
	return {
		enabled: d.enabled === true,
		autoReply: d.autoReply === true,
		masterName: String(d.masterName ?? '').trim(),
		// 主人身份：只认会话身份（`douyin:<uid>`）。昵称 `masterName` 只用于显示，
		// 不再授予任何权限 —— 同名可冒充，改名又会对不上。
		masterUid: String(d.masterUid ?? '').trim(),
		allowList: stringList(d.allowList),
		replyAll: d.replyAll === true,
		groups: stringList(d.groups),
		groupReply: false, // 只支持核验过双方身份的单聊，旧配置不能绕过此限制
		callNames: stringList(d.callNames),
		batchMs: numberOr(d.batchMs, 3000),
		replyWindowMinutes: numberOr(d.replyWindowMinutes, 10)
	};
}

/** 设置页"B站 UID = QQ 号"对应表。 */
export function biliLinks(config) {
	return parseBiliLinks(config.bili?.links);
}

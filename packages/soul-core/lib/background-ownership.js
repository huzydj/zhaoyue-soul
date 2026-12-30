/** 后台材料的归属依据。这里只核实输入；选模型和回退由路由统一决定。 */
import { createHash } from 'node:crypto';

// QQ 旁注与跨日复盘按 source_session='chat' 核实本轮来源。另记参考材料的混合性。
export const MIXED_REFERENCE = '整理时参考了其他来源';

export function ownerScope(isOwnerCurrent) {
	return isOwnerCurrent() ? { ownerScope: 'owner', isOwnerCurrent } : {};
}

export function ownerSources(config, web = null) {
	const qq = String(config?.masterQqUin ?? '').trim();
	const bili = String(config?.bili?.masterUid ?? '').trim();
	return {
		qq: /^[1-9]\d*$/.test(qq) ? 'private:' + qq : '',
		bili: /^[1-9]\d*$/.test(bili) ? 'bili:' + bili : '',
		web
	};
}

export function ownerPrivate(channelId, owner) {
	return (/^private:[1-9]\d*$/.test(channelId) && channelId === owner.qq) ||
		(/^bili:[1-9]\d*$/.test(channelId) && channelId === owner.bili);
}

// 旁注和跨日观察共享同一组可追溯入口。桌宠能提供已完成的问答，但不因此获得后台订阅资格。
export function ownerDigestSources(owner, { digest = false } = {}) {
	const { qq, bili, web } = typeof owner === 'string' ? { qq: owner } : owner ?? {};
	const out = [];
	if (/^private:[1-9]\d*$/.test(qq)) out.push({ channel: 'qq-private', channelId: qq, source: 'chat' });
	if (/^bili:[1-9]\d*$/.test(bili)) out.push({ channel: 'bili-private', channelId: bili, source: 'chat' });
	const bound = web?.id && web.session_id;
	if (bound) out.push({ channel: 'dsh', channelId: 'owner:master', source: 'chat:web:' + web.id });
	// 待选主会话期间已完成的本地问答仍整理，重新绑定后才展示。
	if (digest || bound) {
		out.push({ channel: 'room', channelId: 'room:master', source: 'chat:room' });
		out.push({ channel: 'desktop-pet', channelId: 'desktop-pet:master', source: 'chat:desktop-pet' });
	}
	return out;
}

export function reflectionSourceKey({ channel, channelId, source }) {
	return createHash('sha256').update(JSON.stringify([channel, channelId, source])).digest('hex');
}

export function reflectionVisible(item, owner) {
	if (!item.reflection) return true;
	const sources = ownerDigestSources(owner);
	if (!item.sourceKeys) return sources.some(s => s.channel === 'qq-private' && s.channelId === item.sourceChannelId);
	const keys = new Set(sources.map(reflectionSourceKey));
	return Array.isArray(item.sourceKeys) && item.sourceKeys.length === 2 && item.sourceKeys.every(key => keys.has(key));
}

// 日记和人物印象可能合并多端材料。保留可复核的归属指纹，不把账号写进来源或提示。
export function ownerFingerprint(owner) {
	const scope = [owner.qq, owner.bili, owner.web?.id, owner.web?.session_id];
	return createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 24);
}

export const diarySource = owner => 'diary:owner:' + ownerFingerprint(owner);

function chatSource(id, owner) {
	if (ownerPrivate(id, owner)) return 'chat';
	if (id === 'room:master') return 'chat:room';
	if (id === 'owner:master' && owner.web) return 'chat:web:' + owner.web.id;
	return '';
}

export function ownerGrowth(item, owner) {
	if (item.by === 'user') return true;
	if (item.reflection && (item.reflection.mixed || !reflectionVisible(item, owner))) return false;
	const rows = item.evidence ?? [];
	return (!!item.reflection || rows.length > 0) &&
		rows.every(r => r.ownerSource && r.ownerSource === chatSource(r.channelId, owner));
}

export function ownerMemory(row, owner) {
	if ((row.owner_id !== 'user:master' && row.owner_id !== 'self') || row.about != null ||
		row.evidence === MIXED_REFERENCE) return false;
	const { channel, channel_id: id, source_session: source } = row;
	if (row.kind === 'diary') {
		return row.owner_id === 'self' && channel === 'self' && id === '' && source === diarySource(owner);
	}
	if (!source || source !== chatSource(id, owner)) return false;
	if (id === 'room:master') return channel === 'room';
	if (id === 'owner:master') return channel === 'dsh';
	return channel === (id === owner.qq ? 'qq-private' : 'bili-private');
}

export function ownPrivateLine(line) {
	return (!line.kind || line.kind === 'chat') && !line.sourceId &&
		(line.ownerId === 'user:master' || (line.self === true && line.ownerId == null));
}

// The same Web session may be detached and bound again. A legacy source id
// cannot prove which activation received the message.
export const webJournalPrefix = (bindingId, sessionId) => 'web-v2:' + bindingId + ':' + encodeURIComponent(sessionId) + ':';

// Web 行只有在原会话仍是当前锚时才可用。房间行由语音桥验权并完成整轮后按请求编号写入。
export function ownerChatSource(channelId, lines, owner) {
	if (!lines.some(l => !l.self && l.ownerId === 'user:master')) return '';
	const source = chatSource(channelId, owner);
	if (!source) return '';
	if (source === 'chat') return lines.every(ownPrivateLine) ? source : '';
	const prefix = channelId === 'owner:master' ? webJournalPrefix(owner.web.id, owner.web.session_id) : 'room:';
	if (!lines.every(l => l.ownerId === 'user:master' && (!l.kind || l.kind === 'chat') &&
		typeof l.sourceId === 'string' && l.sourceId.startsWith(prefix) && l.sourceId.length > prefix.length + 2 &&
		l.sourceId.endsWith(l.self ? ':a' : ':u'))) return '';
	return source;
}

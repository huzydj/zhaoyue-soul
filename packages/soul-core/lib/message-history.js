import { findRepeatedParagraphs, normSentText } from './behavior.js';
import { normalizeMessageEvent, sanitizeName } from './channels/onebot.js';
import { SEEN_LIMIT, OWN_LIMIT } from './gateway-constants.js';

// All short-lived deduplication and quote evidence belongs to one gateway.
// Only a confirmed send can populate the outbound caches.
export class MessageHistory {
	#seen = new Set();
	#own = new Map();
	#lastText = new Map();
	#inbound = new Map();
	#sent = new Map();
	#filtered;

	constructor(filtered = () => {}) {
		this.#filtered = filtered;
	}

	markSeen(key) {
		if (this.#seen.has(key)) return false;
		this.#seen.add(key);
		if (this.#seen.size > SEEN_LIMIT) this.#seen.delete(this.#seen.values().next().value);
		return true;
	}

	rememberOwn(messageId, text, channelId = '') {
		if (!messageId) return;
		const key = String(messageId);
		this.#own.delete(key);
		this.#own.set(key, { text, at: Date.now(), channelId: String(channelId || '') });
		if (this.#own.size > OWN_LIMIT) this.#own.delete(this.#own.keys().next().value);
	}

	forgetDrawReply(channelId, text, at) {
		for (const [key, line] of this.#own) {
			if (line.channelId === channelId && line.text === text && Math.abs(at - line.at) <= 1000) this.#own.delete(key);
		}
		const history = this.#sent.get(channelId);
		if (history) this.#sent.set(channelId, history.filter(line => line.raw !== text || Math.abs(at - line.at) > 1000));
	}

	hasOwn(messageId, channelId) {
		return Boolean(channelId) && this.#own.get(String(messageId))?.channelId === channelId;
	}

	lastText(channelId) { return this.#lastText.get(channelId) ?? ''; }

	recent(channelId, now = Date.now()) {
		return (this.#sent.get(channelId) ?? []).filter(h => now - h.at <= 300_000);
	}

	/**
	 * 收到实质新消息时把旧发出的段落标成 stale（不再清空，也不让「嗯」「好」/纯图/短时重复入站冲掉守卫）。
	 * 同时记录最近一条原文，供 dropRepeats 识别「再说一遍」复述请求。
	 */
	noteInput(channelId, text, now = Date.now()) {
		const rawText = String(text ?? '');
		const lastUserText = this.#lastText;
		lastUserText.delete(channelId);
		lastUserText.set(channelId, rawText);
		if (lastUserText.size > SEEN_LIMIT) lastUserText.delete(lastUserText.keys().next().value);
		// 去掉平台媒体占位（【图片】【表情】【表情图】等）后再判实质字数与敷衍语（无嵌套量词，线性时间防 ReDoS）
		const stripped = rawText.replace(/【[^】]{1,24}】/g, '');
		const inNorm = normSentText(stripped);
		const charLen = [...inNorm].length;
		if (charLen <= 2) return false;
		if (charLen <= 16 && /^(?:[嗯哦啊哈嘿呵呀哇噢呜呢嘛啦吧好行]+|好的|收到|知道了|明白|ok|okay|嘻嘻|哈哈)$/i.test(inNorm)) return false;
		const store = this.#inbound;
		const prev = store.get(channelId);
		if (prev && prev.norm === inNorm && now - prev.at <= 180_000) return false;
		store.delete(channelId);
		store.set(channelId, { norm: inNorm, at: now, text: rawText });
		if (store.size > SEEN_LIMIT) store.delete(store.keys().next().value);
		for (const h of this.#sent.get(channelId) ?? []) h.stale = true;
		return true;
	}

	/**
	 * 跨条复读守卫：同一频道 5 分钟内跟刚发过的内容（规整化后）一字不差或近义换说法的段落，拦掉不发。
	 * 收到实质新消息时保留旧记录并标成 stale，显式要求重说时放行。
	 */
	dropRepeats(row, paragraphs) {
		const now = Date.now();
		const hist = this.recent(row.channel_id, now);
		const userText = this.#lastText.get(row.channel_id) ?? '';
		const dups = new Set(findRepeatedParagraphs(hist, paragraphs, { now, windowMs: 300_000, userText }));
		if (dups.size > 0) {
			this.#filtered({ channelId: row.channel_id, title: row.title, text: paragraphs.filter((_, i) => dups.has(i)).join(' / ').slice(0, 120), reason: '跟刚发的消息重复或近义换说法，跨条复读没再发' });
		}
		return paragraphs.filter((_, i) => !dups.has(i));
	}

	/** 发送成功后把这轮发出去的段落记进「最近发过的」，给下一轮跨条复读比对用。 */
	noteSent(row, paragraphs) {
		const now = Date.now();
		const hist = this.recent(row.channel_id, now);
		for (const p of paragraphs) {
			const raw = String(p ?? '');
			const n = normSentText(raw);
			if (n !== '') hist.push({ at: now, norm: n, raw });
		}
		while (hist.length > 50) hist.shift();
		const store = this.#sent;
		store.delete(row.channel_id);
		store.set(row.channel_id, hist);
		if (store.size > SEEN_LIMIT) store.delete(store.keys().next().value);
	}

	async quoteOf(channel, replyId, chat) {
		if (!replyId) return { line: '', images: [] };
		const { text: own, at: ownAt = 0, channelId: ownChannel = '' } = this.#own.get(String(replyId)) ?? {};
		let response;
		try { response = await channel.getMessage?.(replyId); } catch { /* Fall back to same-channel evidence only. */ }
		const msg = response?.data ?? response;
		const n = msg ? normalizeMessageEvent({ post_type: 'message', message_type: msg.message_type ?? (chat?.chatType === 'private' ? 'private' : 'group'), ...msg }, { selfId: channel.selfId }) : null;
		const selfId = String(channel.selfId ?? '');
		const msgSender = String(msg?.sender?.user_id ?? msg?.user_id ?? '');
		const msgTimeMs = Number.isFinite(Number(msg?.time)) && Number(msg.time) > 0 ? Number(msg.time) * 1000 : 0;
		const ownTimeOk = ownAt > 0 && msgTimeMs > 0 && Math.abs(ownAt - msgTimeMs) <= 600_000;
		// 会话归属校验：get_msg 按账号全局 message_id 查，必须严格核对群号/私聊对象，绝不跨会话借图或借缓存原文。
		let sameChat = Boolean(msg);
		if (msg?.message_id != null && String(msg.message_id) !== String(replyId)) {
			return { line: '【引用了一条消息（原文没取到）】', images: [] };
		}
		if (msg && chat) {
			const msgGroup = msg.group_id !== undefined && msg.group_id !== null && String(msg.group_id) !== '' ? String(msg.group_id) : '';
			const msgTarget = msg.target_id !== undefined && msg.target_id !== null && String(msg.target_id) !== '' ? String(msg.target_id) : '';
			if (chat.chatType === 'group') {
				sameChat = msg.message_type !== 'private' && msgGroup !== '' && msgGroup === String(chat.targetId ?? '');
			} else if (chat.chatType === 'private') {
				const target = String(chat.targetId ?? '');
				const isFromPeer = msgSender !== '' && msgSender === target;
				// 私聊自发消息缺少 target_id 时，仅当缓存通道匹配且时间对得上（ownTimeOk）才认定为同一私聊，防复用 ID 借用历史无关自发消息
				const isFromSelf = selfId !== '' && msgSender === selfId && (
					(msgTarget !== '' && msgTarget === target) ||
					(msgTarget === '' && ownChannel !== '' && ownChannel === chat.channelId && ownTimeOk)
				);
				sameChat = msg.message_type !== 'group' && msgGroup === '' && (isFromPeer || isFromSelf);
			}
		}
		const ownChannelMatches = !chat ? true : (ownChannel !== '' && ownChannel === chat.channelId);
		if (own !== undefined) {
			if (msg) {
				if (!sameChat) {
					const msgTarget = msg.target_id !== undefined && msg.target_id !== null && String(msg.target_id) !== '' ? String(msg.target_id) : '';
					// 缺 target_id 且缺时间的同通道自发消息：只返回本通道缓存摘要，绝不附带或回退到远端 msg 内容与图片
					if (ownChannelMatches && msgSender !== '' && msgSender === selfId && msgTarget === '' && msgTimeMs === 0) {
						return { line: `【引用 我自己：${own.slice(0, 40)}】`, images: [] };
					}
					return { line: '【引用了一条消息（原文没取到）】', images: [] };
				}
				// 有原文且属本会话：仅当缓存通道、发送者与时间均对得上才认定命中自发缓存；否则按同会话复用 ID 回退渲染实际 msg
				if (ownChannelMatches && msgSender !== '' && msgSender === selfId && ownTimeOk) {
					return { line: `【引用 我自己：${own.slice(0, 40)}】`, images: (n?.images ?? []).slice(0, 2) };
				}
			} else if (ownChannelMatches) {
				return { line: `【引用 我自己：${own.slice(0, 40)}】`, images: [] };
			}
		}
		// 取不到原文或不属于当前会话：不借用他处内容和图片
		if (!msg || !sameChat) return { line: '【引用了一条消息（原文没取到）】', images: [] };
		// 未缓存的自发消息同样要求有有效时间戳才带图，防止缺时间的自发历史混图
		const selfNoTime = selfId !== '' && msgSender === selfId && msgTimeMs <= 0;
		const images = selfNoTime ? [] : (n?.images ?? []).slice(0, 2);
		const who = sanitizeName(n?.nickname || msg.sender?.nickname || '', '某人');
		// Return only a verified source. Nested reply ids are never looked up globally.
		if (!selfNoTime && chat && (n?.forwards.length || n?.files.length || n?.text.length > 40)) {
			return { line: `【引用 ${who} 分享的资料】`, images: [], document: n };
		}
		const text = (n?.text ?? '').trim();
		const line = text === '' ? `【引用 ${who}：（不是文字消息）】` : `【引用 ${who}：${text.slice(0, 40)}】`;
		return { line, images };
	}
}

import { deliveryFor } from './delivery-state.js';
import { ownerQqBinding } from './qq-owner-binding.js';
import { activeOwnerBinding, bindingSnapshot, matchesOwnerQq, sameBinding } from './session-binding.js';

// Keep evidence of the original segments off the message and out of DSH.
// A voice transcript or a forward can look exactly like a short text by enqueue.
const plain = new WeakSet();
const singlePhoto = new WeakSet();
export function noteOwnerArrival(batch, message, raw) {
	if (batch) {
		// A voice note, command or file can take time to reach enqueue.
		batch.quickMs = 0;
	}
	if (Array.isArray(raw) ? raw.length > 0 && raw.every(x => x?.type === 'text') :
		typeof raw === 'string' && !raw.includes('[CQ:')) plain.add(message);
	else if (Array.isArray(raw) && raw.length > 1 && raw.every(x => x?.type === 'text' || x?.type === 'image') &&
		message.images?.length === 1 && !message.images[0].sticker) singlePhoto.add(message);
}

function liveOwnerItem({ m, person, received, interject, backfill }, owner) {
	return !backfill && !interject && Number.isFinite(received) && person?.canonical_id === 'master' &&
		m.channel === 'qq' && m.chatType === 'private' && m.channelId === 'private:' + owner &&
		m.userId === owner && !!m.messageId && !m.replyId &&
		![m.links, m.files, m.records, m.forwards, m.videos].some(x => x?.length);
}

export function liveOwnerText(items, owner) {
	return items.length > 0 && items.every(item =>
		plain.has(item.m) && !item.m.images?.length && liveOwnerItem(item, owner));
}

// Conversational rhythm filter: single-line plain Chinese chat without URLs,
// commands, or explicit "wait for me" lead-ins. Neither the fast-batch timer
// nor the offline local shadow classifier sends text to third-party APIs.
export function ordinaryText(text) {
	return typeof text === 'string' && text.length >= 2 && text.length <= 64 &&
		/\p{Script=Han}/u.test(text) && /^[\p{Script=Han}A-Za-z0-9 ，,。！？!?、“”‘’~～:：_-]+$/u.test(text) &&
		!/(?:^[!！/]|https?:|www\.)/iu.test(text) &&
		!/(?:等我|等一?下|等等|等会|稍等|先别|别急|先不[答回说]|别[答回说]|听我说|说完|发完|还没[说发讲]|先听|不要[回答说]|先不要|^(?:第一|第二|还有|关于|另外))/u.test(text);
}

// A quick timer or shadow sample must not survive a rebind, even when the
// new anchor is also a valid owner chat for this same QQ number.
const bindings = new WeakMap();
export function batchOwnerBinding(gw, batch) {
	const row = ownerQqBinding(gw, batch.channelId);
	if (!row) return;
	const saved = bindings.get(batch);
	if (!saved) bindings.set(batch, bindingSnapshot(row));
	else if (!sameBinding(row, saved)) return;
	return row;
}

function idleOwner(gw, batch) {
	try {
		const row = batchOwnerBinding(gw, batch);
		if (!row) return false;
		const turn = gw.replies.get(row.session_id);
		return !gw.stopped && !deliveryFor(gw).isSending(batch.channelId) && gw.inbound.pendingOwner.size === 1 &&
			!turn?.fromUs && !turn?.hadOurClaim && !turn?.hadForeignClaim && !turn?.desktopPet;
	} catch { return false; }
}

function idleFirstMessage(gw, batch, wasSending) {
	if (batch.items.length !== 1 || batch.continuation || wasSending) return false;
	const { m } = batch.items[0];
	return Number.isFinite(m.timeMs) && Math.abs(Date.now() - m.timeMs) <= 15_000 &&
		!(gw.inbound.lastBurst?.channelId === m.channelId && Date.now() - gw.inbound.lastBurst.at < 30_000) &&
		idleOwner(gw, batch);
}

export function ordinaryOwnerBatch(gw, batch, wasSending) {
	return liveOwnerText(batch.items, gw.masterQq()) && idleFirstMessage(gw, batch, wasSending);
}

// Only the timer can admit a direct photo. Shadow inference and the query
// embedding slot still require verified plain text. Keep the actual slot intact.
export function quickOwnerMs(gw, batch, wasSending) {
	if (batch.items.length !== 1 || process.env.FISH_QQ_SHORT_BATCH === '0') return 0;
	const item = batch.items[0], { m } = item;
	if (singlePhoto.has(m)) {
		const caption = m.text.replace('【图片】', '').trim();
		if (!liveOwnerItem(item, gw.masterQq()) || !shortSentenceMs(caption) ||
			!/(?:怎么|如何|为什么|哪[个些儿里]|什么|多少|咋[选弄办过]|啥意思|是啥|行不行|好不好|对不对|[吗？?]$)/u.test(caption) ||
			(caption.match(/\p{Script=Han}/gu)?.length ?? 0) < 3) return 0;
		return idleFirstMessage(gw, batch, wasSending) ? 1500 : 0;
	}
	const ms = shortSentenceMs(m.text);
	return ms && ordinaryOwnerBatch(gw, batch, wasSending) ? ms : 0;
}

// Only complete, independent sentences qualify. A short message alone is
// weak evidence: many bursts start with a noun, a correction or a lead-in.
export function shortSentenceMs(text) {
	if (typeof text !== 'string') return 0;
	// Empty trailing brackets are a chat ending. Never strip an actual aside.
	let s = text.trim().replace(/(?:（）|\(\))$/u, '').trimEnd();
	// A greeting-like preamble alone remains a lead-in. A complete question
	// after it can start early without requiring a literal question mark.
	if (/[?？]$|(?:吗|呢)$|怎么|哪[个些儿里]|什么|多少|几点|为啥|咋[选弄办过]|啥时候/u.test(s))
		s = s.replace(/^(?:话说|对了|顺便问一下)[，, ]*/u, '');
	if (/^(?:早|好|行|嗯嗯|收到|好的|好滴|好吧|早安|早上好|午安|下午好|晚上好|晚安|谢谢|谢谢你|拜拜|再见|睡了|ok|okay)[。！!~～]{0,3}$/iu.test(s)) return 1200;
	if (!ordinaryText(s) || s.length > 48 || /[、]|[。！？!?].*[\p{L}\d]/u.test(s)) return 0;
	const clauses = s.split(/[，,]/u).map(c => c.trim());
	const lead = /^(?:我的意思|我是说|我指的是|举个例子|比如|比方说|换句话说|对了|话说|你看|你猜|你知道吗|我跟你说|我想说|先说|还有|其实|首先|然后|但是|不过|虽然|因为|如果|假如|要是|等|关于|至于|刚才|刚刚|顺便|不对|准确来说|怎么说|主要是|就是说)/u;
	if (clauses.length > 3 || clauses.some(c => !c || lead.test(c))) return 0;
	const last = clauses.at(-1);
	if (/(?:的话|而且|然后|但是|不过|所以|因为|就是|或者|如果|比如|如下|还有|再说一句|没讲完|没写完|别着急|再发一张|接着发|下一张|其实|打算|可能|应该|意思是|看起来|有点|还是|有些|觉得|正在|准备|接下来|我想|一个|感觉|那个|这个|好像|有个)[。！？!?~～]*$/u.test(last)) return 0;
	// A complete first clause can be followed by a subjectless comment.
	// Keep invitations to wait, examples and promised follow-ups on the long timer.
	if (clauses.length > 1 && /(?:先等|再等|等一等|稍后|慢着|我再说|我再发|发给你|给你[发看]|补充|补一句|下一条|接着说|第[一二]点|还有|有[件个]事|我想[问说]|例如|要说的)/u.test(s)) return 0;
	if (/[?？]$|(?:吗|呢|是吧|咋办|行不行|好不好|对不对|怎么看|怎么样|怎么办|怎么做|什么好|几点了|多少钱|在干嘛|吃什么|在哪里|去哪儿)[。！!~～]*$/u.test(last))
		return s.length <= 8 && clauses.length === 1 ? 1200 : 1500;
	if (s.length > 32) return 0;
	// Short completed actions frequently omit the subject. Exclude lead-ins
	// such as "想起来了" that often precede the actual message.
	if (/^[\p{Script=Han}]{2,4}了$/u.test(s)) {
		if (/(?:发现|想起|记起|忘|差点|说|问|先|等|别|注意|告诉|发给|给你|看见|听到|想到|补充|还有|对了|错了)/u.test(s)) return 0;
		return 1500;
	}
	if (clauses.length === 2 && /[了啦呀哦啊哇吧呢]$/u.test(clauses[0]) &&
		/^[\p{Script=Han}]{3,12}[~～]*$/u.test(last) &&
		!/(?:得|的|把|跟|和|给|从|要|在|想|是|被|到|说|看|问|关于|如下|比如说|原因|另一件事)$/u.test(last)) return 1500;
	if (/[。！!]$/u.test(last) ||
		/^(?:我|我们|今天|现在|终于|已经|刚)?(?:到家|回家|回来|下班|起床|醒|吃完饭|吃饱|吃好|睡醒|出门|结束|睡觉|想你|好累|好困|好饿|好开心|好冷|好热|知道|明白|懂|没问题|搞定)(?:了|啦|了呀|了哦|啊)?[~～]*$/u.test(last)) return 1500;
	if (last.length >= 3 && /为什么|怎么|如何|几点|哪个|哪些|哪家|什么|多少|可不可以|有没有|是不是|能不能|要不要|为啥|咋样|咋[选弄办过]|啥时候|啥意思|是啥|能否|是否|哪里|哪儿|干啥|在忙啥/u.test(last) &&
		!/(?:怎么|如何|能不能|有没有|要不要|是不是|能否|是否)$/u.test(last)) return 1500;
	const subject = /^(?:你|我|咱们|它|他|她|今天|明天|昨天|晚上|下午|中午|现在|真的|确实|太)/u.test(s);
	if ((s.length >= 12 || subject || /^(?:已经|终于|刚刚|刚好)/u.test(last)) &&
		/(?:啦|了|呀|哦|哇|啊|欸|诶|呗|吧|嘛|不错|真好|可爱|辛苦|喜欢|好玩|可以|睡觉|谢谢|晚安)[~～]*$/u.test(last)) return 1500;
	if (subject && last.length >= 5 && /(?:真的|好像|有点|特别|挺|很|太|超|非常|喜欢|想吃|想去|想看|想喝)[\p{Script=Han}]{1,8}$/u.test(last)) return 1500;
	return 0;
}

// Retain the current QQ speaker proof while an ACP backend finishes validating
// its input. A new batch can only continue on the same owner and generation.
export async function runQqStep(inbound, agent, owner, run) {
	const { promise, resolve } = Promise.withResolvers();
	const step = { agent, channelId: owner.session.channelId, binding: owner.binding, finished: promise };
	inbound.qqStep = step;
	try { return await run(); }
	finally {
		if (inbound.qqStep === step) delete inbound.qqStep;
		resolve();
	}
}

export function pendingQqStep(gateway, agent, channelId) {
	const step = gateway.inbound.qqStep;
	if (step?.agent !== agent || step.channelId !== channelId) return;
	return step.finished.then(() => gateway.qqConfig().enabled && !gateway.isPaused(channelId) &&
		matchesOwnerQq(activeOwnerBinding(gateway, agent.id, step.binding), channelId, gateway.masterQq()));
}

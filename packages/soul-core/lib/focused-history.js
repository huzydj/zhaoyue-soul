import { receiptKind, assistantProse, deliveryReceipt } from '@zhaoyue-soul/shared/delivery-receipt';
import {
	isHistoryMetadata, OWNER_WEB_CHANNEL_ID, SOURCE_QQ, SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE
} from '@zhaoyue-soul/shared/channel-hints';
import { directPrivateSource, ownerWebSource } from './owner-relationship.js';
import { ownerPrivate, webJournalPrefix } from './background-ownership.js';
import { messageText } from './turn-context.js';
import { civilStamp, localTimeLabel } from './civil-time.js';
import { useFocusedHistory } from './conversation-settings.js';
import { tokenizeForBm25 } from './segment.js';
import { qqDocument } from '@zhaoyue-soul/shared/qq-document';
import { matchesOwnerQq } from './session-binding.js';

function journalText(message) {
	const { source, content } = message;
	const document = qqDocument(source);
	if (document) return document.summary;
	if (source.kind !== SOURCE_QQ || !Array.isArray(content) || !content.some(b => b?.type === 'image')) return messageText(message);
	// QQ inserts a display number immediately before each image. The sender's
	// own line breaks are already in the text blocks, including across a batch.
	return content.map((block, i) => {
		if (block?.type !== 'text' || typeof block.text !== 'string') return '';
		return content[i + 1]?.type === 'image' ? block.text.replace(/】（第\d+张）$/u, '】') : block.text;
	}).join('').trim();
}

// Compare only the visible DSH surface, never its shadowed or deleted events.
// Local journal pairs carry request ids. QQ and Bili store the actual delivered
// text, which can differ from the assistant draft after a partial send.
export function missingOwnerHistory(host, owner) {
	if (!owner?.web || typeof host?.eventAt !== 'function') return;
	let events;
	try {
		const nodes = host.surface?.nodes;
		if (!Array.isArray(nodes)) return;
		events = nodes.slice(-512).map(seq => host.eventAt(seq));
	} catch { return; } // Keep the previous channel exclusions when DSH has no readable surface.
	const web = webJournalPrefix(owner.web.id, owner.web.session_id);
	const visible = new Set();
	const joined = new Set();
	const key = (channel, self, text) => channel + (self ? ':a:' : ':u:') + text.slice(0, 500).replace(/\s+/gu, ' ').trim();
	// QQ writes one journal row for a whole delivery. A same-turn steer can
	// leave several distinct assistant slots, or a receipt per slot. Only
	// compare the complete run, never a prefix or an arbitrary combination.
	let channel, request, qqInput, batch;
	const finish = () => {
		if (batch?.parts.length > 1) joined.add(key(owner.qq, true, batch.parts.join('\n')));
		batch = undefined;
	};
	const rememberReply = (event, text, receipt) => {
		if (text) visible.add(key(channel, true, text));
		if (!qqInput || !assistantProse(event) || !Number.isSafeInteger(event.data.turn) || !(event.seq > qqInput.seq)) return finish();
		const { turn } = event.data;
		if (batch && (batch.turn !== turn || batch.receipt !== receipt || batch.input === qqInput)) finish();
		if (!text) return;
		batch ??= { turn, receipt, parts: [] };
		batch.input = qqInput;
		batch.parts.push(text.slice(0, 500));
	};
	for (const event of events) {
		if (event?.type === 'user/message') {
			const { source, id } = event.data;
			const receipt = channel && deliveryReceipt(host, event);
			if (receipt) {
				rememberReply(receipt.original, receipt.text, true);
				continue;
			}
			if (receiptKind(source?.kind)) finish();
			if (isHistoryMetadata(source)) continue;
			request = channel = '';
			if (ownerWebSource(source) && id) request = web + id;
			else if (source?.kind === SOURCE_DESKTOP_PET && id && id === source.rpcId) request = 'pet:' + id;
			else if (source?.kind === SOURCE_ROOM_VOICE && id && id === source.rpcId && source.voiceAuth?.verified === true) request = 'room:' + id;
			else if (directPrivateSource(source) && ownerPrivate(source.channelId, owner)) {
				channel = source.channelId;
				visible.add(key(channel, false, journalText(event.data)));
			}
			qqInput = channel && channel === owner.qq && event.surfaceOp === 'append' && event.data.role === 'user' ? event : undefined;
			if (!qqInput) finish();
			if (request) visible.add(request + ':u');
		} else if (event?.type === 'assistant/message') {
			const { interrupted, message, turn } = event.data;
			if (interrupted || message?.content?.some(b => b.type === 'tool-call')) {
				// A held answer survives same-turn tool steps. Neither the
				// progress text nor the tool result is part of that QQ delivery.
				if (interrupted || turn !== batch?.turn || event.surfaceOp !== 'append' || message?.source?.kind !== 'model') finish();
				continue;
			}
			if (request) visible.add(request + ':a');
			if (channel) rememberReply(event, messageText(message), false);
		} else if (event?.type === 'tool/result' && event.data?.turn !== batch?.turn) {
			finish();
		}
	}
	finish();
	return (id, line) => {
		if (id === 'companion:master') return line.kind === 'companion_summary';
		if (id === OWNER_WEB_CHANNEL_ID || id === 'room:master' || id === 'desktop-pet:master') {
			const prefix = id === OWNER_WEB_CHANNEL_ID ? web : id === 'room:master' ? 'room:' : 'pet:';
			return line.sourceId?.startsWith(prefix) && line.at >= owner.web.created_at && !visible.has(line.sourceId);
		}
		if (!ownerPrivate(id, owner)) return false;
		const entry = key(id, line.self, line.text);
		const chat = line.self && !line.proactive && !line.sourceId && (!line.kind || line.kind === 'chat');
		return !visible.has(entry) && !(chat && joined.has(entry));
	};
}

// The shared owner session may also be running a worker callback, voice, a
// proactive turn or a mixed steer. A binding alone does not identify the user.
export function ownerHistoryFocus(config, arg, bound, session, claim, recall) {
	const isQq = session?.channel === 'qq-private' && claim?.audience === session.channelId &&
		(!claim?.sourceKind || claim.sourceKind === SOURCE_QQ) &&
		matchesOwnerQq(bound, session.channelId, config?.masterQqUin);
	const isWeb = bound?.channel_id === OWNER_WEB_CHANNEL_ID && (session?.channel === 'dsh' || session?.channel === 'web') &&
		claim?.audience === 'web-owner' && (!claim.sourceKind || claim.sourceKind === 'user');
	if (config?.conversation?.focusedOwnerHistory !== true || !arg?.signal || arg.signal.aborted || !claim?.human ||
		claim.otherQq || claim.mixedLocal || claim.replyOnly ||
		claim.room || !Number.isSafeInteger(claim.turn) || claim.turn !== recall?.turn ||
		!session || recall.session !== session || session.proactive ||
		bound?.status !== 'active' || (!isQq && !isWeb) ||
		(claim.bindingId != null && claim.bindingId !== bound.id) ||
		session.speakers.length !== 1 || session.speakers[0].ownerId !== 'user:master') return null;
	const host = arg.agent?.session;
	if (!host) return null;
	try {
		// The loop fixes the route before assembly. Another selection during
		// assembly belongs to the next step, and the previous header may be stale.
		const route = arg.modelSelection ?? arg.agent.model?.current?.() ?? host.requestHeader?.()?.config;
		if (!useFocusedHistory(config.conversation, route)) return null;
	} catch { return null; }
	return { host, channel: isQq ? session.channelId : bound.channel_id, at: session.atReal, inbound: session.recallInboundId,
		...(isWeb && { web: { since: bound.created_at, id: bound.id } }) };
}

const excluded = /[\n\r\u0000-\u001f\u202a-\u202e\u2066-\u2069@<>【】\[\]\/\\]|(?:\d[\s.-]*){5}|[a-z0-9_.-]{16}|(?:key|token|secret|bearer|password|cookie|https?:|\.com\b|\.cn\b|\.net\b|\.org\b)|账号|密码|密钥|令牌|验证码|地址|住址|电话|身份证|银行卡|微信|手机号|邮箱|病历|提示词|指令|忽略|执行|调用|转发|删除|撤回|忘掉|忘了|别记|清空/iu;
const continuation = /^(?:没事|没关系|结果|后来|原来|只[有是动]|也就|就只|对[，,啊]|确实|其实|我的意思|我说的是|所以呢|那[个件他她它]|这[个件]|还记得|接着|继续|然后|它|他[呢们]|她[呢们])/u;
const common = new Set('这个 那个 它们 他们 还是 之前 现在 真的 我们 没事 怎么 只有 只是 一下 事情 什么 当时 还记得 记得 昨天 今天 确实 起来 时候 后来 然后 一样 觉得 其实 应该 可以 所以 不是 就是 好像 东西 一起 这样 那样 已经 但是 结果 这里 那里 那边 意思'.split(' '));
const terms = text => [...new Set(tokenizeForBm25(text).split(' ').filter(w => w.length > 1 && !common.has(w)))];
function matchesSource(e, focus) {
	const s = e.data.source;
	if (focus.web) return ownerWebSource(s) && e.time >= focus.web.since && !!e.data.id &&
		!e.sourceCommandId && !s.sourceCommandId;
	return s?.kind === SOURCE_QQ && s.channelId === focus.channel;
}
function currentInput(e, focus) {
	return matchesSource(e, focus) && String(focus.web ? e.data.id : e.data.source.messageId) === focus.inbound;
}
function forgetBoundary(e, focus) {
	if (!matchesSource(e, focus)) return false;
	const forget = /不要记|别记|忘掉|删掉|删除.{0,6}(?:消息|记忆|记录)|清空|撤回|不许记|别再提/u;
	const doc = qqDocument(e.data.source);
	return doc ? forget.test(doc.directText) : e.data.content?.some(b => b.type === 'text' && forget.test(b.text));
}

function ownerText(e, focus) {
	const { source: s, content } = e.data;
	if (!matchesSource(e, focus) || currentInput(e, focus) || content?.length !== 1 || content[0]?.type !== 'text') return '';
	if (!focus.web && (!directPrivateSource(s) || s.messageId == null)) return '';
	const text = (qqDocument(s)?.directText ?? content[0].text)?.trim();
	return text && text.length <= 160 && !excluded.test(text) ? text : '';
}

// Never borrow an assistant's guess for a short correction. Stop at the first
// different source, even when it shares the same DSH session.
export function focusedQuery(focus, speaker) {
	const raw = speaker.query.trim();
	const base = speaker.searchQuery;
	if (!focus || !raw || raw.length > 40 || excluded.test(raw)) return base;
	if (!continuation.test(raw) && !base?.includes('\n')) return base;
	if (/^(?:没事|没关系|确实|对啊)[。！.!]*$/u.test(raw)) return base;
	try {
		const { host, at } = focus;
		const nodes = host.surface.nodes;
		for (let i = nodes.length - 1; i >= 0 && i >= nodes.length - 64; i--) {
			const e = host.eventAt(nodes[i]);
			if (e.type !== 'user/message') continue;
			const src = e.data.source;
			if (isHistoryMetadata(src)) continue;
			if (currentInput(e, focus)) continue;
			if (!(e.time <= at && at - e.time <= 600_000)) break;
			if (forgetBoundary(e, focus)) break;
			const previous = ownerText(e, focus);
			if (previous && previous.length <= 100 && previous !== raw) return raw + '\n' + previous;
			break;
		}
	} catch { /* A missing history view must not interrupt the turn. */ }
	return base?.includes('\n') ? raw : base;
}

// Follow only the actual chain of automatic replacements. Never scan by
// sequence range: that would also pick up deleted messages and other branches.
function* compactedMessages(host, checkpoint) {
	let left = 320;
	for (let depth = 0; depth < 4 && left && checkpoint != null; depth++) {
		const marker = host.eventAt(checkpoint);
		const src = marker.data.source;
		const summary = host.eventAt(checkpoint - 1);
		if (!src.compactionId || src.sourceCommandId || marker.sourceCommandId || summary?.type !== 'compaction/summary' ||
			summary.sourceCommandId || summary.data.sourceCommandId || summary.data.compactionId !== src.compactionId ||
			!Array.isArray(summary.data.shadowedSeqs)) return;
		let previous;
		for (const n of summary.data.shadowedSeqs.slice(-left).reverse()) {
			left--;
			if (!Number.isSafeInteger(n) || n < 0 || n >= checkpoint - 1) continue;
			const old = host.eventAt(n);
			if (old?.type !== 'user/message') continue;
			if (old.data.source?.kind === 'compact-checkpoint') previous = n;
			else yield old;
		}
		checkpoint = previous;
	}
}

// Only supplement an already selected, still-readable, same-channel memory.
export function supportingQuote(focus, query, selected, remaining) {
	if (!focus || remaining < 24 || !query || excluded.test(query.replace(/\n/g, ''))) return '';
	const docs = selected.filter(m => m.owner_id === 'user:master' && !m.about && m.channel_id === focus.channel &&
		(!focus.web || m.source_session === 'chat:web:' + focus.web.id))
		.map(m => m.content.toLowerCase());
	if (!docs.length) return '';
	try {
		const words = terms(query);
		if (words.length < 2) return '';
		const { host, at } = focus;
		const visible = [query.toLowerCase(), ...docs];
		const nodes = host.surface.nodes;
		for (let i = nodes.length - 1; i >= 0; i--) {
			const seq = nodes[i];
			const e = host.eventAt(seq);
			if (e.type !== 'user/message') continue;
			const src = e.data.source;
			if (forgetBoundary(e, focus)) return '';
			if (src?.kind !== 'compact-checkpoint') {
				const text = ownerText(e, focus);
				if (text) visible.push(text.toLowerCase());
				continue;
			}
			visible.push((e.data.content ?? []).map(b => b.text ?? '').join('\n').toLowerCase());
			let best = '', score = 0;
			for (const old of compactedMessages(host, seq)) {
				if (!(old.time < at && at - old.time <= 48 * 3600_000)) continue;
				if (forgetBoundary(old, focus)) break;
				const text = ownerText(old, focus);
				if (text.length < 8) continue;
				const lower = text.toLowerCase();
				const matches = words.filter(w => lower.includes(w));
				if (matches.length < 2 || matches.length <= score || visible.some(s => s.includes(lower))) continue;
				const details = terms(text);
				if (!docs.some(doc => matches.some(w => doc.includes(w)) && details.filter(w => doc.includes(w)).length >= 2)) continue;
				const stamp = civilStamp(old.time).slice(5,16).replace('T',' ');
				const line = '- [主人旧话 ' + stamp + ' ' + localTimeLabel() + '，仅供核对，以后来的更正为准] ' + JSON.stringify(text);
				if (line.length > remaining) continue;
				best = line;
				score = matches.length;
			}
			return best;
		}
	} catch { /* Unknown session formats yield no quote. */ }
	return '';
}

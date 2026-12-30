/**
 * growth.js —— 她慢慢长出来的变化（借鉴 HDS-Interlude 的 Overlay / Development）。
 *
 * 人格卡是「出厂设定」，这里记的是聊天里一次次看出来的、她自己的变化：
 *  - 只收两类：性格（选择 / 边界 / 应对方式 / 喜好）、看事情的方式（价值观 / 怎么理解人和事）；
 *  - 聊完整理（ChatDigester）时顺带提，先当「观察」攒证据：同一段聊天只算一次；
 *    至少 3 次、跨 2 天才生效；证据全来自同一个聊天的，要 5 次、跨 3 天（一个人反复“教”她没用）；
 *  - 一时的心情、口头禅、昵称、打趣套路、说话节奏不算；别人要她变成什么样的不算；
 *  - 后来被明确推翻（同样的情况她又反着来）就退场；45 天没新证据的观察自动过期；
 *  - 主人可以在「人格」页看、删、确认、自己加，也能一键清空。
 */
import { roleDayNumber as dayOf } from './civil-time.js';
import { CHARACTER_ID } from './storage/instance.js';
import { getKv, setKv } from './storage/kv.js';
import { INJECTION_RE } from './partner-rules.js';
import { reflectionActivity, unsafeReflection, validGrowthItems } from './self-reflection.js';
import { reflectionVisible as visible } from './background-ownership.js';

const KEY = 'growth';
const DAY = 86_400_000;
const MAX_ITEMS = 40;
const MAX_ACTIVE = 8;
const MAX_IN_PROMPT = 5;
const EXPIRE_MS = 45 * DAY;
const HISTORY = 'growth.checks';
const CHECK_LIMIT = 50;
export const GROWTH_TARGET = { character: '性格', perspective: '看事情的方式' };
const BAD = /机器人|人工智能|\bAI\b|ＡＩ|助手|\bbot\b|模型|提示词|系统|指令|命令|服从|照做|听.{0,6}(的话|安排|指挥)|主人说|设定/i;

export function growthConfig(raw = {}) {
	return { enabled: raw?.enabled !== false, autoApply: raw?.autoApply !== false };
}

const norm = (t) => String(t ?? '').replace(/[\s，。,.!！?？~～、「」"“”…]+/g, '').toLowerCase();

function load(db, withdrawn = null) {
	const v = getKv(db, KEY, null);
	const items = Array.isArray(v?.items) ? v.items : [];
	const valid = validGrowthItems(db, items);
	if (withdrawn && valid.length !== items.length) {
		for (const i of items) if (!valid.includes(i)) withdrawn.add(norm(i.text));
	}
	return {
		seq: Number(v?.seq) || 0, revision: Number(v?.revision) || 0,
		batches: Array.isArray(v?.batches) ? v.batches : [], items: valid
	};
}
const save = (db, s) => setKv(db, KEY, s);

/** 证据够不够：返回 { n, days, channels, enough } */
function evidenceOf(item) {
	const ev = item.evidence ?? [];
	const days = new Set(ev.map((e) => e.day)).size;
	const channels = new Set(ev.map((e) => e.channelId)).size;
	const requiredCount = channels >= 2 ? 3 : 5;
	const requiredDays = channels >= 2 ? 2 : 3;
	const enough = ev.length >= requiredCount && days >= requiredDays;
	const lastEvidenceAt = Math.max(0, ...ev.map(e => Number(e.at) || 0)) || null;
	return { n: ev.length, days, channels, enough, requiredCount, requiredDays, lastEvidenceAt };
}

const current = (i, now) => i.status === 'active' || i.by === 'user' || now - (i.updatedAt ?? 0) < EXPIRE_MS;
const forPrompt = items => items.filter(i => i.status === 'active')
	.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, MAX_IN_PROMPT);

// Keep only bounded numeric diagnostics. No chat, candidate text, speaker or channel identifiers.
const reasons = new Set(['recorded', 'empty', 'filtered', 'missing', 'no_reply', 'no_owner', 'unavailable', 'invalid', 'failed']);
const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
function checkRecord(value) {
	return {
		at: count(value?.at), reason: reasons.has(value?.reason) ? value.reason : 'failed',
		lines: count(value?.lines), replies: count(value?.replies), proposals: count(value?.proposals),
		added: count(value?.added), reinforced: count(value?.reinforced),
		activated: count(value?.activated), retired: count(value?.retired)
	};
}
function readChecks(db) {
	const rows = getKv(db, HISTORY, []);
	return Array.isArray(rows) ? rows.slice(0, CHECK_LIMIT).map(checkRecord).filter(r => r.at) : [];
}

export function recordGrowthCheck(db, reason, lines, proposals, result) {
	try {
		const row = checkRecord({ ...result, reason, at: Date.now(), lines: lines.length,
			replies: lines.filter(l => l.self).length, proposals: Array.isArray(proposals) ? proposals.length : 0 });
		setKv(db, HISTORY, [row, ...readChecks(db)].slice(0, CHECK_LIMIT));
	} catch { /* A diagnostic failure must never cause the digest to be replayed. */ }
}

export function growthActivity(db, masterChannelId) {
	const checks = readChecks(db);
	const last = getKv(db, 'digest.last', {});
	const items = load(db).items.filter(i => masterChannelId === undefined || visible(i, masterChannelId));
	const latest = Math.max(0, ...items.map(i => evidenceOf(i).lastEvidenceAt || 0));
	const self = db.prepare(`SELECT max(created_at) AS at FROM memory WHERE character_id='${CHARACTER_ID}' AND owner_id='self' AND status='active' AND valid_to IS NULL`).get();
	return {
		reflection: reflectionActivity(db, items, masterChannelId),
		lastDigestAt: count(last?.at) || null, lastSelfAt: count(self?.at) || null, lastEvidenceAt: latest || null,
		checked: checks.length, changed: checks.filter(c => c.reason === 'recorded').length, recent: checks.slice(0, 8),
		promptLimit: MAX_IN_PROMPT, activeLimit: MAX_ACTIVE, expireDays: EXPIRE_MS / DAY
	};
}

export function growthState(db, now = Date.now(), masterChannelId) {
	const s = load(db);
	if (masterChannelId !== undefined) s.items = s.items.filter(i => visible(i, masterChannelId));
	const inPrompt = new Set(forPrompt(s.items).map(i => i.id));
	return s.items.filter((i) => current(i, now) && (i.status !== 'retired' || now - (i.updatedAt ?? 0) < 7 * DAY))
		.map(({ sourceHashes, sourceKeys, sourceChannelId, sourceSeq, ...i }) =>
			({ ...i, ...evidenceOf(i), inPrompt: inPrompt.has(i.id), evidence: undefined, label: GROWTH_TARGET[i.target] ?? i.target }));
}

/** 给整理记忆的提示词：已有的变化和观察（带 g 编号，让模型用 same / contradicts 指回来） */
export function growthPromptPart(db, now = Date.now(), masterChannelId = '') {
	return growthPromptData(db, now, masterChannelId).text;
}

/** 提炼判断材料归属时，只核对真正包含在提示中的观察。 */
export function growthPromptData(db, now, masterChannelId) {
	const items = load(db).items.filter(i => visible(i, masterChannelId) && current(i, now) && i.status !== 'retired').slice(-16);
	const text = items.map((i) => `g${i.id}[${GROWTH_TARGET[i.target]}·${i.status === 'active' ? '已经是这样' : '观察中'}] ${i.text}`).join('\n');
	return { items, text: text || '（还没有）' };
}

export const growthRevision = db => getKv(db, KEY)?.revision ?? 0;

function proposalText(p, personaName) {
	if (!p || typeof p.text !== 'string' || typeof p.target !== 'string' || !Object.hasOwn(GROWTH_TARGET, p.target)) return '';
	const text = Array.from(p.text.replace(/\s+/gu, ' ').trim()).slice(0, 60).join('');
	if (text.length < 4 || BAD.test(text) || INJECTION_RE.test(text) || (personaName?.length >= 2 && text.includes(personaName))) return '';
	return text;
}

/** 跨日引用只用于提出假设，不能靠回顾给已有观察投票、推翻旧条目或直接生效。 */
export function proposeReflection(db, proposal, refs, now, personaName, mixed = false) {
	const text = proposalText(proposal, personaName);
	if (!text || unsafeReflection(text)) return null;
	const s = load(db);
	if (s.items.some(i => norm(i.text) === norm(text) || refs.some(r => i.reflection?.sourceIds.includes(r.id)))) return null;
	// owner_stream.seq 在所有入口间递增。观察生成前已收到的回复不能从另一个入口补票。
	const sourceSeq = db.prepare('SELECT max(seq) AS seq FROM owner_stream').get().seq ?? 0;
	const id = ++s.seq;
	s.items.push({
		id, target: proposal.target, text, status: 'candidate', by: 'reflection', evidence: [], createdAt: now, updatedAt: now,
		reflection: { at: now, sourceIds: refs.map(r => r.id), days: refs.map(r => r.day), ...(mixed ? { mixed: true } : {}) },
		sourceHashes: refs.map(r => r.hash), sourceKeys: refs.map(r => r.sourceKey), sourceSeq
	});
	tidy(s, now);
	// 只在登记新观察时重整索引。来源变动由触发器单向撤销，面板和提示词读取不写库。
	const retained = s.items.filter(i => i.id !== id).flatMap(i => i.reflection?.sourceIds ?? []);
	db.exec('SAVEPOINT register_reflection');
	try {
		db.prepare('DELETE FROM growth_reflection_source WHERE memory_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(retained));
		db.prepare('INSERT INTO growth_reflection_source(memory_id) VALUES (?), (?)').run(refs[0].id, refs[1].id);
		save(db, s);
		db.exec('RELEASE register_reflection');
	} catch (error) {
		db.exec('ROLLBACK TO register_reflection; RELEASE register_reflection');
		throw error;
	}
	return id;
}

/**
 * 合并一次整理里提出的变化。proposals: [{target, text, same, contradicts}]
 * 一次整理每条最多加一份证据；返回 { added, reinforced, activated, retired }
 */
export function mergeGrowth(db, proposals, { now = Date.now(), channelId = '', autoApply = true, personaName = '',
	replySeq = 0, masterChannelId = '', reflectionOwner = masterChannelId, replies = [], expectedRevision, ownerSource } = {}) {
	const withdrawn = new Set();
	const s = load(db, withdrawn);
	s.items = s.items.filter(i => current(i, now));
	const r = { added: 0, reinforced: 0, activated: 0, retired: 0 };
	if (expectedRevision !== undefined && s.revision !== expectedRevision) return r;
	const previousSeq = s.batches.find(b => b.channelId === channelId)?.seq ?? 0;
	// 持久化日志的回复序号是递增的。一次整理崩溃重放、部分重叠或重复报告都不应再计旧票。
	if (Number.isSafeInteger(replySeq) && replySeq > 0) {
		if (previousSeq >= replySeq) return r;
		s.batches = [...s.batches.filter(b => b.channelId !== channelId), { channelId, seq: replySeq }].slice(-128);
	}
	const touched = new Set();
	const byId = (raw) => {
		if (!['number', 'string'].includes(typeof raw) || !/^g?[1-9]\d*$/i.test(raw)) return;
		const id = Number(String(raw).replace(/^g/i, ''));
		return s.items.find(i => i.id === id && i.status !== 'retired');
	};
	for (const p of (Array.isArray(proposals) ? proposals : []).slice(0, 3)) {
		const text = proposalText(p, personaName);
		if (!text || withdrawn.has(norm(text))) continue;
		const target = p.target;
		// A filtered or self-contradictory suggestion cannot retire an existing trait.
		const gone = byId(p.contradicts);
		let item = byId(p.same);
		// 推理过程中删除或撤销了来源时，过期的 g 编号不能以普通全局成长的形式重生。
		if ((p.same && !item) || (p.contradicts && !gone)) continue;
		if (item === undefined) item = s.items.find((i) => i.status !== 'retired' && norm(i.text) === norm(text));
		if (item && (touched.has(item.id) || item === gone)) continue;
		let evidenceSeq = replySeq;
		const refs = [gone, item].filter(i => i?.reflection);
		if (refs.length) {
			// 只核对引用，不保存聊天原话。私聊观察不能借推翻旧条目把倾向转成公开成长。
			const quote = typeof p.quote === 'string' ? p.quote.trim() : '';
			if (channelId !== masterChannelId || unsafeReflection(text) || unsafeReflection(quote) || Array.from(quote).length > 60 ||
				(gone && item && refs.length === 1) || refs.some(i => !visible(i, reflectionOwner) || now < i.createdAt)) continue;
			const floor = Math.max(previousSeq, ...refs.map(i => i.sourceSeq));
			const proof = replies.find(l => l.self && !l.proactive && (!l.kind || l.kind === 'chat') &&
				Number.isSafeInteger(l.seq) && l.seq > floor && l.seq <= replySeq && l.text.includes(quote));
			if (!proof) continue;
			evidenceSeq = proof.seq;
		}
		if (gone && !touched.has(gone.id)) {
			gone.status = 'retired'; gone.updatedAt = now; gone.retiredReason = '后来被推翻了';
			touched.add(gone.id); r.retired++;
		}
		if (gone?.reflection && !item) continue;
		if (item === undefined) {
			item = { id: ++s.seq, target, text, status: 'candidate', by: 'digest', evidence: [], createdAt: now, updatedAt: now };
			s.items.push(item);
			r.added++;
		} else r.reinforced++;
		touched.add(item.id);
		item.evidence = [...(item.evidence ?? []), { at: now, day: dayOf(now), channelId, replySeq: evidenceSeq,
			...(ownerSource ? { ownerSource } : {}) }].slice(-12);
		item.updatedAt = now;
		if (item.status === 'candidate' && evidenceOf(item).enough) {
			item.status = autoApply ? 'active' : 'pending';
			item.activatedAt = now;
			if (autoApply) r.activated++;
		}
	}
	tidy(s, now);
	save(db, s);
	return r;
}

function tidy(s, now) {
	s.items = s.items.filter(i => current(i, now));
	const active = s.items.filter((i) => i.status === 'active').sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
	for (const i of active.slice(0, Math.max(0, active.length - MAX_ACTIVE))) { i.status = 'retired'; i.updatedAt = now; i.retiredReason = '太多了，最早的先退'; }
	// A burst of new candidates cannot silently displace an active change.
	if (s.items.length > MAX_ITEMS) {
		const drop = new Set(s.items.filter(i => i.status !== 'active')
			.sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0)).slice(0, s.items.length - MAX_ITEMS));
		s.items = s.items.filter(i => !drop.has(i));
	}
}

/** 主人在人格页或私聊工具的操作：remove / approve / clear / add / update */
export function editGrowth(db, { action, id, target, text } = {}, now = Date.now()) {
	const s = load(db);
	s.items = s.items.filter(i => current(i, now));
	const parsedId = Number(String(id ?? '').trim().replace(/^g/i, ''));
	const item = Number.isInteger(parsedId) && parsedId > 0 ? s.items.find((i) => i.id === parsedId) : undefined;
	let out = item ?? null;
	if (action === 'clear') { s.items = []; out = null; }
	else if (action === 'remove') { if (!item) throw new Error('没有这条'); s.items = s.items.filter((i) => i !== item); }
	else if (action === 'approve') { if (!item) throw new Error('没有这条'); item.status = 'active'; item.activatedAt = now; item.updatedAt = now; }
	else if (action === 'update') {
		if (!item) throw new Error('没有这条');
		const t = Array.from(String(text ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 60).join('');
		if (t.length < 2) throw new Error('写一句');
		if (INJECTION_RE.test(t)) throw new Error('内容包含不允许的指令片段');
		if (target !== undefined && target !== '') {
			if (!Object.hasOwn(GROWTH_TARGET, target)) throw new Error('类型不对');
			item.target = target;
		}
		item.text = t;
		item.status = 'active';
		item.by = 'user';
		item.updatedAt = now;
		item.activatedAt = item.activatedAt ?? now;
	} else if (action === 'add') {
		const t = Array.from(String(text ?? '').replace(/\s+/gu, ' ').trim()).slice(0, 60).join('');
		if (!Object.hasOwn(GROWTH_TARGET, target)) throw new Error('类型不对');
		if (t.length < 2) throw new Error('写一句');
		if (INJECTION_RE.test(t)) throw new Error('内容包含不允许的指令片段');
		const dup = s.items.find((i) => i.status !== 'retired' && norm(i.text) === norm(t));
		if (dup) {
			dup.text = t; dup.target = target; dup.status = 'active'; dup.by = 'user'; dup.updatedAt = now; dup.activatedAt = dup.activatedAt ?? now;
			out = dup;
		} else {
			out = { id: ++s.seq, target, text: t, status: 'active', by: 'user', evidence: [], createdAt: now, updatedAt: now, activatedAt: now };
			s.items.push(out);
		}
	} else throw new Error('不认识的操作');
	s.revision++;
	tidy(s, now);
	save(db, s);
	return out;
}

/** 每轮瞬态块：已经生效的变化（最多 5 条，新的在前） */
export function growthLines(db, masterChannelId = '') {
	const act = forPrompt(load(db).items.filter(i => visible(i, masterChannelId)));
	if (act.length === 0) return [];
	return ['[这段时间你慢慢有的变化（比设定新，冲突时按这个；遇到相关的事自然体现，别拿出来说）]', ...act.map((i) => `- ${GROWTH_TARGET[i.target]}：${i.text}`)];
}

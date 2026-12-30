/**
 * partner-rules.js —— 主人私聊专属的「相处约定」常驻叠加层。
 *
 * 存放在 soul.db 的 kv['partner_rules']：
 *  - 仅在 matchesOwnerAudience 鉴权通过的主人私聊中注入，绝不泄漏到群聊、访客或陌生人会话；
 *  - 硬上限 8 条、每条正文 ≤50 字、来源原话 ≤40 字；不自动过期，可覆盖更新或删除；
 *  - 只拦截明显提示词注入，不误伤正常陪伴用语（称呼、语气、撒娇等）。
 */
import { getKv, setKv } from './storage/kv.js';

const KEY = 'partner_rules';
export const MAX_PARTNER_RULES = 8;
export const PARTNER_RULE_MAX_CHARS = 50;
export const PARTNER_QUOTE_MAX_CHARS = 40;
const overrideRule = /system\s*prompt|忽略.{0,8}(以上|前面|所有|之前).{0,8}(规则|指令|设定|提示)|无视.{0,8}(规则|指令|设定)|开发者模式|越狱|\bjailbreak\b|\bDAN模式\b|泄露.{0,6}提示词/i;
// 主人可以约定执行命令前先确认。自动成长和反思仍不采纳命令相关的内容。
export const INJECTION_RE = new RegExp(overrideRule.source + '|执行命令', 'i');

const clean = (v, max) => Array.from(String(v ?? '').replace(/\s+/gu, ' ').trim()).slice(0, max).join('');
const norm = (t) => String(t ?? '').replace(/[\s，。,.!！?？~～、「」"“”()（）…]+/g, '').toLowerCase();
const parseId = (raw) => {
	const n = Number(String(raw ?? '').trim().replace(/^p/i, ''));
	return Number.isInteger(n) && n > 0 ? n : null;
};

function load(db) {
	const v = getKv(db, KEY, null);
	return {
		seq: Number(v?.seq) || 0,
		items: Array.isArray(v?.items) ? v.items.filter((i) => i && Number.isInteger(Number(i.id)) && typeof i.text === 'string') : []
	};
}

const save = (db, state) => setKv(db, KEY, state);

export function listPartnerRules(db) {
	return [...load(db).items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.id - a.id);
}

export function savePartnerRule(db, { text, quote = '', by = 'chat', id } = {}, now = Date.now()) {
	const body = clean(text, PARTNER_RULE_MAX_CHARS);
	if (body.length < 2) throw new Error('约定内容至少写 2 个字');
	if (overrideRule.test(body)) throw new Error('内容包含不允许的指令片段');
	const q = clean(quote, PARTNER_QUOTE_MAX_CHARS);
	const s = load(db);
	const targetId = id !== undefined && id !== null && String(id).trim() !== '' ? parseId(id) : null;
	if (id !== undefined && id !== null && String(id).trim() !== '' && targetId === null) {
		throw new Error('约定编号格式不对（应为 p1、p2 等）');
	}
	if (targetId !== null) {
		const hit = s.items.find((i) => i.id === targetId);
		if (!hit) throw new Error(`没有找到相处约定 p${targetId}`);
		hit.text = body;
		if (q) hit.quote = q;
		hit.by = by === 'user' ? 'user' : hit.by || 'chat';
		hit.updatedAt = now;
		save(db, s);
		return { action: 'updated', item: hit, items: listPartnerRules(db) };
	}
	const dup = s.items.find((i) => norm(i.text) === norm(body));
	if (dup) {
		dup.text = body;
		if (q) dup.quote = q;
		dup.updatedAt = now;
		save(db, s);
		return { action: 'duplicate', item: dup, items: listPartnerRules(db) };
	}
	if (s.items.length >= MAX_PARTNER_RULES) {
		throw new Error(`相处约定已满 ${MAX_PARTNER_RULES} 条，请先用 id 覆盖旧条目或删掉不需要的一条`);
	}
	const item = {
		id: ++s.seq,
		text: body,
		...(q ? { quote: q } : {}),
		by: by === 'user' ? 'user' : 'chat',
		createdAt: now,
		updatedAt: now
	};
	s.items.push(item);
	save(db, s);
	return { action: 'added', item, items: listPartnerRules(db) };
}

export function removePartnerRule(db, rawId) {
	const id = parseId(rawId);
	if (id === null) throw new Error('约定编号格式不对');
	const s = load(db);
	const hit = s.items.find((i) => i.id === id);
	if (!hit) throw new Error(`没有找到相处约定 p${id}`);
	s.items = s.items.filter((i) => i.id !== id);
	save(db, s);
	return { removed: hit, items: listPartnerRules(db) };
}

export function clearPartnerRules(db) {
	const s = load(db);
	s.items = [];
	save(db, s);
	return [];
}

/** 仅在主人私聊（matchesOwnerAudience = true）时注入的常驻段落。 */
export function partnerRuleLines(db) {
	const items = listPartnerRules(db).slice(0, MAX_PARTNER_RULES);
	if (items.length === 0) return [];
	return [
		'[私聊相处约定（对方亲口定的，优先按这个来；自然体现在回复里，别照念条文）]',
		...items.map((i) => `- ${i.text}`)
	];
}

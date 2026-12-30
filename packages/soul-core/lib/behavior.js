/**
 * behavior.js —— v0.9「她的习惯」（纯函数 + 小服务；网关那边的接线在 gateway-behavior.js）：
 *  - 心情影响行为：今天的基调 × 她对这个人的情绪 → 回复快慢、插话积极性、表情包 / 语音多少；
 *  - 去 AI 味：发出去之前去掉"作为 AI / 综上所述 / 希望对你有帮助 / 首先其次最后 / 好问题 / 让我们来看看"、括号里的动作描写、
 *    markdown 和自己加的说法，太长的截到句末；一段好几句就拆成几条、去掉句尾的句号；提示里也压一句说话方式；
 *  - 每个群一段「群设定」（主人写，只在那个群的上下文里出现）；
 *  - 群里冷热：潜水 → 热闹（窗口内条数 + 人数够）插话概率变高 → 她说完话冷却、慢慢恢复；
 *  - 记忆调试器、每日日记（第二天想聊的话题；可选发 QQ 空间）、每轮判断心情（默认关）。
 */
import { stripVoiceControls } from '@zhaoyue-soul/shared/voice-text';
export { stripVoiceControls, splitVoiceBlocks, normalizeVoiceParagraphs } from '@zhaoyue-soul/shared/voice-text';
import { zonedTime, roleTimeZone, dayStart, shiftDate } from './civil-time.js';
import { CHARACTER_ID } from './storage/instance.js';
import { getKv, setKv } from './storage/kv.js';
import { recentSelfBrowsed } from './media-memory.js';
// 保留旧插件入口。模型选择由会话路由单独维护。
export { qqFlash, isNonOwnerQq, defaultQqModel, fixedQqModel, chatModelsConfig, chatModelCandidates, resolveChatModel } from './chat-models.js';
import { insertMemory, getMood, setMood, relTime, hasPolarityConflict } from './soul-memory.js';
import { MOOD_STATE_GUARD } from './mood-guard.js';
import { ownerMemory, ownerPrivate, ownerScope, ownerSources, ownPrivateLine, diarySource } from './background-ownership.js';
import { recallSync, vectorRanks, excludedMemories } from './retrieval.js';

const num = (x, d, lo, hi) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const bool = (x, d) => (x === undefined || x === null ? d : x === true);
const r2 = (x) => Math.round(x * 100) / 100;
/** 「额外要删的说法」：数组或多行文字 → 去空、去重，最多 50 条、每条 ≤100 字。 */
const extraList = (x) => [...new Set((Array.isArray(x) ? x : typeof x === 'string' ? x.split('\n') : [])
	.map((l) => String(l ?? '').trim()).filter((l) => l !== '' && l.length <= 100))].slice(0, 50);

/** 设置里的 behavior → 规整后的参数。 */
export function behaviorConfig(raw) {
	const v = raw ?? {};
	const o = v.outFilter ?? {}; const f = v.forward ?? {}; const ht = v.heat ?? {}; const ia = v.interactions ?? {}; const tm = v.turnMood ?? {}; const d = v.diary ?? {};
	const ack = typeof v.slowToolAckText === 'string' ? v.slowToolAckText.trim().replace(/\s+/g, ' ') : '';
	const delay = Number(v.slowToolAckMs ?? 6000);
	return {
		moodAffects: bool(v.moodAffects, true),
		toolProgress: bool(v.toolProgress, true),
		slowToolAck: bool(v.slowToolAck, true),
		slowToolAckMs: Number.isFinite(delay) && delay >= 0 ? Math.min(Math.floor(delay), 2_147_483_647) : 6000,
		slowToolAckText: ack.slice(0, 120).replace(/[\uD800-\uDBFF]$/, '') || '等我查一下~',
		outFilter: { enabled: bool(o.enabled, true), maxChars: Math.floor(num(o.maxChars, 300, 60, 2000)), split: bool(o.split, true), extra: extraList(o.extra) },
		forward: {
			enabled: bool(f.enabled, true),
			maxDepth: Math.floor(num(f.maxDepth, 4, 1, 6)),
			maxNodes: Math.floor(num(f.maxNodes, 500, 1, 2000))
		},
		heat: {
			enabled: bool(ht.enabled, true), windowSec: num(ht.windowSec, 120, 30, 900), hotCount: Math.floor(num(ht.hotCount, 6, 3, 50)),
			hotSpeakers: Math.floor(num(ht.hotSpeakers, 3, 1, 20)), boost: num(ht.boost, 1.8, 1, 5), coolMinutes: num(ht.coolMinutes, 20, 0, 240)
		},
		interactions: {
			pokeBack: bool(ia.pokeBack, true), pokeBackChance: num(ia.pokeBackChance, 0.5, 0, 1),
			react: bool(ia.react, false), reactChance: num(ia.reactChance, 0.3, 0, 1), typing: bool(ia.typing, true)
		},
		turnMood: { enabled: bool(tm.enabled, false), minConfidence: num(tm.minConfidence, 0.7, 0, 1) },
		diary: { enabled: bool(d.enabled, true), hour: Math.floor(num(d.hour, 23, 18, 23)), qzone: bool(d.qzone, false) }
	};
}

// ───────────────────────── 心情 → 行为 ─────────────────────────

/** [回复慢多少, 插话积极性, 表情包, 语音, 给她的提示] */
const TONE_FX = { 元气: [0.8, 1.3, 1.3, 1.2, '今天挺有精神'], 慵懒: [1.35, 0.6, 0.8, 0.7, '今天懒洋洋的'] };
const MOOD_FX = {
	开心: [0.85, 1.3, 1.4, 1.2, '心情不错'],
	感动: [1, 1.1, 1.2, 1.1, '心里暖暖的'],
	想念: [0.7, 1.2, 1.1, 1.3, '有点想对方'],
	担心: [0.9, 1, 0.7, 1, '有点担心对方'],
	委屈: [1.4, 0.5, 0.5, 0.6, '有点委屈'],
	生气: [1.7, 0.3, 0.3, 0.4, '在生气'],
	失落: [1.4, 0.6, 0.6, 0.7, '有点失落']
};
export const NEUTRAL_MOOD = Object.freeze({ delay: 1, interject: 1, sticker: 1, voice: 1, tone: '', mood: '', hint: '' });

/** 今天的基调 + 她对这个人的情绪（getMood 的结果，强度 level 1~3）→ 行为倍率。 */
export function moodProfile({ tone = '', mood = null } = {}) {
	const t = TONE_FX[tone];
	let [d, i, s, v] = t ?? [1, 1, 1, 1];
	const hints = t ? [t[4]] : [];
	const fx = mood ? MOOD_FX[mood.label] : undefined;
	if (fx) {
		const k = Math.min(1, Math.max(0.3, Number(mood.level ?? 2) / 2));
		d *= 1 + (fx[0] - 1) * k; i *= 1 + (fx[1] - 1) * k; s *= 1 + (fx[2] - 1) * k; v *= 1 + (fx[3] - 1) * k;
		hints.push(fx[4]);
	}
	return { delay: r2(d), interject: r2(i), sticker: r2(s), voice: r2(v), tone: t ? tone : '', mood: fx ? mood.label : '', hint: hints.join('，') };
}

/** 心情不好 / 懒的时候，第一条之前多等一会儿（最多 6 秒）。 */
export function firstDelayMs(profile, random = Math.random) {
	const d = Number(profile?.delay ?? 1);
	if (!(d > 1.05)) return 0;
	return Math.round(Math.min(6000, (d - 1) * 5000 * (0.7 + random() * 0.6)));
}

// ───────────────────────── 去 AI 味 ─────────────────────────

const AI_PHRASES = [
	[/(?:作为|身为)(?:一个|一名|一款)?\s*(?:AI|ai|人工智能|语言模型|大模型|AI\s*助手|智能助手|虚拟助手|聊天机器人)[^，。,.!！?？\n]*[，,]?\s*/g, 'AI 自称'],
	// 「你怀疑我是AI」「谁说我是AI」「我是AI吗」是在吐槽 / 反问，不是自称
	[/(?<!(?:怀疑|以为|觉得|当|说|问|猜|认为|觉着|嫌)[^，。,.!！?？\n]{0,3})我(?:只)?是(?:一个|一名|一款|个)?\s*(?:AI|ai|人工智能|语言模型|大模型|AI\s*助手|智能助手|聊天机器人)(?!\s*(?:吗|嘛|么|？|\?|的话))[^，。,.!！?？\n]*[，,。.!！]?\s*/g, 'AI 自称'],
	[/(?:希望|但愿)(?:以上|这些|我的)?(?:回答|内容|建议|信息|解释)?(?:能|可以)?(?:对你|对您)?有(?:所)?帮助[^。！!\n]*[。！!～~]?/g, '客套收尾'],
	[/(?:如果|若)(?:你|您)(?:还)?有(?:任何|其他|别的)?(?:问题|疑问|需要)[^。！!\n]*[。！!～~]?/g, '客套收尾'],
	[/(?:综上所述|总而言之|总的来说|总结一下|简而言之)[，,：:]?\s*/g, '总结腔'],
	[/(?:请注意|需要注意的是|值得注意的是)[，,：:]\s*/g, '说明书腔'],
	// 下面几条参考 Humanizer-zh（github.com/op7418/Humanizer-zh）里聊天场景用得上的
	[/^[ \t]*(?:好问题|问得好|这是(?:一个|个)(?:很|非常)?好(?:的)?问题)[！!，,。.～~]*[ \t]*/gm, '客服腔'],
	[/我(?:完全|非常|很)?(?:能够|能|可以)?理解你(?:现在)?的(?:感受|心情)[，,。！!]?\s*/g, '客服腔'],
	[/(?:接下来|下面)?让我们(?:一起)?(?:来)?(?:看看|看一下|聊聊|分析一下|深入(?:探讨|了解)?)[^，。！？!?：:\n]{0,15}[：:，,。！!]\s*/g, '起手铺垫'],
	[/^[ \t]*(?:以下是|下面是)[^，。！？!?\n]{0,20}[：:][ \t]*/gm, '起手铺垫'],
	[/(?:有(?:任何|什么|其他|别的)?(?:问题|疑问|需要)(?:的话)?[，,]?\s*)?欢迎随时[^。！!\n]*[。！!～~]?/g, '客套收尾'],
	[/有(?:任何|什么|其他|别的)?(?:问题|疑问|需要)(?:的话)?[，,]?\s*(?:随时|尽管)(?:找我|告诉我|问我|联系我|跟我说)[^。！!\n]*[。！!～~]?/g, '客套收尾']
];

// 括号 / 星号里的动作神态描写（"（揉了揉眼睛）""*歪头*"）：AI 角色扮演味最重的一种（MaiBot 发出去前也会删括号）。
// 只删像动作描写的：≥4 个汉字、汉字占大头、以动作词开头，或者带"了 / 着"又不是在说"我 / 你"的事。
// "（笑）（小声）（bushi）（逃）"这种网上常见的短括号、颜文字、带数字英文的补充说明都不动。
const ACTION_HEAD = /^她?(?:轻轻|微微|默默|悄悄|偷偷|慢慢|缓缓|小声地?|低声|歪|眨|揉|摸|拍|笑|叹|挠|托|抱|蹭|戳|探|翻|撇|嘟|鼓|眯|伸|扭|撅|捂|捏|晃|摇|点了点|点点|低下|抬起|抬头|低头|转身|转过|凑|靠|躺|趴|打了个|打个|吐了吐|吐吐|咬|舔|皱|瞪|红着|脸红|脸一红|耳朵|尾巴|双手|一边|眼睛|眼神|声音|嘴角|嘟囔|嘀咕|扶额|捂脸|叉腰|耸肩|摊手|托腮)/;
function looksLikeAction(inner, names) {
	const s = String(inner ?? '').trim();
	const han = (s.match(/[\u4e00-\u9fff]/g) ?? []).length;
	if (han < 4 || han < [...s].length * 0.7) return false;
	return ACTION_HEAD.test(s) || names.some(name => s.startsWith(name) && ACTION_HEAD.test(s.slice(name.length))) ||
		(/[了着]/.test(s) && !/[我你]/.test(s));
}
const PAREN_RE = /[（(]([^（）()\n]{1,40})[）)]/g;
const STAR_RE = /(?<![*\w])\*([^*\n]{1,40})\*(?![*\w])/g;

/** 「额外要删的说法」→ 正则（/…/ 当正则写，别的按字面）；写错的正则跳过。 */
function extraRegexps(extra) {
	const out = [];
	for (const line of Array.isArray(extra) ? extra : []) {
		const m = /^\/(.+)\/([imsu]*)$/.exec(line);
		try {
			out.push(m ? new RegExp(m[1], `${m[2]}g`) : new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'));
		} catch { /* 写错的正则：跳过 */ }
	}
	return out;
}
const ORDINAL_RE = /(?:^|[。！？!?\n，,]\s*)(首先|其次|然后|再次|最后|第一|第二|第三)[，,、：:]\s*/g;

/**
 * 群消息给模型看的格式是"昵称：内容"，模型有时照猫画虎，回复里每段前面带上自己的名字（"鱼：…"）。
 * 每行开头的「自己的名字 + 冒号」去掉（名字 ≤12 字；对方的名字不动）。
 */
export function stripSelfName(text, names = []) {
	const list = [...new Set(names.map((n) => String(n ?? '').trim()).filter((n) => n !== '' && [...n].length <= 12))];
	if (list.length === 0) return String(text ?? '');
	const esc = list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
	return String(text ?? '').replace(new RegExp(`^([ \\t]*)(?:${esc})[ \\t]*[:：][ \\t]*`, 'gm'), '$1');
}

/**
 * 各家模型模板的控制符（<tool_response> / <think> / <|im_end|> …）。
 * 适配层偶尔剥不干净，混进正文就直接发到 QQ 上了（v0.15.1 真实翻车现场：
 * 一条回复里夹着好几个 </tool_response>，正文还整段复读）。发出去之前在这里兜底：
 * 成对的去掉整块；落单的去掉标签本身；未闭合的 <think> 开头到结尾整段丢（全是没写完的思考）。
 */
const MODEL_TAG_NAMES = 'think|thinking|reasoning|tool_call|tool_response|function_call|function_response|function|parameter';
// 从最内层同名块由内向外剥除，防止嵌套 <think>…<think>…</think>隐藏</think> 提前闭合漏出隐藏草稿
const TAG_BLOCK_RE = new RegExp(`<(${MODEL_TAG_NAMES})\\b[^>]*>(?:(?!<\\1\\b)[\\s\\S])*?<\\/\\1\\s*>`, 'gi');
const TAG_OPEN_THINK_RE = new RegExp(`<(?:think|thinking|reasoning)\\b[^>]*>[\\s\\S]*$`, 'i');
const TAG_STRAY_RE = new RegExp(`<\\/?(?:${MODEL_TAG_NAMES})\\b[^>]*>`, 'gi');
const SPECIAL_TOKEN_RE = /<\|[^|>\n]{1,40}\|>/g;

/** 剥掉漏进正文的模型模板标签：返回 { text, changed }。 */
export function stripModelTags(input) {
	const raw = String(input ?? '');
	let t = raw;
	// 成对块整块删；可能连着好几个，循环到稳定（限轮数防呆）
	for (let i = 0; i < 8; i++) {
		const next = t.replace(TAG_BLOCK_RE, '');
		if (next === t) break;
		t = next;
	}
	// 未闭合的思考块：开标签之后全是没写完的思考，整段丢
	t = t.replace(TAG_OPEN_THINK_RE, '');
	// 落单的标签、<|im_start|> 这类特殊符：只删标签本身，正文留着
	t = t.replace(TAG_STRAY_RE, '').replace(SPECIAL_TOKEN_RE, '');
	// changed 只在真剥到标签 / 特殊符时为 true（空白规整不算，免得动态面板留噪音）
	const hadTags = raw.replace(TAG_BLOCK_RE, '').replace(TAG_OPEN_THINK_RE, '').replace(TAG_STRAY_RE, '').replace(SPECIAL_TOKEN_RE, '') !== raw;
	// 删完留下的空行 / 空白残渣
	t = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^[ \t]+$/gm, '').trim();
	return { text: t, changed: hadTags };
}

/** 规整化（比"是不是同一句换了个说法"用）：去空白和标点、转小写。 */
const normPara = (s) => String(s ?? '').toLowerCase()
	.replace(/[\s。，、！？!?～~…·,.:;:""'“”‘’「」『』()（）【】\[\]*#\-—|]/g, '');

/** 两段规整化文字像不像（0..1）：字符二元组 Dice 系数。 */
function bigramDice(a, b) {
	if (a === b) return 1;
	if (a.length < 2 || b.length < 2) return 0;
	const grams = (s) => {
		const m = new Map();
		for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) ?? 0) + 1); }
		return m;
	};
	const ga = grams(a);
	let inter = 0;
	for (const [g, n] of grams(b)) inter += Math.min(n, ga.get(g) ?? 0);
	return (2 * inter) / ((a.length - 1) + (b.length - 1));
}

/**
 * 单段内整句复读折叠：
 *  1. 相邻两句归一化后相等或 bigramDice >= 0.9 → 只留一句；
 *  2. 无句末标点直接拼接的 A A（归一化后恰好对半且半长 >= 8）→ 折半，避免误伤「好好 / 嗯嗯 / 知道了知道了」。
 */
export function collapseInnerRepeat(para) {
	const raw = String(para ?? '');
	if (raw === '') return raw;
	const parts = raw.split(/([。！？!?；;])/);
	const sentences = [];
	for (let k = 0; k < parts.length; k += 2) {
		const body = parts[k];
		const end = parts[k + 1] ?? '';
		if (body === '' && end === '') continue;
		sentences.push(body + end);
	}
	if (sentences.length >= 2) {
		const kept = [];
		for (const s of sentences) {
			const prev = kept[kept.length - 1];
			if (prev !== undefined) {
				const a = normPara(prev);
				const b = normPara(s);
				if (a !== '' && b !== '' && !hasPolarityConflict(prev, s) && (a === b || bigramDice(a, b) >= 0.9)) continue;
			}
			kept.push(s);
		}
		if (kept.length < sentences.length) return kept.join('');
	}
	const n = normPara(raw);
	const chars = [...n];
	const half = chars.length / 2;
	if (half >= 8 && chars.length % 2 === 0) {
		const head = chars.slice(0, half).join('');
		if (head === chars.slice(half).join('')) {
			let count = 0;
			const rawChars = [...raw];
			for (let k = rawChars.length - 1; k >= 0; k--) {
				if (normPara(rawChars[k]) !== '') count++;
				if (count === half) return rawChars.slice(0, k).join('');
			}
		}
	}
	return raw;
}

/**
 * 模型复读兜底：先做段内整句复读折叠，再做跨段去重（换个说法也算），只留第一份。
 * 规整化后 ≥12 字才按相似度 ≥0.75 算重复；3~11 字的短段只有一字不差才算。
 * 没有重复时原文原样返回（不动格式）。返回 { text, dropped, folded }。
 */
export function dedupeParagraphs(input, { threshold = 0.75, minLen = 12, exactLen = 3 } = {}) {
	const raw = String(input ?? '');
	let folded = 0;
	const paras = raw.split(/\n{2,}/).map((p) => {
		const c = collapseInnerRepeat(p);
		if (c !== p) folded++;
		return c;
	});
	const out = [];
	const seen = [];
	let dropped = 0;
	for (const p of paras) {
		const n = normPara(p);
		const len = [...n].length;
		const dup = len >= minLen
			? seen.some((k) => !hasPolarityConflict(k.raw, p) && bigramDice(k.norm, n) >= threshold)
			: len >= exactLen && seen.some((k) => k.norm === n);
		if (dup) { dropped++; continue; }
		seen.push({ norm: n, raw: p });
		out.push(p);
	}
	if (dropped === 0 && folded === 0) return { text: raw, dropped: 0, folded: 0 };
	return { text: out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim(), dropped, folded };
}

/** 一段文字里链接的位置（[起, 止)）：切段时链接里不切。 */
function urlSpans(chars) {
	const spans = [];
	for (let i = 0; i < chars.length; i++) {
		const head = chars.slice(i, i + 8).join('').toLowerCase();
		if (!head.startsWith('http://') && !head.startsWith('https://')) continue;
		let j = i;
		while (j < chars.length && !/\s/.test(chars[j])) j++;
		spans.push([i, j]);
		i = j;
	}
	return spans;
}

/**
 * 按分隔符切段，返回原文片段（拼回去还是原文）：引号 / 括号 / [标记] / 链接里不切。
 * 判据跟 sentenceRanges 一样，区别是保留原文（不 trim），拼回去不丢空白。
 */
function splitKeep(p, isDelim) {
	const chars = [...p];
	const urls = urlSpans(chars);
	const inUrl = (i) => urls.some(([a, b]) => i >= a && i < b);
	const out = [];
	let start = 0; let depth = 0; let ascii = false;
	for (let i = 0; i < chars.length; i++) {
		const c = chars[i];
		if (c === '"') { ascii = !ascii; continue; }
		if (c === '[') { depth++; continue; }
		if (c === ']') { depth = Math.max(0, depth - 1); continue; }
		if (OPENERS[c]) { depth++; continue; }
		if (CLOSERS.has(c)) { depth = Math.max(0, depth - 1); continue; }
		if (depth > 0 || ascii || !isDelim.test(c) || inUrl(i)) continue;
		let j = i;
		while (j + 1 < chars.length && isDelim.test(chars[j + 1]) && !inUrl(j + 1)) j++;
		out.push(chars.slice(start, j + 1).join(''));
		start = j + 1; i = j;
	}
	if (start < chars.length) out.push(chars.slice(start).join(''));
	return out.filter((x) => x.trim() !== '');
}

/** 把几段均匀并成 n 组（和 splitChat 里的分组一个算法）。 */
function groupEven(list, n, sep = '') {
	const total = list.length;
	if (total === 0) return [];
	const count = Math.max(1, Math.min(Math.max(1, n), total));
	const out = [];
	let i = 0;
	for (let g = 0; g < count; g++) {
		const size = Math.ceil((total - i) / (count - g));
		out.push(list.slice(i, i + size).join(sep));
		i += size;
	}
	return out;
}

const COMMA_DELIM = /[，,；;]/;

/**
 * 没空格的长段（中文）：先按句末标点拆，没有句末标点再按逗号 / 分号拆；拆不动返回 []。
 * 每截至少 8 字；拆不干净就不动（宁可留一堵墙，也不要拆出半句话）。
 */
function splitLongByPunct(t, { maxLen = 60, maxParts = 3 } = {}) {
	const total = [...t].length;
	const n = Math.min(maxParts, Math.max(2, Math.ceil(total / maxLen)));
	// 先按句末标点（sentenceRanges 的判据：引号 / 括号里不断）
	if (sentenceRanges(t).length >= 2) {
		const slices = splitKeep(t, END_PUNCT);
		if (slices.length >= 2) {
			const groups = groupEven(slices, n);
			if (groups.length > 1) return groups;
		}
	}
	// 没有句末标点：退到逗号 / 分号
	const segs = splitKeep(t, COMMA_DELIM);
	if (segs.length >= 2) {
		const groups = groupEven(segs, n);
		if (groups.length > 1 && groups.every((g) => [...g.trim()].length >= 8)) return groups;
	}
	return [];
}

/**
 * 超长单段兜底：模型偶尔把整条回复挤成一段还不带空行（人设又不用标点，
 * 按句末标点拆条也拆不动），到 QQ 上就成了一堵长消息。这里把超过 maxLen 字的
 * 单行段匀着拆成几截（最多 maxParts 截），截之间空一行（发送端按空行拆条）：
 * 有空格先按空格拆（英文 / 空格分隔的段），空格拆不动（只拆出 1 截 / 还有一截超长）
 * 或者压根没空格的中文长段，按句末标点 → 逗号 / 分号拆（引号、括号、[标记]、链接里不断）。
 * 多行的段、[语音] 段、拆不动的段不动。返回 { text, changed, parts }，parts 是多拆出来的条数。
 */
export function splitLongParagraphs(input, { maxLen = 100, maxParts = 3, maxTotal = Infinity } = {}) {
	const raw = String(input ?? '');
	const paras = raw.split(/\n{2,}/);
	const initialCount = paras.filter((p) => p.trim() !== '').length;
	let budget = Number.isFinite(maxTotal) ? Math.max(0, maxTotal - initialCount) : Infinity;
	const out = [];
	let changed = false;
	let parts = 0;
	for (const p of paras) {
		const t = p.trim();
		if (t === '' || t.includes('\n') || /^\[语音\]/.test(t) || [...t].length <= maxLen || budget <= 0) { out.push(p); continue; }
		const total = [...t].length;
		const limit = Math.min(maxParts, 1 + budget);
		const n = Math.min(limit, Math.max(2, Math.ceil(total / maxLen)));
		let chunks = [];
		// 含中文且有常规标点时绝不按空格切（避免中英文混排的盘古空格把一句劈成两条）；
		// 仅纯英文或无标点空格流才优先按空格匀着拆。
		const hasCjk = /[\u4e00-\u9fff]/.test(t);
		const hasCjkPunct = /[。！？!?，,；;…～~]/.test(t);
		if (t.includes(' ') && !(hasCjk && hasCjkPunct)) {
			const words = t.split(/ +/).filter((w) => w !== '');
			if (words.length >= 2) {
				const target = Math.ceil(total / n) + 2; // 留点余量，别让最后一个词溢出成多余的一截
				const greedy = [];
				let cur = words[0];
				for (const w of words.slice(1)) {
					const joined = cur + ' ' + w;
					if ([...joined].length <= target) cur = joined;
					else { greedy.push(cur); cur = w; }
				}
				greedy.push(cur);
				// 贪心拆出来太多截时，相邻的均匀并回去，并到 n 截
				chunks = greedy.length > n ? groupEven(greedy, n, ' ') : greedy;
				// 只拆出 1 截 / 还有一截超长：空格拆不动，退回按标点拆
				if (chunks.length < 2 || chunks.some((c) => [...c].length > maxLen)) chunks = [];
			}
		}
		if (chunks.length < 2) chunks = splitLongByPunct(t, { maxLen, maxParts: limit });
		if (chunks.length > 1) {
			changed = true;
			parts += chunks.length - 1;
			if (Number.isFinite(budget)) budget -= chunks.length - 1;
			out.push(...chunks);
		} else out.push(p);
	}
	if (!changed) return { text: raw, changed: false, parts: 0 };
	return { text: out.join('\n\n'), changed: true, parts };
}

/** "最近发过的话"的规整化：去掉 [语音] 标记再规整，跨条复读的判定和记录共用。 */
export function normSentText(s) {
	return normPara(String(s ?? '').replace(/\[语音\]/g, ''));
}

/** 主人明确让她再说一遍（"没看清""复述一下"）：这轮允许复读。 */
const REPEAT_ASK_RE = /再说一?遍|再说一次|再说下|再发一?遍|再发一次|重发一?下|重发|刚才说(了)?什么|刚才说啥|刚说的啥|你刚说|重说|复述|没看清|没听清|没看到|被刷走|上面那条|上一条/;

/**
 * 跨条复读守卫（纯逻辑）：模型遇到相近的输入时偶尔把自己上一条消息一字不差地再发一遍
 * （2026-11-06 QQ 真实翻车：同一段内容隔 17 秒 / 43 秒各发了一次）。
 * history: [{ at, norm, stale? }]（最近发出去的，norm 已规整化；stale = 这条之后又来了新的实质用户输入）；
 * paragraphs 里规整化后 ≥ minLen 字、且跟窗口 windowMs 内某条重复的，返回它们的下标：
 *  - 一字不差：永远算重复；
 *  - 没有新输入（!stale）：像到 freshThreshold（0.80）就算，同一轮里换个说法复读也拦；
 *  - 有新输入之后（stale）：只有近逐字照抄（≥ staleThreshold 0.95）才算，正常呼应不误杀。
 * 短句允许重复（"哈哈哈哈"这种不该误杀）；主人自己让她再说一遍时放行。
 */
export function findRepeatedParagraphs(history, paragraphs, { now = Date.now(), windowMs = 300000, minLen = 12, userText = '', freshThreshold = 0.80, staleThreshold = 0.95 } = {}) {
	if (userText && REPEAT_ASK_RE.test(String(userText))) return [];
	const recent = (Array.isArray(history) ? history : [])
		.filter((h) => now - Number(h?.at ?? 0) <= windowMs)
		.map((h) => ({ norm: String(h?.norm ?? ''), raw: String(h?.raw ?? h?.norm ?? ''), stale: h?.stale === true }));
	const dups = [];
	(Array.isArray(paragraphs) ? paragraphs : []).forEach((p, i) => {
		const n = normSentText(p);
		if ([...n].length < minLen) return;
		const dup = recent.some((h) => !hasPolarityConflict(h.raw, p) && (
			h.norm === n
			|| (!h.stale && bigramDice(h.norm, n) >= freshThreshold)
			|| (h.stale && bigramDice(h.norm, n) >= staleThreshold)
		));
		if (dup) dups.push(i);
	});
	return dups;
}

/**
 * 去 AI 味（只改写 / 删 / 截短，不撤回）：返回 { text, changes }。
 * 改完变成空的（整段都是套话 / AI 自称）返回空字符串，调用方这轮就不发。
 */
export function deAi(input, { maxChars = 300, extra = [], names = [] } = {}) {
	const changes = new Set();
	let t = String(input ?? '');
	const before = t;
	// markdown
	t = t.replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
		.replace(/^\s{0,3}#{1,6}\s+/gm, '')
		.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1')
		.replace(/^\s*>\s?/gm, '')
		.replace(/^\s*[-*•]\s+/gm, '').replace(/^\s*\d{1,2}[.、)]\s+/gm, '')
		// 链接留着（分享视频要靠它），只去掉 markdown 壳
		.replace(/(?<!!)\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, txt, url) => (txt.trim() === url ? url : `${txt} ${url}`))
		.replace(/^\s*\|?\s*:?-{3,}.*$/gm, '')
		.replace(/^\s*\|(.+)\|\s*$/gm, (_, row) => row.split('|').map((c) => c.trim()).filter(Boolean).join('，'))
		.replace(/`([^`\n]+)`/g, '$1');
	if (t !== before) changes.add('markdown');
	// 动作描写：括号里的整个删；星号里的像动作就删，不像就只去掉星号
	{
		const next = t.replace(PAREN_RE, (m, inner) => (looksLikeAction(inner, names) ? '' : m))
			.replace(STAR_RE, (m, inner) => (looksLikeAction(inner, names) ? '' : inner));
		if (next !== t) {
			if (next.replace(STAR_RE, '$1') !== t.replace(STAR_RE, '$1')) changes.add('动作描写');
			else changes.add('markdown');
			t = next;
		}
	}
	for (const [re, label] of AI_PHRASES) {
		const next = t.replace(re, '');
		if (next !== t) { changes.add(label); t = next; }
	}
	for (const re of extraRegexps(extra)) {
		const next = t.replace(re, '');
		if (next !== t) { changes.add('自定义'); t = next; }
	}
	// 破折号当万能连接（一条里 ≥2 个）：换成逗号；只有一个的不动
	if ((t.match(/——/g) ?? []).length >= 2) {
		t = t.replace(/\s*——+\s*/g, '，');
		changes.add('破折号');
	}
	// 删完留下的标点残渣：开头的逗号、连着的逗号、逗号后面紧跟句末标点
	t = t.replace(/[，,]\s*(?=[，,。！？!?～~…])/g, '').replace(/[ \t]{2,}/g, ' ');
	const ordinals = t.match(ORDINAL_RE) ?? [];
	if (ordinals.length >= 2) {
		t = t.replace(ORDINAL_RE, (m, w) => m.slice(0, m.indexOf(w)));
		changes.add('首先其次');
	}
	t = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^[，,、 \t]+/gm, '').trim();
	// 整段都是套话 / AI 自称：这条不发（调用方当成 [不回]）
	if (t.replace(/\s/g, '') === '') return { text: '', changes: [...changes, '整段都是套话'] };
	// 太长：按段累计，超了就截到最后一个句末
	const plain = (s) => [...s.replace(/^\s*\[语音\]\s*/gm, '')].length;
	if (plain(t) > maxChars) {
		const paras = t.split(/\n{2,}/);
		const out = [];
		let used = 0;
		for (const p of paras) {
			const n = plain(p);
			if (used + n <= maxChars) { out.push(p); used += n; continue; }
			const room = maxChars - used;
			if (room >= 20) {
				const cut = [...p].slice(0, room).join('');
				const m = cut.match(/^[\s\S]*[。！？!?～~…]/);
				const piece = m ? m[0] : '';
				if (piece.length >= 10) out.push(piece);
			}
			break;
		}
		if (out.length === 0) out.push([...paras[0]].slice(0, maxChars).join('').replace(/[，,、；;：:]?$/, '…'));
		t = out.join('\n\n');
		changes.add('太长截短');
	}
	return { text: t, changes: [...changes] };
}

// ───────────────────────── 拆成几条 ─────────────────────────

const OPENERS = { '「': '」', '『': '』', '“': '”', '‘': '’', '（': '）', '(': ')', '《': '》', '【': '】' };
const CLOSERS = new Set(Object.values(OPENERS));
const END_PUNCT = /[。！？!?～~…]/;

/** 一段话 → 句子的 [起, 止) 位置；引号 / 括号里不断。 */
function sentenceRanges(p) {
	const chars = [...p];
	const out = [];
	let start = 0; let depth = 0; let ascii = false;
	for (let i = 0; i < chars.length; i++) {
		const c = chars[i];
		if (c === '"') { ascii = !ascii; continue; }
		if (OPENERS[c]) { depth++; continue; }
		if (CLOSERS.has(c)) { depth = Math.max(0, depth - 1); continue; }
		if (depth > 0 || ascii || !END_PUNCT.test(c)) continue;
		let j = i;
		while (j + 1 < chars.length && END_PUNCT.test(chars[j + 1])) j++;
		out.push([start, j + 1]);
		start = j + 1; i = j;
	}
	if (chars.slice(start).join('').trim() !== '') out.push([start, chars.length]);
	return out.map(([a, b]) => chars.slice(a, b).join('').trim()).filter((x) => x !== '');
}

/** 去掉句尾单独的一个"。"（"。。。"、"…"、问号感叹号都留着）。 */
const dropDot = (s) => s.replace(/(?<![。.])。$/, '');

/**
 * 段落数量封顶（支持纯字符串或 `{ kind: 'text'|'voice', text, script? }` 结构化项）：
 * 优先合并靠后的相邻纯文字段，保持原始顺序并避免把 `[语音]` 段拼进普通文字气泡导致标签泄漏；
 * 无相邻纯文字段可合并时再从末尾合并，并剥掉被并入段上的语音控制标记。
 */
export function capParagraphs(paragraphs, max = 5, { degradeVoice, joiner = '\n\n', mergeText } = {}) {
	const list = Array.isArray(paragraphs) ? [...paragraphs] : [];
	if (list.length <= max) return list;
	const structured = list.some((x) => x !== null && typeof x === 'object');
	const isVoice = (p) => (structured ? p?.kind === 'voice' : /^[^\S\r\n]*\[语音\]/u.test(String(p ?? '')));
	const toPlain = (p) => {
		if (structured) {
			if (p?.kind === 'voice') {
				if (typeof degradeVoice === 'function') return String(degradeVoice(p) ?? '').trim();
				return stripVoiceControls(p.text ?? p.script ?? '');
			}
			return String(p?.text ?? '').trim();
		}
		const s = String(p ?? '');
		if (!isVoice(s)) return s.trim();
		if (typeof degradeVoice === 'function') return String(degradeVoice(s) ?? '').trim();
		return stripVoiceControls(s);
	};
	while (list.length > max) {
		let idx = -1;
		for (let i = list.length - 2; i >= 0; i--) {
			if (!isVoice(list[i]) && !isVoice(list[i + 1])) { idx = i; break; }
		}
		if (idx < 0) idx = list.length - 2;
		const pair = list.slice(idx, idx + 2);
		const text = pair.map(toPlain).filter(Boolean).join(joiner);
		list.splice(idx, 2, structured ? mergeText?.(text, pair) ?? { kind: 'text', text } : text);
	}
	return list;
}

/**
 * 像打字的人那样一句一发（参考 MaiBot / AstrBot 的分段回复）：一段里好几句就按句末标点拆成几条，
 * 句尾的"。"去掉。引号 / 括号里不拆；[语音] 段、多行的段不拆；一段最多 maxPer 条、整条回复最多 maxTotal 条；
 * 相邻的句子随机并回去（越短越容易并），每次拆法不一样。返回 { text, changes }（段之间空一行）。
 */
export function splitChat(input, { maxPer = 3, maxTotal = 5, random = Math.random } = {}) {
	const paras = String(input ?? '').split(/\n{2,}/).map((p) => p.trim()).filter((p) => p !== '');
	let budget = Math.max(0, maxTotal - paras.length); // 还能多出来几条
	let splitCount = 0;
	const out = [];
	for (const p of paras) {
		if (/^\[语音\]/.test(p) || p.includes('\n')) { out.push(p); continue; }
		let parts = sentenceRanges(p);
		const len = [...p].length;
		if (parts.length >= 2 && budget > 0) {
			const mergeChance = len < 12 ? 0.8 : len < 32 ? 0.4 : 0.3;
			const merged = [parts[0]];
			for (const s of parts.slice(1)) {
				if (random() < mergeChance) merged[merged.length - 1] += s;
				else merged.push(s);
			}
			// 太多：均匀并成 limit 组
			const limit = Math.min(maxPer, 1 + budget);
			if (merged.length > limit) {
				const groups = [];
				let i = 0;
				for (let g = 0; g < limit; g++) {
					const size = Math.ceil((merged.length - i) / (limit - g));
					groups.push(merged.slice(i, i + size).join(''));
					i += size;
				}
				parts = groups;
			} else parts = merged;
		} else parts = [p];
		if (parts.length > 1) { splitCount += parts.length - 1; budget -= parts.length - 1; }
		out.push(...parts.map(dropDot).filter((x) => x.trim() !== ''));
	}
	return { text: out.join('\n\n'), changes: splitCount > 0 ? [`拆成 ${out.length} 条`] : [] };
}

// ───────────────────────── 群设定 / 冷热 ─────────────────────────

const NOTES_KEY = 'group.notes';
export function groupNotes(db) { return getKv(db, NOTES_KEY, {}) ?? {}; }
function groupNote(db, groupId) { return String(groupNotes(db)[String(groupId)]?.text ?? ''); }
export function setGroupNote(db, groupId, text, now = Date.now()) {
	const all = groupNotes(db);
	const t = String(text ?? '').trim().slice(0, 500);
	if (t === '') delete all[String(groupId)]; else all[String(groupId)] = { text: t, updatedAt: now };
	setKv(db, NOTES_KEY, all);
	return t;
}

/** 群里的冷热：最近一段时间的条数 / 人数 + 她上次说话的时间。 */
export class GroupHeat {
	constructor() { this.msgs = new Map(); }
	observe(channelId, userId, now = Date.now()) {
		const list = (this.msgs.get(channelId) ?? []).filter((x) => now - x.t < 15 * 60_000);
		list.push({ t: now, u: String(userId) });
		this.msgs.set(channelId, list.slice(-200));
	}
	state(channelId, cfg, lastSpoke = 0, now = Date.now()) {
		const list = (this.msgs.get(channelId) ?? []).filter((x) => now - x.t < cfg.windowSec * 1000);
		const speakers = new Set(list.map((x) => x.u)).size;
		const base = { count: list.length, speakers };
		const since = lastSpoke > 0 ? now - lastSpoke : Infinity;
		if (cfg.coolMinutes > 0 && since < cfg.coolMinutes * 60_000) {
			return { ...base, state: 'cooling', label: '刚说过话，冷却中', factor: r2(0.2 + 0.8 * since / (cfg.coolMinutes * 60_000)) };
		}
		if (list.length >= cfg.hotCount && speakers >= cfg.hotSpeakers) return { ...base, state: 'hot', label: '群里正热闹', factor: cfg.boost };
		return { ...base, state: 'diving', label: list.length === 0 ? '群里没人说话' : '潜水中', factor: 1 };
	}
}

// ───────────────────────── 每轮判断心情（默认关）─────────────────────────

const MOODS = ['开心', '感动', '想念', '担心', '委屈', '生气', '失落'];

/** 把模型常犯的 JSON 毛病修一下：字符串里直接换行、没转义的英文引号。 */
function repairJson(src) {
	let out = '';
	let inStr = false;
	for (let i = 0; i < src.length; i++) {
		const c = src[i];
		if (!inStr) { out += c; if (c === '"') inStr = true; continue; }
		if (c === '\\') { out += c + (src[i + 1] ?? ''); i++; continue; }
		if (c === '"') {
			// 后面紧跟 , } ] : 才算字符串结束，否则是正文里的引号
			const rest = src.slice(i + 1).match(/^\s*(.)/);
			if (!rest || /[,}\]:]/.test(rest[1])) { out += c; inStr = false; } else out += '\\"';
			continue;
		}
		if (c === '\n') out += '\\n';
		else if (c === '\r') out += '';
		else if (c === '\t') out += '\\t';
		else out += c;
	}
	return out;
}

/** 从模型回复里抠出 JSON：去掉思考段、代码块，从后往前试，坏了先修再试。 */
function parseJson(text) {
	const raw = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '');
	const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const cands = [];
	if (fence) cands.push(fence[1]);
	const end = raw.lastIndexOf('}');
	if (end >= 0) for (let i = raw.indexOf('{'); i >= 0 && i < end; i = raw.indexOf('{', i + 1)) cands.push(raw.slice(i, end + 1));
	for (const c of cands) {
		for (const t of [c, repairJson(c)]) {
			try { const v = JSON.parse(t); if (v && typeof v === 'object') return v; } catch { /* 下一个 */ }
		}
	}
	return null;
}

/** 日记兜底：JSON 坏得修不好 / 被截断时，把 diary 字段的正文直接抠出来；完全没 JSON 就当整段是日记。 */
function looseDiary(text) {
	const raw = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').replace(/```(?:json)?/gi, '').trim();
	const m = raw.match(/"diary"\s*:\s*"([\s\S]*?)(?:"\s*,\s*"topics"|"\s*\}|$)/);
	if (m) return m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"').trim();
	if (!/[{}]/.test(raw) && [...raw].length >= 20) return raw;
	return '';
}

/** 一句话之后她对这个人的情绪有没有明显变化（模型给把握，低于门槛不改）。 */
export function makeMoodJudge({ db, clock, callLlm, getConfig, personaName, recentLines, recentEntries, note }) {
	return async function judge(ownerId, who, text, channelId) {
		const cfg = behaviorConfig(getConfig().behavior).turnMood;
		const t = String(text ?? '').trim();
		if (!cfg.enabled || !ownerId || t === '' || [...t].length < 2) return null;
		const now = clock.now();
		const cur = getMood(db, ownerId, now);
		const entries = recentEntries?.(channelId, ownerId);
		const lines = entries?.map(l => `${l.self ? '我' : l.who}：${l.text}`) ?? recentLines?.(channelId) ?? [];
		const systemPrompt = '判断你读完对方这句话之后，你对这个人的情绪有没有明显变化。\n' +
			`只输出 JSON：{"mood":"${MOODS.join('/')}/平静","intensity":1到3,"confidence":0到1,"reason":"十个字以内"}。` +
			'普通闲聊、没有明显变化就填平静、confidence 给低。';
		const userPrompt = `你是${personaName()}。你之前对${who}的情绪：${cur?.label ?? '平静'}\n` +
			`最近的聊天：\n${lines.join('\n') || '（没有）'}\n这句：${who}：${t.slice(0, 300)}`;
		const parsed = parseJson(await callLlm(`${systemPrompt}\n${userPrompt}`, {
			feature: 'mood', task: 'mood', maxTokens: 300, systemPrompt, userPrompt,
			...ownerScope(() => ownerId === 'user:master' && ownerPrivate(channelId, ownerSources(getConfig())) &&
				(lines.length === 0 || entries?.every(ownPrivateLine)))
		}));
		if (!parsed) return null;
		const label = String(parsed.mood ?? '').trim();
		const confidence = Number(parsed.confidence) || 0;
		const out = { label, confidence, reason: String(parsed.reason ?? '').slice(0, 30), changed: false };
		if (!MOODS.includes(label) || confidence < cfg.minConfidence || label === cur?.label) return out;
		// 并发与单调时间保护：用消息到达时的 now 写入，晚到的旧判定绝不覆写更新的情绪；同标签并发不重复记日志
		if (getMood(db, ownerId, now)?.label === label) return out;
		const applied = setMood(db, ownerId, { label, reason: out.reason, intensity: Number(parsed.intensity) || 2 }, now);
		if (!applied) return out;
		out.changed = true;
		note?.('mood', { channelId, who, text: t, reason: `情绪变成「${label}」（把握 ${Math.round(confidence * 100)}%）${out.reason ? `：${out.reason}` : ''}` });
		return out;
	};
}

// ───────────────────────── 每日日记 ─────────────────────────

function dayOf(ms) {
	const d = zonedTime(ms, roleTimeZone());
	return { date: d.toPlainDate().toString(), hour: d.hour };
}

/** 每晚（虚拟时间过了设定的点）写一篇她自己的日记：记成"她自己"的私密记忆，顺便列出明天想跟谁聊什么。 */
export class DiaryWriter {
	constructor({ db, clock, worker, callLlm, getConfig, getOwner, personaName, life, findOwnerByName, note, log, qzone, llmError }) {
		this.getOwner = getOwner ?? (() => ownerSources(getConfig()));
		Object.assign(this, { db, clock, worker, callLlm, getConfig, personaName, life, findOwnerByName, note, qzone, llmError });
		this.lastFail = '';
		this.log = log ?? (() => {});
		this.timer = null;
		this.running = false;
	}

	start(everyMs = 5 * 60_000) {
		if (this.timer !== null) return;
		this.timer = setInterval(() => { void this.tick().catch(() => {}); }, everyMs);
		this.timer.unref?.();
	}

	stop() { if (this.timer !== null) clearInterval(this.timer); this.timer = null; }

	cfg() { return behaviorConfig(this.getConfig().behavior).diary; }

	/** 今天的材料：日程、聊过的（小结）、她自己说过的、最近几篇日记（用于换角度）。 */
	material(date) {
		const start = dayStart(date, roleTimeZone());
		const end = dayStart(shiftDate(date, 1), roleTimeZone());
		const db = this.db;
		const fields = 'm.content, m.owner_id, m.channel, m.channel_id, m.source_session, m.kind, m.about, m.evidence';
		const eps = db.prepare(`SELECT ${fields}, p.display_name AS name FROM memory m LEFT JOIN person p ON ('user:' || p.canonical_id) = m.owner_id
			WHERE m.character_id = '${CHARACTER_ID}' AND m.kind = 'episode' AND m.status = 'active' AND m.created_at >= ? AND m.created_at < ? ORDER BY m.created_at LIMIT 20`).all(start, end);
		const self = db.prepare(`SELECT ${fields} FROM memory m WHERE character_id = '${CHARACTER_ID}' AND owner_id = 'self' AND kind <> 'diary' AND status = 'active'
			AND created_at >= ? AND created_at < ? ORDER BY created_at LIMIT 10`).all(start, end);
		const browsedToday = recentSelfBrowsed(db, { limit: 3, sinceMs: start, untilMs: end, preferLiked: true });
		const past = db.prepare(`SELECT ${fields} FROM memory m WHERE character_id = '${CHARACTER_ID}' AND owner_id = 'self' AND kind = 'diary' AND status = 'active'
			AND created_at < ? ORDER BY created_at DESC LIMIT 3`).all(start);
		const owner = this.getOwner();
		const onlyOwner = [...eps, ...self].every(x => ownerMemory(x, owner));
		// 旧日记只作风格参考。本人任务剔除缺少来源或混合的旧摘录，避免其逐日传递。
		const recent = past.filter(x => !onlyOwner || ownerMemory(x, owner))
			.map(x => x.content.replace(/^[\d-]+ 的日记：/, '').replace(/\s+/g, ' ').slice(0, 120));
		// 日记只写真实发生的事：自走排程是虚拟计划不是经历，不进日记材料（2026-11-06 主人反馈）。
		return {
			episodes: eps.map((e) => `${e.name ? `和${e.name}：` : ''}${e.content}`),
			self: [...self.map((s) => s.content), ...browsedToday.map((b) => b.text)],
			recent, source: onlyOwner && (eps.length || self.length || browsedToday.length || recent.length)
				? diarySource(owner) : 'diary:mixed'
		};
	}

	/** 到点了就写（force = 设置页"现在写一篇"）。返回 { date, diary, topics } 或 null。 */
	async tick({ force = false } = {}) {
		const cfg = this.cfg();
		if (!force && !cfg.enabled) return null;
		const now = this.clock.now();
		const { date, hour } = dayOf(now);
		if (!force && (hour < cfg.hour || getKv(this.db, 'diary.last', '') === date)) return null;
		if (this.running) return null;
		const tries = Number(getKv(this.db, `diary.tries.${date}`, 0)) || 0;
		if (!force && tries >= 3) return null;
		this.running = true;
		try {
			const mat = this.material(date);
			if (!force && mat.episodes.length === 0 && mat.self.length === 0) { setKv(this.db, 'diary.last', date); return null; }
			setKv(this.db, `diary.tries.${date}`, tries + 1);
			const name = this.personaName();
			const systemPrompt = '睡前给自己写一篇日记（只给自己看，以后自己会翻）。\n' +
				`语气：像跟自己说话，口语、自然、有点情绪温度；写自己的感受和琢磨，不要汇报流水账。\n` +
				`从下面这些里面挑真的有感觉的写（每次换着挑，别全用；没感觉就不硬写）：\n` +
				`- 某件小事让你想到别的什么（联想、突然明白的瞬间）\n- 今天某个让你在意/开心/别扭的时刻，具体在哪\n- 对某个人的新印象或改观\n- 一句随手的小念头或自言自语\n` +
				`规则：\n` +
				`- 只写材料里有依据的事，没提到的不要编；别人的私事一笔带过、别写细节。\n` +
				`- 100~200 字，连贯短文；不要列表、不要分点、不要小标题。\n` +
				`- 不要提 AI、模型、系统这些词，也不要任何关于「写日记」这件事本身的说明。\n` +
				'- 日期写给出的日期就行，不要用「今天」开头的套话开头。\n' +
				'今天实在平淡，日记就写一两句平淡本身也行，不要硬凑。\n' +
				'再想想明天想主动跟谁聊点什么（最多 3 条，没有就空）。\n' +
				'只输出 JSON：{"diary":"……","topics":[{"who":"对方的名字","topic":"想聊的事（一句话）"}]}';
			const userPrompt = `你是${name}。今天是 ${date}。\n` +
				(mat.recent.length ? `最近几篇日记（换一个新角度写，除非今天有新的事，别重复之前的写法和切入点）：\n${mat.recent.map((e) => `- ${e}`).join('\n')}\n` : '') +
				`今天聊过的：\n${mat.episodes.map((e) => `- ${e}`).join('\n') || '（没怎么聊天）'}\n` +
				(mat.self.length ? `今天自己说过的事：\n${mat.self.map((e) => `- ${e}`).join('\n')}` : '');
			const scope = ownerScope(() => mat.source === diarySource(this.getOwner()));
			const reply = await this.callLlm(`${systemPrompt}\n${userPrompt}`, {
				feature: 'diary', task: 'diary', maxTokens: 1500, thinkFallback: true, systemPrompt, userPrompt, ...scope
			});
			const parsed = parseJson(reply) ?? {};
			const diary = (String(parsed.diary ?? '').trim() || looseDiary(reply)).slice(0, 600);
			if (diary === '') {
				const why = reply == null || String(reply).trim() === ''
					? `模型没回${this.llmError?.() ? `：${this.llmError()}` : '（调用失败或回了空的，看看「写日记」用的模型）'}`
					: `模型回了，但不是要的格式：${String(reply).replace(/\s+/g, ' ').slice(0, 60)}`;
				this.lastFail = why;
				this.note?.('failed', { title: '日记', reason: `日记没写成（${why}）` });
				return null;
			}
			this.lastFail = '';
			insertMemory(this.db, this.worker, { ownerId: 'self', channel: 'self', channelId: '', kind: 'diary', sourceSession: scope.isOwnerCurrent?.() ? mat.source : 'diary:mixed', content: `${date} 的日记：${diary}`, importance: 2, private: true }, now);
			const topics = (Array.isArray(parsed.topics) ? parsed.topics : []).slice(0, 3).map((x) => ({
				who: String(x?.who ?? '').trim().slice(0, 24), topic: String(x?.topic ?? '').trim().slice(0, 80)
			})).filter((x) => x.topic !== '').map((x) => ({ ...x, ownerId: x.who ? this.findOwnerByName?.(x.who) ?? null : null }));
			setKv(this.db, 'diary.topics', { date, at: now, items: topics });
			setKv(this.db, 'diary.last', date);
			this.note?.('diary', { title: '日记', reason: '写了今天的日记', text: diary });
			if (cfg.qzone && typeof this.qzone === 'function') {
				try { await this.qzone(diary); this.note?.('diary', { title: '日记', reason: '日记发到了 QQ 空间' }); } catch (error) {
					this.note?.('failed', { title: '日记', reason: `日记没发到 QQ 空间：${String(error instanceof Error ? error.message : error).slice(0, 60)}` });
				}
			}
			return { date, diary, topics };
		} finally {
			this.running = false;
		}
	}

	/** 昨晚（36 小时内）日记里想跟这个人聊的。 */
	topicsFor(ownerId, now = this.clock.now()) {
		const t = getKv(this.db, 'diary.topics', null);
		if (!t || !Array.isArray(t.items) || now - Number(t.at ?? 0) > 36 * 3600_000) return [];
		return t.items.filter((x) => x.ownerId === ownerId).map((x) => x.topic);
	}

	entries(n = 7) {
		return this.db.prepare(`SELECT id, content, created_at FROM memory WHERE character_id = '${CHARACTER_ID}' AND owner_id = 'self' AND kind = 'diary' AND status = 'active'
			ORDER BY created_at DESC LIMIT ?`).all(n).map((m) => ({ id: m.id, content: m.content, at: m.created_at }));
	}

	state() {
		return { config: this.cfg(), last: getKv(this.db, 'diary.last', '') || null, topics: getKv(this.db, 'diary.topics', null), entries: this.entries() };
	}
}

// ───────────────────────── 记忆调试器 / 上下文 ─────────────────────────

/** 输入一句话 + 一个人：会想起哪些（分数、排名），没想起来的为什么。 */
export async function debugRecall({ db, clock, embedder, embeddingCfg, config, ownerId, text, inGroup = false, selfChannel = '' }) {
	const query = String(text ?? '').trim().slice(0, 500);
	let vec = null;
	try {
		vec = await Promise.race([
			vectorRanks({ db, embedder, characterId: CHARACTER_ID, ownerId, query, embeddingCfg, excludePrivate: inGroup, selfChannel }).catch(() => null),
			new Promise((r) => { const t = setTimeout(() => r(null), 6000); t.unref?.(); })
		]);
	} catch { vec = null; }
	const res = recallSync({ db, clock, config, characterId: CHARACTER_ID, ownerId, query, vec, excludePrivate: inGroup, selfChannel, explain: true });
	const now = clock.now();
	const when = (list) => list.map((m) => ({ ...m, when: relTime(m.createdAt, now) }));
	return { query, inGroup, topK: res.topK, vector: res.vector, recalled: when(res.recalled), others: when(res.others), excluded: excludedMemories(db, CHARACTER_ID, ownerId, { inGroup }) };
}

/** 瞬态块里 v0.9 的几行：群设定、她现在的状态（心情 → 行为）、昨晚日记里想聊的。 */
/** 心情 / 今天的基调 → 人格卡里「不同心情下怎么说话」的哪一条 */
const MOOD_BUCKET = { 开心: '开心', 感动: '开心', 想念: '开心', 委屈: '低落', 失落: '低落', 担心: '低落', 生气: '生气' };
export function moodStyle(moods, p) {
	if (!moods) return '';
	const k = MOOD_BUCKET[p?.mood] ?? (p?.tone === '慵懒' ? '犯懒' : '');
	return k && moods[k] ? `你${k === '犯懒' ? '懒洋洋' : k}的时候一般：${moods[k]}` : '';
}

/** 静态的「说话方式」那行：index.js 要放进可缓存的静态规则段，所以单独导出（只有一份文案）。 */
export function styleRuleLine(getConfig) {
	if (!behaviorConfig(getConfig?.()?.behavior).outFilter.enabled) return '';
	return '[说话方式] 闲聊就用简短口语说第一反应，别先复述或做空泛评价。别照搬上文句式，也别把刚给过的建议换个说法再说一遍。不讲大道理、不客套，不用括号或星号写动作神态。闲聊可以自然停下，少用破折号、冒号和列点。认真求办法就先核对条件再讲清楚，要对照、步骤或原文时保留必要的格式。';
}

export function behaviorLines({ db, getConfig, session, known, tone, now, diary, moods, includeStyleRule = true }) {
	const out = [];
	const cfg = behaviorConfig(getConfig().behavior);
	const inGroup = session.channel === 'qq-group';
	if (inGroup && session.channelId) {
		const note = groupNote(db, session.channelId.slice(6));
		if (note) out.push(`[你在这个群（主人写的，只在这个群适用：你在群里是什么身份、站在什么位置说话，群里的气氛和忌讳）] ${note}`);
	}
	if (cfg.moodAffects && session.channel !== 'dsh') {
		const last = known[known.length - 1];
		const p = moodProfile({ tone, mood: last ? getMood(db, last.ownerId, now) : null });
		const own = moodStyle(moods, p);
		if (own) out.push(p.mood ? own : `${own}。${MOOD_STATE_GUARD}`);
	}
	// 去 AI 味：发出去以后再删只能删漏网的，先在提示里压一压（参考 MaiBot 的默认说话风格）
	// includeStyleRule = false 时由 index.js 放进可缓存的静态规则段（见 styleRuleLine）
	if (includeStyleRule !== false && cfg.outFilter.enabled && session.channel !== 'dsh') {
		const rule = styleRuleLine(getConfig);
		if (rule) out.push(rule);
	}
	if (!inGroup && known.length === 1 && diary && session.stickerOnly !== true) {
		const topics = diary.topicsFor(known[0].ownerId, now);
		if (topics.length > 0) out.push(`[昨晚日记里想跟 ${known[0].displayName} 聊的] ${topics.join('；')}（合适就自然地提，不合适就算了，别在斗图或随口寒暄时硬插）`);
	}
	return out;
}

/**
 * persona.js —— 角色卡加载（SillyTavern 迁移兼容层）。
 *
 *  - 来源：$DSH_HOME/fish-soul/persona.json 或 persona.png（PNG tEXt/iTXt 中的 ccv3 / chara base64）；
 *  - 字段：V3/V2/扁平三种结构，读 name / description / personality / scenario / system_prompt /
 *    mes_example / first_mes / post_history_instructions / character_book；
 *  - 宏：{{char}} / <BOT> → 角色名；{{user}} / <USER> 在静态段替换为"对方"，动态段替换为真实昵称；
 *  - 世界书：constant 条目进静态人格段；关键词条目按本轮消息命中后进瞬态块（不碰前缀缓存）。
 */
import { normalizeEntry } from './worldinfo.js';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';

/** 读取 PNG 里的文本块（tEXt / 未压缩或压缩的 iTXt）。 */
function readPngTextChunks(buf) {
	const out = {};
	const SIG = '89504e470d0a1a0a';
	if (buf.subarray(0, 8).toString('hex') !== SIG) return out;
	let off = 8;
	while (off + 8 <= buf.length) {
		const len = buf.readUInt32BE(off);
		const type = buf.subarray(off + 4, off + 8).toString('latin1');
		const data = buf.subarray(off + 8, off + 8 + len);
		if (type === 'tEXt') {
			const z = data.indexOf(0);
			if (z > 0) out[data.subarray(0, z).toString('latin1')] = data.subarray(z + 1).toString('latin1');
		} else if (type === 'iTXt') {
			const z = data.indexOf(0);
			if (z > 0) {
				const key = data.subarray(0, z).toString('latin1');
				const compressed = data[z + 1] === 1;
				let p = z + 3;
				p = data.indexOf(0, p) + 1; // language tag
				p = data.indexOf(0, p) + 1; // translated keyword
				const body = data.subarray(p);
				out[key] = (compressed ? inflateSync(body) : body).toString('utf8');
			}
		} else if (type === 'IEND') break;
		off += 12 + len;
	}
	return out;
}

/** 人设要点：卡里 extensions.fish_soul.anchor 优先，其次 personality，再次描述的第一句（≤80 字）。 */
function personaAnchor(card) {
	const c = card?.data ?? card ?? {};
	const pick = c.extensions?.fish_soul?.anchor ?? c.personality ?? String(c.description ?? '').split(/[。\n]/)[0];
	return String(pick ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/** PNG 卡 → JSON（优先 V3 的 ccv3，其次 V2 的 chara）。 */
export function parsePngCard(buf) {
	const chunks = readPngTextChunks(buf);
	const raw = chunks.ccv3 ?? chunks.chara;
	if (raw === undefined) throw new Error('PNG 中没有 ccv3/chara 角色卡数据');
	return JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
}

export function applyMacros(text, { charName, userName }) {
	return String(text ?? '')
		.replace(/\{\{char\}\}|<BOT>/gi, charName)
		.replace(/\{\{user\}\}|<USER>/gi, userName)
		.replace(/\{\{original\}\}/gi, '');
}

function cardData(input, source = '') {
	const card = input && Object.hasOwn(input, 'data') ? input.data : input;
	const name = card?.name ?? card?.char_name;
	if (!card || typeof card !== 'object' || Array.isArray(card) || typeof name !== 'string' || !name.trim())
		throw new Error(`角色卡 ${source} 无效，name 或 char_name 必须是非空字符串`);
	return card;
}

// 初次导入与运行时用同一份校验，保留用户原始文件和扩展字段。
export function readPersonaFile(path) {
	let bytes, card;
	try { bytes = readFileSync(path); }
	catch (error) { throw new Error(`角色卡 ${path} 读取失败（${error.code}）`); }
	const png = /\.png$/i.test(path);
	try {
		card = png ? parsePngCard(bytes) : JSON.parse(bytes.toString('utf8'));
	} catch {
		// 不把 JSON 解析器截取的私有卡片内容带到诊断里。
		throw new Error(`角色卡 ${path} 解析失败，请检查${png ? ' PNG 的 ccv3/chara 数据' : ' JSON 格式'}`);
	}
	cardData(card, path);
	return { card, bytes, source: png ? 'persona.png' : 'persona.json' };
}

/** JSON 优先。已有文件读取失败时不能改用另一张卡。 */
export function readPersonaCard(dir) {
	for (const source of ['persona.json', 'persona.png']) {
		const path = join(dir, source);
		if (lstatSync(path, { throwIfNoEntry: false }))
			return { card: readPersonaFile(path).card, source };
	}
	throw new Error(`缺少角色卡，请在 ${dir} 恢复 persona.json 或 persona.png 后重试`);
}

export function loadPersona(dir) {
	const { card: raw, source } = readPersonaCard(dir);
	const card = raw.data ?? raw;
	const name = (card.name ?? card.char_name).trim();
	const m = (t) => applyMacros(t, { charName: name, userName: '对方' });
	const parts = [];
	if (card.system_prompt) parts.push(m(card.system_prompt));
	if (card.description ?? card.char_persona) parts.push(m(card.description ?? card.char_persona));
	if (card.personality) parts.push(`性格：${m(card.personality)}`);
	if (card.scenario ?? card.world_scenario) parts.push(`场景：${m(card.scenario ?? card.world_scenario)}`);
	const ex = Array.isArray(card.mes_example) ? card.mes_example.join('\n') : (card.mes_example ?? card.example_dialogue);
	if (ex) parts.push(`对话示例：\n${m(ex)}`);
	if (card.first_mes ?? card.char_greeting) parts.push(`开场白风格参考：${m(card.first_mes ?? card.char_greeting)}`);

	const lore = [];
	const entries = card.character_book?.entries ?? [];
	const list = Array.isArray(entries) ? entries : Object.values(entries);
	for (const e of list) {
		if (e?.enabled === false || e?.disable === true) continue;
		const content = m(e?.content ?? '');
		if (content.trim() === '') continue;
		if (e.constant === true) parts.push(`设定：${content}`);
		else {
			// 关键词条目：正则 / 整词 / 次要关键词逻辑 / 扫描深度 / 概率都在 worldinfo.js 里统一处理
			const entry = normalizeEntry({ ...e, content });
			if (entry && entry.keys.length > 0) lore.push(entry);
		}
	}
	lore.sort((a, b) => b.order - a.order);
	const perspective = perspectiveOf(card.extensions?.fish_soul?.perspective);
	if (perspective.length > 0) parts.push(`看事情的方式（是你自己的；遇到相关的事才自然影响你怎么看、怎么选，几条之间可以有矛盾。不是聊天主题，别说教，也别每件事都套一遍）：\n${perspective.map((x) => `- ${m(x)}`).join('\n')}`);
	if (!parts.length) parts.push(`你是 ${name}。`);
	parts.push(LIVED);
	return {
		name,
		staticText: parts.join('\n\n'),
		postHistory: card.post_history_instructions ? String(card.post_history_instructions) : '',
		lore,
		anchor: personaAnchor(card),
		routine: str(card.extensions?.fish_soul?.routine, 300),
		perspective,
		ownerRelationship: card.extensions?.fish_soul?.ownerRelationship,
		moods: Object.fromEntries(Object.entries(moodsOf(card.extensions?.fish_soul?.moods)).map(([k, v]) => [k, m(v)])),
		template: card.extensions?.fish_soul?.template ?? null,
		source
	};
}

/** 每张卡都带的静态对话原则。 */
export const LIVED = '你有自己的事。听清眼前这句话，挑真正在意的那一点接。' +
	'提到眼前的事（外卖到没到、睡了多久、约了哪天）前先对照当前真实时间和上文间隔，别顺着几小时前的旧话惯性乱说。计划、假设和玩笑别当成已发生的事，有新进展就按最新确认的情况说。别拿不搭嘎的旧事硬凑类比。' +
	'分清玩笑和冒犯，听岔了就按新意思接话，别丢掉仍然适用的条件。真不舒服也可以直接说。' +
	'你可以有自己的偏好，也可以没想好、暂时不想聊。理解对方的感受不等于要答应，拒绝后也可以坚持原决定。' +
	'话说完就停，不用每条结尾都递问题，也别用「对了」硬找话。';

/** 看事情的方式：字符串（按行拆）或数组 → 最多 5 条，每条 ≤120 字 */
function perspectiveOf(v) {
	const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\n+/) : [];
	return list.map((x) => str(x, 120).replace(/^[-•·\s]+/, '')).filter(Boolean).slice(0, 5);
}

/** 不同心情下她怎么说话（借鉴 Mirrai 的 imperfectionProfile：每个人不完美的样子随心情变）。 */
export const MOOD_KEYS = ['开心', '低落', '生气', '犯懒', '好久不见'];

/** { 开心: '…' } 或者「开心：…」一行一条 → 只留认得的几种心情，每条 ≤80 字 */
export function moodsOf(v) {
	const pairs = v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v)
		: typeof v === 'string' ? v.split(/\n+/).map((l) => l.match(/^\s*([^：:]{1,6})[：:]\s*(.+)$/)).filter(Boolean).map((x) => [x[1].trim(), x[2]]) : [];
	const out = {};
	for (const [k, t] of pairs) if (MOOD_KEYS.includes(k) && str(t, 80) !== '') out[k] = str(t, 80);
	return out;
}

const str = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);

/**
 * 设置页传上来的卡 → 规整的 chara_card_v2（V2 / V3 / 扁平都收）。
 * 认识的字段做类型和长度清理，别的字段（alternate_greetings、别家扩展…）原样留着，导回 SillyTavern 不丢东西。
 */
export function normalizeCard(input) {
	const src = cardData(input);
	const name = str(src.name ?? src.char_name, 40);
	const ext = src.extensions && typeof src.extensions === 'object' && !Array.isArray(src.extensions) ? src.extensions : {};
	const fish = ext.fish_soul && typeof ext.fish_soul === 'object' ? ext.fish_soul : {};
	const book = src.character_book && typeof src.character_book === 'object' ? src.character_book : {};
	const raw = Array.isArray(book.entries) ? book.entries : Object.values(book.entries ?? {});
	const entries = raw.filter((e) => e && typeof e === 'object').slice(0, 200).map((e, i) => {
		const keys = [...(Array.isArray(e.keys) ? e.keys : Array.isArray(e.key) ? e.key : [])].map((k) => str(k, 40)).filter(Boolean).slice(0, 20);
		return { ...e, keys, content: str(e.content, 2000), constant: e.constant === true || keys.length === 0, enabled: e.enabled !== false && e.disable !== true, id: e.id ?? i + 1 };
	}).filter((e) => e.content !== '');
	const mesExample = Array.isArray(src.mes_example) ? src.mes_example.join('\n') : (src.mes_example ?? src.example_dialogue);
	const anchor = str(fish.anchor, 80);
	const routine = str(fish.routine, 300);
	const perspective = perspectiveOf(fish.perspective);
	const moods = moodsOf(fish.moods);
	const fishOut = { ...fish };
	delete fishOut.anchor; delete fishOut.routine; delete fishOut.perspective; delete fishOut.moods;
	if (perspective.length > 0) fishOut.perspective = perspective;
	if (Object.keys(moods).length > 0) fishOut.moods = moods;
	if (anchor !== '') fishOut.anchor = anchor;
	if (routine !== '') fishOut.routine = routine;
	if (typeof fishOut.template !== 'string' || fishOut.template === '') delete fishOut.template;
	return {
		spec: 'chara_card_v2',
		spec_version: '2.0',
		data: {
			...src,
			name,
			description: str(src.description ?? src.char_persona, 8000),
			personality: str(src.personality, 2000),
			scenario: str(src.scenario ?? src.world_scenario, 2000),
			first_mes: str(src.first_mes ?? src.char_greeting, 1000),
			mes_example: str(mesExample, 6000),
			system_prompt: str(src.system_prompt, 4000),
			post_history_instructions: str(src.post_history_instructions, 1000),
			extensions: { ...ext, fish_soul: fishOut },
			character_book: { ...book, entries }
		}
	};
}

const UNDO_REMOVE = { fish_soul_undo: 'remove' };

/**
 * 写 persona.json。旧的那张：留一份做「撤销」（persona.prev.json），再按时间存一份进 persona-backups/（最多 20 份）；
 * 之前用的是 persona.png ⇒ 撤销前先确认这张卡仍可用。
 */
export function savePersonaCard(dir, card) {
	cardData(card);
	mkdirSync(dir, { recursive: true });
	const jsonPath = join(dir, 'persona.json');
	const prevPath = join(dir, 'persona.prev.json');
	if (existsSync(jsonPath)) {
		copyFileSync(jsonPath, prevPath);
		const backups = join(dir, 'persona-backups');
		mkdirSync(backups, { recursive: true });
		copyFileSync(jsonPath, join(backups, `persona-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
		const old = readdirSync(backups).filter((f) => /^persona-.*\.json$/.test(f)).sort();
		for (const f of old.slice(0, Math.max(0, old.length - 20))) rmSync(join(backups, f), { force: true });
	} else {
		writeFileSync(prevPath, JSON.stringify(UNDO_REMOVE));
	}
	const tmp = `${jsonPath}.tmp`;
	writeFileSync(tmp, JSON.stringify(card, null, 2));
	renameSync(tmp, jsonPath);
}

export function canUndoPersona(dir) {
	return existsSync(join(dir, 'persona.prev.json'));
}

/** 撤销上一次更换（只有一层）。 */
export function undoPersona(dir) {
	const prevPath = join(dir, 'persona.prev.json');
	if (!existsSync(prevPath)) throw new Error('没有可以撤销的更换');
	const raw = readFileSync(prevPath, 'utf8');
	let prev;
	try { prev = JSON.parse(raw); } catch { throw new Error('角色卡 persona.prev.json 解析失败'); }
	const jsonPath = join(dir, 'persona.json');
	if (prev?.fish_soul_undo === 'remove') {
		readPersonaFile(join(dir, 'persona.png'));
		rmSync(jsonPath, { force: true });
	} else {
		cardData(prev, prevPath);
		writeFileSync(jsonPath, raw);
	}
	rmSync(prevPath, { force: true });
}

// 世界书匹配挪到 worldinfo.js（正则关键词 / 扫描深度 / 预算），这里转出去保持老的引用路径
export { matchLore } from './worldinfo.js';

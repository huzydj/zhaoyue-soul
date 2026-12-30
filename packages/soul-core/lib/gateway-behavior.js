// Per-turn conversation style and group activity.
import { behaviorConfig, firstDelayMs, deAi, splitChat, stripSelfName, stripModelTags, dedupeParagraphs, splitLongParagraphs, NEUTRAL_MOOD } from './behavior.js';
import { platformOf } from './gateway-util.js';
import { withTimeout } from './time-util.js';

export function replyNames(gateway, channelId) {
	const aliases = gateway.getConfig()[platformOf(channelId)]?.callNames;
	return [gateway.soul.personaName?.(), ...(Array.isArray(aliases) ? aliases : [])]
		.map(name => String(name ?? '').trim()).filter(Boolean);
}

export function behavior(gateway) {
	return behaviorConfig(gateway.getConfig().behavior);
}

/** 她现在（对这个人）的状态 → 行为倍率；没开"心情影响行为"或者拿不到就是 1。 */
export function moodOf(gateway, person) {
	if (!gateway.behavior().moodAffects) return NEUTRAL_MOOD;
	try { return gateway.soul.moodFor?.(person ?? null) ?? NEUTRAL_MOOD; } catch { return NEUTRAL_MOOD; }
}

/** 每轮判断心情（默认关，超时不等）。 */
export async function judgeTurn(gateway, channelId, speakers) {
	if (!gateway.behavior().turnMood.enabled || typeof gateway.soul.judgeMood !== 'function') return;
	const jobs = speakers.filter((s) => s.person).slice(-2).map((s) => gateway.soul.judgeMood(s.person, s.displayName, s.text, channelId).catch(() => null));
	if (jobs.length > 0) await withTimeout(Promise.all(jobs), 6000);
}

/** 发出去之前去 AI 味（+ 拆成几条）；整段都是套话就返回 ''（这轮不发）。 */
export function cleanOut(gateway, text, row, onReduced) {
	// 模型模板标签（</tool_response> / <think> 之类）漏进正文：协议垃圾不是风格问题，
	// 不管开没开去 AI 味都先剥掉（v0.15.1 在 QQ 上真漏出去过）
	const tagged = stripModelTags(text);
	if (tagged.changed) {
		gateway.note('filtered', { channelId: row.channel_id, title: row.title, reason: '剥掉了漏进正文的模型模板标签' });
		text = tagged.text;
	}
	const names = replyNames(gateway, row.channel_id);
	text = stripSelfName(text, names);
	// 同一轮里段内/跨段复读（模型退化时会把草稿重复两三遍全发出来）：只留第一份
	const dd = dedupeParagraphs(text);
	if (dd.dropped > 0 || (dd.folded ?? 0) > 0) {
		onReduced?.();
		const parts = [dd.folded ? `折叠了 ${dd.folded} 处段内复读` : '', dd.dropped ? `去掉了重复的 ${dd.dropped} 段` : ''].filter(Boolean);
		gateway.note('filtered', { channelId: row.channel_id, title: row.title, text: text.slice(0, 120), reason: `模型复读，${parts.join('，')}` });
		text = dd.text;
	}
	const cfg = gateway.behavior().outFilter;
	const isPrivateQq = String(row?.channel_id ?? '').startsWith('private:');
	const maxTotal = isPrivateQq ? Infinity : 5;
	let out = text;
	if (cfg.enabled && String(out ?? '').trim() !== '') {
		const r = deAi(out, { names, maxChars: cfg.maxChars, extra: cfg.extra });
		const changes = [...r.changes];
		out = r.text;
		// 一段好几句就拆成几条、去掉句尾的句号（单独的开关）
		if (cfg.split && out.trim() !== '') {
			const s = splitChat(out, { maxTotal, random: gateway.random });
			out = s.text;
			changes.push(...s.changes);
		}
		if (changes.length > 0) gateway.note('filtered', { channelId: row.channel_id, title: row.title, text, reason: `去 AI 味：${changes.join('、')}` });
	}
	// 分条保底：超长单段又没空行（模型偶尔这么写，到 QQ 上就是一堵长消息）→ 优先按标点拆，纯无标点空格流才按空格拆。
	// 排版问题不是风格问题，不管去 AI 味开没开都执行
	const fs = splitLongParagraphs(out, { maxTotal });
	if (fs.changed) {
		gateway.note('filtered', { channelId: row.channel_id, title: row.title, text: String(out).slice(0, 120), reason: `单段太长，多拆了 ${fs.parts} 条` });
		out = fs.text;
	}
	return out;
}

/** 心情不好时：表情包按概率不发（只管 _stickers 里的），语音按概率改成打字。 */
export function moodPick(gateway, profile, 图, row) {
	if (!(profile.sticker < 1)) return 图;
	return 图.filter((g) => {
		if (!/_stickers[\\/]/.test(String(g.value ?? '')) || gateway.random() < profile.sticker) return true;
		gateway.note('filtered', { channelId: row.channel_id, title: row.title, text: String(g.value), reason: `${profile.mood || profile.tone}，这张表情包没发` });
		return false;
	});
}

export function moodVoice(gateway, profile) {
	return !(profile.voice < 1) || gateway.random() < profile.voice;
}

export function firstDelay(gateway, profile) {
	return firstDelayMs(profile, gateway.random);
}

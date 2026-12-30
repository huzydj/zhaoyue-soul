/**
 * gateway-util.js —— 网关用的纯函数（从 gateway.js 拆出来，gateway.js 会转导出前三个）：
 * 打字停顿、插话分数 / 插话配置、图片类型判断、路径包含判断、读消息里的图片。
 */
import { isAbsolute, relative, resolve } from 'node:path';
import { safeDownload } from './safe-download.js';

export { platformOf, splitChannelId, sessionChannelOf, platformLabelOf, isGroupChannelId, groupOwnerOf } from '@zhaoyue-soul/shared/channel-hints';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** 连发时下一条之前的停顿：按字数估打字时间（±20%），600ms–4.5s。 */
export function typingDelayMs(text, random = Math.random) {
	const n = [...String(text ?? '')].length;
	const base = 500 + n * 55;
	return Math.round(Math.min(4500, Math.max(600, base * (0.8 + random() * 0.4))));
}

/** 按最新一条的语气和本批条数，估算还要等多久。 */
export function computeBatchDelayMs(items, {
	baseMs = 3000,
	maxTotalMs = 20000,
	chatType = 'private',
	ownerPrivate = false,
	recentOwnerBurst = false,
	ownerContinuation = false,
	now = Date.now(),
	firstAt = now
} = {}) {
	if (baseMs <= 0 || !Array.isArray(items) || items.length === 0) return 0;
	const last = items[items.length - 1]?.m ?? items[items.length - 1] ?? {};
	const text = String(last.text ?? '').trim();
	const plain = text.replace(/【[^】]*】/g, '').trim();
	const plainLen = [...plain].length;
	const hasMedia = (Array.isArray(last.images) && last.images.length > 0) || /【(图片|视频|链接|合并转发)/.test(text);
	const count = items.length + Number(ownerPrivate && ownerContinuation);

	const waitMore = /^(诶|哎|唉|对了|话说|那个|等等|等下|等一下|稍等|先别|先别急|我跟你说|跟你说个事|跟你说|听我说|你看|你看这个|你猜|其实|主要是|刚刚|刚才|忽然|突然|顺便|还有|另外|不过|顺便一提)[，,。！!？?~～…\s]*$/.test(plain)
		|| (plainLen <= 12 && /^(诶|哎|对了|话说|我跟你说|跟你说|你看|等下|等等|刚刚|其实|主要是)/.test(plain) && !/[？?！!]$/.test(plain))
		|| /[，,、：:；;…—-]$/.test(plain)
		|| /(但是|不过|然后|因为|所以|而且|结果|就是|如果|虽然|并且|或者|但是吧|就是说)$/.test(plain)
		|| (ownerPrivate && /的话$/.test(plain))
		|| (!ownerPrivate && hasMedia && plainLen <= 6);
	const readySoon = /[？?]$/.test(plain)
		|| /(吗|呢|么|吧|嘛|咋办|怎么看|行不行|好不好|是不是|对不对|可以吗)[？?！!。~～]*$/.test(plain)
		|| /^(早|早安|早上好|晚安|午安|睡了|嗯|嗯嗯|好|好的|好滴|行|彳亍|ok|okay|收到|谢谢|拜拜|哈哈+|嘻嘻+|呜呜+|草|笑死|绝了|牛|6+)[！!。~～]*$/i.test(plain)
		|| text === '【戳了戳你】'
		|| (plainLen === 0 && /^【表情/.test(text) && !hasMedia)
		|| (plainLen >= 45 && /[。！？!?~～]$/.test(plain));

	let delay = baseMs;
	if (chatType === 'group') {
		if (waitMore) delay = Math.min(Math.max(baseMs * 1.5, 4500), 6000);
		if (readySoon && count === 1) delay = Math.min(baseMs, 2500);
	} else {
		if (waitMore) delay = Math.max(Math.round(baseMs * 2.5), 7500);
		else if (readySoon) delay = Math.min(baseMs, 2500);
		else if (ownerPrivate && hasMedia && plainLen <= 6) delay = baseMs;
		else delay = Math.round(baseMs * (ownerPrivate ? 1.5 : 1.35));

		if (ownerPrivate && count === 1 && plain && !hasMedia && !/[。！？!?～~]$/.test(plain)) {
			const clarification = /^(?:我的意思是|我是说|我指的是|换句话说|比方说|举个例子)/.test(plain);
			// “吧/嘛”也可以是一句随口的陈述。对方刚连续打字时，多给一句短补充的时间。
			const softEnding = /[吧嘛]$/.test(plain) && !/^(?:好|行|去|来|睡|算了)[吧嘛]$/.test(plain);
			const fragment = recentOwnerBurst && plainLen <= 10 && (!readySoon || softEnding);
			if ((clarification && !readySoon) || fragment) delay = Math.max(delay, Math.round(baseMs * 1.8));
		}

		if (count >= 2) {
			const burstMultiplier = readySoon ? 1.2 : count === 2 ? 1.8 : 2.4;
			delay = Math.max(delay, Math.round(baseMs * burstMultiplier));
		}
	}

	const elapsed = Math.max(0, now - firstAt);
	const cap = Math.max(baseMs, maxTotalMs);
	const remain = cap - elapsed;
	if (ownerPrivate) return Math.max(0, Math.min(delay, remain));
	return remain <= 300 ? 300 : Math.min(delay, remain);
}

/**
 * 群里没被点名时，想不想插一句（0..1）：基础概率，聊到她感兴趣的话题 +0.35，说话的是熟人 +0.1，
 * 在提问 +0.05；群里刷屏（一分钟 ≥ 8 条）减半，太短的 / 只有图的再打三折。
 */
export function interjectScore({ text, base = 0.05, keywords = [], relation = 'stranger', isMaster = false, busyCount = 0 }) {
	const t = String(text ?? '');
	let score = Math.max(0, Math.min(1, Number(base) || 0));
	if (keywords.some((k) => k !== '' && t.includes(k))) score += 0.35;
	if (isMaster || relation === 'friend' || relation === 'close') score += 0.1;
	if (/[?？]\s*$|[吗呢嘛]\s*$/.test(t)) score += 0.05;
	if (busyCount >= 8) score *= 0.5;
	const plain = t.replace(/【[^】]*】/g, '').trim();
	if ([...plain].length < 4) score *= 0.3;
	return Math.max(0, Math.min(1, score));
}

export function mediaTypeOf(buf) {
	if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
	if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
	if (buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57) return 'image/webp';
	return 'image/jpeg';
}

export function isInside(root, target) {
	const rel = relative(resolve(root), resolve(target));
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** 只取 URL 的主机部分（不含路径 / 查询串）—— 日志里绝不打带签名的完整网址。 */
function hostOf(value) {
 try { return new URL(String(value)).host; } catch { return ''; }
}

/**
 * 消息里的图片不可信：只接受限额的内联数据或公网 URL。
 *
 * 取不到字节时仍然返回 null（调用方的降级行为不变）；
 * 传了 `onFail({ reason, host })` 就在返回前把失败原因报出来 —— 以前这里是彻底静默的。
 * reason 里区分：timeout / blocked-* / dns-failed / network-error / http-status / too-large /
 * empty / redirect / exception / inline-* / download-failed（下载器没给原因）/ no-image-source。
 */
export async function fetchImageBytes(img, download = safeDownload, onFail = null, { maxBytes = MAX_IMAGE_BYTES, timeoutMs = 20_000 } = {}) {
 const url = typeof img?.url === 'string' ? img.url.trim() : '';
 const file = typeof img?.file === 'string' ? img.file.trim() : '';
 const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_IMAGE_BYTES;
 const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20_000;
 const failures = [];
 for (const value of [url, file]) {
  if (/^https?:\/\//i.test(value)) {
   const host = hostOf(value);
   let why = 'download-failed';
   let bytes = null;
   try {
    bytes = await download(value, {
     maxBytes: limit, timeoutMs: timeout,
     onFail: (info) => { why = info?.detail ? `${info.reason}(${info.detail})` : String(info?.reason ?? why); }
    });
   } catch (error) {
    // 以前下载器抛异常会一路抛上去；现在收住并留痕，保证一条图片消息不会把整轮会话带崩
    why = `exception(${String(error?.message ?? error).slice(0, 120)})`;
   }
   if (bytes) return bytes;
   failures.push(host === '' ? why : `${why}@${host}`);
  } else {
   const m = /^(?:data:[^;,]*;base64,|base64:\/\/)/.exec(value);
   if (!m) continue;
   if (value.length - m[0].length > Math.ceil(limit / 3) * 4) { failures.push('inline-too-large'); continue; }
   const bytes = Buffer.from(value.slice(m[0].length), 'base64');
   if (bytes.length > 0 && bytes.length <= limit) return bytes;
   failures.push('inline-bad-data');
  }
 }
 if (typeof onFail === 'function') {
  try {
   onFail({ reason: failures.length > 0 ? failures.join(' / ') : 'no-image-source', host: hostOf(url) || hostOf(file) });
  } catch { /* 报告失败不影响返回值 */ }
 }
 return null;
}

/** 对话收尾标记：她觉得这一轮聊完了，就在回复最后单独一行写这个（发出去之前要剥掉）。 */
export const CLOSING_MARK = '【收尾】';

/**
 * 剥掉收尾标记：返回剥干净的正文 + 有没有标记。
 * 标记是内部控制符，永远不发给群里；留不留空行由这里收尾。
 */
export function parseClosing(text) {
	const raw = String(text ?? '');
	if (!raw.includes(CLOSING_MARK)) return { text: raw, closing: false };
	return { text: raw.split(CLOSING_MARK).join('').replace(/\n{3,}/g, '\n\n').trim(), closing: true };
}

/** 设置里的 qq.interject → 规整后的插话参数（默认关）。 */
export function interjectConfig(raw) {
	const v = raw ?? {};
	const num = (x, d, lo, hi) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
	return {
		enabled: v.enabled === true,
		chance: num(v.chance, 0.05, 0, 1),
		cooldownMinutes: num(v.cooldownMinutes, 15, 0, 1440),
		maxPerHour: Math.floor(num(v.maxPerHour, 3, 0, 30)),
		keywords: Array.isArray(v.keywords) ? v.keywords.map((x) => String(x).trim()).filter(Boolean).slice(0, 50) : [],
		// #59 主人在聊的闸门：默认开，主人最近 masterQuietMinutes 分钟内跟她说过话就少插话
		masterQuiet: v.masterQuiet !== false,
		masterQuietMinutes: num(v.masterQuietMinutes, 5, 0, 1440)
	};
}

/** 可选宿主服务：先 ctx.get（不触发未声明 inject 的告警），再退回属性访问。 */
export function service(ctx, name) {
	try {
		const v = typeof ctx.get === 'function' ? ctx.get(name) : undefined;
		if (v !== undefined && v !== null) return v;
	} catch { /* 往下 */ }
	try { return ctx[name] ?? null; } catch { return null; }
}

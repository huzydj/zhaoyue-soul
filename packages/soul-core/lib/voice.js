/**
 * voice.js —— Unified STT/TTS facade and provider registry for @zhaoyue-soul/core.
 *
 * Provider implementations live under ./voice-providers/:
 *   - stepfun.js  StepAudio-3 expressive WS/HTTP streaming & laughter rewriting
 *   - qwentts.js  Local Qwen3-TTS tier routing & streaming
 *   - cloud.js    MiMo, MiniMax, DashScope, and Volcengine adapters
 */
import { civilDate, shiftDate } from './civil-time.js';
import { safeDownload } from './safe-download.js';
import { getKv, setKv } from './storage/kv.js';
import {
	DEFAULT_TIMEOUT_SEC, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC, MAX_AUDIO_BYTES, UNHEARD,
	mediaTypeOfAudio, pcmToMp3, mp3ToPcm, wavToPcm, timeoutMs, normalizeSttBase, askedForVoice, voiceScript
} from './voice-util.js';
import {
	isStepfunTts, isStepExpressiveModel, parseFiniteFloat, sanitizeStepInstruction,
	normalizePronunciationMap, rewriteStepfunLaughter, buildStepfunParams,
	stepExpressivePromptLines, stepfunMethods
} from './voice-providers/stepfun.js';
import {
	LOCAL_TTS_DEFAULT_BASE, LOCAL_TTS_DEFAULT_MODEL, LOCAL_TTS_DEFAULT_VOICE,
	isQwenTts, qwenTier, qwenttsMethods
} from './voice-providers/qwentts.js';
import {
	isMimoTts, STT_PROVIDERS, isMinimaxTts, isMinimaxStt, isDashScopeStt,
	isVolcTts, volcMode, volcUrl, parseVolcStream, expressiveVoice, cloudProviderMethods
} from './voice-providers/cloud.js';

export { roomProbe } from './room-probe.js';
export { audioLookup } from './companion-metric.js';

export const TTS_PROVIDERS = ['openai', 'mimo', 'volcengine', 'minimax', 'qwentts', 'stepfun'];
export {
	MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC, UNHEARD, pcmToMp3, mp3ToPcm, wavToPcm,
	timeoutMs, normalizeSttBase, askedForVoice, voiceScript,
	isStepfunTts, isStepExpressiveModel, parseFiniteFloat, sanitizeStepInstruction,
	normalizePronunciationMap, rewriteStepfunLaughter, buildStepfunParams, stepExpressivePromptLines,
	isQwenTts, qwenTier,
	STT_PROVIDERS, isMinimaxTts, isMinimaxStt, isDashScopeStt, isVolcTts, volcMode, volcUrl, parseVolcStream
};

export function voiceConfig(raw, embedding = {}) {
	const v = raw ?? {};
	const str = (x, d = '') => (typeof x === 'string' && x.trim() !== '' ? x.trim() : d);
	const num = (x, d, lo, hi) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d; };
	const floatNum = (x, d, lo, hi) => {
		const n = parseFiniteFloat(x);
		return n !== null ? Math.round(Math.min(hi, Math.max(lo, n)) * 100) / 100 : d;
	};
	// 老配置只有 baseURL / apiKey（听说共用）→ 当作两侧的默认值
	const legacyBase = str(v.baseURL, str(embedding.baseURL, 'https://api.siliconflow.cn/v1')).replace(/\/+$/, '');
	const sameBase = str(v.baseURL) === '' || str(v.baseURL).replace(/\/+$/, '') === str(embedding.baseURL).replace(/\/+$/, '');
	const legacyKey = str(v.apiKey, sameBase ? str(embedding.apiKey) : '');
	const sttBase = normalizeSttBase(str(v.sttBaseURL, legacyBase).replace(/\/+$/, ''));
	const sttKey = str(v.sttApiKey, legacyKey);
	const ttsKey = str(v.ttsApiKey, legacyKey);
	// 说的服务商：空 = 自动认；火山引擎老版要 AppID，新版只要 API Key
	const ttsProvider = TTS_PROVIDERS.includes(str(v.ttsProvider)) ? str(v.ttsProvider) : '';
	// 听的服务商：空 = 自动认（百炼 / MiniMax 的路径和 OpenAI 不一样，猜错就静默听不到）
	const sttProvider = STT_PROVIDERS.includes(str(v.sttProvider)) ? str(v.sttProvider) : '';
	const qwen = isQwenTts(str(v.ttsBaseURL, legacyBase), str(v.ttsModel), ttsProvider);
	const stepfun = isStepfunTts(str(v.ttsBaseURL, legacyBase), str(v.ttsModel), ttsProvider);
	const ttsBase = str(v.ttsBaseURL, qwen ? LOCAL_TTS_DEFAULT_BASE : stepfun ? 'https://api.stepfun.com/v1' : legacyBase).replace(/\/+$/, '');
	const ttsModel = str(v.ttsModel, qwen ? LOCAL_TTS_DEFAULT_MODEL : stepfun ? 'stepaudio-3-tts' : 'FunAudioLLM/CosyVoice2-0.5B');
	const volc = isVolcTts(ttsBase, ttsModel, ttsProvider);
	const volcAppId = str(v.volcAppId);
	// 火山默认音色：老版（V1）用 qingxin；新版（V3）只认 2.0 音色（*_uranus_bigtts）
	const volcVoice = volcAppId === '' ? 'zh_female_shuangkuaisisi_uranus_bigtts' : 'zh_female_qingxin';
	return {
		enabled: v.enabled === true,
		// 兼容旧字段：仍然是「说」那一侧
		baseURL: ttsBase,
		apiKey: ttsKey,
		hasOwnKey: str(v.apiKey) !== '',
		sttBaseURL: sttBase,
		sttApiKey: sttKey,
		sttProvider,
		roomAllowRemoteStt: v.roomAllowRemoteStt === true,
		ttsBaseURL: ttsBase,
		ttsApiKey: ttsKey,
		// 百炼默认 qwen3-asr-flash；MiniMax 默认 asr-1.0；其余沿用硅基流动的 SenseVoice
		sttModel: str(v.sttModel, isDashScopeStt(sttBase, '', sttProvider) ? 'qwen3-asr-flash'
			: isMinimaxStt(sttBase, '', sttProvider) ? 'asr-1.0' : 'FunAudioLLM/SenseVoiceSmall'),
		ttsModel,
		// MiniMax 的音色是控制台给的 voice_id（系统音色或复刻 ID），这里不给默认值 ——
		// 填错 ID 接口会明确报错，比悄悄用一个别人的音色好。
		ttsVoice: str(v.ttsVoice, qwen ? LOCAL_TTS_DEFAULT_VOICE : volc ? volcVoice : isMimoTts(ttsBase, ttsModel) ? 'mimo_default'
			: isMinimaxTts(ttsBase, ttsModel, ttsProvider) ? 'male-qn-qingse' : 'FunAudioLLM/CosyVoice2-0.5B:anna'),
		// 火山引擎：AppID 空 = 新版控制台的 API Key 模式（token 填在 ttsApiKey），
		// 填了 = 老版 AppID + Access Token 模式；集群只有 V1 用（声音复刻填 volcano_icl）
		ttsProvider,
		volcAppId,
		volcCluster: str(v.volcCluster, 'volcano_tts'),
		volcResourceId: str(v.volcResourceId, 'seed-tts-2.0'),
		volcEndpoint: str(v.volcEndpoint),
		// 她什么时候发语音：never 从不 / mirror 对方发语音时可以 / sometimes 偶尔自己想发
		speak: ['never', 'mirror', 'sometimes'].includes(v.speak) ? v.speak : 'mirror',
		maxChars: num(v.maxChars, 60, 10, 200),
		ttsPerDay: num(v.ttsPerDay, 30, 0, 500),
		sttPerDay: num(v.sttPerDay, 200, 0, 2000),
		// 单次请求最多等多久（秒）；听和说共用一个上限
		timeoutSec: num(v.timeoutSec, DEFAULT_TIMEOUT_SEC, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC),
		// StepAudio-2.5 / 3 表达语音与精细控制（默认关闭，仅 QQ 及其转接通道在开启时生效）
		stepExpressive: v.stepExpressive === true,
		ttsSpeed: floatNum(v.ttsSpeed, 1.0, 0.5, 2.0),
		ttsVolume: floatNum(v.ttsVolume, 1.0, 0.1, 2.0),
		stepBaseInstruction: sanitizeStepInstruction(v.stepBaseInstruction, 200),
		pronunciationMap: normalizePronunciationMap(v.pronunciationMap)
	};
}

/** 这一轮里有人点名要她发语音（"发条语音""语音说""说给我听""想听你声音"）。 */

export function voiceLines({ v, ttsReady = false, session = {}, speakers = [], where = 'QQ', relay = false }) {
	const asked = askedForVoice(speakers);
	const voiceIn = session.voiceIn === true;
	const stepExpressive = v.stepExpressive === true && isStepExpressiveModel(v.ttsBaseURL, v.ttsModel, v.ttsProvider);
	const direction = expressiveVoice(v)
		? '普通话照常写。想说出前后转折可写 [语音]<cot text=故作镇定>前半句，</cot><cot text=轻声带笑>后半句。</cot>；整句一个语气可写 [语音]【语气：声音放轻】台词。'
		: stepExpressive
			? '平时自然说，不用每条都加标记；需要明显情绪时可按需用：整句语气写 [语音]【语气：轻声温柔】台词（简短描述即可）；局部动作或转折写 <cot text=轻笑>前半句，</cot><cot text=轻声>后半句。</cot>（一条最多两三处，仅放简短提示词如 轻笑/叹气/轻声/压低声音/撒娇，别塞长解释），可按需组合使用。'
			: isQwenTts(v.ttsBaseURL, v.ttsModel, v.ttsProvider)
				? '普通话照常写；只有明确想俏皮逗他时，整句开头可写 [语音]【语气：俏皮】台词，平时直接写台词。'
				: '';
	const how = `想用语音说的话单独起一段、开头写 [语音] 并与前后文字各空一行（标记和台词在同一行别换行，≤${v.maxChars} 字，口语，别带表情和链接`;
	if (where === 'QQ') {
		if (ttsReady && v.speak !== 'never' && (v.speak === 'sometimes' || voiceIn || asked)) {
			const timing = asked
				? '对方如果明确让你这次发语音，就直接用语音回应'
				: voiceIn ? '对方发来语音，可以自然地用语音回一句' : '平时打字，想哄他、亲昵地道晚安或想让他听出语气时，可以偶尔发一句短语音';
			return [`[语音] ${timing}。${how}）。对方要文字时用文字。${direction}`];
		}
		return asked ? ['[语音] 你现在发不了语音（没开 / 没配好 / 设成了不发），只能打字；ta 要语音就直说发不了，别编别的理由。'] : [];
	}
	if (!asked && !voiceIn) return [];
	return [relay
		? `[语音] ${where}私信发不了语音。${how}），这段会发到 ta 的 QQ 私聊；再另起一段用你自己的话跟 ta 说一声去 QQ 听。${direction}`
		: `[语音] ${where}私信发不了语音，只能打字；ta 要语音就直说这边发不了，别编别的理由。`];
}

const EXT = { 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/silk': 'silk', 'audio/amr': 'amr' };


export class VoiceService {
	/**
	 * @param {object} deps
	 * @param {import('node:sqlite').DatabaseSync} deps.db
	 * @param {() => ReturnType<typeof voiceConfig>} deps.getConfig
	 * @param {typeof fetch} [deps.fetchImpl]
	 * @param {(level: string, msg: string) => void} [deps.log]
	 */
	constructor({ db, getConfig, fetchImpl = globalThis.fetch, wsImpl = null, allowWs = null, log }) {
		Object.assign(this, { db, getConfig, fetchImpl, wsImpl, allowWs });
		this.log = log ?? (() => {});
		this.lastError = '';
		this.pending = { stt: 0, tts: 0 };
	}

	ready() {
		const c = this.getConfig();
		const qwen = isQwenTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider);
		return c.enabled && (c.sttApiKey !== '' || c.ttsApiKey !== '' || (qwen && c.ttsBaseURL !== ''));
	}

	/** 听 / 说各自的接口能用吗。 */
	readyFor(kind) {
		const c = this.getConfig();
		const qwen = isQwenTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider);
		const volc = isVolcTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider);
		// 本地 qwentts 走本机回环，不需要 API Key；火山新版（没填 AppID）只要 API Key；老版（V1）还要 AppID 才能签 app 段
		const ttsReady = qwen
			? c.ttsBaseURL !== ''
			: c.ttsApiKey !== '' && (!volc || volcMode(c) !== 'v1' || c.volcAppId !== '');
		return c.enabled && (kind === 'tts' ? ttsReady : c.sttApiKey !== '');
	}

	/** 今天还能用几次（kind = stt / tts）。 */
	quotaLeft(kind) {
		const c = this.getConfig();
		const day = civilDate(Date.now());
		const used = getKv(this.db, `voice.count.${day}`, {}) ?? {};
		return (kind === 'tts' ? c.ttsPerDay : c.sttPerDay) - (Number(used[kind]) || 0);
	}

	availableQuota(kind) {
		return this.quotaLeft(kind) - this.pending[kind];
	}

	count(kind) {
		const day = civilDate(Date.now());
		const used = getKv(this.db, `voice.count.${day}`, {}) ?? {};
		used[kind] = (Number(used[kind]) || 0) + 1;
		setKv(this.db, `voice.count.${day}`, used);
		this.db.prepare("DELETE FROM kv WHERE key LIKE 'voice.count.%' AND key < ?").run(`voice.count.${shiftDate(day, -7)}`);
	}

	/** 发一个请求；kind = 'stt' | 'tts'，两侧各用自己的地址和 key。 */
	async post(path, init, kind = 'tts') {
		const c = this.getConfig();
		const baseURL = kind === 'stt' ? c.sttBaseURL : c.ttsBaseURL;
		const apiKey = kind === 'stt' ? c.sttApiKey : c.ttsApiKey;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs(c));
		timer.unref?.();
		try {
			const res = await this.fetchImpl(`${baseURL}${path}`, { ...init, signal: controller.signal, headers: { authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) } });
			if (!res.ok) throw new Error(`HTTP ${res.status}${await res.text().then((t) => `：${t.slice(0, 120)}`).catch(() => '')}`);
			return res;
		} finally {
			clearTimeout(timer);
		}
	}

	/** 音频 → 文字；听不了 / 没开 / 用完了返回 null。 */
	async transcribe(bytes, { allowEmpty = false } = {}) {
		if (!this.readyFor('stt') || !bytes || bytes.length === 0 || bytes.length > MAX_AUDIO_BYTES) return null;
		if (this.availableQuota('stt') <= 0) { this.lastError = '今天听语音的次数用完了或正在使用'; return null; }
		const c = this.getConfig();
		const type = mediaTypeOfAudio(bytes);
		this.pending.stt++;
		try {
			// 三家接口形状不同，猜错就是「一直听不到」：
			//   · 百炼 Qwen-ASR → /chat/completions + messages 里的 input_audio 块
			//   · MiniMax      → /v1/speech_to_text（multipart，模型 asr-1.0）
			//   · 其余（硅基流动 / OpenAI）→ /audio/transcriptions（multipart）
			const text = isDashScopeStt(c.sttBaseURL, c.sttModel, c.sttProvider)
				? await this.dashscopeTranscribe(c, bytes, type)
				: isMinimaxStt(c.sttBaseURL, c.sttModel, c.sttProvider)
					? await this.minimaxTranscribe(c, bytes, type)
					: await this.openaiTranscribe(c, bytes, type);
			this.count('stt');
			this.lastError = '';
			return text === '' && !allowEmpty ? null : text.slice(0, 500);
		} catch (error) {
			this.lastError = `听语音失败：${String(error instanceof Error ? error.message : error)}`;
			this.log('warn', `[fish-soul] ${this.lastError}`);
			return null;
		} finally {
			this.pending.stt--;
		}
	}

	/** OpenAI 兼容：multipart，POST /audio/transcriptions。 */
	async openaiTranscribe(c, bytes, type) {
		const form = new FormData();
		form.append('model', c.sttModel);
		form.append('file', new Blob([bytes], { type }), `voice.${EXT[type] ?? 'mp3'}`);
		const res = await this.post('/audio/transcriptions', { method: 'POST', body: form }, 'stt');
		const json = await res.json();
		// SenseVoice 会带 <|zh|><|NEUTRAL|> 这类标签
		return String(json?.text ?? '').replace(/<\|[^|]*\|>/g, '').trim();
	}

	/** MiniMax：multipart，POST /v1/speech_to_text，返回 { text }。 */
	async minimaxTranscribe(c, bytes, type) {
		const form = new FormData();
		form.append('model', c.sttModel || 'asr-1.0');
		form.append('file', new Blob([bytes], { type }), `voice.${EXT[type] ?? 'mp3'}`);
		const res = await this.post('/speech_to_text', { method: 'POST', body: form }, 'stt');
		const json = await res.json();
		const code = json?.base_resp?.status_code;
		if (code !== undefined && Number(code) !== 0) {
			throw new Error(`接口返回 ${code}${json.base_resp.status_msg ? `：${json.base_resp.status_msg}` : ''}`);
		}
		return String(json?.text ?? '').trim();
	}

	/**
	 * 阿里百炼：走 OpenAI 兼容的 /chat/completions，音频以 data URI 放进 input_audio。
	 *
	 * 🔴 不能走 /audio/transcriptions —— 百炼没有那个端点。这是「填了百炼却一直听不到」
	 *    的唯一原因（请求 404，catch 成「听语音失败」，界面上只剩一句听不到）。
	 */
	async dashscopeTranscribe(c, bytes, type) {
		const mime = type === 'unknown' ? 'audio/mpeg' : type;
		const dataUri = `data:${mime};base64,${bytes.toString('base64')}`;
		const res = await this.post('/chat/completions', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				model: c.sttModel || 'qwen3-asr-flash',
				messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri } }] }],
				stream: false
			})
		}, 'stt');
		const json = await res.json();
		// 兼容两种回法：chat/completions 的 content，或万一走了别的形状的 text
		const content = json?.choices?.[0]?.message?.content;
		if (typeof content === 'string') return content.trim();
		if (Array.isArray(content)) {
			return content.map((x) => String(x?.text ?? '')).join('').trim();
		}
		return String(json?.text ?? '').trim();
	}

	/** 文字 → mp3（Buffer）；失败 / 没开 / 用完了返回 null（调用方改发文字）。 */
	async synthesize(text, options = {}) {
		const signal = options?.signal;
		if (signal?.aborted) return null;
		const parsed = voiceScript(text);
		const script = options?.script
			? {
				...parsed,
				additions: parsed.additions ?? options.script.additions ?? null,
				wire: parsed.wire === parsed.text && options.script.wire ? options.script.wire : parsed.wire,
				instruction: parsed.instruction || options.script.instruction || '',
				spans: parsed.spans ?? (parsed.text === options.script.text ? (options.script.spans ?? null) : null)
			}
			: parsed;
		const t = parsed.text;
		if (!this.readyFor('tts') || t === '') return null;
		const c = this.getConfig();
		if ([...t].length > c.maxChars) return null;
		const expressive = options?.expressive === true;
		if (isStepfunTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider) && buildStepfunParams(c, t, script, { expressive }).input === '') {
			return null;
		}
		if (this.availableQuota('tts') <= 0) { this.lastError = '今天发语音的次数用完了或正在使用'; return null; }
		this.pending.tts++;
		try {
			const bytes = isQwenTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider)
				? await this.qwenSpeech(c, t, script)
				: isStepfunTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider)
					? await this.stepfunSpeech(c, t, { script, expressive, signal })
					: isVolcTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider)
						? await this.volcSpeech(c, t, script)
						: isMinimaxTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider)
							? await this.minimaxSpeech(c, t)
							: isMimoTts(c.ttsBaseURL, c.ttsModel)
								? await this.mimoSpeech(c, t)
								: await this.openaiSpeech(c, t);
			if (signal?.aborted) return null;
			if (bytes === null || bytes.length === 0) throw new Error('返回的音频是空的');
			this.count('tts');
			this.lastError = '';
			return bytes;
		} catch (error) {
			if (signal?.aborted) return null;
			this.lastError = `合成语音失败：${String(error instanceof Error ? error.message : error)}`;
			this.log('warn', `[fish-soul] ${this.lastError}`);
			return null;
		} finally {
			this.pending.tts--;
		}
	}

	/** OpenAI 兼容：POST /audio/speech，返回音频字节。 */
	async openaiSpeech(c, t) {
		const res = await this.post('/audio/speech', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ model: c.ttsModel, input: t, voice: c.ttsVoice, response_format: 'mp3' })
		}, 'tts');
		return Buffer.from(await res.arrayBuffer());
	}

	/** 阶跃星辰 StepAudio TTS：优先走 WebSocket 真流式（24kHz PCM，首包 ~0.2-0.5s）；HTTP 保留作测试/降级回退。 */
	async fetchQqRecord(channel, rec) {
		const fromData = async (d) => {
			if (!d) return null;
			const encoded = typeof d.base64 === 'string' ? d.base64.replace(/^base64:\/\//, '') : '';
			if (encoded && encoded.length <= Math.ceil(MAX_AUDIO_BYTES / 3) * 4) {
				const bytes = Buffer.from(encoded, 'base64');
				if (bytes.length && bytes.length <= MAX_AUDIO_BYTES) return bytes;
			}
			const p = String(d.file ?? d.path ?? '');
			const url = String(d.url ?? (/^https?:/i.test(p) ? p : ''));
			return url ? await safeDownload(url, { maxBytes: MAX_AUDIO_BYTES, timeoutMs: 8000 }) : null;
		};
		try {
			if (rec.file && typeof channel?.call === 'function') {
				const bytes = await fromData(await channel.call('get_record', { file: rec.file, out_format: 'mp3' }));
				if (bytes) return bytes;
			}
		} catch { /* 退回 url */ }
		try { return await fromData(rec); } catch { return null; }
	}

	state() {
		const c = this.getConfig();
		return {
			enabled: c.enabled, baseURL: c.baseURL, hasApiKey: c.apiKey !== '', hasOwnKey: c.hasOwnKey,
			ttsProvider: c.ttsProvider, volcAppId: c.volcAppId, volcCluster: c.volcCluster, volcResourceId: c.volcResourceId,
			volcMode: volcMode(c), hasVolcAppId: c.volcAppId !== '',
			sttProvider: c.sttProvider, roomAllowRemoteStt: c.roomAllowRemoteStt, sttModel: c.sttModel, ttsModel: c.ttsModel, ttsVoice: c.ttsVoice, speak: c.speak, maxChars: c.maxChars,
			ttsPerDay: c.ttsPerDay, sttPerDay: c.sttPerDay, timeoutSec: c.timeoutSec, ttsLeft: Math.max(0, this.quotaLeft('tts')), sttLeft: Math.max(0, this.quotaLeft('stt')),
			stepExpressive: c.stepExpressive, ttsSpeed: c.ttsSpeed, ttsVolume: c.ttsVolume,
			stepBaseInstruction: c.stepBaseInstruction, pronunciationMap: c.pronunciationMap,
			lastError: this.lastError
		};
	}
}


Object.assign(VoiceService.prototype, stepfunMethods, qwenttsMethods, cloudProviderMethods);

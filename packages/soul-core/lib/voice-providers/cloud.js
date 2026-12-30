/**
 * voice-providers/cloud.js —— MiMo, MiniMax, DashScope, and Volcengine TTS/STT provider adapters.
 */
import { randomUUID } from 'node:crypto';
import { timeoutMs, voiceScript } from '../voice-util.js';

/**
 * MiMo（小米）的 TTS 走 /chat/completions + audio 字段，不是 OpenAI 的 /audio/speech。
 * 认这个 hint 是为了不改用户填的模型名就能自动选对调用方式。
 */
export function isMimoTts(baseURL, model) {
	const host = String(baseURL ?? '').toLowerCase();
	const m = String(model ?? '').toLowerCase();
	return host.includes('xiaomimimo') || /^mimo-.*tts/.test(m);
}

/** 能填进「说的服务商」的值；空串 = 按地址 / 模型自动认。 */

export const STT_PROVIDERS = ['openai', 'minimax', 'dashscope'];

/**
 * MiniMax TTS：POST /v1/t2a_v2，请求体是它自己的结构（voice_setting / audio_setting），
 * 🔴 响应里 `data.audio` 是 **hex** 编码，不是 base64 —— 按 base64 解会得到一堆乱码字节，
 * 发出去是一条没人能听的语音。这是最容易踩的一个坑。
 */
export function isMinimaxTts(baseURL, model, provider = '') {
	if (provider === 'minimax') return true;
	if (provider !== '') return false;
	const host = String(baseURL ?? '').toLowerCase();
	const m = String(model ?? '').toLowerCase();
	return host.includes('minimax') || /^(?:speech-\d|t2a_)/.test(m);
}

/**
 * MiniMax STT：POST /v1/speech_to_text，multipart（model + file），响应 `{ text }`。
 * 形状跟 OpenAI 的 /audio/transcriptions 像，但路径不同、模型名是 `asr-1.0`。
 */
export function isMinimaxStt(baseURL, model, provider = '') {
	if (provider === 'minimax') return true;
	if (provider !== '') return false;
	const host = String(baseURL ?? '').toLowerCase();
	const m = String(model ?? '').toLowerCase();
	return host.includes('minimax') || /^asr-/.test(m);
}

/**
 * 阿里百炼（DashScope）的 Qwen-ASR **没有** `/audio/transcriptions`。
 *
 * 它的 OpenAI 兼容模式走的是 `/chat/completions`（音频放在 messages 里的
 * `input_audio` 块），原生模式是 `/api/v1/services/aigc/multimodal-generation/generation`。
 * 把百炼的地址填进「听」却按 /audio/transcriptions 去调 → 404/400，
 * 表现就是「发了语音她一直说听不到」。
 */
export function isDashScopeStt(baseURL, model, provider = '') {
	if (provider === 'dashscope') return true;
	if (provider !== '') return false;
	const host = String(baseURL ?? '').toLowerCase();
	const m = String(model ?? '').toLowerCase();
	return host.includes('dashscope') || host.includes('maas.aliyuncs.com') || /^(?:qwen[\d.]*-asr|paraformer|sensevoice)/.test(m);
}

/**
 * 火山引擎（豆包语音）的 TTS 不是 OpenAI 接口：走 /api/v1/tts，鉴权头是
 * `Authorization: Bearer; <token>`，音频以 base64 回在 data 里。
 * 显式选了服务商就听它的，没选才按地址 / 模型猜。
 */
export function isVolcTts(baseURL, model, provider = '') {
	if (provider === 'volcengine') return true;
	if (provider !== '') return false;
	const host = String(baseURL ?? '').toLowerCase();
	const m = String(model ?? '').toLowerCase();
	// 别用 /^volc|doubao/：`volcano_tts`（火山自己的集群名，不是模型名）也会被命中。
	// 认的是「volc-」「volcengine」「doubao」开头的模型名。
	return host.includes('openspeech.bytedance.com') || /^(?:volc[-_]|volcengine|doubao)/.test(m);
}

/**
 * 火山有两种鉴权，靠有没有 AppID 区分：
 *  - 新版控制台只给 API Key（不给 AppID）→ V3 接口 /api/v3/tts/unidirectional，头是 X-Api-Key；
 *  - 老版控制台是 AppID + Access Token → V1 接口 /api/v1/tts，头是 `Bearer; token`。
 */
export function volcMode(c) {
	return String(c?.volcAppId ?? '') === '' ? 'v3' : 'v1';
}

export function expressiveVoice(c) {
	return isVolcTts(c.ttsBaseURL, c.ttsModel, c.ttsProvider) && volcMode(c) === 'v3' && c.volcResourceId === 'seed-icl-2.0';
}

/**
 * 火山合成的完整地址。填了 volcEndpoint 就照用；接口地址看着像火山就用它；
 * 沿用硅基 / MiMo 那套默认地址的（或者干脆没填）回落到火山官方地址。
 * proxy 这类自定义地址原样保留，按模式补路径。
 */
export function volcUrl(c) {
	const base = String(c?.ttsBaseURL ?? '').replace(/\/+$/, '');
	const borrowed = /siliconflow|xiaomimimo|openai\.com|deepseek/i.test(base);
	const own = base !== '' && !borrowed;
	const configured = String(c?.volcEndpoint ?? '').replace(/\/+$/, '');
	if (configured !== '') return configured;
	const path = volcMode(c) === 'v3' ? '/api/v3/tts/unidirectional' : '/api/v1/tts';
	if (own) return /\/api\/v\d+\//i.test(base) ? base : `${base}${path}`;
	return `https://openspeech.bytedance.com${path}`;
}

/**
 * V3 接口回来的是「拼在一起的 JSON」：一截一截的 {code:0,data:"<base64>"}，最后跟一个
 * {code:20000000,message:"OK"}。按大括号配对切，字符串里的括号和转义先跳过。
 * 有的实现会在前面加 `data: `（SSE 风格），先去掉。
 */
export function parseVolcStream(text) {
	const src = String(text ?? '').replace(/^\s*data:\s*/gm, '').trim();
	const out = [];
	let depth = 0;
	let start = -1;
	let inStr = false;
	let esc = false;
	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (inStr) {
			if (esc) esc = false;
			else if (ch === '\\') esc = true;
			else if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"') { inStr = true; continue; }
		if (ch === '{') { if (depth === 0) start = i; depth++; continue; }
		if (ch === '}') {
			depth--;
			if (depth === 0 && start >= 0) {
				try { out.push(JSON.parse(src.slice(start, i + 1))); } catch { throw new Error(`返回内容不是合法 JSON：${src.slice(start, start + 80)}`); }
				start = -1;
			}
		}
	}
	return out;
}

/** 配置里的秒数 → 毫秒（单独拎出来，测试不用真等）。 */

export const cloudProviderMethods = {
	async mimoSpeech(c, t) {
		const res = await this.post('/chat/completions', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				model: c.ttsModel,
				messages: [
					{ role: 'user', content: '请用自然口语的方式朗读下面这句话' },
					{ role: 'assistant', content: t }
				],
				audio: { format: 'mp3', voice: c.ttsVoice || 'mimo_default' },
				stream: false
			})
		}, 'tts');
		const json = await res.json();
		const data = json?.choices?.[0]?.message?.audio?.data;
		if (typeof data !== 'string' || data === '') throw new Error('接口没回音频数据');
		return Buffer.from(data, 'base64');
	},

	/**
	 * MiniMax TTS：POST /t2a_v2，请求体是它自己的结构。
	 *
	 * 🔴 `data.audio` 是 **hex**，不是 base64。按 base64 解不会报错，只会得到一堆乱码字节，
	 *    发出去是一条没人能听的语音 —— 所以这里必须 hex 解。
	 * `voice_id` 就是控制台里看到的音色 ID（系统音色或复刻出来的 ID）。
	 */
	async minimaxSpeech(c, t) {
		// 控制台里看到的音色名（「青年男声」「我的复刻音色」）不是 voice_id，填进去只会拿到
		// 一次 200 + base_resp 报错。在这里先说清楚，省掉一次白跑的请求。
		if (!/^[A-Za-z0-9_.:-]+$/.test(c.ttsVoice)) {
			throw new Error(`音色要填 MiniMax 控制台的 voice_id（英文/数字，如 male-qn-qingse 或复刻出来的 ID），不能填音色名「${c.ttsVoice}」`);
		}
		const res = await this.post('/t2a_v2', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				model: c.ttsModel || 'speech-02-hd',
				text: t,
				stream: false,
				voice_setting: { voice_id: c.ttsVoice, speed: 1, vol: 1, pitch: 0 },
				audio_setting: { format: 'mp3', sample_rate: 32000, bitrate: 128000, channel: 1 }
			})
		}, 'tts');
		const json = await res.json();
		const code = json?.base_resp?.status_code;
		if (code !== undefined && Number(code) !== 0) {
			throw new Error(`接口返回 ${code}${json.base_resp.status_msg ? `：${json.base_resp.status_msg}` : ''}`);
		}
		const hex = json?.data?.audio;
		if (typeof hex !== 'string' || hex === '') throw new Error('接口没回音频数据');
		if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) throw new Error('返回的音频不是 hex');
		return Buffer.from(hex, 'hex');
	},

	/**
	 * 火山引擎（豆包语音）：两条路。
	 *  - V3（新版控制台，只有 API Key）：POST /api/v3/tts/unidirectional，头 X-Api-Key /
	 *    X-Api-Resource-Id，回来是一串拼在一起的 JSON，音频分段 base64。
	 *  - V1（老版，AppID + Access Token）：POST /api/v1/tts，头 `Bearer; token`，整段 base64 回在 data。
	 * 鉴权头和 OpenAI 都不一样，所以不走 post()。
	 */
	async volcSpeech(c, t, script = voiceScript(t)) {
		const url = volcUrl(c);
		const mode = volcMode(c);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs(c));
		timer.unref?.();
		let text;
		try {
			const headers = mode === 'v3'
				? {
					'content-type': 'application/json; charset=utf-8',
					'X-Api-Key': c.ttsApiKey,
					'X-Api-Resource-Id': c.volcResourceId || 'seed-tts-2.0',
					'X-Api-Request-Id': `fish-soul-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
				}
				: { 'content-type': 'application/json', authorization: `Bearer; ${c.ttsApiKey}` };
			const body = mode === 'v3'
				? {
					user: { uid: 'fish-soul' },
					req_params: { text: expressiveVoice(c) ? script.wire : t,
						...(expressiveVoice(c) ? { model: 'seed-tts-2.0-expressive',
							...(script.additions ? { additions: JSON.stringify(script.additions) } : {}) } : {}),
						speaker: c.ttsVoice, audio_params: { format: 'mp3', sample_rate: 24000 } }
				}
				: {
					app: { appid: c.volcAppId, token: c.ttsApiKey, cluster: c.volcCluster || 'volcano_tts' },
					user: { uid: 'fish-soul' },
					audio: { voice_type: c.ttsVoice, encoding: 'mp3', speed_ratio: 1.0, volume_ratio: 1.0, pitch_ratio: 1.0 },
					request: { reqid: `fish-soul-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`, text: t, text_type: 'plain', operation: 'query' }
				};
			const res = await this.fetchImpl(url, { method: 'POST', signal: controller.signal, headers, body: JSON.stringify(body) });
			if (!res.ok) {
				const detail = await res.text().then((x) => `：${x.slice(0, 160)}`).catch(() => '');
				// 老版控制台的人容易只填 Access Token、忘填 AppID ⇒ 会被当成 V3 发出去，
				// 服务端只回 401/403。这时要指名道姓地提示该填什么，否则用户无从下手。
				const hint = mode === 'v3' && (res.status === 401 || res.status === 403)
					? '（如果你用的是老版控制台的 Access Token，请把「AppID」也填上；新版 API Key 则确认 Resource ID 与开通的音色）'
					: '';
				throw new Error(`HTTP ${res.status}${detail}${hint}`);
			}
			text = await res.text();
		} finally {
			clearTimeout(timer);
		}
		if (mode === 'v3') {
			const chunks = parseVolcStream(text);
			const failed = chunks.find((j) => Number(j?.code) !== 0 && Number(j?.code) !== 20000000);
			if (failed) throw new Error(`接口返回 code ${failed.code ?? '空'}${failed.message ? `：${String(failed.message).slice(0, 80)}` : ''}`);
			const parts = chunks
				.filter((j) => Number(j?.code) === 0 && typeof j.data === 'string' && j.data !== '')
				.map((j) => Buffer.from(j.data, 'base64'))
				.filter((b) => b.length > 0);
			if (parts.length === 0) throw new Error('接口没回音频数据');
			return Buffer.concat(parts);
		}
		let json;
		try { json = JSON.parse(text); } catch { throw new Error('返回内容不是合法 JSON'); }
		if (Number(json?.code) !== 3000) throw new Error(`接口返回 code ${json?.code ?? '空'}${json?.message ? `：${String(json.message).slice(0, 80)}` : ''}`);
		if (typeof json?.data !== 'string' || json.data === '') throw new Error('接口没回音频数据');
		return Buffer.from(json.data, 'base64');
	},

	/**
	 * 拿 QQ 语音的音频：先 get_record 转 mp3，再退回消息里的 url / 本地路径。
	 * @param {{call(action: string, params: object): Promise<any>}} channel
	 * @param {{file?: string, url?: string, path?: string}} rec
	 */
};

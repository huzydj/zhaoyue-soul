/**
 * voice-providers/qwentts.js —— Local Qwen3-TTS (qwentts.cpp) tier routing, registration, and streaming.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractWavPcm, MAX_AUDIO_BYTES, mediaTypeOfAudio, mp3Format, pcmToMp3, timeoutMs, transcode, voiceScript } from '../voice-util.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
export const LOCAL_TTS_DIR = process.env.ZHAOYUE_LOCAL_TTS_DIR?.trim() || join(REPO_ROOT, 'local-tts');
export const LOCAL_TTS_VOICES_FILE = join(LOCAL_TTS_DIR, 'voices.json');
export const LOCAL_TTS_DEFAULT_BASE = 'http://127.0.0.1:17744/v1';
export const LOCAL_TTS_DEFAULT_MODEL = 'qwen3-tts-0.6b-base-q8';
export const LOCAL_TTS_DEFAULT_VOICE = process.env.ZHAOYUE_LOCAL_TTS_VOICE?.trim() || 'default';
export const LOCAL_TTS_PLAYFUL_VOICE = process.env.ZHAOYUE_LOCAL_TTS_PLAYFUL_VOICE?.trim() || 'playful';
export const LOCAL_TTS_SEEDS = { [LOCAL_TTS_DEFAULT_VOICE]: 541, [LOCAL_TTS_PLAYFUL_VOICE]: 137, 'zhaoyue-02': 541, 'zhaoyue-a': 137 };
export const PLAYFUL_CUE_RE = /俏皮|调皮|得意|坏笑|逗|打趣|嬉皮|嘿嘿|撒娇|卖萌|轻快|欢快|带笑|起哄|狡黠/;

export function isQwenTts(baseURL, model, provider = '') {
	if (provider === 'qwentts') return true;
	if (provider !== '') return false;
	const m = String(model ?? '').toLowerCase();
	return /^qwen3?-tts\b/.test(m);
}

/** 根据配置与表达标记选定本地昭玥档位与 seed（默认日常 02，明确俏皮时整句切 a）。 */
export function qwenTier(c, script = {}) {
	const configured = String(c?.ttsVoice ?? '').trim().toLowerCase();
	if (configured === LOCAL_TTS_PLAYFUL_VOICE) return { voice: LOCAL_TTS_PLAYFUL_VOICE, seed: LOCAL_TTS_SEEDS[LOCAL_TTS_PLAYFUL_VOICE] };
	const hints = [];
	if (script?.instruction) hints.push(script.instruction);
	if (Array.isArray(script?.additions?.context_texts)) hints.push(...script.additions.context_texts);
	const wire = String(script?.wire ?? '');
	for (const match of wire.matchAll(/<cot\s+text=([^<>\n]{1,40})>/gi)) hints.push(match[1]);
	if (hints.some((h) => PLAYFUL_CUE_RE.test(String(h)))) {
		return { voice: LOCAL_TTS_PLAYFUL_VOICE, seed: LOCAL_TTS_SEEDS[LOCAL_TTS_PLAYFUL_VOICE] };
	}
	const voice = String(c?.ttsVoice ?? '').trim() || LOCAL_TTS_DEFAULT_VOICE;
	const seed = LOCAL_TTS_SEEDS[voice.toLowerCase()] ?? LOCAL_TTS_SEEDS[LOCAL_TTS_DEFAULT_VOICE];
	return { voice, seed };
}


export const qwenttsMethods = {
	async registerQwenVoice(baseURL, voiceName, timeout, signal) {
		if (!existsSync(LOCAL_TTS_VOICES_FILE)) return false;
		const manifest = JSON.parse(readFileSync(LOCAL_TTS_VOICES_FILE, 'utf8'));
		const entry = manifest?.voices?.[voiceName];
		if (!entry?.file || !entry?.ref_text) return false;
		const wavPath = join(LOCAL_TTS_DIR, entry.file);
		if (!existsSync(wavPath)) return false;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeout);
		timer.unref?.();
		try {
			const res = await this.fetchImpl(`${baseURL}/audio/voices`, {
				method: 'POST',
				signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					name: voiceName,
					ref_text: entry.ref_text,
					wav_b64: readFileSync(wavPath).toString('base64')
				})
			});
			return res.ok;
		} finally {
			clearTimeout(timer);
		}
	},

	async qwenResponse(c, t, script, format, signal) {
		const baseURL = String(c.ttsBaseURL || LOCAL_TTS_DEFAULT_BASE).replace(/\/+$/, '');
		const { voice, seed } = qwenTier(c, script);
		const model = c.ttsModel || LOCAL_TTS_DEFAULT_MODEL;
		const maxNewTokens = Math.min(600, Math.max(120, [...t].length * 10));
		const payload = JSON.stringify({
			model,
			input: t,
			voice,
			language: 'Chinese',
			response_format: format,
			seed,
			max_new_tokens: maxNewTokens,
			temperature: 0.9,
			top_k: 50,
			top_p: 1.0,
			subtalker_temperature: 0.9,
			subtalker_top_k: 50,
			subtalker_top_p: 1.0,
			repetition_penalty: 1.05
		});
		const headers = { 'content-type': 'application/json' };
		if (c.ttsApiKey) headers.authorization = `Bearer ${c.ttsApiKey}`;

		const callOnce = () => this.fetchImpl(`${baseURL}/audio/speech`, {
			method: 'POST', signal, headers, body: payload
		});

		let res = await callOnce();
		if (!res.ok && (res.status === 400 || res.status === 404 || res.status === 422)) {
			const detail = await res.text().catch(() => '');
			if (/voice|not found|unknown|unregistered/i.test(detail) && await this.registerQwenVoice(baseURL, voice, timeoutMs(c), signal)) {
				res = await callOnce();
			} else {
				throw new Error(`HTTP ${res.status}${detail ? `：${detail.slice(0, 120)}` : ''}`);
			}
		}
		if (!res.ok) {
			throw new Error(`HTTP ${res.status}${await res.text().then((x) => `：${x.slice(0, 120)}`).catch(() => '')}`);
		}
		return res;
	},

	async qwenSpeech(c, t, script = voiceScript(t)) {
		const res = await this.qwenResponse(c, t, script, 'wav', AbortSignal.timeout(timeoutMs(c)));
		const raw = Buffer.from(await res.arrayBuffer());
		if (raw.length === 0) return raw;
		const type = mediaTypeOfAudio(raw);
		if (type === 'audio/mpeg') return raw;
		if (type === 'audio/wav') return await transcode(raw, ['-f', 'wav'], mp3Format, timeoutMs(c));
		throw new Error(`本地 TTS 返回了不支持的音频格式（${type}）`);
	},

	// Hold one shared quota reservation for all committed sentences of this reply.
	async streamQwen(sentences, { config, signal, maxSegmentChars = config.maxChars, onAudio, onComplete }) {
		if (!this.readyFor('tts') || !isQwenTts(config.ttsBaseURL, config.ttsModel, config.ttsProvider)
			|| this.availableQuota('tts') <= 0) throw new Error('流式语音暂不可用');
		this.pending.tts++;
		let totalBytes = 0;
		try {
			for await (const { text, script } of sentences) {
				signal.throwIfAborted();
				if (!text || [...text].length > maxSegmentChars) throw new Error('流式语音超出分段字数上限');
				const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs(config))]);
				const response = await this.qwenResponse(config, text, script, 'pcm', deadline);
				if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'audio/pcm' || !response.body) {
					await response.body?.cancel();
					throw new Error('本地 TTS 没有返回 audio/pcm');
				}
				let tail = Buffer.alloc(0);
				let sentenceBytes = 0;
				for await (const chunk of response.body) {
					deadline.throwIfAborted();
					totalBytes += chunk.length;
					sentenceBytes += chunk.length;
					if (totalBytes > MAX_AUDIO_BYTES) throw new Error('本地 TTS 音频超长');
					const bytes = tail.length ? Buffer.concat([tail, chunk]) : Buffer.from(chunk);
					const end = bytes.length - bytes.length % 2;
					for (let i = 0; i < end; i += 8192) {
						deadline.throwIfAborted();
						await onAudio(bytes.subarray(i, Math.min(i + 8192, end)));
					}
					tail = bytes.subarray(end);
				}
				if (tail.length || !sentenceBytes) throw new Error('本地 TTS 返回了不完整的 PCM');
			}
			signal.throwIfAborted();
			if (!totalBytes) throw new Error('本地 TTS 没有返回音频');
			const result = await onComplete();
			this.count('tts');
			this.lastError = '';
			return result;
		} catch (error) {
			if (!signal.aborted) {
				this.lastError = '流式语音未能完成';
				this.log('warn', '[fish-soul] ' + this.lastError);
			}
			throw error;
		} finally {
			this.pending.tts--;
		}
	},

	/**
	 * MiMo（小米）TTS：走 /chat/completions，要念的文本放在一条 assistant 消息里，
	 * 音频以 base64 回在 choices[0].message.audio.data。
	 */
};

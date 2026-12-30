import { voiceConfig, sanitizeStepInstruction, normalizePronunciationMap, parseFiniteFloat } from '../../voice.js';
import { maskKey, str, isMasked } from './http.js';

export async function handleVoiceRoute({ method, path, send, post, body, guard, deps }) {
	const { getConfig, saveConfig, voice } = deps;
	// ── 契约 23~25：语音 ──
	if (path === '/voice/state' && method === 'GET') {
		if (!voice) { send(200, { ok: false, error: '语音没起来' }); return true; }
		const cfg = getConfig();
		const c = voiceConfig(cfg.voice, cfg.embedding);
		const raw = cfg.voice ?? {};
		// 听 / 说两组：own = 这一侧自己填的（空 = 沿用公用的地址 / key）；from = 实际用的 key 从哪来
		const side = (k) => {
			const own = str(raw[`${k}ApiKey`]);
			const key = k === 'stt' ? c.sttApiKey : c.ttsApiKey;
			return {
				baseURL: str(raw[`${k}BaseURL`]), effectiveBaseURL: k === 'stt' ? c.sttBaseURL : c.ttsBaseURL,
				hasKey: key !== '', hasOwnKey: own !== '', keyMasked: maskKey(own),
				keyFrom: own !== '' ? 'own' : key === '' ? '' : c.hasOwnKey ? 'shared' : 'embedding',
				ready: voice.readyFor(k)
			};
		};
		send(200, { ok: true, ...voice.state(), apiKeyMasked: maskKey(str(raw.apiKey)), sharesEmbedding: !c.hasOwnKey && c.apiKey !== '', stt: side('stt'), tts: side('tts') });
		return true;
	}
	if (path === '/voice/config' && post) {
		if (!guard()) return true;
		const b = await body();
		const v = {};
		if (b.enabled !== undefined) v.enabled = b.enabled === true;
		for (const k of ['baseURL', 'sttBaseURL', 'ttsBaseURL', 'sttModel', 'ttsModel', 'ttsVoice', 'volcAppId', 'volcCluster', 'volcResourceId', 'volcEndpoint']) if (typeof b[k] === 'string') v[k] = str(b[k], 400);
		if (typeof b.ttsProvider === 'string' && ['', 'openai', 'mimo', 'volcengine', 'minimax', 'qwentts', 'stepfun'].includes(b.ttsProvider)) v.ttsProvider = b.ttsProvider;
		if (typeof b.sttProvider === 'string' && ['', 'openai', 'minimax', 'dashscope'].includes(b.sttProvider)) v.sttProvider = b.sttProvider;
		for (const k of ['apiKey', 'sttApiKey', 'ttsApiKey']) if (typeof b[k] === 'string' && !isMasked(b[k])) v[k] = str(b[k], 400);
		if (['never', 'mirror', 'sometimes'].includes(b.speak)) v.speak = b.speak;
		for (const k of ['maxChars', 'ttsPerDay', 'sttPerDay']) if (b[k] !== undefined && Number.isFinite(Number(b[k]))) v[k] = Math.max(0, Math.floor(Number(b[k])));
		// 等待上限：夹在 5~300 秒，防止填 0 变成从不等待 / 填太大挂死
		if (b.timeoutSec !== undefined && Number.isFinite(Number(b.timeoutSec))) v.timeoutSec = Math.min(300, Math.max(5, Math.floor(Number(b.timeoutSec))));
		if (b.stepExpressive !== undefined) v.stepExpressive = b.stepExpressive === true;
		if (b.roomAllowRemoteStt !== undefined) v.roomAllowRemoteStt = b.roomAllowRemoteStt === true;
		const parsedSpeed = parseFiniteFloat(b.ttsSpeed);
		if (parsedSpeed !== null) {
			v.ttsSpeed = Math.round(Math.min(2.0, Math.max(0.5, parsedSpeed)) * 100) / 100;
		}
		const parsedVolume = parseFiniteFloat(b.ttsVolume);
		if (parsedVolume !== null) {
			v.ttsVolume = Math.round(Math.min(2.0, Math.max(0.1, parsedVolume)) * 100) / 100;
		}
		if (typeof b.stepBaseInstruction === 'string') v.stepBaseInstruction = sanitizeStepInstruction(b.stepBaseInstruction, 200);
		if (b.pronunciationMap !== undefined) v.pronunciationMap = normalizePronunciationMap(b.pronunciationMap);
		saveConfig({ voice: v });
		send(200, { ok: true, ...(voice?.state() ?? {}) });
		return true;
	}
	if (path === '/voice/test' && post) {
		if (!guard()) return true;
		if (!voice?.readyFor('tts')) { send(200, { ok: false, error: '先打开语音并填好「说」那边的 key' }); return true; }
		const b = await body();
		if (String(b.text ?? '').length > 2048) { send(200, { ok: false, error: '试听输入太长' }); return true; }
		const text = str(b.text, 2048) || '你好呀，听得清吗？';
		try {
			const buf = await voice.synthesize(text, { test: true, expressive: true });
			if (!buf) { send(200, { ok: false, error: voice.lastError || '没合成出来（字太多或今天次数用完了）' }); return true; }
			send(200, { ok: true, mediaType: 'audio/mpeg', base64: Buffer.from(buf).toString('base64') });
		} catch (error) {
			send(200, { ok: false, error: String(error instanceof Error ? error.message : error) });
		}
		return true;
	}
	return false;
}

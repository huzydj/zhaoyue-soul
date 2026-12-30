/**
 * voice-providers/stepfun.js —— StepFun / StepAudio-3 TTS helpers, laughter rewriter, and WS/HTTP streaming.
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	MAX_AUDIO_BYTES, STEP_MAX_INLINE_CUES, STEP_MAX_CUE_CHARS,
	extractWavPcm, mediaTypeOfAudio, mp3ToPcm, pcmFormat, pcmToMp3, sanitizeStepInstruction, timeoutMs, transcode, voiceScript
} from '../voice-util.js';
import { isStepExpressiveModel, isStepfunTts, stepExpressivePromptLines } from '@zhaoyue-soul/shared/voice-text';
export { sanitizeStepInstruction, isStepExpressiveModel, isStepfunTts, stepExpressivePromptLines };

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
let cachedWsCtor = null;
export function loadWsCtor() {
	if (cachedWsCtor) return cachedWsCtor;
	const candidates = [
		process.env.DSH_APP_DIR && join(process.env.DSH_APP_DIR, 'package.json'),
		join(REPO_ROOT, 'app', 'package.json'),
		join(REPO_ROOT, 'package.json'),
	].filter((p) => p && existsSync(p));
	for (const anchor of candidates) {
		try {
			cachedWsCtor = createRequire(anchor)('ws');
			return cachedWsCtor;
		} catch { /* try next */ }
	}
	try {
		cachedWsCtor = createRequire(import.meta.url)('ws');
		return cachedWsCtor;
	} catch {
		return null;
	}
}

const STEP_TTS_MAX_INPUT_CHARS = 500;
const STEP_PRONUNCIATION_MAX_ENTRIES = 50;
const STEP_PRONUNCIATION_MAX_TOTAL_CHARS = 2000;
const STEP_PRONUNCIATION_ENTRY_RE = /^[^/\r\n]{1,24}\/[^/\r\n]{1,40}$/u;
const STEP_ALLOWED_ERROR_CODES = new Set([
	'request_params_invalid',
	'invalid_request_error',
	'invalid_parameter',
	'invalid_param',
	'rate_limit_exceeded',
	'insufficient_quota',
	'authentication_error',
	'invalid_api_key',
	'model_not_found',
	'server_error',
	'service_unavailable'
]);
const STEP_PARAM_ERROR_CODES = new Set([
	'request_params_invalid',
	'invalid_request_error',
	'invalid_parameter',
	'invalid_param'
]);
const STEP_WS_PARAM_HINT_RE = /\b(?:instruction|pronunciation_map|speed_ratio|volume_ratio|voice_label|request_params_invalid|invalid_param|invalid_parameter)\b/i;
const transientWsErrors = new Set(['ECONNRESET','ECONNREFUSED','EPIPE','EAI_AGAIN','ETIMEDOUT','ENETUNREACH','EHOSTUNREACH']);
function transientWsFailure(error) {
	if (!Array.isArray(error?.errors)) return transientWsErrors.has(error?.code);
	return (!error.code || transientWsErrors.has(error.code)) && error.errors.length > 0 &&
		error.errors.every(cause => transientWsErrors.has(cause?.code));
}
const transientWsStatus = new Set([500,502,503,504]);
const transientWsCodes = new Set(['server_error','service_unavailable']);
const switchToHttp = (error, signal) => !signal.aborted && error?.stepfunTransient === true &&
	error.receivedAudio === false && error.sentencesStarted === false;

export function parseFiniteFloat(x) {
	if (typeof x === 'number') return Number.isFinite(x) ? x : null;
	if (typeof x === 'string') {
		const trimmed = x.trim();
		if (trimmed === '') return null;
		const n = Number(trimmed);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

async function readStepfunAudio(res, signal) {
	try {
		return Buffer.from(await res.arrayBuffer());
	} catch (error) {
		if (signal?.aborted) throw new Error('阶跃 HTTP 音频读取已取消或超时');
		if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('阶跃 HTTP 音频读取超时或已中断');
		throw new Error('阶跃 HTTP 音频读取失败');
	}
}

async function readBoundedText(res, maxBytes = 4096) {
	try {
		if (!res?.body || typeof res.body.getReader !== 'function') return '';
		const reader = res.body.getReader();
		const chunks = [];
		let size = 0;
		try {
			while (size < maxBytes) {
				const { done, value } = await reader.read();
				if (done || !value) break;
				const remain = maxBytes - size;
				chunks.push(value.length > remain ? value.subarray(0, remain) : value);
				size += Math.min(value.length, remain);
			}
		} finally {
			try { await reader.cancel(); } catch {}
		}
		return Buffer.concat(chunks).toString('utf8');
	} catch {
		return '';
	}
}

function stepInstructionMaxChars(model) {
	return /^stepaudio-2\.5-tts$/i.test(String(model ?? '').trim()) ? 200 : 500;
}

export function normalizePronunciationMap(raw) {
	const list = Array.isArray(raw)
		? raw
		: typeof raw === 'string'
			? raw.split(/\r?\n/)
			: [];
	const out = [];
	const seen = new Set();
	let totalChars = 0;
	for (const item of list) {
		if (out.length >= STEP_PRONUNCIATION_MAX_ENTRIES) break;
		const cleaned = String(item ?? '')
			.replace(/[\x00-\x1f\x7f]+/g, '')
			.trim();
		if (!STEP_PRONUNCIATION_ENTRY_RE.test(cleaned)) continue;
		const [word, reading] = cleaned.split('/');
		const norm = `${word.trim()}/${reading.trim()}`;
		if (!STEP_PRONUNCIATION_ENTRY_RE.test(norm) || seen.has(norm)) continue;
		const len = [...norm].length;
		if (totalChars + len > STEP_PRONUNCIATION_MAX_TOTAL_CHARS) break;
		seen.add(norm);
		out.push(norm);
		totalChars += len;
	}
	return out;
}

function stripStepfunBrackets(s) {
	return String(s ?? '').replace(/[()（）]/g, '');
}

const STEP_LAUGH_SENTENCE_RE = /[^。！？!?\n]+(?:[。！？!?]+[”」』’]*|\n|$)|[。！？!?\n]+/gu;
const STEP_LAUGH_PURE_RE = /^[，,、。！？!?~～…♡\s]*(?:[啊噗]?哈{2,}[，,、。！？!?~～…♡\s]*)+$/u;
const STEP_LAUGH_LEAD3_RE = /^[啊噗]?哈{3,}([，,、~～…\s]*)(.+)$/u;
const STEP_LAUGH_LEAD2_RE = /^[啊噗]?哈哈([，,、~～…\s]+)(.+)$/u;
const STEP_LAUGH_TAIL3_RE = /([，,、\s~～]*)哈{3,}([。！？!?~～…♡”」』’\s]*)$/u;
const STEP_LAUGH_MID3_RE = /([，,、\s~～]*)哈{3,}([，,、\s~～]*)/gu;
const HAS_WORD_RE = /[\p{L}\p{N}]/u;

/**
 * 统一改写 StepAudio 文本中的连续笑声（「哈哈哈+」及句首/独立「哈哈」），
 * 覆盖 QQ 语音、面板试听、桌宠私聊/共享陪伴与房间语音，且不改动聊天原文、字幕与缓存前缀：
 *  - 独立纯笑声 / 句首笑声：折叠为 `(轻笑)哈哈`（老模型或 400 基线回退时不带括号）；
 *  - 句尾 / 句中口癖式「哈哈哈+」：去掉字面冗余「哈」字并保留原句末标点，改由 `(开心)` 带笑读完整句；
 *  - 严格避开单字「哈」（哈士奇/哈基米/哈尔滨）与两字固定词（打哈哈/哈哈镜/笑哈哈/哈哈大笑）及句尾两字「，哈哈。」。
 */
export function rewriteStepfunLaughter(raw, { allowCue = true, hasCue = false, hasInstruction = false } = {}) {
	const src = String(raw ?? '');
	if (!src || !src.includes('哈哈')) return { text: src, usedCue: false };
	const chunks = src.match(STEP_LAUGH_SENTENCE_RE) ?? [src];
	let usedCue = false;
	const out = chunks.map((seg) => {
		const leadWs = seg.match(/^\s*/)[0];
		const trimmedStart = seg.slice(leadWs.length);
		const trailWs = trimmedStart.match(/\s*$/)[0];
		const core = trimmedStart.slice(0, trimmedStart.length - trailWs.length);
		if (!core || !core.includes('哈哈')) return seg;

		// 1. 整段纯笑声（如「哈哈哈」「哈哈哈哈哈！」「……哈哈哈」「哈哈」）
		if (STEP_LAUGH_PURE_RE.test(core)) {
			if (allowCue && !hasCue) {
				usedCue = true;
				return `${leadWs}(轻笑)哈哈！${trailWs}`;
			}
			return `${leadWs}哈哈！${trailWs}`;
		}

		// 2. 句首笑声（3+「哈」或带停顿分隔的 2「哈」，避开「哈哈镜」「哈哈大笑」）
		let prefix = '';
		let body = core;
		let alreadySmiled = false;
		const leadMatch = body.match(STEP_LAUGH_LEAD3_RE) || body.match(STEP_LAUGH_LEAD2_RE);
		if (leadMatch) {
			const rest = leadMatch[2].replace(/^[，,、\s]+/u, '');
			if (rest && HAS_WORD_RE.test(rest)) {
				if (allowCue && !hasCue) {
					prefix = '(轻笑)哈哈，';
					usedCue = true;
				} else {
					prefix = '哈哈，';
				}
				body = rest;
				alreadySmiled = true;
			}
		}

		// 3. 句尾口癖式「哈哈哈+」：去字面「哈」，保留句末标点与尾巴符号
		let smiled = false;
		const tailMatch = body.match(STEP_LAUGH_TAIL3_RE);
		if (tailMatch) {
			const before = body.slice(0, tailMatch.index);
			if (HAS_WORD_RE.test(before)) {
				const endPunct = tailMatch[2] || '';
				body = `${before.replace(/[，,、\s]+$/u, '')}${endPunct}`;
				smiled = true;
			}
		}

		// 4. 句中「哈哈哈+」：去掉字面「哈」并整理停顿标点，让整句自然带笑读完
		if (/哈{3,}/u.test(body)) {
			body = body.replace(STEP_LAUGH_MID3_RE, (match, pre, post, offset, full) => {
				smiled = true;
				const afterIdx = offset + match.length;
				const nextChar = full[afterIdx] || '';
				const prevChar = offset > 0 ? full[offset - 1] : '';
				if (/[。！？!?…]/u.test(nextChar) || post.includes('…')) return post.includes('…') ? '……' : '';
				if (/[，,、]/u.test(pre) || /[，,、]/u.test(post)) return '，';
				if (!prevChar || !nextChar || /[，,、。！？!?；;：:]/u.test(prevChar)) return '';
				return '，';
			});
		}

		if (smiled && !alreadySmiled && allowCue && !hasCue && !hasInstruction) {
			prefix = '(开心)';
			usedCue = true;
		}
		return `${leadWs}${prefix}${body}${trailWs}`;
	});
	return { text: out.join(''), usedCue };
}

/**
 * 本地昭玥 TTS（qwentts.cpp Vulkan Q8_0）：
 * 仅监听本机回环（默认 127.0.0.1:17744），无需 API Key，
 * POST /v1/audio/speech 返回 wav/pcm，由本模块转为 mp3 兼容全端合同。
 */

export function buildStepfunParams(c, text, script = null, { expressive = false, baseline = false } = {}) {
	const model = c?.ttsModel || 'stepaudio-3-tts';
	const plainRaw = String(text ?? script?.text ?? '').trim();
	const strippedPlain = stripStepfunBrackets(plainRaw).trim();
	const safePlain = [...strippedPlain].slice(0, STEP_TTS_MAX_INPUT_CHARS).join('').trim();
	if (baseline) {
		const plainLaugh = rewriteStepfunLaughter(safePlain, { allowCue: false });
		return {
			input: [...plainLaugh.text].slice(0, STEP_TTS_MAX_INPUT_CHARS).join('').trim(),
			instruction: '',
			pronunciationMap: [],
			speed: 1.0,
			volume: 1.0,
			hasOptionalParams: false
		};
	}
	const expressiveModel = isStepExpressiveModel(c?.ttsBaseURL, model, c?.ttsProvider);
	const canExpress = expressive === true && c?.stepExpressive === true && expressiveModel;
	const hasTurnInstruction = Boolean(canExpress && script?.instruction);
	let input = safePlain;
	let usedInlineCue = false;
	if (canExpress && safePlain !== '' && Array.isArray(script?.spans) && script.spans.some((s) => s.cue)) {
		let built = '';
		for (const span of script.spans) {
			const bodyPart = stripStepfunBrackets(span.text);
			if (!bodyPart.trim()) continue;
			const rewritten = rewriteStepfunLaughter(bodyPart, {
				allowCue: expressiveModel,
				hasCue: Boolean(span.cue),
				hasInstruction: hasTurnInstruction
			});
			if (rewritten.usedCue) usedInlineCue = true;
			if (span.cue) {
				built += `(${span.cue})${rewritten.text}`;
				usedInlineCue = true;
			} else {
				built += rewritten.text;
			}
		}
		built = built.trim();
		if (built && [...built].length <= STEP_TTS_MAX_INPUT_CHARS) {
			input = built;
		} else {
			usedInlineCue = false;
		}
	} else if (safePlain !== '') {
		const rewritten = rewriteStepfunLaughter(safePlain, {
			allowCue: expressiveModel,
			hasCue: false,
			hasInstruction: hasTurnInstruction
		});
		const candidate = [...rewritten.text].slice(0, STEP_TTS_MAX_INPUT_CHARS).join('').trim();
		if (candidate) {
			input = candidate;
			if (rewritten.usedCue) usedInlineCue = true;
		}
	}
	const instruction = canExpress
		? sanitizeStepInstruction(
			[c?.stepBaseInstruction, script?.instruction].filter(Boolean).join('；'),
			stepInstructionMaxChars(model)
		)
		: '';
	const parsedSpeed = parseFiniteFloat(c?.ttsSpeed);
	const speed = parsedSpeed !== null
		? Math.round(Math.min(2.0, Math.max(0.5, parsedSpeed)) * 100) / 100
		: 1.0;
	const parsedVolume = parseFiniteFloat(c?.ttsVolume);
	const volume = parsedVolume !== null
		? Math.round(Math.min(2.0, Math.max(0.1, parsedVolume)) * 100) / 100
		: 1.0;
	const pronunciationMap = expressiveModel && Array.isArray(c?.pronunciationMap)
		? normalizePronunciationMap(c.pronunciationMap)
		: [];
	const hasOptionalParams = Boolean(
		instruction !== ''
		|| pronunciationMap.length > 0
		|| speed !== 1.0
		|| volume !== 1.0
		|| usedInlineCue
	);
	return { input, instruction, pronunciationMap, speed, volume, hasOptionalParams };
}

export const stepfunMethods = {
	stepfunWsCtor() {
		if (this.wsImpl) return this.wsImpl;
		if (typeof this.allowWs === 'function') return this.allowWs() ? loadWsCtor() : null;
		if (this.allowWs === true) return loadWsCtor();
		if (this.allowWs === false) return null;
		if (this.fetchImpl !== globalThis.fetch) return null;
		return loadWsCtor();
	},

	stepfunWsUrl(c) {
		const base = String(c.ttsBaseURL || 'https://api.stepfun.com/v1').replace(/\/+$/, '');
		const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
		const model = encodeURIComponent(c.ttsModel || 'stepaudio-3-tts');
		return `${wsBase}/realtime/audio?model=${model}`;
	},

	stepfunStreamWs(c, sentences, {
		signal,
		maxSegmentChars = c.maxChars,
		onAudio,
		onTransport,
		instruction = '',
		pronunciationMap = [],
		speed = 1.0,
		volume = 1.0,
		expressive = false,
		rawInput = false,
		baseline = false
	}) {
		const WsCtor = this.stepfunWsCtor();
		if (!WsCtor) throw new Error('WebSocket 客户端不可用');
		const url = this.stepfunWsUrl(c);
		const startedAt = Date.now();
		let firstAudioAt = 0;
		return new Promise((resolve, reject) => {
			if (signal?.aborted) { reject(signal.reason); return; }
			let settled = false;
			let totalBytes = 0;
			let tail = Buffer.alloc(0);
			let deliver = Promise.resolve();
			let audioDone = false;
			let sentencesStarted = false;
			onTransport?.(false);
			const ws = new WsCtor(url, {
				headers: { Authorization: `Bearer ${c.ttsApiKey}` },
				handshakeTimeout: Math.min(5000, Math.floor(timeoutMs(c) / 2))
			});

			const cleanup = () => {
				signal?.removeEventListener('abort', onAbort);
			};
			const fail = (err) => {
				if (settled) return;
				settled = true;
				cleanup();
				try { ws.terminate?.(); } catch {}
				try { ws.close?.(); } catch {}
				if (err && typeof err === 'object') {
					if (err.receivedAudio === undefined) err.receivedAudio = totalBytes > 0;
					if (err.sentencesStarted === undefined) err.sentencesStarted = sentencesStarted;
				}
				reject(err);
			};
			const succeed = () => {
				if (settled) return;
				settled = true;
				cleanup();
				try { ws.close?.(); } catch {}
				const totalMs = Date.now() - startedAt;
				const ttfaMs = firstAudioAt ? (firstAudioAt - startedAt) : totalMs;
				this.log('info', `[fish-soul] stepfun ws tts done: ttfa=${ttfaMs}ms total=${totalMs}ms bytes=${totalBytes}`);
				resolve(totalBytes);
			};
			const onAbort = () => fail(signal.reason);
			signal?.addEventListener('abort', onAbort, { once: true });

			const sendJson = (obj) => {
				if (settled) return;
				try { ws.send(JSON.stringify(obj)); }
				catch (error) { fail(Object.assign(new Error('阶跃 WS 发送失败'), { stepfunTransient: transientWsFailure(error) })); }
			};

			const pumpSentences = async (sid) => {
				let sentCount = 0;
				try {
					for await (const seg of sentences) {
						if (settled) return;
						signal?.throwIfAborted();
						const text = seg?.text;
						const segScript = seg?.script ?? null;
						if (!text || [...text].length > maxSegmentChars) {
							fail(new Error('流式语音超出分段字数上限'));
							return;
						}
						const outbound = rawInput
							? text
							: buildStepfunParams(c, text, segScript, { expressive, baseline }).input;
						if (!outbound) continue;
						sendJson({ type: 'tts.text.delta', data: { session_id: sid, text: outbound } });
						sendJson({ type: 'tts.text.flush', data: { session_id: sid } });
						sentCount++;
					}
					if (settled) return;
					signal?.throwIfAborted();
					if (sentCount === 0) {
						fail(new Error('阶跃 TTS 没有可朗读的文字'));
						return;
					}
					sendJson({ type: 'tts.text.done', data: { session_id: sid } });
				} catch (err) {
					fail(err);
				}
			};

			ws.on('message', (buf) => {
				if (settled) return;
				let msg;
				try { msg = JSON.parse(String(buf)); } catch { return; }
				const ev = msg?.type;
				if (ev === 'tts.connection.done') {
					const sid = msg?.data?.session_id;
					if (!sid) { fail(new Error('阶跃 WS 缺少 session_id')); return; }
					const createData = {
						session_id: sid,
						voice_id: c.ttsVoice,
						response_format: 'pcm',
						sample_rate: 24000,
						volume_ratio: volume,
						speed_ratio: speed
					};
					if (instruction) createData.instruction = instruction;
					if (Array.isArray(pronunciationMap) && pronunciationMap.length > 0) {
						createData.pronunciation_map = { tone: pronunciationMap };
					}
					sendJson({ type: 'tts.create', data: createData });
				} else if (ev === 'tts.response.created') {
					if (sentencesStarted) return;
					sentencesStarted = true;
					const sid = msg?.data?.session_id;
					onTransport?.(true);
					void pumpSentences(sid);
				} else if (ev === 'tts.response.audio.delta') {
					const b64 = msg?.data?.audio;
					if (!b64) return;
					const chunk = Buffer.from(b64, 'base64');
					if (!chunk.length) return;
					if (!firstAudioAt) firstAudioAt = Date.now();
					totalBytes += chunk.length;
					if (totalBytes > MAX_AUDIO_BYTES) { fail(new Error('阶跃 TTS 音频超长')); return; }
					const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
					const end = bytes.length - (bytes.length % 2);
					tail = bytes.subarray(end);
					if (end > 0) {
						const ready = Buffer.from(bytes.subarray(0, end));
						deliver = deliver.then(async () => {
							if (settled) return;
							signal?.throwIfAborted();
							for (let i = 0; i < ready.length; i += 8192) {
								signal?.throwIfAborted();
								await onAudio(ready.subarray(i, Math.min(i + 8192, ready.length)));
							}
						}).catch((err) => fail(err));
					}
				} else if (ev === 'tts.response.audio.done') {
					audioDone = true;
					deliver.then(() => {
						if (settled) return;
						if (tail.length) { fail(new Error('阶跃 TTS 返回了不完整的 PCM')); return; }
						if (!totalBytes) { fail(new Error('阶跃 TTS 没有返回音频')); return; }
						succeed();
					}).catch((err) => fail(err));
				} else if (ev === 'tts.response.error' || ev === 'error') {
					const rawStatus = String(msg?.data?.status ?? msg?.error?.status ?? '').trim();
					const rawCode = String(msg?.data?.code ?? msg?.error?.code ?? '').trim();
					const rawType = String(msg?.data?.type ?? msg?.error?.type ?? '').trim();
					const rawMessage = String(msg?.data?.message ?? msg?.error?.message ?? '');
					const status = /^\d{3}$/.test(rawStatus)
						? Number(rawStatus)
						: /^\d{3}$/.test(rawCode) ? Number(rawCode) : 0;
					const isNonParamCode = (x) => STEP_ALLOWED_ERROR_CODES.has(x) && !STEP_PARAM_ERROR_CODES.has(x);
					const blockedByOtherCode = isNonParamCode(rawType) || isNonParamCode(rawCode);
					const safeCode = isNonParamCode(rawCode)
						? rawCode
						: isNonParamCode(rawType)
							? rawType
							: STEP_ALLOWED_ERROR_CODES.has(rawType)
								? rawType
								: STEP_ALLOWED_ERROR_CODES.has(rawCode) ? rawCode : '';
					const hasStructuredParam = STEP_PARAM_ERROR_CODES.has(rawType) || STEP_PARAM_ERROR_CODES.has(rawCode);
					const isParamError = status === 400
						&& !blockedByOtherCode
						&& (hasStructuredParam || STEP_WS_PARAM_HINT_RE.test(rawMessage));
					const err = new Error(`阶跃 WS 错误（status ${status || 'unknown'}${safeCode ? `，${safeCode}` : ''}）`);
					err.stepfunStatus = status;
					err.stepfunCode = safeCode;
					err.stepfunParamError = isParamError;
					// Never let a server status mask conflicting auth, quota or unknown codes.
					err.stepfunTransient = transientWsStatus.has(status) &&
						[rawCode,rawType].every(value => !value || value === String(status) || transientWsCodes.has(value));
					fail(err);
				}
			});

			ws.on('unexpected-response', (_request, response) => {
				const status = response.statusCode;
				fail(Object.assign(new Error('阶跃 WS 握手失败'), {stepfunStatus:status, stepfunTransient:transientWsStatus.has(status)}));
				response.destroy?.();
			});
			ws.on('error', error => fail(Object.assign(new Error('阶跃 WS 连接失败'), {
				stepfunTransient: transientWsFailure(error) || (!error?.code && !error?.errors && error?.message === 'Opening handshake has timed out')
			})));
			ws.on('close', (code) => {
				if (!settled && !audioDone) fail(Object.assign(new Error(`阶跃 WS 提前断开（code ${code}）`), {
					stepfunTransient: [1006,1011,1012].includes(code)
				}));
			});
		});
	},

	async stepfunResponse(c, t, format, signal, params = {}) {
		const baseURL = String(c.ttsBaseURL || 'https://api.stepfun.com/v1').replace(/\/+$/, '');
		const speed = params.speed ?? (c.ttsSpeed ?? 1.0);
		const volume = params.volume ?? (c.ttsVolume ?? 1.0);
		const payload = {
			model: c.ttsModel || 'stepaudio-3-tts',
			input: params.input ?? t,
			voice: c.ttsVoice,
			response_format: format,
			speed
		};
		if (volume !== 1.0) payload.volume = volume;
		if (params.instruction) payload.instruction = params.instruction;
		if (Array.isArray(params.pronunciationMap) && params.pronunciationMap.length > 0) {
			payload.pronunciation_map = { tone: params.pronunciationMap };
		}
		let res;
		try {
			res = await this.fetchImpl(`${baseURL}/audio/speech`, {
				method: 'POST',
				signal,
				headers: {
					authorization: `Bearer ${c.ttsApiKey}`,
					'content-type': 'application/json'
				},
				body: JSON.stringify(payload)
			});
		} catch (error) {
			if (signal?.aborted) throw new Error('阶跃 HTTP 请求已取消或超时');
			if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('阶跃 HTTP 请求超时或已中断');
			throw new Error('阶跃 HTTP 请求失败');
		}
		if (!res.ok) {
			const rawBody = await readBoundedText(res, 4096);
			let errType = '';
			let errCode = '';
			try {
				const parsed = JSON.parse(rawBody);
				errType = String(parsed?.error?.type ?? '').trim();
				errCode = String(parsed?.error?.code ?? '').trim();
			} catch { /* ignore non-JSON body */ }
			const isNonParamCode = (x) => STEP_ALLOWED_ERROR_CODES.has(x) && !STEP_PARAM_ERROR_CODES.has(x);
			const blockedByOtherCode = isNonParamCode(errType) || isNonParamCode(errCode);
			const safeCode = isNonParamCode(errCode)
				? errCode
				: isNonParamCode(errType)
					? errType
					: STEP_ALLOWED_ERROR_CODES.has(errType)
						? errType
						: STEP_ALLOWED_ERROR_CODES.has(errCode) ? errCode : '';
			const err = new Error(`阶跃 HTTP ${res.status}${safeCode ? `（${safeCode}）` : ''}`);
			err.stepfunStatus = res.status;
			err.stepfunCode = safeCode;
			err.stepfunParamError = res.status === 400
				&& !blockedByOtherCode
				&& (STEP_PARAM_ERROR_CODES.has(errType) || STEP_PARAM_ERROR_CODES.has(errCode));
			err.receivedAudio = false;
			throw err;
		}
		return res;
	},

	async stepfunSpeech(c, t, { script, expressive = false, signal } = {}) {
		const deadline = signal
			? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs(c))])
			: AbortSignal.timeout(timeoutMs(c));
		deadline.throwIfAborted();
		const runAttempt = async (params, useWs = Boolean(this.stepfunWsCtor())) => {
			deadline.throwIfAborted();
			if (!params.input) return Buffer.alloc(0);
			if (useWs) {
				const chunks = [];
				async function* single() { yield { text: params.input }; }
				await this.stepfunStreamWs(c, single(), {
					signal: deadline,
					maxSegmentChars: Math.max(c.maxChars, [...params.input].length),
					instruction: params.instruction,
					pronunciationMap: params.pronunciationMap,
					speed: params.speed,
					volume: params.volume,
					rawInput: true,
					onAudio: async (chunk) => { chunks.push(chunk); }
				});
				const pcm = Buffer.concat(chunks);
				if (!pcm.length) return pcm;
				return await transcode(pcm, pcmFormat, ['-codec:a', 'libmp3lame', '-q:a', '2', '-ac', '1', '-f', 'mp3'], timeoutMs(c), deadline);
			}
			const res = await this.stepfunResponse(c, params.input, 'wav', deadline, params);
			const raw = await readStepfunAudio(res, deadline);
			if (raw.length === 0) return raw;
			const type = mediaTypeOfAudio(raw);
			if (type === 'audio/mpeg') return raw;
			if (type === 'audio/wav') {
				return await transcode(raw, ['-f', 'wav'], ['-codec:a', 'libmp3lame', '-q:a', '2', '-ac', '1', '-f', 'mp3'], timeoutMs(c), deadline);
			}
			throw new Error(`阶跃 TTS 返回了不支持的音频格式（${type}）`);
		};
		const params = buildStepfunParams(c, t, script, { expressive });
		if (!params.input) return Buffer.alloc(0);
		try {
			return await runAttempt(params);
		} catch (error) {
			if (switchToHttp(error, deadline)) {
				this.log('warn', '[fish-soul] stepfun ws unavailable before speech, retrying over HTTP');
				return runAttempt(params, false);
			}
			if (params.hasOptionalParams && error?.stepfunParamError === true && !error?.receivedAudio && !deadline.aborted) {
				this.log('warn', `[fish-soul] stepfun optional params rejected (${error.stepfunStatus || 400}), retrying once with baseline params`);
				const baseParams = buildStepfunParams(c, t, script, { expressive: false, baseline: true });
				return await runAttempt(baseParams);
			}
			throw error;
		}
	},

	async streamStepfun(sentences, { config, signal, maxSegmentChars = config.maxChars, onAudio, onComplete, onTransport, expressive = false, instruction = '' }) {
		if (!this.readyFor('tts') || !isStepfunTts(config.ttsBaseURL, config.ttsModel, config.ttsProvider)
			|| this.availableQuota('tts') <= 0) throw new Error('流式语音暂不可用');
		this.pending.tts++;
		let totalBytes = 0;
		const streamScript = instruction ? { instruction } : null;
		const streamParams = buildStepfunParams(config, '', streamScript, { expressive });
		let deadline;
		try {
			deadline = signal
				? AbortSignal.any([signal, AbortSignal.timeout(Math.max(timeoutMs(config), 90_000))])
				: AbortSignal.timeout(Math.max(timeoutMs(config), 90_000));
			deadline.throwIfAborted();
			let useHttp = !this.stepfunWsCtor();
			let switched = false;
			if (!useHttp) {
				try {
					totalBytes = await this.stepfunStreamWs(config, sentences, {
						signal: deadline,
						maxSegmentChars,
						instruction: streamParams.instruction,
						speed: streamParams.speed,
						volume: streamParams.volume,
						pronunciationMap: streamParams.pronunciationMap,
						expressive,
						onTransport,
						onAudio
					});
				} catch (error) {
					if (switchToHttp(error, deadline)) {
						this.log('warn', '[fish-soul] stepfun ws unavailable before stream, retrying over HTTP');
						useHttp = switched = true;
						onTransport?.(true);
					} else if (streamParams.hasOptionalParams && error?.stepfunParamError === true
						&& !error?.receivedAudio && !error?.sentencesStarted && !deadline.aborted) {
						this.log('warn', `[fish-soul] stepfun ws stream optional params rejected (${error.stepfunStatus || 400}), retrying once with baseline params`);
						totalBytes = await this.stepfunStreamWs(config, sentences, {
							signal: deadline,
							maxSegmentChars,
							instruction: '',
							speed: 1.0,
							volume: 1.0,
							pronunciationMap: [],
							expressive: false,
							baseline: true,
							onTransport,
							onAudio
						});
					} else {
						throw error;
					}
				}
			}
			if (useHttp) {
				let useBaseline = false;
				for await (const seg of sentences) {
					deadline.throwIfAborted();
					const text = seg?.text;
					if (!text || [...text].length > maxSegmentChars) throw new Error('流式语音超出分段字数上限');
					const segScript = seg?.script
						? (seg.script.instruction || !instruction ? seg.script : { ...seg.script, instruction })
						: streamScript;
					const segParams = buildStepfunParams(config, text, segScript, { expressive, baseline: useBaseline });
					if (!segParams.input) continue;
					let res;
					try {
						res = await this.stepfunResponse(config, segParams.input, 'wav', deadline, segParams);
					} catch (error) {
						if (totalBytes === 0 && !switched && !useBaseline && segParams.hasOptionalParams && error?.stepfunParamError === true && !deadline.aborted) {
							this.log('warn', `[fish-soul] stepfun http stream optional params rejected (${error.stepfunStatus || 400}), retrying once with baseline params`);
							useBaseline = true;
							const baseSeg = buildStepfunParams(config, text, null, { expressive: false, baseline: true });
							res = await this.stepfunResponse(config, baseSeg.input, 'wav', deadline, baseSeg);
						} else {
							throw error;
						}
					}
					const raw = await readStepfunAudio(res, deadline);
					deadline.throwIfAborted();
					if (!raw.length) throw new Error('阶跃 TTS 返回了空音频');
					const type = mediaTypeOfAudio(raw);
					const pcm = type === 'audio/wav'
						? await extractWavPcm(raw, timeoutMs(config), deadline)
						: type === 'audio/mpeg'
							? await mp3ToPcm(raw, timeoutMs(config), deadline)
							: (() => { throw new Error(`阶跃 TTS 返回了不支持的音频格式（${type}）`); })();
					if (!pcm.length || pcm.length % 2 !== 0) throw new Error('阶跃 TTS 返回了不完整的 PCM');
					totalBytes += pcm.length;
					if (totalBytes > MAX_AUDIO_BYTES) throw new Error('阶跃 TTS 音频超长');
					for (let i = 0; i < pcm.length; i += 8192) {
						deadline.throwIfAborted();
						await onAudio(pcm.subarray(i, Math.min(i + 8192, pcm.length)));
					}
				}
			}
			deadline.throwIfAborted();
			if (!totalBytes) throw new Error('阶跃 TTS 没有返回音频');
			const result = await onComplete();
			deadline.throwIfAborted();
			this.count('tts');
			this.lastError = '';
			return result;
		} catch (error) {
			if (!signal?.aborted) {
				this.lastError = `流式语音未能完成：${String(error instanceof Error ? error.message : error)}`;
				this.log('warn', '[fish-soul] ' + this.lastError);
			}
			throw error;
		} finally {
			this.pending.tts--;
		}
	},

	/**
	 * 本地昭玥 TTS（qwentts.cpp Vulkan Q8_0）：
	 * 走本机回环 POST /v1/audio/speech（response_format=wav），若服务重启导致内存音色丢失，
	 * 自动从 local-tts/voices.json 重新注册一次后重试；返回 WAV 时经本地 ffmpeg 转为 MP3。
	 */
};

/**
 * voice-util.js —— Shared audio transcoding (ffmpeg), timeout, and voice-script helpers.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredFfmpeg } from '@zhaoyue-soul/shared/ffmpeg';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const LOCAL_TTS_DIR = process.env.ZHAOYUE_LOCAL_TTS_DIR?.trim() || join(REPO_ROOT, 'local-tts');
const LOCAL_TTS_FFMPEG = join(LOCAL_TTS_DIR, 'bin/ffmpeg');

export const DEFAULT_TIMEOUT_SEC = 60;
export const MIN_TIMEOUT_SEC = 5;
export const MAX_TIMEOUT_SEC = 300;
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const UNHEARD = '【语音（暂时听不了）】';
export const STEP_MAX_INLINE_CUES = 3;
export const STEP_MAX_CUE_CHARS = 16;

export function sanitizeStepInstruction(raw, maxChars = 120) {
	const cleaned = String(raw ?? '')
		.replace(/[\x00-\x1f\x7f]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (cleaned === '') return '';
	return [...cleaned].slice(0, maxChars).join('').trim();
}

export const pcmFormat = ['-f', 's16le', '-ar', '24000', '-ac', '1'];
export const mp3Format = ['-codec:a', 'libmp3lame', '-q:a', '3', '-ac', '1', '-f', 'mp3'];

export function mediaTypeOfAudio(bytes) {
	if (bytes.length >= 3 && bytes.subarray(0, 3).toString('latin1') === 'ID3') return 'audio/mpeg';
	if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'audio/mpeg';
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF') return 'audio/wav';
	if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === 'OggS') return 'audio/ogg';
	if (bytes.length >= 10 && bytes.subarray(0, 10).toString('latin1').includes('SILK')) return 'audio/silk';
	if (bytes.length >= 6 && bytes.subarray(0, 6).toString('latin1') === '#!AMR\n') return 'audio/amr';
	return 'application/octet-stream';
}

export function transcode(bytes, input, output, timeout, signal) {
	const bin = configuredFfmpeg() || (existsSync(LOCAL_TTS_FFMPEG) ? LOCAL_TTS_FFMPEG : 'ffmpeg');
	return new Promise((resolve, reject) => {
		const child = spawn(bin, [
			'-hide_banner', '-loglevel', 'error',
			...input, '-i', 'pipe:0', ...output, 'pipe:1'
		], { stdio: ['pipe', 'pipe', 'pipe'], signal });
		const out = [];
		const err = [];
		let size = 0;
		const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('ffmpeg 转码超时')); }, timeout);
		timer.unref?.();
		child.stdout.on('data', (chunk) => {
			size += chunk.length;
			if (size > MAX_AUDIO_BYTES) child.kill('SIGKILL');
			else out.push(chunk);
		});
		child.stderr.on('data', (chunk) => err.push(chunk));
		child.on('error', (error) => { clearTimeout(timer); reject(new Error(`ffmpeg 启动失败：${error.message}`)); });
		child.on('close', (code) => {
			clearTimeout(timer);
			if (code !== 0) reject(new Error(`ffmpeg 转码失败（exit ${code}）：${Buffer.concat(err).toString('utf8').trim().slice(0, 160)}`));
			else resolve(Buffer.concat(out));
		});
		child.stdin.on('error', () => {});
		child.stdin.end(bytes);
	});
}

export const pcmToMp3 = (pcm, timeout, signal) => transcode(pcm, pcmFormat, mp3Format, timeout, signal);
export const mp3ToPcm = (mp3, timeout, signal) => transcode(mp3, ['-f', 'mp3'], pcmFormat, timeout, signal);
export const wavToPcm = (wav, timeout, signal) => transcode(wav, ['-f', 'wav'], pcmFormat, timeout, signal);

/** 若 WAV 本身已是 24 kHz / 16-bit / 单声道 PCM，直接提取 data 段避免无谓转码；否则走 ffmpeg。 */
export async function extractWavPcm(raw, timeout, signal) {
	if (raw.length >= 44 && raw.toString('ascii', 0, 4) === 'RIFF' && raw.toString('ascii', 8, 12) === 'WAVE') {
		let fmt = null;
		let data = null;
		let offset = 12;
		while (offset + 8 <= raw.length) {
			const kind = raw.toString('ascii', offset, offset + 4);
			const len = raw.readUInt32LE(offset + 4);
			const end = offset + 8 + len;
			if (end > raw.length) break;
			if (kind === 'fmt ' && len >= 16) fmt = raw.subarray(offset + 8, end);
			else if (kind === 'data') { data = raw.subarray(offset + 8, end); break; }
			offset = end + (len % 2);
		}
		if (fmt && data && data.length > 0 && data.length % 2 === 0
			&& fmt.readUInt16LE(0) === 1 && fmt.readUInt16LE(2) === 1
			&& fmt.readUInt32LE(4) === 24000 && fmt.readUInt16LE(14) === 16) {
			return Buffer.from(data);
		}
	}
	return await wavToPcm(raw, timeout, signal);
}

/** 能填进「听的服务商」的值；空串 = 按地址 / 模型自动认。 */

export function timeoutMs(config) {
	return (config?.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
}

/**
 * 把百炼 / MiniMax 的地址补成能直接拼 `/chat/completions`、`/speech_to_text` 的形状。
 *
 * 用户按习惯常只填域名（`https://dashscope.aliyuncs.com`），少个 `/compatible-mode/v1`，
 * 拼出来的就是 `https://dashscope.aliyuncs.com/chat/completions` → 404 → 「一直听不到」。
 * 只在「明确是这两家、且路径没写全」时补，别的地址一个字符都不动。
 */
export function normalizeSttBase(base) {
	const b = String(base ?? '').replace(/\/+$/, '');
	if (b === '') return b;
	if (/dashscope\.aliyuncs\.com$/i.test(b)) return `${b}/compatible-mode/v1`;
	if (/maas\.aliyuncs\.com$/i.test(b)) return `${b}/compatible-mode/v1`;
	if (/^https?:\/\/api\.minimax\.(?:cn|com|ac\.cn)$/i.test(b)) return `${b}/v1`;
	return b;
}

/** 设置里的 voice 段 → 规整后的参数（默认关）。听 / 说可以各用一套地址和 key。 */

const ASK_VOICE_RE = /(?:发|来|整|录)(?:一?[条个段句]|点)?(?:语音|声音)|语音(?:说|讲|发|回|聊)|用语音|说给我听|唱给我听|听听你的?声音|想听你的?(?:声音|说话)|[能会]不?[能会]?发语音|发不了语音/;
export function askedForVoice(speakers = []) {
	return speakers.some((s) => ASK_VOICE_RE.test(String(s?.query ?? s?.text ?? '')));
}

/**
 * 上下文里的 [语音] 提示。
 *  - QQ：能发（「偶尔自己想发」/ 对方发了语音 / 对方点名要）就教她怎么写；点名要了却发不了就让她直说；
 *  - B站 / 抖音私信发不了语音：对方要语音（或发了语音）时，能转到主人 QQ（relay）就教她写 [语音]，不能就让她直说发不了。
 * 不说清楚的话，模型只能凭人设编理由（"在打游戏"）。
 */
// Only the speech payload carries performance directions. The gateway keeps plain dialogue for fallback.
export function voiceScript(input) {
	const raw = String(input ?? '').trim();
	const whole = raw.match(/^【语气[：:]([^】\n]+)】/u);
	const instruction = whole ? sanitizeStepInstruction(whole[1], 120) : '';
	const body = raw.replace(/^【语气[：:][^】\n]*(?:】|$)/u, '').trim();
	const text = body.replace(/<\/?cot\b[^>]*(?:>|$)/gi, '').trim();
	const script = { text, wire: text, additions: null, instruction, spans: null };
	const pair = /<cot text=([^<>\n]{1,40})>([^<>]+)<\/cot>/g;
	const remainder = body.replace(pair, '$2');
	if (text !== body && remainder.trim() === text && !/<\/?cot\b/i.test(remainder)) {
		// Keep terminal punctuation inside a tagged span with its closing tag when counting.
		const sentences = body.match(/(?:<cot text=[^<>\n]{1,40}>[^<>]+<\/cot>|[^。！？!?<>])+[。！？!?]*/g) ?? [];
		if (sentences.length && sentences.every((s) => [...s].length < 64)) {
			script.wire = body;
			script.additions = { use_tag_parser: true };
		}
	} else if (instruction !== '') {
		script.additions = { context_texts: [sanitizeStepInstruction(whole[1], 80)] };
	}
	if (/<\/?cot\b/i.test(body)) {
		const spanRe = /<cot\s+text=(?:"([^"<>\r\n]{1,40})"|'([^'<>\r\n]{1,40})'|([^<>\r\n"'=\s][^<>\r\n"'=]{0,39}))\s*>([^<>]+)<\/cot>/gi;
		const spans = [];
		let validSpans = true;
		let lastIndex = 0;
		let cueCount = 0;
		for (const m of body.matchAll(spanRe)) {
			const plainBefore = body.slice(lastIndex, m.index);
			if (/<\/?cot\b/i.test(plainBefore)) { validSpans = false; break; }
			if (plainBefore) spans.push({ cue: '', text: plainBefore });
			const rawCue = String(m[1] ?? m[2] ?? m[3] ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
			const innerText = m[4];
			const cueValid = rawCue !== ''
				&& [...rawCue].length <= STEP_MAX_CUE_CHARS
				&& !/[()（）<>="'\r\n]/.test(rawCue)
				&& cueCount < STEP_MAX_INLINE_CUES;
			if (cueValid) {
				cueCount++;
				spans.push({ cue: rawCue, text: innerText });
			} else {
				spans.push({ cue: '', text: innerText });
			}
			lastIndex = m.index + m[0].length;
		}
		const tail = body.slice(lastIndex);
		if (/<\/?cot\b/i.test(tail)) validSpans = false;
		else if (tail) spans.push({ cue: '', text: tail });
		if (validSpans && spans.some((s) => s.cue !== '')) {
			script.spans = spans;
		}
	}
	return script;
}

/** 构造阶跃星辰 StepAudio TTS 请求参数（含普通括号脱敏、可信内联情绪标签、笑声规范化与长度截断）。 */

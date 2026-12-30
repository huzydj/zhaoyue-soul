// Opt-in timing only. Match the Linux clock and private marker in room-hdmi/rpc.py.
import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const events = new Set([
	'room_put', 'room_claim', 'room_step', 'room_attempt', 'room_text', 'room_speakable',
	'room_tts_connect', 'room_tts_ready', 'room_pcm', 'room_complete', 'room_failed',
	'room_context', 'room_recall_start', 'room_recall_parallel', 'room_recall_skip', 'room_recall_done',
	'room_embed_ok', 'room_embed_timeout', 'room_embed_unavailable', 'room_vector', 'room_search',
	'room_rerank', 'room_rerank_fallback', 'room_pre_step', 'room_pre_step_done', 'room_request'
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;

function privateFile(info, uid) {
	return info.isFile() && info.uid === uid && info.nlink === 1 && (info.mode & 0o7777) === 0o600;
}

export function roomProbe(event, requestId, lagMs) {
	if (!events.has(event) || typeof requestId !== 'string' || !uuid.test(requestId)) return;
	const runtime = process.env.XDG_RUNTIME_DIR;
	if (!runtime || !isAbsolute(runtime) || process.platform !== 'linux') return;
	const at = process.hrtime.bigint();
	try {
		const uid = process.getuid();
		const directory = openSync(runtime, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
		try {
			const owner = fstatSync(directory);
			if (owner.uid !== uid || (owner.mode & 0o077)) return;
			// Anchor both opens to the checked directory even if the path is swapped.
			const base = '/proc/self/fd/' + directory + '/zhaoyue-b-';
			const marker = openSync(base + 'probe.until', flags | constants.O_RDONLY);
			try {
				const info = fstatSync(marker);
				if (!privateFile(info, uid) || info.size < 1 || info.size > 32) return;
				const bytes = Buffer.alloc(33);
				const n = readSync(marker, bytes);
				const value = bytes.toString('latin1', 0, n).trim();
				if (n !== info.size || !/^\d{1,12}(?:\.\d{1,9})?$/.test(value)) return;
				const now = Date.now(), until = Number(value) * 1000;
				if (!(now < until && until <= Math.min(now, info.mtimeMs) + 3600000)) return;
			} finally {
				closeSync(marker);
			}
			const request = requestId.replaceAll('-', '').slice(0, 12).toLowerCase();
			const lag = Number.isInteger(lagMs) && lagMs >= 0 && lagMs <= 120000 ? ',"lag_ms":' + lagMs : '';
			const output = openSync(base + 'server.jsonl', flags | constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND, 0o600);
			try {
				if (privateFile(fstatSync(output), uid)) {
					writeSync(output, `{"mono_ns":${at},"event":"${event}","request":"${request}"${lag}}\n`);
				}
			} finally {
				closeSync(output);
			}
		} finally {
			closeSync(directory);
		}
	} catch {
		// Probing may never change the outcome of a request or log an exception.
	}
}

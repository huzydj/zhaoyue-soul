import { visionFields } from './companion-report.js';

// Journal only bounded counters and fixed enums, never request data or errors.
function emit(fields) {
	try {
		console.info('[fish-companion-metric] ' + JSON.stringify({ v: 1, ...fields }));
	} catch { /* Telemetry must not change the outcome or cause a retry. */ }
}

const elapsed = start => Math.max(0, Math.round(performance.now() - start));

export function audioLookup(hit) {
	emit({ event: 'audio', kind: 'VOICE', status: hit ? 'hit' : 'miss' });
}

// Keep synchronous rejection (e.g. a busy observer) and promise identity intact.
export function measureCompanionRequest(kind, run) {
	const start = performance.now();
	let status = 'ok';
	let visual;
	const record = data => {
		try { visual = visionFields(kind, data); } catch { /* Telemetry must not interrupt an answer. */ }
	};
	const done = status => emit({ event: 'request', kind, status, ms: elapsed(start),
		...(status === 'ok' ? visual : undefined) });
	const interrupted = e => e?.status === 409 || e?.status === 410 || e?.name === 'AbortError';
	let result;
	try {
		result = run(value => { status = value; }, record);
	} catch (error) {
		done(interrupted(error) ? 'skipped' : 'failed');
		throw error;
	}
	result.then(() => done(status), error => done(interrupted(error) ? 'aborted' : 'failed'));
	return result;
}

// One adapter invocation, including a tool continuation. Cache read and write are
// separate from inputTokens in the SIWC usage event, even on incomplete streams.
export function companionStep(kind, step, tools) {
	const start = performance.now();
	const textAt = new Map();
	let ms, usage, finish, calls = 0, errors = 0;
	return {
		chunk(chunk) {
			if (chunk.type === 'usage') usage = chunk.usage;
			if (chunk.type === 'finish') finish = chunk;
			if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls++;
			const text = chunk.type === 'text-delta' ? chunk.text :
				chunk.type === 'block-end' && chunk.block?.type === 'text' ? chunk.block.text : null;
			if (typeof text === 'string' && text.trim() && !textAt.has(chunk.index)) textAt.set(chunk.index, elapsed(start));
		},
		streamClosed() { ms = elapsed(start); },
		toolFailed() { errors++; },
		end(status) {
			const base = usage?.inputTokens;
			const read = usage?.cacheReadTokens ?? 0;
			const write = usage?.cacheWriteTokens ?? 0;
			const input = [base, read, write].every(n => Number.isSafeInteger(n) && n >= 0) ? base + read + write : null;
			const valid = Number.isSafeInteger(input);
			let firstTextMs = null;
			for (const [index, t] of textAt) {
				if (finish?.replayState?.blocks?.[index]?.item?.phase === 'commentary') continue;
				firstTextMs = t;
				break;
			}
			emit({ event: 'step', kind, status, step, ms: ms ?? elapsed(start), firstTextMs, tools,
				calls, errors,
				input: valid ? input : null, read: valid ? read : null, write: valid ? write : null });
		},
	};
}

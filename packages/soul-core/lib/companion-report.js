// Aggregate ONLY bounded counts, booleans and fixed enums. Raw journal lines never
// leave this function. An unavailable journal is distinct from an empty one.
const kinds = ['OBS', 'CHAT', 'DETAIL', 'SUMMARY'];
const whole = n => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000;
const tag = '[fish-companion-metric] ';
// Use the same allowlist when emitting a result and when reading untrusted logs or snapshots.
export function visionFields(kind, data) {
	if (!data || (kind !== 'CHAT' && kind !== 'DETAIL')) return;
	const { visionMode, currentFrames, historyFrames, observationChars, observationTruncated,
		timelineChars, timelineTruncated } = data;
	if (!['direct','extract','fallback','text','unavailable'].includes(visionMode) ||
		![currentFrames, historyFrames].every(n => n === 0 || n === 1) || historyFrames > currentFrames ||
		(visionMode === 'text') !== (currentFrames === 0) ||
		!whole(observationChars) || observationChars > 2000 || !whole(timelineChars) || timelineChars > 1400 ||
		typeof observationTruncated !== 'boolean' || typeof timelineTruncated !== 'boolean') return;
	return { visionMode, currentFrames, historyFrames, observationChars, observationTruncated,
		timelineChars, timelineTruncated };
}
export function visionReading(row) {
	const fields = visionFields(row?.kind, row);
	return fields && whole(row.ms) ? { kind:row.kind, ms:row.ms, ...fields } : undefined;
}
function distribution(a) {
	a.sort((x,y)=>x-y);
	const n = a.length;
	return { n, p50: n ? (a[(n-1)>>1]+a[n>>1])/2 : null, p95: n ? a[Math.ceil(n*.95)-1] : null };
}
function blank() {
	return { requests:0, ok:0, skipped:0, aborted:0, failed:0, calls:0, usageCalls:0,
		cacheHits:0, inputTokens:0, cacheReadTokens:0, cacheWriteTokens:0, toolCalls:0,
		toolResultErrors:0, maxTools:0, failedSteps:0, abortedSteps:0, firstSteps:0,
		firstInput:0, firstRead:0, firstUsage:0, firstTextMs:[], requestMs:[] };
}
export function companionSummary(lines) {
	const byKind = Object.fromEntries(kinds.map(k => [k,blank()]));
	const audio = { hits:0, misses:0 };
	const recent = [];
	let invalid = 0;
	for (const line of lines) {
		if (!line.startsWith(tag)) continue;
		let e;
		try { e = JSON.parse(line.slice(tag.length)); } catch { invalid++; continue; }
		if (e?.v !== 1) { invalid++; continue; }
		if (e.event === 'audio' && e.kind === 'VOICE' && ['hit','miss'].includes(e.status)) {
			audio[e.status === 'hit' ? 'hits' : 'misses']++;
			continue;
		}
		if (!kinds.includes(e.kind) || !whole(e.ms)) { invalid++; continue; }
		const r = byKind[e.kind];
		if (e.event === 'request' && ['ok','failed','skipped','aborted'].includes(e.status)) {
			r.requests++;
			r[e.status]++;
			if (e.status !== 'ok') continue;
			r.requestMs.push(e.ms);
			if (e.visionMode === undefined) continue;
			const reading = visionReading(e);
			if (!reading) { invalid++; continue; }
			recent.unshift(reading);
			if (recent.length > 3) recent.pop();
			continue;
		}
		if (e.event !== 'step' || !['ok','failed','aborted'].includes(e.status) ||
			![e.step,e.tools,e.calls,e.errors].every(whole) || !e.step || e.errors > e.calls) { invalid++; continue; }
		r.calls++;
		if (e.step === 1) r.firstSteps++;
		if (e.status === 'failed') r.failedSteps++;
		if (e.status === 'aborted') r.abortedSteps++;
		if (whole(e.firstTextMs) && e.firstTextMs <= e.ms) r.firstTextMs.push(e.firstTextMs);
		r.maxTools = Math.max(r.maxTools, e.tools);
		r.toolCalls += e.calls;
		r.toolResultErrors += e.errors;
		if (![e.input,e.read,e.write].every(whole) || e.read + e.write > e.input) {
			if ([e.input,e.read,e.write].some(n => n != null)) invalid++;
			continue;
		}
		r.usageCalls++;
		if (e.read > 0) r.cacheHits++;
		r.inputTokens += e.input;
		r.cacheReadTokens += e.read;
		r.cacheWriteTokens += e.write;
		if (e.step === 1) {
			r.firstUsage++;
			r.firstInput += e.input;
			r.firstRead += e.read;
		}
	}
	for (const r of Object.values(byKind)) {
		r.requestMs = distribution(r.requestMs);
		r.firstTextMs = distribution(r.firstTextMs);
		r.cacheReadPct = r.inputTokens ? Math.round(10000*r.cacheReadTokens/r.inputTokens)/100 : null;
	}
	return {byKind, audio, recent, invalid};
}

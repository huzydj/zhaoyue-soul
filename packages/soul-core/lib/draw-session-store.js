// DSH rc.2 offers an exclusive writer and a strict format codec, but no
// single-message delete operation. Keep this version-specific code isolated.
// Never rewrite SQLite, seed history, an older generation, or an open turn.
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { dshHome } from '@zhaoyue-soul/shared/instance';
import { importDshPackage } from './hostdeps.mjs';
import { service } from './gateway-util.js';
import { returnEdits } from './draw-return-log.js';

export const conflict = message => Object.assign(new Error(message), { status: 409, drawConflict: true });
const unsupported = () => conflict('此会话存储不支持安全清理，未改动原记录。');
const busy = () => conflict('主会话正在使用或已变化，等本轮结束后刷新重试。');

export async function readOwnerLog(ctx, id) {
	const live = service(ctx, 'sessions')?.get(id);
	if (live) return { events: live.snapshotEvents(), inherited: live.inheritedEventCount };
	const store = service(ctx, 'sessionPersistence');
	if (!store) throw unsupported();
	const handle = await store.open(id, 'read');
	try { return { events: (await handle.read()).events, inherited: handle.inheritedEventCount }; }
	finally { await handle.close(); }
}

function revision(file) {
	const st = lstatSync(file, { bigint: true });
	if (!st.isFile() || st.nlink !== 1n || realpathSync(file) !== file) throw unsupported();
	return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
}

// Validate the whole log, including surface replacements and event references,
// before allowing a change. Replaying this copy never invokes agents or tools.
async function validated(header, inherited, events, edits) {
	const { sessionFormatCatalog: codec } = await importDshPackage('dsh-session-format-catalog');
	const reader = codec.createRestore(codec.encodeCurrentHeader(header, inherited),
		{ recovery: 'strict', validation: 'current' });
	for (const event of events) reader.decodeRow(codec.encodeCurrentEvent(edits.get(event.seq) ?? event));
	return reader.finish().events;
}

function freeze(value) {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) freeze(child);
	}
	return value;
}

// SessionStore keeps two lists of the same immutable events. Replace only
// erased slots, invalidate the materialized message list and the history
// projection generation. A future appending step must see the same log as
// a cold restore. Reject unknown host layouts before touching disk.
function liveCommit(session, edits, events) {
	if (!session) return () => {};
	const { data, log, surface } = session;
	const state = surface?._state;
	if (!Array.isArray(data?.events) || data.events.length !== events.length ||
		!Array.isArray(log) || log.length !== events.length || surface.log !== log ||
		!Number.isSafeInteger(state?.contentGeneration) || !Number.isSafeInteger(state.replaceGeneration) ||
		!Array.isArray(session.derived) || [data, data.events, log, session, state].some(Object.isFrozen)) throw unsupported();
	for (const [seq, replacement] of edits) {
		if (data.events[seq] !== log[seq] || state.projectedMessages?.has(seq)) throw unsupported();
		freeze(replacement);
	}
	return () => {
		for (const [seq, event] of edits) log[seq] = data.events[seq] = event;
		data.eventsSnapshot = undefined;
		session.derived = [];
		session.derivedNodes = 0;
		state.contentGeneration++;
		state.replaceGeneration++;
	};
}

async function rewrite(ctx, store, handle, session, choose, check) {
	const id = handle.id;
	if (handle.access !== 'write' || handle.header?.version !== 4 ||
		typeof store.encodeMaterialization !== 'function' || typeof store.readStoredLog !== 'function') throw unsupported();
	await handle.flush();
	const snapshot = await store.stat(id);
	const file = snapshot?.location?.path;
	if (snapshot?.location?.kind !== 'jsonl' || snapshot.formatStatus !== 'current' ||
		!file?.startsWith(resolve(dshHome(), 'sessions') + sep) ||
		!/^session\.v4\.jsonl(?:\.zstd)?$/.test(basename(file))) throw unsupported();
	const before = revision(file);
	const original = await store.readStoredLog(file, id);
	const { events, inheritedEventCount: inherited, meta } = original;
	if (original.tornTruncateTo != null || original.recoveredTail?.length || meta.id !== id ||
		!handle.state?.materialized || handle.state.cursor !== events.length || handle.state.recoveredTail?.length ||
		(session && session.seq !== events.length)) throw busy();
	const row = await choose(events, inherited);
	if (!row) return;
	const edits = returnEdits(events, row);
	for (const seq of edits.keys()) {
		if (seq < inherited || (session && !isDeepStrictEqual(session.eventAt(seq), events[seq]))) throw busy();
	}
	const apply = liveCommit(session, edits, events);
	const next = await validated(meta, inherited, events, edits);
	const bytes = await store.encodeMaterialization(meta, inherited, next);
	if (file.endsWith('.zstd') !== Buffer.isBuffer(bytes)) throw unsupported();
	if (Buffer.isBuffer(bytes)) {
		const restored = await store.readZstdPrefix(bytes);
		if (restored.meta.id !== id || restored.inheritedEventCount !== inherited || restored.tornTruncateTo != null ||
			restored.recoveredTail.length || restored.events.length !== events.length ||
			restored.events.some((e, i) => !isDeepStrictEqual(e, next[i]))) throw unsupported();
	}
	const dir = dirname(file);
	const temp = join(dir, '.draw-erase-' + randomUUID());
	try {
		await writeFile(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
		// No await between the final check and replacement. During maintenance
		// an arriving user message is still allowed to append an inbox event.
		check(row);
		if (revision(file) !== before || session?.data.closing || (session && session.seq !== events.length) ||
			handle.state.cursor !== events.length || handle.buffered?.length || handle.closing) throw busy();
		renameSync(temp, file);
		apply();
		handle.state.primed = undefined;
		store.coldLogMemo?.delete(id);
		if (process.platform !== 'win32') {
			const fd = openSync(dir, 'r');
			try { fsyncSync(fd); } finally { closeSync(fd); }
		}
	} finally { rmSync(temp, { force: true }); }
	const search = service(ctx, 'sessionSearch');
	const index = search?.binding?.source;
	// Drop the old incremental prefix. The search service verifies the new
	// prefix hash before reindexing, including updates with unchanged length.
	index?.disposed?.({ id });
	index?.flushed?.([id]);
	store.notifyFlushed?.(id);
	search?.background?.();
	return row;
}

export async function eraseOwnerReturn(ctx, id, choose, check) {
	const store = service(ctx, 'sessionPersistence');
	if (!store) throw unsupported();
	const agent = service(ctx, 'agents')?.get(id);
	if (agent) {
		if (agent.status !== 'idle' || agent.inbox?.hasPending || agent.session?.id !== id ||
			!agent.session.data?.handle || !agent.runMaintenance) throw busy();
		let work;
		try {
			work = agent.runMaintenance(signal => rewrite(ctx, store, agent.session.data.handle, agent.session,
				choose, row => {
					if (signal.aborted || agent.inbox?.hasPending || service(ctx, 'agents')?.get(id) !== agent) throw busy();
					check(row);
				}));
		} catch { throw busy(); }
		return work;
	}
	if (service(ctx, 'sessions')?.get(id)) throw busy();
	const handle = await store.open(id, 'write');
	try { return await rewrite(ctx, store, handle, null, choose, check); }
	finally { await handle.close(); }
}

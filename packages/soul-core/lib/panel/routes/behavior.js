import { behaviorConfig, groupNotes, setGroupNote } from '../../behavior.js';
import { groupInboxFor } from '../../qq-group-inbox.js';
import { submittedSettings } from './http.js';
import { modelsState, panelChats } from './model-state.js';

export async function handleBehaviorRoute({ method, path, res, send, post, body, guard, deps }) {
	const { db, getConfig, saveConfig, gateway, diary } = deps;
	const groups = heatConfig => {
		const notes = groupNotes(db);
		const ids = new Set([...panelChats(db).filter((c) => c.channelId.startsWith('group:')).map((c) => c.channelId.slice(6)),
			...(getConfig().qq?.groupAllowList ?? []).map(String), ...Object.keys(notes)]);
		return [...ids].filter(Boolean).map((groupId) => {
			const channelId = `group:${groupId}`;
			const heat = gateway ? groupInboxFor(gateway).heatOf(channelId, heatConfig) : null;
			return { groupId, channelId, title: gateway?.titleOf?.(channelId, `群 ${groupId}`) ?? channelId, note: notes[groupId]?.text ?? '', noteAt: notes[groupId]?.updatedAt ?? null, heat };
		});
	};
	// ── 契约 36：习惯页状态 ──
	if (path === '/behavior/state' && method === 'GET') {
		res?.setHeader?.('cache-control', 'private, no-store');
		const config = behaviorConfig(getConfig().behavior);
		send(200, { ok: true, config, groups: groups(config.heat), chatModels: await modelsState(deps, { includeCalls: true }), diary: diary?.state() ?? null });
		return true;
	}
	// ── 契约 37：保存习惯开关（只改传了的；范围不对的夹到上下限）──
	if (path === '/behavior/config' && post) {
		if (!guard()) return true;
		const b = await body();
		const cur = behaviorConfig(getConfig().behavior);
		const merged = { ...cur };
		for (const k of Object.keys(cur)) {
			if (b[k] === undefined) continue;
			merged[k] = typeof cur[k] === 'object' && b[k] !== null && typeof b[k] === 'object' ? { ...cur[k], ...b[k] } : b[k];
		}
		const next = behaviorConfig(merged);
		saveConfig({ behavior: submittedSettings(b, next) });
		send(200, { ok: true, config: next });
		return true;
	}
	// ── 契约 38：群设定（空 = 删掉）──
	if (path === '/groups/note' && post) {
		if (!guard()) return true;
		const b = await body();
		const groupId = String(b.groupId ?? '').trim();
		if (!/^\d{1,12}$/.test(groupId)) { send(200, { ok: false, error: '群号不对' }); return true; }
		const note = setGroupNote(db, groupId, b.note);
		send(200, { ok: true, groupId, note });
		return true;
	}
	return false;
}

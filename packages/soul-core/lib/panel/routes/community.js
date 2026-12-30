import { chatKind, slangConfig, GLOBAL_ID } from '../../slang.js';
import { previewMaiBotExtras, importMaiBotExtras } from '../../maibot-extras.js';

export async function handleCommunityRoute({ method, path, send, post, body, guard, deps }) {
	const { getConfig, saveConfig, stickers, slang, gateway } = deps;
	// ── 麦麦的表情包 / 表达方式 / 黑话 ──
	if (path === '/import/maibot-extras/preview' && post) {
		if (!guard()) return true;
		const b = await body();
		send(200, { ok: true, ...previewMaiBotExtras(String(b.dbPath ?? ''), { titleOf: (c) => gateway?.titleOf?.(c) ?? c }) });
		return true;
	}
	if (path === '/import/maibot-extras/apply' && post) {
		if (!guard()) return true;
		const b = await body();
		if (!slang) { send(200, { ok: false, error: '学说法没起来' }); return true; }
		const r = importMaiBotExtras({
			dbPath: String(b.dbPath ?? ''), slang, stickers, workspacePath: gateway?.workspacePath?.() ?? null,
			emojis: b.emojis !== false, expressions: b.expressions !== false, jargons: b.jargons !== false, maxEmojis: b.maxEmojis
		});
		send(200, { ok: true, ...r });
		return true;
	}

	// ── 契约 29~30：群里学到的说法 ──
	if (path === '/slang/state' && method === 'GET') {
		if (!slang) { send(200, { ok: false, error: '没起来' }); return true; }
		send(200, { ok: true, config: slangConfig(getConfig().slang), groups: slang.state() });
		return true;
	}
	if (path === '/slang/learn' && post) {
		if (!guard()) return true;
		const b = await body();
		const cid = String(b.channelId ?? '');
		if (chatKind(cid) === null) { send(200, { ok: false, error: '只学 QQ 群聊和私聊' }); return true; }
		const r = await slang.learn(cid);
		send(200, r.ok ? { ok: true, added: r.added, total: r.total, expressionsAdded: r.expressionsAdded, expressionsAgain: r.expressionsAgain, group: slang.state().find((g) => g.channelId === cid) ?? null } : { ok: false, error: r.error });
		return true;
	}
	if (path === '/slang/edit' && post) {
		if (!guard()) return true;
		const b = await body();
		const cid = String(b.channelId ?? '');
		if (chatKind(cid) === null && cid !== GLOBAL_ID) { send(200, { ok: false, error: '只学 QQ 群聊和私聊' }); return true; }
		const edit = {};
		if (typeof b.style === 'string') edit.style = b.style;
		if (b.add && typeof b.add.term === 'string' && b.add.term.trim() !== '') edit.add = { term: b.add.term, meaning: String(b.add.meaning ?? '') };
		if (typeof b.remove === 'string' && b.remove !== '') edit.remove = b.remove;
		if (b.addExpression && typeof b.addExpression.situation === 'string' && typeof b.addExpression.style === 'string') edit.addExpression = { situation: b.addExpression.situation, style: b.addExpression.style };
		if (typeof b.removeExpression === 'string' && b.removeExpression !== '') edit.removeExpression = b.removeExpression;
		slang.edit(cid, edit);
		send(200, { ok: true, group: slang.state().find((g) => g.channelId === cid) ?? null });
		return true;
	}
	if (path === '/slang/config' && post) {
		if (!guard()) return true;
		const b = await body();
		const s = {};
		for (const k of ['enabled', 'expressions', 'privateChats']) if (b[k] !== undefined) s[k] = b[k] === true;
		for (const k of ['minLines', 'intervalHours']) if (b[k] !== undefined && Number.isFinite(Number(b[k]))) s[k] = Math.max(1, Math.floor(Number(b[k])));
		saveConfig({ slang: s });
		send(200, { ok: true, config: slangConfig({ ...(getConfig().slang ?? {}), ...s }) });
		return true;
	}
	return false;
}

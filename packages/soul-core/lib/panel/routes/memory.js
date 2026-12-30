import { getKv, setKv } from '../../storage/kv.js';

export async function handleMemoryRoute({ path, send, post, body, guard, deps }) {
	const { db, diary, debugRecall } = deps;
	// ── 契约 40：记忆调试器（一句话 + 一个人：想起哪些、分数、没想起的为什么）──
	if (path === '/memory/debug' && post) {
		if (!guard()) return true;
		const b = await body();
		const ownerId = String(b.ownerId ?? '');
		const text = String(b.text ?? '').trim();
		if (!/^user:./.test(ownerId) || text === '') { send(200, { ok: false, error: '选一个人、写一句话' }); return true; }
		send(200, { ok: true, ...(await debugRecall({ ownerId, text, inGroup: b.inGroup === true })) });
		return true;
	}
	// ── 契约 42：删掉一条日记里「想聊的」──
	if (path === '/diary/topic-remove' && post) {
		if (!guard()) return true;
		const b = await body();
		const t = getKv(db, 'diary.topics', null);
		if (!t || !Array.isArray(t.items)) { send(200, { ok: false, error: '没有想聊的' }); return true; }
		const idx = t.items.findIndex((x) => (x.who ?? '') === String(b.who ?? '') && x.topic === String(b.topic ?? ''));
		if (idx === -1) { send(200, { ok: false, error: '这条不在了' }); return true; }
		t.items.splice(idx, 1);
		setKv(db, 'diary.topics', t);
		send(200, { ok: true });
		return true;
	}
	// ── 契约 41：现在写一篇日记 ──
	if (path === '/diary/write-now' && post) {
		if (!guard()) return true;
		if (!diary) { send(200, { ok: false, error: '日记没起来' }); return true; }
		const entry = await diary.tick({ force: true });
		send(200, entry ? { ok: true, entry, diary: diary.state() } : { ok: false, error: diary.running ? '正在写' : `没写成（${diary.lastFail || '今天没什么可写的'}）` });
		return true;
	}
	return false;
}

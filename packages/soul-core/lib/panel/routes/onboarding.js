import { activeOwner, ownerAvailability, ownerApi } from '../owner.js';
import { str } from './http.js';

/** 首次引导的检查清单。 */
export function onboardingSteps(deps) {
	const { getConfig, persona, channel, llmRouter, voice, db, gateway, bili } = deps;
	const cfg = getConfig();
	const imported = (() => {
		try { return (db.prepare("SELECT COUNT(*) AS n FROM memory WHERE source_session IN ('history-import', 'import')").get()?.n ?? 0) > 0; } catch { return false; }
	})();
	const hasModel = !!ownerApi(cfg, gateway, llmRouter)?.model;
	const pet = gateway?.desktopPetStatus?.();
	const connected = cfg.bili?.enabled === true && bili?.status?.();
	return [
		{ id: 'model', title: '配置主聊模型', done: hasModel, optional: false, tab: 'chat-models', section: 'chat-models' },
		{ id: 'session', title: '绑定主人主会话', done: !!activeOwner(gateway), optional: false, tab: 'sessions' },
		{ id: 'persona', title: '选择角色卡', done: !!persona?.source && persona.source !== 'builtin', optional: true, tab: 'persona', section: 'current' },
		{ id: 'qq', title: '接入 QQ 私聊', done: cfg.qq?.enabled === true && channel?.status?.().connected === true, optional: true, tab: 'qq', section: 'qq' },
		{ id: 'bili', title: '接入 B 站私信', done: connected?.loggedIn === true && !connected.authInvalid, optional: true, tab: 'bili' },
		{ id: 'desktop-pet', title: '开启桌宠接入', done: cfg.desktopPet?.enabled !== false && pet?.listening === true, optional: true, tab: 'desktop-pet' },
		{ id: 'room', title: '接入房间语音桥', done: !!gateway?.extensions?.bridge?.('room') && pet?.listening === true, optional: true, tab: 'room-voice' },
		{ id: 'retrieval', title: '配置向量检索', done: str(cfg.embedding?.apiKey) !== '', optional: true, tab: 'retrieval', section: 'retrieval' },
		{ id: 'import', title: '导入聊天记录', done: imported, optional: true, tab: 'backups', section: 'backups' },
		{ id: 'voice', title: '配置语音识别与合成', done: voice?.ready?.() === true, optional: true, tab: 'voice' }
	];
}

export async function handleOnboardingRoute({ method, path, res, send, post, body, guard, deps }) {
	const { getConfig, saveConfig, gateway } = deps;
	// ── 契约 31：首次引导 ──
	if (path === '/onboarding/state' && method === 'GET') {
		const steps = onboardingSteps(deps);
		const session = steps.find(s => s.id === 'session');
		const availability = await ownerAvailability(gateway);
		session.done = !!availability.row;
		if (availability.issue) {
			session.title = availability.issue;
			session.needsSelection = availability.missing === true;
		} else if (!session.done && (await gateway?.ownerBindingSummary?.())?.needsSelection) {
			session.title = '原绑定无法唯一确定，请选择主会话';
			session.needsSelection = true;
		}
		res?.setHeader?.('cache-control', 'private, no-store');
		send(200, {
			ok: true, dismissed: getConfig().onboarding?.dismissed === true, steps, personaName: deps.persona?.name || '',
			done: steps.filter((s) => !s.optional).every((s) => s.done)
		});
		return true;
	}
	if (path === '/onboarding/dismiss' && post) {
		if (!guard()) return true;
		const b = await body();
		saveConfig({ onboarding: { dismissed: b.dismissed !== false } });
		send(200, { ok: true });
		return true;
	}
	return false;
}

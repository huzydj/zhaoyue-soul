import { readBody, sameOrigin, submittedFields } from './http.js';
import { DEFAULT_IDLE_MAX_PER_STREAK } from '../../config-schema.js';
import { CASUAL_DEFAULTS, casualConfig, readCasualState, setCasualPause, shanghaiParts } from '../../casual-proactive.js';
import { ownerSources } from '../../background-ownership.js';

export async function handleLifeRoute({ method, path, req, send, deps }) {
	const { db, clock, getConfig, saveConfig, life } = deps;
	// ── 契约 5：自走层状态 ──
	if (method === 'GET' && path === '/life/state') {
		const config = getConfig();
		const ownerQq = ownerSources(config).qq;
		const storedTarget = String(config.proactive?.targets?.masterPrivateChannelId ?? '');
		const proactiveTarget = {
			status: storedTarget === '' ? 'follow' : ownerQq !== '' && storedTarget === ownerQq ? 'match' : 'mismatch',
			qqEnabled: config.qq?.enabled === true,
			qqConfigured: ownerQq !== ''
		};
		return send(200, { ok: true, ...life.stateSnapshot(), routinePilot: life.routinePilot(), proactiveTarget });
	}
	if (path === '/life/casual-pause') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		if (method !== 'POST') return send(405, { ok: false, error: 'method' });
		let body;
		try { body = JSON.parse(await readBody(req)); } catch { /* rejected below */ }
		if (typeof body?.paused !== 'boolean' || !Number.isSafeInteger(body.expectedUntil) || !Number.isSafeInteger(body.at)) {
			return send(400, { ok: false, error: '无效的冒泡操作' });
		}
		const now = Date.now(), state = readCasualState(db, now);
		if (Math.abs(now - body.at) > 120_000 || shanghaiParts(body.at).date !== state.day ||
			body.expectedUntil !== (state.mutedUntil > now ? state.mutedUntil : 0)) {
			return send(409, { ok: false, error: '静音状态或日期已变化，已重新读取' });
		}
		setCasualPause(db, body.paused, getConfig().proactive, now);
		return send(200, { ok: true });
	}
	if (method === 'POST' && path === '/life/routine-mode') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const { mode } = JSON.parse(await readBody(req) || '{}');
		if (!['off', 'shadow', 'active'].includes(mode)) return send(400, { ok: false, error: '未知试用模式' });
		saveConfig({ routines: { mode } });
		return send(200, { ok: true });
	}

	// ── 契约 6：主动投递白名单（严格校验，审查 #01）──
	if (method === 'POST' && path === '/life/proactive-config') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		const config = getConfig();
		const current = config.proactive ?? {};
		const targets = current.targets ?? {};
		if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { ok: false, error: '设置格式不正确' });
		const rawMax = Number(body.idleMaxPerStreak ?? current.idleMaxPerStreak ?? DEFAULT_IDLE_MAX_PER_STREAK);
		const idleMaxPerStreak = Number.isFinite(rawMax) ? Math.min(50, Math.max(0, Math.floor(rawMax))) : DEFAULT_IDLE_MAX_PER_STREAK;
		const activeHours = body.activeHours ?? current.activeHours ?? [8, 24];
		if (!Array.isArray(activeHours) || activeHours.length !== 2 || !activeHours.every(Number.isInteger)) {
			return send(400, { ok: false, error: '主动时段需要两个整点' });
		}
		const [h0, h1] = activeHours;
		if (!(h0 >= 0 && h0 <= 23 && h1 >= 1 && h1 <= 24 && h0 < h1)) {
			return send(200, { ok: false, error: '主动时段的结束时间要晚于开始时间' });
		}
		const groups = body.targets?.selfGroupChannelIds ?? targets.selfGroupChannelIds ?? [];
		if (!Array.isArray(groups) || !groups.every((g) => typeof g === 'string' && g.startsWith('group:'))) {
			return send(200, { ok: false, error: 'selfGroupChannelIds 必须全部以 group: 开头' });
		}
		const submittedMaster = body.targets && typeof body.targets === 'object' && Object.hasOwn(body.targets, 'masterPrivateChannelId');
		const storedMaster = String(targets.masterPrivateChannelId ?? '');
		const masterChannel = submittedMaster ? String(body.targets.masterPrivateChannelId ?? '') : storedMaster;
		if (submittedMaster && masterChannel !== '' && masterChannel !== ownerSources(config).qq) {
			return send(200, { ok: false, error: '主人私聊只能留空跟随当前主人 QQ，或填写当前主人 QQ' });
		}
		const rawIdleHours = Number(body.idleTriggerHours ?? current.idleTriggerHours ?? 6);
		const idleTriggerHours = Number.isFinite(rawIdleHours) ? Math.min(168, Math.max(0, rawIdleHours)) : 6;
		const repeatHours = Number(body.idleRepeatHours ?? current.idleRepeatHours);
		const rawCasual = body.casual && typeof body.casual === 'object'
			? { ...(current.casual ?? {}), ...body.casual }
			: (current.casual ?? {});
		if (body.casual?.hours !== undefined) {
			const ch = body.casual.hours;
			if (!Array.isArray(ch) || ch.length !== 2 || !ch.every(Number.isInteger) || !(ch[0] >= 0 && ch[0] <= 23 && ch[1] >= 1 && ch[1] <= 24 && ch[0] < ch[1])) {
				return send(200, { ok: false, error: '冒泡时段需要两个整点，结束时间要晚于开始时间' });
			}
		}
		const casual = casualConfig({ casual: rawCasual });
		if (Number(rawCasual.minIdleMinutes ?? CASUAL_DEFAULTS.minIdleMinutes) > Number(rawCasual.maxIdleMinutes ?? CASUAL_DEFAULTS.maxIdleMinutes) ||
			Number(rawCasual.retryMinMinutes ?? CASUAL_DEFAULTS.retryMinMinutes) > Number(rawCasual.retryMaxMinutes ?? CASUAL_DEFAULTS.retryMaxMinutes)) {
			return send(400, { ok: false, error: '最短间隔不能超过最长间隔' });
		}
		saveConfig({
			proactive: submittedFields(body, {
				enabled: (body.enabled ?? current.enabled) !== false,
				idleMaxPerStreak,
				activeHours: [h0, h1],
				idleTriggerHours,
				...(Number.isFinite(repeatHours) ? { idleRepeatHours: Math.min(168, Math.max(0, repeatHours)) } : {}),
				scheduleEnabled: (body.scheduleEnabled ?? current.scheduleEnabled) !== false,
				casual: submittedFields(body.casual, casual),
				targets: submittedFields(body.targets, {
					masterCanonicalId: body.targets?.masterCanonicalId ?? targets.masterCanonicalId ?? 'user:master',
					masterPrivateChannelId: masterChannel,
					selfGroupChannelIds: groups
				})
			})
		});
		return send(200, { ok: true, savedAt: clock.now(), casual });
	}
	return false;
}

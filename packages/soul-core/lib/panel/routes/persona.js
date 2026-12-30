/**
 * 设置页「人格」的路由（routes.js 转进来）：
 * 看现在的人格、内置模板、换模板 / 保存编辑过的卡 / 导入角色卡（JSON / PNG）、撤销上一次更换。
 * 还有「她慢慢长出来的变化」（growth.js）：看 / 确认 / 删 / 自己加 / 清空 / 开关。
 * 换完立刻热加载（下一轮就用新人格）；fresh = 正在聊的聊天下一条消息起开新会话（记忆在 soul.db，不受影响）。
 */
import { fishSoulDir } from '../../storage/instance.js';
import { getKv, setKv } from '../../storage/kv.js';
import { editGrowth, growthActivity, growthConfig, growthState } from '../../growth.js';
import { editTogether, togetherState } from '../../together.js';
import { ownerSources } from '../../background-ownership.js';
import { hasPartnerBaseline, ownerRelationshipLine, PRIVATE_BOUNDARY_STYLE } from '../../owner-relationship.js';
import { readConversation } from '../../conversation-settings.js';
import { digestConfig } from '../../soul-memory.js';
import { clearPartnerRules, listPartnerRules, removePartnerRule, savePartnerRule } from '../../partner-rules.js';
import { PERSONA_TEMPLATES, personaTemplate } from '../../persona-templates.js';
import { canUndoPersona, normalizeCard, parsePngCard, readPersonaCard, savePersonaCard, undoPersona } from '../../persona.js';

const BODY_MAX = 8 * 1024 * 1024; // PNG 角色卡可能有几 MB

export async function handlePersonaRoute({ method, path, req, send, readBody, sameOrigin, deps }) {
	if (!path.startsWith('/persona/')) return false;
	const { db, persona, reloadPersona, getConfig = () => ({}), saveConfig = () => {}, log = () => {} } = deps;
	const dir = deps.personaDir ?? fishSoulDir();
	const body = async () => {
		const raw = await readBody(req);
		if (raw.length > BODY_MAX) throw new Error('文件太大（最多 8MB）');
		return JSON.parse(raw || '{}');
	};
	const guard = () => { if (!sameOrigin(req)) { send(403, { ok: false, error: 'forbidden' }); return false; } return true; };
	const togetherOwner = () => deps.digester?.getOwner?.() ?? ownerSources(getConfig());
	const state = () => {
		const disk = readPersonaCard(dir);
		const cfg = getConfig();
		const owner = togetherOwner();
		const memory = cfg.memory ?? {};
		const digest = digestConfig({ enabled: memory.autoExtract, idleMinutes: memory.idleMinutes, maxLines: memory.maxLines });
		const pendingQueue = deps.journal?.pendingSummary?.();
		const correctionTone = readConversation(cfg).correctionTone;
		const partner = hasPartnerBaseline(persona);
		return {
			ok: true,
			current: {
				name: persona?.name ?? '', source: persona?.source ?? disk.source, anchor: persona?.anchor ?? '', routine: persona?.routine ?? '',
				template: persona?.template ?? null, perspective: persona?.perspective ?? [], loreCount: persona?.lore?.length ?? 0, chars: String(persona?.staticText ?? '').length,
				card: disk.card
			},
			templates: PERSONA_TEMPLATES.map(({ id, title, tagline, tags, card }) => ({ id, title, tagline, tags, card })),
			together: togetherState(db, owner, deps.clock?.now() ?? Date.now()),
			canUndo: canUndoPersona(dir),
			freshDefault: getKv(db, 'persona.freshDefault', false) === true,
			relationship: partner ? { enabled: true, correctionTone, baseline: ownerRelationshipLine({ correctionTone }),
				privateStyle: PRIVATE_BOUNDARY_STYLE } : { enabled: false },
			growth: {
				config: growthConfig(cfg.growth), items: growthState(db, deps.clock?.now() ?? Date.now(), owner),
				activity: growthActivity(db, owner), digest: { ...digest, running: deps.digester?.running === true,
					pending: pendingQueue?.total ?? deps.journal?.pendingCount() ?? 0, pendingQueue }
			},
			partnerRules: listPartnerRules(db)
		};
	};
	const done = (fresh, what) => {
		reloadPersona?.();
		if (fresh === true) setKv(db, 'persona.freshAfter', Date.now());
		log('info', `[fish-soul] 人格${what}：${persona?.name ?? ''}${fresh === true ? '（正在聊的下一条起开新会话）' : ''}`);
		send(200, state());
	};

	if (path === '/persona/state' && method === 'GET') { send(200, state()); return true; }

	// 「正在聊的也马上换」开关：跟着人走（存 kv），不是跟着这次打开的页面走
	if (path === '/persona/fresh' && method === 'POST') {
		if (!guard()) return true;
		try {
			const b = await body();
			setKv(db, 'persona.freshDefault', b.enabled === true);
			send(200, state());
		} catch (error) {
			send(400, { ok: false, error: String(error instanceof Error ? error.message : error) });
		}
		return true;
	}

	if (path === '/persona/apply' && method === 'POST') {
		if (!guard()) return true;
		let card;
		try {
			const b = await body();
			if (typeof b.templateId === 'string' && b.templateId !== '') {
				card = personaTemplate(b.templateId);
				if (card === null) { send(400, { ok: false, error: '没有这个模板' }); return true; }
				card.data.extensions.fish_soul.template = b.templateId;
				card = normalizeCard(card);
			} else if (typeof b.png === 'string' && b.png !== '') {
				card = normalizeCard(parsePngCard(Buffer.from(b.png.replace(/^data:[^,]*,/, ''), 'base64')));
			} else {
				card = normalizeCard(b.card);
			}
			savePersonaCard(dir, card);
			done(b.fresh, '已更换');
		} catch (error) {
			send(400, { ok: false, error: String(error instanceof Error ? error.message : error) });
		}
		return true;
	}

	if (path === '/persona/together' && method === 'POST') {
		if (!guard()) return true;
		try {
			const b = await body();
			editTogether(db, togetherOwner(), b, deps.clock?.now() ?? Date.now());
			send(200, state());
		} catch (error) {
			send(400, { ok: false, error: String(error instanceof Error ? error.message : error) });
		}
		return true;
	}

	if (path === '/persona/growth' && method === 'POST') {
		if (!guard()) return true;
		try {
			const b = await body();
			if (b.enabled !== undefined || b.autoApply !== undefined) {
				const g = {};
				for (const k of ['enabled', 'autoApply']) if (b[k] !== undefined) g[k] = b[k] === true;
				saveConfig({ growth: g });
			}
			if (typeof b.action === 'string') editGrowth(db, { action: b.action, id: b.id, target: b.target, text: b.text }, deps.clock?.now() ?? Date.now());
			send(200, state());
		} catch (error) {
			send(400, { ok: false, error: String(error instanceof Error ? error.message : error) });
		}
		return true;
	}

	if (path === '/persona/partner-rules' && method === 'POST') {
		if (!guard()) return true;
		try {
			const b = await body();
			if (b.action === 'clear') clearPartnerRules(db);
			else if (b.action === 'remove') removePartnerRule(db, b.id);
			else if (b.action === 'add' || b.action === 'update') {
				savePartnerRule(db, {
					text: b.text,
					quote: b.quote,
					by: 'user',
					...(b.action === 'update' ? { id: b.id } : {})
				});
			} else throw new Error('不认识的操作');
			send(200, state());
		} catch (error) {
			send(400, { ok: false, error: String(error instanceof Error ? error.message : error) });
		}
		return true;
	}

	if (path === '/persona/undo' && method === 'POST') {
		if (!guard()) return true;
		try {
			const b = await body();
			undoPersona(dir);
			done(b.fresh, '已撤销到上一个');
		} catch (error) {
			send(400, { ok: false, error: String(error instanceof Error ? error.message : error) });
		}
		return true;
	}

	return false;
}

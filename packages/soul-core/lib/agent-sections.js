import {
	SOURCE_QQ, SOURCE_PROACTIVE, SOURCE_BILI, SOURCE_DOUYIN,
	SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE
} from './gateway-constants.js';
import { resolveOrCreatePerson } from './storage/people.js';
import { companionSearchSections } from './companion-search.js';
import { JOB_TOOLS, TERMINAL_TOOLS, SESSION_QUERY_TOOLS } from './tool-catalog.js';
import { ownerOf, messageText } from './turn-context.js';

export function createAgentSections({ gateway, db, clock, getConfig, life, log, turns, persona, prompt, waitForRecall }) {
	const { beginTurn } = turns;
	const { ownerQqInput, companionPrompt, companionSearchChannel, buildStaticRules, buildContextBlock } = prompt;

	const shared = {
		ownerQqInput, companionPrompt, companionSearchChannel,
		personaText: () => persona.staticText, buildStaticRules, buildContextBlock, waitForRecall, log
	};
	function agentSections(agentCtx) {
		gateway.agentSetup.mountSections(agentCtx, (keep, hiddenToolSections) => {
			registerAgentSections(agentCtx, { ...shared, hiddenToolSections, keep });
		});
	}
	function mountSectionsFor(agent) {
		if (!agent?.id || !agent.ctx) return;
		try { agentSections(agent.ctx); }
		catch (error) {
			log('error', `[fish-soul] 给 ${agent.id} 补挂人格段失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * agent/inbox/inserted（payload = { agent, message }）：
	 *  - 我们自己递进去的 QQ / 主动消息：网关已在 beginTurn 里登记过，这里不重复计数；
	 *  - 其他会话（用户自己在 DSH 里聊天、别的插件转进来的消息）：source 里带了 QQ 号才认人，否则按 unknown。
	 */
	function noteInteraction(payload) {
		const agentId = payload?.agent?.id;
		const message = payload?.message ?? {};
		const source = message?.source ?? {};
		if (source.kind !== SOURCE_ROOM_VOICE && typeof source.rpcId === 'string' && gateway.hasRoomVoiceReceipt?.(source.rpcId)) return;
		if (source.kind === 'schedule') {
			try {
				const count = gateway.queueScheduledQqReminder(String(agentId ?? ''), message);
				if (count > 0) log('info', `[fish-soul] QQ 定时提醒已入队（${count} 条）`);
			}
			catch (error) { log('error', `[fish-soul] QQ 定时提醒入队失败：${String(error instanceof Error ? error.message : error)}`); }
		}
		if (source.kind === SOURCE_QQ || source.kind === SOURCE_PROACTIVE || source.kind === SOURCE_BILI || source.kind === SOURCE_DOUYIN) return;
		if (source.kind === SOURCE_DESKTOP_PET || source.kind === SOURCE_ROOM_VOICE) {
			if (gateway.isOurSession(agentId)) {
				if (payload?.agent?.ctx) agentSections(payload.agent.ctx);
			} else mountSectionsFor(payload?.agent);
			return;
		}
		if (gateway.isOurSession(agentId)) {
			if (source.kind === 'user' && gateway.isMasterChannel(gateway.chatForSession(agentId)?.channel_id ?? '')) {
				if (payload?.agent?.ctx) agentSections(payload.agent.ctx);
			}
			return;
		}
		if (agentId === undefined || agentId === null) return;
		const qqUin = String(source.userId ?? source.qqUin ?? source.user_id ?? '');
		const person = qqUin === '' ? null : resolveOrCreatePerson(db, {
			qqUin, nickname: String(source.nickname ?? ''), nowMs: clock.now(), masterQqUin: getConfig().masterQqUin ?? ''
		});
		if (person !== null) life.noteInteraction(ownerOf(person));
		const groupId = source.groupId ?? source.group_id ?? null;
		// #56：桌面端（person=null）也把消息文本传进去——世界书扫描要用，身份仍是 unknown。
		beginTurn(agentId, {
			channel: person === null ? 'dsh' : (groupId != null ? 'qq-group' : 'qq-private'),
			channelId: person === null ? '' : (groupId != null ? `group:${groupId}` : `private:${qqUin}`),
			speakers: [{ person, userId: qqUin, displayName: person?.display_name ?? '对方', text: messageText(message) }],
			workspacePath: '', recallInboundId: message.id, recallSourceKind: source.kind
		});
		// #41：别的插件把自己的 QQ 消息转进它建的会话 —— 那个会话不走我们的 create/resume，人格卡没挂上。
		// 认出身份后（有人说话）用宿主给的 `agent.ctx` 补挂，仍然只对这一个 agent 生效，不碰全局。
		if (person !== null) mountSectionsFor(payload?.agent);
	}

	return { agentSections, noteInteraction };
}

/**
 * 人格卡 + 瞬态上下文：**只挂在我们自己的 agent 上**，在 `agents.create/resume` 的 `setup(agentCtx)` 里调。
 *
 * 宿主文档的 seam 就是这样：`agent.ctx` 上的注册只对该 agent 生效、随 agent 释放自动摘掉，
 * 而同名的 scoped 段还会遮蔽全局段（真实宿主 rc.6 已用 probe-per-agent.mjs 验过）。
 * 以前挂在插件的全局 `ctx.systemPrompt` 上，靠 `injectsFor` 回调返回空串来兜，结果宿主里**所有**
 * 会话的每次组装都要先跑一遍这个判断，人格段也真的漏进过用户的技术对话（#40）。
 * 现在不注册全局段 = 别的会话的组装根本看不到我们这两块（#41 的架构方案，按 setup 时序重做）。
 */
// The host renders these shared sections from its registrations, even
// when the step's native root does not offer the corresponding tools.
const groupGuidance = new Map([
	['tool:schedule', ['schedule_create', 'schedule_edit']],
	['tool:jobs', JOB_TOOLS],
	['tool:pty', TERMINAL_TOOLS],
	['tool:session-query', SESSION_QUERY_TOOLS]
]);
const companionHostSections = new Set(['harness:source', 'app:web-surface', 'ui:deliverable-file-references']);


export function registerAgentSections(agentCtx, deps) {
	const effect = (install, label) => {
		const off = agentCtx.effect(install, label);
		deps.keep?.(off);
	};
	const { personaText, buildContextBlock, log } = deps;
	const machine = () => agentCtx.get?.('machineSenses');
	// DSH resolves registered providers again on refresh, without rerunning
	// the assembly waterfall. A separate scoped name prevents the original
	// timestamped global provider from overwriting this turn's chosen view.
	if (deps.companionPrompt && typeof agentCtx.get === 'function') {
		effect(() => agentCtx.systemPrompt.context({
			name: 'fish-soul: machine-state', order: 250, interpolate: false,
			text: arg => {
				const choices = deps.companionPrompt(arg);
				return choices && !choices.restricted
					? machine()?.contextText({ detail: choices.detail, detailOnAlert: true }) ?? '' : '';
			}
		}), 'fish-soul: scoped machine status');
	}

	// 人格卡静态注入（KV Cache 前缀）。order 排在宿主自有段（~10200）之后。
	try {
		effect(() => agentCtx.systemPrompt.section({
			name: 'fish-soul-persona',
			order: 89000,
			interpolate: false,
			text: () => (typeof personaText === 'function' ? personaText() : personaText)
		}), 'dsh-fish-soul: persona section');
	} catch (error) {
		log('error', `[fish-soul] persona section 挂不上：${String(error instanceof Error ? error.message : error)}`);
	}

	if (typeof deps.buildStaticRules === 'function') {
		try {
			effect(() => agentCtx.systemPrompt.section({
				name: 'fish-soul-rules',
				order: 89100,
				interpolate: false,
				text: (arg) => deps.buildStaticRules(arg)
			}), 'dsh-fish-soul: static rules section');
		} catch (error) {
			log('error', `[fish-soul] static rules section 挂不上：${String(error instanceof Error ? error.message : error)}`);
		}
	}

	// 瞬态上下文（此刻状态 + Top5 记忆 + 群摘要），每轮由宿主按需取 text()
	try {
		effect(() => agentCtx.systemPrompt.context({
			name: 'fish-soul',
			order: 900,
			interpolate: false,
			text: (arg) => buildContextBlock(arg)
		}), 'dsh-fish-soul: transient context');
	} catch (error) {
		log('error', `[fish-soul] context 挂不上：${String(error instanceof Error ? error.message : error)}`);
	}

	if (deps.cleanAssembly !== false && typeof agentCtx?.on === 'function') {
		try {
			effect(() => agentCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
				const res = await next();
				try {
					if (context?.agent?.ctx && context.agent.ctx !== agentCtx) return res;
					const input = deps.ownerQqInput?.(context);
					const ownerQq = input !== undefined;
					const choices = deps.companionPrompt?.(context);
					const companion = ownerQq || Boolean(choices);
					const keepMachine = Boolean(choices?.detail && !choices.restricted && !machine());
					const tools = context?.toolStep?.declarations ?? agentCtx.get?.('tools')?.getAll?.(context?.agent ?? context?.scope);
					const visible = tools && new Set(tools.map(tool => tool.name));
					const sections = res.sections.filter(({ name, text }) =>
						(!visible || !groupGuidance.has(name) || groupGuidance.get(name).some(tool => visible.has(tool))) &&
						!(name === 'deployment:persona-prefix' && String(text).includes('You are a coding agent')) &&
						(!deps.hiddenToolSections?.has(name) || (visible && (name === 'tool:web_search' || name === 'tool:web_fetch'))) &&
						!(companion && companionHostSections.has(name)) &&
						!(name === 'machine-senses: guidance' && !keepMachine));
					let contexts = res.contexts?.filter(({ name }) =>
						!(companion && companionHostSections.has(name)) && (name !== 'machine-senses: current-machine' || keepMachine));
					if (contexts?.some(entry => entry.name === 'fish-soul') && await deps.waitForRecall?.(context)) {
						contexts = contexts.map(entry => entry.name === 'fish-soul' ? { ...entry, text: buildContextBlock(context) } : entry);
					}
					const search = companion && (visible?.has('web_search') || visible?.has('web_fetch')) &&
						deps.companionSearchChannel?.(context, choices);
					return { ...res, sections: companionSearchSections(sections, search, visible), contexts };
				} catch {
					return res;
				}
			}), 'dsh-fish-soul: prompt cleanup');
		} catch (error) {
			log('warn', `[fish-soul] prompt cleanup 挂不上：${String(error instanceof Error ? error.message : error)}`);
		}
	}
}

/**
 * 全局钩子（与具体 agent 无关的那部分）：
 *  - 互动登记：`agent/inbox/inserted` 事件，payload 是 `{ agent, message }`
 *    （message.content 是块数组、message.source 是来源）。
 *
 * 人格卡 / 瞬态块的注入不在这里 —— 那是 per-agent 的，见 {@link registerAgentSections}。
 * 注意：别的插件把 QQ 消息转发进它自己建的普通会话时，那个会话不经过我们的 create/resume，
 * 要等 inbox 事件里认出 QQ 身份后，用 `payload.agent.ctx` 补挂（同样是 per-agent，不碰全局）。
 */
export function registerAgentHooks(ctx, deps) {
	const { noteInteraction, log } = deps;

	// 互动登记：agent/inbox/inserted（宿主实测事件，非每轮都有，收到即记）
	try {
		ctx.on('agent/inbox/inserted', (payload) => {
			try { noteInteraction(payload); } catch { /* 单条失败不影响会话 */ }
		});
	} catch (error) {
		log('error', `[fish-soul] inbox 监听挂不上：${String(error instanceof Error ? error.message : error)}`);
	}
}

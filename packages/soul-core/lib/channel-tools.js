import { INBOX_DOC_TOOL } from '@zhaoyue-soul/shared/qq-document';
import { matchesOwnerAudience } from './owner-relationship.js';
import { verifiedVideoReply, verifiedBiliSummary } from './video-reply.js';
import { globalExtensions } from './extensions.js';
import { activeOwnerBinding } from './session-binding.js';
import { verifiedCasualTurn, verifiedDrawTurn } from './turn-claim.js';
import { independentOwnerAgent, ownerAnchor, ownerChatMatches, matchesOwnerInbox, toolOriginFor } from './turn-authority.js';
import { OWNER_WEB_CHANNEL_ID, SOURCE_BILI, SOURCE_PROACTIVE } from './gateway-constants.js';
import { compactOwnerTools } from './tools-prompt.js';
import { morningCandidate } from './scheduled-delivery.js';
import { SCHEDULE_TOOLS, interactiveOwnerChannel, ownerToolDeclared, extensionAllowed, MEMORY_TOOLS } from './tool-catalog.js';
import { ownerHostTool, hostLookup, isHostTool, visibleDefinitions } from './owner-host-tools.js';
import { deviceToolDenial, desktopTerminalHosts } from './device-policy.js';

const denied = '本轮来源或工具授权已失效，不能执行该操作。';

// Declarations are shared. A name in this list is never evidence of authority.
export function channelToolVisible(channel, name, extensions = globalExtensions) {
	return ownerToolDeclared(channel, name, extensions.ownerTool(name));
}

function ownerCatalog(tools, visible) {
	return tools.filter(t => visible(t.name)).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function toolScopeHint(channel, writable, hosts = [], { blocked, memoryOnly, qqReady } = {}) {
	const source = { dsh:'Web', 'qq-private':'QQ 私聊', 'desktop-pet':'桌宠', room:'房间语音', 'bili-private':'B站私信' }[channel];
	if (blocked || channel === 'bili-private') return '[本轮权限] ' + (source ?? '回传或混合输入') +
		'。仅使用已有上下文回复，禁止调用任何工具，包括搜索、委派和插件。';
	if (!source) return '';
	const prefix = '[本轮权限] 主人来自' + source + '。';
	if (memoryOnly) return prefix + '仅可用实例开放的记忆、查询和搜索工具。';
	const terminal = hosts.length ? '本人明确要求操作电脑时用 Open Terminal，每次显式指定 ' +
		hosts.map(h => 'host="' + h + '"').join(' / ') + '。' : '未授权电脑，不能操作主机。';
	const schedule = !writable ? '本轮无日程权限，不可代办。' : channel === 'room'
		? '仅应明确要求建单次 QQ 提醒，或修改、取消十五分钟内最近一条语音提醒。禁止列出日程，超时不重试，请主人在 Web 主会话确认。'
		: qqReady ? '仅按本人明确要求管理日程，QQ 提醒正文以【QQ提醒】开头。'
			: '可管理本地 DSH 日程，本轮不能创建 QQ 提醒。';
	return prefix + '可用实例已授权的主人工具。' + terminal + '共享画面只在共享有效时可用。' + schedule +
		(channel === 'qq-private' ? '' : '本轮不可续读 QQ 收件文档。');
}

// Claims are replaced on every inbox admission. Hold only the exact claim for
// this step and consume one recorded tool/call per dispatch, even in parallel.
export function createChannelTools(gateway, { audienceFor, recallFor, promptSessionFor, isClaimedAgent }, search) {
	const steps = new Map();
	const tickets = new WeakMap();
	const dispatched = new WeakMap();
	const tracked = new WeakSet();
	const signals = new WeakSet();
	const seen = new WeakSet();
	const enabled = process.env.FISH_CHANNEL_TOOLS !== '0';
	let installed = false;

	const core = new Map();
	const legacy = new Map();

	function registerCoreDefinition(definition) {
		core.set(definition.name, definition);
		return () => {
			if (core.get(definition.name) === definition) core.delete(definition.name);
		};
	}

	function isCoreTool({ name, agent }) {
		return core.has(name) && core.get(name) === visibleDefinitions(agent)?.get(name);
	}

	// Old plugins publish a name and channels, without a definition. Bind
	// the first global implementation once per registration, in either load
	// order. A scoped override or a later replacement cannot inherit it.
	function ready(ctx) {
		if (ctx?.tools?.getRegistration) {
			const bindLegacy = () => {
				for (const [name, { registration }] of legacy) {
					if (registration !== gateway.extensions.ownerTool(name)) legacy.delete(name);
				}
				for (const registration of gateway.extensions.ownerTools()) {
					const { name } = registration;
					if (registration.definition || legacy.has(name)) continue;
					const definition = ctx.tools.getRegistration(name);
					if (definition) legacy.set(name, { registration, definition });
				}
			};
			ctx.on('tools/change', bindLegacy);
			ctx.effect(() => gateway.extensions.onOwnerToolsChanged(bindLegacy), 'soul: legacy owner tools');
			bindLegacy();
		}
		installed = true;
	}

	function filterFor(channel, sessionId, agent, definitions = visibleDefinitions(agent)) {
		const morning = channel === 'morning';
		if (!morning && !interactiveOwnerChannel(channel) && channel !== 'bili-private') return () => false;
		const memoryOnly = !morning && gateway.sessionOpenFor?.(gateway.chatForSession(sessionId)?.channel_id) === false;
		const config = gateway.getConfig?.();
		const lookup = hostLookup(agent, definitions);
		return name => {
			const extension = gateway.extensions.ownerTool(name);
			if (name === 'web_fetch') return !morning && !extension && search?.webConfig?.()?.allowFetch === true && !!lookup(name);
			const declared = memoryOnly ? !extension && MEMORY_TOOLS.has(name) : ownerToolDeclared(channel, name, extension);
			if (!agent) return declared; // Detached preview only.
			const definition = definitions?.get(name);
			if (!definition) return false;
			if (extension) {
				if (!declared) return false;
				if (extension.definition) return extension.definition === definition;
				const pinned = legacy.get(name);
				return pinned?.registration === extension && pinned.definition === definition;
			}
			if (!declared) return !morning && !memoryOnly && !!ownerHostTool(name, agent, config, lookup);
			return isHostTool(name) ? !!lookup(name) : core.get(name) === definition;
		};
	}

	const visible = (channel, name, sessionId, agent) => filterFor(channel, sessionId, agent)(name);
	const catalog = (channel, tools, agent) => ownerCatalog(tools, filterFor(channel, agent.id, agent));

	// ToolStep pins the exact object. Project reviewed descriptions once per
	// registration and keep validation, callbacks and provenance unchanged.
	const projections = new WeakMap();
	function compact(tool, channel) {
		const registration = gateway.extensions.ownerTool(tool.name);
		const cached = projections.get(tool);
		if (cached && cached.registration === registration) return cached.entry;
		const [short] = compactOwnerTools([tool], channel, gateway.extensions);
		const entry = short === tool ? tool : { ...short, origin: tool };
		projections.set(tool, { registration, entry });
		return entry;
	}

	// Called by the scoped native registry *after* inbox claim. An empty
	// catalog denies a managed turn. Undefined means no turn-specific policy
	// (a host preview or ordinary guest), so the session mask still applies.
	function forAgent(agent, definitions) {
		const id = String(agent.id);
		const claim = audienceFor(id);
		if (!claim) return;
		if (!claim.toolOrigin && !claim.replyOnly && !claim.toolsBlocked &&
			!gateway.isMasterChannel(gateway.chatForSession(id)?.channel_id)) return;
		const config = gateway.getConfig?.();
		const raw = new Map(definitions.map(tool => [tool.name, tool]));
		let channel;
		try {
			channel = resolve(agent, false, true)?.channel;
			// DSH commits a scheduled delivery asynchronously. Advertise only
			// the narrowly identified morning tools while awaiting its receipt.
			// Every execution still requires verifiedMorning in resolve().
			if (!channel && claim.toolOrigin === 'morning' && !claim.morningReady && !claim.toolsBlocked &&
				!claim.replyOnly && claim.sourceKind === 'schedule' && independentOwnerAgent(agent) &&
				morningCandidate(gateway, claim.scheduleMessage) && activeOwnerBinding(gateway, id, claim.bindingId)) channel = 'morning';
		} catch { return []; }
		if (!channel) return [];
		const selected = ownerCatalog(definitions, filterFor(channel, id, agent, raw));
		return config?.conversation?.compactToolPrompts !== false && (claim.human || claim.videoReply || claim.biliSummary || claim.drawReply || claim.casualId)
			? selected.map(tool => compact(tool, channel)) : selected;
	}

	function resolve(agent, executing, display) {
		if (!installed || !independentOwnerAgent(agent) || isClaimedAgent?.(agent) === false) return;
		const key = String(agent.id);
		const claim = audienceFor(key);
		if (!claim || !Number.isSafeInteger(claim.turn) || claim.mixedLocal || claim.otherQq) return;
		if (display && claim.replyOnly && !claim.human && claim.sourceKind === SOURCE_PROACTIVE && claim.toolOrigin === 'blocked') {
			if (claim.drawReply && verifiedDrawTurn(gateway, key, claim, promptSessionFor(key)))
				return { channel: 'qq-private', claim };
			if (claim.casualId && verifiedCasualTurn(gateway, key, claim, promptSessionFor(key)))
				return { channel: 'qq-private', claim };
			const ticket = claim.videoReply ?? claim.biliSummary;
			const valid = claim.videoReply ? verifiedVideoReply : verifiedBiliSummary;
			if (!ticket || !valid(gateway, key, ticket)) return;
			const session = promptSessionFor(key);
			const channel = ticket.channelId.startsWith('bili:') ? 'bili-private' : 'qq-private';
			if (session?.proactive && session.channel === channel && session.videoRequestId === ticket.requestId &&
				matchesOwnerAudience(ticket.channelId, session)) return { channel, claim };
			return;
		}
		if (claim.replyOnly || (claim.toolsBlocked && !(display && claim.sourceKind === SOURCE_BILI))) return;
		if (claim.toolOrigin === 'morning') {
			if (claim.sourceKind !== 'schedule' || !gateway.verifiedMorning(key,claim.morning,claim.bindingId)) return;
			return {channel:'morning',session:claim.morning,claim,binding:claim.morning.binding};
		}
		const channel = toolOriginFor(claim.sourceKind);
		if (!claim.human || !claim.audience || channel !== claim.toolOrigin ||
			!(interactiveOwnerChannel(channel) || (display && channel === 'bili-private'))) return;
		const row = activeOwnerBinding(gateway, key, claim.bindingId);
		if (!row || gateway.isPaused(row.channel_id)) return;
		const session = promptSessionFor(key);
		if (session?.channel !== channel || session.proactive || !matchesOwnerAudience(claim.audience, session)) return;
		const reply = gateway.replies?.get?.(key);
		if (reply?.foreignMixed || reply?.mixedInputs || reply?.recalled || reply?.shortInput?.recalled) return;
		const recall = recallFor(key);
		if (channel === 'qq-private' || channel === 'bili-private') {
			if (!ownerChatMatches(gateway, row.channel_id, claim.audience) ||
				!matchesOwnerInbox(gateway, row, claim, session, recall)) return;
		} else {
			if (!ownerAnchor(gateway, row.channel_id)) return;
			if (channel === 'room') {
				if (!claim.room || !gateway.roomVoiceVerified?.(key, session.ownerRequestId, claim.proof,
					claim.claimedText, claim.turn, executing)) return;
			} else if (channel === 'desktop-pet') {
				if (!gateway.desktopPetVerified?.(key, session.ownerRequestId, claim.claimedText, claim.turn, executing)) return;
			} else if (claim.audience !== 'web-owner' || claim.web?.agent !== agent || session.channelId !== OWNER_WEB_CHANNEL_ID ||
				recall?.session !== session || recall.turn !== claim.turn) return;
		}
		return { channel, session, claim, binding: row.id, anchor: row.channel_id };
	}

	function verify(agent, executing = false) {
		try { return resolve(agent, executing, false); }
		catch { return; } // A failed bridge or binding lookup never grants permission.
	}

	function view(arg) {
		if (!arg?.signal || arg.signal.aborted || arg.parent) return;
		try {
			const owner = resolve(arg.agent, false, true);
			if (owner && (arg.turn === undefined || owner.claim.turn === arg.turn)) return owner.channel;
		} catch { return; }
	}

	function share(id, binding, host) {
		try { return gateway.extensions.bridge('desktop-pet')?.screenGrant?.(id, binding, host); }
		catch { return; } // An unavailable screen cannot revoke unrelated tools.
	}

	function request({agent,turn,step,signal,parent}) {
		const id = String(agent.id);
		steps.delete(id);
		if (!managed({ agent, signal }, id)) return;
		tracked.add(agent);
		if (signal) signals.add(signal);
		const owner = verify(agent);
		if (!parent && owner?.claim.turn === turn && Number.isSafeInteger(step) && signal && !signal.aborted) {
			// A hot reload can replace a tool under the same name while the
			// model is running or the user is approving a call.
			const registrations = new Map(gateway.extensions.ownerTools().map(tool => [tool.name, tool]));
			const definitions = visibleDefinitions(agent);
			steps.set(id,{ ...owner, agent, turn, step, signal, registrations, definitions, share:share(id, owner.binding), calls:new Map() });
		}
	}

	function event(id, {type,data}) {
		if (type === 'turn/end' || type === 'turn/start') steps.delete(id);
		const step = steps.get(id);
		if (!step || data?.turn !== step.turn || data.step !== step.step) return;
		if (type === 'step/end') steps.delete(id);
		if (type === 'tool/result') step.calls.set(data.message?.toolCallId, null);
		if (type === 'tool/call' && data.callId && !step.calls.has(data.callId))
			step.calls.set(data.callId, { name:data.name, signal:step.signal });
	}

	// Only the already recorded call can get its own cancellation signal.
	// Keep the original turn signal in the chain, including during approval.
	function bindAcpCall({ agent, turn, step, signal }, callId, name, cancel) {
		const current = steps.get(String(agent.id));
		const call = current?.calls.get(callId);
		if (!call || call.exec || current.agent !== agent || current.turn !== turn || current.step !== step ||
			current.signal !== signal || call.signal !== signal || call.name !== name) return;
		call.signal = AbortSignal.any([signal, cancel]);
		signals.add(call.signal);
		return call.signal;
	}

	function check(exec, step, guardTool) {
		if (!step || step.agent !== exec.agent || step.signal.aborted || exec.signal?.aborted || exec.parent ||
			step.calls.get(exec.callId)?.exec !== exec || (exec.sessionId != null && exec.sessionId !== step.agent.id)) return denied;
		const extension = gateway.extensions.ownerTool(exec.name);
		if ((step.registrations.get(exec.name) ?? null) !== extension) return denied;
		const definitions = visibleDefinitions(exec.agent);
		const definition = definitions?.get(exec.name);
		if (!definition || step.definitions?.get(exec.name) !== definition) return denied;
		const live = verify(exec.agent, true);
		if (!live || live.claim !== step.claim || live.binding !== step.binding || live.session !== step.session ||
			live.channel !== step.channel || !filterFor(live.channel, exec.agent.id, exec.agent, definitions)(exec.name)) return denied;
		if (extension && !extensionAllowed(live.channel, extension)) return denied;
		if (exec.name === INBOX_DOC_TOOL && live.channel !== 'qq-private') return denied;
		const device = deviceToolDenial(exec, { enabled, channel: live.channel, extension,
			hosts: desktopTerminalHosts(gateway.getConfig?.()),
			screenGrant: host => step.share && step.share === share(exec.agent.id, live.binding, host)
		});
		if (device) return device;
		// The reminder ledger, explicit intent and tool-specific guards still run.
		if (SCHEDULE_TOOLS.includes(exec.name) && !gateway.reminderAllowed(exec.agent.id,exec.name))
			return gateway.scheduleToolDenial?.(exec) ?? denied;
		// Share this synchronous lookup only. Dispatch verifies again after approval.
		return guardTool?.(exec, live.anchor, live);
	}

	function managed(exec,id) {
		const claim = audienceFor(id);
		if (steps.has(id) || claim?.toolOrigin || claim?.toolsBlocked || claim?.replyOnly || (claim?.sourceKind === SOURCE_BILI && claim.human) ||
			seen.has(exec) || signals.has(exec.signal)) return true;
		const row = gateway.chatForSession(id);
		if (row?.session_id === id && gateway.isMasterChannel(row.channel_id)) return true;
		// Known autonomous jobs retain their own checks. An absent
		// claim after disposal or rebind must never turn a stale call into one.
		return !claim && (tracked.has(exec.agent) || gateway.agentSetup?.isOwner(exec.agent?.ctx));
	}

	function guard(exec, guardTool) {
		const id = String(exec.agent?.id ?? exec.sessionId);
		const step = steps.get(id);
		if (!managed(exec,id)) return guardTool?.(exec);
		if (seen.has(exec)) return denied;
		seen.add(exec);
		const call = step?.calls.get(exec.callId);
		if (!call || call.exec || exec.agent !== step.agent || call.signal !== exec.signal || call.name !== exec.name) return denied;
		call.exec = exec;
		const reason = check(exec,step,guardTool);
		if (reason) return reason;
		tickets.set(exec,{step, name:exec.name, id:exec.callId, signal:call.signal});
	}

	function dispatch(exec, recheck) {
		const id = String(exec.agent?.id ?? exec.sessionId);
		const ticket = tickets.get(exec);
		tickets.delete(exec);
		if (!ticket) return managed(exec,id) ? denied : undefined;
		// A timeout wrapper can replace exec.signal between guard and dispatch.
		if (ticket.signal.aborted || steps.get(id) !== ticket.step || ticket.name !== exec.name || ticket.id !== exec.callId) return denied;
		const reason = check(exec,ticket.step,recheck);
		if (!reason) dispatched.set(exec, ticket);
		return reason;
	}
	// Plugins may wait for I/O before acting. Revalidate the same dispatched
	// call even if the host wrapped its signal for a timeout.
	function authority(exec) {
		if (!exec?.agent || exec.parent || exec.signal?.aborted ||
			(exec.sessionId != null && exec.sessionId !== exec.agent.id)) return;
		const step = steps.get(String(exec.agent.id));
		if (exec.callId !== undefined) {
			const ticket = dispatched.get(exec);
			if (!ticket || ticket.step !== step || ticket.signal.aborted || ticket.id !== exec.callId ||
				ticket.name !== exec.name || check(exec, step)) return;
			return step;
		}
		const live = verify(exec.agent, true);
		if (!live || (step && (step.signal.aborted || step.claim !== live.claim)) || (exec.turn !== undefined && exec.turn !== live.claim.turn) ||
			(exec.signal && (step || signals.has(exec.signal)) && step?.signal !== exec.signal)) return;
		return live;
	}

	return { view, visible, catalog, forAgent, authority, request, event, bindAcpCall, guard, dispatch, clear:id=>steps.delete(id), enabled,
		ready, registerCoreDefinition, isCoreTool, verify };
}

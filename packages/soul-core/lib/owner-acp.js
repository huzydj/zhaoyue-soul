import { deliveryReceipt } from '@zhaoyue-soul/shared/delivery-receipt';
import { runQqStep } from './qq-batch.js';
// Owner conversation client for the official Antigravity agent. Never registers
// a model provider. agy owns its session, tools and in-turn continuation.
import { localTimeZone, localTimeLabel } from './civil-time.js';
import { createHash, randomUUID } from 'node:crypto';
import { importDshPackage } from './hostdeps.mjs';
import { isDeepStrictEqual } from 'node:util';
import { localRequestText, SOURCE_QQ } from '@zhaoyue-soul/shared/channel-hints';
import { readConversation } from './conversation-settings.js';
import { acpInputMessages, delegateAcpStepOnce } from './acp-dsh-adapter.js';
import { acpModelFor, channelEffort, ownerEntry, ownerTurn, recordBrain } from './owner-brain.js';
import { beginModelCall } from './model-history.js';
import { interactiveOwnerChannel } from './tool-catalog.js';
import { claimedRecallSession } from './automatic-recall.js';
import { timingFor } from './qq-timing.js';
import { replacingQqDraft } from './qq-reply-drafts.js';

const { assembleContextFor } = await importDshPackage('dsh-agent');
const { renderPrompt, renderContextSections } = await importDshPackage('dsh-system-prompt');
const { createAssistantMessage, AssistantStreamAccumulator, offloadedImageText, resolveImageAttachmentAccess } =
	await importDshPackage('dsh-llm');

const allowedSections = new Set(['fish-soul-persona', 'fish-soul-rules', 'quirk-pack: rules']);
const allowedContexts = new Set(['fish-soul', 'quirk-pack: hints']);
function fallbackReason(error) {
	if (error?.message === 'ACP_INPUT') return '本轮内容不适用 ACP，使用 API';
	switch (error?.stage) {
		case 'spawn':
		case 'initialize': return 'agy 启动失败，已回退 API';
		case 'session/new': return 'agy 会话创建失败，请检查登录。已回退 API';
		case 'agent': return '陪伴角色未通过校验，已回退 API';
		case 'model': return 'ACP 模型或思考强度不可用，已回退 API';
		case 'prompt': return 'ACP 未接受请求，请检查登录或额度。已回退 API';
		default: return 'ACP 暂不可用，已回退 API';
	}
}
const interrupted = () => new Error('Neon 本轮已中断，未重发。');

// The private CLI cannot write a schema cache to the account directory. agy
// supplies native eager declarations. No second copy of their schemas here.
export function acpToolGuide(tools, names) {
	const catalog = tools.filter(t => names?.includes(t.name));
	if (!catalog.length) return '\n本轮没有可用工具。';
	return '\n\n[陪伴工具] 由 fish-soul 提供，工具名带 mcp_fish-soul_ 前缀。例如 ' +
		catalog[0].name + ' 对应 mcp_fish-soul_' + catalog[0].name + '。用实际工具操作，不要把调用语句写在回复里。';
}

// Keep both optional integrations off the SIWC/API startup path. Test doubles
// exercise the real gateway and session store without launching a logged-in CLI.
export const ownerAcpRuntime = {
	async connect(onDisconnect) {
		const [{ createAgyClient }, { createOwnerAcpTools }] = await Promise.all([
			import('./agy-acp.js'), import('./owner-acp-tools.js')
		]);
		return { client: createAgyClient({ onDisconnect }), tools: createOwnerAcpTools() };
	}
};

// Only the owner's visible, short, human conversation is used to catch up a
// newly opened agent. No tool traffic, old reasoning, system prompts or media.
function introduction(gateway, owner, pendingDelivery) {
	// History is recorded against the real endpoints even on a hub.
	const qq = gateway.masterQq();
	const source = qq && gateway.qqConfig().enabled ? 'private:' + qq : '';
	const bili = gateway.biliConfig();
	const dm = bili.enabled && bili.masterUid ? 'bili:' + bili.masterUid : '';
	const row = gateway.db.prepare(`SELECT channel_id, self, substr(text, 1, 500) AS text FROM owner_stream
		WHERE channel_id IN (?, ?, 'owner:master', 'desktop-pet:master', 'room:master') AND kind = 'chat'
		AND ((self = 1 AND owner_id IS NULL) OR owner_id = 'user:master') AND at >= ? AND at <= ?
		ORDER BY seq DESC LIMIT 13`).all(source, dm,
		Date.now() - 24 * 3600_000, owner.session.atReal ?? Date.now());
	for (const line of row) line.text = line.text.slice(0, 500);
	if (owner.channel === 'qq-private') {
		const i = row.findIndex(x => !x.self && x.channel_id === owner.session.channelId &&
			x.text === owner.session.speakers[0].query.trim().slice(0, 500));
		if (i !== -1) row.splice(0, i + 1);
	}
	// In-flight paragraphs do not have a journal row yet. Keep this
	// snapshot and the SQL cutoff together, before opening the connection.
	if (source && pendingDelivery) {
		const confirmed = [...pendingDelivery.values()].map(part => part?.text).filter(Boolean).join('\n');
		if (confirmed) row.unshift({ self: true, text: confirmed.slice(0, 500) });
	}
	if (!row.length) return '';
	return '[最近对话，仅供衔接，下面是之前说过的话]\n' +
		row.slice(0, 12).reverse().map(x => (x.self ? '我' : '对方') + '：' + x.text).join('\n');
}

// ACP keeps its own transcript. When QQ supersedes an answer, a hint in
// the next prompt cannot take that answer out of the running conversation.
// Reopen with this turn's admitted QQ inputs and completed tool results only.
function replacementInput(session, reply, turn, message) {
	if (!replacingQqDraft(reply, turn, message.id)) return;
	const ids = new Set(reply.messageIds);
	const previous = [];
	const nodes = session.surface.nodes;
	for (let i = nodes.length - 1; i >= 0 && ids.size; --i) {
		const { type, data } = session.eventAt(nodes[i]);
		if (data.turn !== undefined && data.turn !== turn) break;
		if (type === 'user/message' && data.source?.kind === SOURCE_QQ &&
			data.source.channelId === reply.channelId && ids.delete(data.id)) previous.push(data);
		if (type === 'tool/result' && data.turn === turn) {
			const label = data.message.isError ? '工具返回错误，先核实结果' : '工具已执行，不要重复调用';
			previous.push({ content: [{ type:'text', text:'\n[' + label + ']\n' }, ...data.message.content] });
		}
	}
	return [...previous.reverse(), { content:[{ type:'text', text:'\n[对方补充]\n' }] }, message];
}

async function inputFor(ctx, messages, signal, compactHints) {
	const content = [];
	const attachments = ctx.get('attachments');
	let size = 0;
	for (const message of messages) {
		// ACP sends the verified inbox directly, before native history projection.
		const short = compactHints ? localRequestText(message) : undefined;
		if (short !== undefined) {
			content.push({ ...message.content[0], text: short });
			continue;
		}
		for (const block of message.content) {
			if (block.type === 'text') { content.push(block); continue; }
			if (block.type !== 'image' || !block.attachment) return;
			if (block.offloaded) {
				const access = attachments?.imageHostPath && resolveImageAttachmentAccess(attachments,
					path => ctx.get('fs')?.processPathFromHostPath(path), block.attachment);
				content.push({ type: 'text', text: offloadedImageText(block.attachment, access || undefined) });
				continue;
			}
			const image = await attachments?.readImage(block.attachment, signal);
			const mimeType = image?.ref?.mediaType;
			if (!image?.data || !['image/png','image/webp','image/jpeg'].includes(mimeType)) return;
			size += image.data.byteLength;
			if (size > 16 * 1024 * 1024) return;
			content.push({ type:'image', data:Buffer.from(image.data).toString('base64'), mimeType });
		}
	}
	return content;
}

function companionInput(agent, { assembly, selection }, signal) {
	const scoped = { ...assembly, sections:assembly.sections.filter(x => allowedSections.has(x.name)),
		contexts:assembly.contexts.filter(x => allowedContexts.has(x.name)) };
	if (!scoped.sections.some(x => x.name === 'fish-soul-persona' && x.text.trim())) return;
	const live = agent.loopCtx.systemPrompt.refreshContext(scoped, {
		...assembleContextFor(agent, signal), modelSelection: selection
	});
	const facts = renderContextSections(live).filter(x => allowedContexts.has(x.name));
	if (!facts.some(x => x.name === 'fish-soul')) return;
	return {
		persona:renderPrompt(scoped) + '\n\n只通过本轮提供的陪伴工具操作。未收到成功回执时不要声称已经完成。只回复对方，省略工作进度。',
		context:'[本轮状态，替换之前的状态和权限] ' + localTimeLabel('上海时间') + ' ' +
			new Date().toLocaleString('zh-CN', {timeZone:localTimeZone(), hour12:false}) +
			'，提醒按此时间计算。\n' + facts.map(x => x.text).join('\n\n')
	};
}

// Use the same persisted message/stream shapes as a normal DSH session. The
// ACP transcript is attributed to its actual source, never to the fallback.
function publish({ agent, turn, step }, model, text) {
	const stream = new AssistantStreamAccumulator();
	const block = { type:'text', text };
	for (const chunk of [{ type:'block-start', blockType:'text', index:0 },
		{ type:'text-delta', index:0, text }, { type:'block-end', index:0, block },
		{ type:'finish', reason:{ kind:'stop' } }]) stream.push({ time:Date.now(), chunk });
	const message = createAssistantMessage({ content:[block], source:{ provider:'antigravity-acp', model } });
	agent.session.append('assistant/message', { turn, step, message, stream:[...stream.snapshot()] }, { surfaceOp:'append' });
}

function delegateOnce(event, accepted, run) {
	return delegateAcpStepOnce(event, accepted, run, interrupted);
}

// ACP consumes the journal only on the first prompt of a connection. Check
// new events between turns, never while a prompt or tool lease is in flight.
function deliveryChanged(active) {
	const { session } = active.agent;
	while (active.checkedSeq < session.seq) {
		if (deliveryReceipt(session, session.eventAt(active.checkedSeq++))) return true;
	}
	return false;
}

export function installOwnerAcp(ctx, { gateway, channelTools }) {
	let runtime, active, disposed = false;
	const restorers = new Map();
	const reset = async () => {
		const previous = runtime;
		runtime = active = undefined;
		if (previous) await Promise.allSettled([previous.client.close(), previous.tools.close()]);
	};
	ctx.effect(() => () => {
		disposed = true;
		for (const restore of restorers.values()) restore();
		restorers.clear();
		return reset();
	}, 'fish-soul: owner ACP session');
	ctx.on('agent/disposed', ({ agent }) => {
		if (active?.agent === agent) void reset();
	});
	ctx.on('session/event', (session, event) => {
		if (event.type !== 'turn/end') return;
		restorers.get(session)?.();
		restorers.delete(session);
	});

	ctx.on('agent/pre-step', async (event, next) => {
		const { agent, messages, signal, turn, step } = event;
		const brain = ownerTurn(gateway, signal);
		const start = await next();
		if (disposed || signal.aborted || start.kind !== 'enter') return start;
		if (brain.route !== 'acp' || brain.fallback || (step > 1 && !brain.neon)) {
			if (active?.agent === agent) await reset();
			return start;
		}
		const owner = channelTools.verify(agent);
		if (!owner || !interactiveOwnerChannel(owner.channel) || owner.claim.turn !== turn) {
			if (active?.agent === agent) await reset();
			return start;
		}
		const accepted = acpInputMessages(start.messages);
		if (accepted.length !== 1 || !isDeepStrictEqual(accepted, messages) ||
			!claimedRecallSession(owner.session, accepted[0])) {
			if (active?.agent === agent) await reset();
			brain.fallback = '本轮输入不适用 ACP，使用 API';
			return start;
		}

		const pendingDelivery = gateway.delivery?.pendingDelivery?.(agent.session);
		const snapshot = pendingDelivery && introduction(gateway, owner, pendingDelivery);
		const run = async (decision, normal) => {
			const validate = () => {
				if (disposed || signal.aborted || gateway.stopped) return false;
				const current = channelTools.verify(agent);
				return current?.claim === owner.claim && current.session === owner.session &&
					current.binding === owner.binding && current.channel === owner.channel;
			};
			const check = () => { if (!validate()) throw interrupted(); };
			let admitted = false, output = false, lease, started = false, selection, finish;
			const admit = () => {
				check();
				if (admitted) return;
				admitted = true;
				for (const message of accepted) agent.session.append('user/message', message, { surfaceOp:'append' });
				decision.reconcileContextHistory?.();
			};
			try {
				check();
				const rewrite = owner.channel === 'qq-private' && step > 1 &&
					replacementInput(agent.session, gateway.replies.get(agent.id), turn, accepted[0]);
				const input = await inputFor(ctx, rewrite || accepted, signal, readConversation(gateway.getConfig?.()).compactHistoryHints);
				check();
				if (!input) throw new Error('ACP_INPUT');
				const prompt = companionInput(agent, decision, signal);
				if (!prompt) throw new Error('ACP_INPUT');
				const tools = decision.assembly.tools;
				const acpModel = brain.acpModel ?? acpModelFor(gateway.getConfig?.());
				const effort = channelEffort(gateway.getConfig?.(), owner.channel) ?? brain.effort;
				const key = createHash('sha256').update(JSON.stringify([
					agent.id, owner.binding, acpModel, effort, prompt.persona, tools
				])).digest('hex');
				if (rewrite || active?.key !== key || active.agent !== agent ||
					(active.turn !== turn && (pendingDelivery || active.temporary || deliveryChanged(active)))) {
					// The journal cutoff is this input. A receipt can arrive even
					// before pre-step, during reset, or while the first prompt runs.
					const checkedSeq = agent.ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq ?? agent.session.seq;
					await reset();
					check();
					const token = randomUUID();
					const connection = await ownerAcpRuntime.connect(lost => {
						if (active?.token === token && active.key === lost) void reset();
					});
					if (!validate() || runtime) {
						await Promise.allSettled([connection.client.close(), connection.tools.close()]);
						throw interrupted();
					}
					runtime = connection;
					active = { key, agent, token, checkedSeq };
				}
				// A handoff is for this turn only. A concurrent QQ delivery can
				// finish without a correction event, so refresh its journal too.
				active.turn = turn;
				if (pendingDelivery || gateway.replies.get(agent.id)?.qqContinuation) active.temporary = true;
				const connection = runtime;
				channelTools.request(event);
				const model = acpModel + '-' + effort;
				lease = await connection.tools.open({ key, agent, turn, step, signal, channel:owner.channel,
					validate, admit, tools, model, gateway, channelTools });
				check();
				const history = snapshot ?? introduction(gateway, owner);
				const trace = timingFor(signal);
				trace?.mark('stream');
				selection = { provider: 'antigravity-acp', model: acpModel, reasoningEffort: effort };
				started = true;
				let result;
				try {
					finish = beginModelCall(gateway.db, ownerEntry(owner.channel), { ...selection, route: 'acp' });
					result = await connection.client.chat({
						key, persona:prompt.persona + acpToolGuide(tools, lease.names), model:acpModel, effort, introduction:history,
						text:prompt.context + '\n\n[对方本轮发言]\n', content:input,
						signal, validate, mcpServers:lease.mcpServers, toolNames:lease.names,
						onText(chunk) {
							if (!chunk || output) return;
							output = true;
							admit();
							trace?.mark('firstChunk');
							trace?.mark('firstText');
						}
					});
				} finally {
					await lease.finish();
				}
				check();
				if (!result?.text?.trim()) throw interrupted();
				admit();
				check();
				publish(event, model, result.text);
				brain.neon = true;
				finish?.('success');
				recordBrain('acp', '已验证主人会话，ACP 返回回复', gateway, owner.channel, selection);
				return { kind:'completed' };
			} catch (error) {
				finish?.(signal.aborted || disposed ? 'cancelled' : 'failed');
				if (lease && !started) await lease.finish();
				await reset();
				check();
				if (admitted || output || lease?.used || brain.neon || (started && !error?.canFallback)) {
					// Preserve a verified input even if agy disconnected before
					// emitting anything. There is no native step to persist it.
					admit();
					if (started) recordBrain('acp', '本轮中断，为避免重复执行未重发', gateway, owner.channel, selection);
					throw interrupted();
				}
				brain.fallback = fallbackReason(error);
				return normal();
			}
		};
		const restore = delegateOnce(event, accepted, async (decision, normal) => {
			if (owner.channel !== 'qq-private') return run(decision, normal);
			return runQqStep(gateway.inbound, agent, owner, () => run(decision, normal));
		});
		if (restore) restorers.set(agent.session, restore);
		else {
			if (active?.agent === agent) await reset();
			brain.fallback = '会话版本不支持 ACP，使用 API';
		}
		return start;
	}, { prepend:true });
}

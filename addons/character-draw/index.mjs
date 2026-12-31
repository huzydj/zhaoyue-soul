/**
 * addons/character-draw/index.mjs —— Generic owner-only character illustration plugin for zhaoyue-soul.
 *
 *  - Exposes configurable tool name (default `character_draw`; supports `action: brief | draw | status | cancel | send_morning`);
 *  - Visible and callable only in verified owner private turns or authorized scheduled tasks;
 *  - Reads optional character reference sheet & engine presets from `$DSH_HOME/character-draw.json` (hot-reloaded);
 *  - Supports multi-image reference (`include_user_images=true`) with strict scope verification;
 *  - Reads optional ambient context via `gateway.extensions.readEnvironment(signal)` during `brief`.
 */
import { join } from 'node:path';
import { DrawQueue } from './jobs.mjs';
import { createDrawPanel } from './panel.mjs';
import { recordAlbumEvent } from './album-store.mjs';
import { MAX_QQ_BYTES, prepareDrawResults } from './results.mjs';
import {
	normalizeExtraRefs, buildBrief, generateImage, loadConfig, resolvePaths, resolveSafeGeneratedImage, sendMorning,
} from './draw-engine.mjs';
import { scenes, stickerLabels } from './scenes.mjs';
import { scopedTool } from '@zhaoyue-soul/shared/scoped-tool';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';

const { defineTool } = await importDshPackage('dsh-tools');

export const name = 'character-draw';
export const inject = ['fishSoulGateway', 'tools'];

const RECENT_MAX = 24;
const USER_IMAGE_TTL_MS = 15 * 60_000;
const MAX_USER_ATTACHMENTS = 4;
// Keep history in the brief, outside the shared tool prefix and the image request.
const outfitGuide = '主人指定、服装参考及要求沿用的造型优先。自由设计时先带 scene 单独调用 brief 读写法与偏好，同批只查一次。prompt 简写画面，engine 留 auto 跟面板。' +
	'根据场景、已知天气和心情设计，把最终搭配写进 outfit，用 tags.outfit_style 简记。' +
	'避开近期与同批雷同搭配，连续剧情保持一致。画史仅供构思，不抄进绘图请求。';

export function apply(ctx, config = {}) {
	const toolName = String(config.toolName || 'character_draw').trim() || 'character_draw';
	const paths = resolvePaths(config.paths || {});
	const deps = config.deps || {};
	const configOverrides = config.drawConfig || {};
	const recentDraws = new Map();
	const recentUserImages = new Map();
	const deniedMsg = `${toolName} 只能在已验证的主人私聊或主人定时任务里使用。`;
	const sendMorningDenied = 'send_morning 仅限主人定时任务或主人 QQ 私聊使用，桌宠及非本人通道禁止调用。';

	const rememberDraw = (absPath, meta) => {
		recentDraws.set(absPath, meta);
		while (recentDraws.size > RECENT_MAX) {
			const oldest = recentDraws.keys().next().value;
			if (oldest === undefined) break;
			recentDraws.delete(oldest);
		}
	};

	const gateway = ctx.get('fishSoulGateway');
	const sessionIdOf = (arg) => arg?.agent?.session?.id ?? arg?.agent?.id ?? arg?.scope?.id ?? arg?.sessionId;
	const isMasterSession = (sessionId) => gateway.isMasterPrivateToolSession(sessionId);
	const isAuthorizedTurn = (exec, action) => gateway.isDrawTurnAuthorized(exec, action) === true;

	async function storeStickers(bytes, args, sessionId, authorized) {
		if (!gateway.stickers?.importSheet) return ['未连接表情库，已保留合集。'];
		try {
			const workspace = () => gateway.chatForSession?.(sessionId)?.workspace_path
				|| gateway.workspacePath?.() || paths.workspace;
			const workspacePath = workspace();
			const results = await gateway.stickers.importSheet({
				bytes, workspacePath, items: stickerLabels(args.prompt, args.text),
				authorized: () => authorized() && workspace() === workspacePath,
			});
			if (!results.length) return;
			const added = results.filter(r => r.ok).length;
			const dup = results.filter(r => r.dup).length;
			const failed = results.find(r => !r.ok && !r.dup);
			if (added && gateway.embedder) {
				try {
					const cfg = typeof gateway.embeddingCfg === 'function' ? gateway.embeddingCfg() : gateway.embeddingCfg;
					void gateway.stickers.embedStickers(workspacePath, gateway.embedder, { model: cfg?.model ?? '' }).catch(() => {});
				} catch { /* 本地标签始终可用 */ }
			}
			return [
				`表情库新增 ${added} 枚，已有 ${dup} 枚。` + (failed ? `另有 ${4 - added - dup} 枚未保存，${failed.reason}。无需重画。` : ''),
				...results.flatMap(r => r.file ? ['_stickers/' + r.file] : []),
				'日常 QQ 聊天按语境选用单枚，无需立即发送。',
			];
		} catch { return ['未能安全拆分或入库，已保留合集，无需重画。']; }
	}

	ctx.effect(() => ctx.on('agent/pre-step', async ({ agent, turn, messages, signal }, next) => {
		const decision = await next();
		const sid = String(agent?.id ?? '');
		if (!sid || decision?.kind !== 'enter' || signal?.aborted || !isMasterSession(sid)) return decision;
		for (const message of decision.messages ?? []) {
			if (!message.id || message.role !== 'user' || !Array.isArray(message.content)) continue;
			const original = messages?.find((m) => m.id === message.id && m.source?.kind === message.source?.kind);
			if (!original || !Array.isArray(original.content)) continue;
			const attachments = message.content.filter((b) => b?.type === 'image' && b.attachment &&
				original.content.some((old) => old?.type === 'image' && old.attachment === b.attachment))
				.map((b) => b.attachment).slice(0, MAX_USER_ATTACHMENTS);
			if (!attachments.length) continue;
			const scope = gateway.drawReferenceScope({ agent, signal }, message, turn);
			if (!scope) continue;
			const prev = recentUserImages.get(sid);
			const merged = prev?.turn === turn && prev.scope === scope
				? [...new Set([...prev.attachments, ...attachments])].slice(0, MAX_USER_ATTACHMENTS)
				: attachments;
			recentUserImages.set(sid, { scope, turn, at: deps.now ? deps.now() : Date.now(), attachments: merged });
			if (recentUserImages.size > RECENT_MAX) recentUserImages.delete(recentUserImages.keys().next().value);
		}
		return decision;
	}), 'character-draw: admitted user images');

	ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => {
		recentUserImages.delete(String(agent.id));
		if (agent.session) queue?.discardTurn(agent.session);
	}), 'character-draw: clear closed sessions');

	async function loadRecentUserRefs(exec) {
		const sid = String(sessionIdOf(exec) ?? '');
		const rec = recentUserImages.get(sid);
		const scope = gateway.drawReferenceScope(exec);
		const now = deps.now ? deps.now() : Date.now();
		if (!scope || !rec) return [];
		if (rec.scope !== scope || now < rec.at || now - rec.at > USER_IMAGE_TTL_MS) {
			recentUserImages.delete(sid);
			return [];
		}
		const readAttachment = deps.readAttachment
			|| (async (att) => {
				const svc = ctx.get('attachments');
				if (typeof svc?.readImage !== 'function') return null;
				return await svc.readImage(att);
			});
		const refs = [];
		for (const att of rec.attachments) {
			try {
				const stored = await readAttachment(att);
				const data = stored?.bytes ?? stored?.data;
				if (data) {
					const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
					const mime = stored?.ref?.mediaType || stored?.mediaType || 'image/png';
					refs.push({ buffer: buf, mime, filename: `owner-ref-${refs.length + 1}.png` });
				}
			} catch { /* skip unreadable attachment */ }
			if (recentUserImages.get(sid) !== rec || gateway.drawReferenceScope(exec) !== scope) return [];
		}
		return refs;
	}

	let queue;
	const now = deps.now ?? Date.now;
	const log = (level, text) => gateway.log?.(level, text);
	const onTiming = event => log('info', '[character-draw-timing] ' + JSON.stringify(event));

	async function draw(args, sessionId, extraRefs, signal, authorized, settings) {
		let stickerNotes = [];
		const res = await generateImage({
			onStickerSheet: args.save_to_album === false || args.save_stickers === false ? undefined : async (bytes, active) => {
				stickerNotes = await storeStickers(bytes, args, sessionId, () => authorized() && active());
				if (!stickerNotes) throw new Error('本轮已失效或工作区变更，未入库。');
			},
			signal, authorized, onTiming, settings, deferPublication: !!settings, fromTool: true,
			prompt: args.prompt, scene: args.scene, text: args.text, outfit: args.outfit, tags: args.tags,
			aspect: args.aspect, engine: args.engine, mode: args.mode || 'chat',
			extraRefs, paths, configOverrides, nowMs: now(), fetchImpl: deps.fetch || globalThis.fetch,
		});
		if (!authorized()) throw new Error(deniedMsg);
		if (!settings) rememberDraw(res.absPath, {
			aspect: res.aspect, engine: res.engine, model: res.model, quality: res.quality,
			prompt: String(args.prompt ?? '').trim(), tags: res.tags,
		});
		return { res, stickerNotes };
	}

	// A panel edit while this turn is still collecting must not reroute an
	// accepted prompt or its reference images. Credentials are read at dispatch.
	// None of the following data is stored in the persistent queue.
	function background(args, sessionId, refs) {
		const snapshot = structuredClone(args);
		const extra = normalizeExtraRefs(refs, paths);
		const settings = loadConfig(paths, configOverrides);
		return async (signal, authorized, fix) => {
			// A change of mind may disable a pending redraw, never enable one.
			if (fix && (!settings.autoRedraw || !loadConfig(paths, configOverrides).autoRedraw)) return;
			const request = fix ? { ...snapshot, prompt: snapshot.prompt + '\n修正画面：' + fix } : snapshot;
			const { res } = await draw(request, sessionId, extra, signal, authorized, settings);
			if (res.bytes.length > MAX_QQ_BYTES) throw new Error('图片超过 QQ 发送上限。');
			return {
				...res, canRedo: !fix && settings.autoRedraw, sendOnly: snapshot.save_to_album === false,
				brief: JSON.stringify({ scene: res.scene, prompt: snapshot.prompt, outfit: snapshot.outfit, text: snapshot.text }).slice(0, 1800),
			};
		};
	}

	const definition = defineTool({
		name: toolName,
		description: '限本轮获授权的主人或已核实的早安任务。生成角色插画（配置了 refImage 时自动锁定人设参考图，未配置时直接文生图）。' +
			'action="brief" 查看近7次画史、时间与可选室内环境。' + outfitGuide +
			'action="draw" 用 prompt 描述画面，其他题材选 scene，构图和光影按需写（mode="chat" 日常默认，mode="morning" 早安，mode="wallpaper" 4K 壁纸；带入用户刚发的参考图时设 include_user_images=true），主人 QQ 日常图会返回后台批次号，主人明确只发不存时每张都填 save_to_album=false。受理后先回话，不等待或轮询；status 查进度、cancel 取消批次。同步返回图片路径时先用 read_image 看图验收；' +
			'日常聊天验收后可用 ![说明](相对路径) 发图。action="send_morning" 可将已验收图片推送到已配置的主人 QQ 并记录画史。',
		parameters: {
			action: { type: 'string', enum: ['brief', 'draw', 'status', 'cancel', 'send_morning'], required: true, description: 'brief=查画史避重，draw=生图，status/cancel=查进度或取消本私聊后台批次，send_morning=发送早安图并落史' },
			job_id: { type: 'string', description: 'status 或 cancel 使用的批次号。有多个进行中的批次时，取消前请明确批次' },
			mode: { type: 'string', enum: ['chat', 'morning', 'wallpaper'], default: 'chat', description: 'brief 和 draw 共用：chat=日常极速档（默认），morning=早安档，wallpaper=4K 壁纸档' },
			scene: { type: 'string', enum: Object.keys(scenes), description: '可选场景，自动决定布局和默认画幅。' +
				Object.entries(scenes).map(([id, spec]) => id + '=' + spec.label).join('，') },
			outfit: { type: 'string', description: '本次最终服设。遵循主人指定或服装参考，自由设计时写清轮廓、配色与材质' },
			text: { type: 'string', description: '画面内要写的简体中文原文，四格台词或贴纸字按阅读顺序分行，省略则无文字' },
			aspect: { type: 'string', enum: ['portrait', 'landscape', 'square', 'page'], description: '可覆盖场景画幅，page 为手账竖页' },
			engine: { type: 'string', enum: ['auto', 'sunburst', 'sunburst25', 'flare', 'seedream'], default: 'auto', description: '留 auto 跟随面板，只有主人明确要求且面板允许时才指定' },
			prompt: { type: 'string', description: '画什么，一句创意即可。四格或贴纸可按顺序写四行，画中文字另填 text。按需选视角和光源，布局自动补齐' },
			save_to_album: { type: 'boolean', description: '仅主人 QQ 后台绘图。主人要求不存时设 false，返工也不入相册、画史和表情库。省略则按验收结果决定。此选项不删除会话或 QQ 消息。' },
			save_stickers: { type: 'boolean', description: '贴纸默认自动切成四枚入表情库，按四行动作或配字打标签。只要合集时设 false' },
			include_user_images: { type: 'boolean', default: false, description: 'action=draw 可选：设为 true 时自动附带主人刚发来的参考图' },
			ref_images: { type: 'array', items: { type: 'string' }, description: 'action=draw 可选：额外传入工作区或附件目录里的图片路径作为辅助参考图' },
			image: { type: 'string', description: 'action=send_morning 必填：刚生成图片的绝对路径或 _generated/ 相对路径' },
			caption: { type: 'string', description: 'action=send_morning 必填：看图验收后写的配文' },
			tags: {
				type: 'object',
				additionalProperties: false,
				description: '可选避重标签，记录题材、动作、景别、视线、光影、情绪与服装风格',
				properties: {
					category: { type: 'string', description: '题材分类' },
					pose: { type: 'string', description: '主动作短词（2-6字）' },
					camera: { type: 'string', description: '景别与视角短词' },
					gaze: { type: 'string', description: '视线方向短词' },
					lighting: { type: 'string', description: '光影色调短词' },
					mood: { type: 'string', description: '情绪短词' },
					outfit_style: { type: 'string', description: '本套服装最有辨识度的轮廓与配色短语' },
				},
			},
		},
		output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
		async execute(args, exec) {
			const action = String(args?.action ?? '');
			if (!isAuthorizedTurn(exec, action)) {
				return action === 'send_morning' ? sendMorningDenied : deniedMsg;
			}

			try {
				const sendOnly = args.save_to_album === false;
				const unsupported = '只发不存仅支持主人 QQ 后台绘图。当前方式需要存图，未提交。请勿去掉限制重试。';
				const backgroundMode = action === 'draw' && args.mode !== 'morning' && args.scene !== 'morning';
				if (sendOnly && (!backgroundMode || !gateway.captureDrawTurn?.(exec))) return unsupported;
				if (action === 'brief') {
					return await buildBrief({
						paths, settings: loadConfig(paths, configOverrides), scene: args.scene, mode: args.mode,
						nowMs: deps.now ? deps.now() : Date.now(),
						readClimate: () => deps.readClimate
							? deps.readClimate(exec.signal)
							: gateway.extensions.readEnvironment(exec.signal),
					});
				}

				if (action === 'status' || action === 'cancel') {
					const origin = gateway.captureDrawTurn?.(exec);
					if (!origin || !queue) return '请在原主人 QQ 私聊中管理后台绘图。';
					return queue.query(origin.binding, String(args.job_id ?? '').trim(), action === 'cancel');
				}

				if (action === 'draw') {
					const extraRefs = [];
					const scope = args.include_user_images === true ? gateway.drawReferenceScope(exec) : undefined;
					if (args.include_user_images === true) {
						const userRefs = await loadRecentUserRefs(exec);
						if (!userRefs.length) return '当前来源没有可用的本人参考图，请在同一私聊重新发图。';
						extraRefs.push(...userRefs);
					}
					if (Array.isArray(args.ref_images)) {
						for (const p of args.ref_images) {
							if (typeof p === 'string' && p.trim()) extraRefs.push(p.trim());
						}
					}
					if (!isAuthorizedTurn(exec, action)) return deniedMsg;
					const authorized = () => !exec.signal?.aborted && isAuthorizedTurn(exec, action) &&
						(args.include_user_images !== true || Boolean(scope && gateway.drawReferenceScope(exec) === scope));
					if (!authorized()) return deniedMsg;
					const sessionId = String(sessionIdOf(exec));
					const origin = backgroundMode ? gateway.captureDrawTurn?.(exec) : undefined;
					if (origin === false) return deniedMsg;
					if (sendOnly && !origin) return unsupported;
					if (origin) {
						if (!String(args.prompt ?? '').trim()) return 'prompt 不能为空，请描述想要生成的画面。';
						if (!queue) return '绘图队列暂时不可用，未提交。';
						return queue.submit(origin, background(args, sessionId, extraRefs));
					}
					const { res, stickerNotes } = await draw(args, sessionId, extraRefs, exec.signal, authorized);
					const refNote = res.extraRefCount > 0 ? `，已附带 ${res.extraRefCount} 张额外参考图` : '';
					return [
						...stickerNotes,
						...(res.historySaved === false ? ['已出图，画史写入失败，无需重复生成。'] : []),
						`已生成图片（${res.mode} · ${res.engine} ${res.quality}${res.complexity ? `/${res.complexity}` : ''} ${res.size}，耗时 ${res.seconds}s${refNote}）。`,
						`绝对路径（供 read_image 看图验收）：${res.absPath}`,
						`工作区相对路径（日常聊天可直接写 ![说明](${res.relPath}) 发送）：${res.relPath}`,
						'请先用 read_image 查看成图，确认画面无误后再发送或配文。',
					].join('\n');
				}

				if (action === 'send_morning') {
					const owner = String(gateway.masterQq() ?? '').trim();
					const sessionId = String(sessionIdOf(exec) ?? '').trim();
					if (!/^[1-9]\d{4,14}$/.test(owner) || !sessionId) return sendMorningDenied;
					const absPath = resolveSafeGeneratedImage(args.image, paths);
					const cached = recentDraws.get(absPath) || {};
					const runQqSend = deps.runQqSend ?? (paths.qqSendPath ? undefined :
						async (_script, caption, _file, { bytes }) => {
							const id = await gateway.sendMorningImage(exec, { owner, sessionId, caption, bytes });
							return `已发送 message_id=${id}`;
						});
					const res = await sendMorning({
						owner, sessionId, signal: exec.signal,
						image: absPath,
						caption: args.caption,
						tags: args.tags, generatedTags: cached.tags,
						aspect: args.aspect || cached.aspect || 'portrait',
						engine: cached.engine || '',
						model: cached.model || '',
						quality: cached.quality || '',
						prompt: args.prompt || cached.prompt || '',
						paths,
						nowMs: deps.now ? deps.now() : Date.now(),
						runQqSend,
					});
					const history = res.historySaved ? '并记入历史' : '，历史写入失败，须单独补记';
					const receipt = res.receiptSaved ? '' : '本地回执仍待核对。';
					return `早安插画已发送${history}（${res.sendOut}，文件 ${res.relPath}）。${receipt}`;
				}

				return `未知 action：${action}（支持 brief | draw | status | cancel | send_morning）`;
			} catch (err) {
				return `绘图工具执行失败：${err instanceof Error ? err.message : String(err)}`;
			}
		},
	});
	ctx.effect(() => ctx.tools.include(scopedTool(definition, isMasterSession)), `character-draw: ${toolName}`);
	ctx.effect(() => gateway.registerOwnerTool({
		name: toolName, definition,
		role: 'draw',
		slow: true,
		morningScheduleId: () => {
			try { return loadConfig(paths, configOverrides).morning?.scheduleId; }
			catch { return undefined; }
		},
		drawPanel: createDrawPanel(paths, configOverrides, { getQueue: () => queue }),
		onDrawDelivered: (images, caption) => {
			for (const { relPath, sha256 } of images) recordAlbumEvent(paths, { relPath, sha256, caption });
		},
		capabilities: ['interactive', 'morning'],
		compactPrompt: `${toolName}: brief/draw/status/cancel/send_morning（角色插画生图。${outfitGuide}用 prompt 写创意，scene 选手账 sketchbook、四格 comic、贴纸 sticker，四格动作和 text 台词可分别写四行，早安和壁纸用 mode=morning/wallpaper；用户刚发参考图时传 include_user_images=true；QQ 后台受理后先回话，指定 job_id 可查进度或取消，不轮询；收到路径才 read_image 验收）`,
	}), 'character-draw: owner tool registry');

	ctx.effect(() => {
		if (!gateway.deliverDrawReply || !gateway.inbound) return;
		try {
			queue = new DrawQueue({
				file: join(paths.dshHome, 'fish-soul', 'draw-jobs.json'), now, log,
				allowed: binding => {
					try {
						return !gateway.stopped && gateway.extensions.ownerTool(toolName)?.definition === definition &&
							binding.kind === 'chat-reply' && binding.owner && binding.account &&
							binding.source === 'private:' + gateway.masterQq() && binding.source === binding.target &&
							gateway.canDeliverBoundReply(binding, binding.source);
					} catch { return false; }
				},
				deliver: (batch, signal, commit, candidates) => gateway.deliverDrawReply(batch, signal, commit,
					() => prepareDrawResults(batch, paths, signal, candidates)),
			});
		} catch {
			log('error', '[character-draw] 无法打开后台绘图记录，已停用后台提交，请检查实例存储。');
			return;
		}
		const off = gateway.inbound.onRevoke((channel, id) => queue.revoke(channel, id));
		const release = ctx.on('session/event', (session, event) => {
			if (event.type === 'turn/end') queue.finishTurn(session, event.data);
		});
		return () => { queue.close(); off(); release?.(); };
	}, 'character-draw: owner QQ background jobs');

	console.info(`[character-draw] ${toolName} registered`);
}

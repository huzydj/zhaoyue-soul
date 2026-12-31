/**
 * dsh-fish-soul — 设置面板「习惯」页（client.behavior.js，按需加载的包内分块）
 *
 * 心情影响行为 / 每轮判断心情 / 去 AI 味、QQ 小习惯（合并转发、戳回去、表情回应、正在输入、群里冷热）、
 * 每个群的群设定、聊天用哪个模型（私聊 / 群聊默认 + 单个聊天）、每日日记。
 */
window.__ModuleLoader__.load({
	id: "@zhaoyue-soul/core",
	chunk: "client.behavior.js",
	factory: (require) => {
		const react = require("react");
		const SEP = "\u0001";
		const EFFORT_LABELS = { "": "默认思考", off: "关闭", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大" };
		const EFFORTS = Object.entries(EFFORT_LABELS);
		const BRAIN_NAMES = { siwc: "ChatGPT 订阅", acp: "Neon（ACP）", api: "常规 API" };
		const BRAIN_OPTIONS = Object.entries(BRAIN_NAMES).map(([value, label]) => ({ value, label }));
		const NEON_EFFORTS = ["low", "medium", "high", "xhigh"].map(value => ({ value, label: EFFORT_LABELS[value] }));
		const HEAT = { hot: ["热闹", "warning"], cooling: ["冷却中", "info"], diving: ["潜水", "outline"], off: ["没开", "outline"] };

		function useLoad(api, path) {
			const [data, setData] = react.useState(null);
			const load = react.useCallback(async () => { const r = await api("GET", path); if (r?.ok !== false) setData(r); else setData((d) => d ?? { error: r?.error }); }, [api, path]);
			react.useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
			return [data, load];
		}

		/** 失焦才保存的数字框 */
		function NumField({ value, min, max, step, label, onSave, ui }) {
			const [v, setV] = react.useState(String(value));
			react.useEffect(() => { setV(String(value)); }, [value]);
			return ui.Num({ value: v, min, max, step, "aria-label": label, onChange: (e) => setV(e.target.value), onBlur: () => { if (v !== String(value) && v !== "") onSave(Number(v)); } });
		}

		/** 失焦才保存的多行列表（一行一个） */
		function ExtraField({ value, onSave, ui }) {
			const joined = (value ?? []).join("\n");
			const [v, setV] = react.useState(joined);
			react.useEffect(() => { setV(joined); }, [joined]);
			return ui.Area({ value: v, rows: 3, maxLength: 3000, "aria-label": "额外要删的说法", placeholder: "比如：\n说实话吧，\n/宝子们?/",
				onChange: (e) => setV(e.target.value), onBlur: () => { if (v.trim() !== joined.trim()) onSave(v.split("\n").map((l) => l.trim()).filter(Boolean)); } });
		}

		/** 心情和说话 / QQ 小习惯（支持按 part="general" | "qq" | "all" 分区展示） */
		function Habits({ cfg, save, ui, part = "all" }) {
			const { h, Group, Row, Switch, Muted } = ui;
			const [ack, setAck] = react.useState(cfg.slowToolAckText);
			react.useEffect(() => { setAck(cfg.slowToolAckText); }, [cfg.slowToolAckText]);
			const ia = cfg.interactions; const ht = cfg.heat;
			const pct = (x) => Math.round(x * 100);
			const showGeneral = part !== "qq";
			const showQq = part !== "general";
			return h(react.Fragment, null,
				showGeneral ? Group({ title: "心情和说话" },
					Row({ title: "心情影响行为", hint: "影响回复速度、插话、语音和混发时的贴图选择。QQ 只发本地贴图时，无论一张还是多张，都不会按心情删图。" },
						h(Switch, { label: "心情影响行为", checked: cfg.moodAffects, onChange: (v) => save({ moodAffects: v }) })),
					Row({ title: "每轮判断心情", hint: cfg.turnMood.enabled ? "每条消息多调用一次判断心情的模型。" : "关闭时仍会在聊完整理时更新情绪。" },
						h(Switch, { label: "每轮判断心情", checked: cfg.turnMood.enabled, onChange: (v) => save({ turnMood: { enabled: v } }) })),
					cfg.turnMood.enabled ? Row({ title: "把握够多少才改", desc: "模型给的把握低于这个就不改情绪" },
						h(NumField, { ui, value: pct(cfg.turnMood.minConfidence), min: 0, max: 100, step: 5, label: "把握门槛", onSave: (n) => save({ turnMood: { minConfidence: n / 100 } }) }), Muted("%")) : null,
					Row({ title: "去 AI 味", desc: "发出去之前去掉\"作为 AI / 希望对你有帮助 / 好问题 / 让我们来看看\"、括号里的动作描写（\"（揉了揉眼睛）\"）和 markdown，太长的截到句末；也会提醒她别这么说" },
						h(Switch, { label: "去 AI 味", checked: cfg.outFilter.enabled, onChange: (v) => save({ outFilter: { enabled: v } }) })),
					cfg.outFilter.enabled ? Row({ title: "一次最多说多少字" },
						h(NumField, { ui, value: cfg.outFilter.maxChars, min: 60, max: 2000, step: 10, label: "最多字数", onSave: (n) => save({ outFilter: { maxChars: n } }) }), Muted("字")) : null,
					cfg.outFilter.enabled ? Row({ title: "自动拆成几条", desc: "一段里好几句时按句号拆开发（一段最多 3 条、每次拆法不一样），句尾的句号去掉；问号、感叹号、省略号留着" },
						h(Switch, { label: "自动拆成几条", checked: cfg.outFilter.split, onChange: (v) => save({ outFilter: { split: v } }) })) : null,
					cfg.outFilter.enabled ? Row({ title: "额外要删的说法", desc: "一行一个，发出去之前删掉；写成 /正则/ 也行。删了什么在「生活记录」里能看到", stack: true },
						h(ExtraField, { ui, value: cfg.outFilter.extra, onSave: (list) => save({ outFilter: { extra: list } }) })) : null) : null,
				showQq ? Group({ title: "QQ 小习惯" },
					Row({ title: "看合并转发", desc: "按层级展开聊天记录，同一条消息中的多段转发共用额度" },
						h(Switch, { label: "看合并转发", checked: cfg.forward.enabled, onChange: (v) => save({ forward: { enabled: v } }) })),
					cfg.forward.enabled ? Row({ title: "合并转发最多展开几层", desc: "最外层算一层" },
						h(NumField, { ui, value: cfg.forward.maxDepth, min: 1, max: 6, step: 1, label: "合并转发层数", onSave: maxDepth => save({ forward: { maxDepth } }) }), Muted("层")) : null,
					cfg.forward.enabled ? Row({ title: "合并转发最多读几条", desc: "所有层级合计，超出时注明未读条数" },
						h(NumField, { ui, value: cfg.forward.maxNodes, min: 1, max: 2000, step: 1, label: "合并转发条数", onSave: maxNodes => save({ forward: { maxNodes } }) }), Muted("条")) : null,
					Row({ title: "被戳了戳回去", desc: "SnowLuma 不支持时不会戳回" },
						ia.pokeBack ? h(NumField, { ui, value: pct(ia.pokeBackChance), min: 0, max: 100, step: 10, label: "戳回去的概率", onSave: (n) => save({ interactions: { pokeBackChance: n / 100 } }) }) : null,
						ia.pokeBack ? Muted("%") : null,
						h(Switch, { label: "被戳了戳回去", checked: ia.pokeBack, onChange: (v) => save({ interactions: { pokeBack: v } }) })),
					Row({ title: "群里点表情回应", desc: ia.react ? `叫她的那条，有 ${pct(ia.reactChance)}% 的时候点个表情（生气时不点）` : "默认关" },
						ia.react ? h(NumField, { ui, value: pct(ia.reactChance), min: 0, max: 100, step: 10, label: "表情回应的概率", onSave: (n) => save({ interactions: { reactChance: n / 100 } }) }) : null,
						ia.react ? Muted("%") : null,
						h(Switch, { label: "群里点表情回应", checked: ia.react, onChange: (v) => save({ interactions: { react: v } }) })),
					Row({ title: "私聊显示正在输入" },
						h(Switch, { label: "私聊显示正在输入", checked: ia.typing, onChange: (v) => save({ interactions: { typing: v } }) })),
					Row({ title: "工具进度", desc: "只在主人 QQ 私聊中发送模型给出的进度，每轮最多两条" },
						h(Switch, { label: "工具进度", checked: cfg.toolProgress, onChange: v => save({ toolProgress: v }) })),
					Row({ title: "慢工具等待提示", desc: "主人 QQ 私聊里，工具仍在运行且本轮还没发过进度时，先回一句。可单独开关。" },
						h(Switch, { label: "慢工具等待提示", checked: cfg.slowToolAck, onChange: v => save({ slowToolAck: v }) })),
					cfg.slowToolAck ? Row({ title: "等待多久再提示" },
						h(NumField, { ui, value: cfg.slowToolAckMs, min: 0, step: 100, label: "等待毫秒数", onSave: n => save({ slowToolAckMs: n }) }), Muted("毫秒")) : null,
					cfg.slowToolAck ? Row({ title: "等待提示语", desc: "留空恢复默认" },
						ui.Input({ "aria-label": "等待提示语", value: ack, maxLength: 120, onChange: e => setAck(e.target.value),
							onBlur: () => {
								const value = ack.trim().replace(/\s+/g, " ");
								setAck(value || cfg.slowToolAckText);
								if (value !== cfg.slowToolAckText) save({ slowToolAckText: value });
							} })) : null,
					Row({ title: "群里冷热", desc: ht.enabled ? `${Math.round(ht.windowSec / 60)} 分钟内有 ${ht.hotCount} 条、${ht.hotSpeakers} 个人在说就算热闹，插话概率 ×${ht.boost}；她说完话 ${ht.coolMinutes} 分钟内慢慢恢复` : "插话只看概率和冷却" },
						ht.enabled ? h(NumField, { ui, value: ht.hotCount, min: 3, max: 50, step: 1, label: "热闹的条数", onSave: (n) => save({ heat: { hotCount: n } }) }) : null,
						ht.enabled ? Muted("条") : null,
						h(Switch, { label: "群里冷热", checked: ht.enabled, onChange: (v) => save({ heat: { enabled: v } }) }))) : null);
		}

		/** 每个群：群设定（失焦保存）+ 现在冷不冷 */
		function GroupNote({ g, api, notify, onSaved, ui }) {
			const { h, Area, Tag, Muted } = ui;
			const [text, setText] = react.useState(g.note);
			react.useEffect(() => { setText(g.note); }, [g.note]);
			async function save() {
				if (text.trim() === g.note) return;
				const r = await api("POST", "/groups/note", { groupId: g.groupId, note: text });
				if (r?.ok) { notify(r.note ? "群设定已保存" : "群设定已清空"); onSaved(); } else notify(r?.error ?? "保存失败");
			}
			const [label, tone] = HEAT[g.heat?.state] ?? HEAT.off;
			return h("div", { className: "fs-row stack", key: g.groupId },
				h("div", { className: "fs-row-title" }, h("div", { className: "fs-group-note-title" }, h("span", null, g.title),
					h("span", { className: "fs-unit" }, Tag(label, tone), g.heat && g.heat.count > 0 ? Muted(` 最近 ${g.heat.count} 条 · ${g.heat.speakers} 人`) : null))),
				h("div", { className: "fs-ctl" }, Area({ value: text, rows: 2, maxLength: 500, "aria-label": `${g.title} 的群设定`,
					placeholder: "你在这个群是什么身份、气氛和忌讳（只在这个群里给她看），比如：考研群，你是已经上岸的学姐，别聊游戏",
					onChange: (e) => setText(e.target.value), onBlur: save })));
		}

		function signInLink({ authorizationUrl, port }) {
			if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
			try {
				const url = new URL(authorizationUrl);
				const redirects = url.searchParams.getAll("redirect_uri");
				if (url.origin !== "https://auth.openai.com" || url.pathname !== "/api/accounts/authorize" ||
					url.username || url.password || url.hash || redirects.length !== 1 ||
					url.searchParams.has("id_token_hint") || url.searchParams.has("login_hint") ||
					redirects[0] !== `http://127.0.0.1:${port}/auth/callback`) return null;
				return { href: url.href, port };
			} catch { return null; }
		}

		function Subscription({ status, ownerRoute, preferred, api, notify, ui, onSettingsChange }) {
			const { h, Group, Row, Button, Select, useConfirm } = ui;
			const [confirm, dialog] = useConfirm();
			const [current, setCurrent] = react.useState(status);
			const [draft, setDraft] = react.useState(null);
			const [busy, setBusy] = react.useState("");
			const [login, setLogin] = react.useState(null);
			const [manualReady, setManualReady] = react.useState(false);
			const [loginIssue, setLoginIssue] = react.useState("");
			function reportLoginIssue(message) {
				setLogin(null);
				setLoginIssue(message);
				notify(message);
			}
			react.useEffect(() => {
				setCurrent(status);
				if (!status.pending) setLogin(null);
				if (status.connected) setLoginIssue("");
			}, [status]);
			// Keep the sign-in URL in this view only. A second window can cancel but cannot recover it.
			react.useEffect(() => {
				if (!login) return;
				let active = true, reading = false;
				function stop(message) {
					active = false;
					reportLoginIssue(message);
				}
				const timer = setInterval(async () => {
					if (reading || !active) return;
					reading = true;
					const r = await api("GET", "/siwc/status");
					reading = false;
					if (!active) return;
					if (!r?.ok || !r.siwc) return stop("读取登录状态失败，请重新检查。");
					setCurrent(r.siwc);
					if (!r.siwc.pending || r.siwc.error) setLogin(null);
				}, 2000);
				const expiry = setTimeout(() => stop("登录链接已过期，请重新检查或重新登录。"), 300000);
				return () => { active = false; clearInterval(timer); clearTimeout(expiry); };
			}, [login, api, notify]);

			const { available, pending, connected, enabled, modelReady, confirmationId, cooldownUntil, error } = current;
			const catalog = current.catalog ?? [];
			const hasCatalog = modelReady && catalog.length > 0;
			const hasApi = !!ownerRoute?.model;
			const inherited = ownerRoute?.provider === "openai" ? ownerRoute : null;
			const supports = choice => hasCatalog && catalog.some(m => m.id === choice?.model &&
				(m.reasoningEfforts.length ? m.reasoningEfforts.includes(choice.reasoningEffort) : choice.reasoningEffort === undefined));
			const saved = current.preference ?? null;
			const eligible = hasApi && supports(saved ?? inherited);
			const canEnable = available && connected && !pending && hasCatalog && hasApi && current.weeklyPercent === 20 && !!confirmationId;
			const canEdit = enabled && canEnable && !busy;
			// Retain local edits through the periodic status poll, never across grants or another save.
			const selection = draft && draft.confirmationId === confirmationId ? draft.selection : saved;
			const changed = selection?.model !== saved?.model || selection?.reasoningEffort !== saved?.reasoningEffort;
			const canSave = canEdit && changed && (!selection || supports(selection));
			const follow = inherited ? "跟随主人 OpenAI 主聊或备用" : "未选择专用模型，使用会话 API";
			const describe = choice => choice ? choice.model + (choice.reasoningEffort
				? " · 思考 " + (EFFORT_LABELS[choice.reasoningEffort] || choice.reasoningEffort) : "") : follow;
			const fallback = "将使用原备用 API，可能产生费用。";
			async function act(action, target) {
				if (busy) return;
				setBusy(target || action);
				try {
					if (action === "enable" && (!canEnable || !await confirm({
						title: preferred ? "启用 ChatGPT 订阅优先" : "启用 ChatGPT 订阅",
						description: "我已在 ChatGPT 将当前伙伴应用的每周额度设为 20%，并关闭额外积分。" +
							(saved ? "订阅将使用 " + describe(saved) : inherited ? "订阅将跟随 " + describe(inherited) : follow) + "。" +
							"主脑选择 ChatGPT 时，主人会话摘要也会使用订阅额度。" +
							(preferred ? "" : "启用后仍保留当前主脑选择。") +
							(eligible ? "订阅不可用时，备用 API 可能产生费用。" : "当前模型或档位未匹配，选择可用组合前" + fallback),
						confirmLabel: "已设置，确认启用"
					}))) return;
					if (action === "select" && (!canSave || !await confirm({
						title: "确认订阅模型",
						description: describe(selection) + "。保留主聊的 API 设置。" +
							(supports(selection ?? inherited) ? "订阅不可用时，备用 API 可能产生费用。" : "当前主聊与订阅目录不匹配，" + fallback),
						confirmLabel: "确认保存"
					}))) return;
					if (action === "logout" && !await confirm({
						title: "断开 ChatGPT 连接", description: "本机会保留订阅模型和思考强度。下次使用需重新登录并确认启用。只想暂时改用 API，可选择暂停。", confirmLabel: "断开", danger: true
					})) return;
					if (action === "cancel" || action === "login") {
						setLogin(null);
						setLoginIssue("");
						setManualReady(false);
					}
					const main = action === "login" && target === "main";
					const body = action === "enable" ? { confirmedPercent: 20, confirmationId }
						: action === "select" ? { confirmationId, selection } : main ? { target } : {};
					const r = action === "status" ? await api("GET", "/siwc/status") : await api("POST", "/siwc/" + action, body);
					if (r?.siwc) setCurrent(r.siwc);
					if (main && (r?.ok !== true || r.forwarded !== true || r.siwc?.pending !== true || r.siwc.error))
						return reportLoginIssue((r?.error || "未确认主力机转发已开启。") + " 请重试，或选择「其他电脑」手动转发。");
					if (!r?.ok || !r.siwc) return notify(r?.error || "操作失败，请重试。");
					if (action === "select") { setDraft(null); notify(preferred ? "订阅选择已保存，下一轮生效。" : "已保存，切换到 ChatGPT 订阅后使用。"); }
					if (action === "status") setLoginIssue("");
					if (["select", "enable", "pause", "logout", "refresh"].includes(action)) await onSettingsChange?.();
					if (action === "login" && r.siwc.pending && !r.siwc.error) {
						const next = signInLink(r);
						if (!next) return reportLoginIssue("登录链接校验失败，请取消后重试。");
						setLogin({ ...next, main });
					}
				} finally { setBusy(""); }
			}
			const button = (action, label, variant, disabled) => Button({
				variant, disabled: !!busy || !available || !!disabled, onClick: () => act(action)
			}, label);
			const link = (href, label, primary) => h("a", { href, target: "_blank", rel: "noopener noreferrer", className: primary ? "fs-btn primary" : "fs-btn" }, label);
			function subscriptionModel() {
				const model = catalog.find(m => m.id === selection?.model);
				const efforts = model?.reasoningEfforts ?? [];
				const effort = efforts.includes(selection?.reasoningEffort) ? selection.reasoningEffort : "";
				return Row({ title: "订阅专用模型", stack: true,
					meta: "已保存为“" + describe(saved) + "”。下方选择只影响订阅，主聊的 API 设置保持不变。" },
					h("div", { className: "fs-model-pair" },
						Select({ value: selection?.model ?? "", disabled: !canEdit, "aria-label": "订阅专用模型", onChange: e => {
							const id = e.target.value;
							const next = catalog.find(m => m.id === id);
							if (!canEdit || (id && !next)) return;
							setDraft({ confirmationId, selection: next ? { model: id,
								...(next.reasoningEfforts.length === 1 ? { reasoningEffort: next.reasoningEfforts[0] } : {}) } : null });
						} }, h("option", { value: "", key: "" }, follow),
						...catalog.map(m => h("option", { value: m.id, key: m.id }, m.id)),
						selection && !model ? h("option", { key: selection.model, value: selection.model, disabled: true }, selection.model + "（目录缺失）") : null),
						efforts.length ? Select({ value: effort, disabled: !canEdit, "aria-label": "订阅思考强度", onChange: e => {
							const reasoningEffort = e.target.value;
							if (canEdit && efforts.includes(reasoningEffort))
								setDraft({ confirmationId, selection: { model: model.id, reasoningEffort } });
						} }, !effort ? h("option", { key: "", value: "", disabled: true }, "请选择思考强度") : null,
						...efforts.map(id => h("option", { key: id, value: id }, EFFORT_LABELS[id] || id))) : null),
					button("select", "保存订阅选择", "primary", !canSave));
			}
			function signIn() {
				if (connected || !available) return null;
				if (!pending && !current.mainForwardConfigured) return Row({ title: "连接 ChatGPT", stack: true,
					meta: "在运行网关的电脑上直接登录，或按下一步提示从其他电脑手动转发。" },
					button("login", "开始登录", "primary"));
				if (!pending) return Row({ title: "推荐在主力机浏览器中登录", stack: true,
					meta: "主力机的临时转发会自动开启，登录完成、取消或超时后自动关闭，无需运行命令。手动转发或在运行网关的电脑上登录时，请选择「其他电脑」。" },
					Button({ variant: "primary", disabled: !!busy, style: { minHeight: 38, paddingInline: 16, fontSize: 14 },
						onClick: () => act("login", "main") }, "主力机连接 ChatGPT"),
					button("login", "其他电脑"));
				if (!login) return h("p", { className: "fs-row-meta" }, loginIssue ? "如需重新登录，请先取消本次登录。" : "请在发起登录的页面完成授权。若没有可用链接，请取消后重试。");
				if (login.main) return Row({ title: "主力机转发已开启", stack: true,
					meta: "请在主力机浏览器中打开下方链接，在 5 分钟内允许当前伙伴应用使用 ChatGPT 计划。授权后转发会自动关闭，请回到这里继续设置。" },
					link(login.href, "前往 OpenAI 登录", true));
				return Row({ title: "先开启转发，再在这台电脑上登录", stack: true,
					meta: "在这台电脑的终端（Windows 用 PowerShell）运行下方命令，确认没有报错并保持窗口打开。请在 5 分钟内登录，完成后按 Ctrl+C 关闭转发。在运行网关的电脑上可跳过命令。" },
					h("code", { style: { overflowWrap: "anywhere", userSelect: "all", width: "100%" } },
						`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:${login.port}:127.0.0.1:${login.port} <user>@<your-server>`),
					h(ui.Check, { checked: manualReady, onChange: setManualReady, label: "已开启转发，或正在网关所在电脑上登录" }),
					manualReady ? link(login.href, "前往 OpenAI 登录", true) : null);
			}
			const cooling = cooldownUntil > Date.now();
			const observed = enabled && current.observation;
			const localStamp = t => new Date(t).toLocaleString("zh-CN", { timeZone: ui.timeZone ?? "Asia/Shanghai", hour12: false });
			const health = current.health;
			const notice = { sending: "等待 QQ 回执", pending: health?.qqConnected ? "等待重试" : "QQ 离线，等待重连", sent: "QQ 接口已接受", muted: "未配置主人 QQ", failed: "QQ 发送失败", unknown: "QQ 投递结果未知", cancelled: "目标或设置变化，已取消" }[health?.notice];
			const actual = health?.lastRoute === "api" ? "跨入口最近备用 API 请求" : "跨入口最近订阅成功";
			const history = health && [
				health.lastSuccessAt && "最近订阅推理成功 " + localStamp(health.lastSuccessAt),
				health.failureAt && "首次发现异常 " + localStamp(health.failureAt),
				health.fallbackAt && "首个备用 API 请求 " + localStamp(health.fallbackAt) + "，可能产生费用",
				health.recoveredAt && "恢复于 " + localStamp(health.recoveredAt),
				health.lastRoute && [actual, health.lastScopeLabel || "来源未记录", health.lastModel !== "other" && health.lastModel].filter(Boolean).join(" · "),
				!health.qqConfigured ? "未配置主人 QQ 提醒" : health.qqConnected ? "主人 QQ 提醒通道在线" : "主人 QQ 提醒通道离线",
				notice && "最近提醒 · " + notice,
			].filter(Boolean).join("。");
			const title = !available ? "插件不可用" : busy === "main" ? "正在开启主力机转发…" : busy === "login" ? "正在准备登录…"
				: pending ? (loginIssue ? "请检查登录状态" : connected ? "正在核对模型" : "等待登录") : !connected ? "未连接"
				: !enabled ? "已连接，未启用" : !preferred ? "已启用，当前主脑未选订阅"
				: !eligible ? "当前模型不使用订阅" : cooling ? "订阅冷却中" : "已启用订阅优先";
			return Group({ title: "ChatGPT 订阅 · 每周目标 20%", className: "fs-model-routes" },
				Row({ title: h("span", { role: "status" }, title), stack: connected || !login,
					meta: "主脑选择 ChatGPT 后，可跟随主会话或第一备用的 OpenAI API，也可单独选订阅模型并保留其他厂商的备用 API。本人会话绑定有效时，按本轮身份和额度判断是否使用订阅。B 站主人私信不开放工具。随性冒泡和后台任务需单独开启。暂停或断开后会保留订阅专用模型和思考强度，重新启用需要确认。备用 API 和视频总结器单独计费。" },
					pending ? h(react.Fragment, null, !login ? button("status", "重新检查") : null, connected ? null : button("cancel", "取消登录")) : !connected ? null
						: h(react.Fragment, null, button("refresh", "刷新模型"), enabled ? button("pause", "暂停订阅") : null,
							button("logout", "断开连接", "danger"))),
				loginIssue ? h("div", { className: "fs-notice", role: "alert" }, loginIssue) : null,
				signIn(),
				connected && !pending ? Row({ title: enabled ? "本人已确认设置 20%" : "先设置每周用量上限", stack: true,
					meta: "在 ChatGPT 用量设置中找到本次授权的应用，设为 20% 并关闭额外积分。新登记名称为 Zhaoyue Soul，已有授权沿用原名。这里无法读取实际比例。" },
					link("https://chatgpt.com/settings/usage", "打开用量设置"),
					enabled ? null : button("enable", "确认设置并启用", "primary", !canEnable)) : null,
				health ? Row({ title: health.paused ? "订阅已手动暂停或断开" : health.failureAt && !health.recoveredAt
					? health.message : "订阅与备用 API 记录", stack: true, meta: history },
					button("status", "更新观测")) : null,
				observed?.since ? Row({ title: observed.firstLimitAt ? "首次触限 " + localStamp(observed.firstLimitAt) : "尚未收到额度上限回执",
					meta: "从 " + localStamp(observed.since) + " 开始观察本次订阅选择（" + (ui.timeZoneLabel ?? "北京时间") + "）。" +
						(observed.lastLimitAt > observed.firstLimitAt ? "最近触限 " + localStamp(observed.lastLimitAt) + "。" : "") +
						"应用上限和账户额度都可能触发，具体原因请查看 ChatGPT 用量。", stack: true },
					health ? null : button("status", "更新观测")) : null,
				connected && !pending && preferred && !eligible ? h("p", { className: "fs-notice", role: "status" },
					(!hasApi ? "请先配置会话 API 或第一备用。" : !hasCatalog ? "尚未取得订阅目录，请刷新模型。"
						: !saved && !inherited ? (enabled ? "请选择订阅专用模型。" : "启用后请选择订阅专用模型。")
						: (saved ? "已保存的订阅选择" : "当前主聊模型或档位") + "与订阅目录不匹配。" +
							(enabled ? "请重新选择。" : "可在启用后单独选择订阅模型。")) + fallback) : null,
				connected && !pending && enabled && hasCatalog ? subscriptionModel() : null,
				connected && !pending && hasCatalog ? h("details", { className: "fs-row-meta" },
					h("summary", null, "查看订阅目录 · 切换目录内的模型和思考强度无需重新授权"),
					...catalog.map(m => h("div", { key: m.id }, m.id + " · " +
						(m.reasoningEfforts.map(id => EFFORT_LABELS[id] || id).join("、") || "默认思考")))) : null,
				cooling && enabled && preferred ? h("p", { className: "fs-row-meta" }, "下次尝试订阅时间 " + new Date(cooldownUntil).toLocaleString()) : null,
				error ? h("div", { className: "fs-notice", role: "alert" }, error) : null,
				dialog);
		}

		function DesktopShare({ value, providers, ui, api, notify, load }) {
			const { h, Group, Row, Select, Switch, Button } = ui;
			const [confirm, dialog] = ui.useConfirm();
			const [busy, setBusy] = react.useState(false);
			const [draft, setDraft] = react.useState(value);
			const key = model => model ? model.provider + SEP + model.model : "";
			const choices = providers.flatMap(p => (p.models ?? []).filter(m => m.image === true)
				.map(m => ({ provider: p.id, model: m.id })));
			const needsApi = draft.route === "api" || draft.fallback || draft.retryVision;
			// Changing recipients always requires a fresh in-session opt-in.
			const choose = (route, api) => setDraft({ route, api, fallback: false });
			const valid = draft.route !== "disabled" && (draft.api
				? choices.some(m => key(m) === key(draft.api)) : !needsApi);
			async function save() {
				if (busy || !valid) return;
				if (draft.api && !await confirm({
					title: "允许此 API 处理屏幕共享？",
					description: draft.api.provider + " / " + draft.api.model +
						" 可能收到窗口画面、提问、角色信息和召回的私聊记忆，并产生 API 费用。" +
						(draft.fallback ? "允许在开始共享时首选不可用的情况下使用。" : "") +
						(draft.retryVision ? "共享期间若订阅失败，主聊回退到此模型时也可读取本轮截图和参考帧。按主聊原有工具权限执行。" :
							"独立读图不开放电脑操作。主聊回退不会向此 API 传送原始画面。"),
					confirmLabel: "允许并保存"
				})) return;
				setBusy(true);
				try {
					const r = await api("POST", "/desktop-share/config", { share: draft, expected: value });
					if (!r?.ok) return notify(r?.error ?? "保存失败");
					notify("已保存，请重新开始共享");
					await load();
				} finally { setBusy(false); }
			}
			return Group({ title: "桌宠屏幕共享", className: "fs-model-routes" },
				Row({ title: "共享模型来源", meta: "跟随主脑时，普通 API 必须与下方明确授权的视觉模型一致。ACP 不直接处理屏幕。" },
					Select({ "aria-label": "共享模型来源", disabled: busy, value: draft.route,
						onChange: e => choose(e.target.value, draft.api) },
						draft.route === "disabled" ? h("option", { value: "disabled", disabled: true }, "配置无效") : null,
						h("option", { value: "follow" }, "跟随主脑"),
						h("option", { value: "siwc" }, "ChatGPT 订阅"),
						h("option", { value: "api" }, "指定视觉 API"))),
				Row({ title: "授权的视觉 API", meta: "只列出明确支持图片的模型。清空并保存可撤销授权。" },
					Select({ "aria-label": "授权的视觉 API", disabled: busy, value: key(draft.api), onChange: e => {
						const model = choices.find(m => key(m) === e.target.value) ?? null;
						choose(draft.route, model);
					} }, h("option", { value: "" }, "未授权"),
					draft.api && !choices.some(m => key(m) === key(draft.api))
						? h("option", { value: key(draft.api), disabled: true }, draft.api.model + "（不可用）") : null,
					...choices.map(m => h("option", { key: key(m), value: key(m) }, m.provider + " / " + m.model)))),
				draft.route !== "api" && draft.api ? Row({ title: "允许开始共享时使用备用视觉 API" },
					h(Switch, { label: "允许共享回退", disabled: busy, checked: draft.fallback,
						onChange: fallback => setDraft({ ...draft, fallback }) })) : null,
				draft.route === "follow" && draft.api ? Row({
					title: "允许共享期间的主聊备用模型读图",
					meta: "仅当订阅主聊回退到上面授权的同一 API 和模型时，允许它接收本轮画面。不开启时只提供文字线索。不会改变主聊模型顺序。"
				}, h(Switch, { label: "允许主聊回退读图", disabled: busy, checked: !!draft.retryVision,
					onChange: enabled => {
						const next = { ...draft };
						if (enabled) next.retryVision = true;
						else delete next.retryVision;
						setDraft(next);
					} })) : null,
				Button({ disabled: busy || !valid || JSON.stringify(value) === JSON.stringify(draft), onClick: save }, "保存共享设置"),
				dialog);
		}

		/** 聊天用哪个模型：私聊 / 群聊默认 + 单个聊天 */
		function ChatModels({ data, api, notify, load, ui }) {
			const { h, Group, Row, Select, Seg, Input, Button } = ui;
			const [busy, setBusy] = react.useState(false);
			const [confirm, dialog] = ui.useConfirm();
			const cm = data.chatModels ?? {};
			const brain = cm.ownerBrain;
			const [acpDraft, setAcpDraft] = react.useState(brain?.acpModel ?? "");
			react.useEffect(() => { setAcpDraft(brain?.acpModel ?? ""); }, [brain?.acpModel]);
			const providers = (cm.providers ?? []).filter(p => p.id !== "chatgpt-siwc");
			const host = cm.hostDefault;
			const val = (sel) => (sel ? `${sel.provider}${SEP}${sel.model}` : "");
			const parse = (v) => { if (v === "") return null; const [provider, model] = v.split(SEP); return { provider, model }; };
			async function post(body) {
				if (busy) return;
				setBusy(true);
				try {
					const r = await api("POST", "/chat-models/config", body);
					if (r?.ok) { notify("已保存，下一轮按新配置选择"); await load(); } else notify(r?.error ?? "保存失败");
				} finally { setBusy(false); }
			}
			async function switchBrain(route, effort = brain.effort, extra = {}) {
				if (busy) return;
				if (route === "acp" && brain.route !== "acp" && !await confirm({
					title: "切换到 ACP · " + (brain.acpModel || cm.defaultAcpModel || "agy"),
					description: "下一轮起，官方 agy 会向 Google 发送角色设定和本轮消息，可能包含图片、最近的主人聊天历史、召回的记忆和工具结果。主动消息、视频回传、不支持的内容及安全回退会使用常规 API，可能产生费用。",
					confirmLabel: "切换到 ACP"
				})) return;
				await post({ ownerBrain: { route, effort, ...extra }, expected: { route: brain.route, effort: brain.effort } });
			}
			const entries = { web: "Web", qq: "QQ", bili: "B 站", "desktop-pet": "桌宠", room: "房间" };
			const tiers = { primary: "首选", fallback: "显式备用", session: "会话 API" };
			const modelText = m => [m.route === "siwc" ? "ChatGPT 订阅" : m.route === "acp" ? "ACP" : m.provider || "API",
				m.model, m.reasoningEffort].filter(Boolean).join(" / ");
			const routeText = steps => steps.map(m => [
				tiers[m.tier], m.model ? modelText(m) : m.route === "siwc" ? "订阅模型待选择" : "会话 API 待核对"
			].filter(Boolean).join(" · ")).join(" → ");
			const recent = m => [ui.localTime(m.at, "full"), entries[m.channel], tiers[m.tier], modelText(m), m.reason].filter(Boolean).join(" · ");
			function routePreview() {
				const plan = cm.routes;
				if (!plan || !brain) return null;
				const share = cm.desktopShare;
				const screen = plan.screen.length ? routeText(plan.screen) : share?.route === "disabled" ? "共享配置无效" :
					brain.route === "acp" ? "ACP 不处理画面，请指定视觉模型或授权开始时回退" : "需单独授权与会话 API 一致的视觉模型";
				const history = Object.values(brain.byChannel ?? {}).sort((a,b) => b.at - a.at);
				const calls = (brain.calls ?? []).filter(m => !m.source.includes("."));
				const states = { requested: "请求中", success: "推理成功", failed: "推理失败", cancelled: "已取消" };
				return Group({ title: "配置与回退顺序", className: "fs-model-routes",
					aside: Button({ variant: "ghost", onClick: load, disabled: busy }, "刷新记录") },
					Row({ title: "主会话", hint: routeText(plan.main), meta:
						brain.route === "siwc" && plan.main[0].route === "api" ? "未选订阅专用模型或没有可匹配的 API，按会话 API 处理。" :
						brain.route === "api" ? "常规 API 直连，保留的备用设置不参与本轮。" :
						"只在允许回退且首步尚未输出时重试。未配的备用会跳过，相同目标不重复调用。API 可能单独计费。" }),
					plan.bili ? Row({ title: "B 站主人私信", hint: routeText(plan.bili),
						meta: brain.route === "acp" ? "跳过 ACP，直接使用会话 API。私信及视频跟进禁止工具调用。" : "私信及视频跟进禁止工具调用。" }) : null,
					Row({ title: "桌宠私聊 · " + (brain.desktopEffort ? "独立档位" : "跟随主脑"), hint: routeText(plan.desktop) }),
					Row({ title: "房间语音 · " + (brain.roomEffort ? "独立档位" : "跟随主脑"), hint: routeText(plan.room) }),
					Row({ title: "屏幕共享 · " + (share?.route === "follow" ? "跟随主脑" : "独立选择"), hint: screen,
						meta: share?.retryVision && brain.route === "siwc"
							? "共享期间主聊回退到 " + modelText(share.api) + " 时可读图，其他备用只接收文字线索。"
							: "开始共享与共享期间的读图授权分开设置。主聊回退只接收文字线索。" }),
					calls.length ? h("div", null,
						h("p", { className: "fs-caption" }, "各入口最近一次实际请求，完成后保留至下次请求。推理成功不代表消息已送达。后台任务见下方任务记录。"),
						...calls.map(m => Row({ key: m.source, title: m.label + " · " + states[m.status], hint: recent(m),
							meta: m.finishedAt ? "结束于 " + ui.localTime(m.finishedAt, "full") : null }))) : null,
					!calls.length && cm.lastVision ? Row({ title: "最近共享请求", hint: recent(cm.lastVision),
						meta: "记录桥接服务本次启动后实际发起的视觉请求。预检不会更新记录，时间不代表推理成功。" }) : null,
					!calls.length ? Row({ title: "最近主聊请求", hint: brain.last ? recent(brain.last) : "本次启动后尚无请求记录",
						meta: "记录实际发起的请求，不代表回复成功。配置变更不会改写历史记录。" }) : null,
					!calls.length && history.length > 1 ? h("details", { className: "fs-more" }, h("summary", null, "各入口最近请求"),
						...history.map(m => Row({ key: m.channel, title: entries[m.channel], hint: recent(m) }))) : null);
			}
			function brainSettings() {
				if (!brain) return null;
				const { route, effort, available, last, acpModel, fallbackApi, desktopEffort, roomEffort } = brain;
				const sources = cm.ownerPreferences;
				const names = { route: "主脑选择", effort: "ACP 思考强度", desktopEffort: "桌宠思考强度",
					roomEffort: "房间思考强度", acpModel: "ACP 模型", fallbackApi: "第一备用 API" };
				const inheritance = sources && Button ? h("details", { className: "fs-row-meta" },
					h("summary", null, sources.overrides.length ? "本机覆盖 " + sources.overrides.length + " 项，查看来源或恢复继承" : "主脑设置全部继承，查看来源"),
					...Object.keys(names).map(field => {
						const base = sources.base[field];
						const value = field === "route" ? BRAIN_NAMES[base] :
							field === "fallbackApi" && base ? base.provider + " / " + base.model : base ?? "默认";
						const local = sources.overrides.includes(field);
						return Row({ key: field, title: names[field], meta: local ? "本机覆盖，继承值为 " + value : "继承自实例或默认值 · " + value },
							local ? Button({ variant: "ghost", disabled: busy, onClick: async () => {
								const disclosure = field === "route" && base === "acp" && route !== "acp" ?
									" 切换后官方 agy 会向 Google 发送本轮消息，可能包含图片、历史、记忆和工具结果。" : "";
								if (await confirm({ title: "恢复继承" + names[field], confirmLabel: "恢复继承",
									description: "只移除此项本机覆盖，下一轮使用 " + value + "。" + disclosure }))
									await post({ inheritOwnerSetting: field, expected: sources.revision });
							} }, "恢复继承") : null);
					})) : null;
				const CHANNEL_EFFORTS = [
					{ value: "", label: "跟随主脑" },
					{ value: "low", label: "低" },
					{ value: "medium", label: "中" },
					{ value: "high", label: "高" },
					{ value: "xhigh", label: "极高" },
				];
				const hint = route === "acp" ? "官方 agy 独立会话仅用于已验证的 Web 主会话、主人 QQ 私聊、桌宠和房间语音。新会话可带上 24 小时内最近 12 条主人对话。图片、召回的记忆和工具结果可能发送给 Google。主动消息、视频回传和不支持的内容走常规 API。已经出字或调用工具后中断，不自动重发。"
					: route === "siwc" ? "主人聊天优先使用已启用的 ChatGPT 订阅。会话摘要、后台任务、屏幕共享各有独立规则。"
					: "直接使用主会话的 API 模型。ChatGPT 的连接和订阅选择会保留。";
				const acpChanged = acpDraft.trim() !== (acpModel ?? "");
				return Group({ title: "主脑选择", className: "fs-model-routes" },
					Row({ title: "Web、主人 QQ、桌宠和验声房间共用主会话", hint: "B 站主人私信共享上下文、模型和视频，无工具权限。", meta: busy ? "正在保存…" : "切换后下一轮生效" },
						h(Seg, { label: "主脑选择", options: BRAIN_OPTIONS.map(o => o.value === "acp" && acpModel ? { ...o, label: "ACP · " + acpModel } : o), value: route, onChange: value => switchBrain(value) })),
					h("p", { className: "fs-caption" }, hint),
					inheritance,
					route === "acp" ? Row({ title: `${acpModel || "Neon (ACP)"} 思考强度`,
						meta: available ? "已检测到 agy，调用时核验模型和权限。" : "当前无法使用 agy，将使用常规 API。" },
						h(Seg, { label: acpModel ? "ACP 思考强度" : "Neon 思考强度", options: NEON_EFFORTS, value: effort, onChange: value => switchBrain(route, value) })) : null,
					route === "acp" && Input && Button ? Row({ title: "ACP 模型名（可选）",
						meta: "留空使用默认模型。修改后下一轮 agy 会话按新模型核验。" },
						Input({ value: acpDraft, placeholder: cm.defaultAcpModel, "aria-label": "ACP 模型名", disabled: busy,
							onChange: e => setAcpDraft(e.target.value) }),
						Button({ variant: "ghost", disabled: busy || !acpChanged,
							onClick: () => switchBrain(route, effort, { acpModel: acpDraft.trim() }) }, "保存")) : null,
					Row({ title: "桌宠思考强度（私聊与共享陪伴）",
						meta: desktopEffort ? "当前独立覆盖：" + (EFFORT_LABELS[desktopEffort] ?? desktopEffort) + "（下一轮生效）" : "跟随主脑和兼容设置，实际档位取决于模型支持。" },
						h(Seg, { label: "桌宠思考强度", options: CHANNEL_EFFORTS, value: desktopEffort ?? "",
							onChange: value => switchBrain(route, effort, { desktopEffort: value || null }) })),
					Row({ title: "房间语音思考强度",
						meta: roomEffort ? "当前独立覆盖：" + (EFFORT_LABELS[roomEffort] ?? roomEffort) + "（下一轮生效）" : "跟随主脑，可单独选择支持的档位。" },
						h(Seg, { label: "房间语音思考强度", options: CHANNEL_EFFORTS, value: roomEffort ?? "",
							onChange: value => switchBrain(route, effort, { roomEffort: value || null }) })),
					providers.length ? Row({ title: "第一备用 API（订阅 / ACP 不可用时，可选）",
						meta: fallbackApi ? "已指定 " + describe(fallbackApi) : "留空跳过显式备用，直接回退会话 API。" },
						modelPair(fallbackApi ?? null, fallbackApi ?? null, "直接回退会话 API", "第一备用 API",
							value => switchBrain(route, effort, { fallbackApi: value }), true)) : null,
					!cm.routes && last ? Row({ title: "最近请求 · " + BRAIN_NAMES[last.route], meta: last.reason },
						ui.Muted(ui.localTime(last.at, "full"))) : null,
					dialog);
			}
			const options = (sel, empty, excludeAstra) => {
				const opts = [h("option", { key: "", value: "" }, empty)];
				for (const p of providers) {
					const models = (p.models ?? []).filter(m => !(excludeAstra && m.astra));
					if (models.length) opts.push(h("optgroup", { key: p.id, label: p.name }, models.map((m) =>
						h("option", { key: m.id, value: `${p.id}${SEP}${m.id}` }, m.name || m.id))));
				}
				if (sel && !providers.some((p) => p.id === sel.provider && (p.models ?? []).some((m) => m.id === sel.model))) opts.push(h("option", { key: "__x", value: val(sel) }, `${sel.model}（现在找不到）`));
				return opts;
			};
			const modelMeta = (sel) => sel?.provider && sel?.model
				? (providers.find((p) => p.id === sel.provider)?.models ?? []).find((m) => m.id === sel.model) ?? null
				: null;
			const effortsFor = (sel) => {
				const meta = modelMeta(sel);
				const unspecified = meta?.defaultReasoningEffort ? "默认（" + (EFFORT_LABELS[meta.defaultReasoningEffort] || meta.defaultReasoningEffort) + "）" : EFFORT_LABELS[""];
				if (Array.isArray(meta?.reasoningEfforts)) {
					return [["", unspecified], ...meta.reasoningEfforts.map((id) => [id, EFFORT_LABELS[id] ?? id])];
				}
				return [["", unspecified]];
			};
			const validEffort = (sel, allowed = EFFORTS) => allowed.some(([value]) => value === sel?.reasoningEffort) ? sel.reasoningEffort : "";
			const selection = (model, effort) => model?.provider && model?.model
				? { provider: model.provider, model: model.model, ...(effort ? { reasoningEffort: effort } : {}) } : null;
			const modelPair = (sel, resolved, empty, label, save, excludeAstra = false) => {
				if (sel?.provider === "chatgpt-siwc") sel = null;
				const effective = sel ?? resolved;
				const allowed = effortsFor(effective);
				const noEffortControl = !effective?.provider || !effective?.model || allowed.length <= 1;
				return h("div", { className: "fs-model-pair" },
					Select({ value: val(sel), disabled: busy, "aria-label": label, onChange: (e) => {
						const nextModel = parse(e.target.value);
						const nextAllowed = effortsFor(nextModel);
						save(selection(nextModel, validEffort(sel, nextAllowed)));
					} }, ...options(sel, empty, excludeAstra)),
					Select({ value: validEffort(effective, allowed), disabled: busy || noEffortControl || !sel,
						"aria-label": `${label}的思考强度`, onChange: (e) => save(selection(effective, e.target.value)) },
						...allowed.map(([value, text]) => h("option", { key: value, value }, text))));
			};
			const hostText = host ? `跟 DSH 默认（${host.model}）` : "跟 DSH 默认";
			const cfg = cm.config ?? {};
			const chats = cm.chats ?? [];
			const describe = (sel) => {
				if (!sel) return "未解析到模型";
				const meta = modelMeta(sel);
				const effort = sel.reasoningEffort ?? meta?.defaultReasoningEffort;
				return [sel.provider + " / " + sel.model, effort && ("思考 " + (EFFORT_LABELS[effort] || effort)),
					meta?.contextWindow && (meta.contextWindow.toLocaleString() + " 上下文"),
					meta?.image === true ? "支持图片" : meta?.image === false ? "仅文字" : "",
					!meta && "目录中未找到"].filter(Boolean).join(" · ");
			};
			const primary = chats.find(c => c.primary);
			const ownerApi = primary?.resolved ?? host;
			const others = chats.filter(c => !c.primary && !c.sharedOwner).sort((a,b) => Number(!!b.override) - Number(!!a.override));
			const chat = c => {
				const title = c.primary ? "会话 API" : c.title;
				const nonOwnerQq = !c.primary && /^(private|group):/.test(c.channelId);
				const group = /^(group|douyin-group):/.test(c.channelId);
				const origin = c.resolved?.from === "chat" ? "单独指定"
					: c.resolved?.from === "guest" ? "其他 QQ 私聊" : c.resolved?.from ? (group ? "跟群聊默认" : "跟私聊默认")
					: nonOwnerQq ? "默认兜底" : "跟 DSH";
				const emptyLabel = nonOwnerQq ? (group ? "跟群聊默认" : cfg.guest ? "跟其他 QQ 私聊" : "跟私聊默认")
					: (group ? "跟群聊默认" : "跟私聊默认");
				return h(react.Fragment, { key: c.channelId }, Row({ title, meta: origin + " · " + describe(c.resolved ?? host) },
					modelPair(c.override, c.resolved ?? host, emptyLabel, title + " 用的模型",
						value => post({ channelId:c.channelId, selection:value }), nonOwnerQq)));
			};
			return h(react.Fragment, null,
				brainSettings(),
				routePreview(),
				primary ? Group({ title:"主人会话", className:"fs-model-routes" },
					chat(primary), h("p", {className:"fs-row-meta"}, "主会话单独指定 → 私聊默认 → DSH 默认或当前会话选择。选择订阅或 ACP 时，此处是最后一级 API。API 可能单独计费，更换供应商会将请求及随附的历史发给新供应商。")) : null,
				cm.siwc ? h(Subscription, { status: cm.siwc, ownerRoute: cm.routes ? cm.routes.subscriptionApi : ownerApi, preferred: !brain || brain.route === "siwc", api, notify, ui, onSettingsChange: cm.routes && load }) : null,
				cm.desktopShare ? h(DesktopShare, { key: JSON.stringify(cm.desktopShare), value: cm.desktopShare, providers, ui, api, notify, load }) : null,
				Group({ title:"聊天默认值" },
					h("p", { className: "fs-row-meta" }, "其他 QQ 私聊与群聊只用普通 API。单独指定优先，其他 QQ 私聊未设置时沿用私聊默认。均未指定时使用渠道默认模型。"),
					Row({ title:"私聊默认", meta: describe(cfg.private ?? host) }, modelPair(cfg.private, host, hostText, "私聊默认", value => post({ private: value }))),
					Row({ title:"其他 QQ 私聊", meta: cfg.guest ? describe(cfg.guest) : "跟私聊默认" },
						modelPair(cfg.guest, cfg.private, "跟私聊默认", "其他 QQ 私聊", value => post({ guest: value }), true)),
					Row({ title:"群聊默认", meta: cfg.group ? describe(cfg.group) : "跟渠道默认" }, modelPair(cfg.group, host, "跟渠道默认", "群聊默认", value => post({ group: value }), true)),
					Row({ title:"B 站视频摘要回传", hint:"只影响主人 B 站私信的独立回传。外部视频服务仍按自身配置生成摘要。" },
						modelPair(cfg.biliSummary, null, "跟随回传默认", "B 站视频摘要回传", value => post({ biliSummary: value }), true))),
				others.length ? Group({ title:"单独设置 · 已指定的聊天排在前面" }, ...others.map(chat)) : null);
		}

		/** 每日日记 */
		function Diary({ data, save, api, notify, load, relTime, ui }) {
			const { h, Group, Row, Switch, Muted, Button, Empty, Tag, IconButton } = ui;
			const d = data.diary;
			const [busy, setBusy] = react.useState(false);
			if (!d) return null;
			const c = data.config.diary;
			async function writeNow() {
				setBusy(true);
				const r = await api("POST", "/diary/write-now", {});
				setBusy(false);
				if (r?.ok) { notify("写好了"); load(); } else notify(r?.error ?? "没写成");
			}
			const topics = d.topics?.items ?? [];
			const now = Date.now();
			return Group({ title: "日记", aside: Button({ variant: "ghost", disabled: busy, onClick: writeNow }, busy ? "在写…" : "现在写一篇") },
				Row({ title: "每晚写日记", desc: "记成她自己的私密记忆（群里不会想起），顺便想想明天想跟谁聊什么" },
					h(Switch, { label: "每晚写日记", checked: c.enabled, onChange: (v) => save({ diary: { enabled: v } }) })),
				c.enabled ? Row({ title: "几点写" }, h(NumField, { ui, value: c.hour, min: 18, max: 23, step: 1, label: "几点写", onSave: (n) => save({ diary: { hour: n } }) }), Muted("点以后（她的时间）")) : null,
				Row({ title: "进阶 · 发到 QQ 空间", desc: "默认关；SnowLuma 不支持的话会在动态里记一条失败" },
					h(Switch, { label: "发到 QQ 空间", checked: c.qzone, onChange: (v) => save({ diary: { qzone: v } }) })),
				topics.length === 0 ? null : h("div", { className: "fs-list" }, topics.map((x, i) => h("div", { className: "fs-item", key: `t${i}` },
					Tag("想聊", "info"), h("span", { className: "fs-item-main" }, `${x.who ? `${x.who}：` : ""}${x.topic}`),
					h("span", { className: "fs-item-meta" }, IconButton("close", "删除", async () => {
						const r = await api("POST", "/diary/topic-remove", { who: x.who ?? "", topic: x.topic });
						if (r?.ok) { notify("删掉了"); load(); } else notify(r?.error ?? "删除失败");
					}))))),
				h("div", { className: "fs-list" }, (d.entries ?? []).length === 0 ? Empty("还没写过日记")
					: d.entries.map((e) => h("div", { className: "fs-item", key: e.id, title: e.content },
						h("span", { className: "fs-item-main" }, e.content.replace(/^\d{4}-\d{2}-\d{2} 的日记：/, "")),
						h("span", { className: "fs-item-meta" }, h("span", null, relTime(e.at, now)))))));
		}

		const CONVERSATION_SCOPE_SECTIONS = {
			all: ["tone", "qq", "history", "summary", "room"],
			core: ["tone", "history", "summary"],
			qq: ["qq"],
			room: ["room"]
		};
		const CONVERSATION_SECTION_KEYS = {
			tone: ["correctionTone", "replyTokens"],
			qq: ["adaptiveBatch", "batchMs", "batchMaxMs", "replyWindowMinutes", "followUpSmart"],
			history: ["focusedOwnerHistory", "focusedModels", "compactToolPrompts", "compactHistoryHints", "imageTurns", "reasoningChars"],
			summary: ["contextLimit", "idleDelayMs", "idleThreshold", "pressureDelayMs", "pressureThreshold", "emergencyPercent", "retainTokens", "summaryTokens"],
			room: ["morning", "noon", "afternoon", "evening"]
		};

		// 独立读取白名单。输入中的数值不能被其它页的定时刷新覆盖。
		function Conversation({ api, notify, ui, pendingConversation, destination, conversationSections, scope = "all" }) {
			const { h, Group, Row, Select, Switch, Input, Num, Button, Muted, Empty, Dot } = ui;
			const activeSections = CONVERSATION_SCOPE_SECTIONS[scope] ?? CONVERSATION_SCOPE_SECTIONS.all;
			const visible = new Set(activeSections);
			const scopedKeys = activeSections.flatMap(s => CONVERSATION_SECTION_KEYS[s] ?? []);
			const allowedKeys = new Set(scopedKeys);
			const [state, setState] = react.useState(null);
			const [draft, setDraft] = react.useState({});
			const target = react.useRef(null);
			const section = key => ({
				title: conversationSections[key][0], className: "fs-model-routes",
				sectionRef: key === destination?.section ? target : undefined
			});
			react.useEffect(() => {
				const element = target.current;
				if (!element) return;
				element.scrollIntoView({ block: "center", inline: "nearest" });
				element.classList.add("fs-highlight");
				const timer = setTimeout(() => element.classList.remove("fs-highlight"), 2300);
				return () => { clearTimeout(timer); element.classList.remove("fs-highlight"); };
			}, [destination, Boolean(state)]);
			const [busy, setBusy] = react.useState(false);
			const [error, setError] = react.useState("");
			const read = react.useCallback(async () => {
				setBusy(true);
				const r = await api("GET", "/conversation/state");
				if (r?.ok) { setState(r); setDraft(r.values); setError(""); }
				else setError(r?.error || "读取失败");
				setBusy(false);
			}, [api]);
			react.useEffect(() => { read(); }, [read]);
			const set = (k, v) => { setDraft(old => ({ ...old, [k]: v })); setError(""); };
			const changes = Object.fromEntries(Object.entries(draft).filter(([k, v]) => allowedKeys.has(k) && v !== state?.values[k]));
			const count = Object.keys(changes).length;
			react.useEffect(() => {
				if (!count) return;
				pendingConversation.current = true;
				const warn = e => { e.preventDefault(); e.returnValue = true; };
				window.addEventListener("beforeunload", warn);
				return () => { pendingConversation.current = false; window.removeEventListener("beforeunload", warn); };
			}, [count, pendingConversation]);
			if (!state) return error ? h("div", { className: "fs-notice", role: "alert" }, error, Button({ onClick: read }, "重试")) : Empty(Dot("ongoing"));
			async function save() {
				if (!count || busy) return;
				setBusy(true);
				const r = await api("POST", "/conversation/config", { changes, expected: state.values });
				setBusy(false);
				if (!r?.ok) { setError(r?.error || "保存失败"); notify(r?.error || "保存失败"); return; }
				setState(r); setDraft(r.values); setError(""); notify("已保存，从下一次相关操作生效");
			}
			const field = (key, title, min, max, step, unit, meta) => Row({ title, meta },
				Num({ value: draft[key], min, max, step, "aria-label": title, disabled: busy,
					onChange: e => set(key, e.target.value === "" ? "" : Number(e.target.value)) }), Muted(unit));
			const delayField = (key, title, meta) => Row({ title, meta },
				Num({ value: draft[key] === "" ? "" : draft[key] / 1000, min: 0, max: 86400, step: 1,
					"aria-label": title, disabled: busy, onChange: e => set(key, e.target.value === "" ? "" : Math.round(Number(e.target.value) * 1000)) }), Muted("秒"));
			const toggle = (key, title, meta) => Row({ title, meta },
				h(Switch, { checked: draft[key], onChange: v => set(key, v), label: title, disabled: busy }));
			const pick = (key, title, opts, meta) => Row({ title, meta },
				Select({ value: draft[key], "aria-label": title, disabled: busy, onChange: e => set(key, e.target.value) },
					...opts.map(([value,label]) => h("option", { key: value, value }, label))));
			const slot = (k, title, hint) => Row({ title, meta: hint },
				Input({ type: "time", value: draft[k], disabled: busy, "aria-label": title, onChange: e => set(k, e.target.value) }),
				draft[k] ? Button({ variant:"ghost", disabled: busy, onClick: () => set(k, "") }, "清空") : null);
			const resetScoped = () => {
				const patch = Object.fromEntries(scopedKeys.map(k => [k, state.defaults[k]]));
				setDraft(old => ({ ...old, ...patch }));
				setError("");
			};
			const actions = () => h("div", { className: "fs-ctl" },
				Muted(count ? "有 " + count + " 项未保存" : "无待保存改动"),
				count ? Button({ variant: "ghost", disabled: busy, onClick: read }, "放弃并重读") : null,
				Button({ variant: "primary", disabled: !count || busy, onClick: save }, busy ? "请稍候…" : "保存改动"));
			return h(react.Fragment, null,
				actions(),
				visible.has("tone") ? Group(section("tone"),
					pick("correctionTone", "被纠正时", [["natural","自然改口"],["playful","亲昵一点"]], "影响恋人语气。两种都要按新事实纠正，允许坚持有依据的判断。"),
					field("replyTokens","单次回复上限",1024,32768,1024,"token","含模型思考。仅用于主人常规 API 主聊，保留单独指定的请求上限。")) : null,
				visible.has("qq") ? Group(section("qq"),
					toggle("adaptiveBatch","自适应合批","基础等待为 3000 毫秒时，主人私聊的完整短句可在 1.2–1.5 秒开始处理。半句和连发多等一会儿。关闭后使用固定间隔。"),
					field("batchMs","基础等待",0,15000,100,"毫秒","填 0 则立即处理，不再合批。"),
					draft.adaptiveBatch && draft.batchMs > 0 ? field("batchMaxMs","整批最长等待",1000,60000,1000,"毫秒","从本批第一条消息开始计时。") : null,
					field("replyWindowMinutes","回复时限",1,120,1,"分钟","超过时限的旧消息不补回，也会限制发件箱重试。"),
					toggle("followUpSmart","群聊自主收尾","允许她在群里主动结束点名后的连续接话。")) : null,
				visible.has("history") ? Group(section("history"),
					toggle("focusedOwnerHistory","按话题回忆","主人 QQ 私聊按当前话题挑选小结，必要时从同一会话已整理的原话中补一句，空闲压缩尽量留足六轮完整对话。默认对所有有效主聊模型生效。"),
					draft.focusedOwnerHistory ? Row({ title: "限定按话题回忆的模型（可选）", stack: true,
						meta: "留空对全部有效主聊模型生效。如需限定范围，用逗号分隔 provider/model 或模型名。" },
						Input({ value: draft.focusedModels ?? "", placeholder: "留空 = 所有有效主聊模型", "aria-label": "限定按话题回忆的模型",
							disabled: busy, onChange: e => set("focusedModels", e.target.value) })) : null,
					toggle("compactToolPrompts","精简工具说明","主人 QQ 私聊使用较短的常用工具说明。保留参数约束、工具和权限。"),
					toggle("compactHistoryHints","精简历史提示","保留时间、时区和原话。桌宠和房间语音从首轮就用短标签，回复规则放到本轮上下文。去掉多余的系统换模提示。"),
					field("imageTurns","近期保留原图",0,64,1,"轮","保留本轮及此前指定轮次。订阅连聊时，已发送的旧图可保留到下次清理快照、重建历史或空闲 10 分钟后的新请求。填 0 关闭按轮次清理，图片数量和大小限制仍生效。"),
					field("reasoningChars","可读推理文本提前压缩",0,256000,1000,"字符","默认 0 关闭。只数旧轮次里模型返回的可读推理文字，GPT 返回的是推理摘要，字符数与计费的思考 token 不同。达到后即使未到常规阈值，也可在常规等待后整理完整旧轮次。")) : null,
				visible.has("summary") ? Group(section("summary"),
					h("p", { className:"fs-caption" }, "选择并启用 ChatGPT 订阅后，摘要沿用订阅主聊的模型和思考档位，消耗订阅额度。订阅不可用时，空闲压缩延后，紧急压缩才会尝试备用 API。"),
					h("p", { className:"fs-caption" }, "ACP 模型（含 Neon）自行管理上下文，手动 /compact 会调用备用 API。选择常规 API 时，摘要跟随主聊模型和档位。API 调用单独计费。"),
					field("contextLimit","主会话上下文上限",0,10000000,1,"token","填 0 跟随模型窗口。填 100000 时，取 10 万与本次模型窗口中较小值。按估算输入预留回复，整理后仍放不下会停止本次请求。"),
					field("idleThreshold","空闲压缩阈值",24000,10000000,1000,"token","常规档。达到后等待空闲，将较早的完整对话整理为摘要。"),
					delayField("idleDelayMs","常规空闲等待","默认 900 秒（15 分钟）。从本轮结束或恢复会话起计时。新消息会中断等待或正在进行的空闲压缩。填 0 立即检查。"),
					field("pressureThreshold","高压压缩阈值",24000,10000000,1000,"token","达到后改用较短的等待时间。两档都跳过可整理原文不够多的情况。"),
					delayField("pressureDelayMs","高压空闲等待","默认 10 秒，实际不超过常规等待。填 0 立即检查。"),
					field("emergencyPercent","发前强制压缩比例",10,100,1,"%","预估输入达到有效窗口的这一比例时，发出请求前先尝试压缩，不等空闲。预留回复或摘要空间不足时会更早触发。"),
					h("p", { className:"fs-caption" }, "窗口较小时，常规阈值最多为强制线的 80%，高压阈值最多为强制线的 90%。模型回退时按实际窗口重算。"),
					state.limits && !count ? h("p", { className:"fs-caption" },
						"按已保存的 " + state.limits.size + " token 上限估算，常规 " + state.limits.idleThreshold +
						"、高压 " + state.limits.pressureThreshold + "、发前强制 " + state.limits.threshold + " token。") : null,
					field("retainTokens","保留近期原文",4096,96000,1000,"token","空闲压缩的目标值，通常至少留 3 轮，按话题回忆生效时至少 6 轮。紧急压缩可少留。"),
					field("summaryTokens","API 摘要输出上限",2048,8192,1024,"token","空闲压缩按此值预留摘要空间。ChatGPT 订阅请求不传此上限。摘要不完整时保留原文。")) : null,
				visible.has("room") ? Group(section("room"),
					Row({ title: "提醒写入权限", hint: "房间语音仅设置单次 QQ 提醒，需启用 QQ 私聊、配置主人 QQ 并解除暂停。Web 和桌宠可以设置本地日程，到点在 DSH 主会话查看。",
						meta: "本轮声纹 ≥ 0.60，否定、转述和等待期补话不能写入。只能在 15 分钟内修改或取消最近一条语音提醒，收到成功回执后才确认。" },
						Muted(!state.voiceWriteEnabled ? "已关闭" : state.qqReminderReady ? "已开启" : "QQ 投递不可用")),
					h("p", { className:"fs-row-meta" }, "本人只说时段时，使用下列当地时间（" + ui.timeZoneLabel + "）。留空会追问具体时间，不会创建或修改已有提醒。"),
					slot("morning","早上或上午","00:00 – 11:59"),slot("noon","中午","11:00 – 14:59"),
					slot("afternoon","下午","12:00 – 17:59"),slot("evening","晚上","18:00 – 23:59")) : null,
				error ? h("div", { className:"fs-notice", role:"alert" }, error) : null,
				actions(),
				Button({ variant:"ghost", disabled:busy, onClick:resetScoped }, "填入本页默认值，保存后生效"));
		}

		function BehaviorPane(props) {
			const scopeMap = { conversation: props.scope ?? "all", "conversation-core": "core", "conversation-qq": "qq", "conversation-room": "room" };
			if (Object.hasOwn(scopeMap, props.section)) return react.createElement(Conversation, { ...props, scope: scopeMap[props.section] });
			return react.createElement(BehaviorSettings, props);
		}

		function BehaviorSettings({ api, notify, relTime, ui, section = "habits" }) {
			const { h, Empty, Dot, Group } = ui;
			const [data, load] = useLoad(api, "/behavior/state");
			if (data === null) return Empty(Dot("ongoing"));
			if (data.error) return h("div", { className: "fs-notice", role: "alert" }, h("b", null, "习惯设置读不到"), h("span", null, data.error));
			async function save(patch) {
				const r = await api("POST", "/behavior/config", patch);
				if (r?.ok) load(); else notify(r?.error ?? "保存失败");
			}
			const groups = data.groups ?? [];
			return h(react.Fragment, null,
				section === "habits" ? h(Habits, { cfg: data.config, save, ui, part: "general" }) : null,
				section === "habits-all" ? h(Habits, { cfg: data.config, save, ui, part: "all" }) : null,
				section === "qq-habits" ? h(Habits, { cfg: data.config, save, ui, part: "qq" }) : null,
				section === "groups" ? Group({ title: "每个群" }, groups.length === 0 ? Empty("还没有群（在 QQ 页填群白名单，或者等群里有人叫她）")
					: groups.map((g) => h(GroupNote, { key: g.groupId, g, api, notify, onSaved: load, ui }))) : null,
				section === "models" ? h(ChatModels, { data, api, notify, load, ui }) : null,
				section === "diary" ? h(Diary, { data, save, api, notify, load, relTime, ui }) : null);
		}

		return { BehaviorPane };
	}
});

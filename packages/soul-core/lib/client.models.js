/**
 * dsh-fish-soul — 设置面板「模型」页（client.models.js，按需加载的包内分块）
 *
 * 按功能选模型（空 = 跟 DSH 默认模型）、用量与估算花费（单价主人自己填，元 / 百万 token）、上网查、语音。
 * 主面板 client.js 用 require.async("./client.models.js") 拿到 ModelsPane；api / 控件（props.ui）由主面板传进来。
 */
window.__ModuleLoader__.load({
	id: "@zhaoyue-soul/core",
	chunk: "client.models.js",
	factory: (require) => {
		const react = require("react");
		const SEP = "\u0001";
		const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n ?? 0));
		const fmtCost = (c) => (c === null || c === undefined ? "—" : c === 0 ? "¥0" : c < 0.01 ? "<¥0.01" : `¥${c.toFixed(c < 10 ? 2 : 1)}`);
		const SPEAK = [{ value: "never", label: "从不" }, { value: "mirror", label: "对方发语音时" }, { value: "sometimes", label: "偶尔自己发" }];
		const TTS_PROVIDERS = [{ value: "", label: "自动" }, { value: "stepfun", label: "阶跃星辰" }, { value: "qwentts", label: "本地 Qwen TTS" }, { value: "openai", label: "OpenAI 兼容" }, { value: "mimo", label: "小米 MiMo" }, { value: "volcengine", label: "火山引擎" }, { value: "minimax", label: "MiniMax" }];
		// 听的服务商：百炼和 MiniMax 的端点跟 OpenAI 不一样，选错了会一直「听不到」
		const STT_PROVIDERS = [{ value: "", label: "自动" }, { value: "openai", label: "OpenAI 兼容" }, { value: "dashscope", label: "阿里百炼" }, { value: "minimax", label: "MiniMax" }];

		function useLoad(api, path) {
			const [data, setData] = react.useState(null);
			const load = react.useCallback(async () => {
				const r = await api("GET", path);
				if (r?.ok !== false) setData(r);
				else setData((d) => d ?? { error: r?.error ?? "读取失败" });
				return r;
			}, [api, path]);
			react.useEffect(() => { load(); }, [load]);
			return [data, load, setData];
		}

		/** 选择一层只改这一层，实际生效值由服务端计算。 */
		function BackgroundModels({ data, api, notify, load, ui }) {
			const { h, Row, Group, Select, Input, Button, Muted, Switch } = ui;
			const bg = data.background;
			const [feature, setFeature] = react.useState("extract");
			const [task, setTask] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [expanded, setExpanded] = react.useState(false);
			const item = task ? bg.tasks.find(t => t.id === task) : bg.features.find(f => f.id === feature);
			const group = task ? "tasks" : feature ? "features" : "defaults";
			const rule = item?.rule;
			const allowed = rule?.eligible !== false;
			const local = (item ? bg.policy[group]?.[item.id] : bg.policy.defaults) ?? {};
			const counts = task && data.usage7?.byTask?.[task];
			const hasSettings = Object.values(local).some(v => v != null);
			const ordinary = rule?.api ?? data.hostDefault;
			const personal = allowed && bg.enabled && rule?.route === "siwc";
			const watcher = rule?.feature === "videoWatch";
			const samplesOnly = watcher && (rule.route === "off" || (rule.route === "siwc" && !bg.enabled));
			const status = samplesOnly ? "直看长片只取抽样材料" : rule?.route === "off" ? "停用模型" : !rule ? "未单独设置的任务沿用功能预设"
				: personal ? "本人优先 " + rule.model + " · " + rule.reasoningEffort + (rule.cache ? " · 缓存前缀" : " · 独立请求")
				: allowed ? "使用普通 API" : "仅允许普通 API";
			const unavailable = watcher ? "取抽样材料" : "停止本次调用";
			const sourceNames = { task: "任务覆盖", feature: "功能覆盖", legacy: "功能基础 API", global: "全局默认", preset: "功能预设" };
			const sourceText = ({ sources, rule }) => sources && [
				"调用方式 · " + (rule.eligible ? sourceNames[sources.route] : "任务限制"),
				rule.route === "siwc" && "订阅 · " + sourceNames[sources.model],
				rule.route === "siwc" && "档位 · " + sourceNames[sources.reasoningEffort],
				rule.route === "siwc" && "失败策略 · " + sourceNames[sources.fallback],
				"API · " + (rule.api ? sourceNames[sources.api] : "宿主默认"),
				"宿主重试 · " + (rule.task === "importVision" ? "视觉导入禁止换供应商" : sourceNames[sources.hostFallback])
			].filter(Boolean).join("，");
			const chain = ({ rule: r, apiChain, strictApiChain, subscription, imageSubscription }) => {
				const video = r.feature === "videoWatch";
				if (r.route === "off" || (video && r.route === "siwc" && !bg.enabled))
					return video ? "只取抽样材料" : "停用模型";
				const useSub = bg.enabled && r.eligible && r.route === "siwc";
				const list = apiChain ?? [r.api ?? data.hostDefault].filter(Boolean);
				const order = targets => targets.map(x => (x.from === "host" ? "宿主默认 " : "API ") +
					[x.provider, x.model, x.reasoningEffort].filter(Boolean).join(" / ")).join(" → ") || "没有可用的普通 API";
				const apiOrder = strictApiChain && order(strictApiChain) !== order(list)
					? "常规请求 " + order(list) + "。严格看图 " + order(strictApiChain) : order(list);
				if (!useSub) return apiOrder;
				const fallback = r.fallback === "none" ? (video ? "只取抽样材料" : "停止") : apiOrder;
				const selected = result => result?.missingPreference ? "未设置订阅偏好" : result?.unsupported ? "目录不支持"
					: result?.model ? [result.model, result.reasoningEffort].filter(Boolean).join(" / ") : "待核对目录";
				const normal = selected(subscription);
				const targets = imageSubscription && selected(imageSubscription) !== normal ?
					"文本 " + normal + "，看图 " + selected(imageSubscription) : normal;
				return "本人订阅 " + r.model + " / " + r.reasoningEffort + "（" + targets + "） → " + fallback;
			};
			const lastText = ({ call, last }) => {
				if (!call && !last) return "暂无实际请求";
				const m = call ?? last;
				const state = { requested: "请求中", success: "返回正文", failed: "未取得有效正文", cancelled: "已取消" }[m.status];
				const tier = { primary: "首选", fallback: "任务备用", host: "宿主回退" }[m.tier];
				return [ui.localTime(m.at, "full"), m.route === "siwc" ? "本人订阅" : "普通 API", tier,
					m.route === "api" && m.provider, m.model, m.reasoningEffort, state ?? (m.failed ? "未取得有效正文" : "返回正文"),
					m.reason].filter(Boolean).join(" · ");
			};
			async function save(patch) {
				if (busy) return;
				setBusy(true);
				try {
					const r = await api("POST", "/models/config", { ...patch, expected: bg.revision });
					if (!r?.ok) notify(r?.error ?? "未保存");
					await load();
				} finally { setBusy(false); }
			}
			const patch = values => save({ backgroundModels: { [group]: item ? { [item.id]: values } : values } });
			const option = (id, label) => h("option", { key: id, value: id }, label);
			const select = (label, value, onChange, choices) => Select({
				value: value ?? "", "aria-label": label, disabled: busy, onChange: e => onChange(e.target.value)
			}, ...choices.map(([id, name]) => option(id, name)));
			const field = (key, title, entries, parse = v => v) => {
				const effective = local[key] == null && entries.find(([v]) => v === String(rule?.[key]))?.[1];
				return Row({ title, key }, select(title, local[key], v => patch({ [key]: v ? parse(v) : null }),
					[["", effective ? "继承 · " + effective : "继承"], ...entries]));
			};
			const amount = (key, title, value, hint) => Row({ title, key, hint }, Input({
				key: group + (item?.id ?? "") + bg.revision, type: "number", min: 1, max: 2147483647, step: 1,
				"aria-label": title, disabled: busy, placeholder: value ?? "继承", defaultValue: local[key] ?? "",
				onBlur: e => {
					const input = e.target, n = input.value === "" ? null : Number(input.value);
					if (n === (local[key] ?? null)) return;
					if (n !== null && (!Number.isInteger(n) || n <= 0 || n > 2147483647)) {
						input.value = local[key] ?? ""; notify("请输入正整数，留空可继承"); return;
					}
					patch({ [key]: n });
				}
			}));
			const aliases = [["astra", "Astra 系列"], ["sol", "Sol 系列"], ["preferred", "跟随订阅偏好"]];
			for (const { id } of bg.catalog) aliases.push([id, id]);
			if (local.model && !aliases.some(([id]) => id === local.model)) aliases.push([local.model, local.model]);
			const levels = (items, current) => [...new Set([...items, current].filter(Boolean))].map(id => [id, id]);
			const apiId = a => a ? a.provider + SEP + a.model : "";
			const apis = [["", !local.api && rule ? "继承 · " + (ordinary?.model ?? "宿主默认") : "继承"]];
			for (const p of data.providers) for (const m of p.models ?? []) apis.push([p.id + SEP + m.id, p.name + " / " + m.id]);
			if (local.api && !apis.some(([id]) => id === apiId(local.api))) apis.push([apiId(local.api), local.api.model + "（当前不可用）"]);
			const meta = data.providers.find(p => p.id === local.api?.provider)?.models?.find(m => m.id === local.api.model);
			const efforts = bg.catalog.find(m => m.id === (local.model ?? rule?.model))?.reasoningEfforts ?? ["low", "medium", "high", "xhigh", "max"];
			const tasks = bg.tasks.filter(t => t.rule.feature === feature);
			const cap = local.maxTokens;
			return Group({ title: "后台任务分流", className: "fs-model-routes", aside: Muted("预设 → 全局 → 功能基础 API → 功能 → 任务") },
				Row({ title: "允许本人后台使用订阅", hint: "仅限已核实的本人材料和自主任务。群聊、好友、导入、第三方回复仍走普通 API。",
					meta: bg.enabled && !bg.available ? "订阅当前未就绪，将按各任务的回退设置处理" : null },
					h(Switch, { label: "允许本人后台使用订阅", checked: bg.enabled, disabled: busy, onChange: v => save({ backgroundSiwc: v }) })),
				Row({ title: "编辑范围" }, h("div", { className: "fs-model-pair" },
					select("选择功能", feature, v => { setFeature(v); setTask(""); }, [["", "全局默认"], ...bg.features.map(f => [f.id, f.label])]),
					tasks.length ? select("选择任务", task, setTask, [["", "整个功能"], ...tasks.map(t => [t.id, t.label])]) : null)),
				Row({ title: status, hint: item && chain(item),
					meta: counts ? "近 7 天 · 订阅成功 " + counts.siwc + " · API 调用 " + counts.api + " · 失败 " + counts.failed : null },
					Button({ disabled: busy || !hasSettings, onClick: () => patch(null) }, "重置本层")),
				item && Row({ title: task ? "任务配置来源" : "功能配置来源", hint: sourceText(item),
					meta: "最近回执 · " + lastText(item) }, Button({ variant: "ghost", disabled: busy, onClick: load }, "刷新记录")),
				h("details", { className: "fs-more" }, h("summary", null, "全部任务的回退顺序与最近回执"),
					h("p", { className: "fs-caption" }, "顺序按配置列出。订阅系列和偏好在调用时匹配目录。非本人材料跳过订阅，严格看图不更换 API 供应商。每个任务保留最近一次实际请求，已完成的记录可跨重启查看。"),
					...bg.tasks.map(t => Row({ key: t.id, title: t.label, hint: chain(t), meta: lastText(t) },
						Button({ variant: "ghost", onClick: () => { setFeature(t.rule.feature); setTask(t.id); } }, "查看设置")))),
				field("route", "调用方式", [...(allowed ? [["siwc", "本人优先订阅"]] : []), ["api", "普通 API"], ["off", "停用模型"]]),
				allowed ? field("model", "订阅模型", aliases) : null,
				allowed ? field("reasoningEffort", "订阅思考档位", [["default", "模型默认"], ...levels(efforts, local.reasoningEffort).filter(([v]) => v !== "default")]) : null,
				allowed ? field("cache", "静态前缀缓存", [["true", "按任务复用"], ["false", "关闭"]], v => v === "true") : null,
				allowed ? field("fallback", "订阅不可用时", [["api", "回退到普通 API"], ["none", unavailable]]) : null,
				Row({ title: "指定普通 API", hint: watcher ? "选择普通 API 或允许回退后，分镜和台词可能另行计费" : "也用于非本人材料和订阅回退" },
					select("指定普通 API", apiId(local.api), value => {
						const [provider, model] = value.split(SEP);
						patch({ api: provider ? { provider, model } : null });
					}, apis)),
				local.api && meta?.reasoningEfforts?.length ? Row({ title: "API 思考档位" },
					select("API 思考档位", local.api.reasoningEffort, v => patch({ api: { ...local.api, reasoningEffort: v || null } }),
						[["", "模型默认"], ...levels(meta.reasoningEfforts, local.api.reasoningEffort)])) : null,
				Row({ title: "重试和输出额度", meta: rule ? (rule.hostFallback && rule.task !== "importVision" ? "可换宿主默认" : "不换宿主") + " · " +
					(rule.maxTokens === "auto" ? "自动放宽至 " + rule.retryTokens + " 后可省略上限" : rule.maxTokens === "uncapped" ? "省略输出上限" : "固定 " + rule.maxTokens) : null },
					Button({ "aria-expanded": expanded, onClick: () => setExpanded(!expanded) }, expanded ? "收起" : "调整")),
				expanded ? h(react.Fragment, null,
					allowed ? amount("timeoutMs", "订阅超时（毫秒）", rule?.timeoutMs ?? 120000) : null,
					field("hostFallback", "普通 API 失败时", [["true", "重试宿主默认模型"], ["false", "停止"]], v => v === "true"),
					Row({ title: "API 输出上限", hint: "省略上限后仍受宿主和模型自身限制" },
						select("API 输出上限", typeof cap === "number" ? "fixed" : cap, v => patch({ maxTokens: v === "fixed" ? 1500 : v || null }),
							[["", "继承"], ["auto", "自动放宽"], ["uncapped", "省略上限"], ["fixed", "固定额度"]])),
					typeof cap === "number" ? amount("maxTokens", "固定输出额度") : null,
					amount("retryTokens", "自动重试额度", rule?.retryTokens ?? 8000)) : null);
		}

		/** 按功能选模型 */
		function FeatureModels({ data, api, notify, load, ui }) {
			const { h, Group, Row, Select, Muted, State } = ui;
			const providers = data.providers ?? [];
			const host = data.hostDefault;
			const [busy,setBusy] = react.useState(false);
			async function pick(feature, selection) {
				if (busy) return;
				setBusy(true);
				try {
					const r = await api("POST", "/models/config", { models: { [feature]:selection } });
					if (r?.ok) { await load(); notify("已保存"); } else notify(r?.error ?? "保存失败");
				} finally { setBusy(false); }
			}
			const providerName = (id) => providers.find((p) => p.id === id)?.name ?? id;
			const options = (sel) => {
				const opts = [h("option", { key: "", value: "" }, "继承全局 API")];
				for (const p of providers) {
					opts.push(h("optgroup", { key: p.id, label: p.name }, (p.models ?? []).map((m) => h("option", { key: m.id, value: `${p.id}${SEP}${m.id}` }, m.name || m.id))));
				}
				if (sel && !providers.some((p) => p.id === sel.provider && (p.models ?? []).some((m) => m.id === sel.model))) {
					opts.push(h("option", { key: "__missing", value: `${sel.provider}${SEP}${sel.model}` }, `${sel.model}（现在找不到）`));
				}
				return opts;
			};
			return Group({ title: "普通 API 基础选择", className: "fs-model-routes", aside: host ? Muted(`DSH 默认：${providerName(host.provider)} · ${host.model}`) : null },
				providers.length === 0 && !host ? Row({ title: "可用模型" }, State("warning", "DSH 里还没配模型")) : null,
				data.lastError ? Row({ title: "上次调用" }, State("error", data.lastError)) : null,
				...(data.features ?? []).map(f => {
					const s = f.selection;
					const overridden = !!data.background?.policy?.features?.[f.id]?.api;
					const meta = providers.find(p => p.id === s?.provider)?.models?.find(m => m.id === s.model);
					const efforts = meta?.reasoningEfforts ?? [];
					const labels = { off:"关闭", low:"低", medium:"中", high:"高", xhigh:"超高", max:"最大" };
					const def = meta?.defaultReasoningEffort ? "默认（" + (labels[meta.defaultReasoningEffort] || meta.defaultReasoningEffort) + "）" : "默认思考";
					return h(react.Fragment, { key:f.id }, Row({ title:f.label, meta:overridden ? "后台功能规则已指定 API" : f.resolved ? [f.resolved.provider, f.resolved.model].filter(Boolean).join(" / ") : "没有可用的模型" },
						h("div", { className:"fs-model-pair" },
							Select({ value:s ? s.provider + SEP + s.model : "", "aria-label":f.label, disabled:busy || overridden, onChange:e => {
								const [provider,model] = e.target.value.split(SEP);
								pick(f.id, provider ? {provider,model} : null);
							} }, ...options(s)),
							s && efforts.length ? Select({ value:s.reasoningEffort ?? "", "aria-label":f.label+"的思考强度", disabled:busy || overridden,
								onChange:e=>pick(f.id,{...s,reasoningEffort:e.target.value || null}) },
								h("option", { value:"" }, def),
								...efforts.map(v=>h("option",{key:v,value:v},labels[v] || v))) : null)));
				}));
		}

		/** 用量 / 估算花费；按模型填单价 */
		function Usage({ data, api, notify, load, ui }) {
			const { h, Group, Row, Seg, Muted, Num, Empty, Tag } = ui;
			const [range, setRange] = react.useState("7");
			const [prices, setPrices] = react.useState(() => ({ ...(data.prices ?? {}) }));
			const u = range === "7" ? data.usage7 : data.usage30;
			if (!u) return null;
			const labels = Object.fromEntries((data.features ?? []).map((f) => [f.id, f.label]));
			const features = Object.entries(u.byFeature ?? {}).sort((a, b) => b[1].calls - a[1].calls);
			const models = Object.entries(u.byModel ?? {}).sort((a, b) => (b[1].in + b[1].out) - (a[1].in + a[1].out));
			const estimated = features.some(([, f]) => (f.estimated ?? 0) > 0);
			const anyPrice = models.some(([m]) => prices[m]);
			async function savePrice(model) {
				const p = prices[model] ?? {};
				const r = await api("POST", "/models/config", { prices: { [model]: (Number(p.in) || 0) === 0 && (Number(p.out) || 0) === 0 ? null : { in: Number(p.in) || 0, out: Number(p.out) || 0 } } });
				if (r?.ok) load(); else notify(r?.error ?? "保存失败");
			}
			const priceInput = (model, k, label) => Num({ min: 0, step: 0.1, value: prices[model]?.[k] ?? "", placeholder: label, "aria-label": `${model} ${label}单价`,
				onChange: (e) => setPrices((all) => ({ ...all, [model]: { ...(all[model] ?? {}), [k]: e.target.value } })), onBlur: () => savePrice(model) });
			const t = u.total ?? { calls: 0, in: 0, out: 0, cost: 0 };
			return h(react.Fragment, null,
				Group({ title: "用量", aside: h(Seg, { label: "时间范围", value: range, onChange: setRange, options: [{ value: "7", label: "7 天" }, { value: "30", label: "30 天" }] }) },
					Row({ title: "合计", meta: estimated ? "有的模型没报用量，按字数估的" : undefined },
						Muted(`${t.calls} 次 · 输入 ${fmtTok(t.in)} · 输出 ${fmtTok(t.out)} token`), anyPrice ? Tag(`约 ${fmtCost(t.cost)}`, "info") : null),
					features.length === 0 ? Empty("这段时间还没调用过模型") : h("div", { className: "fs-list" }, features.map(([id, f]) => h("div", { className: "fs-item", key: id },
						h("span", { className: "fs-item-main" }, labels[id] ?? id),
						h("span", { className: "fs-item-meta" },
							h("span", null, `${f.calls} 次${f.failed ? `（失败 ${f.failed}）` : ""}`),
							h("span", null, `${fmtTok(f.in + f.out)} token`),
							anyPrice ? h("span", null, fmtCost(f.cost)) : null))))),
				models.length === 0 ? null : Group({ title: "单价", aside: Muted("元 / 百万 token，填了才算花费") },
					h("div", { className: "fs-list" }, models.map(([m, x]) => h("div", { className: "fs-item", key: m },
						h("span", { className: "fs-item-main", title: m }, m),
						h("span", { className: "fs-item-meta" },
							h("span", null, `${fmtTok(x.in + x.out)} token`),
							priceInput(m, "in", "输入"), priceInput(m, "out", "输出"),
							h("span", null, fmtCost(x.cost))))))));
		}

		// The server owns endpoint policy. Reject obvious typos and embedded credentials before posting.
		function webAddress(value, service = false) {
			if (!/^https?:\/\/[^@\s?#]+$/i.test(value)) return false;
			try {
				const url = new URL(value);
				if (url.port === "0") return false;
				return !service || url.protocol === "https:" ||
					/^(localhost|127\.0\.0\.1|\[::1\]|(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+)$/.test(url.hostname);
			} catch { return false; }
		}

		function WebSearch({ w, api, notify, load, saved, ui }) {
			const { h, Group, Row, Muted, State, Select, Secret, Input, Button, Seg, Tag } = ui;
			const [edits, setEdits] = react.useState({});
			const [busy, setBusy] = react.useState("");
			const [result, setResult] = react.useState(null);
			const form = { ...w, ...edits };
			const provider = id => w.providers.find(p => p.id === id);
			const { primary, secondary } = form;
			const edit = fields => {
				if (busy) return;
				setResult(null);
				setEdits({ ...edits, ...fields });
			};
			function order(first, second) {
				// Drafts follow a service when swapping. Drop all fields of a deselected service, especially its key.
				const engines = Object.fromEntries(Object.entries(edits.engines ?? {}).filter(([id]) => id === first || id === second));
				edit({ primary: first, secondary: first ? second : "", engines });
			}
			function choose(first, id) {
				if (id && id === (first ? secondary : primary)) {
					if (secondary) order(secondary, primary);
				} else if (first) order(id, id ? secondary : "");
				else if (primary) order(primary, id);
			}

			const body = {}, web = {}, engines = {};
			let error, total = 0;
			if (primary !== w.primary || secondary !== w.secondary) Object.assign(web, { primary, secondary });
			if (form.sessionAllow !== w.sessionAllow) body.sessionAllow = form.sessionAllow;
			function number(base, values, patch, update, key, label, min, max) {
				const optional = key === "limit";
				const value = String(values[key] ?? "");
				const n = optional && value === "" ? null : Number(value);
				const invalid = n !== null && (!/^\d+$/.test(value) || n < min || n > max);
				if (invalid) error ??= label + "请填 " + min + "–" + max + " 的整数" + (optional ? "，留空不限" : "");
				if (n !== base[key]) patch[key] = n;
				return Input({ value, className: "num", inputMode: "numeric", placeholder: optional ? "不限" : "",
					"data-web-field": key, "aria-label": label, "aria-invalid": invalid, disabled: !!busy, onChange: e => update({ [key]: e.target.value }) });
			}
			const keyValue = draft => draft?.clearKey ? "" : draft?.apiKey?.trim() || undefined;
			function secret(name, current, draft, update, key) {
				const title = name ? "API Key" : "Bearer Key（选填）";
				const label = name ? name + " " + title : title;
				const value = draft.apiKey ?? "";
				return h("div", { className: "fs-web-secret", "data-web-field": "key" },
					h("div", { className: "fs-web-line" }, Muted(title + (current?.hasApiKey && !draft.clearKey ? " · 留空保留" : "")),
						current?.hasApiKey && !value.trim() ? Button({ variant: "ghost", disabled: !!busy, "data-web-action": "clear",
							onClick: () => update({ clearKey: !draft.clearKey }) }, draft.clearKey ? "取消清除" : "清除密钥") : null),
					h(Secret, { key, label, value, disabled: !!busy || draft.clearKey,
						placeholder: draft.clearKey ? "保存后清除密钥" : current?.hasApiKey ? current.apiKeyMasked : "未填写",
						onChange: e => update({ apiKey: e.target.value }) }));
			}

			const limits = [];
			function slot(first) {
				const name = first ? "第一优先" : "第二优先";
				const id = first ? primary : secondary;
				const p = provider(id);
				const draft = edits.engines?.[id] ?? {};
				const update = fields => edit({ engines: { ...edits.engines, [id]: { ...draft, ...fields } } });
				const select = Select({ value: id, "aria-label": name, disabled: !!busy || (!first && !primary),
					onChange: e => choose(first, e.target.value) },
					h("option", { value: "" }, first ? "关闭搜索" : "不回退"),
					...w.providers.map(item => h("option", { key: item.id, value: item.id,
						disabled: !first && !secondary && item.id === primary }, item.label)));
				const attrs = { className: "fs-web-slot", "data-web-slot": first ? "primary" : "secondary", "data-web-engine": id };
				if (!p) return h("div", attrs, h("b", null, name), select);

				const values = { ...p, ...draft }, patch = {};
				const apiKey = keyValue(draft);
				if (p.needsKey && apiKey !== undefined) patch.apiKey = apiKey;
				const address = p.needsBaseURL && p.label + " 地址";
				if (address && values.baseURL.trim() !== p.baseURL) {
					patch.baseURL = values.baseURL.trim();
					if (patch.baseURL && !webAddress(patch.baseURL)) error ??= address + "须为 HTTP(S) 地址，不能包含账号、参数或片段";
				}
				const timeout = id !== "host" || !!secondary;
				const max = p.needsKey || p.needsBaseURL ? 45 : 25;
				if (timeout) total += Number(values.seconds);
				limits.push(Row({ key: id, title: p.label },
					h("span", { className: "fs-web-field", "data-web-engine": id }, Muted("每日上限"),
						number(p, values, patch, update, "limit", p.label + " 每日上限", 0, 500)),
					timeout ? h("span", { className: "fs-web-field", "data-web-engine": id }, Muted("超时"),
						number(p, values, patch, update, "seconds", p.label + " 超时秒数", 1, max), Muted("秒")) : null));
				if (Object.keys(patch).length) engines[id] = patch;

				const cap = values.limit === "" || values.limit == null ? null : Number(values.limit);
				const status = patch.apiKey !== undefined || patch.baseURL !== undefined ? State("idle", "待保存")
					: p.ready == null ? State("idle", "待确认") : p.ready ? State("done", p.needsKey || p.needsBaseURL ? "已配置" : "已接入") : State("warning", "未接入");
				const exhausted = cap != null && p.usedToday >= cap;
				return h("div", attrs,
					h("div", { className: "fs-web-line" }, h("b", null, name), status),
					select,
					h("div", { className: "fs-web-line", "data-web-field": "usage" },
						h("span", null, "今日 " + p.usedToday + (cap > 0 ? " / " + cap : "") + " 次"),
						exhausted ? State("warning", cap === 0 ? "已禁用" : "已用完") : cap == null ? Muted("不限") : null),
					p.needsKey ? secret(p.label, p, draft, update, id) : null,
					address ? h("label", null, Muted(address),
						Input({ value: values.baseURL, "aria-label": address, "data-web-field": "baseURL", disabled: !!busy,
							placeholder: "http://127.0.0.1:8080", onChange: e => update({ baseURL: e.target.value }) })) : null,
					!p.ready && p.hint ? h("span", { className: "fs-visible-hint" }, p.hint) : null);
			}
			const slots = h("div", { className: "fs-web-slots" }, slot(true), slot(false));
			if (Object.keys(engines).length) web.engines = engines;
			if (total > 55) error ??= "两项超时合计不能超过 55 秒，请调整「每日上限与超时」";

			const fetch = { ...w.fetch, ...edits.fetch };
			const { mode } = fetch;
			const service = mode === "extract" || mode === "remote" || mode === "loader";
			const local = "http://127.0.0.1:8039/";
			const example = { extract: local + "extract", loader: local, remote: "https://example.com/read" };
			function selectFetch(next) {
				let address = fetch.url;
				if (!address || address === local || address === local + "extract") {
					if (next === "loader" || next === "extract") address = example[next];
					if (next === "remote") address = "";
				}
				edit({ fetch: { mode: next, url: address } });
			}
			const url = fetch.url.trim();
			const changedTarget = mode !== w.fetch.mode || (service && url !== w.fetch.url);
			const invalidURL = service && !webAddress(url, true);
			if (invalidURL) error ??= "请填写本机或局域网 HTTP(S) 地址，云端请用 HTTPS。不能包含账号、参数或片段。";
			// Bind new credentials to the displayed destination even if a different tab has changed the address.
			const apiKey = keyValue(edits.fetch);
			if (changedTarget) web.fetch = service ? { mode, url } : { mode };
			if (service && apiKey !== undefined) web.fetch = { mode, url, apiKey };
			const fetchKey = service && secret("", changedTarget ? null : w.fetch, edits.fetch ?? {},
				fields => edit({ fetch: { ...edits.fetch, ...fields } }), mode + ":" + url);
			const videoURL = (form.videoSummarizerURL ?? "").trim();
			if (videoURL !== (w.videoSummarizerURL ?? "")) {
				web.videoSummarizerURL = videoURL;
				if (videoURL && !webAddress(videoURL)) error ??= "视频分镜服务须为 HTTP(S) 地址，不能包含账号、参数或片段";
			}
			const size = number(w, form, web, edit, "localVideoMaxMiB", "本地视频最大体积", 1, 256);
			const duration = number(w, form, web, edit, "localVideoMaxSeconds", "本地视频最长抽帧", 1, 1800);
			if (Object.keys(web).length) body.web = web;
			const dirty = !!error || !!body.web || !!body.sessionAllow;
			async function save() {
				if (busy || !dirty || error) return;
				setBusy("save");
				try {
					const r = await api("POST", "/models/config", body);
					if (!r?.ok || !r.web) return notify(r?.error ?? "保存失败，请刷新后重试");
					saved(r.web);
					setEdits({});
					notify("联网设置已保存");
				} finally { setBusy(""); }
			}
			const canTest = !dirty && primary && [provider(primary), provider(secondary)]
				.some(p => p && p.ready !== false && (p.limit == null || p.usedToday < p.limit));
			async function refresh(test = false) {
				if (busy || dirty || (test && !canTest)) return;
				setEdits({});
				setResult(null);
				setBusy(test ? "test" : "refresh");
				try {
					if (test) {
						const r = await api("POST", "/web/test", { query: "今天有什么新闻" });
						const reasons = { disabled: "已禁用", quota: "额度用完", limited: "限流中", unavailable: "未接入",
							timeout: "超时", failed: "调用失败", empty: "无结果", "links-only": "只有链接" };
						const skipped = (r?.attempts ?? []).filter(a => a.id !== r.provider)
							.map(a => (provider(a.id)?.label ?? a.id) + " " + (reasons[a.status] ?? "不可用"));
						const hit = r?.ok ? (provider(r.provider)?.label ?? r.provider) + " · 搜到 " + r.count + " 条 · " +
							(r.latencyMs / 1000).toFixed(1) + " 秒" + (r.results?.[0]?.title ? " · " + r.results[0].title : "") : null;
						setResult([...skipped, hit].filter(Boolean).join(" → ") || r?.error || "搜索失败");
					}
					// A failed request can also consume quota.
					const state = await load();
					if (!state?.ok) notify(state?.error ?? "用量刷新失败");
				} finally { setBusy(""); }
			}

			const pathHint = !primary ? "搜索已关闭，网页读取仍可单独设置。" : secondary ?
				"首选失败、超时、额度用完或没有有效结果时，用原关键词查询第二项一次。" : "第二优先留空时，只查询第一项。";
			const fetchHint = {
				off: primary ? "只看搜索摘要，不打开网页。" : "不打开网页。",
				http: "直接打开指定网址，读取网页正文。",
				extract: "先读取网页，再将网址和网页 HTML 发给提取服务。",
				remote: "仅把网址发给代读服务，发送 url，读取返回的 text。",
				loader: "由兼容 Open WebUI 的服务打开网页。只发送网址列表，读取返回的 page_content。"
			};
			return Group({ title: "联网搜索", className: "fs-model-routes fs-web", aside:
				h("div", { className: "fs-group-aside" },
					secondary ? Button({ variant: "ghost", disabled: !!busy, "data-web-action": "swap",
						onClick: () => order(secondary, primary) }, "交换顺序") : null,
					Button({ variant: "ghost", "data-web-action": "refresh", disabled: !!busy || dirty,
						onClick: () => refresh() }, busy === "refresh" ? "刷新中" : "刷新用量")) },
				slots,
				h("p", { className: "fs-caption" }, pathHint),
				primary ? h("details", { "data-web-section": "limits" },
					h("summary", null, "每日上限与超时"),
					h("p", { className: "fs-caption" }, "上限留空不限，0 禁用。每次实际调用分别计次。", secondary ? "两项超时合计最多 55 秒。" : ""),
					...limits) : null,
				primary ? Row({ title: "测试搜索", hint: dirty ? "保存或撤销修改后可测试。" : !canTest ? "暂无可用服务，请检查接入和剩余额度。"
					: "按已保存的顺序搜索「今天有什么新闻」，计入今日用量，服务商可能收费。",
					meta: result ? h("span", { role: "status", "data-web-field": "result" }, result) : null },
					Button({ "data-web-action": "test", disabled: !!busy || !canTest, onClick: () => refresh(true) },
						busy === "test" ? "搜索中" : "测一次")) : null,
				h("div", { "data-web-section": "fetch" },
					Row({ title: h("span", { className: "fs-group-note-title" }, "网页读取（Fetch）", Tag("仅主人对话", "outline")), hint: fetchHint[mode] },
						Select({ value: mode, "aria-label": "网页读取方式", disabled: !!busy,
							onChange: e => selectFetch(e.target.value) },
							h("option", { value: "off" }, "关闭"), h("option", { value: "http" }, "直接读取"),
							h("option", { value: "extract" }, "正文提取"), h("option", { value: "loader" }, "Open WebUI 代读"),
							h("option", { value: "remote" }, "服务代读"))),
					service && !fetch.extractAvailable ? h("p", { className: "fs-warn" }, "正文服务插件未启用。可以先保存设置，启用后才能调用。") :
						mode !== "off" && !fetch.available ? h("p", { className: "fs-warn" }, "当前网关暂不支持网页读取。") : null,
					service ? Row({ title: mode === "extract" ? "网页正文提取地址" : "网页代读服务地址", stack: true,
						hint: "本机或局域网可用 HTTP(S)，云端请用 HTTPS。仅填写可信地址，不带账号、参数或片段。" +
							(w.fetch.fromEnv ? "当前地址来自环境变量，保存后以面板为准。" : "") },
						Input({ value: fetch.url, "data-web-field": "url", "aria-label": mode === "extract" ? "网页正文提取地址" : "网页代读服务地址",
							placeholder: example[mode], disabled: !!busy, "aria-invalid": invalidURL,
							onChange: e => edit({ fetch: { mode, url: e.target.value } }) }),
						fetchKey,
						mode !== "remote" && url === example[mode] ? Muted("本机 8039 可沿用密钥文件，手填密钥优先。") : null) : null,
					changedTarget && w.fetch.hasApiKey ? h("p", { className: "fs-warn" }, "已更换读取方式或地址，保存时将清除原密钥。") : null),
				h("details", { "data-web-section": "sessions" },
					h("summary", null, "聊天会话能用哪些工具"),
					Row({ title: "聊天工具权限", stack: true,
						hint: "主人可用 Web 主会话、QQ 私聊、已验证桌宠和本轮通过声纹验证的房间语音。全放开会扩大其他聊天的权限。B 站主人私信始终禁用工具，所有聊天禁用 run_code。" },
						Seg({ label: "聊天会话能用哪些工具", value: form.sessionAllow, onChange: sessionAllow => edit({ sessionAllow }), options: [
							{ value: "memory", label: "只记忆+上网" }, { value: "master", label: "仅主人放开" }, { value: "all", label: "全放开" }
						] }))),
				h("details", { "data-web-section": "video" },
					h("summary", null, "视频分镜与本地视频"),
					Row({ title: "视频分镜服务地址", stack: true, hint: "留空沿用环境变量或默认地址。当前使用 " + (w.effectiveVideoSummarizerURL || "http://127.0.0.1:8016") },
						Input({ value: form.videoSummarizerURL ?? "", placeholder: "http://127.0.0.1:8016", "aria-label": "视频分镜服务地址",
							disabled: !!busy, onChange: e => edit({ videoSummarizerURL: e.target.value }) })),
					Row({ title: "本地视频最大体积", hint: "1–256 MiB，默认 32 MiB。" }, size, Muted("MiB")),
					Row({ title: "本地视频最长抽帧", hint: "1–1800 秒，默认 120 秒。" }, duration, Muted("秒"))),
				h("div", { className: "fs-web-save" },
					error ? h("span", { role: "alert", className: "fs-warn" }, error) : dirty ? State("warning", "有未保存的修改") : null,
					dirty ? Button({ variant: "ghost", "data-web-action": "undo", disabled: !!busy, onClick: () => setEdits({}) }, "撤销修改") : null,
					Button({ variant: "primary", "data-web-action": "save", disabled: !!busy || !dirty || !!error, onClick: save }, busy === "save" ? "保存中" : "保存联网设置")));
		}

		function Web({ data, ui, ...props }) {
			const w = data.web;
			if (!w?.fetch || !Array.isArray(w.providers)) return ui.h("div", { className: "fs-notice", role: "alert" }, "请确认网关与面板版本一致，重启网关后刷新联网设置。");
			return ui.h(WebSearch, { w, ui, ...props });
		}

		/** 语音：听 QQ 语音 + 发语音 */
		function ttsHints(baseURL, model, provider) {
			const host = String(baseURL ?? "").toLowerCase();
			const id = String(model ?? "").toLowerCase();
			return {
				ttsVolc: provider === "volcengine" || (!provider && (host.includes("openspeech.bytedance.com") || /^(?:volc[-_]|volcengine|doubao)/.test(id))),
				ttsMini: provider === "minimax" || (!provider && (host.includes("minimax") || /^(?:speech-\d|t2a_)/.test(id)))
			};
		}
		function Voice({ api, notify, ui, personaName }) {
			const { h, Group, Row, Switch, Input, Secret, Seg, Select, Num, Muted, State, Button } = ui;
			const [v, load] = useLoad(api, "/voice/state");
			const [busy, setBusy] = react.useState(false);
			const [say, setSay] = react.useState(personaName ? `你好呀，我是${personaName}。` : "你好呀，今天过得怎么样？");
			const { form, patch, commit, clear, saving } = ui.useFieldEdits({
				enabled: v?.enabled === true, speak: v?.speak, sttBaseURL: v?.stt?.baseURL ?? "", sttApiKey: "",
				ttsBaseURL: v?.tts?.baseURL ?? "", ttsApiKey: "",
				sttModel: v?.sttModel, ttsModel: v?.ttsModel, ttsVoice: v?.ttsVoice, ttsPerDay: v?.ttsPerDay,
				sttPerDay: v?.sttPerDay, maxChars: v?.maxChars, timeoutSec: v?.timeoutSec, sttProvider: v?.sttProvider ?? "",
				ttsProvider: v?.ttsProvider ?? "", volcAppId: v?.volcAppId ?? "", volcCluster: v?.volcCluster ?? "", volcResourceId: v?.volcResourceId ?? "",
				stepExpressive: v?.stepExpressive === true, roomAllowRemoteStt: v?.roomAllowRemoteStt === true, ttsSpeed: v?.ttsSpeed ?? 1, ttsVolume: v?.ttsVolume ?? 1,
				stepBaseInstruction: v?.stepBaseInstruction ?? "",
				pronunciationMapText: Array.isArray(v?.pronunciationMap) ? v.pronunciationMap.join("\n") : ""
			}, "/voice/config", load, notify);
			if (v?.error) return h("div", { className: "fs-notice", role: "alert" }, "语音设置读取失败", Button({ onClick: load }, "重试"));
			if (!v) return ui.Empty("读取语音配置…");
			const stt = v.stt ?? {};
			const tts = v.tts ?? {};
			// 选了火山，或者没选但地址 / 模型看着像火山，就把火山的几行露出来
			const { ttsVolc, ttsMini } = ttsHints(form.ttsBaseURL || tts.effectiveBaseURL, form.ttsModel || v.ttsModel, form.ttsProvider);
			// 火山新版控制台只给 API Key（没有 AppID）→ V3；填了 AppID 才是老版 AppID + Token
			const volcV3 = String(form.volcAppId ?? "").trim() === "";
			// 听那边同理：选了就看选的，没选就按地址 / 模型猜（跟服务端 voice.js 的判定保持一致）
			const sttSrc = (form.sttBaseURL || stt.effectiveBaseURL || "") + " " + (form.sttModel || v.sttModel || "");
			const sttDash = form.sttProvider === "dashscope" || (form.sttProvider === "" && /dashscope|maas\.aliyuncs/i.test(sttSrc) || (form.sttProvider === "" && /qwen[\d.]*-asr|paraformer/i.test(form.sttModel || v.sttModel || "")));
			const sttMini = form.sttProvider === "minimax" || (form.sttProvider === "" && /minimax/i.test(form.sttBaseURL || stt.effectiveBaseURL || ""));
			const ttsQwen = form.ttsProvider === "qwentts" || (form.ttsProvider === "" && /^qwen3?-tts\b/i.test(form.ttsModel || v.ttsModel || ""));
			const ttsStep = form.ttsProvider === "stepfun" || (form.ttsProvider === "" && (/stepfun/i.test(form.ttsBaseURL || tts.effectiveBaseURL || "") || /^step(?:audio|[-_]tts)/i.test(form.ttsModel || v.ttsModel || "")));
			const ttsStepExpressive = ttsStep && /^stepaudio-(?:2\.5|[3-9](?:\.\d+)?)-tts(?:-[a-z0-9._-]+)?$/i.test(String(form.ttsModel || v.ttsModel || "").trim());
			function amount(key, label, min, max, step = 1) {
				return Num({ min, max, step, value: form[key] ?? "", "aria-label": label,
					inputMode: step < 1 ? "decimal" : "numeric", onChange: e => patch({ [key]: e.target.value }),
					onBlur: () => {
						const n = Number(form[key]);
						if (form[key] === "" || !Number.isFinite(n) || n < min || n > max || (step === 1 && !Number.isInteger(n))) {
							clear(key, form[key]);
							return notify(`${label}需在 ${min}–${max} 之间`);
						}
						commit(key, n);
					}
				});
			}
			async function test() {
				setBusy(true);
				const r = await api("POST", "/voice/test", { text: say });
				setBusy(false);
				if (!r?.ok) { notify(r?.error ?? "试听失败"); return; }
				try { await new Audio(`data:${r.mediaType};base64,${r.base64}`).play(); } catch { notify("浏览器没能播放"); }
				load();
			}
			const field = (k, props) => Input({ value: form[k] ?? "", onChange: (e) => patch({ [k]: e.target.value }), onBlur: () => commit(k, form[k]), ...props });
			const keyHint = (x) => (x.hasOwnKey ? x.keyMasked : x.keyFrom === "shared" ? `沿用公用的 key（${v.apiKeyMasked}）` : x.keyFrom === "embedding" ? "沿用记忆检索的 key" : "sk-…");
			const keyField = (k, x, label) => h(Secret, { label, value: form[k], placeholder: keyHint(x), onChange: (e) => patch({ [k]: e.target.value }), onBlur: () => { if (form[k]?.trim()) commit(k, form[k]); else clear(k, form[k]); } });
			const provider = (field, label, options) => Select({
				value: form[field], "aria-label": label,
				onChange: e => commit(field, e.target.value)
			}, ...options.map(({ value, label }) => h("option", { key: value, value }, label)));
			const sideState = (x, left) => (!v.enabled ? null : !x.ready ? State("warning", "配置待检查") :
				left > 0 ? State("done", `今天还能 ${left} 条`) : State("warning", "今日额度已用完"));
			const status = !v.enabled ? null : !stt.ready && !tts.ready ? State("warning", "配置待检查") : v.lastError ? State("error", "最近一次语音操作失败") : null;
			const on = form.enabled;
			return h(react.Fragment, null,
				Group({ title: "识别与合成" },
					Row({ title: "语音", hint: "可分别配置听和说。房间唤醒、验声和续聊参数见「房间语音」。" }, status, h(Switch, { label: "语音", checked: on, onChange: (x) => commit("enabled", x) })),
					on ? Row({ title: "什么时候发语音" }, h(Seg, { label: "什么时候发语音", value: form.speak, options: SPEAK, onChange: (x) => commit("speak", x) })) : null),
				on ? Group({ title: "听（语音转文字）", aside: sideState(stt, v.sttLeft) },
					Row({ title: "服务商", desc: "百炼和 MiniMax 各有专用识别接口。" }, provider("sttProvider", "听的服务商", STT_PROVIDERS)),
					Row({ title: "接口地址", desc: sttDash ? "阿里百炼填 https://dashscope.aliyuncs.com/compatible-mode/v1" : sttMini ? "MiniMax 填 https://api.minimax.cn/v1" : "" }, field("sttBaseURL", { placeholder: stt.effectiveBaseURL || "https://api.siliconflow.cn/v1", "aria-label": "听的接口地址" })),
					Row({ title: "API Key" }, keyField("sttApiKey", stt, "听的 API Key")),
					Row({ title: "模型", desc: sttDash ? "百炼用 qwen3-asr-flash" : sttMini ? "MiniMax 用 asr-1.0" : "" }, field("sttModel", { "aria-label": "听的模型" })),
					Row({ title: "每天最多" }, amount("sttPerDay", "每天最多听", 0, 2000), Muted("条")),
					Row({ title: "房间允许非本机转写", hint: "关闭时放行任意本机回环端口（127.0.0.1 / localhost）；打开后房间语音与 PTT 也可使用上面配置的局域网或云端转写。" },
						h(Switch, { label: "房间允许非本机转写", checked: Boolean(form.roomAllowRemoteStt), onChange: (x) => commit("roomAllowRemoteStt", x) }))) : null,
				on ? Group({ title: "说（文字转语音）", aside: sideState(tts, v.ttsLeft) },
					Row({ title: "服务商", desc: "自动模式按接口和模型识别。火山引擎旧版还需要 AppID。" }, provider("ttsProvider", "说的服务商", TTS_PROVIDERS)),
					Row({ title: "接口地址", desc: ttsStep ? "阶跃星辰填 https://api.stepfun.com/v1（先用 WS 合成，开始朗读前遇到连接故障可切换一次 HTTP。QQ 发送整段，桌宠和房间可流式播放）" : ttsQwen ? "请先自行启动本地 Qwen TTS 服务，默认地址为 http://127.0.0.1:17744/v1。自动注册音色时会向此地址发送参考录音和对应文本。" : ttsMini ? "MiniMax 填 https://api.minimax.cn/v1" : "小米 MiMo 填它的地址就行，会自动换成 MiMo 的调用方式；火山填 https://openspeech.bytedance.com" }, field("ttsBaseURL", { placeholder: ttsStep ? "https://api.stepfun.com/v1" : ttsQwen ? "http://127.0.0.1:17744/v1" : tts.effectiveBaseURL || "https://api.siliconflow.cn/v1", "aria-label": "说的接口地址" })),
					Row({ title: "API Key", desc: ttsQwen ? "本地服务无需鉴权时可留空。请先核对是否沿用了公用或记忆检索的密钥。" : ttsVolc ? (volcV3 ? "新版控制台给的 API Key" : "老版控制台的 Access Token") : "" }, keyField("ttsApiKey", tts, "说的 API Key")),
					Row({ title: "模型", desc: ttsStep ? "默认 stepaudio-3-tts" : ttsQwen ? "默认 qwen3-tts-0.6b-base-q8" : "" }, field("ttsModel", { "aria-label": "说的模型", placeholder: ttsStep ? "stepaudio-3-tts" : ttsQwen ? "qwen3-tts-0.6b-base-q8" : "" })),
					Row({ title: "音色", desc: ttsStep ? "填阶跃控制台或复刻得到的 voice_id（如 voice-tone-example）" : ttsQwen ? "填写服务已注册或 voices.json 中的音色名。默认用 default，写【语气：俏皮】会切换到 playful。两者都可通过环境变量更名。" : ttsVolc && volcV3 ? "V3 只认 2.0 音色（*_uranus_bigtts）；声音复刻要先在火山开通" : "" }, field("ttsVoice", { "aria-label": "音色", placeholder: ttsStep ? "voice-tone-example" : ttsQwen ? "default" : ttsVolc ? (volcV3 ? "zh_female_shuangkuaisisi_uranus_bigtts" : "zh_female_qingxin") : "" })),
					ttsVolc ? Row({ title: "AppID", desc: "老版控制台（V1）才填；新版留空，走 API Key + V3" }, field("volcAppId", { placeholder: "留空 = 新版 API Key 模式", "aria-label": "火山的 AppID" })) : null,
					ttsVolc && !volcV3 ? Row({ title: "集群", desc: "普通合成填 volcano_tts；声音复刻填 volcano_icl" }, field("volcCluster", { placeholder: "volcano_tts", "aria-label": "火山的集群" })) : null,
					ttsVolc && volcV3 ? Row({ title: "Resource ID", desc: "V3 的模型版本，一般不用改" }, field("volcResourceId", { placeholder: "seed-tts-2.0", "aria-label": "火山的 Resource ID" })) : null,
					ttsStepExpressive ? Row({ title: "语音表达控制", hint: "允许指定语气、轻笑和叹气。适用于 QQ、转到 QQ 的私信、房间语音、桌宠（含共享陪伴）和面板试听。" }, h(Switch, { label: "语音表达控制", checked: Boolean(form.stepExpressive), onChange: (x) => commit("stepExpressive", x) })) : null,
					ttsStep ? Row({ title: "语速", desc: "0.5～2.0，默认 1.0" }, amount("ttsSpeed", "语速", 0.5, 2.0, 0.05), Muted("倍")) : null,
					ttsStep ? Row({ title: "音量", desc: "0.1～2.0，默认 1.0" }, amount("ttsVolume", "音量", 0.1, 2.0, 0.05), Muted("倍")) : null,
					ttsStepExpressive && form.stepExpressive ? Row({ title: "默认语气基调", desc: "可选，用于 StepAudio 表达语音（不进主聊提示词）；留空保持原音色默认" }, field("stepBaseInstruction", { placeholder: "例如：语气温柔自然，略带亲近感", "aria-label": "默认语气基调" })) : null,
					ttsStepExpressive ? Row({ title: "多音字词典", desc: "可选，每行一条「原文/读音」，如 重庆/chong2 qing4（一般留空即可）" }, h("textarea", { className: "fs-input", rows: 2, value: form.pronunciationMapText ?? "", placeholder: "原文/读音（留空则不传）", "aria-label": "多音字词典", onChange: (e) => patch({ pronunciationMapText: e.target.value }), onBlur: () => commit("pronunciationMapText", form.pronunciationMapText, { pronunciationMap: form.pronunciationMapText.split(/\r?\n/).map(x => x.trim()).filter(Boolean) }) })) : null,
					form.speak !== "never" ? Row({ title: "一条语音最多" }, amount("maxChars", "字数", 10, 200), Muted("字")) : null,
					Row({ title: "每天最多" }, amount("ttsPerDay", "每天最多说", 0, 500), Muted("条")),
					Row({ title: "最多等", desc: "长一点的语音合成会超过 20 秒，等不到就白合成一次。听也共用这个上限" }, amount("timeoutSec", "最多等几秒", 5, 300), Muted("秒")),
					tts.ready ? Row({ title: "试听", desc: ttsStepExpressive && form.stepExpressive ? "整句可写【语气：轻声温柔】台词；局部动作可写 <cot text=轻笑>前半句，</cot>后半句。" : ttsQwen ? "日常直接写台词；想切俏皮档可在开头写【语气：俏皮】台词。" : ttsVolc && volcV3 && form.volcResourceId === "seed-icl-2.0" ? "整句可写【语气：轻声】台词；分段可写 <cot text=轻声>台词</cot>。" : undefined }, Input({ value: say, onChange: (e) => setSay(e.target.value), "aria-label": "试听的话" }), Button({ disabled: busy || saving, onClick: test }, busy ? "合成中" : "播放")) : null) : null);
		}

		function ModelsPane(props) {
			return react.createElement(props.section === "voice" ? Voice : ModelsSettings, props);
		}

		function ModelsSettings({ api, notify, ui, section = "models" }) {
			const { h, Empty, Dot } = ui;
			const [data, load, setData] = useLoad(api, "/models/state");
			if (data === null) return Empty(Dot("ongoing"));
			if (data.error) return h("div", { className: "fs-notice", role: "alert" }, h("b", null, "模型状态读不到"), h("span", null, data.error));
			const p = { data, api, notify, load, ui };
			return h(react.Fragment, null,
				section === "models" && data.background ? h(BackgroundModels, p) : null,
				section === "models" ? h(FeatureModels, p) : null,
				section === "usage" ? h(Usage, p) : null,
				section === "web" ? h(Web, { ...p, saved: web => setData(current => ({ ...current, web })) }) : null);
		}

		return { ModelsPane };
	}
});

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
			const load = react.useCallback(async () => { const r = await api("GET", path); if (r?.ok !== false) setData(r); else setData((d) => d ?? { error: r?.error ?? "读取失败" }); }, [api, path]);
			react.useEffect(() => { load(); }, [load]);
			return [data, load];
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

		/** 上网查：DSH 自带的 web_search，或自己填 key 的搜索服务（博查 / Tavily / Brave / SearXNG） */
		function Web({ data, api, notify, load, ui }) {
			const { h, Group, Row, Switch, Num, Muted, State, Select, Secret, Input, Button, Seg } = ui;
			const w = data.web ?? {};
			const providers = w.providers ?? [{ id: "host", label: "DSH 自带" }];
			const cur = providers.find((p) => p.id === (w.provider ?? "host")) ?? providers[0];
			const [perDay, setPerDay] = react.useState(w.perDay ?? 20);
			const [key, setKey] = react.useState("");
			const [baseURL, setBaseURL] = react.useState(w.baseURL ?? "");
			const [extractURL, setExtractURL] = react.useState(w.extractURL ?? "");
			const [videoUrl, setVideoUrl] = react.useState(w.videoSummarizerURL ?? "");
			const [lvMiB, setLvMiB] = react.useState(w.localVideoMaxMiB ?? 32);
			const [lvSec, setLvSec] = react.useState(w.localVideoMaxSeconds ?? 120);
			react.useEffect(() => { setExtractURL(w.extractURL ?? ""); }, [w.extractURL]);
			react.useEffect(() => { setVideoUrl(w.videoSummarizerURL ?? ""); }, [w.videoSummarizerURL]);
			react.useEffect(() => { setLvMiB(w.localVideoMaxMiB ?? 32); }, [w.localVideoMaxMiB]);
			react.useEffect(() => { setLvSec(w.localVideoMaxSeconds ?? 120); }, [w.localVideoMaxSeconds]);
			const [busy, setBusy] = react.useState(false);
			const [result, setResult] = react.useState(null);
			async function save(p) {
				const r = await api("POST", "/models/config", { web: { enabled: w.enabled, perDay: Number(perDay), ...p } });
				if (r?.ok) { if (p.apiKey !== undefined) setKey(""); load(); } else notify(r?.error ?? "保存失败");
			}
			async function saveSessionAllow(v) { // #37 会话工具放行档位
				const r = await api("POST", "/models/config", { sessionAllow: v });
				if (!r?.ok) notify(r?.error ?? "保存失败");
				else load();
			}
			async function test() {
				setBusy(true); setResult(null);
				const r = await api("POST", "/web/test", { query: "今天有什么新闻" });
				setBusy(false);
				if (!r?.ok) { notify(r?.error ?? "没搜成"); return; }
				setResult(r);
			}
			const own = cur.id !== "host";
			const routed = w.routedUsage;
			const why = cur.id === "host" ? "DSH 里没有联网搜索工具（web_search），可以换成自己的搜索服务" : cur.needsBaseURL ? "先填 SearXNG 地址" : "先填 API Key";
			return h(react.Fragment, null, Group({ title: "上网查" },
				Row({ title: "聊天时可以上网查", meta: w.available ? undefined : why },
					w.enabled && w.available && !routed ? State(w.usedToday >= w.perDay ? "warning" : "done", `今天 ${w.usedToday}/${w.perDay}`) : null,
					h(Switch, { label: "聊天时可以上网查", checked: w.enabled === true, disabled: !w.available && !w.enabled, onChange: (v) => save({ enabled: v }) })),
				Row({ title: "聊天会话能用哪些工具", desc: "「只对主人放开」覆盖 Web 主会话、主人 QQ、已验证桌宠和通过声纹验证的房间语音。「全放开」还会扩大其他聊天的权限。B 站主人私信始终没有工具。已有会话须重开，run_code 始终不放行。" },
					Seg({ label: "聊天会话能用哪些工具", value: w.sessionAllow ?? "memory", onChange: (v) => saveSessionAllow(v), options: [
						{ value: "memory", label: "只记忆+上网" }, { value: "master", label: "只对主人放开" }, { value: "all", label: "全放开" }
					] })),
				Row({ title: "搜索服务", desc: cur.id === "host" && w.hostState === "unknown" ? `${cur.hint}。插件这边检测不到不代表没有（DSH 的联网工具常按会话挂载），打开后问她一件最近的事试试；查成过一次这里会显示「用过」` : cur.hint },
					Select({ value: cur.id, "aria-label": "搜索服务", onChange: (e) => { setResult(null); save({ provider: e.target.value }); } },
						...providers.map((p) => h("option", { key: p.id, value: p.id }, p.id === "host" && w.hostState === "unknown" ? `${p.label}（没检测到）` : p.id === "host" && w.hostState === "seen" ? `${p.label}（用过）` : p.label)))),
				own && cur.needsKey ? Row({ title: "API Key" },
					w.hasApiKey && !key ? State("done", "已填") : null,
					h(Secret, { label: "API Key", value: key, placeholder: w.hasApiKey ? w.apiKeyMasked : "粘贴 key", onChange: (e) => setKey(e.target.value), onBlur: () => { if (key.trim() !== "") save({ apiKey: key.trim() }); } })) : null,
				own && cur.needsBaseURL ? Row({ title: "SearXNG 地址" },
					Input({ value: baseURL, placeholder: "http://127.0.0.1:8080", "aria-label": "SearXNG 地址", onChange: (e) => setBaseURL(e.target.value), onBlur: () => { if (baseURL !== (w.baseURL ?? "")) save({ baseURL }); } })) : null,
				own && w.available ? Row({ title: "测一下", meta: result ? `搜到 ${result.count} 条 · ${(result.latencyMs / 1000).toFixed(1)} 秒${result.results?.[0] ? ` · 第一条：${result.results[0].title}` : ""}` : undefined, desc: "搜一次「今天有什么新闻」，不算今天的次数" },
					Button({ disabled: busy, onClick: test }, busy ? "搜索中" : "测一下")) : null,
				w.enabled && routed ? Row({ title: "Parallel 搜索" }, Muted("由 Parallel 服务端限流")) : null,
				w.enabled && !own ? Row({ title: "网页读取" }, Muted("无每日次数上限")) : null,
				w.enabled && routed ? Row({ title: "今日用量", stack: true },
					...[['deepseek', 'DeepSeek'], ['tavily', 'Tavily']].map(([id, label]) =>
						State(routed[id] >= w.perDay ? "warning" : "done", `${label} ${routed[id]}/${w.perDay}`))) : null,
				w.enabled ? Row({ title: routed ? "每项每天最多" : "每天最多" }, Num({ min: 0, max: 500, value: perDay, "aria-label": "每天最多", onChange: (e) => setPerDay(e.target.value), onBlur: () => save({}) }), Muted("次")) : null),
				Group({ title: "辅助服务与本地视频" },
					Row({ title: "视频分镜服务地址", hint: `留空沿用环境变量或默认地址（当前：${w.effectiveVideoSummarizerURL || "http://127.0.0.1:8016"}）。修改后立即生效。`, stack: true },
						Input({ value: videoUrl, placeholder: "http://127.0.0.1:8016", "aria-label": "视频分镜服务地址",
							onChange: e => setVideoUrl(e.target.value),
							onBlur: () => { if (videoUrl.trim() !== (w.videoSummarizerURL ?? "")) save({ videoSummarizerURL: videoUrl.trim() }); } })),
					Row({ title: "网页正文提取地址", hint: "留空沿用环境变量或默认 http://127.0.0.1:8039/extract（支持本机与局域网私网地址）。", stack: true },
						Input({ value: extractURL, placeholder: "http://127.0.0.1:8039/extract", "aria-label": "网页正文提取地址",
							onChange: e => setExtractURL(e.target.value),
							onBlur: () => { if (extractURL.trim() !== (w.extractURL ?? "")) save({ extractURL: extractURL.trim() }); } })),
					Row({ title: "本地视频最大体积", hint: "范围 1–256 MiB，默认 32 MiB，保存后立即生效。" },
						Num({ min: 1, max: 256, value: lvMiB, "aria-label": "本地视频最大体积",
							onChange: e => setLvMiB(e.target.value),
							onBlur: () => { const n = Number(lvMiB); if (Number.isInteger(n) && n >= 1 && n <= 256 && n !== w.localVideoMaxMiB) save({ localVideoMaxMiB: n }); } }), Muted("MiB")),
					Row({ title: "本地视频最长抽帧", hint: "范围 1–1800 秒，默认 120 秒，保存后立即生效。" },
						Num({ min: 1, max: 1800, value: lvSec, "aria-label": "本地视频最长抽帧",
							onChange: e => setLvSec(e.target.value),
							onBlur: () => { const n = Number(lvSec); if (Number.isInteger(n) && n >= 1 && n <= 1800 && n !== w.localVideoMaxSeconds) save({ localVideoMaxSeconds: n }); } }), Muted("秒"))));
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
			const [data, load] = useLoad(api, "/models/state");
			if (data === null) return Empty(Dot("ongoing"));
			if (data.error) return h("div", { className: "fs-notice", role: "alert" }, h("b", null, "模型状态读不到"), h("span", null, data.error));
			const p = { data, api, notify, load, ui };
			return h(react.Fragment, null,
				section === "models" && data.background ? h(BackgroundModels, p) : null,
				section === "models" ? h(FeatureModels, p) : null,
				section === "usage" ? h(Usage, p) : null,
				section === "web" ? h(Web, p) : null);
		}

		return { ModelsPane };
	}
});

/**
 * dsh-fish-soul — 桌面端设置面板（client.js）
 *
 * 真源：业务逻辑见 DESIGN-fish-soul.md；接口契约见 lib/routes.js（100% 走 /api/plugins/fish-soul/*）。
 *
 * 宿主契约：
 *  - window.__ModuleLoader__.load({ id, factory })，exports.apply / inject；inject: ["slots"]
 *  - 通过 settings.section 保留设置入口；在宿主支持时通过 main + sidebar.panellist 注册独立页；样式随组件挂载 / 卸载
 *  - 优先使用宿主提供的 @deepseek-ai/dsh-client-ui-primitives；旧宿主缺失时基础控件降级，
 *    个别需要专用语义与布局的控件使用插件局部实现（lib/panel.css，fs- 前缀）
 *
 * 设计信条：Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.
 *  - DeepSeek Harness 工作台骨架：主页与设置页共用两级顶部导航 | 居中主任务流 | 按需展开的详情面板
 *  - 动态 / 整理记录渲染成单行步骤胶囊（<details>），默认收起，点开看原因与想起的记忆
 *  - 平铺紧凑行（标题左 / 控件右），1px 低对比分隔；Row 的 desc 只作悬停提示，meta（实时状态）用等宽小字
 *  - 状态 = 一颗 StateDot + 一个短句；只在出问题时多说一句
 *  - 依赖总开关的设置，总开关关着就不显示
 *  - 运行概览只取脱敏摘要，进入具体设置后再按需加载完整表单
 */
window.__ModuleLoader__.load({
	id: "@zhaoyue-soul/core",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		// 新版宿主把官方组件作为共享模块提供；旧宿主无此模块时保留原控件。
		/** @type {any} */
		let primitives = null;
		try { primitives = require("@deepseek-ai/dsh-client-ui-primitives"); } catch { /* 旧宿主 */ }

		const inject = ["slots"];
		const PLUGIN_ID = "dsh-fish-soul";
		// 沿用 DSH 文档相对路由（document.baseURI），同时兼容直连 / 与反向代理子路径（如 /apps/dsh/）
		const resolveApiBase = () => {
			const base = typeof document !== "undefined" ? document.baseURI : "";
			if (/^(?:https?:|dsh-app:)/i.test(base)) {
				try {
					return new URL("api/plugins/fish-soul", base).href;
				} catch { /* fallback below */ }
			}
			return "/api/plugins/fish-soul";
		};
		const API = resolveApiBase();
		const h = react.createElement;
		const cx = (...names) => names.filter(Boolean).join(" ");

		// ── 通信层：fail-open（任何请求失败都不抛到宿主） ──
		async function api(method, path, body, signal) {
			try {
				const response = await fetch(API + path, {
					method,
					...(signal ? { signal } : {}),
					headers: { "content-type": "application/json" },
					...(body !== undefined ? { body: JSON.stringify(body) } : {})
				});
				const zone = response.headers?.get?.("x-zhaoyue-time-zone");
				if (zone && zone !== timeZone) {
					try { clock = formatter(zone); timeZone = zone; }
					catch { clock = formatter("UTC"); timeZone = "UTC"; }
				}
				roleZone = response.headers?.get?.("x-zhaoyue-role-time-zone") || timeZone;
				const data = await response.json().catch(() => null);
				if (response.status === 503 && data && (data.starting || data.failed)) {
					const at = data.step ? `第 ${data.stepIndex}/${data.stepTotal} 步「${data.step}」` : "";
					return { ok: false, error: data.failed ? `插件启动失败${at ? "，挂在" + at : ""}：${data.error ?? "未知原因"}（详见宿主日志）` : `插件还在启动${at ? "（" + at + "）" : ""}，稍等再刷新` };
				}
				// DSH 可先热更新面板，旧网关仍在运行。用网关自带的时区响应头区分代理的同名 404。
				if (response.status === 404 && zone && method === "GET" && data?.ok === false && data.error === "not found") {
					const route = path.split("?", 1)[0];
					const page = route === "/draw/state" ? "绘图设置" : route === "/album/list" ? "私人相册" : null;
					if (page) return { ok: false, error: "当前网关未提供「" + page + "」接口（HTTP 404）。请确认网关与面板版本一致，重启网关后刷新页面。" };
				}
				if (data) return data;
				if (response.status === 404) return { ok: false, error: "HTTP 404，未找到伙伴设置接口。请检查网关是否启动，以及当前 Web 配置是否已加载伙伴插件。" };
				return { ok: false, error: `HTTP ${response.status}` };
			} catch (error) {
				return { ok: false, error: String(error instanceof Error ? error.message : error) };
			}
		}

		// 样式只拉一次（仅缓存成功结果）；遇到启动闸门 503 按 Retry-After 有限重试，卸载即取消
		let cachedCss = null;
		let cssInflight = null;
		function fetchCssOnce() {
			if (cachedCss !== null) return Promise.resolve({ ok: true, text: cachedCss });
			cssInflight ??= fetch(`${API}/ui/panel.css`).then(async (r) => {
				if (r.ok) {
					const text = await r.text();
					if (text) cachedCss = text;
					return { ok: true, text };
				}
				const retryAfter = Number(r.headers?.get?.("retry-after"));
				return { ok: false, status: r.status, retryMs: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10000) : 1500 };
			}).catch(() => ({ ok: false, status: 0, retryMs: 1500 })).finally(() => { cssInflight = null; });
			return cssInflight;
		}
		function useCss() {
			const [css, setCss] = react.useState(cachedCss);
			react.useEffect(() => {
				if (cachedCss !== null) { setCss(cachedCss); return undefined; }
				let alive = true;
				let timer = null;
				let attempts = 0;
				const MAX_RETRY = 10;
				const load = () => {
					fetchCssOnce().then((res) => {
						if (!alive) return;
						if (res.ok) { setCss(res.text); return; }
						if ((res.status === 503 || res.status === 0) && attempts < MAX_RETRY) {
							attempts += 1;
							timer = setTimeout(load, res.retryMs);
						} else {
							setCss("");
						}
					});
				};
				load();
				return () => { alive = false; if (timer !== null) clearTimeout(timer); };
			}, []);
			return css;
		}

		const pad = (n) => String(n).padStart(2, "0");
		// The server supplies its civil zones with each panel response, independent of browser TZ.
		const formatter = zone => new Intl.DateTimeFormat("sv-SE", {
			timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
			hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
		});
		let timeZone = "Asia/Shanghai", roleZone = timeZone, clock = formatter(timeZone);
		const zoneLabel = () => timeZone === "Asia/Shanghai" ? "上海时间" : timeZone;
		function localTime(ms, mode = "short", zone = timeZone) {
			if (!Number.isFinite(ms) || ms <= 0 || ms > 8e15) return "—";
			const value = (zone === timeZone ? clock : formatter(zone)).format(ms);
			return mode === "time" ? value.slice(11, 16) : mode === "clock" ? value.slice(11, 19)
				: mode === "date" ? value.slice(0, 10) : value.slice(mode === "full" ? 0 : 5, 16).replace("T", " ");
		}
		const hoursLabel = hours => Array.isArray(hours) ? hours.map(n => pad(n) + ":00").join("–") : "—";
		function casualLabel(s) {
			if (!s) return "状态暂不可用";
			if (s.pending) return "正在核对发送回执";
			const waiting = s.recheckAt ? "最早 " + localTime(s.recheckAt) + " 再检查" : "等下一次检查";
			const mute = s.mutedUntil >= 8e15 ? "主动联系已暂停" : "静音至 " + localTime(s.mutedUntil);
			return ({
				disabled: "已关闭", muted: mute, quiet_hours: "安静时段", offline: "QQ 未连接", qq_disabled: "QQ 未启用",
				no_target: "请核对主人私聊绑定", channel_busy: "通道忙，稍后再检查", chat_paused: "主人私聊已暂停",
				daily_cap: "已到今日上限", unanswered_cap: "等你回复后再联系", recent_share: "正在分享或刚分享过",
				recent_reminder: "有提醒待发或刚发过", recent_morning: "早安插画后休息一小时",
				no_owner_activity: "等你先开口", waiting, next_check: "等待下一次检查"
			})[s.reason] ?? "状态暂不可用";
		}
		const PERMISSION_LABELS = { "": "跟随 DSH 默认", auto: "自动审查 (EXP)", "workspace-write": "工作区内修改", "danger-full-access": "完全权限", "read-only": "仅可查看", custom: "自定义" };
		const shortSid = (id) => (id ? (id.length > 22 ? `${id.slice(0, 14)}…${id.slice(-6)}` : id) : "未绑定");
		const fmtDueAt = ms => localTime(ms);
		function morningLabel(morning, at) {
			if (morning?.sentAt) return localTime(morning.sentAt, "time") + (morning.pending ? " 已发，另有待核对" : " 已发");
			if (morning?.pending) return "回执待核对";
			if (morning?.active === false) return "已暂停";
			// Gateway.verifiedMorning accepts the handoff for up to one hour. Missing proof is not a rejection.
			if (morning?.dispatchedAt) return at - morning.dispatchedAt > 3600000 ? "已调度，未见回执" : "已调度，待回执";
			if (!morning?.active || !morning.scheduledAt) return "未读取";
			const planned = morning.scheduledAt;
			if (planned <= at) return "已到点，待确认";
			return localTime(planned, localTime(at, "date") === localTime(planned, "date") ? "time" : "short") + " 计划";
		}
		function relTime(ms, nowMs) {
			if (typeof ms !== "number" || !Number.isFinite(ms)) return "--";
			const m = Math.floor(Math.max(0, nowMs - ms) / 60000);
			if (m < 1) return "刚刚";
			if (m < 60) return `${m} 分钟前`;
			const hr = Math.floor(m / 60);
			return hr < 24 ? `${hr} 小时前` : `${Math.floor(hr / 24)} 天前`;
		}

		// ── 控件：参考 dsh-ui-primitives，自包含以兼容插件加载器 ──
		const ICONS = {
			search: "M10 3a7 7 0 1 0 0 14 7 7 0 1 0 0-14Z M15 15l6 6",
			arrow: "M4 12h16m-6-6 6 6-6 6",
			eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z",
			close: "M7 7l10 10M17 7 7 17",
			refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6",
			chevron: "m7 10 5 5 5-5", chevronUp: "m7 14 5-5 5 5",
			edit: "M4 20h4L18.5 9.5a2.1 2.1 0 0 0-4-4L4 16v4Z M13.5 6.5l4 4",
			sidebar: "M4 5h16v14H4Z M9 5v14",
			info: "M12 8h.01 M11 12h1v5h1 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z"
		};
		const ICON_COMPONENTS = { close: "IconCloseOutlineRegular", refresh: "IconRefreshOutlineRegular", chevron: "IconChevronDownOutlineRegular", chevronUp: "IconChevronUpOutlineRegular", edit: "IconEditOutlineRegular", sidebar: "IconPanelLeftOutlineRegular", info: "IconInfoOutlineRegular" };
		const Icon = (name, size = 16) => primitives?.[ICON_COMPONENTS[name]] ? h(primitives[ICON_COMPONENTS[name]], { size, "aria-hidden": true })
			: h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d: ICONS[name] }));

		function Switch({ checked, onChange, label, disabled }) {
			if (primitives?.Switch) return h(primitives.Switch, { checked: checked === true, onChange, label, disabled, className: "fs-native-switch" });
			return h("button", { type: "button", role: "switch", "aria-checked": checked === true, "aria-label": label, disabled, className: "fs-switch", onClick: () => onChange(!checked) },
				h("span", { className: "fs-switch-thumb" }));
		}
		const Button = ({ variant, ...props }, ...kids) => primitives?.Button
			? h(primitives.Button, { ...props, variant: variant === "danger" ? "outline" : variant ?? "outline", size: "sm", className: cx("fs-native-btn", variant === "danger" && "fs-native-danger", variant === "primary" && "fs-native-primary", props.className) }, ...kids)
			: h("button", { type: "button", ...props, className: cx("fs-btn", variant) }, ...kids);
		const IconButton = (icon, label, onClick, extra) => primitives?.Button
			? h(primitives.Button, { variant: "ghost", size: "sm", className: "fs-icon-btn fs-native-icon", "aria-label": label, title: label, onClick, ...extra }, Icon(icon, 14))
			: h("button", { type: "button", className: "fs-icon-btn", "aria-label": label, title: label, onClick, ...extra }, Icon(icon, 14));

		function Seg({ options, value, onChange, label }) {
			const index = Math.max(0, options.findIndex((o) => o.value === value));
			return h("div", { className: "fs-seg", role: "radiogroup", "aria-label": label, style: { "--n": options.length, "--i": index } },
				h("span", { className: "fs-seg-ind", "aria-hidden": true }),
				options.map((o) => h(primitives?.Pill ?? "button", {
					type: "button", key: o.value, role: "radio", "aria-checked": o.value === value,
					className: "fs-seg-btn", onClick: () => { if (o.value !== value) onChange(o.value); }
				}, o.label)));
		}

		function Tabs({ items, value, onChange, prefix }) {
			const navRef = react.useRef(null);
			react.useEffect(() => {
				const nav = navRef.current;
				const selected = nav?.querySelector('[role="tab"][aria-selected="true"]');
				if (!nav || !selected) return;
				const outer = nav.getBoundingClientRect(), inner = selected.getBoundingClientRect();
				if (inner.left < outer.left) nav.scrollLeft -= outer.left - inner.left;
				else if (inner.right > outer.right) nav.scrollLeft += inner.right - outer.right;
			}, [value]);
			const onKeyDown = (event, i) => {
				const n = items.length;
				const next = event.key === "ArrowLeft" || event.key === "ArrowUp" ? (i + n - 1) % n : event.key === "ArrowRight" || event.key === "ArrowDown" ? (i + 1) % n
					: event.key === "Home" ? 0 : event.key === "End" ? n - 1 : -1;
				if (next < 0) return;
				event.preventDefault();
				event.currentTarget.parentElement?.querySelectorAll('[role="tab"]').item(next)?.focus();
				onChange(items[next][0]);
			};
			return h("nav", { className: "fs-nav", ref: navRef, role: "tablist", "aria-label": "设置页面" },
				items.map(([v, label], i) => h("button", {
					type: "button", key: v, role: "tab", id: `${prefix}-tab-${v}`, "aria-selected": v === value, "aria-controls": `${prefix}-tabpanel`,
					tabIndex: v === value ? 0 : -1, className: "fs-tab", title: label, "aria-label": label, onClick: () => onChange(v), onKeyDown: (e) => onKeyDown(e, i)
				}, h("span", { className: "fs-tab-label" }, label))));
		}

		function GroupedTabs({ value, onChange, children, name }) {
			return h("div", { className: "fs-group-row" },
				h("span", { className: "fs-brand", title: name }, name || "伙伴"),
				h("nav", { className: "fs-group-nav", "aria-label": "设置分类" }, TABS.map(([id, label]) =>
					h("button", { type: "button", key: id, className: "fs-group-tab", "aria-pressed": id === value,
						"aria-label": label, onClick: () => onChange(id) }, label))), children);
		}

		/** StateDot：done / warning / error / idle 是圆点，ongoing 是转圈。 */
		const Dot = (state) => primitives?.StateDot ? h(primitives.StateDot, { state }) : state === "ongoing"
			? h("svg", { className: "fs-spin", width: 14, height: 14, viewBox: "0 0 24 24", "aria-hidden": true },
				h("g", null, h("circle", { cx: 12, cy: 12, r: 9.5 }), h("circle", { cx: 12, cy: 12, r: 9.5 })))
			: h("span", { className: "fs-dot", "data-state": state, "aria-hidden": true });
		const State = (state, text, title) => h("span", { className: "fs-state", "data-state": state, title: title ?? text, role: "status" }, Dot(state), h("span", null, text));
		const Tag = (text, tone, extra, ...kids) => {
			if (!primitives?.Tag) return h("span", { className: "fs-tag", "data-tone": tone, ...extra }, text, ...kids);
			const tag = h(primitives.Tag, { tone: tone ?? "neutral", className: "fs-native-tag" }, text, ...kids);
			return extra ? h("span", { className: "fs-native-tag-wrap", ...extra }, tag) : tag;
		};
		const Pill = ({ active, children, ...props }) => primitives?.Pill
			? h(primitives.Pill, { ...props, active }, children)
			: h("button", { type: "button", ...props }, children);
		function Check({ checked, onChange, label, hideLabel, title }) {
			return primitives?.Checkbox ? h(primitives.Checkbox, { checked, onChange, label, title, className: cx("fs-native-check", hideLabel && "label-hidden") })
				: h("label", { className: cx("fs-native-check", hideLabel && "label-hidden"), title }, h("input", { type: "checkbox", checked, onChange: (e) => onChange(e.target.checked) }), h("span", null, label));
		}
		const Muted = (text, extra) => h("span", { className: "fs-unit", ...extra }, text);

		// 行：标题左 / 控件右。desc（解释性文字）不占版面，只作悬停提示；meta（实时状态）以等宽小字跟在标题下
		/** @param {{ title: any, desc?: any, hint?: any, meta?: any, stack?: boolean, key?: any }} props @param {...any} kids */
		function Row({ title, desc, hint, meta, stack, key }, ...kids) {
			const tip = typeof desc === "string" ? desc : undefined;
			return h("div", { key, className: cx("fs-row", stack && "stack", hint && "fs-with-hint") },
				h("div", { className: "fs-row-title" },
					h("span", { className: cx("fs-row-label", tip && "has-tip"), title: tip }, title),
					hint ? h("span", { className: "fs-visible-hint" }, hint) : null,
					meta ? h("span", { className: "fs-row-meta" }, meta) : null),
				h("div", { className: "fs-ctl" }, ...kids));
		}
		/** @param {{ title?: any, aside?: any, tip?: string, className?: string }} props @param {...any} kids */
		function Group({ title, aside, tip, className, sectionRef }, ...kids) {
			return h("section", { className: cx("fs-group", className), ref: sectionRef },
				title ? h("h3", { className: "fs-group-head", title: tip }, h("span", null, title), aside ?? null) : null, ...kids);
		}
		const Input = (props) => {
			if (!primitives?.Input) return h("input", { spellCheck: false, autoComplete: "off", ...props, className: cx("fs-input", props.className) });
			const { className, style, ...input } = props;
			return h("span", { className: cx("fs-native-input-wrap", className), style }, h(primitives.Input, { spellCheck: false, autoComplete: "off", ...input, className: "fs-native-input" }));
		};
		function NumberControl(props) {
			const wrap = react.useRef(null);
			const step = (direction) => {
				const input = wrap.current?.querySelector('input');
				if (!input || input.disabled || input.readOnly) return;
				input.focus();
				const before = input.value;
				try { direction > 0 ? input.stepUp() : input.stepDown(); } catch { return; }
				if (before !== input.value) props.onChange?.({ target: input, currentTarget: input });
			};
			const chars = String(props.value ?? "").length;
			const numeric = props.value === "" || props.value == null ? NaN : Number(props.value);
			return h("span", { className: cx("fs-number", chars >= 4 && "long-value"), ref: wrap,
				style: chars >= 4 ? { width: `${Math.max(72, 40 + chars * 8)}px` } : undefined },
				Input({ type: "number", inputMode: "numeric", ...props, className: cx("num", props.className) }),
				h("span", { className: "fs-number-steps" }, ...[1, -1].map((direction) => h("button", {
					type: "button", key: direction, disabled: props.disabled || props.readOnly || (Number.isFinite(numeric) &&
						(direction > 0 ? props.max != null && numeric >= Number(props.max) : props.min != null && numeric <= Number(props.min))),
					"aria-label": `${direction > 0 ? "增加" : "减少"}${props["aria-label"] ?? "数值"}`,
					onMouseDown: (event) => event.preventDefault(), onClick: () => step(direction)
				}, Icon(direction > 0 ? "chevronUp" : "chevron", 9)))));
		}
		const Num = (props) => h(NumberControl, props);
		const Area = (props) => h("textarea", { rows: 2, spellCheck: false, ...props, className: "fs-input wide" });

		function Secret({ value, onChange, onBlur, placeholder, label, disabled }) {
			const [shown, setShown] = react.useState(false);
			return h("div", { className: "fs-affix" },
				Input({ type: shown ? "text" : "password", value, placeholder, onChange, onBlur, disabled, autoComplete: "off", spellCheck: false, "aria-label": label }),
				IconButton("eye", shown ? "隐藏" : "显示", () => setShown(!shown)));
		}
		function SelectControl({ selectProps, options }) {
			const [open, setOpen] = react.useState(false);
			const anchorRef = react.useRef(null);
			const entries = [];
			const add = (children, disabled = false) => react.Children.forEach(children, (option) => {
				if (!react.isValidElement(option)) return;
				if (option.type === "optgroup") {
					entries.push({ type: "label", id: `group-${entries.length}`, text: option.props.label });
					add(option.props.children, disabled || option.props.disabled);
				} else if (option.type === "option") {
					const value = String(option.props.value ?? option.props.children ?? "");
					entries.push({ id: `option-${entries.length}`, value, label: option.props.children, disabled: disabled || option.props.disabled });
				}
			});
			add(options);
			const selected = entries.find((entry) => entry.value === String(selectProps.value ?? ""));
			if (!primitives?.Menu) return h("div", { className: "fs-affix select" },
				h("select", { ...selectProps, className: "fs-input" }, ...options), Icon("chevron", 12));
			return h(primitives.Menu, {
				open: open && !selectProps.disabled, onClose: () => setOpen(false), items: entries,
				selectedId: selected?.id, portal: true, align: "end", minWidthFromAnchor: true, anchorRef,
				className: "fs-select-anchor",
				onSelect: (id) => {
					const choice = entries.find((entry) => entry.id === id && entry.type !== "label" && !entry.disabled);
					setOpen(false);
					if (choice && choice.value !== String(selectProps.value ?? "")) selectProps.onChange?.({ target: { value: choice.value }, currentTarget: { value: choice.value } });
				},
				anchor: h("button", { ref: anchorRef, type: "button", className: "fs-select-trigger", disabled: selectProps.disabled,
					"aria-label": selectProps["aria-label"], "aria-haspopup": "menu", "aria-expanded": open,
					onClick: () => setOpen((v) => !v) }, h("span", null, selected?.label ?? ""), Icon("chevron", 16))
			});
		}
		const Select = (props, ...options) => h(SelectControl, { selectProps: props, options });

		const Empty = (text) => h("div", { className: "fs-empty" }, text);
		const Item = ({ key, lead, text, title, meta, onRemove }) => h("div", { className: "fs-item", key },
			lead ?? null, h("span", { className: "fs-item-main", title: title ?? text }, text), meta ? h("span", { className: "fs-item-meta" }, ...meta) : null,
			onRemove ? IconButton("close", "删除", onRemove) : null);

		/** 表单：服务端数据到了才初始化一次，之后本地编辑、失焦保存。 */
		function useForm(data, init) {
			const [form, setForm] = react.useState(null);
			react.useEffect(() => { if (data && form === null) setForm(init()); }, [data, form]);
			return [form, setForm, (p) => setForm((f) => ({ ...f, ...p }))];
		}
		// Keep only edits over the latest server snapshot. Serialize writes, and don't clear a
		// field that has changed again while its preceding save was waiting for a response.
		function useFieldEdits(base, path, refresh, notify) {
			const [edits, setEdits] = react.useState({});
			const [saving, setSaving] = react.useState(false);
			const queue = react.useRef(Promise.resolve());
			const pending = react.useRef(new Map());
			const patch = change => setEdits(current => ({ ...current, ...change }));
			function clear(key, submitted) {
				setEdits(current => {
					if (current[key] !== submitted) return current;
					const updated = { ...current };
					delete updated[key];
					return updated;
				});
			}
			function commit(key, value, body = { [key]: value }, onSaved) {
				if (value === base[key] && !pending.current.has(key)) { clear(key, edits[key]); return; }
				const ticket = {};
				pending.current.set(key, ticket);
				patch({ [key]: value });
				setSaving(true);
				queue.current = queue.current.then(async () => {
					const res = await api("POST", path, body);
					if (!res?.ok) notify(res?.error ?? "保存失败，请核对设置");
					else { onSaved?.(res); await refresh(); }
				}).catch(() => notify("保存失败，请重新读取")).finally(() => {
					if (pending.current.get(key) !== ticket) return;
					pending.current.delete(key);
					clear(key, value);
					if (!pending.current.size) setSaving(false);
				});
				return queue.current;
			}
			return { form: { ...base, ...edits }, patch, clear, edits, commit, saving };
		}
		const split = (v, re = /[,，\s]+/) => String(v).split(re).map((x) => x.trim()).filter(Boolean);

		// Keep in-flight edits distinct even for nested fields. The next
		// snapshot supplies server clamping and all untouched instance values.
		function useChannelFields(path, refresh, notify) {
			const { patch, edits, commit, clear } = useFieldEdits({}, path, refresh, notify);
			const value = (key, fallback) => edits[key] ?? fallback;
			function save(key, draft, encoded = draft, extra) {
				const body = key.split(".").reduceRight((child, name) => ({ [name]: child }), encoded);
				return commit(key, draft, { ...body, ...extra }, res => {
					if (res.tokenCleared) notify("已更换地址，旧令牌已清除。如需鉴权，请填写新令牌。");
				});
			}
			function input(key, fallback, encode, extra) {
				return {
					value: value(key, fallback),
					onChange: e => patch({ [key]: e.target.value }),
					onBlur() {
						const draft = edits[key];
						if (draft === undefined) return;
						if (draft === "" && (encode === Number || key === "accessToken")) return clear(key, draft);
						return save(key, draft, encode ? encode(draft) : draft, extra);
					}
				};
			}
			const toggle = (key, checked) => ({ checked: value(key, checked), onChange: v => save(key, v) });
			return { input, toggle, value };
		}

		// 宿主原生确认对话框：优先用 dsh-client-ui-primitives 的 Modal（portal + mask + Esc + 原生样式）。
		// 用法：const confirm = useConfirm(); confirm({ title, description, confirmLabel? }) → Promise<boolean>
		// 旧宿主无 Modal 时退回 window.confirm，保证功能可用。
		function useConfirm() {
			const [pending, setPending] = react.useState(null);
			const confirm = react.useCallback((opts) => {
				if (!primitives?.Modal) return Promise.resolve(window.confirm(opts.description ? `${opts.title}\n\n${opts.description}` : opts.title));
				return new Promise((resolve) => { setPending({ ...opts, resolve }); });
			}, []);
			const settle = (ok) => () => { pending.resolve(ok); setPending(null); };
			const node = pending && primitives?.Modal
				? h(primitives.Modal, {
					open: true,
					title: pending.title,
					description: pending.description,
					closeLabel: "取消",
					onClose: settle(false),
					footer: h(react.Fragment, null,
						h(primitives.Button, { variant: "outline", size: "sm", onClick: settle(false) }, "取消"),
						h(primitives.Button, { variant: pending.danger ? "outline" : "primary", size: "sm", onClick: settle(true) }, pending.confirmLabel ?? "确定"))
				})
				: null;
			return [confirm, node];
		}

		const ui = { h, cx, Icon, Switch, Button, IconButton, Seg, Dot, State, Tag, Pill, Check, Muted, Row, Group, Input, Num, Area, Secret, Select, Empty, Item, useForm, useFieldEdits, split, useConfirm, localTime, casualLabel, hoursLabel, morningLabel,
			get timeZone() { return timeZone; }, get timeZoneLabel() { return zoneLabel(); } };

		// ── 记忆检索 ──
		function embeddingOrigin(value) {
			try {
				const url = new URL(value);
				return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? url.origin : null;
			} catch { return null; }
		}

		function RetrievalPane({ data, refresh, notify, jump, destination, pendingEmbedding }) {
			const cfg = data?.config ?? {};
			const vecMeta = data?.vecMeta ?? {};
			const cov = data?.coverage ?? {};
			const [draft, setDraft] = react.useState(null);
			const [probing, setProbing] = react.useState(false);
			const [applying, setApplying] = react.useState(false);
			const [changing, setChanging] = react.useState(false);
			const [confirm, confirmNode] = useConfirm();
			const { form, patch, clear, commit, saving } = useFieldEdits({
				enabled: cfg.enabled !== false,
				fusionMethod: cfg.fusionMethod ?? "rrf", topK: cfg.topK ?? 5, tokenBudget: cfg.tokenBudget ?? 1200,
				ownerTopK: cfg.ownerTopK ?? 3, ownerCharBudget: cfg.ownerCharBudget ?? 550, ownerFallbackTopK: cfg.ownerFallbackTopK ?? 2
			}, "/retrieval/config", refresh, notify);
			react.useEffect(() => {
				pendingEmbedding.current = !!draft;
				return () => { pendingEmbedding.current = false; };
			}, [draft]);
			if (!data) return null;

			// Hold the destination stable while editing, even if another panel saves during a poll.
			const saved = { baseURL: cfg.baseURL ?? "", model: cfg.model ?? "", enabled: cfg.enabled !== false };
			const input = draft ?? { ...saved, expected: saved, apiKey: "" };
			const origin = embeddingOrigin(input.baseURL);
			const newServer = !!origin && origin !== embeddingOrigin(input.expected.baseURL);
			const conflict = !saved.enabled || saved.enabled !== input.expected.enabled ||
				saved.baseURL !== input.expected.baseURL || saved.model !== input.expected.model;
			const readOnly = conflict || applying || probing;
			const ready = !!origin && !!input.model.trim() && (!!input.apiKey.trim() || (!newServer && cfg.hasApiKey));
			const disabled = probing || saving || changing || applying;
			function edit(key, value) {
				const next = { ...input, [key]: value };
				if (key === "baseURL" && origin !== embeddingOrigin(value)) next.apiKey = "";
				setDraft(next.baseURL === next.expected.baseURL && next.model === next.expected.model && !next.apiKey ? null : next);
			}
			const configured = Boolean(cfg.hasApiKey && saved.baseURL && saved.model);
			const building = vecMeta.status === "building";
			const status = !configured || vecMeta.status === "error" ? "error" : vecMeta.status === "stale" || (vecMeta.modelId && saved.model !== vecMeta.modelId) ? "stale" :
				building ? "building" : vecMeta.status === "paused" ? "paused" : !vecMeta.dim ? "empty" : "ready";
			const total = cov.totalActiveCount ?? 0;
			const done = cov.vectorizedCount ?? 0;
			const missing = cov.unvectorizedNewCount ?? Math.max(0, total - done);
			const partial = vecMeta.generationId && missing > 0 && status !== "stale" && status !== "error";

			function save(p) {
				const [key, value] = Object.entries(p)[0];
				commit(key, value);
			}
			const number = (key, label, min, max, step) => Num({ min, max, step, "aria-label": label, value: form[key],
				onChange: e => patch({ [key]: e.target.value === "" ? "" : Number(e.target.value) }),
				onBlur: () => {
					const n = form[key];
					if (!Number.isInteger(n) || n < min || n > max) { clear(key, n); notify(`${label}需在 ${min}–${max} 之间`); }
					else save({ [key]: n });
				} });
			async function submitEmbedding(test) {
				const change = { expected: input.expected };
				if (input.baseURL.trim() !== saved.baseURL) change.baseURL = input.baseURL.trim();
				if (input.model.trim() !== saved.model) change.model = input.model.trim();
				if (input.apiKey.trim()) change.apiKey = input.apiKey.trim();
				const setBusy = test ? setProbing : setApplying;
				setBusy(true);
				try {
					const res = test ? await api("POST", "/retrieval/probe", { ...change, draft: !!draft, timeoutMs: 800 })
						: await api("POST", "/retrieval/config", change);
					if (!res?.ok) notify(res?.message ?? res?.error ?? "嵌入操作失败");
					else if (test) notify(`可用 · ${res.detectedDim} 维 · ${res.latencyMs} ms${draft ? "，未保存" : ""}`);
					else {
						setDraft(null);
						notify(res.staleTriggered ? "嵌入设置已保存，请重建向量索引" : "嵌入设置已保存");
					}
					await refresh();
				} finally { setBusy(false); }
			}
			async function rebuild(action) {
				if (action === "start" && done > 0 && !await confirm({ title: "重新构建全部向量？",
					description: `将清空旧索引并为 ${total.toLocaleString()} 条有效记忆重新计算向量。记忆原文会保留。`, confirmLabel: "重建全部", danger: true })) return;
				setChanging(true);
				const res = await api("POST", "/retrieval/rebuild", { action });
				setChanging(false);
				if (!res?.ok) notify(res?.error ?? "重建失败");
				refresh();
			}

			const lat = vecMeta.lastProbeLatencyMs;
			const automaticMs = cfg.automaticTimeoutMs ?? 800;
			const timing = `聊天自动召回等待 ${automaticMs} 毫秒，超时后用关键词初筛。手动测试最多等 ${cfg.probeTimeoutMs ?? 3000} 毫秒。`;
			const conn = status === "ready" ? State("done", lat ? `上次测试 ${lat} ms` : "索引就绪")
				: status === "stale" ? State("warning", "配置变化，需重建")
				: status === "paused" ? State("idle", "重建已暂停")
				: status === "empty" ? State("idle", "尚未建索引")
				: cov.waitingToRetry ? State("warning", "等待重试")
				: status === "building" ? State("ongoing", "正在重建")
				: State(configured ? "error" : "idle", configured ? "索引异常，需重新构建" : "未配置");
			const resume = status === "paused" || partial;
			const rebuildBtn = building ? Button({ disabled: changing, onClick: () => rebuild("pause") }, "暂停重建")
				: Button({ variant: status === "stale" ? "primary" : undefined, disabled: disabled || !!draft || !configured || !total,
					onClick: () => rebuild(resume ? "resume" : "start") }, status === "paused" ? "继续重建" : partial ? "补齐缺项" : done ? "重建全部" : "构建索引");
			const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
			const rr = data.rerank;
			const limits = data.ownerLimits;
			const ranked = data.rerankConfigured && rr?.enabled;
			const ownerHint = !limits ? "" : !limits.topK ? "主人单聊的自动记忆召回已关闭。" :
				(ranked ? `重排通过后最多 ${Math.min(limits.topK, rr.maxCandidates)} 条，回退时最多 ${limits.fallbackTopK} 条` :
					`当前仅用关键词筛选，最多 ${limits.fallbackTopK} 条`) + `，合计最多 ${limits.charBudget} 个字符，含记忆标签。作品与见闻另计。`;

			return h(react.Fragment, null,
				Group({},
					Row({ title: "检索方式" }, h(Seg, { label: "检索方式", options: [{ value: "bm25", label: "关键词" }, { value: "hybrid", label: "混合" }], value: form.enabled ? "hybrid" : "bm25",
						onChange: v => draft ? notify("请先保存或撤销嵌入设置") : save({ enabled: v === "hybrid" }) })),
					Row({ title: "召回条数", hint: "每位说话人的记忆条数上限。填 0 关闭自动召回。" }, number("topK", "召回条数", 0, 20, 1)),
					Row({ title: "记忆字符预算" }, number("tokenBudget", "记忆字符预算", 300, 4000, 100))),
				Group({ title: "主人单聊的记忆" },
					Row({ title: "主人召回条数", hint: "0–8 条，同时受上方召回条数限制。填 0 关闭主记忆召回。" }, number("ownerTopK", "主人召回条数", 0, 8, 1)),
					Row({ title: "主人字符预算", hint: "同时受全局字符预算限制，填 0 关闭主记忆召回。" }, number("ownerCharBudget", "主人字符预算", 0, 4000, 1)),
					Row({ title: "关键词回退条数", hint: "未启用重排、重排繁忙或超时时生效。填 0 关闭回退。" }, number("ownerFallbackTopK", "关键词回退条数", 0, 8, 1)),
					Row({ title: "当前生效上限", hint: ownerHint })),
				form.enabled || draft ? Group({ title: "嵌入模型与向量索引", aside: form.enabled ? conn : Tag("关键词模式") },
					Row({ title: "接口地址", hint: "保存新地址或新模型后需要重建索引。测试草稿不会改变现有索引。" },
						Input({ "aria-label": "嵌入接口地址", value: input.baseURL, disabled: readOnly, placeholder: "https://…/v1", onChange: e => edit("baseURL", e.target.value) })),
					Row({ title: "密钥", hint: newServer ? "请填写新服务器的密钥。已保存的密钥不会转发。" : undefined },
						h(Secret, { label: "密钥", value: input.apiKey, disabled: readOnly, placeholder: !newServer && cfg.hasApiKey ? "已保存" : "填写密钥", onChange: e => edit("apiKey", e.target.value) })),
					Row({ title: "嵌入模型", hint: timing }, !draft && vecMeta.dim ? Tag(`${vecMeta.dim} 维`) : null,
						Input({ "aria-label": "嵌入模型", value: input.model, disabled: readOnly, onChange: e => edit("model", e.target.value) }),
						Button({ disabled: disabled || conflict || !ready, onClick: () => submitEmbedding(true) }, probing ? "测试中…" : "测试")),
					!draft && lat > automaticMs && h("span", { className: "fs-warn", role: "status" },
						`上次测试耗时 ${lat} 毫秒，超过聊天等待时间。模型启动后可再试一次。`),
					draft && Row({ title: "未保存", hint: !saved.enabled ? "混合检索已在别处关闭。请撤销草稿后再切换。" :
						conflict ? "设置已在别处变更。请撤销草稿后重新核对。" :
						!origin ? "请填写完整的 HTTP 或 HTTPS 接口地址，不含账户、查询参数和片段。" : "当前检索仍使用已保存的设置。" },
						Button({ disabled: disabled || conflict || !ready, variant: "primary", onClick: () => submitEmbedding(false) }, applying ? "保存中…" : "保存嵌入设置"),
						Button({ disabled: applying || probing, onClick: () => setDraft(null) }, "撤销修改")),
					Row({ title: "融合" }, h(Seg, { label: "融合", options: [{ value: "rrf", label: "RRF" }, { value: "weighted", label: "加权" }], value: form.fusionMethod, onChange: (v) => save({ fusionMethod: v }) })),
					Row({ title: "有效记忆覆盖率", hint: `${missing} 条待补齐 · 实时队列 ${cov.realtimeQueueLength ?? 0} 条` },
						h("div", { className: "fs-track", role: "progressbar", "aria-label": "有效记忆覆盖率", "aria-valuemin": 0, "aria-valuemax": total || 1, "aria-valuenow": done },
							h("div", { className: "fs-fill", "data-state": building ? "ongoing" : status === "ready" ? undefined : "warning", style: { width: `${pct}%` } })),
						Muted(`${done.toLocaleString()} / ${total.toLocaleString()}`, { className: "fs-unit num" })),
					Row({ title: "索引任务", hint: building ? `按每分钟 ${cov.rateLimitPerMin} 条限速补齐，已有向量可继续检索。` :
						status === "paused" ? "暂停只影响重建，保留已有向量。" : partial ? "只补缺少的向量，保留现有索引。" : vecMeta.builtAt && "索引时间 " + localTime(vecMeta.builtAt, "full") }, rebuildBtn),
					vecMeta.lastError && h("span", { className: "fs-warn", role: "status" }, "最近一次嵌入操作失败，请测试连接。")) : null,
				Group({ title: "二次筛选" },
					Row({ title: "重排模型", hint: !rr ? "未取得配置" : !data.rerankConfigured ? "未配置重排地址，仅用关键词筛选" : rr.enabled ? `${rr.model ? rr.model + " · " : ""}最多 ${rr.maxCandidates} 条 · 门槛 ${rr.minScore} · ${rr.timeoutMs} ms` : "已关闭，保留明确的关键词匹配" },
						Button({ onClick: () => jump("rerank") }, "配置与测试"))),
				confirmNode,
				h(DigestGroup, { notify, jump, destination }));
		}

		// 聊完自动记：一段聊天空下来就整理（契约 34–35）
		function PendingShares({ notify }) {
			const path = "/inspector/companion-pending";
			const resource = usePanelResource(path, true, 30000);
			const [confirm, dialog] = useConfirm();
			const [busy, setBusy] = react.useState(null);
			const reasons = { expired: "共享到时", locked: "锁屏或休眠", disconnected: "连接中断", closed: "桌宠关闭" };
			const decide = async (item, action) => {
				if (busy) return;
				if (action === "discard" && !await confirm({ title: "丢弃这条共享小结？", description: fmtDueAt(item.endedAt) + " 结束的共享小结将永久删除。主会话中的问答仍会保留。", confirmLabel: "确认丢弃", danger: true })) return;
				setBusy(item.id);
				const result = await api("POST", path, { id: item.id, action });
				if (result?.ok) resource.set(prev => ({ ...prev, items: prev.items.filter(row => row.id !== item.id) }));
				notify(result?.ok ? action === "accept" ? "已记下共享小结" : "已丢弃小结" : result?.error || "操作失败");
				setBusy(null);
				resource.refresh();
			};
			const items = resource.error ? [] : resource.value?.items?.filter(item => item.expiresAt > Date.now()) ?? [];
			return h(react.Fragment, null, Group({ title: "共享待确认" + (items.length ? " · " + items.length : ""),
				aside: Button({ onClick: resource.refresh, disabled: resource.loading || !!busy }, "刷新") },
				Row({ title: "小结保留 7 天", hint: "小结包含画面观察和对话摘记，可能含原话。接受后才会将小结写入记忆。丢弃或到期只删除小结，主会话中的问答仍会保留。" }),
				!resource.value || resource.error ? h(LoadNotice, { resource }) :
				!items.length ? h("div", { className: "fs-empty" }, "暂时没有需要确认的共享") : null),
				...items.map(item => h("div", { key: item.id },
					Group({ title: fmtDueAt(item.endedAt) + " · " + reasons[item.reason],
						aside: Muted(Math.max(1, Math.round((item.endedAt - item.startedAt) / 60000)) + " 分钟") },
						h("div", { style: { padding: "10px 16px", lineHeight: 1.7, whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, item.summary),
						Row({ title: fmtDueAt(item.expiresAt) + " 到期" },
							Button({ disabled: !!busy, onClick: () => decide(item, "discard") }, "丢弃…"),
							Button({ variant: "primary", disabled: !!busy, onClick: () => decide(item, "accept") }, busy === item.id ? "处理中…" : "接受并记下"))))),
				dialog);
		}

		function DigestGroup({ notify, jump, destination }) {
			const resource = usePanelResource("/memory/state", true, 5000);
			const d = resource.value;
			const [busy, setBusy] = react.useState(false);
			const target = react.useRef(null);
			const { form, commit, patch, clear, saving } = useFieldEdits(d ?? {}, "/memory/config", resource.refresh, notify);
			react.useEffect(() => {
				const el = target.current;
				if (!el || destination?.section !== "digest") return;
				el.scrollIntoView({ block: "center", inline: "nearest" });
				el.classList.add("fs-highlight");
				const timer = setTimeout(() => el.classList.remove("fs-highlight"), 2300);
				return () => { clearTimeout(timer); el.classList.remove("fs-highlight"); };
			}, [destination, Boolean(d)]);
			if (!d) return Group({ title: "聊完自动记", sectionRef: target }, h(LoadNotice, { resource }));
			const queue = d.pendingQueue;
			const number = (key, label, min, max, unit) => Row({ title: label },
				Num({ min, max, step: 1, "aria-label": label, value: form[key] ?? "",
					onChange: e => patch({ [key]: e.target.value === "" ? "" : Number(e.target.value) }),
					onBlur: () => {
						const n = form[key];
						if (!Number.isInteger(n) || n < min || n > max) { clear(key, n); notify(`${label}需在 ${min}–${max} 之间`); }
						else commit(key, n);
					} }), Muted(unit));
			async function now() {
				setBusy(true);
				const r = await api("POST", "/memory/digest-now", {});
				setBusy(false);
				if (r?.ok) { resource.refresh(); notify(r.chats ? `整理了 ${r.chats} 段，记了 ${r.added} 条` : "没有要整理的"); } else notify(r?.error ?? "整理失败");
			}
			const last = d.last;
			const lastText = last ? [relTime(last.at, Date.now()), last.title || last.channelId,
				Number.isInteger(last.added) && `新记 ${last.added} 条`, Number.isInteger(last.self) && `自我记忆 ${last.self} 条`,
				last.summary].filter(Boolean).join(" · ") : "还没整理过";
			return Group({ title: "聊完自动记", sectionRef: target, aside: d.running ? State("ongoing", "整理中") :
				queue ? Muted(`自动待办 ${queue.automatic ?? 0} · 手动待办 ${queue.manual ?? 0}`) : d.pending > 0 ? Muted(`攒了 ${d.pending} 句`) : null },
				h(LoadNotice, { resource }),
				Row({ title: "自动整理", hint: "到达空闲时间或累计句数后整理。关闭期间的内容仅限手动处理，待办保留七天，重新打开不会自动补处理。" },
					h(Switch, { label: "自动整理", checked: form.autoExtract, onChange: v => commit("autoExtract", v) })),
				form.autoExtract && number("idleMinutes", "空多久整理", 1, 240, "分钟"),
				form.autoExtract && number("maxLines", "攒多少句整理", 10, 80, "句"),
				// 睡前整理（Dream）复核记忆时，要不要拿聊天原文对照
				Row({ title: "整理时对照聊天原文", desc: "睡前整理记忆时，把这段时间的真实对话一起给她看，好发现「记错了」的地方并改掉。要配合上面「聊天存档」开着才有原文；拿不到就自动只看记忆" },
					h(Switch, { label: "整理时对照聊天原文", checked: form.transcriptReview === true, onChange: v => commit("transcriptReview", v) })),
				form.transcriptReview === true && number("transcriptMaxLines", "最多看几句", 1, 200, "句"),
				Row({ title: "上次", meta: lastText },
					Button({ variant: "ghost", onClick: () => jump("growth") }, "成长记录"),
					Button({ disabled: busy || saving || d.running || !d.pending, onClick: now }, busy ? "整理中…" : "现在整理")));
		}

		// ── 自走与主动 ──
		function CasualCard({ overview, refresh, notify }) {
			const [busy, setBusy] = react.useState(false);
			const { value, error, loading } = overview;
			const c = value?.casual;
			if (!value) return h(LoadNotice, { resource: overview });
			if (!c) return h("div", { className: "fs-notice", role: "alert" }, "冒泡状态暂不可用",
				Button({ onClick: refresh }, "重试"));
			const paused = c.manualUntil > value.at;
			const globalPause = c.topicPaused;
			const last = ({ sent: "发送成功", unknown: "回执待核对", interrupted: "已中断", failed: "发送失败", silent: "这次没开口" })[c.lastReceipt];
			const fact = (title, text) => h("div", { className: "fs-fact" }, h("span", null, title), h("strong", null, text));
			async function togglePause() {
				if (busy || error) return;
				setBusy(true);
				const r = await api("POST", "/life/casual-pause", { paused: !paused, expectedUntil: c.manualUntil, at: value.at });
				notify(!r?.ok ? r?.error ?? "操作失败" : paused ? "已解除冒泡暂停，仍按时段和间隔检查" : "今天不再安排新的冒泡");
				await refresh();
				setBusy(false);
			}
			return h("section", { className: "fs-status-section fs-life-status" },
				h("div", { className: "fs-report-head" }, h("h3", null, "随性冒泡"), h("span", null, hoursLabel(c.hours) + " · " + zoneLabel())),
				h("div", { className: "fs-report-head" }, h("strong", null, casualLabel(c)),
					c.enabled && !globalPause && Button({ onClick: togglePause, disabled: !!error || busy || loading || c.pending },
						paused ? "恢复冒泡" : "今天暂停冒泡")),
				h("div", { className: "fs-facts" }, fact("今日已发", `${c.sentToday} / ${c.maxPerDay}`),
					fact("连续未回", `${c.unanswered} / ${c.maxUnanswered}`), fact("早安插画", morningLabel(value.host?.morning, value.at))),
				(last || c.lastSentAt) && h("p", { className: "fs-caption" }, [c.lastSentAt && "上次发送 " + localTime(c.lastSentAt), last && "最近尝试 · " + last].filter(Boolean).join("　")),
				globalPause ? h("p", { className: "fs-caption" }, "聊天中的免打扰会暂停随性冒泡和自发视频分享。早安插画和约好的提醒照常。在主人私聊里说「恢复主动找我」会同时解除已暂停的话题。") :
					c.enabled && h("p", { className: "fs-caption" }, "暂停只管随性冒泡，明天进入时段后再检查。视频分享、早安插画和约好的提醒各自计时。"),
				error && h(LoadNotice, { resource: overview }));
		}

		function LifePane({ data, refresh, notify, overview }) {
			const clock = data?.clock ?? {};
			const today = data?.today ?? {};
			const social = data?.ownerSocial ?? {};
			const pilot = data?.routinePilot ?? {};
			const pc = data?.proactiveConfig ?? {};
			const pCasual = data?.casualProactive ?? pc.casual ?? {};
			const targets = pc.targets ?? {};
			const [newGroup, setNewGroup] = react.useState("");
			const base = {
				enabled: pc.enabled !== false,
				activeStart: pc.activeHours?.[0] ?? 8, activeEnd: pc.activeHours?.[1] ?? 24,
				scheduleEnabled: pc.scheduleEnabled !== false,
				casualEnabled: pCasual.enabled === true,
				casualStart: pCasual.hours?.[0] ?? 8, casualEnd: pCasual.hours?.[1] ?? 23,
				casualMinIdle: pCasual.minIdleMinutes ?? 75, casualMaxIdle: pCasual.maxIdleMinutes ?? 135,
				casualRetryMin: pCasual.retryMinMinutes ?? 120, casualRetryMax: pCasual.retryMaxMinutes ?? 180,
				casualMaxPerDay: pCasual.maxPerDay ?? 5, casualMaxUnanswered: pCasual.maxUnanswered ?? 2,
				casualUseSub: pCasual.useSubscription !== false,
				masterPrivateChannelId: targets.masterPrivateChannelId ?? "", selfGroupChannelIds: [...(targets.selfGroupChannelIds ?? [])]
			};
			const { form, patch, commit, clear, edits, saving } = useFieldEdits(base, "/life/proactive-config", refresh, notify);
			if (!data) return null;

			const targetInfo = data.proactiveTarget ?? null;
			const targetMismatch = targetInfo?.status === "mismatch";
			const targetNotice = targetMismatch ? h("div", { className: "fs-notice", role: "alert" },
				h("span", null, (targetInfo.qqEnabled ? "" : "QQ 未启用。") +
					(targetInfo.qqConfigured ? "保存的私聊目标与当前主人 QQ 不一致。" : "尚未配置主人 QQ。") +
					"已暂停向这个目标主动发送私聊。"),
				Button({ variant: "ghost", disabled: saving, onClick: () => save("masterPrivateChannelId", "") }, "留空跟随")) : null;

			const scale = clock.timeScale ?? 1;
			const slot = today.currentSlot ?? {};
			const schedule = today.scheduleSummary ?? [];
			const sleeping = slot.availability === "sleeping" || slot.availability === "sleep";

			// Submit the edited field only. A background poll must neither discard a draft
			// nor let a stale form overwrite a target changed in a different window.
			const casualField = {
				casualEnabled: "enabled", casualMinIdle: "minIdleMinutes", casualMaxIdle: "maxIdleMinutes",
				casualRetryMin: "retryMinMinutes", casualRetryMax: "retryMaxMinutes", casualMaxPerDay: "maxPerDay",
				casualMaxUnanswered: "maxUnanswered", casualUseSub: "useSubscription"
			};
			function save(key, value) {
				const next = { ...form, [key]: value };
				const body = key === "activeStart" || key === "activeEnd" ? { activeHours: [next.activeStart, next.activeEnd] }
					: key === "casualStart" || key === "casualEnd" ? { casual: { hours: [next.casualStart, next.casualEnd] } }
					: key === "masterPrivateChannelId" || key === "selfGroupChannelIds" ? { targets: { [key]: value } }
					: casualField[key] ? { casual: { [casualField[key]]: value } } : { [key]: value };
				commit(key, value, body);
			}
			function addGroup() {
				let v = newGroup.trim();
				if (!v) return;
				if (!v.startsWith("group:")) v = `group:${v}`;
				if (!form.selfGroupChannelIds.includes(v)) save("selfGroupChannelIds", [...form.selfGroupChannelIds, v]);
				setNewGroup("");
			}
			async function setRoutineMode(mode) {
				const res = await api("POST", "/life/routine-mode", { mode });
				if (res?.ok) refresh(); else notify(res?.error ?? "保存失败");
			}
			const num = (name, label, min, max) => Num({ min, max, value: form[name], "aria-label": label,
				onChange: e => patch({ [name]: e.target.value === "" ? "" : Number(e.target.value) }),
				onBlur: () => {
					const n = form[name];
					if (edits[name] === undefined) return;
					if (!Number.isInteger(n) || n < min || n > max) {
						clear(name, n);
						return notify(`${label}请填 ${min} 至 ${max} 的整数`);
					}
					save(name, n);
				}
			});

			return h(react.Fragment, null,
				h("section", { className: "fs-life-overview" },
					h("div", { className: "fs-now" },
						h("div", { className: "fs-now-activity" }, Dot(sleeping ? "idle" : "done"),
							h("span", { className: "fs-now-title" }, slot.activity ?? "未排期")),
						h("span", { className: "fs-now-meta" },
							today.dailyMoodTone ? Tag(today.dailyMoodTone) : null,
							clock.isAccelerated || scale > 1 ? Tag(`${scale}×`, "warning") : null,
							h("span", { title: "角色时区 " + roleZone }, localTime(clock.virtualNowMs, "clock", roleZone)))),
					schedule.length > 0 ? h("div", { className: "fs-schedule" },
						schedule.map((s, i) => h("div", { className: "fs-slot", key: i, "aria-current": s.range === slot.range },
							h("span", null, s.range), h("span", { title: s.activity }, s.activity)))) : null),
				h(CasualCard, { overview, refresh, notify }),
				Group({ className: "fs-life-settings" },
					targetNotice,
					Row({ title: "主动开口" }, h(Switch, { label: "主动开口", checked: form.enabled, onChange: (v) => save("enabled", v) })),
					form.enabled ? Row({ title: "白天随性冒泡", hint: "你空闲时，她可以主动来聊两句。" },
						h(Switch, { label: "白天随性冒泡", checked: form.casualEnabled, onChange: (v) => save("casualEnabled", v) })) : null,
					form.enabled && form.casualEnabled ? Row({ title: "冒泡时段" }, num("casualStart", "冒泡开始", 0, 23), Muted("–"), num("casualEnd", "冒泡结束", 1, 24), Muted("点")) : null,
					form.enabled && form.casualEnabled ? Row({ title: "常规空闲间隔", desc: "你说话后随机在这个区间里挑时机" }, num("casualMinIdle", "最短分钟", 15, 720), Muted("–"), num("casualMaxIdle", "最长分钟", 15, 720), Muted("分钟")) : null,
					form.enabled && form.casualEnabled ? Row({ title: "未回再冒泡间隔", desc: "上一条没回时多等一会儿再冒一次" }, num("casualRetryMin", "最短追泡", 30, 720), Muted("–"), num("casualRetryMax", "最长追泡", 30, 720), Muted("分钟")) : null,
					form.enabled && form.casualEnabled ? Row({ title: "每天上限 / 连续未回" }, num("casualMaxPerDay", "每日上限", 0, 20), Muted("条 / 连续未回"), num("casualMaxUnanswered", "连续未回上限", 1, 10), Muted("条停")) : null,
					form.enabled && form.casualEnabled ? Row({ title: "冒泡走 ChatGPT 订阅", hint: "仅在主脑选择 ChatGPT 订阅时生效。选择 Neon、常规 API 或订阅不可用时，冒泡使用常规 API。" }, h(Switch, { label: "冒泡走订阅", checked: form.casualUseSub, onChange: (v) => save("casualUseSub", v) })) : null,
					Row({ title: "QQ 主动分享", hint: "按最近 24 小时的平台发送回执计数。已约好的 QQ 提醒单独投递。" }, Tag(`已发 ${social.confirmed24h ?? 0} / ${social.max24h ?? 1}`)),
					form.enabled ? Row({ title: "常规主动时段", hint: `自走日程使用角色时钟（${roleZone}），随性冒泡遵循上面的当地时段（${timeZone}）。` }, num("activeStart", "常规开始", 0, 23), Muted("–"), num("activeEnd", "常规结束", 1, 24), Muted("点")) : null,
					form.enabled ? Row({ title: "自走日程" }, h(Switch, { label: "自走日程", checked: form.scheduleEnabled, onChange: (v) => save("scheduleEnabled", v) }), Muted("关掉就不排今天干什么")) : null,
					form.enabled && !targetMismatch ? Row({ title: "主人私聊", hint: "留空时跟随主人 QQ。若固定为当前账号，换号后暂停向旧账号发送主动私聊。" },
						Input({ value: form.masterPrivateChannelId, "aria-label": "主人私聊", placeholder: "留空跟随当前主人 QQ", onChange: (e) => patch({ masterPrivateChannelId: e.target.value }), onBlur: () => { if (edits.masterPrivateChannelId !== undefined) save("masterPrivateChannelId", form.masterPrivateChannelId.trim()); } }),
						form.masterPrivateChannelId !== "" ? Button({ variant: "ghost", disabled: saving, onClick: () => save("masterPrivateChannelId", "") }, "留空跟随") : null) : null,
					form.enabled ? Row({ title: "群聊", stack: true },
						...form.selfGroupChannelIds.map((cid) => Tag(cid, undefined, { key: cid },
							IconButton("close", `移除 ${cid}`, () => save("selfGroupChannelIds", form.selfGroupChannelIds.filter((x) => x !== cid))))),
						Input({ value: newGroup, placeholder: "group:群号", style: { flex: "0 1 160px", width: "160px" }, onChange: (e) => setNewGroup(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") addGroup(); } }),
						Button({ variant: "ghost", disabled: newGroup.trim() === "", onClick: addGroup }, "添加")) : null),
				Group({ title: "房间与作息", className: "fs-life-settings" },
					null,
					Row({ title: "起床与晚间收尾", desc: [pilot.morning?.length && "工作日 " + pilot.morning.join("–"), pilot.evening?.length && "晚间 " + pilot.evening.join("–")].filter(Boolean).join("　") },
						Select({ value: pilot.mode ?? "off", "aria-label": "日常陪伴模式", onChange: e => setRoutineMode(e.target.value) },
							h("option", { value: "off" }, "关闭"), h("option", { value: "shadow" }, "只观察"), h("option", { value: "active" }, "开始试用"))),
					pilot.observation ? Row({ title: "C1 · 本人 QQ 私聊近 7 天", desc: (pilot.observation.error ? "独立观察暂不可用。" :
						`完成 ${pilot.observation.turns} 轮，晨间 ${pilot.observation.wake} 轮，晚间 ${pilot.observation.evening} 轮。仅模拟，无推送。`) +
						(pilot.observation.failures ? ` 本次启动后观察写入或清理失败 ${pilot.observation.failures} 次。` : "") },
						Muted(pilot.observation.error ? "已暂停" : pilot.observation.wake + pilot.observation.evening + pilot.observation.study === 0 ? "暂无可判断机会" :
							`旧规则 ${pilot.observation.baseline} · 新规则 ${pilot.observation.candidate} · 学习接续 ${pilot.observation.study}`)) : null,
					...(pilot.recent ?? []).map(item => Row({ title: item.routine === "workdayWakeup" ? "起床" : "晚间收尾", meta: fmtDueAt(item.at) }, Muted(item.reason)))));
		}

		function SensorProvidersCard() {
			const [state, setState] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const load = react.useCallback(async () => {
				setBusy(true);
				try {
					const r = await api("GET", "/sensors/state");
					if (r?.ok) setState(r.providers ?? []);
				} finally { setBusy(false); }
			}, []);
			react.useEffect(() => { load(); }, [load]);
			return Group({
				title: "扩展传感器接口（SensorProvider）",
				aside: Button({ variant: "ghost", disabled: busy, onClick: load }, "刷新读数")
			},
				state === null ? Muted("读取中…")
					: state.length === 0 ? Empty("未挂载外部传感器插件（可按 docs/SENSOR-EXTENSION.md 通过 registerSensorProvider 接入）")
					: h("div", { className: "fs-list" }, state.map((p) => h("div", { className: "fs-item", key: p.id },
						Tag(p.ok ? "在线" : "不可用", p.ok ? "done" : "outline"),
						h("span", { className: "fs-item-main" }, `${p.title}${p.toolName ? `（${p.toolName}）` : ""}：${p.ok ? JSON.stringify(p.data) : (p.error ?? "读取失败")}`)))));
		}

		function DesktopPetPane({ data, refresh, notify }) {
			const [busy, setBusy] = react.useState(false);
			const pet = data?.desktopPet;
			const currentHosts = (pet?.trustedHosts ?? (pet?.targetHost ? [pet.targetHost] : [])).join(", ");
			const [hostsDraft, setHostsDraft] = react.useState(currentHosts);
			react.useEffect(() => { setHostsDraft(currentHosts); }, [currentHosts]);
			if (!pet) return null;

			async function save(patch) {
				setBusy(true);
				try {
					const res = await api("POST", "/channels/desktop-pet-config", patch);
					if (res?.ok) { notify("桌宠配置已保存"); await refresh(); }
					else notify(res?.error ?? "保存失败");
				} finally {
					setBusy(false);
				}
			}

			const hostsChanged = hostsDraft.trim() !== currentHosts.trim();
			return h(react.Fragment, null,
				Group({ title: "Windows 桌宠与主力机控制" },
					Row({ title: "桌宠接入" },
						State(pet.enabled && pet.listening ? "done" : "idle", !pet.enabled ? "已关闭" : pet.listening ? "服务就绪" : pet.bridgeInstalled === false ? "未启用桌宠桥" : "服务未就绪"),
						h(Switch, { label: "桌宠接入", checked: pet.enabled, disabled: busy, onChange: enabled => save({ enabled }) })),
					Row({ title: "跟随主会话" }, pet.bound ? Tag(pet.anchorTitle || "已绑定") : Muted("请先绑定主会话"),
						pet.bound && pet.anchorSessionId ? Tag(shortSid(pet.anchorSessionId), "outline", { title: pet.anchorSessionId }) : null),
					Row({ title: "最近客户端活动" }, Muted(pet.lastActivityAt ? fmtDueAt(pet.lastActivityAt) : "暂无")),
					Row({ title: "已授权 Open Terminal 主机",
						meta: `仅放行已审查的 ${pet.openTerminalTools ?? 8} 项桌面工具（无通配符）。留空关闭主机操作，多台主机用逗号分隔。` },
						...(pet.trustedHosts ?? (pet.targetHost ? [pet.targetHost] : [])).map(host => Tag(`主机 ${host}`, "outline", { key: host }))),
					Row({ title: "可信主机列表", stack: true },
						Input({ value: hostsDraft, placeholder: "主机编号", "aria-label": "可信 Open Terminal 主机列表", disabled: busy,
							onChange: e => setHostsDraft(e.target.value) }),
						Button({ variant: "primary", disabled: busy || !hostsChanged,
							onClick: () => save({ trustedHosts: hostsDraft }) }, busy ? "保存中…" : "保存主机白名单")),
					Row({ title: "Open Terminal 连接配置",
						hint: "在 DSH 设置的「MCP 工具（dsh-mcp-tools）」中修改服务地址、端口与鉴权 Key。本页管理允许桌宠操作的主机白名单。" },
						Muted("MCP 工具管理"))));
		}

		const ownerScope = "Web 主人对话、主人 QQ 私聊、已验证桌宠和通过声纹验证的房间语音共享主会话与工具权限。B 站主人私信共享上下文、模型和视频，不开放工具。";
		const bindLabel = current => current ? "切换主会话" : "绑定主会话";
		function bindingPrompt(current, next) {
			return (current ? `当前主会话 ${current} 将被替换。` : "") +
				`确认将对话 ${next} 设为主会话？仅限你自己的独立对话。\n` + ownerScope +
				"活跃的主人定时任务将跟随切换。绑定不会自动授权外送消息。";
		}
		function usePanelAction(refresh, notify) {
			const [busy, setBusy] = react.useState(false);
			async function run(path, body, okText, failText) {
				if (busy && path.startsWith("/sessions/")) return;
				setBusy(true);
				try {
					const res = await api("POST", path, body);
					if (res?.ok) {
						notify(typeof okText === "function" ? okText(res) : okText);
						if (path === "/sessions/bind-owner") window.dispatchEvent?.(new Event("fish-soul:owner-binding"));
					} else notify(res?.error ?? failText);
					await refresh();
				} finally { setBusy(false); }
			}
			return { busy, run };
		}
		function ChannelPane({ data, refresh, notify }) {
			const qq = data?.qq ?? {};
			const { run } = usePanelAction(refresh, notify);
			const { input, toggle, value } = useChannelFields("/channels/qq-config", refresh, notify);
			const stickers = useFieldEdits({ perDay: qq.stickers?.perDay ?? 10 }, "/stickers/config", refresh, notify);
			if (!data) return null;
			const enabled = value("enabled", qq.enabled === true);
			const ownerOnly = value("ownerOnly", qq.ownerOnly === true);
			const allGroups = value("allGroups", qq.allGroups === true);
			const ga = qq.groupAdmin ?? {};
			const ij = qq.interject ?? {};
			const wsUrl = qq.wsUrl ?? "ws://127.0.0.1:3001";
			const ijNum = (key, label, min, max) => {
				const chance = key === "chance";
				const initial = chance ? Math.round((ij.chance ?? 0.05) * 100) : ij[key] ?? "";
				return Num({ min, max, "aria-label": label, ...input("interject." + key, initial, chance ? n => Number(n) / 100 : Number) });
			};
			const connected = qq.connected === true;
			// 连上过又掉了和压根没连上要分得开：「连接中」只留给真的还在握手的第一次
			const status = !enabled ? State("idle", "未启用") : connected ? State("done", `${qq.nickname || qq.selfId || ""}${qq.friendCount != null ? ` · ${qq.friendCount} 位好友` : ""}${qq.autoToken ? "（令牌自动同步）" : ""}`) : qq.lastError ? State(qq.connectedAt ? "error" : "ongoing", qq.lastError) : State("ongoing", "连接中");
			return h(react.Fragment, null,
				Group({},
					Row({ title: "QQ 接入" }, status, h(Switch, { label: "QQ 接入", ...toggle("enabled", enabled) })),
					enabled ? Row({ title: "SnowLuma 地址" }, Input({ ...input("wsUrl", wsUrl), "aria-label": "SnowLuma 地址", placeholder: "ws://127.0.0.1:3001" }), Muted("换地址会清除旧令牌。仅本机回环地址支持自动读取。")) : null,
					enabled ? Row({ title: "访问令牌" }, h(Secret, { label: "访问令牌", placeholder: qq.hasToken ? qq.tokenMasked : "accessToken", ...input("accessToken", "", null, { expectedWsUrl: value("wsUrl", wsUrl) }) })) : null,
					enabled ? Row({ title: "主人 QQ" }, Input({ ...input("masterQqUin", data.masterQqUin ?? ""), "aria-label": "主人 QQ", inputMode: "numeric" })) : null,
					enabled ? Row({ title: "仅主人私聊", desc: "忽略其他私聊和全部群聊。未填主人 QQ 时不接收聊天。群管理单独设置。" },
						h(Switch, { label: "仅主人私聊", ...toggle("ownerOnly", ownerOnly) })) : null,
					enabled ? Row({ title: "收藏表情包", desc: qq.stickers?.collect !== false ? undefined : "看到喜欢的表情会存下来，之后自己用" },
						h(Switch, { label: "收藏表情包", checked: qq.stickers?.collect !== false, onChange: (v) => run("/stickers/config", { collect: v }, v ? "会收藏喜欢的表情了" : "不再收藏表情", "保存失败") }),
						Num({ min: 0, max: 100, value: stickers.form.perDay, "aria-label": "每天收藏几张", onChange: e => stickers.patch({ perDay: e.target.value }), onBlur: () => stickers.form.perDay === "" ? stickers.clear("perDay", "") : stickers.commit("perDay", Number(stickers.form.perDay)) }),
						Muted("张/天")) : null,
					enabled ? h("details", { className: "fs-more" }, h("summary", null, "进阶 · 群聊、群管理与说法"),
						!ownerOnly ? Row({ title: "所有群" }, h(Switch, { label: "所有群", ...toggle("allGroups", allGroups) }), Muted(allGroups ? "任何群里 @ 都回" : "只回下面列的群")) : null,
						!ownerOnly && !allGroups ? Row({ title: "只在这些群" }, Input({ ...input("groupAllowList", (qq.groupAllowList ?? []).join(", "), split), placeholder: "群号，逗号分隔；空 = 谁都不回" })) : null,
						!ownerOnly ? Row({ title: "点名后接着听" },
							Num({ min: 0, max: 20, "aria-label": "条数", ...input("followUpCount", qq.followUpCount ?? 3, Number) }), Muted("条"),
							Num({ min: 0, max: 1800, "aria-label": "秒数", ...input("followUpSeconds", qq.followUpSeconds ?? 120, Number) }), Muted("秒")) : null,
						!ownerOnly ? Row({ title: "叫这些名字也算点名" }, Input({ ...input("callNames", (qq.callNames ?? []).join(", "), split), placeholder: "人格卡名字" })) : null,
						Row({ title: "群管理", desc: "处理入群申请" },
							h(Switch, { label: "群管理", ...toggle("groupAdmin.enabled", ga.enabled === true) })),
						value("groupAdmin.enabled", ga.enabled === true) ? Row({ title: "要管的群" },
							Input({ placeholder: "群号", inputMode: "numeric", ...input("groupAdmin.groupId", ga.groupId ?? "") })) : null,
						value("groupAdmin.enabled", ga.enabled === true) ? Row({ title: "入群申请" },
							h(Switch, { label: "自动同意", ...toggle("groupAdmin.autoApprove", ga.autoApprove !== false) }),
							Muted(value("groupAdmin.autoApprove", ga.autoApprove !== false) ? "有人申请就同意" : "私聊通知你，" + qq.groupDecisionHint)) : null,
						!ownerOnly ? Row({ title: "群里主动插话" }, h(Switch, { label: "群里主动插话", ...toggle("interject.enabled", ij.enabled === true) })) : null,
						!ownerOnly && value("interject.enabled", ij.enabled === true) ? Row({ title: "插话概率" }, ijNum("chance", "插话概率", 0, 100), Muted("%"), ijNum("maxPerHour", "每小时最多", 0, 30), Muted("次/小时")) : null,
						!ownerOnly && value("interject.enabled", ij.enabled === true) ? Row({ title: "说完话后冷却" }, ijNum("cooldownMinutes", "冷却", 0, 1440), Muted("分钟")) : null,
						!ownerOnly && value("interject.enabled", ij.enabled === true) ? Row({ title: "感兴趣的话题" }, Input({ placeholder: "猫, 原神, 考研", ...input("interject.keywords", (ij.keywords ?? []).join(", "), split) })) : null,
						Row({ title: "学群里的说法", desc: qq.slang?.enabled !== false ? undefined : "学每个群的梗和说话风格" }, h(Switch, { label: "学群里的说法", checked: qq.slang?.enabled !== false, onChange: (v) => run("/slang/config", { enabled: v }, v ? "会学群里的说法了" : "不再学群里的说法", "保存失败") })),
						qq.slang?.enabled !== false ? Row({ title: "学说话方式", desc: "从别人的话里学「什么场合怎么说」，只学别人的、不带人名" }, h(Switch, { label: "学说话方式", checked: qq.slang?.expressions !== false, onChange: (v) => run("/slang/config", { expressions: v }, v ? "会学说话方式了" : "不再学说话方式", "保存失败") })) : null,
						qq.slang?.enabled !== false ? Row({ title: "私聊也学", desc: "好友私聊里学到的只在那个私聊里用" }, h(Switch, { label: "私聊也学", checked: qq.slang?.privateChats !== false, onChange: (v) => run("/slang/config", { privateChats: v }, v ? "私聊里也会学了" : "只学群里的", "保存失败") })) : null) : null));
		}

		function SessionsPane({ data, refresh, notify, jump }) {
			const ses = data?.sessions ?? {};
			const ob = ses.ownerBinding;
			const latest = react.useRef(ses);
			latest.current = ses;
			const anchorId = ob?.anchorSessionId ?? "";
			const { busy, run } = usePanelAction(refresh, notify);
			const [confirm, dialog] = useConfirm();
			const [pickSession, setPickSession] = react.useState("");
			react.useEffect(() => { setPickSession(""); }, [anchorId]);
			if (!ob) return null;
			const candidates = (ob.recentMasterSessions ?? []).filter(s => s.sessionId && s.sessionId !== anchorId);
			const selected = candidates.find(s => s.sessionId === pickSession);
			const label = bindLabel(anchorId);
			async function bind() {
				if (busy || !selected || !ses.targetChannel || !await confirm({
					title: label, description: bindingPrompt(anchorId, selected.sessionId), confirmLabel: label
				})) return;
				const live = latest.current.ownerBinding;
				if (latest.current.targetChannel !== ses.targetChannel || live?.anchorSessionId !== ob.anchorSessionId ||
					!live?.recentMasterSessions?.some(s => s.sessionId === selected.sessionId))
					return notify("主会话或候选已变更，请重新确认");
				await run("/sessions/bind-owner", { sessionId: selected.sessionId, targetChannel: ses.targetChannel },
					r => `已绑定主会话，同步了 ${r.migratedSchedules ?? 0} 个定时任务。${r.warning ?? ""}`, "绑定失败");
			}
			const chats = ses.chats ?? [];
			const pause = (c) => run("/sessions/pause", { channelId: c.channelId, minutes: c.paused ? 0 : -1 }, c.paused ? "已恢复" : "已暂停：只记不回", "操作失败");
			const elsewhere = chats.filter((c) => c.workspacePath !== ses.workspacePath).length;
			const schedules = ob?.boundSchedules ?? [];
			const synced = schedules.filter((s) => s.boundToAnchor).length;

			return h(react.Fragment, null,
				dialog,
				Group({ title: "主会话", aside: anchorId ? State("done", "已绑定") : State("warning", ob.issue ? "待核对" : ob.needsSelection ? "需要选择" : "未绑定") },
					Row({ title: anchorId ? ob.anchorTitle || "当前主会话" : ob.issue || (ob.needsSelection ? "请选择要继续的对话" : "先在 Web 中新建独立对话"),
						hint: "发送一条消息，等回复完成后，在对话标题栏点击「" + label + "」并确认。只用 Web 也可以。",
						meta: ownerScope },
						anchorId ? h("span", { className: "fs-session-id", title: anchorId }, shortSid(anchorId)) : null),
					candidates.length ? Row({ title: "已有主人会话", stack: true, hint: "请核对会话标题、时间和 ID。活跃的主人定时任务会跟随切换。" },
						Select({ disabled: busy, value: selected?.sessionId ?? "", "aria-label": "选择主人会话", onChange: e => setPickSession(e.target.value) },
							h("option", { value: "" }, "请选择会话"),
							...candidates.map(s => h("option", { key: s.sessionId, value: s.sessionId },
								[s.title, s.status === "active" ? "活跃" : "历史", (s.lastInboundAt || s.createdAt) && fmtDueAt(s.lastInboundAt || s.createdAt), shortSid(s.sessionId)].filter(Boolean).join(" · ")))),
						Button({ variant: "primary", disabled: busy || !selected || !ses.targetChannel, onClick: bind }, label)) : null,
					Row({ title: "主聊模型与回退" }, Button({ variant: "ghost", onClick: () => jump("chat-models", "chat-models") }, "查看模型", Icon("arrow", 14)))),
				Group({ title: "权限与定时任务", aside: anchorId && ob.currentPermissionPreset ? Tag(`当前：${PERMISSION_LABELS[ob.currentPermissionPreset] ?? ob.currentPermissionPreset}`) : null },
					Row({ title: "默认权限模式", hint: "新建或恢复主会话时生效。要立即切换，请保存后应用到当前会话。" },
						Select({ disabled: busy, value: ob?.defaultPermissionPreset ?? "auto", "aria-label": "默认权限模式",
							onChange: (e) => run("/sessions/permission-preset", { preset: e.target.value, applyNow: false }, "已保存默认权限模式", "保存失败") },
							...["auto", "workspace-write", "danger-full-access", "read-only", ""].map((preset) =>
								h("option", { key: preset, value: preset }, PERMISSION_LABELS[preset]))),
						Button({ variant: "ghost", disabled: busy || !anchorId,
							onClick: () => run("/sessions/permission-preset", { preset: ob?.defaultPermissionPreset ?? "auto", applyNow: true }, (r) => {
								const result = r.appliedResult;
								if (result?.applied) return "已应用到当前主会话";
								if (result?.error) return `已保存默认权限模式，${result.error}`;
								if (result?.reason === "unavailable" || result?.reason === "no-service") return "已保存，当前 DSH 未提供该权限模式";
								if (result?.reason === "apply-failed") return "已保存，应用到当前会话失败";
								return "已保存（当前已是该模式或待下次恢复生效）";
							}, "应用失败") }, "应用到当前会话")),
					Row({ title: "工具范围", hint: "默认权限模式与聊天工具放行范围分别设置。B 站主人私信始终没有工具。" },
						Button({ variant: "ghost", onClick: () => jump("web") }, "聊天工具设置", Icon("arrow", 14))),
					Row({ title: "定时任务自动绑定", desc: "活跃的主人定时任务会自动跟随当前主会话，无需手动重配" },
						schedules.length > 0 ? Tag(`已同步 ${synced}/${schedules.length}`, synced === schedules.length ? "info" : "warning", { title: schedules.map((s) => s.title).join("、") }) : Muted("暂无活跃主人定时任务"),
						Button({ variant: "ghost", disabled: busy || !anchorId,
							onClick: () => run("/sessions/sync-schedules", {}, (r) => r.migrated > 0 ? `已同步 ${r.migrated} 个定时任务到主会话` : "定时任务已全部对齐主会话", "同步失败") }, "立即同步")),
					schedules.length > 0 ? h("div", { className: "fs-list" }, schedules.map((s) => Item({ key: s.id, text: s.title, meta: [
						s.time ? h("span", { key: "time" }, s.time) : null,
						Tag(s.boundToAnchor ? "已绑主会话" : "待同步", s.boundToAnchor ? "info" : "warning", { key: "binding" })
					] }))) : null),
				Group({ title: "工作区与渠道会话", aside: chats.length > 0 ? Tag(String(chats.length), "outline") : null },
					Row({ title: "工作区" }, Select({ disabled: busy, value: ses.isDedicated ? "__dedicated__" : ses.workspacePath, "aria-label": "工作区",
						onChange: (e) => run("/sessions/workspace", e.target.value === "__dedicated__" ? { dedicated: true } : { path: e.target.value }, "新会话会放在这里", "切换失败") },
						h("option", { key: "__dedicated__", value: "__dedicated__" }, "伙伴专用工作区"),
						...(ses.workspaces ?? []).filter((w) => w.path !== ses.dedicatedPath).map((w) => h("option", { key: w.path, value: w.path }, `${w.title || "未命名"} · ${w.path}`)))),
					Row({ title: "共享私信回复位置", hint: "仅适用于已关联 QQ 的跨平台私信。即使选择「一律回 QQ」，主人 B 站私信仍原路回复。" },
						Select({ "aria-label": "回复发到哪", value: ses.replyTarget ?? "source",
							onChange: (e) => run("/sessions/reply-target", { replyTarget: e.target.value }, "回复发到这里", "保存失败") },
						h("option", { key: "source", value: "source" }, "哪边问的就回哪边"),
						h("option", { key: "qq", value: "qq" }, "一律回 QQ"))),
					elsewhere > 0 ? Row({ title: `${elsewhere} 个会话在别的工作区` }, Button({ disabled: busy, onClick: async () => {
						if (await confirm({ title: "迁移所有渠道会话", description: "将按当前工作区重建空会话，原有记忆保留。确认迁移？", confirmLabel: "迁移" })) await run("/sessions/migrate", {}, (r) => `已迁移 ${r.migrated} 个${r.failed?.length ? `，${r.failed.length} 个失败` : ""}`, "迁移失败"); } }, "迁过来")) : null,
					chats.length > 0 ? h("div", { className: "fs-list" }, chats.slice(0, 30).map((c) => Item({ key: c.sessionId, text: c.title || c.sessionId, meta: [
						c.sessionId === anchorId ? Tag("主会话", "info", { key: "anchor" }) : null,
						c.paused ? Tag("暂停中", "warning", { key: "p" }) : null, h("span", { key: "c" }, c.channelId),
						Button({ key: "b", variant: "ghost", disabled: busy, onClick: () => pause(c) }, c.paused ? "恢复" : "暂停")] }))) : null));
		}

		function BiliPane({ data, refresh, notify }) {
			const b = data?.bili ?? {};
			const br = b.browse ?? {};
			const [qr, setQr] = react.useState(null);
			const [cookie, setCookie] = react.useState("");
			const [acTime, setAcTime] = react.useState("");
			const [showCookie, setShowCookie] = react.useState(false);
			const [busy, setBusy] = react.useState(false);
			const { input, toggle, value } = useChannelFields("/channels/bili-config", refresh, notify);

			// One outstanding poll per QR image, with no late updates after a new scan.
			react.useEffect(() => {
				if (!qr || !["waiting", "scanned"].includes(qr.status)) return;
				let active = true;
				const timer = setTimeout(async () => {
					const r = await api("POST", "/bili/qr/poll", {});
					if (!active) return;
					if (!r?.ok) { setQr({ ...qr, status: "error", error: r?.error ?? "出错了" }); return; }
					if (r.status === "ok") { setQr(null); notify(`已登录 ${r.uname || ""}`); refresh(); return; }
					setQr({ ...qr, status: r.status });
				}, 2000);
				return () => { active = false; clearTimeout(timer); };
			}, [qr]);
			if (!data) return null;

			const act = async (path, body, okMsg, failMsg) => {
				setBusy(true);
				const r = await api("POST", path, body);
				setBusy(false);
				if (!r?.ok) notify(r?.error ?? failMsg);
				else { if (okMsg) notify(typeof okMsg === "function" ? okMsg(r) : okMsg); refresh(); }
				return r;
			};
			const startQr = async () => {
				setQr(null);
				const r = await act("/bili/qr/start", {}, null, "拿不到二维码");
				if (r?.ok) { setShowCookie(false); setQr({ svg: r.svg, status: "waiting" }); }
			};
			const cookieLogin = async () => {
				const r = await act("/bili/cookie", { cookie, acTimeValue: acTime }, (x) => `已登录 ${x.uname || ""}`, "登录失败");
				if (r?.ok) { setCookie(""); setAcTime(""); setShowCookie(false); }
			};
			const sw = (label, checked, key) => h(Switch, { label, ...toggle(key, checked) });

			const live = b.loggedIn === true;
			const tone = { online: "done", renew_failed: "warning", unverified: "ongoing", disabled: "idle", not_logged_in: "idle" }[b.health] ?? "error";
			const label = b.healthLabel ?? (b.enabled ? "未连接" : "未启用");
			const account = State(tone, b.uid ? (b.uname || "UID " + b.uid) + " · " + label : label, b.uid ? "UID " + b.uid : label);
			const renewIssue = !b.enabled || !live || b.renewError ? null : !b.canRenew ? "这种登录不能自动续期，可重新扫码登录" : null;
			const poll = b.enabled && b.lastSuccessAt ? Muted("上次成功 " + localTime(b.lastSuccessAt, "full")) : null;
			const qrText = qr === null ? null : qr.status === "scanned" ? "在手机上确认" : qr.status === "expired" ? "二维码过期了" : qr.status === "error" ? (qr.error || "出错了") : "用 B站 App 扫码";
			const recent = b.recent ?? [];
			const so = b.social ?? {};
			const post = b.post ?? {};
			const cm = b.comments ?? {};
			const socialLog = [
				...(so.post?.recent ?? []).map((x) => ({ key: `p${x.id}`, tag: Tag("动态", "outline"), text: x.content, at: x.at })),
				...(so.comments?.recent ?? []).map((x, i) => ({ key: `c${i}${x.at}`, tag: Tag(x.status === "replied" ? "回了" : x.status === "failed" ? "没发出" : "没回", x.status === "failed" ? "danger" : undefined),
					text: `${x.name}：${x.content}${x.reply ? ` → ${x.reply}` : ""}`, at: x.at }))
			].sort((x, y) => y.at - x.at).slice(0, 10);

			return h(react.Fragment, null,
				Group({ title: "账号" },
					Row({ title: "B站账号" }, account, renewIssue ? Tag("不能续期", "warning", { title: renewIssue }) : null,
						Button({ variant: live ? undefined : "primary", disabled: busy, onClick: startQr }, live ? "换号" : "扫码登录"),
						Button({ variant: "ghost", "aria-expanded": showCookie, onClick: () => { setQr(null); setShowCookie(!showCookie); } }, "Cookie"),
						b.hasCredentials ? Button({ variant: "danger", disabled: busy, onClick: () => { setQr(null); act("/bili/logout", {}, "已退出", "退出失败"); } }, "退出") : null),
					qr === null ? null : h("div", { className: "fs-qr" },
						qr.status === "expired" || qr.status === "error" ? null
							: h("img", { alt: "B站登录二维码", src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.svg)}` }),
						State(qr.status === "scanned" ? "ongoing" : qr.status === "expired" || qr.status === "error" ? "error" : "idle", qrText),
						qr.status === "expired" || qr.status === "error" ? Button({ onClick: startQr }, "重新获取") : null),
					showCookie ? Row({ title: "Cookie" }, h(Secret, { label: "Cookie", value: cookie, placeholder: "SESSDATA=…; bili_jct=…", onChange: (e) => setCookie(e.target.value) })) : null,
					showCookie ? Row({ title: "ac_time_value" }, h(Secret, { label: "ac_time_value", value: acTime, placeholder: "可选，用于自动续期", onChange: (e) => setAcTime(e.target.value) }),
						Button({ variant: "primary", disabled: busy || cookie === "", onClick: cookieLogin }, "登录")) : null,
					Row({ title: "B站接入" }, poll, sw("B站接入", b.enabled === true, "enabled"))),
				Group({ title: "私信" },
					h("p", { className: "fs-caption" }, "主人私信在 B 站原路回复，不受「一律回 QQ」影响。需要语音时可转发到主人 QQ。"),
					Row({ title: "自动回复" }, b.autoReply ? null : Muted("只记不回"), sw("自动回复", b.autoReply === true, "autoReply")),
					Row({ title: "主人 UID", desc: "用于识别主人的 B 站私信。共享主会话、模型和视频，不开放工具。" }, Input({ ...input("masterUid", b.masterUid ?? ""), "aria-label": "主人 UID", inputMode: "numeric" })),
					Row({ title: "仅主人私信", desc: "忽略其他人的私信，包括白名单和互关。未填主人 UID 时不接收私信。浏览和投稿不受影响。" },
						sw("仅主人私信", b.ownerOnly === true, "ownerOnly")),
					value("ownerOnly", b.ownerOnly === true) ? null : Row({ title: "白名单" }, Input({ ...input("allowList", (b.allowList ?? []).join(", "), split), placeholder: "UID，逗号分隔" })),
					value("ownerOnly", b.ownerOnly === true) ? null : Row({ title: "互关的人也回" }, sw("互关的人也回", b.replyMutual !== false, "replyMutual")),
					Row({ title: "主动私信主人" }, sw("主动私信主人", b.proactive === true, "proactive")),
					Row({ title: "同一个人", stack: true }, Area({ placeholder: "B站 UID=QQ 号，每行一个", ...input("links", (b.links ?? []).join("\n"), v => split(v, /\n+/)) }))),
				Group({ title: "刷视频", aside: Tag(`今天 ${br.todayCount ?? 0} / ${br.perDay ?? 3}`, "outline") },
					Row({ title: "空闲时自己刷" },
						br.enabled !== false ? Button({ variant: "ghost", disabled: br.running === true || b.enabled !== true, onClick: () => act("/bili/browse-now", {}, "开始刷了", "没刷成") }, br.running ? "正在刷…" : "现在刷") : null,
						sw("空闲时自己刷", br.enabled !== false, "browse.enabled")),
					br.enabled !== false ? Row({ title: "每天" },
						Num({ min: 0, max: 12, "aria-label": "轮数", ...input("browse.perDay", br.perDay ?? "", Number) }), Muted("轮 ×"),
						Num({ min: 1, max: 6, "aria-label": "每轮条数", ...input("browse.videosPerSession", br.videosPerSession ?? "", Number) }), Muted("条")) : null,
					br.enabled !== false ? Row({ title: "自主选片", desc: "刷视频前先扫一遍关注、搜索和首页推荐的标题与 UP 主，自己挑最想看的几条再做分镜；没选中的 24 小时内不再重复推" },
						br.pick !== false && br.lastPick ? Muted(`最近：从 ${br.lastPick.total} 条里挑了 ${br.lastPick.picked} 条${br.lastPick.reason ? `（${br.lastPick.reason}）` : ""}`) : null,
						sw("自主选片", br.pick !== false, "browse.pick")) : null,
					br.enabled !== false ? Row({ title: "真播留痕", desc: "在独立 Chromium（无头服务器自动走 Xvfb）里静音倍速真播一遍，给 B站留观看历史与完播/半途退出信号（默认关）" },
						sw("真播留痕", br.playback?.enabled === true, "browse.playback.enabled"),
						br.playback?.enabled === true ? Num({ min: 0.5, max: 4, step: 0.5, "aria-label": "播放倍速", ...input("browse.playback.rate", br.playback?.rate ?? "", Number) }) : null,
						br.playback?.enabled === true ? Muted("倍速，最长") : null,
						br.playback?.enabled === true ? Num({ min: 1, max: 180, "aria-label": "单条最长占用分钟", ...input("browse.playback.maxMinutes", br.playback?.maxMinutes ?? "", Number) }) : null,
						br.playback?.enabled === true ? Muted("分钟") : null) : null,
					br.enabled !== false ? Row({ title: "喜欢就点赞" }, sw("喜欢就点赞", br.like === true, "browse.like")) : null,
					br.enabled !== false ? Row({ title: "刷到就分享", desc: "带感想和原视频链接发到你的 QQ 私聊（滚动 24 小时最多 1 条，受「主动开口」总开关与安静时段控制）" }, sw("刷到就分享", br.share !== false, "browse.share")) : null,
					br.enabled !== false ? Row({ title: "看完就收藏", desc: `收进默认收藏夹，建议 1–3 个/天` },
						br.favorite ? Muted(`今天收藏了 ${br.favoritedToday ?? 0}`) : null,
						sw("想再看的就收藏", br.favorite === true, "browse.favorite"),
						br.favorite ? Num({ min: 0, max: 30, "aria-label": "一天最多收藏几个", ...input("browse.favoritePerDay", br.favoritePerDay ?? "", Number) }) : null,
						br.favorite ? Muted("个/天") : null) : null,
					// 分镜接上了就不用旧版九宫格抽帧：只留一行只读说明，省得主人以为还能调
					br.deepVideo === true ? Row({ title: "看视频方式", desc: br.videoPolicy?.description || "视频链接交给已接入的分镜插件处理。" },
						Tag(br.videoPolicy ? (br.videoPolicy.direct ? "直接看分镜" : "服务摘要") : "分镜已接入", "info")) : null,
					br.enabled !== false && br.deepVideo !== true ? Row({ title: "看一眼画面", desc: `抽开头 1 分钟拼 9 格一起看，一条十几秒；需要支持看图的模型` },
						br.frames ? Muted(`今天看了 ${br.framedToday ?? 0}`) : null,
						sw("看一眼画面", br.frames === true, "browse.frames"),
						br.frames ? Muted("自己刷的") : null,
						br.frames ? Num({ min: 0, max: 15, "aria-label": "自己刷每天最多几条", ...input("browse.framesPerDay", br.framesPerDay ?? "", Number) }) : null,
						br.frames ? Muted("条/天；") : null,
						br.frames ? Muted("你发链接的") : null,
						br.frames ? Num({ min: 0, max: 30, "aria-label": "你发链接时每天最多几条", ...input("browse.framesPerDayChat", br.framesPerDayChat ?? "", Number) }) : null,
						br.frames ? Muted(`条/天（今天 ${br.framedTodayChat ?? 0}）`) : null) : null,
					br.enabled !== false ? Row({ title: "回一条评论", desc: "在她看的视频评论区挑一条值得搭话的回一句（楼中楼）；不追着聊、不抬杠" },
						sw("回一条评论", br.commentReply === true, "browse.commentReply"),
						br.commentReply ? Num({ min: 0, max: 20, "aria-label": "一天最多回几条", ...input("browse.commentReplyPerDay", br.commentReplyPerDay ?? "", Number) }) : null,
						br.commentReply ? Muted("条/天") : null,
						br.commentReply ? Muted(`（今天回了 ${br.repliedToday ?? 0}）`) : null,
						br.commentReply && br.replyLast
							? h("a", {
									className: "fs-unit",
									style: { flexBasis: "100%", marginTop: "2px" },
									href: `https://www.bilibili.com/video/${br.replyLast.bvid}?comment_on=1`,
									target: "_blank",
									rel: "noreferrer",
									title: br.replyLast.title ?? ""
								}, `最近一次：回 @${br.replyLast.name || "某人"}「${String(br.replyLast.text ?? "").slice(0, 20)}」`)
							: null) : null,
					br.enabled !== false ? Row({ title: "也看弹幕", desc: "看视频时顺便看几条弹幕（只看不发）" }, sw("也看弹幕", br.danmaku !== false, "browse.danmaku")) : null,
					br.enabled !== false ? Row({ title: "留一句", desc: `真看完、有感觉的视频，在评论区留一句（不超过 25 字，只写不追回复），一天最多 ${br.commentPerDay ?? 1} 条` },
						br.comment ? Muted(`今天留了 ${br.commentedToday ?? 0}`) : null,
						sw("留一句", br.comment === true, "browse.comment"),
						br.comment ? Num({ min: 0, max: 20, "aria-label": "一天最多几条", ...input("browse.commentPerDay", br.commentPerDay ?? "", Number) }) : null,
						br.comment ? Muted("条/天") : null) : null,
					br.enabled !== false && br.deepVideo !== true ? Row({ title: "你发视频给她时读多细", stack: true, desc: "你在聊天里发 B站 链接，她先看一遍再回；四个数字都可以改，字数是节选上限，不写 0 就行" },
						Num({ min: 1, max: 5, "aria-label": "最多读几条", ...input("browse.maxLinks", br.maxLinks ?? "", Number) }), Muted("条"),
						Num({ min: 0, max: 3000, step: 100, "aria-label": "字幕字数", ...input("browse.subtitleChars", br.subtitleChars ?? "", Number) }), Muted("字字幕，"),
						Num({ min: 0, max: 1000, step: 50, "aria-label": "简介字数", ...input("browse.descChars", br.descChars ?? "", Number) }), Muted("字简介，"),
						Num({ min: 0, max: 500, step: 20, "aria-label": "热评字数", ...input("browse.hotCommentChars", br.hotCommentChars ?? "", Number) }), Muted("字热评")) : null,
					br.enabled !== false ? Row({ title: "按关键词搜一下", desc: "让她偶尔按自己最近感兴趣的东西搜一下，当作刷视频的又一个来源；只读" },
						br.search ? Muted(`今天搜了 ${br.searchedToday ?? 0} / ${br.searchPerDay ?? 2} 次`) : null,
						sw("按关键词搜一下", br.search === true, "browse.search")) : null,
					br.enabled !== false && br.search ? Row({ title: "搜什么词", desc: "留空 = 她自己按最近看过的提一个；填了就按你的搜（逗号分隔，比如：插件，旅行）" },
						Input({ className: "wide", placeholder: "插件，旅行", "aria-label": "搜索关键词", ...input("browse.searchKeywords", (br.searchKeywords ?? []).join("，"), split) })) : null,
					br.enabled !== false && br.search ? Row({ title: "一天最多搜" },
						Num({ min: 0, max: 12, "aria-label": "一天最多搜几次", ...input("browse.searchPerDay", br.searchPerDay ?? "", Number) }), Muted("次")) : null),
				Group({ title: "动态和评论", aside: post.enabled ? Tag(`今天发了 ${so.post?.todayCount ?? 0} / ${post.perDay ?? 1}`, "outline") : null },
					Row({ title: "自己发动态", desc: "醒着的时候按心情和最近刷到的随手发，纯文字" },
						post.enabled ? Button({ variant: "ghost", disabled: busy || so.post?.running === true || b.enabled !== true, onClick: () => act("/bili/post-now", {}, (r) => `发了：${r.text}`, "没发成") }, so.post?.running ? "正在写…" : "现在发一条") : null,
						sw("自己发动态", post.enabled === true, "post.enabled")),
					post.enabled ? Row({ title: "每天最多" }, Num({ min: 0, max: 5, "aria-label": "每天最多几条", ...input("post.perDay", post.perDay ?? "", Number) }), Muted("条")) : null,
					Row({ title: "回评论", desc: "别人在她的动态 / 视频下评论或回复她时回一句；广告、引战不回" },
						cm.enabled ? Button({ variant: "ghost", disabled: busy || b.enabled !== true, onClick: () => act("/bili/comments-now", {}, (r) => (r.replied || r.skipped ? `回了 ${r.replied} 条，跳过 ${r.skipped} 条` : "没有新评论"), "没看成") }, "现在看一眼") : null,
						sw("回评论", cm.enabled === true, "comments.enabled")),
				cm.enabled ? Row({ title: "别人评论区 @ 她也回", desc: "在别人的视频 / 动态评论区 @ 她时回一句；回复大家都看得到" }, sw("别人评论区 @ 她也回", cm.atMe === true, "comments.atMe")) : null,
				cm.enabled && cm.atMe ? Row({ title: "@ 她时先读一下视频", desc: "把简介和字幕节选塞进提示词再回；多两次 B站 接口调用" }, sw("@ 她时先读一下视频", cm.atReadVideo === true, "comments.atReadVideo")) : null,
					cm.enabled ? Row({ title: "每小时最多" }, Num({ min: 0, max: 30, "aria-label": "每小时最多回几条", ...input("comments.perHour", cm.perHour ?? "", Number) }), Muted("条")) : null,
					cm.enabled ? Row({ title: "回一句大概多长", desc: "给模型的上限提示，不是硬截断；评论区默认 40 字比较像真人" },
						Num({ min: 10, max: 300, step: 10, "aria-label": "回评论字数", ...input("comments.replyChars", cm.replyChars ?? "", Number) }), Muted("字")) : null,
					b.enabled && so.lastError ? Row({ title: "上次出错" }, State("error", so.lastError)) : null,
					socialLog.length === 0 ? null : h("div", { className: "fs-list" }, socialLog.map((x) => Item({ key: x.key, lead: x.tag, text: x.text, title: x.text, meta: [h("span", { key: "t" }, relTime(x.at, Date.now()))] })))),
				recent.length === 0 ? null : Group({ title: "最近看过" },
					h("div", { className: "fs-list" }, recent.map((v) => Item({
						key: v.bvid, lead: Tag(v.favorited ? "藏" : v.liked ? "赞" : v.skipped ? "划走" : v.source === "following" ? "关注" : v.source === "search" ? "搜索" : "推荐", v.liked ? "danger" : undefined),
						text: `${v.title}${v.impression ? ` — ${v.impression}` : ""}`, title: `${v.title}${v.owner ? ` · ${v.owner}` : ""}${v.impression ? `\n${v.impression}` : ""}`,
						meta: [h("a", { key: "a", href: `https://www.bilibili.com/video/${v.bvid}`, target: "_blank", rel: "noreferrer" }, v.owner || v.bvid), h("span", { key: "t" }, relTime(v.seenAt, Date.now()))]
					})))));
		}

		// ── 按需加载的分块：抖音页（client.douyin.js）、记忆检视 / 动态（client.soul.js）、模型（client.models.js）、人格（client.persona.js）；控件通过 props.ui 传过去 ──
		const chunks = {};
		function ChunkTab({ file, pick, failText, ...props }) {
			const [mod, setMod] = react.useState(null);
			react.useEffect(() => {
				let alive = true;
				if (typeof require.async !== "function") {
					setMod({ error: "这个版本的 DSH 不支持按需加载，升级后再试" });
					return undefined;
				}
				chunks[file] ??= require.async(`./${file}`);
				chunks[file].then((m) => { if (alive) setMod({ Pane: pick(m) ?? pick(m?.default ?? {}) }); },
					(error) => { delete chunks[file]; if (alive) setMod({ error: String(error instanceof Error ? error.message : error) }); });
				return () => { alive = false; };
			}, [file]);
			if (mod === null) return props.data === null ? null : h("div", { className: "fs-empty" }, Dot("ongoing"));
			if (!mod.Pane) return h("div", { className: "fs-notice", role: "alert" }, h("b", null, failText), h("span", null, mod.error || ""));
			return h(mod.Pane, { ...props, api, apiBase: API, relTime, fmtDueAt, ui });
		}

		// ── 面板根组件：分组导航 + 页内分段 + 数据装载 + 轮询 ──
		// 分类、页签、页内分段与搜索共用同一份目录；旧 pageId 通过 LEGACY_REDIRECT 自动兼容直达。
		// 关键词只收录设置名称与别名，不读取表单值、聊天内容或个人资料。
		const conversationSections = {
			tone: ["主人私聊", "提示词 口吻 恋人语气 主人私聊 被纠正时 自然改口 亲昵一点 单次回复上限 Token"],
			qq: ["QQ 连发与等待", "QQ连发与等待 连着发几条时 自适应合批 基础等待 整批最长等待 群聊自主收尾 回复时限 过期重试"],
			history: ["主聊输入用量", "主聊输入用量 Token 节省 历史思考 可读推理文本提前压缩 推理摘要 历史图片 保留原图 图片轮数 工具定义 精简工具说明 旧时间 跨端语音 桌宠 Sol Astra 按话题回忆 限定模型 focusedModels 关键原话 记忆召回 历史筛选"],
			summary: ["主人会话压缩", "主人会话压缩 主会话上下文上限 硬上限 上下文压缩 空闲等待时间 常规空闲等待 空闲压缩阈值 高压压缩阈值 高压空闲等待 发前强制压缩比例 保留近期原文 API 摘要 摘要输出上限 摘要模型 思考档位 订阅压缩 紧急压缩 手动压缩 /compact"],
			room: ["房间语音提醒", "房间语音提醒 提醒写入权限 声纹 早上或上午 中午 下午 晚上 时段"]
		};
		const PAGE_VIEWS = {
			metrics: [
				["cache", "三端缓存", "三端缓存 缓存命中 命中率 读缓存 实时统计 订阅 API SIWC QQ 房间 桌宠 24小时 缓存配置 cache 共享 屏幕陪伴 延迟 首字 工具异常 工具声明数 思考档位 合批 语音重放 缓存诊断 传输诊断 WS 增量续传 HTTP 回退 输入前缀 首次分叉 历史图片退出 上下文快照清理 资料转摘要 追问临时带回原文"],
				["usage", "用量与价格", "用量与价格 单价 费用 花费 成本 统计 计费 Token 缓存"]
			],
			persona: [
				["current", "现在的人格", "人格卡 角色卡 一句话人设 性格 名字 看事情的方式 心情 作息 说话示例 开场白 每轮提醒 导入 导出 撤销 SillyTavern"],
				["templates", "人格模板", "人格模板 角色模板 换人格"],
				["worldinfo", "世界书", "世界书 关键词 扫描深度 导入 lorebook"]
			],
			relationship: [
				["relationship", "恋人基线", "恋人基线 主人私聊 恋人关系 关系基线 亲密闲聊 恋人提示词 恋人设定 原文 很熟 好感度 相处约定"],
				["growth", "成长与相处约定", "成长与相处约定 主人私聊 偏好 长期设定 常驻规则 称呼 关系 性格 让她慢慢变 人格成长 观察 证据 自我记忆 自己记录 成长记录 相处约定"]
			],
			expression: [
				["habits", "心情与说话", "说话习惯 心情和说话 口吻 心情影响行为 纯贴图 混发贴图 每轮判断心情 去AI味 套话 字数 一次最多说多少字 自动拆成几条 额外要删的说法"],
				["quirks", "词包与表达", "口癖与梗 词包 谐音梗 全局禁词 场景反应 自学 词义 适用场景 语义匹配 冷却 表达偏好"],
				["slang", "学到的说法", "学到的说法 说话风格 表达方式 黑话 学梗"],
				["stickers", "表情包", "表情包 贴图 斗图 导入本地图片 B站小表情"]
			],
			journal: [
				["thoughts", "她在想什么", "她在想什么 心事 惦记 挂念 放下 完成 过期 想法 主人私聊"],
				["changes", "她最近的变化", "她最近的变化 共同经历 感想 时间线 反思 复盘 自述 成长变化 成长证据"],
				["diary", "日记", "日记 每晚写日记 进阶 QQ空间 Qzone 几点写"],
				["weekly", "周记", "周记 自动生成 待整理"],
				["activity", "最近动态", "最近动态 整理记录 召回 暂停中"]
			],
			memories: [
				["memories", "记忆与待办", "记忆内容 记忆检视 待办 删除记忆"],
				["pending", "共享待确认", "共享待确认 桌宠 屏幕共享 临时小结 观察 到时 锁屏 断线 接受记忆 丢弃 7天"]
			],
			retrieval: [
				["retrieval", "向量与自动记", "检索设置 检索方式 召回条数 Token预算 向量 向量索引 嵌入模型 embedding BGE-M3 融合 索引 覆盖率 重建"],
				["rerank", "重排模型", "重排模型 向量重排 自动召回 Reranker BGE-Reranker-v2-m3 重排模型配置 候选数 分数门槛 阈值 超时 关键词回退 本机模型"],
				["recall-test", "检索测试", "检索测试 向量 关键词 召回测试 记忆调试器"]
			],
			qq: [
				["qq", "私聊接入", "QQ接入 SnowLuma NapCat 主人QQ 仅主人私聊 进阶 群管理 群聊 点名 主动插话 入群申请 收藏表情包"],
				["qq-habits", "互动与合批", "QQ小习惯 合并转发 戳一戳 表情回应 正在输入 工具进度 慢工具等待提示语 群里冷热 " + conversationSections.qq[1]],
				["groups", "进阶 · 每个群", "群设定 每个群 群聊 群设置 气氛 忌讳"]
			],
			"voice-room": [
				["room-voice", "房间状态与传感", "房间语音 房间声纹 声纹 麦克风 语音小脑 声纹识别 唤醒 阈值 续聊 插话 XVF3800 ERes2NetV2 2B AEC 温湿度 传感器 room_climate HA 测点 房间气候"],
				["voice", "识别与合成", "语音 模型 QQ语音 语音转文字 文字转语音 转写 识别 合成 服务商 音色 试听 语气 语速 音量 多音字 语音表达控制 StepAudio-3 Paraformer TTS STT ASR 阶跃星辰 本地 Qwen TTS OpenAI 小米MiMo 火山引擎 MiniMax 阿里百炼"],
				["room-reminder", "语音提醒时段", conversationSections.room[1]]
			],
			"chat-models": [
				["chat-models", "主聊模型", "主聊模型 角色 聊天模型 聊天用哪个模型 主模型 主脑选择 主人会话 会话API 回退顺序 显式备用 最近请求 非主人QQ 群聊模型 单独覆盖 单独设置 单独指定 聊天默认值 私聊默认 群聊默认 默认模型 切换模型 思考强度 推理档位 上下文窗口 图像 图片 DeepSeek Flash Sol Astra GPT-6.3 GLM Qwen MiniMax M4 Kimi ChatGPT SIWC 订阅 登录 每周 20% Gemini 4 Neon ACP ACP模型 Antigravity agy 常规 API 备用 API"],
				["feature-models", "后台功能模型", "功能模型 后台任务分流 静态前缀缓存 周记 本人订阅 回退 输出额度 按功能选模型 可用模型 跟随默认 上次调用 视觉 看图 推理 思考档位 思考强度"]
			],
			conversation: [
				["conversation", "对话与压缩", [conversationSections.tone[1], conversationSections.history[1], conversationSections.summary[1]].join(" ")],
				["web", "联网搜索", "联网搜索 联网查询 上网查 搜索服务 第一优先 第二优先 主备 自动回退 交换顺序 限流 每日上限 今日用量 超时 测试搜索 直连 MCP Parallel Tavily 博查 Brave SearXNG 网页读取 Fetch 直接读取 正文提取 服务代读 Bearer Key 聊天会话能用哪些工具 视频分镜 本地视频"]
			],
			backups: [
				["recovery", "整机加密备份", "备份与版本 整机备份 加密日包 恢复仓库 git github 百度网盘 OpenWrt 路由器 定时器 月冷备 校验 回执"],
				["backups", "记忆导入与备份", "导入与备份 聊天记录 历史 进阶 MaiBot 麦麦 数据库 导出 恢复备份 每天自动备份"],
				["archives", "记忆与文本存档", "记忆存档 容量告警 存储 空间 预算 聊天文本存档 记录 保留期限"]
			]
		};
		const sections = {
			...Object.fromEntries(Object.entries(PAGE_VIEWS).map(([id, views]) => [id, Object.fromEntries(views.map(([vid, label, words]) => [vid, [label, words]]))])),
			conversation: {
				tone: conversationSections.tone,
				history: conversationSections.history,
				summary: conversationSections.summary,
				web: ["联网搜索", PAGE_VIEWS.conversation[1][2]]
			},
			retrieval: {
				digest: ["聊完自动记", "聊天原文 聊完自动记 自动整理设置 聊天整理 空多久整理 攒多少句整理 累计句数 空闲分钟 整理间隔"],
				rerank: ["重排模型", PAGE_VIEWS.retrieval[1][2]],
				"recall-test": ["检索测试", PAGE_VIEWS.retrieval[2][2]]
			},
			qq: {
				qq: ["私聊接入", PAGE_VIEWS.qq[0][2]],
				"qq-habits": ["互动与合批", PAGE_VIEWS.qq[1][2]],
				groups: ["每个群", PAGE_VIEWS.qq[2][2]]
			},
			"voice-room": {
				"room-voice": ["房间状态与传感", PAGE_VIEWS["voice-room"][0][2]],
				voice: ["识别与合成", PAGE_VIEWS["voice-room"][1][2]],
				"room-reminder": ["语音提醒时段", PAGE_VIEWS["voice-room"][2][2]]
			}
		};
		const viewWords = (id) => (PAGE_VIEWS[id] ?? []).map(([, , w]) => w).join(" ");
		const TABS = [
			["overview", "概览", [
				["overview", "运行总览", "首页 工作台 总览 状态 今日 快捷入口 运行概览 系统通知 异常记录 恢复 订阅掉线 QQ回执"],
				["sessions", "主会话与权限", "主人 主会话 绑定主会话 切换主会话 旧绑定 默认权限模式 会话锚点 工作区 定时任务 回复 暂停 工具范围 Web DSH"],
				["metrics", "性能与费用", viewWords("metrics")]
			]],
			["character", "角色", [
				["persona", "人格与设定", viewWords("persona")],
				["relationship", "关系与成长", viewWords("relationship")],
				["expression", "表达与习惯", viewWords("expression")],
				["journal", "生活记录", viewWords("journal")],
				["draw", "绘图设置", "绘画 插画 生图服务 画图 OpenAI 自定义 API Seedream ComfyUI 工作流 场景 生图提示词 后处理 采样"],
				["album", "私人相册", "照片 插画 画史 收藏 原图下载 配文 电子相框 轮播"],
				["life", "主动开口", "自走日程 主动联系 白天随性冒泡 暂停 静音 连续未回 间隔 QQ主动分享 起床 早安插画 晚间收尾 生活观察 C1 提醒 时段 卧室数字孪生 骑行 生活感知 实验台"]
			]],
			["memory", "记忆", [
				["memories", "记忆与待办", viewWords("memories")],
				["people", "人物档案", "人物与关系 主人档案 好感 印象 姓名 清空记忆 删除这个人"],
				["works", "作品与见闻", "游戏 影视 电影 番剧 文学 书籍 剧情 进度 防剧透 B站 抖音 见闻 作品库 批量导入"],
				["retrieval", "检索与调试", viewWords("retrieval") + " " + sections.retrieval.digest[1]]
			]],
			["channels", "可选接入", [
				["qq", "QQ", viewWords("qq")],
				["bili", "B站", "哔哩哔哩 bilibili 账号 登录 私信 仅主人私信 主人UID 白名单 互关 刷视频 选片 动态 评论 弹幕"],

				["voice-room", "语音与房间", viewWords("voice-room")],
				["desktop-pet", "桌面桌宠", "Windows 桌宠 平台 桌宠接入 客户端活动 终端 OpenTerminal 可信主机 host"],
				["douyin", "进阶 · 抖音", "浏览器 窗口 主人身份 白名单 群聊 私信 自动回复 刷视频 作品 图文 评论 页面自检"]
			]],
			["models", "模型", [
				["chat-models", "主聊与分流", viewWords("chat-models")],
				["conversation", "上下文与搜索", viewWords("conversation")]
			]],
			["maintenance", "维护", [
				["backups", "备份与存档", viewWords("backups")],
				["system", "关于与界面", "界面 显示开始 显示使用引导 本机版本 zhaoyue-soul 本地 固定版本"]
			]]
		];
		const LEGACY_REDIRECT = {
			cache: ["metrics", "cache"],
			usage: ["metrics", "usage"],
			templates: ["persona", "templates"],
			worldinfo: ["persona", "worldinfo"],
			growth: ["relationship", "growth"],
			habits: ["expression", "habits"],
			quirks: ["expression", "quirks"],
			slang: ["expression", "slang"],
			stickers: ["expression", "stickers"],
			thoughts: ["journal", "thoughts"],
			changes: ["journal", "changes"],
			diary: ["journal", "diary"],
			weekly: ["journal", "weekly"],
			activity: ["journal", "activity"],
			"companion-pending": ["memories", "pending"],
			rerank: ["retrieval", "rerank"],
			"recall-test": ["retrieval", "recall-test"],
			groups: ["qq", "groups"],
			"room-voice": ["voice-room", "room-voice"],
			voice: ["voice-room", "voice"],
			models: ["chat-models", "feature-models"],
			web: ["conversation", "web"],
			recovery: ["backups", "recovery"],
			archives: ["backups", "archives"],
			interface: ["system", null],
			version: ["system", null]
		};
		const SUBTABS = Object.fromEntries(TABS.map(([id, , subs]) => [id, subs]));
		const PAGES = TABS.flatMap(([group, category, subs]) => subs.map(([id, title, keywords]) => ({ id, group, category, title, keywords })));
		const PAGE_BY_ID = new Map(PAGES.map((page) => [page.id, page]));
		const QUICK_PAGES = ["chat-models", "conversation", "sessions", "relationship", "voice-room", "life"].map((id) => PAGE_BY_ID.get(id));
		const RELATED = {
			retrieval: "memories",
			people: "relationship",
			backups: "system",
			persona: "relationship",
			relationship: "journal",
			journal: "relationship",
			draw: "album",
			album: "draw",
			expression: "qq",
			conversation: "chat-models",
			"chat-models": "metrics",
			"voice-room": "desktop-pet",
			"desktop-pet": "voice-room",
			qq: "desktop-pet",
			metrics: "chat-models",
			system: "backups"
		};

		function resolveTarget(id, section) {
			if (id === "conversation" && section === "qq") return { page: PAGE_BY_ID.get("qq"), section: "qq-habits" };
			if (id === "conversation" && section === "room") return { page: PAGE_BY_ID.get("voice-room"), section: "room-reminder" };
			if (PAGE_BY_ID.has(id)) return { page: PAGE_BY_ID.get(id), section: section ?? null };
			const mapped = LEGACY_REDIRECT[id];
			if (!mapped) return null;
			return { page: PAGE_BY_ID.get(mapped[0]), section: section ?? mapped[1] };
		}

		function searchSettings(query) {
			const normalized = query.normalize("NFKC").trim().toLowerCase();
			if (!normalized) return QUICK_PAGES;
			const terms = normalized.split(/\s+/);
			return PAGES.flatMap((page) => {
				const title = page.title.replace(/\s/g, "").toLowerCase();
				const fields = [title, page.category, page.id, ...page.keywords.toLowerCase().split(" ")];
				if (!terms.every((term) => fields.some((field) => field.includes(term)))) return [];
				const candidates = sections[page.id];
				const sectionScore = key => {
					const [label, words] = candidates[key];
					const labelNorm = label.replace(/\s/g, "").toLowerCase();
					const tokens = words.toLowerCase().split(/\s+/);
					let score = 0;
					for (const term of terms) {
						if (labelNorm === term) score += 6;
						else if (labelNorm.includes(term)) score += 4;
						else if (tokens.includes(term)) score += 3;
						else if (words.toLowerCase().includes(term)) score += 1;
					}
					return score;
				};
				const matchedSections = candidates ? Object.keys(candidates).map(key => [key, sectionScore(key)]).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]) : [];
				const section = matchedSections[0]?.[0];
				const exactSection = section && candidates[section][0].replace(/\s/g, "").toLowerCase() === terms.join("");
				const rank = title === terms.join("") ? 0 : exactSection ? 0.5 : terms.includes(title) ? 1
					: terms.some((term) => title.includes(term)) ? 2 : (matchedSections[0]?.[1] >= 4 ? 2.5 : terms.includes(page.category) ? 3 :
						fields.includes(normalized) && page.id !== "metrics" ? 4 : 5);
				return [{ ...page, rank, section }];
			}).sort((a, b) => a.rank - b.rank);
		}

		function SettingSearch({ onGo, prefix }) {
			const [open, setOpen] = react.useState(false);
			const [query, setQuery] = react.useState("");
			const [index, setIndex] = react.useState(0);
			const list = react.useRef(null);
			const input = react.useRef(null);
			const results = open ? searchSettings(query) : [];
			const listId = `${prefix}-search-results`;
			const close = () => { setOpen(false); setQuery(""); setIndex(0); };
			const select = (page) => {
				input.current?.blur();
				close();
				onGo(page.id, page.section);
			};
			react.useEffect(() => {
				const menu = list.current;
				const item = menu?.children[index];
				if (!item) return;
				if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
				else if (item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight)
					menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
			}, [open, index, query]);
			const onKeyDown = (event) => {
				if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
				if (event.key === "Escape" && open) {
					event.preventDefault(); event.stopPropagation(); close();
				} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					setOpen(true);
					if (results.length) setIndex((index + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
				} else if (event.key === "Enter" && open) {
					event.preventDefault();
					if (results[index]) select(results[index]);
				}
			};
			return h("div", { className: "fs-setting-search", onBlur: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) close(); } },
				Icon("search"),
				h("input", {
					ref: input, role: "combobox", "aria-label": "搜索设置", placeholder: "搜索设置或关键词", autoComplete: "off",
					"aria-expanded": open, "aria-controls": open ? listId : undefined, "aria-autocomplete": "list",
					"aria-activedescendant": results[index] ? `${listId}-${index}` : undefined, value: query,
					onFocus: () => setOpen(true), onClick: () => setOpen(true), onKeyDown,
					onChange: (e) => { setQuery(e.target.value); setIndex(0); setOpen(true); }
				}),
				query ? h("button", { type: "button", className: "fs-icon-btn", "aria-label": "清空搜索",
					onMouseDown: (event) => event.preventDefault(),
					onClick: () => { setQuery(""); setIndex(0); input.current?.focus(); } }, Icon("close")) : null,
				open ? h("div", { className: "fs-search-popup" },
					h("div", { className: "fs-search-caption", role: "status" },
						!query.trim() ? "常用设置" : results.length ? `找到 ${results.length} 个页面` : "没有匹配的设置，试试更短的关键词"),
					h("div", { className: "fs-search-list", id: listId, ref: list, role: "listbox", "aria-label": "设置搜索结果" },
						results.map((page, i) => h("div", {
							key: page.id, role: "option", id: `${listId}-${i}`, "aria-selected": index === i,
							onMouseDown: (event) => event.preventDefault(), onClick: () => select(page)
						}, h("span", null, page.category), page.title, page.section ? h("span", null, sections[page.id][page.section][0]) : null, Icon("arrow", 14))))) : null);
		}

		// 关闭自动显示后仍可从「使用引导」重新打开。
		function Onboarding({ onGo, onDismiss, notify }) {
			const [data, setData] = react.useState(null);
			const [error, setError] = react.useState(null);
			const load = react.useCallback(async () => { const r = await api("GET", "/onboarding/state"); if (r?.ok) { setData(r); setError(null); } else setError(r?.error ?? "引导状态暂不可用"); }, []);
			react.useEffect(() => { load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, [load]);
			if (!data) return error ? h("div", { className: "fs-notice", role: "alert" }, h("b", null, "引导加载失败"), h("span", null, error), Button({ variant: "secondary", onClick: load }, "重试")) : h("div", { className: "fs-empty" }, Dot("ongoing"));
			async function dismiss() {
				const r = await api("POST", "/onboarding/dismiss", { dismissed: true });
				if (r?.ok) { setData({ ...data, dismissed: true }); onDismiss(); } else notify(r?.error ?? "操作失败");
			}
			const steps = data.steps ?? [];
			const required = steps.filter(x => !x.optional);
			const completed = required.filter(x => x.done).length;
			const ready = completed === required.length;
			return Group({ className: "fs-onboarding", title: `${data.personaName || "伙伴"} · ${ready ? "基础就绪" : "开始"} · ${completed}/${required.length}`, aside: data.dismissed ? null : Button({ variant: "ghost", onClick: dismiss }, "不再自动显示") },
				h("p", { className: "fs-caption" }, ready ? "模型和主人主会话已就绪。可直接在 Web 继续对话，其他入口按需开启。" :
					"只用 Web 即可。配好模型后，在独立对话里发一句话，等回复结束，点击标题栏「绑定主会话」并确认。"),
				h("div", { className: "fs-list" }, steps.map((x) => {
					const label = x.title;
					return h("div", { className: "fs-item", key: x.id },
						h("span", { className: "fs-onboarding-dot", role: "img", "aria-label": x.done ? "已完成" : x.optional ? "可选，未完成" : "未完成" }, Dot(x.done ? "done" : x.optional ? "idle" : "warning")),
						h("span", { className: cx("fs-item-main", x.done && "fs-muted") }, label),
						h("span", { className: "fs-item-meta" },
							x.optional ? Tag("可选", "outline") : null,
							x.done ? null : x.tab ? Button({ variant: "ghost", "aria-label": `设置${label}`, onClick: () => onGo(x.tab, x.section) }, "去设置") : null));
				})),
				h("details", { className: "fs-more" }, h("summary", null, "进阶功能"),
					...[["groups", "QQ群聊"], ["diary", "QQ 空间"], ["backups", "MaiBot 导入"], ["douyin", "抖音"]]
						.map(([tab, text]) => Button({ key: tab, variant: "ghost", onClick: () => onGo(tab, tab) }, text, Icon("arrow", 14)))));
		}
		function LocalVersion() {
			const [version, setVersion] = react.useState("读取中…");
			react.useEffect(() => {
				let active = true;
				api("GET", "/update/state").then((r) => {
					if (active) setVersion(r?.ok && r.current ? "v" + r.current : "读取失败");
				});
				return () => { active = false; };
			}, []);
			return Group({ title: "zhaoyue-soul" }, Row({ title: "本机版本", desc: "本实例使用本地固定版本，上游功能由项目单独适配。" }, Muted(version)));
		}

		// 某一块渲染出错只换成一行提示，别让整个设置页变空白
		class Boundary extends react.Component {
			constructor(props) { super(props); this.state = { error: null }; }
			static getDerivedStateFromError(error) { return { error }; }
			componentDidCatch(error) { try { console.error(`[fish-soul] ${this.props.name}渲染出错`, error); } catch { /* 无 */ } }
			render() {
				if (this.state.error === null) return this.props.children ?? null;
				const msg = String(this.state.error?.message ?? this.state.error).slice(0, 200);
				return h("p", { className: "fs-row-desc", role: "alert", style: { margin: "8px 0" } }, `${this.props.name}显示出错了（${msg}），其它部分不受影响；可以把这句话发给开发者`);
			}
		}

		// Each view subscribes only to its own resources. Discard out-of-order responses, including
		// any poll that finishes after the user has saved a newer setting or changed pages.
		function usePanelResource(path, active, interval = 0) {
			const [value, set] = react.useState(null);
			const pollMs = typeof interval === "function" ? interval(value) : interval;
			const [status, setStatus] = react.useState("");
			const current = react.useRef(null);
			const enabled = react.useRef(false);
			const refresh = react.useCallback(async () => {
				if (!enabled.current) return;
				current.current?.abort();
				const controller = new AbortController();
				current.current = controller;
				const deadline = setTimeout(() => controller.abort(), 12000);
				setStatus("loading");
				const result = await api("GET", path, undefined, controller.signal);
				clearTimeout(deadline);
				if (current.current !== controller) return;
				current.current = null;
				if (result?.ok) { set(result); setStatus(""); }
				else setStatus(controller.signal.aborted ? "读取超时" : "读取失败");
			}, [path]);
			react.useEffect(() => {
				if (!active) { set(null); setStatus(""); return; }
				enabled.current = true;
				const poll = () => { if (!document.hidden && !current.current) refresh(); };
				poll();
				const timer = pollMs && setInterval(poll, pollMs);
				document.addEventListener("visibilitychange", poll);
				return () => {
					if (timer) clearInterval(timer);
					document.removeEventListener("visibilitychange", poll);
					enabled.current = false;
					current.current?.abort();
					current.current = null;
				};
			}, [refresh, active, pollMs]);
			return { value, set, refresh, loading: status === "loading", error: status === "loading" ? "" : status };
		}

		function LoadNotice({ resource }) {
			return resource.error ? h("div", { className: "fs-notice", role: "alert" },
				h("span", null, resource.error + (resource.value ? "，当前显示上次结果" : "，请检查连接")),
				Button({ variant: "ghost", onClick: resource.refresh }, "重试")) :
				!resource.value ? h("div", { className: "fs-empty", role: "status" }, Dot("ongoing"), "读取中…") : null;
		}

		function FishSoulSection({ standalone = false } = {}) {
			const css = useCss();
			// 界面偏好只保存在当前宿主浏览器，不修改服务端引导进度。
			const guideVisibilityKey = "fish-soul:guide-visible";
			const readGuideVisible = () => { try { return window.localStorage.getItem(guideVisibilityKey) !== "false"; } catch { return true; } };
			const [personaName, setPersonaName] = react.useState("");
			const [guideVisible, setGuideVisible] = react.useState(readGuideVisible);
			const prefix = standalone ? "fs" : "fs-settings";
			const [subtab, setSubtab] = react.useState("overview");
			const [subviewByPage, setSubviewByPage] = react.useState({});
			const [showGuide, setShowGuide] = react.useState(false);
			const guideOpen = guideVisible && showGuide;
			const page = PAGE_BY_ID.get(subtab);
			const tab = guideOpen ? "guide" : page.group;
			const pageViews = PAGE_VIEWS[subtab] ?? null;
			const activeView = pageViews ? (pageViews.some(([id]) => id === subviewByPage[subtab]) ? subviewByPage[subtab] : pageViews[0][0]) : subtab;
			const related = !guideOpen && PAGE_BY_ID.get(RELATED[subtab]);
			const header = react.useRef(null);
			const heading = react.useRef(null);
			const hasInteracted = react.useRef(false);
			const remembered = react.useRef({});
			const pendingConversation = react.useRef(false);
			const pendingRerank = react.useRef(false);
			const pendingEmbedding = react.useRef(false);
			const pendingDraw = react.useRef(false);
			const [destination, setDestination] = react.useState(null);
			const canLeave = () => {
				const pending = pendingDraw.current ? "绘图设置" : pendingEmbedding.current ? "嵌入设置"
					: pendingRerank.current ? "重排模型" : pendingConversation.current ? "对话与上下文" : "";
				return !pending || window.confirm(pending + "还有未保存的改动。放弃这些改动并离开？");
			};
			const goSetting = (next, section) => {
				const resolved = resolveTarget(next, section);
				if (!resolved?.page) return;
				const target = resolved.page;
				const nextSection = resolved.section;
				const views = PAGE_VIEWS[target.id] ?? null;
				const matchedView = views?.find(([id]) => id === nextSection)?.[0]
					?? (target.id === "conversation" && ["tone", "history", "summary"].includes(nextSection) ? "conversation"
						: target.id === "retrieval" && nextSection === "digest" ? "retrieval"
						: null);
				const changingView = target.id === subtab && matchedView && matchedView !== activeView;
				if ((target.id !== subtab || changingView) && !canLeave()) return;
				hasInteracted.current = true;
				remembered.current[target.group] = target.id;
				if (matchedView) setSubviewByPage(prev => prev[target.id] === matchedView ? prev : { ...prev, [target.id]: matchedView });
				setDestination(target.id === "memories" && nextSection === "self" ? { owner: "self" }
					: nextSection && Object.hasOwn(sections[target.id] ?? {}, nextSection) && !views?.some(([id]) => id === nextSection) ? { section: nextSection } : null);
				setShowGuide(false);
				setSubtab(target.id);
			};
			const switchView = (viewId) => {
				if (viewId === activeView || !canLeave()) return;
				hasInteracted.current = true;
				setDestination(null);
				setSubviewByPage(prev => ({ ...prev, [subtab]: viewId }));
			};
			const goTab = (group) => goSetting(remembered.current[group] ?? SUBTABS[group][0][0]);
			const jump = (next, section) => {
				goSetting(next, section);
				heading.current?.focus({ preventScroll: true });
			};
			// 长表单滚动后，切页从新页顶部开始。设置弹窗内不触碰未滚动的宿主布局。
			react.useLayoutEffect(() => {
				const bar = header.current;
				if (bar && bar.getBoundingClientRect().top > bar.parentElement.getBoundingClientRect().top + 2)
					bar.parentElement.scrollIntoView({ block: "start", inline: "nearest" });
			}, [subtab, activeView, guideOpen]);
			const isOverviewView = !guideOpen && (
				subtab === "overview" ||
				(subtab === "metrics" && activeView === "cache") ||
				(subtab === "voice-room" && activeView === "room-voice") ||
				(subtab === "backups" && activeView === "recovery")
			);
			const dashboard = !guideOpen && (subtab === "overview" || isOverviewView);
			const showLife = !guideOpen && subtab === "life";
			const needRetrieval = !guideOpen && subtab === "retrieval" && activeView === "retrieval";
			const needChannels = !guideOpen && ((subtab === "qq" && activeView === "qq") || ["bili", "desktop-pet", "douyin"].includes(subtab));
			const overview = usePanelResource("/panel/overview", isOverviewView || showLife, 30000);
			const index = usePanelResource("/retrieval/state", needRetrieval, 2000);
			const daily = usePanelResource("/life/state", showLife, 30000);
			const platform = usePanelResource("/channels/state", needChannels,
				data => subtab === "douyin" && data?.douyin?.enabled !== true ? 0 : 3000);
			const sessions = usePanelResource("/sessions/state", !guideOpen && subtab === "sessions", 5000);
			const { value: retrieval, refresh: loadRetrieval } = index;
			const { value: life, set: setLife } = daily;
			const { value: channels, refresh: loadChannels } = platform;
			const loadLife = () => Promise.all([daily.refresh(), overview.refresh()]);
			const resource = guideOpen ? null : isOverviewView ? overview : showLife ? daily : needRetrieval ? index : needChannels ? platform : subtab === "sessions" ? sessions : null;
			const [toast, setToast] = react.useState(null);
			const [storageWarning, setStorageWarning] = react.useState(null);
			const notify = react.useCallback((text) => setToast({ key: Date.now(), text }), []);
			const setGuideVisibility = (visible) => {
				try { window.localStorage.setItem(guideVisibilityKey, String(visible)); }
				catch { notify("无法保存界面设置"); return; }
				setGuideVisible(visible);
				if (!visible) setShowGuide(false);
				window.dispatchEvent(new Event("fish-soul:guide-visibility"));
			};
			react.useEffect(() => {
				const sync = () => { const visible = readGuideVisible(); setGuideVisible(visible); if (!visible) setShowGuide(false); };
				window.addEventListener("fish-soul:guide-visibility", sync); window.addEventListener("storage", sync);
				return () => { window.removeEventListener("fish-soul:guide-visibility", sync); window.removeEventListener("storage", sync); };
			}, []);

			react.useEffect(() => {
				if (toast === null) return undefined;
				const timer = setTimeout(() => setToast(null), 2400);
				return () => clearTimeout(timer);
			}, [toast]);

			// 仅必需步骤决定是否自动打开引导。
			react.useEffect(() => {
				let active = true;
				api("GET", "/onboarding/state").then((r) => {
					if (!active || !r?.ok) return;
					setPersonaName(r.personaName);
					if (!hasInteracted.current && readGuideVisible() && r.dismissed === false &&
						!r.done && Array.isArray(r.steps) && r.steps.some(step => !step.optional && !step.done)) setShowGuide(true);
				});
				return () => { active = false; };
			}, []);
			// 虚拟时钟走秒（纯展示）
			react.useEffect(() => {
				if (guideOpen || subtab !== "life") return undefined;
				const timer = setInterval(() => setLife((prev) => prev?.clock?.virtualNowMs
					? { ...prev, clock: { ...prev.clock, virtualNowMs: prev.clock.virtualNowMs + 1000 * (prev.clock.timeScale ?? 1) } } : prev), 1000);
				return () => clearInterval(timer);
			}, [subtab, guideOpen]);

			react.useEffect(() => {
				let active = true;
				const loadStorage = async () => { const r = await api("GET", "/storage/state"); if (active && r?.ok) setStorageWarning(r.warning ? "容量告警" : r.budget?.consecutive >= 3 ? "记忆预算接近上限" : null); };
				loadStorage(); const timer = setInterval(loadStorage, 60000);
				return () => { active = false; clearInterval(timer); };
			}, []);

			if (css === null) return null;
			const viewSwitcher = !guideOpen && pageViews ? h("div", { className: "fs-view-bar" },
				h(Seg, {
					label: page.title + "分区",
					value: activeView,
					onChange: switchView,
					options: pageViews.map(([value, label]) => ({ value, label }))
				})) : null;
			const pane = guideOpen ? h(Onboarding, { onGo: jump, onDismiss: () => setShowGuide(false), notify })
				: subtab === "system" ? h(react.Fragment, null,
					Group({ title: "界面" }, Row({ title: "显示使用引导" }, h(Switch, { label: "显示使用引导", checked: guideVisible, onChange: setGuideVisibility }))),
					h(Boundary, { name: "本机版本" }, h(LocalVersion)))
				: subtab === "overview" ? h(ChunkTab, { file: "client.overview.js", pick: m => m.OverviewPane, failText: "概览加载失败", section: "overview", data: overview.value, jump })
				: subtab === "metrics" ? (activeView === "cache"
					? h(ChunkTab, { file: "client.overview.js", pick: m => m.OverviewPane, failText: "缓存统计加载失败", section: "cache", data: overview.value, jump })
					: h(ChunkTab, { file: "client.models.js", pick: m => m.ModelsPane, failText: "用量页加载失败", section: "usage", notify }))
				: subtab === "persona" ? h(ChunkTab, { file: "client.persona.js", pick: m => m.PersonaPane, failText: "人格页加载失败", section: activeView, notify, jump, onPersonaChange: setPersonaName })
				: subtab === "relationship" ? h(ChunkTab, { file: "client.persona.js", pick: m => m.PersonaPane, failText: "关系与成长页加载失败", section: activeView, notify, jump })
				: subtab === "expression" ? (activeView === "habits"
					? h(ChunkTab, { file: "client.behavior.js", pick: m => m.BehaviorPane, failText: "表达习惯加载失败", section: "habits", notify })
					: activeView === "quirks" ? h(ChunkTab, { file: "client.quirks.js", pick: m => m.QuirksPane, failText: "词包加载失败", notify })
					: h(ChunkTab, { file: "client.soul.js", pick: m => m.ActivityPane, failText: "表达库加载失败", section: activeView, notify }))
				: subtab === "draw" ? h(ChunkTab, { file: "client.draw.js", pick: m => m.DrawingPane, failText: "绘图设置加载失败", notify, pendingDraw })
				: subtab === "album" ? h(ChunkTab, { file: "client.album.js", pick: m => m.AlbumPane, failText: "私人相册加载失败", notify, jump })
				: subtab === "journal" ? (["thoughts", "changes"].includes(activeView)
					? h(ChunkTab, { file: "client.persona.js", pick: m => m.PersonaPane, failText: "记录页加载失败", section: activeView, notify, jump })
					: activeView === "diary" ? h(ChunkTab, { file: "client.behavior.js", pick: m => m.BehaviorPane, failText: "日记加载失败", section: "diary", notify })
					: activeView === "weekly" ? h(ChunkTab, { file: "client.soul.js", pick: m => m.InspectorPane, failText: "周记加载失败", section: "weekly", notify, jump, destination })
					: h(ChunkTab, { file: "client.soul.js", pick: m => m.ActivityPane, failText: "动态加载失败", section: "activity", notify }))
				: subtab === "life" ? h(LifePane, { data: life, refresh: loadLife, notify, overview })
				: subtab === "memories" ? (activeView === "pending"
					? h(PendingShares, { notify })
					: h(ChunkTab, { file: "client.soul.js", pick: m => m.InspectorPane, failText: "记忆管理加载失败", section: "memories", notify, jump, destination }))
				: subtab === "people" ? h(ChunkTab, { file: "client.soul.js", pick: m => m.InspectorPane, failText: "人物档案加载失败", section: "people", notify, jump, destination })
				: subtab === "works" ? h(ChunkTab, { file: "client.media.js", pick: (m) => m.MediaPane, failText: "作品与见闻页加载失败", notify })
				: subtab === "retrieval" ? (activeView === "retrieval"
					? h(RetrievalPane, { data: retrieval, refresh: loadRetrieval, notify, jump, destination, pendingEmbedding })
					: activeView === "rerank" ? h(ChunkTab, { file: "client.soul.js", pick: m => m.RerankPane, failText: "重排模型加载失败", section: "rerank", jump, notify, pendingRerank })
					: h(ChunkTab, { file: "client.soul.js", pick: m => m.InspectorPane, failText: "检索测试加载失败", section: "recall-test", notify, jump, destination }))
				: subtab === "sessions" ? h(SessionsPane, { data: sessions.value, refresh: sessions.refresh, notify, jump })
				: subtab === "qq" ? (activeView === "qq"
					? h(ChannelPane, { data: channels, refresh: loadChannels, notify })
					: activeView === "qq-habits" ? h(react.Fragment, null,
						h(ChunkTab, { file: "client.behavior.js", pick: m => m.BehaviorPane, failText: "QQ 习惯加载失败", section: "qq-habits", notify }),
						h(ChunkTab, { file: "client.behavior.js", pick: m => m.BehaviorPane, failText: "QQ 合批设置加载失败", section: "conversation-qq", notify, pendingConversation, destination, conversationSections }))
					: h(ChunkTab, { file: "client.behavior.js", pick: m => m.BehaviorPane, failText: "群设定加载失败", section: "groups", notify }))
				: subtab === "bili" ? h(BiliPane, { data: channels, refresh: loadChannels, notify })
				: subtab === "douyin" ? h(ChunkTab, { file: "client.douyin.js", pick: (m) => m.DouyinPane, failText: "抖音页加载失败", data: channels, refresh: loadChannels, notify })
				: subtab === "voice-room" ? (activeView === "room-voice"
					? h(react.Fragment, null,
						h(ChunkTab, { file: "client.overview.js", pick: m => m.OverviewPane, failText: "房间状态加载失败", section: "room-voice", data: overview.value, jump }),
						h(SensorProvidersCard))
					: activeView === "voice" ? h(ChunkTab, { file: "client.models.js", pick: m => m.ModelsPane, failText: "语音配置加载失败", section: "voice", notify, personaName })
					: h(ChunkTab, { file: "client.behavior.js", pick: m => m.BehaviorPane, failText: "语音提醒加载失败", section: "conversation-room", notify, pendingConversation, destination, conversationSections }))
				: subtab === "desktop-pet" ? h(DesktopPetPane, { data: channels, refresh: loadChannels, notify })
				: subtab === "chat-models" ? (activeView === "chat-models"
					? h(ChunkTab, { file: "client.behavior.js", pick: m => m.BehaviorPane, failText: "主聊模型加载失败", section: "models", notify })
					: h(ChunkTab, { file: "client.models.js", pick: m => m.ModelsPane, failText: "功能模型加载失败", section: "models", notify }))
				: subtab === "conversation" ? (activeView === "conversation"
					? h(ChunkTab, { file: "client.behavior.js", pick: m => m.BehaviorPane, failText: "对话设置加载失败", section: "conversation-core", notify, pendingConversation, destination, conversationSections })
					: h(ChunkTab, { file: "client.models.js", pick: m => m.ModelsPane, failText: "联网搜索加载失败", section: "web", notify }))
				: activeView === "recovery" ? h(ChunkTab, { file: "client.overview.js", pick: m => m.OverviewPane, failText: "备份状态加载失败", section: "recovery", data: overview.value, jump })
				: h(ChunkTab, { file: "client.soul.js", pick: m => m.InspectorPane, failText: "备份与存档加载失败", section: activeView, notify, jump, destination });

			const label = guideOpen ? "使用引导" : page.title;
			return h("div", { className: "fs-host" }, h("div", { className: cx("fs", standalone ? "fs-standalone" : "fs-settings"), onPointerDown: () => { hasInteracted.current = true; }, onKeyDown: () => { hasInteracted.current = true; } },
				css === "" ? null : h("style", { "data-plugin-css": `${PLUGIN_ID}/panel.css` }, css),
				h("div", { className: "fs-side", ref: header }, h("div", { className: "fs-side-inner" },
					h(GroupedTabs, { value: tab, onChange: goTab, name: overview.value?.personaName || personaName },
						h(SettingSearch, { prefix, onGo: jump }),
						guideVisible ? h("button", { type: "button", className: "fs-guide-link", onClick: () => { if (canLeave()) setShowGuide(!guideOpen); } },
							Icon("info", 15), guideOpen ? "返回设置" : "使用引导") : null),
					guideOpen ? null : h("div", { className: "fs-subnav-row" }, h(Tabs, { items: SUBTABS[tab], value: subtab, onChange: goSetting, prefix })))),
				h("main", { className: cx("fs-main", dashboard && "fs-dashboard") },
					h("header", { className: "fs-main-head" }, h("h2", { ref: heading, tabIndex: -1, className: "fs-main-title" }, label),
						isOverviewView ? h("div", { className: "fs-refresh" },
							overview.value && h("span", null, localTime(overview.value.at, "clock"), " 更新"),
							h("button", { type: "button", onClick: overview.refresh, disabled: overview.loading, "aria-label": "刷新运行状态" }, Icon("refresh", 15), "刷新")) : null,
						storageWarning ? h("span", { role: "status", style: { marginLeft: "auto" } }, Button({ variant: "ghost", onClick: () => jump("archives") }, storageWarning))
							: related ? h("button", { type: "button", className: "fs-related-link", onClick: () => jump(related.id) }, related.title, Icon("arrow", 14)) : null),
					h("div", { className: "fs-pane", role: guideOpen ? "region" : "tabpanel", id: `${prefix}-tabpanel`,
						"aria-labelledby": guideOpen ? undefined : `${prefix}-tab-${subtab}`, "aria-label": guideOpen ? label : undefined, key: `${tab}:${subtab}:${activeView}` },
						viewSwitcher, resource && h(LoadNotice, { resource }), h(Boundary, { name: "这一页" }, pane))),
				toast === null ? null : h("div", { className: "fs-toast", role: "status", key: toast.key }, toast.text)));
		}

		// 同一组件可在设置弹窗或宿主主面板内渲染；只改变承载容器。
		function FishSoulPage() {
			return h("div", { className: "fs-page-shell" },
				h("div", { className: "fs-page-scroll" }, h(FishSoulSection, { standalone: true })));
		}

		function FishSoulPanelIcon({ size = 16 } = {}) {
			return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				h("path", { d: "M21 11.5c0 4.4-4 8-9 8a10 10 0 0 1-3.8-.7L3 21l1.3-5A7.6 7.6 0 0 1 3 11.5c0-4.4 4-8 9-8s9 3.6 9 8ZM12 15c-1.6-1.2-4-3-4-4.8A2.1 2.1 0 0 1 12 9a2.1 2.1 0 0 1 4 1.2c0 1.8-2.4 3.6-4 4.8Z" }));
		}

		// 一轮内的追加消息会让 DSH 把前一步答复收进过程。这里只用追加消息的
		// DSH id 查询 QQ 出站回执，不从会话内容、思考或模型草稿重建正文。
		const QQ_RECEIPT = "fish-soul-qq-receipt";
		const qqReceiptNode = {
			kind: QQ_RECEIPT,
			target: "chat",
			match: {
				"user/message": event => {
					const { id, source } = event.data ?? {};
					if (event.surfaceOp !== "append" || source?.kind !== "fish-soul/qq" ||
						source.chatType !== "private" || String(source.messageId ?? "").startsWith("poke-") ||
						typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return null;
					return { id, role: "start" };
				}
			},
			start: (_, match) => match.event.seq,
			update: context => context.state,
			buildViewNode({ key, id, start, state }) {
				const location = start?.location;
				if (location?.kind !== "step" || !(location.step.step > 1) ||
					location.turn.status !== "closed" || location.turn.end?.data.reason.kind !== "completed") return null;
				return { key, id, kind: QQ_RECEIPT, target: "chat", anchorSeq: state, location,
					visibility: "visible", groupTree: "turn", data: {} };
			}
		};

		function QqReceipt({ id }) {
			const [parts, setParts] = react.useState([]);
			react.useEffect(() => {
				const controller = new AbortController();
				const { signal } = controller;
				let timer;
				const deadline = setTimeout(() => controller.abort(), 65_000);
				async function read(attempt) {
					if (signal.aborted) return;
					const result = await api("GET", "/qq/held-receipt?id=" + encodeURIComponent(id), undefined, signal);
					if (signal.aborted) return;
					if (Array.isArray(result?.parts)) {
						const sent = result.parts.filter(p => typeof p?.text === "string" && p.text.trim() && typeof p.voice === "boolean");
						if (sent.length) setParts(sent);
					}
					if (result?.pending === true && attempt < 10) {
						timer = setTimeout(() => read(attempt + 1), Math.min(500 * 2 ** attempt, 8000));
					} else clearTimeout(deadline);
				}
				void read(0);
				return () => { controller.abort(); clearTimeout(timer); clearTimeout(deadline); };
			}, [id]);
			if (!parts.length) return null;
			return h("div", { style: { display: "grid", gap: 8, overflowWrap: "anywhere" } },
				h("small", { style: { color: "var(--dsw-alias-label-tertiary, inherit)" } }, "已发至 QQ"),
				...parts.map((part, index) => h("div", { key: index, style: { whiteSpace: "pre-wrap" } },
					part.voice ? "〔语音〕" : null, part.text)));
		}

		function QqReceiptSeat({ node, turnProcess, useQqChatSettings }) {
			// groupTree 为 turn 的节点自身不可折叠。完全展开模式也可能保留旧的 open=false。
			const verbose = useQqChatSettings(settings => settings.value?.transcriptView === "verbose");
			if (verbose || turnProcess?.open !== false || !turnProcess.hasContent) return null;
			return h(QqReceipt, { key: node.id, id: node.id });
		}

		// DSH supplies the session ID for this header. Never infer it from the
		// URL, local storage or the most recently updated session.
		function BindOwnerAction({ sessionId, useSessions }) {
			const child = useSessions(state => {
				const row = state.byId[sessionId];
				return row?.origin === "subagent" || !!row?.parentSession || row?.delegationDepth > 0;
			});
			const [anchor, setAnchor] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			react.useEffect(() => {
				setAnchor(null);
				if (child || !sessionId) return;
				let request;
				function refresh() {
					request?.abort();
					const controller = request = new AbortController();
					api("GET", "/sessions/owner-anchor", undefined, controller.signal).then(result => {
						if (!controller.signal.aborted) setAnchor(result.ok ? { ...result, forSession: sessionId } : null);
					});
				}
				refresh();
				window.addEventListener?.("fish-soul:owner-binding", refresh);
				window.addEventListener?.("focus", refresh);
				return () => {
					request.abort();
					window.removeEventListener?.("fish-soul:owner-binding", refresh);
					window.removeEventListener?.("focus", refresh);
				};
			}, [sessionId, child]);
			if (child || !sessionId || !anchor?.targetChannel || anchor.forSession !== sessionId) return null;
			const bound = anchor.sessionId === sessionId;
			async function bind() {
				if (busy || bound || !window.confirm(bindingPrompt(anchor.sessionId, sessionId))) return;
				setBusy(true);
				const result = await api("POST", "/sessions/bind-owner", { sessionId, targetChannel: anchor.targetChannel });
				setBusy(false);
				if (!result.ok) window.alert(result.error || "绑定失败，请刷新后重试");
				else if (result.sessionId === sessionId) {
					setAnchor({ ...anchor, sessionId, channelId: anchor.targetChannel });
					if (result.warning) window.alert(result.warning);
				}
				window.dispatchEvent?.(new Event("fish-soul:owner-binding"));
			}
			return h("button", {
				type: "button", disabled: busy || bound, onClick: bind,
				title: bound ? "已绑定为陪伴主会话" : "在当前对话中使用主人记忆和陪伴工具",
				style: { fontSize: "12px", color: "inherit", opacity: bound ? 0.65 : 1, whiteSpace: "nowrap", cursor: busy || bound ? "default" : "pointer" }
			}, busy ? "绑定中…" : bound ? "已绑定主会话" : bindLabel(anchor.sessionId));
		}

		function apply(ctx) {
			ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
				name: "conversation.session.header.actions", id: "soul-owner-bind", order: 30
			}, BindOwnerAction));
			ctx.inject?.(["uiConversation", "configForms", "slots"], scope => {
				if (!scope.uiConversation?.events?.register || !scope.configForms?.get) return;
				scope.slots.inject("conversation.chat.node", function* () {
					const qqChatSettings = scope.configForms.get("ui-chat");
					if (!qqChatSettings) return;
					yield scope.slots.register({
						name: "conversation.chat.node", key: QQ_RECEIPT,
						inject: () => ({ hooks: { qqChatSettings } })
					}, QqReceiptSeat);
					yield scope.uiConversation.events.register(qqReceiptNode);
				});
			});
			ctx.effect(() => ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "fish-soul",
				order: 60,
				label: () => "伙伴设置"
			}, FishSoulSection)), `${PLUGIN_ID}: panel`);
			// main 先于入口注册；主面板不存在的旧宿主只保留设置页。
			ctx.effect(() => ctx.slots.inject("main", function* () {
				yield ctx.slots.register({ name: "main", key: PLUGIN_ID }, FishSoulPage);
				yield ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
					name: "sidebar.panellist", id: PLUGIN_ID, order: 2, label: () => "伙伴"
				}, FishSoulPanelIcon));
				// 卸载当前页前回到会话；layout 为可选服务，不阻塞旧宿主。
				yield () => {
					const layout = typeof ctx.get === "function" ? ctx.get("layout") : null;
					if (layout?.panelInfo?.getSnapshot()?.activePanelId === PLUGIN_ID) layout.selectPanel(null);
				};
			}), `${PLUGIN_ID}: main panel`);
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

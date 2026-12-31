// Fish Soul · read-only status pages. The controls below navigate to the existing editors.
window.__ModuleLoader__.load({
	id: "@zhaoyue-soul/core",
	chunk: "client.overview.js",
	factory: (require) => {
		const react = require("react");
		const h = react.createElement;
		const num = n => Number.isFinite(n) ? n.toLocaleString("zh-CN") : "—";
		const pct = s => s?.cacheReadPct == null ? "—" : s.cacheReadPct.toFixed(2) + "%";
		const yes = v => v == null ? "未读取" : v ? "已开启" : "已关闭";
		const label = entry => entry?.model ? [entry.model, entry.effort].filter(Boolean).join(" · ") : "沿用主聊默认";
		const brainNames = { siwc: "ChatGPT 订阅", acp: "Neon（ACP）", api: "常规 API" };
		function mainModel(models) {
			if (!models) return "状态未读取";
			const brain = models.ownerBrain;
			if (brain?.route === "acp") return (brain.acpModel || "Neon（ACP）") + " · " + (brain.available ? brain.effort : "agy 未就绪，按规则回退 API");
			if (brain?.route !== "api" && models.subscriptionSelected !== false) {
				if (models.enabled && models.connected && !models.cooldownUntil) return "订阅优先 · " + label(models.subscription);
				return "订阅未就绪 · 备用 " + label(brain?.fallbackApi ?? models.api);
			}
			return "API · " + label(models.api);
		}
		const unit = item => ({ active: "运行中", inactive: "未运行", activating: "启动中", deactivating: "停止中", failed: "异常" })[item?.status] ?? "未读取";
		const channelLabels = { qq: "QQ", room: "房间", desktop: "桌宠" };
		const liveChannelLabels = { web: "Web", qq: "QQ", desktop: "桌宠", room: "房间", bili: "B 站" };
		const routeLabels = { siwc: "订阅", api: "API", acp: "ACP", other: "其他" };
		const badges = {
			heart: "M12 20.5 4.2 13a5.5 5.5 0 0 1 7.8-7.8 5.5 5.5 0 0 1 7.8 7.8Z",
			sprout: "M5 20h14M12 20v-7M12 15Q3 15 3 7q9 0 9 8Zm0-3q0-9 9-9 0 9-9 9Z",
			rank: "M3 5h10M3 12h7M3 19h4M17 6v14m-4-4 4 4 4-4",
			voice: "M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4",
			room: "M3 10 12 3l9 7v9q0 2-2 2H5q-2 0-2-2ZM8 13v2m4-5v8m4-6v4",
			smiling: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8.5 9v.5m7-.5v.5M8 14q4 5 8 0",
			cache: "M4 20h16M5 16v-3m7 3V4m7 12V8",
			chip: "M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
			memory: "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0Zm0 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0",
			backup: "m12 3 8 3v6q0 6-8 10-8-4-8-10V6ZM8.5 12l2.5 2.5 5-5",
			arrow: "m10 6 6 6-6 6", tick: "m5 12 4 4 10-10", issue: "M12 7v6m0 4h.01M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0"
		};
		function glyph(name, size = 18) {
			return h("svg", { width: size, height: size, viewBox: "0 0 24 24", strokeWidth: 1.8, stroke: "currentColor",
				fill: "none", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d: badges[name] }));
		}
		const dot = (text, tone = "") => h("span", { className: "fs-indicator", "data-tone": tone }, text);
		const state = item => dot(unit(item), item?.status === "active" ? "good" : item?.status === "failed" ? "bad" : "");
		function link(title, onClick) {
			return h("button", { type: "button", className: "fs-link", onClick }, title, glyph("arrow", 14));
		}
		function tile(icon, title, detail, onClick, tone) {
			return h("button", { type: "button", className: "fs-jump", onClick },
				h("span", { className: "fs-jump-icon", "data-tone": tone }, glyph(icon, 19)),
				h("span", { className: "fs-jump-copy" }, h("strong", null, title), h("span", null, detail)), glyph("arrow", 15));
		}
		function group(title, ...children) {
			return h("section", { className: "fs-summary-group" }, h("h3", null, title), ...children);
		}
		function fact(title, content, hint) {
			return h("div", { className: "fs-fact" }, h("span", null, title), h("strong", null, content), hint && h("small", null, hint));
		}
		function shortWindow(cache) {
			const period = cache?.last24h ?? cache?.sinceDeployment;
			if (!period) return "暂无统计快照";
			return [period.stale ? "快照已过期" : cache.last24h ? "最近 24 小时" : "上线以来",
				period.total.inputTokens ? "读缓存 " + pct(period.total) : "暂无可统计输入"].join(" · ");
		}
		function backupLabel(b) {
			return !b ? "暂无本地回执" : !b.valid ? "日包与回执待核对" : b.stale ? "日包已超过 30 小时" :
				!b.router || b.cloud !== "verified" || !b.cold ? "备份回执待核对" : "三项回执齐全";
		}
		// A small lake drawn for this panel. The sky follows the instance clock, independent of the host theme.
		function Lake({ night }) {
			const path = (d, props) => h("path", { d, ...props });
			return h("svg", { viewBox: "0 0 352 138", preserveAspectRatio: "xMaxYMax meet", className: "fs-lake", fill: "none", "aria-hidden": true },
				h("circle", { cx: 242, cy: 46, r: 32, fill: "var(--lake-sun)", opacity: .16 }),
				h("circle", { cx: 242, cy: 46, r: 23, fill: "var(--lake-sun)" }),
				night && h("circle", { cx: 251, cy: 39, r: 19, fill: "var(--lake-sky)" }),
				h("g", { fill: "var(--lake-sun)" }, path("M132 18l1.7 5 5 1.7-5 1.7-1.7 5-1.7-5-5-1.7 5-1.7ZM289 30l1.2 3.6 3.6 1.2-3.6 1.2-1.2 3.6-1.2-3.6-3.6-1.2 3.6-1.2Z"),
					h("circle", { cx: 174, cy: 16, r: 1.7 }), h("circle", { cx: 312, cy: 23, r: 1.5 })),
				path("M50 104Q86 100 122 84T210 78Q246 82 297 55Q325 40 352 42V138H50Z", { fill: "currentColor", opacity: .08 }),
				path("M0 119C90 120 89 90 187 96S280 77 352 74V138H0Z", { fill: "currentColor", opacity: .13 }),
				path("M12 133C92 118 137 106 213 116S312 89 352 90V138H12Z", { fill: "currentColor", opacity: .15 }),
				h("g", { stroke: "currentColor", strokeLinecap: "round", strokeWidth: 1.6, opacity: .58 },
					path("M94 114h42m7 0h13m68-20h35m9 0h6m-25 9h42m-91 24h12M69 97h28m-11 6h23M134 49h24m4 0h5M145 56h11")),
				h("g", { fill: "currentColor" },
					path("M132 91h83l-10 11h-56q-9 0-17-11Z"),
					path("M169 31v55h-34q19-24 34-55Z", { opacity: .75 }),
					path("M175 39v47h32q-9-25-32-47Z", { opacity: .44 })),
				path("M170 27v66m-27 14h57m-38 5h19", { stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" }),
				path("M170 27l22 5-22 6Z", { fill: "var(--lake-sun)" }));
		}
		const sourceNames = { siwc: "ChatGPT 订阅", bili: "B 站", douyin: "抖音", group: "QQ 群管理",
			room: "房间语音", "desktop-pet": "桌宠", device: "设备", plugin: "插件" };
		const deliveryLabels = {
			pending: "等待发送", sending: "等待回执", sent: "QQ 已受理", failed: "发送失败", unknown: "投递结果未知",
			muted: "仅面板记录", cancelled: "已取消", superseded: "已合并"
		};
		const eventNames = { failure: "首次报告", update: "更新", recovery: "恢复", event: "事件" };
		function NoticeHistory({ api, ui, at, count }) {
			const { Button, Select, Tag, localTime } = ui;
			const [open, setOpen] = react.useState(false);
			const [result, setResult] = react.useState(null);
			const [filters, setFilters] = react.useState({});
			const [limit, setLimit] = react.useState(8);
			react.useEffect(() => {
				if (!open) return;
				let live = true;
				api("GET", "/inspector/owner-notices").then(r => { if (live) setResult(r); });
				return () => { live = false; };
			}, [open, at, api]);
			const items = result?.items ?? [];
			const format = time => localTime(time, "date") + " " + localTime(time, "clock");
			const filter = (key, title, options) => Select({
				"aria-label": title, value: filters[key] || "",
				onChange: e => { setFilters({ ...filters, [key]: e.target.value }); setLimit(8); }
			}, h("option", { value: "" }, title), ...Object.entries(options).map(([value, label]) => h("option", { value, key: value }, label)));
			const sources = Object.fromEntries([...new Set(items.map(row => row.source))].map(s => [s, Object.hasOwn(sourceNames, s) ? sourceNames[s] : s]));
			const phases = { open: "未恢复", recovered: "已恢复", closed: "已停止跟踪", event: "单次事件" };
			const phase = row => row.event ? "event" : row.recoveredAt ? "recovered" : row.closedAt ? "closed" : "open";
			const rows = items.filter(row => (!filters.source || row.source === filters.source)
				&& (!filters.days || row.lastAt >= at - Number(filters.days) * 86400000)
				&& (!filters.phase || phase(row) === filters.phase)
				&& (!filters.delivery || row.deliveries.some(d => d.notice === filters.delivery)));
			return h("section", { className: "fs-status-section", "aria-label": "系统通知" },
				h("div", { className: "fs-report-head" },
					h("h3", null, "系统通知 ", count ? Tag(count + " 项未恢复", "warning") : null),
					Button({ "aria-expanded": open, onClick: () => { setOpen(!open); if (open) setResult(null); } }, open ? "收起记录" : "查看记录")),
				open && (!result?.ok ? h("span", { role: "status", className: "fs-caption" }, result ? result.error || "暂时无法读取通知" : "读取中…")
					: h(react.Fragment, null,
						h("div", { className: "fs-notice-filters" },
							filter("source", "全部来源", sources), filter("days", "全部时间", { 1: "近 24 小时", 7: "近 7 天", 30: "近 30 天" }),
							filter("phase", "全部事件", phases), filter("delivery", "全部投递状态", deliveryLabels)),
						h("p", { className: "fs-caption" }, rows.length ? "共 " + rows.length + " 条。按最近更新时间筛选。展开查看事件与投递时间。结果未知的通知不会自动重发。" : "没有符合条件的记录。"),
						rows.slice(0, limit).map(row => h("details", { className: "fs-more", key: row.id },
							h("summary", null, sources[row.source], " · ", phases[phase(row)], " · ", deliveryLabels[row.notice], " · ", format(row.firstAt)),
							h("div", null, row.reason),
							h("p", null, [
								row.lastSuccessAt && "上次成功 " + format(row.lastSuccessAt),
								(row.event ? "记录时间 " : "首次发现 ") + format(row.firstAt),
								row.fallbackAt && "首次实际回退 " + format(row.fallbackAt),
								phase(row) === "open" && row.lastAt > row.firstAt && "最近更新 " + format(row.lastAt),
								row.recoveredAt && "恢复时间 " + format(row.recoveredAt),
								row.closedAt && "结束跟踪 " + format(row.closedAt)
							].filter(Boolean).join(" · ")),
							row.deliveries.map((d, i) => h("div", { key: i },
								format(d.at), " · ", eventNames[d.kind], " · ", deliveryLabels[d.notice],
								d.sentAt ? "（" + format(d.sentAt) + "）" : "",
								d.attemptAt && !d.sentAt ? " · 上次尝试 " + format(d.attemptAt) : "",
								d.notice === "pending" && d.retryAt ? " · 计划重试 " + format(d.retryAt) :
									d.retries ? " · 已安排重试 " + d.retries + " 次" : "",
								d.kind !== "recovery" && d.reason !== row.reason ? " · " + d.reason : "")))),
						rows.length > limit && Button({ onClick: () => setLimit(limit + 8) }, "显示更多"))));
		}
		function Home({ api, data, jump, ui }) {
			const { localTime, casualLabel, hoursLabel } = ui;
			const { at, host, qq, models, behavior, growth, voice, memory, casual } = data;
			const d = new Date(localTime(at, "date") + "T00:00:00Z");
			const hour = Number(localTime(at, "time").slice(0, 2));
			const night = hour < 6 || hour >= 18;
			const settings = host.services?.room?.settings;
			const morningTime = ui.morningLabel(host.morning, at);
			const stats = casual ? `${casual.sentToday} / ${casual.maxPerDay}${casual.unanswered ? " · 未回 " + casual.unanswered : ""}` : "—";
			const snapshot = host.backup;
			const room = settings?.backend === "eres2netv2" ? "ERes2NetV2" : unit(host.services?.room);
			const memoryStatus = !memory ? "状态未读取" : !memory.embedding ? "关键词" :
				memory.status === "error" ? "向量索引异常" :
				memory.status === "stale" ? "向量待重建" : memory.status === "building" ? "索引重建中" :
					memory.status === "paused" ? "重建已暂停" : memory.model ?? "嵌入未配置";
			return h(react.Fragment, null,
				h("section", { className: "fs-day", "data-night": night, "aria-label": "今日状态" },
					h("div", { className: "fs-day-top" },
						h(Lake, { night }),
						h("div", { className: "fs-day-copy" },
							h("div", { className: "fs-date" }, `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日　星期${"日一二三四五六"[d.getUTCDay()]}　·　${ui.timeZoneLabel}`),
							h("div", { className: "fs-day-title" }, h("h3", null, data.personaName ? `${data.personaName}的今天` : "今天的陪伴"),
								h("button", { type: "button", onClick: () => jump("sessions") }, dot(data.ownerBound ? "主会话已绑定" : "设置主会话", data.ownerBound ? "good" : "warn")),
								qq.enabled ? h("button", { type: "button", onClick: () => jump("qq", "qq") }, dot(qq.connected ? "QQ 在线" : "QQ 未连接", qq.connected ? "good" : "warn")) : null),
							qq.enabled ? link("主动开口 · " + casualLabel(casual), () => jump("life")) : link("可选接入", () => jump("qq")))),
					h("div", { className: "fs-day-stats" },
						fact("今日冒泡", stats), fact("早安插画", morningTime),
						fact("QQ 语音合成余量", voice?.enabled ? `${num(voice.ttsLeft)} / ${num(voice.ttsLimit)}` : voice ? "已关闭" : "—"))),
				h(NoticeHistory, { api, ui, at, count: data.openNotices }),
				h("div", { className: "fs-dashboard-cols" },
					group("陪伴与表达",
						tile("heart", "恋人基线", data.partner ? "当前卡已启用 · 主人专属" : "当前卡未启用", () => jump("relationship"), "rose"),
						tile("sprout", "人格成长", !growth ? "状态未读取" : !growth.enabled ? "成长已关闭" : !growth.autoExtract ? "自动整理已关闭" :
							[growth.active + " 条生效", growth.pending ? growth.pending + " 条待确认" : growth.lastEvidenceAt ?
								"最近证据 " + localTime(growth.lastEvidenceAt).slice(0, 5) : growth.observing + " 条观察中"].join(" · "), () => jump("growth"), "aqua"),
						tile("smiling", "心情与贴图", !behavior ? "状态未读取" : (behavior.mood ? "心情影响混发" : "心情影响已关闭") + " · 纯贴图保留", () => jump("habits"), "amber"),
						tile("voice", "语音与音色", !voice ? "状态未读取" : !voice.enabled ? "语音已关闭" :
							!voice.ttsReady ? "合成配置待检查" : [voice.tts, voice.expressive != null ? "表达" + yes(voice.expressive) : "已配置"].join(" · "), () => jump("voice"), "aqua"),
						tile("room", "房间语音", [room, settings?.followSeconds != null ? settings.followSeconds + " 秒续聊" : "声纹与本地服务"].join(" · "), () => jump("room-voice"), "violet")),
					group("模型与维护",
						tile("chip", "主聊模型", mainModel(models), () => jump("chat-models", "chat-models")),
						tile("memory", "向量索引", memoryStatus + (memory?.embedding && memory.total ? ` · ${num(memory.total - memory.missing)} / ${num(memory.total)}` : ""), () => jump("retrieval"), "violet"),
						tile("rank", "重排模型", !memory ? "状态未读取" : memory.rerank.enabled ?
							`${memory.rerank.model || "重排已启用"} · 最多 ${memory.rerank.maxCandidates} 条 · 门槛 ${memory.rerank.minScore}` : "已关闭 · 关键词筛选", () => jump("rerank"), "amber"),
						tile("cache", "三端缓存", shortWindow(host.cache), () => jump("cache"), "aqua"),
						tile("backup", "备份与版本", host.services?.healthJob?.ok === false ? "备份预检失败 · 查看详情" :
							host.services?.healthJob?.at && at-host.services.healthJob.at > 90*60000 ? "备份预检结果已过期" : (snapshot ? snapshot.day.slice(5) + " · " : "") + backupLabel(snapshot), () => jump("recovery")))),
				h("div", { className: "fs-footer-links" }, link("冒泡时段 " + hoursLabel(casual?.hours), () => jump("life")),
					link("主人档案", () => jump("people")), link("表情包", () => jump("stickers")), link("最近动态", () => jump("activity"))));
		}
		const timeMs = n => Number.isFinite(n) ? n >= 1000 ? (n/1000).toFixed(2) + " 秒" : num(n) + " ms" : "—";
		const ratio = (r,t) => Number.isFinite(r) && t > 0 ? (100*r/t).toFixed(1) + "%" : "—";
		const quantiles = v => v ? timeMs(v.p50) + " / " + timeMs(v.p95) : "—";
		function matrix(name, headings, rows, className) {
			return h("div", { className:"fs-table-scroll", tabIndex:0 }, h("table", { "aria-label":name, className },
				h("thead", null, h("tr", null, headings.map(s=>h("th", {key:s,scope:"col"},s)))),
				h("tbody", null, rows.map(([label,...cells],index)=>h("tr", {key:label + index},
					h("th",{scope:"row"},label),cells.map((s,i)=>h("td",{key:i,"data-heading":className && headings[i+1]},s)))))));
		}
		function TimingReport({selected}) {
			const q = selected.delivery, first = selected.first, next = selected.next, bili = selected.biliOwner;
			const line = (label,s) => [label,num(s?.calls),pct(s),ratio(s?.cacheHits,s?.usageCalls),num(s?.toolCalls),quantiles(s?.turn)];
			return h("section",{className:"fs-status-section"},
				h("h3",null,"新轮和续步"),
				first ? matrix("按轮次和渠道比较",["范围","步骤","输入复用","命中率","工具调用","首字 P50 / P95"],
					[line("新轮首步",first),...Object.entries(channelLabels).map(([k,n])=>line(n+" 首步",selected.firstByChannel[k])),
						line("同轮续步",next)]) : h("p",{className:"fs-caption"},"等待新版统计快照。"),
				h("p",{className:"fs-caption"},"首字从本轮第一个模型步骤开始计时，包含途中工具等待。"),
				h("h3",null,"B 站主人私信"),
				bili ? matrix("B 站主人私信路由",["范围","步骤","订阅","Sol API","其他","输入复用","命中率"],
					[["首步",bili.first],["续步",bili.next]].map(([label,s])=>[label,num(s.calls),
						num(s.subscription),num(s.solApi),num(s.other),pct(s),ratio(s.cacheHits,s.usageCalls)]))
					: h("p",{className:"fs-caption"},"当前快照没有可核对的 B 站主人绑定或统计。"),
				bili && h("p",{className:"fs-caption"},"仅统计并入主人主会话的已完成私信，按实际模型回执单列，不计入三端合计。"),
				h("h3",null,"QQ 实际等待"),
				!q ? h("p",{className:"fs-caption"},"计时日志不可用。") :
					h(react.Fragment,null,
						h("div",{className:"fs-facts"},
							fact("批末到正文回执",timeMs(q.receipt?.p50),"P95 "+timeMs(q.receipt?.p95)+" · "+num(q.receipt?.n ?? 0)+" 轮"),
							fact("等候合批",timeMs(q.batch?.p50),"P95 "+timeMs(q.batch?.p95)),
							fact("记忆召回",timeMs(q.recall?.p50),"P95 "+timeMs(q.recall?.p95))),
						h("p",{className:"fs-caption"},"同批向量复用 "+num(q.reused)+" / "+num(q.precomputed)+" · 提前处理 "+num(q.short)+" 轮 · 补话 "+num(q.follow)+" 次 · 失败 "+num(q.failed)+" 轮。各阶段可能重叠。")));
		}
		const modeNames = {OBS:"自动观察",CHAT:"共享问答",DETAIL:"细看",SUMMARY:"共享小结"};
		const visionModes = { direct:"主聊直读", extract:"独立提取", fallback:"备用读图", text:"纯文字", unavailable:"降级为文字" };
		const clueSize = (size, cut) => num(size) + " 字" + (cut ? "（已截断）" : "");
		function ScreenReport({period,live}) {
			const [brief,setBrief] = react.useState(!!live && (!period || live.recent?.length > 0));
			const s = brief ? live : period;
			const rows = Object.entries(modeNames).map(([k,label])=>[label,s?.byKind[k]]);
			const a = s?.audio, samples = rows.some(([,r])=>r?.requests || r?.calls);
			return h("section",{className:"fs-status-section"},
				h("div",{className:"fs-report-head"},h("h3",null,"屏幕陪伴"),
					h("div",{className:"fs-period",role:"group","aria-label":"共享统计时段"},
						h("button",{type:"button","aria-pressed":!brief,onClick:()=>setBrief(false)},"跟随上方时段"),
						h("button",{type:"button","aria-pressed":brief,onClick:()=>setBrief(true)},"近 5 分钟"))),
				!s ? h("p",{className:"fs-missing"},brief?"近期共享日志不可用。":"没有该时段的共享快照。") :
				h(react.Fragment,null,
					samples ? h(react.Fragment,null,
						s.recent?.length > 0 && h(react.Fragment,null,
							h("h4",null,"最近成功的共享提问"),
							matrix("最近成功的共享提问",["入口","画面处理","当前帧 / 参考帧","本地观察","时间线","请求耗时"],
								s.recent.map(r=>[modeNames[r.kind],visionModes[r.visionMode],num(r.currentFrames)+" / "+num(r.historyFrames),
									clueSize(r.observationChars,r.observationTruncated),clueSize(r.timelineChars,r.timelineTruncated),timeMs(r.ms)])),
							h("p",{className:"fs-caption"},"最新一轮排在最上方。帧数为桌宠提交的图片数，字数为本轮保留量。降级为文字时备用模型看不到图片。")),
						matrix("屏幕陪伴各入口",["入口","成功 / 请求","独立步骤","输入复用","首步复用","首字中位","工具报错 / 调用"],
							rows.map(([name,r])=>[name,num(r?.ok)+" / "+num(r?.requests),num(r?.calls),pct(r),
								ratio(r?.firstRead,r?.firstInput),timeMs(r?.firstTextMs),num(r?.toolResultErrors)+" / "+num(r?.toolCalls)])),
						h("details",{className:"fs-more"},h("summary",null,"用量、跳过和异常"),
							matrix("分模式用量",["入口","读 / 输入","缓存写","步骤命中","缺用量","跳过","中止","失败","请求 P50 / P95"],
								rows.map(([name,r])=>[name,num(r?.cacheReadTokens)+" / "+num(r?.inputTokens),num(r?.cacheWriteTokens),
									ratio(r?.cacheHits,r?.usageCalls),r?num(r.calls-r.usageCalls):"—",num(r?.skipped),num(r?.aborted),num(r?.failed),quantiles(r?.requestMs)]))),
						h("p",{className:"fs-caption"},"主聊直读的模型步骤和缓存计入桌宠。此处只统计独立视觉步骤，成功请求计时包含工具往返。小结写入后计成功。")) :
						h("p",{className:"fs-caption"},"这个时段还没有共享样本。"),
					h("p",{className:"fs-caption"},"普通语音重放命中 "+num(a.hits)+" / "+num(a.hits==null || a.misses==null ? null : a.hits+a.misses)+"。共享语音不使用重放缓存。"),
					s.invalid > 0 && h("p",{className:"fs-warn"},"有 "+num(s.invalid)+" 条指标不完整。"),
					h("p",{className:"fs-caption"},brief?"近 5 分钟只看已有日志，随面板刷新。":"只包含新版上线后的记录，每 15 分钟采样，独立于三端总量。")));
		}
		const transportLabels = { "ws-incremental": "WS 增量", "ws-full": "WS 全量", http: "HTTP 直连", "http-fallback": "HTTP 回退" };
		const transportReasons = {
			continued: "接续上一响应", "cold-connection": "新建连接", "no-baseline": "缺少续传基线",
			"unconfirmed-response": "上一响应未确认", "settings-changed": "请求设置变化",
			"prefix-changed": "输入前缀变化", "previous-response-missing": "服务端找不到上一响应",
			"websocket-disabled": "未启用 WS", "independent-call": "独立请求",
			"ws-cooldown": "WS 冷却中", "socket-fallback": "WS 连接异常", "connection-limit": "WS 连接数达上限"
		};
		const measured = n => Number.isSafeInteger(n) && n >= 0;
		const quantity = (n, unit) => measured(n) ? num(n) + " " + unit : "—";
		const hasDocumentCounts = r => measured(r?.documentsCollapsed) || measured(r?.documentsRestored);
		const stepCounts = (r, a, unitA, b, unitB) => r.route === "siwc" && (measured(a) || measured(b))
			? quantity(a, unitA) + " / " + quantity(b, unitB) : "—";
		function transportStep(r) {
			if (r.route !== "siwc") return "—";
			// A legacy delta flag alone cannot distinguish a full WS request from HTTP.
			if (r.transport == null) return r.delta === 1 ? "增量续传" : r.delta === 0 ? "未增量续传" : "—";
			if (!Object.hasOwn(transportLabels, r.transport)) return "—";
			const reason = Object.hasOwn(transportReasons, r.transportReason) && transportReasons[r.transportReason];
			const split = r.transportReason === "prefix-changed" && measured(r.firstDifference)
				&& "首次分叉在第 " + num(r.firstDifference + 1) + " 条输入";
			return [transportLabels[r.transport], reason, split].filter(Boolean).join("\n");
		}
		function transportSummary(total) {
			// Enumerate known labels only. Older journals have no per-mode counters.
			const list = (labels, counts) => Object.entries(labels)
				.filter(([k]) => k !== "continued" && measured(counts?.[k]) && counts[k] > 0)
				.map(([k, label]) => label + " " + quantity(counts[k], "步")).join(" · ");
			const modes = list(transportLabels, total?.transportCounts);
			const reasons = list(transportReasons, total?.transportReasons);
			const documents = hasDocumentCounts(total);
			if (!modes && !documents && !measured(total?.imagesDropped) && !measured(total?.snapshotsRetired)) return null;
			return h("div", { className: "fs-caption" },
				h("div", { className: "fs-report-head" },
					h("h3", null, "SIWC 传输诊断", total.transportSteps > 0 && " · 已记录 " + quantity(total.transportSteps, "步")),
					h("span", null, modes)),
				reasons && h("p", null, "已记录的未续传原因 · ", reasons),
				h("p", null, "历史图片退出 ", quantity(total.imagesDropped, "张"), " · 上下文快照清理 ", quantity(total.snapshotsRetired, "份")),
				documents && h("p", null, "资料转摘要 ", quantity(total.documentsCollapsed, "条"), " · QQ 追问临时带回原文 ", quantity(total.documentsRestored, "条")));
		}
		function LiveAllReport({ liveAll, ui }) {
			const { localTime } = ui;
			const [showAll, setShowAll] = react.useState(false);
			if (!liveAll) return h("section", { className: "fs-status-section" },
				h("h3", null, "全渠道实时监控"),
				h("p", { className: "fs-caption" }, "实时监控日志不可用。"));
			const o = liveAll.owner, c = liveAll.companion, q = liveAll.delivery;
			const ot = o?.total;
			const showDocuments = o?.recent?.some(r => r.route === "siwc" && hasDocumentCounts(r));
			const ownerRows = Object.entries(liveChannelLabels).map(([k, label]) => {
				const s = o?.byChannel?.[k];
				return [label, num(s?.calls), s?.usageCalls ? num(s.cacheReadTokens) + " / " + num(s.inputTokens) : "—",
					pct(s), ratio(s?.deltaHits, s?.deltaSteps), timeMs(s?.firstTextMs),
					num(s?.toolResultErrors) + " / " + num(s?.toolCalls)];
			});
			const screenRows = Object.entries(modeNames).map(([k, label]) => {
				const r = c?.byKind?.[k];
				return ["共享·" + label, num(r?.calls), r?.usageCalls ? num(r.cacheReadTokens) + " / " + num(r.inputTokens) : "—",
					pct(r), "—", timeMs(r?.firstTextMs), num(r?.toolResultErrors) + " / " + num(r?.toolCalls)];
			});
			const hasAny = (ot?.calls ?? 0) > 0 || Object.values(c?.byKind ?? {}).some(r => r?.calls || r?.requests) || (q?.settled ?? 0) > 0;
			return h("section", { className: "fs-status-section" },
				h("div", { className: "fs-report-head" },
					h("h3", null, "全渠道实时监控"),
					h("span", { className: "fs-caption" }, "近 " + num(liveAll.windowMinutes ?? 60) + " 分钟 · 随概览刷新")),
				!hasAny ? h("p", { className: "fs-caption" }, "最近 " + num(liveAll.windowMinutes ?? 60) + " 分钟暂无新版实时请求记录，发一条消息后刷新即可看到。") :
				h(react.Fragment, null,
					h("div", { className: "fs-facts" },
						fact("主会话 · 供应商缓存复用", pct(ot), ot?.inputTokens ? num(ot.cacheReadTokens) + " / " + num(ot.inputTokens) + " Token · " + num(ot.calls) + " 步" : ot?.calls ? "暂无缓存用量回执" : "暂无主会话步骤"),
						fact("SIWC 增量续传", ratio(ot?.deltaHits, ot?.deltaSteps), ot?.deltaSteps ? num(ot.deltaHits) + " / " + num(ot.deltaSteps) + " 步" : "暂无 SIWC 样本"),
						fact("QQ 实时批末回执", timeMs(q?.receipt?.p50), q?.settled ? "合批 " + timeMs(q.batch?.p50) + " · 召回 " + timeMs(q.recall?.p50) + " · " + num(q.settled) + " 轮" : "近 1 小时无 QQ 轮次")),
					h("p", { className: "fs-caption" }, "缓存复用按供应商回报的读缓存 Token 占输入的比例计算，缺少缓存用量的步骤不计入。增量续传按已记录的订阅步骤计算，含 HTTP。WS 全量发送也可能命中缓存。"),
					q?.settled > 0 && q.confirmedParts != null && h("p", { className: "fs-caption" },
						"QQ 已记录段数，确认 "+num(q.confirmedParts)+" · 排队 "+num(q.queuedParts)+" · 结果未知 "+num(q.unknownParts)+" · 暂存 "+num(q.deferredParts)+
						"。部分送达 "+num(q.partial)+" 轮，中断 "+num(q.interrupted)+" 轮，续接 "+num(q.resumed)+" 轮。续接只表示下一轮收到参考文字。"),
					matrix("全渠道近一小时实时统计", ["渠道", "步骤", "读 / 输入", "输入复用", "增量续传", "首字中位", "工具报错 / 调用"], [...ownerRows, ...screenRows]),
					c?.recent?.length > 0 && h("p", { className: "fs-caption" }, "桌宠包含主聊直读。共享行单列独立视觉步骤。"),
					transportSummary(ot),
					o?.recent?.length > 0 && h("details", { className: "fs-more", open: true, "data-all-steps": showAll },
						h("summary", null, "最近 " + num(o.recent.length) + " 步实时请求（匿名）"),
						h("p", { className: "fs-caption" }, "首次分叉按输入条目从 1 计数，与 Token 数无关。图片只计本步退出上下文的历史图片。",
							showDocuments && "资料只计相对上一步的变化。同一步的资料变化未必导致分叉。", "— 表示未记录或不适用。"),
						matrix("最近主会话实时步骤", ["时间与入口", "输入 / 复用", "SIWC 传输与原因", "图片退出 / 快照清理",
							...(showDocuments ? ["资料转摘要 / 带回原文"] : []), "路由 / 模型 / 思考档位", "工具声明数", "首字", "合批 / 召回"],
							o.recent.map(r => [
								localTime(r.at, "clock") + "\n" + liveChannelLabels[r.channel] + " · " + (r.first ? "首步" : "续步 #" + r.step),
								r.input ? num(r.input) + "\n" + pct(r) : "—",
								transportStep(r),
								stepCounts(r, r.imagesDropped, "张", r.snapshotsRetired, "份"),
								...(showDocuments ? [stepCounts(r, r.documentsCollapsed, "条", r.documentsRestored, "条")] : []),
								[routeLabels[r.route], r.model, r.effort].filter(Boolean).join(" · "),
								num(r.tools),
								timeMs(r.firstTextMs),
								r.batchMs != null || r.recallMs != null ? timeMs(r.batchMs) + " / " + timeMs(r.recallMs) : "—"
							]), "fs-live-steps"),
						o.recent.length > 3 && h("button", {
							type: "button", className: "fs-link fs-step-toggle", "aria-expanded": showAll, onClick: () => setShowAll(!showAll)
						}, showAll ? "只看最近 3 步" : "展开其余 " + num(o.recent.length - 3) + " 步")),
					((o?.invalid ?? 0) + (c?.invalid ?? 0)) > 0 && h("p", { className: "fs-warn" }, "有 " + num((o?.invalid ?? 0) + (c?.invalid ?? 0)) + " 条实时指标不完整。"),
					h("p", { className: "fs-caption" }, "实时视图直接读取近 " + num(liveAll.windowMinutes ?? 60) + " 分钟匿名指标日志，覆盖 Web、QQ、桌宠、房间、B 站与屏幕陪伴，不扫描历史存档。")));
		}
		function CachePanel({ data, jump, ui }) {
			const { localTime, Group, Row, Muted } = ui;
			const { cache, services, liveAll } = data.host;
			const { models: m } = data;
			const brain = m?.ownerBrain;
			const last = brain?.last;
			const [period, setPeriod] = react.useState(null);
			const rolling = !!cache?.last24h && (period !== "since" || !cache.sinceDeployment);
			const selected = rolling ? cache.last24h : cache?.sinceDeployment;
			const total = selected?.total;
			const date = ms => localTime(ms, "full");
			const checked = services?.cache;
			const next = checked?.nextAt && checked.nextAt > data.at ? "下次采样 " + localTime(checked.nextAt, "time") : "采样定时器" + unit(checked);
			return h(react.Fragment, null,
				h(LiveAllReport, { liveAll, ui }),
				h("section", { className: "fs-status-section" },
					h("div", { className: "fs-report-head" },
						h("h3", null, "输入缓存"),
						h("div", { className: "fs-period", role: "group", "aria-label": "统计时段" },
							h("button", { type: "button", disabled: !cache?.last24h, "aria-pressed": rolling, onClick: () => setPeriod("rolling") }, "最近 24 小时"),
							h("button", { type: "button", disabled: !cache?.sinceDeployment, "aria-pressed": !!selected && !rolling, onClick: () => setPeriod("since") }, "上线以来"))),
					!selected ? h("p", { className: "fs-missing", role: "status" }, "暂无可用的缓存统计。", next, "。") :
						h(react.Fragment, null,
							h("p", { className: "fs-caption" }, date(selected.since), " 至 ", date(selected.until), " · ", ui.timeZoneLabel),
							selected.stale && h("p", { className: "fs-warn", role: "status" }, "快照已超过 35 分钟未更新，请检查采样定时器。"),
							!cache.last24h && h("p", { className: "fs-caption" }, "尚无完整的 24 小时快照，当前显示上线以来的统计。"),
							h("div", { className: "fs-facts" },
								fact("读缓存占比", pct(total), total.inputTokens ? "按输入 Token 计算" : "暂无可统计输入"),
								fact("命中 / 有用量的调用", total.usageCalls ? num(total.cacheHits) + " / " + num(total.usageCalls) : "—", ratio(total.cacheHits,total.usageCalls) + " · 共 " + num(total.calls) + " 次调用"),
								fact("读缓存 Token", num(total.cacheReadTokens), "输入 " + num(total.inputTokens))),
							h("div", { className: "fs-bars" }, Object.entries(channelLabels).map(([key, name]) => {
								const s = selected.byChannel[key];
								return h("div", { className: "fs-chart-row", key, "data-channel": key },
									h("strong", null, name),
									h("span", { className: "fs-chart-track", "aria-hidden": true }, h("span", { style: { width: (s?.cacheReadPct ?? 0) + "%" } })),
									h("b", null, pct(s)),
									h("span", { className: "fs-chart-count" }, !s ? "未读取" : !s.calls ? "暂无调用" : !s.usageCalls ? "缺少用量" :
										`${num(s.cacheHits)} / ${num(s.usageCalls)} 次命中`));
							})),
							h("p", { className: "fs-caption" }, "一次调用只要读到缓存就算命中。读缓存占比按读取的 Token 数除以输入总量计算。", next, "。"),
							h("details", { className: "fs-more" }, h("summary", null, "分端用量与首字延迟"),
								h("div", { className: "fs-table-scroll", tabIndex: 0 }, h("table", { "aria-label": "分端用量与首字延迟" },
									h("thead", null, h("tr", null, ["渠道", "调用", "输入", "读缓存", "首字中位数"].map(s => h("th", { key: s, scope: "col" }, s)))),
									h("tbody", null, Object.entries(channelLabels).map(([key, name]) => {
										const s = selected.byChannel[key];
										return h("tr", { key }, h("th", { scope: "row" }, name), h("td", null, num(s?.calls)), h("td", null, num(s?.inputTokens)),
											h("td", null, num(s?.cacheReadTokens)), h("td", null, s?.firstTextMs != null ? (s.firstTextMs / 1000).toFixed(2) + " 秒" : "—"));
									})))),
								h("p", { className: "fs-caption" }, `工具声明偏差 ${num(total.schemaMismatches)} · 非预期工具调用 ${num(total.unexpectedToolCalls)} · 工具结果报错 ${num(total.toolResultErrors)}`)))),
				selected && h(TimingReport,{selected}),
				h(ScreenReport,{period:selected?.companion,live:data.host.liveScreen}),
				m && Group({ title: "当前主聊配置", aside: link("主聊模型", () => jump("chat-models", "chat-models")) },
					brain && Row({ title: "主脑选择", hint: last ? "最近请求 · " + date(last.at) + " · " + [last.route === "acp" ? "ACP" : brainNames[last.route], last.model, last.reason].filter(Boolean).join(" · ") : "尚无最近请求" },
						Muted((brain.route === "acp" && brain.acpModel || brainNames[brain.route]) + (brain.route === "acp" ? " · " + brain.effort : ""))),
					Row({ title: "ChatGPT 订阅", hint: !m.connected ? "未连接" : !m.enabled ? "已连接，未启用" :
						brain && brain.route !== "siwc" ? "已启用，当前主脑未选订阅" :
						m.subscriptionSelected === false ? "请检查会话 API 并选择订阅专用模型" :
						m.cooldownUntil ? "订阅冷却至 " + date(m.cooldownUntil) : m.catalog ? "已启用，按每轮身份和额度选择" : "已启用，模型目录待确认" }, Muted(label(m.subscription))),
					Row({ title: "主会话 API", hint: brain?.route === "api" ? "直接使用常规 API" : "按主聊配置作为最终回退" }, Muted(label(m.api))),
					Row({ title: "主聊输入", hint: [m.focusedOwnerHistory && "按话题回忆", m.compactToolPrompts && "精简工具说明", m.compactHistoryHints && "精简历史提示"].filter(Boolean).join(" · ") || "未启用精简选项" }, link("调整输入", () => jump("conversation", "history"))),
					Row({ title: "主人会话压缩", hint: brain?.route === "acp" ? (brain.acpModel || "Neon") + " 自行管理上下文，手动 /compact 使用备用 API" :
						"摘要跟随主聊 · " + (m.contextLimit ? `按 ${num(m.contextLimit)} 上限估算` : "跟随模型窗口") +
						` · 常规 ${num(m.idleThreshold)} / ${num(m.idleDelayMs / 1000)} 秒 · 高压 ${num(m.pressureThreshold)} / ${num(m.pressureDelayMs / 1000)} 秒` +
						` · 发前强制 ${num(m.emergencyPercent)}%` + (m.emergencyThreshold ? `（约 ${num(m.emergencyThreshold)}）` : "") +
						` · 保留原文 ${num(m.retainTokens)} token` }, link("调整压缩", () => jump("conversation", "summary")))),
				h("p", { className: "fs-caption" }, "当前配置可能与统计期间的实际调用不同。", link("用量与价格", () => jump("usage"))));
		}
		function RoomPanel({ data, jump, ui }) {
			const { Group, Row, Muted } = ui;
			const { services: s, liveAll } = data.host;
			const room = s?.room, cfg = room?.settings;
			const metric = (n, unit = "") => n != null ? n.toFixed(2) + unit : "—";
			const channel = ({ left: "左声道", right: "右声道" })[cfg?.channel] ?? "声道未读取";
			const backend = ({ eres2netv2: "ERes2NetV2", campplus: "CAM++" })[cfg?.backend] ?? "模型未读取";
			return h(react.Fragment, null,
				h(LiveAllReport, { liveAll, ui }),
				h("section", { className: "fs-status-section" },
					h("div", { className: "fs-report-head" }, h("h3", null, "房间监听与声纹"), state(room)),
					!cfg ? h("p", { className: "fs-missing" }, "房间语音为可选接入。需开启房间桥、配置语音服务并录入声纹。当前未取得运行参数。") :
						h(react.Fragment, null,
							h("p", { className: "fs-caption" }, backend, " · ", channel, " · 当前监听进程参数"),
							h("div", { className: "fs-facts" },
								fact("首问声纹门槛", metric(cfg.match), "最短语音 " + metric(cfg.wakeMin, " 秒")),
								fact("续聊声纹门槛", metric(cfg.follow), "最短语音 " + metric(cfg.followMin, " 秒")),
								fact("续聊窗口", cfg.followSeconds == null ? "—" : cfg.followSeconds + " 秒", "从播报结束算起")),
							h("p", { className: "fs-caption" }, "每句话都要重新验声。只有续聊可用较低门槛，打断仍须独立验声。分数表示相似度，不代表识别准确率。"))),
				Group({ title: "本机服务" },
					Row({ title: "声纹验证", hint: "识别说话人" }, state(s?.speaker)),
					Row({ title: "本地 2B 小脑", hint: "辅助判断唤醒和是否继续等你说完" }, state(s?.brain)),
					Row({ title: "Paraformer 转写", hint: "把声音转写成文字" }, state(s?.asr))),
				Group({ title: "语音权限与输出" },
					Row({ title: "语音创建提醒", hint: "仅设置单次 QQ 提醒，需配置主人 QQ 并通过逐句验声，分数至少 0.60。本地日程请在 Web 或桌宠设置。" },
						Muted(data.voiceWrite && !data.qqReminderReady ? "QQ 投递不可用" : yes(data.voiceWrite)), link("提醒设置", () => jump("conversation", "room"))),
					Row({ title: "语音识别与合成", hint: "QQ 的表达控制只用于 QQ 语音和试听。房间和桌宠沿用各自播放方式。" },
						link("音色与试听", () => jump("voice"))),
					Row({ title: "Windows 桌宠" }, link("查看接入", () => jump("desktop-pet")))),
				h("p", { className: "fs-caption" }, "此处仅读取进程状态和参数。查看页面不会打开麦克风，也不会加载录音或声纹模板。"));
		}
		function RecoveryPanel({ data, jump, ui }) {
			const { Group, Row, Muted, localTime } = ui;
			const { backup: b, project, recovery, services: s, liveAll } = data.host;
			const timer = (title, item) => Row({ title, hint: item?.nextAt && item.nextAt > data.at ? "下次 " + localTime(item.nextAt, "full") + " · " + ui.timeZoneLabel : "下次时间未取得" }, state(item));
			const version = git => git ? (git.main ? "main · " : "") + git.revision : "未读取";
			const receipt = (label, good, text) => h("div", { className: "fs-receipt", "data-ok": good },
				glyph(good ? "tick" : "issue"), h("strong", null, label), h("span", null, text));
			return h(react.Fragment, null,
				h(LiveAllReport, { liveAll, ui }),
				h("section", { className: "fs-status-section" },
					h("div", { className: "fs-report-head" }, h("h3", null, "最近加密日包"), b && h("span", null, b.day)),
					b?.valid ? h(react.Fragment, null,
						b.localReview && h("p", { className: "fs-warn" }, "此快照有待复核的数据缺口或已隔离的恢复请求。启用副本前请查看离线验收报告。"),
						h("p", { className: b.stale ? "fs-warn" : "fs-caption" }, "采集于 ", localTime(b.capturedAt, "full"), " · ", backupLabel(b)),
						h("div", { className: "fs-facts" },
							receipt("OpenWrt", b.router, b.router ? "已收件" : "待核对"),
							receipt("百度网盘", b.cloud === "verified", ({ verified: "回读校验一致", mismatch: "校验不一致", recorded: "已传，缺回读记录" })[b.cloud] ?? "待核对"),
							receipt("月度冷备", b.cold, b.cold ? "已确认保留" : "待核对")),
						h("p", { className: "fs-caption" }, "根据最近一份本地加密包和对应回执显示。刷新只重读本机记录，不发起远端下载或同步。")) :
						h("p", { className: "fs-missing", role: "status" }, backupLabel(b))),
				Group({ title: "备份计划" },
					timer("加密备份", s?.backup), timer("备份巡检", s?.health),
					Row({ title: "最近一次巡检", hint: s?.healthJob?.at ? localTime(s.healthJob.at, "full") : "没有完成时间" },
						s?.healthJob?.ok === false ? dot("预检失败","bad") : s?.healthJob?.ok === true ?
							(data.at - s.healthJob.at > 90*60000 ? dot("结果已过期","warn") : dot("预检通过","good")) : state(s?.healthJob)),
					Row({ title: "备份任务" }, s?.backupJob?.status === "inactive" ? Muted("当前空闲") : state(s?.backupJob))),
				Group({ title: "Git 版本", aside: link("插件版本", () => jump("version")) },
					Row({ title: "本机项目", hint: "主项目的最近提交" }, Muted(version(project))),
					Row({ title: "恢复仓库", hint: recovery?.matchesTracking == null ? "未取得远端跟踪记录" : recovery.matchesTracking ? "与本机记录的远端版本相同" : "与本机记录的远端版本不同" }, Muted(version(recovery)))),
				Group({ title: "单独管理记忆" },
					Row({ title: "记忆数据库", hint: "在这里导入聊天记录、管理数据库快照或恢复记忆。" }, link("导入与备份", () => jump("backups")))));
		}
		function OverviewPane(props) {
			const component = { overview: Home, cache: CachePanel, "room-voice": RoomPanel, recovery: RecoveryPanel }[props.section];
			return props.data && component ? h(component, props) : null;
		}
		return { OverviewPane };
	}
});

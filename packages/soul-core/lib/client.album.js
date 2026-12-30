// The album stays inside the authenticated panel. Its URLs contain only opaque
// photo IDs, never paths, login material, captions, or provider credentials.
window.__ModuleLoader__.load({
	id: "@zhaoyue-soul/core",
	chunk: "client.album.js",
	factory: require => {
		const react = require("react");
		const initial = { from: "", to: "", outfit: "", scene: "", engine: "", favorite: false };
		const css = `
.fs-album{display:grid;min-width:0;gap:14px;grid-template-columns:minmax(0,1fr)}
.fs-album-bar,.fs-album-actions,.fs-album-card figcaption{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.fs-album-bar,.fs-album-card figcaption{justify-content:space-between}
.fs-album summary{cursor:pointer;line-height:28px;font-weight:500}
.fs-album details{border-block-end:1px solid var(--fs-line);padding-bottom:8px}
.fs-album details[open]>summary{margin-bottom:8px}
.fs-album-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(145px,100%),1fr));gap:10px;margin-bottom:10px}
.fs-album-fields label{display:grid;gap:4px;color:var(--fg-secondary);font-size:12px;min-width:0}
.fs-album-fields .fs-input{width:100%;min-width:0;height:34px;color:var(--fg-primary)}
.fs-album-grid{columns:2;column-gap:12px}
.fs-album .fs-album-card{break-inside:avoid;margin:0 0 12px;overflow:hidden;border-radius:12px;border:1px solid var(--fs-line);background:var(--bg-sidebar)}
.fs-album-card .fs-album-open{display:block;width:100%;padding:0;cursor:zoom-in;border:0;background:transparent;text-align:left}
.fs-album-open:focus-visible{outline-offset:-2px}
.fs-album-open img{display:block;width:100%;height:auto;min-height:55px;object-fit:cover}
.fs-album-card figcaption{flex-wrap:nowrap;gap:4px;padding:5px 5px 5px 10px}
.fs-album-card figcaption span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:18px;font-size:12px}
.fs-album-card time{display:block;color:var(--fg-tertiary);font-size:11px}
.fs-album-star{height:36px;width:36px;display:grid;place-items:center;background:none;border:none;border-radius:50%;flex:none;cursor:pointer;color:var(--fg-secondary)}
.fs-album-star[aria-pressed=true]{color:var(--status-error)}
.fs-album-star:hover{background:var(--bg-hover)}
.fs-album img{max-width:100%}
.fs-album-dialog{border:1px solid var(--fs-line-strong);border-radius:16px;padding:0;max-height:90dvh;max-width:min(94vw,1040px);width:100%;overflow:auto;overscroll-behavior:contain;background:var(--bg-surface);color:var(--fg-primary)}
.fs-album-dialog::backdrop{background:rgba(0,0,0,.68)}
.fs-album-dialog article{padding:14px;display:grid;gap:12px;grid-template-columns:minmax(0,1fr)}
.fs-album-dialog header{grid-column:1/-1;position:sticky;top:0;background:var(--bg-surface);z-index:1;padding:4px 0}
.fs-album-dialog img{display:block;width:100%;max-height:56dvh;object-fit:contain;border-radius:8px;background:var(--bg-sidebar)}
.fs-album-dialog dl{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
.fs-album-dialog dt{font-size:12px;color:var(--fg-tertiary)}
.fs-album-dialog dd{margin:2px 0 12px}
.fs-album-dialog a{text-decoration:none}
@container (min-width:760px){.fs-album-grid{columns:3}}
@container (min-width:1080px){.fs-album-grid{columns:4}}
@media (min-width:820px){
	.fs-album-dialog article{grid-template-columns:minmax(0,2fr) minmax(240px,1fr)}
	.fs-album-dialog img{max-height:76dvh}
}
@media (max-width:540px){
	.fs-album-grid{column-gap:8px}
	.fs-album-card figcaption{padding-left:6px}
	.fs-album .fs-album-actions button,.fs-album .fs-btn{min-height:34px}
	.fs-album-fields{grid-template-columns:repeat(2,minmax(0,1fr))}
	.fs-album-fields label:last-child{grid-column:1/-1}
}`;

		function Filters({ ui, value, options, busy, apply }) {
			const { h, Button } = ui;
			const [draft, set] = react.useState(value);
			const field = (name, label, type, choices) => {
				const props = { className: "fs-input", "aria-label": label, value: draft[name], disabled: busy,
					onChange: event => set({ ...draft, [name]: event.target.value }) };
				return h("label", null, label, choices
					? h("select", props, h("option", { value: "" }, "全部"),
						...choices.map(([key, title]) => h("option", { key, value: key }, title)))
					: h("input", { ...props, type, autoComplete: "off", ...(name === "outfit" && {
						list: "fs-album-outfits", placeholder: "输入服装关键词", maxLength: 160,
					}) }));
			};
			const count = ["from", "to", "scene", "engine", "outfit"].filter(key => value[key]).length;
			return h("details", null,
				h("summary", null, count ? "已应用 " + count + " 项筛选" : "按日期、场景、引擎或服装筛选"),
				h("form", { onSubmit: e => { e.preventDefault(); apply({ ...draft, favorite: value.favorite }); } },
					h("div", { className: "fs-album-fields" },
						field("from", "开始日期", "date"), field("to", "结束日期", "date"),
						field("scene", "场景", null, options.scenes),
						field("engine", "引擎", null, options.engines.map(id => [id, id])),
						field("outfit", "服装", "text")),
					h("datalist", { id: "fs-album-outfits" }, ...options.outfits.map(outfit => h("option", { key: outfit, value: outfit }))),
					h("div", { className: "fs-album-actions" },
						Button({ type: "submit", variant: "primary", disabled: busy }, "应用筛选"),
						Button({ type: "button", disabled: busy, onClick: () => { set(initial); apply({ ...initial, favorite: value.favorite }); } }, "清空筛选"))));
		}

		function Frame({ ui, frame, busy, save }) {
			const { h, Button, Muted } = ui;
			const [seconds, setSeconds] = react.useState(String(frame.intervalSeconds));
			return h("details", null,
				h("summary", null, "房间相框 · " + (frame.enabled ? "每 " + frame.intervalSeconds + " 秒切换" : "未开启")),
				Muted("开启后，房间专屏会轮播最近收藏的 100 张图片。取消收藏或关闭相框会移除对应的专屏副本。"),
				h("form", { className: "fs-album-actions", style: { marginTop: "10px" },
					onSubmit: e => { e.preventDefault(); save(true, Number(seconds)); } },
					h("label", null, "每 ", h("input", { className: "fs-input num", type: "number", min: 10, max: 3600,
						"aria-label": "轮播间隔秒数", required: true, disabled: busy, value: seconds,
						onChange: e => setSeconds(e.target.value) }), " 秒"),
					Button({ type: "submit", disabled: busy }, frame.enabled ? "保存间隔" : "开启收藏轮播"),
					frame.enabled && Button({ type: "button", disabled: busy, onClick: () => save(false, frame.intervalSeconds) }, "关闭轮播")));
		}

		function Picture({ ui, src, title, tiny }) {
			const [failed, setFailed] = react.useState(false);
			return failed ? ui.Empty("图片已失效") : ui.h("img", {
				src, alt: title, loading: tiny ? "lazy" : "eager", decoding: "async", referrerPolicy: "no-referrer",
				onError: () => setFailed(true),
			});
		}

		function Feedback({ ui, item, api }) {
			const { h, Button, Muted } = ui;
			const [scope, setScope] = react.useState(item.feedback?.scope || "photo");
			const [text, setText] = react.useState(item.feedback?.text || "");
			const [saved, setSaved] = react.useState(Boolean(item.feedback));
			const [saving, setSaving] = react.useState(false);
			const [notice, setNotice] = react.useState("");
			async function save(value) {
				setSaving(true);
				const result = await api("POST", "/album/feedback", { id: item.id, scope, text: value });
				setSaving(false);
				if (!result?.ok) return setNotice(result?.error || "保存失败，请重试");
				setSaved(Boolean(result.feedback));
				setText(result.feedback?.text || "");
				setScope(result.feedback?.scope || "photo");
				setNotice(result.feedback ? "已保存" : "已撤销评价");
			}
			return h("div", { style: { display: "grid", gap: 6, marginBlock: 12 } },
				h("strong", null, "照片评价"),
				h("select", { className: "fs-input", "aria-label": "评价范围", value: scope, disabled: saving,
					onChange: e => { setScope(e.target.value); setNotice(""); } },
					h("option", { value: "photo" }, "只记在这张照片上"),
					item.scene && h("option", { value: "scene" }, "今后同场景参考"),
					h("option", { value: "global" }, "今后所有场景参考")),
				h("textarea", { className: "fs-input", rows: 3, maxLength: 120, value: text, disabled: saving,
					style: { width: "100%", height: "auto", resize: "vertical" },
					"aria-label": "评价内容", placeholder: "喜欢什么？下次想改进哪里？",
					onChange: e => { setText(e.target.value); setNotice(""); } }),
				Muted("长期评价会加入绘图简报。收藏的服装标签仅供同场景参考。"),
				h("div", { className: "fs-album-actions" },
					Button({ disabled: saving || !text.trim(), onClick: () => save(text) }, "保存评价"),
					saved && Button({ disabled: saving, onClick: () => save("") }, "撤销评价"),
					h("span", { role: "status" }, notice)));
		}

		function Detail({ ui, api, row, base, close, previous, next, toggle, busy, notice }) {
			const { h, Button, Empty } = ui;
			const dialog = react.useRef(null);
			const [state, set] = react.useState(null);
			react.useEffect(() => {
				const node = dialog.current;
				node?.showModal?.();
				return () => node?.close?.();
			}, []);
			react.useEffect(() => {
				let active = true;
				void api("GET", "/album/photo?id=" + row.id).then(result => { if (active) set({ id: row.id, result }); });
				return () => { active = false; };
			}, [row.id, api]);
			const data = state?.id === row.id ? state.result : null;
			const item = data?.item;
			const title = [row.sceneLabel, row.date].filter(Boolean).join(" · ") || "插画";
			const details = (name, text) => h(react.Fragment, { key: name }, h("dt", null, name), h("dd", null, text || "未记录"));
			const creation = item?.creation;
			const src = base + "/image?id=" + row.id;
			return h("dialog", { className: "fs-album-dialog", "aria-label": "照片详情", ref: dialog,
				onCancel: e => { e.preventDefault(); close(); },
				onClick: e => { if (e.target === dialog.current) close(); },
				onKeyDown: e => { if (e.target?.matches?.("textarea,select")) return; if (e.key === "ArrowLeft") previous?.(); if (e.key === "ArrowRight") next?.(); } },
				h("article", null,
					h("header", { className: "fs-album-bar" }, h("strong", null, title),
						h("div", { className: "fs-album-actions" },
							Button({ disabled: !previous, onClick: previous }, "上一张"),
							Button({ disabled: !next, onClick: next }, "下一张"),
							Button({ onClick: close }, "关闭"))),
					h(Picture, { key: row.id, ui, title, src }),
					h("div", null, notice,
						data ? item ? h("dl", null,
							details("配文", item.caption), details("创作背景", item.prompt),
							item.text && details("画中文字", item.text), details("服装", creation?.outfit || item.outfit),
							details("生成时间", item.ts?.replace("T", " ")), details("引擎与模型", [creation?.engine || item.engine, creation?.model || item.model].filter(Boolean).join(" · ")))
							: Empty(data.error || "照片详情不可用") : Empty("正在读取照片详情…"),
						creation && h("details", null, h("summary", null, "创作记录"), h("dl", null,
							creation.prompt && details("实际提示词", creation.prompt),
							creation.negative && details("反向提示词", creation.negative),
							...Object.entries({ size: "尺寸", quality: "质量", complexity: "复杂度", steps: "采样步数",
								cfg: "引导强度", seed: "种子", referenceCount: "参考图数量", seconds: "用时（秒）" })
								.filter(([key]) => creation[key] != null)
								.map(([key, label]) => details(label, String(creation[key]))),
							creation.attempts?.length > 0 && details("引擎尝试", creation.attempts.map(a =>
								[a.engine, a.status === "success" ? "成功" : "失败", a.reason].filter(Boolean).join(" · ")).join("\n")))),
						item && h(Feedback, { key: row.id, item, ui, api }),
						h("div", { className: "fs-album-actions" },
							Button({ disabled: busy, onClick: () => toggle(row) }, row.favorite ? "取消收藏" : "收藏"),
							h("a", { className: "fs-btn", href: src + "&download=1", download: "", referrerPolicy: "no-referrer" }, "下载原图")))));
		}

		function AlbumPane({ api, apiBase, ui, jump, notify }) {
			const { h, Button, Empty, Muted } = ui;
			const [data, setData] = react.useState(null);
			const [query, setQuery] = react.useState(initial);
			const [error, setError] = react.useState("");
			const [busy, setBusy] = react.useState(false);
			const [selected, select] = react.useState("");
			const request = react.useRef(0);
			const base = (apiBase || "/api/plugins/fish-soul") + "/album";

			async function load(filters, after) {
				const id = ++request.current;
				const search = new URLSearchParams();
				for (const [key, value] of Object.entries(filters)) if (value) search.set(key, value === true ? "1" : value);
				if (after) search.set("after", after);
				setBusy(true);
				const page = await api("GET", "/album/list" + (search.size ? "?" + search : ""));
				if (id !== request.current) return;
				setBusy(false);
				if (!page?.ok) { setError(page?.error || "相册读取失败"); return; }
				setError("");
				setData(prev => page.mounted && after ? { ...page, items: [...prev.items, ...page.items] } : page);
				setQuery(filters);
			}

			react.useEffect(() => {
				void load(initial);
				return () => { request.current++; };
			}, [api]);

			async function save(action, body) {
				if (busy) return;
				const id = ++request.current;
				setBusy(true);
				const result = await api("POST", "/album/" + action, body);
				if (id !== request.current) return;
				setBusy(false);
				if (!result?.ok) { setError(result?.error || "相册保存失败"); return; }
				setError("");
				if (action === "frame") {
					setData(prev => ({ ...prev, frame: result.frame }));
					notify?.(result.frame.enabled ? "已保存房间相框设置" : "已关闭收藏轮播");
				} else if (query.favorite && !body.favorite) {
					select("");
					await load(query);
				} else {
					setData(prev => ({ ...prev, favorites: prev.favorites + (body.favorite ? 1 : -1),
						items: prev.items.map(item => item.id === body.id ? { ...item, favorite: body.favorite } : item) }));
				}
			}

			const refresh = () => load(query);
			const notice = error && h("div", { role: "alert", className: "fs-notice" },
				error, Button({ disabled: busy, onClick: refresh }, "刷新"));
			if (!data) return notice || Empty("正在读取私人相册…");
			if (!data.mounted) return h("div", { className: "fs-album" }, Empty("私人相册需要启用角色绘图插件。"),
				jump && Button({ onClick: () => jump("draw") }, "前往绘图设置"));
			const toggle = item => save("favorite", { id: item.id, favorite: !item.favorite });
			const current = data.items.findIndex(item => item.id === selected);
			const card = row => {
				const title = [row.sceneLabel, row.date].filter(Boolean).join(" · ") || "插画";
				const action = row.favorite ? "取消收藏" : "收藏";
				return h("figure", { className: "fs-album-card", key: row.id },
					h("button", { className: "fs-album-open", type: "button", "aria-label": "查看 " + title, onClick: () => select(row.id) },
						h(Picture, { ui, tiny: true, src: base + "/thumb?id=" + row.id, title })),
					h("figcaption", null,
						h("span", null, row.sceneLabel || "插画", h("time", null, row.date || "日期未记录")),
						h("button", { className: "fs-album-star", type: "button", disabled: busy, "aria-pressed": row.favorite,
							"aria-label": action + " " + title, title: action, onClick: () => toggle(row) },
							h("svg", { width: 20, height: 20, viewBox: "0 0 24 24", fill: row.favorite ? "currentColor" : "none",
								stroke: "currentColor", strokeWidth: 1.8, "aria-hidden": true },
								h("path", { d: "M12 21 3.5 12.4C-1.3 7.4 5.6.5 10.7 5.5L12 6.8l1.3-1.3C18.4.5 25.3 7.4 20.5 12.4Z" })))));
			};
			return h("div", { className: "fs-album" }, h("style", null, css), notice,
				h("div", { className: "fs-album-bar" },
					h("div", { className: "fs-album-actions" },
						Button({ "aria-pressed": !query.favorite, variant: query.favorite ? "ghost" : "primary", disabled: busy,
							onClick: () => load({ ...query, favorite: false }) }, "全部照片"),
						Button({ "aria-pressed": query.favorite, variant: query.favorite ? "primary" : "ghost", disabled: busy,
							onClick: () => load({ ...query, favorite: true }) }, "收藏 " + data.favorites)),
					Button({ disabled: busy, onClick: refresh }, busy ? "加载中…" : "刷新")),
				h(Filters, { ui, value: query, options: data.options, busy, apply: load }),
				h(Frame, { ui, frame: data.frame, busy, key: data.frame.intervalSeconds,
					save: (enabled, intervalSeconds) => save("frame", { enabled, intervalSeconds }) }),
				data.items.length ? h(react.Fragment, null,
					Muted("已显示 " + data.items.length + " / " + data.total + " 张"),
					h("div", { className: "fs-album-grid" }, ...data.items.map(card)),
					data.next && Button({ disabled: busy, onClick: () => load(query, data.next) }, "加载更多"))
					: Empty(query.favorite ? "暂无符合条件的收藏" : "暂无符合条件的成图。生成的插画会自动归档。"),
				current >= 0 && h(Detail, { ui, api, base, toggle, busy, notice, row: data.items[current], close: () => select(""),
					previous: current > 0 ? () => select(data.items[current - 1].id) : null,
					next: current < data.items.length - 1 ? () => select(data.items[current + 1].id) : null }));
		}

		return { AlbumPane };
	},
});

// Expression editor. The server decides which entry wins and which index is live.
window.__ModuleLoader__.load({
	id: "@zhaoyue-soul/core",
	chunk: "client.quirks.js",
	factory: require => {
		const react = require("react");
		const kinds = { meme: "梗与谐音", tic: "口癖", reaction: "场景反应", preference: "表达偏好", taboo: "全局禁词" };
		const indexing = { ready: "语义已就绪", keywords: "关键词", building: "索引中", unavailable: "向量不可用，沿用关键词" };
		const keyOf = row => ({ id: row.id, kind: row.kind, file: row.file });
		const learned = row => row.source === "learned";
		const describe = item => [item.meaning || item.reason, item.howToPlay,
			item.scenes?.length && "适用 " + item.scenes.join("、"), item.avoid && "限制 " + item.avoid,
			item.cooldownTurns != null && item.kind !== "preference" && `冷却 ${item.cooldownTurns} 轮`].filter(Boolean).join(" · ");
		const compare = item => [item.enabled ? "启用" : "停用", describe(item),
			item.aliases?.length && "别名 " + item.aliases.join("、"),
			item.triggers?.length && "触发 " + item.triggers.join("、"),
			item.suppressMemes && "不推荐玩梗"].filter(Boolean).join(" · ");
		const lines = text => (text ?? "").split(/\n/u).map(t => t.trim()).filter(Boolean);

		function QuirkForm({ ui, row, save, close, busy, compared }) {
			const { h, Row, Group, Input, Select, Switch, Button, Num, Area, Muted } = ui;
			const [kind, setKind] = react.useState(row?.kind || "meme");
			const [form, setForm] = react.useState(() => {
				const item = row?.item ?? {};
				const defaultTrigger = item.triggers?.length === 1 && item.triggers[0] === item.name;
				return { ...item, triggers: defaultTrigger ? "" : item.triggers?.join("\n"),
					aliases: item.aliases?.join("\n"), scenes: item.scenes?.join("\n"),
					cooldownTurns: String(item.cooldownTurns ?? 2) };
			});
			const taboo = kind === "taboo";
			const preference = kind === "preference";
			const name = taboo ? form.pattern : form.name;
			const meaning = taboo ? form.reason : form.meaning;
			const update = (field, value) => setForm(prev => ({ ...prev, [field]: value }));
			const control = (field, title, multi = false, hint) => {
				const props = { "aria-label": title, value: form[field] ?? "", disabled: busy,
					autoFocus: field === (taboo ? "pattern" : "name"), onChange: e => update(field, e.target.value) };
				return Row({ title, hint, stack: true }, multi ? Area({ ...props, rows: 2 }) : Input(props));
			};
			async function submit(e) {
				e.preventDefault();
				if (busy || !name?.trim() || !meaning?.trim()) return;
				const item = taboo ? { pattern: name, reason: meaning, name } :
					{ name, meaning, aliases: lines(form.aliases), triggers: lines(form.triggers), scenes: lines(form.scenes),
						howToPlay: form.howToPlay ?? "", avoid: form.avoid ?? "", cooldownTurns: Number(form.cooldownTurns),
						...(preference && { suppressMemes: form.suppressMemes === true }) };
				await save("save", { ...item, kind, ...(row ? keyOf(row) : { createOnly: true }) });
			}
			return h("form", { onSubmit: submit, className: "fs-quirk-edit" },
				Group({ title: row ? `编辑 · ${row.file}` : "添加手动词条" },
					row ? null : Row({ title: "类型" }, Select({ value: kind, "aria-label": "词条类型", disabled: busy, onChange: e => setKind(e.target.value) },
						...Object.entries(kinds).map(([k, title]) => h("option", { value: k, key: k }, title)))),
					...compared.map(r => Row({ key: r.id, title: `同名${learned(r) ? "自学" : "手动"}词条 · ${r.file}`, hint: compare(r.item) })),
					taboo ? control("pattern", "禁用内容", true) : control("name", "名称"),
					taboo ? control("reason", "禁用原因", true) : control("meaning", preference ? "表达偏好" : "含义", true),
					taboo ? null : h(react.Fragment, null,
						control("triggers", "触发词", true, "每行一个，留空使用名称"),
						control("aliases", "别名", true, "每行一个，仅填写含义相同的别称"),
						control("scenes", "适用场景", true, "每行一种情境，例如被意外反转逗笑、没忍住笑出声"),
						control("howToPlay", "怎么接话", true),
						control("avoid", "使用限制", true),
						preference ? Row({ title: "命中时不推荐玩梗" }, h(Switch, { label: "命中时不推荐玩梗",
							checked: form.suppressMemes, disabled: busy, onChange: v => update("suppressMemes", v) }))
							: Row({ title: "冷却轮数" }, Num({ value: form.cooldownTurns, "aria-label": "冷却轮数",
								min: 0, max: 100, required: true, disabled: busy, onChange: e => update("cooldownTurns", e.target.value) }))),
					Row({ title: row && learned(row) ? Muted("保存后仍为自学词条") : Muted("手动词条优先") },
						Button({ type: "button", onClick: close, disabled: busy }, "取消"),
						Button({ type: "submit", variant: "primary", disabled: busy || !name?.trim() || !meaning?.trim() }, "保存"))));
		}

		function QuirksPane({ api, notify, ui }) {
			const { h, Button, Group, Row, Switch, Input, Tag, Select, Empty, Muted, useConfirm } = ui;
			const [state, setState] = react.useState(null);
			const [error, setError] = react.useState("");
			const [query, setQuery] = react.useState("");
			const [filter, setFilter] = react.useState("all");
			const [editor, setEditor] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [deleting, setDeleting] = react.useState("");
			const activeRow = react.useRef(null);
			react.useEffect(() => {
				if (deleting) activeRow.current?.scrollIntoView({ block: "nearest" });
			}, [deleting]);
			const [confirm, modal] = useConfirm();
			const saving = react.useRef(false);
			const request = react.useRef(0);
			const refresh = react.useCallback(async () => {
				const id = ++request.current;
				const result = await api("GET", "/quirks/state");
				if (id !== request.current) return;
				if (Array.isArray(result?.rows)) { setState(result); setError(""); }
				else setError(result?.error ?? "词包加载失败");
			}, [api]);
			react.useEffect(() => { void refresh(); return () => { request.current++; }; }, [refresh]);
			react.useEffect(() => {
				if (busy || editor || deleting || !state?.rows.some(r => r.indexState === "building")) return;
				const timer = setTimeout(refresh, 1600);
				return () => clearTimeout(timer);
			}, [state, busy, editor, deleting, refresh]);

			async function save(action, body) {
				if (saving.current) return;
				saving.current = true;
				request.current++;
				setBusy(true);
				try {
					const revision = editor?.revision ?? state.revision;
					const result = await api("POST", "/quirks/" + action, { ...body, revision });
					if (!result?.ok) { setError(result?.error ?? "保存失败"); return; }
					setEditor(null);
					setDeleting("");
					if (result.conflict) notify("存在同名词条，手动维护的版本优先");
					await refresh();
				} finally { saving.current = false; setBusy(false); }
			}

			const notice = error ? h("div", { className: "fs-notice", role: "alert" }, error,
				!editor && Button({ onClick: refresh, disabled: busy }, "刷新")) : null;
			if (!state) return notice ?? Empty("正在加载词包…");
			const rows = state.rows;
			const byId = new Map(rows.map(r => [r.id, r]));
			const others = row => [row.shadowedBy, ...row.shadows ?? []].map(id => byId.get(id)).filter(Boolean);
			const close = () => { setEditor(null); setDeleting(""); void refresh(); };
			const edit = row => {
				request.current++;
				setDeleting("");
				setEditor({ row, revision: state.revision, compared: row ? others(row) : [] });
			};
			if (editor) return h(react.Fragment, null, notice, h(QuirkForm, { ...editor, busy, ui, save, close }));
			async function promote(row) {
				const manual = others(row).find(r => !learned(r));
				if (manual && row.manualWordConflict) {
					if (!await confirm({ title: "将这条禁词转为手动维护？",
						description: `保留原词条「${manual.item.name}」。禁词「${row.item.pattern}」生效时，涉及的表达将停止推荐。`,
						confirmLabel: "确认转为手动禁词", danger: true })) return;
					await save("promote", { ...keyOf(row), confirmTaboo: true });
					return;
				}
				if (manual && !await confirm({ title: `替换主人维护的「${manual.item.name}」？`,
					description: `手动版　${compare(manual.item)}\n自学版　${compare(row.item)}`, confirmLabel: "以自学版替换", danger: true })) return;
				await save("promote", { ...keyOf(row), replace: Boolean(manual) });
			}
			const entry = row => {
				const { item, kind, effective, id, banned, indexState } = row;
				const winner = byId.get(row.shadowedBy);
				const matches = others(row);
				const restore = !learned(row) && matches.some(r => learned(r) && r.item.enabled);
				const status = !state.mounted ? "未加载" : banned ? "受禁词限制" : winner ? "被覆盖" : effective ? "生效中" :
					item.enabled ? "词包关闭" : "已停用";
				const conflict = row.manualWordConflict ? `与手动词条「${winner.item.name}」冲突` : winner ? `当前由 ${winner.file} 优先维护` : matches.length ? "存在同名词条" : "";
				const label = h("span", { className: "fs-group-note-title" }, item.name,
					Tag(learned(row) ? "自学" : "手动"), Tag(status, effective ? "done" : "outline"),
					effective && indexing[indexState] && !["taboo", "preference"].includes(kind) ? Tag(indexing[indexState], "outline") : null);
				const identity = keyOf(row);
				return h("div", { className: "fs-quirk", key: id, ref: deleting === id ? activeRow : null },
					Row({ title: label, hint: matches.length ? compare(item) : describe(item), meta: [kinds[kind], row.file, conflict].filter(Boolean).join(" · ") },
						h(Switch, { label: "启用 " + item.name, checked: item.enabled, disabled: busy, onChange: enabled => save("enable", { ...identity, enabled }) }),
						Button({ onClick: () => edit(row), disabled: busy }, "编辑"),
						learned(row) ? Button({ onClick: () => promote(row), disabled: busy }, "转为手动") : null,
						Button({ variant: "ghost", onClick: () => setDeleting(id), disabled: busy }, "删除")),
					deleting === id && Row({ title: `删除「${item.name}」？`, hint: restore ? "关联的自学词条仍处于启用状态，词包开启时可能生效。可以同时停用。" : "此操作无法撤销。" },
						Button({ disabled: busy, onClick: () => setDeleting("") }, "取消"),
						restore && Button({ disabled: busy, onClick: () => save("delete", { ...identity, disableLearned: true }) }, "删除并停用自学版"),
						Button({ variant: "danger", disabled: busy, onClick: () => save("delete", { ...identity, disableLearned: false }) }, restore ? "保留自学版" : "确认删除")));
			};
			const search = query.trim().toLowerCase();
			const shown = rows.filter(row => {
				if (filter === "conflict" && !others(row).length || filter === "active" && !row.effective ||
					filter === "inactive" && row.effective || ["learned", "manual"].includes(filter) && row.source !== filter) return false;
				const item = row.item;
				return !search || [item.name, item.pattern, describe(item), ...item.aliases ?? [], ...item.triggers ?? []]
					.join(" ").toLowerCase().includes(search);
			});
			return h(react.Fragment, null, modal, notice,
				!state.mounted && Muted("词包插件未加载，修改可保存，启用插件后生效。"),
				state.unreadable.length > 0 && Muted("请检查无法读取的词包 " + state.unreadable.join("、")),
				state.issues?.length > 0 && Muted("请检查未能加载的词条 " + state.issues.join("、")),
				Group({ title: "运行词包", aside: Button({ variant: "ghost", disabled: busy, onClick: refresh }, "刷新") },
					...state.packs.map(pack => Row({ key: pack.file, title: pack.pack, meta: pack.file === pack.pack ? null : pack.file },
						Muted(`${rows.filter(r => r.file === pack.file && r.effective).length} / ${rows.filter(r => r.file === pack.file).length} 生效`),
						h(Switch, { checked: pack.enabled, label: pack.pack, disabled: busy,
							onChange: enabled => save("toggle", { file: pack.file, enabled }) })))),
				Group({ title: `词条 · ${shown.length}`, aside: Button({ variant: "primary", disabled: busy, onClick: () => edit(null) }, "添加词条") },
					Row({ title: "手动词条优先", hint: "停用手动词条后，同名自学版仍不生效。" },
						Input({ value: query, "aria-label": "搜索词条", placeholder: "查名称、词义、场景…", onChange: e => setQuery(e.target.value) }),
						Select({ value: filter, "aria-label": "筛选词条", onChange: e => setFilter(e.target.value) },
							...[["all", "全部"], ["manual", "手动"], ["learned", "自学"], ["conflict", "同名冲突"], ["active", "生效中"], ["inactive", "未生效"]]
								.map(([value, title]) => h("option", { key: value, value }, title)))),
					shown.length ? shown.map(entry) : Empty("没有匹配的词条")));
		}
		return { QuirksPane };
	}
});

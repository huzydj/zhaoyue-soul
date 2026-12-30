/**
 * dsh-fish-soul — 「作品与见闻」独立记忆库面板（client.media.js，按需加载）
 */
window.__ModuleLoader__.load({
	id: "@zhaoyue-soul/core",
	chunk: "client.media.js",
	factory: (require) => {
		const react = require("react");
		const KIND_LABEL = { game: "游戏", movie: "电影", tv: "剧集", anime: "番剧", book: "书籍", bili: "B站", douyin: "抖音", other: "作品" };
		const STATUS_LABEL = { unknown: "未标进度", in_progress: "在玩/在看", completed: "已通关/看完", dropped: "暂搁/弃坑", wishlist: "想玩/想看", watched: "刷到过" };
		const EMPTY_FORM = { id: null, scope: "owner", kind: "game", title: "", aliases: "", creator: "", status: "completed", progress: "", impression: "", summary: "", pinned: false };

		function MediaPane({ api, apiBase, relTime, notify, ui }) {
			const { h, Button, Group, Row, Input, Area, Select, Switch, Tag, State, Muted, Empty, Item, useConfirm } = ui;
			const [confirm, confirmNode] = useConfirm();
			const [list, setList] = react.useState(null);
			const [scope, setScope] = react.useState("owner");
			const [kind, setKind] = react.useState("all");
			const [status, setStatus] = react.useState("all");
			const [q, setQ] = react.useState("");
			const [mode, setMode] = react.useState("list"); // list | edit | ingest | import | test
			const [form, setForm] = react.useState(EMPTY_FORM);
			const [chunks, setChunks] = react.useState([]);
			const [chunkForm, setChunkForm] = react.useState({ id: null, arc: "", topic: "", triggers: "", content: "", spoilerSafe: false });
			const [ingestForm, setIngestForm] = react.useState({ title: "", kind: "game", arc: "", status: "completed", progress: "", impression: "", source: "", rawText: "", allParts: false, parts: "" });
			const [ingestPreview, setIngestPreview] = react.useState(null);
			const [ingestJobs, setIngestJobs] = react.useState([]);
			const [importText, setImportText] = react.useState("");
			const [importReport, setImportReport] = react.useState(null);
			const [testQuery, setTestQuery] = react.useState("");
			const [testRes, setTestRes] = react.useState(null);
			const [busy, setBusy] = react.useState(false);

			const load = react.useCallback(async () => {
				const qs = new URLSearchParams({ scope, kind, status, q, limit: "100" });
				const r = await api(`/media/list?${qs}`);
				if (r?.ok) setList(r);
			}, [api, scope, kind, status, q]);

			const loadJobs = react.useCallback(async () => {
				const r = await api("/media/ingest/list");
				if (r?.ok) setIngestJobs(r.jobs || []);
			}, [api]);

			react.useEffect(() => { void load(); }, [load]);
			react.useEffect(() => {
				if (mode !== "ingest") return;
				void loadJobs();
				const t = setInterval(() => void loadJobs(), 3000);
				return () => clearInterval(t);
			}, [mode, loadJobs]);

			async function runIngest(dryRun) {
				if (!ingestForm.source.trim() && !ingestForm.rawText.trim()) return notify("请填写本地文件路径、视频/网页链接或粘贴长文本", "error");
				setBusy(true);
				try {
					const r = await api("/media/ingest/start", { method: "POST", body: JSON.stringify({ ...ingestForm, dryRun }) });
					if (!r?.ok) return notify(r?.error || "消化失败", "error");
					if (dryRun) {
						setIngestPreview(r);
					} else {
						setIngestPreview(null);
						notify(`已排队后台消化 ${r.job?.id}，进度将自动刷新`);
						await loadJobs();
					}
				} finally { setBusy(false); }
			}

			async function cancelJob(id) {
				const r = await api("/media/ingest/cancel", { method: "POST", body: JSON.stringify({ id }) });
				if (!r?.ok) return notify(r?.error || "取消失败", "error");
				notify(`已取消 ${id}`);
				await loadJobs();
			}

			async function openWork(id) {
				const r = await api(`/media/get?id=${id}`);
				if (!r?.ok || !r.work) return notify(r?.error || "读取失败", "error");
				const w = r.work;
				setForm({
					id: w.id, scope: w.scope, kind: w.kind, title: w.title || "", aliases: w.aliases || "",
					creator: w.creator || "", status: w.status || "unknown", progress: w.progress || "",
					impression: w.impression || "", summary: w.summary || "", pinned: w.pinned === 1
				});
				setChunks(w.chunks || []);
				setChunkForm({ id: null, topic: "", triggers: "", content: "", spoilerSafe: false });
				setMode("edit");
			}

			async function saveWork() {
				if (!form.title.trim()) return notify("请填写作品名称", "error");
				setBusy(true);
				try {
					const r = await api("/media/save", { method: "POST", body: JSON.stringify(form) });
					if (!r?.ok) return notify(r?.error || "保存失败", "error");
					notify(`已保存作品 W${r.id}`);
					setForm((f) => ({ ...f, id: r.id }));
					setChunks(r.work?.chunks || []);
					await load();
				} finally { setBusy(false); }
			}

			async function removeWork(w) {
				if (!(await confirm(`删除「${w.title}」（W${w.id}）？`, "删除后该作品及其细节块与向量都会移除。"))) return;
				const r = await api("/media/delete", { method: "POST", body: JSON.stringify({ id: w.id, hard: true }) });
				if (!r?.ok) return notify(r?.error || "删除失败", "error");
				notify(`已删除 W${w.id}`);
				if (form.id === w.id) { setMode("list"); setForm(EMPTY_FORM); setChunks([]); }
				await load();
			}

			async function saveChunk() {
				if (!form.id) return notify("请先保存作品主卡，再添加细节块", "error");
				if (!chunkForm.content.trim()) return notify("请填写细节内容", "error");
				setBusy(true);
				try {
					const r = await api("/media/chunk/save", { method: "POST", body: JSON.stringify({ ...chunkForm, workId: form.id }) });
					if (!r?.ok) return notify(r?.error || "保存细节块失败", "error");
					notify(`已保存细节块 C${r.id}`);
					await openWork(form.id);
				} finally { setBusy(false); }
			}

			async function removeChunk(cid) {
				const r = await api("/media/chunk/delete", { method: "POST", body: JSON.stringify({ id: cid }) });
				if (!r?.ok) return notify(r?.error || "删除失败", "error");
				notify(`已删除 C${cid}`);
				await openWork(form.id);
			}

			async function runImport(dryRun) {
				if (!importText.trim()) return notify("请先粘贴 JSON 或轻清单", "error");
				setBusy(true);
				try {
					const r = await api("/media/import", { method: "POST", body: JSON.stringify({ raw: importText, dryRun }) });
					if (!r?.ok) return notify(r?.error || "导入失败", "error");
					setImportReport(r);
					if (!dryRun) { notify(`导入完成：新增 ${r.created}，更新 ${r.updated}，细节块 ${r.chunks}`); await load(); }
				} finally { setBusy(false); }
			}

			async function runMigrateBili(dryRun) {
				if (!dryRun && !(await confirm("迁出存量 B 站记忆？", "迁移前会自动生成 soul.db 整库快照，并将旧 B 站记忆归档至作品与见闻库。"))) return;
				setBusy(true);
				try {
					const r = await api("/media/migrate-bili", { method: "POST", body: JSON.stringify({ dryRun }) });
					if (!r?.ok) return notify(r?.error || "迁移失败", "error");
					notify(dryRun
						? `预演：将迁移 ${r.biliSeenActive} 条 B 站视频，归档 ${r.archivedEvents} 条事件 + ${r.archivedWeeklies} 条周记`
						: `迁移完成：已迁入 ${r.migratedWorks} 条，归档旧事件 ${r.archivedEvents} + 周记 ${r.archivedWeeklies}`);
					await load();
				} finally { setBusy(false); }
			}

			async function runTest() {
				if (!testQuery.trim()) return;
				setBusy(true);
				try {
					const r = await api("/media/test", { method: "POST", body: JSON.stringify({ query: testQuery }) });
					if (!r?.ok) return notify(r?.error || "测试失败", "error");
					setTestRes(r);
				} finally { setBusy(false); }
			}

			const cov = list?.coverage;
			const counts = (list?.counts || []).reduce((acc, c) => {
				acc[c.scope] = (acc[c.scope] || 0) + Number(c.n || 0);
				return acc;
			}, {});

			return h("div", { className: "fs-stack" },
				confirmNode,
				Group({ title: "作品与见闻库", note: "独立于日常主记忆：存放你玩过的游戏、看过的影视/书籍（含进度防剧透与感想），以及伙伴自己刷到的 B 站/抖音见闻。" },
					Row({ title: "当前规模", note: cov ? `向量覆盖：${cov.vectorized}/${cov.total}（作品 ${cov.works} · 细节块 ${cov.chunks}）` : "" },
						h("div", { className: "fs-row-inline" },
							Tag(`我的作品 ${counts.owner || 0}`),
							Tag(`她刷到的 ${counts.self || 0}`),
							Button({ onClick: () => setMode(mode === "ingest" ? "list" : "ingest"), primary: mode === "ingest" }, "搬给她看（吞书/剧情）"),
							Button({ onClick: () => { setForm(EMPTY_FORM); setChunks([]); setMode("edit"); }, primary: mode === "edit" && !form.id }, "手建作品"),
							Button({ onClick: () => setMode(mode === "import" ? "list" : "import"), primary: mode === "import" }, "批量导入"),
							Button({ onClick: () => setMode(mode === "test" ? "list" : "test"), primary: mode === "test" }, "召回测试"),
							h("a", { className: "fs-btn", href: `${apiBase}/media/export?scope=${scope}`, target: "_blank", rel: "noreferrer" }, "导出 JSON")
						)),
					(list?.legacyBiliCount > 0) ? Row({
						title: "存量 B 站记忆待迁出",
						note: `主记忆表里仍有 ${list.legacyBiliCount} 条旧 B 站记忆（占主表向量名额）。迁出前会自动生成 soul.db 整库快照。`
					}, h("div", { className: "fs-row-inline" },
						Button({ disabled: busy, onClick: () => runMigrateBili(true) }, "预演核账"),
						Button({ disabled: busy, primary: true, onClick: () => runMigrateBili(false) }, "一键安全迁出")
					)) : null
				),

				mode === "ingest" ? Group({
					title: "搬给她看：自动消化小说 / 新版本剧情 / PDF / 漫画 / 视频",
					note: "支持：① .txt / .md / .epub 小说与剧情解包；② 文字型与扫描图片型 .pdf；③ 漫画 .cbz / .cbr 或图片目录；④ B 站/YouTube 剧情视频（含多 P 合集，自动走文字+画面总结）；⑤ Wiki/专栏网页链接；⑥ 直接粘贴长文本。"
				},
					Row({ title: "作品名与类型" }, h("div", { className: "fs-row-inline", style: { flex: 1 } },
						Input({ value: ingestForm.title, onChange: (v) => setIngestForm({ ...ingestForm, title: v }), placeholder: "作品名（留空则自动识别，如：绝区零 / 某小说）" }),
						Select({ value: ingestForm.kind, onChange: (v) => setIngestForm({ ...ingestForm, kind: v }), options: Object.entries(KIND_LABEL).filter(([k]) => !["bili", "douyin"].includes(k)) }),
						Select({ value: ingestForm.status, onChange: (v) => setIngestForm({ ...ingestForm, status: v }), options: [["completed", "已通关/看完"], ["in_progress", "在玩/在看（防剧透）"], ["unknown", "未标进度"]] })
					)),
					Row({ title: "版本 / 卷 / 篇章（可选）", note: "二游新版本或连载小说可按版本/卷增量追加，不覆盖旧剧情" }, h("div", { className: "fs-row-inline", style: { flex: 1 } },
						Input({ value: ingestForm.arc, onChange: (v) => setIngestForm({ ...ingestForm, arc: v }), placeholder: "如：3.2主线 / 匹诺康尼 / 第1卷" }),
						Input({ value: ingestForm.progress, onChange: (v) => setIngestForm({ ...ingestForm, progress: v }), placeholder: "你的进度（可选）" })
					)),
					Row({ title: "文件 / 目录路径 或 视频 / 网页链接" }, Input({ value: ingestForm.source, onChange: (v) => setIngestForm({ ...ingestForm, source: v }), placeholder: "如：/path/to/vol1.cbz 或 /path/to/doc.pdf 或 https://www.bilibili.com/video/BV..." })),
					Row({ title: "B 站多 P 选项", note: "仅 B 站合集链接生效" }, h("div", { className: "fs-row-inline" },
						Switch({ checked: ingestForm.allParts, onChange: (v) => setIngestForm({ ...ingestForm, allParts: v }) }),
						Muted("全部分 P"),
						Input({ value: ingestForm.parts, onChange: (v) => setIngestForm({ ...ingestForm, parts: v }), placeholder: "或指定分 P，如 1-5" })
					)),
					Row({ title: "或直接粘贴长文本（可选）" }, Area({ value: ingestForm.rawText, onChange: (v) => setIngestForm({ ...ingestForm, rawText: v }), rows: 5, placeholder: "路径/链接留空时，直接粘贴长篇剧情文本或章节正文" })),
					Row({ title: "你的简短感想（可选）" }, Input({ value: ingestForm.impression, onChange: (v) => setIngestForm({ ...ingestForm, impression: v }), placeholder: "顺手附上你的真实感受或喜欢的角色" })),
					Row({ title: "操作" }, h("div", { className: "fs-row-inline" },
						Button({ disabled: busy, onClick: () => runIngest(true) }, "预检格式与切片数"),
						Button({ disabled: busy, primary: true, onClick: () => runIngest(false) }, "开始后台消化"),
						Button({ onClick: () => { setMode("list"); void load(); } }, "返回列表")
					)),
					ingestPreview ? Row({ title: "预检结果" }, State("ok",
						`识别格式：${ingestPreview.sourceKind} · 作品《${ingestPreview.title}》 · 共 ${ingestPreview.unitCount} 个阅读单元（文本 ${ingestPreview.textUnits} / 视觉 ${ingestPreview.visualUnits}${ingestPreview.pageCount ? ` · 共 ${ingestPreview.pageCount} 页` : ""}${ingestPreview.partCount ? ` · 共 ${ingestPreview.partCount} P` : ""}）`)) : null,
					Group({ title: `最近消化任务（${ingestJobs.length}）` },
						ingestJobs.length === 0 ? Muted("暂无消化记录") : h("div", { className: "fs-list" }, ingestJobs.map((j) => Item({
							key: j.id,
							lead: Tag(j.status === "done" ? "完成" : j.status === "partial" ? "部分完成" : j.status === "running" ? "消化中" : j.status === "queued" ? "排队" : j.status === "cancelled" ? "已取消" : "失败", j.status === "failed" ? "danger" : undefined),
							text: `《${j.title}》${j.arc ? `（${j.arc}）` : ""} · ${j.source_kind} · 进度 ${j.done_units}/${j.total_units || "?"} · 写入 ${j.chunks_added} 段${j.reaction ? ` — ${j.reaction}` : ""}${j.error ? ` — ${j.error}` : ""}`,
							meta: [
								j.work_id ? Button({ key: "o", onClick: () => openWork(j.work_id) }, `看 W${j.work_id}`) : null,
								(j.status === "running" || j.status === "queued") ? Button({ key: "c", onClick: () => cancelJob(j.id) }, "取消") : null
							].filter(Boolean)
						})))
					)
				) : null,

				mode === "import" ? Group({ title: "批量导入（JSON 或轻清单）", note: "支持标准 JSON（含 chunks），或每行一条轻清单：作品名 | 类型(游戏/电影/番剧/书籍) | 状态或进度(通关/在玩第3章) | 你的感想 | 别名/角色 | 简介" },
					Area({ value: importText, onChange: setImportText, rows: 8, placeholder: "艾尔登法环 | 游戏 | 通关 | 最喜欢梅瑟莫和交界地探索，女武神卡了好久 | 老头环/法环/交界地/玛莲妮亚\n葬送的芙莉莲 | 番剧 | 看完 | 很喜欢这种淡淡的治愈感 | 芙莉莲/欣梅尔/辛美尔" }),
					Row({ title: "操作" }, h("div", { className: "fs-row-inline" },
						Button({ disabled: busy, onClick: () => runImport(true) }, "预览（不落库）"),
						Button({ disabled: busy, primary: true, onClick: () => runImport(false) }, "确认导入"),
						Button({ onClick: () => setMode("list") }, "返回列表")
					)),
					importReport ? Row({ title: importReport.dryRun ? "预览结果" : "导入结果" },
						State("ok", `共 ${importReport.total} 条：新增 ${importReport.created}，更新 ${importReport.updated}，细节块 ${importReport.chunks}，跳过 ${importReport.skipped}${importReport.errors?.length ? `；错误：${importReport.errors.slice(0, 3).join(" / ")}` : ""}`)) : null
				) : null,

				mode === "test" ? Group({ title: "作品与见闻召回测试（只读）", note: "输入平时聊天的一句话或视频标题/摘要，查看 BM25 + BGE-M3 + Rerank 实际命中结果。" },
					Row({ title: "测试文本" }, h("div", { className: "fs-row-inline", style: { flex: 1 } },
						Input({ value: testQuery, onChange: setTestQuery, placeholder: "例如：那个最后骑马看日出的牛仔真的太刀了" }),
						Button({ disabled: busy, primary: true, onClick: runTest }, "测试召回"),
						Button({ onClick: () => setMode("list") }, "返回")
					)),
					testRes ? h("div", { className: "fs-list" },
						Muted(`向量：${testRes.vectorUsed ? "已参与" : "未参与"} · 重排：${testRes.rerankUsed ? `已参与（门槛 ${testRes.minScore}）` : "未参与"}`),
						testRes.hits.length === 0 ? Empty("没有命中任何作品或见闻") : testRes.hits.map((x) =>
							Item({
								key: `${x.id}-${x.chunkId || 0}`,
								lead: Tag(x.scope === "self" ? "她刷到" : (KIND_LABEL[x.kind] || x.kind)),
								text: x.preview,
								meta: [
									h("span", { key: "m" }, `W${x.id}${x.chunkId ? `/C${x.chunkId}` : ""} · 词面#${x.bm25Rank ?? "-"} · 向量#${x.vecRank ?? "-"}(${x.vecSim ?? "-"}) · 重排 ${x.rerankScore ?? "-"}`)
								]
							}))
					) : null
				) : null,

				mode === "edit" ? Group({ title: form.id ? `编辑作品 W${form.id}` : "新增作品" },
					Row({ title: "归属与类型" }, h("div", { className: "fs-row-inline" },
						Select({ value: form.scope, onChange: (v) => setForm({ ...form, scope: v }), options: [["owner", "我的作品（仅主人可见）"], ["self", "她自己刷到的"]] }),
						Select({ value: form.kind, onChange: (v) => setForm({ ...form, kind: v }), options: Object.entries(KIND_LABEL) }),
						Select({ value: form.status, onChange: (v) => setForm({ ...form, status: v }), options: Object.entries(STATUS_LABEL) })
					)),
					Row({ title: "名称" }, Input({ value: form.title, onChange: (v) => setForm({ ...form, title: v }), placeholder: "如：荒野大镖客：救赎2" })),
					Row({ title: "别名 / 角色 / 梗词", note: "用斜杠或逗号分隔，帮她识别简称和外号" }, Input({ value: form.aliases, onChange: (v) => setForm({ ...form, aliases: v }), placeholder: "如：大表哥2 / RDR2 / 亚瑟摩根 / 达奇 / 迈卡" })),
					Row({ title: "作者 / 厂商 / UP 主" }, Input({ value: form.creator, onChange: (v) => setForm({ ...form, creator: v }), placeholder: "可选" })),
					Row({ title: "当前进度（在玩/在看时防剧透）" }, Input({ value: form.progress, onChange: (v) => setForm({ ...form, progress: v }), placeholder: "如：打到第四章圣丹尼斯 / 看到第12集" })),
					Row({ title: "你的感受 / 雷点 / 名场面", note: "最关键：决定她接话像熟人而不是百科" }, Area({ value: form.impression, onChange: (v) => setForm({ ...form, impression: v }), rows: 3, placeholder: "最意难平的是亚瑟最后看日出，特别讨厌迈卡……" })),
					Row({ title: "核心剧情骨架（无剧透或简要脉络）" }, Area({ value: form.summary, onChange: (v) => setForm({ ...form, summary: v }), rows: 3, placeholder: "2～4 句话概括主线与世界观" })),
					Row({ title: "置顶 / 特别喜欢" }, Switch({ checked: form.pinned, onChange: (v) => setForm({ ...form, pinned: v }) })),
					Row({ title: "操作" }, h("div", { className: "fs-row-inline" },
						Button({ disabled: busy, primary: true, onClick: saveWork }, "保存主卡"),
						Button({ onClick: () => setMode("list") }, "返回列表")
					)),
					form.id ? Group({ title: `L2 剧情/角色细节块（${chunks.length} 条）`, note: "聊深了再带入；若主卡状态为「在玩/在看」，未勾选「无剧透安全」的细节块不会自动注入。" },
						chunks.length === 0 ? Muted("暂无细节块，可按角色/章节/名场面补充") : h("div", { className: "fs-list" }, chunks.map((c) => Item({
							key: c.id,
							lead: Tag(c.spoiler_safe ? "安全" : "含剧透"),
							text: `${c.arc ? `[${c.arc}] ` : ""}${c.topic ? `【${c.topic}】` : ""}${c.content}`,
							meta: [
								Button({ onClick: () => setChunkForm({ id: c.id, arc: c.arc || "", topic: c.topic, triggers: c.triggers, content: c.content, spoilerSafe: c.spoiler_safe === 1 }) }, "改"),
								Button({ onClick: () => removeChunk(c.id) }, "删")
							]
						}))),
						Row({ title: chunkForm.id ? `修改细节块 C${chunkForm.id}` : "新增细节块" }, h("div", { className: "fs-row-inline", style: { flex: 1 } },
							Input({ value: chunkForm.arc, onChange: (v) => setChunkForm({ ...chunkForm, arc: v }), placeholder: "版本/卷（可选，如 3.2主线）" }),
							Input({ value: chunkForm.topic, onChange: (v) => setChunkForm({ ...chunkForm, topic: v }), placeholder: "主题（如：亚瑟结局 / 第三章伏笔）" })
						)),
						Row({ title: "触发角色/专有名词" }, Input({ value: chunkForm.triggers, onChange: (v) => setChunkForm({ ...chunkForm, triggers: v }), placeholder: "可选，如：亚瑟 / 肺结核 / 日出" })),
						Row({ title: "细节内容（建议 200～500 字）" }, Area({ value: chunkForm.content, onChange: (v) => setChunkForm({ ...chunkForm, content: v }), rows: 4 })),
						Row({ title: "无剧透安全（在玩/在看时也允许召回）" }, Switch({ checked: chunkForm.spoilerSafe, onChange: (v) => setChunkForm({ ...chunkForm, spoilerSafe: v }) })),
						Row({ title: "" }, h("div", { className: "fs-row-inline" },
							Button({ disabled: busy, primary: true, onClick: saveChunk }, chunkForm.id ? "更新细节块" : "添加细节块"),
							chunkForm.id ? Button({ onClick: () => setChunkForm({ id: null, topic: "", triggers: "", content: "", spoilerSafe: false }) }, "取消编辑") : null
						))
					) : null
				) : null,

				mode === "list" ? Group({ title: `条目列表（共 ${list?.total ?? 0} 条）` },
					Row({ title: "筛选" }, h("div", { className: "fs-row-inline", style: { flex: 1 } },
						Select({ value: scope, onChange: setScope, options: [["owner", "我的作品"], ["self", "她刷到的"], ["all", "全部"]] }),
						Select({ value: kind, onChange: setKind, options: [["all", "全部类型"], ...Object.entries(KIND_LABEL)] }),
						Select({ value: status, onChange: setStatus, options: [["all", "全部状态"], ...Object.entries(STATUS_LABEL)] }),
						Input({ value: q, onChange: setQ, placeholder: "搜标题 / 别名 / 感想…" })
					)),
					!list ? Muted("加载中…") : list.items.length === 0 ? Empty("还没有符合条件的作品或见闻，点上方「新增作品」或「批量导入」开始。") :
						h("div", { className: "fs-list" }, list.items.map((w) => Item({
							key: w.id,
							lead: Tag(KIND_LABEL[w.kind] || w.kind, w.pinned ? "danger" : undefined),
							text: `《${w.title}》${w.progress ? `（${w.progress}）` : `（${STATUS_LABEL[w.status] || w.status}）`}${w.impression ? ` — ${w.impression}` : (w.summary ? ` — ${w.summary}` : "")}`,
							meta: [
								w.chunk_count > 0 ? Tag(`细节 ${w.chunk_count}`) : null,
								h("span", { key: "t" }, `W${w.id} · ${relTime(w.updated_at, Date.now())}`),
								Button({ key: "e", onClick: () => openWork(w.id) }, "编辑"),
								Button({ key: "d", onClick: () => removeWork(w) }, "删")
							].filter(Boolean)
						})))
				) : null
			);
		}

		return { MediaPane };
	}
});

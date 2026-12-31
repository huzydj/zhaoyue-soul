// Drawing settings are fetched only while this page is mounted. Credentials
// live in a separate write-only draft and never enter previews or templates.
window.__ModuleLoader__.load({
	id: "@zhaoyue-soul/core",
	chunk: "client.draw.js",
	factory: require => {
		const react = require("react");
		const modes = { chat: "日常", morning: "早安", wallpaper: "壁纸" };
		const policies = { panel: "严格跟随面板", auto: "允许主模型指定内置引擎" };
		const aspects = { portrait: "竖图", landscape: "横图", square: "正方形", page: "竖页" };
		const protocols = { openai: "OpenAI 兼容", http: "自定义 HTTP", comfyui: "ComfyUI" };
		const builtins = ["flare", "sunburst", "sunburst25", "seedream"];
		const bindingNames = {
			prompt: "正向提示词", negative: "负向提示词", width: "宽度", height: "高度", seed: "种子",
			steps: "步数", cfg: "CFG", image: "参考图", model: "模型", size: "尺寸", quality: "质量",
			mode: "模式", scene: "场景", aspect: "画幅"
		};
		const tabs = { service: "服务", routes: "场景", prompt: "提示词", post: "后处理", preview: "预览" };
		const json = value => JSON.stringify(value, null, 2);
		const maxWorkflowBytes = 1024 * 1024;
		const httpExample = { model: "{{model}}", prompt: "{{prompt}}", negative_prompt: "{{negative}}",
			width: "{{width}}", height: "{{height}}", seed: "{{seed}}", steps: "{{steps}}", cfg_scale: "{{cfg}}" };

		function newProvider(type) {
			if (type === "comfyui") return { type, url: "http://127.0.0.1:8188/api", auth: "none", workflow: "", bindings: {} };
			if (type === "http") return { type, url: "", auth: "none", body: json(httpExample),
				resultPath: "data.0.b64_json", resultType: "base64" };
			return { type, url: "", auth: "bearer", model: "" };
		}

		function parseObject(source, kind) {
			let data;
			try { data = JSON.parse(source); } catch { /* Do not echo fragments of a private workflow. */ }
			if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(kind + "需为有效的 JSON 对象");
			return data;
		}

		function parseWorkflow(text) {
			if (new Blob([text]).size > maxWorkflowBytes) throw new Error("工作流超过 1 MiB");
			const flow = parseObject(text, "工作流");
			if (!Object.keys(flow).length || !Object.values(flow).every(node => node?.class_type && node.inputs))
				throw new Error("请在 ComfyUI 中以 API 格式导出工作流，普通画布 JSON 无法提交");
			return flow;
		}

		// Only suggest unambiguous scalar targets. Keep workflow links intact.
		function detectBindings(flow, useReferences) {
			const fields = {};
			const nodes = Object.entries(flow);
			const single = name => {
				const matching = nodes.filter(([, n]) => n.class_type === name);
				return matching.length === 1 ? matching[0][0] : undefined;
			};
			const assign = (variable, id, field) => {
				if (id == null) return;
				const value = flow[id]?.inputs?.[field];
				if (["string", "number"].includes(typeof value) && !String(value).includes("{{"))
					fields[variable] = id + "." + field;
			};
			const sampler = single("KSampler");
			const inputs = sampler == null ? {} : flow[sampler].inputs;
			const linked = name => Array.isArray(inputs[name]) ? inputs[name][0] : undefined;
			for (const field of ["steps", "cfg", "seed"]) assign(field, sampler, field);
			assign("prompt", linked("positive"), "text");
			assign("negative", linked("negative"), "text");
			for (const field of ["width", "height"]) assign(field, linked("latent_image"), field);
			if (useReferences) assign("image", single("LoadImage"), "image");
			return fields;
		}

		// JSON editors retain incomplete text while switching sections.
		function mapProviders(config, map) {
			return { ...config, providers: Object.fromEntries(Object.entries(config.providers ?? {}).map(([id, p]) => {
				const field = p.type === "comfyui" ? "workflow" : p.type === "http" ? "body" : "";
				return [id, field ? { ...p, [field]: map(p[field], field, id) } : p];
			})) };
		}

		function change(record, field, value) {
			const next = { ...record };
			if (value === undefined) delete next[field];
			else next[field] = value;
			return next;
		}

		function fields({ ui, busy, locked }, source, write, base = "") {
			const { h, Input, Num, Select, Switch, Row, Area } = ui;
			function control(field, label, { hint, stack } = {}, render) {
				const fixed = base !== null && locked(base ? base + "." + field : field);
				return Row({ key: field, title: label, stack, hint, meta: fixed ? "由实例配置指定" : null },
					render({ "aria-label": base?.startsWith("scenes.") && field !== "style" ? "场景" + label : label,
						value: source?.[field] ?? "", disabled: busy || fixed,
						onChange: e => write(field, e.target.value) }));
			}
			return {
				text: (field, label, opts = {}) => control(field, label, opts, props => Input({ ...props,
					placeholder: opts.placeholder, type: opts.type || "text" })),
				area: (field, label, hint, rows = 3, placeholder) => control(field, label, { hint, stack: true },
					props => Area({ ...props, rows, placeholder })),
				number: (field, label, min, max, fallback, hint, step) => control(field, label, { hint }, props =>
					Num({ ...props, min, max, step, value: source?.[field] ?? fallback, inputMode: step ? "decimal" : "numeric",
						onChange: e => write(field, e.target.value === "" ? "" : Number(e.target.value)) })),
				select: (field, label, choices, hint) => control(field, label, { hint }, props =>
					Select(props, ...Object.entries(choices).map(([value, text]) => h("option", { key: value, value }, text)))),
				toggle: (field, label, hint, fallback = false) => control(field, label, { hint }, props =>
					h(Switch, { label, checked: source?.[field] ?? fallback, disabled: props.disabled, onChange: v => write(field, v) }))
			};
		}

		function Workflow({ form, provider, controls, update, disabled }) {
			const { ui: { h, Row, Select, Button, Muted }, notice, setBusy } = form;
			const [expanded, expand] = react.useState(false);
			let flow, error;
			if (provider.workflow) {
				try { flow = parseWorkflow(provider.workflow); } catch (e) { error = e.message; }
			}
			const choices = { "": "不映射" }, outputs = { "": "自动选择成图节点" };
			for (const [id, node] of Object.entries(flow ?? {})) {
				const title = String(node._meta?.title || node.class_type).slice(0, 50);
				outputs[id] = id + " · " + title;
				for (const [field, value] of Object.entries(node.inputs)) {
					if (["string", "number", "boolean"].includes(typeof value))
						choices[id + "." + field] = id + "." + field + " · " + title;
				}
			}
			async function importFile(e) {
				const file = e.target.files?.[0];
				if (!file) return;
				e.target.value = "";
				if (file.size > maxWorkflowBytes) return notice("工作流超过 1 MiB");
				setBusy("import");
				try {
					const workflow = await file.text();
					const parsed = parseWorkflow(workflow);
					update({ ...provider, workflow, bindings: detectBindings(parsed, provider.useReferences), outputNode: "" });
					notice("");
				} catch (e) { notice(e.message || "读取工作流失败"); }
				finally { setBusy(""); }
			}
			const common = ["prompt", "negative", "width", "height", "steps", "cfg", "seed", "image"];
			function mappings(names) {
				const options = Object.entries(choices).map(([value, name]) => h("option", { key: value, value }, name));
				return h("div", { className: "fs-draw-mapping" }, ...names.map(variable => {
					const current = provider.bindings?.[variable] ?? "";
					const label = bindingNames[variable];
					return Row({ key: variable, title: label, stack: true },
						Select({ "aria-label": "绑定" + label, disabled, value: current,
							onChange: e => update({ ...provider, bindings: change(provider.bindings, variable, e.target.value || undefined) }) },
							current && !Object.hasOwn(choices, current) && h("option", { value: current }, current + " · 请核对"),
							...options));
				}));
			}
			return h("div", { className: "fs-draw-workflow" },
				Row({ title: "导入工作流", stack: true, hint: "选择 ComfyUI 的 API 格式 JSON，最多 1 MiB。导入会替换当前草稿并识别常用节点。请先移除密钥。" },
					h("input", { type: "file", accept: ".json,application/json", "aria-label": "导入工作流",
						disabled, onChange: importFile })),
				controls.area("workflow", "工作流 JSON", "也可以直接粘贴，支持在节点输入中使用 {{prompt}} 等变量。", 6),
				error && h("div", { role: "alert", className: "fs-notice" }, error),
				flow && h(react.Fragment, null,
					Row({ title: "节点映射", hint: "映射会覆盖对应的输入。正向提示词请映射到文本节点，或在工作流内填写 {{prompt}}。" },
						Muted(Object.keys(flow).length + " 个节点"),
						Button({ disabled, onClick: () => update({ ...provider, bindings: detectBindings(flow, provider.useReferences) }) }, "重新识别常用节点")),
					mappings(common),
					provider.bindings?.image && !provider.useReferences &&
						Muted("此工作流已绑定参考图。请先允许发送参考图，或移除参考图映射。"),
					h("details", { className: "fs-draw-details", onToggle: e => expand(e.currentTarget.open) },
						h("summary", null, "模型、场景等其他映射"),
						expanded && mappings(Object.keys(bindingNames).filter(name => !common.includes(name)))),
					controls.select("outputNode", "成图节点", outputs)),
				controls.number("pollMs", "查询间隔（毫秒）", 100, 60000, 1000));
		}

		function Services({ form }) {
			const { ui: { h, Button, Select, Row, Group, Input, Muted, useConfirm }, state, draft,
				locked, busy, changeDraft, keys, editKey, notice, setTab, selected, setId } = form;
			const id = Object.hasOwn(draft.providers, selected) ? selected : Object.keys(draft.providers)[0] || "";
			const [type, setType] = react.useState("openai");
			const [name, setName] = react.useState("");
			const [confirm, modal] = useConfirm();
			const provider = draft.providers[id];
			const disabled = busy || locked("providers");
			const suggested = type === "openai" ? "images" : type === "comfyui" ? "comfy" : "custom";
			const saveProvider = next => changeDraft({ providers: change(draft.providers, id, next) });
			const selectedBy = [...Object.entries(modes).map(([mode, label]) => [label, draft[mode]]),
				...Object.entries(draft.scenes || {}).map(([scene, item]) => [state.scenes[scene]?.label || scene, item])]
				.filter(([, item]) => item?.engine === id || item?.fallback === id).map(([label]) => label);
			const controls = fields(form, { auth: "none", resultType: "base64", ...provider }, (field, value) => {
				const next = change(provider, field, value);
				if (field === "url" || field === "auth") editKey(id, "");
				if (field === "url" || field === "auth" || field === "resultType") delete next.downloadAuth;
				if (field === "url") next.useReferences = false;
				if (field === "resultType") {
					if (value === "binary") delete next.resultPath;
					else if (!next.resultPath || /^data\.0\.(url|b64_json)$/.test(next.resultPath))
						next.resultPath = value === "url" ? "data.0.url" : "data.0.b64_json";
				}
				saveProvider(next);
			}, "providers." + id);
			const previous = state.config.providers?.[id];
			const sameKey = state.keyed?.includes(id) && ["url", "type", "auth"].every(k => previous?.[k] === provider?.[k]);
			function add() {
				const next = name.trim() || suggested;
				if (!/^[a-z][a-z0-9_-]{0,31}$/.test(next) || ["auto", "none", "constructor", "prototype", ...builtins].includes(next))
					return notice("服务标识用小写字母开头，最多 32 位，允许数字、短横线和下划线。请避开内置名称。");
				if (Object.hasOwn(draft.providers, next)) return notice("服务标识已存在，请换一个名称");
				changeDraft({ providers: { ...draft.providers, [next]: newProvider(type) } });
				setName("");
				setId(next);
			}
			async function remove() {
				if (selectedBy.length) return notice("请先在场景中改用其他服务，再删除。仍在使用的档位有 " + selectedBy.join("、"));
				if (!await confirm({ title: "移除服务 " + id + "？", description: "保存设置后会同时移除该服务的密钥。", danger: true })) return;
				editKey(id, "");
				const providers = change(draft.providers, id);
				changeDraft({ providers });
				setId(Object.keys(providers)[0] || "");
			}
			function routeAll() {
				const routes = Object.fromEntries(Object.keys(modes).map(mode => [mode, { ...draft[mode], engine: id, fallback: "none" }]));
				changeDraft(routes);
				setTab("routes");
			}
			const engineFields = fields(form, draft.engines, (key, value) =>
				changeDraft({ engines: change(draft.engines, key, value) }), "engines");
			const addControls = h("div", { className: "fs-draw-add" },
				Select({ "aria-label": "新增服务类型", disabled, value: type, onChange: e => setType(e.target.value) },
					...Object.entries(protocols).map(([key, label]) => h("option", { key, value: key }, label))),
				Input({ "aria-label": "新服务标识", placeholder: suggested, value: name, maxLength: 32,
					disabled, onChange: e => setName(e.target.value) }),
				Button({ disabled, onClick: add }, "添加服务"));
			return h(react.Fragment, null, modal,
				Group({ title: "自定义生图服务" },
					Row({ title: "类型与标识", stack: true, hint: "用简短英文标识区分服务。添加后，在「场景」选择使用它的档位。" }, addControls),
					provider && Row({ title: "编辑服务", hint: selectedBy.length ? "已用于 " + selectedBy.join("、") : "尚未分配给任何档位" },
						Select({ "aria-label": "编辑服务", value: id, disabled: !!busy,
							onChange: e => { setId(e.target.value); notice(""); } },
							...Object.entries(draft.providers).map(([key, p]) =>
								h("option", { key, value: key }, key + " · " + protocols[p.type]))),
						Button({ disabled, variant: "ghost", onClick: remove }, "移除"))),
				provider && Group({ title: protocols[provider.type] + " · " + id,
					aside: Button({ disabled: busy || Object.keys(modes).some(mode => locked(mode + ".engine") || locked(mode + ".fallback")),
						onClick: routeAll }, "用于三个档位并关闭备用") },
					controls.text("url", provider.type === "http" ? "接口地址" : "服务基址", { stack: true,
						placeholder: provider.type === "openai" ? "https://api.example.com/v1" : provider.type === "comfyui" ? "http://127.0.0.1:8188/api" : "https://api.example.com/generate",
						hint: ({ openai: "自动追加 /images/generations 或 /images/edits。", http: "填写完整的 JSON POST 地址。",
							comfyui: "填写网关能访问的 ComfyUI 地址。新版基址保留 /api，旧版如不支持可去掉。建议在后处理中移除图片元数据。" })[provider.type] + " 请勿附加密钥或查询参数。" }),
					controls.text("model", "模型名称", { placeholder: provider.type === "openai" ? "服务提供的模型 ID" : "可选，用于 {{model}}" }),
					controls.select("auth", "认证方式", { none: "无需密钥", bearer: "Bearer", "x-api-key": "X-API-Key" }),
					provider.auth && provider.auth !== "none" && Row({ title: "API 密钥", stack: true,
						hint: "仅在保存时提交。修改服务地址或认证方式后需要重填。" },
						Input({ value: keys[id] ?? "", onChange: e => editKey(id, e.target.value),
							type: "password", autoComplete: "new-password", disabled, "aria-label": "API 密钥",
							placeholder: sameKey ? "已配置，留空保留" : "请输入密钥" })),
					provider.auth && provider.auth !== "none" &&
						(provider.type === "openai" || (provider.type === "http" && provider.resultType === "url")) &&
						controls.toggle("downloadAuth", "同源下载也使用密钥",
							"仅在下载成图需要相同认证时开启。下载地址必须与绘图服务同源，不跟随重定向。"),
					controls.toggle("useReferences", "允许向此服务发送参考图",
						"开启后可能发送私有角色图和主人本轮附图。" + (provider.type === "http" ? "请在请求中使用 {{image}} 或 {{images}}。"
							: provider.type === "comfyui" ? "请绑定参考图，或在导入后重新识别常用节点。" : "关闭时仅支持文生图。")),
					provider.type === "http" && h("div", { className: "fs-draw-workflow" },
						controls.area("body", "请求 JSON", "按服务文档编辑示例。保留 {{prompt}}，单独使用 {{width}} 等数字变量会保留数值类型。", 8),
						Muted("变量 " + [...Object.keys(bindingNames), "images"].map(k => "{{" + k + "}}").join(" ")),
						controls.select("resultType", "返回类型", { base64: "Base64", url: "同源图片地址", binary: "直接返回图片" }),
						provider.resultType !== "binary" && controls.text("resultPath", "响应字段路径", { hint: "用点分隔对象字段和数组下标。" })),
					provider.type === "comfyui" && h(Workflow, { form, provider, controls, update: saveProvider, disabled })),
				h("details", { className: "fs-draw-details" }, h("summary", null, "内置引擎模型"),
					Muted("沿用实例中已配置的接口和密钥。更换服务商请添加自定义服务。"),
					...builtins.map(key => engineFields.text(key, key, { placeholder: "未配置" }))));
		}

		function Routes({ form }) {
			const { state, ui: { h, Row, Select, Group, Seg, Muted }, draft, changeDraft, locked,
				mode, setMode, selectedScene, setScene } = form;
			const scenes = sceneChoices(state);
			const scene = Object.hasOwn(scenes, selectedScene) ? selectedScene : Object.keys(scenes)[0];
			const engines = Object.fromEntries([...builtins.filter(id => draft.engines?.[id]),
				...Object.keys(draft.providers)].map(id => [id, id]));
			const overrides = Object.keys(scenes).filter(s => draft.scenes?.[s]?.engine || draft.scenes?.[s]?.fallback || draft.scenes?.[s]?.enginePolicy);
			function preset(key, item, write, isScene = false) {
				const inherit = isScene ? { "": "跟随档位" } : {};
				const editor = fields(form, item?.complexity === null ? { ...item, complexity: "off" } : item, (field, value) => {
					const next = change(item, field, field === "complexity" && value === "off" ? null : value || undefined);
					if (field === "engine" && Object.hasOwn(draft.providers, value) && !locked(key + ".fallback"))
						next.fallback = "none";
					write(next);
				}, key);
				return h(react.Fragment, null,
					isScene && editor.select("enginePolicy", "引擎选择", { "": "跟随全局 · " + policies[draft.enginePolicy ?? "auto"], ...policies }),
					editor.select("engine", "主服务", { ...inherit, ...engines }),
					editor.select("fallback", "备用服务", { ...inherit, none: "关闭", ...engines },
						"切换到自定义主服务时会关闭备用。重新开启后，备用服务也可能收到相同的提示词和参考图。"),
					isScene && editor.select("aspect", "画幅", { "": "场景默认", ...aspects }),
					editor.select("resolution", "分辨率", { ...inherit, "1k": "1K", "2k": "2K", "4k": "4K" }),
					editor.select("quality", "生成质量", { ...inherit, auto: "自动", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" }),
					editor.select("complexity", "复杂度", { ...inherit, off: "不发送此参数", low: "低", medium: "中", high: "高" }),
					isScene && editor.area("style", "场景风格", "简短模式下只给主模型参考，经典模式下加入提示词。留空沿用默认风格。", 3, state.scenes[scene]?.direction));
			}
			const controls = fields(form, { enginePolicy: "auto", promptMode: "classic", ...draft }, (key, value) => changeDraft({ [key]: value }));
			const sampling = fields(form, draft.sampling, (key, value) =>
				changeDraft({ sampling: change(draft.sampling, key, value) }), "sampling");
			return h(react.Fragment, null,
				Group({ title: "全局策略" },
					controls.toggle("autoRedraw", "QQ 验图自动返工", "由主聊模型逐张验收后决定是否保存和发送。允许时仅重画不合格项，每张最多一次，仍按当前服务和备用设置计费。关闭后不合格的图直接舍弃。", true),
					controls.select("enginePolicy", "引擎选择", policies, "严格模式下，主模型不能改选引擎。备用服务独立生效，如只用主服务，请同时关闭对应档位和场景的备用服务。")),
				Group({ title: "按档位选择服务", aside: h(Seg, { label: "绘图档位", value: mode, onChange: setMode,
					options: Object.entries(modes).map(([value, label]) => ({ value, label })) }) },
					controls.select("defaultScene", "默认场景", { "": "无场景预设", ...scenes }),
					preset(mode, draft[mode], next => changeDraft({ [mode]: next })),
					controls.number("timeoutMs", "单次超时（毫秒）", 15000, 1800000, 300000)),
				scene && Group({ title: "按场景微调" },
					Row({ title: "选择场景", hint: overrides.length ? "这些场景单独指定了服务或策略。 " + overrides.map(id => scenes[id]).join("、")
						: "这里只改选中场景。场景设置优先于档位设置。" },
						Select({ value: scene, "aria-label": "选择场景", onChange: e => setScene(e.target.value) },
							...Object.entries(scenes).map(([value, title]) => h("option", { key: value, value }, title)))),
					preset("scenes." + scene, draft.scenes?.[scene], next => changeDraft({ scenes: change(draft.scenes, scene, next) }), true)),
				h("details", { className: "fs-draw-details" }, h("summary", null, "采样与尺寸"),
					Muted("自定义请求和工作流使用对应变量或映射时生效。固定宽高需成对填写，两者为 0 时跟随画幅。"),
					sampling.number("steps", "采样步数", 1, 150, 20),
					sampling.number("cfg", "提示词引导 CFG", 0, 50, 7, undefined, 0.1),
					sampling.number("seed", "随机种子", -1, Number.MAX_SAFE_INTEGER, -1, "使用 -1 每次随机。"),
					sampling.number("width", "固定宽度", 0, 8192, 0, "64 至 8192 像素，宽高相乘不超过 2000 万。"),
					sampling.number("height", "固定高度", 0, 8192, 0)));
		}

		function Prompts({ form }) {
			const { ui: { h, Group, Muted, Button }, draft, changeDraft, locked, busy } = form;
			const controls = fields(form, { enginePolicy: "auto", promptMode: "classic", ...draft }, (key, value) => changeDraft({ [key]: value }));
			const guide = fields(form, draft.creativeGuide, (key, value) =>
				changeDraft({ creativeGuide: change(draft.creativeGuide, key, value) }), "creativeGuide");
			return h(react.Fragment, null,
				Group({ title: "主模型创作指引" },
					Muted("供主模型构思画面，不逐条拼入生图请求。每项最多 512 字，具体要求以本轮对话为准。"),
					guide.area("aesthetic", "审美方向", undefined, 2),
					guide.area("outfit", "服装设计", undefined, 2),
					guide.area("composition", "构图偏好", undefined, 2),
					guide.area("avoid", "希望避免", "供创作时参考，与绘图服务的负向提示词分开。", 2)),
				Group({ title: "画面提示词" },
					controls.select("promptMode", "提示词模式", { concise: "简短", classic: "经典场景模板" },
						"简短模式保留角色特征、本轮描述、画内文字和必要布局，场景风格交给主模型发挥。"),
					controls.area("characterFeatures", "角色特征", "填写需要保持的外貌或标志性细节。"),
					controls.area("promptTemplate", "提示词模板", "留空使用所选模式。自定义模板优先，{{prompt}} 仅含本轮创意，{{composed}} 使用所选模式组合。", 5,
						"{{composed}}\n画风柔和，保留手绘笔触"),
					h("div", { className: "fs-draw-tools" },
						Muted("还可用 {{character}} {{features}} {{text}} {{outfit}} {{scene}} {{style}}"),
						!draft.promptTemplate && Button({ variant: "ghost", disabled: !!busy || locked("promptTemplate"),
							onClick: () => changeDraft({ promptTemplate: "{{composed}}\n画风柔和，保留手绘笔触" }) }, "填入示例")),
					controls.area("negativePrompt", "负向提示词", "自定义服务通过 {{negative}} 或节点映射读取。")),
				h("details", { className: "fs-draw-details" }, h("summary", null, "无场景时的提示词前缀"),
					Muted("未选场景时，按参考图数量把前缀拼在创意前面。"),
					controls.area("textOnlyPrompt", "纯文字生图"),
					controls.area("identityPrompt", "单张角色参考"),
					controls.area("multiRefIdentityPrompt", "多张参考")));
		}

		function Postprocessing({ form }) {
			const { draft, changeDraft, ui: { Group } } = form;
			const controls = fields(form, { format: "original", ...draft.postprocess }, (key, value) =>
				changeDraft({ postprocess: change(draft.postprocess, key, value) }), "postprocess");
			return Group({ title: "成图处理" },
				controls.select("format", "文件格式", { original: "保留原格式", png: "PNG", jpeg: "JPEG", webp: "WebP" }),
				controls.number("maxEdge", "最长边（像素）", 0, 8192, 0, "0 保持原尺寸。缩小时可填 64 至 8192。"),
				controls.number("quality", "压缩质量", 1, 100, 90, "保存为 JPEG 或 WebP 时使用，数值越大通常文件越大。"),
				controls.toggle("stripMetadata", "移除图片元数据", "可去掉文件内嵌的工作流和提示词。关闭时尽量保留目标格式支持的信息。"),
				controls.toggle("saveStickers", "自动保存四格贴纸", "将贴纸场景的合集拆成四张存入表情库。", true));
		}

		function sceneChoices(state) {
			return Object.fromEntries(Object.entries(state.scenes).map(([id, scene]) => [id, scene.label]));
		}

		function Preview({ form, sample, update, run, preview }) {
			const { ui: { h, Button, Row, Group, Muted }, state, busy } = form;
			const controls = fields(form, sample, (key, value) => update(change(sample, key, value || undefined)), null);
			return h(react.Fragment, null,
				Group({ title: "用当前草稿预览" },
					controls.select("mode", "档位", modes),
					controls.select("scene", "场景", { "": "跟随默认设置", ...sceneChoices(state) }),
					controls.select("aspect", "画幅", { "": "自动", ...aspects }),
					controls.area("prompt", "创意", undefined, 2, "例如，在窗边的躺椅读书"),
					controls.text("outfit", "服装", { placeholder: "可选" }),
					controls.area("text", "画内文字", "可选，按顺序分行。", 2),
					h("div", { className: "fs-draw-tools" }, Muted("仅预览网关组装的请求，不调用主模型或生图服务，不扣费。"),
						Button({ disabled: busy || !sample.prompt?.trim(), onClick: run }, form.previewing ? "正在预览…" : "预览请求"))),
				preview && Group({ title: "预览结果" },
					Row({ title: "预计使用", hint: (preview.attempts ?? []).join(" → ") },
						Muted([modes[preview.mode], preview.engine, preview.model, preview.size].filter(Boolean).join(" · "))),
					Row({ title: "正向提示词", stack: true }, h("pre", null, preview.fullPrompt)),
					preview.negative && Row({ title: "负向提示词", stack: true }, h("pre", null, preview.negative)),
					preview.request && h("details", { className: "fs-draw-details" }, h("summary", null, "查看请求内容"),
						h("pre", null, json(preview.request)))));
		}

		function DrawingPane({ api, ui, notify, pendingDraw }) {
			const { h, Empty, Group, Row, Button, Muted, Seg, useConfirm } = ui;
			const [confirm, modal] = useConfirm();
			const [state, setState] = react.useState(null);
			const [draft, setDraft] = react.useState(null);
			const [keys, setKeys] = react.useState({});
			const [tab, setTab] = react.useState("service");
			const [selected, setId] = react.useState("");
			const [mode, setMode] = react.useState("chat");
			const [selectedScene, setScene] = react.useState("daily");
			const [sample, setSample] = react.useState({ mode: "chat", prompt: "在窗边的躺椅读书" });
			const [preview, setPreview] = react.useState(null);
			const [error, notice] = react.useState("");
			const [busy, setBusy] = react.useState("");
			const inflight = react.useRef(null);
			const dirty = Boolean(state?.mounted && (draft !== state.initial || Object.keys(keys).length));
			react.useEffect(() => {
				if (!dirty) return;
				pendingDraw.current = true;
				const warn = e => { e.preventDefault(); e.returnValue = ""; };
				window.addEventListener("beforeunload", warn);
				return () => { pendingDraw.current = false; window.removeEventListener("beforeunload", warn); };
			}, [dirty, pendingDraw]);
			react.useEffect(() => {
				void request("state");
				return () => { inflight.current?.abort(); inflight.current = null; };
			}, [api]);

			async function request(action) {
				if (inflight.current) return;
				const controller = new AbortController();
				inflight.current = controller;
				setBusy(action);
				notice("");
				setPreview(null);
				try {
					let body;
					if (action !== "state") {
						for (const [id, provider] of Object.entries(draft.providers)) {
							let url;
							try { url = new URL(provider.url); } catch { /* Report the identifier only. */ }
							if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(provider.url))
								throw new Error("请检查服务 " + id + " 的地址。仅支持 HTTP(S)，不能包含账号、密码、查询参数或片段。");
						}
						const config = mapProviders(draft, (text, field, id) => {
							try { return field === "body" ? parseObject(text, "请求体") : parseWorkflow(text); }
							catch (e) { throw new Error("服务 " + id + " 的" + e.message); }
						});
						body = { revision: state.revision, config, ...(action === "preview" ? { sample } : { keys }) };
					}
					const result = await api(body ? "POST" : "GET", "/draw/" + action, body, controller.signal);
					if (controller.signal.aborted) return;
					if (!result?.ok) return notice(result?.error || "绘图设置请求失败");
					if (action === "preview") return setPreview(result.preview);
					const initial = result.mounted ? mapProviders(result.config, (value, field) => {
						const pretty = json(value);
						// A valid compact workflow can exceed the upload limit when indented.
						return field === "workflow" && new Blob([pretty]).size > maxWorkflowBytes ? JSON.stringify(value) : pretty;
					}) : null;
					setState({ ...result, initial });
					setDraft(initial);
					setKeys({});
					if (action === "save") notify("绘图设置已保存");
				} catch (e) {
					if (!controller.signal.aborted) notice(e.message || "无法读取绘图设置");
				} finally {
					if (inflight.current === controller) {
						inflight.current = null;
						setBusy("");
					}
				}
			}

			async function reload() {
				if (dirty && !await confirm({ title: "重新读取绘图设置？", description: "当前草稿和未保存的密钥将被清空。", danger: true })) return;
				await request("state");
			}
			const message = error && h("div", { className: "fs-notice", role: "alert" }, error,
				Button({ disabled: !!busy, onClick: reload }, "重新读取"));
			if (!state) return message || Empty("正在读取绘图设置…");
			if (!state.mounted) return Group({ title: "绘图插件未启用" },
				Row({ title: "启用角色绘图", stack: true,
					hint: "将下面的插件项合并到实例配置中，执行 npm run init，再重启网关。其他接入可以保持原样。" },
					h("code", null, '{"addons":{"character-draw":{}}}')),
				message, Button({ disabled: !!busy, onClick: reload }, "重新检查"));

			const form = {
				state, draft, ui, busy: !!busy, previewing: busy === "preview", setBusy, setTab, notice, keys,
				selected, setId, mode, setMode, selectedScene, setScene,
				locked: path => state.locked?.some(p => p === path || path.startsWith(p + ".")) ?? false,
				editKey: (id, key) => setKeys(prev => change(prev, id, key || undefined)),
				changeDraft: update => {
					setDraft(previous => ({ ...previous, ...update }));
					setPreview(null);
					notice("");
				}
			};
			const ref = state.reference;
			return h("div", { className: "fs-draw" }, modal,
				h(Seg, { label: "绘图设置分区", value: tab, onChange: setTab,
					options: Object.entries(tabs).map(([value, label]) => ({ value, label })) }),
				state.overrides?.length > 0 && Muted(state.overrides.join(" · ")),
				tab === "service" && (ref?.configured || ref?.required) && Muted("角色参考图" + (ref.available ? "已配置" : "暂不可用") + (ref.required ? " · 实例要求必须附图" : "")),
				tab === "service" ? h(Services, { form }) :
				tab === "routes" ? h(Routes, { form }) :
				tab === "prompt" ? h(Prompts, { form }) :
				tab === "post" ? h(Postprocessing, { form }) :
					h(Preview, { form, sample, update: next => { setSample(next); setPreview(null); },
						run: () => request("preview"), preview }),
				h("div", { className: "fs-draw-save" }, message,
					h("div", { className: "fs-draw-tools" },
						Muted(dirty ? "有未保存的改动" : "当前实例设置"),
						Button({ variant: "ghost", disabled: !!busy, onClick: reload }, dirty ? "放弃改动" : "刷新"),
						Button({ disabled: !!busy || !dirty, variant: "primary", onClick: () => request("save") },
							busy === "save" ? "正在保存…" : "保存设置"))));
		}

		return { DrawingPane };
	}
});

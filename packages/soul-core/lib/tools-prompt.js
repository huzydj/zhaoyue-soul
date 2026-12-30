import { localTimeZone } from './civil-time.js';
import { createHash } from 'node:crypto';
import { globalExtensions } from './extensions.js';

// 只覆盖已核对过的定义。SDK 或插件改了约束、说明、预设，先原样提供新版本。
// 用原始 [description, parameters] 的 SHA-256 前 16 位校验，工具排序和 deferLoading 不参与。
function revision({ name, description, parameters }) {
	// 0.4 interpolates the new-session cadence in this one help string.
	// Our scheduler only permits this_session. Keep every other word and
	// constraint in the fingerprint, including the rest of target's help.
	const target = parameters?.properties?.target;
	if (name === 'schedule_create' && typeof target?.description === 'string') {
		const text = target.description.replace(/(new session for every delivery), at most once every [1-9]\d* (?:seconds|minutes)\. New sessions use /,
			'$1. New sessions use ');
		if (text !== target.description) parameters = { ...parameters, properties: {
			...parameters.properties, target: { ...target, description: text }
		} };
	}
	return createHash('sha256').update(JSON.stringify([description, parameters])).digest('hex').slice(0, 16);
}

const title = 'title 用用户语言，≤120 字，仅动作、对象及必要标识。即使原题有也去掉日期时间、时区、频次、状态、配置、执行细节及括注。';
const timing = 'rrule 写两行，首行 DTSTART;TZID=' + localTimeZone() + ':YYYYMMDDTHHMMSS 或 DTSTART:YYYYMMDDTHHMMSSZ。' +
	'单次第二行 RRULE:FREQ=DAILY;COUNT=1。周期用 RFC 5545 子集，最短间隔一分钟，COUNT≤1000，UNTIL 用 UTC。当地缺失时刻跳过，重叠取首次。';

const prompts = {
	schedule_create: {
		revision: '43616e943a7d4162',
		text: '仅应本人明确要求创建，target 固定 this_session。本地日程到时在 DSH 主会话触发，正文不加标记。按本轮投递权限，只有 QQ 提醒的正文以【QQ提醒】开头。一次只建一单，超时请在 Web 主会话核实，勿用记忆补单。' +
			title + timing + '停机后只补最新一次，崩溃可能重复投递。'
	},
	schedule_edit: {
		revision: '175844cc8e0f6af7',
		text: '按 schedule_list 或本轮获准的 id 原位修改，省略 target。action=update 改 title、prompt、rrule 或 active，未传项不变。不能添加或去掉【QQ提醒】。action=delete 取消，不能撤回已排队消息。可传最近的 updatedAt 作为 expectedUpdatedAt，冲突先核实。' +
			title + timing
	},
	schedule_list: {
		revision: '79bda5e6f6050a78',
		text: '分页列出本会话日程。active 为 true 只看有效日程，false 只看暂停或结束的日程。limit 为 1–500，offset 从 0 开始。'
	},
	schedule_view: {
		revision: 'ae50522a4b607f0c',
		text: '按精确 id 查看本会话日程。'
	},
	subagent: {
		revision: '37820384716ccb45',
		text: '异步委派独立任务，立即返回名称，完成后自动通知结果。工人不共享聊天，prompt 须含完整任务与必要背景，description 用当前语言 3–5 词。' +
			'name 可省，若填须唯一，小写字母开头，只含小写字母、数字、连字符，≤32 字，保留 lead。只有开放 send_message 才可追加任务或续聊。' +
			'默认省略 provider、model 和 reasoning_effort，使用实例配置。仅在已知获准路线时同时填 provider、model，可选填 reasoning_effort，不猜名称。'
	},
	remember: {
		revision: '11ea1bb714b54d0d',
		text: '记住对方刚说的事实、事件或感受，content 写完整一句。私聊省略 speaker，健康、感情、家庭、钱或秘密等填 private=true。' +
			'importance 1–5，≥3 不衰减，emotion -2 至 2。主人的明确提醒只走日程，不填到期及主动提醒参数，工具失败或不可用也不补单。'
	},
	update_longterm_setting: {
		revision: 'afa1a9c6d3db4c8b',
		text: '只记主人认真要求的长期变化，每轮生效。玩笑、反话、互损和一时情绪不记，存疑先确认。save 写入，覆盖或删除先 list 查 id。' +
			'text 中文短句≤50字，quote 主人原话≤40字。slot 默认 partner 相处约定（仅主人私聊）。persona 调整性格或看法，独用 target 默认 character。' +
			'owner_profile 改主人档案、称呼或雷区，仅此项必填 field、可选 mode，likes/dislikes/recent 默认 append，其余默认 set。'
	},
	read_image: {
		revision: '4d7c5f80ce8a5621',
		text: '从文件路径读取 PNG/JPEG/WebP/GIF，大图自动缩小，勿安装图库或自制缩略图。'
	}
};

// 合并到工具说明的参数注释不再单独重复。保留 properties.description 等真实参数及全部约束。
function withoutNotes({ description, ...schema }) {
	if (schema.properties) schema.properties = Object.fromEntries(
		Object.entries(schema.properties).map(([key, value]) => [key, withoutNotes(value)])
	);
	return schema;
}

const shortened = new WeakMap();
const warned = new Set();

export function compactOwnerTools(tools, channel, extensions = globalExtensions) {
	const dynamicPrompts = extensions.compactToolPrompts();
	return tools.map(tool => {
		if (typeof tool.name !== 'string') return tool;
		const prompt = Object.hasOwn(prompts, tool.name) ? prompts[tool.name] : dynamicPrompts[tool.name];
		if (!prompt) return tool;
		const reused = shortened.get(tool);
		if (reused?.name === tool.name) return tool;
		if (reused?.name !== tool.name && prompt.revision && revision(tool) !== prompt.revision) {
			if (!warned.has(tool.name)) {
				warned.add(tool.name);
				console.warn(`[fish-soul] ${tool.name} 工具定义已变化，保留原始说明，请复核精简版本`);
			}
			return tool;
		}
		const result = { ...tool, description: prompt.text, parameters: withoutNotes(tool.parameters) };
		shortened.set(result, { name: tool.name });
		return result;
	});
}

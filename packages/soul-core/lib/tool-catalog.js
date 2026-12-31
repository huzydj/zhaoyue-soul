// One stable declaration surface. A tool name in the prompt never proves permission to run it.
import { INBOX_DOC_TOOL } from '@zhaoyue-soul/shared/qq-document';
import { DESKTOP_TERMINAL_TOOLS, isDesktopTerminalTool } from './device-policy.js';

export function sessionAllowMode(config) {
	const mode = String(config?.tools?.sessionAllow ?? 'memory').trim().toLowerCase();
	return mode === 'master' || mode === 'all' ? mode : 'memory';
}

export const QQ_SESSION_TOOLS = ['remember', 'recall', 'forget'];
/** 跨平台转达：主人在 QQ 私聊里让她去抖音 / B站 私信自己一条。 */
export const RELAY_TOOL = 'send_elsewhere';
export const CHAT_SEARCH_TOOL = 'chat_search';
export const BROWSE_HISTORY_TOOL = 'browse_history';
/** 聊天会话里放行的插件工具（记忆 + 跨平台转达）。 */
export const CHAT_TOOLS = [...QQ_SESSION_TOOLS, RELAY_TOOL];
/** 宿主搜索和主人网页读取分别授权。 */
export const WEB_TOOLS = ['web_search', 'web_fetch'];
export const RETIRED_SEARCH_TOOL = 'web_search_more';
/** 自己填 key 的搜索服务（插件注册的工具） */
export const OWN_WEB_TOOL = 'fish_search';
export const LONGTERM_SETTING_TOOL = 'update_longterm_setting';
export const WORK_MEMORY_TOOL = 'work_memory';
export const CODEX_TASK_TOOL = 'codex_task';
export const ZHAOYUE_DRAW_TOOL = 'zhaoyue_draw';
// Older plugins can omit a role. Preserve their additional checks, but a
// name alone neither grants a capability nor adds a declaration.
const legacyRoles = new Map([
	[CODEX_TASK_TOOL, 'cli'], [ZHAOYUE_DRAW_TOOL, 'draw'], ['character_draw', 'draw'],
	['room_climate', 'climate'], ['screen_companion_look', 'screen'], ['save_quirk', 'quirk']
]);
export const legacyOwnerRole = name => legacyRoles.get(name);

export const MEMORY_TOOLS = new Set([...QQ_SESSION_TOOLS, CHAT_SEARCH_TOOL, BROWSE_HISTORY_TOOL,
	'web_search', OWN_WEB_TOOL, INBOX_DOC_TOOL]);
export const MASTER_COMPANION_GLOBAL_ALLOW = [
	...QQ_SESSION_TOOLS, CHAT_SEARCH_TOOL, BROWSE_HISTORY_TOOL, RELAY_TOOL, LONGTERM_SETTING_TOOL, WORK_MEMORY_TOOL
];
export const COMPANION_INHERITED_TOOLS = ['read_image', 'web_search'];
export const JOB_TOOLS = ['job_list', 'job_output', 'job_kill'];
export const TERMINAL_TOOLS = ['terminal_open', 'terminal_list', 'terminal_send', 'terminal_signal', 'terminal_read', 'terminal_close'];
export const SESSION_QUERY_TOOLS = ['session_event_read', 'session_event_search', 'session_event_trace', 'session_search', 'session_trace'];
export const SCHEDULE_TOOLS = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'];
export const OWNER_TOOLS = new Set([...MASTER_COMPANION_GLOBAL_ALLOW, ...COMPANION_INHERITED_TOOLS,
	OWN_WEB_TOOL, 'subagent', ...SCHEDULE_TOOLS, ...DESKTOP_TERMINAL_TOOLS]);
export const interactiveOwnerChannel = channel => ['dsh', 'qq-private', 'desktop-pet', 'room'].includes(channel);
export const ROOM_TOOLS = new Set([...OWNER_TOOLS].filter(name => name !== 'schedule_list' && name !== 'schedule_view'));
export const MASTER_DENY_TOOLS = [
	'todo_write', 'get_goal', 'create_goal', 'update_goal', 'enter_plan_mode', 'exit_plan_mode',
	'ask_user_question', 'present', 'cordis_inspect', 'cordis_inspect_list', 'cordis_inspect_query', 'workflow',
	'subagent_fork', 'interrupt_agent', 'load_workspace_dependencies', 'mcp__parallel__web_search',
	'mcp__tavily__tavily_search'
];
export const defaultHostDenied = name => MASTER_DENY_TOOLS.includes(name) || /^(plugin_manager|plugin_market)/.test(name);
export const HIDDEN_CHAT_SECTIONS = ['tool:goal', 'tool:workflow', 'tool:ralph', 'plan-mode', 'plan:policy'];
export const SLOW_TOOLS = new Set([
	...WEB_TOOLS, OWN_WEB_TOOL, 'bash', 'subagent', 'subagent_fork'
]);
export const QUIET_PROGRESS_TOOLS = new Set(['remember', 'recall', 'forget', 'chat_search', BROWSE_HISTORY_TOOL, 'save_quirk', LONGTERM_SETTING_TOOL]);

const legacyOwnerSurfaces = ['qq-private', 'web-owner', 'desktop-pet', 'room'];
const legacyChannels = new Set([...legacyOwnerSurfaces, 'bili-private', 'morning']);
const legacyInteractive = channels => channels?.some(c => legacyOwnerSurfaces.includes(c) || c === 'dsh') === true;

// Normalize once at registration. Only a verified morning task has a
// non-interactive grant. Ordinary background work has no owner capability.
export function ownerToolCapabilities({ capabilities, channels, authorizeDevice, definition, name }) {
	if (capabilities !== undefined) {
		if (!Array.isArray(capabilities) || capabilities.some(c => !['interactive', 'morning'].includes(c)))
			throw new TypeError('capabilities must contain only interactive or morning');
		channels = [...(capabilities.includes('interactive') ? legacyOwnerSurfaces : []),
			...(capabilities.includes('morning') ? ['morning'] : [])];
	} else {
		if (channels !== undefined && !Array.isArray(channels)) throw new TypeError('channels must be an array');
		// Legacy plugins used both an omitted list and [] for the defaults.
		// Explicit capabilities: [] is the new opt-out.
		channels = (channels?.length ? channels : legacyOwnerSurfaces).filter(c => legacyChannels.has(c));
		capabilities = [...(legacyInteractive(channels) ? ['interactive'] : []), ...(channels.includes('morning') ? ['morning'] : [])];
	}
	if (authorizeDevice !== undefined && typeof authorizeDevice !== 'function')
		throw new TypeError('authorizeDevice must be a synchronous function');
	if (definition !== undefined && (definition?.name !== name || typeof definition.execute !== 'function'))
		throw new TypeError('definition must be the registered DSH tool');
	return {
		capabilities: Object.freeze([...new Set(capabilities)]),
		channels: Object.freeze([...new Set(channels)]),
		allowInRoom: capabilities.includes('interactive'),
		allowInMorning: capabilities.includes('morning'),
		authorizeDevice, definition
	};
}

export const interactiveExtension = tool => tool?.capabilities?.includes('interactive') ?? legacyInteractive(tool?.channels);
export const extensionAllowed = (channel, tool) => channel === 'morning' ? tool?.allowInMorning === true :
	interactiveOwnerChannel(channel) && interactiveExtension(tool);
export const reservedTransport = name => name === 'run_code' || name === RETIRED_SEARCH_TOOL ||
	(name.startsWith('mcp__openterminal__') && !isDesktopTerminalTool(name));

export function ownerToolDeclared(channel, name, extension) {
	if (reservedTransport(name)) return false;
	if (channel === 'morning') return extension ? extensionAllowed(channel, extension) : name === 'read_image';
	if (!interactiveOwnerChannel(channel) && channel !== 'bili-private') return false;
	return extension ? interactiveExtension(extension) || extension.channels.includes('bili-private') :
		OWNER_TOOLS.has(name) || name === INBOX_DOC_TOOL;
}

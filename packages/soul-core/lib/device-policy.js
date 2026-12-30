// Only these methods can target a trusted host. Never admit a new MCP
// method merely because it shares the server prefix.
export const DESKTOP_TERMINAL_TOOLS = Object.freeze([
	'info', 'desktop_screenshot', 'desktop_action', 'browser_view', 'browser_action', 'exec_command', 'exec_status', 'file_op'
].map(name => 'mcp__openterminal__' + name));
export const isDesktopTerminalTool = name => DESKTOP_TERMINAL_TOOLS.includes(name);
export const requiresScreenGrant = name => name === 'screen_companion_look' || name === 'mcp__openterminal__desktop_screenshot';
export const DEFAULT_DESKTOP_TERMINAL_HOSTS = Object.freeze([]);
export function desktopTerminalHosts(config) {
	const raw = config?.desktopPet?.trustedHosts ?? config?.desktopPet?.targetHost ?? process.env.FISH_DESKTOP_TERMINAL_HOSTS;
	const list = Array.isArray(raw)
		? raw
		: typeof raw === 'string' && raw.trim()
			? raw.split(',').map(s => s.trim())
			: [];
	const clean = [...new Set(list.filter(h => typeof h === 'string' && /^[a-z0-9._-]{1,32}$/i.test(h)))];
	return clean.length ? clean : [...DEFAULT_DESKTOP_TERMINAL_HOSTS];
}

// The bridge checks its own current receipt. The core additionally compares
// the share captured when the model step began. Neither grants owner status.
export function deviceToolDenial(exec, { hosts = [], screenGrant, extension, channel, enabled = true }) {
	const { name, arguments: args } = exec;
	if (name?.startsWith('mcp__openterminal__') &&
		(!enabled || !isDesktopTerminalTool(name) || !Array.isArray(hosts) || !hosts.includes(args?.host)))
		return 'Open Terminal 仅可显式指定已授权的主机。';
	if (requiresScreenGrant(name)) {
		let grant;
		try { grant = enabled && screenGrant?.(args?.host); } catch { /* Share ended. */ }
		if (!grant) return '当前主机的共享画面不可用或已切换。';
	}
	if (!extension?.authorizeDevice) return;
	// DSH guards are synchronous. Never treat a promise or a non-boolean as a grant.
	try {
		const allowed = enabled && extension.authorizeDevice({ name, channel, arguments: args });
		if (allowed === true) return;
		if (allowed?.then) Promise.resolve(allowed).catch(() => {});
	} catch { /* A device may have just disconnected. */ }
	return '本轮没有获得该设备操作的授权。';
}

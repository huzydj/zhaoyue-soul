export const DEFAULT_ONEBOT_URL = 'ws://127.0.0.1:3001';

// Read old instance files with an inline OneBot token, but never put that
// token into the panel's URL field or reuse it for another destination.
export function oneBotEndpoint(raw = DEFAULT_ONEBOT_URL) {
	const address = String(raw).trim();
	if (!/^wss?:\/\//i.test(address) || !URL.canParse(address)) return null;
	const url = new URL(address);
	if (url.username || url.password || url.hash) return null;
	const inline = url.searchParams.get('access_token');
	if (inline !== null) url.searchParams.delete('access_token');
	const local = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
	return { url, local, inline, address: inline === null ? address : url.href };
}

export function oneBotChanges(current, input) {
	const before = oneBotEndpoint(current.wsUrl);
	const after = input.wsUrl === undefined ? before : oneBotEndpoint(input.wsUrl);
	if (!after) throw new Error('请填写有效的 ws:// 或 wss:// 地址，不要附带用户名、密码或片段');
	if (input.wsUrl !== undefined && after.inline !== null) throw new Error('请将 access_token 单独填到访问令牌中');
	const changed = before?.url.href !== after.url.href;
	const token = typeof input.accessToken === 'string' ? input.accessToken.trim() : '';
	if (token && input.expectedWsUrl !== undefined && oneBotEndpoint(input.expectedWsUrl)?.url.href !== after.url.href) {
		throw new Error('地址已改动，请核对当前地址后重填令牌');
	}
	if (!changed && !token && input.clearToken !== true) return {};
	// The panel overrides instance.json across restarts. Keep both fields
	// together so a later change of defaults cannot send a token elsewhere.
	return { wsUrl: after.address, accessToken: input.clearToken === true ? '' : token };
}

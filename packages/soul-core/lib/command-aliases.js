// QQ 管理命令。只在未配置时沿用旧别名，空数组和无效配置都不启用命令。
export const DEFAULT_COMMAND_ALIASES = Object.freeze(['soul', '鱼']);

export function commandAliasError(raw) {
	if (raw === undefined || (Array.isArray(raw) && raw.every(name =>
		typeof name === 'string' && /^[\p{L}\p{N}_-]+$/u.test(name)))) return '';
	return 'core.commandAliases 应为数组，别名只填字母、汉字、数字、下划线或短横线，不加斜杠。填 [] 可停用。';
}

export function commandAliases(raw) {
	if (raw === undefined) return DEFAULT_COMMAND_ALIASES;
	return commandAliasError(raw) ? [] : raw;
}

const ACTION = /^\s*(暂停|安静|闭嘴|继续|恢复|说话|同意|通过|允许|拒绝|不准)(?:\s*(\d{1,4})(?:\s*(分钟|分|小时|h|m))?)?\s*$/i;

export function parseCommand(text, raw) {
	const input = String(text ?? '').trimStart();
	if (!/^[/／]/.test(input)) return null;
	// 别名按字面量匹配。其后紧接动作或留空格均可，整段必须是单条命令。
	for (const alias of commandAliases(raw)) {
		const start = 1 + alias.length;
		if (input.slice(1, start).toLowerCase() !== alias.toLowerCase()) continue;
		const match = ACTION.exec(input.slice(start));
		if (match) return { alias, verb: match[1], duration: match[2], hours: /小时|h/i.test(match[3] ?? '') };
	}
	return null;
}

export function groupDecisionHint(raw) {
	const [name] = commandAliases(raw);
	return name ? '回「/' + name + ' 同意」或「/' + name + ' 拒绝」' : '管理命令已停用，请在 QQ 客户端处理申请';
}

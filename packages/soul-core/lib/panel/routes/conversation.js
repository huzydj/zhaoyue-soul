import { qqReminderAddress } from '../../reminder-targets.js';
import { compactionBudget, conversationDefaults, conversationPatch, readConversation } from '../../conversation-settings.js';

export async function handleConversationRoute({ method, path, send, post, body, guard, deps }) {
	const { getConfig, saveConfig, gateway } = deps;
	const conversationState = () => {
		const config = getConfig(), values = readConversation(config);
		return {
			ok: true, values, defaults: conversationDefaults,
			limits: values.contextLimit ? compactionBudget(values) : null,
			voiceWriteEnabled: config.routines?.allowVoiceScheduleWrite === true,
			qqReminderReady: !!qqReminderAddress(gateway, config)
		};
	};
	if (path === '/conversation/state' && method === 'GET') {
		send(200, conversationState());
		return true;
	}
	if (path === '/conversation/config' && post) {
		if (!guard()) return true;
		let patch;
		try {
			const b = await body();
			patch = conversationPatch(getConfig(), b?.changes, b?.expected);
		} catch (err) {
			send(200, { ok: false, error: err instanceof SyntaxError ? '设置格式无效' : err.message });
			return true;
		}
		saveConfig(patch);
		if (patch.conversation)
			gateway?.ctx?.emit?.('fish-soul/idle-delay-changed', { gateway });
		send(200, conversationState());
		return true;
	}
	return false;
}

import { qqReminderAddress } from '../../reminder-targets.js';
import { conversationDefaults, conversationPatch, readConversation } from '../../conversation-settings.js';

export async function handleConversationRoute({ method, path, send, post, body, guard, deps }) {
	const { getConfig, saveConfig, gateway } = deps;
	const conversationState = () => ({
		ok: true, values: readConversation(getConfig()), defaults: conversationDefaults,
		voiceWriteEnabled: getConfig().routines?.allowVoiceScheduleWrite === true,
		qqReminderReady: !!qqReminderAddress(gateway, getConfig())
	});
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
		send(200, conversationState());
		return true;
	}
	return false;
}

import { SnowLumaChannel } from './snowluma.js';
import { GroupAdmin } from '../qq-group-admin.js';

// The owner session and delivery ledger outlive an individual OneBot login.
// Allocate neither a socket client nor a group poller on a Web-only install.
export function createQqRuntime({ db, getConfig, log, onEvent, onConnected, notifyMaster, onChange }) {
	const config = () => getConfig().qq ?? {};
	let channel = null;
	let groupAdmin = null;
	let closed = false;

	function disconnect() {
		if (!channel) return;
		const previous = channel;
		channel = null;
		groupAdmin.stop();
		groupAdmin = null;
		onChange(null, null);
		previous.stop();
	}

	function sync({ reconnect = false } = {}) {
		if (closed) return;
		if (config().enabled !== true) return disconnect();
		if (reconnect) disconnect();
		if (channel) {
			if (groupAdmin.active()) groupAdmin.start();
			else groupAdmin.stop();
			return;
		}

		let account;
		const current = () => !closed && channel === client && config().enabled === true;
		const client = new SnowLumaChannel({
			getConfig: config, log,
			onEvent(event) {
				if (!current()) return;
				const group = event?.post_type === 'request';
				const job = group ? admin.handleRequestEvent(event) : onEvent(event);
				void job.catch(error => log('error', '[fish-soul] ' +
					(group ? '处理入群申请失败' : 'QQ 消息处理失败') + '：' + (error?.message ?? error)));
			},
			onConnected() {
				if (!current()) return;
				if (account && account !== client.selfId) onChange(client, admin);
				account = client.selfId;
				return onConnected();
			}
		});
		const admin = new GroupAdmin({
			db, log, getConfig: () => config().groupAdmin ?? {},
			getCommandAliases: () => getConfig().commandAliases,
			call: (action, params) => client.call(action, params),
			notifyMaster: (text, eventId) => current() && notifyMaster('group.request', text, { eventId })
		});
		channel = client;
		groupAdmin = admin;
		onChange(client, admin);
		try {
			if (admin.active()) admin.start();
			client.start();
		} catch (error) {
			disconnect();
			throw error;
		}
	}

	return {
		get channel() { return channel; },
		sync,
		stop() { closed = true; disconnect(); }
	};
}

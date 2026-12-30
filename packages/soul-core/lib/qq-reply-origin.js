import { channelAccount, sourceRevision } from './chat-route.js';

// Only a local job and its reply reservation carry this proof. The model
// and DSH history never supply a sender. A disconnected client clears selfId,
// so prefer the original admitted chat when starting a long-running job.
export function qqReplyOrigin(gateway, source, chat) {
	if (!source?.startsWith('private:')) return;
	const admitted = chat?.kind === 'chat-reply' && chat.source === source;
	const account = (admitted && chat.account) || channelAccount(gateway, source);
	if (!account) return;
	const epoch = admitted ? chat.epoch ?? 0 : sourceRevision(gateway, source);
	return Object.freeze({ source, account, epoch });
}

export function sameQqReplyOrigin(gateway, channelId, origin) {
	if (origin === undefined) return true; // Legacy jobs still require an active DSH binding and owner.
	if (!origin?.account || origin.source !== channelId || origin.epoch !== sourceRevision(gateway, channelId)) return false;
	// A disconnected transport can only queue. Recheck before every actual send.
	return !gateway.channel || gateway.channel.connected === false || channelAccount(gateway, channelId) === origin.account;
}

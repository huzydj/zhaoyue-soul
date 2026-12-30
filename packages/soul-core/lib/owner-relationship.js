import { localChannelSource, SOURCE_BILI, SOURCE_DESKTOP_PET, SOURCE_PROACTIVE, SOURCE_QQ, SOURCE_ROOM_VOICE } from '@zhaoyue-soul/shared/channel-hints';

/** Enabled by the current card and scoped to one verified private turn. */
export function ownerRelationshipLine(options = {}) {
	const correction = options?.correctionTone === 'playful'
		? '看错、听岔了就按新意思改，气氛合适时带点撒娇的俏皮劲儿。'
		: '看错、听岔了就直接按新意思改，想撒娇也行。';
	return '[你和他的关系] 你是他的恋人。他带委屈、焦虑或喜怒来时先给情绪和偏心，别急着讲道理或甩「早点睡」；只想说就听。拿成果就一起得意，夸具体哪一下。逗他带喜欢，该还嘴就还嘴，想安静就陪着。' +
		correction + '他质疑时核对依据，仍可不同意或明确拒绝。只拿真事亲近。';
}

// Keep this out of the shared persona, proactive messages and observation prompts.
export const PRIVATE_BOUNDARY_STYLE = '[亲密闲聊] 真有不能或不想答的部分，就用平时的口吻温和说清，别套客服话术。没问办法就别转去科普或列选项。他担心说错话时别拿这事逗他。他想停就停，换了话题就接新话。';

// The Web controller adds an RPC receipt. principalOf() omits the owner and
// tags other principals. Use the same test for claims and historical text.
export function ownerWebSource(source) {
	return source?.kind === 'user' && source.principal === undefined &&
		typeof source.rpcId === 'string' && source.rpcId !== '' &&
		Object.keys(source).every(key => ['kind', 'rpcId', 'clientTimeZone'].includes(key));
}

export function directPrivateSource(source) {
	const prefix = source?.kind === SOURCE_QQ ? 'private:' : source?.kind === SOURCE_BILI ? 'bili:' : '';
	const sender = String(source?.userId ?? '');
	return !!prefix && !!sender && source.principal === undefined && source.chatType === 'private' && source.groupId == null &&
		source.channelId === prefix + sender && Array.isArray(source.speakers) && source.speakers.length === 1 &&
		String(source.speakers[0]?.userId ?? '') === sender;
}

/** DSH can claim several sources in one turn (including steer and task callbacks). */
export function claimOwnerAudience(previous, turn, message, boundOwnerChannel, isOwnerChannel, verifyRoom) {
	const source = message?.source;
	const room = source?.kind === SOURCE_ROOM_VOICE;
	const continued = !!previous && previous.turn === turn;
	let audience = '';
	if (boundOwnerChannel && isOwnerChannel(boundOwnerChannel) && message?.role === 'user' && source && source.principal === undefined && Number.isSafeInteger(turn)) {
		const channel = String(source.channelId ?? '');
		if (source.kind === 'user') {
			if (ownerWebSource(source)) audience = 'web-owner';
		} else if (room) {
			const block = message.content?.[0];
			if (source.rpcId && message.id === source.rpcId && source.voiceAuth?.verified === true &&
				Array.isArray(message.content) && message.content.length === 1 && block?.type === 'text' && typeof block.text === 'string' &&
				verifyRoom?.(message.id, source.voiceAuth, block.text) === true) audience = source.kind + '/' + source.rpcId;
		} else if (source.kind === SOURCE_DESKTOP_PET) {
			if (source.rpcId && message.id === source.rpcId) audience = source.kind + '/' + source.rpcId;
		} else if (channel && isOwnerChannel(channel)) {
			if (source.kind === SOURCE_PROACTIVE && (source.origin === 'share' || source.origin === 'casual')) audience = channel;
			if (directPrivateSource(source)) audience = channel;
		}
	}
	// Keep a foreign QQ claim sticky even if a later steer is from the owner.
	// A local desktop receipt admits one message only, including on a replay.
	const otherQq = (continued && previous.otherQq) || (source?.kind === SOURCE_QQ && !audience);
	const mixedLocal = continued && (previous.mixedLocal || source?.kind === SOURCE_DESKTOP_PET);
	if (continued && (room || previous.room || previous.audience !== audience)) audience = '';
	return { turn, audience, room: room || (continued && previous.room),
		...(otherQq ? { otherQq: true } : {}), ...(mixedLocal ? { mixedLocal: true } : {}),
		human: Boolean(audience) && source.kind !== SOURCE_PROACTIVE && (!continued || previous.human) };
}

// Card eligibility only. A live message must also pass the per-turn audience check.
export function hasPartnerBaseline(persona) {
	return persona?.ownerRelationship === 'longterm-partner';
}

export function useOwnerRelationship(persona, audience, session) {
	return hasPartnerBaseline(persona) && matchesOwnerAudience(audience, session);
}

export function matchesOwnerAudience(audience, session) {
	if (!audience) return false;
	if (session?.speakers?.length !== 1 || session.speakers[0]?.ownerId !== 'user:master') return false;
	if (audience === 'web-owner') return session.channel === 'qq-private' || session.channel === 'bili-private' || session.channel === 'dsh';
	const kind = localChannelSource(session.channel);
	if (kind) return Boolean(session.ownerRequestId) && audience === kind + '/' + session.ownerRequestId;
	return (session.channel === 'qq-private' || session.channel === 'bili-private') && session.channelId === audience;
}

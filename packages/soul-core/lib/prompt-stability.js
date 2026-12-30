// A new claim object is published on every inbox claim, including a steer
// inside the same DSH turn. Never retain the rendered context or recall rows.
const machineQuestion = /服务器|机器感官|风扇|机箱|主机|显卡|处理器|磁盘|内存|主板|硬盘|负载|转速|你(?:那边|这边|现在)?的?(?:温度|占用|热不热|忙不忙)|cpu|gpu|nvme/i;
const followUp = /^(?:那|再看看|再看下)?(?:现在|这会儿|刚刚|多少度|多少转|温度|还有呢|好点了)(?:呢|怎么样|多少|了|吗|啊|呀)*[？?！!。…]*$/u;

export function createTurnChoices() {
	const choices = new WeakMap();
	const topics = new WeakMap();
	return function forClaim(arg, claim, session) {
		const { agent, signal } = arg ?? {};
		if (!agent || !signal || signal.aborted || !claim?.human || !claim.audience || !session || session.proactive) return;
		const previous = choices.get(claim);
		if (previous?.session === session && previous.signal === signal && previous.agent === agent) return previous;

		const text = session.speakers[0]?.query?.trim() ?? '';
		const channel = session.channelId;
		const last = topics.get(agent);
		const now = Date.now();
		const direct = machineQuestion.test(text);
		const continued = last && last.channel === channel && last.turn + 1 === claim.turn &&
			now >= last.at && now - last.at < 120000 && followUp.test(text);
		if (direct) topics.set(agent, { channel, turn: claim.turn, at: now });
		else if (!continued) topics.delete(agent);

		const draws = new WeakMap();
		const choice = {
			agent, signal, session,
			detail: direct || Boolean(continued),
			// Recheck enabled entries, keywords, probability and budget each time.
			// Only the random draw is fixed for the lifetime of a claimed input.
			draw(entry) {
				if (!draws.has(entry)) draws.set(entry, Math.random());
				return draws.get(entry);
			},
		};
		choices.set(claim, choice);
		return choice;
	};
}

// Keep spontaneous replies by feeling. Only spell out a long list of exact
// sticker paths when the current input calls for pictures or specific names.
export function stickerCatalog({ entries, extraImages, where, stickerIn, text = '', ownerQq = false }) {
	const lines = [];
	if (entries.length) {
		const userText = String(text ?? '').replace(/【图片】(?:（第\d+张）)?/gu, '');
		const explicit = !ownerQq || stickerIn || /表情|斗图|贴[图纸]|梗图|动图|图库|图片|文件名|[发回来给挑选换].{0,6}[图张]|_stickers|\.(gif|png|jpe?g|webp)/iu.test(userText);
		lines.push(explicit
			? '[本轮可用表情包] ' + entries.map(({ file, tags }) =>
				(where === 'qq' ? '_stickers/' : '') + file + (tags.length ? '（' + tags.join('、') + '）' : '')).join('、')
			: '[本轮可用表情包] 按感觉选图，用 _stickers/@感觉。');
	}
	if (extraImages?.length) lines.push('[本轮可用工作区图片] ' + extraImages.join('、'));
	return lines;
}

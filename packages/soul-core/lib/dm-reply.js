import { capParagraphs } from './behavior.js';
import { MAX_PARAGRAPHS } from './gateway-constants.js';

export async function sendDmReply(gateway, { st, row, signal, canSend, current }, reply, platform) {
	const { refs, attachments, items, memories, recallNote } = reply;
	// DM 先以单换行 joiner 封顶至 5 段再转达语音，确保后续按 \n\n 拆条不会把已合并段落重新撑破 5 条上限
	const cappedDm = capParagraphs(items, MAX_PARAGRAPHS, {
		degradeVoice: (item) => item.text,
		joiner: '\n'
	});
	const progress = st.biliDelivery;
	// A follow-up can arrive before the actual transport parts are built.
	// Voice may already be on its way to QQ. Only retain ordinary prose.
	if (progress) progress.texts = cappedDm.filter(item => item.kind === 'text').map(item => item.text);
	const images = await gateway.dmImages(row, refs, { images: attachments });
	if (!canSend()) return false;
	let voiceConfirmed = true;
	const relayed = await gateway.relayDmVoice(row, cappedDm, {
		voiceIn: st.voiceIn === true,
		askedVoice: st.askedVoice === true, signal, canSend,
		origin: st, onVoiceSent: said => progress?.delivered?.push(said),
		onUnconfirmed: () => { voiceConfirmed = false; }
	});
	if (!canSend()) return false;
	const dmParas = gateway.history.dropRepeats(
		row,
		relayed.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
	);
	const dmText = dmParas.join('\n\n');
	if (dmText === '' && images.length === 0) return voiceConfirmed;
	let ok;
	let delivered;
	let confirmedParas = [];
	if (platform === 'bili') {
		ok = await gateway.sendBili(row, dmText, images, {
			signal,
			canSend,
			progress,
			// 每段一发成功立即写入复读历史，防止并发/重叠回复在后续段尚未结束前重复发第一段
			onParagraphSent: (p) => { progress?.delivered?.push(p); confirmedParas.push(p); gateway.history.noteSent(row, [p]); }
		});
		delivered = ok || confirmedParas.length > 0;
	} else {
		// convId 是目标会话 ID：sendDouyin 拿它确认收件人，peerName 用来在界面打开会话。
		const r = await gateway.sendDouyin(row, dmText, images, st.convId ?? '', st.peerName ?? '', signal, canSend);
		ok = r.ok === true;
		delivered = r.delivered === true;
		// 抖音逐段确认回执在 r.parts：只把真正确认送达的非图片段落记入复读历史
		if (Array.isArray(r.parts) && r.parts.length > 0) {
			confirmedParas = r.parts
				.map((part, idx) => (part?.delivered === true && part?.type !== 'image' ? String(part.text ?? dmParas[idx] ?? '').trim() : ''))
				.filter(Boolean);
		} else if (delivered) {
			confirmedParas = dmParas;
		}
	}
	// 🔴 「动作做了」和「对方真能看见」分开记：
	//    抖音风控会静默吞消息（Enter 按了、UI 没报错、消息没进会话）。
	//    只记 sent 会让动态页/日记看起来一切正常，实际上对方什么都没收到。
	const interrupted = !ok && progress?.interrupted;
	const kind = interrupted ? 'interrupted' : !ok ? 'failed' : (delivered ? 'sent' : 'unconfirmed');
	const reason = interrupted ? '对方补话，停止发送剩余内容，已确认 ' + confirmedParas.length + ' 段'
		: !ok ? '发送失败' : (delivered ? '' : '发出去了但回读没看到，可能被风控吞了');
	const text = interrupted ? confirmedParas.join('\n\n') : dmText || '[图片]';
	gateway.note(kind, { channelId: row.channel_id, title: row.title, text, reason, memories, ...recallNote });
	if (st.lifePendingId) st.lifeReceipt = delivered ? 'sent' : 'unknown';
	if (confirmedParas.length && (platform !== 'bili' || current?.() !== false)) {
		gateway.quirks?.delivered?.(row.session_id, confirmedParas.join('\n'), st);
		gateway.soul.journalOut?.(row.channel_id, confirmedParas.join('\n\n'), { proactive: st.proactive === true });
	}
	if (platform !== 'bili' && confirmedParas.length > 0) gateway.history.noteSent(row, confirmedParas);
	return ok && voiceConfirmed;
}

// Only the gateway's reply-only QQ turn is eligible. Timestamps, filenames
// and caption text are never proof of ownership of a DSH message.
import { createHash } from 'node:crypto';
import { SOURCE_PROACTIVE } from './gateway-constants.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const imageId = part => part.type === 'image' && /^sha256:[0-9a-f]{64}$/.test(part.attachment?.attachmentId)
	? part.attachment.attachmentId : null;

function drawInput(message) {
	const source = message?.source;
	return message?.role === 'user' && source?.kind === SOURCE_PROACTIVE &&
		source.origin === 'character-draw' && source.drawRequestId === message.id &&
		/^draw-[0-9a-f]{12}(?:-retry)?$/.test(message.id) && /^private:\d+$/.test(source.channelId);
}

// The input event itself has no turn number. Use the enclosing turn/start
// and turn/end. Never erase a mixed turn, an inherited event, or tool work.
export function drawReturns(sessionId, events, inherited = 0) {
	const rows = [];
	let turn;
	for (const event of events) {
		const { type, seq, data } = event;
		if (seq < inherited) continue;
		if (type === 'turn/start') {
			turn = { number: data.turn, inputs: [], outputs: [] };
			continue;
		}
		if (!turn) continue;
		if (type === 'user/message' && !['runtime-context', 'model-selection'].includes(data.source?.kind)) turn.inputs.push(event);
		if (type === 'tool/result') turn.mixed = true;
		if (type === 'assistant/message' || type === 'assistant/attempt') {
			if (data.turn !== turn.number || data.message?.content.some(b => b.type === 'tool-call')) turn.mixed = true;
			turn.outputs.push(event);
		}
		if (type !== 'turn/end') continue;
		const { inputs, outputs, number, mixed } = turn;
		turn = undefined;
		if (mixed || data.turn !== number || inputs.length !== 1 || !drawInput(inputs[0].data)) continue;
		const input = inputs[0];
		const ref = input.data;
		const previewIds = ref.content.map(imageId).filter(Boolean);
		const caption = outputs.flatMap(e => e.data.message?.content ?? [])
			.filter(part => part.type === 'text').map(part => part.text).join('\n').trim();
		const id = digest(JSON.stringify([sessionId, input.seq, ref.id, input.time, previewIds, caption]));
		rows.push({ id, input, outputs, at: input.time, caption, previewIds, channel: ref.source.channelId, request: ref.id });
	}
	return rows;
}

export function returnEdits(events, row) {
	// Preserve the inbox claim id, seq positions, model identifiers and usage.
	// The old reply stream also contains the full caption and reasoning.
	const empty = { id: row.request, role: 'user', content: [], source: { kind: 'draw-erased' } };
	const changes = new Map([[row.input.seq, { ...row.input, data: empty }]]);
	for (const event of events) {
		if (event.type !== 'agent/inbox/spliced' || event.seq >= row.input.seq) continue;
		const { inserted } = event.data;
		const match = msg => msg.id === row.request && drawInput(msg);
		if (inserted.some(match)) changes.set(event.seq, { ...event, data: {
			...event.data, inserted: inserted.map(m => match(m) ? empty : m)
		} });
	}
	for (const event of row.outputs) {
		const data = { ...event.data, stream: [] };
		if (data.message) {
			const { provider, model, kind } = data.message.source;
			data.message = { role: 'assistant', id: data.message.id, source: { provider, model, kind }, content: [] };
		}
		changes.set(event.seq, { ...event, data });
	}
	return changes;
}

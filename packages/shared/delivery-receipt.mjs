// The host accepts an ordinary surface replacement after turn/end. Keep it
// meaningful even if this instance is reopened without the owner plugin.
export const QQ_RECEIPT = 'qq-delivery-receipt';
export const BILI_RECEIPT = 'bili-delivery-receipt';
export const receiptKind = kind => kind === QQ_RECEIPT || kind === BILI_RECEIPT;
const prefixFor = kind => '[' + (kind === BILI_RECEIPT ? 'B 站' : 'QQ') + ' 投递记录，仅作对话背景] 已确认送达的文字如下。其余内容不能视为对方已看到。\n';

export function deliveryReceiptMessage(text, kind = QQ_RECEIPT) {
  return {
    source: { kind, form: 'notice' },
    content: [{ type: 'text', text: prefixFor(kind) + text }],
  };
}

export function assistantProse(event) {
  const data = event?.data;
  const message = data?.message;
  return event?.type === 'assistant/message' && event.surfaceOp === 'append' &&
    !data.interrupted && message?.role === 'assistant' && message.id &&
    message.source?.kind === 'model' && Array.isArray(message.content) &&
    !message.content.some(block => block.type === 'tool-call');
}

// The kind or the text alone never authorizes ignoring an incoming user.
// One in-flight send can confirm late, replacing the first receipt once.
export function deliveryReceipt(session, event) {
  const current = event;
  const kind = event?.data?.source?.kind;
  if (!receiptKind(kind)) return;
  const prefix = prefixFor(kind);
  for (let depth = 0; depth < 2; depth++) {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== kind) return;
    const { data, surfaceOp: op, sourceEventSeqs: sources, seq } = event;
    const block = data.content?.[0];
    if (op?.op !== 'replace' || op.startSeq !== op.endSeq || !Number.isSafeInteger(op.startSeq) ||
        op.startSeq < 0 || op.startSeq >= seq || sources?.length !== 1 || sources[0] !== op.startSeq ||
        data.role !== 'user' || !data.id || data.source.form !== 'notice' || Object.keys(data.source).length !== 2 ||
        data.content?.length !== 1 || block?.type !== 'text' || typeof block.text !== 'string' ||
        !block.text.startsWith(prefix) || session.eventAt?.(seq) !== event) return;
    event = session.eventAt(op.startSeq);
    if (assistantProse(event)) return { original: event, text: current.data.content[0].text.slice(prefix.length) };
  }
}

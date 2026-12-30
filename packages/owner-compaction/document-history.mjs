import { isHistoryMetadata } from '@zhaoyue-soul/shared/channel-hints';
import { INBOX_DOC_TOOL, INBOX_PAGE_PREFIX, qqDocument, sameOwnerQq } from '@zhaoyue-soul/shared/qq-document';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';

const { freezeMessage } = await importDshPackage('dsh-llm');

// Keep a QQ document inline during the uninterrupted owner QQ exchange.
// Derive the boundary from real inputs, including after a cold resume. A
// later QQ request may read a folded item, never unfold it in its old slot.
function activeRun(messages, scope) {
  if (!scope) return messages.length;
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user' || isHistoryMetadata(m.source)) continue;
    if (!sameOwnerQq(m.source, scope)) break;
    start = i;
  }
  return start;
}

function visibleDocuments(session) {
  const positions = new Map();
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq);
    if (event?.type !== 'user/message' || !event.data.id || !qqDocument(event.data.source)) continue;
    const id = event.data.id;
    positions.set(id, positions.has(id) ? undefined : seq);
  }
  return positions;
}

// A summary request has no live scope or history addresses. Only a paired
// tool result is a document, even when the provider reuses a call ID.
export function documentHistory(messages, session, scope) {
  const reads = new Map();
  let run, positions, result, documents;
  for (const [i, m] of messages.entries()) {
    if (m.role === 'assistant') {
      for (const block of m.content) {
        if (block.type !== 'tool-call' || !block.id) continue;
        if (block.name === INBOX_DOC_TOOL) reads.set(block.id, i);
        else reads.delete(block.id);
      }
      continue;
    }
    const doc = m.role === 'user' && qqDocument(m.source);
    const call = m.role === 'tool' && m.source?.kind === 'tool' && m.source.callId === m.toolCallId
      ? reads.get(m.toolCallId) : undefined;
    if (call !== undefined) reads.delete(m.toolCallId);
    if (!doc && call === undefined) continue;
    run ??= activeRun(messages, scope);
    const inline = (call ?? i) >= run;
    if (session) {
      documents ??= { inline: new Set(), folded: new Set(), reads: new Set() };
      (inline ? documents.inline : documents.folded).add(m.id);
      if (inline && !doc && !m.isError && m.content[0]?.text?.startsWith(INBOX_PAGE_PREFIX)) documents.reads.add(m.id);
    }
    if (inline) continue;
    let text = doc ? doc.summary : '【QQ 文档读取结果已省略】';
    if (doc && session) {
      positions ??= visibleDocuments(session);
      const seq = positions.get(m.id);
      if (seq !== undefined) text += '【QQ 资料 history:' + seq + '】';
    }
    result ??= messages.slice();
    result[i] = freezeMessage({ ...m, content: [{ type:'text', text }] });
  }
  return { messages: result ? Object.freeze(result) : messages, documents };
}

// Handoff snapshots hold unattempted prose for one turn, including any
// tool continuations. They are not source material for a lasting summary.
export function handoffSnapshot(message) {
  const source = message.source;
  return message.role === 'user' && source?.kind === 'runtime-context' &&
    (source.form === undefined || source.form === 'snapshot') &&
    Array.isArray(source.sections) && source.sections.some(part => part.name === 'fish-soul' &&
      /(?:^|\n)\[上次被打断的回复\] (?:对方补话时 (?:QQ|B 站) 停止发送|前面的部分已发出)/u.test(part.text));
}

export function summaryMessages(messages) {
  if (messages.some(handoffSnapshot)) messages = messages.filter(m => !handoffSnapshot(m));
  return documentHistory(messages).messages;
}

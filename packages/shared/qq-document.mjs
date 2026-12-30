export const INBOX_DOC_TOOL = 'read_inbox_doc';
// Presentation only. A paired call can also return a plain denial or an expired ID.
export const INBOX_PAGE_PREFIX = '【文档 ';

// Only QQ ingress labels a document. Never infer the boundary from its body.
// An empty directText is meaningful when the sender only shared a document.
export function qqDocument(source) {
  if (source?.kind !== 'fish-soul/qq' || typeof source.qqDocumentSummary !== 'string') return;
  return {
    directText: typeof source.qqDirectText === 'string' ? source.qqDirectText : '',
    summary: source.qqDocumentSummary || '【QQ 分享资料】',
  };
}

// A history reference is an address on this active DSH surface, never an
// authorization. Older QQ events predate chatBindingId and speakers.
export function sameOwnerQq(source, { channelId, bindingId }) {
  return source?.kind === 'fish-soul/qq' && source.chatType === 'private' &&
    !!source.userId && channelId === 'private:' + source.userId && source.channelId === channelId &&
    (source.chatBindingId === undefined || source.chatBindingId === bindingId) &&
    (source.speakers === undefined || (Array.isArray(source.speakers) && source.speakers.length > 0 &&
      source.speakers.every(s => String(s?.userId) === String(source.userId))));
}

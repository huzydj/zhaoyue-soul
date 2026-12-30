// DSH JSONL storage encodes each UTF-16 code unit into one path segment.
const segment = value => value.replace(/[^a-zA-Z0-9._-]/g, ch => '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
export const sessionKey = id => id === '.' || id === '..' ? '~002E'.repeat(id.length) : segment(id);
export const projectKey = cwd => cwd === undefined ? '_no-cwd' : '--' + (segment(cwd.replace(/[\\/:]+/g, '-')).replace(/^-+/, '') || 'root').slice(0, 251) + '--';

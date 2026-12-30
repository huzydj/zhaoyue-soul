// Shared HTTP helpers. Caller authentication is enforced by mountApiGate.
export function readBody(req) {
	return new Promise((resolveBody, reject) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

export function sameOrigin(req) {
	const headers = req.headers ?? {};
	const hasFetchSite = headers['sec-fetch-site'] !== undefined;
	if (!hasFetchSite) return true; // 非浏览器客户端（curl 等）不校验
	return headers['sec-fetch-site'] === 'same-origin' || headers['sec-fetch-site'] === 'none';
}

// saveConfig deep-merges with the file on disk. Keep unedited fields (including implicit
// defaults and changes made from another surface) out of the patch.
export function submittedFields(input, normalized) {
	return Object.fromEntries(Object.entries(normalized).filter(([key]) => input && Object.hasOwn(input, key)));
}

// Nested channel and behavior forms may submit just one switch. Leave
// inherited defaults and private file values under their original owner.
export function submittedSettings(input, normalized) {
	const patch = submittedFields(input, normalized);
	for (const [key, value] of Object.entries(patch)) {
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			patch[key] = submittedSettings(input[key], value);
		}
	}
	return patch;
}

/** API key 打码。 */
export function maskKey(key) {
	if (!key) return '';
	return key.length <= 4 ? '••••' : `sk-••••••••••••••••${key.slice(-4)}`;
}

export const isMasked = (s) => typeof s === 'string' && s.includes('••');
export const str = (x, max = 200) => (typeof x === 'string' ? x.trim().slice(0, max) : '');

// A private account is a credential for its current role. The person table
// stores history and last use, never an instruction to share a conversation.
export function biliIdentity(uid, { masterUid, masterQqUin, linkedQq }) {
	const owner = !!uid && String(uid) === String(masterUid ?? '').trim();
	const master = String(masterQqUin ?? '').trim();
	const explicit = linkedQq == null ? '' : String(linkedQq).trim();
	const conflict = linkedQq === null || !!explicit && (owner ? explicit !== master : explicit === master);
	const qq = owner ? master : explicit;
	return {
		owner, conflict,
		qq: !conflict && /^\d{5,12}$/.test(qq) ? qq : ''
	};
}

export function currentBiliIdentity(gateway, uid) {
	return biliIdentity(uid, {
		masterUid: gateway.biliConfig().masterUid, masterQqUin: gateway.masterQq?.(),
		linkedQq: gateway.biliLinks().get(uid)
	});
}

export function parseBiliLinks(links) {
	const out = new Map();
	for (const line of Array.isArray(links) ? links : []) {
		const m = String(line).match(/^\s*(\d{1,20})\s*[=:：]\s*(\d{5,12})\s*$/);
		if (m) out.set(m[1], out.has(m[1]) && out.get(m[1]) !== m[2] ? null : m[2]);
	}
	return out;
}

export function biliLinkError({ masterUid, links } = {}, masterQqUin) {
	for (const [uid, linkedQq] of parseBiliLinks(links)) {
		if (linkedQq === null) return '同一个 B站 UID 不能对应多个 QQ 号';
		if (biliIdentity(uid, { masterUid, masterQqUin, linkedQq }).conflict)
			return '主人 B站 UID 只能对应主人 QQ，其他 UID 不能对应主人 QQ。请先清除冲突的对应关系';
	}
	return '';
}

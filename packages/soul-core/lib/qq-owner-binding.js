import { matchesOwnerQq } from './session-binding.js';

// The anchor identifies the DSH session. Keep the caller's QQ channel for
// pause checks, cancellation and delivery, including on the legacy adapter.
export function ownerQqBinding(gateway, channelId) {
	const lookup = gateway.ownerAnchorSession ?? gateway.desktopPetBinding;
	const row = lookup?.call(gateway, { remember: false });
	if (row?.status === 'active' && row.session_id && matchesOwnerQq(row, channelId, gateway.masterQq())) return row;
}

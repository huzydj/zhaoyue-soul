// Stable entry for read-only observers in the same checkout or a sibling instance.
// These helpers identify archived messages. They do not grant live permissions.
export { readOwnerSession } from './owner-session.js';
export { biliIdentity, parseBiliLinks } from './account-identity.js';
export { validRoomMatch } from './room-voice-proof.js';

// Services shared with optional channel adapters. Importing them never starts a gateway.
export { sleepAbortable } from './time-util.js';
export { fishSoulDir } from './storage/instance.js';
export { getKv, setKv } from './storage/kv.js';
export { BROWSER_KINDS, detectBrowsers, pickBrowser } from './browsers.js';
export { civilDate, roleTimeZone } from './civil-time.js';
export { afterRound } from './browse.js';
export { upsertMediaWork, workEmbedText } from './media-memory.js';
export { SocialBase, socialCfg, cleanSocialText } from './social.js';
export { extractInlineImages } from './channels/vendor/qq-bridge.js';
export { grabMontage } from './video-frames.js';

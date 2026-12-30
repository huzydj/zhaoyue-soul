import { resolve } from 'node:path';

// Resolve path overrides before any media worker changes its working directory.
// A bare executable name should still be located via PATH by the caller.
export function configuredFfmpeg(env = process.env) {
	const bin = env.ZHAOYUE_FFMPEG_BIN?.trim() || env.FISH_SOUL_FFMPEG?.trim() || env.FFMPEG_PATH?.trim() || '';
	return bin.includes('/') || bin.includes('\\') ? resolve(bin) : bin;
}

export function resolveFfmpegBin(env) {
	return configuredFfmpeg(env) || 'ffmpeg';
}

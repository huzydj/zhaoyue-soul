#!/usr/bin/env node
/**
 * scripts/run-tests.mjs —— Unified offline regression test runner for zhaoyue-soul.
 *
 * Usage:
 *   node scripts/run-tests.mjs [--quick]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFfmpegBin } from '@zhaoyue-soul/shared/video';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const QUICK = process.argv.includes('--quick');
const NODE = process.execPath;

function detectPythonFor(imports) {
	const py = baseEnv.ZHAOYUE_PYTHON;
	try {
		execFileSync(py, ['-c', imports.map((m) => `import ${m}`).join('; ')], { env: baseEnv, stdio: 'ignore' });
		return py;
	} catch {
		return '';
	}
}

const ffmpeg = resolveFfmpegBin();
const ffmpegBin = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0 ? ffmpeg : '';
const python = process.env.ZHAOYUE_PYTHON?.trim() || 'python3';
const tempDshHome = mkdtempSync(join(tmpdir(), 'zhaoyue-soul-test-home-'));
const baseEnv = {
	// Keep private instance paths, service credentials and opt-in remote tests out of this run.
	...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		['PATH', 'TZ', 'LANG', 'LC_ALL', 'TMPDIR', 'LD_LIBRARY_PATH', 'SystemRoot', 'PATHEXT'].includes(key))),
	HOME: tempDshHome,
	DSH_HOME: tempDshHome,
	ZHAOYUE_WAKE_KEYWORDS: join(REPO_ROOT, 'modules/room-station/voice/keywords.example.txt'),
	PYTHONDONTWRITEBYTECODE: '1',
	ZHAOYUE_PYTHON: python.includes('/') || python.includes('\\') ? resolve(python) : python,
	...(ffmpegBin ? { ZHAOYUE_FFMPEG_BIN: ffmpegBin, FISH_SOUL_FFMPEG: ffmpegBin } : {}),
};

const results = [];

function runStep(label, cmd, args, { cwd = REPO_ROOT, skipReason = '' } = {}) {
	if (skipReason) {
		console.log(`  [SKIP] ${label} (${skipReason})`);
		results.push({ label, status: 'skip', detail: skipReason });
		return;
	}
	const started = Date.now();
	const res = spawnSync(cmd, args, { cwd, env: baseEnv, stdio: 'inherit' });
	const ms = Date.now() - started;
	if (res.status === 0) {
		console.log(`  [PASS] ${label} (${ms}ms)`);
		results.push({ label, status: 'pass', ms });
	} else {
		console.error(`  [FAIL] ${label} (exit ${res.status ?? res.signal})`);
		results.push({ label, status: 'fail', ms });
	}
}

try {
	console.log(`\n=== zhaoyue-soul test suite (${QUICK ? 'quick' : 'full'}) ===\n`);

	runStep('core module boundaries', NODE, ['--experimental-vm-modules', join(SCRIPT_DIR, 'check-core-modules.mjs')]);
	const scriptTests = readdirSync(SCRIPT_DIR).filter(name => /^test-.*\.mjs$/.test(name)).sort();
	if (scriptTests.length) runStep('scripts', NODE, ['--test', ...scriptTests.map(name => join(SCRIPT_DIR, name))]);
	if (!QUICK && process.platform === 'linux') runStep('offline recovery', python, ['-B', join(SCRIPT_DIR, 'test_recovery.py')]);

	// 1. Core soul-core suites
	const soulCoreQuick = [
		'packages/soul-core/test/loop-request.mjs',
		'packages/soul-core/test/draw-cleanup.mjs',
		'packages/soul-core/test/background-browse.mjs',
		'packages/soul-core/test/background-ownership.mjs',
		'packages/soul-core/test/siwc-background.mjs',
		'packages/soul-core/test/background-models.mjs',
		'packages/soul-core/test/background-settings.mjs',
		'packages/soul-core/test/extensions.mjs',
		'packages/soul-core/test/desktop-share.mjs',
		'packages/soul-core/test/companion-summaries.mjs',
		'packages/soul-core/test/gateway-delivery.mjs',
		'packages/soul-core/test/scheduled-delivery.mjs',
		'packages/soul-core/test/gateway-lifecycle.mjs',
		'packages/soul-core/test/douyin-runtime.mjs',
		'packages/soul-core/test/gateway-panel.mjs',
		'packages/soul-core/test/gateway-sessions.mjs',
		'packages/soul-core/test/gateway-inbound.mjs',
		'packages/soul-core/test/gateway-media.mjs',
		'packages/soul-core/test/gateway-outbound.mjs',
		'packages/soul-core/test/owner-anchor-web.mjs',
		'packages/soul-core/test/owner-notices.mjs',
		'packages/soul-core/test/channel-tools.mjs',
		'packages/soul-core/test/owner-tools.mjs',
		'packages/soul-core/test/channel-identity.mjs',
		'packages/soul-core/test/channel-commands.mjs',
		'packages/soul-core/test/civil-time.mjs',
		'packages/soul-core/test/memory-queue.mjs',
		'packages/soul-core/test/persona.mjs',
		'packages/soul-core/test/prompt-stability.mjs',
		'packages/soul-core/test/media-memory.mjs',
		'packages/soul-core/test/quirk-pack.mjs',
		'packages/soul-core/test/retrieval-index.mjs',
		'packages/soul-core/test/casual-proactive.mjs',
		'packages/soul-core/test/gpu-bge.mjs',
		'packages/soul-core/test/tools-prompt.mjs',
	];
	const soulCoreExtra = [
		'packages/soul-core/test/panel-web.mjs',
		'packages/soul-core/test/agy-acp.mjs',
		'packages/soul-core/test/companion-search.mjs',
		'packages/soul-core/test/conversation-settings.mjs',
		'packages/soul-core/test/focused-history.mjs',
		'packages/soul-core/test/historical-recall.mjs',
		'packages/soul-core/test/media-ingest.mjs',
		'packages/soul-core/test/owner-acp-tools.mjs',
		'packages/soul-core/test/owner-brain-panel.mjs',
		'packages/soul-core/test/panel-memory.mjs',
		'packages/soul-core/test/panel-navigation.mjs',
		'packages/soul-core/test/panel-draw.mjs',
		'packages/soul-core/test/panel-album.mjs',
		'packages/soul-core/test/panel-overview.mjs',
		'packages/soul-core/test/panel-retrieval.mjs',
		'packages/soul-core/test/pending-shares.mjs',
		'packages/soul-core/test/prompt-correction.mjs',
		'packages/soul-core/test/qq-continuation.mjs',
		'packages/soul-core/test/qq-group-admin.mjs',
		'packages/soul-core/test/qq-inbound-media.mjs',
		'packages/soul-core/test/qq-forwards.mjs',
		'packages/soul-core/test/qq-documents.mjs',
		'packages/soul-core/test/inbox-documents.mjs',
		'packages/soul-core/test/qq-latency.mjs',
		'packages/soul-core/test/qq-query-embedding.mjs',
		'packages/soul-core/test/qq-receipt-view.mjs',
		'packages/soul-core/test/qq-shadow.mjs',
		'packages/soul-core/test/reply-phase.mjs',
		'packages/soul-core/test/routine-observation.mjs',
		'packages/soul-core/test/routine-observation-rules.mjs',
		'packages/soul-core/test/self-reflection.mjs',
		'packages/soul-core/test/model-history.mjs',
		'packages/soul-core/test/siwc-cache.mjs',
		'packages/soul-core/test/cache-prefix.mjs',
		'packages/soul-core/test/siwc-panel.mjs',
		'packages/soul-core/test/siwc-provider.mjs',
		'packages/soul-core/test/siwc-routing.mjs',
		'packages/soul-core/test/sol-cache.mjs',
		'packages/soul-core/test/update-check.mjs',
		'packages/soul-core/test/upstream-port-20261216.mjs',
		'packages/soul-core/test/video-reply.mjs',
	];

	for (const file of (QUICK ? soulCoreQuick : [...soulCoreQuick, ...soulCoreExtra])) {
		runStep(file, NODE, [file]);
	}
	if (!QUICK) {
		runStep('packages/soul-core/test/stepfun-expressive-voice.mjs', NODE, ['packages/soul-core/test/stepfun-expressive-voice.mjs'], {
			skipReason: ffmpegBin ? '' : 'ffmpeg not found (set ZHAOYUE_FFMPEG_BIN to run)',
		});
		const pyVoiceSimple = detectPythonFor(['requests']);
		runStep('packages/soul-core/test/voice-tag-leak.mjs', NODE, ['packages/soul-core/test/voice-tag-leak.mjs'], {
			skipReason: pyVoiceSimple ? '' : 'python3 with requests not found',
		});
	}

	// 2. Core companion packages
	runStep('packages/owner-compaction', NODE, ['--test', 'packages/owner-compaction/test-history.mjs', 'packages/owner-compaction/test-idle.mjs']);
	runStep('packages/web-search-routing', NODE, ['--test', 'packages/web-search-routing/test.mjs', 'packages/web-search-routing/test-fetch.mjs']);

	// 3. Desktop & Room HTTP/SSE Bridge
	const bridgeTests = [
		'modules/desktop-companion/test.mjs',
		'modules/desktop-companion/test-ptt.mjs',
		'modules/desktop-companion/test-reply-stream.mjs',
		'modules/desktop-companion/test-room-authority.mjs',
		'modules/desktop-companion/test-companion-voice.mjs',
		'modules/desktop-companion/test-owner-devices.mjs',
		'modules/desktop-companion/companion/test-service.mjs',
		'modules/desktop-companion/companion/test-delivery.mjs',
		'modules/desktop-companion/companion/test-events.mjs',
		'modules/desktop-companion/companion/test-local-share.mjs',
		'modules/desktop-companion/companion/test-main-chat.mjs',
		'modules/desktop-companion/companion/test-terminal.mjs',
		'modules/desktop-companion/companion/test-astra.mjs',
	];
	for (const file of (QUICK ? bridgeTests.slice(0, 6) : bridgeTests)) {
		runStep(file, NODE, [file]);
	}
	runStep('modules/desktop-companion/test-voice.mjs', NODE, ['modules/desktop-companion/test-voice.mjs'], {
		skipReason: ffmpegBin ? '' : 'ffmpeg not found (set ZHAOYUE_FFMPEG_BIN to run)',
	});

	// 4. Room Station (Display + Voice)
	runStep('modules/room-station/display/test_performance.mjs', NODE, ['modules/room-station/display/test_performance.mjs']);
	runStep('modules/room-station/display/test_sprite.mjs', NODE, ['modules/room-station/display/test_sprite.mjs']);
	const pyStd = detectPythonFor(['unittest']);
	runStep('modules/room-station/display (Python)', pyStd || 'python3', ['-m', 'unittest', 'test_presentation', 'test_sprite', 'test_album_frame'], {
		cwd: join(REPO_ROOT, 'modules/room-station/display'),
		skipReason: pyStd ? '' : 'python3 not found',
	});
	// Absence of a wake-word runtime should not hide config, timing, RPC or socket regressions.
	const voiceGroups = [
		[['unittest'], ['test_config', 'test_voice_timing', 'test_voice_isolation', 'test_audio_coordination', 'test_label_segments']],
		[['requests'], ['test_rpc_cancellation']],
		[['numpy'], ['test_sv_ipc.SVClientTest']],
		[['numpy', 'requests', 'sherpa_onnx'], [
			'test_brain2b', 'test_sv_ipc.EnrollmentSafetyTest', 'test_sv_ipc.BedroomPolicyTest',
			'test_session_audio', 'test_desktop_ptt', 'test_waiting',
		]],
	];
	for (const [imports, suites] of voiceGroups) {
		const py = detectPythonFor(imports);
		const requires = imports.join('+');
		runStep(`modules/room-station/voice (${requires})`, py || 'python3', ['-m', 'unittest', ...suites], {
			cwd: join(REPO_ROOT, 'modules/room-station/voice'),
			skipReason: py ? '' : `requires Python with ${requires} (set ZHAOYUE_PYTHON to run)`,
		});
	}

	// 5. Optional Addons
	const addonTests = [
		'addons/character-draw/test-character-draw.mjs',
		'addons/character-draw/test-draw-engine-concurrent.mjs',
		'addons/character-draw/test-draw-routing.mjs',
		'addons/character-draw/test-draw-jobs.mjs',
		'addons/character-draw/test-settings.mjs',
		'addons/character-draw/test-providers.mjs',
		'addons/character-draw/test-album.mjs',
		'addons/sensor-provider-example/test-sensor-provider.mjs',
		'addons/cli-bridge/test-cli-bridge.mjs',
		'addons/machine-senses/test/collector.test.js',
		'addons/machine-senses/test/host-probe.test.js',
		'addons/machine-senses/test/plugin.test.js',
		'addons/deep-video/test-audience.mjs',
		'addons/deep-video/test-digest.mjs',
		'addons/deep-video/test-preview.mjs',
		'addons/deep-video/test-watch.mjs',
		'addons/deep-video/test-video-bridge.mjs',
	];
	runStep('addons (offline Node suites)', NODE, ['--test', ...addonTests]);
	runStep('addons/deep-video (ffmpeg suites)', NODE, ['--test', 'addons/deep-video/test-local-video.mjs', 'addons/deep-video/test-qq-video.mjs'], {
		skipReason: ffmpegBin ? '' : 'ffmpeg not found (set ZHAOYUE_FFMPEG_BIN to run)',
	});
} finally {
	rmSync(tempDshHome, { recursive: true, force: true });
}

// Summary
const passed = results.filter((r) => r.status === 'pass').length;
const failed = results.filter((r) => r.status === 'fail').length;
const skipped = results.filter((r) => r.status === 'skip').length;
console.log(`\n=== Summary: ${passed} passed, ${failed} failed, ${skipped} skipped ===\n`);
if (failed > 0) {
	console.error('Failed suites:');
	for (const r of results.filter((x) => x.status === 'fail')) console.error(`  - ${r.label}`);
	process.exit(1);
}

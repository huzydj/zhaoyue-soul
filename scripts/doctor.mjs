#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deepMerge, readObject, environmentSettings } from '@zhaoyue-soul/shared/instance';
import { instance, renderProfile, roomProcess, root, run } from './instance.mjs';
import { compactionIssue, planProfile, splitProfilePatch } from './profile-files.mjs';
import { reportSettings } from './config-audit.mjs';
import { videoPolicy, directVideoEnabled } from '@zhaoyue-soul/shared/video-policy';
import { resolveFfmpegBin } from '@zhaoyue-soul/shared/ffmpeg';
import { configuredApis, modelPlan, ownerApi } from './model-plan.mjs';
import { nativeProviders } from './model-providers.mjs';
import { loadPersona } from '@zhaoyue-soul/core/cli';
import { readShareConfig, voiceConfig, VoiceService } from '@zhaoyue-soul/core/cli/doctor';
import { bridgeCredentials } from '@zhaoyue-soul/desktop-companion/credentials';
import { roomRemoteSttUrl, roomSttPort } from '@zhaoyue-soul/desktop-companion/room-stt';
import { loadPacks } from '@zhaoyue-soul/shared/quirk-store';

// Windows file symlinks may require extra privileges. These small files
// live only for the duration of the diagnostic.
function stageFile(source, destination) {
	if (!existsSync(source)) return;
	if (process.platform === 'win32') copyFileSync(source, destination);
	else symlinkSync(source, destination, 'file');
}

// Even --dump-config rewrites the profile's cordis.yml. Give DSH a
// disposable root with the same package resolution and patch layers.
function dumpProfile({ bin, binArgs, profile, env, home, dir }) {
	const scratch = mkdtempSync(join(tmpdir(), 'zhaoyue-doctor-'));
	try {
		const target = join(scratch, 'profiles', profile);
		mkdirSync(target, { recursive: true, mode: 0o700 });
		for (const name of ['package.json', 'cordis.patch.yml']) stageFile(join(dir, name), join(target, name));
		const modules = join(dir, 'node_modules');
		if (existsSync(modules)) symlinkSync(modules, join(target, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
		stageFile(join(home, 'cordis.patch.yml'), join(scratch, 'cordis.patch.yml'));
		return spawnSync(bin, [...binArgs, '--profile', profile, '--dump-config'], {
			cwd: root, env: { ...env, DSH_HOME: scratch }, encoding: 'utf8', timeout: 20000
		});
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

run(() => {
	const i = instance('doctor');
	const { env, config, home, dir, patchFile, fromBase, bridge } = i;
	const { text, id, model, providers } = renderProfile(i);
	let errors = 0;
	const check = (value, label) => {
		console.log(value ? '[OK]' : '[FAIL]', label);
		if (!value) errors++;
		return !!value;
	};
	const warn = label => console.log('[WARN]', label);
	const expected = readObject(join(root, 'package.json')).dependencies['@deepseek-ai/dsh'];
	const manifest = join(i.appDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
	const installed = existsSync(manifest) ? readObject(manifest).version : undefined;
	if (i.customApp) {
		if (i.env.DSH_BIN || installed !== expected) warn('使用独立 DSH，请核对宿主版本与项目固定版本 ' + expected);
	} else {
		check(installed === expected, 'DSH ' + expected + (installed === expected ? ' 与项目一致' : ' 未就绪，请按锁文件重新 npm ci'));
	}
	const file = path => lstatSync(path, { throwIfNoEntry: false });
	if (!check(i.matchesInstance, '实例目录与配置匹配')) {
		throw new Error('Run npm run init with the same configuration in a fresh stateDir.');
	}
	if (process.platform === 'win32') {
		console.log('[INFO] 请手动核对实例目录与 .env 的 Windows 访问权限。离线检查不验证 ACL。');
	} else {
		for (const path of [env.ZHAOYUE_CONFIG, i.envFile].filter(Boolean)) {
			if (file(path)?.mode & 0o077) warn(`建议把 ${path} 的权限设为 0600`);
		}
	}
	const local = readObject(join(home, 'fish-soul-config.json'));
	const overrides = environmentSettings(env);
	const settings = [...i.layers, local, overrides].reduce(deepMerge, {});
	const plan = planProfile(i, root);
	check(plan.ready, '插件清单、链接和全局补丁已就绪');
	if (plan.custom) warn('存在手工维护的 profile 清单或全局补丁，迁移时请保留或在 dsh 分区声明');
	reportSettings(i, settings, local, overrides, { check, warn, info: msg => console.log('[INFO]', msg) });
	const enabled = ['qq', 'bili', 'douyin', 'proactive'].filter(key => settings[key]?.enabled);
	if (enabled.length) warn('配置已启用 ' + enabled.join(', '));
	const patch = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : null;
	const issue = compactionIssue(patch, patchFile);
	check(!issue && patch !== null && (!i.file || splitProfilePatch(patch).managed === text), issue || 'DSH 配置与实例一致，变更模型或插件后需重新 init');
	const dsh = dumpProfile(i);
	check(dsh.status === 0 && dsh.stdout.includes('@zhaoyue-soul/core'), 'DSH 能合成 Web 和核心插件配置' +
		(dsh.error?.code ? '（子进程 ' + dsh.error.code + '）' : ''));
	const choices = configuredApis(settings);
	const share = readShareConfig(settings);
	const shareSiwc = settings.desktopPet?.enabled !== false && share.route === 'siwc';
	if (share.route === 'disabled') check(false, 'desktopPet.share 来源、视觉 API 或备用设置无效');
	if (shareSiwc && !config.siwc) {
		if (share.fallback) warn('桌宠共享未加载订阅插件，启动共享时只能使用授权的备用视觉 API');
		else check(false, '桌宠共享需要加载订阅插件');
	}
	const primary = { provider: id, model: model.id };
	const envKeys = new Set(Object.values(providers).map(p => p.apiKeyEnv));
	if (choices.some(s => s.provider === 'deepseek-official')) envKeys.add('DEEPSEEK_API_KEY');
	for (const key of envKeys) {
		if (!env[key]) warn(`未从环境读取 ${key}，API 请求需在 DSH 内配置凭据或设置环境变量`);
	}
	const routes = new Map(choices.map(c => [JSON.stringify([c.provider, c.model, c.reasoningEffort]), c]));
	for (const choice of routes.values()) {
		const visual = share.api?.provider === choice.provider && share.api.model === choice.model && !choice.reasoningEffort;
		if (nativeProviders.has(choice.provider)) {
			if (visual) warn('桌宠共享使用宿主内置目录，需在运行时确认图片输入能力');
			console.log(`[INFO] 普通 API ${choice.provider} / ${choice.model} 使用宿主内置目录，启动后核对可用模型`);
			continue;
		}
		const found = providers[choice.provider]?.models?.find(m => m.id === choice.model);
		if (!check(found, `普通 API ${choice.provider} / ${choice.model}`)) continue;
		if (visual) {
			if (found.input === undefined) warn('桌宠共享视觉 API 未声明输入类型，需在运行时确认图片输入能力');
			else check(found.input.includes('image'), '桌宠共享视觉 API 支持图片输入');
		}
		if (choice.reasoningEffort && found.reasoningEfforts !== undefined) {
			check(found.reasoningEfforts !== false && Object.hasOwn(found.reasoningEfforts, choice.reasoningEffort),
				`模型 ${choice.model} 支持思考档位 ${choice.reasoningEffort}`);
		}
		if (found?.maxTokens) warn(`模型 ${choice.model} 在提供方层设置了默认输出额度 ${found.maxTokens}，省略请求上限时仍可能生效`);
	}
	if (settings.ownerBrain?.backgroundSiwc) check(config.siwc === true, '已为个人后台任务加载订阅插件配置');
	const video = config.addons?.['deep-video'];
	if (video) {
		const policy = videoPolicy(video === true ? {} : video);
		const direct = directVideoEnabled(policy, settings);
		console.log('[INFO] 主人 QQ 视频 ' + policy.mode + ' · ' + (direct ? '直接看分镜' : '服务摘要') +
			' · ' + policy.strategy + ' · 最多 ' + policy.maxFrames + ' 格 / ' + policy.maxSheets + ' 张，长片门槛 ' + policy.longAfterSec + ' 秒。未连接视频服务。');
	}
	if (settings.ownerBrain?.route === 'siwc') {
		check(config.siwc, '主聊订阅插件配置');
		if (config.siwc && ownerApi(settings, primary).provider !== 'openai' && settings.ownerBrain.fallbackApi?.provider !== 'openai')
			console.log('[INFO] 主聊使用其他厂商的 API，请在面板核对订阅专用模型。离线检查不读取订阅授权。');
	}
	if (config.siwc && (settings.ownerBrain?.route === 'siwc' || settings.ownerBrain?.backgroundSiwc || shareSiwc)
		&& !existsSync(join(dir, 'chatgpt-siwc-local/.credentials.yaml'))) warn('新实例尚未登录订阅，请通过面板单独登录');
	if (i.opts.models) console.log(modelPlan(config, settings, primary).join('\n'));
	try {
		const persona = loadPersona(join(home, 'fish-soul'));
		check(true, '角色卡已载入，心情条目 ' + Object.keys(persona.moods).length);
	} catch (error) { check(false, error.message); }
	const packs = loadPacks(join(home, 'quirks'), () => check(false, '词包解析失败'));
	console.log(`[INFO] 词条 ${packs.entries.length}，禁词 ${packs.taboos.length}`);
	const room = config.room || {};
	function roomCheck(kind) {
		const child = roomProcess(i);
		const probe = spawnSync(child.bin, ['-I', '-B', join(root, 'modules/room-station/check.py'), kind], {
			env: child.env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 20000
		});
		if (kind === 'voice' && probe.stdout?.split(/\r?\n/).includes('supplement-disabled')) {
			warn('等待期补充及桌宠按键需要开启语音打断，录放设备须与阵列设备相同');
		}
		// Only pass controlled diagnostics through. Python tracebacks can include private filenames.
		if (probe.error?.code === 'ENOENT') warn('找不到房间 Python，请检查 room.python 或 ZHAOYUE_PYTHON');
		if (probe.error?.code === 'ETIMEDOUT') warn('房间自检超过 20 秒，请检查运行环境和模型路径');
		if (probe.status !== 0) {
			for (const line of probe.stdout?.split(/\r?\n/) || []) {
				if (/^missing-display:room\.display\.\w+(,room\.display\.\w+)*$/.test(line))
					warn('缺少或为空的显示资源 ' + line.slice('missing-display:'.length).replaceAll(',', '、'));
				if (/^missing-module:(?:numpy|requests|sherpa_onnx)$/.test(line))
					warn('房间 Python 缺少依赖 ' + line.slice('missing-module:'.length));
			}
		}
		return probe.status === 0;
	}
	if (room.voice) check(bridge.enabled, '房间桥已配置');
	if (bridge.enabled) {
		const { desktop, room: token, duplicate } = bridgeCredentials(home);
		const protection = process.platform === 'win32' ? 'Windows DPAPI CurrentUser 文件' : '0600 文件';
		check(desktop, '桌宠桥令牌为有效的 ' + protection);
		if (!desktop && process.platform === 'win32') warn('请检查 Windows PowerShell、创建令牌的用户和 desktop-pet.token。旧明文文件不会自动转换，请参考桌宠桥指南。');
		if (room.voice) {
			check(token, duplicate ? '房间与桌宠令牌不能相同' : '房间令牌为独立的 ' + protection);
		} else if (!token && existsSync(join(home, 'room-voice.token'))) {
			warn('房间令牌无效或与桌宠重复，房间入口已停用');
		}
	}
	const sensor = config.addons?.['sensor-provider-example'];
	if (sensor) check(sensor.dbFile && existsSync(fromBase(sensor.dbFile)) &&
		(sensor.sensors?.temperature?.entityId || sensor.sensors?.humidity?.entityId), '传感器数据库路径与实体映射');
	if (room.voice) {
		const v = room.voice;
		const voice = voiceConfig(settings.voice, settings.embedding);
		const service = new VoiceService({ getConfig: () => voice });
		const allowRemoteStt = Boolean(roomRemoteSttUrl(voice, env));
		check(service.readyFor('stt') && (!!roomSttPort(voice, env) || allowRemoteStt),
			allowRemoteStt ? '远程转写协议、地址与凭据（已开启 roomAllowRemoteStt）' : '本机 OpenAI 兼容转写协议、地址、端口白名单与凭据');
		check(service.readyFor('tts'), '语音合成配置与凭据');
		check(roomCheck('voice'), '房间设备、增益、打断、声道与验声参数，Python 语音环境、唤醒模型、VAD 和声纹格式');
		for (const cmd of ['aplay', 'arecord', resolveFfmpegBin(env)]) {
			const binary = (env.PATH || '').split(':').some(dir => existsSync(cmd.startsWith('/') ? cmd : join(dir, cmd)));
			check(binary, '音频工具 ' + cmd.split('/').at(-1));
		}
		const sv = v.speakerVerification || {};
		const backend = sv.backend || 'campplus';
		check(['campplus', 'eres2netv2'].includes(backend), '声纹后端');
		const ownerTemplate = sv.templateFile || ('~/.local/share/zhaoyue-room/' + (backend === 'eres2netv2' ? 'eres2netv2/' : '') + 'owner.npy');
		check(file(fromBase(ownerTemplate))?.isFile(), '已录入声纹模板');
		const socket = (override, configured, fallback) => {
			const path = override?.trim() || (configured ? fromBase(configured) :
				env.XDG_RUNTIME_DIR && join(env.XDG_RUNTIME_DIR, fallback));
			return path && file(path)?.isSocket();
		};
		if (backend === 'eres2netv2' && !socket(env.ROOM_SV_SOCKET, sv.socketPath, 'zhaoyue-sv.sock')) warn('声纹进程套接字待确认');
		if ((env.ROOM_BRAIN2B ?? (v.brain2b?.enabled ? '1' : '0')) === '1' &&
			!socket(env.ROOM_BRAIN2B_SOCKET, v.brain2b?.socketPath, 'zhaoyue-brain2b.sock')) warn('2B 辅助进程套接字待确认');
		if (env.FISH_BGE_GPU !== '0' && env.FISH_BGE_SOCKET && !file(env.FISH_BGE_SOCKET)?.isSocket()) warn('BGE 向量进程套接字待确认');
		const keywords = env.ZHAOYUE_WAKE_KEYWORDS || (v.keywordsFile && fromBase(v.keywordsFile));
		if (keywords) check(file(keywords)?.isFile(), '唤醒词文件');
	}
	if (room.display) {
		const d = room.display;
		check(roomCheck('display'), '专屏资源（Live2D、PNG 形象或纯相框，见 modules/room-station/display/model/README.md）');
		if (d.xAuthority && !existsSync(fromBase(d.xAuthority))) warn('X11 授权文件在显示会话启动后需要可用');
	}
	console.log(`离线检查完成，${errors} 项失败。未登录、请求外部推理、连接设备或检查端口占用。`);
	if (errors) process.exitCode = 1;
});

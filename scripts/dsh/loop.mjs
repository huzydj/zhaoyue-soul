// Apply one audited change to the project's own npm installation. The CLI
// never accepts a target path or uses a global/instance DSH for writes.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';

const root = realpathSync(new URL('../../', import.meta.url));
const version = '0.4.0-rc.2';
const original = 'cdaa75fcde86dc1e6b7380862b8d38257114bef24338096434b9c570e4058b6c';
const installed = '4f8bbbd5b5190ecfa4e8209d0eef20d45bc8b61f2d78323ed5a69806b14b4ee4';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const scopeAt = dir => join(dir, 'node_modules', '@deepseek-ai');
const entryAt = dir => join(scopeAt(dir), 'dsh-agent-loop', 'lib', 'index.js');
const ready = 'DSH ' + version + ' · 主循环扩展 v1';
const recovery = '请在项目目录按锁文件运行 npm ci。使用独立宿主时请核对 DSH_APP_DIR 和 DSH_HOST_MODULES。';

function checkVersion(file, name) {
	const pkg = JSON.parse(readFileSync(file, 'utf8'));
	if (pkg.name !== '@deepseek-ai/' + name || pkg.version !== version)
		throw new Error(name + ' 版本与主循环扩展不匹配，需要 ' + version + '。');
}

// Resolve from the actual host, including nested dependencies. Never write
// through the result of resolution, even if a global module is reachable.
function resolveLoop(scope) {
	const cli = join(scope, 'dsh', 'package.json');
	checkVersion(cli, 'dsh');
	const host = createRequire(cli);
	checkVersion(host.resolve('@deepseek-ai/dsh-agent-loop/package.json'), 'dsh-agent-loop');
	return host.resolve('@deepseek-ai/dsh-agent-loop');
}

export function checkLoop({ appDir = root, env = {} } = {}) {
	try {
		const scopes = new Set([scopeAt(appDir)]);
		if (env.DSH_HOST_MODULES) {
			const modules = resolve(env.DSH_HOST_MODULES);
			scopes.add(basename(modules) === '@deepseek-ai' ? modules : join(modules, '@deepseek-ai'));
		}
		for (const scope of scopes) {
			if (digest(readFileSync(resolveLoop(scope))) !== installed) throw new Error('扩展未安装或文件已变动。');
		}
		return ready;
	} catch (error) {
		throw new Error('DSH 主循环检查失败。' + (error.code ?? error.message) + ' ' + recovery);
	}
}

function install() {
	const file = entryAt(root);
	const stat = lstatSync(file);
	if (!stat.isFile() || realpathSync(file) !== file || resolveLoop(scopeAt(root)) !== file)
		throw new Error('只允许更新本项目 npm 安装的本地 DSH 循环。');
	const source = readFileSync(file);
	const hash = digest(source);
	if (hash === installed) return;
	if (hash !== original) throw new Error('未知的 DSH 循环构建，已保留原文件。' + recovery);
	const patch = readFileSync(new URL('./agent-loop.patch', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
	const { applyPatch } = createRequire(import.meta.url)('diff');
	const output = applyPatch(source.toString('utf8'), patch);
	if (!output || digest(output) !== installed) throw new Error('DSH 补丁校验失败，已保留原文件。');
	const temp = file + '.' + randomUUID() + '.tmp';
	try {
		writeFileSync(temp, output, { flag: 'wx', mode: stat.mode & 0o777 });
		renameSync(temp, file);
	} finally {
		rmSync(temp, { force: true });
	}
}

if (import.meta.main) {
	try {
		if (process.argv[2] === '--install') install();
		else if (process.argv[2] !== '--check') throw new Error('Expected --install or --check');
		console.log('[OK]', checkLoop());
	} catch (error) {
		console.error('[zhaoyue-soul]', error.message);
		process.exitCode = 1;
	}
}

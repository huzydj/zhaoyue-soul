// 本机定制版仅显示随包版本，不访问上游或历史检查缓存。
import { readFileSync } from 'node:fs';

let cachedVersion = null;
/**
 * 插件自己的版本（package.json）。
 * 依赖目录层级：本文件在 <包根>/lib/ 下，`../package.json` 就是包根（npm 发布时 package.json 总会带上）。
 * 以后如果改成打包输出到别的层级，这里要跟着改。
 */
export function pluginVersion() {
	if (cachedVersion !== null) return cachedVersion;
	try {
		cachedVersion = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0');
	} catch {
		cachedVersion = '0.0.0';
	}
	return cachedVersion;
}

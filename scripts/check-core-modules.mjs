// Parse production modules without evaluating plugins or reading an instance.
// Run after npm ci, with node --experimental-vm-modules.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SourceTextModule } from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const posix = path => path.replaceAll('\\', '/');
const local = file => posix(relative(root, file));
const core = 'packages/soul-core/lib/';
const graph = new Map();
const manifest = path => JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));
// Scripts and the standalone room display are owned by the root package.
// Keep their boundaries distinct even though neither is an npm workspace.
const rootDirs = ['scripts', 'modules/room-station/display'];
const workspaces = [...rootDirs, ...manifest('').workspaces.flatMap(pattern => {
	if (!pattern.endsWith('/*')) return [pattern];
	const parent = pattern.slice(0, -2);
	return readdirSync(join(root, parent)).map(name => parent + '/' + name)
		.filter(dir => existsSync(join(root, dir, 'package.json')));
})];
const ownerOf = path => workspaces.find(dir => path.startsWith(dir + '/'));
const ignored = /(^|\/)(?:node_modules|vendor|__tests__|tests?|fixtures?|dist|build)\/|(^|\/)(?:tests?[._-]|smoke[-_]|run-tests\.)|[._-](?:test|spec)\./;
for (const dir of workspaces) {
	const pkg = manifest(rootDirs.includes(dir) ? '' : dir);
	for (const name of readdirSync(join(root, dir), { recursive: true })) {
		const id = dir + '/' + posix(name);
		if (!/\.m?js$/.test(id) || ignored.test(id)) continue;
		const file = join(root, id);
		const mod = new SourceTextModule(readFileSync(file, 'utf8'), { identifier: id });
		const imports = mod.moduleRequests?.map(r => r.specifier) ?? mod.dependencySpecifiers;
		const edges = new Set();
		for (const ref of imports) {
			const named = ref.startsWith('@zhaoyue-soul/');
			if (!named && !ref.startsWith('.')) continue;
			const packageName = ref.split('/').slice(0, 2).join('/');
			if (named && packageName !== pkg.name && !pkg.dependencies?.[packageName] && !pkg.peerDependencies?.[packageName])
				throw new Error(`${id}: undeclared workspace dependency ${ref}`);
			const target = named ? createRequire(file).resolve(ref) : resolve(dirname(file), ref);
			const dep = local(target);
			if (!existsSync(target)) throw new Error(`${id}: missing dependency ${ref}`);
			if (!named && ownerOf(dep) !== dir) throw new Error(`${id}: use a workspace export for ${ref}`);
			if (dep === core + 'gateway.js' && id !== core + 'index.js')
				throw new Error(`${id} imports ChatGateway. Import the service or constants it uses directly.`);
			if (dir === 'packages/shared' && ownerOf(dep) !== dir)
				throw new Error(`${id}: shared utilities cannot depend on ${dep}`);
			if (dep.startsWith('addons/douyin/') && dir !== 'addons/douyin')
				throw new Error(`${id}: the optional Douyin adapter must be loaded on demand`);
			if (/\.m?js$/.test(dep) && !ignored.test(dep)) edges.add(dep);
		}
		graph.set(id, edges);
	}
}

const stack = [], visited = new Set();
let edges = 0;
function visit(id) {
	const at = stack.indexOf(id);
	if (at !== -1) throw new Error('Circular import: ' + [...stack.slice(at), id].join(' -> '));
	if (visited.has(id)) return;
	if (!graph.has(id)) throw new Error('Unscanned module: ' + id);
	stack.push(id);
	for (const dep of graph.get(id)) {
		edges++;
		visit(dep);
	}
	stack.pop();
	visited.add(id);
}
for (const id of graph.keys()) visit(id);
console.log(`Workspace: ${visited.size} production modules, ${edges} static imports, no cycles.`);

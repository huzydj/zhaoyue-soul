#!/usr/bin/env node
/**
 * Privacy & hardcoding sanitizer gate for zhaoyue-soul.
 * Run before committing or publishing: `npm run sanitize-check`.
 */
import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Canonicalize the parent once. Links *within* a release still fail below.
const ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const archive = process.argv.includes('--archive');
const release = archive || process.argv.includes('--release');
const maxTextBytes = 2 * 1024 * 1024;

const IGNORE_DIRS = new Set([
	'.git', 'node_modules', 'state', 'runtime', 'app', '__pycache__', '.venv', 'venv', '.wake-env', 'dist', 'build',
]);

const TEXT_EXTS = new Set([
	'.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.json', '.yml', '.yaml', '.md', '.txt',
	'.html', '.css', '.sh', '.ps1', '.cmd', '.service', '.timer', '.socket', '.example', '',
]);

// Patterns that must NEVER leak into the public repository.
const RULES = [
	{ name: 'absolute-home', re: /\/(?:home|Users)\/[\w.-]+\/|[A-Z]:\\Users\\[\w.-]+\\/i },
	{ name: 'fixed-runtime-user', re: /\/run\/user\/\d+\// },
	{ name: 'personal-domain', re: /[\w.-]+\.ts\.net\b/i },
	{ name: 'personal-ssh-target', re: /[\w.-]+@(?:192\.168\.|10\.\d+\.)/ },
	{ name: 'hardcoded-persona-lock', re: /persona\?\.name\s*===\s*['"][^'"]+['"]/ },
	{ name: 'live-secret-token', re: /\bsk-[A-Za-z0-9_-]{20,}\b|\bghp_[A-Za-z0-9]{20,}\b|SESSDATA=[A-Za-z0-9%]{16,}|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/ },
];

// Keep user-specific names and sensor identifiers outside the source distribution.
if (process.env.ZHAOYUE_SANITIZE_FILE) {
	let terms;
	try { terms = JSON.parse(readFileSync(process.env.ZHAOYUE_SANITIZE_FILE, 'utf8')); } catch {}
	if (!Array.isArray(terms) || !terms.length || !terms.every(s => typeof s === 'string' && s.trim()))
		throw new Error('Expected a non-empty private JSON array of literal search terms');
	const normalized = terms.map(s => s.toLowerCase());
	RULES.push({ name: 'private-term', re: { test(line) {
		const text = line.toLowerCase();
		return normalized.some(term => text.includes(term));
	} } });
}

function walk(dir, out = []) {
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		if (IGNORE_DIRS.has(ent.name)) continue;
		if ((ent.name.startsWith('.env') && ent.name !== '.env.example') ||
			ent.name === 'instance.json' || ent.name.endsWith('.private.json')) continue;
		const full = join(dir, ent.name);
		if (ent.isDirectory()) {
			walk(full, out);
		} else if (ent.isFile()) {
			const ext = extname(ent.name).toLowerCase();
			if (!TEXT_EXTS.has(ext) && !ent.name.startsWith('.env')) continue;
			try {
				if (statSync(full).size > maxTextBytes) continue;
				out.push(full);
			} catch { /* ignore */ }
		}
	}
	return out;
}

// An unpacked release can live inside another checkout. Only use Git when
// this source root owns a .git directory or worktree pointer.
function* exportedPaths(dir = ROOT) {
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		if (archive && /^(?:\.git|node_modules)$/i.test(ent.name)) {
			findings.push({ rel: ent.name, rule: 'unexpected-archive-entry' });
			continue;
		}
		const path = join(dir, ent.name);
		if (ent.isDirectory()) {
			if (ent.name !== 'node_modules') yield* exportedPaths(path);
		} else yield relative(ROOT, path).replaceAll('\\', '/');
	}
}

function gitFiles(...options) {
	return execFileSync('git', ['ls-files', '-z', ...options], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
}

// Catch instance files and separately licensed runtimes even in a source
// archive where Git's ignore rules are unavailable.
const localPaths = new Set([
	'modules/room-station/config.json',
	'modules/room-station/voice/keywords.txt',
]);
const privateName = /(?:^|\/)(?:\.env(?!\.example$).*|instance\.json|fish-soul-config\.json|sanitize\.json|\.credentials\.ya?ml|.*\.(?:private\.json|key|token|pem|age|bak|log|(?:db|sqlite)(?:-wal|-shm|-journal)?))$/i;
const privateDir = /(?:^|\/)(?:state|runtime|local-tts|node_modules|\.git|\.venv|quarantine|local|backups?|private-album|album-frame|draw-keys|_generated)\//i;
const drawingData = /(?:^|\/)(?:(?:character-draw|zhaoyue-draw|seedream|draw-jobs)\.json|draw-history\.jsonl)$/i;
// A failed init can leave a staging hard link next to .env, outside state/.
const initFile = /(?:^|\/)\.zhaoyue-(?:create-.*\.tmp|init-.*|instance(?:\..*\.tmp)?|offline)$/i;

function externalDisplayAsset(rel) {
	const root = 'modules/room-station/display/';
	if (rel.startsWith(root + 'model/')) return rel !== root + 'model/README.md';
	if (rel.startsWith(root) && /\/(?:core|cubism)(?:\.min)?\.js(?:\.map)?$/i.test(rel)) return true;
	// Keep the common SDK and adapter filenames out even when a downloaded
	// distribution is unpacked somewhere other than the legacy vendor directory.
	return /(?:^|\/)(?:live2dcubismcore|cubism4)(?:\.min)?\.js(?:\.map)?$/i.test(rel) ||
		/\.(?:moc3|(?:model3|motion3|physics3|exp3|pose3|userdata3|cdi3|sprite)\.json)$/i.test(rel);
}

function imageSignature(name, bytes) {
	if (name.endsWith('.png')) return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
	if (name.endsWith('.gif')) return ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6));
	return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
}

const findings = [];
function* releaseSources() {
	const checkout = !archive && existsSync(join(ROOT, '.git'));
	const ignored = new Set(checkout ? gitFiles('--cached', '--ignored', '--exclude-per-directory=.gitignore') : []);
	const paths = checkout ? gitFiles('--cached', '--others', '--exclude-standard') : exportedPaths();
	for (const rel of paths) {
		const fail = rule => findings.push({ rel, rule });
		if (RULES.some(({ re }) => re.test(rel))) {
			findings.push({ rel: '[redacted]', rule: 'private-path' });
			continue;
		}
		const file = join(ROOT, rel);
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (!stat) continue; // Removed in this working tree.
		if (externalDisplayAsset(rel)) {
			fail('external-display-asset');
			continue;
		}
		if (ignored.has(rel) || localPaths.has(rel) || privateName.test(rel) || privateDir.test(rel) || drawingData.test(rel) || initFile.test(rel)) {
			fail('private-or-ignored');
			continue;
		}
		if (!stat.isFile() || realpathSync(file) !== file) {
			fail('non-regular');
			continue;
		}
		if (/^docs\/images\/[^/]+\.(png|gif|webp)$/.test(rel)) {
			// Media still needs human review for content, metadata and licensing.
			if (!imageSignature(rel, readFileSync(file))) fail('invalid-doc-image');
			continue;
		}
		if (stat.size > maxTextBytes) {
			fail('oversized');
			continue;
		}
		const bytes = readFileSync(file);
		if (bytes.includes(0) || !isUtf8(bytes)) fail('unexpected-binary');
		else yield [rel, bytes.toString('utf8')];
	}
}

function* localSources() {
	for (const file of walk(ROOT)) yield [relative(ROOT, file).replaceAll('\\', '/'), readFileSync(file, 'utf8')];
}
for (const [rel, text] of release ? releaseSources() : localSources()) {
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		for (const rule of RULES) {
			if (rule.re.test(line)) {
				findings.push({ rel, line: i + 1, rule: rule.name });
			}
		}
	}
}

if (findings.length > 0) {
	console.error(`[sanitize-check] FAILED with ${findings.length} finding(s):`);
	for (const f of findings.slice(0, 60)) {
		console.error(`  ${f.rel}${f.line ? ':' + f.line : ''} [${f.rule}]`);
	}
	process.exit(1);
}

console.log('[sanitize-check] OK (0 privacy/hardcoding findings).');

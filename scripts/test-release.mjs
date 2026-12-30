import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const gitAvailable = spawnSync('git', ['--version']).status === 0;

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), 'release-test-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, 'source');
	const script = join(root, 'scripts/check-sanitize.mjs');
	mkdirSync(dirname(script), { recursive: true });
	copyFileSync(new URL('./check-sanitize.mjs', import.meta.url), script);
	const terms = join(dir, 'terms.json');
	writeFileSync(terms, JSON.stringify(['fixture-private-word']));
	const write = (name, content = '') => {
		const dest = join(root, name);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, content);
	};
	const run = (mode = '--release') => {
		const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...(mode ? [mode] : [])], {
			cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, ZHAOYUE_SANITIZE_FILE: terms }
		});
		assert.doesNotMatch(stdout + stderr, /fixture-private-word/i);
		return { status, stderr };
	};
	const git = (...args) => execFileSync('git', args, { cwd: root, env: { PATH: process.env.PATH, HOME: dir } });
	return { root, write, run, git, terms };
}

test('release checks a standalone export, including unrecognized text formats and private paths', t => {
	const { root, write, run, git } = fixture(t);
	if (gitAvailable) git('init', '--quiet', dirname(root)); // A parent checkout does not own this export.
	write('node_modules/example/binary', Buffer.from([0, 1]));
	write('.env.example');
	write('templates/instance.example.json');
	write('docs/images/guide.png', Buffer.from('89504e470d0a1a0a', 'hex'));
	assert.equal(run().status, 0);
	write('extra.toml', 'Fixture-Private-Word');
	write('fixture-private-word/file.md');
	write('.env.local', 'fixture-private-word');
	write('state/session.json');
	write('instance.json');
	write('modules/room-station/config.json');
	write('private.token');
	write('unknown.bin', Buffer.from([65, 0, 66]));
	write('large.md', 'a'.repeat(2 * 1024 * 1024 + 1));
	write('docs/images/fake.gif', 'not a GIF');
	if (process.platform !== 'win32') symlinkSync('missing', join(root, 'link'));
	assert.equal(run(false).status, 0, 'ordinary checks still skip local instance data');
	const { status, stderr } = run();
	assert.equal(status, 1);
	for (const name of ['extra.toml', '.env.local', 'state/session.json', 'instance.json', 'private.token',
		'modules/room-station/config.json', 'unknown.bin', 'large.md', 'fake.gif']) {
		assert.ok(stderr.includes(name), name);
	}
	if (process.platform !== 'win32') assert.match(stderr, /link.*non-regular/);
	assert.match(stderr, /private-path/);
});

test('an archive below a linked parent is allowed but links inside it are still rejected', t => {
	const { root, write } = fixture(t);
	const alias = join(dirname(root), 'linked parent');
	symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
	const check = () => spawnSync(process.execPath, ['--preserve-symlinks-main',
		join(alias, 'scripts/check-sanitize.mjs'), '--archive'], { encoding: 'utf8', cwd: root, env: { PATH: process.env.PATH } });
	write('docs/guide.md', 'sample');
	const clean = check();
	assert.equal(clean.status, 0, clean.stderr);
	symlinkSync(join(root, 'docs'), join(root, 'extra'), process.platform === 'win32' ? 'junction' : 'dir');
	const linked = check();
	assert.equal(linked.status, 1);
	assert.match(linked.stderr, /extra.*non-regular/);
});

test('an explicitly configured empty private term list cannot pass a release check', t => {
	const { run, terms } = fixture(t);
	writeFileSync(terms, '[]');
	const { status, stderr } = run('--archive');
	assert.equal(status, 1);
	assert.match(stderr, /non-empty private JSON array/);
});

test('archive mode rejects Git metadata and installed dependencies at every depth before npm ci', t => {
	const { write, run } = fixture(t);
	write('README.md');
	assert.equal(run('--archive').status, 0);
	write('packages/example/node_modules/extra/index.js');
	write('.git/HEAD');
	const { status, stderr } = run('--archive');
	assert.equal(status, 1);
	assert.match(stderr, /node_modules.*unexpected-archive-entry/);
	assert.match(stderr, /\.git.*unexpected-archive-entry/);
});

test('an interrupted init cannot ship its staging files or instance metadata', t => {
	const { write, run, git } = fixture(t);
	const files = [
		'.zhaoyue-create-abc-0123456789abcdef01234567.tmp',
		'profile/.zhaoyue-init-123456', 'profile/.zhaoyue-instance', 'profile/.zhaoyue-instance.123.tmp',
		'profile/.zhaoyue-offline', 'profile/sanitize.json',
	];
	for (const name of files) write(name, 'sample');
	const result = run('--archive');
	assert.equal(result.status, 1);
	for (const name of files) assert.ok(result.stderr.includes(name), name);
	if (!gitAvailable) return;
	git('init', '--quiet');
	write('.gitignore', readFileSync(new URL('../.gitignore', import.meta.url), 'utf8'));
	assert.deepEqual(git('ls-files', '--others', '--exclude-standard').toString().trim().split(/\r?\n/),
		['.gitignore', 'scripts/check-sanitize.mjs']);
	git('add', '--force', ...files);
	assert.equal(run().status, 1);
});

test('release excludes Cubism runtimes, adapters and local models even without Git ignore rules', t => {
	const { write, run, git } = fixture(t);
	const display = 'modules/room-station/display/';
	write(display + 'model/README.md');
	write(display + 'vendor/pixi.js');
	assert.equal(run().status, 0);
	const local = [
		display + 'vendor/core.js', display + 'vendor/cubism.js', display + 'vendor/live2dcubismcore.min.js',
		display + 'vendor/cubism4.min.js', 'pixi-live2d-display/dist/cubism4.min.js',
		display + 'model/local/controls.json', 'art/character.model3.json', 'art/character.moc3', 'art/avatar.sprite.json',
		'private-album/events.jsonl', 'album-frame/index.json', 'draw-keys/token.txt', '_generated/test.jpg',
		'character-draw.json', 'zhaoyue-draw.json', 'seedream.json', 'draw-history.jsonl', 'draw-jobs.json'
	];
	for (const name of local) write(name, 'fixture');
	const expectDenied = () => {
		const { status, stderr } = run();
		assert.equal(status, 1);
		for (const name of local) assert.ok(stderr.includes(name), name);
	};
	expectDenied();
	if (gitAvailable) {
		git('init', '--quiet');
		write('.gitignore', '**/vendor/cubism.js\n**/vendor/core.js\ndist/\n');
		git('add', '--force', ...local);
		expectDenied();
	}
});

test('release distinguishes ignored local data from force-added files and checks new sources', { skip: !gitAvailable }, t => {
	const { write, run, git } = fixture(t);
	git('init', '--quiet');
	write('.gitignore', '.env\nlocal-data/\n');
	write('.env');
	write('local-data/note.md');
	git('add', '.gitignore', 'scripts');
	assert.equal(run().status, 0);
	git('add', '--force', '.env', 'local-data/note.md');
	write('new-file.ini', 'fixture-private-word');
	const { status, stderr } = run();
	assert.equal(status, 1);
	assert.match(stderr, /\.env/);
	assert.match(stderr, /local-data\/note\.md/);
	assert.match(stderr, /new-file\.ini.*private-term/);
});

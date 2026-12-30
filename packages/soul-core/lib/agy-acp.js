// ACP client for one Antigravity conversation. The CLI owns its own history,
// model selection and MCP lifecycle. There is no DSH request adapter here.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rm,
	rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const cli = process.env.AGY_BIN?.trim() || join(homedir(), '.local/bin/agy');
const state = join(homedir(), '.gemini/antigravity-cli');
const setpriv = '/usr/bin/setpriv';
const worker = fileURLToPath(new URL('./owner-acp-tools-worker.mjs', import.meta.url));
const agentName = 'fish-companion';
const defaultAcpModel = 'gemini-4-neon';
const failure = (stage = 'access') => Object.assign(new Error('Antigravity 会话不可用。'), { stage });
// Only explicit server refusals can be retried after a prompt was sent to
// an MCP-capable session. The caller also checks the finished tool lease.
function refused(error) {
	return error?.code === -32000 || [401,403,429].includes(error?.code) ||
		/\b(?:quota exceeded|quota exhausted|resource[_ ]exhausted|rate limit(?:ed| exceeded)|authentication required|unauthenticated|too many requests|not signed in)\b/i.test(String(error?.message ?? ''));
}
const allowed = turn => {
	try { return !turn.signal?.aborted && turn.validate() === true; }
	catch { return false; }
};

export function agyAvailable() {
	try {
		for (const executable of [cli, setpriv]) accessSync(executable, constants.X_OK);
		return process.platform === 'linux' && realpathSync(state) === state && statSync(state).isDirectory();
	} catch { return false; }
}

// The only server this process may launch is the bundled, per-session relay.
// Reconstruct rather than forward arbitrary ACP fields or environment names.
function checkedServers(servers, names) {
	if (!servers.length && !names.length) return [];
	const [server] = servers;
	const socket = server?.args?.[1], token = server?.env?.[0];
	if (servers.length !== 1 || server?.name !== 'fish-soul' || server.command !== process.execPath ||
		server.args?.[0] !== worker || server.args.length !== 2 || !/^\/tmp\/fish-acp-[\w-]+\/mcp\.sock$/.test(socket) ||
		server.env?.length !== 1 || token?.name !== 'FISH_ACP_WORKER' || !/^[\w-]{43}$/.test(token.value) ||
		!names.length || !names.every(name => typeof name === 'string' && /^[a-z][a-z0-9_]*$/.test(name))) throw failure();
	return [{ name:'fish-soul', command:process.execPath, args:[worker, socket],
		env:[{ name:'FISH_ACP_WORKER', value:token.value }] }];
}

function prepare(root, { persona, names }) {
	const home = join(root, 'home'), config = join(home, '.gemini/config');
	const cwd = join(root, 'workspace'), log = join(root, 'acp.log');
	for (const dir of [cwd, join(config, 'agents'), join(config, 'fish-cli')])
		mkdirSync(dir, { recursive:true, mode:0o700 });
	const write = (path, body) => writeFileSync(path, body, { mode:0o600, flag:'wx' });
	// Inherit the session's sole MCP relay. Never list the bare Fish Soul
	// names here: some also name native file/network tools.
	write(join(config, 'agents', agentName + '.md'), [
		'---', 'name: ' + agentName, 'description: Companion conversation',
		'mainAgent: true', 'subagent: false', 'commandExecutionPolicy: "off"',
		'inheritCustomizations: false', 'inheritMcp: ' + Boolean(names.length),
		'skills: []', 'plugins: []', 'agents: []', 'rules: []', 'hooks: []',
		'excludeDefaultComponents: true', 'tools: []',
		'---', '', persona, ''
	].join('\n'));
	write(join(config, 'fish-cli/settings.json'), JSON.stringify({
		agentMode:'default', toolPermission:'request-review',
		permissions:{
			allow:names.map(name => 'mcp(fish-soul/' + name + ')'),
			deny:['command(*)','read_file(*)','write_file(*)','read_url(*)','execute_url(*)']
		}
	}));
	return { root, home, cwd, log };
}

function launch({ root, home, cwd, log, names }) {
	if (!agyAvailable()) throw failure();
	// agy resolves cli_dir_name relative to its app-data path. Write settings
	// only in the new HOME above, never through this link. Only agy signs in.
	symlinkSync(state, join(home, '.gemini/antigravity-cli'), 'dir');
	const read = 'read-file,read-dir';
	const writeAccess = 'write-file,remove-dir,remove-file,make-char,make-dir,make-reg,make-sock,make-fifo,make-block,make-sym,refer,truncate';
	const rules = [
		[read + ',' + writeAccess, root], [read, state], [read, '/usr/lib'], [read, '/usr/share'],
		[read, '/etc/ssl/certs'], ['read-file', '/etc/ssl/openssl.cnf'], ['read-file,execute', '/lib64/ld-linux-x86-64.so.2'],
		['read-file,execute', cli], ['read-file,write-file,truncate', '/dev/null'], ['read-file', '/dev/urandom'],
		...['ld.so.cache','resolv.conf','nsswitch.conf','hosts','localtime','passwd'].map(file => ['read-file', '/etc/' + file]),
		...(names.length ? [['read-file,execute', process.execPath], ['read-file', worker]] : [])
	];
	const env = { HOME:home, TMPDIR:root, XDG_CONFIG_HOME:join(home,'.config'), XDG_CACHE_HOME:join(home,'.cache'),
		PATH:'/usr/bin:/bin', LANG:'C.UTF-8' };
	for (const key of ['USER','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'])
		if (process.env[key]) env[key] = process.env[key];
	const child = spawn(setpriv, [
		'--no-new-privs', '--pdeathsig', 'TERM', '--landlock-access', 'fs:' + read + ',' + writeAccess + ',execute',
		...rules.filter(([,path]) => existsSync(path)).flatMap(([access, path]) => ['--landlock-rule', 'path-beneath:' + access + ':' + path]),
		'--', cli, 'acp', '--stdio', '--agent=' + agentName,
		'--cli_dir_name=../config/fish-cli', '--sandbox', '--disable-telemetry', '--log-file=' + log
	], { cwd, env, detached:true, stdio:['pipe','pipe','ignore'] });
	return { child, cwd, verifyAgent() {
		// agy 1.6.1 returns a successful session/new even when --agent was
		// missing. Check the private boot log *before* submitting any text.
		const boot = readFileSync(log, 'utf8');
		if (!boot.includes('ACP app data directory:') ||
			/Agent .*not found|session_handlers\.go.*falling back to default|Failed to load CLI settings/i.test(boot))
			throw failure();
	} };
}

function cleanup(child, root) {
	if (child?.pid) {
		try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
	}
	// A dying worker may still be creating a cache file. Retry cleanup off
	// the hot path and never let a filesystem failure crash the host.
	const options = { recursive:true, force:true };
	try { rmSync(root, options); }
	catch {
		rm(root, { ...options, maxRetries:4, retryDelay:100 }, error => {
			if (error) console.warn('[fish-soul] Antigravity 临时目录清理失败。');
		});
	}
}

function config(options, id) {
	const choice = options?.find(option => option?.id === id);
	if (!choice?.options?.some(option => option.value === choice.currentValue)) throw failure();
	return choice;
}

// At most one request is in flight. Untrusted stdout, RPC errors and CLI
// diagnostics must never be copied into receipts, logs or the fallback chat.
class Conversation {
	nextId = 0;
	buffer = '';
	constructor(identity, launchProcess, disconnected) {
		this.identity = identity;
		this.disconnected = disconnected;
		this.root = mkdtempSync('/tmp/fish-neon-');
		try {
			const workspace = prepare(this.root, identity);
			const { child, cwd, verifyAgent } = launchProcess({ ...identity, ...workspace });
			this.child = child;
			this.cwd = cwd;
			this.verifyAgent = verifyAgent;
			for (const source of [child, child.stdin, child.stdout]) source.on('error', () => this.stop());
			child.once('close', () => this.stop());
			child.stdout.setEncoding('utf8').on('data', data => {
				try {
					this.buffer += data;
					let end;
					while (!this.closed && (end = this.buffer.indexOf('\n')) >= 0) {
						const line = this.buffer.slice(0, end).trim();
						this.buffer = this.buffer.slice(end + 1);
						if (line) this.receive(JSON.parse(line));
					}
					if (this.buffer.length > 8 * 1024 * 1024) this.stop();
				} catch { this.stop(); }
			});
		} catch {
			this.stop(false);
			throw failure();
		}
	}

	stop(notify = true) {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.idle);
		this.pending?.reject(failure());
		cleanup(this.child, this.root);
		if (notify) this.disconnected(this);
	}

	cancel() {
		if (this.closed) return;
		this.stage = 'access';
		this.interrupted = true;
		if (this.pending?.method === 'session/prompt') this.send({ method:'session/cancel', params:{ sessionId:this.id } });
		this.stop();
	}

	send(message) {
		if (!this.closed) this.child.stdin.write(JSON.stringify({ jsonrpc:'2.0', ...message }) + '\n');
	}

	call(method, params) {
		if (this.pending || this.closed || !allowed(this.turn)) throw failure();
		return new Promise((resolve, reject) => {
			const id = ++this.nextId;
			this.pending = { id, method, resolve, reject };
			this.send({ id, method, params });
		});
	}

	isRelay(tool) {
		const input = tool?.rawInput;
		const server = input?.ServerName === 'fish-soul';
		const name = this.identity.names.includes(input?.ToolName);
		const eager = this.identity.names.some(n => {
			const qualified = 'mcp_fish-soul_' + n;
			return tool?.title === qualified || tool?.title === 'MCP Tool ' + qualified || tool?._meta?.toolName === qualified;
		});
		return (server && name) || eager;
	}

	receive(packet) {
		const { id, method, params, result, error } = packet;
		if (packet.jsonrpc !== '2.0') throw failure();
		if (this.turn && !allowed(this.turn)) return this.cancel();
		if (method && id != null) {
			this.tool = true;
			if (method === 'session/request_permission') {
				this.send({ id, result:{ outcome:{ outcome:'cancelled' } } });
			}
			else this.send({ id, error:{ code:-32601, message:'Unsupported' } });
			return;
		}
		if (!method) {
			if (!this.pending || id !== this.pending.id) throw failure();
			const pending = this.pending;
			this.pending = null;
			if (error || !result) {
				this.refused = refused(error);
				pending.reject(failure());
			}
			else pending.resolve(result);
			return;
		}
		if (method !== 'session/update' || !this.id || params?.sessionId !== this.id) return;
		const update = params.update;
		if (update.sessionUpdate === 'config_option_update' && this.ready) this.verifyModel(update.configOptions);
		if (this.pending?.method !== 'session/prompt') return;
		if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
			this.tool = true;
			if (this.isRelay(update)) this.relayCalls.add(update.toolCallId);
			if (!this.identity.names.length || ['read','edit','delete','move','switch_mode'].includes(update.kind) ||
				(update.kind === 'execute' && !this.relayCalls.has(update.toolCallId))) {
				return this.cancel();
			}
			// Do not send progress prose from before a tool to the owner.
			this.answer = '';
		}
		if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
			const text = update.content.text;
			if (typeof text !== 'string' || this.answer.length + text.length > 262144) throw failure();
			if (!text) return;
			this.output = true;
			this.answer += text;
			this.turn.onText?.(text);
		}
	}

	verifyModel(options) {
		if (config(options, 'model').currentValue !== this.identity.model ||
			config(options, 'thought_level').currentValue !== this.identity.effort ||
			config(options, 'mode').currentValue !== 'default') throw failure();
	}

	async open() {
		this.stage = 'initialize';
		const init = await this.call('initialize', { protocolVersion:1, clientCapabilities:{},
			clientInfo:{ name:'fish-soul', version:'1' } });
		if (init.protocolVersion !== 1) throw failure();
		this.images = init.agentCapabilities?.promptCapabilities?.image === true;
		this.stage = 'session/new';
		const session = await this.call('session/new', { cwd:this.cwd, mcpServers:this.identity.servers });
		if (!session.sessionId || typeof session.sessionId !== 'string') throw failure();
		this.id = session.sessionId;
		this.stage = 'agent';
		this.verifyAgent();
		this.stage = 'model';
		let options = session.configOptions;
		for (const [configId, value] of [['model',this.identity.model], ['thought_level',this.identity.effort], ['mode','default']]) {
			const entry = config(options, configId);
			if (entry.currentValue === value) continue;
			if (!entry.options.some(item => item.value === value)) throw failure();
			({ configOptions:options } = await this.call('session/set_config_option', { sessionId:this.id, configId, value }));
		}
		this.verifyModel(options);
		this.ready = true;
	}

	async chat(turn, { timeoutMs, idleMs }) {
		clearTimeout(this.idle);
		this.turn = turn;
		this.relayCalls = new Set();
		this.output = this.tool = this.interrupted = this.refused = false;
		this.answer = '';
		const cancel = () => this.cancel();
		const timer = setTimeout(() => this.stop(), timeoutMs);
		const check = setInterval(() => { if (!allowed(turn)) cancel(); }, 200);
		turn.signal?.addEventListener('abort', cancel, { once:true });
		let submitted = false;
		try {
			const fresh = !this.ready;
			if (fresh) await this.open();
			this.stage = 'access';
			const prompt = [];
			if (fresh && turn.introduction) prompt.push({ type:'text', text:turn.introduction + '\n\n' });
			prompt.push({ type:'text', text:turn.text });
			const content = turn.content ?? (turn.images ?? []).map(image => ({ type:'image', ...image }));
			for (const block of content) {
				if (block.type === 'image' && (!this.images || !block.data ||
					!['image/jpeg','image/webp','image/png'].includes(block.mimeType))) throw failure();
				prompt.push(block);
			}
			if (!allowed(turn) || this.closed) throw failure();
			submitted = true;
			this.stage = 'prompt';
			const result = await this.call('session/prompt', { sessionId:this.id, prompt });
			this.stage = 'output';
			if (this.closed || !allowed(turn) || result.stopReason !== 'end_turn' || !this.answer.trim()) throw failure();
			this.idle = setTimeout(() => this.stop(), idleMs);
			this.idle.unref();
			return { text:this.answer, model:this.identity.model };
		} catch {
			const error = failure(this.stage);
			if (!this.interrupted && !this.output && !this.tool && allowed(turn) &&
				(!submitted || this.refused || !this.identity.servers.length)) error.canFallback = true;
			this.stop();
			throw error;
		} finally {
			clearTimeout(timer);
			clearInterval(check);
			turn.signal?.removeEventListener('abort', cancel);
			this.turn = undefined;
			this.answer = '';
		}
	}
}

export function createAgyClient({ launchProcess = launch, onDisconnect, timeoutMs = 120000, idleMs = 900000 } = {}) {
	let current, busy = false;
	function disconnected(conversation) {
		if (current !== conversation) return;
		current = undefined;
		Promise.resolve().then(() => onDisconnect?.(conversation.identity.key)).catch(() => {});
	}
	return {
		async chat(turn) {
			const { key, persona, model = defaultAcpModel, effort = 'medium', mcpServers = [], toolNames = [] } = turn;
			if (busy || !allowed(turn) || !key || !persona?.trim() ||
				typeof model !== 'string' || !/^[a-z0-9._-]{2,80}$/i.test(model) ||
				!['low','medium','high','xhigh'].includes(effort)) throw failure();
			const identity = { key, persona, model, effort, names:[...toolNames], servers:checkedServers(mcpServers, toolNames) };
			busy = true;
			try {
				if (current && !isDeepStrictEqual(current.identity, identity)) {
					current.stop(current.identity.key !== key);
					current = undefined;
				}
				if (!current) {
					try { current = new Conversation(identity, launchProcess, disconnected); }
					catch {
						const error = failure('spawn');
						if (allowed(turn)) error.canFallback = true;
						throw error;
					}
				}
				return await current.chat(turn, { timeoutMs, idleMs });
			} finally { busy = false; }
		},
		close() {
			if (current) {
				current.interrupted = true;
				current.stop(false);
				current = undefined;
			}
		}
	};
}

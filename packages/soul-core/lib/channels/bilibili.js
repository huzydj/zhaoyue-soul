/**
 * bilibili.js —— B站网页接口客户端（扫码 / Cookie 登录、刷视频、私信收发）。
 *
 * 接口与签名参照 bilibili-API-collect（WBI 签名、web_im 私信、svr_sync 消息记录）。
 *  - 登录凭据只存在 $DSH_HOME/fish-soul/bili-auth.json（0600），不进设置文件、不回传前端；
 *  - msg_key 等大整数在 JSON.parse 前转成字符串，避免精度丢失；
 *  - Cookie 自动续期（扫码登录带 refresh_token，或粘贴 Cookie 时一起给 ac_time_value）：
 *    每天查一次 cookie/info，要刷新时按网页端流程 correspond → cookie/refresh → confirm/refresh；
 *  - 发图：先传 B站图床（/x/dynamic/feed/draw/upload_bfs），再发 msg_type=2 的图片私信。
 */
import { constants as cryptoConstants, createHash, publicEncrypt, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fishSoulDir } from '../storage/instance.js';

export { BiliChannel, normalizeBiliMessage } from './bili-inbox.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MIXIN_TAB = [
	46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
	33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
	61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
	36, 20, 34, 44, 52
];
const COOKIE_KEYS = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3', 'buvid4', 'b_nut'];
const WBI_TTL_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const NAME_TTL_MS = 24 * 3600_000;
const SPI_PATH = '/x/frontend/finger/spi';
const BUVID_RETRY_MS = 60_000;
/** 网页端 Cookie 刷新用的 RSA 公钥（bilibili-API-collect：cookie_refresh.md）。 */
const REFRESH_PUBKEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDLgd2OAkcGVtoE3ThUREbio0Eg
Uc/prcajMKXvkCKFCWhJYJcLkcM2DKKcSeFpD/j6Boy538YXnR6VhcuUJOhH2x71
nzPjfdTcqMz7djHum0qSZA0AyCBDABUqCrfNgCiJ00Ra7GmRj+YCK1NJEuewlb40
JNrRuoEUXpabUzGB8QIDAQAB
-----END PUBLIC KEY-----`;
const RENEW_CHECK_MS = 24 * 3600_000;
const RENEW_RETRY_MS = 3 * 3600_000;
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export const BILI_HOSTS = {
	api: 'https://api.bilibili.com',
	vc: 'https://api.vc.bilibili.com',
	passport: 'https://passport.bilibili.com',
	www: 'https://www.bilibili.com'
};

/** refresh_{毫秒时间戳} 用公钥做 RSA-OAEP（SHA-256）→ 小写十六进制，即 correspondPath。 */
export function correspondPath(ts = Date.now()) {
	const pem = process.env.FISH_SOUL_BILI_PUBKEY || REFRESH_PUBKEY; // 测试会用假公钥换掉它
	return publicEncrypt({ key: pem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(`refresh_${ts}`)).toString('hex');
}

/** Set-Cookie 头 → {名字: 值}。 */
function cookiesOf(res) {
	const out = {};
	const lines = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
	for (const line of lines) {
		const [pair] = String(line).split(';');
		const eq = pair.indexOf('=');
		if (eq > 0) out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
	}
	return out;
}

export function mixinKey(imgKey, subKey) {
	const orig = `${imgKey}${subKey}`;
	return MIXIN_TAB.map((n) => orig[n]).join('').slice(0, 32);
}

/** WBI 签名：返回带 wts / w_rid 的查询串。 */
export function wbiSign(params, key, wts = Math.round(Date.now() / 1000)) {
	const all = { ...params, wts };
	const query = Object.keys(all).sort().map((k) =>
		`${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`).join('&');
	return `${query}&w_rid=${createHash('md5').update(query + key).digest('hex')}`;
}

/** 大整数（msg_key 等）先转字符串再解析。 */
/** 弹幕 [{t, text}] → 按时间均匀抽 n 条文字（同样的话只留一条）。 */
export function sampleDanmaku(items, n = 12) {
	const seen = new Set();
	const uniq = [...items].sort((a, b) => a.t - b.t).filter((d) => { const k = d.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
	if (uniq.length <= n) return uniq.map((d) => d.text);
	const out = [];
	for (let i = 0; i < n; i++) out.push(uniq[Math.floor((i + 0.5) * uniq.length / n)].text);
	return out;
}

export function parseBiliJson(text) {
	return JSON.parse(String(text).replace(/("(?:msg_key|msg_seqno|talker_id|sender_uid|receiver_id|session_ts|ack_ts|top_ts)"\s*:\s*)(\d{16,})/g, '$1"$2"'));
}

const stemOf = (url) => String(url ?? '').slice(String(url).lastIndexOf('/') + 1, String(url).lastIndexOf('.'));

function errorOf(json, fallback) {
	return new Error(`${fallback}：${json?.code ?? '?'} ${json?.message ?? json?.msg ?? ''}`.trim());
}

function newRenewal() {
	return { checkedAt: 0, renewedAt: 0, error: '', pending: null };
}

export class BiliClient {
	/**
	 * @param {object} [opts]
	 * @param {(level: string, msg: string) => void} [opts.log]
	 * @param {typeof fetch} [opts.fetchImpl]
	 * @param {string} [opts.authPath]
	 */
	constructor({ log, fetchImpl, authPath } = {}) {
		this.log = log ?? (() => {});
		this.fetch = fetchImpl ?? ((...a) => fetch(...a));
		const mock = process.env.FISH_SOUL_BILI_MOCK;
		this.hosts = mock ? { api: mock, vc: mock, passport: mock, www: mock } : { ...BILI_HOSTS };
		this.authPath = authPath ?? join(fishSoulDir(), 'bili-auth.json');
		this.auth = this.loadAuth();
		this.wbi = { key: '', at: 0 };
		this.authInvalid = false;
		this.verifiedAt = 0;
		this.verifyFailed = false;
		this.authRevision = 0;
		this.names = new Map();
		this.deviceChecks = new WeakMap();
		this.renew = newRenewal();
	}

	// ───────────── 凭据 ─────────────

	loadAuth() {
		try {
			if (existsSync(this.authPath)) {
				const a = JSON.parse(readFileSync(this.authPath, 'utf8'));
				return { cookies: a.cookies ?? {}, uid: String(a.uid ?? a.cookies?.DedeUserID ?? ''), uname: String(a.uname ?? ''), refreshToken: a.refreshToken ?? '', devId: a.devId ?? '', savedAt: a.savedAt ?? 0, renewedAt: Number(a.renewedAt) || 0 };
			}
		} catch { /* 损坏视为未登录 */ }
		return { cookies: {}, uid: '', uname: '', refreshToken: '', devId: '', savedAt: 0 };
	}

	saveAuth(auth = this.auth) {
		mkdirSync(dirname(this.authPath), { recursive: true });
		const tmp = `${this.authPath}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify({ ...auth, savedAt: Date.now() }, null, 2), { flag: 'wx', mode: 0o600 });
			renameSync(tmp, this.authPath);
		} finally {
			rmSync(tmp, { force: true });
		}
	}

	get hasCredentials() {
		const c = this.auth.cookies;
		return Boolean(c.SESSDATA && c.bili_jct && (c.DedeUserID || this.auth.uid));
	}

	// Credentials alone do not prove the remote grant is still usable.
	get loggedIn() {
		return this.hasCredentials && !this.authInvalid && !!this.verifiedAt;
	}

	// Requests, verification and renewal all capture this.auth by identity.
	// Retain the saved grant across a channel stop, but detach in-flight work
	// from the next verification, even if the account did not change.
	resetVerification() {
		this.auth = { ...this.auth, cookies: { ...this.auth.cookies } };
		if (this.renew.pending) this.renew = newRenewal();
		this.setAuthorization('pending');
	}

	setAuthorization(state) {
		this.authRevision++;
		this.verifyFailed = state === 'network';
		if (state === 'invalid') this.authInvalid = true;
		if (state === 'verified' || state === 'pending') {
			this.authInvalid = false;
			this.verifiedAt = state === 'verified' ? Date.now() : 0;
		}
		if (state === 'invalid') this.onAuthInvalid?.();
		this.onAuthorizationChange?.();
	}

	get uid() {
		return String(this.auth.uid || this.auth.cookies.DedeUserID || '');
	}

	get devId() {
		if (!this.auth.devId) {
			this.auth.devId = randomUUID().toUpperCase();
			if (this.hasCredentials) this.saveAuth();
		}
		return this.auth.devId;
	}

	cookieHeader(cookies = this.auth.cookies) {
		return Object.entries(cookies).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${v}`).join('; ');
	}

	logout() {
		const devId = this.auth.devId;
		this.auth = { cookies: {}, uid: '', uname: '', refreshToken: '', devId, savedAt: 0 };
		this.renew = newRenewal();
		this.setAuthorization('pending');
		rmSync(this.authPath, { force: true });
	}

	// ───────────── HTTP ─────────────

	async raw(url, { method = 'GET', body, referer = 'https://www.bilibili.com/', headers = {}, cookies } = {}) {
		const h = { 'User-Agent': UA, Referer: referer, Accept: 'application/json, text/plain, */*', ...headers };
		const cookie = this.cookieHeader(cookies);
		if (cookie !== '') h.Cookie = cookie;
		// FormData（传图）让 fetch 自己带 multipart 边界
		if (body !== undefined && !(body instanceof FormData) && !('Content-Type' in h)) h['Content-Type'] = 'application/x-www-form-urlencoded';
		return await this.fetch(url, { method, headers: h, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	}

	/**
	 * @param {'api'|'vc'|'passport'} host
	 * @param {string} path
	 * @param {{params?: object, form?: object, json?: object, wbi?: boolean, referer?: string, allowCodes?: number[]}} [opts]
	 */
	async call(host, path, { params, form, json: jsonBody, wbi = false, referer, allowCodes = [], checkDelivery, cookies } = {}) {
		const auth = this.auth;
		// 没有 buvid3 的请求会被风控直接 412，先领一个设备标识（只放内存，登录时随凭据落盘）
		if (!cookies && host !== 'passport' && path !== SPI_PATH && !auth.cookies.buvid3) {
			await this.ensureBuvid();
			if (auth !== this.auth) throw new Error('B站登录状态已变更');
		}
		let query = '';
		if (params !== undefined) {
			query = wbi ? wbiSign(params, await this.wbiKey()) : new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
		} else if (wbi) {
			query = wbiSign({}, await this.wbiKey());
		}
		const url = `${this.hosts[host]}${path}${query ? `?${query}` : ''}`;
		const body = jsonBody !== undefined ? JSON.stringify(jsonBody)
			: form === undefined ? undefined : new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)])).toString();
		const ref = referer ?? (host === 'vc' ? 'https://message.bilibili.com/' : 'https://www.bilibili.com/');
		checkDelivery?.();
		if (auth !== this.auth) throw new Error('B站登录状态已变更');
		const res = await this.raw(url, {
			cookies,
			method: body === undefined ? 'GET' : 'POST',
			body,
			referer: ref,
			headers: {
				...(host === 'vc' ? { Origin: 'https://message.bilibili.com' } : referer && body !== undefined ? { Origin: new URL(referer).origin } : {}),
				...(jsonBody !== undefined ? { 'Content-Type': 'application/json' } : {})
			}
		});
		const text = await res.text();
		let json;
		try { json = parseBiliJson(text); } catch {
			throw new Error(`B站接口 ${path}：HTTP ${res.status}${res.status === 412 ? '（触发了风控，过会儿再试）' : '（返回的不是 JSON）'}`);
		}
		if (json?.code === -101 && !cookies && auth === this.auth && this.hasCredentials) {
			this.setAuthorization('invalid');
			this.log('warn', '[fish-soul] B站登录已失效，需要重新扫码');
		}
		if (json?.code !== 0 && !allowCodes.includes(json?.code)) throw errorOf(json, `B站接口 ${path}`);
		return json;
	}

	async ensureBuvid() {
		const auth = this.auth;
		if (auth.cookies.buvid3) return;
		// 仅同一轮登录共用领取请求和失败冷却。旧请求不影响重启或换号后的检查。
		const check = this.deviceChecks.get(auth) ?? {};
		if (check.failedAt && Date.now() - check.failedAt < BUVID_RETRY_MS) return;
		this.deviceChecks.set(auth, check);
		check.pending ??= (async () => {
			try {
				const json = await this.call('api', SPI_PATH);
				if (auth !== this.auth) return;
				if (!json.data?.b_3) throw new Error('没给 b_3');
				auth.cookies.buvid3 = String(json.data.b_3);
				auth.cookies.buvid4 = encodeURIComponent(String(json.data.b_4 ?? ''));
			} catch (error) {
				if (auth !== this.auth) return;
				check.failedAt = Date.now();
				this.log('warn', `[fish-soul] 取 buvid 失败（不影响登录）：${String(error instanceof Error ? error.message : error)}`);
			} finally {
				check.pending = null;
			}
		})();
		await check.pending;
	}

	/** nav：登录态 + WBI 密钥。未登录时 code=-101 但 wbi_img 照给。 */
	async nav(cookies) {
		const json = await this.call('api', '/x/web-interface/nav', { allowCodes: [-101], cookies });
		const img = json.data?.wbi_img;
		if (img?.img_url && img?.sub_url) this.wbi = { key: mixinKey(stemOf(img.img_url), stemOf(img.sub_url)), at: Date.now() };
		return json.data ?? {};
	}

	async wbiKey() {
		if (this.wbi.key !== '' && Date.now() - this.wbi.at < WBI_TTL_MS) return this.wbi.key;
		await this.nav();
		if (this.wbi.key === '') throw new Error('拿不到 B站 WBI 签名密钥');
		return this.wbi.key;
	}

	// ───────────── 登录 ─────────────

	async qrStart() {
		const json = await this.call('passport', '/x/passport-login/web/qrcode/generate');
		return { url: String(json.data?.url ?? ''), key: String(json.data?.qrcode_key ?? '') };
	}

	/** @returns {Promise<{status: 'waiting'|'scanned'|'expired'|'ok', uname?: string, uid?: string}>} */
	async qrPoll(key, current = () => true) {
		const auth = this.auth;
		const url = `${this.hosts.passport}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`;
		const res = await this.raw(url, { referer: 'https://passport.bilibili.com/login' });
		const json = parseBiliJson(await res.text());
		if (!current() || auth !== this.auth) return { status: 'expired' };
		const code = Number(json.data?.code ?? json.code);
		if (code === 86101) return { status: 'waiting' };
		if (code === 86090) return { status: 'scanned' };
		if (code === 86038) return { status: 'expired' };
		if (code !== 0) throw errorOf(json.data ?? json, '扫码登录');
		const cookies = cookiesOf(res);
		try {
			const q = new URL(String(json.data?.url ?? '')).searchParams;
			for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5']) {
				if (!cookies[k] && q.get(k)) cookies[k] = encodeURIComponent(q.get(k));
			}
		} catch { /* url 不完整就只靠 Set-Cookie */ }
		if (!cookies.SESSDATA || !cookies.bili_jct) throw new Error('扫码成功了，但没拿到登录 Cookie');
		if (!await this.adoptCookies(cookies, String(json.data?.refresh_token ?? ''), current)) return { status: 'expired' };
		return { status: 'ok', uname: this.auth.uname, uid: this.uid };
	}

	/**
	 * 手动粘贴 Cookie 登录（"SESSDATA=…; bili_jct=…; DedeUserID=…"）。
	 * acTimeValue 是网页 localStorage 里的 ac_time_value（即 refresh_token），给了才能自动续期；
	 * 也可以直接写在 Cookie 文本里（ac_time_value=…）。
	 */
	async loginWithCookie(text, acTimeValue = '', current = () => true) {
		const cookies = {};
		let token = String(acTimeValue ?? '').trim();
		for (const part of String(text ?? '').split(/;\s*/)) {
			const eq = part.indexOf('=');
			if (eq <= 0) continue;
			const k = part.slice(0, eq).trim();
			if (COOKIE_KEYS.includes(k)) cookies[k] = part.slice(eq + 1).trim();
			else if (k === 'ac_time_value' && token === '') token = part.slice(eq + 1).trim();
		}
		if (!cookies.SESSDATA || !cookies.bili_jct) throw new Error('至少要有 SESSDATA 和 bili_jct');
		if (token !== '' && !/^[0-9A-Za-z]{16,128}$/.test(token)) throw new Error('ac_time_value 的格式不对（应该是一串十六进制）');
		if (!await this.adoptCookies(cookies, token, current)) throw new Error('登录请求已失效');
		return { uname: this.auth.uname, uid: this.uid, canRenew: token !== '' };
	}

	get canRenew() {
		return this.hasCredentials && /^[0-9A-Za-z]{16,128}$/.test(String(this.auth.refreshToken ?? ''));
	}

	renewStatus() {
		return { canRenew: this.canRenew, renewedAt: this.auth.renewedAt || this.renew.renewedAt, renewCheckedAt: this.renew.checkedAt, renewError: this.renew.error };
	}

	/**
	 * 需要的话刷新 Cookie。返回 'renewed' | 'fresh'（不用刷） | 'skipped'（没有 refresh_token / 未到时间）。
	 * 出错抛异常（renew.error 记下原因）。force：不查 cookie/info 直接刷。
	 */
	async maybeRenew({ force = false, due = false } = {}) {
		if (!this.canRenew) return 'skipped';
		const renew = this.renew;
		if (!force && !due && Date.now() - renew.checkedAt < (renew.error ? RENEW_RETRY_MS : RENEW_CHECK_MS)) return 'skipped';
		renew.pending ??= (async () => {
			renew.checkedAt = Date.now();
			try {
				const result = await this.renewNow(force);
				renew.error = '';
				return result;
			} catch (error) {
				renew.error = String(error instanceof Error ? error.message : error);
				throw error;
			} finally {
				renew.pending = null;
			}
		})();
		return await renew.pending;
	}

	async renewNow(force) {
		const auth = this.auth;
		const csrf = auth.cookies.bili_jct ?? '';
		let ts = Date.now();
		if (!force) {
			const info = await this.call('passport', '/x/passport-login/web/cookie/info', { params: { csrf }, allowCodes: [-101] });
			if (this.auth !== auth) return 'skipped';
			// -101：Cookie 已经彻底失效，照样拿 refresh_token 试一次
			if (info.code === 0 && info.data?.refresh !== true) return 'fresh';
			if (Number(info.data?.timestamp) > 0) ts = Number(info.data.timestamp);
		}
		const path = correspondPath(ts);
		const page = await this.raw(`${this.hosts.www}/correspond/1/${path}`, { headers: { Accept: 'text/html,*/*' } });
		const html = await page.text();
		if (this.auth !== auth) return 'skipped';
		const refreshCsrf = (html.match(/<div\s+id="1-name"\s*>([^<]+)<\/div>/) ?? [])[1]?.trim() ?? '';
		if (refreshCsrf === '') throw new Error(`拿不到 refresh_csrf（HTTP ${page.status}）`);
		const oldToken = this.auth.refreshToken;
		const res = await this.raw(`${this.hosts.passport}/x/passport-login/web/cookie/refresh`, {
			method: 'POST',
			body: new URLSearchParams({ csrf, refresh_csrf: refreshCsrf, source: 'main_web', refresh_token: oldToken }).toString(),
			referer: 'https://www.bilibili.com/'
		});
		const json = parseBiliJson(await res.text());
		if (this.auth !== auth) return 'skipped';
		if (json?.code === -101) this.setAuthorization('invalid');
		if (json?.code !== 0) throw errorOf(json, '刷新 B站 Cookie');
		const fresh = cookiesOf(res);
		if (!fresh.SESSDATA || !fresh.bili_jct) throw new Error('刷新成功但没拿到新 Cookie');
		const newToken = String(json.data?.refresh_token ?? '');
		const cookies = { ...this.auth.cookies };
		for (const k of COOKIE_KEYS) if (fresh[k]) cookies[k] = fresh[k];
		const renewed = { ...auth, cookies, refreshToken: newToken || oldToken, renewedAt: Date.now() };
		this.saveAuth(renewed);
		this.auth = renewed;
		this.setAuthorization('pending');
		// 确认更新：用新 Cookie + 旧 refresh_token 让旧 token 作废（失败不影响新 Cookie 使用）
		try {
			await this.call('passport', '/x/passport-login/web/confirm/refresh', { form: { csrf: cookies.bili_jct, refresh_token: oldToken } });
		} catch (error) {
			this.log('warn', `[fish-soul] B站 Cookie 已刷新，确认旧 token 作废失败：${String(error instanceof Error ? error.message : error)}`);
		}
		if (this.auth !== renewed) return 'skipped';
		this.renew.renewedAt = Date.now();
		this.log('info', '[fish-soul] B站 Cookie 已自动续期');
		await this.verify();
		return this.auth === renewed ? 'renewed' : 'skipped';
	}

	async adoptCookies(cookies, refreshToken, current = () => true) {
		// Probe with private candidate cookies. Concurrent DM requests continue
		// using the signed-in account, even if this login fails or is superseded.
		const prev = this.auth;
		const candidate = { cookies: {}, refreshToken, devId: prev.devId, savedAt: 0 };
		for (const k of COOKIE_KEYS) if (cookies[k]) candidate.cookies[k] = cookies[k];
		if (!candidate.cookies.buvid3) await this.ensureBuvid();
		if (this.auth !== prev || !current()) return false;
		for (const k of ['buvid3', 'buvid4']) if (!candidate.cookies[k] && prev.cookies[k]) candidate.cookies[k] = prev.cookies[k];
		const nav = await this.nav(candidate.cookies);
		if (this.auth !== prev || !current()) return false;
		if (nav.isLogin !== true) throw new Error('B站说这个登录无效（Cookie 过期或不完整）');
		candidate.uid = String(nav.mid ?? candidate.cookies.DedeUserID ?? '');
		candidate.uname = String(nav.uname ?? '');
		this.saveAuth(candidate);
		this.auth = candidate;
		this.renew = newRenewal();
		this.setAuthorization('verified');
		return true;
	}

	/** 启动 / 设置页查看时校验一下登录态（失败不抛）。 */
	async verify() {
		if (!this.hasCredentials) return false;
		const auth = this.auth, revision = this.authRevision;
		try {
			const nav = await this.nav();
			// A late response must not clear a newer rejection, or invalidate
			// a different set of cookies (including a login on the same UID).
			if (this.auth !== auth || revision !== this.authRevision) return false;
			this.setAuthorization(nav.isLogin === true ? 'verified' : nav.isLogin === false ? 'invalid' : 'network');
			if (this.loggedIn && nav.uname && nav.uname !== this.auth.uname) { this.auth.uname = String(nav.uname); this.saveAuth(); }
			return nav.isLogin === true;
		} catch {
			if (this.auth === auth && revision === this.authRevision) this.setAuthorization('network');
			return false;
		}
	}

	// ───────────── 刷视频 ─────────────

	async recommend(ps = 10) {
		const idx = 1 + Math.floor(Math.random() * 8);
		const json = await this.call('api', '/x/web-interface/wbi/index/top/feed/rcmd', {
			wbi: true, params: { ps, fresh_type: 4, fresh_idx: idx, fresh_idx_1h: idx, brush: idx, feed_version: 'V8', web_location: 1430650 }
		});
		return (json.data?.item ?? []).filter((i) => i.goto === 'av' && i.bvid).map((i) => ({
			bvid: String(i.bvid), aid: String(i.id ?? ''), cid: String(i.cid ?? ''), title: String(i.title ?? ''),
			owner: String(i.owner?.name ?? ''), source: 'recommend'
		}));
	}

	async followingVideos() {
		if (!this.loggedIn) return [];
		const json = await this.call('api', '/x/polymer/web-dynamic/v1/feed/all', {
			params: { type: 'video', page: 1, timezone_offset: -480, features: 'itemOpusStyle' }
		});
		const out = [];
		for (const it of json.data?.items ?? []) {
			const arc = it?.modules?.module_dynamic?.major?.archive;
			if (!arc?.bvid) continue;
			out.push({ bvid: String(arc.bvid), aid: String(arc.aid ?? ''), cid: '', title: String(arc.title ?? ''), owner: String(it.modules?.module_author?.name ?? ''), source: 'following' });
		}
		return out;
	}

	async popular(ps = 10) {
		const json = await this.call('api', '/x/web-interface/popular', { params: { ps, pn: 1 } });
		return (json.data?.list ?? []).filter((i) => i.bvid).map((i) => ({
			bvid: String(i.bvid), aid: String(i.aid ?? ''), cid: String(i.cid ?? ''), title: String(i.title ?? ''), owner: String(i.owner?.name ?? ''), source: 'popular'
		}));
	}

	/** 站内搜视频（只读）。搜索结果标题带 <em> 高亮，这里把标签去掉。 */
	async search(keyword, ps = 8) {
		const q = String(keyword ?? '').trim();
		if (q === '') return [];
		const json = await this.call('api', '/x/web-interface/wbi/search/type', {
			wbi: true, params: { search_type: 'video', keyword: q, page: 1, page_size: ps }
		});
		const strip = (s) => String(s ?? '')
			.replace(/<[^>]*>/g, '')
			.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
			.replace(/\s+/g, ' ').trim();
		return (json.data?.result ?? []).filter((i) => i.bvid).map((i) => ({
			bvid: String(i.bvid), aid: String(i.aid ?? ''), cid: '',
			title: strip(i.title), owner: String(i.author ?? ''), source: 'search'
		}));
	}

	async view(bvid) {
		const json = await this.call('api', '/x/web-interface/view', { params: { bvid } });
		const d = json.data ?? {};
		return {
			bvid: String(d.bvid ?? bvid), aid: String(d.aid ?? ''), cid: String(d.cid ?? d.pages?.[0]?.cid ?? ''),
			title: String(d.title ?? ''), desc: String(d.desc ?? ''), tname: String(d.tname ?? ''),
			owner: String(d.owner?.name ?? ''), duration: Number(d.duration ?? 0), views: Number(d.stat?.view ?? 0)
		};
	}

	/** 评论区给的 oid 是 aid，这里换回 bvid（@ 她时读视频要用）。 */
	async viewByAid(aid) {
		const json = await this.call('api', '/x/web-interface/view', { params: { aid } });
		const d = json.data ?? {};
		return {
			bvid: String(d.bvid ?? ''), aid: String(d.aid ?? aid), cid: String(d.cid ?? d.pages?.[0]?.cid ?? ''),
			title: String(d.title ?? ''), desc: String(d.desc ?? ''), tname: String(d.tname ?? '')
		};
	}

	async subtitleText(bvid, cid, maxChars = 1200) {
		if (!cid) return '';
		const json = await this.call('api', '/x/player/wbi/v2', { wbi: true, params: { bvid, cid } });
		const subs = json.data?.subtitle?.subtitles ?? [];
		const pick = subs.find((s) => /^(ai-)?zh/i.test(String(s.lan ?? ''))) ?? subs[0];
		if (!pick?.subtitle_url) return '';
		const url = String(pick.subtitle_url).startsWith('//') ? `https:${pick.subtitle_url}` : String(pick.subtitle_url);
		const res = await this.raw(url);
		const body = (await res.json())?.body ?? [];
		return body.map((b) => String(b.content ?? '')).join('，').slice(0, maxChars);
	}

	/**
	 * 视频评论列表（给"回一条别人的评论"用）：带 rpid / 作者 / 内容，按热度取前 n 条。
	 */
	async commentList(aid, n = 10) {
		if (!aid) return [];
		const json = await this.call('api', '/x/v2/reply/wbi/main', { wbi: true, params: { type: 1, oid: aid, mode: 3, ps: 20 } });
		return (json.data?.replies ?? [])
			.map((r) => ({
				rpid: String(r?.rpid ?? ''),
				mid: String(r?.mid ?? ''),
				name: String(r?.member?.uname ?? '').slice(0, 20),
				content: String(r?.content?.message ?? '').replace(/\s+/g, ' ').slice(0, 120),
				like: Number(r?.like ?? 0)
			}))
			.filter((x) => x.rpid && x.mid && x.content !== '')
			.slice(0, n);
	}

	async hotComments(aid, n = 3) {
		if (!aid) return [];
		const json = await this.call('api', '/x/v2/reply/wbi/main', { wbi: true, params: { type: 1, oid: aid, mode: 3, ps: 5 } });
		return (json.data?.replies ?? []).map((r) => String(r?.content?.message ?? '').replace(/\s+/g, ' ').slice(0, 80)).filter(Boolean).slice(0, n);
	}

	async like(aid) {
		await this.call('api', '/x/web-interface/archive/like', { form: { aid, like: 1, csrf: this.auth.cookies.bili_jct ?? '' } });
	}

	/** 自己的默认收藏夹 id（第一次查完记在内存里）。 */
	async defaultFavFolder() {
		if (!this.uid) throw new Error('B站没登录');
		if (this.favFolder?.uid === this.uid) return this.favFolder.id;
		const json = await this.call('api', '/x/v3/fav/folder/created/list-all', { params: { up_mid: this.uid, type: 2 } });
		const list = json.data?.list ?? [];
		// 默认收藏夹 attr 的二进制最低位是 0（官方没写死顺序，找不到就用第一个）
		const pick = list.find((f) => (Number(f?.attr) & 1) === 0) ?? list[0];
		if (!pick?.id) throw new Error('没找到收藏夹');
		this.favFolder = { uid: this.uid, id: String(pick.id) };
		return this.favFolder.id;
	}

	/** 收藏到默认收藏夹。 */
	async favorite(aid) {
		const folder = await this.defaultFavFolder();
		await this.call('api', '/x/v3/fav/resource/deal', {
			form: { rid: aid, type: 2, add_media_ids: folder, del_media_ids: '', csrf: this.auth.cookies.bili_jct ?? '' },
			referer: `https://www.bilibili.com/video/av${aid}`
		});
	}

	/**
	 * 弹幕抽样（按出现时间均匀取 n 条，去重、去太短的）。接口返回 deflate 压过的 XML，fetch 一般会自己解；
	 * 解不开 / 没弹幕就返回 []，不影响看视频。
	 */
	async danmaku(cid, n = 12) {
		return sampleDanmaku(await this.timedDanmaku(cid), n);
	}

	/** 保留弹幕的原始视频秒数，供分享链接与分镜对齐。 */
	async timedDanmaku(cid) {
		if (!cid) return [];
		const res = await this.raw(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`);
		if (!res.ok) return [];
		const xml = await res.text();
		const items = [];
		const re = /<d p="([\d.]+)[^"]*">([^<]*)<\/d>/g;
		let m;
		while ((m = re.exec(xml)) !== null && items.length < 3000) {
			const text = m[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
			if (text.length >= 2) items.push({ t: Number(m[1]) || 0, text: text.slice(0, 40) });
		}
		return items;
	}

	// ───────────── 自己发动态 / 回评论（v0.10）─────────────

	/** 发一条纯文字动态，返回动态 id。 */
	async createDynamic(text) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		const content = String(text ?? '').trim();
		if (content === '') throw new Error('动态内容是空的');
		const json = await this.call('api', '/x/dynamic/feed/create/dyn', {
			params: { platform: 'web', csrf },
			referer: 'https://t.bilibili.com/',
			json: {
				dyn_req: {
					content: { contents: [{ raw_text: content, type: 1, biz_id: '' }] },
					scene: 1,
					attach_card: null,
					upload_id: `${this.uid || '0'}_${Math.floor(Date.now() / 1000)}_${Math.floor(1000 + Math.random() * 9000)}`,
					meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } }
				}
			}
		});
		const id = String(json.data?.dyn_id_str ?? json.data?.dyn_id ?? '');
		if (id === '') throw new Error('B站没返回动态 id（可能被风控拦了）');
		return id;
	}

	/**
	 * "回复我的"消息（新的在前）。归一化成 {id, mid, name, type, oid, rpid, root, title, content, target, time, uri}。
	 * type：评论区类型（1 视频 / 11 图文动态 / 17 文字动态）；rpid 是对方这条评论的 id。
	 */
	async replyFeed() {
		const json = await this.call('api', '/x/msgfeed/reply', { params: { platform: 'web', build: 0, mobi_app: 'web' }, referer: 'https://message.bilibili.com/' });
		return (json.data?.items ?? []).map((it) => {
			const x = it?.item ?? {};
			return {
				id: String(it?.id ?? ''),
				mid: String(it?.user?.mid ?? ''),
				name: String(it?.user?.nickname ?? ''),
				type: Number(x.business_id ?? 0),
				oid: String(x.subject_id ?? ''),
				rpid: String(x.source_id ?? ''),
				root: String(x.root_id && String(x.root_id) !== '0' ? x.root_id : x.source_id ?? ''),
				title: String(x.title ?? ''),
				content: String(x.source_content ?? ''),
				target: String(x.target_reply_content ?? x.root_reply_content ?? ''),
				time: Number(it?.reply_time ?? 0),
				uri: String(x.uri ?? '')
			};
		}).filter((r) => r.id !== '' && r.oid !== '' && r.rpid !== '' && r.type > 0);
	}

	/**
	 * "@我的"消息（新的在前），归一化成和 replyFeed 一样的结构，id 加 "at:" 前缀免得和"回复我的"撞号。
	 * 只留评论区里的 @（item.type === 'reply'）：动态正文里的 @ 没有可回的那条评论。
	 */
	async atFeed() {
		const json = await this.call('api', '/x/msgfeed/at', { params: { platform: 'web', build: 0, mobi_app: 'web' }, referer: 'https://message.bilibili.com/' });
		const list = (json.data?.items ?? []).map((it) => {
			const x = it?.item ?? {};
			return {
				id: it?.id === undefined || it?.id === null ? '' : `at:${it.id}`,
				kind: 'at',
				mid: String(it?.user?.mid ?? ''),
				name: String(it?.user?.nickname ?? ''),
				type: Number(x.business_id ?? 0),
				oid: String(x.subject_id ?? ''),
				rpid: String(x.source_id ?? ''),
				root: String(x.root_id && String(x.root_id) !== '0' ? x.root_id : x.source_id ?? ''),
				// 他是「回复某条评论」时 @ 她的吗？target_id 指向被回复的那条（0 = 顶层新评论）
				targetId: String(x.target_id ?? '0'),
				title: String(x.title ?? ''),
				content: String(x.source_content ?? ''),
				target: '',
				time: Number(it?.at_time ?? 0),
				uri: String(x.uri ?? ''),
				isComment: String(x.type ?? '') === 'reply'
			};
		}).filter((r) => r.id !== '' && r.isComment && r.oid !== '' && r.rpid !== '' && r.type > 0);
		// 「回复某条评论 + @ 她」时，把她被回的那条原文也带上（顶层 @ 没有这条，跳过）
		for (const it of list) {
			if (it.targetId === '' || it.targetId === '0' || it.targetId === it.rpid) continue;
			const text = await this.commentText({ type: it.type, oid: it.oid, root: it.root, rpid: it.targetId });
			if (text !== '') it.target = text;
		}
		return list;
	}

	/** 取一条评论的原文（被 @ 时用来还原"他回的是谁"），拿不到返回空串。 */
	async commentText({ type, oid, root, rpid }) {
		const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
		const want = (r) => (r && String(r.rpid) === String(rpid) ? flat(`${r?.member?.uname ?? ''}：${r?.content?.message ?? ''}`) : '');
		try {
			for (const pn of [1, 2]) {
				const json = await this.call('api', '/x/v2/reply/reply', {
					params: { type, oid, root, ps: 50, pn },
					referer: 'https://www.bilibili.com/'
				});
				const data = json?.data ?? {};
				const hitRoot = want(data.root);
				if (hitRoot !== '') return hitRoot;
				for (const r of data.replies ?? []) {
					const hit = want(r);
					if (hit !== '') return hit;
				}
				if ((data.replies ?? []).length < 50) break;
			}
		} catch { /* 拿不到就当没有 */ }
		return '';
	}

	/** 在评论区回复一条评论（root = 楼主评论，parent = 要回的那条）。返回新评论 id。 */
	async replyComment({ type, oid, root, parent, message }, checkDelivery) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		const json = await this.call('api', '/x/v2/reply/add', {
			checkDelivery,
			form: { type, oid, root, parent, message: String(message ?? '').slice(0, 1000), plat: 1, csrf },
			referer: 'https://www.bilibili.com/'
		});
		return String(json.data?.rpid_str ?? json.data?.rpid ?? '');
	}

	/** b23.tv 短链 → BV 号（拿不到返回 ''）。 */
	async resolveShort(url) {
		try {
			const res = await this.fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000) });
			const loc = res.headers.get('location') ?? '';
			return (loc.match(/BV[0-9A-Za-z]{10}/) ?? [''])[0];
		} catch {
			return '';
		}
	}

	// ───────────── 私信 ─────────────

	async newSessions(beginTsUs) {
		const json = await this.call('vc', '/session_svr/v1/session_svr/new_sessions', { params: { begin_ts: beginTsUs, build: 0, mobi_app: 'web' } });
		return json.data?.session_list ?? [];
	}

	async fetchMessages(talkerId, beginSeqno, size = 20) {
		const json = await this.call('vc', '/svr_sync/v1/svr_sync/fetch_session_msgs', {
			params: { talker_id: talkerId, session_type: 1, size, begin_seqno: beginSeqno, build: 0, mobi_app: 'web' }
		});
		return json.data?.messages ?? [];
	}

	async updateAck(talkerId, seqno) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		await this.call('vc', '/session_svr/v1/session_svr/update_ack', {
			form: { talker_id: talkerId, session_type: 1, ack_seqno: seqno, csrf_token: csrf, csrf, build: 0, mobi_app: 'web' }
		});
	}

	async sendText(receiverId, text, checkDelivery, onWaiting) {
		// The message is still cancellable while preparing the signed request.
		onWaiting?.(true);
		return await this.sendMsg(receiverId, 1, { content: text }, () => {
			checkDelivery?.();
			onWaiting?.(false);
		});
	}

	/**
	 * 上传一张图到 B站图床（动态图床，私信图片也用它）。
	 * @param {Buffer} bytes png / jpg / gif
	 * @param {string} [type] 'png'|'jpeg'|'gif'
	 * @returns {Promise<{url: string, width: number, height: number, size: number}>}
	 */
	async uploadImage(bytes, type = 'png', checkDelivery) {
		if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('图片是空的');
		if (bytes.length > IMAGE_MAX_BYTES) throw new Error('图片太大');
		const auth = this.auth;
		if (!auth.cookies.buvid3) await this.ensureBuvid();
		if (auth !== this.auth) throw new Error('B站登录状态已变更');
		const mime = type === 'jpeg' || type === 'jpg' ? 'image/jpeg' : type === 'gif' ? 'image/gif' : 'image/png';
		const fd = new FormData();
		fd.append('file_up', new Blob([bytes], { type: mime }), `image.${type === 'jpeg' ? 'jpg' : type}`);
		fd.append('category', 'daily');
		fd.append('csrf', this.auth.cookies.bili_jct ?? '');
		checkDelivery?.();
		if (auth !== this.auth) throw new Error('B站登录状态已变更');
		const res = await this.raw(`${this.hosts.api}/x/dynamic/feed/draw/upload_bfs`, { method: 'POST', body: fd, referer: 'https://message.bilibili.com/', headers: { Origin: 'https://message.bilibili.com' } });
		let json;
		try { json = parseBiliJson(await res.text()); } catch { throw new Error(`B站图床：HTTP ${res.status}`); }
		if (json?.code === -101 && auth === this.auth && this.hasCredentials) this.setAuthorization('invalid');
		if (json?.code !== 0 || !json.data?.image_url) throw errorOf(json, 'B站图床');
		return {
			url: String(json.data.image_url),
			width: Number(json.data.image_width) || 0,
			height: Number(json.data.image_height) || 0,
			size: Number(json.data.img_size) || Math.round(bytes.length / 1024)
		};
	}

	/** 发一张已经上传好的图（msg_type=2）。 */
	async sendImageMsg(receiverId, img, type = 'png', checkDelivery) {
		return await this.sendMsg(receiverId, 2, {
			url: img.url,
			height: img.height,
			width: img.width,
			imageType: type === 'jpeg' ? 'jpeg' : type,
			original: 1,
			size: img.size
		}, checkDelivery);
	}

	async sendMsg(receiverId, msgType, content, checkDelivery) {
		const csrf = this.auth.cookies.bili_jct ?? '';
		const devId = this.devId;
		const json = await this.call('vc', '/web_im/v1/web_im/send_msg', {
			wbi: true, checkDelivery,
			params: { w_sender_uid: this.uid, w_receiver_id: receiverId, w_dev_id: devId },
			form: {
				'msg[sender_uid]': this.uid,
				'msg[receiver_id]': receiverId,
				'msg[receiver_type]': 1,
				'msg[msg_type]': msgType,
				'msg[msg_status]': 0,
				'msg[dev_id]': devId,
				'msg[timestamp]': Math.floor(Date.now() / 1000),
				'msg[new_face_version]': 1,
				'msg[content]': JSON.stringify(content),
				csrf_token: csrf,
				csrf,
				build: 0,
				mobi_app: 'web'
			}
		});
		return String(json.data?.msg_key ?? '');
	}

	/** 我和对方的关注关系。 */
	async relation(mid) {
		const json = await this.call('api', '/x/web-interface/relation', { params: { mid } });
		const rel = Number(json.data?.relation?.attribute ?? 0);
		const be = Number(json.data?.be_relation?.attribute ?? 0);
		const following = rel === 2 || rel === 6;
		const followedBy = be === 2 || be === 6;
		return { following, followedBy, mutual: rel === 6 || (following && followedBy) };
	}

	async userName(mid) {
		const hit = this.names.get(String(mid));
		if (hit !== undefined && Date.now() - hit.at < NAME_TTL_MS) return hit.name;
		let name = '';
		try {
			const json = await this.call('api', '/x/web-interface/card', { params: { mid } });
			name = String(json.data?.card?.name ?? '');
		} catch { /* 取不到就用 UID */ }
		this.names.set(String(mid), { name, at: Date.now() });
		return name;
	}
}

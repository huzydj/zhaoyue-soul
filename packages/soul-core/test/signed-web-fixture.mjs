import assert from 'node:assert/strict';
import { join } from 'node:path';
import { importDshPackage } from '../../shared/hostdeps.mjs';

// Run the host's actual credential exchange against a disposable profile, without sockets.
export async function signedWebHost(root, dir) {
	const host = '127.0.0.1:3080';
	let route;
	root.provide('webServer', {
		host: '127.0.0.1', protocol: 'http:',
		register(value) {
			if (value.path === '/api/plugins/fish-soul') route = value;
			return () => {};
		}
	});
	if (!root.get('credentials')) {
		await root.plugin((await importDshPackage('dsh-credentials-local')).default, { path: join(dir, 'test.yaml') });
	}
	await root.plugin(await importDshPackage('dsh-client-connection'), {});
	await root.plugin(await importDshPackage('dsh-host-authentication-token'), {});
	const entries = [];
	root.emit(root.webServer, 'webserver/entry-url', 'http://' + host + '/', entries);
	const url = new URL(entries.find(entry => entry.label === 'dsh web').url);
	let cookie;
	const req = { method: 'GET', url: '/' + url.search, headers: { host } };
	await root.waterfall(root.webServer, 'webserver/request', req, {
		writeHead(code, headers) {
			assert.equal(code, 303);
			cookie = headers['set-cookie'].split(';')[0];
		}, end() {}
	}, () => assert.fail('token exchange was skipped'));
	assert(cookie);
	async function handler(request, response) {
		assert.equal(route.auth, 'required');
		const admission = root.bail(root.webServer, 'webserver/authorize', {
			headers: request.headers, method: request.method, url: new URL(request.url, 'http://' + host), transport: 'http'
		}, route.auth);
		if (admission.kind === 'deny') { response.writeHead(admission.status); response.end(); return; }
		assert(admission.peer);
		await route.handler(request, response, admission.peer);
	}
	return { host, cookie, handler };
}

/**
 * Offline tests for the UI session layer, run against a local mock instance.
 *
 *   node --test tests/session-test.mjs
 *
 * The mock reflects how the SDK and this bridge expect the instance to behave. It does not prove
 * that a real instance behaves that way; use dev-test.mjs for that.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { SnClient, parseScriptResponse, formatScriptResult } from "../src/sn-client.js";

const scriptPage = (lines, scope = "global") =>
	`<HTML><BODY>[0:00:00.001] Script completed in scope ${scope}: script<HR/>` +
	`<a href="sys_script_execution_history.do?sys_id=${"a".repeat(32)}">history</a><PRE>${lines.join("<BR/>")}<BR/></PRE></BODY></HTML>`;

/**
 * @name mockInstance
 * @description Starts a mock instance and records every request made to it.
 * @param {object} [options] - Behaviour switches, mutable while the test runs
 * @returns {object} The base URL, request log, options and a close function
 */
async function mockInstance(options = {}) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const { pathname } = new URL(req.url, "http://localhost");
			requests.push({ method: req.method, pathname, headers: req.headers, body });
			const send = (status, text, headers = {}) => res.writeHead(status, headers).end(text);

			if (pathname === "/login.do") {
				if (options.mfa) return send(302, "", { location: "/validate_multifactor_auth_code.do", "set-cookie": "JSESSIONID=1" });
				return send(200, "<script>var g_ck = 'form-ck';</script>", { "set-cookie": "JSESSIONID=1; Path=/" });
			}
			if (pathname === "/validate_multifactor_auth_code.do") return send(200, "<form>Enter code</form>");
			if (pathname === "/api/now/ui/user/current_user") {
				return send(200, JSON.stringify({ result: { user_name: "admin" } }), { "set-cookie": "glide_session_store=abc; Path=/" });
			}
			if (pathname === "/api/now/table/sys_user_session") {
				return send(200, JSON.stringify({ result: [{ csrf_token: "oauth-ck" }] }));
			}
			if (pathname === "/sys.scripts.do" && req.method === "POST") {
				if (options.expired) return send(200, "");
				if (options.redirect) return send(302, "", { location: "/login.do" });
				return send(200, scriptPage(["*** Script: hi"]));
			}
			if (pathname === "/ui_page_process.do") {
				if (options.expired) return send(200, "");
				const rows = options.noRows ? "" : "<table><tr><td>t</td><td>INFO</td><td>http-1</td><td>s</td><td>m</td></tr></table>";
				return send(200, `<form id="form.261f9548c0a80164000574e69b0a7b29"></form>${rows}`);
			}
			send(404, "");
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

	return {
		url: `http://127.0.0.1:${server.address().port}`,
		requests,
		options,
		count: (pathname, method) => requests.filter((r) => r.pathname === pathname && (!method || r.method === method)).length,
		close: () => server.close(),
	};
}

const fakeTokens = () => ({
	token: "t1",
	invalidated: 0,
	async getAccessToken() {
		return this.token;
	},
	invalidate() {
		this.invalidated++;
	},
});

const basic = (url) => new SnClient({ instance: url, username: "u", password: "p" });
const oauth = (url, tokenProvider = fakeTokens()) => new SnClient({ instance: url, tokenProvider });

test("OAuth: sends bearer, cookies and the looked-up CSRF token, and reuses the session", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	const client = oauth(mock.url);

	assert.deepEqual((await client.executeScript("gs.print('hi')")).output, ["hi"]);
	await client.executeScript("gs.print('hi')");
	assert.equal((await client.fetchNodeLogs({ levelCode: 4 })).count, 1);

	const post = mock.requests.find((r) => r.pathname === "/sys.scripts.do");
	assert.equal(post.headers.authorization, "Bearer t1");
	assert.match(post.headers.cookie, /glide_session_store=abc/);
	assert.equal(new URLSearchParams(post.body).get("sysparm_ck"), "oauth-ck");
	assert.equal(mock.count("/api/now/ui/user/current_user"), 1);
	assert.equal(mock.count("/login.do"), 0);
});

test("OAuth: a refreshed token builds a new session", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	const tokens = fakeTokens();
	const client = oauth(mock.url, tokens);

	await client.executeScript("x");
	tokens.token = "t2";
	await client.executeScript("x");
	assert.equal(mock.count("/api/now/ui/user/current_user"), 2);
});

test("basic: concurrent and repeated calls share one login", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	const client = basic(mock.url);

	await Promise.all([client.executeScript("a"), client.executeScript("b")]);
	await client.executeScript("c");
	assert.equal(mock.count("/login.do"), 1);
	assert.equal(mock.requests.some((r) => r.headers.authorization), false);
});

for (const failure of ["expired", "redirect"]) {
	test(`${failure} session: errors, posts the script once, then logs in again`, async (t) => {
		const mock = await mockInstance({ [failure]: true });
		t.after(mock.close);
		const client = basic(mock.url);

		await assert.rejects(client.executeScript("x"), /SnClient - executeScript: .*not retried/);
		assert.equal(mock.count("/sys.scripts.do", "POST"), 1);

		mock.options[failure] = false;
		await client.executeScript("x");
		assert.equal(mock.count("/login.do", "POST"), 2);
	});
}

test("expired session: node logs error instead of returning nothing", async (t) => {
	const mock = await mockInstance({ expired: true });
	t.after(mock.close);
	await assert.rejects(basic(mock.url).fetchNodeLogs({ levelCode: 4 }), /not authenticated/);
});

test("node logs with no matches: empty result, session kept", async (t) => {
	const mock = await mockInstance({ noRows: true });
	t.after(mock.close);
	const client = basic(mock.url);

	assert.deepEqual(await client.fetchNodeLogs({ levelCode: 4 }), { count: 0, entries: [] });
	await client.fetchNodeLogs({ levelCode: 4 });
	assert.equal(mock.count("/login.do"), 1);
});

test("basic with MFA: clear error and no script POST", async (t) => {
	const mock = await mockInstance({ mfa: true });
	t.after(mock.close);
	const client = new SnClient({ instance: mock.url, username: "u", password: "p", setupCommand: "run-setup" });
	await assert.rejects(client.executeScript("x"), /MFA enabled.*run-setup/);
	assert.equal(mock.count("/sys.scripts.do"), 0);
});

test("session cookie: skips the form login", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	const client = new SnClient({ instance: mock.url, username: "u", password: "p", sessionCookie: "JSESSIONID=9; a=b=c", sessionToken: "tok" });

	await client.executeScript("x");
	assert.equal(mock.count("/login.do"), 0);
	assert.equal(mock.requests[0].headers.cookie, "JSESSIONID=9; a=b=c");
});

test("parseScriptResponse: output, errors, noise, scope and history id", () => {
	const result = parseScriptResponse(scriptPage([
		"x_app: &lt;b&gt; &amp;lt;",
		"x_app: one\ntwo",
		"noise line",
		"Script execution error: Script Identifier: null, Error Description: boom, Script ES Level: 0",
	], "x_app"));

	assert.deepEqual(result.output, ["<b> &lt;", "one\ntwo"]);
	assert.deepEqual(result.errors, ["boom"]);
	assert.equal(result.ok, false);
	assert.equal(result.executionHistoryId, "a".repeat(32));
	assert.equal(parseScriptResponse("<html>login</html>"), null);
	assert.equal(formatScriptResult({ output: [], errors: [] }), "(no output)");
});

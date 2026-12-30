/**
 * Offline tests for the setup-oauth command, run against a local mock instance.
 *
 *   node --test tests/setup-oauth-test.mjs
 */

import assert from "node:assert/strict";
import { Cancelled } from "../src/prompts.js";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { test } from "node:test";

// The config location is resolved at import time, so redirect HOME first.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sn-setup-"));
const { setupOAuth, setupOAuthCommand, normalizeInstance, readStoredOAuth, CONFIG_FILE } = await import("../src/setup-oauth.js");
const { OAuthProvider, SDK_CLIENT_ID, SDK_REDIRECT_URI } = await import("../src/oauth.js");

/**
 * @name mockInstance
 * @description Starts a mock instance that records requests. It has no Basic Auth and no
 * way to create an oauth_entity, as on an instance that has retired them.
 * @param {object} [options] - rejectToken makes the test script fail
 * @returns {object} The base URL, request log and a close function
 */
async function mockInstance({ rejectToken = false, scope = "global", restriction = "useraccount" } = {}) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const { pathname, search } = new URL(req.url, "http://localhost");
			requests.push({ method: req.method, pathname, search, body, authorization: req.headers.authorization });
			const json = (result, headers = {}) => res.writeHead(200, headers).end(JSON.stringify({ result }));

			if (!req.headers.authorization?.startsWith("Bearer ")) return res.writeHead(401).end();
			if (pathname === "/api/now/table/oauth_entity") return json([{ sys_scope: { value: scope }, scope_restriction_status: restriction }]);
			if (pathname === "/api/now/table/sys_user") return json([{ sys_id: "u1", user_name: "admin" }]);
			if (pathname === "/api/now/ui/user/current_user") return json({ user_name: "admin" }, { "set-cookie": "glide_session_store=a" });
			if (pathname === "/api/now/table/sys_user_session") return json([{ csrf_token: "ck" }]);
			if (pathname === "/sys.scripts.do") {
				return res.end(rejectToken ? "" : "Script completed in scope global: script<PRE>*** Script: sn-mcp-bridge oauth ok<BR/></PRE>");
			}
			res.writeHead(404).end();
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

	return {
		url: `http://127.0.0.1:${server.address().port}`,
		requests,
		close: () => server.close(),
	};
}

/**
 * @name run
 * @description Runs setupOAuth against a mock instance with a stand-in token provider.
 * @param {string} url - The mock instance URL
 * @param {object} [options]
 * @param {string} [options.code] - What the person pastes at the authorization code prompt
 * @param {boolean} [options.expired] - Make the saved token fail to renew, so a new code is needed
 * @returns {Promise<object>} The result, the log text, the provider settings and what was asked
 */
async function run(url, { code = "the-code", expired = false, ...overrides } = {}) {
	const lines = [];
	const providers = [];
	const questions = [];
	const result = await setupOAuth({
		instance: url,
		confirm: async () => true,
		prompt: async (question, options = {}) => (questions.push({ question, secret: Boolean(options.secret) }), code),
		createProvider: (settings) => {
			providers.push(settings);
			let authorized = false;
			return {
				getAccessToken: async () => {
					if (expired && !authorized) throw new Error("refresh token expired");
					return "t";
				},
				// Stands in for the browser step: it asks for the code, as the real provider does.
				authorizeWithCode: async (askCode) => {
					const typed = String(await askCode("https://authorize.example")).trim();
					if (!typed) throw new Error("OAuthProvider - no authorization code was entered");
					authorized = true;
				},
				invalidate() {},
			};
		},
		log: (line) => lines.push(line),
		isInteractive: true,
		cwd: process.env.HOME,
		// Never reach the real secret store from a test.
		runSecretless: () => "",
		...overrides,
	});
	return { result, text: lines.join("\n"), providers, questions };
}

const fresh = () => fs.rmSync(CONFIG_FILE, { force: true });

test("without a terminal: refuses before contacting the instance", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);

	await assert.rejects(
		setupOAuth({ instance: mock.url, confirm: async () => true, isInteractive: false }),
		/interactive terminal/
	);
	assert.equal(mock.requests.length, 0);
});

test("the suggested command matches how the bridge was installed and needs no credentials", () => {
	const url = "https://x.service-now.com";
	assert.equal(setupOAuthCommand(url, "/a/node_modules/.bin/sn-mcp-bridge"), `npx sn-mcp-bridge setup-oauth ${url}`);
	assert.equal(setupOAuthCommand(url, "/repo/src/index.js"), `node "/repo/src/index.js" setup-oauth ${url}`);
});

test("the instance can be a bare name, a host, or a URL", () => {
	for (const input of ["mydev01", "mydev01.service-now.com", "https://mydev01.service-now.com/", "https://mydev01.service-now.com/nav_to.do?uri=x", " mydev01 "]) {
		assert.equal(normalizeInstance(input), "https://mydev01.service-now.com");
	}
	assert.equal(normalizeInstance("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
	assert.throws(() => normalizeInstance(""), /no instance/);
	assert.throws(() => normalizeInstance("http://"), /not a valid/);
});

test("uses the SDK app: asks for the code hidden, saves it with no secret, creates nothing", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	fresh();

	const { result, providers, questions } = await run(mock.url);
	assert.equal(result, true);
	assert.equal(providers[0].clientId, SDK_CLIENT_ID);
	assert.equal(providers[0].redirectUri, SDK_REDIRECT_URI);
	assert.equal(providers[0].clientSecret, undefined);
	assert.deepEqual(questions, [{ question: "Authorization code", secret: true }]);
	assert.deepEqual(readStoredOAuth(mock.url), { clientId: SDK_CLIENT_ID, redirectUri: SDK_REDIRECT_URI });
	assert.ok(mock.requests.length > 0 && mock.requests.every((r) => r.authorization === "Bearer t"));
	assert.equal(mock.requests.some((r) => r.method !== "GET" && r.pathname !== "/sys.scripts.do"), false);
	assert.equal(fs.statSync(CONFIG_FILE).mode & 0o777, 0o600);
});

test("a saved SDK app is only re-checked, with no code asked for", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	fresh();
	await run(mock.url);

	const again = await run(mock.url);
	assert.equal(again.result, true);
	assert.deepEqual(again.questions, []);
	assert.match(again.text, /already set up/);
});

test("a saved SDK app whose token can no longer be renewed asks for a new code", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	fresh();
	await run(mock.url);

	const again = await run(mock.url, { expired: true });
	assert.equal(again.result, true);
	assert.equal(again.questions.length, 1);
});

test("an empty code saves nothing", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	fresh();

	await assert.rejects(run(mock.url, { code: "  " }), /no authorization code/);
	assert.equal(readStoredOAuth(mock.url), null);
});

test("an app you registered yourself is used instead, needs no code, and keeps its secret", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	fresh();

	const { result, questions, providers } = await run(mock.url, { clientId: "mine", clientSecret: "shh" });
	assert.equal(result, true);
	assert.deepEqual(questions, []);
	assert.equal(providers[0].clientId, "mine");
	assert.deepEqual(readStoredOAuth(mock.url), { clientId: "mine", clientSecret: "shh", redirectUri: "http://localhost:33380/callback" });
});

test("only one of the client ID and secret is an error", async () => {
	await assert.rejects(run("http://127.0.0.1:1", { clientId: "mine" }), /both the client ID and the client secret/);
});

test("a token that fails for UI sessions is still saved, with a warning", async (t) => {
	const mock = await mockInstance({ rejectToken: true });
	t.after(mock.close);
	fresh();

	const { result, text } = await run(mock.url);
	assert.equal(result, true);
	assert.match(text, /not for UI sessions.*OAuth is still saved/s);
	assert.match(text, /REST tools only/);
	assert.equal(readStoredOAuth(mock.url).clientId, SDK_CLIENT_ID);
});

test("warns when the app is broadly scoped, the likely reason UI sessions fail", async (t) => {
	const mock = await mockInstance({ restriction: "unrestricted", rejectToken: true });
	t.after(mock.close);
	fresh();

	const { text } = await run(mock.url);
	assert.match(text, /Scope Restriction is "unrestricted"/);
	assert.match(text, /likely cause/);
});

test("a token that fails the REST check saves nothing and explains the missing app", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	fresh();
	const lines = [];

	await assert.rejects(run(mock.url, { log: (line) => lines.push(line), createProvider: () => ({ getAccessToken: async () => "", authorizeWithCode: async () => {}, invalidate() {} }) }));
	assert.equal(readStoredOAuth(mock.url), null);
	assert.match(lines.join("\n"), /SDK OAuth application/);
});

test("cancelling at the code prompt saves nothing and is not reported as a failed setup", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);
	fresh();
	const lines = [];

	await assert.rejects(run(mock.url, { log: (line) => lines.push(line), prompt: async () => { throw new Cancelled(); } }), Cancelled);
	assert.equal(readStoredOAuth(mock.url), null);
	assert.equal(/Setup failed/.test(lines.join("\n")), false);
});

// ── The provider itself ─────────────────────────────────────────────────────

/**
 * @name mockTokenEndpoint
 * @description Starts a mock /oauth_token.do that records the form it receives.
 * @returns {Promise<object>} The base URL, the received forms and a close function
 */
async function mockTokenEndpoint() {
	const forms = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			forms.push(Object.fromEntries(new URLSearchParams(body)));
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 1800 }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${server.address().port}`, forms, close: () => server.close() };
}

test("provider: a public client authorizes with PKCE and a pasted code, sending no secret", async (t) => {
	const endpoint = await mockTokenEndpoint();
	t.after(endpoint.close);
	let authUrl;
	const opened = [];

	// A stand-in for the browser launcher, so the test never opens a real window.
	const provider = new OAuthProvider({ instance: endpoint.url, clientId: SDK_CLIENT_ID, redirectUri: SDK_REDIRECT_URI, openUrl: (url) => opened.push(url) });
	await provider.authorizeWithCode(async (url) => ((authUrl = new URL(url)), "pasted"));

	assert.deepEqual(opened, [authUrl.href]);

	assert.equal(authUrl.pathname, "/oauth_auth.do");
	assert.equal(authUrl.searchParams.get("client_id"), SDK_CLIENT_ID);
	assert.equal(authUrl.searchParams.get("redirect_uri"), SDK_REDIRECT_URI);
	assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
	const [form] = endpoint.forms;
	assert.equal(form.code, "pasted");
	assert.equal(form.redirect_uri, SDK_REDIRECT_URI);
	assert.equal("client_secret" in form, false);
	const challenge = crypto.createHash("sha256").update(form.code_verifier).digest("base64url");
	assert.equal(authUrl.searchParams.get("code_challenge"), challenge);
});

test("provider: renews silently, and never tries a browser flow it cannot finish", async (t) => {
	const endpoint = await mockTokenEndpoint();
	t.after(endpoint.close);

	const provider = new OAuthProvider({ instance: endpoint.url, clientId: SDK_CLIENT_ID, redirectUri: SDK_REDIRECT_URI, setupCommand: "run-setup", refreshToken: "old", openUrl: () => assert.fail("must not open a browser") });
	assert.equal(await provider.getAccessToken(), "a");
	assert.deepEqual(endpoint.forms.map((f) => [f.grant_type, "client_secret" in f]), [["refresh_token", false]]);

	const stale = new OAuthProvider({ instance: endpoint.url, clientId: "other", redirectUri: SDK_REDIRECT_URI, setupCommand: "run-setup", openUrl: () => assert.fail("must not open a browser") });
	await assert.rejects(stale.getAccessToken(), /cannot be renewed from here.*run-setup/);
});

/**
 * Offline tests for the setup-oauth command, run against a local mock instance.
 *
 *   node --test tests/setup-oauth-test.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// The config location is resolved at import time, so redirect HOME first.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sn-setup-"));
const { setupOAuth, setupOAuthCommand, readStoredOAuth, CONFIG_FILE } = await import("../src/setup-oauth.js");

/**
 * @name mockInstance
 * @description Starts a mock instance that records requests.
 * @param {object} [options] - scope of the created record, or rejectToken to fail the test script
 * @returns {object} The base URL, request log and a close function
 */
async function mockInstance({ scope, rejectToken = false, currentApp = "scoped_app" } = {}) {
	const requests = [];
	// The new record takes its scope from this preference, as the real instance does.
	const prefs = { "apps.current_app": currentApp, sys_update_set: "scoped_set" };
	let createdIn;
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const { pathname, search } = new URL(req.url, "http://localhost");
			requests.push({ method: req.method, pathname, search, body });
			const json = (result, headers = {}) => res.writeHead(200, headers).end(JSON.stringify({ result }));

			if (pathname === "/api/now/table/oauth_entity") {
				if (req.method !== "POST") return json([]);
				createdIn = { app: prefs["apps.current_app"], set: prefs.sys_update_set };
				return json({ sys_id: "e1", sys_scope: scope ?? createdIn.app });
			}
			if (pathname === "/api/now/table/sys_user_preference") {
				const name = /name=([^^&]+)/.exec(new URLSearchParams(search).get("sysparm_query"))?.[1];
				return json(prefs[name] ? [{ sys_id: name, value: prefs[name] }] : []);
			}
			if (pathname.startsWith("/api/now/table/sys_user_preference/")) {
				prefs[pathname.split("/").pop()] = JSON.parse(body).value;
				return json({});
			}
			if (pathname === "/api/now/table/sys_update_set") return json([{ sys_id: "global_set", name: "Default", application: "global", state: "in progress" }]);
			if (pathname === "/api/now/table/oauth_entity/e1") {
				if (req.method === "DELETE") return res.writeHead(204).end();
				return json({});
			}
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
		prefs,
		createdIn: () => createdIn,
		writes: () => requests.filter((r) => r.method !== "GET" && r.pathname.includes("oauth_entity")).map((r) => r.method),
		close: () => server.close(),
	};
}

const run = (url, answer = true) => setupOAuth({
	instance: url,
	username: "admin",
	password: "p",
	confirm: async () => answer,
	createProvider: () => ({ getAccessToken: async () => "t", invalidate() {} }),
	log: () => {},
	isInteractive: true,
	cwd: process.env.HOME,
	// Never reach the real secret store from a test.
	runSecretless: () => "",
});

test("without a terminal: refuses before contacting the instance", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);

	await assert.rejects(
		setupOAuth({ instance: mock.url, username: "admin", password: "p", confirm: async () => true, isInteractive: false }),
		/interactive terminal/
	);
	assert.equal(mock.requests.length, 0);
});

test("the suggested command matches how the bridge was installed", () => {
	const url = "https://x.service-now.com";
	assert.equal(setupOAuthCommand(url, "/a/node_modules/.bin/sn-mcp-bridge"), `SN_INSTANCE=${url} npx sn-mcp-bridge setup-oauth`);
	assert.equal(setupOAuthCommand(url, "/repo/src/index.js"), `SN_INSTANCE=${url} node "/repo/src/index.js" setup-oauth`);
});

test("declining creates nothing", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);

	assert.equal(await run(mock.url, false), false);
	assert.deepEqual(mock.writes(), []);
	assert.equal(readStoredOAuth(mock.url), null);
});

test("confirming creates a global app, saves it, and keeps the secret out of scripts", async (t) => {
	const mock = await mockInstance();
	t.after(mock.close);

	assert.equal(await run(mock.url), true);
	assert.deepEqual(mock.writes(), ["POST", "PATCH"]);

	const create = JSON.parse(mock.requests.find((r) => r.method === "POST" && r.pathname.endsWith("oauth_entity")).body);
	const { clientId, clientSecret } = readStoredOAuth(mock.url);
	assert.deepEqual(mock.createdIn(), { app: "global", set: "global_set" });
	assert.deepEqual(mock.prefs, { "apps.current_app": "scoped_app", sys_update_set: "scoped_set" });
	assert.equal(create.client_id, clientId);
	assert.equal(mock.requests.some((r) => r.pathname === "/sys.scripts.do" && r.body.includes(clientSecret)), false);
	assert.equal(fs.statSync(CONFIG_FILE).mode & 0o777, 0o600);
	assert.equal(await run(mock.url), true);
	assert.deepEqual(mock.writes(), ["POST", "PATCH"]);
});

for (const [label, options, message] of [
	["a rejected token", { rejectToken: true }, /did not return a script execution response/],
	["a record outside global", { scope: "abc123" }, /not global/],
]) {
	test(`${label}: deletes the record and saves nothing`, async (t) => {
		const mock = await mockInstance(options);
		t.after(mock.close);

		await assert.rejects(run(mock.url), message);
		assert.equal(mock.writes().at(-1), "DELETE");
		assert.equal(readStoredOAuth(mock.url), null);
		assert.deepEqual(mock.prefs, { "apps.current_app": "scoped_app", sys_update_set: "scoped_set" });
	});
}

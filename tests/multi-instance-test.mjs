import { shortInstance } from "../src/setup-oauth.js";
/**
 * Offline tests for one entry serving several instances: routing a tool call, and merging
 * per-instance entries. Every file is written under a temp folder.
 *
 *   node --test tests/multi-instance-test.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Saved OAuth apps live under HOME, resolved at import time.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sn-multi-home-"));
const { listInstances, instanceNames, createInstances } = await import("../src/instances.js");
const { planMerge, planFile, offerMerge } = await import("../src/migrate.js");
const { setupClient } = await import("../src/setup-client.js");

const DEV = "https://mydev01.service-now.com";
const TEST = "https://mytest01.service-now.com";
const entry = (url, env = {}) => ({ command: "npx", args: ["-y", "sn-mcp-bridge"], env: { SN_INSTANCE: url, ...env } });
const folder = (files = {}) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sn-multi-cwd-"));
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
	}
	return dir;
};
const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");
const TWO = { mcpServers: { sn_mydev01: entry(DEV), sn_mytest01: entry(TEST), other: { command: "x" } } };

// ── Configuration ───────────────────────────────────────────────────────────

test("instances: from both variables, once each, by short name unless two share it", () => {
	assert.deepEqual(listInstances({ SN_INSTANCES: "mydev01, mytest01", SN_INSTANCE: DEV }), [DEV, TEST]);
	assert.deepEqual(instanceNames([DEV, TEST]), ["mydev01", "mytest01"]);
	assert.deepEqual(instanceNames([DEV, "https://mydev01.example.com"]), ["mydev01.service-now.com", "mydev01.example.com"]);
});

test("an unprefixed password is never shared between several instances", () => {
	const env = { SN_USERNAME: "u", SN_PASSWORD: "p" };
	assert.equal(createInstances([DEV], env)[0].error, undefined);
	assert.ok(createInstances([DEV, TEST], env).every((instance) => /no username and password/.test(instance.error)));
});

// ── Routing ─────────────────────────────────────────────────────────────────

/**
 * @name mockInstance
 * @description A mock instance whose every table holds one record naming the instance.
 * @param {string} name - What it answers with
 * @returns {Promise<object>} Its URL and a close function
 */
async function mockInstance(name, host) {
	const server = http.createServer((req, res) => {
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ result: [{ from: name, auth: req.headers.authorization }] }));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://${host}:${server.address().port}`, close: () => server.close() };
}

test("over stdio: one server, each call goes to the instance it names with that instance's login", async (t) => {
	// Two hosts for one address, so the mocks count as different instances.
	const a = await mockInstance("a", "127.0.0.1");
	const b = await mockInstance("b", "localhost");
	const client = new Client({ name: "test", version: "1" });
	t.after(async () => {
		await client.close();
		a.close();
		b.close();
	});
	await client.connect(new StdioClientTransport({
		command: process.execPath,
		args: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
		env: {
			PATH: process.env.PATH, HOME: process.env.HOME, SN_INSTANCES: `${a.url},${b.url}`,
			SN_127_USERNAME: "alice", SN_127_PASSWORD: "1", SN_LOCALHOST_USERNAME: "bob", SN_LOCALHOST_PASSWORD: "2",
		},
		stderr: "ignore",
	}));

	// Claude Code keeps only the start of long instructions.
	const start = client.getInstructions().slice(0, 600);
	assert.ok(start.includes(a.url) && start.includes(b.url));

	const { tools } = await client.listTools();
	for (const tool of tools.filter((tool) => tool.name !== "list_instances")) assert.ok(tool.inputSchema.required?.includes("instance"), tool.name);

	const list = async (args) => JSON.parse((await client.callTool({ name: "list_instances", arguments: args })).content[0].text);
	assert.deepEqual(await list({}), [a, b].map((mock, i) => ({ name: ["127", "localhost"][i], url: mock.url, auth: "basic", sessionTools: true })));
	assert.deepEqual((await list({ check: true })).map((instance) => instance.connected), [true, true]);
	assert.ok(tools.some((tool) => tool.name === "execute_script") && tools.some((tool) => tool.name === "get_dev_context"));

	const query = (instance) => client.callTool({ name: "query_data", arguments: { instance, table: "incident" } });
	const [first, second] = await Promise.all([query("127"), query("localhost")]);
	const login = (user) => "Basic " + Buffer.from(user).toString("base64");
	assert.deepEqual(JSON.parse(first.content[0].text), [{ from: "a", auth: login("alice:1") }]);
	assert.deepEqual(JSON.parse(second.content[0].text), [{ from: "b", auth: login("bob:2") }]);
	assert.match(second.content[1].text, /Instance: localhost/);

	const missing = await client.callTool({ name: "query_data", arguments: { table: "incident" } });
	assert.equal(missing.isError, true);
});

// ── Planning a merge ────────────────────────────────────────────────────────

test("merge: one entry, unprefixed settings renamed to their instance", () => {
	const plan = planMerge(Object.entries({
		sn_mydev01: entry(DEV, { SN_USERNAME: "u", SN_PASSWORD: "p", NODE_EXTRA_CA_CERTS: "/c" }),
		sn_mytest01: entry(TEST),
	}));
	assert.equal(plan.name, "sn-mcp-bridge");
	assert.deepEqual(plan.merged, ["sn_mydev01", "sn_mytest01"]);
	assert.deepEqual(plan.server, {
		command: "npx",
		args: ["-y", "sn-mcp-bridge@latest"],
		env: { SN_INSTANCES: "mydev01,mytest01", SN_MYDEV01_USERNAME: "u", SN_MYDEV01_PASSWORD: "p", NODE_EXTRA_CA_CERTS: "/c" },
	});
});

test("merge: secretless wrappers are combined", () => {
	const wrapped = (name, url) => ({ command: "npx", args: ["-y", "secretless-ai", "run", "--only", `SN_${name}_PASSWORD`, "--", "npx", "-y", "sn-mcp-bridge"], env: { SN_INSTANCE: url } });
	const plan = planMerge([["a", wrapped("MYDEV01", DEV)], ["b", wrapped("MYTEST01", TEST)]]);
	assert.deepEqual(plan.server.args, ["-y", "secretless-ai", "run", "--only", "SN_MYDEV01_PASSWORD,SN_MYTEST01_PASSWORD", "--", "npx", "-y", "sn-mcp-bridge@latest"]);
});

test("merge: what it does not understand is left alone", () => {
	const lone = (server) => planMerge([["a", entry(DEV)], ["b", server]]);
	assert.equal(lone({ ...entry(TEST), disabled: true }), null);
	assert.equal(lone(entry("${SN_URL}")), null);
	assert.equal(lone({ ...entry(TEST), timeout: 5 }), null);
	assert.equal(lone({ command: "op", args: ["run", "--", "npx", "-y", "sn-mcp-bridge"], env: { SN_INSTANCE: TEST } }), null);
	assert.equal(lone({ command: "node", args: ["/elsewhere/sn-mcp-bridge/src/index.js"], env: { SN_INSTANCE: TEST } }), null);
	const clash = planMerge([["a", entry(DEV, { HTTPS_PROXY: "1" })], ["b", entry(TEST, { HTTPS_PROXY: "2" })], ["c", entry("other01")]]);
	assert.deepEqual(clash.merged, ["a", "c"]);
	assert.match(clash.notes[0], /"b" has a different HTTPS_PROXY/);
});

// ── Writing it ──────────────────────────────────────────────────────────────

const quiet = { log: () => {}, isInteractive: true, platform: "darwin", claude: () => null };

const setup = (cwd, answers = {}) => setupClient({
	...quiet, client: "claude", scope: "project", cwd, home: folder(), entry: "/a/node_modules/.bin/sn-mcp-bridge",
	known: () => answers.known ?? [],
	chooseMany: async (question, options, ticked) => answers.ticked ?? ticked,
	ask: async (question) => (/instances|others/.test(question) ? answers.typed ?? "" : ""),
	confirm: answers.confirm ?? (async () => true),
	runOAuth: answers.runOAuth ?? (async () => {}),
	instances: answers.instances,
});
const servers = (cwd) => JSON.parse(read(cwd, ".mcp.json")).mcpServers;

test("setup: merges per-instance entries after a yes, and writes nothing after a no", async () => {
	const toml = `# mine\nmodel = "x"\n\n[mcp_servers.a]\ncommand = "npx"\nargs = ["-y", "sn-mcp-bridge"]\n\n[mcp_servers.a.env]\nSN_INSTANCE = "${DEV}"\n\n[mcp_servers.b]\ncommand = "npx"\nargs = ["-y", "sn-mcp-bridge"]\n\n[mcp_servers.b.env]\nSN_INSTANCE = "${TEST}"\n\n# keep this\n[other]\nx = 1\n`;
	const cwd = folder({ ".codex/config.toml": toml });
	const file = path.join(cwd, ".codex", "config.toml");
	const offer = (answer) => offerMerge({ ...quiet, client: "codex", scope: "project", file, confirm: async () => answer });

	await offer(false);
	assert.equal(read(file), toml);

	await offer(true);
	const written = read(file);
	assert.ok(written.startsWith('# mine\nmodel = "x"\n') && written.includes("# keep this\n[other]\nx = 1"));
	assert.ok(!written.includes("[mcp_servers.a]") && !written.includes("[mcp_servers.b]"));
	assert.ok(written.includes(`[mcp_servers.sn-mcp-bridge.env]\nSN_INSTANCES = "mydev01,mytest01"`));
});

test("setup: the merged entry is then the one being changed", async () => {
	const cwd = folder({ ".mcp.json": TWO });
	await setup(cwd, { instances: ["other01"] });
	assert.deepEqual(Object.keys(servers(cwd)), ["other", "sn-mcp-bridge"]);
	assert.equal(servers(cwd)["sn-mcp-bridge"].env.SN_INSTANCES, "mydev01,mytest01,other01");
});

test("setup: claude user entries are merged through its CLI", async () => {
	const file = path.join(folder({ ".claude.json": TWO }), ".claude.json");
	const calls = [];
	await offerMerge({ ...quiet, client: "claude", scope: "user", file, confirm: async () => true, claude: (args) => (calls.push(args), "") });
	assert.deepEqual(calls.slice(1).map((args) => [args[1], args[4]]), [["add-json", "sn-mcp-bridge"], ["remove", "sn_mydev01"], ["remove", "sn_mytest01"]]);
});

test("setup: several instances go into one new entry, each authorized in turn", async () => {
	const cwd = folder();
	const authorized = [];
	await setup(cwd, { typed: "mydev01, mytest01 other01", runOAuth: async (url) => { authorized.push(url); if (url === TEST) throw new Error("no"); } });
	assert.equal(servers(cwd)["sn-mcp-bridge"].env.SN_INSTANCES, "mydev01,mytest01,other01");
	assert.equal(authorized.length, 3);
});

test("setup: ticking changes an existing entry, and an unticked instance takes its settings with it", async () => {
	const cwd = folder({ ".mcp.json": { mcpServers: { sn_mydev01: entry(DEV, { SN_PASSWORD: "p" }) } } });
	await setup(cwd, { known: [TEST], ticked: [TEST], typed: "" });
	assert.deepEqual(servers(cwd).sn_mydev01.env, { SN_INSTANCES: "mytest01" });
});

test("setup: instances named on the command line are added to the entry", async () => {
	const cwd = folder({ ".mcp.json": { mcpServers: { sn_mydev01: entry(DEV) } } });
	await setup(cwd, { instances: ["mytest01"] });
	assert.deepEqual(servers(cwd).sn_mydev01.env, { SN_INSTANCES: "mydev01,mytest01" });
});

test("setup: entries whose merge was declined stay as they are", async () => {
	const cwd = folder({ ".mcp.json": { mcpServers: { a: entry(DEV), b: entry("other01") } } });
	await setup(cwd, { instances: ["mytest01"], confirm: async (question) => question === "Write it?" });
	assert.deepEqual(Object.keys(servers(cwd)), ["a", "b", "sn-mcp-bridge"]);
});

test("planning a file that does not exist or is not JSON changes nothing", () => {
	const cwd = folder({ ".mcp.json": "{ // sn-mcp-bridge" });
	assert.match(planFile("claude", path.join(cwd, ".mcp.json")).notes[0], /not plain JSON/);
	assert.deepEqual(planFile("cursor", path.join(cwd, "none.json")), { change: null, notes: [] });
});

test("written entries use the short name only where it means the same instance", () => {
	assert.equal(shortInstance(DEV), "mydev01");
	for (const url of ["https://mydev01.example.com", "http://localhost:8080", "https://a.b.service-now.com"]) assert.equal(shortInstance(url), url);
});

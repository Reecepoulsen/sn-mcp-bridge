/**
 * Offline tests for removing replaced credentials from MCP client configs.
 *
 *   node --test tests/cleanup-config-test.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cleanupConfigs } from "../src/cleanup-config.js";

const INSTANCE = "https://dev1.service-now.com";
const ENTRY = "/repo/src/index.js";
const env = { SN_INSTANCE: INSTANCE };

const wrapped = (only, command = ["node", ENTRY]) => ({
	command: "npx",
	args: ["secretless-ai", "run", "--only", only, "--", ...command],
	env,
});

/**
 * @name clean
 * @description Writes a .mcp.json to a temp project, runs the cleanup, and reads the result back.
 * @param {object} servers - The mcpServers map
 * @param {boolean} [answer] - The answer to the confirmation
 * @returns {object} The resulting servers and the log output
 */
async function clean(servers, answer = true) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sn-clean-"));
	const file = path.join(cwd, ".mcp.json");
	fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }, null, 2));
	const lines = [];
	await cleanupConfigs({ instance: INSTANCE, cwd, entry: ENTRY, confirm: async () => answer, log: (line) => lines.push(line) });
	return { servers: JSON.parse(fs.readFileSync(file, "utf8")).mcpServers, output: lines.join("\n") };
}

test("drops a wrapper that only injected the password", async () => {
	const { servers } = await clean({ a: wrapped("SN_DEV1_USERNAME,SN_DEV1_PASSWORD") });
	assert.deepEqual(servers.a, { command: "node", args: [ENTRY], env });
});

test("keeps a wrapper that injects other secrets", async () => {
	const { servers } = await clean({ a: wrapped("SN_DEV1_USERNAME,SN_DEV1_PASSWORD,OTHER") });
	assert.equal(servers.a.args[3], "OTHER");
});

test("removes plaintext env credentials and never prints them", async () => {
	const { servers, output } = await clean({ a: { command: "node", args: [ENTRY], env: { ...env, SN_DEV1_PASSWORD: "hunter2" } } });
	assert.deepEqual(servers.a.env, env);
	assert.equal(output.includes("hunter2"), false);
});

test("leaves other instances, other copies of the bridge, and declined changes alone", async () => {
	const original = {
		other: { ...wrapped("SN_DEV2_PASSWORD"), env: { SN_INSTANCE: "https://dev2.service-now.com" } },
		published: wrapped("SN_DEV1_PASSWORD", ["npx", "sn-mcp-bridge"]),
	};
	assert.deepEqual((await clean(original)).servers, original);

	const mine = { a: wrapped("SN_DEV1_PASSWORD") };
	assert.deepEqual((await clean(mine, false)).servers, mine);
});

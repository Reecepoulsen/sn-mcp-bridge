/**
 * Offline tests for the setup command. Every file is written under a temp folder.
 *
 *   node --test tests/setup-client-test.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// The OAuth config location is resolved at import time, so redirect HOME first.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sn-client-home-"));
const {
	CLIENTS, validateAlias, bridgeCommand, mergeJsonConfig, mergeTomlConfig,
	configPath, setupClient, parseSetupArgs,
} = await import("../src/setup-client.js");

const INSTANCE = "https://mydev01.service-now.com";
const SERVER = { command: "npx", args: ["-y", "sn-mcp-bridge"], env: { SN_INSTANCE: INSTANCE } };
const NEW_ENV = { SN_INSTANCES: INSTANCE };

// ── Names ───────────────────────────────────────────────────────────────────

test("alias: validated", () => {
	assert.equal(validateAlias(" sn_dev "), "sn_dev");
	for (const bad of ["", "has space", "a.b", 'q"uote', "a]b"]) assert.throws(() => validateAlias(bad), /not a usable name/);
});

test("command: npx when installed, node by path from a checkout, cmd /c only for Claude on Windows", () => {
	assert.deepEqual(bridgeCommand({ entry: "/a/node_modules/.bin/sn-mcp-bridge" }), { command: "npx", args: ["-y", "sn-mcp-bridge@latest"] });
	assert.deepEqual(bridgeCommand({ entry: "/repo/src/index.js" }), { command: "node", args: ["/repo/src/index.js"] });
	assert.deepEqual(bridgeCommand({ entry: "", platform: "win32", wrapForWindows: true }), { command: "cmd", args: ["/c", "npx", "-y", "sn-mcp-bridge@latest"] });
	assert.deepEqual(bridgeCommand({ entry: "", platform: "win32" }), { command: "npx", args: ["-y", "sn-mcp-bridge@latest"] });
});

test("parse: client and instance are positional, scope and alias are options", () => {
	assert.deepEqual(parseSetupArgs(["Claude", "mydev01", "--scope", "user", "--alias=x"]), { client: "claude", instances: ["mydev01"], scope: "user", alias: "x" });
	assert.deepEqual(parseSetupArgs([]), { client: undefined, instances: [] });
	assert.throws(() => parseSetupArgs(["--bogus"]), /unknown option/);
});

// ── JSON configs ────────────────────────────────────────────────────────────

test("json: creates the content when there is no file", () => {
	const { content, action } = mergeJsonConfig(null, { key: "mcpServers", alias: "sn", server: SERVER });
	assert.equal(action, "created");
	assert.deepEqual(JSON.parse(content), { mcpServers: { sn: SERVER } });
	assert.ok(content.endsWith("\n"));
});

test("json: adds beside other servers and keys, keeping the file's indentation", () => {
	const before = JSON.stringify({ theme: "x", mcpServers: { other: { command: "a" } } }, null, "\t");
	const { content, action } = mergeJsonConfig(before, { key: "mcpServers", alias: "sn", server: SERVER });
	assert.equal(action, "added");
	assert.deepEqual(JSON.parse(content), { theme: "x", mcpServers: { other: { command: "a" }, sn: SERVER } });
	assert.ok(content.includes('\n\t"theme"'));
});

test("json: an empty file or one without the servers key still works", () => {
	assert.equal(mergeJsonConfig("  \n", { key: "servers", alias: "sn", server: SERVER }).action, "added");
	assert.deepEqual(JSON.parse(mergeJsonConfig("{}", { key: "servers", alias: "sn", server: SERVER }).content), { servers: { sn: SERVER } });
});

test("json: an existing name is left alone unless replacing", () => {
	const before = JSON.stringify({ mcpServers: { sn: { command: "old" } } });
	const kept = mergeJsonConfig(before, { key: "mcpServers", alias: "sn", server: SERVER });
	assert.deepEqual([kept.action, kept.content], ["exists", before]);
	const replaced = mergeJsonConfig(before, { key: "mcpServers", alias: "sn", server: SERVER, replace: true });
	assert.equal(replaced.action, "replaced");
	assert.deepEqual(JSON.parse(replaced.content).mcpServers.sn, SERVER);
});

test("json: a file with comments or the wrong shape is refused, with the entry to add by hand", () => {
	assert.throws(() => mergeJsonConfig('{ // note\n "servers": {} }', { key: "servers", alias: "sn", server: SERVER }), /not plain JSON.*"sn":/s);
	assert.throws(() => mergeJsonConfig("[]", { key: "servers", alias: "sn", server: SERVER }), /JSON object/);
	assert.throws(() => mergeJsonConfig('{"servers": []}', { key: "servers", alias: "sn", server: SERVER }), /not an object/);
});

// ── Codex TOML ──────────────────────────────────────────────────────────────

test("toml: creates a file with the server and its env table", () => {
	const { content, action } = mergeTomlConfig(null, { alias: "sn", server: SERVER });
	assert.equal(action, "created");
	assert.equal(content, `[mcp_servers.sn]\ncommand = "npx"\nargs = ["-y","sn-mcp-bridge"]\n\n[mcp_servers.sn.env]\nSN_INSTANCE = "${INSTANCE}"\n`);
});

test("toml: appends to an existing file without touching it", () => {
	const before = '# my settings\nmodel = "x"\n\n[mcp_servers.other]\ncommand = "a" # keep\n';
	const { content, action } = mergeTomlConfig(before, { alias: "sn", server: SERVER });
	assert.equal(action, "added");
	assert.ok(content.startsWith(before.trimEnd() + "\n\n[mcp_servers.sn]"));
});

test("toml: an existing name is left alone unless replacing, and replacing removes only its own tables", () => {
	const before = '[mcp_servers.sn]\ncommand = "old"\n\n[mcp_servers.sn.env]\nA = "1"\n\n[mcp_servers.sn2]\ncommand = "keep"\n\n[other]\nx = 1\n';
	const kept = mergeTomlConfig(before, { alias: "sn", server: SERVER });
	assert.deepEqual([kept.action, kept.content], ["exists", before]);

	const { content, action } = mergeTomlConfig(before, { alias: "sn", server: SERVER, replace: true });
	assert.equal(action, "replaced");
	assert.ok(!content.includes('"old"') && !content.includes('A = "1"'));
	assert.ok(content.includes('[mcp_servers.sn2]\ncommand = "keep"') && content.includes("[other]\nx = 1"));
	assert.equal(content.match(/\[mcp_servers\.sn\]/g).length, 1);
});

test("toml: windows paths and quotes in the command are escaped", () => {
	const { content } = mergeTomlConfig(null, { alias: "sn", server: { command: "node", args: ["C:\\a b\\index.js"], env: { SN_INSTANCE: INSTANCE } } });
	assert.ok(content.includes('args = ["C:\\\\a b\\\\index.js"]'));
});

// ── Paths ───────────────────────────────────────────────────────────────────

test("paths: project files sit in the project, user files in the right home folder", () => {
	const where = { cwd: "/p", home: "/h", platform: "darwin" };
	assert.equal(configPath("claude", "project", where), path.join("/p", ".mcp.json"));
	assert.equal(configPath("claude", "user", where), path.join("/h", ".claude.json"));
	assert.equal(configPath("codex", "project", where), path.join("/p", ".codex", "config.toml"));
	assert.equal(configPath("codex", "user", where), path.join("/h", ".codex", "config.toml"));
	assert.equal(configPath("cursor", "user", where), path.join("/h", ".cursor", "mcp.json"));
	assert.equal(configPath("vscode", "project", where), path.join("/p", ".vscode", "mcp.json"));
	assert.equal(configPath("vscode", "user", where), path.join("/h", "Library", "Application Support", "Code", "User", "mcp.json"));
	assert.equal(configPath("vscode", "user", { ...where, platform: "linux" }), path.join("/h", ".config", "Code", "User", "mcp.json"));
});

// ── The command ─────────────────────────────────────────────────────────────

/**
 * @name run
 * @description Runs setupClient in fresh temp folders with scripted answers.
 * @param {object} [options] - setupClient overrides, plus `answers` for the prompts and `setup` to prepare the folders
 * @returns {Promise<object>} The folders, the result, the log text and what was asked or run
 */
async function run({ answers = {}, setup, ...overrides } = {}) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sn-client-cwd-"));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "sn-client-userhome-"));
	setup?.({ cwd, home });
	const lines = [];
	const asked = [];
	const oauth = [];
	const claudeCalls = [];
	const result = await setupClient({
		cwd,
		home,
		platform: "darwin",
		entry: "/a/node_modules/.bin/sn-mcp-bridge",
		choose: async (question, options) => (asked.push(question), answers.choose?.[asked.length - 1] ?? options[0].value),
		ask: async (question) => (asked.push(question), /instances|others/.test(question) ? answers.typed ?? INSTANCE : answers.alias ?? ""),
		known: () => answers.known ?? [],
		chooseMany: async (question, options, ticked) => answers.ticked ?? ticked,
		confirm: async (question) => {
			asked.push(question);
			if (/Replace it/.test(question)) return answers.replace ?? false;
			if (/Write it/.test(question)) return answers.write ?? true;
			if (/OAuth/.test(question)) return answers.oauth ?? false;
			return false;
		},
		runOAuth: async (url) => oauth.push(url),
		claude: (args) => (claudeCalls.push(args), answers.claudeMissing ? null : ""),
		log: (line) => lines.push(line),
		isInteractive: true,
		...overrides,
	});
	return { cwd, home, result, text: lines.join("\n"), asked, oauth, claudeCalls };
}

const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");

test("refuses to run without a terminal", async () => {
	await assert.rejects(setupClient({ isInteractive: false }), /interactive terminal/);
});

test("project scope creates the file, with the instance only and no credentials", async () => {
	const { cwd, result, text } = await run({ client: "cursor", scope: "project", answers: { alias: "mydev" } });
	assert.equal(result, true);
	const written = JSON.parse(read(cwd, ".cursor", "mcp.json"));
	assert.deepEqual(written, { mcpServers: { mydev: { command: "npx", args: ["-y", "sn-mcp-bridge@latest"], env: NEW_ENV } } });
	assert.match(text, /Create .*mcp\.json/);
	assert.equal(/PASSWORD|SECRET|USERNAME/.test(read(cwd, ".cursor", "mcp.json")), false);
});

test("an existing file keeps its other servers, and the suggested name is used when none is typed", async () => {
	const { cwd } = await run({
		client: "claude", scope: "project",
		setup: ({ cwd }) => fs.writeFileSync(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { keep: { command: "x" } } })),
	});
	const written = JSON.parse(read(cwd, ".mcp.json"));
	assert.deepEqual(Object.keys(written.mcpServers), ["keep", "sn-mcp-bridge"]);
});

test("vscode entries are stdio and live under servers", async () => {
	const { cwd } = await run({ client: "vscode", scope: "project" });
	assert.deepEqual(JSON.parse(read(cwd, ".vscode", "mcp.json")).servers["sn-mcp-bridge"].type, "stdio");
});

test("codex writes toml, project or user", async () => {
	const project = await run({ client: "codex", scope: "project" });
	assert.match(read(project.cwd, ".codex", "config.toml"), /\[mcp_servers\.sn-mcp-bridge\.env\]\nSN_INSTANCES = "https:\/\/mydev01/);
	const user = await run({ client: "codex", scope: "user" });
	assert.ok(fs.existsSync(path.join(user.home, ".codex", "config.toml")));
	assert.equal(fs.existsSync(path.join(user.cwd, ".codex")), false);
});

test("user scope for claude goes through the claude CLI and leaves ~/.claude.json alone", async () => {
	const { home, claudeCalls, text } = await run({ client: "claude", scope: "user", answers: { alias: "mydev" } });
	assert.deepEqual(claudeCalls, [["mcp", "add", "--scope", "user", "mydev", "-e", `SN_INSTANCES=${INSTANCE}`, "--", "npx", "-y", "sn-mcp-bridge@latest"]]);
	assert.equal(fs.existsSync(path.join(home, ".claude.json")), false);
	assert.match(text, /claude CLI/);
});

test("user scope for claude falls back to editing the file when the CLI is missing", async () => {
	const { home } = await run({
		client: "claude", scope: "user", answers: { claudeMissing: true },
		setup: ({ home }) => fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ numStartups: 3, mcpServers: { pencil: { command: "p" } } })),
	});
	const written = JSON.parse(read(home, ".claude.json"));
	assert.equal(written.numStartups, 3);
	assert.deepEqual(Object.keys(written.mcpServers), ["pencil", "sn-mcp-bridge"]);
});

test("replacing a claude user entry removes it through the CLI first", async () => {
	const { claudeCalls } = await run({
		client: "claude", scope: "user", answers: { alias: "sn-mcp-bridge", replace: true },
		setup: ({ home }) => fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { "sn-mcp-bridge": { command: "old" } } })),
	});
	assert.deepEqual(claudeCalls.map((call) => call[1]), ["remove", "add"]);
});

test("an existing name is kept unless the person agrees to replace it", async () => {
	const setup = ({ cwd }) => fs.writeFileSync(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { "sn-mcp-bridge": { command: "old" } } }));
	const kept = await run({ client: "claude", scope: "project", setup, answers: { alias: "sn-mcp-bridge" } });
	assert.equal(kept.result, true);
	assert.equal(JSON.parse(read(kept.cwd, ".mcp.json")).mcpServers["sn-mcp-bridge"].command, "old");
	assert.match(kept.text, /already has/);
	assert.equal(kept.asked.some((q) => /Write it/.test(q)), false);

	const replaced = await run({ client: "claude", scope: "project", setup, answers: { alias: "sn-mcp-bridge", replace: true } });
	assert.equal(JSON.parse(read(replaced.cwd, ".mcp.json")).mcpServers["sn-mcp-bridge"].command, "npx");
});

test("declining the write leaves no file", async () => {
	const { cwd, result } = await run({ client: "cursor", scope: "project", answers: { write: false } });
	assert.equal(result, false);
	assert.equal(fs.existsSync(path.join(cwd, ".cursor")), false);
});

test("a config file it cannot safely edit is left untouched and the error says what to add", async () => {
	let cwd;
	await assert.rejects(run({
		client: "vscode", scope: "project",
		setup: (dirs) => {
			cwd = dirs.cwd;
			fs.mkdirSync(path.join(cwd, ".vscode"));
			fs.writeFileSync(path.join(cwd, ".vscode", "mcp.json"), '{\n  // mine\n  "servers": {}\n}\n');
		},
	}), /not plain JSON/);
	assert.match(read(cwd, ".vscode", "mcp.json"), /\/\/ mine/);
});

test("asks the questions it was not given, in order, and offers a default name", async () => {
	const { asked } = await run({ answers: { choose: ["codex", "project"] } });
	assert.match(asked[0], /Which client/);
	assert.match(asked[1], /scoped to the project or to the user/);
	assert.match(asked[2], /Which instances/);
	assert.match(asked[3], /Name for this connection/);
});

test("an unknown client or scope is an error before anything is asked or written", async () => {
	await assert.rejects(run({ client: "emacs" }), /unknown client "emacs"/);
	await assert.rejects(run({ client: "cursor", scope: "galaxy" }), /scope must be/);
});

test("it offers OAuth afterwards, and says how to run it later when declined", async () => {
	const yes = await run({ client: "cursor", scope: "project", answers: { oauth: true } });
	assert.deepEqual(yes.oauth, [INSTANCE]);

	const no = await run({ client: "cursor", scope: "project" });
	assert.deepEqual(no.oauth, []);
	assert.match(no.text, /setup-oauth https:\/\/mydev01/);
});

test("every client has a project path and a user path", () => {
	for (const [name, spec] of Object.entries(CLIENTS)) {
		assert.ok(spec.project && spec.user("/h", "linux"), name);
	}
});

/**
 * Offline tests for help, version, argument checks and the browser command.
 *
 *   node --test tests/cli-test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { banner } from "../src/banner.js";
import { answerCli, VERSION } from "../src/help.js";
import { browserCommand } from "../src/oauth.js";

const ENTRY = fileURLToPath(new URL("../src/index.js", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [ENTRY, ...args], { encoding: "utf8", env: { PATH: process.env.PATH }, input: "" });

test("help and version answer without SN_INSTANCE", () => {
	assert.equal(run("--version").stdout.trim(), VERSION);
	assert.match(run("--help").stdout, /setup-oauth \[instance\]/);
	assert.match(run("setup", "--help").stdout, /--alias/);
	assert.match(run("help", "setup-oauth").stdout, /Approves access/);
});

test("a mistyped command is an error, even when SN_INSTANCE is set", () => {
	const typo = run("setpu");
	assert.equal(typo.status, 2);
	assert.match(typo.stderr, /unknown command "setpu"/);
	assert.equal(answerCli(["setpu"], { hasInstance: true, isInteractive: false }).code, 2);
	assert.equal(answerCli(["setup-oauth", "--force"], { hasInstance: true, isInteractive: true }).code, 2);
});

test("no arguments starts the server, except for a person with nothing configured", () => {
	assert.equal(answerCli([], { hasInstance: true, isInteractive: true }), null);
	assert.equal(answerCli([], { hasInstance: false, isInteractive: false }), null);
	assert.equal(answerCli([], { hasInstance: false, isInteractive: true }).code, 0);
	assert.equal(answerCli(["setup", "claude"], { hasInstance: false, isInteractive: true }), null);
});

test("the header is for people: piped help is text alone", () => {
	assert.doesNotMatch(run("--help").stdout, /ServiceNow\n  sn-mcp-bridge ·|╂/);
	assert.match(banner("1.0.0", { columns: 100 }), /╂/);
	assert.doesNotMatch(banner("1.0.0", { columns: 40 }), /╂/);
});

test("windows opens the whole URL, without a shell", () => {
	const url = "https://x.service-now.com/oauth_auth.do?a=1&b=2";
	assert.deepEqual(browserCommand(url, "win32"), ["rundll32", ["url.dll,FileProtocolHandler", url]]);
});

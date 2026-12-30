/**
 * Help, version and argument checks for the command line. Run with no arguments, the bridge is an MCP
 * server, so all of this is decided before any of the server's configuration is read.
 */

import fs from "node:fs";

export const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const ROOT = `sn-mcp-bridge ${VERSION}: an MCP server for the ServiceNow Table API

Usage:
  sn-mcp-bridge setup [client] [instance…]  Add the bridge to an AI client's MCP config
  sn-mcp-bridge setup-oauth [instance]      Approve access to an instance with OAuth
  sn-mcp-bridge migrate                     Merge per-instance MCP entries into one
  sn-mcp-bridge                             Start the server (your AI client does this; needs SN_INSTANCES)

  -h, --help       Show help, also for one command
  -v, --version    Show the version`;

const TOPICS = {
	setup: `Usage: sn-mcp-bridge setup [client] [instance...] [--scope project|user] [--alias name]

Adds the bridge to an AI client's MCP config, asking for whatever is not given.

  client     claude, codex, vscode or cursor
  instance   Names (mydev01), hosts or URLs, as many as you like
  --scope    Write the config for this project or for your user account
  --alias    Name for the connection (default sn-mcp-bridge). Run setup again to add or remove instances.`,
	migrate: `Usage: sn-mcp-bridge migrate [--scope project|user]

Finds MCP entries that each connect to one instance and merges them into a single entry. Shows the
change and asks before writing.

  --scope    This folder's configs (default) or your user account's`,
	"setup-oauth": `Usage: sn-mcp-bridge setup-oauth [instance]

Approves access in your browser and saves the OAuth settings for an instance.

  instance   A name (mydev01), a host or a URL. Falls back to the configured instance, then asks.`,
};

/**
 * @name answerCli
 * @description Answers the arguments that need no configuration: help, version and mistakes.
 * @param {string[]} args - The arguments after the program name
 * @param {object} options
 * @param {boolean} options.hasInstance - Whether an instance is configured
 * @param {boolean} options.isInteractive - Whether stdin is a terminal, so no MCP client is attached
 * @returns {{ text: string, code: number, banner?: boolean }|null} What to print and exit with, or null to carry on
 */
export function answerCli(args, { hasInstance, isInteractive }) {
	const [command, ...rest] = args;
	// The overview gets the header; help for one command stays short.
	const help = (topic) => ({ text: TOPICS[topic] || ROOT, code: 0, banner: !TOPICS[topic] });
	const wrong = (message, topic) => ({ text: `sn-mcp-bridge: ${message}\n\n${TOPICS[topic] || ROOT}`, code: 2 });

	if (command === undefined) return !hasInstance && isInteractive ? help() : null;
	if (command === "--version" || command === "-v") return { text: VERSION, code: 0 };
	if (command === "help") return help(rest[0]);
	if (command === "--help" || command === "-h") return help();
	if (!Object.hasOwn(TOPICS, command)) return wrong(`unknown command "${command}"`);
	if (rest.includes("--help") || rest.includes("-h")) return help(command);
	if (command === "setup-oauth") {
		const option = rest.find((arg) => arg.startsWith("-"));
		if (option) return wrong(`unknown option ${option}`, command);
		if (rest.length > 1) return wrong("setup-oauth takes one instance", command);
	}
	return null;
}

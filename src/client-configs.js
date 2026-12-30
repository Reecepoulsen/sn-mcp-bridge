/**
 * Where each AI client keeps its MCP servers, and the small pieces needed to read and write those
 * files. Shared by the setup and migrate commands.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** How an installed bridge is named to npx. Unversioned, npx may start an older cached copy. */
export const bridgePackage = "sn-mcp-bridge@latest";

/**
 * Where each client keeps its MCP servers. `key` is the object that holds them in a JSON file.
 * `project` is relative to the project folder. `user` is a function of the home folder and platform.
 */
export const CLIENTS = {
	claude: {
		label: "Claude Code",
		key: "mcpServers",
		project: ".mcp.json",
		user: (home) => path.join(home, ".claude.json"),
	},
	codex: {
		label: "OpenAI Codex",
		format: "toml",
		project: path.join(".codex", "config.toml"),
		user: (home) => path.join(home, ".codex", "config.toml"),
	},
	vscode: {
		label: "VS Code (GitHub Copilot)",
		key: "servers",
		stdio: true,
		project: path.join(".vscode", "mcp.json"),
		user: (home, platform) => platform === "darwin"
			? path.join(home, "Library", "Application Support", "Code", "User", "mcp.json")
			: platform === "win32"
				? path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Code", "User", "mcp.json")
				: path.join(home, ".config", "Code", "User", "mcp.json"),
	},
	cursor: {
		label: "Cursor",
		key: "mcpServers",
		project: path.join(".cursor", "mcp.json"),
		user: (home) => path.join(home, ".cursor", "mcp.json"),
	},
};

/**
 * @name indentOf
 * @description Finds the indentation a JSON file already uses, so edits match it.
 * @param {string} text - The file's text
 * @returns {string}
 */
export function indentOf(text) {
	return /^([ \t]+)\S/m.exec(text)?.[1] || "  ";
}

/**
 * @name tomlTableHeader
 * @description Matches the header of a server's table or its sub-tables in a Codex config.
 * @param {string} alias - The connection name
 * @returns {RegExp}
 */
export function tomlTableHeader(alias) {
	const name = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*("${name}"|'${name}'|${name})\\s*(\\.[^\\]]*)?\\]\\s*(#.*)?$`);
}

/**
 * @name tomlBlock
 * @description The Codex tables for one server.
 * @param {string} alias - The connection name
 * @param {object} server - The server entry
 * @returns {string}
 */
export function tomlBlock(alias, server) {
	const pairs = (object) => Object.entries(object).map(([name, value]) => `${name} = ${JSON.stringify(value)}`);
	const { env = {}, ...rest } = server;
	return [`[mcp_servers.${alias}]`, ...pairs(rest), "", `[mcp_servers.${alias}.env]`, ...pairs(env), ""].join("\n");
}

/**
 * @name configPath
 * @description Where a client's config lives for a scope.
 * @param {string} client - A key of CLIENTS
 * @param {"project"|"user"} scope - Whether the config is for this project or for the user
 * @param {object} options
 * @param {string} options.cwd - The project folder
 * @param {string} options.home - The user's home folder
 * @param {string} options.platform - process.platform
 * @returns {string}
 */
export function configPath(client, scope, { cwd, home, platform }) {
	const spec = CLIENTS[client];
	return scope === "project" ? path.join(cwd, spec.project) : spec.user(home, platform);
}

/**
 * @name readIfExists
 * @description Reads a file, or returns null when it is not there.
 * @param {string} file - The path
 * @returns {string|null}
 */
export function readIfExists(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

/**
 * @name runClaude
 * @description Runs the claude CLI. Returns null when it is not installed, so the caller can fall back.
 * @param {string[]} args - Arguments for claude
 * @param {string} [input] - Sent on stdin, for anything that should not show in the process list
 * @returns {string|null}
 */
export function runClaude(args, input) {
	try {
		return execFileSync("claude", args, { encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw new Error(`SnClient - runClaude: claude ${args.slice(0, 3).join(" ")} failed: ${(error.stderr || error.message).toString().trim()}`);
	}
}

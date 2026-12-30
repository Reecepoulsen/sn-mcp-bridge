/**
 * The `setup` command: adds the bridge to an AI client's MCP config so a project (or a whole user
 * account) can use it. It asks which client, whether the config is for this project or for the user,
 * which instance, and what to call the connection. It creates the config file when there is none and
 * otherwise adds one entry to it, leaving every other server alone. Nothing secret is written: the
 * entry holds only SN_INSTANCE, and `setup-oauth` handles authorization.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { askValue, askToConfirm, askChoice } from "./prompts.js";
import { setupOAuth, normalizeInstance, askForInstance } from "./setup-oauth.js";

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
 * @name defaultAlias
 * @description The connection name suggested for an instance, e.g. https://my-dev01.service-now.com → sn_my_dev01.
 * @param {string} instance - The instance URL
 * @returns {string}
 */
export function defaultAlias(instance) {
	return `sn_${new URL(instance).hostname.split(".")[0].toLowerCase().replace(/-/g, "_")}`;
}

/**
 * @name validateAlias
 * @description Checks a connection name is safe to use as a config key and a TOML bare key.
 * @param {string} alias - The name
 * @returns {string} The trimmed name
 */
export function validateAlias(alias) {
	const name = String(alias || "").trim();
	if (!/^[A-Za-z0-9_-]+$/.test(name)) {
		throw new Error(`SnClient - validateAlias: "${name}" is not a usable name. Use letters, numbers, "_" and "-" only.`);
	}
	return name;
}

/**
 * @name bridgeCommand
 * @description The command a client runs to start the bridge. A published install uses npx; a local
 * checkout is run by path, since the published package may be a different version.
 * @param {object} options
 * @param {string} [options.entry] - Path of the running entry script
 * @param {string} [options.platform] - process.platform
 * @param {boolean} [options.wrapForWindows] - Run through cmd /c, which Claude Code needs for npx on Windows
 * @returns {{ command: string, args: string[] }}
 */
export function bridgeCommand({ entry = process.argv[1] || "", platform = process.platform, wrapForWindows = false } = {}) {
	const installed = !entry || /[\\/]node_modules[\\/]/.test(entry);
	if (!installed) return { command: "node", args: [path.resolve(entry)] };
	return platform === "win32" && wrapForWindows
		? { command: "cmd", args: ["/c", "npx", "-y", "sn-mcp-bridge"] }
		: { command: "npx", args: ["-y", "sn-mcp-bridge"] };
}

/**
 * @name indentOf
 * @description Finds the indentation a JSON file already uses, so edits match it.
 * @param {string} text - The file's text
 * @returns {string}
 */
function indentOf(text) {
	return /^([ \t]+)\S/m.exec(text)?.[1] || "  ";
}

/**
 * @name mergeJsonConfig
 * @description Adds a server to the text of a JSON MCP config, creating the file's content when
 * there is none. Every other key and server is kept. A file that is not plain JSON (comments, for
 * example) is refused rather than rewritten.
 * @param {string|null} text - The current file text, or null when there is no file
 * @param {object} options
 * @param {string} options.key - The object that holds the servers ("mcpServers" or "servers")
 * @param {string} options.alias - The connection name
 * @param {object} options.server - The server entry
 * @param {boolean} [options.replace] - Overwrite an entry with the same name
 * @returns {{ content: string, action: "created"|"added"|"replaced"|"exists" }}
 */
export function mergeJsonConfig(text, { key, alias, server, replace = false }) {
	let root = {};
	if (text !== null && text.trim()) {
		try {
			root = JSON.parse(text);
		} catch (error) {
			throw new Error(`SnClient - mergeJsonConfig: the file is not plain JSON (${error.message}). It may have comments, which are left alone. Add this to "${key}" yourself: "${alias}": ${JSON.stringify(server)}`);
		}
		if (!root || typeof root !== "object" || Array.isArray(root)) {
			throw new Error("SnClient - mergeJsonConfig: the file does not hold a JSON object");
		}
	}
	if (root[key] === undefined) root[key] = {};
	if (!root[key] || typeof root[key] !== "object" || Array.isArray(root[key])) {
		throw new Error(`SnClient - mergeJsonConfig: "${key}" in the file is not an object`);
	}

	const had = Object.hasOwn(root[key], alias);
	if (had && !replace) return { content: text, action: "exists" };
	root[key][alias] = server;

	return {
		content: JSON.stringify(root, null, indentOf(text || "")) + "\n",
		action: text === null ? "created" : had ? "replaced" : "added",
	};
}

/**
 * @name tomlTableHeader
 * @description Matches the header of a server's table or its sub-tables in a Codex config.
 * @param {string} alias - The connection name
 * @returns {RegExp}
 */
function tomlTableHeader(alias) {
	const name = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*("${name}"|'${name}'|${name})\\s*(\\.[^\\]]*)?\\]\\s*(#.*)?$`);
}

/**
 * @name mergeTomlConfig
 * @description Adds a server to the text of a Codex config.toml. The new tables are appended, so the
 * rest of the file, comments included, is untouched.
 * @param {string|null} text - The current file text, or null when there is no file
 * @param {object} options
 * @param {string} options.alias - The connection name
 * @param {object} options.server - The server entry
 * @param {boolean} [options.replace] - Overwrite an entry with the same name
 * @returns {{ content: string, action: "created"|"added"|"replaced"|"exists" }}
 */
export function mergeTomlConfig(text, { alias, server, replace = false }) {
	const header = tomlTableHeader(alias);
	let base = text || "";
	const had = base.split("\n").some((line) => header.test(line));
	if (had && !replace) return { content: text, action: "exists" };

	if (had) {
		// Drop the old table and its sub-tables, up to the next table header.
		let skipping = false;
		base = base.split("\n").filter((line) => {
			if (/^\s*\[/.test(line)) skipping = header.test(line);
			return !skipping;
		}).join("\n");
	}

	const block = [
		`[mcp_servers.${alias}]`,
		`command = ${JSON.stringify(server.command)}`,
		`args = ${JSON.stringify(server.args)}`,
		"",
		`[mcp_servers.${alias}.env]`,
		...Object.entries(server.env).map(([name, value]) => `${name} = ${JSON.stringify(value)}`),
		"",
	].join("\n");
	const trimmed = base.replace(/\s+$/, "");

	return {
		content: (trimmed ? `${trimmed}\n\n` : "") + block,
		action: text === null ? "created" : had ? "replaced" : "added",
	};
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
function readIfExists(file) {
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
 * @returns {string|null}
 */
function runClaude(args) {
	try {
		return execFileSync("claude", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw new Error(`SnClient - runClaude: claude ${args.slice(0, 3).join(" ")} failed: ${(error.stderr || error.message).toString().trim()}`);
	}
}

/**
 * @name addServer
 * @description Writes the server into the client's config for a scope.
 * @param {object} options
 * @param {string} options.client - A key of CLIENTS
 * @param {"project"|"user"} options.scope - Project or user config
 * @param {string} options.alias - The connection name
 * @param {string} options.instance - The instance URL
 * @param {string} options.file - The config path
 * @param {object} options.bridge - The command and args from bridgeCommand
 * @param {boolean} options.replace - Overwrite an entry with the same name
 * @param {boolean} options.dryRun - Work out the action without writing
 * @param {function} options.claude - Runs the claude CLI; null result means it is missing
 * @returns {{ action: string, via: string }}
 */
function addServer({ client, scope, alias, instance, file, bridge, replace, dryRun, claude }) {
	const spec = CLIENTS[client];
	const env = { SN_INSTANCE: instance };
	const server = { ...(spec.stdio ? { type: "stdio" } : {}), command: bridge.command, args: bridge.args, env };
	const text = readIfExists(file);

	const merged = spec.format === "toml"
		? mergeTomlConfig(text, { alias, server, replace })
		: mergeJsonConfig(text, { key: spec.key, alias, server, replace });
	if (dryRun || merged.action === "exists") return { action: merged.action, via: "file" };

	// ~/.claude.json is Claude Code's live state file, so let Claude Code write it when it can.
	if (client === "claude" && scope === "user") {
		if (merged.action === "replaced") claude(["mcp", "remove", "--scope", "user", alias]);
		const out = claude(["mcp", "add", "--scope", "user", alias, "-e", `SN_INSTANCE=${instance}`, "--", bridge.command, ...bridge.args]);
		if (out !== null) return { action: merged.action, via: "claude CLI" };
	}

	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, merged.content);
	return { action: merged.action, via: "file" };
}

/**
 * @name setupClient
 * @description Runs the setup command's questions and writes the config.
 * @param {object} options
 * @param {string} [options.client] - A key of CLIENTS; asked when missing
 * @param {"project"|"user"} [options.scope] - Asked when missing
 * @param {string} [options.instance] - Instance name or URL; asked when missing
 * @param {string} [options.alias] - Connection name; asked when missing
 * @param {string} [options.cwd] - The project folder
 * @param {string} [options.home] - The user's home folder
 * @param {string} [options.platform] - process.platform
 * @param {string} [options.entry] - Path of the running entry script
 * @param {function} [options.choose] - Asks for one of a list; resolves to its value
 * @param {function} [options.ask] - Asks for a line of text
 * @param {function} [options.confirm] - Asks a yes/no question; takes { defaultYes }
 * @param {function} [options.askInstance] - Asks which instance
 * @param {function} [options.runOAuth] - Runs setup-oauth for the instance
 * @param {function} [options.claude] - Runs the claude CLI
 * @param {function} [options.log] - Writes a line
 * @param {boolean} [options.isInteractive] - Whether a person is at a terminal
 * @returns {Promise<boolean>} True when the config was written or already held the entry
 */
export async function setupClient({
	client,
	scope,
	instance,
	alias,
	cwd = process.cwd(),
	home = os.homedir(),
	platform = process.platform,
	entry = process.argv[1],
	choose = askChoice,
	ask = askValue,
	confirm = askToConfirm,
	askInstance = askForInstance,
	runOAuth = (url) => setupOAuth({ instance: url }),
	claude = runClaude,
	log = console.error,
	isInteractive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
}) {
	if (!isInteractive) {
		throw new Error("SnClient - setupClient: this command asks questions, so it has to be run by a person in an interactive terminal");
	}

	client = client || await choose("Which client do you want to set up?", Object.entries(CLIENTS).map(([value, spec]) => ({ value, label: spec.label })));
	if (!CLIENTS[client]) throw new Error(`SnClient - setupClient: unknown client "${client}". Choose one of: ${Object.keys(CLIENTS).join(", ")}`);
	const spec = CLIENTS[client];

	scope = scope || await choose("Should the MCP server be scoped to the project or to the user?", [
		{ value: "project", label: "Project", hint: configPath(client, "project", { cwd, home, platform }) },
		{ value: "user", label: "User", hint: configPath(client, "user", { cwd, home, platform }) },
	]);
	if (!["project", "user"].includes(scope)) throw new Error(`SnClient - setupClient: scope must be "project" or "user", not "${scope}"`);

	const typed = instance || await askInstance();
	if (!typed) throw new Error("SnClient - setupClient: no instance was given");
	instance = normalizeInstance(typed);

	const suggested = defaultAlias(instance);
	const checkName = (value) => {
		try {
			if (value.trim()) validateAlias(value);
		} catch {
			return 'Use letters, numbers, "_" and "-" only';
		}
	};
	alias = validateAlias(alias || (await ask("Name for this connection", { placeholder: suggested, validate: checkName })).trim() || suggested);

	const file = configPath(client, scope, { cwd, home, platform });
	const bridge = bridgeCommand({ entry, platform, wrapForWindows: client === "claude" });
	const common = { client, scope, alias, instance, file, bridge, claude };

	let { action } = addServer({ ...common, replace: false, dryRun: true });
	let replace = false;
	if (action === "exists") {
		log(`\n${file} already has a "${alias}" entry.`);
		replace = await confirm("Replace it?");
		if (!replace) {
			log("Left it as it is.");
			return true;
		}
		action = "replaced";
	}

	const verb = { created: "Create", added: "Add the entry to", replaced: "Replace the entry in" }[action];
	log(`\n${verb} ${file}:\n  name:     ${alias}\n  instance: ${instance}\n  runs:     ${[bridge.command, ...bridge.args].join(" ")}\n`);
	if (!(await confirm("Write it?", { defaultYes: true }))) {
		log("Cancelled. Nothing was written.");
		return false;
	}

	const written = addServer({ ...common, replace, dryRun: false });
	log(`Done${written.via === "claude CLI" ? " (added with the claude CLI)" : ""}. ${spec.label} will pick it up the next time it starts or reloads its MCP servers.`);
	if (client === "claude" && scope === "project") log("Claude Code asks you to approve a project's MCP servers the first time it sees one.");
	if (client === "codex" && scope === "project") log("Codex only reads a project's .codex/config.toml in a project you have marked as trusted.");

	if (await confirm("Set up OAuth for this instance now?", { defaultYes: true })) {
		await runOAuth(instance);
	} else {
		log(`Run this when you are ready: ${bridge.command === "node" ? `node "${bridge.args[0]}"` : "npx sn-mcp-bridge"} setup-oauth ${instance}`);
	}
	return true;
}

/**
 * @name parseSetupArgs
 * @description Reads `setup [client] [instance] [--scope x] [--alias y]`.
 * @param {string[]} args - The arguments after "setup"
 * @returns {{ client?: string, instance?: string, scope?: string, alias?: string }}
 */
export function parseSetupArgs(args) {
	const options = {};
	const positional = [];
	for (let i = 0; i < args.length; i++) {
		const flag = /^--(scope|alias)(?:=(.*))?$/.exec(args[i]);
		if (flag) options[flag[1]] = flag[2] ?? args[++i];
		else if (args[i].startsWith("--")) throw new Error(`SnClient - parseSetupArgs: unknown option ${args[i]}`);
		else positional.push(args[i]);
	}
	const [client, instance] = positional;
	return { client: client?.toLowerCase(), instance, ...options };
}

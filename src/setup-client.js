/**
 * The `setup` command: adds the bridge to an AI client's MCP config so a project (or a whole user
 * account) can use it. It asks which client, whether the config is for this project or for the user,
 * which instances, and what to call the connection. It creates the config file when there is none and
 * otherwise adds one entry to it, leaving every other server alone. Where the file already has a
 * bridge entry, its instances can be changed there, and separate entries per instance can be merged. Nothing secret is written: the
 * entry holds only SN_INSTANCES, and `setup-oauth` handles authorization.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askValue, askToConfirm, askChoice, askMany, Cancelled } from "./prompts.js";
import { setupOAuth, normalizeInstance, readStoredOAuth, savedInstances, shortInstance } from "./setup-oauth.js";
import { CLIENTS, configPath, indentOf, readIfExists, runClaude, tomlTableHeader, tomlBlock, bridgePackage } from "./client-configs.js";
import { planFile, applyChange, describeChange, offerMerge } from "./migrate.js";
import { listInstances } from "./instances.js";

export { CLIENTS, configPath };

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
		? { command: "cmd", args: ["/c", "npx", "-y", bridgePackage] }
		: { command: "npx", args: ["-y", bridgePackage] };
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

	const block = tomlBlock(alias, server);
	const trimmed = base.replace(/\s+$/, "");

	return {
		content: (trimmed ? `${trimmed}\n\n` : "") + block,
		action: text === null ? "created" : had ? "replaced" : "added",
	};
}

/**
 * @name addServer
 * @description Writes the server into the client's config for a scope.
 * @param {object} options
 * @param {string} options.client - A key of CLIENTS
 * @param {"project"|"user"} options.scope - Project or user config
 * @param {string} options.alias - The connection name
 * @param {string} options.instance - The SN_INSTANCES value
 * @param {string} options.file - The config path
 * @param {object} options.bridge - The command and args from bridgeCommand
 * @param {boolean} options.replace - Overwrite an entry with the same name
 * @param {boolean} options.dryRun - Work out the action without writing
 * @param {function} options.claude - Runs the claude CLI; null result means it is missing
 * @returns {{ action: string, via: string }}
 */
function addServer({ client, scope, alias, instance, file, bridge, replace, dryRun, claude }) {
	const spec = CLIENTS[client];
	const env = { SN_INSTANCES: instance };
	const server = { ...(spec.stdio ? { type: "stdio" } : {}), command: bridge.command, args: bridge.args, env };
	const text = readIfExists(file);

	const merged = spec.format === "toml"
		? mergeTomlConfig(text, { alias, server, replace })
		: mergeJsonConfig(text, { key: spec.key, alias, server, replace });
	if (dryRun || merged.action === "exists") return { action: merged.action, via: "file" };

	// ~/.claude.json is Claude Code's live state file, so let Claude Code write it when it can.
	if (client === "claude" && scope === "user") {
		if (merged.action === "replaced") claude(["mcp", "remove", "--scope", "user", alias]);
		const out = claude(["mcp", "add", "--scope", "user", alias, "-e", `SN_INSTANCES=${instance}`, "--", bridge.command, ...bridge.args]);
		if (out !== null) return { action: merged.action, via: "claude CLI" };
	}

	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, merged.content);
	return { action: merged.action, via: "file" };
}

/**
 * @name splitInstances
 * @description Reads instance names or URLs separated by commas or spaces.
 * @param {string} typed - What was typed
 * @returns {string[]} Instance URLs
 */
function splitInstances(typed) {
	return String(typed || "").split(/[\s,]+/).filter(Boolean).map(normalizeInstance);
}

/**
 * @name askForInstances
 * @description Asks which instances an entry should serve: a tick list of the ones already known,
 * then any others typed in.
 * @param {object} options
 * @param {string[]} options.known - Instance URLs that can be ticked
 * @param {string[]} options.current - Those the entry already serves, ticked to begin with
 * @param {function} options.chooseMany - Shows the tick list
 * @param {function} options.ask - Asks for a line of text
 * @returns {Promise<string[]>} Instance URLs
 */
async function askForInstances({ known, current, chooseMany, ask }) {
	const host = (url) => new URL(url).host;
	const picked = known.length === 0 ? [] : await chooseMany(
		"Which instances should it connect to? (space ticks, enter continues)",
		known.map((url) => ({ value: url, label: host(url), hint: readStoredOAuth(url) ? "authorized" : undefined })),
		current,
	);
	const typed = await ask(known.length ? "Any others to add? (names or URLs, or leave empty)" : "Which instances? (separate several with commas)", {
		placeholder: "mydev01, mytest01",
		validate: (value) => {
			try {
				if (splitInstances(value).length === 0 && picked.length === 0) return "Name at least one instance";
			} catch {
				return "Enter instance names, hosts or URLs";
			}
		},
	});
	return [...picked, ...splitInstances(typed)];
}

/**
 * @name setupClient
 * @description Runs the setup command's questions and writes the config.
 * @param {object} options
 * @param {string} [options.client] - A key of CLIENTS; asked when missing
 * @param {"project"|"user"} [options.scope] - Asked when missing
 * @param {string[]} [options.instances] - Instance names or URLs; asked when missing
 * @param {string} [options.alias] - Connection name; asked when missing
 * @param {string} [options.cwd] - The project folder
 * @param {string} [options.home] - The user's home folder
 * @param {string} [options.platform] - process.platform
 * @param {string} [options.entry] - Path of the running entry script
 * @param {function} [options.choose] - Asks for one of a list; resolves to its value
 * @param {function} [options.chooseMany] - Asks for any number of a list; resolves to their values
 * @param {function} [options.ask] - Asks for a line of text
 * @param {function} [options.confirm] - Asks a yes/no question; takes { defaultYes }
 * @param {function} [options.known] - The instances already authorized
 * @param {function} [options.runOAuth] - Runs setup-oauth for one instance
 * @param {function} [options.claude] - Runs the claude CLI
 * @param {function} [options.log] - Writes a line
 * @param {boolean} [options.isInteractive] - Whether a person is at a terminal
 * @returns {Promise<boolean>} True when the config was written or already held the entry
 */
export async function setupClient({
	client,
	scope,
	instances,
	alias,
	cwd = process.cwd(),
	home = os.homedir(),
	platform = process.platform,
	entry = process.argv[1],
	choose = askChoice,
	chooseMany = askMany,
	ask = askValue,
	confirm = askToConfirm,
	known = savedInstances,
	runOAuth = (url) => setupOAuth({ instance: url }),
	claude = runClaude,
	log = console.error,
	isInteractive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
}) {
	if (!isInteractive) {
		throw new Error("SnClient - setupClient: this command asks questions, so it has to be run by a person in an interactive terminal");
	}

	const run = entry && !/[\\/]node_modules[\\/]/.test(entry) ? `node "${path.resolve(entry)}"` : "npx sn-mcp-bridge";
	client = client || await choose("Which client do you want to set up?", Object.entries(CLIENTS).map(([value, spec]) => ({ value, label: spec.label })));
	if (!CLIENTS[client]) throw new Error(`SnClient - setupClient: unknown client "${client}". Choose one of: ${Object.keys(CLIENTS).join(", ")}`);
	const spec = CLIENTS[client];

	scope = scope || await choose("Should the MCP server be scoped to the project or to the user?", [
		{ value: "project", label: "Project", hint: configPath(client, "project", { cwd, home, platform }) },
		{ value: "user", label: "User", hint: configPath(client, "user", { cwd, home, platform }) },
	]);
	if (!["project", "user"].includes(scope)) throw new Error(`SnClient - setupClient: scope must be "project" or "user", not "${scope}"`);

	const file = configPath(client, scope, { cwd, home, platform });
	const host = (url) => new URL(url).host;
	const unique = (urls) => listInstances({ SN_INSTANCES: urls.join(" ") });

	await offerMerge({ client, scope, file, confirm, claude, log });

	// One entry serves every instance, so an existing one is changed unless a different name was asked for.
	const found = planFile(client, file, { instances: [] }).change;
	const existing = found?.merged.length === 1 && (!alias || alias === found.name) ? found : null;
	const current = existing ? listInstances(existing.before[existing.name].env) : [];
	if (existing) log(`\n"${existing.name}" in ${file} connects to ${current.map(host).join(", ")}.`);

	// Instances named on the command line are added; ticking them instead can also take some away.
	instances = instances?.length
		? unique([...current, ...instances.map(normalizeInstance)])
		: unique(await askForInstances({ known: unique([...current, ...known()]), current, chooseMany, ask }));
	if (instances.length === 0) throw new Error("SnClient - setupClient: no instance was given");

	const offerOAuth = async () => {
		const pending = instances.filter((url) => !readStoredOAuth(url));
		if (pending.length === 0) {
			log("Every instance is already authorized.");
			return;
		}
		const later = () => pending.forEach((url) => log(`  ${run} setup-oauth ${shortInstance(url)}`));
		if (!(await confirm(`Set up OAuth for ${pending.map(host).join(", ")} now?`, { defaultYes: true }))) {
			log("Run these when you are ready:");
			later();
			return;
		}
		for (const [index, url] of [...pending].entries()) {
			log(`\n${host(url)} (${index + 1} of ${pending.length})`);
			try {
				await runOAuth(url);
				pending.splice(pending.indexOf(url), 1);
			} catch (error) {
				if (error instanceof Cancelled) throw error;
				log(`Could not authorize ${host(url)}: ${error.message}`);
			}
		}
		if (pending.length) {
			log("\nStill to authorize:");
			later();
		}
	};

	if (existing) {
		if (instances.join() === current.join()) {
			log("No change to its instances.");
		} else {
			const { change } = planFile(client, file, { instances });
			log(describeChange(change));
			if (!(await confirm("Update this entry?", { defaultYes: true }))) {
				log("Cancelled. Nothing was written.");
				return false;
			}
			applyChange(change, scope, claude);
			log(`Done. ${spec.label} will pick it up the next time it starts or reloads its MCP servers.`);
		}
		await offerOAuth();
		return true;
	}

	const instance = instances.map(shortInstance).join(",");
	const taken = (name) => addServer({ client, scope, alias: name, instance, file, bridge: bridgeCommand({ entry, platform }), claude, replace: false, dryRun: true }).action === "exists";
	const suggested = taken("sn-mcp-bridge") ? `sn_${new URL(instances[0]).hostname.split(".")[0].toLowerCase().replace(/-/g, "_")}` : "sn-mcp-bridge";
	const checkName = (value) => {
		try {
			if (value.trim()) validateAlias(value);
		} catch {
			return 'Use letters, numbers, "_" and "-" only';
		}
	};
	alias = validateAlias(alias || (await ask("Name for this connection", { placeholder: suggested, validate: checkName })).trim() || suggested);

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
	log(`\n${verb} ${file}:\n  name:     ${alias}\n  instances: ${instances.map(host).join(", ")}\n  runs:     ${[bridge.command, ...bridge.args].join(" ")}\n`);
	if (!(await confirm("Write it?", { defaultYes: true }))) {
		log("Cancelled. Nothing was written.");
		return false;
	}

	const written = addServer({ ...common, replace, dryRun: false });
	log(`Done${written.via === "claude CLI" ? " (added with the claude CLI)" : ""}. ${spec.label} will pick it up the next time it starts or reloads its MCP servers.`);
	if (client === "claude" && scope === "project") log("Claude Code asks you to approve a project's MCP servers the first time it sees one.");
	if (client === "codex" && scope === "project") log("Codex only reads a project's .codex/config.toml in a project you have marked as trusted.");

	await offerOAuth();
	return true;
}

/**
 * @name parseSetupArgs
 * @description Reads `setup [client] [instance...] [--scope x] [--alias y]`.
 * @param {string[]} args - The arguments after "setup"
 * @returns {{ client?: string, instances: string[], scope?: string, alias?: string }}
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
	const [client, ...rest] = positional;
	const instances = rest.flatMap((word) => word.split(",")).filter(Boolean);
	return { client: client?.toLowerCase(), instances, ...options };
}

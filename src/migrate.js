/**
 * The `migrate` command: merges MCP entries that each connect the bridge to one instance into a
 * single entry that serves them all. It only edits what it fully understands, shows the change and
 * asks first, and keeps no backup, because a backup would keep a copy of any password in the config.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLIENTS, configPath, indentOf, readIfExists, runClaude, tomlTableHeader, tomlBlock, bridgePackage } from "./client-configs.js";
import { describeEntry } from "./cleanup-config.js";
import { listInstances, envPrefix, SETTINGS } from "./instances.js";
import { askToConfirm } from "./prompts.js";
import { CACHE_DIR } from "./oauth.js";

const ASKED_FILE = path.join(CACHE_DIR, "migrations.json");
const PACKAGE = /^sn-mcp-bridge(@.+)?$/;

/**
 * @name launcher
 * @description Splits an entry's command into a secretless-ai wrapper, if it has one, and the bridge it starts.
 * @param {object} server - The server entry
 * @returns {{ words: string[], only: string[]|null, prefix: string[], id: string }|null} Null when it does not run the bridge
 */
function launcher(server) {
	const words = [server.command, ...(server.args || [])];
	if (!words.every((word) => typeof word === "string")) return null;

	const separator = words.indexOf("--");
	const prefix = separator === -1 ? [] : words.slice(0, separator + 1);
	const inner = words.slice(prefix.length);
	const script = inner.find((word) => /sn-mcp-bridge[\\/]src[\\/]index\.js$/.test(word));
	const id = inner.some((word) => PACKAGE.test(word)) ? "package" : script;
	if (!id) return null;

	let only = null;
	if (prefix.length) {
		const flag = prefix.findIndex((word) => word === "--only");
		if (!prefix.some((word) => word.startsWith("secretless-ai")) || flag === -1) return { id, unknown: true };
		only = prefix[flag + 1].split(",").map((name) => name.trim());
	}
	return { words: inner, only, prefix, id };
}

/**
 * @name planMerge
 * @description Works out the one entry that can replace several.
 * @param {Array<[string, object]>} servers - Every server in a config, as [name, entry]
 * @param {object} [options]
 * @param {string[]} [options.instances] - The instances the result should hold, for changing an entry
 * that already exists. Empty keeps the ones it has. A single entry is then enough to plan from.
 * @returns {{ name: string, server: object, merged: string[], notes: string[] }|null}
 */
export function planMerge(servers, { instances } = {}) {
	const notes = [];
	const candidates = [];

	for (const [name, server] of servers) {
		const launch = launcher(server || {});
		if (!launch || server.disabled) continue;
		let urls = [];
		try {
			// A ${VAR} is filled in by the client, so what it stands for is not known here.
			if (!JSON.stringify(server.env || {}).includes("${")) urls = listInstances(server.env || {});
		} catch {
			// Reported below.
		}
		if (launch.unknown || !urls.length) {
			notes.push(`"${name}" ${launch.unknown ? "starts the bridge through a wrapper this command does not know" : "does not say which instance it uses"}, so it was left alone.`);
		} else if (launch.only?.some((word) => SETTINGS.some((setting) => word === `SN_${setting}`))) {
			notes.push(`"${name}" injects a secret that is not named for its instance, so it was left alone. Store it as ${envPrefix(urls[0])}_<SETTING> and run migrate again.`);
		} else {
			const { command, args, env, ...rest } = server;
			candidates.push({ name, urls, env: env || {}, rest, launch });
		}
	}
	if (!candidates.length) return null;

	const [base] = candidates;
	const env = {};
	const urls = [];
	const only = new Set();
	const merged = [];
	for (const entry of candidates) {
		if (entry.launch.id !== base.launch.id || JSON.stringify(entry.rest) !== JSON.stringify(base.rest)) {
			notes.push(`"${entry.name}" is set up differently from "${base.name}", so it was left alone.`);
			continue;
		}
		// An unprefixed setting only ever meant this entry's instance, so it takes that name.
		const own = {};
		for (const [key, value] of Object.entries(entry.env)) {
			if (key === "SN_INSTANCE" || key === "SN_INSTANCES") continue;
			const setting = SETTINGS.find((candidate) => key === `SN_${candidate}`);
			if (!setting || entry.urls.length > 1) own[key] = value;
			else own[`${envPrefix(entry.urls[0])}_${setting}`] ??= entry.env[`${envPrefix(entry.urls[0])}_${setting}`] ?? value;
		}
		const clash = Object.keys(own).find((key) => key in env && env[key] !== own[key]);
		if (clash) {
			notes.push(`"${entry.name}" has a different ${clash} from another entry, so it was left alone.`);
			continue;
		}
		Object.assign(env, own);
		urls.push(...entry.urls);
		entry.launch.only?.forEach((name) => only.add(name));
		merged.push(entry.name);
	}
	const editing = Boolean(instances);
	if (merged.length < (editing ? 1 : 2)) return null;
	const all = listInstances({ SN_INSTANCES: (instances?.length ? instances : urls).join(" ") });
	// Settings named for an instance that is being dropped go with it.
	const kept = all.map((url) => `${envPrefix(url)}_`);
	for (const url of urls) {
		const prefix = `${envPrefix(url)}_`;
		if (!kept.includes(prefix)) SETTINGS.forEach((setting) => delete env[prefix + setting]);
	}

	// A plain npx run can start a cached copy from before one entry could serve several.
	const words = base.launch.words.map((word) => (PACKAGE.test(word) ? bridgePackage : word));
	const wrapped = candidates.find((entry) => merged.includes(entry.name) && entry.launch.only);
	if (wrapped) {
		const prefix = [...wrapped.launch.prefix];
		prefix[prefix.indexOf("--only") + 1] = [...only].join(",");
		words.unshift(...prefix);
	}

	const taken = new Set(servers.map(([name]) => name).filter((name) => !merged.includes(name)));
	const name = editing && merged.length === 1 ? merged[0] : ["sn-mcp-bridge", "sn_mcp_bridge", merged[0]].find((candidate) => !taken.has(candidate));
	const [command, ...args] = words;
	return { name, server: { ...base.rest, command, args, env: { SN_INSTANCES: all.join(","), ...env } }, merged, notes };
}

/**
 * @name parseToml
 * @description Reads the server tables of a Codex config in the plain form `setup` writes. An entry
 * written any other way is reported rather than guessed at.
 * @param {string} text - The file text
 * @returns {{ servers: Array<[string, object]>, notes: string[] }}
 */
function parseToml(text) {
	const servers = new Map();
	const unreadable = new Set();
	let current = null;
	let target = null;

	for (const line of text.split("\n")) {
		if (/^\s*(#.*)?$/.test(line)) continue;
		if (/^\s*\[/.test(line)) {
			const header = /^\s*\[\s*mcp_servers\s*\.\s*([A-Za-z0-9_-]+)\s*(?:\.\s*([^\]]+?))?\s*\]\s*$/.exec(line);
			current = header?.[1] ?? null;
			target = null;
			if (!current) continue;
			if (!servers.has(current)) servers.set(current, {});
			if (!header[2]) target = servers.get(current);
			else if (header[2] === "env") target = servers.get(current).env = {};
			else unreadable.add(current);
		} else if (target) {
			const pair = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/.exec(line);
			try {
				target[pair[1]] = JSON.parse(pair[2]);
			} catch {
				unreadable.add(current);
			}
		}
	}

	const notes = [...unreadable].filter((name) => launcher(servers.get(name))).map((name) => `"${name}" is written in a form this command cannot safely edit, so it was left alone.`);
	return { servers: [...servers].filter(([name]) => !unreadable.has(name)), notes };
}

/**
 * @name replaceToml
 * @description Removes the merged tables from a Codex config and appends the new one. Comments and
 * blank lines before a table that stays are kept.
 * @param {string} text - The file text
 * @param {object} plan - From planMerge
 * @returns {string}
 */
function replaceToml(text, plan) {
	const headers = plan.merged.map(tomlTableHeader);
	const kept = [];
	let skipping = false;
	let held = [];
	for (const line of text.split("\n")) {
		if (/^\s*\[/.test(line)) {
			const wasSkipping = skipping;
			skipping = headers.some((header) => header.test(line));
			if (wasSkipping && !skipping) kept.push(...held);
			held = [];
		}
		if (!skipping) kept.push(line);
		else if (/^\s*(#.*)?$/.test(line)) held.push(line);
		else held = [];
	}
	const rest = kept.join("\n").replace(/\s+$/, "");
	return (rest ? `${rest}\n\n` : "") + tomlBlock(plan.name, plan.server);
}

/**
 * @name planFile
 * @description Plans the merge for one client config file.
 * @param {string} client - A key of CLIENTS
 * @param {string} file - The config path
 * @param {object} [options] - Passed to planMerge
 * @returns {{ change: object|null, notes: string[] }}
 */
export function planFile(client, file, options) {
	const text = readIfExists(file);
	if (text === null || !text.trim()) return { change: null, notes: [] };
	const spec = CLIENTS[client];
	let servers;
	let notes = [];
	let config;

	if (spec.format === "toml") {
		({ servers, notes } = parseToml(text));
	} else {
		try {
			config = JSON.parse(text);
		} catch {
			return { change: null, notes: text.includes("sn-mcp-bridge") ? [`${file} is not plain JSON, so it was left alone.`] : [] };
		}
		servers = Object.entries(config?.[spec.key] || {});
	}

	const plan = planMerge(servers, options);
	if (!plan) return { change: null, notes };

	let content;
	if (spec.format === "toml") {
		content = replaceToml(text, plan);
	} else {
		for (const name of plan.merged) delete config[spec.key][name];
		config[spec.key][plan.name] = plan.server;
		content = JSON.stringify(config, null, indentOf(text)) + "\n";
	}
	const before = Object.fromEntries(servers.filter(([name]) => plan.merged.includes(name)));
	return { change: { client, file, content, before, ...plan }, notes: [...notes, ...plan.notes] };
}

/**
 * @name planMigration
 * @description Plans the merge for every client config in a scope. Nothing is written.
 * @param {object} options
 * @param {"project"|"user"} options.scope - This folder's configs or the user account's
 * @param {string} options.cwd - The project folder
 * @param {string} options.home - The user's home folder
 * @param {string} options.platform - process.platform
 * @returns {{ changes: object[], notes: string[] }}
 */
export function planMigration({ scope, cwd, home, platform }) {
	const results = Object.keys(CLIENTS).map((client) => planFile(client, configPath(client, scope, { cwd, home, platform })));
	return { changes: results.map((result) => result.change).filter(Boolean), notes: results.flatMap((result) => result.notes) };
}

/**
 * @name applyChange
 * @description Writes one planned change.
 * @param {object} change - From planFile
 * @param {"project"|"user"} scope - The scope it was planned for
 * @param {function} claude - Runs the claude CLI; a null result means it is missing
 */
export function applyChange(change, scope, claude) {
	// ~/.claude.json is Claude Code's live state file, so let Claude Code write it when it can.
	if (change.client === "claude" && scope === "user" && claude(["--version"]) !== null) {
		const remove = (name) => claude(["mcp", "remove", "--scope", "user", name]);
		const reused = change.merged.filter((name) => name === change.name);
		reused.forEach(remove);
		try {
			// On stdin, since the entry can hold a password.
			claude(["mcp", "add-json", "--scope", "user", change.name, "-"], JSON.stringify(change.server));
			change.merged.filter((name) => !reused.includes(name)).forEach(remove);
			return;
		} catch {
			// Write the file instead, so an entry removed above is not lost.
		}
	}
	fs.mkdirSync(path.dirname(change.file), { recursive: true });
	fs.writeFileSync(change.file, change.content);
}

/**
 * @name describeChange
 * @description Renders a planned change with secrets masked.
 * @param {object} change - From planFile
 * @returns {string}
 */
export function describeChange(change) {
	const before = Object.entries(change.before).map(([name, server]) => `  "${name}"\n${describeEntry(server)}`).join("\n");
	return `\n${change.file}\nReplace:\n${before}\nWith:\n  "${change.name}"\n${describeEntry(change.server)}`;
}

/**
 * @name migrate
 * @description Runs the migrate command.
 * @param {object} [options]
 * @param {"project"|"user"} [options.scope] - This folder's configs or the user account's
 * @param {string} [options.cwd] - The project folder
 * @param {string} [options.home] - The user's home folder
 * @param {string} [options.platform] - process.platform
 * @param {function} [options.confirm] - Asks a yes/no question
 * @param {function} [options.claude] - Runs the claude CLI
 * @param {function} [options.log] - Writes a line
 * @param {boolean} [options.isInteractive] - Whether a person is at a terminal
 * @returns {Promise<boolean>} False when the person declined
 */
export async function migrate({
	scope = "project",
	cwd = process.cwd(),
	home = os.homedir(),
	platform = process.platform,
	confirm = askToConfirm,
	claude = runClaude,
	log = console.error,
	isInteractive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
} = {}) {
	if (!isInteractive) throw new Error("SnClient - migrate: this command asks before changing files, so it has to be run by a person in an interactive terminal");
	if (!["project", "user"].includes(scope)) throw new Error(`SnClient - migrate: scope must be "project" or "user", not "${scope}"`);

	const { changes, notes } = planMigration({ scope, cwd, home, platform });
	notes.forEach((note) => log(`Note: ${note}`));
	if (!changes.length) {
		log(`Nothing to migrate: no ${scope} config has more than one sn-mcp-bridge entry that can be merged.`);
		return true;
	}

	changes.forEach((change) => log(describeChange(change)));
	log("\nOne entry can then reach every instance, and each tool call names the one it means.");
	log("Permissions you granted under the old names will not carry over, and allowing a tool will allow it on every instance in the entry. No backup is kept.\n");
	if (!(await confirm("Merge these entries?"))) {
		log("Left your config files unchanged.");
		return false;
	}

	changes.forEach((change) => applyChange(change, scope, claude));
	log("Migrated. Restart or reconnect your MCP client to use the new entry.");
	return true;
}

/**
 * @name offerMigration
 * @description Asks, the first time only for a project folder, whether to merge its entries.
 * @param {object} options - As for migrate, with `command` naming how to run it later
 */
export async function offerMigration({ command, ...options }) {
	const { cwd, home, platform, log } = options;
	let asked = {};
	try {
		asked = JSON.parse(fs.readFileSync(ASKED_FILE, "utf8"));
	} catch {
		// Not asked anywhere yet.
	}
	const folder = path.resolve(cwd);
	if (asked[folder] || !planMigration({ scope: "project", cwd, home, platform }).changes.length) return;

	log("\nThis project has a separate sn-mcp-bridge entry for each instance. They can now be one.");
	if (!(await migrate({ ...options, scope: "project" }))) log(`You won't be asked again here. To do it later, run: ${command} migrate`);

	fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
	fs.writeFileSync(ASKED_FILE, JSON.stringify({ ...asked, [folder]: new Date().toISOString() }, null, 2), { mode: 0o600 });
}

/**
 * @name parseMigrateArgs
 * @description Reads `migrate [--scope x]`.
 * @param {string[]} args - The arguments after "migrate"
 * @returns {{ scope?: string }}
 */
export function parseMigrateArgs(args) {
	const options = {};
	for (let i = 0; i < args.length; i++) {
		const flag = /^--scope(?:=(.*))?$/.exec(args[i]);
		if (!flag) throw new Error(`SnClient - parseMigrateArgs: unknown argument ${args[i]}`);
		options.scope = flag[1] ?? args[++i];
	}
	return options;
}

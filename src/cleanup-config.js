/**
 * Removes an instance's username and password from a project's MCP client config once OAuth has
 * replaced them. Only project-level JSON files are edited. No backup is written, because a backup
 * would keep a copy of the password on disk.
 */

import fs from "node:fs";
import path from "node:path";

const CONFIG_FILES = [".mcp.json", ".cursor/mcp.json", ".vscode/mcp.json"];

/**
 * @name credentialNames
 * @description The env var names that can hold Basic Auth credentials for an instance.
 * @param {string} instance - The instance URL
 * @returns {string[]}
 */
function credentialNames(instance) {
	const name = new URL(instance).hostname.split(".")[0].toUpperCase().replace(/-/g, "_");
	return [`SN_${name}_USERNAME`, `SN_${name}_PASSWORD`, "SN_USERNAME", "SN_PASSWORD"];
}

/**
 * @name runsThisBridge
 * @description Whether a config entry runs the same code as this command. Removing the password from
 * an entry that runs an older bridge, which cannot read the saved OAuth app, would break it.
 * @param {string[]} words - The entry's command and arguments
 * @param {string} entry - Path of the running entry script
 * @param {string} cwd - Directory that relative paths resolve against
 * @returns {boolean}
 */
function runsThisBridge(words, entry, cwd) {
	const installed = /[\\/]node_modules[\\/]/.test(entry);
	return installed
		? words.some((word) => word === "sn-mcp-bridge" || word === "sn-mcp-bridge@latest")
		: words.some((word) => word.endsWith(".js") && path.resolve(cwd, word) === path.resolve(entry));
}

/**
 * @name withoutCredentials
 * @description Builds a copy of a server entry without the named credentials, dropping a
 * secretless-ai wrapper that has nothing left to inject.
 * @param {object} server - The server entry
 * @param {string[]} names - Env var names to remove
 * @returns {object|null} The new entry, or null when there is nothing to remove
 */
function withoutCredentials(server, names) {
	const next = structuredClone(server);
	let changed = false;

	for (const name of names) {
		if (next.env && name in next.env) {
			delete next.env[name];
			changed = true;
		}
	}

	const args = next.args || [];
	const separator = args.indexOf("--");
	const flag = args.findIndex((arg) => arg === "--only" || arg.startsWith("--only="));
	const isWrapper = [next.command, ...args.slice(0, separator)].some((word) => word?.startsWith("secretless-ai"));

	if (isWrapper && flag !== -1 && separator > flag) {
		const inline = args[flag].startsWith("--only=");
		const listed = (inline ? args[flag].slice("--only=".length) : args[flag + 1]).split(",");
		const kept = listed.filter((name) => !names.includes(name.trim()));

		if (kept.length !== listed.length) {
			changed = true;
			if (kept.length === 0) {
				[next.command, ...next.args] = args.slice(separator + 1);
			} else if (inline) {
				args[flag] = `--only=${kept.join(",")}`;
			} else {
				args[flag + 1] = kept.join(",");
			}
		}
	}

	return changed ? next : null;
}

/**
 * @name describeEntry
 * @description Renders a server entry for display with secret values masked.
 * @param {object} server - The server entry
 * @returns {string}
 */
function describeEntry(server) {
	const env = Object.entries(server.env || {})
		.map(([name, value]) => `${name}=${/PASSWORD|SECRET|TOKEN|COOKIE/i.test(name) ? "********" : value}`);
	return `    command: ${[server.command, ...(server.args || [])].join(" ")}\n    env:     ${env.join(", ") || "(none)"}`;
}

/**
 * @name planCleanup
 * @description Reads the project's MCP configs and works out which entries for this instance can
 * have their credentials removed. Nothing is written.
 * @param {object} options
 * @param {string} options.instance - The instance URL
 * @param {string} options.cwd - The project directory
 * @param {string} options.entry - Path of the running entry script
 * @returns {{ files: object[], changes: object[], notes: string[] }}
 */
export function planCleanup({ instance, cwd, entry }) {
	const names = credentialNames(instance);
	const host = new URL(instance).host;
	const files = [];
	const changes = [];
	const notes = [];

	for (const relative of CONFIG_FILES) {
		const file = path.join(cwd, relative);
		if (!fs.existsSync(file)) continue;

		const text = fs.readFileSync(file, "utf8");
		let config;
		try {
			config = JSON.parse(text);
		} catch {
			notes.push(`${relative} is not plain JSON, so it was left alone. Remove ${names[0]} and ${names[1]} from it yourself.`);
			continue;
		}

		let touched = false;
		for (const servers of [config.mcpServers, config.servers]) {
			for (const [serverName, server] of Object.entries(servers || {})) {
				const target = server.env?.SN_INSTANCE;
				if (!target || !URL.canParse(target) || new URL(target).host !== host) continue;

				const next = withoutCredentials(server, names);
				if (!next) continue;

				if (!runsThisBridge([server.command, ...(server.args || [])], entry, cwd)) {
					notes.push(`${relative} "${serverName}" runs a different copy of the bridge, which may not support the saved OAuth app, so it was left alone.`);
					continue;
				}

				servers[serverName] = next;
				touched = true;
				changes.push({ file: relative, serverName, before: describeEntry(server), after: describeEntry(next) });
			}
		}

		if (touched) {
			const indent = /^[ \t]+/m.exec(text)?.[0] || "\t";
			files.push({ file, content: JSON.stringify(config, null, indent) + "\n" });
		}
	}

	const toml = path.join(cwd, ".codex/config.toml");
	if (fs.existsSync(toml) && names.slice(0, 2).some((name) => fs.readFileSync(toml, "utf8").includes(name))) {
		notes.push(`.codex/config.toml mentions ${names[0]} or ${names[1]}. Remove them yourself; TOML files are not edited.`);
	}

	return { files, changes, notes };
}

/**
 * @name cleanupConfigs
 * @description Shows the planned config edits and applies them if the user agrees.
 * @param {object} options
 * @param {string} options.instance - The instance URL
 * @param {string} options.cwd - The project directory
 * @param {string} options.entry - Path of the running entry script
 * @param {function} options.confirm - Asks the user to approve; resolves to a boolean
 * @param {function} options.log - Writes a line of progress
 * @returns {boolean} True when files were changed
 */
export async function cleanupConfigs({ instance, cwd, entry, confirm, log }) {
	const { files, changes, notes } = planCleanup({ instance, cwd, entry });
	notes.forEach((note) => log(`Note: ${note}`));

	if (changes.length === 0) {
		log("No project MCP config entries need their password removed. Check any global configs yourself.");
		return false;
	}

	log("\nThe password is no longer needed. These entries can be cleaned up:");
	for (const { file, serverName, before, after } of changes) {
		log(`\n  ${file} → "${serverName}"\n  Before:\n${before}\n  After:\n${after}`);
	}
	log("\nNo backup is kept. To go back to Basic Auth you would have to add the credentials again.");
	log("Stored secrets (keychain, shell profile) and global configs are not touched.\n");

	if (!(await confirm("Apply these changes? [y/N] "))) {
		log("Left your config files unchanged.");
		return false;
	}

	for (const { file, content } of files) fs.writeFileSync(file, content);
	log("Updated. Restart or reconnect the MCP server to use the new config.");
	return true;
}

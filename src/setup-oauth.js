/**
 * The `setup-oauth` command: moves a Basic Auth configuration to OAuth. After the user confirms, it
 * creates an OAuth application on the instance, authorizes it in the browser, proves the token works
 * for UI sessions, and only then saves it so later runs use OAuth.
 *
 * The record is created through the Table API rather than a background script on purpose: the
 * instance logs the full text of background scripts, which would expose the client secret.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { SnClient, formatScriptResult } from "./sn-client.js";
import { OAuthProvider, DEFAULT_REDIRECT_URI, CACHE_DIR } from "./oauth.js";
import { planGlobalContext, withGlobalContext } from "./code_management_and_migration/dev-context.js";
import { cleanupConfigs } from "./cleanup-config.js";

export const CONFIG_FILE = path.join(CACHE_DIR, "config.json");

const TABLE = "/api/now/table/oauth_entity";

/**
 * @name setupOAuthCommand
 * @description Builds the command a user can paste to run setup-oauth for an instance. A local
 * checkout is run by path, since the published package may be a different version.
 * @param {string} instance - The instance URL
 * @param {string} [entry] - Path of the running entry script
 * @returns {string}
 */
export function setupOAuthCommand(instance, entry = process.argv[1] || "") {
	const installed = !entry || /[\\/]node_modules[\\/]/.test(entry);
	const run = installed ? "npx sn-mcp-bridge" : `node "${entry}"`;
	return `SN_INSTANCE=${instance} ${run} setup-oauth`;
}

/**
 * @name readConfig
 * @description Reads the saved OAuth apps. A missing file is empty; an unreadable one is an error,
 * so a damaged file is never silently overwritten or ignored.
 * @returns {object} A map of instance host → OAuth app settings
 */
function readConfig() {
	try {
		return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") return {};
		throw new Error(`SnClient - readConfig: could not read ${CONFIG_FILE}: ${error.message}`);
	}
}

/**
 * @name readStoredOAuth
 * @description Returns the OAuth app saved by setup-oauth for an instance.
 * @param {string} instance - The instance URL
 * @returns {{ clientId: string, clientSecret: string, redirectUri: string }|null}
 */
export function readStoredOAuth(instance) {
	return readConfig()[new URL(instance).host] || null;
}

/**
 * @name writeStoredOAuth
 * @description Saves an OAuth app for an instance with owner-only permissions.
 * @param {string} instance - The instance URL
 * @param {object} settings - clientId, clientSecret and redirectUri
 */
function writeStoredOAuth(instance, settings) {
	const config = readConfig();
	config[new URL(instance).host] = settings;
	fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
	fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
}

/**
 * @name askToConfirm
 * @description Asks a yes/no question on the terminal. Anything but yes, including closed input, is no.
 * @param {string} question - The question to show
 * @returns {Promise<boolean>}
 */
function askToConfirm(question) {
	const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
	return new Promise((resolve) => {
		prompt.on("close", () => resolve(false));
		prompt.question(question, (answer) => {
			resolve(/^y(es)?$/i.test(answer.trim()));
			prompt.close();
		});
	});
}

/**
 * @name assertScriptRuns
 * @description Proves the client can run a script, which needs a working UI session.
 * @param {object} client - The SnClient instance
 */
async function assertScriptRuns(client) {
	const test = await client.executeScript("gs.print('sn-mcp-bridge oauth ok');");
	if (!formatScriptResult(test).includes("sn-mcp-bridge oauth ok")) {
		throw new Error("SnClient - setupOAuth: the test script did not return its output");
	}
}

/**
 * @name setupOAuth
 * @description Runs the setup-oauth command.
 * @param {object} options
 * @param {string} options.instance - The instance URL
 * @param {string} options.username - Basic Auth username
 * @param {string} options.password - Basic Auth password
 * @param {string} [options.redirectUri] - Loopback redirect URL for the new app
 * @param {function} [options.confirm] - Asks the user to approve; resolves to a boolean
 * @param {function} [options.createProvider] - Builds the OAuth token provider
 * @param {function} [options.log] - Writes a line of progress
 * @param {boolean} [options.isInteractive] - Whether a person is at a terminal to confirm
 * @param {string} [options.cwd] - Project directory whose MCP configs can be cleaned up
 * @param {string} [options.entry] - Path of the running entry script
 * @param {function} [options.runSecretless] - Runs a secretless-ai command during cleanup
 * @returns {boolean} True when OAuth is set up, false when the user declined
 */
export async function setupOAuth({
	instance,
	username,
	password,
	redirectUri = DEFAULT_REDIRECT_URI,
	confirm = askToConfirm,
	createProvider = (settings) => new OAuthProvider(settings),
	log = console.error,
	isInteractive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
	cwd = process.cwd(),
	entry = process.argv[1],
	runSecretless,
}) {
	// The confirmation is only meaningful if a person answers it, so piped input is refused.
	if (!isInteractive) {
		throw new Error("SnClient - setupOAuth: this command creates an OAuth app on your instance, so it has to be run by a person in an interactive terminal");
	}
	// The password is only removed after OAuth has just been shown to work. A failure to tidy up
	// config files does not undo a successful setup.
	const cleanUp = () => cleanupConfigs({ instance, cwd, entry, confirm, log, run: runSecretless })
		.catch((error) => log(`Could not clean up your MCP config; remove the username and password yourself. (${error.message})`));

	const stored = readStoredOAuth(instance);
	if (stored) {
		log("OAuth is already set up for this instance. Checking that it still works…");
		const oauth = new SnClient({ instance, tokenProvider: createProvider({ instance, ...stored }) });
		await assertScriptRuns(oauth);
		await cleanUp();
		return true;
	}

	if (!username || !password) {
		throw new Error("SnClient - setupOAuth: set SN_<INSTANCE>_USERNAME and SN_<INSTANCE>_PASSWORD; they are needed once to create the OAuth app");
	}
	const basic = new SnClient({ instance, username, password });
	const name = `sn-mcp-bridge (${username})`;

	const existing = await basic.get(TABLE, { sysparm_query: `name=${name}`, sysparm_fields: "sys_id", sysparm_limit: "1" });
	if (existing.result?.length) {
		throw new Error(`SnClient - setupOAuth: an OAuth app named "${name}" already exists on the instance. Delete it under System OAuth > Application Registry, then run this again.`);
	}

	const { switchNeeded, updateSet } = await planGlobalContext(basic);
	const setName = updateSet ? `update set "${updateSet.name}"` : "your current update set";

	log([
		"",
		`This will create a NEW OAuth application (oauth_entity record) in the GLOBAL scope on ${instance}`,
		`  Name:         ${name}`,
		`  Redirect URL: ${redirectUri}`,
		"  Grant type:   authorization_code",
		"",
		switchNeeded
			? `Your current application is not Global. It will be switched to Global for a moment, then restored. The change is recorded in ${updateSet ? `the Global ${setName}` : "Global's default update set"}.`
			: "It is a change to the instance and is recorded in your current update set.",
		"Your browser will then open so you can approve access, and a test script will run.",
		`If that succeeds, the client secret is saved to ${CONFIG_FILE} and the bridge uses OAuth from then on.`,
		"If it fails, the new record is deleted.",
		"",
	].join("\n"));

	if (!(await confirm("Create the OAuth application? [y/N] "))) {
		log("Cancelled. Nothing was created.");
		return false;
	}

	const clientId = crypto.randomBytes(16).toString("hex");
	const clientSecret = crypto.randomBytes(24).toString("hex");

	// New application files take their scope from the user's current application, whatever is sent.
	let sysId;
	const remove = () => withGlobalContext(basic, () => basic.del(`${TABLE}/${sysId}`), log);

	try {
		await withGlobalContext(basic, async () => {
			const created = await basic.post(TABLE, {
				name,
				type: "client",
				client_id: clientId,
				redirect_url: redirectUri,
				default_grant_type: "authorization_code",
				inbound_grant_type: "authz_code",
				public_client: "false",
				active: "true",
				comments: "Created by sn-mcp-bridge setup-oauth",
			});
			sysId = created.result.sys_id;

			const scope = created.result.sys_scope?.value ?? created.result.sys_scope;
			if (scope !== "global") {
				throw new Error(`SnClient - setupOAuth: the record was created in scope ${scope}, not global`);
			}

			// password2 fields only encrypt correctly when written as a display value.
			await basic.request("PATCH", `${TABLE}/${sysId}`, {
				params: { sysparm_input_display_value: "true" },
				body: { client_secret: clientSecret },
			});
		}, log);

		log("OAuth application created. Waiting for you to approve access in the browser…");
		const tokenProvider = createProvider({ instance, clientId, clientSecret, redirectUri });
		const oauth = new SnClient({ instance, tokenProvider });

		const who = await oauth.get("/api/now/table/sys_user", { sysparm_query: "sys_id=javascript:gs.getUserID()", sysparm_fields: "user_name" });
		const authorizedUser = who.result?.[0]?.user_name;

		await assertScriptRuns(oauth);

		writeStoredOAuth(instance, { clientId, clientSecret, redirectUri });

		if (authorizedUser && authorizedUser !== username) {
			log(`Note: you approved access as "${authorizedUser}", not "${username}". The bridge will act as "${authorizedUser}".`);
		}
	} catch (error) {
		if (!sysId) throw error;
		await remove().then(
			() => log("Setup failed, so the new OAuth application was deleted. You are still on Basic Auth."),
			(deleteError) => log(`Setup failed and the OAuth application could not be deleted. Remove oauth_entity ${sysId} by hand. (${deleteError.message})`)
		);
		throw error;
	}

	log("OAuth is set up and tested. Restart or reconnect the MCP server to use it.");
	await cleanUp();
	return true;
}

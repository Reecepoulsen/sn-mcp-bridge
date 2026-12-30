/**
 * The `setup-oauth` command: sets the bridge up with OAuth without needing a username or password,
 * since ServiceNow is retiring Basic Auth for its APIs. It uses the OAuth application ServiceNow
 * ships for its own SDK, so nothing has to be registered or created on the instance. The person
 * approves access in the browser, pastes the code the instance shows, and the command proves the
 * token works, including for UI sessions, before saving it so later runs use OAuth.
 *
 * An instance without that application can use one the person registered themselves, by passing its
 * client ID and secret.
 */

import fs from "node:fs";
import path from "node:path";
import { SnClient, formatScriptResult } from "./sn-client.js";
import { OAuthProvider, DEFAULT_REDIRECT_URI, SDK_CLIENT_ID, SDK_REDIRECT_URI, CACHE_DIR } from "./oauth.js";
import { cleanupConfigs } from "./cleanup-config.js";
import { askValue, askToConfirm, showBusy, Cancelled } from "./prompts.js";

export const CONFIG_FILE = path.join(CACHE_DIR, "config.json");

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
	return `${run} setup-oauth ${shortInstance(instance)}`;
}

/**
 * @name normalizeInstance
 * @description Turns what a person types into an instance URL. A bare name ("mydev01") or host
 * ("mydev01.service-now.com") is accepted, as is a full URL.
 * @param {string} input - The instance as typed
 * @returns {string} The instance URL, without a path or trailing slash
 */
export function normalizeInstance(input) {
	const text = String(input || "").trim();
	if (!text) throw new Error("SnClient - normalizeInstance: no instance was given");
	const withHost = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text.includes(".") ? text : `${text}.service-now.com`}`;
	try {
		return new URL(withHost).origin;
	} catch {
		throw new Error(`SnClient - normalizeInstance: "${input}" is not a valid instance name or URL`);
	}
}

/**
 * @name shortInstance
 * @description The shortest way to write an instance: its name on service-now.com, else the URL.
 * @param {string} url - An instance URL from normalizeInstance
 * @returns {string}
 */
export function shortInstance(url) {
	return /^https:\/\/([^./:]+)\.service-now\.com$/.exec(url)?.[1] ?? url;
}

/**
 * @name askForInstance
 * @description Asks which instance to set up.
 * @returns {Promise<string>} The text the person typed
 */
export function askForInstance() {
	return askValue("Which ServiceNow instance?", {
		placeholder: "mydev01 or https://mydev01.service-now.com",
		validate: (value) => {
			try {
				normalizeInstance(value);
			} catch {
				return "Enter an instance name, host or URL";
			}
		},
	});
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
 * @returns {{ clientId: string, clientSecret?: string, redirectUri: string }|null} No secret means the SDK app
 */
export function readStoredOAuth(instance) {
	return readConfig()[new URL(instance).host] || null;
}

/**
 * @name savedInstances
 * @description The instances setup-oauth has already authorized.
 * @returns {string[]} Instance URLs
 */
export function savedInstances() {
	return Object.keys(readConfig()).map((host) => `https://${host}`);
}

/**
 * @name writeStoredOAuth
 * @description Saves an OAuth app for an instance with owner-only permissions.
 * @param {string} instance - The instance URL
 * @param {object} settings - clientId, redirectUri, and clientSecret for an app you registered
 */
function writeStoredOAuth(instance, settings) {
	const config = readConfig();
	config[new URL(instance).host] = settings;
	fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
	fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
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
 * @name warnAboutAppSettings
 * @description Warns when the registered app has settings that cause trouble: a scope other than
 * Global, or a scope restriction other than "useraccount", which makes UI sessions reject the token.
 * Not being able to read the record is not a failure.
 * @param {object} client - An SnClient using the new token
 * @param {string} clientId - The app's client ID
 * @param {function} log - Writes a line of progress
 * @returns {Promise<boolean>} True when the restriction is the reason UI sessions will fail
 */
async function warnAboutAppSettings(client, clientId, log) {
	try {
		const found = await client.get("/api/now/table/oauth_entity", { sysparm_query: `client_id=${clientId}`, sysparm_fields: "sys_scope,scope_restriction_status", sysparm_limit: "1" });
		const record = found.result?.[0];
		if (!record) return false;
		const scope = record.sys_scope?.value ?? record.sys_scope;
		if (scope && scope !== "global") {
			log(`Warning: the OAuth application is in scope ${scope}, not Global. It works, but it is tracked in that application's update set.`);
		}
		const restriction = record.scope_restriction_status?.value ?? record.scope_restriction_status;
		if (restriction && restriction !== "useraccount") {
			log(`Warning: the OAuth application's Scope Restriction is "${restriction}". Set it to "Useraccount scoped" on the record, or execute_script and the log tools will be rejected by the instance.`);
			return true;
		}
	} catch {
		// The check is advisory only.
	}
	return false;
}

/**
 * @name setupOAuth
 * @description Runs the setup-oauth command.
 * @param {object} options
 * @param {string} options.instance - The instance URL
 * @param {string} [options.clientId] - Client ID of an app you registered yourself; with clientSecret, replaces the SDK app
 * @param {string} [options.clientSecret] - Client secret of an app you registered yourself
 * @param {string} [options.redirectUri] - Loopback redirect URL, for an app you registered yourself
 * @param {function} [options.confirm] - Asks the user a yes/no question; resolves to a boolean
 * @param {function} [options.prompt] - Asks the user for a value, hiding it for a secret; resolves to a string
 * @param {function} [options.createProvider] - Builds the OAuth token provider
 * @param {function} [options.log] - Writes a line of progress
 * @param {function} [options.busy] - Shows work under way; resolves to a function that ends it
 * @param {boolean} [options.isInteractive] - Whether a person is at a terminal to paste the code
 * @param {string} [options.cwd] - Project directory whose MCP configs can be cleaned up
 * @param {string} [options.entry] - Path of the running entry script
 * @param {function} [options.runSecretless] - Runs a secretless-ai command during cleanup
 * @returns {boolean} True when OAuth is set up
 */
export async function setupOAuth({
	instance,
	clientId: givenClientId,
	clientSecret: givenClientSecret,
	redirectUri = DEFAULT_REDIRECT_URI,
	confirm = askToConfirm,
	prompt = askValue,
	createProvider = (settings) => new OAuthProvider(settings),
	log = console.error,
	busy = showBusy,
	isInteractive = Boolean(process.stdin.isTTY && process.stderr.isTTY),
	cwd = process.cwd(),
	entry = process.argv[1],
	runSecretless,
}) {
	// Approving access and pasting the code both need a person, so piped input is refused.
	if (!isInteractive) {
		throw new Error("SnClient - setupOAuth: this command has you approve access in the browser and paste a code, so it has to be run by a person in an interactive terminal");
	}
	if (Boolean(givenClientId) !== Boolean(givenClientSecret)) {
		throw new Error("SnClient - setupOAuth: set both the client ID and the client secret of your app, or neither");
	}
	// Any username and password are only removed after OAuth has just been shown to work. A failure
	// to tidy up config files does not undo a successful setup.
	const cleanUp = () => cleanupConfigs({ instance, cwd, entry, confirm, log, run: runSecretless })
		.catch((error) => log(`Could not clean up your MCP config; remove any username and password yourself. (${error.message})`));

	const setupCommand = setupOAuthCommand(instance, entry);
	const stored = readStoredOAuth(instance);
	const settings = stored
		|| (givenClientId
			? { clientId: givenClientId, clientSecret: givenClientSecret, redirectUri }
			: { clientId: SDK_CLIENT_ID, redirectUri: SDK_REDIRECT_URI });
	// The SDK app is a public client: it has no secret and is authorized by pasting a code.
	const usesCode = !settings.clientSecret;
	const tokenProvider = createProvider({ instance, ...settings, setupCommand });
	const oauth = new SnClient({ instance, tokenProvider });

	if (stored) log("OAuth is already set up for this instance. Checking that it still works…");

	try {
		if (usesCode) {
			// A saved app only needs the code again when its refresh token has expired or been revoked.
			const renew = stored ? await tokenProvider.getAccessToken().then(() => false, () => true) : true;
			if (renew) {
				log("\nYour browser will open so you can approve access (including MFA). ServiceNow then shows an authorization code: copy it and paste it below.\n");
				let done;
				try {
					await tokenProvider.authorizeWithCode(async (url) => {
						log(`If the browser does not open, visit:\n${url}\n`);
						const code = await prompt("Authorization code", { secret: true, validate: (value) => value.trim() ? undefined : "Paste the code from the browser" });
						done = await busy("Exchanging the code for a token");
						return code;
					});
				} catch (error) {
					done?.(false);
					throw error;
				}
				done?.();
			}
		} else if (!stored) {
			log("\nYour browser will open so you can approve access (including MFA). Waiting for you…");
		}

		// An app with a secret may still open the browser from inside these requests, which prints as it
		// goes, so only the code flow gets a spinner. Warnings wait until it has stopped.
		const notes = [];
		const note = (line) => notes.push(line);
		const done = usesCode ? await busy("Checking the connection") : () => {};
		let authorizedUser;
		let sessionWorks;
		let checked = false;
		try {
			const who = await oauth.get("/api/now/table/sys_user", { sysparm_query: "sys_id=javascript:gs.getUserID()", sysparm_fields: "user_name" });
			authorizedUser = who.result?.[0]?.user_name;
			const restricted = await warnAboutAppSettings(oauth, settings.clientId, note);
			sessionWorks = await assertScriptRuns(oauth).then(() => true, (error) => {
				note(`Warning: the token works for REST calls, but not for UI sessions, so execute_script and the log tools will not work yet. OAuth is still saved.${restricted ? ` The Scope Restriction above is the likely cause. After fixing it, delete this instance's entry from ${CONFIG_FILE} and ~/.sn-mcp-bridge/tokens.json, then run this again.` : ""}\n  ${error.message}`);
				return false;
			});
			checked = true;
		} finally {
			done(checked);
			notes.forEach((line) => log(line));
		}

		if (!stored) writeStoredOAuth(instance, settings);
		if (authorizedUser) log(`Approved as "${authorizedUser}". The bridge will act as that user.`);
		log(`OAuth is set up${sessionWorks ? " and tested" : " (REST tools only; see the warning above)"}.${stored ? "" : ` The settings are saved to ${CONFIG_FILE}.`} Restart or reconnect the MCP server to use it.`);
	} catch (error) {
		if (stored || error instanceof Cancelled) throw error;
		log(usesCode
			? `Setup failed and nothing was saved. If the error mentions invalid_client, this instance may not have ServiceNow's SDK OAuth application (it comes with the ServiceNow IDE Runtime Services plugin). In that case register your own OAuth app (see the README) and run this again with SN_<INSTANCE>_CLIENT_ID and SN_<INSTANCE>_CLIENT_SECRET set.`
			: `Setup failed and nothing was saved. Check that the Client ID and Client Secret match your app, that its Redirect URL is exactly ${redirectUri}, and that it is active.`);
		throw error;
	}

	await cleanUp();
	return true;
}

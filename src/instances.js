/**
 * Which instances one bridge entry serves, how each one signs in, and how a tool call reaches the
 * one it names. SN_INSTANCES lists them; SN_INSTANCE, from before one entry could serve several,
 * still works.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { SnClient } from "./sn-client.js";
import { OAuthProvider, DEFAULT_REDIRECT_URI } from "./oauth.js";
import { readStoredOAuth, setupOAuthCommand, normalizeInstance } from "./setup-oauth.js";
import { ok } from "./mcp-helpers.js";

/** Settings that can be given per instance (SN_<NAME>_X) or, for a lone instance, as SN_X. */
export const SETTINGS = ["USERNAME", "PASSWORD", "CLIENT_ID", "CLIENT_SECRET", "GRANT_TYPE", "REDIRECT_URI", "REFRESH_TOKEN", "USE_PKCE", "SESSION_COOKIE", "SESSION_TOKEN"];

/**
 * @name listInstances
 * @description The instances an env block names, once each, in the order given.
 * @param {object} env - Holds SN_INSTANCES (separated by commas or spaces) and/or SN_INSTANCE
 * @returns {string[]} Instance URLs
 */
export function listInstances(env) {
	const typed = `${env.SN_INSTANCES || ""} ${env.SN_INSTANCE || ""}`.split(/[\s,]+/).filter(Boolean);
	const byHost = new Map();
	for (const url of typed.map(normalizeInstance)) byHost.set(new URL(url).host, url);
	return [...byHost.values()];
}

/**
 * @name envPrefix
 * @description The prefix of an instance's own variables, e.g. SN_MYDEV01.
 * @param {string} url - The instance URL
 * @returns {string}
 */
export function envPrefix(url) {
	return `SN_${new URL(url).hostname.split(".")[0].toUpperCase().replace(/-/g, "_")}`;
}

/**
 * @name instanceNames
 * @description What a tool call calls each instance: its subdomain, or the whole host where two share one.
 * @param {string[]} urls - Instance URLs
 * @returns {string[]} Names, in the same order
 */
export function instanceNames(urls) {
	const short = urls.map((url) => new URL(url).hostname.split(".")[0]);
	return urls.map((url, i) => (short.indexOf(short[i]) === short.lastIndexOf(short[i]) ? short[i] : new URL(url).host));
}

/**
 * @name readSetting
 * @description Reads an instance's setting. The unprefixed form only counts when there is one
 * instance, so a password meant for one is never sent to another.
 * @param {object} env - The environment
 * @param {string} url - The instance URL
 * @param {string} name - One of SETTINGS
 * @param {boolean} only - Whether this is the only instance
 * @returns {string|undefined}
 */
export function readSetting(env, url, name, only) {
	return env[`${envPrefix(url)}_${name}`] || (only ? env[`SN_${name}`] : undefined);
}

/**
 * @name createClient
 * @description Builds the client for one instance from its variables or the app setup-oauth saved.
 * @param {string} url - The instance URL
 * @param {object} options
 * @param {object} options.env - The environment
 * @param {boolean} options.only - Whether this is the only instance
 * @returns {{ client: SnClient, tokenProvider: OAuthProvider|null, usingStoredOAuth: boolean }}
 */
export function createClient(url, { env, only }) {
	const setting = (name) => readSetting(env, url, name, only);
	const prefix = envPrefix(url);
	const username = setting("USERNAME");
	const password = setting("PASSWORD");

	let clientId = setting("CLIENT_ID");
	let clientSecret = setting("CLIENT_SECRET");
	let grantType = setting("GRANT_TYPE");
	let redirectUri = setting("REDIRECT_URI");

	// With no OAuth variables, use the app saved by setup-oauth, even if a password is still configured.
	let usingStoredOAuth = false;
	if (![clientId, clientSecret, grantType].some(Boolean)) {
		const stored = readStoredOAuth(url);
		if (stored) {
			({ clientId, clientSecret, redirectUri } = stored);
			grantType = "authorization_code";
			usingStoredOAuth = true;
		}
	}

	// OAuth is opt-in: presence of any OAuth var means the user intends the OAuth path, so a partial
	// set is an error rather than a silent fall-back to basic auth.
	// An app saved by setup-oauth may have no secret (the SDK app is a public client), so it only needs an ID.
	const oauthVars = usingStoredOAuth
		? { CLIENT_ID: clientId }
		: { CLIENT_ID: clientId, CLIENT_SECRET: clientSecret, GRANT_TYPE: grantType };

	let tokenProvider = null;
	if (Object.values(oauthVars).some(Boolean)) {
		const missing = Object.entries(oauthVars).filter(([, value]) => !value).map(([name]) => `${prefix}_${name}`);
		if (missing.length) {
			throw new Error(`OAuth is partially configured — missing ${missing.join(", ")}. Set all of CLIENT_ID, CLIENT_SECRET, and GRANT_TYPE, or none of them to use basic auth.`);
		}
		if (grantType !== "authorization_code") {
			throw new Error(`unsupported grant_type '${grantType}' — only 'authorization_code' is supported`);
		}
		tokenProvider = new OAuthProvider({
			instance: url,
			clientId,
			clientSecret,
			redirectUri: redirectUri || DEFAULT_REDIRECT_URI,
			refreshToken: setting("REFRESH_TOKEN"),
			usePkce: setting("USE_PKCE") === "true",
			setupCommand: setupOAuthCommand(url),
		});
	} else if (!username || !password) {
		throw new Error([
			`no OAuth app is set up for ${url}, and no username and password are configured.`,
			"ServiceNow is retiring Basic Auth for its APIs, so OAuth is the way to connect. Run this in a terminal (no password needed), then restart the MCP server:",
			`  ${setupOAuthCommand(url)}`,
		].join("\n"));
	}

	const client = new SnClient({
		instance: url,
		username,
		password,
		tokenProvider,
		sessionCookie: setting("SESSION_COOKIE"),
		sessionToken: setting("SESSION_TOKEN"),
		setupCommand: tokenProvider ? undefined : setupOAuthCommand(url),
	});
	return { client, tokenProvider, usingStoredOAuth };
}

/**
 * @name createInstances
 * @description Sets up every configured instance. One that cannot be set up is kept with its error,
 * so the others still work.
 * @param {string[]} urls - Instance URLs
 * @param {object} env - The environment
 * @returns {object[]} For each: name, url, and either client, tokenProvider and usingStoredOAuth, or error
 */
export function createInstances(urls, env) {
	const names = instanceNames(urls);
	return urls.map((url, i) => {
		try {
			return { name: names[i], url, ...createClient(url, { env, only: urls.length === 1 }) };
		} catch (error) {
			return { name: names[i], url, error: error.message };
		}
	});
}

/**
 * @name describeInstances
 * @description What each configured instance is and how it signs in. With `check`, also asks each one
 * who the connection is signed in as, which proves it works.
 * @param {object[]} instances - From createInstances
 * @param {object} [options]
 * @param {boolean} [options.check] - Contact each instance
 * @returns {Promise<object[]>}
 */
export function describeInstances(instances, { check = false } = {}) {
	return Promise.all(instances.map(async ({ name, url, client, tokenProvider, error }) => {
		if (error) return { name, url, error };
		const described = { name, url, auth: tokenProvider ? "oauth" : "basic", sessionTools: client.canUseSession };
		if (!check) return described;
		try {
			const who = await client.get("/api/now/table/sys_user", { sysparm_query: "sys_id=javascript:gs.getUserID()", sysparm_fields: "user_name" });
			return { ...described, connected: true, user: who.result?.[0]?.user_name };
		} catch (failure) {
			return { ...described, connected: false, error: failure.message };
		}
	}));
}

/**
 * @name registerListInstances
 * @description Registers the one tool that is about the bridge itself, so it names no instance.
 * @param {object} server - The McpServer
 * @param {object[]} instances - From createInstances
 */
export function registerListInstances(server, instances) {
	server.registerTool(
		"list_instances",
		{
			description: "List the ServiceNow instances this server is connected to, with the name to pass as `instance` to the other tools and how each signs in. Set check to true to also test each connection and see which user it acts as.",
			inputSchema: {
				check: z.boolean().optional().default(false).describe("Contact each instance to test the connection"),
			},
		},
		async ({ check }) => ok(await describeInstances(instances, { check })),
	);
}

/**
 * @name routeByInstance
 * @description Lets tools written for one client serve several. Every tool gains an `instance`
 * argument, required when there is more than one, and `client` stands for whichever the running
 * call named.
 * @param {object} server - The McpServer
 * @param {object[]} instances - From createInstances
 * @returns {{ server: object, client: object }} Stand-ins to register tools with and to call from them
 */
export function routeByInstance(server, instances) {
	const running = new AsyncLocalStorage();
	const several = instances.length > 1;
	const choice = z.enum(instances.map((instance) => instance.name));
	const listed = instances.map((instance) => `${instance.name} (${instance.url})`).join(", ");
	const instanceArgument = (several ? choice : choice.optional())
		.describe(`The instance to act on: ${listed}.${several ? " Use the one the user means. If that is unclear, ask them; never guess before a write." : ""}`);

	const client = new Proxy({}, {
		get(_, key) {
			const current = running.getStore();
			if (!current) throw new Error(`routeByInstance - ${String(key)} was used outside a tool call`);
			const value = current[key];
			return typeof value === "function" ? value.bind(current) : value;
		},
	});

	const registerTool = (name, config, handler) => server.registerTool(
		name,
		{ ...config, inputSchema: { instance: instanceArgument, ...config.inputSchema } },
		async ({ instance, ...args }, extra) => {
			const target = instance ? instances.find((candidate) => candidate.name === instance) : instances[0];
			try {
				if (target.error) throw new Error(target.error);
				const result = await running.run(target.client, () => handler(args, extra));
				// Says where the answer came from, so a wrong target is noticed.
				return several ? { ...result, content: [...result.content, { type: "text", text: `Instance: ${target.name} (${target.url})` }] } : result;
			} catch (error) {
				if (several) throw new Error(`[${target.name}] ${error.message}`);
				throw error;
			}
		},
	);

	return { server: { registerTool }, client };
}

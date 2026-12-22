/**
 * ServiceNow Table API client using native fetch.
 * Wraps the standard REST Table API endpoints for CRUD operations.
 *
 * REST calls authenticate with either Basic Auth or an OAuth bearer token (when a tokenProvider
 * is supplied).
 *
 * The session-based tools (executeScript, fetchNodeLogs) call UI endpoints that need cookies and a
 * CSRF token. That session is built once and cached:
 *   - OAuth: the bearer token is sent with a cookie jar, and the session's CSRF token is read from
 *     sys_user_session. MFA is satisfied during the browser authorization.
 *   - Basic: a /login.do form login, which cannot complete an MFA challenge. A cookie copied from a
 *     browser session (sessionCookie) can be supplied instead.
 */

/** Rebuild a cached UI session after this long, ahead of the instance's idle timeout. */
const SESSION_TTL_MS = 20 * 60 * 1000;

/** The script processor keeps only this many output lines. */
const PROCESSOR_MAX_LINES = 50001;

/** sys_id of the log file browser UI page. */
const LOG_BROWSER_PAGE_ID = "261f9548c0a80164000574e69b0a7b29";

/**
 * @name tableParams
 * @description Builds the sysparm query parameters for a Table API request
 * @param {object} [options] - Options to map to sysparm parameters
 * @param {string} [options.query] - An encoded query string (sysparm_query)
 * @param {string|string[]} [options.fields] - Field names to include (sysparm_fields)
 * @param {number} [options.limit] - Max records to return (sysparm_limit)
 * @param {string} [options.displayValue] - Display value mode: "true", "false", or "all" (sysparm_display_value)
 * @returns {object} A query parameters object ready for the client
 */
export function tableParams({ query, fields, limit, displayValue } = {}) {
	const params = { sysparm_exclude_reference_link: "true" };
	if (query) params.sysparm_query = query;
	if (fields) params.sysparm_fields = Array.isArray(fields) ? fields.join(",") : fields;
	if (limit) params.sysparm_limit = limit;
	if (displayValue !== undefined) params.sysparm_display_value = displayValue;
	return params;
}

/**
 * @name decodeHtml
 * @description Strips tags from an HTML fragment and decodes its entities.
 * @param {string} html - The HTML fragment
 * @returns {string} The plain text
 */
function decodeHtml(html) {
	const named = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };
	return html
		.replace(/<\/?[a-z!][^>]*>/gi, "")
		.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
			if (entity[0] !== "#") return named[entity.toLowerCase()] ?? match;
			const isHex = entity[1].toLowerCase() === "x";
			const code = parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
			return code <= 0x10ffff ? String.fromCodePoint(code) : match;
		});
}

/**
 * @name isLoginPage
 * @description Detects the instance's login form in a response body.
 * @param {string} html - The response body
 * @returns {boolean} True when the body is a login page
 */
function isLoginPage(html) {
	return html.includes('name="user_name"') && html.includes('name="user_password"');
}

/**
 * @name parseScriptResponse
 * @description Parses a sys.scripts.do response. The processor answers 200 even for unauthenticated
 * requests, so the "Script completed in scope" line is the only proof that the script ran.
 * Modeled on parseScriptResponse in @servicenow/sdk-api (MIT).
 * @param {string} html - The response body
 * @returns {{ ok: boolean, scope: string, output: string[], errors: string[], executionHistoryId?: string, truncated?: boolean }|null}
 * The parsed result, or null when the body is not a script execution response
 */
export function parseScriptResponse(html) {
	const scope = /Script completed in scope (.+?): script/.exec(decodeHtml(html))?.[1];
	if (!scope) return null;

	const outputPrefix = scope === "global" ? "*** Script: " : `${scope}: `;
	const pre = /<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(html)?.[1] ?? "";
	const output = [];
	const errors = new Set();
	const syntaxErrors = [];
	let lineCount = 0;

	for (const segment of pre.split(/<br\s*\/?>/i)) {
		const line = decodeHtml(segment).trimStart().trimEnd();
		if (!line) continue;
		lineCount++;

		const errorPrefix = /^Script (execution|compilation) error: /.exec(line)?.[0];
		if (line.startsWith(outputPrefix)) {
			output.push(line.slice(outputPrefix.length));
		} else if (errorPrefix) {
			const rest = line.slice(errorPrefix.length);
			errors.add(/Error Description: ([\s\S]*), Script ES Level:/.exec(rest)?.[1] ?? rest);
		} else if (line.startsWith("SyntaxError: ")) {
			syntaxErrors.push(line.split("\n", 1)[0]);
		}
		// Anything else is session-log noise.
	}

	// Scoped apps can log a SyntaxError line on its own; it only counts when nothing else explains it.
	if (errors.size === 0) syntaxErrors.forEach((message) => errors.add(message));

	const result = { ok: errors.size === 0, scope, output, errors: [...errors] };

	const href = /<a\s[^>]*href\s*=\s*["']([^"']*sys_script_execution_history\.do[^"']*)["']/i.exec(html)?.[1];
	const historyId = href && /sys_id=([0-9a-f]{32})/i.exec(decodeURIComponent(decodeHtml(href)))?.[1];
	if (historyId) result.executionHistoryId = historyId;
	if (lineCount >= PROCESSOR_MAX_LINES) result.truncated = true;

	return result;
}

/**
 * @name formatScriptResult
 * @description Flattens a structured script result into plain text.
 * @param {object} result - A result from executeScript
 * @returns {string} Output lines followed by error lines, or "(no output)"
 */
export function formatScriptResult({ output, errors }) {
	return [...output, ...errors.map((error) => `Script error: ${error}`)].join("\n") || "(no output)";
}

export class SnClient {
	constructor({ instance, username, password, tokenProvider = null, sessionCookie, sessionToken, setupCommand }) {
		this.baseUrl = instance.replace(/\/+$/, "");
		this.username = username;
		this.password = password;
		this.tokenProvider = tokenProvider;
		this.sessionCookie = sessionCookie;
		this.sessionToken = sessionToken;
		this.setupCommand = setupCommand;
		const hasPassword = Boolean(username && password);
		this.canUseSession = Boolean(tokenProvider || hasPassword || sessionCookie);
		this.authHeader = hasPassword
			? "Basic " + Buffer.from(`${username}:${password}`).toString("base64")
			: null;

		// Cached UI session, and the in-flight promise that stops concurrent calls logging in twice.
		this._session = null;
		this._sessionPromise = null;
	}

	/**
	 * @name _oauthSetupAdvice
	 * @description Tells whoever reads a Basic Auth failure how the user can switch to OAuth.
	 * @returns {string} A sentence to append to an error, or "" when no setup command is known
	 */
	_oauthSetupAdvice() {
		if (!this.setupCommand) return "";
		return ` ServiceNow is retiring Basic Auth for its APIs. To set up OAuth, ask the user to run this in their own terminal (no username or password needed): ${this.setupCommand} — do not run it for them.`;
	}

	/**
	 * @name _resolveAuthHeader
	 * @description Builds the Authorization header value for a REST request — a bearer token when
	 * running in OAuth mode, otherwise the static Basic header.
	 * @param {object} [options]
	 * @param {boolean} [options.forceRefresh] - Mint a fresh access token instead of reusing the cached one
	 * @returns {string} The Authorization header value
	 */
	async _resolveAuthHeader({ forceRefresh = false } = {}) {
		if (this.tokenProvider) {
			return "Bearer " + (await this.tokenProvider.getAccessToken({ forceRefresh }));
		}
		return this.authHeader;
	}

	/**
	 * @name request
	 * @description Executes an HTTP request against the ServiceNow instance
	 * @param {string} method - The HTTP method (GET, POST, PATCH, DELETE)
	 * @param {string} path - The API path (e.g. /api/now/table/incident)
	 * @param {object} [options] - Optional request options
	 * @param {object} [options.params] - Query parameters to append to the URL
	 * @param {object} [options.body] - JSON body for POST/PATCH requests
	 * @param {boolean} [options.forceRefresh] - Internal: mint a fresh token before sending (401 retry)
	 * @returns {object|null} The parsed JSON response, or null for 204 responses
	 */
	async request(method, path, { params, body, forceRefresh = false } = {}) {
		const url = new URL(path, this.baseUrl);

		// Append query parameters to the URL
		if (params) {
			for (const [paramName, paramValue] of Object.entries(params)) {
				if (paramValue === undefined || paramValue === null) continue;

				url.searchParams.set(paramName, String(paramValue));
			}
		}

		const headers = {
			Authorization: await this._resolveAuthHeader({ forceRefresh }),
			Accept: "application/json",
		};
		if (body) headers["Content-Type"] = "application/json";

		const response = await fetch(url, {
			method,
			headers,
			body: body ? JSON.stringify(body) : undefined,
		});

		// An expired access token surfaces as a 401 — refresh once and replay the request.
		if (response.status === 401 && this.tokenProvider && !forceRefresh) {
			return this.request(method, path, { params, body, forceRefresh: true });
		}

		if (!response.ok) {
			const badResponseText = await response.text();
			throw new Error(`SnClient - request: ${method} ${path} returned ${response.status}: ${badResponseText}`);
		}

		// DELETE returns 204 No Content
		if (response.status === 204) return null;

		return response.json();
	}

	/**
	 * @name get
	 * @description Executes a GET request
	 * @param {string} path - The API path
	 * @param {object} [params] - Query parameters
	 * @returns {object} The parsed JSON response
	 */
	get(path, params) {
		return this.request("GET", path, { params });
	}

	/**
	 * @name post
	 * @description Executes a POST request with a JSON body
	 * @param {string} path - The API path
	 * @param {object} body - The request body
	 * @returns {object} The parsed JSON response
	 */
	post(path, body) {
		return this.request("POST", path, { body });
	}

	/**
	 * @name patch
	 * @description Executes a PATCH request with a JSON body
	 * @param {string} path - The API path
	 * @param {object} body - The request body
	 * @returns {object} The parsed JSON response
	 */
	patch(path, body) {
		return this.request("PATCH", path, { body });
	}

	/**
	 * @name del
	 * @description Executes a DELETE request
	 * @param {string} path - The API path
	 * @returns {null} Returns null (204 No Content)
	 */
	del(path) {
		return this.request("DELETE", path);
	}

	/**
	 * @name _getSession
	 * @description Returns the cached UI session, building a new one when there is none, it has
	 * outlived its TTL, or the access token behind it has changed.
	 * Shared by executeScript and fetchNodeLogs.
	 * @returns {{ cookies: object, csrfToken: string, accessToken: string|null }}
	 */
	async _getSession() {
		if (!this.canUseSession) {
			throw new Error("SnClient - _getSession: session-based tools require OAuth, or SN_<INSTANCE>_USERNAME and SN_<INSTANCE>_PASSWORD");
		}

		const cached = this._session;
		if (cached && Date.now() - cached.createdAt < SESSION_TTL_MS) {
			if (!this.tokenProvider || cached.accessToken === (await this.tokenProvider.getAccessToken())) {
				return cached;
			}
		}

		if (!this._sessionPromise) {
			this._sessionPromise = this._createSession()
				.then((session) => {
					// A session without a CSRF token is not worth reusing.
					this._session = session.csrfToken ? session : null;
					return session;
				})
				.finally(() => {
					this._sessionPromise = null;
				});
		}

		return this._sessionPromise;
	}

	/**
	 * @name _createSession
	 * @description Builds a UI session using whichever auth mode is configured.
	 * @returns {object} The new session
	 */
	async _createSession() {
		const session = { cookies: {}, csrfToken: "", accessToken: null, createdAt: Date.now() };

		if (this.tokenProvider) await this._createOAuthSession(session);
		else if (this.sessionCookie) await this._createCookieSession(session);
		else await this._createFormSession(session);

		return session;
	}

	/**
	 * @name _createOAuthSession
	 * @description Opens a session with the bearer token and looks up its CSRF token. These are
	 * reads only, so a rejected token is refreshed and retried once.
	 * @param {object} session - The session to populate
	 */
	async _createOAuthSession(session) {
		const headers = { Accept: "application/json" };
		const currentUserPath = "/api/now/ui/user/current_user";

		session.accessToken = await this.tokenProvider.getAccessToken();
		let response = await this._sessionFetch(session, currentUserPath, { headers });

		if (response.status === 401) {
			session.cookies = {};
			session.accessToken = await this.tokenProvider.getAccessToken({ forceRefresh: true });
			response = await this._sessionFetch(session, currentUserPath, { headers });
		}

		if (!response.ok) {
			throw new Error(`SnClient - _createOAuthSession: ${currentUserPath} returned ${response.status} — the instance did not accept the OAuth token for a UI session`);
		}

		const sessionId = session.cookies.glide_session_store;
		const user = (await response.json().catch(() => null))?.result?.user_name;
		const query = sessionId ? `id=${sessionId}` : user && `name=${user}^ORDERBYDESClast_accessed`;
		if (!query) return;

		// A failed lookup leaves the token empty. The request that follows then reports the problem.
		const params = new URLSearchParams({ sysparm_fields: "csrf_token,id", sysparm_query: query, sysparm_limit: "1" });
		const lookup = await this._sessionFetch(session, `/api/now/table/sys_user_session?${params}`, { headers });
		if (!lookup.ok) return;

		session.csrfToken = (await lookup.json().catch(() => null))?.result?.[0]?.csrf_token || "";
	}

	/**
	 * @name _createCookieSession
	 * @description Reuses a session copied from a browser. Reads the CSRF token from the script page
	 * when SESSION_TOKEN is not supplied.
	 * @param {object} session - The session to populate
	 */
	async _createCookieSession(session) {
		for (const pair of this.sessionCookie.split(";")) {
			const separatorIndex = pair.indexOf("=");
			if (separatorIndex > 0) {
				session.cookies[pair.slice(0, separatorIndex).trim()] = pair.slice(separatorIndex + 1).trim();
			}
		}

		if (this.sessionToken) {
			session.csrfToken = this.sessionToken;
			return;
		}

		const response = await this._sessionFetch(session, "/sys.scripts.do");
		const html = await response.text();
		const token = /var g_ck = '([^']+)'/.exec(html)?.[1] || /name="sysparm_ck"[^>]*value="([^"]+)"/i.exec(html)?.[1];

		if (!response.ok || isLoginPage(html) || !token) {
			throw new Error("SnClient - _createCookieSession: SN_<INSTANCE>_SESSION_COOKIE is expired or invalid. Copy a fresh cookie from your browser, or also set SN_<INSTANCE>_SESSION_TOKEN.");
		}

		session.csrfToken = token;
	}

	/**
	 * @name _createFormSession
	 * @description Logs in through the /login.do form and scrapes the CSRF token (g_ck).
	 * @param {object} session - The session to populate
	 */
	async _createFormSession(session) {
		let response = await this._sessionFetch(session, "/login.do", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
			body: new URLSearchParams({
				user_name: this.username,
				user_password: this.password,
				remember_me: "true",
				sys_action: "sysverb_login",
			}).toString(),
		});

		// Follow redirects manually to accumulate cookies across hops
		const visited = [];
		let maxRedirects = 10;
		while (response.status >= 300 && response.status < 400 && maxRedirects-- > 0) {
			const location = response.headers.get("location");
			if (!location) break;
			await response.text();
			const redirectUrl = new URL(location, this.baseUrl).href;
			visited.push(redirectUrl);
			response = await this._sessionFetch(session, redirectUrl);
		}

		const loginHtml = await response.text();
		const csrfToken = /var g_ck = '([^']+)'/.exec(loginHtml)?.[1];
		const mfaPattern = /validate_multifactor|multi_?factor_?auth|mfa_code|sysparm_mfa/i;

		if (visited.some((url) => /validate_multifactor/i.test(url)) || (!csrfToken && mfaPattern.test(`${visited.join(" ")} ${loginHtml}`))) {
			throw new Error("SnClient - _createFormSession: This user has MFA enabled; form login can't complete it. Configure OAuth (recommended) or set SN_<INSTANCE>_SESSION_COOKIE." + this._oauthSetupAdvice());
		}

		if (Object.keys(session.cookies).length === 0) {
			throw new Error("SnClient - _createFormSession: no session cookies received from login");
		}

		if (!csrfToken) {
			throw new Error(`SnClient - _createFormSession: unable to extract CSRF token (g_ck) from login response (status: ${response.status}, length: ${loginHtml.length}). Check the username and password; if the user has MFA enabled, configure OAuth instead.${this._oauthSetupAdvice()}`);
		}

		session.csrfToken = csrfToken;
	}

	/**
	 * @name _sessionFetch
	 * @description Sends one UI-session request: replays the cookie jar, adds the bearer token in
	 * OAuth mode, never follows redirects, and collects any cookies that come back.
	 * @param {object} session - The session to use and update
	 * @param {string} path - A path or absolute URL on the instance
	 * @param {object} [init] - fetch options
	 * @returns {Response} The response
	 */
	async _sessionFetch(session, path, init = {}) {
		const url = new URL(path, this.baseUrl);
		const headers = { "User-Agent": "sn-mcp-bridge", Accept: "*/*", ...init.headers };

		// Credentials only ever go to the configured instance.
		if (url.origin === new URL(this.baseUrl).origin) {
			const cookie = this._cookieString(session.cookies);
			if (cookie) headers.Cookie = cookie;
			if (session.accessToken) headers.Authorization = `Bearer ${session.accessToken}`;
		}

		const response = await fetch(url, { ...init, headers, redirect: "manual" });
		this._collectCookies(response, session.cookies);
		return response;
	}

	/**
	 * @name _invalidateSession
	 * @description Drops a session the instance rejected, along with its access token, so the next
	 * call starts clean. Never replays the request that failed.
	 * @param {object} session - The rejected session
	 */
	_invalidateSession(session) {
		if (this._session === session) this._session = null;
		this.tokenProvider?.invalidate();
	}

	/**
	 * @name executeScript
	 * @description Executes a background script on the ServiceNow instance via the sys.scripts.do form
	 * endpoint. The script is POSTed exactly once; a failure is never retried because running an
	 * arbitrary script twice is unsafe.
	 * @param {string} script - The JavaScript code to execute
	 * @param {string} [scope="global"] - The app scope to run in ("global" or a scope sys_id)
	 * @returns {{ ok: boolean, scope: string, output: string[], errors: string[], executionHistoryId?: string, truncated?: boolean }}
	 */
	async executeScript(script, scope = "global") {
		const session = await this._getSession();

		const response = await this._sessionFetch(session, `/sys.scripts.do?sysparm_transaction_scope=${encodeURIComponent(scope)}`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
			body: new URLSearchParams({
				script,
				sysparm_ck: session.csrfToken,
				sys_scope: scope,
				runscript: "Run script",
				quota_managed_transaction: "on",
				record_for_rollback: "on",
			}).toString(),
		});

		const html = await response.text();
		const result = response.ok ? parseScriptResponse(html) : null;
		if (result) return result;

		this._invalidateSession(session);

		// Where a redirect points, and whether a CSRF token was found, show why the session was refused.
		const location = response.headers.get("location");
		const detail = ` [${location ? `redirected to ${new URL(location, this.baseUrl).pathname}; ` : ""}CSRF token ${session.csrfToken ? "found" : "NOT found"}; session cookie ${session.cookies.glide_session_store ? "set" : "not set"}]`;
		const reason = response.status >= 300 && response.status < 400
			? `was redirected (${response.status}), so the session is not authenticated${detail}`
			: !response.ok
				? `returned status ${response.status}${detail}`
				: `did not return a script execution response, so the session is probably not authenticated${detail}`;
		const hint = this.tokenProvider
			? "Check that the user has the admin role and that the instance allows OAuth tokens on UI endpoints."
			: `Check that the user has the admin role; if MFA is enabled, configure OAuth.${this._oauthSetupAdvice()}`;

		throw new Error(`SnClient - executeScript: sys.scripts.do ${reason}. The script was not retried; check the instance before running it again. ${hint}`);
	}

	/**
	 * @name fetchNodeLogs
	 * @description Fetches node log entries from the SN log file browser UI page (sys_id 261f9548c0a80164000574e69b0a7b29).
	 * This is the only way to access node-level logs from outside the server — Java APIs are security-restricted from scripts.
	 * @param {object} params
	 * @param {string} [params.startTime] - Start of time window in 'yyyy-MM-dd HH:mm:ss' format (instance local time)
	 * @param {string} [params.endTime] - End of time window
	 * @param {number} params.levelCode - Numeric level code (all=4, trace=5, debug=3, info=0, warning=1, error=2, fatal=6)
	 * @param {string} [params.session] - Filter by session ID
	 * @param {string} [params.messageFilter] - Filter by message content
	 * @param {string} [params.threadFilter] - Filter by thread name
	 * @param {boolean} [params.omitWorkers=true] - Omit background worker thread entries
	 * @param {number} [params.maxRows=500] - Maximum log rows to return
	 * @returns {{ count: number, entries: Array<{ timestamp, level, thread, session, message }> }}
	 */
	async fetchNodeLogs({ startTime, endTime, levelCode, session, messageFilter, threadFilter, omitWorkers = true, maxRows = 500 }) {
		const uiSession = await this._getSession();

		const formBody = new URLSearchParams({
			sysparm_ck: uiSession.csrfToken,
			start_time: startTime || "",
			end_time: endTime || "",
			level: String(levelCode),
			max_rows: String(Math.min(maxRows, 2000)),
			filter_session: session || "",
			message: messageFilter || "",
			filter_thread: threadFilter || "",
			omit_workers: omitWorkers ? "true" : "false",
			match_session: "true",
			match_level: String(levelCode),
			sys_action: "none",
		});

		const response = await this._sessionFetch(uiSession, `/ui_page_process.do?sys_id=${LOG_BROWSER_PAGE_ID}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
				Accept: "text/html,*/*",
			},
			body: formBody.toString(),
		});

		const html = await response.text();

		// An unauthenticated request redirects, or answers 200 with some other page. The browser's own
		// form is the proof it ran; a search with no matches renders the form without a results table.
		if (!response.ok || !html.includes(`id="form.${LOG_BROWSER_PAGE_ID}"`)) {
			this._invalidateSession(uiSession);
			throw new Error(`SnClient - fetchNodeLogs: did not get the log browser page (status ${response.status}) — the session is not authenticated or the user lacks access`);
		}

		return this._parseNodeLogHtml(html);
	}

	/**
	 * @name _parseNodeLogHtml
	 * @description Parses the HTML table returned by the SN log file browser into structured JSON.
	 * Each row has 5 cells: Timestamp, Level, Thread name, Session Id, Message.
	 * @param {string} html - The raw HTML response from ui_page_process.do
	 * @returns {{ count: number, entries: Array }}
	 */
	_parseNodeLogHtml(html) {
		const clean = (raw) => raw
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<[^>]+>/g, "")
			.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
			.replace(/&amp;/g, "&").replace(/&quot;/g, '"')
			.replace(/&nbsp;/g, " ")
			.trim();

		const entries = [];
		let pos = 0;

		while (true) {
			const trStart = html.indexOf("<tr", pos);
			if (trStart === -1) break;

			const trEnd = html.indexOf("</tr>", trStart);
			if (trEnd === -1) break;

			const row = html.slice(trStart, trEnd + 5);
			pos = trEnd + 5;

			// Skip header rows
			if (/class="header"/i.test(row)) continue;

			// Extract all <td> cell contents
			const cells = [];
			let cellPos = 0;
			while (true) {
				const tdStart = row.indexOf("<td", cellPos);
				if (tdStart === -1) break;
				const tdContentStart = row.indexOf(">", tdStart) + 1;
				const tdEnd = row.indexOf("</td>", tdContentStart);
				if (tdEnd === -1) break;
				cells.push(row.slice(tdContentStart, tdEnd));
				cellPos = tdEnd + 5;
			}

			if (cells.length < 5) continue;

			entries.push({
				timestamp: clean(cells[0]),
				level: clean(cells[1]),
				thread: clean(cells[2]),
				session: clean(cells[3]),
				message: clean(cells[4]),
			});
		}

		return { count: entries.length, entries };
	}

	/**
	 * @name _collectCookies
	 * @description Extracts Set-Cookie headers from a response and merges them into a cookie map
	 * @param {Response} response - The fetch Response object
	 * @param {object} cookieMap - A map of cookie name → value to update
	 */
	_collectCookies(response, cookieMap) {
		for (const setCookieHeader of response.headers.getSetCookie?.() || []) {
			const cookiePair = setCookieHeader.split(";")[0];
			const separatorIndex = cookiePair.indexOf("=");
			if (separatorIndex > 0) {
				const cookieName = cookiePair.substring(0, separatorIndex);
				const cookieValue = cookiePair.substring(separatorIndex + 1);
				cookieMap[cookieName] = cookieValue;
			}
		}
	}

	/**
	 * @name _cookieString
	 * @description Builds a Cookie header string from a cookie map
	 * @param {object} cookieMap - A map of cookie name → value
	 * @returns {string} A Cookie header value string
	 */
	_cookieString(cookieMap) {
		return Object.entries(cookieMap)
			.map(([name, value]) => `${name}=${value}`)
			.join("; ");
	}
}

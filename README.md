# sn-mcp-bridge

A lightweight [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that gives AI coding assistants full development capability on ServiceNow — no installation required anywhere. It runs locally via `npx` and connects to ServiceNow through the Table API.

ServiceNow is a record-based development platform. Script includes, business rules, client scripts, UI actions, ACLs — every development artifact is a record in a system table. There is no separate "code layer"; the Table API **is** the development API. That means CRUD operations through this server aren't just for querying data — they're how you build:

- `insert_record` into `sys_script_include` → create a new script include
- `update_record` on `sys_script` → modify a business rule
- `query_data` on `sys_script_client` → read all client scripts for a table
- `delete_record` on `sys_ui_action` → remove a UI action

For tasks that go beyond CRUD — testing logic, running complex GlideRecord queries, calling script includes, or multi-step transactions — `execute_script` provides a full server-side JavaScript runtime.

The server acts as the ServiceNow user who approves access — it can only read/write tables and fields that user has access to. The `execute_script` tool needs the `admin` role since it runs background scripts via `sys.scripts.do`.

Authentication uses **OAuth 2.0 (authorization code)** through the app ServiceNow already ships for its SDK, so there is nothing to register and no password to store. Basic Auth, which ServiceNow is retiring for its APIs, is still supported as a legacy option while your instance allows it — see [Authentication](#authentication).

To get started, jump to [Quick Start](#quick-start).

There are plenty of open-source ServiceNow MCP servers being shared in the community. This one exists to stay simple, pure, and easy to improve — plain JS with no build step (native `fetch`, Node.js 18+, two small dependencies), and adding a tool is one `server.registerTool()` call.

## Quick Start

Run one command in your project folder:

```bash
npx sn-mcp-bridge setup
```

It asks:

1. **Which client**: Claude Code, OpenAI Codex, VS Code (GitHub Copilot) or Cursor
2. **Scope**: project (this folder only) or user (all your projects, in your user-level config)
3. **Which instance**: a name (`mydev01`), host or full URL
4. **What to call the connection**: the name your client shows for it, `sn_<instance>` by default

It shows the file it will change and asks before writing. If the config file doesn't exist it creates it, and if it does it adds one entry and leaves everything else (other servers, settings, Codex comments) as it was. A file it can't edit safely, such as VS Code's `mcp.json` with comments, is left alone and the entry to add by hand is printed. Nothing secret is written: the entry holds only `SN_INSTANCE`. It finishes by offering to run [`setup-oauth`](#set-up-oauth-with-one-command) so you can approve access.

You can skip questions you already know the answer to:

```bash
npx sn-mcp-bridge setup claude mydev01 --scope project --alias sn_mydev01
```

| Client | Project scope | User scope |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `~/.claude.json` (added with `claude mcp add --scope user` when the CLI is installed) |
| OpenAI Codex | `.codex/config.toml` | `~/.codex/config.toml` |
| VS Code (GitHub Copilot) | `.vscode/mcp.json` | your VS Code user `mcp.json` |
| Cursor | `.cursor/mcp.json` | `~/.cursor/mcp.json` |

Restart or reload your client afterward. Claude Code asks you to approve a project's MCP servers the first time, and Codex only reads a project's `.codex/config.toml` for projects you have marked as trusted. To connect several instances, run `setup` once per instance with a different name.

### Setting it up by hand

The configs below are what `setup` writes. Add one for your client, then run [`setup-oauth`](#set-up-oauth-with-one-command) once to approve access. No username or password is stored anywhere.

```bash
npx sn-mcp-bridge setup-oauth mydev01
```

Restart or reconnect the MCP server afterward. The configs only need `SN_INSTANCE`; the saved app is picked up automatically.

### Claude Code

Add to `.mcp.json` in your project root (only available in that project), or run `claude mcp add --scope user` to make it available in all projects:

```json
{
	"mcpServers": {
		"sn_mydev01": {
			"command": "npx",
			"args": ["-y", "sn-mcp-bridge"],
			"env": {
				"SN_INSTANCE": "https://mydev01.service-now.com"
			}
		}
	}
}
```

### OpenAI Codex

Add to `.codex/config.toml` in your project root (project-only, requires a trusted project) or `~/.codex/config.toml` (available in all projects):

```toml
[mcp_servers.sn_mydev01]
command = "npx"
args = ["-y", "sn-mcp-bridge"]

[mcp_servers.sn_mydev01.env]
SN_INSTANCE = "https://mydev01.service-now.com"
```

### VS Code (GitHub Copilot)

Add to `.vscode/mcp.json` in your project:

```json
{
	"servers": {
		"sn_mydev01": {
			"type": "stdio",
			"command": "npx",
			"args": ["-y", "sn-mcp-bridge"],
			"env": {
				"SN_INSTANCE": "https://mydev01.service-now.com"
			}
		}
	}
}
```

### Cursor

Add to `.cursor/mcp.json` in your project:

```json
{
	"mcpServers": {
		"sn_mydev01": {
			"command": "npx",
			"args": ["-y", "sn-mcp-bridge"],
			"env": {
				"SN_INSTANCE": "https://mydev01.service-now.com"
			}
		}
	}
}
```

### Setting the OAuth variables yourself

If you registered the app by hand and would rather not use `setup-oauth`, set the OAuth variables in the config. The `env` block below applies to every editor above — only the surrounding config syntax differs:

```json
{
	"mcpServers": {
		"sn_mydev01": {
			"command": "npx",
			"args": ["-y", "sn-mcp-bridge"],
			"env": {
				"SN_INSTANCE": "https://mydev01.service-now.com",
				"SN_MYDEV01_CLIENT_ID": "your_client_id",
				"SN_MYDEV01_CLIENT_SECRET": "your_client_secret",
				"SN_MYDEV01_GRANT_TYPE": "authorization_code"
			}
		}
	}
}
```

### Multiple Instances

Run `setup` once per instance, giving each a different connection name, or add a separate server entry by hand with a different server name and `SN_INSTANCE`. `setup-oauth` saves one authorization per instance, so they coexist.

## Tools

### CRUD

| Tool            | Description                                                                        |
| --------------- | ---------------------------------------------------------------------------------- |
| `query_data`    | Query records from any table with encoded queries, field selection, and pagination |
| `get_record`    | Retrieve a single record by sys_id                                                 |
| `insert_record` | Create a new record                                                                |
| `update_record` | Update an existing record                                                          |
| `delete_record` | Delete a record by sys_id                                                          |

### Schema & Discovery

| Tool                     | Description                                                                     |
| ------------------------ | ------------------------------------------------------------------------------- |
| `get_table_schema`       | Get table metadata including columns, types, choices, references, and hierarchy |
| `get_application_scopes` | List all application scopes on the instance                                     |
| `get_application_tables` | List tables belonging to a given scope                                          |
| `get_scoped_app_files`   | List all application files for a scope, grouped by type                         |

### Code Management

Every development artifact extends `sys_metadata`, so each write is stamped with an application scope and captured in an update set — both taken from the calling user's current context, not from the record you send. These tools make that context visible and controllable.

| Tool                       | Description                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `get_dev_context`          | Report the current application scope and update set, with warnings for anything that would misfile a write |
| `switch_dev_context`       | Set the current scope and update set. The only tool that changes context — the CRUD tools never do |
| `create_update_set`        | Create an update set (and make it current), optionally batched under a parent                     |
| `list_update_sets`         | List update sets with state, batch structure, and change counts                                   |
| `get_update_set_contents`  | List the changes an update set carries, grouped by type, following the batch hierarchy            |
| `set_update_set_state`     | Mark an update set Complete or Ignore, refusing to reopen a completed one                         |
| `batch_update_sets`        | Add update sets to a batch or remove them, by setting `parent`                                    |

Call `get_dev_context` before writing to any `sys_metadata`-derived table — a write made in the wrong context succeeds silently and lands in the wrong scope or an untracked update set. See [`src/code_management_and_migration/AI.md`](src/code_management_and_migration/AI.md) for the underlying platform rules.

### Analytics

| Tool               | Description                                                  |
| ------------------ | ------------------------------------------------------------ |
| `aggregate_data`   | Run COUNT, AVG, MIN, MAX, SUM queries with optional grouping |
| `get_record_count` | Get a simple record count for a table and query              |

### Advanced

| Tool                    | Description                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `search_code`           | Search across script fields using the native Code Search API (falls back to table queries if the plugin is unavailable) |
| `generate_dbml`         | Generate a DBML schema diagram definition from the instance's tables and relationships                                  |
| `describe_catalog_item` | Get the full configuration of a catalog item, record producer, or order guide — variables (with choices and lookup options), variable sets, UI policies, client scripts, placement, and user criteria — in one call |
| `execute_script`        | Run a background script on the instance via sys.scripts.do ¹                                                            |

### Diagnostics

| Tool                         | Description                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------ |
| `explore_syslog`             | Query the application log (`syslog`) — gs.info/warn/error output and exceptions ¹ |
| `explore_syslog_transaction` | Trace all log entries for a single transaction ¹                               |
| `explore_node_logs`          | Read node-level logs from the instance's log file browser ¹                    |

¹ These four tools need a UI session — see [Session-based tools](#session-based-tools).

## Authentication

**Use OAuth.** ServiceNow is deprecating Basic Auth for its APIs, so new setups should start with [OAuth](#oauth-20-authorization-code) and existing Basic Auth setups should move over. The bridge uses OAuth when [`setup-oauth`](#set-up-oauth-with-one-command) has saved an app for the instance, or when `CLIENT_ID`, `CLIENT_SECRET`, and `GRANT_TYPE` are set. Only when neither is true does it fall back to [Basic Auth](#basic-auth-legacy).

Variables follow one naming convention: `<INSTANCE_NAME>` is the subdomain from `SN_INSTANCE`, uppercased with hyphens replaced by underscores (e.g. `https://mydev01.service-now.com` → `SN_MYDEV01_CLIENT_ID`). If a prefixed variable isn't set, the bridge falls back to the unprefixed form (`SN_CLIENT_ID`, …).

### OAuth 2.0 (Authorization Code)

OAuth keeps your ServiceNow password out of the config entirely. The bridge authorizes once through your browser, then refreshes a short-lived access token on its own.

#### Set up OAuth with one command

`setup-oauth` needs only the instance, given as a name (`mydev01`), host or full URL. If you leave it out it uses `SN_INSTANCE`, then asks. It never asks for, or uses, a username or password, and it creates nothing on the instance:

```bash
npx sn-mcp-bridge setup-oauth mydev01
```

It uses the **ServiceNow SDK** OAuth application that ServiceNow ships with the instance (from the *ServiceNow IDE Runtime Services* package), the same one the official `now-sdk` uses. It is a public client with PKCE, so there is no client secret to register or store, and it is scoped to your user account so the [session-based tools](#session-based-tools) work. Tokens show up on the instance as "ServiceNow SDK".

It has to be run by a person in an interactive terminal; piped input is refused. Without OAuth configured, the server also tells connected AI assistants about this command, so they can point you to it. The command:

1. Opens your browser so you can approve access (including MFA)
2. ServiceNow then shows an authorization code. Copy it and paste it into the terminal (it is not echoed)
3. Checks the token with a REST call, then runs a test script through the UI endpoint. If the script fails, OAuth is still saved with a warning, because only `execute_script` and the log tools need it
4. Saves the app to `~/.sn-mcp-bridge/config.json` (file mode `0600`). There is no secret in it

The refresh token lasts about 100 days. After that, or if access is revoked, the server stops with a message asking you to run the command again. It cannot ask for a code itself, because stdin carries the MCP protocol. Running the command again once OAuth is set up re-checks it, asks for a new code only when it has to, and offers the cleanup below.

If you are moving over from Basic Auth, it offers to remove the username and password for that instance from `.mcp.json`, `.cursor/mcp.json` and `.vscode/mcp.json` in the current folder, including from a `secretless-ai --only` list. It shows each change and asks before writing, and keeps no backup. Global configs and TOML files are left for you. If `secretless-ai` still stores that instance's username and password and nothing in the project refers to them, it asks separately whether to delete them (with `secretless-ai secret rm`). That can't be undone, and the store is shared by every project on your machine.

To remove it, delete the instance's entry from `config.json` and `tokens.json`.

#### Using your own OAuth application

If the instance does not have the SDK application (a failed setup mentioning `invalid_client` is the sign), or you would rather use an app you control, register one:

**1. Register an OAuth application in ServiceNow.** Navigate to **System OAuth → Application Registry**, click **New**, and choose **Create an OAuth API endpoint for external clients**. Give it a name, set the **Redirect URL** to `http://localhost:33380/callback`, set **Scope Restriction** to **Useraccount scoped**, and save. Copy the generated **Client ID** and **Client Secret**. Leave the app in the Global scope.

**2. Configure the bridge,** either by running `setup-oauth` with `SN_<INSTANCE_NAME>_CLIENT_ID` and `SN_<INSTANCE_NAME>_CLIENT_SECRET` set (it tests the app and saves it) or by setting the variables in your MCP config:

| Variable                          | Required | Description                                                                              |
| --------------------------------- | -------- | ---------------------------------------------------------------------------------------- |
| `SN_INSTANCE`                     | yes      | Your instance URL                                                                        |
| `SN_<INSTANCE_NAME>_CLIENT_ID`     | yes      | Client ID from the Application Registry                                                  |
| `SN_<INSTANCE_NAME>_CLIENT_SECRET` | yes      | Client Secret from the Application Registry                                              |
| `SN_<INSTANCE_NAME>_GRANT_TYPE`    | yes      | `authorization_code` (the only supported grant type today)                               |
| `SN_<INSTANCE_NAME>_REDIRECT_URI`  | no       | Defaults to `http://localhost:33380/callback`. Must match the Redirect URL on the OAuth app |
| `SN_<INSTANCE_NAME>_REFRESH_TOKEN` | no       | Seed a refresh token obtained elsewhere to skip the browser step entirely                |
| `SN_<INSTANCE_NAME>_USE_PKCE`      | no       | Set to `true` to send an S256 code challenge. Off by default                             |

Setting any one of `CLIENT_ID` / `CLIENT_SECRET` / `GRANT_TYPE` without the others is a startup error rather than a silent fall-back to Basic Auth.

**3. First run.** The bridge opens your browser to the instance's consent page (the URL is also printed to stderr if it can't). After you approve, it captures the redirect on `localhost:33380` and exchanges the code for tokens.

> The first run blocks for up to three minutes waiting for you to approve in the browser. If your MCP client times out before you finish, the tokens have usually already been written — just reconnect and it will start silently.

With your own app the client secret is kept in `config.json` (when saved by `setup-oauth`), a plain file readable only by your user, like the token cache. Keep it out of MCP config files, because those are often committed or visible to the assistant; a secrets tool such as [Secretless AI](https://github.com/opena2a-org/secretless-ai) can inject `SN_<INSTANCE_NAME>_CLIENT_SECRET` at runtime if you prefer. OAuth variables, when set, take precedence over that file. When the refresh token expires, the browser flow re-triggers automatically.

**Token storage.** Tokens are cached in `~/.sn-mcp-bridge/tokens.json` (directory `0700`, file `0600`), keyed by instance host and client ID so multiple instances coexist in one file. Subsequent runs reuse the cached refresh token with no browser interaction. Delete the file to force a fresh authorization.

### Session-based tools

`execute_script`, `explore_syslog`, `explore_syslog_transaction`, and `explore_node_logs` call ServiceNow UI endpoints (`sys.scripts.do`, `ui_page_process.do`) rather than the REST API, so they need a UI session. The bridge builds one, caches it for up to 20 minutes, and follows your auth mode:

- **OAuth** — the access token is used for these tools too, so no username or password is needed. MFA is completed in the browser during authorization. The OAuth application's **Scope Restriction** must be **Useraccount scoped**. This is already true of the built-in SDK app. With an app you registered yourself, the default (Broadly scoped) gives a token that works for REST calls but is rejected on UI endpoints, and these tools return an error. If you change it on an existing app, delete that instance's entry from `~/.sn-mcp-bridge/tokens.json` so the next run issues a new token.
- **Basic Auth** (legacy) — a `/login.do` form login. It cannot complete an MFA challenge; see [Basic Auth with MFA](#basic-auth-with-mfa).

If a session is rejected, the tool returns an error and the script is **not** re-run automatically. The next call starts a new session.

### Basic Auth (legacy)

ServiceNow is retiring Basic Auth for its APIs. Once your instance disables it, these variables stop working, and nothing else in the bridge needs them. Prefer [OAuth](#oauth-20-authorization-code).

| Variable                      | Required | Description                                                |
| ----------------------------- | -------- | ---------------------------------------------------------- |
| `SN_INSTANCE`                 | yes      | Your instance URL (e.g. `https://mydev01.service-now.com`) |
| `SN_<INSTANCE_NAME>_USERNAME` | yes      | Username for basic auth                                    |
| `SN_<INSTANCE_NAME>_PASSWORD` | yes      | Password for basic auth                                    |

> **Warning:** With Basic Auth your password sits in your MCP config file in plaintext **and** is visible to the AI assistant in every API call to the LLM provider. If you can't move to OAuth yet, keep it out of the config file, for example by injecting it at runtime with a secrets tool such as [Secretless AI](https://github.com/opena2a-org/secretless-ai) (`secretless-ai run --only SN_MYDEV01_USERNAME,SN_MYDEV01_PASSWORD -- npx -y sn-mcp-bridge`). `setup-oauth` can clean those entries up when you switch.

#### Basic Auth with MFA

OAuth is the recommended fix, since it completes MFA in the browser. If you can't use it, you can reuse a session from your browser:

| Variable                           | Required | Description                                                      |
| ---------------------------------- | -------- | ---------------------------------------------------------------- |
| `SN_<INSTANCE_NAME>_SESSION_COOKIE` | no       | The `Cookie` request header from a logged-in browser session     |
| `SN_<INSTANCE_NAME>_SESSION_TOKEN`  | no       | That session's `g_ck` value; read from the instance when omitted |

These apply only to Basic Auth, and `USERNAME` and `PASSWORD` are still required for REST calls. The cookie expires with the browser session, and it grants the same access as your login, so protect it like a password.

## Requirements

- Node.js 18+ (for native `fetch`)
- A ServiceNow instance with REST API access
- A browser to approve access, and an instance that has the ServiceNow SDK OAuth application or lets you register an OAuth app of your own (see [Authentication](#authentication)). Basic Auth credentials still work only while your instance allows them

## License

MIT

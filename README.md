# sn-mcp-bridge

```text
            ╻                                         ╻
         ╭──╂──╮                                   ╭──╂──╮
     ╭───╯│ ┃ │╰───╮                           ╭───╯│ ┃ │╰───╮
 ╭───╯│ │ │ ┃ │ │ │╰───────────────────────────╯│ │ │ ┃ │ │ │╰───╮
AI ●━━┷━┷━┷━┻━┷━┷━┷━ s n · m c p · b r i d g e ━┷━┷━┷━┻━┷━┷━┷━━● ServiceNow
```

An MCP server that gives AI coding assistants access to a ServiceNow instance through the Table API.

ServiceNow stores everything as records. Script includes, business rules, client scripts, UI actions and ACLs all live in system tables, so there is no separate code layer to reach. The Table API is the development API, which means the CRUD tools are how you build things, not just how you query data:

- `insert_record` into `sys_script_include` creates a script include
- `update_record` on `sys_script` changes a business rule
- `query_data` on `sys_script_client` reads every client script for a table
- `delete_record` on `sys_ui_action` removes a UI action

For anything CRUD can't do, like testing logic, running a complex GlideRecord query, calling a script include or running several steps in one transaction, `execute_script` runs server-side JavaScript on the instance.

The server acts as whichever ServiceNow user approves access, so it can only touch the tables and fields that user can. `execute_script` needs the `admin` role because it runs background scripts through `sys.scripts.do`.

Authentication is OAuth 2.0 using the app ServiceNow already ships for its SDK, so there is nothing to register and no password to store. Basic Auth still works as a legacy option while your instance allows it, but ServiceNow is retiring it for APIs. See [Authentication](#authentication).

There are a lot of open-source ServiceNow MCP servers. This one tries to stay simple and easy to change: plain JavaScript, no build step, Node.js 20.12+, three dependencies, and adding a tool is one `server.registerTool()` call.

## Quick Start

Run this in your project folder:

```bash
npx sn-mcp-bridge setup
```

It asks four things (arrow keys to choose, Ctrl+C to stop):

1. Which client: Claude Code, OpenAI Codex, VS Code (GitHub Copilot) or Cursor
2. Whether the config is scoped to the project or to the user
3. Which instances, as names (`mydev01`), hosts or full URLs. Ones you've already authorized appear in a list to tick.
4. What to call the connection. The default is `sn-mcp-bridge`.

Before writing anything, it shows you the file and asks for a yes. If the config file doesn't exist, it creates one. If it does, it adds a single entry and leaves everything else alone, including other servers, settings and the comments in Codex's TOML. If it can't edit a file safely (VS Code's `mcp.json` with comments in it, for example), it leaves the file alone and prints the entry for you to add. The entry only contains `SN_INSTANCES`, so nothing secret is written. Last, it offers to run [`setup-oauth`](#set-up-oauth-with-one-command) for each instance that isn't authorized yet.

`npx sn-mcp-bridge --help` lists the commands, `setup --help` or `setup-oauth --help` describes one, and `--version` shows which version you have. If you already know the answers, you can pass them in:

```bash
npx sn-mcp-bridge setup claude mydev01 mytest01 --scope project
```

| Client | Project scope | User scope |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `~/.claude.json` (added with `claude mcp add --scope user` when the CLI is installed) |
| OpenAI Codex | `.codex/config.toml` | `~/.codex/config.toml` |
| VS Code (GitHub Copilot) | `.vscode/mcp.json` | your VS Code user `mcp.json` |
| Cursor | `.cursor/mcp.json` | `~/.cursor/mcp.json` |

Afterward, restart or reload your client. Claude Code asks you to approve a project's MCP servers the first time it sees them, and Codex only reads `.codex/config.toml` in projects you've marked as trusted. To add or remove instances, run `setup` again: it changes the entry that's already there.

### Setting it up by hand

`setup` writes the configs below. Add the one for your client, then run `setup-oauth` once to approve access:

```bash
npx sn-mcp-bridge setup-oauth mydev01
```

Restart or reconnect the MCP server afterward. The config only needs `SN_INSTANCES`, and the saved app is picked up automatically.

### Claude Code

Add this to `.mcp.json` in your project root. To make it available in every project, run `claude mcp add --scope user` instead.

```json
{
	"mcpServers": {
		"sn-mcp-bridge": {
			"command": "npx",
			"args": ["-y", "sn-mcp-bridge@latest"],
			"env": {
				"SN_INSTANCES": "https://mydev01.service-now.com"
			}
		}
	}
}
```

### OpenAI Codex

Add this to `.codex/config.toml` in your project (the project has to be trusted), or to `~/.codex/config.toml` to use it in every project:

```toml
[mcp_servers.sn-mcp-bridge]
command = "npx"
args = ["-y", "sn-mcp-bridge@latest"]

[mcp_servers.sn-mcp-bridge.env]
SN_INSTANCES = "https://mydev01.service-now.com"
```

### VS Code (GitHub Copilot)

Add this to `.vscode/mcp.json` in your project:

```json
{
	"servers": {
		"sn-mcp-bridge": {
			"type": "stdio",
			"command": "npx",
			"args": ["-y", "sn-mcp-bridge@latest"],
			"env": {
				"SN_INSTANCES": "https://mydev01.service-now.com"
			}
		}
	}
}
```

### Cursor

Add this to `.cursor/mcp.json` in your project:

```json
{
	"mcpServers": {
		"sn-mcp-bridge": {
			"command": "npx",
			"args": ["-y", "sn-mcp-bridge@latest"],
			"env": {
				"SN_INSTANCES": "https://mydev01.service-now.com"
			}
		}
	}
}
```

### Setting the OAuth variables yourself

If you registered your own app and don't want to use `setup-oauth`, put the OAuth variables in the config instead. This `env` block works in every client above, and only the surrounding syntax changes:

```json
{
	"mcpServers": {
		"sn-mcp-bridge": {
			"command": "npx",
			"args": ["-y", "sn-mcp-bridge@latest"],
			"env": {
				"SN_INSTANCES": "https://mydev01.service-now.com",
				"SN_MYDEV01_CLIENT_ID": "your_client_id",
				"SN_MYDEV01_CLIENT_SECRET": "your_client_secret",
				"SN_MYDEV01_GRANT_TYPE": "authorization_code"
			}
		}
	}
}
```

### Multiple Instances

One entry serves any number of instances. List them in `SN_INSTANCES`, separated by commas:

```json
"env": { "SN_INSTANCES": "mydev01,mytest01" }
```

Run `setup-oauth` once for each. Every tool then takes an `instance` argument, named by subdomain (`mydev01`), and it's required, so a write can't quietly go to a default. Answers say which instance they came from. Each project sees only the instances its own entry lists.

`SN_INSTANCE` with a single instance still works. With more than one, settings need the instance's own name (`SN_MYDEV01_PASSWORD`): an unprefixed `SN_PASSWORD` is ignored, so it's never sent to the wrong instance. With several instances, each signs in on first use and not at startup.

#### Migrating from one entry per instance

The first time you run `setup` in a folder that has separate entries, it offers to merge them. It asks once per folder. To do it later, or for your user-level configs:

```bash
npx sn-mcp-bridge migrate
npx sn-mcp-bridge migrate --scope user
```

It shows the change and asks before writing, and keeps no backup. Entries it doesn't fully understand, such as disabled ones, unfamiliar wrappers or JSON with comments, are left alone and named. Tool permissions you granted under the old server names don't carry over, and allowing a tool on the new entry allows it on every instance in it.

## Tools

### Instances

| Tool             | Description                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `list_instances` | List the connected instances and how each signs in. With `check`, test each connection and show which user it acts as |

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

Every development artifact extends `sys_metadata`, so each write is stamped with an application scope and an update set. Both come from the calling user's current context, not from the record you send. These tools let you see and change that context.

| Tool                       | Description                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `get_dev_context`          | Report the current application scope and update set, with warnings for anything that would misfile a write |
| `switch_dev_context`       | Set the current scope and update set. It's the only tool that changes context; the CRUD tools never do |
| `create_update_set`        | Create an update set (and make it current), optionally batched under a parent                     |
| `list_update_sets`         | List update sets with state, batch structure, and change counts                                   |
| `get_update_set_contents`  | List the changes an update set carries, grouped by type, following the batch hierarchy            |
| `set_update_set_state`     | Mark an update set Complete or Ignore, refusing to reopen a completed one                         |
| `batch_update_sets`        | Add update sets to a batch or remove them, by setting `parent`                                    |

Call `get_dev_context` before writing to any table that extends `sys_metadata`. A write in the wrong context succeeds silently and ends up in the wrong scope or an untracked update set. [`src/code_management_and_migration/AI.md`](src/code_management_and_migration/AI.md) has the platform details.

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
| `describe_catalog_item` | Get the full configuration of a catalog item, record producer, or order guide in one call: variables (with choices and lookup options), variable sets, UI policies, client scripts, placement, and user criteria |
| `execute_script`        | Run a background script on the instance via sys.scripts.do ¹                                                            |

### Diagnostics

| Tool                         | Description                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------ |
| `explore_syslog`             | Query the application log (`syslog`): gs.info/warn/error output and exceptions ¹ |
| `explore_syslog_transaction` | Trace all log entries for a single transaction ¹                               |
| `explore_node_logs`          | Read node-level logs from the instance's log file browser ¹                    |

¹ These four tools need a UI session. See [Session-based tools](#session-based-tools).

## Authentication

Use OAuth. ServiceNow is deprecating Basic Auth for its APIs, so new setups should use [OAuth](#oauth-20-authorization-code) and existing Basic Auth setups should move over. The bridge uses OAuth when [`setup-oauth`](#set-up-oauth-with-one-command) has saved an app for the instance, or when `CLIENT_ID`, `CLIENT_SECRET` and `GRANT_TYPE` are set. If neither is true, it falls back to [Basic Auth](#basic-auth-legacy).

Variable names use `<INSTANCE_NAME>`, which is the subdomain of the instance, uppercased, with hyphens turned into underscores. For `https://mydev01.service-now.com` that gives `SN_MYDEV01_CLIENT_ID`. With only one instance, the bridge also tries the unprefixed one (`SN_CLIENT_ID`, and so on) when the prefixed variable isn't set.

### OAuth 2.0 (Authorization Code)

With OAuth, your ServiceNow password never goes in the config. You approve access once in the browser, and after that the bridge refreshes a short-lived access token on its own.

#### Set up OAuth with one command

`setup-oauth` takes the instance as a name (`mydev01`), a host or a full URL. Without one, it uses the configured instance if there's exactly one, and otherwise asks. It never asks for a username or password, and it creates nothing on the instance:

```bash
npx sn-mcp-bridge setup-oauth mydev01
```

It uses the ServiceNow SDK OAuth application, the same one the official `now-sdk` uses. ServiceNow ships it with the *ServiceNow IDE Runtime Services* package. It's a public client that uses PKCE, so there is no client secret to register or store, and it's scoped to your user account so the [session-based tools](#session-based-tools) work. On the instance, tokens show up as "ServiceNow SDK".

Run it in an interactive terminal; piped input is refused. When no OAuth is configured, the server also tells connected AI assistants about this command, so they can point you to it. This is what it does:

1. Your browser opens and you approve access, MFA included.
2. ServiceNow shows an authorization code. Paste it into the terminal, where it's masked.
3. The command checks the token with a REST call, then runs a test script through the UI endpoint. If the script fails, OAuth is still saved with a warning, since only `execute_script` and the log tools need the UI session.
4. The app is saved to `~/.sn-mcp-bridge/config.json` (mode `0600`). There is no secret in it.

The refresh token lasts about 100 days. After that, or if access is revoked, the server stops and asks you to run the command again. It can't ask for a code itself because stdin carries the MCP protocol. Running the command again re-checks an existing setup, only asks for a new code if it needs one, and offers the cleanup below.

If you're coming from Basic Auth, it offers to remove that instance's username and password from `.mcp.json`, `.cursor/mcp.json` and `.vscode/mcp.json` in the current folder, including from a `secretless-ai --only` list. It shows each change and asks first, and it doesn't keep a backup. Global configs and TOML files are left for you to clean up. If `secretless-ai` still holds that instance's username and password and nothing in the project refers to them, it asks separately whether to delete them with `secretless-ai secret rm`. That can't be undone, and the store is shared by every project on your machine.

To remove the setup, delete the instance's entry from `config.json` and `tokens.json`.

#### Using your own OAuth application

If the instance doesn't have the SDK application (a failed setup that mentions `invalid_client` is the sign), or you'd rather use your own app, register one.

1. In ServiceNow, go to **System OAuth → Application Registry**, click **New** and choose **Create an OAuth API endpoint for external clients**. Name it, set the **Redirect URL** to `http://localhost:33380/callback` and **Scope Restriction** to **Useraccount scoped**, and save. Leave it in the Global scope. Then copy the generated **Client ID** and **Client Secret**.

2. Give them to the bridge. Either run `setup-oauth` with `SN_<INSTANCE_NAME>_CLIENT_ID` and `SN_<INSTANCE_NAME>_CLIENT_SECRET` set, which tests the app and saves it, or set the variables in your MCP config:

| Variable                          | Required | Description                                                                              |
| --------------------------------- | -------- | ---------------------------------------------------------------------------------------- |
| `SN_INSTANCES`                    | yes      | Your instance names or URLs, separated by commas                                         |
| `SN_<INSTANCE_NAME>_CLIENT_ID`     | yes      | Client ID from the Application Registry                                                  |
| `SN_<INSTANCE_NAME>_CLIENT_SECRET` | yes      | Client Secret from the Application Registry                                              |
| `SN_<INSTANCE_NAME>_GRANT_TYPE`    | yes      | `authorization_code` (the only supported grant type today)                               |
| `SN_<INSTANCE_NAME>_REDIRECT_URI`  | no       | Defaults to `http://localhost:33380/callback`. Must match the Redirect URL on the OAuth app |
| `SN_<INSTANCE_NAME>_REFRESH_TOKEN` | no       | Seed a refresh token obtained elsewhere to skip the browser step entirely                |
| `SN_<INSTANCE_NAME>_USE_PKCE`      | no       | Set to `true` to send an S256 code challenge. Off by default                             |

Setting only some of `CLIENT_ID`, `CLIENT_SECRET` and `GRANT_TYPE` is a startup error, not a silent fallback to Basic Auth.

3. On the first run, the bridge opens your browser to the consent page. It also prints the URL to stderr in case the browser doesn't open. After you approve, it catches the redirect on `localhost:33380` and exchanges the code for tokens.

> The first run waits up to three minutes for you to approve. If your MCP client times out first, the tokens have usually already been written, so reconnect and it will start silently.

With your own app, `setup-oauth` keeps the client secret in `config.json`, a plain file only your user can read, like the token cache. Keep it out of MCP config files, since those are often committed or visible to the assistant. A tool like [Secretless AI](https://github.com/opena2a-org/secretless-ai) can inject `SN_<INSTANCE_NAME>_CLIENT_SECRET` at runtime if you'd rather. OAuth variables take precedence over that file. When the refresh token expires, the browser flow starts again automatically.

Tokens are cached in `~/.sn-mcp-bridge/tokens.json` (directory `0700`, file `0600`), keyed by instance host and client ID, so several instances share one file. Later runs reuse the cached refresh token without opening the browser. Delete the file to force a new authorization.

### Session-based tools

`execute_script`, `explore_syslog`, `explore_syslog_transaction` and `explore_node_logs` use ServiceNow UI endpoints (`sys.scripts.do`, `ui_page_process.do`) and not the REST API, so they need a UI session. The bridge builds one, caches it for up to 20 minutes, and uses whichever auth mode you have:

- **OAuth:** the access token is used here too, so no username or password is needed. MFA happens in the browser during authorization. The app's Scope Restriction has to be Useraccount scoped, which the built-in SDK app already is. With an app you registered yourself, the default (Broadly scoped) produces a token that works for REST but is rejected on UI endpoints, and these tools return an error. If you change the setting on an existing app, delete that instance's entry from `~/.sn-mcp-bridge/tokens.json` so the next run issues a new token.
- **Basic Auth (legacy):** a `/login.do` form login, which can't complete an MFA challenge. See [Basic Auth with MFA](#basic-auth-with-mfa).

If a session is rejected, the tool returns an error and the script is not re-run. The next call starts a new session.

### Basic Auth (legacy)

ServiceNow is retiring Basic Auth for its APIs. Once your instance turns it off, these variables stop working. Nothing else in the bridge needs them, so use OAuth if you can.

| Variable                      | Required | Description                                                |
| ----------------------------- | -------- | ---------------------------------------------------------- |
| `SN_INSTANCES`                | yes      | Instance names or URLs, separated by commas                |
| `SN_<INSTANCE_NAME>_USERNAME` | yes      | Username for basic auth                                    |
| `SN_<INSTANCE_NAME>_PASSWORD` | yes      | Password for basic auth                                    |

> **Warning:** With Basic Auth, your password sits in plaintext in your MCP config, and the AI assistant can see it in every API call to the LLM provider. If you can't move to OAuth yet, [keep it out of the config file with Secretless AI](#keeping-the-password-out-of-your-config). `setup-oauth` can clean those entries up when you switch.

#### Keeping the password out of your config

[Secretless AI](https://github.com/opena2a-org/secretless-ai) stores credentials in a secure backend and injects them when the server starts, using `secretless-ai run`.

First, store the credentials:

```bash
npx secretless-ai secret set SN_MYDEV01_USERNAME=your_username

# Leave the value off and it prompts for it, which keeps the password out of your shell history
npx secretless-ai secret set SN_MYDEV01_PASSWORD
```

Then change your MCP config to start the bridge through `secretless-ai run`. The `--only` flag lists which secrets to inject. `SN_INSTANCES` isn't a secret, so it stays in `env`:

```json
{
	"mcpServers": {
		"sn-mcp-bridge": {
			"command": "npx",
			"args": ["-y", "secretless-ai", "run", "--only", "SN_MYDEV01_USERNAME,SN_MYDEV01_PASSWORD", "--", "npx", "-y", "sn-mcp-bridge@latest"],
			"env": {
				"SN_INSTANCES": "https://mydev01.service-now.com"
			}
		}
	}
}
```

For more than one instance, store each instance's credentials under its own prefixed names, list them all in `--only` and list the instances in `SN_INSTANCES`:

```json
{
	"mcpServers": {
		"sn-mcp-bridge": {
			"command": "npx",
			"args": ["-y", "secretless-ai", "run", "--only", "SN_MYDEV01_USERNAME,SN_MYDEV01_PASSWORD,SN_MYPROD01_USERNAME,SN_MYPROD01_PASSWORD", "--", "npx", "-y", "sn-mcp-bridge@latest"],
			"env": {
				"SN_INSTANCES": "https://mydev01.service-now.com,https://myprod01.service-now.com"
			}
		}
	}
}
```

Other clients use the same pattern: swap the `command` and `args` in their config for the Secretless wrapper. The [Secretless AI docs](https://github.com/opena2a-org/secretless-ai) cover the storage backends (OS keychain, 1Password, Vault and others) and `protect-mcp`, which can secure global configs in one step.

#### Basic Auth with MFA

OAuth is the better fix, since MFA happens in the browser. If you can't use it, you can reuse a session from your browser:

| Variable                           | Required | Description                                                      |
| ---------------------------------- | -------- | ---------------------------------------------------------------- |
| `SN_<INSTANCE_NAME>_SESSION_COOKIE` | no       | The `Cookie` request header from a logged-in browser session     |
| `SN_<INSTANCE_NAME>_SESSION_TOKEN`  | no       | That session's `g_ck` value; read from the instance when omitted |

These only apply to Basic Auth, and `USERNAME` and `PASSWORD` are still needed for REST calls. The cookie expires with the browser session and gives the same access as your login, so treat it like a password.

## Requirements

- Node.js 20.12+
- A ServiceNow instance with REST API access
- A browser to approve access, and an instance that has the ServiceNow SDK OAuth app or lets you register your own (see [Authentication](#authentication)). Basic Auth credentials work only while your instance allows them.

## License

MIT

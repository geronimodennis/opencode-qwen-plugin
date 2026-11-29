# opencode-qwen-plugin

Qwen browser login for **OpenCode v2**. Sign in with your qwen.ai account through the
OAuth 2.0 Device Flow (PKCE-secured) and use the free Qwen Code tier in OpenCode — no
API key required.

This is a ground-up rebuild of the v1-era `opencode-qwen-oauth` plugin on the new
OpenCode v2 plugin API (`Plugin.define` + integrations). V1 plugins do not load in
OpenCode v2; this plugin registers Qwen as a first-class integration, exactly like the
built-in GitHub Copilot device flow.

It uses the **current** Qwen OAuth flow (`auth.qwen.ai/api/oauth`, client `qwen-code-cli`)
that the official qwen-code CLI uses. The legacy `chat.qwen.ai/api/v1/oauth2/token`
endpoint used by older plugins is now blocked by Aliyun's WAF (HTTP 405), which is why
those plugins fail instantly during login.

## Requirements

- OpenCode v2 (verified against v2.1.2)
- Node.js 20+ (for local development / local plugin loading)

## Install

### From npm (recommended)

**Option A — one command (easiest).** `opencode plugin add` fetches the
`opencode-qwen-plugin` package **straight from the npm registry** and registers it in your
global OpenCode config automatically. You do **not** need to run `npm install` first — the
name `opencode-qwen-plugin` is the published npm package, and OpenCode downloads it into
its plugin cache (`~/.cache/opencode/npm/…`) for you.

```sh
opencode plugin add opencode-qwen-plugin
```

**Fresh installation walkthrough** (assuming OpenCode v2 is already installed):

1. Install the plugin from npm:

   ```sh
   opencode plugin add opencode-qwen-plugin
   ```

2. Confirm it loaded:

   ```sh
   opencode plugin list      # should show: qwen.oauth  <version>  opencode-qwen-plugin
   ```

3. Start OpenCode (`opencode`) and connect your Qwen account:

   ```text
   /connect                  # choose Qwen → "Login with Qwen (browser)"
   ```

   A browser opens to the Qwen device page — enter the shown code and approve access.

4. Select a model and start chatting:

   ```text
   /models                   # pick qwen/qwen3.8-max (or another model your account serves)
   ```

That's it — no API key and no manual config editing.

**Option B — manual npm install.** The manual equivalent of Option A: install the package
yourself, then reference it in your OpenCode config (`~/.config/opencode/opencode.json`, or
`opencode.json` in a project):

```sh
npm install opencode-qwen-plugin
```

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-qwen-plugin"]
}
```

Then verify with `opencode plugin list` and log in via `/connect` → **Qwen** as above.

**Update / remove:**

```sh
opencode plugin update opencode-qwen-plugin   # upgrade to the latest npm version
opencode plugin remove opencode-qwen-plugin   # uninstall
```

### From a local checkout (development)

Build first (`npm install && npm run build`), then drop a re-export file into the global
plugins directory, which OpenCode auto-discovers on every v2 release:

```js
// ~/.config/opencode/plugins/qwen.js
// (Windows: C:\Users\<you>\.config\opencode\plugins\qwen.js)
export { default } from "file:///D:/tools/opencode-qwen-plugin/dist/index.js"
```

Rebuilds are picked up on plugin reload; no config changes needed. A per-project variant
also works everywhere: put the same re-export in `.opencode/plugins/qwen.ts` inside a
project.

> **Version note:** opencode v2.1.2 silently ignores local-directory entries in the
> `plugins` config array (support landed later). The npm install above and the re-export
> file both work on that version; a raw `"plugins": ["<dir>"]` config entry does not.

> Migrating from the v1 plugin: remove the old `"plugin": ["opencode-qwen-oauth"]`
> entry (note: v2 uses `plugins`, plural) and any hand-written `qwen` provider block
> it added. This plugin registers the provider and models itself.

## Login

```text
/connect          # select Qwen → "Login with Qwen (browser)"
/models           # pick qwen/qwen3.8-max (or another model your account serves)
```

OpenCode opens `chat.qwen.ai` in your browser; enter the shown code and approve
access. The plugin polls for the token in the background and stores it in OpenCode's
credential store. If the browser cannot open, copy the URL from the login screen.

## What you get

| | |
|---|---|
| Provider | `qwen` (OpenAI-compatible, `https://api.qwen.ai/compatible-mode/v1`) |
| Models | Discovered from your account (`GET /models`); defaults to `qwen/qwen3.8-max` (1M context, text + image) when discovery is unavailable |
| Auth | OAuth device flow (`auth.qwen.ai`, client `qwen-code-cli`), tokens stored by OpenCode |
| Refresh | Automatic — OpenCode refreshes the token ~5 min before expiry, with cross-process locking |
| Accounts | Multiple Qwen accounts supported via OpenCode's credential store; the account email (from `userinfo`) labels each connection |

Requests carry the same `User-Agent: QwenCode/<version> (<platform>; <arch>)` header as
the official CLI. Which models you get (and whether they are free-tier or subscription)
depends on your account's `member_type`.

## Options

```jsonc
{
  "plugins": [
    {
      "package": "opencode-qwen-plugin",
      "options": {
        "baseURL": "https://api.qwen.ai/compatible-mode/v1",  // override the API base URL
        "userAgentVersion": "0.29.0"                          // QwenCode/<version> sent to the API
      }
    }
  ]
}
```

## How it works

- `src/oauth.ts` — client mirroring the qwen-code CLI: form-urlencoded requests to
  `https://auth.qwen.ai/api/oauth/{device/code,token}`, `authorization_pending` /
  `slow_down` polling, refresh grant, plus `userinfo`, `revoke`, and model discovery
  (`GET <baseURL>/models`).
- `src/index.ts` — `Plugin.define`:
  - registers the `qwen` integration with an OAuth `device` method (`authorize`
    returns the verification URL + a promise that resolves when you approve, enriched
    with the account profile; `refresh` exchanges the refresh token; `revoke` on
    sign-out),
  - registers the `qwen` provider bound to that integration — OpenCode injects the
    access token as `Authorization: Bearer` automatically,
  - discovers the account's models and reloads the provider when the active account
    changes.

## Caveats

- The Qwen OAuth endpoints are part of the qwen.ai web interface and are not
  officially documented; if Qwen changes them, this plugin needs an update. (The legacy
  `chat.qwen.ai/api/v1/oauth2/token` endpoint is already WAF-blocked — this plugin uses
  the current `auth.qwen.ai/api/oauth` flow.)
- Request quotas and model entitlements (free tier vs Plus/Pro) are managed by Qwen
  based on your account, not by this plugin.

## Development

```sh
npm install
npm test          # node:test via tsx — OAuth logic + plugin wiring
npm run typecheck
npm run build     # tsc → dist/
```

## License

MIT
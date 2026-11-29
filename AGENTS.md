# AGENTS.md

Guidance for AI agents and contributors working in this repository.

## What this is

An **OpenCode v2 plugin** that adds Qwen browser login (OAuth 2.0 Device Flow) so
OpenCode can use a Qwen account against `api.qwen.ai`. It replaces the v1-era
`opencode-qwen-oauth` plugin. The runtime contract is `@opencode/plugin` v2
(`Plugin.define({ id, setup(ctx) })`) — **v1 plugin hooks (`auth`, `config`,
`chat.headers`, …) do not load in v2; never add them.**

## Commands

```sh
npm install
npm run build       # tsc → dist/ (required before opencode loads the local package)
npm run typecheck   # tsc --noEmit
npm test            # tsx --test "tests/**/*.test.ts" — offline, ~3 s
npx tsx --test tests/oauth.test.ts   # single file
```

Definition of done: `typecheck` and `test` green, `build` succeeds. Tests must never
hit the network.

## Layout

- `src/oauth.ts` — protocol client: device-code request, token polling, refresh,
  `userinfo`, `revoke`, model discovery (`fetchModels`), and `authorizationUrl`
  (builds the browser URL). **Framework-free on purpose** (no `@opencode/*` imports)
  so it stays unit-testable. Network/clock are injectable (`fetchImpl`, `sleep`,
  `now`, `signal`).
- `src/index.ts` — all SDK wiring: integration + OAuth method registration, provider
  + dynamic model registration, credential-event watcher. `createQwenPlugin(fetchImpl?)`
  exists for test injection; the default export is `createQwenPlugin()`.
- `tests/` — `node:test` + `assert/strict`. `oauth.test.ts` uses fake fetch/clock;
  `plugin.test.ts` runs `setup()` against a stub context and a fake fetch.
- `dist/` — generated; do not edit, do not commit.

## Conventions

- ESM + `NodeNext`: relative imports need the `.js` extension (`./oauth.js`).
- `strict` + `noUncheckedIndexedAccess`; no `any` in `src/`. Validate external
  responses field-by-field (see `tokenResponseFrom`) instead of casting.
- Comments only for non-obvious constraints; keep existing ones intact.
- New protocol behavior needs a test with an injected fake fetch — follow the
  `recordingFetch` / `oauthFetch` helpers.
- Keep transforms synchronous and replayable (see below); no side effects inside
  transform callbacks.

## OpenCode v2 API facts (verified against SDK 2.4.2 and opencode 2.1.2)

- `ctx.integration.transform`: `editor.update(id, fn)` **upserts** (creates missing
  integrations); `editor.method.update(registration)` stores the OAuth
  `authorize`/`refresh` implementations.
- `authorize` returns `{ mode: "auto", url, instructions, expiresAt?, callback:
  Promise<Credential.OAuth> }`. The **core opens the browser** and awaits the
  callback — the plugin only polls the token endpoint.
- `Credential.OAuth.expires` is **epoch milliseconds**; `0` means "no lifetime".
  The core refreshes ~5 min before expiry with cross-process locking and a 30 s
  timeout. **Do not add refresh timers or mutexes** — that is the core's job.
- `Provider.Info.integrationID` binds the provider to the integration: the core
  resolves the active credential and passes `access` as `apiKey` →
  `Authorization: Bearer` for the openai-compatible package. Credential *metadata*
  is not passed to packages — derive settings (like `baseURL`) in the provider
  transform instead.
- `activation: "auto"` hides the provider until a connection exists (same as the
  built-in GitHub Copilot). An empty `/api/provider` list for `qwen` before login
  is expected, not a bug.
- Transforms are replayed on `reload()`: load async data into captured state
  **before** registering, mutate the state and call `ctx.provider.reload()` when
  inputs change (see the credential-event watcher in `src/index.ts`).
- Useful references: built-in device-flow plugin
  `packages/core/src/plugin/provider/github-copilot.ts` in `anomalyco/opencode`;
  docs at `opencode.ai/docs/build/plugins/{server,migrate-v1}`.

## Qwen protocol constants

Constants in `src/oauth.ts` mirror the official qwen-code CLI (verified against
qwen-code **0.29.0**), using the **current** flow:

- Endpoints: `https://auth.qwen.ai/api/oauth/{device/code,token,userinfo,revoke}`
- Client ID `qwen-code-cli`, scope `model:invoke profile:read`, **form-urlencoded** bodies
- **No PKCE** in this flow (the legacy flow used S256)
- `authorization_pending` (400) / `slow_down` (429) polling; refresh via
  `grant_type=refresh_token`
- API base `https://api.qwen.ai/compatible-mode/v1`; models discovered from
  `GET <base>/models` → `{ data: [{ id, input_modalities?, context_window_tokens? }] }`
  (default `qwen3.8-max` when discovery is unavailable)
- `userinfo` (Bearer GET) → `{ sub, name, email, member_type }` enriches credential
  metadata and the connection label
- **Browser URL:** `authorizationUrl(userCode)` builds
  `https://chat.qwen.ai/authorize?user_code=…&client=cli&entry=qwen_code&paywallScene=cli`
  (qwen-code's `getQwenSubscriptionAuthorizationUrl` + `formatQwenChatUrl`). **Do not
  use the device response's `verification_uri_complete`** — it points at `/device`,
  which lands on the homepage with no approval prompt (the v0.2.0–0.2.1 bug).

**Do not use the legacy endpoints** `chat.qwen.ai/api/v1/oauth2/{device/code,token}`
(client `f0304373…`): the `/token` path is blocked by Aliyun's WAF (HTTP 405 HTML block
page) for any body/headers, failing login instantly. `/device/code` there still returns
200, so the failure looks like a timing bug but is not. Diagnose WAF blocks by reading
the response body (Aliyun page mentions "blocked", sets `acw_tc`/`aliyungf_tc` cookies),
not just the status code. These endpoints are unofficial; if Qwen changes the flow,
update constants and tests together — do not guess.

## Live verification (optional, beyond unit tests)

1. Scratch project with `.opencode/plugins/qwen.ts` re-exporting `dist/index.js`
   (relative path), then `opencode plugin list` → expect `qwen.oauth`.
2. Deeper: `opencode serve --port <p>` in the scratch dir; API uses Basic auth
   `opencode:<password printed at startup>`. `GET /api/integration` must contain
   `qwen` with the `device` OAuth method.
3. A real device-flow attempt can be started with
   `POST /api/integration/qwen/connect/oauth` (`{"methodID":"device"}`) — it returns
   a live `chat.qwen.ai/authorize?user_code=…&client=cli` URL. **Wait for the plugin to
   finish loading first** (a request right after `serve` starts can 500 with "OAuth
   method not found" while MCP servers boot). **Always cancel test attempts** afterwards:
   `DELETE /api/integration/qwen/connect/oauth/<attemptID>`. Never complete a real
   login or store credentials as part of testing.

## Environment gotchas

- The installed opencode can be **older than the SDK/docs**: v2.1.2 silently ignores
  local-directory entries in the `plugins` config array. npm package entries
  (`opencode plugin add opencode-qwen-plugin`) and auto-discovered
  `~/.config/opencode/plugins/` files load on all v2 releases. The maintainer's machine
  uses the npm install; update with `opencode plugin update opencode-qwen-plugin`.
- A persistent `opencode serve --service` daemon may be running. **Never kill user
  processes.** It holds watch handles on directories visited by opencode CLI calls,
  so empty scratch directories can remain locked until the service restarts.
- The user's global opencode config (`~/.config/opencode/opencode.json`) is heavily
  customized with many backups — treat it as user-owned; propose changes and get
  explicit approval before editing, and back up first.
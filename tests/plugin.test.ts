import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { createQwenPlugin } from "../src/index.js"
import {
  DEFAULT_QWEN_BASE_URL,
  QWEN_DEVICE_CODE_ENDPOINT,
  QWEN_TOKEN_ENDPOINT,
  QWEN_USERINFO_ENDPOINT,
} from "../src/oauth.js"

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

interface FakeRoutes {
  token?: Array<{ status: number; body: unknown }>
  userinfo?: { status: number; body: unknown }
  models?: { status: number; body: unknown }
}

function oauthFetch(routes: FakeRoutes = {}) {
  const calls: Array<{ url: string; params: URLSearchParams; method: string }> = []
  let tokenIndex = 0
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = String(init?.method ?? "GET")
    calls.push({ url: String(url), params: new URLSearchParams(String(init?.body ?? "")), method })
    if (String(url) === QWEN_DEVICE_CODE_ENDPOINT) {
      return jsonResponse(200, {
        device_code: "device-123",
        user_code: "ABCD-1234",
        verification_uri: "https://chat.qwen.ai/device",
        verification_uri_complete: "https://chat.qwen.ai/device?user_code=ABCD-1234",
        expires_in: 600,
        interval: 1,
      })
    }
    if (String(url) === QWEN_TOKEN_ENDPOINT) {
      const responses = routes.token ?? [{ status: 200, body: { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 } }]
      const response = responses[Math.min(tokenIndex, responses.length - 1)]
      tokenIndex += 1
      assert.ok(response, "fake fetch ran out of token responses")
      return jsonResponse(response.status, response.body)
    }
    if (String(url) === QWEN_USERINFO_ENDPOINT) {
      const response = routes.userinfo ?? { status: 200, body: { email: "ada@example.com", member_type: "plus" } }
      return jsonResponse(response.status, response.body)
    }
    if (String(url) === `${DEFAULT_QWEN_BASE_URL}/models`) {
      const response = routes.models ?? { status: 200, body: { data: [{ id: "qwen3.8-max" }] } }
      return jsonResponse(response.status, response.body)
    }
    throw new Error(`unexpected fetch URL: ${String(url)}`)
  }
  return { fetchImpl, calls }
}

interface StubOptions {
  active?: () => Promise<unknown>
  resolve?: (connection: unknown) => Promise<unknown>
  events?: Array<{ type: string; data: Record<string, unknown> }>
  gate?: Promise<void>
}

function makeCtx(options: StubOptions = {}) {
  const record = {
    integrations: new Map<string, { id: string; name: string }>(),
    methods: [] as Array<Record<string, any>>,
    providerTransforms: [] as Array<(editor: any) => void>,
    providerAdds: [] as Array<Record<string, any>>,
    reloads: 0,
    subscriptions: [] as Array<{ signal?: AbortSignal }>,
  }
  const integrationEditor = {
    update(id: string, fn: (integration: { id: string; name: string }) => void) {
      const current = record.integrations.get(id) ?? { id, name: id }
      fn(current)
      record.integrations.set(id, current)
    },
    method: {
      update(registration: Record<string, any>) {
        record.methods.push(registration)
      },
    },
  }
  const ctx = {
    options: {},
    integration: {
      transform: async (fn: (editor: typeof integrationEditor) => void) => {
        fn(integrationEditor)
      },
      connection: {
        active: options.active ?? (async () => undefined),
        resolve: options.resolve ?? (async () => undefined),
      },
    },
    provider: {
      transform: async (fn: (editor: any) => void) => {
        record.providerTransforms.push(fn)
        fn({
          add(input: Record<string, any>) {
            record.providerAdds.push(input)
          },
        })
      },
      reload: async () => {
        record.reloads += 1
      },
    },
    event: {
      subscribe: (opts: { signal?: AbortSignal }) => {
        record.subscriptions.push(opts)
        return (async function* () {
          if (options.gate) await options.gate
          for (const event of options.events ?? []) yield event
        })()
      },
    },
  }
  return { ctx: ctx as unknown as Plugin.Context, record }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const oauthCredential = (metadata: Record<string, unknown> = {}) => ({
  type: "oauth",
  methodID: "device",
  access: "access-1",
  refresh: "refresh-1",
  expires: Date.now() + 3_600_000,
  metadata,
})

test("setup registers the Qwen integration, OAuth method, provider and default model", async () => {
  const { ctx, record } = makeCtx()
  const cleanup = await createQwenPlugin().setup(ctx)

  assert.equal(record.integrations.get("qwen")?.name, "Qwen")
  const registration = record.methods[0]
  assert.equal(registration?.integrationID, "qwen")
  assert.equal(registration?.method.type, "oauth")
  assert.equal(registration?.method.id, "device")
  assert.equal(typeof registration?.authorize, "function")
  assert.equal(typeof registration?.refresh, "function")
  assert.equal(typeof registration?.revoke, "function")

  const info = record.providerAdds[0]?.info
  assert.equal(info?.id, "qwen")
  assert.equal(info?.package, "@opencode/ai/providers/openai-compatible")
  assert.equal(info?.integrationID, "qwen")
  assert.equal(info?.settings.baseURL, DEFAULT_QWEN_BASE_URL)
  assert.match(info?.headers["User-Agent"], /^QwenCode\//)

  const models = record.providerAdds[0]?.models
  assert.equal(models?.length, 1)
  assert.equal(models?.[0].id, "qwen3.8-max")
  assert.equal(models?.[0].limit.context, 1_048_576)
  assert.equal(models?.[0].capabilities.tools, true)

  assert.equal(typeof cleanup, "function")
  cleanup?.()
  assert.equal(record.subscriptions[0]?.signal?.aborted, true)
})

test("authorize runs the device flow and resolves a credential with profile metadata", async () => {
  const { fetchImpl, calls } = oauthFetch({
    token: [
      { status: 400, body: { error: "authorization_pending" } },
      { status: 200, body: { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, scope: "model:invoke profile:read" } },
    ],
    userinfo: { status: 200, body: { email: "ada@example.com", name: "Ada", member_type: "plus" } },
  })
  const { ctx, record } = makeCtx()
  const cleanup = await createQwenPlugin(fetchImpl).setup(ctx)
  const registration = record.methods[0]

  const before = Date.now()
  const authorization = await registration?.authorize({})
  assert.equal(authorization?.mode, "auto")
  assert.equal(
    authorization?.url,
    "https://chat.qwen.ai/authorize?user_code=ABCD-1234&client=cli&entry=qwen_code&paywallScene=cli",
  )
  assert.ok(authorization?.instructions.includes("ABCD-1234"))
  assert.ok((authorization?.expiresAt ?? 0) > before)

  const credential = await authorization?.callback
  assert.equal(credential?.type, "oauth")
  assert.equal(credential?.access, "access-1")
  assert.equal(credential?.refresh, "refresh-1")
  assert.ok((credential?.expires ?? 0) >= before + 3_600_000)
  assert.equal(credential?.metadata?.email, "ada@example.com")
  assert.equal(credential?.metadata?.member_type, "plus")

  const deviceCall = calls.find((call) => call.url === QWEN_DEVICE_CODE_ENDPOINT)
  assert.equal(deviceCall?.params.get("client_id"), "qwen-code-cli")
  const tokenCall = calls.find((call) => call.url === QWEN_TOKEN_ENDPOINT)
  assert.equal(tokenCall?.params.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code")
  assert.ok(calls.some((call) => call.url === QWEN_USERINFO_ENDPOINT))
  cleanup?.()
})

test("authorize still succeeds when userinfo fails", async () => {
  const { fetchImpl } = oauthFetch({ userinfo: { status: 500, body: { error: "boom" } } })
  const { ctx, record } = makeCtx()
  const cleanup = await createQwenPlugin(fetchImpl).setup(ctx)
  const credential = await (await record.methods[0]?.authorize({}))?.callback
  assert.equal(credential?.access, "access-1")
  assert.equal(credential?.metadata?.email, undefined)
  cleanup?.()
})

test("refresh keeps the previous refresh token and metadata when absent", async () => {
  const { fetchImpl } = oauthFetch({
    token: [{ status: 200, body: { access_token: "access-2", expires_in: 3600 } }],
  })
  const { ctx, record } = makeCtx()
  const cleanup = await createQwenPlugin(fetchImpl).setup(ctx)
  const previous = oauthCredential({ email: "ada@example.com" })
  const refreshed = await record.methods[0]?.refresh(previous)
  assert.equal(refreshed?.access, "access-2")
  assert.equal(refreshed?.refresh, "refresh-1")
  assert.equal(refreshed?.metadata?.email, "ada@example.com")
  assert.ok((refreshed?.expires ?? 0) > Date.now())
  cleanup?.()
})

test("provider models follow the active account's discovered catalog", async () => {
  const { fetchImpl } = oauthFetch({
    models: {
      status: 200,
      body: {
        data: [
          { id: "qwen3.8-max", input_modalities: ["text", "image"], context_window_tokens: 1000000 },
          { id: "qwen3.8-flash", input_modalities: ["text"], context_window_tokens: 256000 },
        ],
      },
    },
  })
  const { ctx, record } = makeCtx({
    active: async () => ({ type: "credential", id: "cred-1", label: "Qwen", method: "oauth" }),
    resolve: async () => oauthCredential(),
  })
  const cleanup = await createQwenPlugin(fetchImpl).setup(ctx)
  const models = record.providerAdds[0]?.models
  assert.equal(models?.length, 2)
  assert.equal(models?.[0].id, "qwen3.8-max")
  assert.equal(models?.[1].id, "qwen3.8-flash")
  assert.equal(models?.[1].limit.context, 256000)
  assert.deepEqual(models?.[1].capabilities.input, ["text"])
  cleanup?.()
})

test("credential events reload the provider when the catalog changes", async () => {
  let catalog = [{ id: "qwen3.8-max" }]
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { fetchImpl } = oauthFetch({ models: { status: 200, body: { data: catalog } } })
  const { ctx, record } = makeCtx({
    active: async () => ({ type: "credential", id: "cred-1", label: "Qwen", method: "oauth" }),
    resolve: async () => oauthCredential(),
    events: [
      { type: "credential.updated", data: { integrationID: "github", credentialID: "other" } },
      { type: "credential.switched", data: { integrationID: "qwen", credentialID: "cred-2" } },
    ],
    gate,
  })
  const cleanup = await createQwenPlugin(fetchImpl).setup(ctx)
  assert.equal(record.providerAdds[0]?.models.length, 1)

  catalog.push({ id: "qwen4-max" })
  release()
  await waitFor(() => record.reloads === 1)

  const replayed: Array<Record<string, any>> = []
  record.providerTransforms[0]?.({
    add(input: Record<string, any>) {
      replayed.push(input)
    },
  })
  assert.equal(replayed[0]?.models.length, 2)
  assert.equal(replayed[0]?.models[1].id, "qwen4-max")
  cleanup?.()
})
import assert from "node:assert/strict"
import { test } from "node:test"
import type { Plugin } from "@opencode/plugin"
import { createQwenPlugin } from "../src/index.js"
import { DEFAULT_QWEN_BASE_URL, QWEN_DEVICE_CODE_ENDPOINT, QWEN_TOKEN_ENDPOINT } from "../src/oauth.js"

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function oauthFetch(tokenResponses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; params: URLSearchParams }> = []
  let tokenIndex = 0
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), params: new URLSearchParams(String(init?.body)) })
    if (String(url) === QWEN_DEVICE_CODE_ENDPOINT) {
      return jsonResponse(200, {
        device_code: "device-123",
        user_code: "ABCD-1234",
        verification_uri: "https://chat.qwen.ai/device",
        verification_uri_complete: "https://chat.qwen.ai/device?code=ABCD-1234",
        expires_in: 600,
        interval: 1,
      })
    }
    assert.equal(String(url), QWEN_TOKEN_ENDPOINT)
    const response = tokenResponses[Math.min(tokenIndex, tokenResponses.length - 1)]
    tokenIndex += 1
    assert.ok(response, "fake fetch ran out of token responses")
    return jsonResponse(response.status, response.body)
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

test("setup registers the Qwen integration, OAuth method, provider and model", async () => {
  const { ctx, record } = makeCtx()
  const cleanup = await createQwenPlugin().setup(ctx)

  assert.equal(record.integrations.get("qwen")?.name, "Qwen")
  assert.equal(record.methods.length, 1)
  const registration = record.methods[0]
  assert.equal(registration?.integrationID, "qwen")
  assert.equal(registration?.method.type, "oauth")
  assert.equal(registration?.method.id, "device")
  assert.equal(typeof registration?.authorize, "function")
  assert.equal(typeof registration?.refresh, "function")

  assert.equal(record.providerAdds.length, 1)
  const info = record.providerAdds[0]?.info
  assert.equal(info?.id, "qwen")
  assert.equal(info?.name, "Qwen")
  assert.equal(info?.package, "@opencode/ai/providers/openai-compatible")
  assert.equal(info?.integrationID, "qwen")
  assert.equal(info?.settings.baseURL, DEFAULT_QWEN_BASE_URL)
  assert.match(info?.headers["User-Agent"], /^QwenCode\//)

  const models = record.providerAdds[0]?.models
  assert.equal(models?.length, 1)
  assert.equal(models?.[0].id, "coder-model")
  assert.equal(models?.[0].providerID, "qwen")
  assert.equal(models?.[0].limit.context, 1_048_576)
  assert.equal(models?.[0].limit.output, 65_536)
  assert.equal(models?.[0].capabilities.tools, true)
  assert.ok(models?.[0].capabilities.input.includes("image"))

  assert.equal(typeof cleanup, "function")
  cleanup?.()
  assert.equal(record.subscriptions[0]?.signal?.aborted, true)
})

test("authorize runs the device flow and resolves an OAuth credential", async () => {
  const { fetchImpl, calls } = oauthFetch([
    { status: 400, body: { error: "authorization_pending" } },
    {
      status: 200,
      body: {
        access_token: "access-1",
        refresh_token: "refresh-1",
        token_type: "Bearer",
        expires_in: 3600,
        resource_url: "portal.qwen.ai",
      },
    },
  ])
  const { ctx, record } = makeCtx()
  const cleanup = await createQwenPlugin(fetchImpl).setup(ctx)
  const registration = record.methods[0]

  const before = Date.now()
  const authorization = await registration?.authorize({})
  assert.equal(authorization?.mode, "auto")
  assert.equal(authorization?.url, "https://chat.qwen.ai/device?code=ABCD-1234")
  assert.ok(authorization?.instructions.includes("ABCD-1234"))
  assert.ok((authorization?.expiresAt ?? 0) > before)

  const credential = await authorization?.callback
  assert.equal(credential?.type, "oauth")
  assert.equal(credential?.access, "access-1")
  assert.equal(credential?.refresh, "refresh-1")
  assert.ok((credential?.expires ?? 0) >= before + 3_600_000)
  assert.equal(credential?.metadata?.resource_url, "portal.qwen.ai")

  const deviceCall = calls.find((call) => call.url === QWEN_DEVICE_CODE_ENDPOINT)
  assert.equal(deviceCall?.params.get("code_challenge_method"), "S256")
  const tokenCall = calls.find((call) => call.url === QWEN_TOKEN_ENDPOINT)
  assert.equal(tokenCall?.params.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code")
  assert.ok(tokenCall?.params.get("code_verifier"))
  cleanup?.()
})

test("refresh keeps the previous refresh token and resource_url when absent", async () => {
  const { fetchImpl } = oauthFetch([
    { status: 200, body: { access_token: "access-2", expires_in: 3600 } },
  ])
  const { ctx, record } = makeCtx()
  const cleanup = await createQwenPlugin(fetchImpl).setup(ctx)
  const registration = record.methods[0]

  const previous = {
    type: "oauth" as const,
    methodID: "device" as any,
    access: "access-1",
    refresh: "refresh-1",
    expires: Date.now() + 60_000,
    metadata: { resource_url: "portal.qwen.ai" },
  }
  const refreshed = await registration?.refresh(previous)
  assert.equal(refreshed?.access, "access-2")
  assert.equal(refreshed?.refresh, "refresh-1")
  assert.equal(refreshed?.metadata?.resource_url, "portal.qwen.ai")
  assert.ok((refreshed?.expires ?? 0) > Date.now())
  cleanup?.()
})

test("provider baseURL follows the active credential's resource_url", async () => {
  const { ctx, record } = makeCtx({
    active: async () => ({ type: "credential", id: "cred-1", label: "Qwen", method: "oauth" }),
    resolve: async () => ({
      type: "oauth",
      methodID: "device",
      access: "a",
      refresh: "r",
      expires: Date.now() + 3_600_000,
      metadata: { resource_url: "custom.qwen.ai" },
    }),
  })
  const cleanup = await createQwenPlugin().setup(ctx)
  assert.equal(record.providerAdds[0]?.info.settings.baseURL, "https://custom.qwen.ai/v1")
  cleanup?.()
})

test("credential events reload the provider only when the baseURL changes", async () => {
  let resourceUrl = "portal.qwen.ai"
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { ctx, record } = makeCtx({
    active: async () => ({ type: "credential", id: "cred-1", label: "Qwen", method: "oauth" }),
    resolve: async () => ({
      type: "oauth",
      methodID: "device",
      access: "a",
      refresh: "r",
      expires: Date.now() + 3_600_000,
      metadata: { resource_url: resourceUrl },
    }),
    events: [
      { type: "credential.updated", data: { integrationID: "github", credentialID: "other" } },
      { type: "credential.updated", data: { integrationID: "qwen", credentialID: "cred-1" } },
    ],
    gate,
  })
  const cleanup = await createQwenPlugin().setup(ctx)
  assert.equal(record.providerAdds[0]?.info.settings.baseURL, "https://portal.qwen.ai/v1")

  resourceUrl = "custom.qwen.ai"
  release()
  await waitFor(() => record.reloads === 1)

  const replayed: Array<Record<string, any>> = []
  record.providerTransforms[0]?.({
    add(input: Record<string, any>) {
      replayed.push(input)
    },
  })
  assert.equal(replayed[0]?.info.settings.baseURL, "https://custom.qwen.ai/v1")
  cleanup?.()
})
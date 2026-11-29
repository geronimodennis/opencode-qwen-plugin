import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_QWEN_BASE_URL,
  QWEN_CLIENT_ID,
  QWEN_DEVICE_CODE_ENDPOINT,
  QWEN_DEVICE_GRANT_TYPE,
  QWEN_SCOPE,
  QWEN_TOKEN_ENDPOINT,
  QWEN_USERINFO_ENDPOINT,
  QwenOAuthError,
  authorizationUrl,
  classifyTokenResponse,
  fetchModels,
  formEncode,
  getUserInfo,
  pollForToken,
  qwenUserAgent,
  refreshAccessToken,
  requestDeviceAuthorization,
} from "../src/oauth.js"

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function recordingFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; params: URLSearchParams; method: string; headers: Headers }> = []
  let index = 0
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({
      url: String(url),
      params: new URLSearchParams(String(init?.body ?? "")),
      method: String(init?.method ?? "GET"),
      headers: new Headers(init?.headers),
    })
    const response = responses[Math.min(index, responses.length - 1)]
    index += 1
    assert.ok(response, "fake fetch ran out of responses")
    return jsonResponse(response.status, response.body)
  }
  return { fetchImpl, calls }
}

const device = {
  device_code: "device-123",
  user_code: "ABCD-1234",
  verification_uri: "https://chat.qwen.ai/device",
  verification_uri_complete: "https://chat.qwen.ai/device?user_code=ABCD-1234",
  expires_in: 600,
  interval: 5,
}

test("formEncode escapes keys and values", () => {
  assert.equal(formEncode({ a: "1", b: "x y&z" }), "a=1&b=x%20y%26z")
  assert.equal(formEncode({ scope: QWEN_SCOPE }), `scope=${encodeURIComponent(QWEN_SCOPE)}`)
})

test("qwenUserAgent matches the qwen-code format", () => {
  assert.equal(qwenUserAgent("0.29.0"), `QwenCode/0.29.0 (${process.platform}; ${process.arch})`)
})

test("authorizationUrl builds the /authorize URL the qwen-code-cli flow opens", () => {
  const url = new URL(authorizationUrl("GQFB-HWSR"))
  assert.equal(url.origin, "https://chat.qwen.ai")
  assert.equal(url.pathname, "/authorize")
  assert.equal(url.searchParams.get("user_code"), "GQFB-HWSR")
  assert.equal(url.searchParams.get("client"), "cli")
  assert.equal(url.searchParams.get("entry"), "qwen_code")
  assert.equal(url.searchParams.get("paywallScene"), "cli")
})

test("requestDeviceAuthorization sends the current grant and maps the response", async () => {
  const { fetchImpl, calls } = recordingFetch([{ status: 200, body: device }])
  const result = await requestDeviceAuthorization(fetchImpl)
  assert.equal(calls[0]?.url, QWEN_DEVICE_CODE_ENDPOINT)
  const params = calls[0]?.params
  assert.equal(params?.get("client_id"), QWEN_CLIENT_ID)
  assert.equal(params?.get("scope"), QWEN_SCOPE)
  assert.equal(params?.get("code_challenge"), null)
  assert.deepEqual(result, device)
})

test("requestDeviceAuthorization defaults expiry and rejects errors", async () => {
  const { fetchImpl } = recordingFetch([
    { status: 200, body: { ...device, expires_in: undefined, interval: undefined } },
  ])
  const result = await requestDeviceAuthorization(fetchImpl)
  assert.equal(result.expires_in, 600)
  assert.equal(result.interval, undefined)

  const failed = recordingFetch([{ status: 400, body: { error: "invalid_client" } }])
  await assert.rejects(
    () => requestDeviceAuthorization(failed.fetchImpl),
    (error: unknown) => error instanceof QwenOAuthError && error.error === "invalid_client",
  )
})

test("classifyTokenResponse covers success, pending, slow_down and errors", () => {
  const success = classifyTokenResponse(200, { access_token: "a", refresh_token: "r", expires_in: 3600 })
  assert.equal(success.kind, "success")
  assert.equal(success.kind === "success" && success.token.access_token, "a")

  assert.deepEqual(classifyTokenResponse(400, { error: "authorization_pending" }), { kind: "pending" })

  const slow = classifyTokenResponse(429, { error: "slow_down", interval: 10 })
  assert.equal(slow.kind, "slow_down")
  assert.equal(slow.kind === "slow_down" && slow.interval, 10)

  const denied = classifyTokenResponse(400, { error: "access_denied", error_description: "user denied" })
  assert.equal(denied.kind, "error")
  assert.equal(denied.kind === "error" && denied.error, "access_denied")

  assert.equal(classifyTokenResponse(200, {}).kind, "error")
  assert.equal(classifyTokenResponse(500, null).kind, "error")
})

test("pollForToken waits through pending and returns the token", async () => {
  const { fetchImpl, calls } = recordingFetch([
    { status: 400, body: { error: "authorization_pending" } },
    { status: 400, body: { error: "authorization_pending" } },
    { status: 200, body: { access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 } },
  ])
  const sleeps: number[] = []
  let clock = 0
  const token = await pollForToken({
    device,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    now: () => clock,
  })
  assert.equal(token.access_token, "access-1")
  assert.deepEqual(sleeps, [5000, 5000, 5000])
  assert.equal(calls.length, 3)
  const params = calls[0]?.params
  assert.equal(calls[0]?.url, QWEN_TOKEN_ENDPOINT)
  assert.equal(params?.get("client_id"), QWEN_CLIENT_ID)
  assert.equal(params?.get("device_code"), "device-123")
  assert.equal(params?.get("grant_type"), QWEN_DEVICE_GRANT_TYPE)
  assert.equal(params?.get("code_verifier"), null)
})

test("pollForToken honors slow_down intervals", async () => {
  const { fetchImpl } = recordingFetch([
    { status: 429, body: { error: "slow_down", interval: 10 } },
    { status: 429, body: { error: "slow_down" } },
    { status: 200, body: { access_token: "a" } },
  ])
  const sleeps: number[] = []
  let clock = 0
  await pollForToken({
    device,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    now: () => clock,
  })
  assert.deepEqual(sleeps, [5000, 10000, 15000])
})

test("pollForToken fails when the device code expires", async () => {
  const { fetchImpl } = recordingFetch([{ status: 400, body: { error: "authorization_pending" } }])
  let clock = 0
  await assert.rejects(
    () =>
      pollForToken({
        device: { ...device, expires_in: 10 },
        fetchImpl,
        sleep: async (ms) => {
          clock += ms
        },
        now: () => clock,
      }),
    (error: unknown) => error instanceof QwenOAuthError && error.error === "expired_token",
  )
})

test("pollForToken surfaces authorization errors", async () => {
  const { fetchImpl } = recordingFetch([
    { status: 400, body: { error: "access_denied", error_description: "denied by user" } },
  ])
  await assert.rejects(
    () => pollForToken({ device, fetchImpl, sleep: async () => {} }),
    (error: unknown) =>
      error instanceof QwenOAuthError && error.error === "access_denied" && error.message.includes("denied by user"),
  )
})

test("refreshAccessToken sends the refresh grant and returns the token", async () => {
  const { fetchImpl, calls } = recordingFetch([
    { status: 200, body: { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 } },
  ])
  const token = await refreshAccessToken("refresh-1", fetchImpl)
  assert.equal(token.access_token, "new-access")
  const params = calls[0]?.params
  assert.equal(calls[0]?.url, QWEN_TOKEN_ENDPOINT)
  assert.equal(params?.get("grant_type"), "refresh_token")
  assert.equal(params?.get("refresh_token"), "refresh-1")
  assert.equal(params?.get("client_id"), QWEN_CLIENT_ID)
})

test("refreshAccessToken rejects missing tokens and OAuth errors", async () => {
  await assert.rejects(
    () => refreshAccessToken(""),
    (error: unknown) => error instanceof QwenOAuthError && error.error === "invalid_grant",
  )
  const { fetchImpl } = recordingFetch([{ status: 400, body: { error: "invalid_grant" } }])
  await assert.rejects(
    () => refreshAccessToken("expired", fetchImpl),
    (error: unknown) => error instanceof QwenOAuthError && error.error === "invalid_grant",
  )
})

test("getUserInfo sends a bearer GET and maps the profile", async () => {
  const { fetchImpl, calls } = recordingFetch([
    { status: 200, body: { sub: "123", name: "Ada", email: "ada@example.com", member_type: "plus" } },
  ])
  const user = await getUserInfo("access-1", fetchImpl)
  assert.equal(user.email, "ada@example.com")
  assert.equal(user.member_type, "plus")
  assert.equal(calls[0]?.url, QWEN_USERINFO_ENDPOINT)
  assert.equal(calls[0]?.method, "GET")
  assert.equal(calls[0]?.headers.get("authorization"), "Bearer access-1")
})

test("fetchModels discovers the account catalog", async () => {
  const { fetchImpl, calls } = recordingFetch([
    {
      status: 200,
      body: {
        data: [
          { id: "qwen3.8-max", input_modalities: ["text", "image"], context_window_tokens: 1000000 },
          { id: "qwen3.8-flash" },
        ],
      },
    },
  ])
  const models = await fetchModels("access-1", DEFAULT_QWEN_BASE_URL, fetchImpl)
  assert.equal(models.length, 2)
  assert.equal(models[0]?.id, "qwen3.8-max")
  assert.deepEqual(models[0]?.input_modalities, ["text", "image"])
  assert.equal(models[1]?.context_window_tokens, undefined)
  assert.equal(calls[0]?.url, `${DEFAULT_QWEN_BASE_URL}/models`)
  assert.equal(calls[0]?.headers.get("authorization"), "Bearer access-1")
})

test("fetchModels rejects non-catalog responses", async () => {
  const { fetchImpl } = recordingFetch([{ status: 401, body: { error: "unauthorized" } }])
  await assert.rejects(
    () => fetchModels("bad", DEFAULT_QWEN_BASE_URL, fetchImpl),
    (error: unknown) => error instanceof QwenOAuthError,
  )
})
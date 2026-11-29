import { createHash, randomBytes } from "node:crypto"

export const QWEN_OAUTH_BASE_URL = "https://chat.qwen.ai"
export const QWEN_DEVICE_CODE_ENDPOINT = `${QWEN_OAUTH_BASE_URL}/api/v1/oauth2/device/code`
export const QWEN_TOKEN_ENDPOINT = `${QWEN_OAUTH_BASE_URL}/api/v1/oauth2/token`
export const QWEN_CLIENT_ID = "f0304373b74a44d2b584a3fb70ca9e56"
export const QWEN_SCOPE = "openid profile email model.completion"
export const QWEN_DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"
export const DEFAULT_QWEN_BASE_URL = "https://portal.qwen.ai/v1"
export const QWEN_CODE_VERSION = "0.29.0"

const REQUEST_TIMEOUT_MS = 25_000
const DEFAULT_POLL_INTERVAL_S = 5
const SLOW_DOWN_INCREMENT_MS = 5_000

export type Fetch = typeof fetch

export interface PKCEPair {
  code_verifier: string
  code_challenge: string
}

export function generatePKCEPair(): PKCEPair {
  const code_verifier = randomBytes(32).toString("base64url")
  const code_challenge = createHash("sha256").update(code_verifier).digest("base64url")
  return { code_verifier, code_challenge }
}

export function formEncode(data: Record<string, string>): string {
  return Object.entries(data)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&")
}

export function qwenUserAgent(version: string = QWEN_CODE_VERSION): string {
  return `QwenCode/${version} (${process.platform}; ${process.arch})`
}

/** Mirrors qwen-code's endpoint resolution: the token's resource_url becomes https://<host>/v1. */
export function normalizeBaseURL(resourceUrl: unknown): string {
  if (typeof resourceUrl !== "string" || resourceUrl.trim() === "") return DEFAULT_QWEN_BASE_URL
  let url = resourceUrl.trim()
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  url = url.replace(/\/+$/, "")
  return url.endsWith("/v1") ? url : `${url}/v1`
}

export interface DeviceAuthorization {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete?: string
  expires_in: number
  interval?: number
}

export interface TokenResponse {
  access_token: string
  refresh_token?: string
  token_type?: string
  expires_in?: number
  resource_url?: string
}

export class QwenOAuthError extends Error {
  readonly error: string
  readonly status: number | undefined

  constructor(error: string, message: string, status?: number) {
    super(message)
    this.name = "QwenOAuthError"
    this.error = error
    this.status = status
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function postForm(
  url: string,
  data: Record<string, string>,
  fetchImpl: Fetch,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: formEncode(data),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const text = await response.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new QwenOAuthError(
      "invalid_response",
      `Qwen OAuth endpoint returned a non-JSON response (HTTP ${response.status})`,
      response.status,
    )
  }
  return { status: response.status, body }
}

function errorFrom(status: number, body: unknown, fallback: string): QwenOAuthError {
  const error = isRecord(body) && typeof body.error === "string" ? body.error : fallback
  const description =
    isRecord(body) && typeof body.error_description === "string" ? body.error_description : undefined
  return new QwenOAuthError(
    error,
    `Qwen OAuth request failed: ${error}${description ? ` — ${description}` : ""}`,
    status,
  )
}

export async function requestDeviceAuthorization(
  codeChallenge: string,
  fetchImpl: Fetch = fetch,
  signal?: AbortSignal,
): Promise<DeviceAuthorization> {
  const { status, body } = await postForm(
    QWEN_DEVICE_CODE_ENDPOINT,
    {
      client_id: QWEN_CLIENT_ID,
      scope: QWEN_SCOPE,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    },
    fetchImpl,
    signal,
  )
  if (
    status !== 200 ||
    !isRecord(body) ||
    typeof body.device_code !== "string" ||
    typeof body.user_code !== "string" ||
    typeof body.verification_uri !== "string"
  ) {
    throw errorFrom(status, body, "device_authorization_failed")
  }
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 600
  return {
    device_code: body.device_code,
    user_code: body.user_code,
    verification_uri: body.verification_uri,
    verification_uri_complete:
      typeof body.verification_uri_complete === "string" ? body.verification_uri_complete : undefined,
    expires_in: expiresIn,
    interval: typeof body.interval === "number" && body.interval > 0 ? body.interval : undefined,
  }
}

function tokenResponseFrom(body: Record<string, unknown>): TokenResponse {
  return {
    access_token: body.access_token as string,
    refresh_token: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
    token_type: typeof body.token_type === "string" ? body.token_type : undefined,
    expires_in: typeof body.expires_in === "number" ? body.expires_in : undefined,
    resource_url: typeof body.resource_url === "string" ? body.resource_url : undefined,
  }
}

export type TokenPollResult =
  | { kind: "success"; token: TokenResponse }
  | { kind: "pending" }
  | { kind: "slow_down"; interval?: number }
  | { kind: "error"; error: string; description?: string; status: number }

export function classifyTokenResponse(status: number, body: unknown): TokenPollResult {
  if (status === 200 && isRecord(body) && typeof body.access_token === "string" && body.access_token !== "") {
    return { kind: "success", token: tokenResponseFrom(body) }
  }
  const error = isRecord(body) && typeof body.error === "string" ? body.error : undefined
  if (error === "authorization_pending") return { kind: "pending" }
  if (error === "slow_down") {
    const interval =
      isRecord(body) && typeof body.interval === "number" && body.interval > 0 ? body.interval : undefined
    return { kind: "slow_down", interval }
  }
  const description =
    isRecord(body) && typeof body.error_description === "string" ? body.error_description : undefined
  return { kind: "error", error: error ?? `http_${status}`, description, status }
}

export interface PollOptions {
  device: DeviceAuthorization
  codeVerifier: string
  fetchImpl?: Fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  signal?: AbortSignal
}

export async function pollForToken(options: PollOptions): Promise<TokenResponse> {
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const deadline = now() + options.device.expires_in * 1000
  let wait = Math.max(options.device.interval ?? DEFAULT_POLL_INTERVAL_S, 1) * 1000

  for (;;) {
    options.signal?.throwIfAborted()
    const remaining = deadline - now()
    if (remaining <= 0) {
      throw new QwenOAuthError("expired_token", "Qwen device code expired — start the login again")
    }
    await sleep(Math.min(wait, remaining))
    options.signal?.throwIfAborted()

    const { status, body } = await postForm(
      QWEN_TOKEN_ENDPOINT,
      {
        client_id: QWEN_CLIENT_ID,
        device_code: options.device.device_code,
        grant_type: QWEN_DEVICE_GRANT_TYPE,
        code_verifier: options.codeVerifier,
      },
      fetchImpl,
      options.signal,
    )
    const result = classifyTokenResponse(status, body)
    if (result.kind === "success") return result.token
    if (result.kind === "pending") continue
    if (result.kind === "slow_down") {
      wait = result.interval !== undefined ? result.interval * 1000 : wait + SLOW_DOWN_INCREMENT_MS
      continue
    }
    throw new QwenOAuthError(
      result.error,
      `Qwen device authorization failed: ${result.error}${result.description ? ` — ${result.description}` : ""}`,
      result.status,
    )
  }
}

export async function refreshAccessToken(
  refreshToken: string,
  fetchImpl: Fetch = fetch,
  signal?: AbortSignal,
): Promise<TokenResponse> {
  if (!refreshToken) {
    throw new QwenOAuthError("invalid_grant", "No Qwen refresh token available — sign in again")
  }
  const { status, body } = await postForm(
    QWEN_TOKEN_ENDPOINT,
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: QWEN_CLIENT_ID,
    },
    fetchImpl,
    signal,
  )
  if (status !== 200 || !isRecord(body) || typeof body.access_token !== "string" || body.access_token === "") {
    throw errorFrom(status, body, "refresh_failed")
  }
  return tokenResponseFrom(body)
}
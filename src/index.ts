import { Credential, Integration, Model, Plugin, Provider } from "@opencode/plugin"
import {
  DEFAULT_QWEN_BASE_URL,
  type Fetch,
  type TokenResponse,
  generatePKCEPair,
  normalizeBaseURL,
  pollForToken,
  qwenUserAgent,
  refreshAccessToken,
  requestDeviceAuthorization,
} from "./oauth.js"

const INTEGRATION_ID = Integration.ID.make("qwen")
const METHOD_ID = Integration.MethodID.make("device")
const PROVIDER_ID = Provider.ID.make("qwen")

function toCredential(token: TokenResponse, previous?: Credential.OAuth): Credential.OAuth {
  const resourceUrl =
    token.resource_url ??
    (typeof previous?.metadata?.resource_url === "string" ? previous.metadata.resource_url : undefined)
  return Credential.OAuth.make({
    type: "oauth",
    methodID: METHOD_ID,
    access: token.access_token,
    refresh: token.refresh_token || previous?.refresh || "",
    expires:
      typeof token.expires_in === "number" && token.expires_in > 0 ? Date.now() + token.expires_in * 1000 : 0,
    ...(resourceUrl ? { metadata: { resource_url: resourceUrl } } : {}),
  })
}

export function createQwenPlugin(fetchImpl: Fetch = fetch): Plugin.Plugin {
  return Plugin.define({
    id: "qwen.oauth",
    async setup(ctx) {
      const options = ctx.options ?? {}
      const baseURL =
        typeof options.baseURL === "string" && options.baseURL !== "" ? options.baseURL : DEFAULT_QWEN_BASE_URL
      const userAgent = qwenUserAgent(
        typeof options.userAgentVersion === "string" && options.userAgentVersion !== ""
          ? options.userAgentVersion
          : undefined,
      )

      await ctx.integration.transform((editor) => {
        editor.update(INTEGRATION_ID, (integration) => {
          integration.name = "Qwen"
        })
        editor.method.update({
          integrationID: INTEGRATION_ID,
          method: {
            id: METHOD_ID,
            type: "oauth",
            label: "Login with Qwen (browser)",
          },
          authorize: async () => {
            const pkce = generatePKCEPair()
            const device = await requestDeviceAuthorization(pkce.code_challenge, fetchImpl)
            return {
              mode: "auto" as const,
              url: device.verification_uri_complete || device.verification_uri,
              instructions: `Enter code ${device.user_code} at ${device.verification_uri} and approve access for OpenCode.`,
              expiresAt: Date.now() + device.expires_in * 1000,
              callback: pollForToken({
                device,
                codeVerifier: pkce.code_verifier,
                fetchImpl,
              }).then((token) => toCredential(token)),
            }
          },
          refresh: async (credential) => {
            const token = await refreshAccessToken(credential.refresh, fetchImpl)
            return toCredential(token, credential)
          },
        })
      })

      const state = { baseURL }
      const loadBaseURL = async (): Promise<string> => {
        const connection = await ctx.integration.connection.active(INTEGRATION_ID)
        if (!connection) return baseURL
        const credential = await ctx.integration.connection.resolve(connection).catch(() => undefined)
        return credential?.type === "oauth" ? normalizeBaseURL(credential.metadata?.resource_url) : baseURL
      }
      state.baseURL = await loadBaseURL()

      const models: Model.Info[] = [
        {
          ...Model.Info.default(PROVIDER_ID, Model.ID.make("coder-model")),
          name: "Qwen Coder",
          limit: { context: 1_048_576, output: 65_536 },
          capabilities: { tools: true, input: ["text", "image"], output: ["text"], temperature: true },
        },
      ]

      await ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(PROVIDER_ID),
            name: "Qwen",
            activation: "auto",
            package: "@opencode/ai/providers/openai-compatible",
            integrationID: INTEGRATION_ID,
            settings: { baseURL: state.baseURL },
            headers: { "User-Agent": userAgent },
          },
          models,
        })
      })

      const controller = new AbortController()
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["credential.updated", "credential.switched"],
            signal: controller.signal,
          })) {
            if (event.data.integrationID !== INTEGRATION_ID) continue
            const next = await loadBaseURL()
            if (next === state.baseURL) continue
            state.baseURL = next
            await ctx.provider.reload()
          }
        } catch {
          // The subscription ends when the plugin unloads or the event stream closes.
        }
      })()

      return () => controller.abort()
    },
  })
}

export default createQwenPlugin()
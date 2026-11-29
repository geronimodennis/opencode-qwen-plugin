import { Credential, Integration, Model, Plugin, Provider } from "@opencode/plugin"
import {
  DEFAULT_QWEN_BASE_URL,
  QWEN_WEB_ORIGIN,
  type DiscoveredModel,
  type Fetch,
  type TokenResponse,
  type UserInfo,
  authorizationUrl,
  fetchModels,
  getUserInfo,
  pollForToken,
  qwenUserAgent,
  refreshAccessToken,
  requestDeviceAuthorization,
  revokeToken,
} from "./oauth.js"

const INTEGRATION_ID = Integration.ID.make("qwen")
const METHOD_ID = Integration.MethodID.make("device")
const PROVIDER_ID = Provider.ID.make("qwen")
const DEFAULT_MODEL_ID = "qwen3.8-max"
const DEFAULT_CONTEXT = 1_048_576
const DEFAULT_OUTPUT = 65_536

function toCredential(token: TokenResponse, previous?: Credential.OAuth, user?: UserInfo): Credential.OAuth {
  const metadata: Record<string, unknown> = { ...previous?.metadata }
  if (token.scope) metadata.scope = token.scope
  if (user?.email) metadata.email = user.email
  if (user?.name) metadata.name = user.name
  if (user?.member_type) metadata.member_type = user.member_type
  return Credential.OAuth.make({
    type: "oauth",
    methodID: METHOD_ID,
    access: token.access_token,
    refresh: token.refresh_token || previous?.refresh || "",
    expires:
      typeof token.expires_in === "number" && token.expires_in > 0 ? Date.now() + token.expires_in * 1000 : 0,
    metadata,
  })
}

function modelInfo(id: string, discovered?: DiscoveredModel): Model.Info {
  const input = discovered?.input_modalities?.length ? discovered.input_modalities : ["text", "image"]
  return {
    ...Model.Info.default(PROVIDER_ID, Model.ID.make(id)),
    name: id,
    limit: { context: discovered?.context_window_tokens ?? DEFAULT_CONTEXT, output: DEFAULT_OUTPUT },
    capabilities: { tools: true, input: input.includes("text") ? input : ["text", ...input], output: ["text"], temperature: true },
  }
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
          method: { id: METHOD_ID, type: "oauth", label: "Login with Qwen (browser)" },
          authorize: async () => {
            const device = await requestDeviceAuthorization(fetchImpl)
            return {
              mode: "auto" as const,
              url: authorizationUrl(device.user_code),
              instructions: `Enter code ${device.user_code} at ${QWEN_WEB_ORIGIN}/authorize and approve access for OpenCode.`,
              expiresAt: Date.now() + device.expires_in * 1000,
              callback: pollForToken({ device, fetchImpl }).then(async (token) => {
                const user = await getUserInfo(token.access_token, fetchImpl).catch(() => undefined)
                return toCredential(token, undefined, user)
              }),
            }
          },
          refresh: async (credential) => {
            const token = await refreshAccessToken(credential.refresh, fetchImpl)
            return toCredential(token, credential)
          },
          revoke: async (credential) => {
            await revokeToken(credential.refresh, fetchImpl).catch(() => undefined)
          },
          label: (credential) =>
            typeof credential.metadata?.email === "string" ? credential.metadata.email : undefined,
        })
      })

      const state = { models: [modelInfo(DEFAULT_MODEL_ID)] as Model.Info[] }
      const loadModels = async (): Promise<Model.Info[]> => {
        const connection = await ctx.integration.connection.active(INTEGRATION_ID)
        if (!connection) return [modelInfo(DEFAULT_MODEL_ID)]
        const credential = await ctx.integration.connection.resolve(connection).catch(() => undefined)
        if (credential?.type !== "oauth") return [modelInfo(DEFAULT_MODEL_ID)]
        const discovered = await fetchModels(credential.access, baseURL, fetchImpl).catch(() => [])
        if (!discovered.length) return [modelInfo(DEFAULT_MODEL_ID)]
        return discovered.map((model) => modelInfo(model.id, model))
      }
      state.models = await loadModels()

      await ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(PROVIDER_ID),
            name: "Qwen",
            activation: "auto",
            package: "@opencode/ai/providers/openai-compatible",
            integrationID: INTEGRATION_ID,
            settings: { baseURL },
            headers: { "User-Agent": userAgent },
          },
          models: state.models,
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
            const next = await loadModels()
            if (JSON.stringify(next) === JSON.stringify(state.models)) continue
            state.models = next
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
type CatalogModel = {
  providerID: string
  id: string
  name: string
  enabled?: boolean
  capabilities?: { tools: boolean }
  variants?: readonly { id: string }[]
  cost?: readonly { input: number; output: number; cache?: { read: number; write: number } }[]
}

export const workers = [
  { agent: "hi-go", providerID: "opencode-go", id: "deepseek-v4.1-flash" },
  { agent: "hi-free", providerID: "opencode", id: "deepseek-v4.1-flash-free" },
  { agent: "hi-vdeep", providerID: "vercel", id: "deepseek/deepseek-v4.1-flash-1214" },
  { agent: "hi-vglm", providerID: "vercel", id: "zai/glm-5.3" },
  { agent: "hi-glm", providerID: "openrouter", id: "z-ai/glm-5.3:free" },
  { agent: "hi-intellect", providerID: "openrouter", id: "prime-intellect/intellect-4:free" },
  { agent: "hi-terra", providerID: "openai", id: "gpt-6.1-terra" },
] as const

export function workerRoutes(models: readonly CatalogModel[], vercel?: unknown) {
  return workers.filter(({ providerID, id, agent }) => {
    const model = models.find((m) => m.providerID === providerID && m.id === id)
    if (!model?.enabled || !model.capabilities?.tools || !model.variants?.some((v) => v.id === "high")) return false
    if ((agent === "hi-go" || agent === "hi-free") && !/\bFlash 1214\b/i.test(model.name)) return false
    if (providerID === "vercel") return vercel === "token-pass"
    if (providerID === "opencode" || providerID === "openrouter") {
      return !!model.cost?.length && model.cost.every(
        (tier) => tier.input === 0 && tier.output === 0 && tier.cache?.read === 0 && tier.cache.write === 0,
      )
    }
    return true
  })
}

export function routingInstructions(routes: ReturnType<typeof workerRoutes>) {
  const order = routes.map((route) => route.agent).join(" → ")
  return `Hierarchical Implementation (OpenCode native routing):
Unless the user pins a model, use only these native subagent IDs for each editing unit, in order, without a model override: ${order || "none; stop and report no eligible workers"}.
This replaces general, Sonnet and HI_FREE_WORKERS defaults. Keep the skill's gate, isolation and review rules.
Respect repository data restrictions. Skip unverified routes. Go requires remaining allowance and Use balance off; Vercel requires a Token Pass-scoped key; Terra requires OpenAI subscription OAuth. Never use paid overage.
Wait for the final child result. On unavailable model, exhausted quota, persistent rate limit, outage or confirmed timeout, confirm the previous writer stopped and inspect partial edits before retrying the same unit. Skip a provider on shared quota exhaustion. Report each switch. Stop on success, uncertainty, cancellation, permission denial or exhaustion.
For code or test failures, send corrections to the same sessionID for up to three rounds. Never rotate for a correction.`
}

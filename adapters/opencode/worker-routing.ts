import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type CatalogModel = {
  providerID: string
  id: string
  name: string
  enabled?: boolean
  capabilities?: { tools: boolean }
  variants?: readonly { id: string }[]
  cost?: readonly { input: number; output: number; cache?: { read: number; write: number } }[]
}

type Worker = {
  agent: string
  model: string
  billing: "free" | "subscription" | "metered"
  nameIncludes?: string
  quotaGroup?: string
}
export type RoutingConfig = { main?: string; workers: Worker[] }
export type ModelRef = { providerID: string; id: string; variant?: string }
type Route = Worker & { ref: ModelRef; quotaGroup: string }

export function routingPath() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "hierarchical-implementation", "opencode.json")
}

function object(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k))
}

function reference(value: unknown): value is string {
  return typeof value === "string" && /^[^/#\s]+\/[^#\s]+(?:#[^/#\s]+)?$/.test(value)
}

export function parseRouting(value: unknown): RoutingConfig {
  if (!object(value, ["main", "workers"]) || !Array.isArray(value.workers) || !value.workers.length)
    throw new Error("Expected optional main and a non-empty workers array")
  if (value.main !== undefined && !reference(value.main)) throw new Error("Invalid main model; use provider/model#variant")
  const agents = new Set<string>()
  const models = new Set<string>()
  const workers = value.workers.map((item: unknown, i): Worker => {
    if (!object(item, ["agent", "model", "billing", "nameIncludes", "quotaGroup"]) ||
      typeof item.agent !== "string" || !/^hi-[a-z0-9][a-z0-9-]*$/.test(item.agent) || !reference(item.model) ||
      (item.billing !== "free" && item.billing !== "subscription" && item.billing !== "metered") ||
      (item.nameIncludes !== undefined && (typeof item.nameIncludes !== "string" || !item.nameIncludes.trim())) ||
      (item.quotaGroup !== undefined && (typeof item.quotaGroup !== "string" || !/^[\w.-]+$/.test(item.quotaGroup))))
      throw new Error(`Invalid workers[${i}]: check agent, model, billing and optional fields`)
    if (agents.has(item.agent) || models.has(item.model)) throw new Error(`Duplicate agent or model at workers[${i}]`)
    agents.add(item.agent)
    models.add(item.model)
    return { agent: item.agent, model: item.model, billing: item.billing, nameIncludes: item.nameIncludes, quotaGroup: item.quotaGroup }
  })
  return { main: value.main, workers }
}

export function loadRouting(file = routingPath()) {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new Error(`Cannot read routing JSON at ${file}. Run scripts/opencode-routing.ts init or fix the file.`)
  }
  return parseRouting(value)
}

export function isFree(model: CatalogModel) {
  return !!model.cost?.length && model.cost.every(
    tier => tier.input === 0 && tier.output === 0 && tier.cache?.read === 0 && tier.cache.write === 0,
  )
}

export function resolveRouting(config: RoutingConfig, catalog: readonly CatalogModel[]) {
  function resolve(model: string, worker?: Worker): ModelRef | undefined {
    const [key, variant] = model.split("#")
    const entry = catalog.find(m => `${m.providerID}/${m.id}` === key)
    if (!entry?.enabled || !entry.capabilities?.tools) return
    if (variant && !entry.variants?.some(v => v.id === variant)) return
    if (worker?.nameIncludes && !entry.name.includes(worker.nameIncludes)) return
    if (worker?.billing === "free" && !isFree(entry)) return
    return { providerID: entry.providerID, id: entry.id, variant }
  }
  const main = config.main ? resolve(config.main) : undefined
  if (config.main && !main) throw new Error("Configured main model or variant unavailable for tool use")
  const routes: Route[] = []
  for (const worker of config.workers) {
    const ref = resolve(worker.model, worker)
    if (ref) routes.push({ ...worker, ref, quotaGroup: worker.quotaGroup ?? ref.providerID })
  }
  return { main, routes }
}

export async function checkWorker(
  input: unknown,
  available: Route[],
  lookup: (agent: string) => Promise<ModelRef | undefined>,
) {
  if (!input || typeof input !== "object" || !("agent" in input)) return
  if ("sessionID" in input && typeof input.sessionID === "string" && input.sessionID) return
  if (typeof input.agent !== "string" || !input.agent.startsWith("hi-")) return
  const route = available.find(r => r.agent === input.agent)
  if (!route) throw new Error("HI worker unavailable or cooling down. Use the next eligible route or stop.")
  const model = await lookup(input.agent)
  if (model?.id !== route.ref.id || model.providerID !== route.ref.providerID || model.variant !== route.ref.variant ||
    ("model" in input && input.model !== undefined && input.model !== route.model))
    throw new Error("Conflicting HI worker model override. Remove the pin or choose a separate agent.")
}

type Failure = { type: string; status?: number; message?: string; retryAfterMs?: number }

export function cooldowns(routes: Route[]) {
  const until = new Map<string, number>()
  function record(agent: string, error: Failure, now = Date.now()) {
    const failed = routes.find(r => r.agent === agent)
    if (!failed || !error.type.startsWith("provider.")) return false
    const detail = `${error.type} ${error.message ?? ""}`
    const quota = error.status === 429 || /quota|rate.limit|insufficient (balance|credits)|usage limit/i.test(detail)
    const outage = (error.status ?? 0) >= 500 || /no-route|model[- ](unavailable|not[- ]found)|timed?[- ]?out|overloaded/i.test(detail)
    if (!quota && !outage) return false
    const expires = now + (error.retryAfterMs || 60_000)
    for (const route of routes) {
      if (route === failed || (quota && route.quotaGroup === failed.quotaGroup))
        until.set(route.agent, Math.max(expires, until.get(route.agent) ?? 0))
    }
    return true
  }
  return { record, available: (now = Date.now()) => routes.filter(r => (until.get(r.agent) ?? 0) <= now) }
}

export function routingInstructions(routes: Route[]) {
  const order = routes.map(route => route.agent).join(" → ")
  const groups = new Map<string, string[]>()
  for (const route of routes) {
    const members = groups.get(route.quotaGroup) ?? []
    members.push(route.agent)
    groups.set(route.quotaGroup, members)
  }
  const shared = [...groups.values()].filter(group => group.length > 1).map(group => group.join(", ")).join("; ")
  return `Hierarchical Implementation (OpenCode native routing):
Unless the user pins a model, use only these native subagent IDs for each editing unit, in order, without a model override: ${order || "none; stop and report no eligible workers"}.
This replaces default workers and HI_FREE_WORKERS. Keep the skill's gate, isolation and review rules.
Respect data restrictions and verified billing limits. Check remaining allowance when available. Skip exhausted or unverified routes. Never enable overage.
Shared quota groups: ${shared || "none"}. Skip the entire group on quota exhaustion or 429. For a model outage skip only that model. Never retry an attempted route for the same unit.
Wait for the final child result. On unavailable model, exhausted quota, rate limit, outage or confirmed timeout, confirm the previous writer stopped and inspect partial edits before retrying the same unit. Report each switch. Stop on success, uncertainty, cancellation, permission denial or exhaustion.
For code or test failures, send corrections to the same sessionID for up to three rounds. Never rotate for a correction.`
}

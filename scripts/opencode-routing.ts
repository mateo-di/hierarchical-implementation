import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { createInterface } from "node:readline/promises"
import { parseArgs } from "node:util"

import { isFree, parseRouting, routingPath, type CatalogModel, type RoutingConfig } from "../adapters/opencode/worker-routing.ts"

const USAGE = "Usage: node scripts/opencode-routing.ts [list|init] [--all] [--provider ID] [--force]"
type Billing = RoutingConfig["workers"][number]["billing"]
type Window = { percent?: unknown; limited?: unknown }

class Cancelled extends Error {}

function ref(model: CatalogModel) { return `${model.providerID}/${model.id}` }

function label(model: CatalogModel) { return `${ref(model)} ${model.name}` }

function deprecated(model: CatalogModel) {
  const extra = model as CatalogModel & { deprecated?: unknown; status?: unknown }
  return extra.deprecated === true || extra.status === "deprecated"
}

function bounds(model: CatalogModel) {
  if (!model.cost?.length) return
  const ins = model.cost.map(tier => tier.input)
  const outs = model.cost.map(tier => tier.output)
  if (![...ins, ...outs].every(Number.isFinite)) return
  return [Math.min(...ins), Math.max(...ins), Math.min(...outs), Math.max(...outs)] as const
}

function usd(value: number) { return `$${Number(value.toFixed(6))}` }

function range(low: number, high: number) { return low === high ? usd(low) : `${usd(low)}–${usd(high)}` }

function price(model: CatalogModel) {
  if (isFree(model)) return "free"
  const b = bounds(model)
  return b ? `${range(b[0], b[1])}/${range(b[2], b[3])} per M tokens` : "unknown"
}

function rank(model: CatalogModel): readonly [number, number, number] {
  if (isFree(model)) return [0, 0, 0]
  const b = bounds(model)
  return b ? [1, b[1], b[3]] : [2, 0, 0]
}

function compareCost(a: CatalogModel, b: CatalogModel) {
  const x = rank(a)
  const y = rank(b)
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.providerID.localeCompare(b.providerID) || a.id.localeCompare(b.id)
}

function byCost(models: CatalogModel[]) { return [...models].sort(compareCost) }

function preferredOrder(models: CatalogModel[]) {
  return [...models].sort((a, b) => Number(deprecated(a)) - Number(deprecated(b)) || compareCost(a, b))
}

function cheapest(models: CatalogModel[], match: (model: CatalogModel) => boolean) {
  const matching = models.filter(match)
  const preferred = matching.filter(model => !deprecated(model))
  return byCost(preferred.length > 0 ? preferred : matching)[0]
}

function shortlist(models: CatalogModel[]) {
  const groups = new Map<string, CatalogModel[]>()
  for (const model of models) groups.set(model.providerID, [...(groups.get(model.providerID) ?? []), model])
  const chosen: CatalogModel[] = []
  for (const all of groups.values()) {
    const picks: CatalogModel[] = []
    const add = (model?: CatalogModel) => {
      if (model && !picks.includes(model) && picks.length < 5) picks.push(model)
    }
    add(cheapest(all, isFree))
    const deepseek = cheapest(all, model => /deepseek.*(flash|fast)/i.test(label(model)))
      ?? cheapest(all, model => /deepseek/i.test(label(model)))
    add(deepseek)
    const counterpart = deepseek && /deepseek.*fast/i.test(label(deepseek)) ? /deepseek.*flash/i : /deepseek.*fast/i
    add(cheapest(all, model => counterpart.test(label(model))))
    add(cheapest(all, model => /sonnet/i.test(label(model))))
    add(cheapest(all, model => /terra/i.test(label(model))))
    for (const model of preferredOrder(all)) {
      if (picks.length >= 5) break
      if (!picks.includes(model)) picks.push(model)
    }
    chosen.push(...picks)
  }
  return byCost(chosen)
}

function readApi<T>(path: string, optional = false): T | undefined {
  let raw: string
  try {
    raw = execFileSync("opencode", ["api", "get", path], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }) as string
  } catch {
    if (optional) return
    throw new Error("Could not read the OpenCode local API. Check that opencode is installed and configured.")
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    if (optional) return
    throw new Error("The OpenCode local API returned invalid JSON.")
  }
}

function catalog() {
  const response = readApi<{ data?: unknown }>("/api/model")
  if (!response || !Array.isArray(response.data)) throw new Error("OpenCode /api/model response is missing a data array.")
  return (response.data as CatalogModel[]).filter(m => m?.enabled === true && m?.capabilities?.tools === true)
}

function goAllowance() {
  const response = readApi<{ data?: { go?: Record<string, Window | undefined> } }>("/api/experimental/usage/limits", true)
  const go = response?.data?.go
  return (["rolling", "weekly", "monthly"] as const).map(window => {
    const entry = go?.[window]
    const percent = typeof entry?.percent === "number" && Number.isFinite(entry.percent) ? `${entry.percent}%` : "unknown"
    const limited = typeof entry?.limited === "boolean" ? String(entry.limited) : "unknown"
    return `${window} percent=${percent} limited=${limited}`
  }).join("; ")
}

function heading(providers: string[]) {
  console.log(`Detected providers: ${providers.join(", ") || "none"}`)
  if (providers.includes("opencode-go")) console.log(`Go allowance: ${goAllowance()}`)
}

function printModels(models: CatalogModel[], numbered = false) {
  models.forEach((model, index) => {
    const prefix = numbered ? `${index + 1}. ` : "  "
    const variants = model.variants?.map(variant => variant.id).join(", ") || "none"
    console.log(`${prefix}${ref(model)} — ${model.name} — ${price(model)} — variants: ${variants}`)
  })
}

function list(models: CatalogModel[], all: boolean, provider?: string) {
  const providers = [...new Set(models.map(model => model.providerID))].sort()
  if (provider !== undefined && !providers.includes(provider)) {
    throw new Error(`No enabled tool-capable models for provider "${provider}". Detected providers: ${providers.join(", ") || "none"}.`)
  }
  const filtered = models.filter(model => provider === undefined || model.providerID === provider)
  const shown = all ? byCost(filtered) : shortlist(filtered)
  heading(providers)
  console.log(`${all ? "All enabled tool-capable models" : "Suggested models (shortlist)"} — USD per million tokens:`)
  if (!shown.length) {
    console.log("No matching models; try --all or an exact ref.")
    return
  }
  printModels(shown)
  if (!all) console.log("Use --all for every enabled tool-capable model or --provider ID to filter.")
  console.log("Prices come from the OpenCode catalog; availability and billing were not checked.")
}

function writeConfig(file: string, config: RoutingConfig, force: boolean) {
  const dir = dirname(file)
  const temp = join(dir, `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fd = openSync(temp, "wx", 0o600)
  let complete = false
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(config, null, 2)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (force) renameSync(temp, file)
    else {
      linkSync(temp, file)
      unlinkSync(temp)
    }
    complete = true
  } finally {
    if (!complete && existsSync(temp)) unlinkSync(temp)
  }
}

async function init(models: CatalogModel[], force: boolean) {
  const file = routingPath()
  if (!force && existsSync(file)) {
    throw new Error(`Routing config already exists at ${file}. Rerun with --force to overwrite.`)
  }
  if (models.length === 0) {
    throw new Error("No enabled tool-capable models found in OpenCode's catalog.")
  }
  const providers = [...new Set(models.map(model => model.providerID))].sort()
  const suggested = shortlist(models)
  heading(providers)
  console.log("Suggested models (shortlist; USD per million tokens):")
  printModels(suggested, true)
  console.log('Pick a number or type any exact provider/id[#variant] (list --all shows every model).')

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const lines = rl[Symbol.asyncIterator]()
  const ask = async (prompt: string) => {
    process.stdout.write(prompt)
    const { value, done } = await lines.next()
    if (done) throw new Cancelled()
    if (!process.stdout.isTTY) process.stdout.write("\n")
    return value.trim()
  }

  try {
    const choose = async (answer: string): Promise<{ model: CatalogModel; ref: string } | string> => {
      let model: CatalogModel | undefined
      let variant: string | undefined
      let askVariant = false
      if (/^\d+$/.test(answer)) {
        model = suggested[Number(answer) - 1]
        if (!model) return `No model numbered ${answer}; pick 1-${suggested.length} or type provider/id[#variant].`
        askVariant = true
      } else {
        const parts = answer.split("#")
        const base = parts[0]
        const validRef = parts.length <= 2 && /^[^/#\s]+\/[^#\s]+$/.test(base) && (parts.length === 1 || /^[^/#\s]+$/.test(parts[1]))
        if (!validRef) return "Use the exact form provider/id[#variant]."
        model = models.find(item => ref(item) === base)
        if (!model) return `No enabled tool-capable model matches ${base}; try list --all.`
        variant = parts[1]
        if (variant && !model.variants?.some(item => item.id === variant)) {
          return `Unknown variant "${variant}" for ${base}.`
        }
      }
      const variants = model.variants?.map(item => item.id) ?? []
      if (askVariant && variants.length > 0) {
        while (true) {
          const value = await ask(`Variant for ${ref(model)} (optional: ${variants.join(", ")}; Enter none): `)
          if (!value) break
          if (variants.includes(value)) {
            variant = value
            break
          }
          console.log(`Unknown variant "${value}"; available: ${variants.join(", ")}.`)
        }
      }
      return { model, ref: variant ? `${ref(model)}#${variant}` : ref(model) }
    }

    const confirm = async (choice: { model: CatalogModel; ref: string }) => {
      console.log(`Selected ${choice.ref} — ${price(choice.model)}.`)
      if (isFree(choice.model)) return true
      const answer = await ask(`Add non-free or unknown-priced model ${choice.ref}? [y/N]: `)
      return /^(y|yes)$/i.test(answer)
    }

    const billing = async (model: string): Promise<Billing | undefined> => {
      const prompt = `Billing for ${model}: subscription (independently confirmed capped plan/no overage or OAuth) or metered (Enter skips): `
      const answer = (await ask(prompt)).toLowerCase()
      if (["subscription", "s", "1"].includes(answer)) return "subscription"
      if (["metered", "m", "2"].includes(answer)) return "metered"
      return undefined
    }

    let main: string | undefined
    while (true) {
      const answer = await ask("Main model (optional; number or provider/id[#variant]; Enter inherits your OpenCode model): ")
      if (!answer) break
      const choice = await choose(answer)
      if (typeof choice === "string") {
        console.log(choice)
        continue
      }
      if (await confirm(choice)) main = choice.ref
      else console.log("Main not set; it will inherit your OpenCode model.")
      break
    }

    const workers: RoutingConfig["workers"] = []
    const used = new Set<string>()
    while (true) {
      const prompt = workers.length
        ? `Worker ${workers.length + 1} (number or ref; Enter finishes): `
        : "Worker 1 (number or ref; at least one): "
      const answer = await ask(prompt)
      if (!answer) {
        if (workers.length) break
        console.log("Select at least one worker.")
        continue
      }
      const choice = await choose(answer)
      if (typeof choice === "string") {
        console.log(choice)
        continue
      }
      if (used.has(choice.ref)) {
        console.log(`Duplicate worker model: ${choice.ref}`)
        continue
      }
      if (!(await confirm(choice))) {
        console.log("Not added.")
        continue
      }
      const bill = isFree(choice.model) ? "free" : await billing(choice.ref)
      if (!bill) {
        console.log("Not added.")
        continue
      }
      workers.push({ agent: `hi-${workers.length + 1}`, model: choice.ref, billing: bill })
      used.add(choice.ref)
      console.log(`Added hi-${workers.length}: ${choice.ref} (${bill}).`)
    }

    const config: RoutingConfig = { ...(main ? { main } : {}), workers }
    parseRouting(config)
    writeConfig(file, config, force)
    console.log(`Wrote ${file}. Enable with "workerRouting": true, then /reload.`)
  } finally {
    rl.close()
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { all: { type: "boolean" }, provider: { type: "string" }, force: { type: "boolean" } },
  })
  const command = positionals[0] ?? "list"
  if (positionals.length > 1 || !["list", "init"].includes(command)) throw new Error(USAGE)
  if (command === "init" && (values.all || values.provider !== undefined)) {
    throw new Error(`--all and --provider only apply to list.\n${USAGE}`)
  }
  if (command === "list" && values.force) throw new Error(`--force only applies to init.\n${USAGE}`)
  const models = catalog()
  if (command === "list") list(models, Boolean(values.all), values.provider)
  else await init(models, Boolean(values.force))
}

try {
  await main()
} catch (error) {
  if (error instanceof Cancelled) console.error("Cancelled; no config written.")
  else console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}

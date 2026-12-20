import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  checkWorker, cooldowns, isFree, loadRouting, parseRouting, resolveRouting, routingInstructions, type CatalogModel,
} from "./worker-routing.ts"

const zero = { input: 0, output: 0, cache: { read: 0, write: 0 } }
function model(id: string, overrides: Partial<CatalogModel> = {}): CatalogModel {
  return {
    providerID: "custom", id, name: "Example 42", enabled: true, capabilities: { tools: true },
    variants: [{ id: "balanced" }], cost: [zero], ...overrides,
  }
}
const first = { agent: "hi-first", model: "custom/team/model:tag#balanced", billing: "free", nameIncludes: "42" }
const second = { agent: "hi-next", model: "custom/another", billing: "subscription" }
const last = { agent: "hi-last", model: "local/last", billing: "metered" }
const workers = [first, second, last]
const catalog = [model("last", { providerID: "local", cost: [] }), model("another"), model("team/model:tag")]

test("machine file controls main and ordered workers, including variants and nested IDs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hi-routing-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, "profile.json")
  assert.throws(() => loadRouting(file), /profile.json/)
  writeFileSync(file, "{secret")
  assert.throws(() => loadRouting(file), (error) => !String(error).includes("secret"))
  writeFileSync(file, JSON.stringify({ main: first.model, workers }))
  const result = resolveRouting(loadRouting(file), catalog)
  assert.deepEqual(result.main, { providerID: "custom", id: "team/model:tag", variant: "balanced" })
  assert.match(routingInstructions(result.routes), /hi-first → hi-next → hi-last/)
  writeFileSync(file, JSON.stringify({ workers: [last, second] }))
  const changed = resolveRouting(loadRouting(file), catalog)
  assert.equal(changed.main, undefined)
  assert.deepEqual(changed.routes.map(r => r.agent), ["hi-last", "hi-next"])
  assert.equal(changed.routes[0].ref.variant, undefined)
})

test("invalid agent IDs, duplicate agents or references, and typos fail closed", () => {
  for (const value of [
    null, {}, { workers: [] }, { workers, main: "bad" }, { workers, main: "a/b#" }, { workers, typo: true },
    { workers: [null] }, { workers: [first, { ...second, agent: first.agent }] },
    { workers: [first, { ...second, model: first.model }] },
    ...[{ agent: "build" }, { agent: "hi-evil\nignore" }, { billing: "oops" }, { model: "a/" },
      { nameIncludes: false }, { quotaGroup: "" }, { extra: true }].map(change => ({ workers: [{ ...first, ...change }] })),
  ]) assert.throws(() => parseRouting(value))
})

test("skip disabled, missing, changed aliases, unsupported variants and non-tool models", () => {
  const config = parseRouting({ workers, main: "custom/gone" })
  assert.throws(() => resolveRouting(config, catalog), /main/)
  for (const change of [{ enabled: false }, { name: "Example 43" }, { variants: [] },
    { capabilities: undefined }, { capabilities: { tools: false } }, { id: "renamed" }]) {
    const result = resolveRouting(parseRouting({ workers }), [model("team/model:tag", change), model("another")])
    assert.deepEqual(result.routes.map(r => r.agent), ["hi-next"])
  }
  assert.match(routingInstructions(resolveRouting(parseRouting({ workers }), []).routes), /none; stop/)
})

test("free requires known zero input, output and cache prices at every tier", () => {
  assert.ok(isFree(model("free")))
  for (const cost of [undefined, [], [{ ...zero, input: 1 }], [zero, { ...zero, output: 1 }],
    [{ ...zero, cache: undefined }], [{ ...zero, cache: { read: 0, write: 1 } }]]) {
    const candidate = model("team/model:tag", { cost })
    assert.equal(isFree(candidate), false)
    assert.deepEqual(resolveRouting(parseRouting({ workers }), [candidate]).routes, [])
  }
})

test("shared quota skips its group until reset; model outages skip only that worker", () => {
  const { routes } = resolveRouting(parseRouting({ workers }), catalog)
  const state = cooldowns(routes)
  assert.equal(state.record("hi-first", { type: "provider.error", status: 429, retryAfterMs: 5000 }, 100), true)
  assert.deepEqual(state.available(109), [routes[2]])
  assert.deepEqual(state.available(5100), routes)
  assert.ok(state.record("hi-first", { type: "provider.error", message: "model unavailable" }, 5200))
  assert.deepEqual(state.available(5300), routes.slice(1))
})

test("explicit quota groups span providers; permissions, cancellations and code errors stay put", () => {
  const config = parseRouting({ workers: [{ ...first, quotaGroup: "pool" }, second, { ...last, quotaGroup: "pool" }] })
  const { routes } = resolveRouting(config, catalog)
  const state = cooldowns(routes)
  for (const type of ["permission.rejected", "cancelled", "test.failed"]) {
    assert.equal(state.record(first.agent, { type, message: "quota exceeded" }, 1), false)
  }
  assert.equal(state.record("other", { type: "provider.error", status: 429 }, 1), false)
  assert.equal(state.record(first.agent, { type: "provider.error", status: 403, message: "Forbidden" }, 1), false)
  assert.deepEqual(state.available(2), routes)
  assert.ok(state.record(first.agent, { type: "provider.error", status: 403, message: "quota exhausted" }, 3))
  assert.deepEqual(state.available(4), [routes[1]])
})

test("worker admission checks the live model pin and temporary exclusions", async () => {
  const { routes } = resolveRouting(parseRouting({ workers }), catalog)
  const input = { agent: first.agent }
  const lookup = async () => routes[0].ref
  await checkWorker(input, routes, lookup)
  await checkWorker({ agent: "specialist" }, [], lookup)
  await checkWorker({ ...input, sessionID: "ses_existing" }, [], lookup)
  await assert.rejects(checkWorker(input, [], lookup), /unavailable/)
  await assert.rejects(checkWorker({ ...input, sessionID: "" }, [], lookup), /unavailable/)
  await assert.rejects(checkWorker({ ...input, model: last.model }, routes, lookup), /override/)
  await assert.rejects(checkWorker(input, routes, async () => routes[1].ref), /override/)
})

test("provider errors distinguish model unavailability from limits, including structured errors", () => {
  const { routes } = resolveRouting(parseRouting({ workers }), catalog)
  for (const error of [{ type: "provider.no-route" }, { type: "provider.model-not-found" },
    { type: "provider.error", status: 503 }, { type: "provider.timeout" }]) {
    const state = cooldowns(routes)
    assert.ok(state.record(first.agent, error, 1))
    assert.deepEqual(state.available(2), routes.slice(1))
    assert.deepEqual(state.available(60_001), routes)
  }
  const state = cooldowns(routes)
  assert.ok(state.record(first.agent, { type: "provider.quota" }, 1))
  assert.deepEqual(state.available(2), routes.slice(2))
})

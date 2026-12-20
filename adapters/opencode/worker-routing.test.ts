import assert from "node:assert/strict"
import { test } from "node:test"

import { routingInstructions, workerRoutes } from "./worker-routing.ts"

type Model = Parameters<typeof workerRoutes>[0][number]
type Route = ReturnType<typeof workerRoutes>[number]

const model = (providerID: string, id: string, name: string, over: Partial<Model> = {}): Model => ({
  providerID, id, name, enabled: true, capabilities: { tools: true }, variants: [{ id: "high" }],
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], ...over,
})

const go = (over: Partial<Model> = {}) => model("opencode-go", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1214", over)
const free = (over: Partial<Model> = {}) => model("opencode", "deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash 1214 Free", over)
const vdeep = (over: Partial<Model> = {}) => model("vercel", "deepseek/deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214", over)
const vglm = (over: Partial<Model> = {}) => model("vercel", "zai/glm-5.3", "GLM-5.3", over)
const glm = (over: Partial<Model> = {}) => model("openrouter", "z-ai/glm-5.3:free", "GLM-5.3 Free", over)
const intellect = (over: Partial<Model> = {}) => model("openrouter", "prime-intellect/intellect-4:free", "Intellect 4 Free", over)
const terra = (over: Partial<Model> = {}) => model("openai", "gpt-6.1-terra", "GPT-6.1 Terra", over)
const all = () => [go(), free(), vdeep(), vglm(), glm(), intellect(), terra()]
const ids = (rs: Route[]) => rs.map((r) => `${r.agent}=${r.providerID}/${r.id}`)

const full = [
  "hi-go=opencode-go/deepseek-v4.1-flash",
  "hi-free=opencode/deepseek-v4.1-flash-free",
  "hi-vdeep=vercel/deepseek/deepseek-v4.1-flash-1214",
  "hi-vglm=vercel/zai/glm-5.3",
  "hi-glm=openrouter/z-ai/glm-5.3:free",
  "hi-intellect=openrouter/prime-intellect/intellect-4:free",
  "hi-terra=openai/gpt-6.1-terra",
]
const base = full.filter((s) => !s.includes("=vercel/"))
const [GO, , VDEEP, VGLM, GLM, INTELLECT, TERRA] = full

test("default or invalid vercel never routes to Vercel", () => {
  for (const vercel of [undefined, "", "paid", "token_pass", "true"]) assert.deepEqual(ids(workerRoutes(all(), vercel)), base)
})

test("token-pass orders routes regardless of catalog order and explains them", () => {
  assert.deepEqual(ids(workerRoutes(all(), "token-pass")), full)
  const routes = workerRoutes(all().reverse(), "token-pass")
  assert.deepEqual(ids(routes), full)
  assert.match(routingInstructions(routes), /hi-go → hi-free/)
  assert.match(routingInstructions([]), /none; stop/)
})

test("disabled and missing models are skipped without disturbing order", () => {
  const models = [go({ enabled: false }), free({ enabled: false }), vdeep({ enabled: false }), vglm(), glm(), intellect()]
  assert.deepEqual(ids(workerRoutes(models, "token-pass")), [VGLM, GLM, INTELLECT])
  const missing = all().filter((m) => m.id !== "deepseek-v4.1-flash-free")
  assert.deepEqual(ids(workerRoutes(missing, undefined)), [GO, GLM, INTELLECT, TERRA])
})

test("Go and Free require the 1214 alias in the model name", () => {
  const models = [go({ name: "DeepSeek V4.1 Flash 1301" }), free({ name: "DeepSeek V4.1 Flash Free" }), glm(), intellect(), terra()]
  assert.deepEqual(ids(workerRoutes(models, undefined)), [GLM, INTELLECT, TERRA])
})

test("missing tools capability or high variant skips the route", () => {
  const noTools = vglm()
  delete noTools.capabilities
  const models = [go({ capabilities: { tools: false } }), free({ variants: [] }), vdeep(), noTools,
    glm({ variants: undefined }), intellect(), terra({ capabilities: undefined })]
  assert.deepEqual(ids(workerRoutes(models, "token-pass")), [VDEEP, INTELLECT])
})

test("free routes require zero cost in every tier", () => {
  const missing = free()
  delete missing.cost
  const models = [
    go(),
    missing,
    glm({ cost: [{ input: 0, output: 1, cache: { read: 0, write: 0 } }] }),
    intellect({ cost: [{ input: 0, output: 0, cache: { read: 0, write: 1 } }] }),
    terra(),
  ]
  assert.deepEqual(ids(workerRoutes(models, undefined)), [GO, TERRA])
  const tiers = [go(), free({ cost: [
    { input: 0, output: 0, cache: { read: 0, write: 0 } },
    { input: 0, output: 0.01, cache: { read: 0, write: 0 } },
  ] })]
  assert.deepEqual(ids(workerRoutes(tiers, undefined)), [GO])
})

test("empty model list yields no routes", () => {
  assert.deepEqual(workerRoutes([], undefined), [])
  assert.deepEqual(workerRoutes([], "token-pass"), [])
})

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const zero = { input: 0, output: 0, cache: { read: 0, write: 0 } }
const cost = (input: number, output: number) => [{ input, output, cache: { read: 0, write: 0 } }]
const model = (providerID: string, id: string, name: string, over: Record<string, unknown> = {}) => ({
  providerID, id, name, enabled: true, capabilities: { tools: true }, variants: [{ id: "high" }], cost: [{ ...zero }], ...over,
})
const data = [
  model("opencode", "deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash 1214 Free"),
  model("opencode", "tiny", "Tiny Chat", { cost: cost(0.2, 0.4), variants: [] }),
  model("opencode-go", "go-zero", "Go Zero"),
  model("opencode-go", "sonnet-old", "Claude Sonnet Old", { cost: cost(0.001, 0.002), deprecated: true }),
  model("opencode-go", "sonnet-cheap", "Claude Sonnet Lite", { cost: cost(0.01, 0.02) }),
  model("opencode-go", "terra-cheap", "Terra Mini", { cost: cost(0.02, 0.04) }),
  model("opencode-go", "fast-other", "Swift Fast Pro", { cost: cost(0.03, 0.06) }),
  model("opencode-go", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1214", { cost: cost(0.5, 1) }),
  model("opencode-go", "deepseek-v4.1-fast", "DeepSeek V4.1 Fast 1214", { cost: cost(0.6, 1.2) }),
  model("openrouter", "misleading", "Free Fast Model", { cost: cost(0.5, 1) }),
  model("openrouter", "claude-sonnet", "Claude Sonnet 5", { cost: cost(3, 15), variants: [{ id: "high" }, { id: "medium" }] }),
  model("openrouter", "deepseek-flash", "DeepSeek V4.1 Flash", { cost: cost(0.2, 0.8) }),
  model("openrouter", "glm", "GLM-5.3", { cost: cost(0.3, 1.2), variants: [] }),
  model("openrouter", "extra", "Extra", { cost: cost(0.4, 0.9), variants: [] }),
  model("openrouter", "huge", "Huge", { cost: cost(10, 30) }),
  model("openai", "gpt-6.1-terra", "GPT-6.1 Terra", { cost: undefined }),
  model("other", "mystery", "Mystery", { cost: cost(5, 10), variants: [] }),
  model("disabled", "sonnet-off", "Sonnet Off", { enabled: false }),
  model("notools", "chat", "Chat Sonnet", { capabilities: { tools: false } }),
]

function setup(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "routing-cli-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, "bin"), xdg = join(root, "xdg")
  const modelsFile = join(root, "models.json"), usageFile = join(root, "usage.json")
  mkdirSync(bin, { recursive: true })
  writeFileSync(modelsFile, JSON.stringify({ data }))
  writeFileSync(usageFile, JSON.stringify({ data: { go: { rolling: { percent: 12, limited: false }, weekly: { percent: 40, limited: true } } } }))
  const fake = join(bin, "opencode")
  writeFileSync(fake, `#!/bin/sh\n[ "$1" = api ] && [ "$2" = get ] || exit 2\ncase "$3" in /api/model) cat "${modelsFile}";; /api/experimental/usage/limits) cat "${usageFile}";; *) exit 2;; esac\n`)
  chmodSync(fake, 0o755)
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: xdg }
  const cli = join(import.meta.dirname, "opencode-routing.ts")
  return {
    xdg, modelsFile, usageFile,
    config: join(xdg, "hierarchical-implementation", "opencode.json"),
    run: (args: string[], input = "") => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env, input, timeout: 10_000 }),
  }
}

test("list shortlist keeps DeepSeek Flash and Fast, Go windows, --all and --provider without writing", (t) => {
  const s = setup(t)
  const list = s.run([])
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, /Detected providers: openai, opencode, opencode-go, openrouter, other/)
  assert.match(list.stdout, /Go allowance: rolling percent=12% limited=false; weekly percent=40% limited=true; monthly percent=unknown limited=unknown/)
  for (const ref of ["opencode/deepseek-v4.1-flash-free", "opencode/tiny", "opencode-go/deepseek-v4.1-flash", "openrouter/deepseek-flash", "openrouter/claude-sonnet", "openrouter/glm", "openai/gpt-6.1-terra", "other/mystery"]) {
    assert.ok(list.stdout.includes(ref), ref)
  }
  assert.match(list.stdout, /opencode-go\/deepseek-v4\.1-flash —/)
  assert.match(list.stdout, /opencode-go\/deepseek-v4\.1-fast —/)
  assert.match(list.stdout, /opencode-go\/sonnet-cheap —/)
  assert.doesNotMatch(list.stdout, /opencode-go\/sonnet-old|opencode-go\/fast-other|openrouter\/huge|sonnet-off|notools/)
  assert.match(list.stdout, /opencode\/deepseek-v4\.1-flash-free — DeepSeek V4\.1 Flash 1214 Free — free — variants: high/)
  assert.match(list.stdout, /openrouter\/misleading — Free Fast Model — \$0\.5\/\$1 per M tokens/)
  assert.match(list.stdout, /openai\/gpt-6\.1-terra — GPT-6\.1 Terra — unknown — variants: high/)
  assert.equal(existsSync(s.config), false)
  writeFileSync(s.usageFile, "{}")
  const unknown = s.run(["list", "--provider", "opencode-go"])
  assert.match(unknown.stdout, /Go allowance: rolling percent=unknown limited=unknown; weekly percent=unknown limited=unknown; monthly percent=unknown limited=unknown/)
  assert.doesNotMatch(unknown.stdout, /openrouter\/claude-sonnet|openai\/gpt/)
  const all = s.run(["list", "--all"])
  assert.match(all.stdout, /openrouter\/huge/)
  assert.doesNotMatch(all.stdout, /sonnet-off|notools/)
  assert.equal(s.run(["--bad"]).status, 1)
  writeFileSync(s.modelsFile, JSON.stringify({ data: [] }))
  const empty = s.run(["init"], "")
  assert.equal(empty.status, 1)
  assert.match(empty.stderr, /No enabled tool-capable models/)
  assert.equal(existsSync(s.config), false)
})

test("init confirms non-free, allows main/worker match, rejects worker duplicates, preserves force/atomic and cancels on EOF", (t) => {
  const s = setup(t)
  const lines = ["openrouter/huge#high", "y", "openrouter/huge#high", "y", "subscription", "openrouter/huge#high", "opencode/deepseek-v4.1-flash-free#high", ""]
  const init = s.run(["init"], lines.join("\n") + "\n")
  assert.equal(init.status, 0, init.stdout + init.stderr)
  assert.match(init.stdout, /Add non-free or unknown-priced model openrouter\/huge#high\? \[y\/N\]/)
  assert.match(init.stdout, /Billing for openrouter\/huge#high: subscription/)
  assert.match(init.stdout, /Duplicate worker model: openrouter\/huge#high/)
  const config = JSON.parse(readFileSync(s.config, "utf8"))
  assert.deepEqual(config, {
    main: "openrouter/huge#high",
    workers: [
      { agent: "hi-1", model: "openrouter/huge#high", billing: "subscription" },
      { agent: "hi-2", model: "opencode/deepseek-v4.1-flash-free#high", billing: "free" },
    ],
  })
  assert.equal(statSync(s.config).mode & 0o777, 0o600)
  assert.equal(statSync(join(s.xdg, "hierarchical-implementation")).mode & 0o777, 0o700)
  const refused = s.run(["init"], "")
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /--force/)
  assert.deepEqual(JSON.parse(readFileSync(s.config, "utf8")), config)
  const forced = s.run(["init", "--force"], "\n1\nhigh\n\n")
  assert.equal(forced.status, 0, forced.stdout + forced.stderr)
  assert.match(forced.stdout, /Variant for opencode\/deepseek-v4\.1-flash-free/)
  assert.deepEqual(JSON.parse(readFileSync(s.config, "utf8")), { workers: [{ agent: "hi-1", model: "opencode/deepseek-v4.1-flash-free#high", billing: "free" }] })
  const fresh = setup(t)
  const cancelled = fresh.run(["init"], "openrouter/misleading#high\n\n")
  assert.equal(cancelled.status, 1)
  assert.match(cancelled.stdout, /Main not set; it will inherit your OpenCode model/)
  assert.match(cancelled.stderr, /Cancelled; no config written/)
  assert.equal(existsSync(fresh.config), false)
})

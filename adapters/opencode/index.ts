import { Model, Plugin, Provider } from "@opencode/plugin"

import { setupOpenCodeGate, type OpenCodeSessionInfo } from "./gate-client.ts"
import { checkWorker, cooldowns, loadRouting, resolveRouting, routingInstructions, type ModelRef } from "./worker-routing.ts"

function modelRef({ providerID, id, variant }: ModelRef) {
  return {
    providerID: Provider.ID.make(providerID),
    id: Model.ID.make(id),
    variant: variant ? Model.VariantID.make(variant) : undefined,
  }
}

export default Plugin.define({
  id: "hierarchical-implementation",
  async setup(ctx) {
    type SessionInput = Parameters<typeof ctx.session.get>[0]
    const sessionInput = (sessionID: string): SessionInput => ({ sessionID: sessionID as SessionInput["sessionID"] })

    const enabled = ctx.options.workerRouting
    let routing: ReturnType<typeof resolveRouting> = { main: undefined, routes: [] }
    let problem: string | undefined
    if (enabled) {
      try {
        if (enabled !== true) throw new Error("Replace the old preset with workerRouting: true and run scripts/opencode-routing.ts init")
        const config = loadRouting()
        const catalog = await ctx.model.list().catch(() => { throw new Error("Cannot read the OpenCode model catalog") })
        routing = resolveRouting(config, catalog.data)
      } catch (error) {
        problem = error instanceof Error ? error.message : "Cannot load local worker routing"
      }
    }
    const { main, routes } = routing
    const workerAgents = Array.isArray(ctx.options.workerAgents)
      ? ctx.options.workerAgents.filter((agent): agent is string => typeof agent === "string" && agent.length > 0)
      : []
    workerAgents.push(...routes.map(route => route.agent))
    await setupOpenCodeGate({
      workerAgents,
      session: {
        get: async (sessionID) => (await ctx.session.get(sessionInput(sessionID))) as OpenCodeSessionInfo,
      },
      tool: {
        hook: async (name, callback) => {
          if (name === "execute.before") {
            return ctx.tool.hook(name, (event) =>
              callback({
                tool: event.tool,
                sessionID: String(event.sessionID),
                agent: typeof (event as { agent?: unknown }).agent === "string" ? (event as { agent: string }).agent : undefined,
                id: String(event.id),
                input: event.input,
              }),
            )
          }
          return ctx.tool.hook(name, (event) =>
            callback({
              tool: event.tool,
              sessionID: String(event.sessionID),
              agent: typeof (event as { agent?: unknown }).agent === "string" ? (event as { agent: string }).agent : undefined,
              id: String(event.id),
              input: event.input,
              status: event.status,
              ...(event.status === "completed" ? { result: event.result } : {}),
            }),
          )
        },
      },
    })

    if (!enabled) return
    const policy = problem ? `HI routing unavailable: ${problem}. Stop and report before delegating.` : routingInstructions(routes)
    await ctx.agent.transform((editor) => {
      for (const id of ["plan", "build"]) {
        if (!editor.get(id)) continue
        editor.update(id, (agent) => {
          if (main) agent.model = modelRef(main)
          const previous = agent.instructions
          if (typeof previous === "object") previous.selected += "\n\n" + policy
          else agent.instructions = previous ? previous + "\n\n" + policy : policy
        })
      }
      for (const worker of routes) {
        editor.update(worker.agent, (agent) => {
          agent.mode = "subagent"
          agent.model = modelRef(worker.ref)
          agent.description = `Hierarchical Implementation worker: ${worker.model} (${worker.billing})`
          agent.system = "Execute one assigned unit in its worktree and file list. Run requested checks and report changes, failures and risks. Never delegate or publish."
          agent.permissions.push(
            { action: "subagent", resource: "*", effect: "deny" },
            { action: "external_directory", resource: "*", effect: "deny" },
          )
        })
      }
    })

    const state = cooldowns(routes)
    await ctx.session.hook("retry", (event) => {
      if (state.record(event.agent, event.error)) event.decision = { retry: false }
    })
    await ctx.session.hook("context", (event) => {
      if (event.agent !== "plan" && event.agent !== "build") return
      const available = state.available()
      if (available.length === routes.length) return
      const order = available.map(r => r.agent).join(" → ") || "none; stop"
      event.system.push({
        type: "text",
        text: `A previous provider failure triggered an HI cooldown. For new attempts only, use this remaining order: ${order}. The attempt that triggered the cooldown was eligible when launched.`,
      })
    })
    await ctx.tool.hook("execute.before", async ({ tool, input }) => {
      if (tool === "subagent")
        await checkWorker(input, state.available(), async agentID => (await ctx.agent.get({ agentID })).data.model)
    })
  },
})

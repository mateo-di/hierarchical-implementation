import { Model, Plugin, Provider } from "@opencode/plugin"

import { setupOpenCodeGate, type OpenCodeSessionInfo } from "./gate-client.ts"
import { routingInstructions, workerRoutes, workers } from "./worker-routing.ts"

function high(providerID: string, id: string) {
  return { providerID: Provider.ID.make(providerID), id: Model.ID.make(id), variant: Model.VariantID.make("high") }
}

export default Plugin.define({
  id: "hierarchical-implementation",
  async setup(ctx) {
    type SessionInput = Parameters<typeof ctx.session.get>[0]
    const sessionInput = (sessionID: string): SessionInput => ({ sessionID: sessionID as SessionInput["sessionID"] })

    const nativeRouting = ctx.options.workerRouting === "astra-deepseek"
    const workerAgents = Array.isArray(ctx.options.workerAgents)
      ? ctx.options.workerAgents.filter((agent): agent is string => typeof agent === "string" && agent.length > 0)
      : []
    if (nativeRouting) workerAgents.push(...workers.map((worker) => worker.agent))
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

    if (!nativeRouting) return
    const routes = workerRoutes((await ctx.model.list()).data, ctx.options.vercel)
    const policy = routingInstructions(routes)
    await ctx.agent.transform((editor) => {
      for (const id of ["plan", "build"]) {
        if (!editor.get(id)) continue
        editor.update(id, (agent) => {
          agent.model = high("openai", "gpt-6.3-astra")
          const previous = agent.instructions
          if (typeof previous === "object") previous.selected += "\n\n" + policy
          else agent.instructions = previous ? previous + "\n\n" + policy : policy
        })
      }
      for (const worker of workers) {
        if (!routes.includes(worker)) {
          editor.remove(worker.agent)
          continue
        }
        editor.update(worker.agent, (agent) => {
          agent.mode = "subagent"
          agent.model = high(worker.providerID, worker.id)
          agent.description = `Hierarchical Implementation worker: ${worker.providerID}/${worker.id} High`
          agent.system = "Execute one assigned unit in its worktree and file list. Run requested checks and report changes, failures and risks. Never delegate or publish."
          agent.permissions.push(
            { action: "subagent", resource: "*", effect: "deny" },
            { action: "external_directory", resource: "*", effect: "deny" },
          )
        })
      }
    })
  },
})

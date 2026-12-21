# hierarchical-implementation

A multi-CLI plugin and delegation gate (originally built for Claude Code, with native adapters for OpenCode, Antigravity CLI `agy`, OMP `oh-my-pi`, Codex CLI, Gemini CLI, Cursor and Pi) that makes worker subagents the default for implementation. The main session acts as a driver. It plans, briefs one named worker per unit, reviews each result critically, sends corrections to the same worker, and integrates. One shared gate engine (`hooks/hierarchical-implementation-gate.sh`) holds the driver to that across every CLI: it must decide before its first edit or first worker, and each decision only allows what it claims.

An Opus driver in Claude Code implements two tickets. The gate refuses its first workers until it records a decision; it then runs two Sonnet workers in parallel, reviews each diff, makes two small edits and reruns the tests:

![An Opus driver records its decision after the gate refuses its first workers, runs two Sonnet workers in parallel and reviews their work](docs/demo.gif)

## Install

### Claude Code

```bash
claude plugin marketplace add mateo-di/hierarchical-implementation
claude plugin install hierarchical-implementation@hierarchical-implementation
```

Then merge [examples/CLAUDE.md](examples/CLAUDE.md) into `~/.claude/CLAUDE.md`. It holds the policy row the skill and the hook refer to, including the standing authorization for editing workers. Hooks load when a session starts, so restart open sessions.

Requirements: Claude Code with the Agent and SendMessage tools, `bash` 3.2 or newer, `git`, `jq`.

### Run every subagent on one model (recommended)

The plugin's workers are meant to run a cheaper model than the driver. The skill suggests Sonnet workers under an Opus driver.

`CLAUDE_CODE_SUBAGENT_MODEL` alone is only a default: an Agent call's `model` parameter, an agent definition's `model` field, and the built-in Explore and Plan agents win over it.

`CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` (Claude Code v2.1.257 or later) makes it binding for every subagent, teammate and workflow agent. The Agent tool then takes no `model`; forks and skills with `model: inherit` keep the session's model. See the [Claude Code docs](https://code.claude.com/docs/en/sub-agents.md#run-every-subagent-on-one-model).

A plugin cannot set these for you, so run `/hierarchical-implementation:setup`, optionally with a model, for example `/hierarchical-implementation:setup claude-sonnet-5-5`. It shows the current values, proposes `sonnet`, shows the change and writes the two keys to your user settings only after you say yes.

Or add them yourself to the `env` block of `~/.claude/settings.json`:

```json
{
  "env": {
    "CLAUDE_CODE_SUBAGENT_MODEL": "sonnet",
    "CLAUDE_CODE_SUBAGENT_MODEL_FORCE": "1"
  }
}
```

To give one session's subagents another model, start it with `claude --settings '{"env":{"CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"0"}}'`.

The keys apply to sessions started after the change.

### Other CLIs

Clone this repository (for example to `~/vscode/hierarchical-implementation`), merge [examples/AGENTS.md](examples/AGENTS.md) into your CLI's global instructions file, and wire up the adapter for each CLI you use. All adapters call the same `hooks/hierarchical-implementation-gate.sh` core so decisions, line caps, `security` paths and `report` logs stay identical across tools.

| CLI | Adapter | Subagent bypass | Install |
|---|---|---|---|
| **Claude Code** | `.claude-plugin/` + `hooks/hooks.json` | `agent_id` | `claude plugin marketplace add` / `install` above |
| **OpenCode** (v2) | `adapters/opencode/` (`@opencode/plugin`) | `session.parentID` | Add `"file:///path/to/hierarchical-implementation/adapters/opencode"` to `plugins` in `~/.config/opencode/opencode.json` and symlink `skills/hierarchical-implementation` into `~/.config/opencode/skills/hierarchical-implementation` |
| **Antigravity CLI (`agy`)** | `adapters/agy/` (`plugin.json` + `hooks.json` + `agents/worker.md`) | `parentConversationId`, `isSubagent`, or subagent `transcriptPath` | `agy plugin install /path/to/hierarchical-implementation/adapters/agy` and symlink `skills/hierarchical-implementation` into `~/.gemini/config/skills/hierarchical-implementation` (set `HIERARCHICAL_IMPLEMENTATION_ROOT` if cloned outside `~/vscode/hierarchical-implementation`) |
| **OMP (`oh-my-pi`)** | `.omp-plugin/marketplace.json` + `package.json` (`omp.extensions`) + `adapters/omp-pi/` | `ctx.agent.kind !== "main"` | Install from the marketplace (`/marketplace add mateo-di/hierarchical-implementation`, `/marketplace install hierarchical-implementation@hierarchical-implementation`) or pass `-e /path/to/hierarchical-implementation/adapters/omp-pi/index.ts` (and symlink `skills/hierarchical-implementation` into `~/.omp/agent/skills/`) |
| **Pi (`pi`)** | `package.json` (`pi.extensions`, `pi.skills`) + `adapters/omp-pi/` | `ctx.agent.kind !== "main"` | `pi install /path/to/hierarchical-implementation` or `pi -e /path/to/hierarchical-implementation/adapters/omp-pi/index.ts --skill /path/to/hierarchical-implementation/skills/hierarchical-implementation` |
| **Codex CLI** | `.codex-plugin/plugin.json` + `adapters/codex/hooks.json` | `agent_id` | Enable `[features] hooks = true` in `~/.codex/config.toml`, merge `adapters/codex/hooks.json` into `~/.codex/hooks.json` (set `HIERARCHICAL_IMPLEMENTATION_ROOT` if cloned elsewhere), trust the hooks via `/hooks`, and symlink `skills/hierarchical-implementation` into `~/.codex/skills/hierarchical-implementation` |
| **Gemini CLI** | `adapters/gemini/` (`gemini-extension.json` + `hooks/hooks.json`) | `agent_id` / `subagent_id` | `gemini extensions link /path/to/hierarchical-implementation/adapters/gemini` (and symlink `skills/hierarchical-implementation` into `~/.gemini/skills/hierarchical-implementation`) |
| **Cursor** | `.cursor-plugin/plugin.json` + `adapters/cursor/hooks.json` | `agent_id` / `subagent_id` | Merge `adapters/cursor/hooks.json` into `~/.cursor/hooks.json` (set `HIERARCHICAL_IMPLEMENTATION_ROOT` if cloned elsewhere) |

Requirements for all CLIs: `bash` 3.2 or newer, `git`, `jq` (plus Node.js 22+ or Bun for the OpenCode and OMP/Pi TypeScript adapters).

#### OpenCode worker routing (opt-in)

Choose the Plan/Build model and the order of worker fallbacks on each machine. HI has no built-in routing preset. The default installation above runs the gate without changing your models.

**1. Create your profile.** From the repository root, use the OpenCode CLI and Node.js 22.18+:

```bash
node scripts/opencode-routing.ts list                  # read-only shortlist
node scripts/opencode-routing.ts list --all            # every enabled tool-capable model
node scripts/opencode-routing.ts list --provider ID    # replace ID with a detected provider
node scripts/opencode-routing.ts init                  # interactive; atomic 0600 write
```

`init` writes `~/.config/hierarchical-implementation/opencode.json` (under `$XDG_CONFIG_HOME` when set). Keep credentials in OpenCode. To change the order later, move entries in `workers` and run `/reload`. Use `init --force` only to replace the whole profile.

**2. Enable routing.** In `~/.config/opencode/opencode.json(c)`, replace the HI string in the existing `plugins` array with the object below. Use the absolute path to your installed adapter and keep other plugins in the array.

```json
{
  "plugins": [
    {
      "package": "file:///path/to/hierarchical-implementation/adapters/opencode",
      "options": { "workerRouting": true }
    }
  ]
}
```

**3. Verify in the project where you work.** Run `/reload`, then ask a new Plan or Build session: “Report the HI worker order and shared quota groups from your instructions. Do not call tools.” Compare the answer with your profile. To test execution after checking billing, ask Build to send a single `Reply only OK` task to the first eligible worker and inspect the model and variant in the child session.

If a worker is missing, check `list --all`, tool support, variant, `nameIncludes` and pricing. HI resolves workers again when OpenCode rebuilds agents, including providers loaded after plugin setup. If a project still shows an old order, check its [OpenCode overrides](https://opencode.ai/docs/config#locations) and reload there. An unreadable or invalid profile, or an unavailable explicit `main`, stops routing. An unavailable worker is skipped.

##### Choosing models and costs

`list` groups enabled tool-capable models by detected provider; the shortlist shows up to five per provider (cheapest free, DeepSeek Flash/Fast or other DeepSeek, Sonnet, Terra, then cheapest fill). `--all` and exact refs always work. For `opencode-go` it shows rolling/weekly/monthly allowance percent and limited flags, or `unknown`, without inferring credit status. Prices are catalog USD per million tokens or `unknown`; availability and billing are not verified.

`init` accepts a shortlist number or any exact `provider/id#optionalVariant` (asking a variant for numbered choices), then an optional main and ordered workers `hi-1`, `hi-2`, ... (at least one). Main and a worker may share a model; workers must be unique. It shows prices and requires explicit `y` confirmation for non-free or unknown-priced models, including main; paid models are never auto-selected. Non-free workers need `subscription` (only an independently confirmed capped plan with no overage, or OAuth) or `metered`. EOF cancels without writing; existing files need `--force`.

##### Example: capped plans and free fallbacks

This example assumes Go balance spending is off, the Vercel credential is restricted to Token Pass with no paid fallback, and OpenAI uses subscription OAuth. Verify those conditions on each machine or omit the affected routes. Use only models in your catalog.

```json
{
  "main": "openai/gpt-6.3-astra#high",
  "workers": [
    { "agent": "hi-go", "model": "opencode-go/deepseek-v4.1-flash#high", "billing": "subscription", "nameIncludes": "1214" },
    { "agent": "hi-free", "model": "opencode/deepseek-v4.1-flash-free#high", "billing": "free", "nameIncludes": "1214" },
    { "agent": "hi-vdeep", "model": "vercel/deepseek/deepseek-v4.1-flash-1214#high", "billing": "subscription", "nameIncludes": "1214" },
    { "agent": "hi-vglm", "model": "vercel/zai/glm-5.3#high", "billing": "subscription" },
    { "agent": "hi-glm", "model": "openrouter/z-ai/glm-5.3:free#high", "billing": "free" },
    { "agent": "hi-intellect", "model": "openrouter/prime-intellect/intellect-4:free#high", "billing": "free" },
    { "agent": "hi-terra", "model": "openai/gpt-6.1-terra#high", "billing": "subscription" }
  ]
}
```

With this order, a 429 from `hi-vdeep` skips both Vercel workers and moves to `hi-glm`. A model outage on `hi-vdeep` leaves `hi-vglm` eligible. The two OpenRouter workers also share a quota group. A permission denial or cancellation stops the attempt.

- `main` is optional and defaults to your inherited OpenCode model. Explicit Plan/Build pins win; conflicting `hi-*` pins are blocked. Remove old `hi-*` pins to use the file.
- Worker `agent` IDs match `hi-[a-z0-9][a-z0-9-]*` and are unique; `model` is exact `provider/id#optionalVariant`; `billing` is `free|subscription|metered`; `quotaGroup` defaults to the model's `providerID`; `nameIncludes` is an optional filter. Edit the JSON and run `/reload`.
- `free` requires zero catalog cost in every tier. Billing labels are declarations, not enforcement: subscription plans, account restrictions, quota, data policies and overage settings are external and must be verified with each provider before sending code.
- The adapter registers resolved workers as subagent agents, sets their models, denies `subagent` and `external_directory`, and injects instructions. `options.workerAgents` stays additive; `hi-*` IDs are reserved.
- The session retry hook stops retrying a failed agent. On 429/quota it blocks that worker and its whole `quotaGroup`; on a model outage it blocks only that worker, for `retryAfterMs` or 60s by default, in memory per plugin. The driver relaunches on the next eligible worker after confirming the prior writer stopped; corrections keep the same session and are not rotated.

Migrate from `"workerRouting": "astra-deepseek"`: use `"workerRouting": true`, create the file with `init` or by hand, remove old `hi-*` pins you want the file to control, and drop preset options such as `"vercel": "token-pass"`.

### Upgrading from a manual install

Earlier versions were copied into `~/.claude` by hand. Remove those copies, or two gates with different rules will run side by side:

- `~/.claude/skills/hierarchical-implementation/`
- `~/.claude/hooks/hierarchical-implementation-gate.sh` and its `.test.sh`
- In `~/.claude/settings.json`: the PreToolUse entry that runs that hook, and the `hierarchical-implementation-gate.sh decide` allow rules. The plugin's hook approves its own `decide` command, so it doesn't need them.

Existing decisions and logs under `~/.local/state/claude-gates/` keep working.

## How it works

There are three layers.

1. **Policy** ([examples/CLAUDE.md](examples/CLAUDE.md)). Delegation is the default for anything beyond a small edit, and Claude does not ask before spawning editing workers.
2. **Procedure** ([skills/hierarchical-implementation/SKILL.md](skills/hierarchical-implementation/SKILL.md)). The skill covers:
   - splitting work into units, one todo per unit (a coupled change is one unit);
   - what goes into a brief;
   - isolating workers in their own worktrees and branches;
   - critical review: accept, correct or redo;
   - corrections through `SendMessage`, at most three rounds per unit;
   - best of N for a unit a test decides after three failed rounds, and a council of models for a costly design choice no test decides;
   - integration.

   Workers run as [agents/worker.md](agents/worker.md) (`hierarchical-implementation:worker`): file and shell tools only, its own rules and a short report format. A general-purpose agent loads every tool schema, skill listing and MCP server instruction; in the author's setup it started at 89,285 tokens against 29,727 for a tool-restricted agent, and a worker carries that context on every call.
3. **Enforcement** ([hooks/hierarchical-implementation-gate.sh](hooks/hierarchical-implementation-gate.sh), registered by [hooks/hooks.json](hooks/hooks.json)).

### The hook

- **The first edit.** In a worktree under `HIERARCHICAL_GATE_ROOT`, the main thread's first edit is denied until the session records a decision. The deny reason works as a just-in-time prompt: Claude reads it at the moment it wants to edit. It carries the ready-to-run `decide` commands, the exemption list and the review loop. Subagents are never gated.
- **The first worker.** While the session works in such a worktree, its first worker (the plugin's worker agent, or a `free-models.sh run`) is denied the same way, because a driver that only reviews may never edit and would leave no decision behind. Any decision of the session lets workers start, since they may edit another worktree. General-purpose agents and forks are not asked: sessions also spawn them to research and review.
- **Recording a decision.** The hook approves its own `decide` command, but only in its exact form with inert arguments, so recording costs no permission prompt. Each decision is appended to a log.
- **Each decision is held to its scope:**
  - `delegate`: the driver's edits are denied until it has spawned a named worker since it recorded `delegate`. A worker is an agent of one of `WORKER_TYPES` (general-purpose, the plugin's worker, a fork, a `free-models.sh run`), or a named agent with no type; read-only and bookkeeping agents don't count. After that, the driver's own edits count against an integration budget of changed lines per worktree. Past the budget, the edit is authoring and should go to a worker.
  - `trivial`: up to 3 files and a cap of changed lines in all. The cap sums the lines the driver's edits change (context an edit repeats unchanged does not count), so neither a commit nor recording `trivial` again resets it.
  - `security`: only the files named when it was recorded, each of which must match `SECURITY_PATHS`; `decide` refuses other files, and each edit is checked again, since `decide` runs in an environment the model sets. "Security" means the agent's own controls (hooks, gates, agent settings and permissions, `CLAUDE.md`, `AGENTS.md`, skill and agent definitions, also as chezmoi sources) or data and config files that hold secrets, not the code that handles them. A plugin's `hooks/`, `skills/`, `agents/` and `commands/` count too, where a tracked `.claude-plugin/plugin.json` marks the plugin. Repo ownership, CI and IAM files go to workers.
  - `lane`: the whole worktree, only in a session started with `LANE_MODE=unit`, which a lane spawner such as `herdr-spawn --lane unit` exports. The session records `lane` itself: the variable outlives the lane in its pane's shell, so the gate does not exempt a later session there without a decision.
  - `opt-out`, `no-subagents`: the whole worktree.
- **Shell writes.** In `Bash` and `Monitor` commands, a quote-aware tokenizer finds files written through redirects (`>`, `>>`, `>|`, `&>`, `>&`), `tee`, `sed -i` and `perl -i`. Those files go through the same rules as edits. A heredoc body counts toward the size of the file it writes.
- **Named worker calls** (`Agent` with `name`) must set `model`. This applies only in sessions that have touched the gate root. With `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` on, the Agent tool takes no model, so the check is skipped. See [Run every subagent on one model](#run-every-subagent-on-one-model-recommended).
- **Free model first.** With `HI_FREE_WORKERS=1` and opencode installed, the plugin's worker on sonnet is denied until the session logged a `free-models.sh run` under its name, or under its name's prefix before a dash (a redo or a best-of-N attempt). Driver lanes and workers on another model are not asked. At session start the hook adds a note that free-model workers are on, since a session cannot see the variable otherwise.
- **Logging.** Worker spawns, `SendMessage` calls, `free-models.sh run` commands and denials are logged.

```bash
hierarchical-implementation-gate.sh decide <worktree> <session> delegate "<units>"
hierarchical-implementation-gate.sh decide <worktree> <session> direct "<exemption>: <why>"
hierarchical-implementation-gate.sh decide <worktree> <session> direct "security: <why>" <file>...
hierarchical-implementation-gate.sh report
```

The script lives in the plugin's `hooks/` directory under `~/.claude/plugins/cache/`. Recording a decision again resets which files `trivial` covers and adds files to `security`. It keeps both line counts and the time `delegate` was first recorded, so recording again refills nothing.

`report` prints each session's decisions with its worker, message and denial counts; only messages to the session's own workers, by name, count. A session that was denied but never decided shows as `undecided`. `delegate` sessions with workers but no messages suggest reviews that never sent a correction.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `HIERARCHICAL_GATE_ROOT` | `~/vscode` | Only paths under this directory are gated |
| `HIERARCHICAL_GATE` | `on` | `off` disables the hook |
| `HIERARCHICAL_GATE_HARNESS` | `claude` | Hook wire protocol (`claude`, `agy`, `codex`, `gemini`, `cursor`, `opencode`, `omp`, `pi`, `generic`); also selectable via `--harness <name>` |
| `HIERARCHICAL_IMPLEMENTATION_ROOT` | repo checkout | Path to this repo used by `adapters/agy/gate.sh`, `adapters/gemini/gate.sh`, `adapters/codex/hooks.json` and `adapters/cursor/hooks.json` when installed outside the checkout |
| `TRIVIAL_MAX_LINES` | `60` | Changed-line cap for a trivial exemption, per worktree and session |
| `TRIVIAL_MAX_FILES` | `3` | Files a trivial exemption covers |
| `INTEGRATE_MAX_LINES` | `60` | Driver's changed-line budget per worktree under delegate |
| `SECURITY_PATHS` | agent-control and secrets paths | Extended regex a security file's path, relative to the worktree, must match |
| `WORKER_TYPES` | `general-purpose\|worker\|hierarchical-implementation:worker\|fork\|free-models` | Agent types that count as a worker under delegate; `free-models` is the type logged for a `free-models.sh run`, so keep it in an override |
| `XDG_STATE_HOME` | `~/.local/state` | Per-session state lives under `$XDG_STATE_HOME/claude-gates/delegation/` |
| `DELEGATION_LOG` | `…/claude-gates/delegation-decisions.tsv` | Decisions: time, session, worktree, choice, reason, named files |
| `DELEGATION_EVENTS` | `…/claude-gates/delegation-events.tsv` | Spawns, messages and denials: time, session, kind, target (the tool for a denial), model (the one the spawn resolved to, when Claude Code reports it), agent type (for a denial, its kind: `undecided`, `no-worker`, `budget`, `trivial-files`, `trivial-lines`, `security`, `lane`, `model`, `too-many-files` or `newline`) |

Set these in the environment Claude Code starts with.

### Free-model workers (optional)

With `HI_FREE_WORKERS=1` and [opencode](https://opencode.ai) installed, the skill tries each editing unit on a free model first, through `skills/hierarchical-implementation/scripts/free-models.sh`. The script runs each attempt through the CLI's ACP server, `opencode acp` or `agy acp`, in the worktree with your own CLI configuration. It uses no flag that approves an action without an answer. It records which free models work. A model that fails, or prints nothing for a while, cools down and is retried later. When no free model finishes, the script exits 3 and the driver uses a normal Agent worker. A model the user names runs through `--model`: once, with no cooldown and no fallback, and exit 1 when it cannot run or finish. A Claude model the user names never does: it runs in a Claude Code session, as an Agent worker, or as its own session while `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` is on. The hook logs each run as a worker spawn, so it satisfies `delegate`.

The opencode `lane-worker` agent narrows that configuration to what one unit needs. Install the example:

```bash
cp examples/opencode-lane-worker.md ~/.config/opencode/agents/lane-worker.md
```

The agent denies commits, pushes and subagents, and turns high-impact commands into asks. Without it the script runs no model and the driver falls back. The agent narrows what the model can call. It is not a sandbox: a test runner executes the repo's code. The worker runs as you, so it can read and write its own run directory; the asks keep a cooperative model from acting unseen, they do not contain a hostile one.

Every ask stops the run with exit 4 and prints a block with the ask id, run id, model, action, title and input. The driver answers with `free-models.sh answer <run-id> <ask-id> once|reject ["<why>"]`. A rejection sends the reason back to the worker as a follow-up. `free-models.sh wait <run-id>` re-prints a pending ask or waits for the result. `free-models.sh stop <run-id>` ends a pending run.

With the Antigravity CLI installed, a model id `agy/<id>`, with `<id>` from `agy models`, runs through `agy acp` in its Auto mode instead, on your agy quota rather than a free tier. The rotation tries one only when `HI_FREE_MODELS_PREFER` names it, and `--model agy/<id>` runs one directly. Because the worker runs over ACP, commands that Auto mode will not clear reach the driver as asks instead of being refused.

| Variable | Default | Effect |
|---|---|---|
| `HI_FREE_WORKERS` | unset | `1` turns free-model workers on |
| `HI_FREE_MODELS_PREFER` | empty | Space-separated model ids to try first; the only way an `agy/<id>` model joins the rotation |
| `HI_FREE_AGENT` | `lane-worker` | opencode agent the worker runs as |
| `HI_FREE_COOLDOWN` | `3600` | Seconds a failed model is skipped |
| `HI_FREE_MAX_TRIES` | `3` | Models tried per unit before falling back |
| `HI_FREE_TIMEOUT` | `1800` | Seconds one attempt may take |
| `HI_FREE_STALL` | `300` | Seconds one attempt may print nothing before it counts as failed |
| `HI_FREE_ASK_TIMEOUT` | `1800` | Seconds a pending ask waits for an answer before it counts as rejected |
| `HI_FREE_REGISTRY` | `…/hierarchical-implementation/free-models.json` | Registry under `$XDG_STATE_HOME` |
| `HI_FREE_RUNS` | `…/hierarchical-implementation/runs` | Directory of run directories, under `$XDG_STATE_HOME` |

Free models come and go, and some providers keep or train on prompts. Check each provider's terms before sending it code.

## Tests

```bash
bash hooks/hierarchical-implementation-gate.test.sh
bash hooks/multi-cli-gate.test.sh
node --test adapters/opencode/gate-client.test.ts adapters/opencode/worker-routing.test.ts adapters/omp-pi/gate-client.test.ts
node --test scripts/opencode-routing.test.ts
bash "$PWD/skills/hierarchical-implementation/scripts/free-models.test.sh"
node --test skills/hierarchical-implementation/scripts/acp-worker.test.mjs
```

## What it does not enforce

The gate is a speed bump, not a barrier. It makes skipping delegation a deliberate, logged act. A model set on getting around it can still write files in ways the hook doesn't see.

- **Whether a review was critical.** The log shows that messages were sent, not whether they were right.
- **Which worktree a worker serves.** Any worker spawned in the session after the decision satisfies `delegate`, including one spawned for another worktree. A `free-models.sh run` counts once it starts, even if it then exits 3. A spawned worker can also edit outside the files it owns; the skill has the driver check `git diff --name-only`.
- **Other shell writes.** The hook doesn't recognize:
  - `cp`, `mv`, `patch`, `git apply` or scripts;
  - writes inside `$(...)`;
  - targets built from variables other than `$HOME`;
  - the PowerShell tool.

  Writes other than heredocs have no known size, so they don't count against the budget. The trivial cap also reads git's diff of its files, so it sees them until they are committed. A command that writes more than 20 files is denied.
- **Lines that never landed.** The hook counts an edit before it runs, so an edit that fails, that the user rejects, or a command denied at a later target still counts against the caps.
- **Workers the hook does not count.** A driver that never edits itself records no decision, so `report` does not list it, when it delegates through general-purpose workers instead of the plugin's agent, works from a directory outside `HIERARCHICAL_GATE_ROOT`, or runs `free-models.sh` in a form the hook does not recognize.
- **Free-first by model and name.** A worker on a model other than sonnet passes the free-first check, since the user may have named that model, and a name with the prefix of an earlier free run passes too. Any logged `free-models.sh run` call counts, even one that failed or never ran a model.
- **Inherited lane mode.** `LANE_MODE=unit` stays in the lane pane's shell after the lane ends, so a later session there may still record `lane`. Each recording is logged.
- **Repeated decisions.** Recording `trivial` again frees its files for a new task, and the log shows every repeat. Line counts carry over.
- **Classification.** Claude still picks the exemption itself. The hook only bounds what each one allows, and `opt-out` is taken on trust.
- **Errors and timeouts.** The hook fails open on any resolution error. If it takes longer than its timeout, Claude Code lets the call through. Commands of about 20 KB take around half a second.

## Background

The first published version only checked that a decision was recorded. The author's log at that point held 106 decisions: 26 `delegate`, 39 `trivial`, 32 `security`, 3 `lane`, and 6 recorded under older exemption names. A few of the rows are the same conversation recorded twice under two session ids.

One long session showed two gaps:
- It recorded `security` for three worktrees within 3 seconds, then wrote their IAM, CI workflow and docs changes itself.
- It made 22 edits to one spec file under a single `trivial` decision.

Named files for `security` and the line cap for `trivial` come from that session. The spawn requirement and the integration budget close the gap where `delegate` was taken on trust. The log has no case of `delegate` being abused.

A later review covered 248 decisions and the token usage in their sessions' transcripts. It found:
- `security` was the most used decision (71). Before it named files, most lines edited under it were outside agent-control paths: chart templates, CI scripts. With named files about a tenth still were, half of them a settings template that the path list now covers. `decide` and each edit now check the paths.
- Changes of 40 lines or fewer cost a median of about 3 to 4 times as many tokens delegated as done directly, partly because a 1-file, 20-line `trivial` cap pushed code plus its test into delegation. The sample is small (11 delegated changes of that size). The cap is now 3 files and 60 lines.
- Two holes were open in the code with no case in the log: a commit reset the `trivial` cap, and a named agent of any type spawned before the decision satisfied `delegate`. Both are closed.
- Drivers reread diffs and reran checks their workers had already run. The skill now has the worker report a diffstat and pass/fail, and the driver run the checks once.

## Notes

- The skill and the deny text mention a `/repro` gate. That separate hook blocks source edits until a bug is reproduced, and it is not part of this plugin. The references are harmless without it.
- The skill uses Claude Sonnet for editing workers unless the user names another model.

## License

MIT, see [LICENSE](LICENSE).

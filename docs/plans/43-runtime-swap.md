# 43 — Claude Code and Codex as agent runtimes beside Pi

The feature's state: what the user confirmed, what P0 measured, what is built. Branch `runtime-swap`. Status: **final 2026-12-21 — C1–C6 confirmed, P0 run on both runtimes, build is P1 and P2, never merged by the build**.

Inputs: `/home/qiqi/.pier/artifacts/2026-12-20-pier-runtime-swap.md` (dependency map, coverage matrix),
`/home/qiqi/.pier/artifacts/2026-12-20-orca-reference.md` (Orca v1.4.279), avibe `~/code/ref/avibe` at `d6297dbe5`.
Out of scope: `native/`, converting Pi transcripts, protocol translation, removing Pi.

## Goal

A session runs on one of three runtimes — `pi` (today), `claude` (Claude Agent SDK driving Claude Code), `codex`
(`codex app-server` over stdio JSON-RPC) — fixed at creation. Pi stays the default and keeps every session it has.
`core/`, `channels/`, `web/`, `tasks/` stay runtime-blind behind `AgentSession` / `AgentFactory`.

## Confirmed by the user

| # | Choice | Decision |
|---|---|---|
| C1 | Order | Claude and Codex in parallel: P0 runs every gate for both, one build phase carries both adapters |
| C2 | How a session picks its runtime | A model-menu row carries `runtime`; tiers and `--model` resolve to it |
| C3 | Credentials | Stored as today and never handed to a runtime: Pier is the runtime's provider, a loopback pass-through that swaps a per-session token for the real key (decided without waiting for G2) |
| C4 | Claude integration | `@anthropic-ai/claude-agent-sdk`, pinned, driving the `claude` installed on the machine; the SDK's bundled binary only when none is installed |
| C5 | MVP surface | Task-run sessions (lead, worker, review, goal) and web chat into them; main conversation and IM chats stay on Pi |
| C6 | P0 probes spend real requests on the configured providers | Yes, in private homes under scratch, a few dozen short turns |

## Standing instructions from the user (2026-12-20)

- When P0 is in: write its results here, settle what they leave open by this doc's recommendation, finalize and
  build, without asking again.
- The build is never merged into the main branch: it stops at a reviewed branch in this worktree, which the user
  tries by hand before deciding.

## Settled after P0 by this doc's recommendation (the user asleep, per the instruction above)

| # | Question P0 raised | Settled as |
|---|---|---|
| S1 | Claude's env scrub hides the token but forces permission mode `default`, needs `bwrap` and prefixes every Bash output with a bus error | Not set. A Claude tool shell inherits the session token and the loopback URL; Codex's `exclude` costs nothing and is set |
| S2 | Claude `priority: "now"` cuts the turn instead of steering it | Steer is `priority: "next"` |
| S3 | Claude Code has no working thinking-off | `off` and `minimal` clamp to `low` on a `claude` session, which reports `low` |
| S4 | Both harnesses leave a command running past its timeout or an interrupt | Abort and dispose kill it (§Inputs); a command a turn left behind on purpose lives, as `&` does under Pi |
| S5 | Per-turn token counts are live-only on both | Stored on the input's row at settle |
| S6 | A dead endpoint makes Codex retry without end | `features.unbounded_connection_retries = false`: the turn fails and says so |

## Binaries

- Claude: `pathToClaudeCodeExecutable` is the `claude` on the service's PATH; absent, the SDK's bundled binary;
  neither, a `claude` session is refused with that reason. The bundled binary is an optional dependency (324 MB):
  `npm install -g --omit=optional` skips it, and Pier's runtime tree has no other optional package it needs.
- Measured: the SDK with its peers is 73 MB, without them (`--omit=peer`) 5.4 MB, and it runs turns with `zod`
  and `@modelcontextprotocol/sdk` unresolvable.
- Codex: the `codex` on the service's PATH (0.179.0 here); absent, refused with that reason. No npm dependency.
- Both run in Pier's private homes whichever binary they are.
- The SDK is pinned in the lockfile, the installed CLIs are not: each session open logs the CLI's version, and a
  CLI older than the pair P0 passed on (Claude Code 2.1.353 with SDK 0.3.353, Codex 0.179.0) is refused.

## What the references do, and what Pier takes

| Topic | Orca | avibe | Pier |
|---|---|---|---|
| Claude transport | TS Agent SDK, streaming input, user's installed CLI | Python Agent SDK, long-lived client | Orca's (C4) |
| Codex transport | app-server, shared pool keyed by binary, env, skill roots | app-server per cwd, generations | app-server, one per instance |
| Per-session CLI identity on Codex | `shell_environment_policy.set.<KEY>` in the thread's `config` | the same key, plus `BASH_ENV` | the same key for `PIER_SESSION_ID` |
| Provider credentials | each CLI's own account home | "Model Hub": a local translating gateway (CLIProxyAPI) every backend points at, `ANTHROPIC_BASE_URL` + token, Codex `model_providers.*` + `env_key` | avibe's wiring onto a pass-through that translates nothing: a provider drives the runtime that speaks its wire API |
| System prompt | Claude preset + append; Codex `developerInstructions`, fixed at thread start | the same; one prompt registry for all backends | the same; one assembler |
| Skills | canonical tree linked into each harness's skill dirs, `skills/extraRoots/set` | own discovery and catalog in the prompt; native skills off (`skills: []`, `skills.include_instructions=false`) | avibe's: Pier's catalog in the prompt, native discovery off |
| Permissions | modes mapped per provider | `bypassPermissions`; `approvalPolicy: never` + `danger-full-access` | avibe's, the trust a Pi session has today |
| Delivery receipts | write / echo / turn / settle kept apart; unknown outcome never re-sent | `replay-user-messages` echo; `expectedTurnId` | Orca's states, on Pier's existing outbox |
| History | own SQLite journal | own message rows | the runtime's transcript, plus only what it cannot say |

Not taken: Orca's session host, journal, PTY/hook status path, process pool; avibe's gateway, failover, model
catalog overlay, 6.6k-line Claude agent. Both are evidence the two transports carry a full product, nothing more.

## Runtime selection (C2)

- `core/types.ts`: `AGENT_RUNTIMES = ["pi", "claude", "codex"]`; `AgentLaunchOptions.runtime?`, `SessionSummary.runtime?`,
  `RunModel.runtime?`; absent is `pi`. `ModelRef` stays `{provider, id}`: the provider is where credentials live,
  the runtime is which harness runs the loop.
- `settings.ts` `ModelMenuEntry.runtime?`; a row's identity becomes provider/id/thinking/runtime. Saving a row whose
  provider does not speak the runtime's wire API is refused with the provider's `api` named.
- `pier task run --model <tier|name>` resolves to a row, so the row's runtime rides as `launch.runtime`; a name that
  matches rows on two runtimes gets the existing "matches n of the menu" refusal, rows printed with ` @<runtime>`.
- A launch with no menu row (instance default, Console task form) is `pi`.
- A live session's model picker offers its own runtime's models; another runtime's is refused: `this session runs on
  <runtime> — start a new session`.
- A review round is a run, so `--review-model` may land on another runtime than the build: cross-runtime review
  needs no code of its own.

## Reusing Pier's provider information (C3)

Source of truth stays `models.json` providers and the `CredentialStore`; the Console's provider pane, probe, config
sync, `pier web` and the title model stay on Pi's `ModelRuntime`.

**Pier is the runtime's provider.** `agent/relay.ts` listens on `127.0.0.1:0` for the life of the process:

- A request carries a token Pier minted for one runtime process (`x-api-key` or `Authorization: Bearer`); the token
  names a Pier provider. Anything else is 401.
- Per request the relay asks the call `webContext` already makes (`getApiKeyAndHeaders`) for that provider's
  `{baseUrl, apiKey, headers}`, replaces the auth header, and forwards method, path, query, the other headers and
  the body to `baseUrl` + the path as sent — Claude Code sends `/v1/messages`, Codex `/responses`, the joins Pi's two
  clients make on the same stored URL; the response streams back unbuffered; a client disconnect aborts upstream.
- Bytes in, bytes out: no translation, no retry, no failover, no model rewrite. It logs method, path, model, status
  and ms, never a header or a body. An upstream failure is the runtime's error to report, and it does.
- A token dies with its runtime process; nothing is persisted.

| Runtime | Requires | What the runtime is given |
|---|---|---|
| `claude` | provider `api: anthropic-messages` | env `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`, `ANTHROPIC_AUTH_TOKEN=<token>`, `NO_PROXY=127.0.0.1,localhost`; `--model <id>`; `ANTHROPIC_DEFAULT_HAIKU_MODEL` = the `cheap` tier's pin on the same provider, else the session's model |
| `codex` | provider `api: openai-responses` | `$PIER_HOME/codex/config.toml` rendered at start from provider info: `[model_providers.pier-<id>]` `base_url = "http://127.0.0.1:<port>"` (bare), `env_key` naming the token, `wire_api = "responses"`, `requires_openai_auth = false`, `model_context_window` from `models.json`; `NO_PROXY` as above; `thread/start {model, modelProvider}` |

Measured through a pass-through of this shape (27 turns each): Claude Code calls `POST /v1/messages` once per
assistant message and nothing else — no small-model call with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`; Codex
calls `POST /responses` once per model step and nothing else. HTTP/1.1, no upgrade, first byte 1.6–3.4 s. Without
`NO_PROXY` an inherited `HTTP_PROXY` takes the loopback traffic and no request arrives. Codex's own headers
(`originator`, `session-id`, `x-codex-*`) travel upstream as sent.

What the relay buys over handing the key to the runtime: no dependence on two harnesses' env-scrub switches; a key
rotated in the Console holds from the next request; an OAuth-stored provider's refresh stays in Pier's store; one
place that sees every request a runtime makes (the count and model of background calls now, the true system prompt
for the inspector in P3).

- This instance qualifies today: `anthropic` (2 models, `anthropic-messages`) and `openai` (3 models,
  `openai-responses`), both on a custom `baseUrl`. `deepseek` (completions) stays Pi-only.
- Inherited `ANTHROPIC_*`, `CLAUDE_CODE_USE_*`, `OPENAI_*`, `CODEX_API_KEY` are blanked in the child env, never deleted:
  the SDK merges over `process.env` (avibe `build_claude_hub_env`).
- Private homes: `CLAUDE_CONFIG_DIR=$PIER_HOME/claude`, `CODEX_HOME=$PIER_HOME/codex`. The operator's own `~/.claude`
  and `~/.codex` are never read or written; Pier is the one writer of both, as it is of `$PIER_HOME/pi`.
- Thinking: Pier's seven levels map by table to Claude `effort` (`low`…`max`; S3) and Codex `effort` on
  `turn/start`, clamped to `ModelCapability.effort` as today. Claude `thinking: {type: "adaptive", display:
  "summarized"}`, without which thinking arrives as empty signed blocks.
- Never: a key on argv, in a log, in config sync; a Pi OAuth token handed to another client.

Limits:

| Limit | Handling |
|---|---|
| The session token in a tool shell | Codex: kept out by `shell_environment_policy.exclude = [<env_key>]` (never `include_only`, which drops `PIER_SESSION_ID`). Claude: inherited (S1). It reaches one provider, on loopback, while that runtime process lives, and never shows the real key; the token rides in a header, never in the URL, which every tool shell sees. `/proc/<parent>/environ` shows it on both |
| OAuth-stored providers (subscription logins) | The relay can serve them; not in this build — whether the upstream accepts that token from this client is unprobed, and it is the terms question of §Billing |
| Cross-protocol (a GPT model in Claude Code) | Refused. That is avibe's gateway; Pi already covers it |
| Codex's own idea of a model | It knows `gpt-6.2-sol` as a 500K window where `models.json` says 272K: `model_context_window` is always rendered. An id it does not know runs with a `warning` and the classic tool shape |
| Cache TTL (`setCacheRetention`) | Spawn-time by role on Claude (`ENABLE_PROMPT_CACHING_1H`, unverified), a no-op after; no equivalent on Codex |
| Compaction caps (100K main, 180K worker, 200K lead) | Claude: `CLAUDE_CODE_AUTO_COMPACT_WINDOW=<cap + 33000>` per process (100000 gave a 67,000 threshold; `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` and `CLAUDE_CODE_MAX_CONTEXT_TOKENS` change nothing). Codex: `model_auto_compact_token_limit` in the thread's `config` (compaction fired at 5000 from `config.toml`). `compactAt` is what the runtime reports, never Pier's arithmetic |
| Provider request probe, title, `pier web` | Unchanged, on Pi |

## Runtime boundary

- `agent/runtimes.ts`: `RuntimeFactory implements AgentFactory`, wired in `main.ts` where `PiAgentFactory` is.
  `create` goes by `opts.runtime`; `resume`, `find`, `readHistory`, `readSystemPrompt` by the session's row, a miss
  falling through to Pi; `list` and `search` merge. `ProviderManager` and `WebAuth` stay on `PiAgentFactory`.
- `agent/claude.ts` is the one file importing the Agent SDK; `agent/codex.ts` holds the JSON-RPC client and declares
  the dozen shapes it reads, validated at the boundary — no generated bindings, no Codex npm import.
- New table `runtime_sessions(id, runtime, native_id, cwd, name, title, created_at, modified_at, model, thinking,
  prompt)`: a row exists before the first prompt, so a seed-only session lists and resumes. `id` is a UUID Pier
  generates; Claude takes it as `sessionId` (`native_id` differs only after a fork), Codex returns its thread id
  from `thread/start`. A Codex thread is not on disk until its first turn (`no rollout found for thread id`), so a
  row with no settled turn opens with `thread/start`, never `thread/resume`.
- New table `runtime_inputs(session_id, input_id, origin, state, text, at, settled_at, tokens)`: what the runtime
  cannot say — a system input's typed origin, a display-only chat command, a prompt refused before the turn, and
  the `TurnMeta` of the turn an input opened (S5).
- No capability object. An operation a runtime lacks rejects with its reason on the event stream; a flag earns its
  place at the third branch.
- Seam wording: `AgentSession` is "core ↔ runtime"; `setCacheRetention` may be a no-op; `setThinkingLevel` takes
  effect on the next turn.
- AGENTS.md principle 3 becomes "only `agent/` imports a runtime SDK, one file per runtime". `agent/` ceiling
  3.2k → about 5.2k: two adapters (≤800 each), the factory, the relay (~200); the prompt assembler moves, it does not grow.

Process model: Claude — one child per live session, disposed on the router's idle eviction, reopened with
`resume`. Codex — one app-server per instance, threads multiplexed (two threads, two cwds, overlapping turns:
measured), notifications routed by `threadId`; a frame with no owner is logged and dropped, a server request with
no owner is declined. `initialize` sets `capabilities.experimentalApi: true`, which `thread/backgroundTerminals/*` needs.

## Identity

- Claude: `env.PIER_SESSION_ID` on the session's own process. The `pier` shim already prefers it over `PI_SESSION_ID`.
- Codex: `config["shell_environment_policy.set.PIER_SESSION_ID"]` on `thread/start` and on every `thread/resume`
  — a resume without it runs commands with the variable empty (Orca `codex-structured-thread-open.ts`, avibe
  `codex/agent.py` `_inject_caller_env_config`). Never in the app-server's global env.
- Measured on both: two concurrent sessions each read their own id, also after resume and after a steer.
- The env var routes identity; the socket's role checks (`tasks/operations.ts`) stay the boundary.

## System prompt

- The assembler leaves `pi.ts` for an SDK-free module: baseline (role, chat surface) → `SYSTEM.md` → role contract →
  `AGENTS.md` files (global, cwd chain) → `contextFiles` → Skills → cwd. The baseline's tool lines (`edit`, `write`,
  the `<cwd>` note) become a per-runtime block.
- Claude: `systemPrompt: {type: "preset", preset: "claude_code", append: <assembled>}`, `settingSources: []`,
  `strictMcpConfig`, auto-memory off, `permissionMode: "bypassPermissions"`. No `CLAUDE.md`, no project hooks, no
  user settings (measured: neither file's codeword reached the model, the `append` rules held in 6 of 6 turns).
  `disallowedTools: ["Agent", "ListAgents", "SendMessage", "Workflow", "TaskStop", "Skill", "CronCreate",
  "CronDelete", "CronList", "ScheduleWakeup", "EnterWorktree", "ExitWorktree"]` leaves `Bash, Edit, Monitor,
  NotebookEdit, Read, ReportFindings, ToolSearch, WebFetch, WebSearch, Write` and takes the first request from
  20.9K to 6.9K input tokens. `skills: []` alone leaves 16 bundled skills; disallowing `Skill` removes them.
- Codex: `developerInstructions: <assembled>`, sent after Codex's base instructions, which stay. In `config.toml`:
  `project_doc_max_bytes = 0` and no `$CODEX_HOME/AGENTS.md` (else the cwd's `AGENTS.md` is read twice),
  `agents.enabled = false`, `features.goals = false`, `features.sleep_tool = false`,
  `skills.include_instructions = false`. `approvalPolicy: "never"`, `sandbox: "danger-full-access"`: no
  server→client request arrived in any run. First request 8.5K input tokens.
- Codex's two ask-the-user tools have no off switch; a call surfaces as an `agentMessage` with `delivery:
  "async"`, rendered as assistant text.
- The full `config` is sent on every `thread/resume`: `skills.include_instructions` and the identity are not persisted.
- Fixed at session creation on both; a Console change reaches the next session. Pi rebuilds on every open — the
  one behavioural difference.
- `readSystemPrompt` returns the recorded `prompt` with its blocks and a first block naming the vendor part Pier
  cannot read.
- Off on both: the harness's own subagents, scheduling, worktrees, auto-memory, native goals. Delegation is `pier
  task`; memory is Pier's markers.
- Not Pier's to remove: Claude Code adds a git-attribution reminder (`Co-Authored-By`) to the first user message;
  both tool shells are `zsh -lc`, so the operator's login files run in every command.

## Skills

- Discovery stays Pi's loader (Pier's `skills/`, user and package skills, the off-list, a worker without
  `pier-tasks`), so the Console's package pane keeps one registry. Extensions remain Pi-only.
- New runtimes get the catalog as the prompt's Skills block — name, description, absolute `SKILL.md` path — and read
  the file with their own tool. Nothing is copied or linked into a harness directory.
- `/skill:<name>` is expanded by the adapter before the text is sent; `skills()` answers from the same list.

## Inputs, receipts, queue

| State | Claude | Codex |
|---|---|---|
| handed | written to the SDK input stream with a UUID Pier chose | `turn/start` / `turn/steer` sent with `clientUserMessageId` |
| confirmed | `--replay-user-messages` echo of that UUID, which arrives with the first byte of the request that consumed it | `item/started` `userMessage.clientId`; the RPC result carries no id |
| settled | the `result` whose `user_message_uuids` holds it | `turn/completed` of that turn |

- `pendingSystemInputs()` is handed-not-confirmed. An unknown outcome (EOF mid-write, timeout) is never re-sent: it
  is an `error` on the stream and the outbox's next sweep decides from history.
- Follow-ups are held by the adapter and sent as one batch at turn end; `clearQueue()` recalls them exactly.
- Steer: Claude `priority: "next"` — read after the running tool's result, answered in the same turn, one `result`
  (S2); Codex `turn/steer {expectedTurnId, clientUserMessageId}`, the same turn. A steer that loses the race to turn
  end (Codex `-32600` `no active turn to steer` / `expected active turn id`) becomes a prompt. A handed steer
  cannot be recalled.
- A killed child: Claude's iterator throws `terminated by signal`, with no echo and nothing in the transcript;
  Codex's next `thread/read` holds the turn as `interrupted` or not at all. Both are the unknown outcome above.
- A turn nobody asked for: Claude Code moves a Bash command that outlives its timeout to the background and, when
  it ends, runs a model request of its own — a `result` with `origin.kind: "task-notification"` and no
  `user_message_uuids`. It is a turn of its own on the event stream, never an answer to an input.
- A late item: Codex's `exec_command` returns after 10 s with the process alive, so `item/completed` may follow
  `turn/completed`; it updates that turn's item by id.
- `append` (a seed) is held and prefixed to the next prompt; a display-only chat command is a `runtime_inputs` row and
  never reaches the model.
- Abort, Claude: `interrupt()` kills the tool and ends the turn (`result` `error_during_execution`,
  `terminal_reason: "aborted_tools"`, 6 ms); the same query takes the next prompt. On a deadline Pier kills the
  process group it spawned — SIGKILL of the CLI alone orphans the tool's process tree.
- Abort, Codex: `turn/interrupt` ends the turn (`status: "interrupted"`) and leaves the command running, so
  `thread/backgroundTerminals/clean {threadId}` follows it, and runs at dispose.

## History and events

- Live: each adapter has one translator, native message → `SessionEventPayload`, the shape of `agent/events.ts`.
- Replay: the same translator family over the runtime's read API (`getSessionMessages`; `thread/turns/list
  {itemsView: "full"}` — the default view keeps only the first user message and the final answer), merged with
  `runtime_inputs` by input id. No second transcript, no parsing of rollout files.
- Measured equal to live on a fixture with text, a tool call, a steer and an interrupt, on both: the ids Pier
  sent, tool calls with their output, agent text; in a new process too. Live-only, and stored (S5): per-turn
  tokens. Live-only, and lost on replay: a Codex command that was interrupted before it completed.
- `thread/inject_items` adds context without a turn and never shows in a read: not used.
- After `kill -9` mid-tool Claude's `resume` works and adds a synthetic `tool_result` and an assistant row `No
  response requested.`; the turn replays as interrupted and that row is not a reply.
- Context is the last request's total, never a sum: Claude `getContextUsage({detail: "summary"})` (`"full"` costs
  25 `count_tokens` requests and is never called); Codex `tokenUsage.last.totalTokens`, its `modelContextWindow`
  95% of the configured window. Unknown is `null`.
- Rewind is `forkSession` + `resumeSessionAt` / `thread/fork`, the row's `native_id` moving; never `rewindFiles`.

## run / review / goal

`tasks/` uses `systemInput`, `pendingSystemInputs`, `subscribe`, `history`, `contextUsage`, `model`,
`thinkingLevel`, `state`, `abort`, `dispose`, `setCacheRetention` and the factory's `availableModels`, nothing
else; no change there. A run's result is the turn's final text, `earlier`
feeds the markers, `Verdict` is parsed from text. `--session` reuse resumes by id on the row's runtime. The
dispatcher's dispatch-ends-turn has no verified equivalent, which is why the main conversation stays on Pi (P4).

## Billing and authorization

- The relay sends the operator's own provider key to the endpoint Pi already sends it to. No subscription login, no token
  taken from another client's store, no telemetry or auto-update traffic from the private homes.
- Cost per turn rises by the harness's own prompt and tool schemas: 6.9K input tokens on Claude Code and 8.5K on
  Codex before Pier's prompt and the first user word, with the configurations above. The same task on Pi was not
  measured.
- A subscription login (C3's alternative) is the operator's own account on their own machine; exposing it to other
  people through IM is a terms question Pier does not answer — opt-in, per instance, with that sentence shown.
- New install weight: the SDK (5.4 MB) and its peers `zod` and `@modelcontextprotocol/sdk` (pulls `express`,
  `hono`, `cors`; 73 MB together), which Pier never imports and the SDK runs without; the 324 MB binary only
  without `--omit=optional` (§Binaries).

## P0 results

Run 2026-12-20 on Claude Code 2.1.353 with SDK 0.3.353 and Codex 0.179.0, every model turn through a throwaway
pass-through holding the key (27 turns each, `claude-opus-5-5` and `gpt-6.2-sol`). Reports, scripts and logs:
`/home/qiqi/.pier/workspace/scratch/p0-claude/RESULTS.md`, `/home/qiqi/.pier/workspace/scratch/p0-codex/RESULTS.md`.
A runtime that failed G1–G4 would not ship; neither did.

| Gate | Claude | Codex |
|---|---|---|
| G1 identity | pass | pass, `config` re-sent on resume |
| G2 relay | pass with `NO_PROXY`; the token is inherited by tool shells (S1) | pass with `NO_PROXY`; the token is excluded from tool shells |
| G3 receipts | pass; steer is `next`, not `now` (S2) | pass |
| G4 abort, resume | pass, also after `kill -9` | pass, also after `kill -9`; interrupt needs the terminal clean (S4) |
| G5 prompt | pass; the disallow list of §System prompt | pass; ask-the-user tools stay |
| G6 cost, context | pass; thinking-off fails (S3); a compaction firing not run | pass; compaction fired; the default limit not read |
| G7 replay | pass | pass, bar an interrupted command |

G5's "a worker refuses to delegate" and G6's comparison with Pi were not run.

## Build verifies first

Claims this design leans on that P0 did not run; each is a check before the code that depends on it.

| Claim | If it fails |
|---|---|
| The relay reaches Pier's stored `baseUrl` with the paths as sent (P0's URL came from the vault and ended in `/v1`) | The relay joins per `api`, as Pi's client for it does |
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` makes a timed-out Bash command end instead of moving to the background | `TaskStop` leaves the disallow list; the self-started turn stays as §Inputs has it |
| A compaction fires at `CLAUDE_CODE_AUTO_COMPACT_WINDOW`'s threshold; `model_auto_compact_token_limit` is honoured in a thread's `config` | `compactAt` reports the runtime's own threshold; the lowest role cap goes in `config.toml` |
| `skills.include_instructions = false` in `config.toml` survives a resume | `skills.bundled.enabled = false` |
| Killing the process group stops a Claude tool's process tree | The tool's pids are found under the child and killed one by one, each a pid Pier's child spawned |
| `getSessionMessages` reads Pier's private home without `CLAUDE_CONFIG_DIR` in Pier's own environment, which every tool shell inherits | It is set in Pier's process and unset in the shells Pier builds |
| `settings: {includeCoAuthoredBy: false}` removes the attribution reminder | It stays, listed as a limit |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ENABLE_PROMPT_CACHING_1H`, Codex `effort` below `low` | The row's own model; no cache-TTL switch; clamp to `low` |
| A worker on each runtime refuses to delegate; tokens per turn against the same task on Pi | Reported to the user with the build, not fixed silently |

## Phases

This build is P1 and P2, on branch `runtime-swap`, reviewed and left unmerged (§Standing instructions). P3 and P4
each need the user's go.

| Phase | Scope | Days |
|---|---|---:|
| P0 | Gates G1–G7 for both runtimes | done |
| P1 | Seam fields, `RuntimeFactory`, tables, `agent/relay.ts`, assembler move; menu row `runtime` (settings + CLI, no new UI) | 5–7 |
| P2 | `agent/claude.ts` and `agent/codex.ts` side by side, each in its own file on P1's seam: task-run sessions and web chat into them | 10–15 |
| P3 | Chat parity: IM and web chats on a runtime, rewind, in-session model change, FTS search, stop-and-resume ledger, Console (runtime on menu rows, provider compatibility, inspector wording) with screenshots | 6–9 |
| P4 | Main conversation on a runtime: dispatch-ends-turn, rotation by context, markers; only if wanted | separate design |

P2 limits, stated in the UI where they bite: no rewind, no in-session model change, no cache-TTL switch, sessions
not in `pier search` until P3, prompt inspector shows Pier's part only.

## Read, not run

From the SDK's types and Codex's generated bindings only, none of it in this build's path except the first:
`spawnClaudeCodeProcess` (the process group of §Inputs), `forkSession` + `resumeSessionAt` and `thread/fork`
(rewind, P3), the env blanking rule (avibe's source).

## Build state

Lead run `8761sm6az6713erx`. Workers never edit this file; the lead does. Probe scripts and logs:
`/home/qiqi/.pier/workspace/scratch/p1-verify/`.

| Step | State |
|---|---|
| Verify 1, relay join | pass 2026-12-21: stored `baseUrl` is `https://sub2api.bigmove.cc` for both providers; `POST <baseUrl>/v1/messages` (`x-api-key` and `Bearer`) and `POST <baseUrl>/responses` each 200. The relay forwards the path as sent |
| Verify, Codex | done 2026-12-21, `p1-verify/codex/RESULT.md`; the adapter's frame reference is `p1-verify/codex/shapes.md` (46 live samples). See §Verified, Codex |
| Verify, Claude | done 2026-12-21, `p1-verify/claude/RESULT.md`; the adapter's message reference is `p1-verify/claude/shapes.md` (14 live samples). See §Verified, Claude |
| Verify 9 | done, §Verify 9 |
| P1 | done: integrated at `9e768cf0` (8 commits, rebased from `runtime-swap-p1`), review clean after 2 rounds (goal `rgpxrbkgzxsjgp3h`). Contract: `src/agent/runtimes.ts` `RuntimeAdapter`, `AdapterLaunch`, `RuntimeContext`, `REGISTRY` |
| P2, Claude | integrated (`src/agent/claude.ts`, 799 lines; goal `kpw2vzazeg1mzwgs` review clean after 1 round); live proof 7 of 7 in `/home/qiqi/.pier/workspace/scratch/p2-live/claude/live.log`; result and review: `p1-verify/p2-claude-result.md`, `p1-verify/p2-claude-review.md`. Worktree `/home/qiqi/code/dev/pier/.git.runtime-swap-claude` |
| P2, Codex | integrated (`src/agent/codex.ts` 720 lines, `src/agent/codex-wire.ts` 390); live proof 13 of 13 in `/home/qiqi/.pier/workspace/scratch/p2-live/codex/live-run.log`; its goal `w0x0h888nxmsy159` stopped on a question before any review, so the integrated review is its first. Result: `p1-verify/p2-codex-result.md`. Worktree `/home/qiqi/code/dev/pier/.git.runtime-swap-codex` |
| Integrated | both adapters on `runtime-swap`; gates green there: check 0, lint 0, `Tests 2661 passed`; `agent/` 5908 against a 4.0k row, raised by the fix worker |
| After P2, before the review goal | lead: rebase + ff both, raise the `agent/` ceiling row, add the two modules to `docs/architecture.md`; one fix worker for P1 review 2's leftovers (`p1-verify/review2.md`: `listSessions` parses every prompt, IM pin list shows runtime rows, `docs/design/03-web-workbench.md` menu-row contract, clamp for built-in providers, relay `listen` rejection cached); then Verify 9. The fix worker also takes the Claude review's P2s (`dispose()` and `abort()` during startup, nested ternaries at 799/800 lines, `compactAt` fallback, `NaN` on a missing `pre_tokens`, replay split out of `claude.ts` as its own module) and one shared auto-title helper instead of a copy per adapter |
| Integration fixes | done at `5aa36ad6`: goal `v04vkbvcrjjstwr1` review clean after 1 round; `agent/` ceiling 6.1k; new modules `title.ts`, `claude-history.ts`. Result and review: `p1-verify/fix-result.md`, `p1-verify/fix-review.md` |
| End to end + Verify 9 | done: goal `t7f5hfnwnx7agzba`, `Goal: review clean at 7ef9234`. 11 cases × 2 runtimes pass on a private Pier (`/home/qiqi/.pier/workspace/scratch/e2e/`, home `pier-home`, log `pier.log`); one bug found and fixed (`7ef92341`). Result and review: `p1-verify/e2e-result.md`, `p1-verify/e2e-review.md` |
| Build | done, unmerged, for the user to try (§Trying it) |

## Verified, Codex

| Claim | Result | What the build does |
|---|---|---|
| `model_auto_compact_token_limit` in a thread's `config` | pass, per thread; not persisted across a resume | Sent on `thread/start` and every `thread/resume`, with the identity. A compaction is an `item/started`/`item/completed` `contextCompaction` |
| `skills.include_instructions = false` survives a resume | pass, same and new app-server | `config.toml` only |
| `effort` below `low` | fail: upstream 400 `unsupported_value` on `none` and `minimal` | `off` and `minimal` clamp to `low`; `low`…`max` sent as named, on every `turn/start`; never `ultra` |
| `features.unbounded_connection_retries = false` | pass: 5 reconnects, the turn `failed` about 25 s after the first refused request | Retry counts left at their defaults; S6 reads "fails after about 25 s" |
| `item/completed` after `turn/completed` | pass, also for the command `thread/backgroundTerminals/clean` kills (`failed`, exit 143) | Updates that turn's item by id |

Corrections to the sections above:

- `model_context_window` is a top-level key, not a `[model_providers.*]` one. One `config.toml` serves every model, so
  the adapter sends it in the thread's `config`; the Codex worker verifies that first, and if it fails the top-level
  key carries the smallest window of the menu's Codex rows.
- An ask-the-user `agentMessage` (`delivery: "async"`) carries `phase: "final_answer"` and the turn goes on: a turn
  settles on `turn/completed`, never on `phase`.
- `thread/resume` emits a `deprecationNotice` (`excludeTurns`): logged, not an error.
- Reasoning deltas were never seen on `gpt-6.2-sol`; their method names come from the schema only.

## Verified, Claude

| Claim | Result | What the build does |
|---|---|---|
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` | pass: exit 143, pids dead, no `task-notification` | Set. `TaskStop` stays disallowed; a `task-notification` result, should one arrive, is still a turn of its own |
| Compaction at `CLAUDE_CODE_AUTO_COMPACT_WINDOW` − 33000 | pass (`compact_boundary`, `pre_tokens`/`post_tokens`); a window under 100000 is clamped to it without a message | Set per role; `compactAt` is `getContextUsage`'s `autoCompactThreshold` |
| Killing the process group stops the tool's tree | fail: the tool shell is in its own session (`setsid`) and survives, reparented | Before killing the CLI, Pier reads the child's descendants from `/proc`, then kills each and the CLI — every one a pid under the child Pier spawned |
| `getSessionMessages` without `CLAUDE_CONFIG_DIR` in Pier's env | fail as worded: no per-call directory option | The read-only `sessionStore` option, per call, over the private home's files; Pier's own environment never carries the variable |
| `includeCoAuthoredBy: false` | pass; deprecated, `attribution: false` does the same | `settings: {attribution: false}`; the reminder is gone, §System prompt's "not Pier's to remove" no longer lists it |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | unmeasured: no small-model request was ever made | Set to the session's own model; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` set |
| `ENABLE_PROMPT_CACHING_1H=1` | pass: `ttl: "1h"`, `ephemeral_1h_input_tokens` | Set at spawn by role, where Pi's retention is long |

Corrections to the sections above:

- The relay also carries `POST /v1/messages/count_tokens` (a `Read` of a large file) on the session token; a `HEAD
  /api/hello` with no token gets the relay's 401 and nothing depends on it.
- `getSessionMessages` on a compacted session returns only what follows the compaction point. The Claude worker
  checks first whether the `sessionStore` read gives the rows before it; if not, replay opens with a `compacted`
  marker and the earlier turns are a stated P2 limit.
- A Claude tool shell inherits `CLAUDE_CONFIG_DIR` naming Pier's private home: a `claude` started inside a tool shell
  uses that home. A limit, beside S1.

## Decided during the build

- `runtime_inputs` has an `error` column and the states `held`, `carried`, `shown` beside handed/confirmed/settled.
- A P2 worker adds `src/agent/<runtime>.ts`, its test and one `REGISTRY` line in `runtimes.ts`; the `agent/` ceiling
  row in AGENTS.md is raised once, by the lead, at integration.
- The Console's menu save carries a row's `runtime` through unchanged; setting it is a raw `PUT /api/settings` or
  config sync until P3.
- The relay picks the upstream auth header from the provider's wire API (`x-api-key` for `anthropic-messages`, `Bearer`
  otherwise, the provider's own `headers` winning), whichever the runtime presented.
- C5 is enforced where a launch originates (only a task run's menu row sets `launch.runtime`; neither chat pin list offers
  a runtime row); the factory's refusal of the main conversation is a backstop.

## P2 limits, Claude (as built)

- After a compaction the earlier turns do not replay: history opens with a plain system row saying so. `ChatTurn` has
  no compaction shape and Pi's replay renders none.
- `setCacheRetention` reaches the next CLI process only; `setModel` works within the session's provider only.
- A steer cannot be recalled. On replay a steered turn's pre-steer tool activity is its own assistant turn.
- The deadline kill finds tool processes through Linux `/proc`; elsewhere the failure is reported and tools may
  outlive the CLI. It ran in hermetic tests only: live, `interrupt()` stopped the tool tree itself.
- `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` is how auto-memory is off. `ANTHROPIC_DEFAULT_HAIKU_MODEL` is the `cheap` pin on
  the provider, else the session's model.
- With the compact window set, `getContextUsage` reports that window as `maxTokens`: the context window comes from
  the catalog.
- Install: 81 lockfile packages, about 346 MB with the optional linux-x64 binary (310 MB) and the unused peers.

Open for the user, not decided by the build: text a user types goes to the CLI as typed, so `/clear`, `/model` and
the like run as Claude Code's own commands, unseen by Pier.

## P2 limits, Codex (as built)

- Rewind and a model change are refused; `setCacheRetention` does nothing.
- A command interrupted before it completed is not in the replay.
- Every approval or user-input request from Codex is declined.
- Dispose during a running turn waits up to 10 s for the interrupted turn.
- This provider sends empty reasoning summaries: no thinking shows.
- `thread/turns/list` is newest-first by default; the adapter sends `sortDirection: "asc"`. `thread/resume` emits the
  stored `thread/tokenUsage/updated` under an older turn id before its answer: only `turn/started` adopts a turn id.
- Fake transport only, never live: a killed app-server, a steer losing the race, compaction, stderr redaction.

## Limits as built, both runtimes

- Cache TTL: a later change is said once per open of the session, as an `error` event, on Claude; Codex says it has
  no switch. `setCacheRetention` may
  decline, saying so.
- Model change: Claude within its provider; another provider or runtime is refused with its reason; Codex keeps the
  model it started with.
- A search scoped only to runtime sessions is refused, not empty; a mixed or unscoped search leaves them out.
- Codex puts a plugins checkout (122 MB, `.tmp/plugins`) in the private `CODEX_HOME` on first start; whether that is
  a network fetch outside the relay was not observed. §Billing's "no auto-update traffic" is unproven for Codex.
- `config.toml` renders every `openai-responses` provider Pi knows, each with a relay token, not only those a menu
  row uses.
- A task run's session is not a row of `GET /api/sessions`; it reads by id and through `pier task runs`.
- The factory's C5 refusal has no live path to it: no surface offers or accepts a runtime row outside a task run.

## Verify 9

- A worker told to delegate, on both runtimes: the model ran `pier task run` and the socket refused it (`a worker's
  session never launches a run`). Neither model refused on its own.
- The same task (read two files, answer one line), context at its peak: `claude-opus-5-5` 4518 on pi, 8982 on
  claude; `gpt-6.2-sol` 2435 on pi, 10270 on codex. About 2× and 4× Pi's input, mostly cached after the first call.

## Trying it

A private instance beside the live one; providers are `kind: "builtin"` with an endpoint override.

```bash
E2E=~/.pier/workspace/scratch/e2e; REPO=~/code/dev/pier.runtime-swap
cd $REPO && npm run build
env -u PIER_SESSION_ID PIER_HOME=$E2E/pier-home PORT=3199 HOST=127.0.0.1 \
  setsid nohup node dist/main.js >>$E2E/pier.log 2>&1 & echo $! > $E2E/pid
PIER_HOME=$E2E/pier-home node dist/cli.js login
kill "$(cat $E2E/pid)"
```

## Left open

- Unfixed minor findings of the last review: `p1-verify/e2e-review.md` (the cache statement is still an `error`
  event; `core/search.ts` assignment inside an object literal; the note's "until P3" wording; `skills/pier-search`'s
  `--json` shape; the two adapters refuse on different surfaces).
- For the user: typed slash commands reach Claude Code as its own commands; the 68 MB of unused SDK peers.

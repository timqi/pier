# Changelog

## 1.10.0

### Changed

- Files: on phones, the file list and preview have separate screens. Back returns to the list, and the preview has a download button.
- Web: an item's menu shows its status and opens the run list, where each row opens that run's session. The item view keeps the conversation history.
- Tasks: launching a run for an item clears its `waiting on you` stage.
- Tools: Pier installs and verifies its five managed tools (`rtk`, `rg`, `fd`, `wt`, `jq`) directly. Sync removes `ubix` and reports unrecognized binaries without deleting them. Custom tool management is removed.

## 1.6.0

### Added

- Files: an HTML file has a Preview/Source switch; Preview shows the page in a sandbox that runs no script and loads nothing from the network.
- Web: an open item's row has one ⋯ menu, also on right click, in the status panel and the sidebar alike — Item view, Mark done and Stop…; Stop cancels every queued or running run of the item's tree after a confirm.

### Changed

- Dependencies: update Pi to 1.6.1 and drop the undici override, since Pi now ships a patched undici.

## 1.5.0

### Added

- Console: Settings › Instance › Voice input picks the recognizer — Doubao, Qwen or Off; Off hides the composer's voice switch. It replaces the `PIER_VOICE` environment variable.
- Web: an open item's row counts its whole run tree — a lead, its workers and their handoffs — and its view lists every run with its state and session; the chain's ledger shows a lead's workers while they run.
- Tasks: a lead's reply ending on a `Notify:` line calls its supervisor back, inside or outside a run; a build lead flags a looping review's direction question in its report.

### Fixed

- Database: on SQLite 3.54 (Node 24.22.3 and later) migration 35 stored each platform's chat list as a JSON string; schema 44 turns it back into the array.
- Web: a recognizer that refuses its key now says why — `voice input: Doubao connection failed: HTTP 401 {"error":"Invalid X-Api-Key"}` instead of a bare "connection failed".
- Tasks: an item naming a lead's worker belongs to its lead, so the lead no longer shows as a second row.

### Changed

- Web: voice input is a mode. The switch beside Send turns the draft's row into a `Hold to talk` bar: hold and speak, release to keep the text in the draft, slide up to cancel; a tap listens hands-free until the next tap. While you speak, the composer expands into a panel that shows the draft in large type and follows your words to the end; takes add up in the same draft, a tap edits it between takes, and once sent it is one row again. Nothing is sent until you send it. The mode is remembered per browser.
- Web: a build lead's and a worker's session is transcript-only — no composer, Stop or edit; steer them through the head.

## 1.4.4

### Fixed

- Web: retry reads quietly when Safari wakes before the network is ready, and reconnect the workspace and reload the selected session when the page becomes visible or comes back online.

## 1.3.2

### Fixed

- Web: retry a read the network dropped (Safari's "Load failed") once before reporting a failure, and name which read failed instead of a bare TypeError.

## 1.3.1

### Fixed

- Web: remove the open-item row's arrow so selecting an item no longer shifts the list.
- Web: retry a read interrupted by its deadline once before reporting a failure, avoiding a spurious AbortError on wake.

## 1.3.0

### Added

- Web: voice input. The mic beside Send dictates into the draft as you speak — Pier relays the audio to the recognition service, nothing is sent until you send it; × or Esc cancels and removes the dictated text. Shown only when the instance has a recognition key (`DASHSCOPE_API_KEY` in the vault).

### Changed

- Web: an open item is titled by its problem in the sidebar, status panel and bar, the same name as its topic tag; its runs' name is the tooltip. A row that opens a child session wears ↗, and a chain row with a running item shows a dot.
- Web: Close on an open item waits five seconds behind an in-place Undo before it is sent; leaving or hiding the page sends it at once.
- Web: on touch, every control — bar, composer, chips, menus, Settings, sheets — is a 44px target, and menus hide their keyboard shortcuts.
- Web: the interface's type is six sizes, muted text at 4.5:1 contrast; the floating ⌂ and ↓ are named in English.
- Web: a running worker's session opens its live steps; a tool row previews its arguments' values, not their JSON; a thinking row is cut on a word.
- Web: on a phone the item view has one way back, the chip row scrolls sideways on one line, and the chain list and status sheets have a title and close button.

### Fixed

- Web: switching chains and back keeps your scroll position.
- Web: Settings marks and scrolls to the open tab; Models aligns provider rows; a disabled select looks disabled.
- Web: Files shows chain folders by name and lists `memory` newest first; Tasks shows a last run's age as an age.
- Web: a single-run item no longer shows its age twice.

## 1.2.0

### Changed

- Chains are always on: the "Chain mode" switch is gone from the ⋯ menu, and `/chain new` no longer turns anything on. An instance that never turned it on now titles the conversation by its chain (`Main`) and, from 64rem, shows the sidebar with Chains and Items — ⌘B hides it and remembers. The seed lists `## Chains` only while two or more chains are active.
- `GET /api/continuous/items/:problem/turns`, the item route without a chain, is gone; `/items/:chain/:problem/turns` stays.
- System prompt: ordered general to specific — Pier's baseline with the chat surface, `SYSTEM.md`, then the role contract, then the project's `AGENTS.md`; Pier's instructions no longer pose as `<pier>/…` project files. A worker's carries no chat surface, only the reply-language rule and the instance's facts. A session opened before the upgrade resends its prompt once.
- Chains have a charter: `chains/<id>/AGENTS.md` under `home`, the user's standing instructions for one chain — its focus, default repo, skills and models — in its main session's system prompt from the next session. Web: Charter… in the conversation's ⋯ menu, a chain row's ⋯ and an empty chain's pane edits it (up to 4000 characters); in IM, ask Pier to change it.
- Web: the System prompt dialog labels the role (`Role · dispatcher`, `Role · lead · build`, …) and lists its blocks in a row that jumps to each.

### Upgrade

- The database migrates to schema 43, deleting the switch's setting; no chain is archived or restored — one archived by turning the switch off stays under `Archived · N`.
- A web UI still open from before the update gets an error from its Chain mode entry; reload it.
- Downgrading means restoring the pre-update backup from `db/backups/`: an older Pier refuses a database at this schema.

## 1.1.0

### Changed

- Web: short conversation heads include the two preceding sessions when opened or after a rotation.
- Open items: related messages reuse their existing item, with names and stages updated as the work changes.

### Fixed

- Web: refresh open items when returning to a tab, prevent stale reads from overwriting newer state, and keep topics scoped to the chain on screen.
- Open items: preserve tracking across compaction and tool calls, handle renamed items and run references consistently, and ignore unfinished markers in interrupted replies.
- Open items: keep items closed when the user closes them during a reply, and accept repeated completion of an already closed item.
- Tasks: give unmatched completions and stale open items a follow-up turn so the agent can reconcile them without waiting for another user message.

## 1.0.1

### Fixed

- Web: show a download-started note only when a download actually begins, without intercepting modified clicks.
- Tests: run the backup test in an isolated `PIER_HOME`.
- Dependencies: update Pi to 1.5.0 and `@hono/node-server` to 2.1.6, resolving the production npm audit findings.

## 1.0.0

### Added

- Chains: split the continuous conversation into named chains, each with its own head, open items and memory; manage chains on the web or in the home chat, search within a chain, and keep global notes separate from chain notes.
- Web: a chain-aware sidebar and routes, with chain switching and management, item status, session context and a command palette adapted to desktop and mobile.
- Open items: close an item from chat with `/done` or from the status panel; item age and live task elapsed time are visible where work is tracked.

### Changed

- Workbench: a flatter, more consistent layout with a docked sidebar, clearer session and chain navigation, and keyboard and focus behavior that follows the active surface.
- Home chat and status: status is chain-specific and refreshed on demand; busy and quiet conversations show their state, and status cards track open items in place.
- Commands and task reporting: `/chain` and `/done` match names naturally; `/new`, `/stop`, idle detection and task cancellation report their effects across the session and its launched runs.
- Instance identity: the web manifest, shell tab and sidebar use the instance label, with host validation at the web boundary.

### Fixed

- Keep chain, item and session views aligned with the active chain and live event stream, including links to older items and changes made on another surface.
- Preserve focus and editing state across sidebar, drawer and item actions, including refusals and closing the last row.
- Report silent dispatches, late replies, failed reads and task outcomes instead of leaving the conversation or workbench appearing idle.


### Added

- Chains: Pier's conversation can be split by hand into named chains, each with its own head, open items and memory (`chains/<id>/`) beside the global `MEMORY.md` and `memory/`; the "Chain mode" switch (off by default) shows the list, and `/chain` lists, switches, creates, renames and archives on the web and in the home chat. `<note global>` writes the global notes, `<note>` the chain's.
- `pier search --in chain:<name>` searches one chain; without `--in`, the caller's chain comes first and each hit is placed by its chain's name.

### Upgrade

- The migration puts every existing session and open item in one chain, `Main`; memory stays where it is and becomes the global layer, and nothing changes until chain mode is turned on.
- Downgrading means restoring the pre-update backup from `db/backups/`: an older Pier refuses a database at this schema.

## 0.6.0 — 2026-10-26

### Changed

- Native: a notification is titled by its instance, with its accent's dot and icon; its icon cache, sound and preset names follow their sources.

## 0.5.4 — 2026-10-23

### Changed

- Tasks: a clean goal is pending release, and stale open items are reported after a run finishes.
- Sessions: a new head seeded by a full rotation carries memory without repeating the previous subject.
- Web: follow session rotations without an extra paint, and continuous-chat commands no longer create optimistic turns.

## 0.5.3 — 2026-10-22

### Changed

- Web: a new turn replaces a head session gone from Pi; input-only sessions are written to disk, and replies keep their options while the item remains open.
- Web-started turns resume on the web.

## 0.5.2 — 2026-10-22

### Changed

- Open items: `<done>` can match a prefix of an open item's key; an unmatched `<done>` is reported to the main session and shown in `/status`.
- Prompts separate the `<done>` tag from its text with an em dash.

## 0.5.1 — 2026-10-22

### Changed

- Notifications: a finished turn counts as seen only while the window holds focus, so a visible window behind another app still gets its push; the push waits 3 seconds for the turn to be read, down from 6.
- Web: the transcript floats two buttons above the composer — back to the tail, dotted when a message lands, and back to the main conversation.
- Native: closing a local tab stops the Pier the shell spawned for it, a tab closed while its Pier starts stays closed, and notifications play the system sound once per session.

## 0.4.18 — 2026-10-12

### Changed

- Remove Pi codemode from worker sessions.
- Upgrade the Pi coding agent dependency to 1.3.0.

## 0.4.16 — 2026-10-11

### Changed

- Notifications: a session replies on the surface of its latest user message, including after eviction or rotation.
- Web: finished turns explain why a push was not sent; running indicators and the composer stay stable during interaction.

## 0.4.15 — 2026-10-09

### Upgrade notes

- The database migrates to schema 39, one-way; 0.4.14 refuses the upgraded database, so keep the backup Pier takes if you may roll back.
- Boards move out of Pier to Corkboard, a separate project installed as a Pi package (Console → Packages): Pier no longer serves `/boards/*`, `/p/*` or `/b/*` — an old link meets the login form — the Console has no Boards pane, and the `pier-boards` skill is gone; the stored Pages project settings are deleted on upgrade and a checkout's build no longer leaves `dist/boards/` behind; `~/.pier/boards` is left in place.

### Changed

- Tasks: a session is main only when it has no role and runs in the home; a run or saved definition from the continuous conversation resolves its cwd against `$PIER_HOME/workspace`, created if missing.
- Roles: a build lead builds in the design lead's worktree, on its branch; the design lead commits its doc before `Design final:` and leaves the worktree to the build lead.

## 0.4.13 — 2026-10-07

### Upgrade notes

- The database migrates to schema 38, one-way: it drops `item_receipts`; 0.4.12 refuses the upgraded database, so keep the backup Pier takes if you may roll back.

### Changed

- Upgrade the Pi coding agent dependency to 1.0.4.
- Workers run with Pi's `codemode` tool and its tool-call guidance, unless the `workerCodemode` setting reads `"0"` ([deploy.md](docs/deploy.md)); `pier task stats` counts each run's tool calls, a codemode script's included.
- A worker compacts at 180K and a lead at 200K; the role prompts share one vocabulary, a worker gets one step with one deliverable, and the head's notes keep decisions, preferences, external facts and owed steps.
- Tasks: a `--run` continuation of a compacted or near-full session, or one with `--fresh`, opens a new session briefed with the task, last report, branch and latest review; a concurrent `--run` is refused.
- Tasks: a review ranks a change not as simple as it can be P1 and code harder to read than it needs P2; the head sends a clean review's behaviour and readability P2s back to the branch before asking the merge.
- IM home chat: no reactions — the open items card is only edited, a design final re-posts it once after its root was edited, and a silent turn that settled a message says so; the startup sweep clears a leftover 👀 from a quiet chat; open items carry no web links.

## 0.4.12 — 2026-10-06

### Changed

- Tasks: review severity follows the reviewed repository's stated threat model; a clean review's P2/P3 list is filtered by the head instead of relayed verbatim.
- Tasks: the review runs the project's checks and installs without touching a tracked file, leaving the tree as found; a small or follow-up fix gets one review round, and `--rounds 0` on `--run` resumes plainly.
- Tasks: the head reruns the checks before merging past the reviewed sha or after `wt merge` reports `Rebased onto`.

## 0.4.11 — 2026-10-06

### Changed

- Tasks: only P0/P1 review findings earn another goal-loop round; P2/P3 are returned to the user as review findings and design suggestions.

## 0.4.9 — 2026-10-04

### Changed

- Code changes: a branch merges with `--no-squash`, its commits landing as they are; workers squash WIP and fixups before their run ends, a fix round folds into the commit it corrects, and a review flags a WIP or fixup commit.

## 0.4.8 — 2026-10-04

### Changed

- `/status` answers mid-turn instead of waiting for the turn to end; a retried model request is told once.
- IM status: `/status` posts the new card first and deletes the old one off the reply's path, about one platform write faster.

## 0.4.7 — 2026-10-03

### Changed

- Tasks: an `<open>` claims only runs from other items, so each run belongs to one open item.

## 0.4.6 — 2026-10-03

### Changed

- Open items: a design lead is an item only through the head's `<open>` naming its run, and `<done>` ends it; a design whose newest run did not succeed reads `stopped`, and the session list no longer marks designs as waiting to finalize.
- Open items: an item's second line says what you are needed for — `Needs you · <question>`, `Needs you · merge?`, `Needs you · decision: <reason>`, `Needs you · review cap reached · findings remain`, or `Needs you in the design session`; `Finalize design` is gone.
- Open items: rows have no Details; a row is one control that opens where its item happened (design session, the session it waits in, the head's topic, or its newest run's session).
- Open items keep creation order; an `<open>` that replaces an item keeps its place. `<done>` takes its key as `<open>` does, and a `<done>` naming no open item is logged.
- Web: from 80rem the session bar spans the full width, with the open items column below it.

## 0.4.5 — 2026-10-02

### Changed

- Upgrade the Pi coding agent dependency to 1.0.0.

## 0.4.0 — 2026-09-28

### Upgrade notes

- The database migrates to schema 34, one-way: it adds `turns_in_flight`; 0.3.1 refuses the upgraded database, so keep the backup Pier takes if you may roll back.
- `pier restart` is `systemctl --user restart --no-block pier`: no drain, no `SIGUSR2`. Off systemd, stop and start the process yourself.

### Changed

- Stop and resume: systemd owns every restart — `pier restart`, `systemctl --user restart|stop pier`, the updater, a crash or SIGKILL. A stop aborts running turns and exits in seconds; at boot each cut turn continues in its session and each agent run on its own row (same id, same callback), both opening with a restart note, and a queued run stays queued. What cannot resume is told in its chat, or ends `interrupted` ([13-stop-and-resume.md](docs/design/13-stop-and-resume.md)).
- The head continues a child whose result falls short of the stage's goal (`· until <condition>`), up to three times unless the user sets another cap, counting `· auto n/3` in the stage; at the cap it waits on the user.
- Dispatch and callback cards name the run's tier, model and reasoning; on the phone the badge is quiet text under the label.
- `pier task run --prompt`, each `--member` and `pier task save` with a prompt require `--model` — a tier (`hardest | balanced | cheap`) or a model on the operator's menu; the refusal prints the menu. A child no longer inherits the caller's live model. `--session`, `--run`, `--bash` and `--task-id` are unchanged.

### Added

- A run a session launched that ends interrupted, failed, or cancelled without the user asking is told in the home chat (`"<name>" ended <state> — <error>`), delivered through the restart ledger so an interruption reaches the chat once it reconnects; a failure or cancel whose result the head's callback note already shows posts nothing more ([11-im-conversation.md](docs/design/11-im-conversation.md#notifications)).
- A delegation prompt may carry `Approved: <step>` for a destructive step the user already approved (`Approved: pier restart`); the run takes it instead of stopping to ask, and the head and leads write that line when handing an approval down.
- A run's result ends with the final state it verified — the commit and the branch it is merged into, the ref pushed, the service's active-since — which the head trusts instead of re-checking; a lead's milestone does the same.
- `pier task runs --state <state>[,…] --since <n>m|h|d --limit <n>`: the ledger answers in-flight runs first, then the newest finished, at most 20 by default (was up to 200) within the last 24h unless `--since` says otherwise; a full page says so on stderr.
- `pier task stats [--days <n>]`: finished agent runs by launch tier, role and model, with each row's recent task names, so the operator can read whether dispatch follows the tier rule ([12-model-tiers.md](docs/design/12-model-tiers.md)).

### Fixed

- An open item's status reads the run store, not `pier task runs`' 24h window: a succeeded-but-unreleased item no longer turns `stopped` by age, and only `waiting on you` counts as needing the user.
- The status chip opens the panel whenever it has rows; a panel of only `wrapping up`, `stopped` or queued rows reads `K open`.
- A clipped run result keeps its head and its tail, so the verified final state and `Needs your decision` survive the cut; the omission line names `pier task recover` for the full text.
- Requests that arrive before the boot's vault unlock wait for it instead of failing with `secrets locked`.
- A lead's milestone and every restart resume carry the user's `lang=` stamp too.

- The head no longer drifts into English after an English callback: every callback and run message it receives opens with `[lang=<code>]`, the language its user last wrote in, read off the transcript so it survives a restart and carried on the seed across a rotation, and the contracts say the reply language is the most recent `lang=`, never the surrounding context's. Every user message carries `lang=<code>` in its header, not only a change of language, so a stamp said once is not outvoted by English context; `ok`, an emoji or a link carries the last one. The chat and the web do not show the stamp.

### Removed

- The in-process drain: `SIGUSR2`, its 5-minute deadline and the gates that refused work while draining.

## 0.3.1 — 2026-09-28

### Changed

- A task run takes reversible choices itself and stops only for a destructive or irreversible step — deleting what it did not create, force push, a migration, a deploy, a restart — or a question only its caller can answer; its result is the conclusion, then `Needs your decision` when something does.
- The head's seed lists only the previous head's runs that still need it — not succeeded or skipped ones, which `pier task runs` lists — under a heading that names what it shows and hides.

### Fixed

- `npm test` passes on a tree vite has not built: the shell cache test writes its own `index.html` when none exists.

## 0.3.0 — 2026-09-27

### Upgrade notes

- The database migrates to schema 33, one-way: it drops five columns nothing read (`session_state.cwd`, `session_state.project_sort`, `conversations.updated_at`, `restart_ledger.created_at`, `push_identity.created_at`); 0.2.0 refuses the upgraded database, so keep the backup Pier takes if you may roll back.

### Added

- Child threads: a design lead's question opens a thread in the home DM (Slack or Lark) bound to its session; replies there reach the lead, and the root is edited on final or failed.
- `pier search <q…> [--limit N] [--json]`: earlier sessions by what was said in them, over the CLI socket's `/search`; `skills/pier-search` documents it.

### Changed

- `pier search` cuts each hit's title to 30 characters, and its snippets (the palette's too) from the message with `<open>`, `<done>`, `<silent>` and the next-step buttons taken off, centered on the match.
- The head's seed cuts each part to its budget: `MEMORY.md` 12K chars, each day's notes 6K, the ledger 4K, the last exchanges 4K; notes and exchanges keep their end, headed by how many lines went and where they still are.
- Web status panel: one row per session, Waiting on you over In progress, each with a server-derived status tag (`waiting on you`, `wrapping up`, `running`, `queued`); `/status` groups its lines the same way. `GET /api/continuous/open` answers `{items: [{problem, stage, runs, status}], unlisted}`; design leads awaiting Finalize are items, not a `designs` list.

### Fixed

- A custom tool whose install failed shows the failure on its row instead of `error: null`.
- Reloading the web after a failed turn keeps the previous answer's next-step buttons.
- A message with more than 1000 path references checks them in slices instead of rendering every one plain.
- The open-items list reads the run ledger once for all leads, not once per lead.

### Removed

- `GET /api/continuous/status`: the panel draws rows from `/api/continuous/open`; `/status` in chat is unchanged.

## 0.2.0 — 2026-09-27

### Highlights

- Pier is one conversation: its current session, in `$PIER_HOME/home`, answers, remembers and delegates real work to task runs.
- Pier rotates its session by itself: after an idle hour or past 60K tokens the next message starts a fresh session, seeded with `MEMORY.md`, the open items, recent runs and the last exchanges.
- Open items: Pier keeps a list of what is in flight or waiting on you; `/status` shows it with no model call, on the web and in IM.
- Feature leads: `pier task run --role lead` runs a long-lived lead that delegates to workers and reports milestones only; `--design` makes it a design lead the user finalizes.
- One IM DM (Slack or Lark) can be the home chat: the conversation lives in the DM's main flow, with Web Push quiet while it does.
- The web is one bar and an In progress drawer in place of the rail.

### Added

- `$PIER_HOME/home` holds Pier's memory: `MEMORY.md` (one-line facts), `memory/YYYY-MM-DD.md` daily notes, and an optional `AGENTS.md`.
- Chat commands on every surface, typed `/word` or `%word` (Slack eats an unregistered `/`): `/status`, `/new`, `/stop`, `/skills`.
- `/skills` lists the session's skills; `/<prefix> <text>` runs the one skill whose name starts with the prefix, and an ambiguous prefix is refused with the candidates.
- `pier task runs`: the runs you launched (across the conversation's sessions), in flight or finished in the last 24h, as JSON.
- `pier task pause|resume|archive --task-id <id>` for saved definitions; `pier task list` now returns `nextRun` and `lastRun` per definition.
- `pier task run --role lead [--design]`: a lead may delegate to workers but never to another lead; a lead's result with a `Design final: <path>` line is reported to Pier.
- `pier task run --model <tier>` resolves `hardest`, `balanced` or `cheap` to the first pin with that tier; `--model ?` shows each pin's tier.
- `pier task save --callback-session none` files a definition whose results go nowhere.
- A `--run <id> --after` follow-up is visible while it waits: in the target's queue panel under the run's name, and as `N queued` on the sender's run card.
- Settings → Models: each pin carries a tier (hardest / balanced / cheap / none), one tier may have several pins, and one model may be pinned at several reasoning levels.
- Settings → Channels: a DM row's "This DM is the conversation" switch makes it the home chat; one home across both platforms.
- Settings → Tasks: every scheduled task with trigger, last and next run, a pause/resume switch, and its newest 20 runs with their logs.
- Settings → Boards: every board with its Public switch, Copy link and Delete.
- Web status panel, opened from the bar's status chip: what is running or queued, over the same open-items text `/status` gives.
- Web In progress drawer (⌘⇧P): the live sessions other than Pier's; a finished lead stays until viewed, and a design lead waiting on you keeps its row.
- Web Files dialog: one modal for Browse files, Settings → Agent's files and file references in chat; Markdown renders by default with a Rendered/Source switch, PDFs show inline.
- Web composer completes `/skill:<name>` from the session's own skills beside the chat commands.
- Earlier sessions of the conversation page in above the current one, read-only, with a divider naming why each rotation happened.
- Routes: `GET /api/continuous`, `GET /api/continuous/open`, `GET /api/continuous/status`, `POST /api/continuous/messages`, `POST /api/fs/exists`.
- The speaker header carries `lang=<code>` when the sender switches language, so the model replies in it.

### Changed

- The web opens on `#/conversation`; every other session is reached from the In progress drawer or ⌘K, and Settings is an overlay like Files.
- Each new session of Pier starts on Settings' default model and reasoning; set the default to your `balanced` pin.
- Compaction is decided per session: Pier's at 100K tokens, a lead's or worker's at 150K, any other at the instance setting.
- A session created by a delegated run is a worker for its whole life: it opens without the `pier-tasks` skill and `pier task` refuses it, even after its run ends.
- Callbacks and ownership follow the conversation: a result owed to any of its sessions reaches Pier's current session.
- `pier task save` without `--callback-session` now delivers results to the conversation (was: nowhere); a watch probe that did not match still posts nothing.
- A lead's turn no longer marks its session unread or sends Web Push; Pier reports it through its callback instead.
- Seeds, callbacks, delegations and run cards in the transcript fold to one line that opens to the card and names the other session; a failed run keeps its reason on the line.
- File references in a reply resolve against the writing session's cwd (then its callbacks' cwds), and only files that exist become links.
- Settings → Packages shows Tools as one source in the tree.
- IM `/s <text>` (or `%s <text>`) is the only spelling of the configure-first draft; a bare `s <text>` is now prose.
- The IM settings panel shows context used against the compaction point, as the web header does.
- A failed queue promotion now reports the error with the original text to the session, instead of holding the queue for acknowledgement.
- Config sync: a subscriber applies only a document of its own schema version (now 2) and pauses with an error naming both otherwise; while subscribed, the synced fields (model menu, defaults, synced files) refuse local edits with 409 and show as managed; there is no sync at boot.

### Removed

- The rail: its create, rename and reorder of sessions, the working-set ordering, and ⌘⇧[ / ⌘⇧] / ⌘⇧O; new work in a directory is something you ask Pier to delegate.
- The web ↔ IM handoff: the web's "Continue in…" and the IM panel's "Continue web session…" picker.
- The Automation and Boards Console views (task editor, global Runs, Activity), replaced by the lean Settings → Tasks and Settings → Boards tabs.
- Model pin notes; the tier field replaces them.
- The queue recovery panel and its acknowledgement flow.
- Routes: `POST /api/sessions` (create), `POST /api/sessions/:id/rename`, `POST /api/sessions/:id/compact`, `POST /api/sessions/:id/queue/recovery/:batchId/ack`, `POST /api/handoff`, `GET /api/handoff/targets`, `GET /api/activity`, `/api/task-runs*`, `GET /api/task-groups/:id`, `POST /api/tasks`, `GET|PATCH /api/tasks/:id`, `POST /api/tasks/:id/run`, `POST /api/tasks/:id/archive`.
- The `sessions` field of a board's `board.json`.

### Fixed

- A session's web pane no longer loses the turns a compaction summarized away.
- A prompt refused for want of a provider key stays in the conversation as one error row.
- An open-item marker whose text holds a code span is no longer dropped.
- The Files tree resolves paths rooted at `/`, and a malformed anchor escape no longer throws.
- Attachment PDFs open in their own tab again.
- On the phone, a long session title shrinks instead of pushing ⋯ onto its own line.
- A completion row is picked on pointer-up, so scrolling the list with a finger no longer fills it.
- An error takes back only the current tab's optimistic streaming state.

### Upgrade notes

- The database migrates to schema 32, one-way: it adds the `main_chain` and `open_items` tables and drops `session_state.sort`; 0.1.x refuses the upgraded database, so keep the backup Pier takes if you may roll back.
- The first message after the upgrade creates Pier's session in `$PIER_HOME/home`; existing sessions stay readable and reachable from ⌘K.
- Set Settings' default model (Pier's) and assign the `hardest`, `balanced` and `cheap` tiers in Settings → Models; `--model <tier>` refuses an unassigned tier.
- Config sync: upgrade the source and every subscriber together; a version mismatch pauses the subscription until the older side upgrades.
- Definitions saved before 0.2.0 keep their stored silent callback; `pier task save --task-id <id>` moves one to the conversation default.
- Slack and Lark users who typed `s <text>` now type `/s <text>` or `%s <text>`.
- To use IM as the conversation, turn on "This DM is the conversation" on one DM row in Settings → Channels; thread sessions opened earlier in that DM stay on the web only.

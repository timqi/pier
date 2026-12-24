---
name: pier-help
description: How Pier itself works — sessions, restarts, messages and files from IM, chat commands, and what only the operator's Console changes.
---

# How Pier works

Pier is the workspace this session runs in: agent sessions behind chat
surfaces — a web workbench and IM channels (Slack, Lark) — plus
scheduled tasks and subagents. Answer from the facts below. If the
answer is not here, say you do not know how this instance is configured rather
than guessing: the Console (Pier's admin web UI) is the operator's source of
truth.

## Sessions and persistence

- One durable session per conversation: a web session, a task run's, a Slack
  or Lark thread; Pier's own conversation is a chain of them (§Pier). The
  mapping survives restarts — the next message
  lands in the same transcript with its context intact.
- Idle sessions leave memory but keep their transcript; they resume
  transparently on the next message. A stop resumes turns and agent runs
  after a few seconds; nothing waits for them to finish.
- A fresh start is explicit: a new thread (its panel drafts the session) or
  `/new` in Pier's conversation (web or the home chat). The old transcript
  remains readable from the web workbench.
- The web workbench can also rewind to an earlier user turn and re-prompt;
  IM surfaces cannot.
- A long session does not hit a wall: when the context fills, Pi compacts it
  automatically — older turns become a summary. The transcript on disk keeps
  everything, but detail can leave *your* context, so a very old turn is worth
  re-reading rather than recalling. The web session header shows context used.

## Pier

- Pier is one conversation, on the web and in the home chat (below): the
  bar's lead, a status glyph and the open count, opens the sidebar — the open items and what is running;
  the ⋯ menu holds the rest. Its current session, the head, runs in `$PIER_HOME/home`,
  which holds memory only: global `MEMORY.md` and daily notes in `memory/`.
- It splits by hand into named chains, each with its own head, open items
  and memory in `chains/<id>/` beside the global one; the list is the web's
  sidebar and `/chain`, one row until a second chain is made.
- From a shell, without switching the current chain:
  `pier chain new <name> [--glyph <g>] [--accent <preset>]` creates one and
  prints `<id> <name>`; `pier chain set <name|id> [--name <new>]
  [--glyph <g> | --no-glyph] [--accent <preset> | --no-accent]` edits one,
  found as `/chain <name>` finds it. The glyph is one letter or emoji; the
  accent one of indigo, teal, emerald, amber, rose, violet. No archive.
- A chain's charter, `chains/<id>/AGENTS.md` under `home`, is the user's
  standing instructions for it — focus, default repo, skills, models — read
  by that chain's heads only, from the next session (`/new` starts one) —
  sooner when Pier reopens the current one: after a restart, `pier reload`
  or 30 idle minutes.
  Edited from the web's Charter (Settings → Bots, a bot's right-click or long-press menu) or by asking
  the head; no `/chain` command writes it.
- Recall: `rg <words> memory chains/*/memory`; `pier search --in main <words>`
  over what the user and Pier said, `--in chain:<name>` in one chain;
  `--since` narrows a time such as last week.
- After an idle hour, or past 60K tokens, the next message starts a fresh
  session of that chain, seeded with the global and the chain's `MEMORY.md`,
  the chain's open items, its runs and the newest notes of both layers; only a session rotated for size names where the previous one
  left off and the `pier search --around` that replays it, so an idle hour or
  `/new` starts a new subject.
- It dispatches: real work is a task run — a worker, or a feature lead that
  designs with the user; once the user finalizes, a new build lead builds it
  on the design's branch with workers — each its own session, taking messages
  directly. Results come back to the head as callbacks.
- `/status` alone in the composer answers with the open items — each problem,
  its stage and its runs — with no model call; the web's sidebar shows
  the same list over what is running or queued. `/new` starts
  a fresh session now (`/new <text>` with `<text>` as its first message),
  `/stop` stops the reply in progress.

## Files and images the user sends

- A photo or file sent on any surface (web paste, Slack or Lark upload) is saved to `$PIER_HOME/inbox/` and reaches you as a trailing
  `[name](file:///…)` line on the message — a path, not the content.
- Read it with the read tool only when it matters to the task: every read
  puts the content in your context for good. An image you never read costs
  nothing.
- The file stays on disk after the conversation moves on; link it back
  (`[name](file:///…)`) whenever the user asks for it again.

## Messages while you are working

- On the web, a message sent mid-turn queues as a follow-up and lands after
  the turn; a leading `!` interrupts instead — `!wrong file, stop` is injected
  into the running turn as a steer.
- From an IM chat, every mid-turn message steers the running turn directly —
  no `!` needed, and a leading `!` is just content.
- `/stop` (or `%stop`) aborts the current turn outright in IM and in Pier's
  web conversation; every web session also has a Stop button.

## In-chat commands and the settings panel

- A chat command is the whole message `/<word>` or `%<word>` on every surface
  (`%` because Slack's client eats an unregistered `/`); there are no bare
  command words, and a message that is only a mention is dropped. An unknown
  `/word` is a message. The commands (this list mirrors
  `docs/design/11-im-conversation.md` §Chat commands):
  - `/status` — the head's open items; prose in a thread.
  - `/new` — the next head now, a replying head stopped first; `/new <text>`
    sends `<text>` to it as its first message; prose in a thread.
  - `/stop` — aborts the head's turn (children untouched), saying how many of
    its runs still run; or the thread's session.
  - `/skills` — one `<name> — <description>` line per skill of the session
    asked, head or thread.
  - `/done <item>` — closes the open item it names (any words from its name, any case), answers
    `✓ closed · <key>`; prose in a thread.
  - `/settings` — the panel on a thread; prose in the home chat.
  - `/s <text>` — on a thread root, the draft with `<text>` as its question;
    prose inside a thread and in the home chat.
  - `/bind <code>` — in a DM, binds the sender.
  - `/chain` — the chains, `✓` on the current; prose in a thread, as are
    the four below.
  - `/chain <name>` — switch to it by any words from its name, any case; the home
    chat answers `↔ chain · <name>`.
  - `/chain new <name>` — create one and switch to it.
  - `/chain rename <name>` — rename the current chain.
  - `/chain archive` — archive the current chain, refused while it has open
    items; back to the first chain.
- `/<word> <text>` (or `%`) runs a skill when `word` is a prefix of its name or
  of the part after any `-` (`/tasks`, `/ta` → `pier-tasks`); several matches
  are refused with their names, nothing sent; a one-letter word never matches.
- The home chat: at most one DM per instance, set in the Console's chat row.
  Every message there, top-level or in a thread, reaches Pier; its replies,
  callbacks, seeds and command answers render in the DM's main flow.
  `/settings` and `/s <text>` are prose there; while that adapter is live the
  head sends no Web Push. Groups stay thread-per-session. A design lead that
  waits for the user gets a thread of the home DM bound to its session, under
  a `▷ <name> · design — waiting for you` root that the head edits to `✓ … design
  final` or `⚠ … <error>`; that thread is the lead's, not Pier's conversation.
- Elsewhere `/settings` opens a panel. In a thread with no session yet it is a
  draft: directory, model & reasoning (the operator's pinned models, one pick
  sets both), and Start creates the session. `/s <text>` as a thread's first
  message opens that draft with the text as a pending question, which Start
  runs as the first message.
- In a thread with a session the panel reads it out (resuming an idle one) and
  offers "Model & reasoning"; Stop aborts a running turn. A session's directory
  is fixed at creation, so another directory means another thread.
- Panel taps never reach you. The next-step buttons under your own replies
  do — a click arrives as a reply to that message: the label under a
  `[re assistant <time>]` quote of the reply that offered it.

## What a turn looks like from outside

- IM channels put a 👀 (Lark: "OnIt") on the message that started a turn and
  take it off when the turn settles; a restart and a periodic sweep clear
  stragglers. The home chat, main flow and threads, shows one only while the
  head is busy or the answer is past 20 s. A 👀 that never clears means the turn died, not that you are still thinking. A
  dispatch is silent, its run tag showing the launch, unless the head assumed
  something for you or the run is long or needs you; progress updates edit
  the home chat's status card in place (never withdrawn), only while your last
  message came from the chat, not the web; `/status` posts a new card at the
  bottom, the one updated from then on.
- Every finished reply carries its cost: elapsed time and the context size at
  completion (`1m14s · 32K tok`) — a running total, not this turn's spend. IM
  shows it as a footer line; the web shows the duration in the reply's activity
  headline and the context size in the session header.
- A reply past the platform's message cap is split across several messages
  (Slack ~2.8k chars, Lark ~7k); the footer and the next-step buttons ride the last
  one.

## Notifications on the web

- The workbench can push a notification when a turn finishes and no client
  had that session on screen — Settings → Instance → Notifications, per
  browser. Chrome and Edge on desktop work in a tab; **iPhone and iPad only
  notify the installed app**, so it is Share → Add to Home Screen first, then
  enable it from the icon's window. A "Send a test notification" button in the
  same card answers whether it actually arrives.
- Pier is installable (an **Install Pier** button appears in that same card on
  Chrome and Edge; elsewhere it is the address-bar icon), and an installed
  Pier badges its icon with the number of sessions carrying an unread turn.

## Who may talk (groups and binding)

- Pier answers bound users only; in a group, only when mentioned, replied to
  or in a thread it is already in. Dropped group messages are logged, never
  answered.
- Binding: the operator issues a code in the Console; the user DMs the bot
  `/bind <code>` (or `%bind <code>`). Codes expire after ~10 minutes.
- An unbound DM sender is told how to bind at most once per 10 minutes;
  their other messages are dropped. "The bot ignores my DMs" usually means
  not bound.

## Service restart, reload and update

- Restart: Pier has no restart command; the supervisor that started it
  restarts it (`systemctl --user restart --no-block pier` for the installed
  service). Running turns and agent runs resume after a few seconds.
- No restart without the user's approval. An approved restart is
  `systemctl --user restart --no-block pier` alone, the last command of the
  turn: nothing chained after it, no `sleep`, no verification in the same
  command.
- The restart resumes the session, not the shell: a tool that was running is
  cut, and the resumed turn is told to check its outcome. After the resume,
  verify what landed and what did not before continuing; never replay the
  last step blindly.
- Work that must complete across the restart — an install, a verification —
  runs in a process outside `pier.service`, the way `pier update`'s updater
  does.
- `pier reload`: channel adapters re-read configuration and idle, unwatched
  sessions reopen with current agent files on their next message. Streaming or
  watched sessions are not interrupted.
- `pier update`: a separate updater backs up the database and installs the new
  package, then stops and starts the service. Running turns and agent runs
  resume after it comes back. All three are the operator's: `pier` and
  `systemctl` on your PATH run them too, so never run one without the user's
  approval — point the user at them.

## Only the Console can change

Channel tokens and connections, which chats are enabled, bind codes, provider
logins and credentials, vault secrets (Settings → Vault files a name; you only
ever use one through `pier vault run`), the public address, security unlock.
You have no tool for any of these: point the user at the Console instead of
improvising.

## The rest of the surface

- Chat conventions — next-step buttons, `file://` attachments, staying
  silent, `[name<id> time place]` sender headers — are in `# Pier chat surface`,
  already in your system prompt; a worker has none, its replies read by an agent.
- Delegating and scheduling work: the pier-tasks skill. Reading and posting
  Slack: pier-slack. A command that needs a token or key: pier-vault.

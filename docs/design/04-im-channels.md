# IM Channels (living spec)

Platform adapters in front of Pi sessions: Slack and Lark (Feishu).
`docs/architecture.md` owns the rules; this file owns the *how*.

## What a channel provides

| Feature | Behaviour | Shared / adapter | Slack | Lark |
| --- | --- | --- | :-: | :-: |
| Session per conversation | One chat (or thread) is one persisted Pi session, stable across restarts | shared (`conversations.ts`) | ✅ | ✅ |
| Thread-per-request | A message in the parent chat opens a native thread and its own session; replies and commands stay put | shared policy, adapter creates the thread | ✅ | ✅ |
| Steer by default | Inbound joins the running turn rather than queueing behind it | shared (`mode: "steer"`) | ✅ | ✅ |
| Progress receipts | Every message that entered a turn wears 👀 until it settles, except in the home chat, main flow and threads, which wears it only while the head is busy or the answer is past 20 s ([11 §Status](11-im-conversation.md#status)); no intermediate reasoning is ever posted | shared ledger, adapter calls the reaction API | ✅ | ✅ |
| Turn footer | `45s · 32K tok` under each reply | shared (`formatTurnMeta`) | ✅ | ✅ |
| Next-step buttons | The agent's `[label]` row becomes buttons; a click sends the label as a reply to the message that offered it, in the web's quote (`withQuote`) | shared parse, adapter renders + feeds back | ✅ | ✅ |
| File attachments | Inbound files (images, documents) land in `$PIER_HOME/inbox/` and ride the prompt as `[name](file:///…)` lines (bytes: `core/inbox.ts`, grammar: `core/inbound-file.ts`); a failed or oversized download becomes an `[attachment lost: …]` line, never silence; the agent reads a file only when it chooses to | adapter (download after the gate) | ✅ | ✅ |
| Outbound attachments | A `file://` link in a reply is dead on anyone else's machine, so the file is uploaded to the platform and the link's label stays in the text; over the cap, missing or refused becomes an `[attachment lost: …]` line (shared: `channels/attach.ts`, upload per `*-api.ts`) | shared split/read/report, adapter uploads | ✅ | ✅ |
| System notes | Task delegation / callback / supervisor input is posted to the same thread before the turn it triggers; in the home main flow a delegation or a succeeded callback is the status card's instead, edited in place ([11 §Status](11-im-conversation.md#status)) | shared (`Channel.notify`) | ✅ | ✅ |
| Failure notices | Any error reaches the conversation, not just the web timeline | shared (`Router.report`) | ✅ | ✅ |
| Visible empty turns | A turn with no text still posts one muted line saying why | shared (`AgentReply.silence`), adapter renders | ✅ | ✅ |
| Speaker identity | `[name<id> time place]` above a message (`[name time platform]` where ids are opaque), only when it changes | shared (`core/identity.ts`), adapter resolves the name | ✅ | ✅ |
| Deliberate silence | `<silent>` sends no reply, so a group thread is bearable | shared (`splitReply`) | ✅ | ✅ |
| Stop | Abort the conversation's running turn | shared (`ChannelControl.abort` → `abortConversation`) | ✅ | ✅ |
| Bind | Redeem a Console-issued single-use code in a DM | shared | ✅ | ✅ |
| Permissions | Chat enable · bound senders only · addressed in groups | shared (`gate()`) | ✅ | ✅ |
| Per-chat launch config | cwd, model, reasoning level for the sessions a chat opens | shared (`launchFor`) | ✅ | ✅ |
| Console tab | One page per platform: token, defaults, bound users, discovered chats; autosaved, token masked | shared (`routes.ts`, `web/ui/channels.ts`) | ✅ | ✅ |
| Setup walkthrough | Hover help for getting a token and enabling threads | adapter copy, shared badge | ✅ | ✅ |
| Settings panel | In-chat panel: a thread without a session drafts one (cwd, pinned model & reasoning, a pending question) and Starts it; a thread with one reads it out, picks model & reasoning, stops | shared control, adapter renders | ✅ | ✅ |
| Agent access | An agent session reads/posts through the platform from a shell, with the token from the vault | `pier <platform>` subcommand (`slack-cli.ts`) + skill (`skills/pier-slack/`) | ✅ | —¹ |

✅ done · — not started · ¹ explicitly not wanted (operator decision, 2025)

Commands and their spelling: [11 §Chat commands](11-im-conversation.md#chat-commands).

### Deliberately not features

Re-adding any of these is a design decision, not a gap: backend / agent
selection in chat; message-visibility toggles; per-thread setting overrides;
admin / bind management from chat; webhook inbound; registered Slack slash
commands; posting in a channel's main flow, the home DM's aside
([11](11-im-conversation.md));
editing a live session's cwd (Pi fixes cwd at creation — a new directory is a
new thread); moving a session between threads.

## Layout

File list: `docs/architecture.md`; each file's header comment names its one
reason. Everything but the per-platform files (`<platform>.ts`, `-api`,
`-render`, `-panel`, and `-outbound` / `-directory` / `-thread` / `-cli` /
`-transcript` where present) is shared. A third adapter adds four or five files and touches only `runtime.ts`
(one entry in `ADAPTERS`) and the Console copy in `web/ui/channel-help.ts`.

Shared: `Gatekeeper`, `Chains` (a `catch` on every link, bounded drain),
`Dedup`, `chunkText` / `balanceFences`, the inbound attachment loop
(`core/inbox.ts`), `Receipts`, `chatOf`, `lines.ts`, and the panel state
machine in `panel.ts` — a platform supplies markup, one send/edit/delete and
one way to ask for a typed answer; `PanelView` is titled groups of lines plus
buttons. Kept apart: the renderers, the user-name memos, the `discovered` sets.

## The seam

`Channel` (`core/types.ts`; the method list is in `docs/architecture.md`):

- `send` is called on every `turn-end`, empty text included — the moment
  per-turn UI (reaction receipts) comes off.
- `notify(conversationId, {text, origin})` — origins: a persisted
  `system-input` (task delegation, callback, supervisor message) and
  `{kind:"error"}`. Sent *before* the turn it triggers; never rendered as an
  assistant turn; must not retire the receipts.
- `status(chatId, view)` — the home chat's status card, edited in place and
  never deleted ([11 §Status](11-im-conversation.md#status)); any other chat
  rejects, and failures inside are logged, never thrown.
- `stop()` must **drain in-flight work**: `runtime.reload()` starts a
  replacement immediately.
- `meta` (`TurnMeta`) renders as a footer via `formatTurnMeta()` from
  `core/reply.ts` (`45s · 32K tok`).

`Router` posts every error into the conversation as a `{kind:"error"}` note —
session errors, a rejected prompt, a failed delivery, and a model request Pi
is retrying (once per run, `model request failed (<reason>) — retrying`). Shared and automatic; an
adapter must not reimplement it. Notes are trimmed to 600 characters; a notify
that itself fails is reported to the hub once, never retried.

**Control that is not a prompt does not go through the seam.** `ChannelControl`
(`control.ts`): the chat's launch config, the bot-identity claim, `knows()`,
abort, `working()`, status, pins, set model / reasoning, start a new session,
recent directories, `isHome()`, a thread's skills — built in `main.ts`
(`createControl`) and handed to each adapter by `runtime.ts`. The seam keeps one inbound path (`onMessage`); add the
next control here.

## The in-chat panel

`/settings` opens it. `/s <text>` (`settingsDraft`, `commands.ts`) opens it
with the text as the *pending question*, only on a **thread root** — a Slack
message with no other `thread_ts`, a Lark message with no `root_id` — where
the session it drafts would be created
([11 §Chat commands](11-im-conversation.md#chat-commands)). The panel has two
states, decided by the thread's row (`ChannelControl.knows`).

- One message, edited in place.
- Panel buttons are `cfg:<action>[:<arg>]`, consumed by the panel; any other
  payload is a next-step label and *is* the message to send.
- Lists are paged and picked by **index** (payloads are size-capped).

**No session — a draft.** Line 1 `Starts in <cwd> · <model> · <reasoning>` is
what Start creates with: the draft over the chat defaults (`launchFor`), the
group suffixed `· chat defaults` while no pick changed it. Line 2, with a
question, `▸ <question>` cut at 80 characters. Buttons: Model & reasoning,
Directory…, Start, Close.

- Model & reasoning and Directory… set the draft and redraw; nothing is
  created. A typed path sets the draft's directory too (modal title
  `Directory`, submit `Set`).
- Start (`cfg:start`): `newSession(key, draft)` creates and binds, then the
  question goes to the router as the tapper's `InboundMessage` (`sender` the
  tapper, the 👀 on the card). The card settles on the session — the Session
  group, no button — and the panel state is released: `Started
  <id8> in <cwd>.` or `Started <id8> — running your question.` A row that
  appeared meanwhile (a message raced the tap) is not replaced: `This thread
  already has a session — send your question as a message.`
- **The card is the store.** Every button's value (Slack `value`, Lark
  `LarkActionValue.draft`) carries the draft `{cwd?, model?, thinking?, q?,
  dropped?}`; a tap whose in-memory state is gone (a restart) rebuilds it from
  the value and the card's own id (Slack `message.ts`, Lark
  `open_message_id`), then honours the tap on that card — an index pick's
  list is gone, so it prints "no longer listed". The Slack modal carries
  `{conversation, ts, draft}` in `private_metadata`; Lark's form-submit button
  carries no value, so a typed path after a restart keeps the card, not the
  earlier picks.
- A question whose **serialized draft** passes 1700 characters is not held
  (`dropped`; Slack caps a value at 2000 characters, Lark a card at 30 KB, and
  the draft rides eleven buttons — what a button carries is the JSON, escapes
  and the later cwd / model / reasoning included): line 2 says `Your question
  is too long to hold — send it again after Start.` and Start creates without
  it.
- `/s <text>` with attachments holds them with the question: the files are
  saved past the gate as usual and their marker lines ride the draft, so Start
  sends exactly what the user sent; the card shows `▸ <text> · N files`.
- A card that cannot be posted at all says so as plain text in the thread
  (`Could not open the panel: <reason>`). A Slack value that cannot be read
  redraws an empty draft with `Your earlier picks could not be read — pick
  again.`

**With a session.** The Session group: `<id8> · <state>` (`created, no
message yet` before the first turn), directory, model · reasoning, context.
Buttons: Model & reasoning / ⏹ Stop while streaming — nothing else: the
conversation is right above the card, a fresh session is a fresh thread. No Channel group: the Console owns the gates.

**Settling.** A tap that completes an operation — Start, a model pick on a
live session, Stop — redraws the card as the session now is, with
no buttons, and releases the panel; the card stays as a record and the next
`/settings` opens a fresh one. Draft picks are steps, not operations: they redraw
with the buttons.

- Opening it on an evicted session resumes that session (one Pi open,
  truthful values).
- A tap on a settled card — an old button after a redeploy — rebuilds the
  state, so an index pick answers "no longer listed" and the card is redrawn
  in place; nothing is posted.
- "Model & reasoning" (`cfg:pins:<page>`) lists the operator's pinned models
  (`settings.modelMenu`, read per tap through `ChannelControl.pins`), eight a
  page, each a numbered line `<id> · <level>` with
  ✓ on the pin matching the session's (or the draft's) model *and* level, and
  one button each (`cfg:pin:<i>`, labelled `<n> <id>` — a platform truncates a
  long label). A tap applies both (`setModel`, then `setThinking`) and the
  note reads `Model set to <id> · <level>.` Nothing pinned: `No pinned models
  — Settings → Models → Model menu.`; the catalog is the Console's, not a
  chat's.
- "Directory…" (`cfg:cwd`) lists up to six recent directories — the directory
  picker (`core/identity.ts` `projectCwds`: distinct cwds
  newest first, worktrees folded into their project), the directory the chat
  launches in first (`ChannelControl.recentDirs`) — as numbered full paths with one button each (`cfg:cwd:<i>`, label the last two segments),
  then "Type a path…" (`cfg:cwdtype`) and Back. A tap sets the draft's
  directory; a thread that has a session is refused with the sentence Start
  uses. The typed answer rejects a relative path. Slack: a modal. Prefer a
  modal wherever the platform has one.
- The Directory… list and the typed path are **draft-only**: a tap on a card whose
  thread gained a session since it was drawn is refused with the sentence Start
  uses, before the list opens.
- A session the panel creates has no transcript until its first reply, so
  its row carries the launch record ([Conversation identity](#conversation-identity)).

## Agent access: the platform from a shell

`pier slack <subcommand> …` (`channels/slack-cli.ts`, dispatched from
`cli.ts`) acts as one of two identities, asked per invocation. No tool, no
Console switch. The session learns its own channel and thread from the
`place` token of the speaker header.

- **As the user**, when the Slack row holds a user token and neither `--bot`
  nor `$SLACK_BOT_TOKEN` is given: every Slack call is Pier's, over the CLI
  socket's `/slack` ([08-cli-socket.md](08-cli-socket.md)), made by
  `channels/slack-user.ts`; the `xoxp-` token never leaves Pier's process.
  Reads go through an allowlist of read methods; `download` writes the file
  Pier fetched to the caller's path, `upload` shares the file at the caller's
  absolute path, read by Pier (200 MiB at most, both ways). A file download
  carries a token only to an `https` `slack.com` host, as either identity: a
  remote file's URL is its uploader's, and is refused.
- **As the bot** otherwise, and always for `react` and a message
  `slack_sends` does not hold: the token `$SLACK_BOT_TOKEN` or the vault's
  `SLACK_TOKEN`, whose level is the operator's switch; Slack refuses
  `chat.update`/`chat.delete` on anyone else's message.
- **A send as the user is signed**: Pier builds the blocks, `[markdown body,
  context "via <@bot>"]`, `section` chunks plus the same footer when the
  markdown block is refused; `text` is the body alone. An upload's share
  message carries the same blocks in `files.completeUploadExternal`'s `blocks`
  (never `initial_comment`, which voids them), the footer alone with no
  comment. Each send is a `slack_sends(channel, ts, target, at)` row, an
  upload's with its file id as `ts` (Slack answers no message ts);
  `edit`/`delete` as the user reach only rows with a message ts.
- **A new target and every delete are drafts**: a post or upload to a
  conversation no `slack_sends` row names (by `channel` or `target`), and
  every delete, answers `{draft, to}` and does nothing; an upload's file is
  read at confirm. The draft lives 24 h in memory, lost on restart;
  `confirm <id>` runs it only for the session that made it, when that
  session's current turn started after the draft (`EventHub.turnStartedAt`),
  i.e. after the user's click came back as a message. A gate against a slip,
  not a boundary: the hidden token is the boundary.
- **No retry on an unknown outcome**: a send that got no Slack answer is
  `outcome unknown — check the channel before sending again`; an upload whose
  bytes the upload host refused or never received (120 s), or one the token
  lacks `files:write` for, was never shared and says so.

- The CLI runs on the adapter's `SlackApi` (public `read`; four rate-limit
  waits where the adapter takes one), `SlackDirectory` for names and
  `slack-render`'s markdown block. A read paginates fully and can write to
  disk (`--out`). `skills/pier-slack/SKILL.md` describes the transcript
  format; no header repeats it.
- The adapter's one read, `slack-thread.ts`: a forwarded thread parent with
  `reply_count <= 30` is inlined into the prompt through
  `slack-transcript.ts` — the renderer `pier slack` prints with, ts and ids
  on.
- A `ts` stays TEXT everywhere (16 significant digits; REAL loses them).
- Markdown is not Slack syntax: a mention is `<@U04B7Q2>`, a channel
  `<#C0123456>`, a broadcast `<!here>`.

### Who is speaking

`InboundMessage.sender` carries `{id, name}`: the adapter resolves the display
name; `core/identity.ts`'s `SenderPrefix` emits `[name<id> time place]` only on
a different speaker, a 10-minute gap, a new day or a different conversation;
`lang=zh` rides every message, last, from `detectLanguage` (CJK characters
against Latin words, code and paths excluded) or, on too little to tell, the
session's last one, so the most recent stamp is always the sender's language
and the reply follows it instead of an English-heavy context.
Every system input that starts a turn in a session (a callback, a run
message, a lead's milestone, a restart's resume) opens with `[lang=<code>]`,
the users' last language read off the transcript — or the seed's stamp on
a head nobody has spoken to yet — so an English result does not move the
reply; the chat and the web strip it.
`place` is `<channelId>:<conversationId>` verbatim (`slack:C079TC7GUBG/1712.345600`),
said once per session and again only after `forgetSender`;
alias keys (`web:`, `task:`) name no place. A channel that declares
`opaqueIds` — no `pier <platform>` CLI, no mention syntax out, so Lark —
gets `[name time platform]` instead: the name always beside the
time, which is the only thing telling a bare name from body text. `sanitizeIdentity` strips `[`, `]`,
`<`, `>` and newlines so a display name cannot forge a second speaker.
Identity is **per-turn, never baked into a session**: a thread is shared.
`splitSpeaker` reads every shape back for the web bubble and the listing index.

## Conversation identity

A `conversationId` is opaque to core. Slack and Lark spell it
`<channelId>/<threadTs>` (the home chat: `<chatId>`, [11](11-im-conversation.md));
the chat half has one decoder (`chatOf`).

`ConversationStore` (`conversations.ts`) makes routing survive a restart. A
row made by `newSession` carries the launch it was created with, amended by
every model / reasoning pick (Pi writes nothing before the first reply, so
until then the record is the session). A mapping whose session Pi no longer
has is dropped and re-created — from that record when there is one, else from
the chat defaults — and the thread is told which (`resolveConversation`'s
`onStale`, wired in `main.ts`); a recorded session the backend never knew had
no message to lose, and its note says so instead of reading as damage.
Per-chat launch options (cwd, model, thinking) come from `ChannelControl.launchFor(key)` — parsing the chat id out of the
conversation id is the adapter's business.

## Permission model (shared, platform-blind)

`gate()` in `config.ts` is the whole inbound decision. Four verdicts:
`allow | chat-disabled | not-addressed | not-bound`.

- **The gate is fixed**: a disabled chat is refused; a DM takes a bound sender
  (or a `/bind`); a group takes a bound sender (or a `/bind`) who addresses Pier.
- **Launch values follow.** The platform has no launch values: a chat's `cwd` /
  `model` / `thinking` left empty (`""` / `null`) follows the instance default,
  resolved at every session launch (`ChannelStore.launch`) — the directory is
  `$PIER_HOME/workspace`, created at launch (never the process cwd, never
  `home`, which is the main session's; the home DM keeps it), the model and
  reasoning are the Settings default (Pi's, applied when Pier passes none).
  The Console shows such a field as `Default (<resolved value>)`, and clearing
  it is the reset. A stored row's platform-level `cwd` / `model` / `thinking`
  is ignored on read and dropped by the next save — no migration; so are a
  stored row's `requireMention` / `requireBind`, platform-level and per chat.
- Group denials are silent; DM denials say how to bind, throttled per sender.
- Chats are discovered from inbound traffic and arrive enabled behind the
  gates — groups always, a DM only from a bound sender (`gate.mayDiscover()`),
  so a stranger's DM writes no row.
- **A DM belongs to one bot.** `start()` claims the identity it authenticated
  as (`control.claimBot`, Slack's user id / Lark's bot open_id); a different one
  than the stored `botId` means a new app or a rotated token, so that
  platform's DM chats and every conversation row in them are dropped — their
  ids are unreachable and read the same on screen as the live ones. Groups keep
  their ids across the swap. The first identity ever seen drops nothing.
- **Every chat carries its owner.** Discovery stamps the row with the bot
  running now (`ChatConfig.botId`) and restamps it on every message, so traffic
  is the proof the chat is reachable; `""` is a row discovered before the stamp
  existed. A row whose stamp differs from the platform's `botId` is stale — a
  swapped bot's groups, and once an identity is recorded every `""` row —
  and stays until traffic restamps it or the operator removes it. The Console
  names the current bot and marks a stale row (`other bot` / `no bot`);
  `DELETE /api/channels/:platform/chats/:id` drops one chat and its
  conversation rows, `POST /api/channels/:platform/clear-stale` (`{cleared}`)
  every stale one but the home DM. A chat still alive is re-discovered by its
  next message.
- **Bind**: a Console-issued single-use code with a TTL, redeemed by `/bind
  <code>` in a DM; bind requests pass the bind gate. Five wrong tries void the
  code, and the fifth reply says so.

## Commands

The table and the spelling are [11 §Chat commands](11-im-conversation.md#chat-commands).
`parseCommand()` (`commands.ts`), one parser for both adapters: trim both
ends, require a leading `/` or `%`, lowercase the name, keep args **verbatim**.

## Inbound checklist for a new adapter

1. Normalize to `InboundMessage`, `mode: "steer"`.
2. Detect *addressing* (mention entity, reply-to-bot) before stripping it;
   strip a leading mention.
3. `gate.mayDiscover()` → `discoverChat()`, then `gate.admit()`. Log every drop
   with its verdict.
4. Download attachments **after** the gate.
5. One promise chain per chat, concurrency across chats; bound the active
   chains; advance the platform's ack cursor only for accepted updates.
6. Assume at-least-once delivery.

## Outbound checklist

1. Render markdown to the platform's subset, **escape first** (extract code,
   escape, re-introduce the allowed tags).
2. Chunk to the message limit; interactive elements on the last chunk only.
3. Suggestions become buttons: payload is an **index**, label read back off the
   message's own keyboard. Pack short labels onto shared rows by rendered
   width. Retire the keyboard once one option is taken.
4. Append `formatTurnMeta(reply.meta)` as a footnote — one newline, not a blank
   line.
5. Reaction receipts (below).

## Reaction receipts

`receipts.ts` is a SQLite table, not a `Map`. An adapter calls `mark`, `settle`
and `sweep`:

- Book the receipt **synchronously, before dispatching** the message.
- Clear only what the ending turn was working on: pass `reply.meta` to
  `settle`/`settleAfter` (one Pi run can end several turns).
- The reaction API is `addReaction` / `removeReaction`, each naming the emoji.
- Await the in-flight "add" before issuing the "clear".
- On `start()`, clear every receipt on the books; an inbound event sweeps, at
  most once a minute, receipts past 10 minutes whose conversation is not working.
- A `quiet` chat — the home, main flow and threads — is booked and settled
  with no reaction call: the books still tell a silent turn whether it settled
  a message ([11 §Status](11-im-conversation.md#status)). Two exceptions wear
  the 👀 as a loud chat does: a message marked while its conversation is
  `working`, and one still on the books `lateMs` (20 s) after it was marked;
  the clear takes off only a reaction that went up. The `start()` sweep
  clears a quiet chat's receipts too: a 👀 booked before the chat was quiet.

## Console surface

One tab and one document per platform: token, bound users, discovered chats.
The Default row is read-only and states the fixed gate: it shows
the workspace directory and the Settings default model and reasoning, with a
link to Settings → Models to change them. The token fields save through `ChannelStore` into the vault under fixed
names (`CREDENTIAL_NAMES` in `config.ts`, [07-vault.md](07-vault.md)); the
channel row holds only Slack's user token, sealed with the vault's key and no
vault row.

| Route | Behavior |
| ----- | -------- |
| `GET /api/channels/:platform` | config with the token **masked**, plus `defaults` — the workspace directory and the Settings default model and reasoning, resolved server-side; `error` when settings.json cannot be read; `owner` — who Slack's user token acts as (`auth.test`, cached per token, waited on at most 3 s), `null` with `ownerError` (Slack's code) when it is refused or slow, `null` on Lark (`ChannelView`) |
| `PUT /api/channels/:platform` | full document; masked token = unchanged token; a `home` DM row clears every other ([11](11-im-conversation.md)) |
| `POST /api/channels/:platform/bind-code` | issue a single-use code |
| `DELETE /api/channels/:platform/users/:id` | unbind |
| `GET /api/models` | backend model catalog, no session needed |
| `GET /api/fs/ls`, `POST /api/fs/mkdir` | directory browsing / mkdir for the cwd picker |

The save is **non-destructive** (stored chat list overlaid with the client's
edits, so a chat discovered while the page was open survives) and **autosaved**
(debounced, serialized, coalesced; a deferred save carries its own platform).

## Verify on the platform before writing the adapter

Answer these first.

| # | Question | Slack | Lark |
| - | -------- | ----- | ---- |
| 1 | **Interactive payload size?** | `action_id` 255 chars, `value` 2000 | `value` is a JSON object; exact cap undocumented — Pier sends `{key, root}` plus a next-step button's label |
| 2 | **Does it echo the component back** on the message a click came from? | yes, `message.blocks` and `message.text` (a stored `markdown` block may come back as other block types, so a pick quotes `text`) | **no** — the label travels in the button's `value`; `message.get` with `card_msg_content_type=user_card_content` reads the card back as sent, which a pick's quote relies on |
| 3 | **Can a bot add _and remove_ its own reactions?** | yes, but by **short name** (`eyes`), never the codepoint | add yes; remove is **list-then-delete by reaction_id**; keys are names (👀 = `OnIt`) |
| 4 | **Thread primitive, and what right to create one?** | `thread_ts`; no right at all, no setup | `reply_in_thread` on the reply call; no right, no setup, works in DMs |
| 5 | **Length cap and rate limit** | 3000 per section block, ~1 msg/s per channel (`429` + `Retry-After`) | card request 30KB in **bytes** (chunk budget 7000 chars); QPS limits not yet hit in anger |
| 6 | **What is "addressed", and is the mention stripped?** | `<@BOTID>` anywhere in text; not stripped | `mentions[]` + `@_user_N` placeholder left in the text; not stripped |
| 7 | **Small or muted text?** | yes, the `context` block | notation-size markdown + `<font color='grey'>` (schema 2.0 removed `note`) |

8. **Can the user even send a `/command`?** Slack's client resolves a leading
   `/` itself and never delivers an unregistered one. Lark delivers them verbatim.
9. **Is delivery exactly-once, and is one user action one event?** Slack
   redelivers anything it did not see acked *and* sends `app_mention` alongside
   `message.channels` for the same mention — with a different `event_id`, so
   dedup cannot save you; ignore one of the two at the source. Lark is
   at-least-once too: dedup on `event_id`, and the SDK acks only when the handler returns.

## Slack facts

- **Threads are the whole design.** Pier never posts into a channel's main
  flow but the home DM's ([11](11-im-conversation.md)): a conversation is
  `<channel>/<threadTs>` and a thread *is* a session. DMs too (`threadOf` =
  `thread_ts ?? ts`): every top-level message in any other DM opens its own
  session. The Console's Connection card states it beside a help badge. Lark
  follows the same rule.
- **Three credentials.** `xapp-` (`connections:write`) opens Socket Mode;
  `xoxb-` signs Web API calls; the optional `xoxp-` (`userToken`, the
  manifest's user scopes) is `pier slack` as the user. `appToken` and
  `userToken` follow the same "masked means unchanged" rule as `token`.
- **The user's sends echo back as the user** in a conversation the bot is in,
  an upload as a `file_share`; the adapter drops, before the gate, a message
  whose last block is a context block reading `via <@itself>`.
- **Setup is a manifest** (`SLACK_MANIFEST`, one button to
  `api.slack.com/apps?new_app=1&manifest_json=…`); by hand: mint the app-level
  token, invite the bot to a channel. Scopes omitted: `app_mentions:read`
  (duplicate event), `reactions:read`, `commands`, `im:read`. Needed:
  `mpim:read` (a click carries no `channel_type`), `files:write`
  (`channels/attach.ts`).
- **Socket Mode without the SDK**: `apps.connections.open` + Node's
  `WebSocket`, behind `SocketLike`. Slack recycles connections every few hours
  (`disconnect: refresh_requested`). "Too many connections" is an accepted
  socket closed immediately — anything younger than ~5s is a failed attempt.
  Re-check the stop flag after every await. **Ack before handling**: Slack
  redelivers anything unacked past the deadline.
- **Read methods take form encoding**, not JSON (`SlackApi.read`).
- **Commands arrive with `%`** — the client intercepts unregistered `/`
  ([11 §Chat commands](11-im-conversation.md#chat-commands)).
- **`app_mention` duplicates `message.channels`** with its own `event_id`;
  ignored at the source.
- **A forwarded message hides in `attachments`** (`is_share`, `author_id`,
  `channel_id`, `ts`, `reply_count`, its own `files`), with or without
  `subtype: "message_share"`; never detect by `is_msg_unfurl`, which a pasted
  permalink also sets. A shared thread parent is read eagerly when
  `reply_count <= 30` (token budget) through `slack-thread.ts`; otherwise the
  coordinates are given for `pier slack`.
- **Reactions are short names** (`eyes`); `already_reacted` / `no_reaction`
  are successes.
- **`ts` is an opaque string**, never a number: 16 significant digits do not
  survive a double.
- **"Addressed" is durable state**: a reply in a thread Pier owns asks
  `ChannelControl.knows()`, not adapter memory — `reload()` rebuilds the
  adapter on every Console save.
- **The body is a `markdown` block** (12,000 chars, standard markdown, no
  "Show more"), one message per turn. A workspace that refuses it
  (`invalid_blocks` / `unsupported_block_type`, not `invalid_arguments`)
  latches to the mrkdwn path for the process: one `section` per paragraph,
  3000 chars each, fence balancing, a block cap that folds rather than
  slices. mrkdwn spells bold with `*`: substitute last.
- `unfurl_links`/`unfurl_media` default to `false` in `slack-api.ts`. The
  footer is a `context` block. The cwd prompt is a `views.open` modal with the
  conversation id in `private_metadata`.
- `parseConversation("C100")` yields an empty thread; posting with
  `thread_ts: ""` lands in the main flow. Refused loudly outside the home DM
  ([11](11-im-conversation.md)), receipts settled.

## Lark facts

- **The SDK carries the transport** (`@larksuiteoapi/node-sdk`, official):
  the long connection is protobuf-framed with server-pushed reconnect config.
  Confined to `lark-api.ts` behind `LarkClient`; domain pinned to Feishu.
- **The SDK acks when the handler resolves**, and Lark redelivers what it
  never saw answered — handlers hand off and return immediately; work runs on
  the per-chat chains. Dedup on `event_id`.
- **Everything outbound is a card, schema 2.0**: buttons, `message.patch` and
  the muted footer exist only there, and only 2.0 delivers `card.action.trigger`
  over the WebSocket. The chat list previews a card as「卡片」; interactions
  expire after 30 days. No `note` component: the footer is a notation-sized
  markdown element with `<font color='grey'>`. Two markdown elements render
  with a gap, so the footer folds into the last body chunk (`withFooter`).
- **The markdown element takes the agent's markdown unmodified**; unknown
  syntax degrades to literal text. Card request cap is 30 KB in bytes (chunk
  budget 7000 chars).
- **`content` is a double-encoded JSON string**; parse at the boundary, drop
  malformed with a log line. `post` is a runs structure.
- **A card callback carries no thread id**, only message and chat — every
  button value carries the thread root (`LarkActionValue.root`), the cwd form
  carries it in the submit button's `name`.
- **A click does not carry the sent 2.0 card**, so the next-step label rides in the button value
  (`LarkActionValue.label`) and retiring a taken row is best-effort from a
  bounded in-process copy of the sent card — the one sanctioned exception to
  "never key interaction state on adapter memory"; the failure is a leftover
  row, not a dead button. The quote of a pick is the one read back: `message.get`
  of the clicked card, beside the retire; a failed read is logged and the label
  goes unquoted.
- **Reactions are named keys** (👀 = `OnIt`); removal is list-then-delete by
  `reaction_id`, filtered to `operator_type === "app"`.
- **The cwd prompt is a form card** (a WebSocket app cannot open a modal);
  the submission arrives as `action.form_value`.
- **Threads follow Slack's rule**, DMs included: `reply_in_thread` roots a
  topic per top-level message; `root_id` continues it. Pier posts no root of
  its own outside the home chat's main flow ([11](11-im-conversation.md)).
- **A reply outside a topic carries its parent as a quote**: `parent_id`
  without `thread_id` is read back with `message.get`
  (`card_msg_content_type=user_card_content`, so Pier's own card returns as
  sent, footer dropped) and wrapped with `withQuote` (`core/identity.ts`), the
  web's Reply format — `assistant` when this app sent it. Needs `im:message`,
  plus `im:message.group_msg` in a group; a failed read is logged and the reply
  goes unquoted. Slack has no quote-reply.
- **Permissions and the `im.message.receive_v1` subscription take effect only
  after a version is published and approved** — the usual reason a configured
  bot stays silent.
- Credentials are App ID (`token`) + App Secret (`appToken`). No agent-facing
  tool, by the operator's decision.

## Rules every adapter paid for

- Never key interaction state on adapter-instance memory: `reload()` rebuilds
  the adapter. Recover from the platform or SQLite.
- A bot cannot post as the user: echo a tap as `▸ <label>` and book the
  receipt on the echo.
- An empty turn still posts one muted line naming which nothing it was
  (`stayed silent — <reason>` / `no reply`) plus the footer.
- A per-conversation promise chain needs a `catch` on every link; bound every
  wait a request holds open (`stop()` and `reload()` drain handlers).
- Maps keyed by sender id are fed by strangers: prune, never grow.
- Test the degenerate shapes: a turn that is only an options block, a code
  block longer than one chunk, a test double whose long-poll resolves
  instantly (the fake should park until fed).
- `ChannelStore.get()` hands out a clone; mutate, then save.

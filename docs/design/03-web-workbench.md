# Web Workbench (living spec)

Browser surface for chat + live observability: a consumer of core over
REST + SSE, no agent logic. Presentation: [06-ui-ux.md](06-ui-ux.md).

## Backend (`src/web/server.ts`, Hono)

`server.ts` is sessions, turns, queue, SSE and the static frontend; every other
surface owns its routes and is mounted beside it.

| Route | Behavior |
| ----- | -------- |
| `GET /api/sessions` | `AgentFactory.list()` joined with live router state and unread flags; `modified` is metadata, not the drawer's ordering key; `member` the chain a session is a member of, so no chain's member is an In progress row on any chain's pane; `chain` on a lead's row, `{id, name, archived}` of the chain its launcher is a member of, the face its row wears; `streamingSince` a streaming session's turn start when Pier saw it start (`Router.stateSince`) |
| `GET /api/sessions/:id` | one session's row, the list's filters aside — a task run's own session is never in the listing (a feature lead's is, [10](10-continuous-session.md#roles)), and the header that opened it from its run card names it and fills its info panel from here; `chain` the chain whose member launched it, `{id, name, archived}`, which its `‹` returns to; 404 if unknown |
| `POST /api/sessions/:id/read` | mark the session's last finished turn seen; clears the unread dot on every client |
| `POST /api/sessions/:id/turns/:index/edit` | body `{text}` → rewind to that user turn, dropping every turn after it, and re-dispatch the new text; 409 for an index the transcript no longer holds or while streaming, rechecked after history loads, and 409 on an earlier head session |
| `GET /api/sessions/:id/history` | session **snapshot**: resume/attach on demand via `router.ensure`, returns `{turns, epoch, lastSeq, model, state, context, queue, backgroundRuns, skills, transcriptOnly?}`, `transcriptOnly: true` for a task run's session other than a design lead's; 404 if unknown — the conversation's head gone from Pi is replaced first ([10](10-continuous-session.md)), the error naming the new head, and the client re-reads the chain —, 503 if events race all three snapshot attempts. Compressed, like the steps route below — a long transcript is the one large answer here. `queue` is Pi's `{steering, followUp}` plus `parked`, the session's pending `--after` task messages as `{messageId, runName, text}`, which the queue panel shows by run name but never recalls or sends (a `task-message` system input drops its row); `turns` is the transcript's current branch, compacted turns included; an earlier head member is read off disk, never opened, as `{turns, backgroundRuns, skills: [], readonly: true}`; `skills` is `AgentSession.skills()`, the `{name, description}` Pi loaded for the session — what `/skill:<name>` expands and the composer lists |
| `GET /api/chains` | the chain list ([30](../plans/30-multi-chain.md)): `{chains: [{id, name, createdAt, archivedAt?, accent, glyph?, head?: {sessionId, state}, unread, waiting}], accents}` (`ChainList`, `web/types.ts`), active by creation, then archived by when they were; `accent` the bot's colour resolved — its own, else `BOT_ORDER` stepped by creation order (archived counted) from the instance's accent, so Main wears the instance's —, `glyph` its letter or emoji, absent for the name's first letter, `accents` the presets with their 600 hex; `state` is `Router.stateOf`, `unread` the head's flag, `waiting` its open items waiting on you |
| `PATCH /api/chains/:id` | body `{name?}` renames, `{archived: true, force?}` archives, `{archived: false}` unarchives, `{accent?, glyph?}` (a string, or `null` back to the default) restyles, all as one write — a refusal leaves none of them; answers the row. 404 unknown, 409 for a taken name or `chain: <name> has N open — /status first` with `open` (the client confirms and resends with `force`), 400 for the last active chain, an `accent` not an `accents` key, a `glyph` not one grapheme once trimmed, either neither string nor `null`, or a body with none of the fields |
| `GET /api/chains/:id/charter` | the chain's charter `chains/<id>/AGENTS.md` under `home` (`Charter`, `web/types.ts`): `{text}`, `text: ""` with no file; 404 unknown chain, 500 for a file that cannot be read |
| `PUT /api/chains/:id/charter` | body `{text}` writes it, blank text deletes the file; 400 past `CHARTER_MAX_CHARS` (4000), 404 unknown chain; answers `{text, head}`, `head` whether the chain has a head, which keeps the charter it opened with |
| `GET /api/continuous?chain=` | *(a chain's head, [10](10-continuous-session.md))* `{chainId, chain: [{sessionId, startedAt, reason: "first"\|"idle"\|"lost"\|"full"\|"new"}], rotateAt}`, newest first; no `chain` is the first chain; 404 unknown; `rotateAt` is `CHAIN_FULL_TOKENS` |
| `GET /api/continuous/open` | `TaskService.openItems()` (`WebDeps.openItems`), every chain's: `{items: [{problem, stage, runs, status, chain: {id, name, archived}}], unlisted}`, each unlisted run with its `chain` too, each run a ledger row (`LedgerRun`, a lead's with `workers` counted by state) |
| `GET /api/continuous/items/:chain/:problem/turns` | one item's rows ([15 §Item view](15-item-view.md#item-view-web)), `problem` its key or an alias in `chain`: `{chain, problem, aliases, closedAt?, sessions: [{sessionId, startedAt, turns: [{index, turn}]}], epoch, lastSeq}`, the item's sessions oldest first, members no longer in the chain skipped, turns slimmed as `/history`'s; the head's read up to `lastSeq` as `/history` reads it, 503 when events race all three reads; 404 `No item "<problem>"`. Compressed. |
| `POST /api/continuous/items/:chain/:problem/close` | an item row's **Mark done**, after its stop while runs are in flight → `TaskService.closeItem` (`WebDeps.closeItem`) of exactly `problem`, the head told ([10 §Open items](10-continuous-session.md#open-items)): `{closed}`, also when the head's `<done>` closed it first; 404 `chain: no chain <id>` or `no open item "<problem>"`, 409 with a refusal, 400 with any other error |
| `POST /api/continuous/items/:chain/:problem/stop` | an item row's **Stop**, and its **Mark done** at once while runs are in flight → `TaskService.stopItem` (`WebDeps.stopItem`): the user's `cancel` of every queued or running run in the open item's tree (`itemUnfinished`, uncapped) — a lead's with the workers it launched, a worker alone: `{stopped}`; 404 `chain: no chain <id>` or `no open item "<problem>"`, 409 `nothing of "<problem>" is running or queued`, 400 with any other error |
| `GET /api/continuous/items/:chain/:problem/runs` | an item row menu's status line → `TaskService.itemRuns` (`WebDeps.itemRuns`): the open item's runs (`ItemRun[]`, `itemRuns`), a session's newest run a row — the item's own sessions' first, then the runs they launched (`worker`), each newest first, from its tree's newest 100 — a run with no session as itself; 404 `chain: no chain <id>` or `no open item "<problem>"`, 400 with any other error |
| `POST /api/continuous/messages` | body `{text, mode, chain?}` like the session route → the alias send to `chain` (the first without one; 404 unknown): the head is resolved (and rotated) server-side, then dispatched to; 202 `{sessionId, chainId, rotated?}`; `/chain <name>`, `/chain new` and `/chain archive` answer `{sessionId?, chainId, switched}` and the client navigates there; `/chain` and `/chain rename` on a chain with no head yet, or archived, answer `{chainId, answer}` and the pane shows it as a system row; a chat command (`chatCommand`, `core/types.ts`) is answered without a turn, so the composer shows no optimistic bubble or streaming state for one, 400 without text or for an invalid chain name, 409 with the refusal when `/new` meets a replying head, the chain is archived (`chain: <name> is archived — unarchive first`), a `/chain` or a `/done` is refused. A rotation re-lists every surface (`sessions-changed`, `chains-changed`) |
| `GET /api/sessions/:id/workers` | a lead's open row in the sidebar's Sessions → `TaskService.workerRuns` (`WebDeps.workerRuns`): the runs the lead launched (`ItemRun[]`), a session's newest run a row, newest first, those launched before its handoff too, from its tree's newest 100; `[]` for a session no run targets |
| `GET /api/sessions/:id/system-prompt` | the system prompt the session's model has, `AgentFactory.readSystemPrompt`: the transcript's system messages replayed, read off disk and never opened, so an earlier head member answers too — `{text, tokens, blocks}`, `tokens` Pi's characters/4 estimate, `blocks` the `{label, path?, text}` sources in order, the preamble cut by structure (`Pier baseline` up to the chat surface's last sentence, `SYSTEM.md`, then `Role · dispatcher`, `Role · lead · design|build` or `Role · worker` from the last `# You are` heading when it is a contract's title or `ROLE_GUARD` follows it — a `SYSTEM.md` heading of that shape stays the user's — `Role` unrecognised; `Preamble` whole when the baseline is not found), then each context file by name and path, Skills, Model (last on a transcript begun before Pi named the model), Working directory; an older transcript's `<pier>/AGENTS.md` is `Pier surface` and its `<pier>/dispatcher.md`, `lead.md`, `worker.md` `Role · <role>`; a change made on resume shows once a request has carried it. 404 for an unknown session and before any request carried a prompt. Compressed |
| `GET /api/sessions/:id/turns/:index/steps` | one turn's thinking/progress/tool steps; tool args and output are fetched when its Activity group opens, while progress text and step identities remain in the snapshot |
| `GET /api/sessions/:id/models` | available models (auth-configured) for the session |
| `GET /api/models` | the same list without a session, for pickers |
| `POST /api/sessions/:id/model` | body `{provider, id}` → switch model, returns `{model, thinkingLevel}`, the level as Pi clamped it |
| `GET/POST /api/sessions/:id/thinking` | read or set the reasoning level (history also carries `thinkingLevel`) |
| `POST /api/sessions/:id/messages` | body `{text, mode}` (`mode` defaults `auto`; non-blank text required — attachments were already uploaded and ride the text as marker lines) → build `InboundMessage` with `key={channelId:"web", conversationId:id}`, hand to core router. Returns 202 immediately. |
| `POST /api/inbox` | body `{name?, mimeType, data}` (base64, ≤32MB) → saved via `core/inbox.ts` under `$PIER_HOME/inbox/web/`, returns `{path}`; the client appends `[name](file:///path)` to the message it then sends |
| `POST /api/sessions/:id/abort` | abort the current run |
| `GET /api/voice` | *(voice input, `web/voice.ts`)* `{available}`: the `voice` setting names a recognizer and its key is readable |
| `POST /api/voice` | body `{language?}` → open a take, connect upstream, `{id}` (random); 503 `{error}` without a provider. One take per browser session: a new one closes the old |
| `GET /api/voice/:id/events` | SSE, `data:` JSON: `{type:"ready"}` upstream ready (audio before it is buffered, 128 frames at most, then `error`); `{type:"partial", text}` the current sentence, replacing the last partial; `{type:"final", text}` a settled sentence, appended, with no separator of its own; `{type:"error", message}` or `{type:"done"}` (after `finish`), then the stream ends and the take is 404. Disconnecting cancels the take; 409 for a second stream. An `error` before the stream attached waits 15 s for it |
| `POST /api/voice/:id/audio` | body raw PCM16LE, 16 kHz, mono, ≤ 256 KB (413 over); 202; 409 once the take has ended or is finishing. Sent serially, so no sequence numbers |
| `POST /api/voice/:id/finish` | no more audio; 202, `done` follows once upstream has finished; 409 once the take has ended |
| `DELETE /api/voice/:id` | cancel: close upstream, discard; 204. A take lasts 5 minutes at most, closes with `error` after 15 s with neither audio nor `finish`, and is 404 to any other browser session |
| `POST /api/sessions/:id/queue/deliver` | body `{mode:"steer"\|"restart"}` → clear the queue and re-dispatch it: steer into the running turn, or abort the turn and send as a fresh prompt. 202 with `{delivered}`, 409 if the queue is empty |
| `POST /api/sessions/:id/queue/recall` | clear pending queue, returns `{messages}` for composer restore |
| `GET /api/sessions/:id/files?path=` | one file by absolute path for the chat's images, attachment thumbnails and downloads; 400 without `path`, 404 when not a file; otherwise answered by `fs.ts`'s `serveFile` as `GET /api/fs/file` is, but `private, max-age=60` instead of `no-cache`, so a chat redraw sends no request |
| `POST /api/reload` | `pier reload` from the Console: re-read channel configuration, then let go of idle sessions (watched included) so the next message opens them with the current agent files, skills and credentials. Returns `{recycled, busy}` — `busy` counts the sessions mid-turn that keep what they opened with. 500 when the adapters could not be re-read. |
| `GET/PUT /api/config/defaults` | *(served by `config.ts`)* the model and reasoning effort a new session starts on — settings.json's `defaultProvider`+`defaultModel` pair and `defaultThinkingLevel`, as `{defaultModel: {provider, id} \| null, defaultThinkingLevel: level \| null}`; PUT takes both fields, writes the pair whole and leaves every other key alone, then answers with the stored state and recycles idle sessions like an agent-file save. 400 for a half body or a settings.json that is not valid JSON |
| `GET /api/packages` | *(served by `packages.ts`, as are the five below)* the whole Settings → Agent registry in one answer: `{packages: [{source, kind: "pier"\|"local"\|"npm"\|"git"\|"path", version: string \| null, installedPath: string \| null, updateAvailable: boolean, resources: [{kind: "extension"\|"skill", name, path, enabled, state: string \| null}]}], checkedAt: iso \| null, busy: source \| null}`. `state` is the one line a row shows instead of a plain switch reading (`not loaded — <why>`); `<agentDir>/extensions/rtk.ts` is left out, being the rtk tool's (`PUT` on it is 404); `busy` is the source an install, remove or update is running for, so the UI draws its "installing…" row and refetches. 400 when settings.json is not valid JSON |
| `POST /api/packages` | body `{source}` → `installAndPersist`; answers `{package}` (the new row) when the install finishes; Pi's progress steps go to the log. 400 for an empty source or a local path that does not exist, 409 when the source is already configured or another package operation is running, 502 when the install itself fails. Idle sessions are recycled on success, like an agent-file save |
| `POST /api/packages/remove` | body `{source}` → `removeAndPersist`, returns `{ok}`. 404 for a source not in settings.json, 409 for `pier` and `local` (built in, not removable) or while another operation runs, 502 when the remove itself fails |
| `POST /api/packages/update` | body `{source?}` → `update(source)`; `source` absent updates every unpinned npm/git package (`busy` reads `every package` meanwhile; the Console never sends this form). Answers `{packages}`, the rows it moved, when done. 404 unknown, 409 for a local/path or version-pinned source (nothing to move) or while another operation runs, 502 when the update itself fails. Never called by anything but a Console click |
| `POST /api/packages/check` | `checkForAvailableUpdates` now, returns the `GET` answer with `checkedAt` fresh. 502 with `{error}` when a registry or remote could not be reached; the previous answer stays shown |
| `PUT /api/packages/resource` | body `{source, kind, path, enabled}` → one switch. `pier` resources flip the pier.db `skillsOff` list; any other resource writes `+path` / `-path` into that package's filter arrays (or the top-level `extensions`/`skills` arrays for `local`) in the global settings.json. Answers the resource row. 400 bad body, 404 unknown resource |
| `GET /api/vault` | *(served by `web/vault.ts`, as are the two below; [07-vault.md](07-vault.md) owns the store)* `[{name, level: "auto"\|"approve", updatedAt}]` — names and levels, never values |
| `PUT /api/vault/:name` | body `{level, value}` → `Vault.put`; answers the row. 400 for a name that is not `^[A-Z][A-Z0-9_]{0,63}$`, a level that is neither, or an empty value; 423 when `auto` cannot seal because the store is locked; 503 when `approve` could not create its `vt://` record, the error carrying `vt doctor`'s report; 504 when `vt create` is still waiting on an approval after 15s — the put keeps running and a late approval still files the row |
| `DELETE /api/vault/:name` | remove; 204, or 404 `{error: "no secret named X"}` |
| `GET /api/tasks` | *(served by `tasks/routes.ts`, as are the three below)* `TaskRow[]` (`tasks/types.ts`): every non-archived `kind: "task"` definition with `lastRun` |
| `GET /api/tasks/:id/runs` | the task's newest 20 `TaskRun`s; 404 unknown task |
| `POST /api/tasks/:id/pause`, `/resume` | `setEnabled`; answers the definition. 400 unknown, archived-on-resume, or a task Pier owns |
| `GET /api/events` | SSE workspace stream: session/task/run/chain change pointers; `chains-changed` follows a chain created, renamed, restyled, archived or unarchived, the instance's accent changed, the mode switched, a `/chain` command and a head's rotation. Pointers only, no content, no replay — a reconnect re-lists. A reader that lets 4MB queue up is dropped and reconnects. The one exception is `notification` (`title`, `body`, `url`, `tag`), each Web Push's copy for the native shell, sent only to the web session the push targets (every one when untargeted). |
| `GET /api/sessions/:id/events` | SSE. `id:` = `epoch:seq`; replay from hub ring buffer after `Last-Event-ID` header or `?after=` query (client passes `epoch:lastSeq` from history, including zero) in one write, then live. Missing, foreign or uncovered cursors receive a named `reset` event requiring a fresh snapshot. Text deltas are live-only, not replay gaps: a covered reconnect gets final text from `turn-end` and thinking from replay. A reader that lets 4MB queue up is dropped and reconnects. Heartbeat comment every 15s. |
| `GET /` | 302 to `/app/` |
| `GET /app`, `/app/` | the shell, `PIER_TITLE` patched into the tab title (`<title> - <host> - Pier`, the host once when it is the title) and the sidebar's head (`#rail-title`: `PIER_TITLE`, the host when unset, `Pier` when neither) and the accent onto `<html data-accent>`, `no-cache` |
| `GET /app/manifest.webmanifest`, `/app/icon.svg` | the shipped files, rendered per instance and `no-cache`: `name`/`short_name` (≤12) are `PIER_TITLE` (the host when unset, `Pier` when neither — the sidebar head's label), `theme_color` and the icon's plate the accent's 600 step (`ACCENTS` in `settings.ts`). Safari and the iOS Home Screen read only the PNG links, so the shell points `icon-32` and `apple-touch-icon` at the preset's pre-rendered `icon-32-<accent>.png` / `icon-touch-192-<accent>.png`; the Dock and launchers read the manifest's PNGs, so its `icons` are rewritten to `icon-192-<accent>.png` / `icon-512-<accent>.png` / `icon-maskable-512-<accent>.png` the same way (all rendered from `icon.svg` by `just icons` — `scripts/render-icons.ts`, `@resvg/resvg-js` fetched by npx, not a dependency). An installed app keeps the icon it was installed with |
| `GET /app/*` | the rest of `src/web/public/` — hashed bundles (`immutable`), `sw.js` (`no-cache`: a cached worker is a released fix that never ships), the PNG icons. The workbench lives under `/app/` because a manifest `scope` is a path prefix with no exclusions: at `/` an installed Pier would capture `/login` and `/api/*`. Hash routes are `/app/#/…`; `/api/*` and `/login` stay where they are, and the cookie's `Path` stays `/` |

- **Unread**: `streaming → idle` marks the session unread when the session
  answers the web — its live key (`Router.conversationOf`), else the durable
  rule (`chatKeyOf`: the home chat while its adapter is live, else the
  conversations row), is no chat's ([11 §Notifications](11-im-conversation.md#notifications)) — and no task run made the
  session for itself, and only for a turn of the head or
  one the operator sent into (a message, an edit, a queue delivery); a lead's
  dispatch or callback turn finishing reports through the head and marks nothing.
  A head run none of whose turns spoke or failed — each silent
  (`isSilentReply`) or with no text — marks nothing unless the operator sent into it.
  One flag, read by the dot, the badges and Web Push.

Other route owners: `auth.ts` (`/login`, `/login/:token` — the `pier login` link,
[08-cli-socket.md](08-cli-socket.md) — `/logout`, `/api/password`,
`/api/devices*`), `passkeys.ts` (below), `config.ts` (`/api/config*`), `config-sync.ts`
(`/api/config-sync`; `/config-sync/:token` is served before the password, the
token being its guard), `packages.ts` (`/api/packages*`; a file of its
own because the registry is not agent-file editing), `fs.ts` (`/api/fs/{ls,file,exists,mkdir}` and the
containment check; `/api/sessions/:id/files` shares only `serveFile`), `explorer.ts` (`/api/explorer/{git,diff}`, read-only), `instance.ts`
(`/api/settings`, `/api/version`, `/api/update`, `/api/secrets*`, `/api/client-log`),
`providers.ts` + `provider-flows.ts` (`/api/providers*`, including the probe
that sends one real request), `push.ts` (below),
`channels/routes.ts`, `vault.ts` (`/api/vault*`), `tasks/routes.ts` (`/api/tasks*`).

## Passkeys (`src/web/passkeys.ts`)

WebAuthn on `node:crypto` and a ~60-line CBOR decoder; no dependency, no
attestation check (the operator registers their own authenticator from a page
they are already signed into). The store is read live, no cache: while one
row exists in `passkeys`, `POST /login` and `POST /api/password` answer 403
and `GET /login` renders only **Sign in with a passkey** (inline script, no
bundle; "This browser has no passkey support." without
`window.PublicKeyCredential`). Removing the last passkey re-enables the
password without a restart. Challenges live in memory for 5 minutes, single
use, at most 100 outstanding.

| Route | Behavior |
| ----- | -------- |
| `GET /api/passkeys` | `{enabled, reason?, passkeys: [{id, label, createdAt, lastUsedAt, transports}]}`; never the key. `enabled` is "`publicUrl` starts with `https://`" — RP ID is its hostname, expected origin its origin |
| `POST /api/passkeys/register/options` | `PublicKeyCredentialCreationOptions` with base64url binaries: 32-byte challenge, a 16-byte user handle minted once (`settings.passkeyUserId`), ES256 and RS256, `residentKey`/`userVerification: "preferred"`, `attestation: "none"`, `excludeCredentials` = the stored ids; 409 with `reason` when not enabled |
| `POST /api/passkeys/register/verify` | the credential JSON (`{id, type, response: {clientDataJSON, attestationObject, transports?}, label?}`): `webauthn.create`, challenge, origin, rpIdHash, UP flag, COSE key → JWK; `attStmt` is ignored whatever `fmt` says. `label` ≤80 chars, default "a passkey". 201 with the `GET` shape; 400 names what failed; 409 when already registered |
| `DELETE /api/passkeys/:id` | the `GET` shape; 404 |
| `POST /api/passkeys/login/options` | unauthenticated, on the password's throttle: `{challenge, rpId, allowCredentials, userVerification: "preferred", timeout}`; 409 when disabled or none registered |
| `POST /api/passkeys/login/verify` | unauthenticated, throttled: `{id, response: {clientDataJSON, authenticatorData, signature}, next?}` → `webauthn.get`, challenge, origin, rpIdHash, UP, signature over `authenticatorData ‖ sha256(clientDataJSON)` with the stored JWK; a sign count `≤` stored, unless both are 0 (an authenticator that never counts), is a cloned authenticator: 401 and an error log line. Success updates `sign_count`/`last_used_at`, opens the session exactly as `POST /login` does (same cookie, same device row) and answers `{next}` (`safeNext`); every refusal counts toward the throttle |
| `PUT /api/settings {publicUrl}` | 400 `passkeys are bound to <host>; remove them first` when the hostname would change or https drop while a passkey exists (`instance.ts`) |

Security card **Passkeys**: the rows in the device row (label, `added <ago> ·
last used <ago>|never used · transports`, **Remove**), "No passkey is
registered." when empty, a label input and **Add a passkey**; without an https
public URL one dim line with `reason` and no form. While any passkey exists the
Password card is hidden and this card says why. Failures on the status line.

## Notifications (`src/web/push.ts` + `src/web/webpush.ts`)

Web Push: Chrome and Edge on desktop, iOS/iPadOS 16.4+ once Pier is on the Home
Screen. Composed in `main.ts` as a second consumer of the event stream.

| Route | Behavior |
| ----- | -------- |
| `GET /api/push` | `{publicKey}` — the instance's VAPID public key, what a browser subscribes with |
| `POST /api/push/subscribe` | a `PushSubscription` (`{endpoint, keys:{p256dh, auth}, label}`) → stored; upsert, so a browser re-posting on every load repairs a lost row. 400 on anything that is not one |
| `GET /api/push/subscriptions` | `{devices: [{endpoint, label, createdAt, current}]}` — every subscribed device, `current` on the row the calling session saved; never the keys |
| `POST /api/push/unsubscribe` | body `{endpoint}` → forgotten |
| `POST /api/push/test` | send a test notification to every subscribed device, `{sent, failed}`; 409 when none is subscribed |

- `streaming → idle` starts a 6s settle window; a session *still* unread when
  it closes is notified. A client acks (`POST /api/sessions/:id/read`) only
  while its page is `visible`, its window focused — no `blur` since the last
  `focus`, which a return to `visible` does not grant except on iOS (no
  `focus` event comes), and `document.hasFocus()` — and the chat shows that
  session. Sessions answering an IM conversation
  (`router.conversationOf(id)`) are not, nor is a run none of whose turns
  spoke — each silent or with no text — unless one failed, its body then
  `Failed: <error>`; the body is the last spoken turn's `saidText` read as `plainText`
  (`src/web/plain-text.ts`): Pier's markers and the markdown marks off.
- The payload is `{headline, title, body, url, tag}`: `headline` is `<host> · <chain>`
  (the short hostname alone outside a chain), `title` the reply's item (`replyTopic`),
  else its chain's name, else the session's label. `sw.js` shows `headline` as the
  notification's title and `title` as the body's first line, unless the headline
  already ends on it (a reply about no item).
- Only the browser that spoke is notified: a message, an edit or a queue
  delivery records the sender's web session on the Pi session
  (`SessionStateStore.spokeFrom`, memory only), and the push goes to that
  session's subscription alone — none when it has no subscription, which is
  the browser's notification switch off. A web-keyed session nobody has
  spoken into from the web since the start (the chat's adapter down after a
  chat message): every device.
- `webpush.ts` is the wire format — RFC 8291 `aes128gcm` and RFC 8292 VAPID on
  `node:crypto`, the RFC's worked example as the golden test. No dependency.
- Only 404/410 costs a subscription; every other failure is logged with the
  push service's answer (principle 5).
- `sw.js` is registered with scope `/app/`; it caches nothing, its `fetch`
  handler is a navigation fallback inside that scope and sends a `keepalive`
  request itself — a leaving page's Close or error report, which the page does
  not outlive — and a notification only ever opens a same-origin URL (anything
  else opens `/app/`).
- One VAPID key pair per instance, minted on first use, never rotated on its
  own; the private half is sealed by `Secrets` in `push_identity`.
- The Notifications card lists every subscribed device under the switch, in
  the Security card's device row (label, `subscribed <ago>`, **This browser**
  on the caller's own, **Remove**), refetched after every change; removing this
  browser's row also unsubscribes it locally, so the next load does not
  re-register it. Shown even where this browser cannot subscribe.
  "No device is subscribed." when empty.

## Frontend (`src/web/ui/`, Vite + Tailwind, vanilla TS, no framework)

`src/web/ui/` (index.html + main.ts + style.css) builds via Vite to
`src/web/public/` (gitignored). Custom classes live in `style.css` (`.btn`,
`.select`, `.md`, …). `npm run dev:web` gives HMR with an `/api` proxy to
:3141; `tsconfig.web.json` is the typecheck gate.

`main.ts` orchestrates session state, SSE streams, routing and the header; `session-header.ts`, `drawer.ts`, `chat.ts`, `composer.ts` and the Console views receive explicit deps and never import main back. No state, router or component library. Unread state lives in `web/session-state.ts`.

### Data flow

- **Snapshot then deltas**: `/history` (transcript with each turn's `steps`,
  `state`, `queue`, `backgroundRuns`), then SSE with `?after=epoch:lastSeq`.
  Nothing about a session's state is defaulted client-side.
- REST snapshots + SSE change signals; the frontend never polls. Commands go
  out over REST.
- Reconnect: EventSource auto-reconnect + `Last-Event-ID` replay survives a
  server restart without duplicated events (dedupe by seq).
- A stream EventSource gave up on (a non-2xx, e.g. the proxy's 502 while Pier
  restarts) shows `… stream disconnected — reconnecting every 10s` with a
  Reload button; `GET /api/version` (`{current}`, never waiting on the
  registry) is probed every 10s, and once it answers the workspace stream
  reopens and the session reloads from a snapshot, or the page reloads when
  `current` differs from the bundle's version (`web/ui/auth.ts`). A stream that
  dies again is not reopened sooner than 10s after its last reopening; every
  workspace stream open compares the version too.
- A read cut short (its 10s deadline, or a request the network dropped) is
  retried in silence at 1s doubling, `online` ending the wait, and is news only
  once one fails 15s after the first: a coalesced re-list then reports it once
  and its line goes when a retry succeeds; a session snapshot shows its error
  row; an unread ack rejects (`patience`, `web/ui/api.ts`).
- The page turning `visible` or `online` reopens a closed workspace stream (else
  re-lists) and reloads the selected session when no load is running and its
  stream is gone or closed.
- Own sends render optimistically and reconcile against the seam's
  `user-message` event by text; a queued message the agent picks up renders as
  a user turn from that same event.
- A failed turn's reason is an error row live (the `error` event) and after a
  reload (the history turn's `error`); a prompt Pi refuses before its turn
  begins (no model, no key) is written to the transcript as a failed turn, so
  a head the send just created still shows the message and the reason.
- Assistant markdown: `marked` + DOMPurify, `@tailwindcss/typography`.
  Raw HTML in a chat row is text (`<slug>` reads as written, as on IM); a
  Files `.md` keeps its HTML. A `**` run touching CJK is strong even where
  CommonMark's flanking rule refuses it (`结论：**重要。**后面`); a chat table
  is wrapped in `.table-scroll`, a focusable region named `Table`. Links to `file://` paths and to bare absolute
  paths under a filesystem root (`/tmp`, `/home`, …) go through the files
  route; `/app` and other routes stay links.
  Text is never painted mid-turn: provisional text joins the work log at its
  boundary, and the final bubble renders markdown, attachments and next-step
  controls at once. A note on the conversation (a compaction, a saved charter)
  is one grey centred line (`appendStatusLine`), not a card. User/error rows are
  plain text.
- Auto-scroll sticks to the bottom only when already near it; own sends
  force-scroll.
- A switch to another chain and back, in memory per chain (`main.ts`
  `leaveChain`): a reader who left away from the tail returns to the row they
  left, every session down to the oldest they had on screen read again with the head — a head rotated past since among them — ↓ dotted when a message landed since; one who left at the tail, or
  whose row is gone, returns pinned to it, following.
- Two floating buttons stack above the dock's right end: ↓ (`Scroll to the end`) shows
  once follow is released away from the tail, wears a dot when a message
  lands after that — a turn's reply once, however its row is redrawn — and its click scrolls smoothly to the end and re-arms follow;
  ⌂ (`Back to the conversation`) shows off the conversation, but not in an item view below md, and opens the current chain's `#/chain/<id>`.

### Bar and rows (`session-header.ts`, `drawer.ts`)

- The content column has one bar, the only chrome: the transcript runs the full pane under it. The conversation's title is its bot's face and name — Pier (opens Session info) until `GET /api/chains` answers — (` · archived` on an archived chain): a plain `<h1>` while the sidebar is docked (`sidebarDocked()` in `chains.ts`), a `<name> ▾` button opening the sidebar (**Sidebar** below) while it is hidden or below 64rem — the one element swapped for the other in place, the focus it held moving to the new title. A child session shows ‹ (back to the chain whose run launched it — the `chain` of `GET /api/sessions/:id` — else the current one, wearing the head's dot when it is streaming or unread), its title — the run's `--name` — and the lead's `phase` tag.
- Right of the title, after a hairline, the bar's lead is the most urgent row's mark — `waiting on you`, then `stopped`, `running`, `queued`, `wrapping up`, a tie to the row listed first — and the row count, at every width; its tooltip and `aria-label` give the count and name that row with its status and stage. With no rows the area is empty. The app icon badge counts only a turn to look at — an unread turn (**Unread** above) outside the conversation — plus each chain's unread head reply (`GET /api/chains` `unread`); no chain's head is a row.
- Context chip: Pier shows only its used tokens, amber ≥ 70% and red ≥ 90% of `rotateAt` (`GET /api/continuous`), the size past which the next message starts a new session; Session info reads `used/rotateAt`. A child session shows model · reasoning · used tokens, toned against `compactAt`, and they open model selection; below md its context shows only from 70%.
- The ⋯ menu contains Session info, System prompt, Browse files, Model & reasoning… and Settings. Session info, System prompt and model actions are disabled before the first reply.
- The sidebar's Items and Sessions sections are the one place at every width the web shows what is going on (**Sidebar** below): every chain's items, then under a `Sessions` head the unlisted runs, every item's queued or running run and independent sessions; within each group the rows in the server's order whichever chain the pane shows, so neither a status change nor a click moves a row; the bar's lead counts both groups as one, an item's run left out, and wears the most urgent's mark ([10 §Open items](10-continuous-session.md#open-items)). With more than one bot, every row with a bot — an item's, a run's (an item's run its item's), a lead's session's (`SessionInfo.chain`) — carries its bot's 14px face (`botFace`, no name and no plate; an emoji filling it, a light halo round it on the dark theme) right of the title's first line, the name (` · archived` when it is) in its hover card and in the row's `aria-label`; a click opens the item in its chain, switching the pane there first; an archived chain's row adds **Open its bot**, which unarchives it and opens the item there. A row a lead's session stands behind — an item's `tree.lead`, a run with `workers`, a session with a `phase` — carries a 12px neutral-400 `Network` glyph before the face, `lead` in its hover card and in the `aria-label`; a worker's row none. On a coarse pointer a row with no ⋯ holds its face and glyph left of the ⋯ column, as its time.
- Marker items are keyed by chain and problem, runs by full run ID, and independent live sessions by session ID; these identities occupy separate namespaces, so equal names never merge rows. Items sharing a target remain distinct; a session held by an unlisted run or an item's live run has no extra independent row, while one held by an item also has its own row in Sessions, counted once by the bar. A session is live while streaming, while a run targets it or while runs it launched are in flight, or while its last turn is unread.
- `core/open-items.ts` owns the shared title, status, stage, time, goal and worker wording; `web/ui/open-items.ts` renders it for the sidebar and command cards. An open-items note to the head (`origin.kind` `open-items`) is a card of its own, folded like a silent reply (below), read without its `[Pier: …]` brackets, the markers as code; one that lists the keys a `<done>` may resend carries the chain's `statusSnapshot` and draws them as the sidebar's rows in place of the list — a compacted head's two lists and the `Runs in no item` heading between them — the text alone when the snapshot is missing or malformed. An item's title is its problem, as its topic tags read; the task layer's creation name, then a valid run name, is its `runName` (an unlisted run's title); an item's live run's row is titled by that run's own name; IDs never name missing runs.
- Rows show the status mark, the title in full on as many lines as it takes (bold while `waiting on you` by a text stroke, not a heavier weight, which would rewrap it) and always a status line: the status word, the stage's phrase and, right, the row's time; no metadata line. An Items row's line is never empty, so a status change never changes its height. A Sessions row's title is one ellipsized line and its status its mark alone, with no status word or time; its status line is gone when no phrase is left, so its height changes with its status. The status word is the item's `statusLabel` (`core/open-items.ts`) — `Needs you` amber, `Done` (`wrapping up`) emerald, `Stopped` red, `Queued` grey, while `running` none beside a phrase and `Running` grey without one — a `·` before the phrase; a grouped card's `Waiting on you` rows with a phrase omit `Needs you`, as IM's do. The time (`tabular-nums`, `<1m`/`12m`/`3h`/`2d`) is how long the row has been in its status: a waiting item's `waitingSince` ([10](10-continuous-session.md)), else an item's newest run's `queuedAt` while it is queued or running, else its `finishedAt`, with no run the item's `openedAt`; an unlisted run's `queuedAt`; a streaming session's `streamingSince` — a `session-state` event's arrival for a turn the list has not seen start — else its last activity; repainted as the sidebar comes on screen and each minute while it stays. The hover card and `aria-label` say the same label lowercased, `in progress` while running. The phrase is the stage's first clause, cut at `?` (kept), `。；，` or `. `/`, `, a wait's place and age dropped. The mark (`paintMark`), a 14px column on the title's first line, is one shape and colour per status, read without its colour: `waiting on you` an amber `CircleAlert`, `running` a still sky dot in a ring, `queued` a grey empty ring, `wrapping up` a green `Check`, `stopped` a red `X`. It never carries a count; on the render a row turns `waiting on you` it comes in once (`data-enter`, the bot badge's `badge-in`, a fade under reduced motion; a re-render in the same status lets it finish), no other status change and no row's coming or going animated. The count is the one run count of an item everywhere — the hover card, Stop and Mark done: its `tree`'s running plus queued, what a Stop cancels (`liveRuns`), said `N active`. The mark has no tooltip of its own. A row's hover card (`row-card.ts`), the popover's material right of the sidebar, opens 450ms after a mouse rests on the row, at once on its keyboard focus, or on a 450 ms touch hold (`onHold`, the held finger's click eaten, Android's `contextmenu` during it the card's, the platform's selection and callout kept away) until the finger lifts, and closes on leave, press, release, key or scroll, the same on Items and Sessions rows, `aria-hidden` since the `aria-label` says the same: the whole title; the status word and that count, `in progress · 2 active`, the stage and `usually ~<age>` in the word's colour, the row's time at its right; past a hairline the bot and `lead`, then the rest; the row's `aria-label` is its title, the same words, the row's time, the usual time and `opens its session` when it does. The rest is an item's `runName` (another row's problem when its title differs), `open <age> · <metadata> · <the run tree's long form>` and `Opens its session`; `expected` is said while its newest run is queued or running or its lead's workers run. A `/status` card's rows (`grouped`) and independent sessions' rows follow the same rule; a card's rows have the same mark but no time and no face, its card's status the status word alone, a snapshot's runs not being live.
- A Sessions row with a lead's session (`worker-runs.ts`) ends in a standing toggle (`.workers-toggle`, `Workers of <title> · N active`, `aria-expanded`): a chevron after the count of its queued and running workers (`activeRuns`), no count at none; closed at first, kept open by the lead's session in memory only. Open, its workers are rows under it in the same list, read from `GET /api/sessions/:id/workers` as it opens and with every re-list: the state's glyph and, unless running or succeeded, its word (a run chip's `stateGlyph`, `stateWord`), the name on one ellipsized line and the time from its queueing to its end, or to now; the hover card and `aria-label` say all of it. A click opens the worker's session as a run chip's does, a run with no session disabled; `Loading workers…`, `No workers yet` or the refusal stands in a row of its own. Workers are never counted in `Sessions · M` nor by the bar.
- A row is one control, its ⋯ or workers' toggle aside: mark, title, face, status word, phrase and time ([10 §Open items](10-continuous-session.md#open-items)). A row whose click opens a session other than the one shown (`openItemDestination` a session — an independent session's or an unlisted run's, never an item's) says so only in words, no glyph — the current row is told by its background, so no row's width changes — its `aria-label` adding `opens its session` and its hover card `Opens its session`. An item's row (`openItemRow`) carries one ⋯ (`Actions for <title>`, `aria-haspopup="menu"`), 44px on a coarse pointer, with a fine pointer floated over the row's right end on hover or focus and while its menu is open, the row's content under it — the face and the time — fading out (a `mask-image`) rather than reflowing, so the title never moves; on a coarse pointer the ⋯ is a standing 44px column, the face and time left of it, a row with no ⋯ keeping its time in that column; a mouse's `contextmenu` on the row opens the same `openMenu` on that ⋯, over the drawer without closing it: first the whole status line (status word · the stage without a wait's place and age), coloured as the row's status word but `running` sky (`.menu-status`), its hint the time and `runs` (`12m · runs`, no count: the list shows a session once) — disabled with no run counted, else a pick that puts `Loading runs…` in the menu's place at once and then the item's runs (`GET /api/continuous/items/:chain/:problem/runs`), one row a session: its name after its state's glyph (`stateGlyph`), its state the hint (`lead · running` for a lead's own, `handed off` for its session before a handoff, its state the glyph's), the item's own runs read past the list's cap of 100, the workers after a separator, a run with no session yet disabled, a pick opening that session as a direct row's click does, a refusal the menu's one row, a menu closed before the read lands left closed; **Item view** (hint `its conversation`; the item view in the chat pane), **Mark done** (hint `stops N runs` while any is in flight) and, after a separator, **Stop…**, its hint `N active`, disabled with `nothing active`. Stop asks `confirm()` — `Stop <title>? Its lead and every worker it launched will be cancelled — N runs.` for a lead's item (`tree.lead`), `Stop <title>? Its run will be cancelled.` (`Its N runs`) otherwise — then calls `POST /api/continuous/items/:chain/:problem/stop`, the row's status following from `task-run-changed`, a refusal said atop the Items list as a Mark done's is. Mark done with runs in flight asks the same question as `Mark <title> done? …` and, accepted, calls that stop at once — Undo gives back the item, not its runs; its 409 (the runs ended while it asked) is no refusal, any other refusal drops the waiting Close and puts the row back under it. Mark done turns the row into `Closed — Undo` in place for 5s, focus on Undo if the row held it, the bar no longer leading with or counting it, a `role="status"` line announcing it; no Close is sent in that time, and Undo (`Undo closing <title>`) gives the row and its focus back. A waiting Close whose item leaves the list meanwhile — closed elsewhere — is dropped with its Undo, nothing sent, a focused Undo handing its focus on as a sent Close does. Each Close keeps its own timer; when it ends — or at once, for every waiting Close, on `pagehide` or `visibilitychange` to hidden — the row leaves the list, the page calls `POST /api/continuous/items/:chain/:problem/close` with `keepalive` and leaves `open-items-changed` to reconcile; focus moves to the row that took its place (the last row's to the one above it), and a refusal puts the row back under its error atop the list, the error standing until the next Mark done or Stop, or its row leaves. A refusal of either brings the sidebar on screen when it is not — the drawer opened with the focus on its sentence, a rail ⌘B hid shown, the focus left where it is. The menu is in neither grouped cards nor the item view. The row's click is unchanged.
- Re-read on `sessions-changed`, `task-run-changed`, `open-items-changed`, a state change of a session an item holds, and the page turning `visible`; `open-items-changed` re-lists the sessions in the same read, so an item's runs and its sessions' dots agree; a re-list read unanswered after 10 s fails and is retried, reported as Data flow says; each read is numbered as it starts and one answering after a later one is dropped; reconciliation retains row controls, focus and scroll by identity in one node map, behind a render-key short-circuit.
- Main owns item navigation (`openItemDestination`, `core/open-items.ts`): an item's click always lands in the conversation, the head's latest on-screen topic, else the head's tail — never a lead's, a wait's or a run's session; a run is opened from its own entrance (the chat's run chips). Topic lookup waits for a successful head snapshot; HTTP or network failure stays visible and stops fallback, and a later item, session, Console or browser navigation cancels the earlier intent. Unlisted runs and independent sessions open their session directly. A row is current when its click lands on a session, not a topic, and that session is shown. A pick closes the drawer; viewing marks a session read. Reload follows the hash, a bare or unknown hash opens the conversation, and a child sends to `POST /api/sessions/:id/messages`.
- Routes (`views.ts`): `#/chain/<id>` is a chain's conversation and `#/chain/<id>/item/<problem>` its item view; `#/conversation` lands on the last chain viewed (`localStorage` `pier.chain`) while it is active, else the active chain created first; `#/conversation/item/<problem>` on that first chain. Opening a chain reads `GET /api/continuous?chain=<id>`, then its head's `/history`; a chain that is not there is its 404's error line in the pane, no other chain opened in its place; another chain's head named by a session route (a Web Push) opens its chain.
- The lead and ⌘⇧P take the focus to the lead's row, the most urgent (**Sidebar** below); ↑↓ walk the rows' controls, ↵ opens.
- The lead and the rows share `drawer.ts` state; session and open-item changes refresh both.

### Sidebar (`chains.ts`, `drawer.ts`)

- One sidebar at every width: docked from 64rem as the 16rem shell's first column, the window's full height, headed by the instance's name the server patches into `#rail-title` (`$PIER_TITLE`, the host when unset), which Settings keeps beside it; below 64rem the same node is a drawer (below). There is no create control: a bot is made by `/chain new` in the composer or `pier chain new`.
- `#chain-rail` (`aria-label` `Bots and items`) is the head over a body of three `<section>`s: the bot grid with no head (`#rail-chains`, `aria-label` `Bots`), held still and scrolling on its own only past half the body, then, in one scroller under a full-width hairline (`#rail-rows`), each `aria-labelledby` its head, **Items · N** (`#rail-items`, N its open items; `Nothing open` when none; the head sticky over the scrolling body, with `N need you` right of it — amber, absent when nothing waits — whose each press focuses and scrolls to the next item row `waiting on you`, round to the first, starting at the first each time the sidebar comes on screen) and **Sessions · M** (`#rail-sessions`, every unlisted run, every item's queued or running run and every live session; `Sessions` over `No sessions` when none) — the rows in the order above, faces, **Open its bot**, `aria-current`, click and actions included, drawn by `renderDrawer()`; before the chain list is read the sidebar is not shown and the bar's lead is disabled, dimmed, its tooltip adding `Loading the sidebar…`, or `Could not load the sidebar — retrying` while the last read failed.
- ⌘B and the bar's first control, the icon button `#sidebar-toggle` (hidden below 48rem, `aria-expanded` while the sidebar is on screen, disabled until the chain list is read), toggle the sidebar, an open menu closed first: from 64rem the docked rail is hidden or shown, remembered as `pier.rail` in localStorage (absent = shown), the column recentres and the bar's title changes shape (`docked` in `ChainsDeps`, called whenever the rail comes on or goes off — ⌘B, the list first read — and on crossing 64rem); focus on the surface ⌘B takes away moves to the list's other way in, the title's button or the rail's current slot; below 64rem it opens and closes the drawer. ⌘B defers to an open modal; ⌘⇧[ ] keep working while the rail is hidden. The button's hover card carries the ⌘B label.
- Slots are the active chains as `GET /api/chains` orders them (by creation, so a slot never moves), each in its bot's `data-accent`: the face (`botFace`), the one-line name, top right the waiting count or an unread dot, bottom right a still sky dot while the head streams or a ring while an open item of it is running (`GET /api/continuous/open`, the rows' read); the slot's `aria-label` names the bot and its badges, the current one is `aria-current`. A badge pulses (`data-enter`) only on the render that saw it light from empty, or the bottom one swap ring and dot; a bot's first render, a switch or a reopened sidebar does not.
- A slot's menu — right click, the keyboard's menu key or a 450 ms hold, a held finger's click eaten — is Rename…, Appearance…, Charter… and Archive. Rename is an inline field under the grid: ↵ sends `PATCH {name}`, Esc puts the grid back, the focus back on the slot either way; a refusal stays under the field. Appearance… opens a panel of the face's preview, a `Letter or emoji` field (empty for the name's first letter) and the `accents` swatches, each change sent at once as `PATCH {glyph}` / `PATCH {accent}`, a refusal said in it, the preview and the grid repainted from the re-read list. Archive sends `PATCH /api/chains/:id {archived: true}`, a 409 with `open` a `confirm()` naming the count, then `force`; archiving the current chain moves the pane to the active chain created first. A refusal is said under the grid, the sidebar opened for it. The server's refusals say `chain`; the browser shows these writes' with `bot` (`chains.ts` `inBots`). Archived chains are listed only in Settings → Bots (**Console views** below).
- A slot's click goes to its conversation, the current bot's too: from Settings or an item view it is the way back.
- Keys: the arrows walk the slots as laid out, ↑↓ across rows and ←→ within one, stopping at the grid's edges, ⌃N/⌃P/⌃J/⌃K in order — in the sidebar, those of the section the focus is in, Tab between the sections —, ↵ opens, Esc closes the drawer; ⌘⇧[ and ⌘⇧] cycle the active chains, wrapping. ⌘ in a chord is the platform's command key (`shortcut.ts` `commandKey`): ⌘ alone on Apple, Ctrl alone elsewhere, the hints naming that key; bare ⌃B on a Mac stays the composer's. The menu's ⌃N/⌃P/⌃J/⌃K list walk is Ctrl on every platform.
- Below 64rem `#chain-rail` opens from the left over `#rail-scrim`, `min(20rem, 100vw − 3.5rem)` wide, padded by the safe-area insets, sliding in (fading under reduced motion), a `role="dialog"` with `aria-modal` while open; the title and the lead name it (`aria-controls`) at every width and carry `aria-expanded` while the one that opened it has it open.
- Ways in: the bar's title, its sidebar button from 48rem and ⌘B, the focus on the current slot; the lead and ⌘⇧P, the focus on the lead's row; the installed app's edge swipe (below). Ways out: the scrim, Esc, ⌘B, a swipe left in the installed app and a pick — a slot, a row, Item view; the focus goes back to the opener, the title when it is gone.
- Edge swipe (`chains.ts` `initSwipe`, `display-mode: standalone` below 64rem, no dialog or menu sheet open): a finger down within 24px of the left edge and moved 56px right opens the drawer, one on the drawer or its scrim moved 56px left closes it; mostly vertical is a scroll. On iOS the edge's `touchstart` is refused, which holds off the system's back swipe and that touch's tap and scroll; one starting on a control (link, button, `role=button`, field, summary, `.thumb`) is left to the control and the system. Android's gesture navigation takes its edge before the page and cannot be refused. In a browser tab the edge stays the browser's.
- While it is open the rest of `main` is `inert`; a slot's menu, Appearance and a row's ⋯ open over it and leave it open, their Esc their own; Esc closes it from the page too, where the focus falls when its row leaves; crossing 64rem closes it, as does a route taken from outside it (Back, a notification), nothing left inert.
- From 64rem the lead and ⌘⇧P take the focus to the docked rail's row the lead wears, showing the rail first when ⌘B hid it.
- On a coarse pointer every control in it is a 44px target: slots, a row and its ⋯, `N need you` (its head 44px tall whether it shows or not).
- Re-read with the sessions on `chains-changed` and `sessions-changed`.

### Menus (`menu.ts`, `model-picker.ts`)

- One menu primitive allows one open panel at a time, a new one replacing it. Outside pointerdown, wheel or focus, Esc — not an IME's — and a scroll that moves its anchor close it; the page's own scrolling (the transcript pinning a reply) does not. Below 640px it is a bottom sheet with a dismissing backdrop; `openPanel`'s `title` heads a panel's sheet with it and a close control, and a sheet opened without one has neither.
- Menus support arrow keys, ⌃N ⌃P, ⌃J ⌃K, Home and End; focus returns to the trigger on dismissal. An open menu owns list navigation keys.
- The bar menu provides Session info, System prompt, Browse files, Model & reasoning… and Settings. The model picker groups options by provider and supports reasoning selection.
- Session info shows directory, ID, model, reasoning, context and times, with copy controls for directory and ID.
- System prompt (`system-prompt.ts`) is a read-only modal dialog: the estimated total, a row naming each block `label ~tokens` whose click scrolls to it (wrapping from md, scrolling sideways below), one block per source with its label, path and share, and a Copy of the whole text; a context block read from `…/chains/<id>/AGENTS.md`, outside the session's directory and those above it, is labelled `Bot charter`. It opens before the read lands and says in place why it has nothing to show. ✕ or Esc closes it.
- Charter (`charter.ts`) edits a chain's charter in System prompt's modal: `Charter`, the chain's name and `chains/<id>/AGENTS.md · read by this bot's main session from its next session`; a monospace textarea whose placeholder suggests `Focus:`, `Default repo:`, `Skills:` and `Models:` lines, never written; `N / 4000`, red past it; Cancel and Save, disabled until the read lands, unchanged or over the limit. ⌘/Ctrl+↵ saves. Esc, ✕ and Cancel with unsaved text ask `confirm()` first, Esc taken at its keydown. A failed save is a red `role="alert"` line in the dialog, the text kept. A save closes it; when the chain has a head, the conversation on screen appends `charter saved · applies from the next session — /new starts one`. Its three entries — a Bots tab row, a slot's menu and the empty pane's button — open the same dialog. Below md it is full-screen with 44px buttons and a 16px-or-larger textarea, so iOS does not zoom.

### Chat pane (`chat.ts`, `composer.ts`)

- Transcript: text streams into the turn's bubble under its chip row; a
  tool/reasoning boundary moves it into the steps log as a progress row;
  `turn-end` fills the bubble with the final answer without duplicating it.
  Snapshot reconstruction folds intermediate assistant messages, preserving
  user/system boundaries. Gap/day separators carry an age refreshed every
  minute; exact timestamps on hover.
- **Turn bubble**: every agent turn is one reply bubble (`chat.ts`
  `chipInto`, `data-pending` until its body lands). At its top, one **chip
  row** (`.chip-row`) — the topic tag first, then one chip per thing the turn
  did, in arrival order, no summary, no cap: a cause (a callback, delegation,
  task message — `data-cause`, never a user message), a steps group
  (`N steps · <secs>`, one per stretch of work, a steered input between two;
  live `⟳ N steps · <secs> · writing…`; `failed · …` red, `interrupted · …`
  amber, `restarted · …` grey, `restarted · <secs>` for a turn cut before
  any step), a launched run. On a phone the row is one line that scrolls
  sideways under the table's edge shades, each chip's 2.75rem reach inside it.
  Under the row the body: the reply, `Stayed silent
  — <reason>`, an error on its own material, or nothing for a turn cut short
  before it spoke. The bubble opens at the tail with its first chip or delta;
  the body fills it; a run launched after the reply joins the row's end; a
  user bubble in between leaves a chip-row-only bubble where it was. An
  error is the body only once nothing is in flight — no text streaming, no
  steps group open; a turn's own failure arrives as `turn-end` with `error`
  and then the `error` event, in that order, so the turn-end closes the
  group and the row that follows is the result. One reported mid-flight (a
  notify failure, a title fetch) is a bare row above the bubble, which
  stays pending, its group untouched. Replay builds the same bubbles
  unanimated; a failed turn's steps chip wears a red × live and replayed alike,
  a tool it cut short included. A reply with no chips has no row; a
  chat command's answer is its own open card, never a turn's.
- **Chips** (`turn-activity.ts` `chip`): a cause or steps chip is the button
  (`aria-expanded`) over its own detail, laid under the row in chip order —
  the cause's card, the steps log. Every such chip starts closed and opens
  only by its click, closing the row's other open chip (one detail per
  bubble; other bubbles keep theirs). A run chip has no detail: its click
  opens the run's session (`select`), where its prompt, model and stop are;
  with no session yet or none to open (`console`) it is disabled, a queued
  one's clock and `queued` saying why without a tooltip. A callback whose
  origin carries `ownReply` (its result is the run session's own last reply)
  has no detail either: its click opens that session. Every other callback —
  a goal's end, a failure, a batch, a group, a sessionless run — folds over
  its card; so do a delegation, a task message and a restart. A turn that
  only dispatched the runs a callback answers — no body, one settled steps
  chip of at most 3 steps and 15s, and those runs' chips — is the bubble right
  above the callback's: it hides (`foldDispatch`), and the callback chip folds
  over its card (`ownReply`'s without the reply, its head's session link the
  way in) with `dispatched · N steps · <secs>` and the steps log under it,
  live and replayed alike; a run Pier launches later for its goal or task
  joins the callback's bubble. A run's
  follow-ups still waiting for delivery (`queuedMessages`) show nowhere on
  the web; one delivered shows in the run's session. Off the conversation (a run's
  session), the steps chip of the pane's one bubble opens by itself while
  its turn runs, live
  or replayed, its log (`data-tall`) the pane's height; closed by the
  reader it stays closed in that session, reloads included. Cause chips: `↩ callback · <state> ·
  <run name>`, `↗ delegation · <run name>` (the glyphs are `ui/icons.ts`
  icons), a failed callback's glyph red, an interrupted one's amber. Run chips:
  the state glyph, a word only for a state the glyph undersells, and the run
  name, repainted in place across states. The `tier · model id · reasoning`
  badge (each part only when recorded; below md a tiered badge without its id,
  its tooltip has it) and `<id8>` — the other session's id, a link to it, else
  the run id as text — are a cause card's head, never a chip's; that head drops
  the chip's glyph and `kind · state`. A folding callback's body is the
  child's reply rendered as chat markdown (files route against the child session,
  relative paths against its cwd); a delegation's prompt and a task
  message stay plain text. The steps log: thinking,
  progress, tool rows; a tool row previews its arguments as a lone key's
  value or `key=value` pairs (non-objects as JSON) and reveals args/output, thinking rows
  tail-capped text, the label its last line's last 90 characters started on a word (CJK on a character); an opened log scrolls independently and follows its
  tail; simple replies leave no empty log; interrupted work stays visible. A
  replayed settled log is drawn on its first open, and one whose detail is
  still on the server (`data-lazy`) fetches it then, once. A compaction (Pi's automatic one) leaves one
  system line, `context-compacted`, the only trace it leaves anywhere (§5).
- **Task communication**: runs launched by `pier task run` are run chips of
  the bubble that launched them, updated from `task-status` events; a
  run Pier launched, not a turn (`byPier`: a goal's step, a lead's milestone
  or design final) joins the bubble of its goal's latest chip — outside a
  goal, its task's — else a closed bubble of its own above any turn in
  flight, live and replayed alike; the sidebar lists the runs still
  in flight. The message's
  creation, delivery and expiry each emit `task-status`. Delegation and
  callback inputs are cause chips with a Session link in the head, never
  user messages.
- **Next steps**: a reply's trailing `[label]` line is a row of buttons at
  the bubble's bottom, the only row that sends; a click sends the label as
  a Reply to that bubble (`withQuote`), the composer's own staged quote
  untouched, and the picked row goes away. The last reply of an idle
  session has the live row (indigo). Any other reply's row is muted
  (neutral, `aria-description` "option from an earlier reply") and shown
  only while it is its topic's (`replyTopic`) newest reply on screen, no
  `<done>` of the topic follows it, and that topic is an open item or was not
  at that reply — the nearest `<open>`/`<done>` of it before the reply is a
  `<done>`, or none is on screen; a reply with no topic shows none. Re-checked
  when the items change and on every reply; a running snapshot's last reply
  is an earlier one.
- **Topics**: a reply whose `<topic>`/`<open>`/`<done>` names an item
  (`replyTopic`) is tagged with its problem — a label in a stable hash of the
  problem's colour (`topics.ts` `topicHue`), the only place the colour is on
  the row; the user message above it inherits; untagged rows carry nothing.
  A reply naming none is tagged by the open item holding a run of the
  nearest callback in its bubble or above it (`data-runs`), a user row or
  another reply ending the search; nothing inherits it.
  Tags, their dots, earlier options and a callback's item read only the
  items of the chain on screen (`item.chain.id`), rebuilt on a switch.
  The tag is the problem alone; the stage is the sidebar row's. While the
  item's status (`GET /api/continuous/open`) is `waiting on you` its tags
  carry an amber-700 dot (the row's `waiting on you`, not the unread
  dot), until the user answers: a user message after the topic's newest
  reply on screen that comes before any other reply, or Replies to a row of
  it (a next-step pick included), a session divider between them or not. A
  later reply of the topic dots it again only once the items read after it
  still say `waiting on you` (every `<open>` emits `open-items-changed`, and
  a head's turn end re-reads them). An item waiting on a child session's
  design is answered there, yet a message in the main chat clears its dot.
  Repainted when the items change and on every message. The tag truncates,
  its title the full text. A click opens the topic's item view
  (**Item view** below). On a coarse pointer the tag's hit area is 44px tall, like a chip's,
  without growing the tag.
- **Item view** (`item-view.ts`, [15](15-item-view.md)):
  `#/chain/<id>/item/<encodeURIComponent(problem)>` is the chain's
  pane at the head in one item's company; the hash is the state, so reload
  reopens it. Opened from a topic tag or a sidebar row's Item view.
  - Read: `GET /api/continuous/items/:chain/:problem/turns` →
    `{chain, problem, aliases, closedAt?, sessions: [{sessionId, startedAt, turns: [{index, turn}]}], epoch, lastSeq}`,
    read before the head's `/history`; each session's rows drawn in chain
    order as the pane draws a session, the seed's divider included, a row's
    steps fetched by its own session and `index`; an earlier session's or a
    closed item's rows are read-only, and the head's last row is the one in
    flight only when it is the head's last turn. A hash naming an alias is
    replaced by the item's key. The head's
    stream then opens with `?after=<epoch>:<lastSeq>` of the turns read.
  - Live: a row the tagging (**Topics**) tags with the problem or an alias
    shows; a user row the view sent shows at once, and the reply in flight
    under it until it ends untagged; a divider shows; a clock follows the
    row it stamps; every other row is hidden (`data-item-hidden`), never
    removed from the pane's transcript. A head rotation re-reads the view.
    A tag of the view's own item (its problem or an alias) is only its
    waiting dot, gone when not waiting; another item's tag is as in the pane.
  - A 404 reads the server's `No item "<problem>"` with a Back to the
    conversation button; any other failure reads its error the same way.
  - Bar: the item's dot (`topicColour`) and problem as the title, `×`
    beside it, and ‹; `×`, ‹ and Esc (after a running turn's Stop) return to
    the chain at its tail. Below md `×` is the one way back: ‹, ⌂ and the
    context chip hide (`#bar[data-item]`), so the title has the bar.
  - Composer: a send is `withItem(problem, text)` — `[item: <problem>]` on
    the first line, above a quote block — to `POST /api/continuous/messages`;
    a chat command or skill ask goes unstamped. Every user bubble and queue
    row shows the text without its item line (`splitItem`), the bubble
    carrying the item's tag instead. A user row in the view has no pencil:
    a rewind would drop the rows the view hides.
  - Unread, the dot and next steps follow the pane's rules unchanged; the
    view never pages earlier sessions in.
- **Edit**: any user message; sending rewinds the transcript to it and the
  editor says how many messages that drops. Esc cancels, Enter submits,
  Shift+Enter newline; new input cancels a stale editor; the API rejects a busy
  session and an index the transcript no longer holds.
- **Reply**: every user and assistant row has a Reply control in its gutter
  (`.message-tools`, beside the pencil); pressing it stages that row over the
  composer (`#quote-strip`, per session like the attachment strip, `×` drops
  it) and the send wraps the text with `withQuote` (`core/identity.ts`): a
  `[re <role> <yyyy-mm-dd hh:mm>]` line and a `>` block of the source's first
  240 raw characters, under the speaker header and above the words — text,
  so it survives reload, edit and rotation with no field, and reaches the
  model as its own convention (`agent/roles.ts`). A next-step button never
  takes it, nor a chat command or an ask naming one of the session's skills
  (`isCommandText`, `core/types.ts`); `/tmp` or `/Users/…` is a reply. A user bubble renders the quote as a block above its words — role
  and minute, the excerpt clamped to two lines (a reply's markdown shown as
  plain text, `plain-text.ts` `plainText`; the stored excerpt unchanged), a neutral grey bar — and a click reveals the source
  (`quoteSource`: same role and minute, then the row whose text opens with
  the excerpt); a source not on screen leaves the block inert with a title
  saying so. Only user messages carry quotes.
- **Row gestures** (`row-gestures.ts`, touch pointers only): the toolbar is
  the one list of a row's actions. A swipe right past 56px presses its Reply;
  mostly vertical is the pane's scroll, a start within 24px of the left edge
  is Safari's back swipe or the installed app's sidebar, a row with Reply hidden does not move. A 450 ms
  hold that stays put opens the menu (`menu.ts`, a sheet below `sm`): Reply,
  Copy (the reply's markdown without markers; the row's outline flashes
  green or red), Edit where the toolbar has it, Select text; the release's
  click is eaten (until the next press, when no release follows), an inline
  code span keeps its own hold, an editing row none. A touch row has no
  native selection or callout until Select text, which selects the body and
  lasts, gestures off, until the selection collapses.
- **Pier**: the head's snapshot under earlier sessions
  paged in read-only (no pencil, no next-step buttons), each closed by a
  divider naming the rotation. **Earlier session**, or scrolling to the top,
  pages one more in whole, keeping the reader's position, the pane as it is until
  the head's snapshot is back, and keyboard focus on the pager; the trim cap
  stands down meanwhile. A head opened with fewer than six user and assistant
  messages is drawn in one paint with the two sessions before it, read while its loading state shows. Paging keeps the current event stream active until its reads complete;
  a newer navigation or session load cancels the page before history changes or redraw.
  Each of a page's two reads gives up after 10s; a head read that failed or gave up is redone as a plain load with its loading state.
  Sends take the alias route with the pane's `chain`; a 202 with `switched` moves the pane to that chain; a send whose 202 names
  another head, or a rotation seen on `sessions-changed`, moves the pane to
  the new head, the session just left and the one before it paged in above, painted once when the reads land with the old pane kept until then; a move in progress never holds a later re-list, a failed re-list retries itself (1s doubling to 30s) until one succeeds, reported once per distinct failure meanwhile, and a head snapshot answered `readonly` — rotated past since the chain was read — re-lists and follows instead of drawing, an error row in the pane while the chain cannot name the new head yet; a rotation while Settings is open keeps that route, and returning to the conversation selects the latest head. A seed is a system input card linking the previous session,
  folded into the divider above it (`folds.ts` `foldSeed`; the divider's own words where there is none), trimmed with it;
  a `/status` answer uses the same solid card material and shared open-item rows,
  its chip `/status · <chain>` (its snapshot's `chain`, as the IM note's label), grouped with counts under `Waiting on you`, `In progress` and `Other open`.
  Its optional versioned `origin.statusSnapshot` fixes text, times and full navigation targets at send time;
  `agent/events.ts` validates it on replay, logging malformed snapshots and showing original text with a fallback notice.
  Old text cards retain `origin.sessions` links: full run IDs match exactly, and a shortened prefix links only when unique, with an ambiguity notice otherwise;
  an empty chain's pane shows its bot's face and name over the line that the first message starts it, repainted on each list read, a Charter… button after the line;
  `<main>` wears the `data-accent` of the bot whose conversation or item view is shown, none while Settings is open, and the composer's placeholder is `Message <name>…`.
- **Composer**: **Send** submits while idle; while a turn runs, sending queues
  with `mode:"auto"` (amber clock). **Stop** or Esc aborts the running turn.
  Enter sends, never during IME composition (`isComposing`/229).
  A `transcriptOnly` session — a build lead's, a worker's, any task run's but a
  design lead's — has none: no box, no Stop or Esc, no queue actions, no file drop, no
  Edit, Reply or next steps; its stop and instructions go through the head.
  The box follows each snapshot, so a switch never shows one it would take back.
- **Voice input** (`voice.ts`, `voice-worklet.ts`, `voice-input.ts`): a
  mode switch left of Send exists only when `GET /api/voice` is `available`
  and the browser has `AudioWorkletNode` and `getUserMedia`; voice mode is
  remembered per browser (`localStorage` `pier.voice`) and ignored without
  it. Voice mode puts a `Hold to talk` bar where the draft was, the draft above
  the row at the card's full width while it holds text or a take runs — the
  panel, the take's only display; with an empty draft and no take the composer
  is the one-row bar. Between takes a tap on the draft edits it in voice mode,
  the caret where it landed. While a take runs the card shows the panel's head
  (state, clock, ×) above the draft and, while held, the hint below it. On
  the bar (pointer events, any pointer): a press starts a take; a release at
  300 ms or later finishes it; a slide 64px above the bar's top is a pending
  cancel, sliding back undoes it and a release there cancels; a release
  within 300 ms and 10px is a tap, hands-free, finished by the next press or
  Enter or Space on the bar; `pointercancel` turns the press hands-free;
  Enter or Space starts one hands-free. A take is the microphone, the capture worklet
  (`/app/assets/voice-worklet-<hash>.js`, the channels averaged to mono,
  16 kHz PCM16, a 250 ms frame), `POST /api/voice`, the take's event stream;
  it is recording once the microphone feeds the worklet, upstream's `ready`
  not awaited (the server buffers before it). The press creates the audio
  context, resumed once the stream arrives and again on release. Audio goes
  up one POST at a time, frames that queue meanwhile as one body (≤ 32
  frames). Finishing sends the last frame, then `finish`; `done` ends it. A
  404 or 409 for `audio` or `finish` is the take over on the server: uploads
  stop and the stream's `error` is the reason, the refusal itself only when
  none arrives within 2 s. The microphone and audio context are released on
  every exit. The screen is kept on (`wake-lock.ts`) from the press until the
  microphone is released, asked for again on the press's release and when the
  page is back in view, and left to dim where the browser has no Screen Wake
  Lock or refuses it; text is never sent by itself. The copied resampler's MIT notice
  is `/app/voice.LICENSE-avibe`.
- **Voice text in the draft**: the take holds a span from the caret where it
  started — its final sentences, then the partial. `partial` replaces the
  partial, `final` settles it; takes follow one another from the last one's
  end. Text of a spaced script (not CJK) set after a word or its punctuation
  gets the space a bare sentence lacks. The draft is read-only while a take
  runs and unfocused, a tap on it leaving the focus on the bar; each write
  saves it and scrolls it to the take's end, unless before the write that end
  was more than a line out of view. `done` releases the span. Cancel (the head's ×, Esc, a release in pending cancel), leaving
  the session and `pagehide` remove what the span holds and `DELETE` the
  take; Send finishes the take as a release does and sends the draft once
  `done` has settled its last sentence — a take cancelled or failed meanwhile
  sends nothing and leaves the draft. A Console view over the chat and a head rotation the user did not
  make `DELETE` the take and keep its text, the partial included, in the
  draft it was spoken into. `error` and a refused or missing microphone keep
  the final sentences, drop the partial and post an error row
  `voice input: <reason>`. Every end closes the panel's head.
- **Completion**: a draft
  that is `/` followed by a prefix with no whitespace lists, above the input,
  one flat list — the chain commands (each line from `CHAT_COMMANDS`; the
  table is [11 §Chat commands](11-im-conversation.md#chat-commands)) only in
  the head, then
  `/skill:<name>` for every skill on the snapshot's `skills`, its
  `description` as the line. A row matches on a prefix of its word or of the
  skill name alone (`/pier-t` → `/skill:pier-tasks`). The exact word of a chain
  command hides the list and Enter sends it; a skill word is never exact. A
  chain row fills `/word`; a skill row fills `/skill:<name> `, whose trailing
  space closes the list for the ask. No skills and no chain commands, no list.
  The skills are the snapshot's — the set Pi will expand for this session, so
  a skill switched on appears when the session is next opened, and
  `disable-model-invocation` skills are listed; the composer reads no
  `GET /api/packages`.
  The textarea keeps the caret: ↑/↓ (and ⌃N/⌃P) walk, Enter or Tab fills, a
  tap on a row does the same without blurring the textarea (a finger that
  moved is a scroll, not a pick), Esc closes the
  list until the draft changes. Rows are `.list-row`s (the Files dialog's
  `bg-indigo-50` selection), word in mono, line truncated, `role=listbox`/
  `option` with `aria-selected`, 44px on touch; past eight rows the list
  scrolls inside itself.
- **Queue panel**: `queue-state` snapshots with mode chips; **Steer** inserts
  pending input into the running turn, **Abort & send** aborts the turn and
  resends as a fresh prompt, and **Return to draft** withdraws queued messages
  to the composer. Queued messages join with newlines.
- **Attachments**: paste, drag-drop, `+` → pending strip; each file goes to
  `POST /api/inbox` as it is attached, and on send its `[name](file:///…)`
  marker joins the text, so sent, optimistic and echoed text are identical and
  Enter does not wait on the upload. A file is staged before it is read, so
  an Enter that beats the read or upload waits for it; a failure names the
  file and cause and gives the message and files back. A file removed before sending stays in
  the inbox. The strip is per session, in memory only; a session gone from the
  list releases its previews. User bubbles strip
  markers and render them via `web/ui/attachments.ts`; images open in the
  lightbox.
- **Speaker caption**: a user bubble whose text opens with the speaker header
  (`core/identity.ts`) shows the name above the message and, when the session
  answers an IM, the channel beside it in muted uppercase (`qiqi` `LARK`); the
  header itself is stripped from the bubble. The operator's own web messages
  carry no caption.
- **File references**: an inline code span that is a path with an extension —
  `src/web/ui/chat.ts:481`, and a bare name only when the extension is a
  file-ish one — opens the Files dialog on it, at the named line when it names
  one (the line tinted and centred; in a diff, the new side's number).
  Under a filesystem root (`~`, `/home`, `/tmp`, `/etc`, …) the extension is not
  required, so `~/.pier/workspace` is a reference too; `~` expands to the home the
  listing route reports. Relative paths resolve against the cwd of the session
  that wrote them: a reply's against its session's, a one-run callback card's
  (whose plain-text body links its `` `path` `` spans too) against the run's,
  carried as the origin's `cwd`; a batch callback has none, so its relative
  paths stay plain. A reply relays its children's paths as they were written,
  so one with nothing under the session's cwd tries the cwds the
  conversation's earlier callback cards carried, most recent first, and the
  first that exists wins; the chat forgets them with the transcript. A
  reference is drawn only once `POST /api/fs/exists` (`{paths}` →
  `{exists: boolean[]}`, one request per render batch, every candidate in
  it) says something is there — no dead links; a failed check leaves them
  plain and is reported in the chat. A path under the cwd it resolved from
  opens with that cwd as the tree's root, anything else with
  its own folder as the root; a folder lands there, a path with no row reads
  "No such file: <name>". An attachment card's eye opens its file the same way.
  A pointer press leaves no focus ring on one; a keyboard focus does.
- **Copy**: a fenced block has a Copy button in its corner; any inline code
  span — a file reference included — copies on a 450 ms press-and-hold that
  stays put, flashing green or red in place and swallowing the click it would
  have been. A press that moves is a selection, and on a touch screen the hold
  is ours (no native callout or selection handles over inline code).
- **Download**: a plain click on a download link (an attachment card's, Files' Download)
  shows a note under the bar for 5 s — a filled accent download glyph,
  **Download started** and the file's name below it, on the popover material
  with an accent hairline — inside the open dialog when it was clicked in one; it never says
  the download finished — the page cannot know — and disables nothing.
- **Lightbox**: click magnifies about the point, second click fits; drag pans
  (mouse and finger); scrim, ✕, Esc close; ‹ › and ← / → page the gallery the
  image came from (transcript or strip, never across), hidden for one image.
  Controls pin to the viewport edges; ≥ `md` the image leaves them gutters; on
  a phone the arrows overlay the image (darker fill, white rim).

### Console views

Settings is an overlay route: it opens over its origin, and ✕ or Esc returns to it. It is a full-column view whose header carries its topic tabs, `#version` and `#theme-toggle`; `views.ts` owns the route, and the open tab, the route's topic, is `aria-current="page"`. Files is a modal `<dialog>`, not a route: it stacks over the chat or Settings, and ✕ or Esc leaves what is under it as it was.

- **Settings**: cards or panels on the canvas. Channels: segmented platform
  switch, sticky in the topic's scroller; under Slack's User token field, a
  saved token's owner line from the load's `owner` — `Acting as <name>` grey,
  or amber `User token not verified — <code>` — gone once the field is edited,
  wrapping like the hint on a phone; the chats card names the current bot
  and lists one row per chat under a first row for the platform default. A row
  folds to one line — chevron, name, kind badge, `<cwd> · <model> <thinking>`
  resolved (a value followed from the default grey, one set on the row ink),
  and a chat's enable switch; on a phone the summary takes a second line. The
  chevron opens it in place to its directory, model & reasoning, `Reset to default` while anything is set, and a
  chat's id and Remove (confirms); folding it shows the result. The default's
  directory and model are read-only — the GET's `defaults`, resolved
  server-side on every load — with "Change in Settings" to
  `#/settings/models`. A chat field left empty reads `Default (<resolved value>)`. A row whose owner differs wears an amber badge and, open, a
  one-line stale reason; while any row but the home DM is stale the card ends
  in `Clear stale (N)` (confirms). A DM row carries "This DM is the conversation"
  ([11](11-im-conversation.md)); on, the row's summary, directory and model
  give way to one line pointing at the conversation's ⋯ menu. Vault (`#/settings/vault`): the
  rows `name · level · updated` with Remove (confirms), and the add row —
  name, `auto|approve` segmented with its one-line note, a password field;
  no reveal, filing an existing name replaces it. `?name=X` opens with the
  name filled and the value field focused: the link an agent's `no secret
  named X` error carries. Tasks (`#/settings/tasks`): one row per task —
  name, last run's state and `<age> ago`, trigger and next run — with the pause switch
  (not on manual tasks) and Runs, which opens the newest 20 as rows (state,
  time, source, duration) whose log (error, result, probe, a link to the run's
  session) unfolds in place; defining a task stays `pier task`'s. Bots
  (`#/settings/bots`, `bots.ts`): every chain, the active card over the
  Archived one, each row its face, name and `created` / `archived <age> ago`
  with Open (`#/chain/<id>`, an archived one's history), Rename (a field in the
  row), Appearance, Charter and Archive or Unarchive — the slot menu's writes and
  confirm, a refusal said in the row; archiving the chain on screen stays in
  Settings; the rows follow the sidebar's list, a name being typed left alone. Agent: two panels (what a session is
  made of / what the selected item affords), the global agent dir's only
  (`$PIER_HOME/pi`). An agent file opens in `code.ts`'s viewer; **Edit**/**View** swap,
  rendering the editor's own text; Save keeps `expected` for the conflict check
  and reports saved / unsaved / failed. A file the index marks `readonly`
  (settings.json, written by Pier) opens in the viewer alone with one line on
  where its keys are set. Models: Default model is the launch picker written on
  change, redrawn from the server's answer; a pinned row's ∧/∨ arrows move it,
  staged like any menu edit until Save, since the stored order is the one every
  picker and `pier task --model ?` list; a row's tier select (none /
  hardest / balanced / cheap) puts it on that tier: the first row on a
  tier is what `--model <tier>` takes; Pin model offers
  the whole catalog, so one model may be pinned at several levels (each row its
  own tier), and only the same model at the same level twice is refused; a refused save
  shows the server's error, which names the row and field. Instance: Public URL, Accent (a
  swatch radio group over `GET /api/settings`' `accents`; a pick sets
  `<html data-accent>` at once and `PUT {accent}` behind it, reverting on a
  refusal), Voice input (a Doubao / Qwen / Off segmented control, `PUT
  {voice}`; a saved pick asks `GET /api/voice` again, so Off hides the
  composer's switch without a reload), the browser's notification switch, Reload.
- **Files** (`explorer.ts`, `#files-dialog`; ⋯ Browse files and its chord,
  Agent → Browse files, and a chat file reference all open it, on the current
  session): a directory tree beside a viewer; in a git checkout the
  tree filters to the picked diff's files and unfolds to each change (up to
  `MAX_AUTO_EXPAND` folders); elsewhere only the root's own folders unfold —
  one level down may be `node_modules`. A folder under `chains/` shows its
  chain's name with the id beside it (`GET /api/chains`, read once per open);
  a `memory` folder lists its files newest first. The dialog's own surface
  draws no focus ring when opening focuses it; its controls keep theirs. A selected path opens with its
  ancestors unfolded, its row marked and the diff filter off. Without a
  repository (`GET /api/explorer/git` answers `branch: null`) the branch chip,
  the whole compare band, the changed-only funnel and the diff stepper are
  absent, and an empty folder reads "Empty." rather than "No changes." — the
  filter is not in force. A `.md`/`.markdown` file shows rendered through the
  chat's markdown (sanitized, highlighted, code copy) with a Rendered/Source
  switch in the viewer band; Source — the numbered lines, or the toned diff for
  a changed file — holds for the dialog's life, and a reference naming a line
  opens on it. A changed file renders the diff's head side (the old side when
  deleted); relative images load through `GET /api/fs/file` from the file's
  folder (a leading `/` is the project root), relative links open in Files,
  `#anchors` scroll to the heading, URLs open a new tab. A `.html`/`.htm` file
  opens on Source; Preview, picked per file (session, root and path), shows
  the text (the diff's head side for a changed file) in an
  `<iframe sandbox srcdoc>` with an empty sandbox — opaque origin, no script,
  form, popup or top navigation — prefixed, ahead of every byte of the page,
  with `<base href="about:srcdoc">` (a `#anchor` scrolls in place, any other
  relative link resolves to nothing) and a `Content-Security-Policy` meta that
  loads only inline styles and `data:` media; so the page reaches no cookie,
  API or `GET /api/fs/file`. The shell (`/app/`) answers
  `Content-Security-Policy: frame-src 'self'`, so a link to another site is
  refused in the frame rather than followed. A PDF shows inline in the viewer's frame:
  `GET /api/fs/file` answers `X-Frame-Options: SAMEORIGIN`, every other
  response `DENY`. Audio (mp3, wav, ogg, opus, m4a, aac, flac) and video (mp4,
  m4v, webm, mov) play in the viewer with the browser's own controls, video
  inline on a phone too; a codec the browser lacks says so and points at
  Download, any other failure reads "Could not load". `GET /api/fs/file` answers a single `Range` with 206 (416 past the
  end, the whole file for a multi-range or a stale `If-Range`); an image, PDF,
  audio or video file (SVG excepted) is `inline` unless `download=1`, and only
  a file shown whole is held to the size cap (413) — audio, video and every
  `download=1` stream past it. On a phone the dialog is full-screen, inside the
  safe-area insets, its panes edge to edge without their card, and the tree and
  the viewer are a page each: the compare band folds to one line (the diff, its
  tally, a chevron that unfolds the picker and the filters, for the dialog's
  life); picking a file opens the viewer, whose band is one line — ‹ back to
  the tree, the file's name, Rendered/Source, a download glyph — where above md
  it names the whole path; a message with no file (no folder, a git error, a
  missing path) opens the viewer page too, under no file's name. The viewer
  page is a same-URL history entry: the system's back, Esc and ‹ all return to
  the tree, and ✕ spends the entry; a back on the tree leaves Files.

  The Agent nav, drawn from one `GET /api/packages` answer. The management
  unit is the **package** (a source); its resources are the extensions and
  skills it provides; a resource has one switch wherever it is shown. The
  managed binaries are a section of their own above the packages, drawn from
  `GET /api/settings` and installed by Pier, not Pi. On a phone the nav and the
  pane are a page each, the pane shown exactly while an item is selected: a
  pick opens it; the ‹ in its title band (an error's too), a removed package or
  an index that failed to load returns to the list, where that failure is said.

  | Section | Rows | Actions |
  | ------- | ---- | ------- |
  | Sync | Configuration sync | configuration sync pane |
  | Files | the agent dir's path, then the whitelisted agent files — dim when missing, `read-only` on settings.json, `synced` on a file the subscription manages | the file viewer and editor, under the name one line on what the file is for; an empty file reads `<name> is empty — Edit to write it.` |
  | Tools | one row per managed binary (`rtk`, `rg`, `fd`, `wt`, `jq`) — dim when off, the install error as a second line | tools pane, from a tool (that tool's row marked and scrolled into view): each tool with its switch and binary line (`owner/repo — version at path`, or the error) |
  | **Packages** (tree) | one row per source: built-in `pier` (Pier's own skills `pier-help`, `pier-search`, `pier-slack`, `pier-tasks`, `pier-vault`, `pier-web`; version = Pier's), `local` (`<agentDir>/extensions`, `<agentDir>/skills`), then each installed npm/git/path package; `on` when any resource is; `installing…`/`updating…` on the `busy` one; a configured-but-uninstalled source reads dim. A chevron expands the row into its resources grouped `extensions` / `skills`: name, dim when off, the `state` as a second line (never hover-only), a kind badge only when the same name occurs twice in the package; `pier` and `local` start open, the rest closed, and the fold state survives redraws for the session; picking a resource from a pane opens its package | package pane: source, kind, version, install path, the provided resources each with its switch; for an installed npm/git/path package also **Updates** (checked-at, **Check for updates** — a failed check keeps the last answer), **Update** (npm/git), **Remove** (confirms); while `busy` the buttons are disabled; a refused operation shows the server's `error` in the status line; header action **Add package**: spec input, Pi's security note (packages run with full system access; review the source first), **Install** — the row appears as `installing…` at once and the list is refetched on the answer. Resource pane: the same switch, the `state` line, its package, and the file through `GET /api/fs/file` (a bundled extension has none); a flip here redraws the tree row. **Browse files** (package pane beside the install path, resource pane beside the file's path; absent where there is no directory) opens Files on the package directory, a skill's directory (`SKILL.md` selected) or an extension's file |

  Rules:
  - Every write is the global settings.json's; a project's `.pi/settings.json`
    is not shown or written here.
  - A daily in-process check (`checkForAvailableUpdates`, at boot and every
    24h, the result cached for `GET`) reports updates; installing one is a
    Console click, never automatic for third-party code. Not a Task: the
    check is an SDK call, and the external `pi` CLI is forbidden.
  - The `pier` package's switch state is pier.db settings (`skillsOff`:
    Pier's skills switched off). Every other switch and every package is
    settings.json.
  - settings.json has two writers: `ConfigStore` (the first-boot seed when no
    file exists — docs/deploy.md names its keys — and `writeDefaults`, an
    atomic whole write of the defaults pair) and Pi's `SettingsManager`
    (merge-write of the modified keys under its own lock). Every package operation runs inside
    `ConfigStore`'s write queue with a `SettingsManager` created for that call,
    so Pi reads Pier's latest defaults and touches only `packages`,
    `extensions`, `skills`. The test: write defaults, install a package, read
    both back unchanged.
  - Console-only: no agent tool installs packages; one operation at a time
    (`busy` names the source), 409 for a second.

  Configuration sync (`src/config-sync.ts`; Agent › Sync › Configuration
  sync): one instance publishes, another follows.
  - The document, `GET /config-sync/:token` (no password; the 64-hex token is
    the capability, rotated by Publish, dropped by Revoke): `{schemaVersion,
    instanceId, agent: {files: {SYSTEM.md, AGENTS.md}, providers, defaults},
    modelMenu}` — `providers` without `apiKey`, `headers`, `baseUrl`;
    `defaults` the settings.json pair. `SNAPSHOT_FILES` (`agent/types.ts`)
    is the file list. Publish and subscribe are exclusive per instance.
  - `POST /api/config-sync {action: publish|revoke|subscribe|pause|sync}`
    (`url` with `subscribe`; HTTPS only, not this instance's own link);
    `GET` the `ConfigSyncStatus` (`web/types.ts`). The subscription is the
    hourly task "Configuration sync" (`config-sync-task.ts`), on while
    `enabled`; no sync at boot.
  - The source is the authority. Every sync downloads the whole document and
    replaces every field it carries — the three files, the defaults, the
    menu; a local edit made between two syncs is put back. Each file is
    replaced atomically (temp file, rename); the files are replaced one by one,
    then the menu and the sync record commit in one database transaction. A
    failure the process catches rolls the files already replaced back to their
    previous content (a rollback that itself fails refuses every further write
    until the operator repairs the files and restarts). A process that dies
    between two renames, or after the last one and before the commit, is not
    rolled back: the files it replaced are new, the rest and the menu are old,
    and `lastApplied` does not move. Nothing detects that at boot (no sync at
    boot); the next hourly sync, or Sync now, re-applies the whole document,
    which is the repair. While `enabled`, the Console shows those
    fields as stored and takes no edit: `PUT /api/settings {modelMenu}`,
    `PUT /api/config/defaults` and `PUT /api/config/files/<synced>` answer 409 `Managed by the configuration subscription…`; the
    `/api/config` index marks such a file `managed`, and the Models cards
    and the file viewer carry the one note. Pause to edit. The title model,
    the public URL and project files are the machine's, never synced.
  - Version gate: `schemaVersion` is `CONFIG_SCHEMA_VERSION`, bumped by any
    change to the document's shape (a menu row's fields included). A
    subscriber applies only its own version; any other pauses the
    subscription (`enabled: false`) with an `error` naming both versions,
    shown in red on the panel until the operator upgrades the older instance
    and resumes. No field-level compatibility, no merge.
  - `rtk` is a tool, shown once: its install and removal write and remove
    `<agentDir>/extensions/rtk.ts`, so that file is no `local` row and its
    one switch is the tool's.
  - An enabled skill Pi will not load — frontmatter that does not parse, a
    name another skill already took — reads `not loaded — <Pi's diagnostic>`
    beside a switch that stays on. The verdict is Pi's own `loadSkills` in
    Pi's order, where a package's skill shadows Pier's own of that name.
  - After any package or switch write, idle sessions are recycled as for an
    agent-file save; sessions mid-turn keep what they opened with.
  - One switch, one write: the `pier` package's skills flip through
    `PUT /api/packages/resource` like every other resource; `PUT /api/settings`
    carries no `skill` key.

## Tests

- Backend: vitest + a fake `AgentFactory`/`AgentSession` (the shared one:
  `src/core/session.testkit.ts`). Cover: message → router → session call; SSE replay from
  `Last-Event-ID`; abort route.
- Frontend: Vitest in `src/web/ui/*.test.ts` on the shared fake DOM
  `src/web/ui/dom.testkit.ts` (chains: `chains.test.ts` the list, `views.test.ts` the
  hashes, `main.test.ts` navigation, `drawer.test.ts` tags and order), plus browser interaction checks
  for layout, edit lifecycle, overlays, disclosures and replay. Use the UI/UX
  guide's validation matrix; state browser coverage explicitly.

## Acceptance

- Two browser tabs on one session see identical timelines (fan-out works).
- While a long turn streams: plain send queues (`mode:"auto"`, amber clock;
  queue panel updates via `queue-state`); the queue panel can steer pending
  input into the turn, abort and resend it as a fresh prompt, or return it to
  the composer draft.
- In an isolated test server, restart and reconnect without duplicated events.

## Shared UI vocabulary

- `ui/form.ts` owns the Console's controls — card, field, toggle, inputs,
  select, textarea, badge, empty, `helpBadge`; `.btn`/`.btn-primary` in
  `style.css` are its button. New Console surfaces start from it.
- `ui/icons.ts`: Lucide from named imports. Shell `data-icon` slots initialize
  once at boot (IDs, classes and cached references kept); dynamic views create
  icons as they render; no library-wide scan or observer. The native select
  chevron is a CSS background from the same ChevronDown node.
- `ui/dom.ts`: `h()`, `$()`, `detailsRow()`, `prose()` (inline markdown via the
  bundled `marked`/DOMPurify).
- A turn that says nothing still renders `Stayed silent — <reason>`, its
  bubble (`data-silent`), an open-items note to the head beside it and the
  silent ones right after it folded under one
  `· N background updates` line (`folds.ts` `foldSilence`, recomputed from the
  rows), closed until clicked; a bubble whose chip is failed, interrupted,
  queued or running stays out of the fold until the next recompute finds it
  settled. A turn that answered a cause and ended, not cut, with only its
  chips is silent too, its chips the whole bubble. Missing
  replies and failures never look like blank content or deliberate silence
  (principle 5).
- `overflow-hidden` on a card clips any popover inside it. The document never
  scrolls; every scrollable region is an inner pane with sticky headers.

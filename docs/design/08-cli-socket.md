# CLI socket (design)

`$PIER_HOME/pier.sock` is how the `pier` CLI reaches the running instance:
`pier vault run`, `pier slack` (as the user, or a vault resolve), `pier task`, `pier web`,
`pier search` and `pier login`. `node:http`
on a Unix socket, mode `0600`, unlinked on start and on exit; the permission
bits are the whole auth (`src/socket.ts`). Not a workbench route: plaintext
crosses this socket into a local process of Pier's user and nowhere else.

## Identity

Every request body carries `sessionId`, the calling session. It is identity,
not authentication — the `0600` bits are the boundary; the id is the audit
key (`vault resolve NAME by session <id>`) and the caller `pier task`
operates as (ownership, the supervised-run refusal, callback target).

- The CLI reads `PIER_SESSION_ID` and nothing else. The shim Pier writes to
  `~/.pier/tools/bin/pier` (`writePierShim`, `src/tools.ts`) is the one line
  that names the harness: `export PIER_SESSION_ID="${PIER_SESSION_ID:-$PI_SESSION_ID}"`,
  so an explicit `PIER_SESSION_ID` wins.
- Missing or empty → `400 {error: "PIER_SESSION_ID is required"}`; an id Pier
  cannot locate (live in the router, or a transcript on disk) →
  `403 {error: "<id> is not a session of this Pier"}`. The CLI prints either
  as one `pier: <error>` line, exit 2, before any route's answer is read.
  A terminal outside a session has no id and gets the 400 — except on
  `/login`, which a terminal types as often as a turn and which answers
  nothing a session scopes; it reads no id at all.

## Protocol

`POST <route>`, body a JSON object, ≤64 KiB (past that `413 {error: "body
exceeds 64 KiB"}`, answered before the rest is read). Any other method or
path is `404`; a body that is not a JSON object is `400`. The CLI waits 30 s
for an answer — 120 s on `/web`, which waits on a provider, and 300 s on
`/slack`, which sits through Slack's rate-limit waits.

| Route | Body | Answers |
| --- | --- | --- |
| `/resolve` | `{sessionId, names: string[]}` | `200 {values}` — `{NAME: {kind: "plain" \| "record", value}}`; `404 {error: "no secret named X", file}` where `file` is `<publicUrl>/app/#/settings/vault?name=X` (loopback when no public URL is set); `423 {error: "locked — <reason>"}`; `400` for names that are not a non-empty list of vault names; `500 {error}` for anything else ([07-vault.md](07-vault.md)) |
| `/task` | `{sessionId, params}` — `params.operation` is `run`, `message`, `save`, `list`, `pause`, `resume`, `archive`, `runs`, `stats`, `cancel` or `recover` ([09-tasks-cli.md](09-tasks-cli.md)) | `200 {result}`; `422 {error}` with the operation's own message for anything it refused — `handleTask` (`tasks/operations.ts`) is the one validator, and the CLI does none |
| `/search` | `{sessionId, params: {q?, around?, limit?, since?, role?, in?}}` — `q` the words, every term in one message; `around` ms, the replay instead of `q`: `limit` messages in time order, `floor(limit/2)` before it and the rest at or after, a short side giving its slack to the other, `in` the conversation unless it names a session; `limit` 1–50, default 10; `since` ms, messages at or after it; `role` `user` \| `assistant`; `in` `main` (every `main_chain` member; `pier` its older spelling) or one session id | `200 {result: {hits}}`, each hit `{sessionId, at, role, place, pier, text}`: Pier's messages first, then every other session's, each by rank then newest — a replay oldest first; `place` is `Pier` or the session's title now (its id when gone); `text` the message with chat markup off, cut to 600 characters around its first match with `…` at a cut, whole in a replay; `422 {error}` for an empty `q` without `around`, a non-integer or negative `around`, `q`, `since` or `role` beside `around`, or a refused scope (a `limit` outside 1–50, a non-integer or negative `since`, another `role`, an `in` that is not a non-empty string). The CLI resolves `--since <N>h\|<N>d\|YYYY-MM-DD` (local midnight) and `--around "YYYY-MM-DD HH:MM"\|YYYY-MM-DD` (local) to ms — a bad `--since`, `--role` or `--around`, words, `--since` or `--role` beside `--around`, or a second `--in`, is a `search:` line and the usage, exit 2, never asking the socket — and prints one line per hit — `<YYYY-MM-DD HH:MM> · <place> · <role>: <text>`, `text` on one line — or the object with `--json`; no hits prints `no hits` and exits 0 |
| `/chain` | `{sessionId, params}` — `params.op` is `new` (`name`, `glyph?`, `accent?`) or `set` (`query`, `name?`, `glyph?`, `accent?`, `null` clearing a face field) | `200 {result: {id, name}}`; `422 {error}` with `core/chains.ts`'s own `chain: …` refusal — `Chains.operation` judges by `PATCH /api/chains/:id`'s rules, the CLI checks argv shape only (a bad one is a `chain:` line and the usage, exit 2); `new` never switches the current bot, and every write sends `chains-changed` |
| `/login` | `{}` | `200 {url}` — `<publicUrl>/login/<token>` (loopback when no public URL is set); the token is 32 random bytes, single use, dead after two minutes, at most 10 outstanding (oldest evicted); every unspent link dies with a password change or a sign-everyone-out, and the URL is a credential — redact `/login/*` in proxy logs. `GET /login/:token` opens a browser session on the login throttle and redirects to `/app/`; a stale or unknown token is the form with "That sign-in link has expired." (401) and counts as a failed guess; `HEAD` is 405 so a link checker cannot spend it; answers are `no-store`, `no-referrer`. Passkeys do not gate it: the socket's `0600` bits are the door — any process of Pier's user, an agent's shell included, may mint one |
| `/slack` | `{sessionId, params}` — `params.op` is `whoami`, `call` (`method`, `params`), `download` (`file`, `path` absolute), `post` (`channel`, `thread_ts?`, `text`), `upload` (`channel`, `thread_ts?`, `path` absolute, `comment?`), `edit` (`channel`, `ts`, `text`), `delete` (`channel`, `ts`) or `confirm` (`id`) | `200 {result}`: `whoami` `{owner: {id, name} \| null, bot}`, `call` Slack's body, `download` `{path, bytes}`, a send `{channel, ts}`, an upload `{channel, file, name, thread_ts?}`, a new target or a delete `{draft, to}`, a confirmed delete `{channel, ts, deleted}`; `422 {error}` for Slack's own `slack <method>: <code>`, `<method>: not allowed as the user`, `no user token (Console → Channels → Slack)`, `<channel> <ts>: not sent by Pier as the user`, `draft <id>: unknown or expired — post again`, `draft <id>: confirm in the turn after the user's click`, `outcome unknown — check the channel before sending again`, `path: …`, `the user token lacks files:write — …`. `channels/slack-user.ts` validates and holds the user token; the CLI never sees it ([04](04-im-channels.md#agent-access-the-platform-from-a-shell)) |
| `/web` | `{sessionId, params}` — `params.op` is `search` (`query`, `language_mode?`, `allowed_domains?`, `blocked_domains?`, `backend?`) or `fetch` (`url`, `prompt?`, `mode?`) | `200 {result: {text, details}}`; `422 {error}` for a refused field, no backend with auth, a URL that is not public HTTP(S), or a provider failure — `parseWebParams`/`runWeb` (`websearch/run.ts`) validate, the CLI checks argv shape only; the model auth is the instance's (`WebContext`), the caller's active model a candidate |

## Failure lines

| stderr | exit | When |
| --- | --- | --- |
| `pier: Pier is not running (no $PIER_HOME/pier.sock)` | 2 | no socket, or nobody behind it |
| `pier: PIER_SESSION_ID is required` | 2 | the env has no session |
| `pier: <id> is not a session of this Pier` | 2 | a foreign or stale id |
| `pier: body exceeds 64 KiB` | 2 | a `--prompt -` too large for one request |
| `pier: Pier did not answer within 30 s` | 2 | Pier is up but stuck (`120 s` on `/web`, `300 s` on `/slack`) |
| `pier: unreadable answer from $PIER_HOME/pier.sock (status N)` | 2 | something other than Pier answered |
| `vault: …` | 2 | a `/resolve` route answer ([07-vault.md](07-vault.md)) |
| `task: …` | 1 | a `/task` route answer (`skills/pier-tasks/SKILL.md`) |
| `web: …` | 1 | a `/web` route answer (`skills/pier-web/SKILL.md`) |
| `search: …` | 1 | a `/search` route answer |
| `slack: …` | 1 | a `/slack` route answer (`skills/pier-slack/SKILL.md`) |
| `chain: …` | 1 | a `/chain` route answer (`skills/pier-help/SKILL.md`) |

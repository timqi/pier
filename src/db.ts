// The one connection, and the one place the schema is written down: one ordered
// list of migrations, applied in one transaction before any store exists.
// `user_version` is per database, not per table, so the schema cannot be
// spread across modules.

import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { logger } from "./log.js";
import { PIER_DB } from "./paths.js";

const log = logger("db");

/** Per kind, because full copies are large and a run of releases must not
 *  evict the pre-migration copies. */
const KEEP_BACKUPS = 3;

/** Two Pier processes on one PIER_HOME contend at boot, when both want to
 *  migrate; failing instantly turns a restart race into a crash loop. */
const BUSY_TIMEOUT_MS = 5_000;

/** Append-only, never edited: index + 1 is the `user_version` after that entry.
 *  Fix a mistake with the next one — somebody's database already ran the old one. */
const MIGRATIONS: readonly string[] = [
  // 1 — the 0.0.1 schema.
  `
  -- The single credential in front of every HTTP surface.
  CREATE TABLE auth (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- Instance facts that are neither a credential nor per-session.
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Workbench bookkeeping; unread = a turn finished that no client acknowledged.
  CREATE TABLE session_state (
    session_id TEXT PRIMARY KEY,
    pinned INTEGER NOT NULL DEFAULT 0,
    unread INTEGER NOT NULL DEFAULT 0
  );

  -- One document per platform: credentials, defaults, chats, bound users.
  CREATE TABLE channels (
    platform TEXT PRIMARY KEY,
    json TEXT NOT NULL
  );

  -- Durable conversation → session routing for IM channels.
  CREATE TABLE conversations (
    channel_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (channel_id, conversation_id)
  );

  -- Reaction receipts still to be cleared. message_id is TEXT: a Slack ts is
  -- 1761234567.123456, which no float holds exactly.
  CREATE TABLE receipts (
    platform TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (platform, chat_id, message_id)
  );

  -- Scheduled work: the JSON is the document, the columns beside it are only
  -- what a query filters or orders by.
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE TABLE task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    queued_at INTEGER NOT NULL,
    state TEXT NOT NULL,
    callback_state TEXT,
    json TEXT NOT NULL
  );
  CREATE INDEX task_runs_task_time ON task_runs(task_id, queued_at DESC);
  CREATE TABLE task_messages (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX task_messages_run_time ON task_messages(run_id, created_at);
  CREATE TABLE task_groups (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    callback_state TEXT,
    finished_at INTEGER,
    json TEXT NOT NULL
  );
  `,
  // 2 — provider credentials.
  `
  -- One row per provider (key = provider id), value sealed by secrets.ts.
  CREATE TABLE credentials (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // 3 — what a restart cut off, told to the chat at next boot.
  `
  -- Notes a restart owes a chat; each row is delivered at next boot, then cleared.
  CREATE TABLE restart_ledger (
    id INTEGER PRIMARY KEY,
    channel_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // 4 — Projects can render from SQLite without scanning every Pi transcript.
  `
  ALTER TABLE session_state ADD COLUMN cwd TEXT;
  ALTER TABLE session_state ADD COLUMN title TEXT;
  ALTER TABLE session_state ADD COLUMN created_at INTEGER;
  `,
  // 5 — Web Push.
  `
  -- One row per browser that asked to be notified, as the Push API described it.
  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- This instance's VAPID key pair; every subscription is bound to it, so it
  -- is never rotated on its own.
  CREATE TABLE push_identity (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  // 6 — manual order in the session list.
  `
  -- NULL sorts on top, so a fresh database needs no backfill.
  ALTER TABLE session_state ADD COLUMN sort INTEGER;
  ALTER TABLE session_state ADD COLUMN project_sort INTEGER;
  `,
  // 7 — the session listing, so a transcript is read once.
  `
  -- One row per session file, derived from disk and disposable. A row whose
  -- (size, mtime) match is trusted unopened; parsed_bytes is where reading resumes, always a line boundary.
  CREATE TABLE session_index (
    path TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    cwd TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    name TEXT,
    first_message TEXT,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    parsed_bytes INTEGER NOT NULL
  );
  `,
  // 8 — working-set lease columns (dropped again in 9 and 11).
  `
  ALTER TABLE session_state ADD COLUMN kept INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE session_state ADD COLUMN last_active INTEGER;
  `,
  // 9 — drop the columns that mirrored the transcript.
  `
  ALTER TABLE session_state DROP COLUMN title;
  ALTER TABLE session_state DROP COLUMN created_at;
  ALTER TABLE session_state DROP COLUMN last_active;
  `,
  // 10 — pinned_at (dropped again in 11).
  `
  ALTER TABLE session_state ADD COLUMN pinned_at INTEGER;
  `,
  // 11 — the lease is gone, so both of its columns are.
  `
  ALTER TABLE session_state DROP COLUMN kept;
  ALTER TABLE session_state DROP COLUMN pinned_at;
  `,
  // 12 — the cross-process tools sync lock.
  `
  -- One row: token says who holds the lock, heartbeat_at says they are still alive.
  CREATE TABLE tools_sync_lock (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    token TEXT NOT NULL,
    heartbeat_at INTEGER NOT NULL
  );
  `,
  // 13 — web sessions.
  `
  -- One row per signed-in browser; only the cookie token's SHA-256 is stored,
  -- deleting a row is revocation, and the session ends one TTL after seen_at.
  CREATE TABLE web_sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen_at INTEGER NOT NULL,
    ip TEXT NOT NULL,
    agent TEXT NOT NULL
  );
  `,
  // 14 — a push subscription belongs to the web session that made it.
  `
  -- Rebuilt: a foreign key cannot be added to an existing table.
  DROP TABLE push_subscriptions;
  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    session_id TEXT NOT NULL REFERENCES web_sessions(id) ON DELETE CASCADE
  );
  `,
  // 15 — indexes for the scheduler's once-a-second sweep.
  `
  CREATE INDEX task_runs_callback_state ON task_runs(callback_state);
  CREATE INDEX task_messages_state ON task_messages(state);
  `,
  // 16 — an indexable next-due value, with the JSON still the only record.
  `
  -- A disabled or archived task has no next run, so NULLs stay out of the index.
  ALTER TABLE tasks ADD COLUMN next_run_at INTEGER
    GENERATED ALWAYS AS (json_extract(json, '$.nextRunAt')) VIRTUAL;
  CREATE INDEX tasks_due ON tasks(next_run_at) WHERE next_run_at IS NOT NULL;
  `,
  // 17 — stable global pages, including sparse lists with unmatched probes hidden.
  `
  CREATE INDEX task_runs_time_id ON task_runs(queued_at DESC, id DESC);
  CREATE INDEX task_runs_visible_time ON task_runs(queued_at DESC, id DESC)
    WHERE NOT (state = 'succeeded' AND json_extract(json, '$.matched') IS 0);
  `,
  // 18 — runs by delegating session.
  `
  CREATE INDEX task_runs_invoked_by ON task_runs(json_extract(json, '$.invokedBySessionId'), queued_at DESC);
  `,
  // 19 — pinned now means "stuck to the top"; nobody put a historical session there.
  `
  UPDATE session_state SET pinned = 0;
  `,
  // 20 — sort becomes the rank in the working set the session list keeps on top; pinned goes.
  `
  -- Pinned rows seed the set at rank -1, capped at the set's size (8).
  UPDATE session_state SET sort = -1 WHERE pinned = 1 AND sort IS NULL;
  UPDATE session_state SET sort = NULL WHERE pinned = 0;
  UPDATE session_state SET sort = NULL WHERE session_id IN (
    SELECT session_id FROM session_state WHERE sort IS NOT NULL
    ORDER BY sort, session_id LIMIT -1 OFFSET 8
  );
  ALTER TABLE session_state DROP COLUMN pinned;
  `,
  // 21 — unread is only written for web sessions now; clear the marks nobody could ack.
  `
  UPDATE session_state SET unread = 0;
  `,
  // 22 — message search.
  `
  -- One row per user message and assistant reply, keyed by transcript path.
  -- Trigram: substring match with no word segmentation, which CJK text has none of.
  CREATE VIRTUAL TABLE session_fts USING fts5(
    text, session_id UNINDEXED, path UNINDEXED, role UNINDEXED, at UNINDEXED,
    tokenize = 'trigram'
  );
  -- Every row goes so the next scan re-reads each transcript and fills the table above.
  DELETE FROM session_index;
  `,
  // 23 — the vault: named secrets `pier vault run` injects into one command.
  `
  -- name is an env-var name (^[A-Z][A-Z0-9_]{0,63}$). value is a sealed
  -- envelope (auto) or a vt:// record (approve): the shape is the level.
  CREATE TABLE vault (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // 24 — channel credentials move into the vault under fixed names (channels/config.ts).
  `
  -- The blob moves verbatim: same DEK, no decrypt, so this runs locked like
  -- every migration. A name filed in the vault first wins (DO NOTHING); the
  -- channel copy is dropped either way.
  WITH moved(platform, path, name) AS (VALUES
    ('slack', '$.token', 'SLACK_TOKEN'), ('slack', '$.appToken', 'SLACK_APP_TOKEN'),
    ('lark', '$.token', 'LARK_APP_ID'), ('lark', '$.appToken', 'LARK_APP_SECRET'))
  INSERT INTO vault(name, value, updated_at)
    SELECT moved.name, json_extract(channels.json, moved.path), CAST(strftime('%s', 'now') AS INTEGER) * 1000
    FROM moved JOIN channels ON channels.platform = moved.platform
    WHERE json_extract(channels.json, moved.path) <> ''
    ON CONFLICT(name) DO NOTHING;
  UPDATE channels SET json = json_remove(json, '$.token', '$.appToken');
  `,
  // 25 — the mid-run decision channel is gone; a control message is steer or follow_up.
  `DELETE FROM task_messages WHERE json_extract(json, '$.kind') IN ('progress', 'decision', 'reply');`,
  // 26 — a session created from the panel is re-created from its own launch
  // record (channels/conversations.ts); the index serves the session → thread lookups.
  `
  ALTER TABLE conversations ADD COLUMN launch TEXT;
  CREATE INDEX conversations_session ON conversations(session_id);
  `,
  // 27 — passkeys (web/passkeys.ts): while one row exists the password is off.
  `
  -- id is the credential id (base64url); public_key a JWK, never private material.
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    public_key TEXT NOT NULL,
    sign_count INTEGER NOT NULL,
    transports TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  `,
  // 28 — the continuous conversation's sessions in order (core/chain.ts); the
  // head is the newest, and the transcripts are the record.
  `
  CREATE TABLE main_chain (
    session_id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    reason TEXT NOT NULL
  );
  `,
  // 29 — runs by the session they run in: a session's role, asked on every open,
  // every `pier task` call and every callback.
  `
  CREATE INDEX task_runs_target ON task_runs(json_extract(json, '$.targetSessionId'), queued_at);
  `,
  // 30 — a session the operator closed leaves the session list until a human speaks to it (web/session-state.ts).
  `ALTER TABLE session_state ADD COLUMN closed INTEGER NOT NULL DEFAULT 0;`,
  // 31 — the continuous conversation's open items, written from the head's
  // `<open>`/`<done>` markers (tasks/open-items.ts); run_ids a JSON array.
  `
  CREATE TABLE open_items (
    problem TEXT PRIMARY KEY,
    stage TEXT NOT NULL,
    run_ids TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // 32 — the working set and the closed flag go; unread is all the workbench keeps.
  `
  ALTER TABLE session_state DROP COLUMN sort;
  ALTER TABLE session_state DROP COLUMN closed;
  `,
  // 33 — columns written and never read.
  `
  ALTER TABLE session_state DROP COLUMN cwd;
  ALTER TABLE session_state DROP COLUMN project_sort;
  ALTER TABLE conversations DROP COLUMN updated_at;
  ALTER TABLE restart_ledger DROP COLUMN created_at;
  ALTER TABLE push_identity DROP COLUMN created_at;
  `,
  // 34 — turns in flight, so a stop of any kind resumes them at boot (src/stop.ts).
  `
  -- queued: Pi's in-memory queue as a JSON array, written only by a clean stop;
  -- at: the last write, which the resume reads as the moment Pier went down.
  CREATE TABLE turns_in_flight (
    session_id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    queued TEXT,
    at INTEGER NOT NULL
  );
  `,
  // 35 — a chat's launch value equal to its platform's becomes "follow" (channels/config.ts `launch`).
  `
  -- Per field; channels.json spelled out because json_each has a json column.
  UPDATE channels SET json = json_set(json, '$.chats', (
    SELECT json_group_array(json_set(chat.value,
      '$.cwd', iif(chat.value ->> '$.cwd' = channels.json ->> '$.cwd', '', chat.value ->> '$.cwd'),
      '$.model', iif(chat.value -> '$.model' = channels.json -> '$.model', json('null'), chat.value -> '$.model'),
      '$.thinking', iif(chat.value ->> '$.thinking' = channels.json ->> '$.thinking', NULL, chat.value ->> '$.thinking')
    ) ORDER BY chat.key) FROM json_each(channels.json, '$.chats') AS chat
  ))
  WHERE json_type(json, '$.chats') = 'array';
  `,
  // 36 — goals: a `--rounds` run's review/fix loop (tasks/goals.ts), its fields in json;
  // a run of one names it in json.goalId.
  `
  CREATE TABLE goals (
    id TEXT PRIMARY KEY,
    root_run_id TEXT NOT NULL UNIQUE,
    current_run_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    json TEXT NOT NULL
  );
  CREATE INDEX goals_live ON goals(finished_at) WHERE finished_at IS NULL;
  `,
  // 37 — the home chat's status: a message's reaction per open item (dropped
  // by 38) and the one status message per chat.
  `
  CREATE TABLE item_receipts (
    platform TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    problem TEXT NOT NULL,
    reaction TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (platform, chat_id, message_id)
  );
  CREATE TABLE status_messages (
    platform TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    text TEXT NOT NULL,
    behind INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (platform, chat_id)
  );
  `,
  // 38 — the home chat wears no reactions; its open items' receipts go.
  "DROP TABLE item_receipts;",
  // 39 — the Pages project rows nothing reads any more.
  "DELETE FROM settings WHERE key IN ('pagesProject', 'pagesUrl');",
  // 40 — an open item keeps its record after `<done>` (tasks/store.ts `markOpenItems`):
  // closed_at null while open; aliases its earlier keys, sessions the head sessions
  // that wrote it, JSON arrays.
  `
  ALTER TABLE open_items ADD COLUMN closed_at INTEGER;
  ALTER TABLE open_items ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE open_items ADD COLUMN sessions TEXT NOT NULL DEFAULT '[]';
  `,
  // 41 — named chains (core/chains.ts), each with its own heads and open items; the
  // migration's 'main' takes every existing row. Both tables are rebuilt under their
  // own names: a REFERENCES column with a default cannot be added to a filled table,
  // and an older Pier still finds open_items. home_chain is the home chat's current chain.
  `
  CREATE TABLE chains (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    archived_at INTEGER
  );
  INSERT INTO chains VALUES ('main', 'Main', CAST(unixepoch('subsec') * 1000 AS INTEGER), NULL);
  CREATE TABLE main_chain_v2 (
    session_id TEXT PRIMARY KEY,
    chain_id TEXT NOT NULL DEFAULT 'main' REFERENCES chains(id),
    started_at INTEGER NOT NULL,
    reason TEXT NOT NULL
  );
  INSERT INTO main_chain_v2(session_id, chain_id, started_at, reason)
    SELECT session_id, 'main', started_at, reason FROM main_chain ORDER BY rowid;
  DROP TABLE main_chain;
  ALTER TABLE main_chain_v2 RENAME TO main_chain;
  CREATE INDEX main_chain_chain ON main_chain(chain_id, started_at);
  CREATE TABLE open_items_v2 (
    chain_id TEXT NOT NULL DEFAULT 'main' REFERENCES chains(id),
    problem TEXT NOT NULL,
    stage TEXT NOT NULL,
    run_ids TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    aliases TEXT NOT NULL DEFAULT '[]',
    sessions TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (chain_id, problem)
  );
  INSERT INTO open_items_v2(chain_id, problem, stage, run_ids, updated_at, closed_at, aliases, sessions)
    SELECT 'main', problem, stage, run_ids, updated_at, closed_at, aliases, sessions FROM open_items ORDER BY rowid;
  DROP TABLE open_items;
  ALTER TABLE open_items_v2 RENAME TO open_items;
  CREATE TABLE home_chain (
    chain_id TEXT NOT NULL REFERENCES chains(id)
  );
  `,
  // 42 — when an item's first `<open>` was written (tasks/store.ts `openItem`); an existing row
  // takes its earliest run's queue time, null when none is in the ledger.
  `
  ALTER TABLE open_items ADD COLUMN opened_at INTEGER;
  UPDATE open_items SET opened_at = (SELECT MIN(queued_at) FROM task_runs WHERE id IN (SELECT value FROM json_each(open_items.run_ids)));
  `,
  // 43 — chains are always on: the Chain mode switch's row goes. Archived chains stay archived.
  `
  DELETE FROM settings WHERE key = 'chainMode';
  `,
  // 44 — the chat list 35 stored as a JSON string on SQLite 3.54, which drops the subquery's
  // JSON subtype, becomes the array again.
  `
  UPDATE channels SET json = json_set(json, '$.chats', json(json ->> '$.chats'))
  WHERE json_type(json, '$.chats') = 'text'
    AND iif(json_valid(json ->> '$.chats'), json_type(json ->> '$.chats'), NULL) = 'array';
  `,
  // 45 — a chain's face (core/chains.ts): an ACCENTS key and one grapheme, NULL for the
  // creation-order rotation and the name's first letter.
  `
  ALTER TABLE chains ADD COLUMN accent TEXT;
  ALTER TABLE chains ADD COLUMN glyph TEXT;
  `,
  // 46 — what Pier sent as the Slack user (channels/slack-user.ts): the conversation Slack
  // answered, and the id the send was addressed to (a `U…` opens a DM under a `D…`).
  `
  CREATE TABLE slack_sends (
    channel TEXT NOT NULL,
    ts TEXT NOT NULL,
    target TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (channel, ts)
  );
  CREATE INDEX slack_sends_target ON slack_sends(target);
  `,
  // 47 — Pier keeps no record of what it sent as the Slack user.
  `
  DROP TABLE slack_sends;
  `,
  // 48 — sessions on Claude Code or Codex (agent/runtime-store.ts): the row exists before the
  // first prompt; the inputs are what the runtime's own transcript cannot say.
  `
  CREATE TABLE runtime_sessions (
    id TEXT PRIMARY KEY,
    runtime TEXT NOT NULL,
    native_id TEXT,
    cwd TEXT NOT NULL,
    name TEXT,
    title TEXT,
    created_at INTEGER NOT NULL,
    modified_at INTEGER NOT NULL,
    model TEXT,
    thinking TEXT,
    prompt TEXT
  );
  CREATE TABLE runtime_inputs (
    session_id TEXT NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
    input_id TEXT NOT NULL,
    origin TEXT,
    state TEXT NOT NULL,
    text TEXT NOT NULL,
    at INTEGER NOT NULL,
    settled_at INTEGER,
    tokens INTEGER,
    error TEXT,
    PRIMARY KEY (session_id, input_id)
  );
  `,
];

/** `BEGIN IMMEDIATE`: taking the write lock up front turns a race with another
 *  Pier process into a wait, where deferred would be SQLITE_BUSY halfway through. */
export function transact<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Prepared statements memoized by SQL; callers hand it the same handful of
 *  strings forever. SQL built per call does not belong here: the cache is unbounded. */
export function statements(db: DatabaseSync): (sql: string) => StatementSync {
  const cache = new Map<string, StatementSync>();
  return (sql) => {
    let stmt = cache.get(sql);
    if (!stmt) cache.set(sql, (stmt = db.prepare(sql)));
    return stmt;
  };
}

let shared: DatabaseSync | undefined;

/** The process's one connection; a test passes `openDb(":memory:")` instead. */
export const pierDb = (): DatabaseSync => (shared ??= openDb(PIER_DB));

/** A restore point per release, schema migration or not. `version` is the Pier
 *  that produced the database: restoring one means reinstalling the code that
 *  speaks its schema, so the name carries that half of the pair. */
export function backupDb(version: string, path = PIER_DB): string | undefined {
  if (!existsSync(path)) return undefined;
  // In a filename, so no separator or traversal.
  const safe = version.replaceAll(/[^0-9A-Za-z.+-]/g, "_") || "unknown";
  const bak = join(backupsDir(path, true), `${basename(path)}.release-${safe}.bak`);
  copyDatabase(path, bak);
  log.info(`pre-update backup: ${bak}`);
  prune(releases(path));
  return bak;
}

/** `migrations` is injectable only so tests can exercise an upgrade. */
export function openDb(path: string, migrations: readonly string[] = MIGRATIONS): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  // Timeout first: two processes booting together contend on the WAL switch
  // itself, and journal_mode cannot change inside a transaction.
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA journal_mode = WAL");
  // DatabaseSync is synchronous, so WAL's per-commit fsync would be the event
  // loop's wait. NORMAL survives a process crash; only power loss costs anything.
  db.exec("PRAGMA synchronous = NORMAL");
  // Off by default in SQLite; per connection, and a no-op inside a transaction.
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, path, migrations);
  if (path !== ":memory:") restrict(path);
  return db;
}

/** Upgrades only: a database from a newer Pier is refused, since old code would
 *  write the new schema's tables and lose what it did not know about. */
function migrate(db: DatabaseSync, path: string, migrations: readonly string[]): void {
  const { user_version: at } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  const target = migrations.length;
  if (at > target) {
    // Name the snapshot that exists: the operator is reading this because the
    // service will not start.
    const newest = path === ":memory:" ? undefined : snapshots(path)[0]?.file;
    throw new Error(
      `${path} is at schema ${at}, this Pier speaks ${target}: a database is ` +
        `never downgraded. Restore ${newest ?? `a copy from ${backupsDir(path)}`}, or run the newer Pier.`,
    );
  }
  // Version 0 with tables predates versioning; migration 1 assumes an empty file.
  if (at === 0 && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) {
    throw new Error(
      `${path} predates schema versioning and cannot be upgraded — nothing was changed. ` +
        `Move the file aside and restart; channel credentials, tasks and the password start over.`,
    );
  }
  if (at === target) return;
  // Statements and version number in one transaction: a version describing a
  // schema the database does not have is worse than a crash.
  db.exec("BEGIN IMMEDIATE");
  // Re-read inside the lock: the process that waited must not replay what the
  // winner already committed.
  const { user_version: locked } = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  if (locked >= target) {
    db.exec("ROLLBACK");
    if (locked > target) {
      throw new Error(`${path} advanced to schema ${locked} while this Pier was waiting; it speaks ${target}`);
    }
    log.info(`schema already at ${locked}, migrated by another process`);
    return;
  }
  // Under the write lock: a read-only connection may VACUUM while this one
  // holds RESERVED, and other Pier starts wait instead of racing on the .tmp.
  if (locked > 0 && path !== ":memory:") {
    try {
      snapshot(path, locked);
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  let step = locked;
  try {
    for (; step < target; step++) db.exec(migrations[step]!);
    db.exec(`PRAGMA user_version = ${target}`);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    // Which one, and that the database is untouched: a bare SQLite error says neither.
    throw new Error(
      `migration ${step + 1} failed on ${path} — nothing was changed: ${String(err)}`,
      { cause: err },
    );
  }
  log.info(locked === 0 ? `schema created at version ${target}` : `schema ${locked} → ${target}`);
  if (path !== ":memory:") prune(snapshots(path).map(({ file }) => file));
}

/** The transaction protects against a migration that failed; this against one
 *  that succeeded and should not have. */
function snapshot(path: string, at: number): void {
  const bak = join(backupsDir(path, true), `${basename(path)}.v${at}.bak`);
  copyDatabase(path, bak);
  log.info(`pre-migration backup: ${bak}`);
}

/** `VACUUM INTO`, not `cp`: under WAL the committed tail lives in the `-wal`
 *  sidecar. Temp name plus rename, so a full disk leaves the old copy intact. */
function copyDatabase(path: string, bak: string): void {
  const tmp = `${bak}.tmp`;
  rmSync(tmp, { force: true }); // a previous crash may have left one
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
  } finally {
    source.close();
  }
  chmodSync(tmp, 0o600); // it holds everything the 0600 database holds
  renameSync(tmp, bak);
}

/** `db/backups/`, so the live file and its sidecars are never in the listing an
 *  operator prunes under pressure. `create` adopts copies an older Pier left
 *  beside the database. */
function backupsDir(path: string, create = false): string {
  const dir = join(dirname(path), "backups");
  if (!create) return dir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const prefix = `${basename(path)}.`;
  for (const name of readdirSync(dirname(path))) {
    if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
    renameSync(join(dirname(path), name), join(dir, name));
    log.info(`moved ${name} into ${dir}`);
  }
  return dir;
}

/** `v<schema>` or `release-<version>`: disjoint prefixes, pruned per kind. */
function listBackups(path: string, kind: string): string[] {
  const dir = backupsDir(path);
  if (!existsSync(dir)) return [];
  const prefix = `${basename(path)}.${kind}`;
  return readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith(".bak"));
}

/** Pre-migration snapshots, newest schema first. */
function snapshots(path: string): { version: number; file: string }[] {
  const prefix = `${basename(path)}.v`;
  return listBackups(path, "v")
    .map((name) => ({
      version: Number(name.slice(prefix.length, -".bak".length)),
      file: join(backupsDir(path), name),
    }))
    .filter(({ version }) => Number.isInteger(version))
    .sort((a, b) => b.version - a.version);
}

/** Release restore points, newest first by mtime: ordering by the version in
 *  the name would mean reimplementing semver here. */
function releases(path: string): string[] {
  return listBackups(path, "release")
    .map((name) => join(backupsDir(path), name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

function prune(newestFirst: string[]): void {
  for (const file of newestFirst.slice(KEEP_BACKUPS)) {
    rmSync(file, { force: true });
    log.info(`removed superseded backup: ${file}`);
  }
}

/** The database holds the password hash; a 0644 `-wal` would leak what the
 *  0600 database hides. After the migration, so the sidecars exist by now. */
function restrict(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, 0o600);
  }
  chmodSync(dirname(path), 0o700);
  if (existsSync(backupsDir(path))) chmodSync(backupsDir(path), 0o700);
}

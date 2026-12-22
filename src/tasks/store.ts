// Every query this area makes against pier.db, and nothing else; the schema is
// db.ts's migration list.

import type { DatabaseSync, StatementSync } from "node:sqlite";
import { pierDb, statements, transact } from "../db.js";
import { arrowOf, type OpenItemMarker } from "../core/reply.js";
import { TASK_RUN_STATES, type AgentRole, type LeadPhase, type TaskRunState } from "../core/types.js";
import type { KindFields } from "./expected.js";
import type { ItemRef, StatsRun } from "./stats.js";
import { createdPhase, createdRole, type Goal, type ItemRecord, type ReviewRisk, type TaskDefinition, type TaskGroup, type TaskMessage, type TaskRun } from "./types.js";

interface JsonRow {
  json: string;
}

/** Which of the launchers' runs the ledger reads: only `states` when given; `workers` adds a lead's in flight. */
export interface LedgerScope {
  states?: readonly TaskRunState[];
  workers?: boolean;
}

/** One row of `pier task stats`'s `goals`: `unstated` is a goal from before a risk was asked for. */
export interface GoalStatsRow {
  risk: ReviewRisk | "unstated";
  /** The reviews the launch allowed. */
  rounds: number;
  goals: number;
  /** The reviews that ran, over all of them. */
  reviews: number;
  names: string[];
}

const clamp = (limit: number, cap: number): number => Math.min(Math.max(limit, 1), cap);

/** Kept unmatched probes per watch: one page of history, which is all any
 *  surface lists of a probe that found nothing. */
const KEPT_PROBES = 50;

/** What a `<done>` that closes no row answers: its item is closed already, or it names none. */
const SETTLED = 0;
const UNMATCHED = null;

/** The separators an `<open>` written without ` — ` puts after its key (`key。stage`, `key: stage`). */
const KEY_END = /^(?:\s*[。:：]|\s+[-–]\s)/u;
/** Does a `<done>` name this key: it exactly, or it and then one of those separators. */
export const namesKey = (done: string, key: string): boolean => key === done || (key.startsWith(done) && KEY_END.test(key.slice(done.length)));

/** The error of a run that cannot continue after a restart: not a result, not a cancel. */
export const INTERRUPTED = "Pier restarted while the run was active";

/** A run tree's rows, bound twice to the tree's sessions: every run targeting one of them, and every run those launched —
 *  a lead's workers, the whole tree since workers never delegate; a probe that found nothing is none. */
const TREE = `(json_extract(json, '$.targetSessionId') IN (SELECT value FROM json_each(?))
  OR json_extract(json, '$.invokedBySessionId') IN (SELECT value FROM json_each(?)))
  AND NOT (state = 'succeeded' AND json_extract(json, '$.matched') IS 0)`;

/** The rows `TaskStore.treeCounts` reads, bound to its sessions twice, then the named runs: `TREE`'s and those runs, as three
 *  `OR` terms so each stays an index search — `TREE OR id IN …` scans the ledger — a probe that found nothing left to the caller. */
const HELD = `(json_extract(json, '$.targetSessionId') IN (SELECT value FROM json_each(?))
  OR json_extract(json, '$.invokedBySessionId') IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?)))`;

export class TaskStore {
  /** Every query below is a fixed string, so each is compiled once. */
  private readonly sql: (sql: string) => StatementSync;

  constructor(private readonly db: DatabaseSync = pierDb()) {
    this.sql = statements(db);
  }

  /** Commit related task records before publishing events or starting work. */
  transact<T>(work: () => T): T {
    return transact(this.db, work);
  }

  // The only readers of the JSON columns, and where a schema change normalizes old rows.
  #one<T>(sql: string, ...params: (string | number)[]): T | undefined {
    const row = this.sql(sql).get(...params) as JsonRow | undefined;
    return row ? JSON.parse(row.json) as T : undefined;
  }

  #many<T>(sql: string, ...params: (string | number)[]): T[] {
    return (this.sql(sql).all(...params) as unknown as JsonRow[])
      .map((row) => JSON.parse(row.json) as T);
  }

  listTasks(): TaskDefinition[] {
    return this.#many("SELECT json FROM tasks ORDER BY updated_at DESC");
  }

  getTask(id: string): TaskDefinition | undefined {
    return this.#one("SELECT json FROM tasks WHERE id = ?", id);
  }

  saveTask(task: TaskDefinition): void {
    this.sql(`
      INSERT INTO tasks(id, updated_at, json) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, json=excluded.json
    `).run(task.id, task.updatedAt, JSON.stringify(task));
  }

  /** Asked of the index, not every document: an idle second reads no row. */
  listDueTasks(now: number): TaskDefinition[] {
    return this.#many(
      "SELECT json FROM tasks WHERE next_run_at IS NOT NULL AND next_run_at <= ?",
      now,
    );
  }

  listRuns(taskId: string, limit = 50): TaskRun[] {
    return this.#many("SELECT json FROM task_runs WHERE task_id = ? ORDER BY queued_at DESC LIMIT ?", taskId, limit);
  }

  getRun(id: string): TaskRun | undefined {
    return this.#one("SELECT json FROM task_runs WHERE id = ?", id);
  }

  saveRun(run: TaskRun): void {
    this.sql(`
      INSERT INTO task_runs(id, task_id, queued_at, state, callback_state, json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        state=excluded.state, callback_state=excluded.callback_state, json=excluded.json
    `).run(
      run.id,
      run.taskId,
      run.queuedAt,
      run.state,
      run.callbackState,
      JSON.stringify(run),
    );
  }

  /** A watch at the five-second floor mints 17k rows a day, ~1.6 kB each, that
   *  no list shows; only rows nothing can dangle from are dropped — a child
   *  run is named in its parent's stored result. */
  pruneUnmatchedProbes(taskId: string): void {
    this.sql(`
      DELETE FROM task_runs WHERE id IN (
        SELECT r.id FROM task_runs r
        WHERE r.task_id = ? AND r.state = 'succeeded' AND json_extract(r.json, '$.matched') IS 0
          AND r.callback_state IS NULL AND json_extract(r.json, '$.groupId') IS NULL
          AND json_extract(r.json, '$.parentRunId') IS NULL
          AND NOT EXISTS (SELECT 1 FROM task_messages m WHERE m.run_id = r.id)
          -- A NULL in this list would make NOT IN unknown for every candidate.
          AND r.id NOT IN (
            SELECT json_extract(c.json, '$.resumedFromRunId') FROM task_runs c
            WHERE c.task_id = ? AND json_extract(c.json, '$.resumedFromRunId') IS NOT NULL
          )
        ORDER BY r.queued_at DESC, r.id DESC LIMIT -1 OFFSET ?
      )
    `).run(taskId, taskId, KEPT_PROBES);
  }

  /** Runs launched by any of `sessionIds` (every run, when null): in flight, or
   *  finished at or after `since`; only those in `states` when given. With `workers`,
   *  also the runs in flight launched by a session one of those runs created — a lead's
   *  workers; a session a run only resumed is not walked, as `creatorOf` in `descendants`.
   *  In flight first, so the cap never drops a run still owed a result; then newest first. */
  ledgerRuns(sessionIds: string[] | null, since: number, { states, workers = false }: LedgerScope = {}): TaskRun[] {
    const launchers = sessionIds ? JSON.stringify(sessionIds) : "";
    return this.#many(`
      SELECT json FROM task_runs
      WHERE (? = '' OR json_extract(json, '$.invokedBySessionId') IN (SELECT value FROM json_each(?))
          OR (? AND state IN ('queued', 'running') AND json_extract(json, '$.invokedBySessionId') IN (
            SELECT json_extract(json, '$.targetSessionId') FROM task_runs
            WHERE json_extract(json, '$.invokedBySessionId') IN (SELECT value FROM json_each(?))
              AND json_extract(json, '$.sessionMode') = 'fresh')))
        AND (state IN ('queued', 'running') OR json_extract(json, '$.finishedAt') >= ?)
        AND state IN (SELECT value FROM json_each(?))
        AND NOT (state = 'succeeded' AND json_extract(json, '$.matched') IS 0)
      ORDER BY state IN ('queued', 'running') DESC, queued_at DESC, id DESC LIMIT 200
    `, launchers, launchers, workers ? 1 : 0, launchers, since, JSON.stringify(states ?? TASK_RUN_STATES));
  }

  /** Each lead's launches by state over its whole life, in one statement: a
   *  lead's session is one feature's, so no window or cap applies; a lead continued
   *  in a new session (handoff.ts) counts the launches of every session it replaced. */
  workerCounts(leadSessionIds: string[]): Map<string, Record<TaskRunState, number>> {
    const counts = new Map(leadSessionIds.map((id) => [id, Object.fromEntries(TASK_RUN_STATES.map((s) => [s, 0])) as Record<TaskRunState, number>]));
    const lines = leadSessionIds.map((id) => [id, this.lineage(id)] as const);
    for (const r of this.sql(`
      SELECT json_extract(json, '$.invokedBySessionId') AS lead, state, COUNT(*) AS n FROM task_runs
      WHERE lead IN (SELECT value FROM json_each(?)) AND NOT (state = 'succeeded' AND json_extract(json, '$.matched') IS 0)
      GROUP BY lead, state
    `).all(JSON.stringify([...new Set(lines.flatMap(([, line]) => line))])) as unknown as { lead: string; state: TaskRunState; n: number }[]) {
      for (const [id, line] of lines) if (line.includes(r.lead)) counts.get(id)![r.state] += r.n;
    }
    return counts;
  }

  /** Each item's run tree in one call — its `sessions`' trees, as `TREE` selects one, and the session-less runs it names,
   *  `runIds` — each run counted once however many of them hold it. */
  treeCounts(items: { sessions: string[]; runIds: string[] }[]): { runs: number; running: number; queued: number }[] {
    const lineages = new Map([...new Set(items.flatMap((i) => i.sessions))].map((id) => [id, this.lineage(id)]));
    const trees = items.map((i) => ({ line: new Set(i.sessions.flatMap((id) => lineages.get(id)!)), runIds: i.runIds, count: { runs: 0, running: 0, queued: 0 } }));
    const holds = (t: (typeof trees)[number], target: string | null, by: string | null, id: string | null): boolean =>
      t.line.has(target ?? "") || t.line.has(by ?? "") || t.runIds.includes(id ?? "");
    const all = JSON.stringify([...new Set([...lineages.values()].flat())]);
    const named = JSON.stringify(items.flatMap((i) => i.runIds));
    // A named run is grouped alone, so the item naming it counts it once whether or not one of its sessions launched it.
    for (const r of this.sql(`
      SELECT json_extract(json, '$.targetSessionId') AS target, json_extract(json, '$.invokedBySessionId') AS by,
        CASE WHEN id IN (SELECT value FROM json_each(?)) THEN id END AS named, (state = 'succeeded' AND json_extract(json, '$.matched') IS 0) AS unmatched,
        CASE WHEN state IN ('running', 'queued') THEN state END AS live, COUNT(*) AS n
      FROM task_runs WHERE ${HELD} GROUP BY target, by, named, unmatched, live
    `).all(named, all, all, named) as unknown as { target: string | null; by: string | null; named: string | null; unmatched: 0 | 1; live: "running" | "queued" | null; n: number }[]) {
      for (const t of trees) {
        // A probe that found nothing is in no session's tree (`TREE`): the item naming it alone counts it.
        if (!(r.unmatched ? t.runIds.includes(r.named ?? "") : holds(t, r.target, r.by, r.named))) continue;
        t.count.runs += r.n;
        if (r.live) t.count[r.live] += r.n;
      }
    }
    return trees.map((t) => t.count);
  }

  /** Every queued or running run of `sessionIds`' run tree (`TREE`), the sessions each continued (handoff.ts) included. */
  unfinishedTree(sessionIds: string[]): TaskRun[] {
    const all = JSON.stringify([...new Set(sessionIds.flatMap((id) => this.lineage(id)))]);
    return this.#many<TaskRun>(`SELECT json FROM task_runs WHERE ${TREE} AND state IN ('queued', 'running')`, all, all);
  }

  /** The newest `limit` runs of `sessionIds`' run tree (`TREE`), the sessions each continued included, newest first. */
  newestTree(sessionIds: string[], limit: number): TaskRun[] {
    const all = JSON.stringify([...new Set(sessionIds.flatMap((id) => this.lineage(id)))]);
    return this.#many<TaskRun>(`SELECT json FROM task_runs WHERE ${TREE} ORDER BY queued_at DESC, rowid DESC LIMIT ?`, all, all, limit);
  }

  /** `sessionId` and every session it continued (handoff.ts), newest first. */
  lineage(sessionId: string): string[] {
    const line = [sessionId];
    for (let from = this.creatorOf(sessionId)?.handoff?.fromSessionId; from && !line.includes(from); from = this.creatorOf(from)?.handoff?.fromSessionId) line.push(from);
    return line;
  }

  /** The run an item records for `runId`, one item standing for one session: a lead's worker stands for its lead,
   *  a session continued in a new one (handoff.ts) for the newest, as that session's newest run — the handoff
   *  itself while its session has not opened; any other run as named. */
  itemRun(runId: string): string {
    const run = this.getRun(runId);
    const lead = run?.invokedBySessionId && this.roleOf(run.invokedBySessionId) === "lead" ? run.invokedBySessionId : undefined;
    let session = lead ?? run?.targetSessionId;
    let moved = lead !== undefined;
    for (let next = session && this.replacing(session); next; next = session && this.replacing(session)) {
      if (!next.targetSessionId) return next.id;
      session = next.targetSessionId;
      moved = true;
    }
    return (moved && session && this.latestRunForTarget(session)?.id) || runId;
  }

  /** The session a run token stands for, its item's (`itemRun`): that run's, else the token itself. */
  itemSession(runId: string): string {
    const own = this.itemRun(runId);
    return this.getRun(own)?.targetSessionId ?? own;
  }

  /** The runs `pier task stats` groups: opened agent runs a session or the user fired that settled
   *  at or after `since`; skipped runs never ran. `role` is `createdRole`'s rule, on a lead's session
   *  the lead's whoever resumed it (`creatorOf`); the head's own runs (no role) are left out. */
  statsRuns(since: number): StatsRun[] {
    return this.sql(`
      SELECT * FROM (SELECT r.id, r.state, r.json ->> '$.context.definition.name' AS name,
        r.json ->> '$.startedAt' AS startedAt, r.json ->> '$.finishedAt' AS finishedAt,
        (SELECT min(n.json ->> '$.startedAt') FROM task_runs n
          WHERE json_extract(n.json, '$.targetSessionId') = json_extract(r.json, '$.targetSessionId')
            AND n.json -> '$.context.model' IS NOT NULL AND n.json ->> '$.startedAt' > r.json ->> '$.startedAt') AS nextAt,
        EXISTS (SELECT 1 FROM task_runs c WHERE json_extract(c.json, '$.targetSessionId') = json_extract(r.json, '$.targetSessionId')
          AND json_extract(c.json, '$.sessionMode') = 'fresh') AS created,
        coalesce(r.json ->> '$.context.definition.action.launch.tier', 'named') AS tier,
        iif('lead' IN (r.json ->> '$.context.definition.action.launch.role', (
          SELECT c.json ->> '$.context.definition.action.launch.role' FROM task_runs c
          WHERE json_extract(c.json, '$.targetSessionId') = json_extract(r.json, '$.targetSessionId') AND json_extract(c.json, '$.sessionMode') = 'fresh'
          ORDER BY c.queued_at LIMIT 1)), 'lead', iif(r.json ->> '$.invokedBySessionId' IS NULL, NULL, 'worker')) AS role,
        r.json ->> '$.context.model.provider' AS provider, r.json ->> '$.context.model.id' AS model, r.json ->> '$.context.thinking' AS thinking,
        CASE WHEN r.json ->> '$.goalId' IS NULL THEN 'none' WHEN r.json ->> '$.triggerSource' <> 'goal' THEN 'work'
          WHEN r.json ->> '$.sessionMode' = 'fresh' THEN 'review' ELSE 'fix' END AS step,
        r.json ->> '$.targetSessionId' AS sessionId, r.json ->> '$.invokedBySessionId' AS invokedBy,
        root.json ->> '$.targetSessionId' AS goalSession,
        r.json ->> '$.toolCalls' AS toolCalls, r.json ->> '$.peakTokens' AS peakTokens, r.json ->> '$.compactAt' AS compactAt, r.json ->> '$.compactions' AS compactions,
        r.json ->> '$.handoff.reason' AS handoff
      FROM task_runs r LEFT JOIN goals g ON g.id = r.json ->> '$.goalId' LEFT JOIN task_runs root ON root.id = g.root_run_id
      WHERE r.state IN ('succeeded', 'failed', 'cancelled', 'interrupted')
        AND r.json ->> '$.triggerSource' IN ('agent', 'manual', 'goal') AND r.json ->> '$.context.definition.action.type' = 'agent'
        AND r.json -> '$.context.model' IS NOT NULL AND r.json ->> '$.finishedAt' >= ?)
      WHERE role IS NOT NULL
    `).all(since) as unknown as StatsRun[];
  }

  /** The item a run was for, open or closed: the one naming it, else the one holding its session, its goal's
   *  or its launcher's (a lead's worker's), a session continued in a new one (handoff.ts) being one with it.
   *  Two items holding one: the open one, else the one written last. */
  itemLookup(): (run: StatsRun) => ItemRef | undefined {
    const continued = new Map((this.sql(`
      SELECT json_extract(json, '$.targetSessionId') AS id, json_extract(json, '$.handoff.fromSessionId') AS prior FROM task_runs
      WHERE json_extract(json, '$.handoff.fromSessionId') IS NOT NULL AND json_extract(json, '$.targetSessionId') IS NOT NULL
    `).all() as { id: string; prior: string }[]).map((r) => [r.id, r.prior]));
    const first = (id: string): string => {
      let at = id;
      for (let prior = continued.get(at); prior; prior = continued.get(at)) at = prior;
      return at;
    };
    const items = new Map<string, ItemRef>();
    for (const row of this.sql(`
      SELECT i.chain_id AS chain, i.problem AS item, n.value AS runId, json_extract(r.json, '$.targetSessionId') AS sessionId
      FROM open_items i JOIN json_each(i.run_ids) n LEFT JOIN task_runs r ON r.id = n.value
      ORDER BY i.closed_at IS NULL DESC, i.updated_at DESC
    `).all() as { chain: string; item: string; runId: string; sessionId: string | null }[]) {
      for (const key of [row.runId, ...(row.sessionId ? [first(row.sessionId)] : [])]) {
        if (!items.has(key)) items.set(key, { chain: row.chain, item: row.item });
      }
    }
    return (run) => {
      const sessions = [run.sessionId, run.goalSession, run.invokedBy].flatMap((id) => (id ? [first(id)] : []));
      const key = [run.id, ...sessions].find((id) => items.has(id));
      return key === undefined ? undefined : items.get(key);
    };
  }

  /** The goals ended at or after `since`, by stated risk and reviews allowed. A goal at `work`
   *  is past `round` reviews, at any later step one more. */
  goalStats(since: number): GoalStatsRow[] {
    const rows = this.sql(`
      SELECT coalesce(g.json ->> '$.risk', 'unstated') AS risk, g.json ->> '$.cap' AS rounds, count(*) AS goals,
        sum((g.json ->> '$.round') + (g.json ->> '$.step' <> 'work')) AS reviews,
        json_group_array(r.json ->> '$.context.definition.name' ORDER BY g.finished_at DESC) FILTER (WHERE r.id IS NOT NULL) AS names
      FROM goals g LEFT JOIN task_runs r ON r.id = g.root_run_id
      WHERE g.finished_at >= ? GROUP BY 1, 2
    `).all(since) as unknown as (Omit<GoalStatsRow, "names"> & { names: string })[];
    return rows.map((row) => ({ ...row, names: [...new Set(JSON.parse(row.names) as string[])].slice(0, 5) }));
  }

  /** Queue-to-finish times of the agent runs a session launched that succeeded, queued at or after `since`,
   *  with the fields `runKind` (expected.ts) reads. */
  runDurations(since: number): (KindFields & { ms: number })[] {
    return this.sql(`
      SELECT json ->> '$.context.definition.action.launch.tier' AS tier, json ->> '$.context.definition.action.launch.role' AS role,
        json ->> '$.triggerSource' AS source, json ->> '$.sessionMode' AS mode, (json ->> '$.finishedAt') - queued_at AS ms
      FROM task_runs WHERE state = 'succeeded' AND queued_at >= ? AND json ->> '$.invokedBySessionId' IS NOT NULL
        AND json ->> '$.context.definition.action.type' = 'agent'
    `).all(since) as unknown as (KindFields & { ms: number })[];
  }

  /** A `task` action's child runs; a cancel walks them. */
  listChildRuns(parentRunId: string): TaskRun[] {
    return this.#many(`
      SELECT json FROM task_runs
      WHERE json_extract(json, '$.parentRunId') = ?
      ORDER BY queued_at LIMIT 500
    `, parentRunId);
  }

  /** Someone waits on this run's result — its own callback or its group's — so
   *  the run is one turn of its session and may not delegate (design 09). */
  supervised(run: TaskRun): boolean {
    if (run.callbackSessionId !== null) return true;
    return run.groupId !== null && (this.getGroup(run.groupId)?.callbackSessionId ?? null) !== null;
  }

  countActiveRuns(): number {
    const row = this.sql(
      "SELECT COUNT(*) AS n FROM task_runs WHERE state IN ('queued', 'running')",
    ).get() as { n: number };
    return row.n;
  }

  findActiveRun(taskId: string): TaskRun | undefined {
    return this.#one(`
      SELECT json FROM task_runs
      WHERE task_id = ? AND state IN ('queued', 'running') LIMIT 1
    `, taskId);
  }

  findActiveRunForTarget(sessionId: string): TaskRun | undefined {
    return this.#one(`
      SELECT json FROM task_runs
      WHERE state IN ('queued', 'running')
        AND json_extract(json, '$.targetSessionId') = ?
      ORDER BY CASE state WHEN 'running' THEN 0 ELSE 1 END, queued_at DESC LIMIT 1
    `, sessionId);
  }

  /** The state column narrows the scan to live runs; no JSON is parsed. */
  countActiveBackgroundRunsBySession(): Map<string, number> {
    const rows = this.sql(`
      SELECT json_extract(json, '$.invokedBySessionId') AS session_id, COUNT(*) AS n
      FROM task_runs
      WHERE state IN ('queued', 'running')
        AND json_extract(json, '$.background') = 1
        AND json_extract(json, '$.invokedBySessionId') IS NOT NULL
      GROUP BY session_id
    `).all() as unknown as { session_id: string; n: number }[];
    return new Map(rows.map((row) => [row.session_id, row.n]));
  }

  /** `fresh` is the one mode that makes a session rather than borrowing one;
   *  these are the agent's conversations with itself, which the session list does not
   *  list. A feature lead's is the user's too, so it is not one of them. */
  taskOwnedSessionIds(): Set<string> {
    const rows = this.sql(`
      SELECT DISTINCT json_extract(json, '$.context.sessionId') AS id
      FROM task_runs
      WHERE json_extract(json, '$.sessionMode') = 'fresh' AND id IS NOT NULL
        AND json_extract(json, '$.context.definition.action.launch.role') IS NOT 'lead'
    `).all() as unknown as { id: string }[];
    return new Set(rows.map((row) => row.id));
  }

  /** The fresh run that made the session; a resume or a `--session`
   *  continuation never does, so the session's role is this run's for its life. */
  creatorOf(sessionId: string): TaskRun | undefined {
    return this.#one(`
      SELECT json FROM task_runs
      WHERE json_extract(json, '$.targetSessionId') = ? AND json_extract(json, '$.sessionMode') = 'fresh'
      ORDER BY queued_at LIMIT 1
    `, sessionId);
  }

  /** Creating names for the sessions a projection needs, without reading transcripts. */
  creationTitles(sessionIds: string[]): Map<string, string> {
    const rows = this.sql(`
      SELECT session_id, name FROM (
        SELECT json_extract(json, '$.targetSessionId') AS session_id,
          json_extract(json, '$.context.definition.name') AS name,
          ROW_NUMBER() OVER (PARTITION BY json_extract(json, '$.targetSessionId') ORDER BY queued_at, rowid) AS n
        FROM task_runs WHERE json_extract(json, '$.sessionMode') = 'fresh'
          AND json_extract(json, '$.targetSessionId') IN (SELECT value FROM json_each(?))
      ) WHERE n = 1
    `).all(JSON.stringify(sessionIds)) as unknown as { session_id: string; name: string }[];
    return new Map(rows.filter((r) => r.name).map((r) => [r.session_id, r.name]));
  }

  roleOf(sessionId: string): AgentRole | undefined {
    const run = this.creatorOf(sessionId);
    return run && createdRole(run);
  }

  leadPhaseOf(sessionId: string): LeadPhase | undefined {
    const run = this.creatorOf(sessionId);
    return run && createdPhase(run);
  }

  /** Every lead session with its phase (as `leadPhaseOf`), its creating run,
   *  whether a run targeting it is queued or running, and — a design lead's —
   *  whether no run of it has reported `Design final:` yet, which leaves the
   *  design on the user, and the session that launched it; in one statement for the session list and the open items. */
  leads(): Map<string, { phase: LeadPhase; runId: string; title: string; runLive: boolean; designOpen: boolean; launcher: string | null }> {
    const rows = this.sql(`
      SELECT c.id, c.run_id, c.title, c.design, c.launcher, l.id IS NOT NULL AS live, f.id IS NOT NULL AS final FROM (
        SELECT id AS run_id, json_extract(json, '$.targetSessionId') AS id,
          json_extract(json, '$.context.definition.name') AS title,
          json_extract(json, '$.context.definition.action.launch.role') AS role,
          json_extract(json, '$.context.definition.action.launch.design') AS design,
          json_extract(json, '$.invokedBySessionId') AS launcher,
          ROW_NUMBER() OVER (PARTITION BY json_extract(json, '$.targetSessionId') ORDER BY queued_at) AS n
        FROM task_runs
        WHERE json_extract(json, '$.sessionMode') = 'fresh' AND json_extract(json, '$.targetSessionId') IS NOT NULL
      ) c
      LEFT JOIN (
        SELECT DISTINCT json_extract(json, '$.targetSessionId') AS id FROM task_runs WHERE state IN ('queued', 'running')
      ) l ON l.id = c.id
      LEFT JOIN (
        SELECT DISTINCT json_extract(json, '$.targetSessionId') AS id FROM task_runs
        WHERE json_extract(json, '$.result.type') = 'agent'
          AND instr(char(10) || json_extract(json, '$.result.text'), char(10) || 'Design final:') > 0
      ) f ON f.id = c.id
      WHERE c.n = 1 AND c.role = 'lead'
    `).all() as unknown as { id: string; run_id: string; title: string; design: number | null; launcher: string | null; live: number; final: number }[];
    return new Map(rows.map((r) => {
      const phase: LeadPhase = r.design === 1 ? "design" : "build";
      return [r.id, { phase, runId: r.run_id, title: r.title, runLive: r.live === 1, designOpen: phase === "design" && r.final === 0, launcher: r.launcher }];
    }));
  }

  /** What a milestone resumes, and whose supervisor it reports to. */
  latestRunForTarget(sessionId: string): TaskRun | undefined {
    // Two runs queued in one millisecond are common (a turn and the run it records); ids are random, rowid is insertion order.
    return this.#one(`
      SELECT json FROM task_runs WHERE json_extract(json, '$.targetSessionId') = ? ORDER BY queued_at DESC, rowid DESC LIMIT 1
    `, sessionId);
  }

  /** The run that continued `sessionId` in a new session (tasks/handoff.ts), if one did; one that
   *  ended without ever getting a session continued nothing. */
  replacing(sessionId: string): TaskRun | undefined {
    return this.#one(`
      SELECT json FROM task_runs WHERE json_extract(json, '$.handoff.fromSessionId') = ?
        AND (json_extract(json, '$.targetSessionId') IS NOT NULL OR state IN ('queued', 'running'))
      ORDER BY queued_at DESC, rowid DESC LIMIT 1
    `, sessionId);
  }

  /** A session's runs oldest first: a goal's review reads its worker's steering off them. */
  runsForTarget(sessionId: string): TaskRun[] {
    return this.#many("SELECT json FROM task_runs WHERE json_extract(json, '$.targetSessionId') = ? ORDER BY queued_at, rowid", sessionId);
  }

  /** Runs in flight whose result is owed to the session, their own or their
   *  unfinished group's; a finished group's losers still cancelling owe nothing. */
  countOwedTo(sessionId: string): number {
    const row = this.sql(`
      SELECT COUNT(*) AS n FROM task_runs r
      WHERE r.state IN ('queued', 'running') AND (
        json_extract(r.json, '$.callbackSessionId') = ?
        OR EXISTS (SELECT 1 FROM task_groups g WHERE g.id = json_extract(r.json, '$.groupId')
          AND g.finished_at IS NULL AND json_extract(g.json, '$.callbackSessionId') = ?))
    `).get(sessionId, sessionId) as { n: number };
    return row.n;
  }

  /** Whether a result is still coming to the session: a run in flight owed
   *  to it, or a finished run's or group's callback not yet delivered. */
  awaitsResults(sessionId: string): boolean {
    if (this.countOwedTo(sessionId) > 0) return true;
    const row = this.sql(`
      SELECT EXISTS (SELECT 1 FROM task_runs WHERE callback_state IN ('pending', 'failed')
          AND json_extract(json, '$.callbackSessionId') = ?)
        OR EXISTS (SELECT 1 FROM task_groups WHERE callback_state IN ('pending', 'failed')
          AND json_extract(json, '$.callbackSessionId') = ?) AS owed
    `).get(sessionId, sessionId) as { owed: number };
    return row.owed === 1;
  }

  listRunsForSession(sessionId: string, limit = 50): TaskRun[] {
    return this.#many(`
      SELECT json FROM task_runs
      WHERE json_extract(json, '$.invokedBySessionId') = ?
      ORDER BY queued_at DESC LIMIT ?
    `, sessionId, clamp(limit, 200));
  }

  saveGoal(goal: Goal): void {
    this.sql(`
      INSERT INTO goals(id, root_run_id, current_run_id, created_at, finished_at, json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        current_run_id=excluded.current_run_id, finished_at=excluded.finished_at, json=excluded.json
    `).run(goal.id, goal.rootRunId, goal.currentRunId, goal.createdAt, goal.finishedAt, JSON.stringify(goal));
  }

  getGoal(id: string): Goal | undefined {
    return this.#one("SELECT json FROM goals WHERE id = ?", id);
  }

  /** The goal whose root run made or targets the session: an open item's run line reads it. */
  goalOf(sessionId: string): Goal | undefined {
    return this.#one(`
      SELECT g.json FROM goals g JOIN task_runs r ON r.id = g.root_run_id
      WHERE json_extract(r.json, '$.targetSessionId') = ?
      ORDER BY g.created_at DESC LIMIT 1
    `, sessionId);
  }

  /** Goals not ended, oldest first: the boot pass advances any whose current run settled unadvanced. */
  liveGoals(): Goal[] {
    return this.#many("SELECT json FROM goals WHERE finished_at IS NULL ORDER BY created_at");
  }

  saveGroup(group: TaskGroup): void {
    this.sql(`
      INSERT INTO task_groups(id, created_at, callback_state, finished_at, json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        callback_state=excluded.callback_state, finished_at=excluded.finished_at, json=excluded.json
    `).run(group.id, group.createdAt, group.callbackState, group.finishedAt, JSON.stringify(group));
  }

  getGroup(id: string): TaskGroup | undefined {
    return this.#one("SELECT json FROM task_groups WHERE id = ?", id);
  }

  /** Unfinished joins plus deliverable group callbacks, for settle and recovery. */
  listOpenGroups(now = Date.now()): TaskGroup[] {
    return this.#many(`
      SELECT json FROM task_groups
      WHERE finished_at IS NULL
        OR (callback_state IN ('pending', 'failed')
          AND (json_extract(json, '$.callbackNextAttemptAt') IS NULL
            OR json_extract(json, '$.callbackNextAttemptAt') <= ?))
      ORDER BY created_at
    `, now);
  }

  saveMessage(message: TaskMessage): void {
    this.sql(`
      INSERT INTO task_messages(id, run_id, state, created_at, json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, json=excluded.json
    `).run(message.id, message.runId, message.state, message.createdAt, JSON.stringify(message));
  }

  getMessage(id: string): TaskMessage | undefined {
    return this.#one("SELECT json FROM task_messages WHERE id = ?", id);
  }

  listMessages(runId: string): TaskMessage[] {
    return this.#many("SELECT json FROM task_messages WHERE run_id = ? ORDER BY created_at", runId);
  }

  /** Follow-ups parked for the session until it idles: its queue shows them. */
  pendingFollowUpsTo(sessionId: string): TaskMessage[] {
    return this.#many(`
      SELECT json FROM task_messages
      WHERE state = 'pending' AND json_extract(json, '$.kind') = 'follow_up'
        AND json_extract(json, '$.toSessionId') = ?
      ORDER BY created_at
    `, sessionId);
  }

  countPendingFollowUps(runId: string): number {
    const row = this.sql(`
      SELECT COUNT(*) AS n FROM task_messages
      WHERE run_id = ? AND state = 'pending' AND json_extract(json, '$.kind') = 'follow_up'
    `).get(runId) as { n: number };
    return row.n;
  }

  /** Each beside its run, so the sweep costs one query. A message whose run is
   *  gone comes back with `run: undefined`. */
  listUndeliveredMessages(): { message: TaskMessage; run: TaskRun | undefined }[] {
    const rows = this.sql(`
      SELECT m.json AS json, r.json AS run_json
      FROM task_messages m LEFT JOIN task_runs r ON r.id = m.run_id
      WHERE m.state IN ('pending', 'failed') ORDER BY m.created_at
    `).all() as unknown as { json: string; run_json: string | null }[];
    return rows.map((row) => ({
      message: JSON.parse(row.json) as TaskMessage,
      run: row.run_json === null ? undefined : JSON.parse(row.run_json) as TaskRun,
    }));
  }

  listPendingCallbacks(now = Date.now()): TaskRun[] {
    return this.#many(`
      SELECT json FROM task_runs
      WHERE callback_state IN ('pending', 'failed')
        AND (json_extract(json, '$.callbackNextAttemptAt') IS NULL
          OR json_extract(json, '$.callbackNextAttemptAt') <= ?)
      ORDER BY queued_at
    `, now);
  }

  /** In queue order, so a resumed boot takes slots in the order they were asked for. */
  inFlightRuns(): TaskRun[] {
    return this.#many<TaskRun>("SELECT json FROM task_runs WHERE state IN ('queued', 'running') ORDER BY queued_at");
  }

  /** One chain's open items in creation order — an upsert keeps its place, a
   *  reopened item takes the end as if new (`openItem`); `runIds` as main wrote them; `updatedAt` when its stage last changed. */
  openItems(chainId: string): { problem: string; stage: string; runIds: string[]; updatedAt: number; openedAt?: number }[] {
    return (this.sql("SELECT problem, stage, run_ids, updated_at, opened_at FROM open_items WHERE chain_id = ? AND closed_at IS NULL ORDER BY rowid").all(chainId) as { problem: string; stage: string; run_ids: string; updated_at: number; opened_at: number | null }[])
      .map((r) => ({ problem: r.problem, stage: r.stage, runIds: JSON.parse(r.run_ids) as string[], updatedAt: r.updated_at, ...(r.opened_at === null ? {} : { openedAt: r.opened_at }) }));
  }

  /** Open before closed; among open rows the one keyed `problem` first, among closed ones a row
   *  holding it as an alias — an arrow's closed `old` is the history of the item that absorbed it;
   *  then the newest. */
  itemHistory(chainId: string, problem: string): ItemRecord | undefined {
    const row = this.sql(`
      SELECT chain_id, problem, aliases, closed_at, sessions, run_ids FROM open_items
      WHERE chain_id = ? AND (problem = ? OR EXISTS (SELECT 1 FROM json_each(aliases) WHERE value = ?))
      ORDER BY closed_at IS NULL DESC, CASE WHEN closed_at IS NULL THEN problem = ? ELSE problem <> ? END DESC, updated_at DESC LIMIT 1
    `).get(chainId, problem, problem, problem, problem) as { chain_id: string; problem: string; aliases: string; closed_at: number | null; sessions: string; run_ids: string } | undefined;
    return row && {
      chain: row.chain_id, problem: row.problem, aliases: JSON.parse(row.aliases) as string[], ...(row.closed_at === null ? {} : { closedAt: row.closed_at }),
      sessions: JSON.parse(row.sessions) as string[], runIds: JSON.parse(row.run_ids) as string[],
    };
  }

  /** Main's markers, in reply order, as one write into `chainId`'s items (docs/design/10-continuous-session.md
   *  §Open items); answers the rows each marker changed — `null` for a `<done>` that named nothing, `0` for one
   *  already settled — and the keys its `<done>`s closed. Every item a marker touches, `answered.topic` names or
   *  holding a run of an `answered.runIds` session (`itemSession`) records `sessionId`, the writing head's, once. Arrows go last. */
  markOpenItems(markers: OpenItemMarker[], now: number, sessionId: string, chainId: string, answered: { topic?: string | undefined; runIds?: readonly string[] } = {}): { changed: (number | null)[]; closed: string[] } {
    const closed: string[] = [];
    const touched = new Set<string>();
    const runs = (ids: readonly string[]) => [...new Set(ids.map((id) => this.itemRun(id)))];
    markers = markers.map((m) => (m.op === "open" ? { ...m, runIds: runs(m.runIds) } : m));
    answered = { ...answered, runIds: runs(answered.runIds ?? []) };
    const changed = this.transact(() => {
      const arrows: [number, { problem: string; to: string; whole?: string }][] = [];
      const changed = markers.map((m, i): number | null => {
        if (m.op === "done") {
          if (m.to === undefined) return this.closeItem(chainId, m, now, closed, touched);
          arrows.push([i, { ...m, to: m.to }]);
          return null;
        }
        const keys = this.openItems(chainId).map((r) => r.problem);
        const arrow = arrowOf(m.problem);
        if (!arrow || keys.includes(m.problem) || arrow.to === arrow.old) return this.openItem(chainId, m, now, touched);
        if (keys.includes(arrow.old)) arrows.push([i, { problem: arrow.old, to: arrow.to }]);
        else if (!keys.includes(arrow.to) || !this.itemHistory(chainId, arrow.to)!.aliases.includes(arrow.old)) return this.openItem(chainId, m, now, touched);
        const opened = this.openItem(chainId, { ...m, problem: arrow.to }, now, touched);
        this.sql("UPDATE open_items SET aliases = json_insert(aliases, '$[#]', ?) WHERE chain_id = ? AND problem = ? AND NOT EXISTS (SELECT 1 FROM json_each(aliases) WHERE value = ?)")
          .run(m.problem, chainId, arrow.to, m.problem);
        return opened;
      });
      for (const [i, m] of arrows) {
        const n = this.closeItem(chainId, m, now, closed, touched);
        changed[i] = markers[i]!.op === "open" ? changed[i]! + (n ?? 0) : n;
      }
      const topic = answered.topic === undefined ? undefined : this.itemHistory(chainId, answered.topic)?.problem;
      if (topic !== undefined) touched.add(topic);
      // By session, not run id: an item holding an older run of the answered session, or of one it continued, is its item.
      const answeredSessions = new Set((answered.runIds ?? []).map((id) => this.itemSession(id)));
      if (answeredSessions.size) {
        for (const row of this.sql("SELECT problem, run_ids FROM open_items WHERE chain_id = ?").all(chainId) as { problem: string; run_ids: string }[]) {
          if ((JSON.parse(row.run_ids) as string[]).some((id) => answeredSessions.has(this.itemSession(id)))) touched.add(row.problem);
        }
      }
      for (const key of touched) {
        this.sql("UPDATE open_items SET sessions = json_insert(sessions, '$[#]', ?) WHERE chain_id = ? AND problem = ? AND NOT EXISTS (SELECT 1 FROM json_each(sessions) WHERE value = ?)")
          .run(sessionId, chainId, key, sessionId);
      }
      return changed;
    });
    return { changed, closed };
  }

  /** The user's close of `key`, one of `chainId`'s open keys, as a `<done>` of it closes it. */
  closeOpenItem(chainId: string, key: string, now: number): void {
    this.transact(() => this.closeItem(chainId, { problem: key }, now, [], new Set()));
  }

  /** An upsert keeps its row's place and opening time, and its runs when the `<open>` names none; a closed
   *  key reopens as if new — its row inserted again, so it takes the end of the rowid order, with its aliases
   *  and sessions, its age started again. */
  private openItem(chainId: string, m: { problem: string; stage: string; runIds: string[] }, now: number, touched: Set<string>): number {
    const { changed, absorbed } = this.claimRuns(chainId, m.problem, m.runIds, now);
    const prior = (this.sql("DELETE FROM open_items WHERE chain_id = ? AND problem = ? AND closed_at IS NOT NULL RETURNING aliases, sessions").all(chainId, m.problem) as { aliases: string; sessions: string }[])[0];
    const upserted = Number(this.sql(`INSERT INTO open_items(chain_id, problem, stage, run_ids, updated_at, aliases, sessions, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chain_id, problem) DO UPDATE SET stage = excluded.stage,
        updated_at = CASE WHEN stage = excluded.stage THEN updated_at ELSE excluded.updated_at END,
        run_ids = CASE WHEN json_array_length(excluded.run_ids) = 0 THEN run_ids ELSE excluded.run_ids END`)
      .run(chainId, m.problem, m.stage, JSON.stringify(m.runIds), now, prior?.aliases ?? "[]", prior?.sessions ?? "[]", now).changes);
    // A key an `<open>` writes is its own item: no row, its own included, holds it as an alias — a reopened
    // key or a renamed item's old one — so its later close keeps its history reachable.
    this.sql(`UPDATE open_items SET aliases = (SELECT json_group_array(value) FROM json_each(aliases) WHERE value <> ?)
      WHERE chain_id = ? AND EXISTS (SELECT 1 FROM json_each(aliases) WHERE value = ?)`).run(m.problem, chainId, m.problem);
    for (const key of absorbed) this.absorb(chainId, m.problem, key);
    touched.add(m.problem);
    return changed + upserted;
  }

  /** One `<done>`, in the order docs/design/10-continuous-session.md §Open items gives: `whole` before the cut
   *  key, the exact key before the one item `namesKey` finds, an arrow only into another open item. Answers
   *  the rows closed, `SETTLED` when the `<done>`'s item is closed already, `UNMATCHED` when it names nothing. */
  private closeItem(chainId: string, m: { problem: string; to?: string; whole?: string }, now: number, closed: string[], touched: Set<string>): number | null {
    const keys = this.openItems(chainId).map((r) => r.problem);
    const close = (key: string): number => {
      closed.push(key);
      touched.add(key);
      return Number(this.sql("UPDATE open_items SET closed_at = ?, updated_at = ? WHERE chain_id = ? AND problem = ?").run(now, now, chainId, key).changes);
    };
    if (m.whole !== undefined && keys.includes(m.whole)) return close(m.whole);
    if (m.to !== undefined && m.whole !== undefined && keys.includes(m.to) && this.itemHistory(chainId, m.to)!.aliases.includes(m.whole)) return touched.has(m.to) ? SETTLED : close(m.to);
    const named = keys.includes(m.problem) ? [m.problem] : keys.filter((key) => key !== m.to && namesKey(m.problem, key));
    const key = named.length === 1 ? named[0]! : undefined;
    // A name that is no open key: settled when only closed items hold it, as key or alias; unmatched when an open item holds it as an alias; undefined when no row does.
    const was = (name: string): typeof SETTLED | typeof UNMATCHED | undefined => {
      const rows = this.sql("SELECT closed_at IS NULL AS open FROM open_items WHERE chain_id = ? AND (problem = ? OR EXISTS (SELECT 1 FROM json_each(aliases) WHERE value = ?))")
        .all(chainId, name, name) as { open: number }[];
      return rows.length ? (rows.some((r) => r.open) ? UNMATCHED : SETTLED) : undefined;
    };
    const whole = m.whole === undefined ? undefined : was(m.whole);
    if (m.to === undefined) {
      // A `whole` that was ever an item's key is that item's, never the key its bare dash cuts.
      if (whole !== undefined) return whole;
      return key !== undefined ? close(key) : was(m.problem) ?? UNMATCHED;
    }
    if (!keys.includes(m.to) || key === m.to) return whole ?? UNMATCHED;
    if (key !== undefined) {
      touched.add(m.to);
      const changed = close(key);
      this.absorb(chainId, m.to, key);
      // A rename's `<open>` names no run, to keep its item's: the old key's are that item's.
      this.sql("UPDATE open_items SET run_ids = (SELECT run_ids FROM open_items WHERE chain_id = ? AND problem = ?) WHERE chain_id = ? AND problem = ? AND json_array_length(run_ids) = 0")
        .run(chainId, key, chainId, m.to);
      return changed;
    }
    if (this.itemHistory(chainId, m.to)!.aliases.includes(m.problem)) {
      touched.add(m.to);
      return SETTLED;
    }
    if (!this.sql("SELECT 1 FROM open_items WHERE chain_id = ? AND problem = ? AND closed_at IS NOT NULL").get(chainId, m.problem)) return whole ?? UNMATCHED;
    touched.add(m.to);
    this.absorb(chainId, m.to, m.problem);
    return SETTLED;
  }

  /** `into` takes `from`'s key, aliases and sessions, so its view reads `from`'s rows too, and the earlier
   *  opening time of the two, so a renamed item keeps its age. */
  private absorb(chainId: string, into: string, from: string): void {
    const row = (problem: string) => this.sql("SELECT aliases, sessions, opened_at FROM open_items WHERE chain_id = ? AND problem = ?").get(chainId, problem) as { aliases: string; sessions: string; opened_at: number | null } | undefined;
    const [to, old] = [row(into), row(from)];
    if (!to || !old) return;
    const union = (...lists: string[][]) => [...new Set(lists.flat())];
    const parsed = (json: string) => JSON.parse(json) as string[];
    const aliases = union(parsed(to.aliases), [from], parsed(old.aliases)).filter((k) => k !== into);
    const opened = [to.opened_at, old.opened_at].filter((t) => t !== null);
    this.sql("UPDATE open_items SET aliases = ?, sessions = ?, opened_at = ? WHERE chain_id = ? AND problem = ?")
      .run(JSON.stringify(aliases), JSON.stringify(union(parsed(to.sessions), parsed(old.sessions))), opened.length ? Math.min(...opened) : null, chainId, into);
  }

  /** A session is behind one item, its newest run standing for it as in open-items.ts `openItems`:
   *  an `<open>` takes its runs, and every run of their sessions, off every other item of the chain. One
   *  left with no run was this item under an older key — the first becomes it in place, its old key an
   *  alias; the rest close, answered as `absorbed` for the item to take once it is written. */
  private claimRuns(chainId: string, problem: string, runIds: string[], now: number): { changed: number; absorbed: string[] } {
    const sessions = new Set(runIds.flatMap((id) => this.getRun(id)?.targetSessionId ?? []));
    const claimed = (id: string) => runIds.includes(id) || sessions.has(this.getRun(this.itemRun(id))?.targetSessionId ?? "");
    let changed = 0;
    const absorbed: string[] = [];
    // Closed rows count: the key is taken, and the `<open>` reopens that row instead.
    let renamed = !!this.sql("SELECT 1 FROM open_items WHERE chain_id = ? AND problem = ?").get(chainId, problem);
    for (const row of this.openItems(chainId)) {
      if (row.problem === problem || !row.runIds.some(claimed)) continue;
      const kept = row.runIds.filter((id) => !claimed(id));
      if (kept.length) this.sql("UPDATE open_items SET run_ids = ? WHERE chain_id = ? AND problem = ?").run(JSON.stringify(kept), chainId, row.problem);
      else if (!renamed) this.sql("UPDATE open_items SET problem = ?, aliases = json_insert(aliases, '$[#]', problem) WHERE chain_id = ? AND problem = ?").run(problem, chainId, row.problem);
      else {
        this.sql("UPDATE open_items SET closed_at = ?, updated_at = ? WHERE chain_id = ? AND problem = ?").run(now, now, chainId, row.problem);
        absorbed.push(row.problem);
      }
      renamed ||= !kept.length;
      changed++;
    }
    return { changed, absorbed };
  }
}

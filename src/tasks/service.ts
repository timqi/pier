// The facade the rest of Pier talks to about tasks, and the clock behind it:
// the tick and the boot pass over the runs the last process left in flight.
// Decisions belong to the files beside it.

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { MODEL_TIERS, type AgentFactory, type BackgroundRun, type LedgerRun, type ModelTier } from "../core/types.js";
import { ChatCommandRefused, ItemNotFound, type MainChain } from "../core/chain.js";
import type { Chains } from "../core/chains.js";
import type { EventHub } from "../core/hub.js";
import { userLanguage, withLanguage } from "../core/identity.js";
import type { Router } from "../core/router.js";
import { logger } from "../log.js";
import { AgentTaskRunner, type Restart } from "./agent.js";
import { DESIGN_FINAL, ledgerRun, LEAD_TURN, MILESTONE, NOTIFY, runModel, settleCallback, TaskCallbacks } from "./callbacks.js";
import type { Milestone } from "./outbox.js";
import { TaskDefinitions, requiredString } from "./definitions.js";
import { TaskExecution } from "./execution.js";
import { expectations, HISTORY_MS, kindOf, lateLine, lateNote, lateness, type Expected, type Lateness } from "./expected.js";
import { TaskGoals, type Worktree } from "./goals.js";
import { TaskGroups } from "./groups.js";
import { assertNotReplaced, planHandoff, type Handoff } from "./handoff.js";
import { TaskMessenger } from "./messages.js";
import { dispatchItem, doneOld, itemUnfinished, openItems, openItemsStatus, recordOpenItems, revivedItems, staleItems, staleNote, unmatchedNote } from "./open-items.js";
import { TaskRunQueue, type RunProvenance } from "./runs.js";
import { INTERRUPTED, namesKey, type LedgerScope, type StatsRow, type TaskStore } from "./store.js";
import { handleTask } from "./operations.js";
import type { CallbackMode, Goal, GroupJoinMode, OpenItems, ParkedMessage, SystemActions, TaskDefinition, TaskGroup, TaskMessage, TaskRun } from "./types.js";
import { isTerminal } from "./types.js";

const log = logger("tasks");

/** Not `renderedPrompt`: that carries the preamble and input wrapper, which the
 *  delegating session did not send. */
const runPrompt = (run: TaskRun): string | null => {
  if (run.handoff) return run.handoff.prompt;
  if (run.context.resumePrompt) return run.context.resumePrompt;
  const action = run.context.definition.action;
  return action.type === "agent" ? action.prompt : action.type === "bash" ? action.script : null;
};

type TriggerSource = TaskRun["triggerSource"];
type ResumeProvenance = Pick<RunProvenance, "invokedBySessionId" | "callbackSessionId" | "callbackMode" | "background">;

/** The continuous conversation's chains as tasks see them: a chain's members launch and receive as one. */
export type TaskChain = Pick<MainChain, "chainOf" | "members" | "headOf" | "firstHead" | "heads" | "isHead">;
type Waiter = (run: TaskRun) => void;

const TIER_ORDER: StatsRow["tier"][] = [...MODEL_TIERS, "named"];

/** How often the kinds' history is read again, and how often running runs are checked against it. */
const EXPECTED_TTL_MS = 10 * 60_000;
const LATE_SWEEP_MS = 60_000;

/** Never a shell; a failure throws the tool's own first line, `git <args>: …` or `wt: …`. */
const exec = (tool: "git" | "wt", cwd: string, args: string[]): Promise<string> => new Promise((done, reject) => {
  execFile(tool, args, { cwd }, (err, stdout, stderr) => {
    const why = (stderr.trim() || err?.message || "").split("\n")[0]!;
    if (err) reject(Object.assign(new Error(tool === "git" ? `git ${args.join(" ")}: ${why}` : `wt: ${why}`), { status: err.code }));
    else done(stdout.trim());
  });
});
const git = (cwd: string, ...args: string[]): Promise<string> => exec("git", cwd, args);

/** What a goal's review is pinned to (goals.ts `GoalHost.worktree`). */
async function worktree(cwd: string): Promise<Worktree> {
  if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new Error(`worktree ${cwd} is gone`);
  const head = await git(cwd, "rev-parse", "HEAD");
  const branch = await git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  // A repository with no origin HEAD is the ordinary local case, not a failure: its target is main.
  const origin = await git(cwd, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => null);
  const base = origin?.replace(/^origin\//, "") ?? "main";
  const baseSha = await git(cwd, "merge-base", "HEAD", base);
  const clean = (await git(cwd, "status", "--porcelain")) === "";
  return { head, branch, base, baseSha, clean };
}

/** A worktree's commits since its target, as a continuation's handoff shows them (handoff.ts). */
async function branchLog(cwd: string): Promise<string> {
  const tree = await worktree(cwd);
  const range = `${tree.baseSha.slice(0, 7)}..HEAD`;
  const clip = (out: string): string => {
    const lines = out.split("\n");
    return lines.length > 60 ? [...lines.slice(0, 60), `… ${String(lines.length - 60)} more lines`].join("\n") : out || "(none)";
  };
  return [
    `${cwd} on ${tree.branch}, target ${tree.base}${tree.clean ? "" : ", uncommitted changes present"}`,
    `$ git log --oneline ${range}`, clip(await git(cwd, "log", "--oneline", range)),
    `$ git diff --stat ${range}`, clip(await git(cwd, "diff", "--stat", range)),
  ].join("\n");
}

/** `.path` of `wt --format json`: its whole stdout, pretty-printed since wt 0.82, else the line that is the JSON,
 *  else first `{` to last `}` for multi-line JSON among log lines. */
function wtPath(out: string): string | null {
  for (const text of [out, ...out.split("\n"), out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)]) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { continue; } // not the JSON candidate; none left throws below with the output
    const path = (parsed as { path?: unknown } | null)?.path;
    if (typeof path === "string" && path) return path;
  }
  return null;
}

/** A fresh run's own worktree, `branch` off the one `cwd` has checked out, at the path `wt` reports. */
async function addWorktree(cwd: string, branch: string): Promise<string> {
  const from = await git(cwd, "branch", "--show-current");
  // Checked before `wt`, which would switch to a branch's existing worktree: whether that work is this run's is the launcher's call.
  // `rev-parse --verify --quiet` exits 1 only for a missing ref; any other failure is git's own.
  const existing = await git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(
    (err: Error & { status?: unknown }) => (err.status === 1 ? null : Promise.reject(err)),
  );
  if (existing) {
    const worktrees = (await git(cwd, "worktree", "list", "--porcelain")).split("\n\n");
    const checkedOut = worktrees.find((entry) => entry.split("\n").includes(`branch refs/heads/${branch}`));
    const at = checkedOut?.match(/^worktree (.+)$/m)?.[1];
    throw new Error(`branch ${branch} already exists${at ? `, checked out at ${at}` : ""}: name a new --worktree branch, or continue that work with --cwd ${at ?? "<a worktree on it>"} and no --worktree`);
  }
  const out = await exec("wt", cwd, ["switch", "-c", branch, "-b", from, "--no-cd", "-y", "--format", "json"]);
  const path = wtPath(out);
  if (!path) throw new Error(`wt: no worktree path in ${JSON.stringify(out.slice(0, 200))}`);
  return path;
}

export class TaskService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /** The last process's runs, read before this one can add any: a run
   *  launched while the boot waits for its secrets is not one to resume. */
  private leftover: TaskRun[];
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly messages: TaskMessenger;
  private readonly definitions: TaskDefinitions;
  private readonly callbacks: TaskCallbacks;
  private readonly groups: TaskGroups;
  private readonly runs: TaskRunQueue;
  private readonly execution: TaskExecution;
  private readonly goals: TaskGoals;
  /** Per chain, the head's `<done>` bodies that named nothing: a reply that closes an item owes only its own,
   *  one that closes none adds its own to the newest five. In memory only: a restart loses a reminder, not an item. */
  private readonly unmatched = new Map<string, string[]>();
  /** Per chain, the items the user closed while its head was mid-turn, each with its runs as they were:
   *  that reply, written before the note, does not bring them back. Until its turn ends, answered or not; in memory only. */
  private readonly closedMidTurn = new Map<string, { key: string; runIds: string[] }[]>();
  /** Per chain, the last note on the head's markers: the same note again opens no turn. In memory only. */
  private readonly lastNote = new Map<string, string>();
  private readonly agent: AgentTaskRunner;
  /** The kinds' expected times (expected.ts) and when they were read. */
  private expected: { at: number; kinds: Map<string, Expected> } | null = null;
  /** Per running run a head launched, what its head was told it is: each reason once. In memory only: a restart may tell again. */
  private readonly toldLate = new Map<string, Set<Lateness["why"]>>();
  private lateSweptAt = 0;
  /** Seams a test replaces: git and wt are never run by one. */
  worktree = worktree;
  addWorktree = addWorktree;
  branchLog = branchLog;

  constructor(
    readonly store: TaskStore,
    private readonly factory: AgentFactory,
    private readonly router: Router,
    private readonly hub: EventHub,
    /** Structural: tasks/ must not import settings.ts. */
    private readonly instance: {
      modelMenu(): { provider: string; id: string; thinking?: string; tier?: ModelTier }[];
      systemActions?: SystemActions;
      continuous: TaskChain;
      /** The chains' names, for the open items' rows. */
      chains: Pick<Chains, "list">;
      /** A design lead's run settled: the user's turn (`waiting`), its `Design
       *  final:` (`final`), or a run of it that did not succeed (`failed`). */
      designLead?: (run: TaskRun, state: "waiting" | "final" | "failed") => void;
      /** A child run ended abnormally where no callback note in the head's chat
       *  says so (`owesNotice`); the chat is told through the restart ledger. */
      abnormalEnd?: (run: TaskRun) => void;
    },
  ) {
    this.leftover = store.inFlightRuns();
    const headOf = (id: string): string => this.headOf(id);
    // A `conversation` callback reaches the launcher's chain, else the definition creator's, else the first.
    const conversation = (...by: (string | null)[]): string | null =>
      by.map((id) => (id === null ? undefined : instance.continuous.chainOf(id)?.members[0])).find(Boolean) ?? instance.continuous.firstHead();
    const unreachable = (sessionId: string, what: string, why: string): void =>
      this.unreachable(sessionId, what, why);
    this.messages = new TaskMessenger(store, router, hub, unreachable, (runId) => {
      const run = store.getRun(runId);
      if (run) this.status(run);
    });
    this.definitions = new TaskDefinitions(store, factory, router, hub, instance.systemActions);
    this.callbacks = new TaskCallbacks(store, router, (run) => this.changed(run), unreachable, headOf, this.milestone, conversation);
    this.groups = new TaskGroups(store, router, {
      getRun: (id) => this.getRun(id),
      cancel: (id, by) => { this.cancel(id, by); },
      prepareMember: (taskId, groupId, callerSessionId) => this.prepareRun(taskId, null, "agent", null, {
        invokedBySessionId: callerSessionId,
        sourceSessionId: callerSessionId,
        callbackSessionId: null,
        background: true,
        groupId,
      }),
      startMember: (run) => this.runs.start(run),
    }, (group) => this.hub.emitWorkspace({ type: "task-group-changed", groupId: group.id }), unreachable, headOf, this.milestone);
    this.agent = new AgentTaskRunner(factory, router, store, this.messages, (run) => this.changed(run));
    this.execution = new TaskExecution(store, this.definitions, this.callbacks, this.agent, {
      runChild: (taskId, parent) => this.run(taskId, parent.input, "task", parent.id, {
        invokedBySessionId: parent.invokedBySessionId,
        sourceSessionId: parent.sourceSessionId,
        callbackSessionId: null,
        background: false,
      }),
      waitForRun: (id) => this.waitForRun(id),
      cancel: (id) => { this.cancel(id); },
      settled: (run, unasked) => this.settled(run, unasked),
      changed: (run) => this.changed(run),
      stopping: () => router.isStopping(),
    });
    this.runs = new TaskRunQueue(
      store,
      this.callbacks,
      (run) => this.execution.start(run),
      (run) => this.changed(run),
    );
    this.goals = new TaskGoals(store, this.definitions, {
      prepare: (definition, source, provenance) => this.runs.prepare(definition, null, source, null, provenance),
      start: (run) => this.runs.start(run),
      cancelRun: (id) => { this.execution.cancel(id); },
      models: () => this.models().then((listed) => listed.models),
      deliver: (run) => this.callbacks.deliver(run),
      worktree: (cwd) => this.worktree(cwd),
    });
    router.onTurnEnd((sessionId, text, opened, earlier) => {
      // Only a head's turns write the list, its chain's.
      const chainId = instance.continuous.chainOf(sessionId)?.chainId;
      if (chainId !== undefined && instance.continuous.isHead(sessionId)) {
        try {
          const answered = opened?.kind === "task-callback" ? opened.runIds ?? [opened.runId] : [];
          const midTurn = this.closedMidTurn.get(chainId) ?? [];
          this.closedMidTurn.delete(chainId);
          const before = new Set(store.openItems(chainId).map((i) => i.problem));
          const { changed: marked, closed, unmatched } = recordOpenItems(store, text, Date.now(), sessionId, chainId, answered, earlier);
          const reopened = midTurn.length ? revivedItems(store, chainId, midTurn, before) : [];
          for (const key of reopened) {
            log.info(`open items: ${sessionId}'s reply reopened ${key}, which the user closed while it was written; closed again`);
            store.closeOpenItem(chainId, key, Date.now());
          }
          const changed = marked || reopened.length > 0;
          const keys = store.openItems(chainId).map((i) => i.problem);
          // A reply that closed an item owes only its own misses, one that closed none adds them to its latest few; nothing open owes no resend.
          const owed = closed.length ? unmatched : [...new Set([...this.unmatchedDone(chainId), ...unmatched])].slice(-5);
          this.unmatched.set(chainId, keys.length ? owed : []);
          if (changed) hub.emitWorkspace({ type: "open-items-changed" });
          const stale = answered.length ? staleItems(store, text, answered, chainId, earlier) : [];
          const notes = [...(unmatched.length && keys.length ? [unmatchedNote(unmatched, keys)] : []), ...(stale.length ? [staleNote(stale)] : [])];
          if (notes.length) {
            const note = notes.join("\n");
            // A head that cannot settle a miss would loop: the turn a note opened, or the same note again, gets it appended.
            const turn = opened?.kind !== "open-items" && this.lastNote.get(chainId) !== note;
            this.lastNote.set(chainId, note);
            // The keys the note lists, as rows for the web card; a stale note alone names no key.
            const statusSnapshot = unmatched.length && keys.length ? { statusSnapshot: openItemsStatus(this.openItems(chainId), Date.now()).snapshot } : {};
            router.systemInputTo(sessionId, note, { kind: "open-items", ...(turn ? { turn: true as const } : {}), ...statusSnapshot }, turn ? "followUp" : "append", "open items: the note to the head could not reach it");
          } else this.lastNote.delete(chainId); // A turn that owes no note ends the repeat: the same miss after it is news.
        } catch (err) {
          log.warn(`open items: the markers in ${sessionId}'s reply could not be written`, err);
        }
      }
      if (!DESIGN_FINAL.test(text) && !NOTIFY.test(text)) return;
      // On Pi's dispatch stack, which must not unwind.
      try {
        this.leadReport(sessionId, text, opened === undefined);
      } catch (err) {
        log.error(`lead ${sessionId}: a report outside any run could not be recorded; main was not told`, err);
      }
    });
  }

  /** A lead's turn outside any run that reports — a design lead's `Design final:`
   *  (the user confirmed there) or any lead's `Notify:` (after a worker's plain
   *  callback, or the user writing there): recorded as a finished run of the lead
   *  whose result is that reply, so it reports to the lead's supervisor, and the
   *  session list and `/status` see it, exactly as a run's does. */
  private leadReport(sessionId: string, text: string, byUser: boolean): void {
    const phase = this.store.leadPhaseOf(sessionId);
    const final = phase === "design" && DESIGN_FINAL.test(text);
    // A run's own turn reports through the run.
    if (phase === undefined || (!final && !NOTIFY.test(text)) || this.store.findActiveRunForTarget(sessionId)?.state === "running") return;
    const last = this.store.latestRunForTarget(sessionId);
    if (!last) return;
    const run = this.store.transact(() => {
      const run = this.runs.prepare(last.context.definition, null, "agent", null, {
        invokedBySessionId: last.invokedBySessionId,
        sourceSessionId: last.invokedBySessionId,
        targetSessionId: sessionId,
        sessionMode: "reuse",
        resumedFromRunId: last.id,
        callbackSessionId: last.callbackSessionId,
        callbackMode: last.callbackMode,
        background: last.background,
      });
      const now = Date.now();
      run.state = "succeeded";
      run.startedAt = run.finishedAt = now;
      run.result = { type: "agent", text, sessionId };
      run.context.sessionId = sessionId;
      settleCallback(run, this.store);
      this.store.saveRun(run);
      return run;
    });
    const what = final ? "Design final:" : "Notify:";
    if (run.callbackSessionId === null) log.warn(`lead ${sessionId}: ${what} recorded as run ${run.id}; the lead reports to no one`);
    else log.info(`lead ${sessionId}: ${what} outside any run, recorded as run ${run.id} for ${run.callbackSessionId}`);
    this.runs.start(run);
    // The user waits on no thread for a turn they wrote themselves.
    if (final || !byUser) this.designLead(run);
  }

  /** What a settled run of a design lead means to whoever shows the lead to
   *  the user (channels/runtime.ts); a reporter that throws must not unwind the settle. */
  private designLead(run: TaskRun): void {
    const lead = run.targetSessionId;
    if (!this.instance.designLead || lead === null || this.store.leadPhaseOf(lead) !== "design") return;
    const text = run.result?.type === "agent" ? run.result.text : "";
    const state = run.state !== "succeeded" ? "failed"
      : DESIGN_FINAL.test(text) ? "final"
      : run.callbackError === LEAD_TURN || NOTIFY.test(text) ? "waiting"
      : undefined;
    if (!state) return;
    try {
      this.instance.designLead(run, state);
    } catch (err) {
      log.error(`lead ${lead}: its ${state} state could not be reported`, err);
    }
  }

  /** The clock: after the boot pass, or at once when the unlock is refused
   *  (main.ts). Pending control messages are not touched: the tick's sweep
   *  retries the ones whose run still runs and expires the rest. */
  start(tickMs = 1000): void {
    if (this.timer) return;
    const now = Date.now();
    this.definitions.resetNextRuns(now);
    this.callbacks.recover(now);
    this.goals.recover();
    this.groups.recover(now);
    this.runTimer(tickMs);
  }

  /** The runs the last process left in flight, once, after secrets and
   *  adapters are up so a resumed model has its credentials
   *  (docs/design/13-stop-and-resume.md §Task runs). `at`/`downMs` are the
   *  restart the resumed turn is told about; `queuedFor` is what the stop
   *  saved for a run's session, which the run's resume owns. */
  resumeAfterRestart({ at, downMs, queuedFor }: Omit<Restart, "queued"> & { queuedFor(sessionId: string): string[] }): void {
    const leftover = this.leftover;
    this.leftover = [];
    for (const run of leftover) {
      // A child's parent is a `task` action, which never resumes: a child must
      // not outlive the run that waits on it.
      if (run.parentRunId === null && run.state === "queued") {
        this.execution.start(run);
        continue;
      }
      const { action, trigger } = run.context.definition;
      const probing = trigger.type === "watch" && run.resumedFromRunId === null && run.matched !== true;
      if (run.parentRunId === null && action.type === "agent" && !probing) {
        log.info(`run ${run.id} (${run.context.definition.name}) resumes after a restart`);
        this.execution.start(run, { at, downMs, queued: run.targetSessionId ? queuedFor(run.targetSessionId) : [] });
        continue;
      }
      // The previous boot's log is where its work stopped.
      log.warn(`run ${run.id} (${run.context.definition.name}) interrupted by a restart`);
      run.state = "interrupted";
      run.error = INTERRUPTED;
      run.finishedAt = at;
      if (run.callbackSessionId) run.callbackState = "pending";
      this.store.saveRun(run);
      this.changed(run);
      this.abnormalEnd(run, false);
    }
    this.callbacks.recover(at);
    this.groups.recover(at);
    this.goals.recover();
  }

  private runTimer(tickMs: number): void {
    this.timer = setInterval(() => {
      // The scheduler's own loop: a throw here would stop nothing (the next
      // tick still fires) and say nothing, so due tasks would just stop.
      void this.tick().catch((err: unknown) => log.error("scheduler tick failed", err));
    }, tickMs);
    this.timer.unref();
  }

  /** The clock only: no run is touched, so what is in flight stays in flight
   *  for the next boot's pass. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Runs in flight, queued ones included: the auto-update's idle check. */
  activeRunCount(): number {
    return this.store.countActiveRuns();
  }

  /** A caller refused as an overlap needs this to know what to wait for;
   *  scanning run history finds nothing once skipped rows outnumber the window. */
  activeRun(taskId: string): TaskRun | undefined {
    return this.store.findActiveRun(taskId);
  }

  list(): TaskDefinition[] {
    return this.definitions.list();
  }

  get(id: string): TaskDefinition {
    return this.definitions.get(id);
  }

  create(raw: unknown, creator = "http"): Promise<TaskDefinition> {
    return this.definitions.create(raw, creator);
  }

  /** `by` is how owning code says so; `pier task` has none (definitions.ts). */
  update(id: string, raw: unknown, by?: string): Promise<TaskDefinition> {
    return this.definitions.update(id, raw, by);
  }

  setEnabled(id: string, enabled: boolean, by?: string): TaskDefinition {
    return this.definitions.setEnabled(id, enabled, by);
  }

  archive(id: string, by?: string): TaskDefinition {
    return this.definitions.archive(id, by);
  }

  /** `pier task list`'s last run: the newest `limit` of a definition's runs. */
  listRuns(taskId: string, limit = 1): TaskRun[] {
    return this.store.listRuns(taskId, limit);
  }

  getRun(id: string): TaskRun {
    const run = this.store.getRun(id);
    if (!run) throw new Error(`unknown task run: ${id}`);
    return run;
  }

  /** Every run, not the last hour's: the card is a message in the transcript. */
  backgroundRuns(sessionId: string): BackgroundRun[] {
    return this.store.listRunsForSession(sessionId, 200)
      .filter((run) => run.background)
      .reverse()
      .map((run) => this.backgroundRun(run));
  }

  /** What the session's queue shows beside Pi's own: follow-ups waiting for it to idle. */
  parkedMessages(sessionId: string): ParkedMessage[] {
    return this.store.pendingFollowUpsTo(sessionId).map((message) => ({
      messageId: message.id,
      runName: this.store.getRun(message.runId)?.context.definition.name ?? message.runId,
      text: message.content,
    }));
  }

  /** The run ledger: runs any of `sessionIds` launched (every run, when null), in flight or finished since `since`, at most 200;
   *  with `workers`, also the runs in flight launched by a session one of those runs created. */
  ledger(sessionIds: string[] | null, since: number, scope: LedgerScope = {}): LedgerRun[] {
    return this.store.ledgerRuns(sessionIds, since, scope).map(ledgerRun);
  }

  /** Dispatched runs of the last `days` by launch tier, role and the model the
   *  session settled on; a run with no role is the head's own, not dispatch. */
  stats(days: number): { days: number; rows: StatsRow[] } {
    const sorted = this.store.agentRunStats(Date.now() - days * 86_400_000).sort((a, b) =>
      TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) || a.role.localeCompare(b.role) || b.runs - a.runs);
    return { days, rows: sorted };
  }

  unmatchedDone(chainId: string): readonly string[] { return this.unmatched.get(chainId) ?? []; }

  /** A launch by `sessionId`, when it is a chain's head, on that chain's items (`dispatchItem`); `item` an open key (`openKey`). */
  dispatched(sessionId: string, runs: readonly { id: string; name: string }[], item: string | undefined): void {
    const chainId = this.instance.continuous.chainOf(sessionId)?.chainId;
    if (chainId === undefined || !this.instance.continuous.isHead(sessionId)) return;
    // The runs have launched: a failed write must not read as a failed launch, so the head is told to write the item itself.
    try {
      if (dispatchItem(this.store, chainId, sessionId, runs, item, Date.now())) this.hub.emitWorkspace({ type: "open-items-changed" });
    } catch (err) {
      const ids = runs.map((r) => r.id).join(", ");
      log.error(`open items: ${sessionId}'s launch of ${ids} opened no item`, err);
      this.router.systemInputTo(sessionId, `[Pier: run ${ids} launched, but its item could not be written (${String(err)}); write its <open> marker yourself]`,
        { kind: "open-items", turn: true }, "followUp", `open items: the note that ${ids} opened no item could not reach the head`);
    }
  }

  /** `--item`'s key: an open item of the head `sessionId`'s chain, by its key or an alias, refused before anything launches. */
  openKey(sessionId: string, named: string): string {
    const chainId = this.instance.continuous.chainOf(sessionId)?.chainId;
    if (chainId === undefined || !this.instance.continuous.isHead(sessionId)) throw new Error("--item names an item of the continuous conversation; only its main session launches into one");
    const row = this.store.itemHistory(chainId, named);
    if (row && row.closedAt === undefined) return row.problem;
    const keys = this.store.openItems(chainId).map((i) => `- ${i.problem}`);
    throw new Error(`--item "${named}" names no open item; drop it to open one by --name${keys.length ? `, or resend with an open key:\n${keys.join("\n")}` : ""}`);
  }

  /** The user's close, `/done` and an item row menu's Mark done (status panel and sidebar): the open item of `chainId` that `query` names —
   *  exactly in any case, else the one key holding each of its words in any case; with `exact`, only that key — closed as a `<done>`
   *  closes it. Its head, attached, is told. An exact key already closed answers itself: the panel's row
   *  raced the head's own `<done>`, and the user's ask holds. */
  closeItem(chainId: string, query: string, now: number, exact = false): string {
    const q = query.trim();
    const rows = this.store.openItems(chainId);
    const keys = rows.map((i) => i.problem);
    const same = keys.filter((k) => (exact ? k === query : k.toLowerCase() === q.toLowerCase()));
    const words = q.toLowerCase().split(/\s+/);
    const named = same.length || exact ? same : keys.filter((k) => words.every((w) => k.toLowerCase().includes(w)));
    if (exact && !named.length) {
      const was = this.store.itemHistory(chainId, query);
      if (was?.problem === query && was.closedAt !== undefined) return query;
    }
    if (!q || !named.length) throw new ItemNotFound(`no open item "${q}"`);
    if (named.length > 1) throw new ChatCommandRefused(`/done ${q} matches ${named.join(", ")} — say more`);
    const key = named[0]!;
    const runIds = rows.find((i) => i.problem === key)!.runIds;
    this.store.closeOpenItem(chainId, key, now);
    this.unmatched.set(chainId, this.unmatchedDone(chainId).filter((u) => !namesKey(doneOld(u), key)));
    this.hub.emitWorkspace({ type: "open-items-changed" });
    const headId = this.instance.continuous.members(chainId)[0]?.sessionId;
    const state = headId === undefined ? undefined : this.router.stateOf(headId);
    // Only an attached head is told: one opened later reads the list as it stands.
    if (headId === undefined || state === undefined) return key;
    if (state === "streaming") {
      this.closedMidTurn.set(chainId, [...(this.closedMidTurn.get(chainId) ?? []), { key, runIds }]);
      // `onTurnEnd` is not called for a turn that failed or a router that is stopping: the entry would meet the next turn's reply.
      const off = this.hub.subscribe(headId, (e) => {
        if (e.type !== "turn-end") return;
        off();
        if (e.error || this.router.isStopping()) this.closedMidTurn.delete(chainId);
      });
    }
    const note = `[Pier: the user closed ${key}]`;
    this.router.systemInputTo(headId, note, { kind: "open-items" }, "append", `open items: the note that the user closed "${key}" could not reach the head`);
    return key;
  }

  /** An item row menu's Stop, on the status panel and the sidebar: the user's cancel (`cancel`) of every queued or running run in the open item `problem`'s
   *  tree — a lead's with the workers it launched, a worker alone. Answers how many were asked to stop. */
  stopItem(chainId: string, problem: string): number {
    const item = this.store.openItems(chainId).find((i) => i.problem === problem);
    if (!item) throw new ItemNotFound(`no open item "${problem}"`);
    const live = itemUnfinished(this.store, item.runIds);
    for (const r of live) this.cancel(r.id);
    return live.length;
  }

  /** `chainId`'s items, or every chain's in the chain list's order; each row names its chain. */
  openItems(chainId?: string): OpenItems {
    const rows = this.instance.chains.list().filter((c) => chainId === undefined || c.id === chainId);
    const kinds = this.expectedKinds(Date.now());
    const each = openItems(this.store, this.router, rows.map((c) => ({
      id: c.id, members: this.instance.continuous.members(c.id).map((m) => m.sessionId), named: { id: c.id, name: c.name, archived: c.archivedAt !== null },
    })), (run) => kinds.get(kindOf(run))?.p50).map(({ chain, items, unlisted }) => ({ items: items.map((i) => ({ ...i, chain: chain.named })), unlisted }));
    return { items: each.flatMap((o) => o.items), unlisted: each.flatMap((o) => o.unlisted) };
  }

  activeBackgroundRunCounts(): Map<string, number> {
    return this.store.countActiveBackgroundRunsBySession();
  }

  /** The sessions runs made for themselves, for a list of the operator's own. */
  taskSessions(): Set<string> {
    return this.store.taskOwnedSessionIds();
  }

  run(
    taskId: string,
    input: unknown = null,
    source: TriggerSource = "manual",
    parentRunId: string | null = null,
    provenance: RunProvenance = {},
  ): TaskRun {
    const run = this.prepareRun(taskId, input, source, parentRunId, provenance);
    this.runs.start(run);
    return run;
  }

  private prepareRun(
    taskId: string,
    input: unknown,
    source: TriggerSource,
    parentRunId: string | null,
    provenance: RunProvenance,
  ): TaskRun {
    const task = this.get(taskId);
    // `enabled:false` pauses scheduling only; manual and agent triggers still
    // run a paused task on demand. Archiving is the terminal state.
    if (task.archived) throw new Error("archived tasks cannot run");
    const { action, trigger } = task;
    // A row stored with `until` and no `rounds` is the goal it was (goals.open caps it at 3).
    const launch: { rounds?: number; until?: unknown } | undefined = action.type === "agent" ? action.launch : undefined;
    if (action.type !== "agent" || (launch?.rounds === undefined && launch?.until === undefined)) return this.runs.prepare(task, input, source, parentRunId, provenance);
    // operations.ts refuses these first; a goal is one launched run's loop.
    if (action.session.mode !== "fresh" || trigger.type !== "manual" || provenance.groupId || parentRunId !== null) {
      throw new Error("a goal (--rounds, --worktree) is one fresh --prompt run's, not a reused session's, a schedule's, a batch member's or a chained task's");
    }
    return this.store.transact(() => {
      const run = this.runs.prepare(task, input, source, parentRunId, provenance);
      this.goals.open(run);
      return run;
    });
  }

  async waitForRun(id: string): Promise<TaskRun> {
    const current = this.getRun(id);
    if (isTerminal(current.state)) return current;
    return new Promise((resolve) => {
      let set = this.waiters.get(id);
      if (!set) this.waiters.set(id, (set = new Set()));
      set.add(resolve);
    });
  }

  /** Cascades to every descendant (`descendants`): a child must not outlive the
   *  run that launched it. `by` is the asking session: the head asks for the user,
   *  any other session did not, so that run's end is noticed; the cascade is not. */
  cancel(id: string, by?: string): TaskRun {
    const run = this.getRun(id);
    const goal = run.goalId ? this.store.getGoal(run.goalId) : undefined;
    if (goal?.finishedAt === null) {
      this.goals.cancel(goal, by ?? "Pier");
      return this.getRun(id);
    }
    // Asked: by a member of the run's chain, or any chain's when the run has none (the Console's).
    const chainOf = (id: string | null) => (id === null ? undefined : this.instance.continuous.chainOf(id)?.chainId);
    const runChain = chainOf(run.invokedBySessionId);
    const unasked = by !== undefined && (chainOf(by) === undefined || (runChain !== undefined && chainOf(by) !== runChain));
    for (const target of [run, ...this.descendants(run)]) {
      if (!isTerminal(target.state)) this.execution.cancel(target.id, unasked && target === run);
    }
    return this.getRun(id);
  }

  cancelGroup(id: string, by?: string): TaskGroup {
    return this.groups.cancelAll(id, by);
  }

  getGroup(id: string): { group: TaskGroup; members: TaskRun[] } {
    return this.groups.members(id);
  }

  runGroup(
    definitions: TaskDefinition[],
    join: GroupJoinMode,
    callerSessionId: string,
    callbackSessionId: string | null,
    callbackMode: CallbackMode,
  ): { group: TaskGroup; runs: TaskRun[] } {
    return this.groups.runAll(definitions, join, callerSessionId, callbackSessionId, callbackMode);
  }

  /** A `task` action's children, and the runs in flight that a run's session
   *  launched — a lead's workers, a cron run's — while that run is in flight; a
   *  `--run` handoff's session counts the one it replaced as its own. A finished
   *  run's session has moved on to other runs, and a user's session (no run made
   *  it) launches the user's own runs: neither is walked. */
  private descendants(run: TaskRun): TaskRun[] {
    const collected = new Map<string, TaskRun>();
    const queue = [run];
    while (queue.length > 0) {
      const parent = queue.shift()!;
      const inFlight = !isTerminal(parent.state);
      const sessions = [parent.targetSessionId, parent.handoff?.fromSessionId ?? null];
      const walked = sessions.filter((session): session is string => inFlight && session !== null && this.store.creatorOf(session) !== undefined);
      const launched = walked.length > 0 ? this.store.ledgerRuns(walked, 0, { states: ["queued", "running"] }) : [];
      for (const child of [...this.store.listChildRuns(parent.id), ...launched]) {
        if (child.id === run.id || collected.has(child.id)) continue;
        collected.set(child.id, child);
        queue.push(child);
      }
    }
    return [...collected.values()];
  }

  async control(id: string, fromSessionId: string, mode: "steer" | "follow_up", message: string): Promise<TaskMessage> {
    const run = this.getRun(id);
    if (run.context.definition.action.type !== "agent") throw new Error("only Agent runs can be steered");
    if (isTerminal(run.state)) throw new Error("terminal run cannot be steered; resume it instead");
    return this.messages.control(run, fromSessionId, mode, message);
  }

  /** The new session a `--run` continues `id` in (handoff.ts), or undefined to resume it in place. */
  handoff(id: string, message: string, forced: boolean): Promise<Handoff | undefined> {
    return planHandoff(this.store, (cwd) => this.branchLog(cwd), this.getRun(id), message, forced);
  }

  /** `goal`: `--rounds` beside `--run` — the resumed run roots a new goal of `cap` reviews, on
   *  `reviewModel`, else the ended goal's. `handoff`: continued in a new session instead. */
  resume(
    id: string,
    message: string,
    provenance: ResumeProvenance = {},
    goal?: { cap: number; reviewModel?: string },
    handoff?: Handoff,
  ): TaskRun {
    const prior = this.getRun(id);
    // Re-checked with the run's insert: a concurrent `--run` may have replaced the session while the handoff was planned.
    const run = this.store.transact(() => {
      assertNotReplaced(this.store, prior.targetSessionId);
      const ended = goal ? this.goalAgain(prior, goal.cap) : undefined;
      const run = this.prepareResume(prior, message, provenance, handoff);
      if (goal) this.goals.open(run, { cap: goal.cap, reviewModel: goal.reviewModel ?? ended!.reviewModel });
      return run;
    });
    this.runs.start(run);
    return run;
  }

  /** The user's answer to an ended goal goes back through the loop, never around it. */
  private goalAgain(prior: TaskRun, cap: number): Goal {
    const goal = prior.goalId ? this.store.getGoal(prior.goalId) : undefined;
    if (!goal) throw new Error(`--rounds beside --run resumes a goal's root run; run ${prior.id} is in no goal: drop --rounds to continue it`);
    if (goal.rootRunId !== prior.id) throw new Error(`--rounds beside --run resumes a goal's root run; run ${prior.id} is not one: resend as --run ${goal.rootRunId} --rounds ${cap}`);
    if (goal.finishedAt === null) throw new Error(`run ${prior.id}'s goal has not ended; cancel it or wait for its end`);
    const latest = prior.targetSessionId ? this.store.goalOf(prior.targetSessionId) : undefined;
    if (latest && latest.id !== goal.id) {
      throw new Error(`run ${prior.id}'s session is in a later goal: resend as --run ${latest.rootRunId} --rounds ${cap}`);
    }
    return goal;
  }

  private prepareResume(
    prior: TaskRun,
    message: string,
    provenance: ResumeProvenance,
    handoff?: Handoff,
  ): TaskRun {
    if (!isTerminal(prior.state)) throw new Error("run must be terminal before resume");
    if (prior.handoff && !prior.targetSessionId) {
      throw new Error(`run ${prior.id} ended before its new session opened; --run ${prior.resumedFromRunId ?? "the run it continued"} to continue that work`);
    }
    if (prior.context.definition.action.type !== "agent" || !prior.targetSessionId) {
      throw new Error("only persisted Agent runs can be resumed");
    }
    const prompt = requiredString(message, "message");
    const common = { ...provenance, sourceSessionId: provenance.invokedBySessionId ?? prior.invokedBySessionId, resumedFromRunId: prior.id };
    if (handoff) {
      return this.runs.prepare(handoff.definition, null, "agent", null, { ...common, sessionMode: "fresh", resumePrompt: handoff.text, handoff: handoff.record });
    }
    return this.runs.prepare(prior.context.definition, null, "agent", null, {
      ...common,
      targetSessionId: prior.targetSessionId,
      sessionMode: "reuse",
      resumePrompt: prompt,
    });
  }

  /** A lead reports once per wave (docs/design/10-continuous-session.md
   *  §Feature lead): the result that leaves nothing owed to it in flight
   *  resumes its last run, whose own callback reaches its supervisor. */
  private readonly milestone: Milestone = (sessionId, text, settle) => {
    if (this.store.roleOf(sessionId) !== "lead" || this.store.countOwedTo(sessionId) > 0) return "plain";
    const last = this.store.latestRunForTarget(sessionId);
    if (!last || last.callbackSessionId === null) return "plain";
    // A running turn reports upstream when it ends.
    if (!isTerminal(last.state)) return "wait";
    try {
      // One transaction: a crash between the resume and the marks would resume twice.
      const run = this.store.transact(() => {
        const run = this.prepareResume(last, `${MILESTONE}\n\n${text()}`, {
          invokedBySessionId: last.invokedBySessionId,
          callbackSessionId: last.callbackSessionId,
          callbackMode: last.callbackMode,
          background: last.background,
        });
        settle();
        return run;
      });
      this.runs.start(run);
      return "resumed";
    } catch (err) {
      log.error(`lead ${sessionId}: the wave's last result could not resume run ${last.id}; delivering it as a plain callback`, err);
      return "plain";
    }
  };

  /** What `pier task` asks, under the calling session's identity. */
  handle(raw: unknown, callerSessionId: string): Promise<unknown> {
    return handleTask(this, this.definitions, this.store, raw, callerSessionId, this.instance.continuous);
  }

  /** An agent picks from names that exist right now, never from memory. */
  async models(): Promise<{
    source: "menu" | "catalog";
    models: { provider: string; id: string; thinking?: string; tier?: ModelTier }[];
  }> {
    const menu = this.instance.modelMenu();
    if (menu.length) return { source: "menu", models: menu };
    return { source: "catalog", models: await this.factory.availableModels() };
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = Date.now();
      this.sweep("schedule", () => {
        // Per task: one enqueue that throws must not spend the other due tasks'
        // occurrence, and its own stays due for the next tick.
        for (const task of this.definitions.due(now)) {
          this.sweep(`schedule ${task.name}`, () => {
            const run = this.store.transact(() => {
              this.definitions.advance(task, now);
              return this.prepareRun(task.id, null, task.trigger.type === "watch" ? "watch" : "cron", null, {});
            });
            this.hub.emitWorkspace({ type: "tasks-changed" });
            this.runs.start(run);
          });
        }
      });
      this.sweep("run callbacks", () => this.callbacks.recover(now));
      this.sweep("group callbacks", () => this.groups.recover(now));
      this.sweep("messages", () => this.messages.retryUndelivered(now));
      this.sweep("late runs", () => this.lateRuns(now));
    } finally {
      this.ticking = false;
    }
  }

  /** Retrying forever costs the same silence as dropping, so it stops and says
   *  so on the log, the record and the recipient's event stream (§5). */
  private unreachable(sessionId: string, what: string, why: string): void {
    log.error(`gave up delivering ${what} to session ${sessionId}: ${why}`);
    this.router.reportTo(sessionId, `${what} could not be delivered — ${why}`);
  }

  private expectedKinds(now: number): Map<string, Expected> {
    if (!this.expected || now - this.expected.at >= EXPECTED_TTL_MS) {
      this.expected = { at: now, kinds: expectations(this.store.runDurations(now - HISTORY_MS)) };
    }
    return this.expected.kinds;
  }

  /** Each head is told, in one note per sweep, of the running agent runs it launched that went past their kind's
   *  90th percentile or quiet (expected.ts), each reason once per run; a lead's worker is its lead's head's, the lead's run being the item's. */
  private lateRuns(now: number): void {
    if (now - this.lateSweptAt < LATE_SWEEP_MS) return;
    this.lateSweptAt = now;
    const running = this.store.inFlightRuns().filter((r) => r.state === "running" && r.context.definition.action.type === "agent");
    for (const id of this.toldLate.keys()) if (!running.some((r) => r.id === id)) this.toldLate.delete(id);
    const kinds = this.expectedKinds(now);
    const notes = new Map<string, string[]>();
    for (const run of running) {
      const owner = this.store.getRun(this.store.itemRun(run.id)) ?? run;
      const head = owner.invokedBySessionId === null ? null : this.headOf(owner.invokedBySessionId);
      if (head === null || !this.instance.continuous.isHead(head)) continue;
      const expected = kinds.get(kindOf(run));
      const quiet = this.agent.quietSince(run.id);
      const told = this.toldLate.get(run.id) ?? new Set<Lateness["why"]>();
      const reasons = lateness(run, expected, quiet, now).filter((r) => !told.has(r.why));
      if (!reasons.length) continue;
      this.toldLate.set(run.id, new Set([...told, ...reasons.map((r) => r.why)]));
      notes.set(head, [...(notes.get(head) ?? []), lateLine(run, reasons, now)]);
    }
    for (const [head, lines] of notes) void this.tellHead(head, lateNote(lines));
  }

  /** A note that opens a head turn, attached first as a callback's is: the user hears it only from that turn. */
  private async tellHead(headId: string, note: string): Promise<void> {
    const failed = (err: unknown): void => {
      log.warn(`late runs: the note to head ${headId} could not reach it`, err);
      this.router.reportTo(headId, `late runs: the note to the head could not reach it: ${String(err)}`);
    };
    try {
      const session = await this.router.ensure({ channelId: "task", conversationId: headId });
      const text = withLanguage(userLanguage(await session.history()), note);
      // Not awaited: `systemInput` settles with the head's whole turn.
      session.systemInput(text, { kind: "open-items", turn: true }, "followUp").catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  /** Isolated: one sweep throwing on every pass must not starve the others. */
  private sweep(what: string, run: () => void): void {
    try {
      run();
    } catch (err) {
      log.error(`${what} sweep failed`, err);
    }
  }

  private settled(run: TaskRun, unasked: boolean): void {
    const waiters = this.waiters.get(run.id);
    if (waiters) for (const resolve of waiters) resolve(run);
    this.waiters.delete(run.id);
    this.groups.onSettled(run);
    // advance() ends the goal on its own throws; this catch is for the end itself failing.
    void this.goals.advance(run).catch((err: unknown) => log.error(`run ${run.id}: its goal could not advance or end`, err));
    this.designLead(run);
    this.abnormalEnd(run, unasked);
  }

  private headOf(id: string): string {
    return this.instance.continuous.headOf(id);
  }

  /** A reporter that throws must not unwind the settle. */
  private abnormalEnd(run: TaskRun, unasked: boolean): void {
    const group = run.groupId === null ? undefined : this.store.getGroup(run.groupId);
    const resultTo = group ? group.callbackSessionId : run.callbackSessionId;
    const toHead = resultTo !== null && this.instance.continuous.isHead(this.headOf(resultTo));
    if (!this.instance.abnormalEnd || !owesNotice(run, unasked, toHead)) return;
    try {
      this.instance.abnormalEnd(run);
    } catch (err) {
      log.error(`run ${run.id}: its ${run.state} end could not be noticed`, err);
    }
  }

  private backgroundRun(run: TaskRun): BackgroundRun {
    return {
      runId: run.id,
      taskId: run.taskId,
      taskName: run.context.definition.name,
      state: run.state,
      targetSessionId: run.targetSessionId,
      sessionMode: run.sessionMode,
      prompt: runPrompt(run),
      queuedAt: run.queuedAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      // A finished run's pending messages only wait for the sweep to expire them.
      queuedMessages: isTerminal(run.state) ? 0 : this.store.countPendingFollowUps(run.id),
      ...(run.goalId ? { goalId: run.goalId } : {}),
      ...(byPier(run) ? { byPier: true } : {}),
      ...runModel(run),
    };
  }

  private changed(run: TaskRun): void {
    this.hub.emitWorkspace({ type: "task-run-changed", taskId: run.taskId, runId: run.id });
    this.status(run);
  }

  private status(run: TaskRun): void {
    if (run.background && run.invokedBySessionId) {
      this.hub.emit(run.invokedBySessionId, { type: "task-status", run: this.backgroundRun(run) });
    }
  }
}

/** A lead's milestone resume carries its marker; a lead's report outside any run
 *  is the one resume with no prompt (`leadReport`). */
const byPier = (run: TaskRun): boolean =>
  run.triggerSource === "goal" || run.context.resumePrompt?.startsWith(MILESTONE) === true ||
  (run.resumedFromRunId !== null && !run.context.resumePrompt);

/** A child run's abnormal end the home chat would not otherwise see. An
 *  interruption always: its callback lands while no chat is connected. A failure
 *  or a cancel only when its result goes to a lead or nobody — the head's
 *  callback note says it — and a cancel only when no one asked for the user. */
export function owesNotice(run: TaskRun, unasked: boolean, resultToHead: boolean): boolean {
  if (run.invokedBySessionId === null) return false;
  if (run.state === "interrupted") return true;
  if (resultToHead) return false;
  return run.state === "failed" || (run.state === "cancelled" && unasked);
}

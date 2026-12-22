// The `/task` socket route: every `pier task` operation — run, message,
// save, list, pause, resume, archive, cancel, recover — validated here once, answered
// with the summaries a model reads. Scheduling and delivery stay in the
// service; this file decides who may ask for what.

import { mkdirSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { isModelTier, LEDGER_WINDOW_MS, MODEL_TIERS, TASK_RUN_STATES, type LedgerRun, type ModelRef, type ModelTier, type TaskRunState } from "../core/types.js";
import { logger } from "../log.js";
import { PIER_WORKSPACE } from "../paths.js";
import { clipResult } from "./callbacks.js";
import { type TaskDefinitions, parseLaunch, record, requiredString } from "./definitions.js";
import type { TaskChain, TaskService } from "./service.js";
import type { TaskStore } from "./store.js";
import { createdRole, isTerminal, REVIEW_RISKS, STATS_BY, type CallbackFields, type CallbackMode, type Goal, type StatsBy, type TaskDefinition, type TaskGroup, type TaskResult, type TaskRun } from "./types.js";

const log = logger("tasks");

type MenuEntry = Awaited<ReturnType<TaskService["models"]>>["models"][number];
type Menu = () => Promise<MenuEntry[]>;

/** Model-facing run shape: everything the caller can act on, none of the
 * context echo (definition, renderedPrompt, probe) that wastes its tokens. */
export interface RunSummary {
  runId: string;
  taskId: string;
  taskName: string;
  state: TaskRun["state"];
  /** Who fired this run — the definition's trigger is only its schedule policy. */
  triggerSource: TaskRun["triggerSource"];
  groupId?: string;
  sessionMode: TaskRun["sessionMode"];
  targetSessionId?: string;
  callbackSessionId?: string;
  callbackState: TaskRun["callbackState"];
  /** Echoed only when it is not the default: the one confirmation the caller
   *  gets that its result will interrupt rather than wait. */
  callbackMode?: TaskRun["callbackMode"];
  queuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  result?: TaskResult;
  error?: string;
  skipReason?: string;
  /** On a run receipt only: how the result reaches the caller, so the receipt
   *  itself says there is nothing to query. */
  next?: string;
}

/** `pier task list`'s summary of a definition's most recent run. */
interface LastRun {
  runId: string;
  state: TaskRun["state"];
  startedAt?: number;
  finishedAt?: number;
}

export interface GroupSummary {
  groupId: string;
  join: TaskGroup["join"];
  state: "running" | "finished";
  callbackState: TaskGroup["callbackState"];
  callbackMode?: TaskGroup["callbackMode"];
  winnerRunId?: string;
  members: RunSummary[];
  next?: string;
}

/** A refused run-in-a-run's way forward, worded as the worker's role prompt words it (agent/roles.ts `WORKER`). */
const HAND_UP = "put work to split up or hand off in your result, each piece with its prompt; your supervisor launches it";

/** `pier task runs` answers the newest 20 unless asked: the reader is a model's context. */
const RUNS_LIMIT = 20;
const RUNS_MAX = 200;

const isState = (value: unknown): value is TaskRunState => (TASK_RUN_STATES as readonly unknown[]).includes(value);

/** The ledger's order is in flight first, so a limit never hides a run still owed a result. */
function runsOf(host: TaskService, launchers: string[] | null, input: Record<string, unknown>): LedgerRun[] {
  const { states, since_ms: sinceMs = LEDGER_WINDOW_MS, limit = RUNS_LIMIT } = input;
  if (states !== undefined && !(Array.isArray(states) && states.length && states.every(isState))) {
    throw new Error(`states must be some of ${TASK_RUN_STATES.join(", ")}`);
  }
  if (typeof sinceMs !== "number" || !Number.isInteger(sinceMs) || sinceMs < 1) throw new Error("since_ms must be a positive whole number");
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > RUNS_MAX) throw new Error(`limit must be a whole number from 1 to ${String(RUNS_MAX)}`);
  return host.ledger(launchers, Date.now() - sinceMs, { states, workers: true }).slice(0, limit);
}

/** `runs` over `launchers`, every run's when null; `stats` is instance-wide for every caller. */
function readLedger(host: TaskService, launchers: string[] | null, input: Record<string, unknown>): unknown {
  if (input.operation === "runs") return runsOf(host, launchers, input);
  if (typeof input.days !== "number" || !Number.isInteger(input.days) || input.days < 1) throw new Error("days must be a positive whole number");
  const { by, limit } = input;
  if (by !== undefined && !(STATS_BY as readonly unknown[]).includes(by)) throw new Error(`by must be one of ${STATS_BY.join(", ")}`);
  if (limit !== undefined && !(typeof limit === "number" && Number.isInteger(limit) && limit > 0)) throw new Error("limit must be a positive whole number");
  return host.stats(input.days, by as StatsBy | undefined, limit);
}

/** Every new goal says why it takes the reviews it does; checked before a worktree is made. */
function assertRisk(risk: unknown): void {
  if (!(REVIEW_RISKS as readonly unknown[]).includes(risk)) {
    throw new Error(`a goal needs --risk ${REVIEW_RISKS.join("|")}: why it takes the reviews it does (--rounds 0 is no goal and takes none)`);
  }
}

/** Absent instead of `null`: a model reads both the same way, and on a group
 *  summary the nulls are a third of the payload. The input names every field
 *  so a summary that forgot one cannot pass as "empty". */
const defined = <T extends object>(value: { [K in keyof T]-?: T[K] | null }): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== null && v !== undefined),
  ) as T;

const summarize = (run: TaskRun): RunSummary => defined<RunSummary>({
  runId: run.id,
  taskId: run.taskId,
  taskName: run.context.definition.name,
  state: run.state,
  triggerSource: run.triggerSource,
  groupId: run.groupId,
  sessionMode: run.sessionMode,
  targetSessionId: run.targetSessionId,
  callbackSessionId: run.callbackSessionId,
  callbackState: run.callbackState,
  callbackMode: run.callbackMode ?? null,
  queuedAt: run.queuedAt,
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
  result: run.result,
  error: run.error,
  skipReason: run.skipReason,
  next: null,
});

/** The receipt says the callback is the whole answer, or a model that just
 *  launched work reaches for a status call. */
const receipt = <T extends { next?: string }>(summary: T, callbackSessionId: string | null, mode: CallbackMode, callerSessionId: string, onLead = false): T => ({
  ...summary,
  next: receiptNext(callbackSessionId, mode, callerSessionId, onLead),
});

const receiptNext = (callbackSessionId: string | null, mode: CallbackMode, callerSessionId: string, onLead: boolean): string => {
  if (callbackSessionId === null) return "callback none: the result is not delivered to anyone";
  if (callbackSessionId !== callerSessionId) return `the result is delivered to session ${callbackSessionId}; this session will not receive a callback`;
  const arrives = mode === "steer" ? "interrupts your running turn as a steer message" : "arrives as a callback message once your turn ends";
  if (!onLead) return `the result ${arrives}; nothing to query`;
  return `a lead's milestone, Design final:, reply ending on a Notify: line or failure ${arrives}; any other reply stays in its session; nothing to query`;
};

/** A typo in an enum field must not silently mean its default. */
const oneOf = <T extends string>(input: Record<string, unknown>, key: string, values: readonly T[]): T | undefined => {
  const value = input[key];
  if (value === undefined || values.includes(value as T)) return value as T | undefined;
  throw new Error(`${key} must be one of ${values.join(", ")}`);
};

const callbackModeOf = (input: Record<string, unknown>): CallbackMode =>
  oneOf(input, "callback", ["origin", "none", "steer"]) === "steer" ? "steer" : "followUp";

/** Who a new run's result goes to — the caller, nobody, or a named session that
 *  must exist. Shared by `run` and `message` on a finished run: a resumed run is a new run. */
const callbackTarget = async (
  input: Record<string, unknown>,
  definitions: TaskDefinitions,
  callerSessionId: string,
): Promise<string | null> => {
  if (input.callback_session_id === undefined) return input.callback === "none" ? null : callerSessionId;
  if (input.callback === "none") throw new Error("callback none and callback_session_id conflict: pick one delivery target");
  const target = requiredString(input.callback_session_id, "callback_session_id");
  if (!(await definitions.sessionExists(target))) throw new Error(`unknown session: ${target}`);
  return target;
};

/** A group echoes many results at once, so each is capped; a single-run
 * `recover` stays whole — it is the escape hatch every truncation note points at. */
const trimResult = (summary: RunSummary): RunSummary =>
  summary.result?.type !== "agent" ? summary : { ...summary, result: { ...summary.result, text: clipResult(summary.result.text, 2000, summary.runId) } };

/** Delivered, given up on and reported, or never owed (`callback:"none"`).
 *  Anything else is still on its way, and reading it here would be reading it twice. */
const settled = (callback: CallbackFields): boolean =>
  callback.callbackState === null || callback.callbackState === "delivered" || callback.callbackState === "abandoned";

/** The same words for queued, running, pending and retrying: a refusal that
 *  named the state would be the status query this surface refuses. */
const notRecoverable = (what: string, callback: { callbackSessionId: string | null }): never => {
  throw new Error(callback.callbackSessionId === null
    ? `${what} is not recoverable yet: it was launched with callback none, so nothing will be delivered; recover reads finished results only and cannot wait for work`
    : `${what} is not recoverable yet: wait for automatic delivery to session ${callback.callbackSessionId}; recover cannot wait for work`);
};

const summarizeGroup = (group: TaskGroup, members: TaskRun[]): GroupSummary => defined<GroupSummary>({
  groupId: group.id,
  join: group.join,
  state: group.finishedAt ? "finished" : "running",
  callbackState: group.callbackState,
  callbackMode: group.callbackMode ?? null,
  winnerRunId: group.winnerRunId,
  members: members.map((run) => trimResult(summarize(run))),
  next: null,
});

const CANCEL_WAIT_MS = 2000;

/** The run once terminal, or as it stands after `ms`. */
function cancelledOrCurrent(host: TaskService, id: string, ms: number): Promise<TaskRun> {
  return Promise.race([
    host.waitForRun(id),
    new Promise<TaskRun>((resolve) => setTimeout(() => resolve(host.getRun(id)), ms).unref()),
  ]);
}

export async function handleTask(
  host: TaskService,
  definitions: TaskDefinitions,
  store: TaskStore,
  raw: unknown,
  callerSessionId: string,
  chain: TaskChain,
): Promise<unknown> {
  // The launching session controls a run, and so does the run's own; every
  // member of the caller's chain counts as the one that launched it.
  const launchers = (): string[] => chain.chainOf(callerSessionId)?.members ?? [callerSessionId];
  const main = chain.chainOf(callerSessionId) !== undefined;
  const assertOwns = (target: TaskRun): void => {
    if (!launchers().includes(target.invokedBySessionId ?? "") && target.targetSessionId !== callerSessionId) {
      throw new Error("session does not own this run");
    }
  };
  const input = record(raw);
  if (!input) throw new Error("task parameters required");
  // Depth stays 2 (docs/design/09-tasks-cli.md §Two levels, no tree); a queued
  // run has not taken the session's turn, so it gates nothing yet.
  const role = store.roleOf(callerSessionId);
  const lead = role === "lead";
  const active = store.findActiveRunForTarget(callerSessionId);
  const delegated = active?.state === "running" && store.supervised(active) && !lead ? active : undefined;
  const gate = delegated ?? (role === "worker" ? store.creatorOf(callerSessionId) : undefined);
  // Read-only, so a delegated run reads the whole instance's ledger: it launches nothing of its own.
  if (gate && (input.operation === "runs" || input.operation === "stats")) return readLedger(host, null, input);
  if (delegated) throw new Error(`a run cannot launch a run: ${HAND_UP}`);
  if (role === "worker") throw new Error(`a worker's session never launches a run, in a run or after it: ${HAND_UP}`);
  // The session's creator fixes the role; a fresh run has no session yet, so its own launch does.
  const runsOnLead = (run: TaskRun): boolean => (run.targetSessionId === null ? createdRole(run) : store.roleOf(run.targetSessionId)) === "lead";
  // Read off a draft before it is filed; a saved definition has the same shape under `action`.
  const notLead = <T>(draft: T): T => {
    const role = record(record(draft)?.launch)?.role ?? record(record(record(draft)?.action)?.launch)?.role;
    if (lead && role === "lead") throw new Error("a feature lead cannot launch a lead; a build lead is your supervisor's to launch, from your milestone");
    return draft;
  };
  // Read off a draft or a saved definition, the way `notLead` reads the role: whether it roots a goal
  // (a stored `until` included; a lead's worktree opens none), and whether it is one run's (a worktree too).
  const launchOf = (draft: unknown) => record(record(draft)?.launch) ?? record(record(record(draft)?.action)?.launch);
  const goalish = (draft: unknown): boolean => {
    const launch = launchOf(draft);
    return launch?.rounds !== undefined || launch?.until !== undefined || (launch?.worktree !== undefined && launch.role === undefined);
  };
  const oneRun = (draft: unknown): boolean => goalish(draft) || launchOf(draft)?.worktree !== undefined;
  const menu: Menu = () => host.models().then((listed) => listed.models);
  // Read before anything launches: a refused key leaves no run or worktree behind.
  const named = (run: TaskRun) => ({ id: run.id, name: run.context.definition.name });
  const itemOf = (): string | undefined => (input.item === undefined ? undefined : host.openKey(callerSessionId, requiredString(input.item, "item")));
  if (input.operation === "list") {
    // What the schedule answer needs: the next occurrence and the last run's state, not the run.
    return definitions.list().filter((task) => task.kind !== "subagent").map(({ nextRunAt, ...task }) => {
      const last = host.listRuns(task.id, 1)[0];
      return { ...task, nextRun: nextRunAt, lastRun: last ? defined<LastRun>({ runId: last.id, state: last.state, startedAt: last.startedAt, finishedAt: last.finishedAt }) : null };
    });
  }
  if (input.operation === "runs" || input.operation === "stats") return readLedger(host, launchers(), input);
  // A one-shot's hidden definition is a run's record, not a task anyone filed.
  const filed = (): string => {
    const id = requiredString(input.task_id, "task_id");
    if (definitions.get(id).kind === "subagent") throw new Error(`${id} is a one-shot run's own definition; save without --task-id to file a task`);
    return id;
  };
  if (input.operation === "save") {
    if (oneRun(input.task)) throw new Error("--worktree and --rounds are one run's; save files a definition that runs again");
    const draft = await expandDraft(host, definitions, menu, input.task, callerSessionId, main);
    if (input.task_id === undefined) return definitions.create(draft, `session:${callerSessionId}`);
    return definitions.update(filed(), draft);
  }
  if (input.operation === "pause" || input.operation === "resume") return host.setEnabled(filed(), input.operation === "resume");
  if (input.operation === "archive") return host.archive(filed());
  if (input.operation === "run") {
    // `--model ?`: the menu instead of a run, the one lookup the common case never pays.
    if (record(input.launch)?.model === "?") {
      const { source, models } = await host.models();
      const head = source === "menu" ? "the operator's menu" : "the live catalog (no model pinned)";
      return `${head} — --model takes a tier, a provider/id or a unique substring of one:\n${menuLines(models)}`;
    }
    const callbackMode = callbackModeOf(input);
    const item = itemOf();
    if (Array.isArray(input.tasks)) {
      // Core-joined fan-out: members run detached, one aggregated callback.
      if (input.task !== undefined || input.task_id !== undefined) throw new Error("use either task/task_id or tasks[]");
      if (input.callback_session_id !== undefined) throw new Error("callback_session_id applies to a single run only");
      if (input.tasks.length < 2) throw new Error("tasks[] needs at least 2 entries; use task for a single run");
      const resolved: TaskDefinition[] = [];
      for (const rawEntry of input.tasks) {
        const entry = typeof rawEntry === "string" ? { prompt: rawEntry } : record(rawEntry);
        if (!entry) throw new Error("invalid tasks[] entry");
        if (oneRun(entry) || (entry.task_id !== undefined && oneRun(definitions.get(requiredString(entry.task_id, "task_id"))))) {
          throw new Error("a goal (--rounds, --worktree) is one run's loop; a --member cannot carry it");
        }
        resolved.push(entry.task_id === undefined
          ? await resolveDraft(host, definitions, menu, notLead(entry), callerSessionId, main)
          : notLead(definitions.get(requiredString(entry.task_id, "task_id"))));
      }
      const groupCallbackSessionId = input.callback === "none" ? null : callerSessionId;
      const { group, runs } = host.runGroup(
        resolved,
        oneOf(input, "join", ["all", "first"]) ?? "all",
        callerSessionId,
        groupCallbackSessionId,
        callbackMode,
      );
      host.dispatched(callerSessionId, runs.map(named), item);
      return receipt(summarizeGroup(group, runs), groupCallbackSessionId, callbackMode, callerSessionId);
    }
    const draft = input.task_id === undefined ? inlineDraft(input) : undefined;
    if (oneRun(draft) && record(draft)?.action !== undefined) throw new Error("--rounds and --worktree apply to a fresh --prompt run, not --bash or --session");
    if (goalish(draft) && input.callback === "none" && launchOf(draft)?.rounds !== 0) throw new Error("a goal reports its end as a callback; callback none has nobody to tell");
    if (goalish(draft) && launchOf(draft)?.rounds !== 0) assertRisk(launchOf(draft)?.risk);
    if (input.task_id !== undefined && oneRun(definitions.get(requiredString(input.task_id, "task_id")))) {
      throw new Error("--rounds and --worktree apply to a fresh --prompt run, not a saved definition (--task-id)");
    }
    // Before the draft: a refused callback must not leave a worktree behind.
    const callbackSessionId = await callbackTarget(input, definitions, callerSessionId);
    const task = draft
      ? await resolveDraft(host, definitions, menu, notLead(draft), callerSessionId, main)
      : notLead(definitions.get(requiredString(input.task_id, "task_id")));
    const run = host.run(task.id, null, "agent", null, {
      invokedBySessionId: callerSessionId,
      sourceSessionId: callerSessionId,
      callbackSessionId,
      callbackMode,
      background: true,
    });
    host.dispatched(callerSessionId, [named(run)], item);
    return receipt(summarize(run), callbackSessionId, callbackMode, callerSessionId, runsOnLead(run));
  }
  if (input.operation === "recover") {
    // History only, never status: readable once the callback has said its last
    // word. The required reason is the friction, and the operator sees it.
    const reason = requiredString(input.reason, "reason");
    // A race winner need not wait for losing members to finish cancelling.
    const groupReady = (group: TaskGroup): void => {
      if (!group.finishedAt || !settled(group)) notRecoverable(`group ${group.id}`, group);
    };
    if (typeof input.group_id === "string") {
      const { group, members } = host.getGroup(input.group_id);
      groupReady(group);
      if (!members.every((run) => isTerminal(run.state))) {
        throw new Error(`recover cannot inspect active members; the race has settled — recover its winning result with --run ${group.winnerRunId ?? "<id from the callback>"} and a reason`);
      }
      log.info(`recover group ${group.id} by ${callerSessionId}: ${reason}`);
      return summarizeGroup(group, members);
    }
    const run = host.getRun(requiredString(input.run_id, "run_id"));
    if (run.groupId) {
      const { group } = host.getGroup(run.groupId);
      groupReady(group);
      if (!isTerminal(run.state)) throw new Error("the group has reported its outcome; recover reads finished results only and cannot wait for this member");
    } else if (!isTerminal(run.state) || !settled(run)) {
      notRecoverable(`run ${run.id}`, run);
    }
    log.info(`recover run ${run.id} by ${callerSessionId}: ${reason}`);
    return summarize(run);
  }
  if (input.operation === "cancel") {
    if (typeof input.group_id === "string") {
      const { group, members } = host.getGroup(input.group_id);
      for (const member of members) assertOwns(member);
      const cancelled = host.cancelGroup(group.id, callerSessionId);
      return summarizeGroup(cancelled, cancelled.memberRunIds.map((id) => host.getRun(id)));
    }
    const run = host.getRun(requiredString(input.run_id, "run_id"));
    assertOwns(run);
    // cancel() only aborts; the row flips ~100 ms later. A receipt still saying
    // `running` reads as "cancel failed", so wait for the flip, briefly.
    host.cancel(run.id, callerSessionId);
    return summarize(await cancelledOrCurrent(host, run.id, CANCEL_WAIT_MS));
  }
  if (input.operation === "message") {
    // The one request `pier task run --run` sends: the run's state, not the
    // caller, decides whether the text steers, queues or resumes, so a status
    // query never has to exist.
    const run = host.getRun(requiredString(input.run_id, "run_id"));
    assertOwns(run);
    const message = requiredString(input.message, "message");
    const item = itemOf();
    const goal = run.goalId ? store.getGoal(run.goalId) : undefined;
    if (goal?.finishedAt === null && isTerminal(run.state)) {
      throw new Error(`run ${run.id} is in a goal (${goalStepText(goal)}); cancel it or wait for its end`);
    }
    // parseLaunch's own checks; 0 reviews is no goal, so `--rounds 0` is the plain resume or steer.
    const again = input.rounds === undefined && input.review_model === undefined && input.risk === undefined
      ? undefined : parseLaunch({ rounds: input.rounds, risk: input.risk, reviewModel: input.review_model });
    if (again && !isTerminal(run.state)) throw new Error(`run ${run.id} is ${run.state}: --rounds resumes an ended goal's root; steer it without --rounds`);
    if (again) assertRisk(again.risk);
    if (input.fresh !== undefined && input.fresh !== true) throw new Error("fresh must be true");
    if (input.fresh && !isTerminal(run.state)) throw new Error(`run ${run.id} is ${run.state}: --fresh continues an ended run in a new session; steer a running one`);
    if (isTerminal(run.state)) {
      // A resumed run is a new run with its own callback.
      const callbackMode = callbackModeOf(input);
      const callbackSessionId = await callbackTarget(input, definitions, callerSessionId);
      const handoff = await host.handoff(run.id, message, input.fresh === true);
      const resumed = host.resume(run.id, message, { invokedBySessionId: callerSessionId, callbackSessionId, callbackMode, background: true }, again && { cap: again.rounds!, risk: again.risk, reviewModel: again.reviewModel }, handoff);
      host.dispatched(callerSessionId, [named(resumed)], item);
      const summary = receipt(summarize(resumed), callbackSessionId, callbackMode, callerSessionId, runsOnLead(resumed));
      return handoff ? { delivery: "handoff", reason: handoff.record.reason, run: summary } : { delivery: "resume", run: summary };
    }
    if (input.callback !== undefined || input.callback_session_id !== undefined) {
      throw new Error(`run ${run.id} is ${run.state}: callback options apply to a resumed run only; drop them to steer or follow up`);
    }
    const delivery = input.after === true ? "follow_up" : "steer";
    const sent = await host.control(run.id, callerSessionId, delivery, message);
    host.dispatched(callerSessionId, [named(run)], item);
    return { delivery, message: sent };
  }
  throw new Error("unknown task operation");
}

/** A single run's draft: the top-level shorthand (`prompt` …) or `task`, never both. */
function inlineDraft(input: Record<string, unknown>): Record<string, unknown> | undefined {
  const { prompt, cwd, launch, name, timeoutSeconds } = input;
  if (prompt === undefined) return record(input.task) ?? undefined;
  if (input.task !== undefined) throw new Error("use either prompt or task");
  return { prompt, cwd, launch, name, timeoutSeconds };
}

/** A label for the Console, not an identifier. */
/** Where a live goal stands, as the `--run` refusal names it. */
const goalStepText = (goal: Goal): string => {
  if (goal.step === "merge") return "merging";
  if (goal.step === "review") return `review ${String(goal.round + 1)}`;
  return goal.round === 0 ? "working" : `fixing for review ${String(goal.round + 1)}/${String(goal.cap)}`;
};

function nameFrom(text: string): string {
  const line = text.split("\n")
    .map((l) => l.replace(/^[\s#>*-]+/, "").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim())
    .find(Boolean) ?? "subagent";
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

/** `launch.model` by name (docs/design/09-tasks-cli.md §Models): the one pin
 *  it names, a tier its first. Anything but a tier, one pin or an unpinned
 *  `provider/id` is refused with the lines to pick from, so the agent never
 *  guesses an id. A tier is never a substring: "cheap" matching an id would
 *  pick a pin the operator did not assign. */
export function resolveModel(name: string, menu: MenuEntry[]): { model: ModelRef; thinking?: string; tier?: ModelTier } {
  const needle = name.trim().toLowerCase();
  const full = (pin: MenuEntry): string => `${pin.provider}/${pin.id}`;
  const pick = (pin: MenuEntry) => ({ model: { provider: pin.provider, id: pin.id }, thinking: pin.thinking, tier: pin.tier });
  if (isModelTier(needle)) {
    const pin = menu.find((p) => p.tier === needle);
    if (pin) return pick(pin);
    throw new Error(`model "${name}": tier ${needle} is unassigned — the operator's menu:\n${menuLines(menu)}`);
  }
  const exact = menu.filter((pin) => full(pin).toLowerCase() === needle);
  const hits = exact.length ? exact : menu.filter((pin) => full(pin).toLowerCase().includes(needle));
  // One model pinned at several levels is still one model: its first row, as with a tier.
  if (hits.length && hits.every((pin) => full(pin) === full(hits[0]!))) return pick(hits[0]!);
  const slash = name.indexOf("/");
  if (!hits.length && slash > 0 && slash < name.length - 1) return { model: { provider: name.slice(0, slash), id: name.slice(slash + 1) } };
  throw new Error(`model "${name}" matches ${String(hits.length)} of the menu:\n${menuLines(hits.length ? hits : menu)}`);
}

/** One pin per line, the only shape a menu is ever printed in. */
const menuLines = (menu: MenuEntry[]): string =>
  menu.map((pin) => `${pin.tier ? `${pin.tier} · ` : ""}${pin.provider}/${pin.id}${pin.thinking ? ` · ${pin.thinking}` : ""}`).join("\n")
  || "(no model is pinned or available)";

/** A `prompt` shorthand becomes a fresh Agent action in the caller's own
 *  directory (the workspace for a main session, whose home is its memory; a relative cwd too), or in the
 *  worktree `launch.worktree` names, made after every check here;
 *  parseDraft's after it are argv's too (cli.ts), so only a raw socket draft can orphan one. */
async function expandDraft(host: TaskService, definitions: TaskDefinitions, menu: Menu, raw: unknown, callerSessionId: string, main: boolean): Promise<unknown> {
  let draft = record(raw);
  if (!draft) return raw;
  if (typeof draft.prompt === "string") {
    if (draft.action !== undefined) throw new Error("use either prompt (shorthand) or action");
    const { prompt, cwd, launch, name, ...rest } = draft;
    draft = { ...rest, name, action: { type: "agent", session: { mode: "fresh", cwd }, prompt, launch } };
  }
  const action = record(draft.action);
  const session = record(action?.session);
  const absolute = async (cwd: unknown): Promise<string> => {
    if (typeof cwd === "string" && isAbsolute(cwd)) return resolve(cwd);
    if (main) mkdirSync(PIER_WORKSPACE, { recursive: true });
    const base = main ? PIER_WORKSPACE : await definitions.sessionCwd(callerSessionId);
    if (!base) throw new Error(`cwd ${cwd === undefined ? "omitted" : `"${String(cwd)}" is relative`} and the calling session has no working directory; give an absolute path`);
    return resolve(base, typeof cwd === "string" ? cwd : ".");
  };
  const given = (cwd: unknown): boolean => cwd === undefined || typeof cwd === "string";
  // A fresh session is the one launch whose model nothing else has settled.
  if (action?.type === "agent" && session?.mode === "fresh" && record(action.launch)?.model === undefined) {
    throw new Error(`--model is required — a tier (${MODEL_TIERS.join(" | ")}) or a model on the operator's menu:\n${menuLines(await menu())}`);
  }
  if (action?.type === "agent" && session?.mode === "fresh" && given(session.cwd)) {
    draft = { ...draft, action: { ...action, session: { ...session, cwd: await absolute(session.cwd) } } };
  }
  if (action?.type === "bash" && given(action.cwd)) {
    draft = { ...draft, action: { ...action, cwd: await absolute(action.cwd) } };
  }
  const label = action?.prompt ?? action?.script;
  if (draft.name === undefined && typeof label === "string") draft = { ...draft, name: nameFrom(label) };
  const launch = record(action?.launch);
  if (launch) {
    // The tier is what the menu resolved, never a caller's word for it.
    const { tier: _, ...rest } = launch;
    let resolved: Record<string, unknown> = rest;
    if (typeof rest.model === "string") {
      const { model, thinking, tier } = resolveModel(rest.model, await menu());
      // A pin's level only where the caller named none.
      resolved = { ...rest, model, ...(rest.thinking === undefined && thinking ? { thinking } : {}), ...(tier ? { tier } : {}) };
    }
    draft = { ...draft, action: { ...record(draft.action), launch: resolved } };
    const fresh = record(record(draft.action)?.session);
    if (typeof resolved.worktree === "string" && fresh?.mode === "fresh" && typeof fresh.cwd === "string") {
      parseLaunch(resolved);
      const path = await host.addWorktree(fresh.cwd, resolved.worktree);
      draft = { ...draft, action: { ...record(draft.action), session: { mode: "fresh", cwd: path } } };
    }
  }
  return draft;
}

/** Persisted like any task (kind "subagent", filtered from default lists) so
 *  runs stay auditable and resumable. */
async function resolveDraft(
  host: TaskService,
  definitions: TaskDefinitions,
  menu: Menu,
  raw: unknown,
  callerSessionId: string,
  main: boolean,
): Promise<TaskDefinition> {
  const given = record(raw);
  if (given?.trigger !== undefined && record(given.trigger)?.type !== "manual") {
    throw new Error("inline subagent tasks must use a manual trigger");
  }
  // Delivery of a one-off run is the top-level fields' business; a nested
  // callback only means anything on a stored definition's schedule.
  if (given?.callback !== undefined || given?.callback_session_id !== undefined) {
    throw new Error("an inline task draft cannot set callback; use the top-level callback / callback_session_id");
  }
  const draft = record(await expandDraft(host, definitions, menu, raw, callerSessionId, main));
  if (!draft) throw new Error("task definition required");
  return definitions.create({ ...draft, trigger: { type: "manual" }, callback: { type: "none" } }, `session:${callerSessionId}`, "subagent");
}

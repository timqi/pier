// `pier task stats`: dispatched runs grouped one way, with what their model
// requests spent and how close their contexts came to compaction.

import { MODEL_TIERS, type AgentRole, type ModelTier, type SessionUsage, type TaskRunState, type TokenUsage } from "../core/types.js";
import { WORN_SHARE } from "./handoff.js";
import type { StatsBy } from "./types.js";

/** The rows of `item` and `run` answered unless asked: the reader is a model's context. */
const ROWS_LIMIT = 20;
const NAMES = 5;
const UNKNOWN = "unknown";

/** A finished run as the ledger holds it (`TaskStore.statsRuns`). */
export interface StatsRun {
  id: string;
  name: string;
  state: TaskRunState;
  startedAt: number | null;
  finishedAt: number;
  /** When the next run of its session that had a model started, in flight or outside the window included. */
  nextAt: number | null;
  /** Its session is one a run made; any other is a user's own, whose turns outside runs are not dispatch. */
  created: 0 | 1;
  tier: ModelTier | "named";
  role: AgentRole;
  provider: string;
  model: string;
  thinking: string | null;
  /** `review` and `fix` are a goal's own launches, `work` its root; `none` is a run of no goal. */
  step: "work" | "review" | "fix" | "none";
  sessionId: string | null;
  invokedBy: string | null;
  /** The session of its goal's root run: a review runs in a session of its own. */
  goalSession: string | null;
  toolCalls: number | null;
  peakTokens: number | null;
  compactAt: number | null;
  /** The ledger's own count (`TaskRun.compactions`), read where the transcript is gone. */
  compactions: number | null;
  handoff: string | null;
}

interface Usage extends TokenUsage {
  requests: number;
  /** The requests' own time, a compaction's excluded: Pi records none for it. */
  modelMs: number;
  /** Requests whose provider reported no tokens, and those with no recorded time: outside the sums. */
  unknownTokens: number;
  unknownMs: number;
  /** What writing the compactions' summaries spent, outside the sums above. */
  compaction?: TokenUsage & { modelMs: typeof UNKNOWN; unknownTokens: number };
}

interface Pressure {
  /** The runs' peak context as a percentage of their compaction point. */
  peakPct: { p50: number; p90: number; max: number } | typeof UNKNOWN;
  /** Runs past `WORN_SHARE` of it, where a continuation is handed to a new session (handoff.ts). */
  worn: number;
  /** Runs that recorded no peak, outside the two above. */
  unknownPeak: number;
  /** Runs that compacted, and their compactions: off the transcript, else the ledger's count. */
  compactedRuns: number | typeof UNKNOWN;
  compactions: number | typeof UNKNOWN;
  /** Runs with neither, outside the two above. */
  unknownCompactions: number;
  /** The minutes from a run's start to each compaction its transcript holds. */
  compactedAtMin?: { p50: number; max: number };
}

interface Context extends Pressure {
  /** Runs that continued a worn or `--fresh` session in a new one. */
  handoffs: number;
}

interface Outside {
  /** Runs such turns followed: what `context` counts its peaks and compactions by. */
  runs: number;
  usage: Usage | typeof UNKNOWN;
  context: Pressure;
}

export interface StatsRow {
  tier?: StatsRun["tier"];
  role?: AgentRole;
  provider?: string;
  id?: string;
  thinking?: string;
  step?: StatsRun["step"];
  item?: string;
  chain?: string;
  /** Succeeded and failed; `cancelled` counts the interrupted too. */
  runs: number;
  cancelled: number;
  /** The most recently finished distinct task names. */
  names: string[];
  /** The rows' recorded tool calls. */
  toolCalls: number;
  /** Runs with no recorded count (`TaskRun.toolCalls`), outside the one above. */
  uncounted: number;
  /** Runs whose transcript is gone or unreadable: outside `usage`. */
  unknownRuns: number;
  usage: Usage | typeof UNKNOWN;
  context: Context;
  /** The turns between and after the runs, a lead woken by a worker's result or spoken to, each with
   *  the run before it and outside every figure above; absent when there were none. */
  outside?: Outside;
  /** With `by: "run"` only. */
  run?: { id: string; state: TaskRunState; finishedAt: number; ms: number | null; compactAt: number | null; compactions: { min: number; before: number }[] | typeof UNKNOWN; handoff?: string };
}

export interface Stats {
  days: number;
  by: StatsBy;
  /** Groups in all; `rows` holds the largest of them when a limit cut it. */
  total: number;
  rows: StatsRow[];
}

export interface ItemRef { chain: string; item: string }

const TIER_ORDER: StatsRun["tier"][] = [...MODEL_TIERS, "named"];
const noTokens = (): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const add = (sum: TokenUsage, t: TokenUsage): void => {
  sum.input += t.input;
  sum.output += t.output;
  sum.cacheRead += t.cacheRead;
  sum.cacheWrite += t.cacheWrite;
};
/** By nearest rank; `values` ascending and not empty. */
const rank = (values: number[], p: number): number => values[Math.ceil(p * values.length) - 1]!;
const ascending = (values: number[]): number[] => values.sort((a, b) => a - b);

/** A run's part of its session's usage: its own window, and from its end to the next run's start.
 *  A session's runs never overlap, so no request is in two parts. */
function spentBy(run: StatsRun, sessions: ReadonlyMap<string, SessionUsage>): { own: SessionUsage; outside?: SessionUsage } | undefined {
  const { startedAt, finishedAt } = run;
  const all = run.sessionId === null ? undefined : sessions.get(run.sessionId);
  if (!all || startedAt === null) return undefined;
  // From `from` up to `to`, not included: a run's first request can carry the millisecond it started in.
  const between = (from: number, to: number): SessionUsage => {
    const within = ({ at }: { at: number }): boolean => at >= from && at < to;
    return { requests: all.requests.filter(within), compactions: all.compactions.filter(within) };
  };
  const next = run.nextAt ?? Infinity;
  const ended = Math.min(finishedAt + 1, next);
  const outside = between(ended, run.created ? next : ended);
  return { own: between(startedAt, ended), ...(outside.requests.length || outside.compactions.length ? { outside } : {}) };
}

function usageOf(spent: SessionUsage[]): Usage | typeof UNKNOWN {
  if (!spent.length) return UNKNOWN;
  const usage: Usage = { requests: 0, ...noTokens(), modelMs: 0, unknownTokens: 0, unknownMs: 0 };
  for (const { ms, tokens } of spent.flatMap((s) => s.requests)) {
    usage.requests++;
    if (tokens) add(usage, tokens);
    else usage.unknownTokens++;
    if (ms === null) usage.unknownMs++;
    else usage.modelMs += ms;
  }
  const compactions = spent.flatMap((s) => s.compactions);
  if (compactions.length) {
    usage.compaction = { ...noTokens(), modelMs: UNKNOWN, unknownTokens: 0 };
    for (const { tokens } of compactions) {
      if (tokens) add(usage.compaction, tokens);
      else usage.compaction.unknownTokens++;
    }
  }
  return usage;
}

const minutesIn = (run: StatsRun, at: number): number => Math.round((at - run.startedAt!) / 60_000);

/** One entry a run: the peak it reached, and what it spent where that is known. */
function pressureOf(parts: { run: StatsRun; peak: number | null; spent: SessionUsage | undefined }[]): Pressure {
  const shares = ascending(parts.flatMap(({ run, peak }) => (peak && run.compactAt ? [peak / run.compactAt] : [])));
  const pct = (share: number): number => Math.round(share * 100);
  const counts = parts.flatMap(({ run, spent }) => spent?.compactions.length ?? run.compactions ?? []);
  const minutes = ascending(parts.flatMap(({ run, spent }) => spent?.compactions.map((c) => minutesIn(run, c.at)) ?? []));
  return {
    peakPct: shares.length ? { p50: pct(rank(shares, 0.5)), p90: pct(rank(shares, 0.9)), max: pct(shares.at(-1)!) } : UNKNOWN,
    worn: shares.filter((s) => s > WORN_SHARE).length,
    unknownPeak: parts.length - shares.length,
    compactedRuns: counts.length ? counts.filter((n) => n > 0).length : UNKNOWN,
    compactions: counts.length ? counts.reduce((sum, n) => sum + n, 0) : UNKNOWN,
    unknownCompactions: parts.length - counts.length,
    ...(minutes.length ? { compactedAtMin: { p50: rank(minutes, 0.5), max: minutes.at(-1)! } } : {}),
  };
}

/** The largest context the requests reached, as `TaskRun.peakTokens` measures a run's. */
const peakOf = ({ requests, compactions }: SessionUsage): number => Math.max(0, ...compactions.map((c) => c.before),
  ...requests.map(({ tokens: t }) => (t ? t.input + t.output + t.cacheRead + t.cacheWrite : 0)));

function outsideOf(runs: StatsRun[], spent: ReadonlyMap<StatsRun, { outside?: SessionUsage }>): Outside | undefined {
  const parts = runs.flatMap((run) => {
    const outside = spent.get(run)?.outside;
    return outside ? [{ run, peak: peakOf(outside), spent: outside }] : [];
  });
  return parts.length ? { runs: parts.length, usage: usageOf(parts.map((p) => p.spent)), context: pressureOf(parts) } : undefined;
}

/** What a group's runs share, which is also what its row is named by. */
function keyOf(run: StatsRun, by: StatsBy, item: ItemRef | undefined): Partial<StatsRow> {
  const model = { tier: run.tier, role: run.role, provider: run.provider, id: run.model, ...(run.thinking ? { thinking: run.thinking } : {}) };
  const ofItem = item ?? { item: UNKNOWN };
  switch (by) {
    case "model": return model;
    case "role": return { role: run.role };
    case "tier": return { tier: run.tier };
    case "step": return { step: run.step };
    case "item": return ofItem;
    case "run": return { ...model, step: run.step, ...ofItem };
  }
}

/** Input, output and cache writes: what a cached re-read does not drown. */
const uncached = ({ usage, outside }: StatsRow): number => [usage, outside?.usage].reduce<number>((n, u) =>
  (u === undefined || u === UNKNOWN ? n : Math.max(n, 0) + u.input + u.output + u.cacheWrite), -1);

export function stats(
  days: number,
  by: StatsBy,
  runs: StatsRun[],
  sessions: ReadonlyMap<string, SessionUsage>,
  itemOf: (run: StatsRun) => ItemRef | undefined,
  limit = by === "item" || by === "run" ? ROWS_LIMIT : Infinity,
): Stats {
  const spent = new Map(runs.flatMap((run) => {
    const parts = spentBy(run, sessions);
    return parts ? [[run, parts] as const] : [];
  }));
  const groups = new Map<string, { key: Partial<StatsRow>; runs: StatsRun[] }>();
  for (const run of [...runs].sort((a, b) => b.finishedAt - a.finishedAt)) {
    const key = keyOf(run, by, itemOf(run));
    const id = by === "run" ? run.id : JSON.stringify(key);
    const group = groups.get(id);
    if (group) group.runs.push(run);
    else groups.set(id, { key, runs: [run] });
  }
  const rows = [...groups.values()].map(({ key, runs: own }): StatsRow => {
    const known = own.flatMap((r) => spent.get(r)?.own ?? []);
    const cancelled = own.filter((r) => r.state === "cancelled" || r.state === "interrupted").length;
    const [first] = own as [StatsRun];
    const outside = outsideOf(own, spent);
    return {
      ...key,
      ...(by === "run" ? { run: runFacts(first, spent.get(first)?.own) } : {}),
      runs: own.length - cancelled,
      cancelled,
      names: [...new Set(own.map((r) => r.name))].slice(0, NAMES),
      toolCalls: own.reduce((n, r) => n + (r.toolCalls ?? 0), 0),
      uncounted: own.filter((r) => r.toolCalls === null).length,
      unknownRuns: own.length - known.length,
      usage: usageOf(known),
      context: {
        ...pressureOf(own.map((run) => ({ run, peak: run.peakTokens, spent: spent.get(run)?.own }))),
        handoffs: own.filter((r) => r.handoff !== null).length,
      },
      ...(outside ? { outside } : {}),
    };
  });
  rows.sort(by === "model"
    ? (a, b) => TIER_ORDER.indexOf(a.tier!) - TIER_ORDER.indexOf(b.tier!) || a.role!.localeCompare(b.role!) || b.runs - a.runs
    : (a, b) => uncached(b) - uncached(a));
  return { days, by, total: rows.length, rows: rows.slice(0, limit) };
}

const runFacts = (run: StatsRun, spent: SessionUsage | undefined): NonNullable<StatsRow["run"]> => ({
  id: run.id,
  state: run.state,
  finishedAt: run.finishedAt,
  ms: run.startedAt === null ? null : run.finishedAt - run.startedAt,
  compactAt: run.compactAt,
  compactions: spent?.compactions.map((c) => ({ min: minutesIn(run, c.at), before: c.before })) ?? (run.compactions === 0 ? [] : UNKNOWN),
  ...(run.handoff === null ? {} : { handoff: run.handoff }),
});

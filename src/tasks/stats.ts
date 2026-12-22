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

interface Context {
  /** The runs' peak context as a percentage of their compaction point. */
  peakPct: { p50: number; p90: number; max: number } | typeof UNKNOWN;
  /** Runs past `WORN_SHARE` of it, where a continuation is handed to a new session (handoff.ts). */
  worn: number;
  /** Runs that recorded no peak, outside the two above. */
  unknownPeak: number;
  /** Runs that compacted, their compactions, and the minutes from a run's start to each. */
  compactedRuns: number;
  compactions: number;
  compactedAtMin?: { p50: number; max: number };
  /** Runs that continued a worn or `--fresh` session in a new one. */
  handoffs: number;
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
  /** Runs whose transcript is gone or unreadable: outside `usage` and the compactions. */
  unknownRuns: number;
  usage: Usage | typeof UNKNOWN;
  context: Context;
  /** With `by: "run"` only. */
  run?: { id: string; state: TaskRunState; finishedAt: number; ms: number | null; compactAt: number | null; compactions: { min: number; before: number }[]; handoff?: string };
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

/** The part of its session's usage a run spent, by its own window: a session's runs never overlap. */
function spentBy(run: StatsRun, sessions: ReadonlyMap<string, SessionUsage>): SessionUsage | undefined {
  const { startedAt } = run;
  const all = run.sessionId === null ? undefined : sessions.get(run.sessionId);
  if (!all || startedAt === null) return undefined;
  const within = ({ at }: { at: number }): boolean => at > startedAt && at <= run.finishedAt;
  return { requests: all.requests.filter(within), compactions: all.compactions.filter(within) };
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

function contextOf(runs: StatsRun[], spent: ReadonlyMap<StatsRun, SessionUsage>): Context {
  const shares = ascending(runs.flatMap((r) => (r.peakTokens && r.compactAt ? [r.peakTokens / r.compactAt] : [])));
  const pct = (share: number): number => Math.round(share * 100);
  const minutes = ascending(runs.flatMap((r) => spent.get(r)?.compactions.map((c) => minutesIn(r, c.at)) ?? []));
  return {
    peakPct: shares.length ? { p50: pct(rank(shares, 0.5)), p90: pct(rank(shares, 0.9)), max: pct(shares.at(-1)!) } : UNKNOWN,
    worn: shares.filter((s) => s > WORN_SHARE).length,
    unknownPeak: runs.length - shares.length,
    compactedRuns: runs.filter((r) => spent.get(r)?.compactions.length).length,
    compactions: minutes.length,
    ...(minutes.length ? { compactedAtMin: { p50: rank(minutes, 0.5), max: minutes.at(-1)! } } : {}),
    handoffs: runs.filter((r) => r.handoff !== null).length,
  };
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
const uncached = ({ usage }: StatsRow): number => (usage === UNKNOWN ? -1 : usage.input + usage.output + usage.cacheWrite);

export function stats(
  days: number,
  by: StatsBy,
  runs: StatsRun[],
  sessions: ReadonlyMap<string, SessionUsage>,
  itemOf: (run: StatsRun) => ItemRef | undefined,
  limit = by === "item" || by === "run" ? ROWS_LIMIT : Infinity,
): Stats {
  const spent = new Map(runs.flatMap((run) => {
    const own = spentBy(run, sessions);
    return own ? [[run, own] as const] : [];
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
    const known = own.flatMap((r) => spent.get(r) ?? []);
    const cancelled = own.filter((r) => r.state === "cancelled" || r.state === "interrupted").length;
    const [first] = own as [StatsRun];
    return {
      ...key,
      ...(by === "run" ? { run: runFacts(first, spent.get(first)) } : {}),
      runs: own.length - cancelled,
      cancelled,
      names: [...new Set(own.map((r) => r.name))].slice(0, NAMES),
      toolCalls: own.reduce((n, r) => n + (r.toolCalls ?? 0), 0),
      uncounted: own.filter((r) => r.toolCalls === null).length,
      unknownRuns: own.length - known.length,
      usage: usageOf(known),
      context: contextOf(own, spent),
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
  compactions: spent?.compactions.map((c) => ({ min: minutesIn(run, c.at), before: c.before })) ?? [],
  ...(run.handoff === null ? {} : { handoff: run.handoff }),
});

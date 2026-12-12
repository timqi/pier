// How long a run of its kind takes, read off the ledger, and the note telling a
// head that one of its runs has gone past that or gone quiet.

import { since } from "../core/open-items.js";
import type { TaskRun } from "./types.js";

/** The ledger window the history is read from. */
export const HISTORY_MS = 30 * 86_400_000;
/** The fewest runs a kind needs before Pier claims to know how long it takes. */
const FEWEST = 10;
/** A running run with no tool call in flight and none started or ended for this long is reported as quiet. */
export const QUIET_MS = 10 * 60_000;
/** A run is late past this many times its kind's 90th percentile: one in ten normal runs passes the percentile itself. */
const LATE_FACTOR = 2;
/** …and at least this far past it: twice a kind's short percentile is still a normal run's minutes. */
const LATE_MARGIN_MS = 5 * 60_000;

const lateAfter = (p90: number): number => Math.max(LATE_FACTOR * p90, p90 + LATE_MARGIN_MS);

/** The ledger fields a run's kind is read from (`TaskStore.runDurations`). */
export interface KindFields { tier: string | null; role: string | null; source: string; mode: string | null }

/** A kind is its launch tier and its role — a lead, a goal's review, else a worker — and `follow-up` on a session
 *  it continued: a follow-up takes a fraction of a fresh run of the same role. */
export const runKind = ({ tier, role, source, mode }: KindFields): string =>
  [tier ?? "named", role === "lead" ? "lead" : source === "goal" && mode === "fresh" ? "review" : "worker", ...(mode === "reuse" ? ["follow-up"] : [])].join(" ");

export const kindOf = (run: TaskRun): string => {
  const { action } = run.context.definition;
  const launch = action.type === "agent" ? action.launch : undefined;
  return runKind({ tier: launch?.tier ?? null, role: launch?.role ?? null, source: run.triggerSource, mode: run.sessionMode });
};

/** A kind's queue-to-finish time: the median and the 90th percentile, in ms. */
export interface Expected { p50: number; p90: number }

/** Each kind with at least `FEWEST` succeeded runs, by nearest rank: the median of those, the 90th percentile of every
 *  ended run, since a run failed, cancelled or timed out after a long while is the tail the succeeded alone leave out. */
export function expectations(rows: readonly (KindFields & { ms: number; state: string })[]): Map<string, Expected> {
  const by = new Map<string, { ok: number[]; all: number[] }>();
  for (const row of rows) {
    const kind = runKind(row);
    const seen = by.get(kind) ?? { ok: [], all: [] };
    by.set(kind, { ok: row.state === "succeeded" ? [...seen.ok, row.ms] : seen.ok, all: [...seen.all, row.ms] });
  }
  const rank = (ms: number[], p: number): number => {
    const sorted = [...ms].sort((a, b) => a - b);
    return sorted[Math.ceil(p * sorted.length) - 1]!;
  };
  return new Map([...by].filter(([, { ok }]) => ok.length >= FEWEST).map(([kind, { ok, all }]) => [kind, { p50: rank(ok, 0.5), p90: rank(all, 0.9) }]));
}

/** Why a running run is worth telling its head about, each with what it is measured against. */
export type Lateness = { why: "late"; expected: Expected } | { why: "quiet"; quietSince: number };

/** Past `LATE_FACTOR` times its kind's 90th percentile and `LATE_MARGIN_MS` beyond it, or no tool call for `QUIET_MS`. */
export function lateness(run: TaskRun, expected: Expected | undefined, quietSince: number | undefined, now: number): Lateness[] {
  return [
    ...(expected && now - run.queuedAt > lateAfter(expected.p90) ? [{ why: "late" as const, expected }] : []),
    ...(quietSince !== undefined && now - quietSince >= QUIET_MS ? [{ why: "quiet" as const, quietSince }] : []),
  ];
}

/** One run's line of the note, `reasons` its new ones. */
export function lateLine(run: TaskRun, reasons: readonly Lateness[], now: number): string {
  const said = reasons.map((r) => (r.why === "late"
    ? `9 in 10 ${kindOf(run)} runs finish within ${since(0, r.expected.p90)}, usually ${since(0, r.expected.p50)}; told only past ${since(0, lateAfter(r.expected.p90))}, twice that and at least 5m over it`
    : `no tool call for ${since(r.quietSince, now)}`));
  return `run ${run.id} "${run.context.definition.name}" has run ${since(run.queuedAt, now)}: ${said.join(", and ")}`;
}

/** What the head hears; its turn is the user's only notice, so the note asks for one line to them, never `<silent>`. */
export const lateNote = (lines: readonly string[]): string =>
  `[Pier: ${lines.join("; ")}. This is for the user, not <silent>: tell them in one line, under its item, that it may be long or stuck; waiting, steering or stopping it is theirs.]`;

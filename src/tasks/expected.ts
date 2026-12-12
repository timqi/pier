// How long a run of its kind takes, read off the ledger.

import type { TaskRun } from "./types.js";

/** The ledger window the history is read from. */
export const HISTORY_MS = 30 * 86_400_000;
/** The fewest runs a kind needs before Pier claims to know how long it takes. */
const FEWEST = 10;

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

/** Each kind with at least `FEWEST` runs, its median queue-to-finish time in ms by nearest rank. */
export function expectations(rows: readonly (KindFields & { ms: number })[]): Map<string, number> {
  const by = new Map<string, number[]>();
  for (const row of rows) {
    const kind = runKind(row);
    by.set(kind, [...(by.get(kind) ?? []), row.ms]);
  }
  return new Map([...by].filter(([, ms]) => ms.length >= FEWEST).map(([kind, ms]) => {
    const sorted = [...ms].sort((a, b) => a - b);
    return [kind, sorted[Math.ceil(0.5 * sorted.length) - 1]!];
  }));
}

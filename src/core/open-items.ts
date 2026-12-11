// Open-item presentation shared by live Web rows, command snapshots and IM,
// and the one rule that picks an item's rows out of the conversation.

import { splitItem, splitSpeaker } from "./identity.js";
import { agoLabel, openItemMarkers, relTime, replyTopic, waitsOnYou, workerCounts } from "./reply.js";
import { NOT_IN_LEDGER, NOTHING_OPEN, type ChatTurn, type LedgerRun, type OpenItemPresentation, type OpenItemsSnapshot, type OpenItemTarget, type TaskRunState } from "./types.js";

interface Goal {
  step: "work" | "review" | "merge";
  round: number;
  cap: number;
  outcome: "done" | "decision" | "cap" | "failed" | null;
  reason: string | null;
  createdAt: number;
}

type Run = LedgerRun & { workers?: Record<TaskRunState, number>; goal?: Goal; usual?: number };
interface Item {
  problem: string;
  title?: string;
  stage: string;
  status: OpenItemPresentation["status"];
  runs: Run[];
  designSessionId?: string;
  waitsIn?: string;
  openedAt?: number;
  tree?: OpenItemPresentation["tree"];
}

const LABELS: Record<Item["status"], string> = {
  running: "", queued: "Queued", "waiting on you": "Needs you", "wrapping up": "Wrapping up", stopped: "Stopped",
};

export function goalText(g: Omit<Goal, "createdAt">): string {
  const review = `${Math.min(g.round + 1, g.cap)}/${g.cap}`;
  switch (g.outcome) {
    case "done": return g.step === "merge" ? "merged" : "review clean";
    case "cap": return "review cap reached · findings remain";
    case "decision": return g.reason ? `decision: ${g.reason}` : "waiting on you";
    case "failed": return g.reason ? `failed: ${g.reason}` : "failed";
    case null: return g.step === "merge" ? "merging" : g.step === "review" ? `review ${review}` : g.round ? `fixing · next review ${review}` : "";
  }
}

/** A span as a row's times read it; `since(0, ms)` words a duration. */
export const since = (ts: number, now: number): string => relTime(ts, now).replace(/^now$/, "<1m");

const time = (r: Run, now: number): string => {
  if (r.state === NOT_IN_LEDGER) return NOT_IN_LEDGER;
  if (r.state === "queued" || r.state === "running") return `elapsed ${since(r.queuedAt, now)}`;
  return r.finishedAt === null ? r.state : `${r.state} ${agoLabel(r.finishedAt, now)}`;
};

/** A duration as an estimate: `~5m`, but `<1m` already says it is a bound. */
const about = (ms: number): string => {
  const span = since(0, ms);
  return span === "<1m" ? span : `~${span}`;
};

/** How long a live run's kind usually takes; tasks sets `usual` only while the run or its lead's workers are live. */
const usual = (r: Run | undefined): string | undefined => (r?.usual !== undefined ? `usually ${about(r.usual)}` : undefined);

/** What an ended goal asks of the user, as a waiting item's second line. */
const goalAsk = (g: Goal): string =>
  g.outcome === "decision" ? (g.reason ? `decision: ${g.reason}` : "decision") : g.outcome === "cap" ? goalText(g) : "";

/** Titles arrive resolved by tasks; neither session lookup nor free-text stage guessing belongs here.
 *  An item is titled by its problem, the name its topic tags carry; the runs' name is its `runName`.
 *  A waiting item's stage answers what the user is needed for: the stage's question, else an ended
 *  goal's ask, prefixed by where it is answered when that is a design session. */
export function openItemPresentation(i: Item, now: number, key = `item:${i.problem}`): OpenItemPresentation {
  const named = i.title || i.runs.find((r) => r.state !== NOT_IN_LEDGER && r.targetSessionId)?.name
    || i.runs.find((r) => r.state !== NOT_IN_LEDGER)?.name || i.problem;
  const item = key.startsWith("item:");
  const title = item ? i.problem : named;
  const waiting = waitsOnYou(i.status);
  const question = waiting ? i.stage.replace(/^waiting on you:\s*/i, "") : i.stage;
  const asked = waiting && !i.waitsIn && !/\bwaiting on you\b/i.test(i.stage) ? i.runs.map((r) => (r.goal ? goalAsk(r.goal) : "")).find(Boolean) ?? "" : "";
  // Reversed first: of runs queued together, the later named is the newer.
  const runs = [...i.runs].reverse().sort((a, b) => b.queuedAt - a.queuedAt);
  // A waiting item has waited since its newest run ended; that run's "succeeded … ago" would contradict the ask.
  const newest = runs[0];
  const waited = waiting && newest && newest.state !== NOT_IN_LEDGER && newest.finishedAt !== null
    ? since(newest.finishedAt, now) : "";
  const stage = [waiting && i.waitsIn ? "in the design session" : "", waited, asked || question].filter(Boolean).join(" · ");
  // An ended root's time is no news while its goal's review runs elsewhere: the goal's own elapsed time stands for it.
  const reviewing = (r: Run): boolean => r.goal?.outcome === null && r.state !== "running" && r.state !== "queued";
  const metadata = runs.length > 1 ? [`${runs.length} runs`, ...(reviewing(runs[0]!) || waited ? [] : [time(runs[0]!, now)])] : [];
  // A lone run started with its item reads the item's `open` age twice: the age stands for both.
  const twin = (r: Run): boolean => i.openedAt !== undefined && (r.state === "queued" || r.state === "running")
    && (Math.abs(r.queuedAt - i.openedAt) < 60_000 || since(r.queuedAt, now) === since(i.openedAt, now));
  for (const r of i.runs) {
    const goal = r.goal ? goalText(r.goal) : "";
    if (i.runs.length === 1 && !reviewing(r) && !waited && !twin(r)) metadata.push(time(r, now));
    const moved = !!asked && !!r.goal && goalAsk(r.goal) === asked;
    if (goal && goal !== "waiting on you" && !moved && !metadata.includes(goal)) metadata.push(goal);
    if (r === runs[0] && reviewing(r) && !waited) metadata.push(`elapsed ${since(r.goal!.createdAt, now)}`);
    if (r.workers) {
      const important = Object.fromEntries(["running", "failed", "interrupted"].map((s) => [s, r.workers![s as TaskRunState]])) as Record<TaskRunState, number>;
      if (Object.values(important).some((n) => n > 0)) metadata.push(`workers: ${workerCounts(important)}`);
    }
  }
  const expected = usual(runs[0]);
  return { key, problem: i.problem, title, ...(item && named !== i.problem ? { runName: named } : {}), status: i.status, statusLabel: LABELS[i.status], stage, metadata,
    ...(i.openedAt === undefined ? {} : { age: `open ${since(i.openedAt, now)}` }), ...(expected ? { expected } : {}), ...(i.tree ? { tree: { ...i.tree } } : {}),
    runs: runs.map(({ runId, targetSessionId }) => ({ runId, targetSessionId })),
    ...(i.designSessionId ? { designSessionId: i.designSessionId } : {}), ...(i.waitsIn ? { waitsIn: i.waitsIn } : {}) };
}

/** Where a row's main click lands, the place the item happened: `topic` is tried in the
 *  conversation first, then `session`; neither is the conversation's tail. */
export function openItemDestination(t: OpenItemTarget): { session: string | null; topic: string | null } {
  const run = t.runs.find((r) => r.targetSessionId)?.targetSessionId ?? null;
  const own = t.designSessionId ?? t.waitsIn;
  if (own) return { session: own, topic: null };
  return { session: run, topic: !t.direct && waitsOnYou(t.status) ? t.problem : null };
}

const inProgress = (status: string): boolean => status === "running" || status === "queued";

export function openItemGroups(items: OpenItemPresentation[]): { title: string; items: OpenItemPresentation[] }[] {
  return [
    { title: "Waiting on you", items: items.filter((i) => waitsOnYou(i.status)) },
    { title: "In progress", items: items.filter((i) => inProgress(i.status)) },
    { title: "Other open", items: items.filter((i) => i.status === "wrapping up" || i.status === "stopped") },
  ].filter((g) => g.items.length);
}

/** One chain's counts on every surface: `/chain`, the seed's `## Chains`, the web's chain list and the card's `Other chains`. */
export function chainCounts(items: readonly { status: string }[]): { open: number; waiting: number; inProgress: number } {
  return { open: items.length, waiting: items.filter((i) => waitsOnYou(i.status)).length, inProgress: items.filter((i) => inProgress(i.status)).length };
}

/** The heading over `OpenItemsSnapshot.unmatched` on every surface; no `<`, which Lark's markdown reads as a tag. */
export const UNMATCHED_DONE = "Unmatched done";

export function openItemsText(snapshot: OpenItemsSnapshot): string {
  const owed = snapshot.unmatched?.length ? [`${UNMATCHED_DONE} · ${snapshot.unmatched.length}\n\n${snapshot.unmatched.join("\n")}`] : [];
  return openItemGroups(snapshot.items).map((g) => `${g.title} · ${g.items.length}\n\n${g.items.map((i) => [
    [i.title, waitsOnYou(i.status) ? "" : i.statusLabel].filter(Boolean).join(" · "), i.stage, [i.age ?? "", ...i.metadata, i.expected ?? ""].filter(Boolean).join(" · "),
  ].filter(Boolean).join("\n")).join("\n\n")}`).concat(owed).join("\n\n") || NOTHING_OPEN;
}

/** Transcript is an external boundary: a bad optional snapshot must not cost its text card. */
export function isOpenItemsSnapshot(value: unknown): value is OpenItemsSnapshot {
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const strings = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === "string");
  const optional = (v: Record<string, unknown>, k: string): boolean => v[k] === undefined || typeof v[k] === "string";
  return record(value) && value.version === 1 && (value.unmatched === undefined || strings(value.unmatched)) && optional(value, "chain") && Array.isArray(value.items) && value.items.every((i: unknown) =>
    record(i) && ["key", "problem", "title", "statusLabel", "stage"].every((k) => typeof i[k] === "string")
    && typeof i.status === "string" && Object.hasOwn(LABELS, i.status) && strings(i.metadata)
    && optional(i, "designSessionId") && optional(i, "waitsIn") && optional(i, "age") && optional(i, "expected") && optional(i, "runName") && (i.direct === undefined || typeof i.direct === "boolean")
    && (i.tree === undefined || (record(i.tree) && Number.isInteger(i.tree.runs) && Number.isInteger(i.tree.running)
      && (i.tree.queued === undefined || Number.isInteger(i.tree.queued)) && (i.tree.lead === undefined || i.tree.lead === true)
      && (i.tree.live === undefined || (Array.isArray(i.tree.live) && i.tree.live.every((r: unknown) => record(r) && typeof r.runId === "string"
        && typeof r.name === "string" && (r.targetSessionId === null || typeof r.targetSessionId === "string") && Number.isFinite(r.startedAt))))))
    && Array.isArray(i.runs) && i.runs.every((r: unknown) => record(r) && typeof r.runId === "string" && (r.targetSessionId === null || typeof r.targetSessionId === "string")));
}

/** An unmarked reply is its callback's, as the pane tags it (topics.ts `callbackTopic`): the nearest
 *  callback above it, up to a user turn, another reply or a divider, kept as the item's. */
function answersKept(turns: ChatTurn[], i: number, kept: Set<number>): boolean {
  for (let j = i - 1; j >= 0; j--) {
    const t = turns[j]!;
    if (t.role !== "system" || t.origin?.kind === "session-seed") return false;
    if (t.origin?.kind === "task-callback") return kept.has(j);
  }
  return false;
}

/** A row of an item's view, `index` its turn's place in the whole session transcript. */
export interface ItemTurn { index: number; turn: ChatTurn }

/** Each session, in chain order, reduced to the item's rows (docs/design/15-item-view.md §Rows):
 *  `keys` its problem and aliases, `runIds` its own; an `<open>` of a key adds its runs for
 *  the sessions after it. Rotation dividers stay so the reader sees them. */
export function itemTurns<S extends { turns: ChatTurn[] }>(sessions: S[], keys: readonly string[], runIds: readonly string[]): (Omit<S, "turns"> & { turns: ItemTurn[] })[] {
  const own = new Set(keys);
  const runs = new Set(runIds);
  return sessions.map(({ turns, ...session }) => {
    const kept = new Set<number>();
    turns.forEach((turn, i) => {
      if (turn.role === "assistant") {
        for (const m of openItemMarkers(turn.text).markers) if (m.op === "open" && own.has(m.problem)) m.runIds.forEach((id) => runs.add(id));
        const topic = replyTopic(turn.text);
        if (topic === undefined ? !answersKept(turns, i, kept) : !own.has(topic)) return;
        kept.add(i);
        if (topic === undefined) return;
        // The user turn it answers: the nearest above with no reply between.
        for (let j = i - 1; j >= 0 && turns[j]!.role !== "assistant"; j--) if (turns[j]!.role === "user") { kept.add(j); break; }
      } else if (turn.role === "user") {
        const { item } = splitItem(splitSpeaker(turn.text).text);
        if (item !== undefined && own.has(item)) kept.add(i);
      } else if (turn.origin?.kind === "session-seed") kept.add(i);
      else if (turn.origin?.kind === "task-callback" && [turn.origin.runId, ...(turn.origin.runIds ?? [])].some((id) => runs.has(id))) kept.add(i);
    });
    return { ...session, turns: [...kept].sort((a, b) => a - b).map((index) => ({ index, turn: turns[index]! })) };
  });
}

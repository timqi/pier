// Open-item task facts and their compact status and complete continuation projections.

import { ARROW, openItemMarkers, replyTopic } from "../core/reply.js";
import { openItemPresentation, openItemsText } from "../core/open-items.js";
import type { Router } from "../core/router.js";
import { NOT_IN_LEDGER, NOTHING_OPEN, RUNS_IN_NO_ITEM, TASK_RUN_STATES, type OpenItemsStatus, type TaskRunState } from "../core/types.js";
import { logger } from "../log.js";
import { ledgerRun } from "./callbacks.js";
import type { TaskStore } from "./store.js";
import type { ItemRun, OpenItem, OpenRun, TaskRun } from "./types.js";

const log = logger("tasks");

/** What one run says about its item, for every state a run holds;
 *  a token naming no run (`NOT_IN_LEDGER`) or any other state is `ended`. */
const RUN_PHASE: Record<TaskRunState, "live" | "succeeded" | "ended"> = {
  queued: "live",
  running: "live",
  succeeded: "succeeded",
  failed: "ended",
  cancelled: "ended",
  interrupted: "ended",
  skipped: "ended",
};
const phaseOf = (state: string) => ((TASK_RUN_STATES as readonly string[]).includes(state) ? RUN_PHASE[state as TaskRunState] : "ended");

/** The head's convention for an item that stopped on the user (agent/roles.ts `DISPATCHER`). */
const WAITING = /\bwaiting on you\b/i;

type Unrated = Omit<OpenItem, "status">;

/** The one reading of an item's status (tasks/types.ts `OpenStatus`), from its whole
 *  run tree — each run, its goal, its session, a lead's workers, the only runs below a
 *  lead since workers never delegate — and its stage's `waiting on you` marker; beside it
 *  `waitsIn`, the child session a wait is answered in, from the same reason. */
export function openStatus(
  { stage, runs }: Unrated,
  session: { streaming: (id: string) => boolean; designOpen: (id: string) => boolean },
): Pick<OpenItem, "status" | "waitsIn"> {
  const live = (r: OpenRun): boolean =>
    (!!r.goal && r.goal.outcome === null) ||
    phaseOf(r.state) === "live" ||
    (!!r.targetSessionId && session.streaming(r.targetSessionId)) ||
    (r.workers?.queued ?? 0) + (r.workers?.running ?? 0) > 0;
  if (runs.some(live)) return { status: "running" };
  // The head relays a stage's or a goal's question and the user answers it in the chat.
  const asksInChat = WAITING.test(stage) || runs.some((r) => r.goal?.outcome === "decision" || r.goal?.outcome === "cap");
  if (asksInChat) return { status: "waiting on you" };
  // A design waits only while its newest run succeeded: a failed or cancelled one is stopped, the head's to resume or close.
  const design = runs.find((r) => r.targetSessionId && session.designOpen(r.targetSessionId) && r.state === "succeeded");
  if (design?.targetSessionId) return { status: "waiting on you", waitsIn: design.targetSessionId };
  // A done goal has landed whatever its root run's state: the review ran in another session, and the head merges a clean one itself.
  const landed = (r: OpenRun): boolean => (r.goal ? r.goal.outcome === "done" : phaseOf(r.state) === "succeeded");
  return { status: runs.every(landed) ? "wrapping up" : "stopped" };
}

/** Since when a `waiting on you` item has waited: the latest of what ends `running` or raises the question — a run's
 *  or its goal's end, a held session's turn end, the item's last write while its stage asks. */
function waitingSince({ stage, runs }: Unrated, writtenAt: number, idleSince: (sessionId: string) => number | undefined): number | undefined {
  const ends = runs.flatMap((r) => [r.finishedAt, r.goal?.finishedAt, r.targetSessionId ? idleSince(r.targetSessionId) : undefined]);
  const at = [...ends, WAITING.test(stage) ? writtenAt : undefined].filter((t): t is number => typeof t === "number");
  return at.length ? Math.max(...at) : undefined;
}

/** The store reads the list is joined against. */
export type OpenItemReads = Pick<TaskStore, "creationTitles" | "getRun" | "goalOf" | "itemRun" | "latestRunForTarget" | "inFlightRuns" | "leads" | "workerCounts" | "treeCounts" | "openItems">;

/** Each of `chains`' items, in their order, beside the chain they were read for; `members`: that chain, newest first.
 *  `usual`: how long a live run's kind usually takes (`OpenRun.usual`); a lead's carries its tree's oldest live run's with one. */
export function openItems<C extends { id: string; members: string[] }>(store: OpenItemReads, router: Pick<Router, "stateOf" | "stateSince">, chains: readonly C[], usual: (run: TaskRun) => number | undefined = () => undefined): { chain: C; items: OpenItem[]; unlisted: OpenRun[] }[] {
  const ledger = (run: TaskRun): OpenRun => {
    const ms = phaseOf(run.state) === "live" ? usual(run) : undefined;
    return { ...ledgerRun(run), ...(ms === undefined ? {} : { usual: ms }) };
  };
  // A session's newest run stands for it, so a lead woken again stays the same item.
  const newest = (sessionId: string | null) => (sessionId ? store.latestRunForTarget(sessionId) : undefined);
  // The reads below every chain shares are read once for the list: a read per chain grows with the chains.
  const inFlight = store.inFlightRuns();
  const each = chains.map((chain) => {
    const { id: chainId, members } = chain;
    const tracked = new Set<string>();
    const items = store.openItems(chainId).map((row): Unrated & { updatedAt: number } => {
      const named = row.runIds.map((id): OpenRun => {
        // A worker's run stands for its lead, a replaced session's for the newest (TaskStore.itemRun).
        const own = store.getRun(store.itemRun(id));
        tracked.add(own?.targetSessionId ?? own?.id ?? id);
        return own ? ledger(newest(own.targetSessionId) ?? own) : { runId: id, name: id, state: NOT_IN_LEDGER, targetSessionId: null, cwd: null, queuedAt: 0, finishedAt: null };
      }).filter((r, i, all) => all.findIndex((o) => o.runId === r.runId) === i);
      return { problem: row.problem, stage: row.stage, runs: named, updatedAt: row.updatedAt, ...(row.openedAt === undefined ? {} : { openedAt: row.openedAt }) };
    });
    const unlisted = inFlight.filter((r) => members.includes(r.invokedBySessionId ?? "") && !tracked.has(r.targetSessionId ?? r.id)).map(ledger);
    return { chain, items, unlisted };
  });
  const listed = each.flatMap(({ items, unlisted }) => [...items.flatMap((i) => i.runs), ...unlisted]);
  const leads = store.leads();
  const awaiting = new Set([...leads].flatMap(([id, lead]) => (lead.designOpen ? [id] : [])));
  const targets = [...new Set(listed.flatMap((r) => r.targetSessionId ?? []))].filter((id) => !leads.has(id));
  const titles = targets.length ? store.creationTitles(targets) : new Map<string, string>();
  for (const [id, lead] of leads) titles.set(id, lead.title);
  // Every shown lead's workers in one read: a read per lead grows with the list.
  const leadOf = (r: OpenRun) => (r.state !== NOT_IN_LEDGER && r.targetSessionId && leads.has(r.targetSessionId) ? r.targetSessionId : null);
  const shown = new Set(listed.flatMap((r) => leadOf(r) ?? []));
  const counts = shown.size ? store.workerCounts([...shown]) : new Map<string, Record<TaskRunState, number>>();
  // Every item's tree in one read too, a run two of its sessions share counted once; a run with no session (a bash run,
  // a fresh one queued) is its own tree.
  const all = each.flatMap(({ items }) => items);
  const known = (runs: readonly OpenRun[]) => runs.filter((r) => r.state !== NOT_IN_LEDGER);
  const held = all.map((i) => ({ sessions: [...new Set(known(i.runs).flatMap((r) => r.targetSessionId ?? []))],
    runIds: known(i.runs).flatMap((r) => (r.targetSessionId ? [] : [r.runId])) }));
  const counted = held.some((i) => i.sessions.length || i.runIds.length) ? store.treeCounts(held) : [];
  const trees = new Map(all.map((i, k) => [i, counted[k] ?? { runs: 0, running: 0, queued: 0 }]));
  // A lead's turn ends once it launched its workers: while they run, the oldest of them with a usual time stands for the lead.
  const treeUsual = (r: OpenRun): number | undefined => {
    const lead = leadOf(r);
    const live = lead ? inFlight.filter((w) => w.invokedBySessionId === lead && w.targetSessionId !== lead) : [];
    const oldest = [{ queuedAt: r.queuedAt, ms: r.usual }, ...live.map((w) => ({ queuedAt: w.queuedAt, ms: usual(w) }))]
      .filter((c) => c.ms !== undefined).sort((a, b) => a.queuedAt - b.queuedAt)[0];
    return oldest?.ms;
  };
  const joined = (r: OpenRun): OpenRun => {
    const workers = counts.get(leadOf(r) ?? "");
    const ms = treeUsual(r);
    const found = r.state !== NOT_IN_LEDGER && r.targetSessionId ? store.goalOf(r.targetSessionId) : undefined;
    // A run queued after its goal ended carries the user's answer — the merge, most often — and is read as any run.
    const goal = found && !(found.finishedAt !== null && r.queuedAt > found.finishedAt) ? found : undefined;
    return {
      ...r,
      ...(titles.get(r.targetSessionId ?? "") ? { title: titles.get(r.targetSessionId!) } : {}),
      ...(workers ? { workers: { ...workers } } : {}),
      ...(ms === undefined ? {} : { usual: ms }),
      ...(goal ? { goal: { step: goal.step, round: goal.round, cap: goal.cap, outcome: goal.outcome, reason: goal.reason, createdAt: goal.createdAt, finishedAt: goal.finishedAt } } : {}),
    };
  };
  const session = { streaming: (id: string) => router.stateOf(id) === "streaming", designOpen: (id: string) => awaiting.has(id) };
  const idleSince = (id: string) => (router.stateOf(id) === "idle" ? router.stateSince(id) : undefined);
  return each.map(({ chain, items, unlisted }) => ({
    chain,
    items: items.map((i) => {
      const { updatedAt, ...item } = i;
      const rated = { ...item, runs: i.runs.map(joined) };
      const title = i.runs.map((r) => titles.get(r.targetSessionId ?? "")).find(Boolean);
      const tree = { ...trees.get(i)!, ...(i.runs.some(leadOf) ? { lead: true as const } : {}) };
      const status = openStatus(rated, session);
      const since = status.status === "waiting on you" ? waitingSince(rated, updatedAt, idleSince) : undefined;
      return { ...rated, ...status, ...(since === undefined ? {} : { waitingSince: since }), ...(title ? { title } : {}), ...(tree.runs ? { tree } : {}) };
    }),
    unlisted: unlisted.map(joined),
  }));
}

/** The head's reply's markers, written by `sessionId`, which every item the reply is about records
 *  — a marker's, its topic's, the one holding a run of the results it answers (`runIds`) — so the
 *  item's view finds its rows after a reload. Answers whether a row changed, the keys its `<done>`s
 *  closed, and the `<done>` bodies that named nothing — an arrow's as `old → new` — for the head to be told;
 *  one already settled is neither. `earlier`, the turn's text before its answer, has its markers first. */
export function recordOpenItems(store: Pick<TaskStore, "markOpenItems">, text: string, now: number, sessionId: string, chainId: string, runIds: readonly string[] = [], earlier = ""): { changed: boolean; closed: string[]; unmatched: string[] } {
  const [before, after] = [openItemMarkers(earlier), openItemMarkers(text)];
  const markers = [...before.markers, ...after.markers];
  for (const marker of [...before.dropped, ...after.dropped]) log.warn(`open items: dropped a marker with no text: ${marker}`);
  for (const marker of [...before.unclosed, ...after.unclosed]) log.warn(`open items: read a marker with no closing tag: ${marker}`);
  const { changed, closed } = store.markOpenItems(markers, now, sessionId, chainId, { topic: replyTopic(text), runIds });
  const unmatched = markers.flatMap((m, i) => (m.op === "done" && changed[i] === null ? [m.to === undefined ? m.whole ?? m.problem : `${m.problem}${ARROW}${m.to}`] : []));
  for (const problem of unmatched) log.warn(`open items: <done> named no open item: ${problem}`);
  return { changed: changed.some((n) => (n ?? 0) > 0), closed, unmatched };
}

/** A head's launch on its chain's items, written as the run starts (`DISPATCHER` §Launch), each run by its own `name`:
 *  `item`, an open key, takes the runs beside its own, its stage kept, and out of any other item (`claimRuns`); without
 *  it a run open items hold already stays there, and any other opens the item its `name` keys. A stage `waiting on you`
 *  is cleared, the item — every item holding the run's session — no longer waiting once a run goes to it. Answers whether a row changed. */
export function dispatchItem(store: Pick<TaskStore, "itemSession" | "markOpenItems" | "openItems">, chainId: string, sessionId: string, runs: readonly { id: string; name: string }[], item: string | undefined, now: number): boolean {
  let changed = false;
  for (const run of runs) {
    const open = store.openItems(chainId);
    const session = store.itemSession(run.id);
    const held = item === undefined ? open.filter((i) => i.runIds.some((id) => store.itemSession(id) === session)) : [];
    const key = item ?? run.name;
    const row = open.find((i) => i.problem === key);
    // A held run's items keep their runs: an `<open>` naming none leaves them as they are.
    const markers = held.length
      ? held.filter((i) => WAITING.test(i.stage)).map((i) => ({ op: "open" as const, problem: i.problem, stage: "", runIds: [] }))
      : [{ op: "open" as const, problem: key, stage: row && !WAITING.test(row.stage) ? row.stage : "", runIds: [...(row?.runIds ?? []), run.id] }];
    if (markers.length && store.markOpenItems(markers, now, sessionId, chainId).changed.some((n) => (n ?? 0) > 0)) changed = true;
  }
  return changed;
}

/** The key an unmatched `<done>` body names, an arrow's `old`. */
export const doneOld = (unmatched: string): string => unmatched.split(ARROW)[0]!;

/** The note to the head after a `<done>` closed nothing; an arrow into no open item says so. */
export const unmatchedNote = (unmatched: readonly string[], keys: readonly string[]): string => {
  const named = (p: string) => {
    const to = p.split(ARROW).slice(1).join(ARROW);
    return `<done>${p}</done>${to && !keys.includes(to) ? ` ("${to}" is not open)` : ""}`;
  };
  return `[Pier: ${unmatched.map(named).join(", ")} closed no open item. If it meant one of these, resend <done> with that key exactly; if its item is already closed, send nothing:\n${keys.map((k) => `- ${k}`).join("\n")}]`;
};

/** The items a head's turn left with a stage that is not where they stand: one whose stage says `waiting on you` while a run
 *  of its sessions is live (`running`, that run), named in the turn or not; else, of a turn answering `runIds`' results, one
 *  holding a run of a result's session, its exact key in none of the turn's markers, `earlier`'s included. */
export function staleItems(store: Pick<TaskStore, "getRun" | "itemRun" | "itemSession" | "latestRunForTarget" | "openItems">, text: string, runIds: readonly string[], chainId: string, earlier = ""): StaleItem[] {
  const named = new Set([earlier, text].flatMap((t) => openItemMarkers(t).markers).flatMap((m) => (m.op === "done" ? [m.problem, m.to, m.whole].filter((k) => k !== undefined) : [m.problem])));
  const current = (id: string) => store.latestRunForTarget(store.itemSession(id)) ?? store.getRun(store.itemRun(id));
  return store.openItems(chainId).flatMap((item): StaleItem[] => {
    const live = item.runIds.map(current).find((r) => phaseOf(r?.state ?? "") === "live");
    if (live) return WAITING.test(item.stage) ? [{ runId: live.id, problem: item.problem, running: true }] : [];
    const runId = named.has(item.problem) ? undefined : runIds.find((r) => item.runIds.some((id) => store.itemSession(id) === store.itemSession(r)));
    return runId ? [{ runId, problem: item.problem }] : [];
  });
}

/** An item `staleItems` found: its result's run, or with `running` the live run its `waiting on you` stage contradicts. */
export type StaleItem = { runId: string; problem: string; running?: true };

/** The open items a reply brought back of the ones the user closed while it was written (`closed`, each with its runs
 *  as they were): one under a closed key, or one not open `before` the reply that holds that key as an alias or a run of its sessions. */
export function revivedItems(store: Pick<TaskStore, "itemHistory" | "itemSession" | "openItems">, chainId: string, closed: readonly { key: string; runIds: string[] }[], before: ReadonlySet<string>): string[] {
  const sharesRun = (a: string[], b: string[]) => a.some((id) => b.some((r) => store.itemSession(r) === store.itemSession(id)));
  const revived = (item: { problem: string; runIds: string[] }) => closed.some((c) => c.key === item.problem
    || (!before.has(item.problem) && (store.itemHistory(chainId, item.problem)!.aliases.includes(c.key) || sharesRun(item.runIds, c.runIds))));
  return store.openItems(chainId).filter(revived).map((i) => i.problem);
}

/** The note to the head after it answered a result without updating its item, or left an item's stage saying
 *  `waiting on you` while one of its runs is live (`StaleItem.running`). */
export const staleNote = (stale: readonly StaleItem[]): string => {
  const [running, ended] = [stale.filter((s) => s.running), stale.filter((s) => !s.running)];
  return [
    ...(ended.length ? [`[Pier: ${ended.map((s) => `run ${s.runId} ended; open item "${s.problem}" still has its old stage`).join("; ")}. Close it with <done>, or <open> it again with a stage saying waiting on you.]`] : []),
    ...(running.length ? [`[Pier: ${running.map((s) => `open item "${s.problem}" says waiting on you while run ${s.runId} runs`).join("; ")}. <open> it again with the stage its run is at.]`] : []),
  ].join("\n");
};

/** Complete identities for the model; compact text and Web history share the same presentation.
 *  `unmatched`: `<done>` keys that closed nothing, named in the seed so the head resends the full key. */
export function openItemsStatus(open: { items: OpenItem[]; unlisted: OpenRun[] }, now: number, unmatched: readonly string[] = []): OpenItemsStatus {
  const runs = [...open.items.flatMap((i) => i.runs), ...open.unlisted];
  const sessions = Object.fromEntries(runs.flatMap((r) => (r.targetSessionId ? [[r.runId, r.targetSessionId]] : [])));
  const unlisted = open.unlisted.map((r) => ({ problem: r.name, title: r.title, stage: "", runs: [r], status: r.state === "queued" ? "queued" as const : "running" as const }));
  const runLabel = (r: OpenRun) => `run ${r.runId}${r.targetSessionId ? ` · session ${r.targetSessionId}` : ""}`;
  const owed = open.items.length ? unmatched : [];
  const snapshot = { version: 1 as const, items: [
    ...open.items.map((i) => openItemPresentation(i, now)),
    ...unlisted.map((i) => ({ ...openItemPresentation(i, now, `run:${i.runs[0]!.runId}`), direct: true })),
  ], ...(owed.length ? { unmatched: [...owed] } : {}) };
  // The full problem is the key the head's `<done>` names; a run in no item is listed apart, never in a key's place.
  const listed = open.items.map((i) => `- ${i.problem}${i.stage ? ` — ${i.stage}` : ""}${i.runs.length
    ? ` (${i.runs.map(runLabel).join(", ")})` : ""} · ${i.status}`)
    .concat(owed.map((p) => `- unmatched <done>: ${p} (closed nothing; if it meant an item above, <done> that item's key)`))
    .join("\n") || NOTHING_OPEN;
  const seed = unlisted.length
    ? `${listed}\n\n${RUNS_IN_NO_ITEM} — not keys, never <done> one; <open> an item naming a run that is tracked work:\n${unlisted.map((i) => `- ${runLabel(i.runs[0]!)} · ${i.problem} · ${i.status}`).join("\n")}`
    : listed;
  return { text: openItemsText(snapshot), seed, snapshot, sessions };
}

/** Every queued or running run behind an item holding `runIds` — its sessions' run trees and a run with no session as
 *  itself: what an item's Stop cancels. */
export function itemUnfinished(store: Pick<TaskStore, "getRun" | "itemRun" | "unfinishedTree">, runIds: readonly string[]): TaskRun[] {
  const { named, sessions } = itemSessions(store, runIds);
  const tree = sessions.length ? store.unfinishedTree(sessions) : [];
  const alone = named.filter((r) => !r.targetSessionId && (r.state === "queued" || r.state === "running") && !tree.some((t) => t.id === r.id));
  return [...alone, ...tree];
}

/** The most runs `itemRuns` reads; one row a session, so it lists fewer. */
const ITEM_RUNS_READ = 100;

/** An item's runs as its row menu lists them: one row a session, its newest run, the item's own sessions' first and then
 *  the ones they launched (`worker`), each newest first; a run with no session as itself. The item's named runs are always
 *  read, past the tree's newest `ITEM_RUNS_READ`, so a lead outlived by its workers keeps its row. */
export function itemRuns(store: Pick<TaskStore, "getRun" | "itemRun" | "lineage" | "newestTree">, runIds: readonly string[]): ItemRun[] {
  const { named, sessions } = itemSessions(store, runIds);
  const current = new Set(sessions);
  const own = new Set(sessions.flatMap((id) => store.lineage(id)));
  const tree = sessions.length ? store.newestTree(sessions, ITEM_RUNS_READ) : [];
  const extra = named.filter((r) => !tree.some((t) => t.id === r.id));
  const seen = new Set<string>();
  const rows = [...extra, ...tree].sort((a, b) => b.queuedAt - a.queuedAt)
    .filter((r) => !r.targetSessionId || (!seen.has(r.targetSessionId) && !!seen.add(r.targetSessionId)));
  const worker = (r: TaskRun): boolean => !extra.includes(r) && !own.has(r.targetSessionId ?? "");
  const handedOff = (r: TaskRun): boolean => !!r.targetSessionId && own.has(r.targetSessionId) && !current.has(r.targetSessionId);
  return [...rows.filter((r) => !worker(r)), ...rows.filter(worker)]
    .map((r) => ({ ...ledgerRun(r), ...(worker(r) ? { worker: true as const } : {}), ...(handedOff(r) ? { handedOff: true as const } : {}) }));
}

/** An item's named runs, each resolved to the run standing for it (`TaskStore.itemRun`), and their sessions. */
function itemSessions(store: Pick<TaskStore, "getRun" | "itemRun">, runIds: readonly string[]): { named: TaskRun[]; sessions: string[] } {
  const named = [...new Set(runIds.map((id) => store.itemRun(id)))].flatMap((id) => store.getRun(id) ?? []);
  return { named, sessions: [...new Set(named.flatMap((r) => r.targetSessionId ?? []))] };
}

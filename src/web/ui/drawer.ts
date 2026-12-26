// What needs you and what is running: the sidebar's Items and Sessions sections —
// the open items, then every live session, an item's run's included. The bar's lead counts each once
// and wears the most urgent row's status mark; it opens the sidebar on that row.

import { getJson, refused } from "./api.js";
import { botFace, closeSidebar, openSidebar, sidebarDocked, sidebarReady } from "./chains.js";
import { $, agoLabel, h } from "./dom.js";
import { closeMenu } from "./menu.js";
import { setUnreadBadge } from "./notifications.js";
import { chord, modalOpen } from "./shortcut.js";
import { openItemPresentation, since } from "../../core/open-items.js";
import { liveRuns, openItemRow, paintMark, stageLine } from "./open-items.js";
import { waitsOnYou } from "../../core/reply.js";
import type { ChainMember, LeadPhase, OpenItemPresentation, OpenItemTarget, SessionState } from "../../core/types.js";
import type { ItemChain, ItemRun, OpenItem, OpenItems, OpenRun } from "../../tasks/types.js";
import type { ChainInfo } from "../types.js";
import { initWorkerRuns, paintWorkersToggle, refreshWorkers, workerRows, workersKey } from "./worker-runs.js";

/** GET /api/sessions row: summary + live workspace state. */
export interface SessionInfo {
  id: string;
  cwd: string;
  createdAt: number;
  /** The row's tooltip only: it moves with every background turn, so it orders nothing. */
  modified?: number;
  title?: string;
  state: SessionState;
  /** While streaming: when its turn started, once the server has seen it start (`Router.stateSince`). */
  streamingSince?: number;
  /** Turn finished, no client has viewed it yet (server-side, all clients agree). */
  unread: boolean;
  /** The IM channel that owns it, or `"web"` for everything else. */
  channel: string;
  /** Background runs this session launched that are still in flight. */
  activeRuns: number;
  /** The chain whose member launched it, which its `‹` returns to and its row's face; in `GET /api/sessions` a lead's only. */
  chain?: ItemChain;
  /** The chain it is a member of (`GET /api/sessions` only): that chain's row stands for it. */
  member?: string;
  /** A feature lead's session (`pier task run --role lead`): its phase,
   *  designing with the user or building per a doc. */
  phase?: LeadPhase;
  /** That lead's: a run targeting its session is queued or running. */
  runLive?: true;
}

/** Everything the sidebar's rows need from the orchestrator (main.ts). */
interface DrawerDeps {
  /** Newest first, by birth (main.ts `commitSessions`). */
  sessions: () => SessionInfo[];
  currentId: () => string | null;
  /** The current chain's sessions, newest first; its row is the bar's title, not a sidebar row. */
  chain: () => ChainMember[];
  /** Every chain, `GET /api/chains`: their heads are their rows in the chain list, not here. */
  chains: () => ChainInfo[];
  /** The last `GET /api/chains` read failed; it is being retried. */
  listFailed: () => boolean;
  /** `GET /api/continuous/open`; null before it answers. */
  open: () => OpenItems | null;
  /** `chain`: the item's, navigated to first when it is not the current one. */
  openItem: (target: OpenItemTarget, chain?: string) => void;
  /** An item row's secondary action, and a closed item's click: its view. */
  itemView: (problem: string, chain?: string) => void;
  /** An archived chain's item row's secondary action: unarchive it and open the item there. */
  reopen: (chain: string, problem: string) => void;
}

let deps: DrawerDeps;

const lead = $("#status-item");
const leadState = $("#status-item-state");
const leadCount = $("#status-item-count");

// --- marks -------------------------------------------------------------------------------

/** A session Pi has not persisted yet has no transcript to date; its creation
 *  is the last thing that happened to it. Tooltip only. */
const lastActive = (s: SessionInfo): number => s.modified ?? s.createdAt;

/** A `state` event moves a listed session in place: a turn seen starting is timed from now until the next list says when. */
export function enterState(s: SessionInfo, state: SessionState): void {
  if (state !== "streaming") delete s.streamingSince;
  else if (s.state !== "streaming") s.streamingSince = Date.now();
  s.state = state;
}

/** A row's time: a streaming session's turn start, else its last activity. */
const rowSince = (s: SessionInfo): number => (s.state === "streaming" ? s.streamingSince : undefined) ?? lastActive(s);

/** The server marks only a turn the operator sent into, or the conversation's
 *  (web/server.ts), so the flag is the whole rule here. */
const waitingForYou = (s: SessionInfo): boolean => s.unread;

/** A session with something going on in it: running, waiting for a look,
 *  subagents in flight or a lead's run queued — what the dot marks, and what the sidebar lists. */
export const isLive = (s: SessionInfo): boolean =>
  s.state === "streaming" || waitingForYou(s) || s.activeRuns > 0 || s.runLive === true;

/** The dot's colour, in precedence order; the chip counts by the same answer. */
type Mark = "working" | "unread" | "runs" | "queued";

function markOf(s: SessionInfo): Mark | null {
  if (s.state === "streaming") return "working";
  if (waitingForYou(s)) return "unread";
  if (s.activeRuns > 0) return "runs";
  return s.runLive ? "queued" : null;
}

/** Green = running, amber = waiting for a look, sky = subagents in flight,
 *  grey = a lead's run queued. Idle has no mark or slot. */
export function stateDot(s: SessionInfo): HTMLElement[] {
  const mark = markOf(s);
  if (!mark) return [];
  return markDot(
    mark === "working"
      ? WORKING
      : mark === "unread"
        ? ["bg-amber-500", "turn finished — not viewed yet"]
        : mark === "runs"
          ? ["bg-sky-500", `${s.activeRuns} subagent${s.activeRuns > 1 ? "s" : ""} running`]
          : ["bg-neutral-400", "lead — run queued"],
  );
}

const WORKING: [string, string] = ["bg-green-500 running-dot", "working…"];

function markDot([cls, title]: [string, string]): HTMLElement[] {
  const dot = h("span", `h-2 w-2 flex-none rounded-full ${cls}`);
  dot.title = title;
  return [dot];
}

/** A lead's phase in English whatever language its title is in; trailing, so a
 *  truncated title never hides it. */
export const phaseTag = (s: SessionInfo): HTMLElement[] => {
  if (!s.phase) return [];
  return tag(s.phase, s.phase === "design" ? "lead — designing with you" : "lead — building per the design");
};

const tag = (text: string, title: string): HTMLElement[] => {
  const el = h("span", "flex-none rounded bg-neutral-100 px-1 text-[0.6875rem] font-medium leading-4 text-neutral-500", text);
  el.title = title;
  return [el];
};

/** The live sessions, less every chain's members, which the bar and the chain list stand for;
 *  a finished lead stays while unread and leaves once viewed. */
export function inProgress(list: SessionInfo[], chain: ChainMember[], chains: ChainInfo[] = []): SessionInfo[] {
  // Only a new head the next `/api/sessions` has not yet marked `member` needs this set.
  const members = new Set([...chain.map((m) => m.sessionId), ...chains.flatMap((c) => (c.head ? [c.head.sessionId] : []))]);
  return list.filter((s) => isLive(s) && s.member === undefined && !members.has(s.id));
}

/** The conversation's head row, whose dot the `‹` wears. */
export const headSession = (): SessionInfo | undefined => {
  const head = deps.chain()[0]?.sessionId;
  return deps.sessions().find((s) => s.id === head);
};

// --- rows ---------------------------------------------------------------------------------

type RowStatus = OpenItemPresentation["status"];

/** A lead with its phase; a session outside the web by the channel it answers. */
const whoOf = (s: SessionInfo | undefined): string =>
  s?.phase ? `lead · ${s.phase}` : s?.channel && s.channel !== "web" ? s.channel : "";

const MARK_ROW: Record<Mark, [RowStatus, (s: SessionInfo) => string]> = {
  working: ["running", () => ""],
  unread: ["waiting on you", () => "turn finished — not viewed yet"],
  runs: ["running", (s) => `${s.activeRuns} subagent${s.activeRuns > 1 ? "s" : ""} running`],
  queued: ["queued", () => "run queued"],
};

/** A session's mark read as a row status, so a session and an item wait on you by one rule. */
const needsYou = (m: Mark | null): boolean => !!m && waitsOnYou(MARK_ROW[m][0]);

function sessionRow(s: SessionInfo, mark: Mark): OpenItemPresentation {
  const [status, says] = MARK_ROW[mark];
  const p = openItemPresentation({ problem: s.title ?? "untitled", stage: says(s), status, runs: [] }, Date.now(), `session:${s.id}`);
  return { ...p, direct: true, runs: [{ runId: s.id, targetSessionId: s.id }],
    metadata: [whoOf(s), `active ${agoLabel(lastActive(s))}`].filter(Boolean) };
}

/** Keyed by chain too: two chains may each hold an item of the same name. */
const itemKey = (problem: string, chain?: string): string => `item:${chain ? `${chain}/` : ""}${problem}`;

const itemRow = (i: OpenItem, now: number): OpenItemPresentation => openItemPresentation(i, now, itemKey(i.problem, i.chain?.id));

/** Every row with a bot wears its face, its name `· archived` when it is, so a switch of the pane changes no row; with one bot, none does. */
function botOf(chain: ItemChain | undefined): { name: string; face: HTMLElement } | undefined {
  if (!chain || deps.chains().length < 2) return undefined;
  const bot = deps.chains().find((c) => c.id === chain.id);
  return { name: chain.archived ? `${chain.name} · archived` : chain.name, face: botFace({ name: chain.name, accent: bot?.accent, glyph: bot?.glyph }) };
}

/** Since when an item has been in its status: its wait's start while it waits on you, its newest run's queueing while
 *  that run is live, its end once over; with no run, the item's opening. */
function itemSince(i: OpenItem): number | undefined {
  if (i.waitingSince !== undefined) return i.waitingSince;
  const newest = i.runs.reduce<OpenRun | undefined>((a, r) => (!a || r.queuedAt > a.queuedAt ? r : a), undefined);
  if (!newest?.queuedAt) return i.openedAt; // a run gone from the ledger is queued at 0
  return newest.state === "queued" || newest.state === "running" ? newest.queuedAt : newest.finishedAt ?? newest.queuedAt;
}

/** Most urgent first: the row the bar's lead wears, and where it and ⌘⇧P land; a tie goes to the row listed first. */
const URGENCY: RowStatus[] = ["waiting on you", "stopped", "running", "queued", "wrapping up"];
const mostUrgent = (rows: OpenItemPresentation[]): OpenItemPresentation | undefined =>
  rows.reduce<OpenItemPresentation | undefined>((a, p) => (!a || URGENCY.indexOf(p.status) < URGENCY.indexOf(a.status) ? p : a), undefined);

/** `held`: the run's session, whose unread turn the row keeps, since the run's row stands in for that session's. */
function unlistedRow(r: OpenRun, now: number, held?: SessionInfo): OpenItemPresentation {
  const [status, stage]: [RowStatus, string] = held && markOf(held) === "unread"
    ? [MARK_ROW.unread[0], MARK_ROW.unread[1](held)] : [r.state === "queued" ? "queued" : "running", ""];
  return { ...openItemPresentation({ problem: r.name, title: r.title, stage, runs: [r], status }, now, `run:${r.runId}`), direct: true };
}

/** Row nodes by key, reused across renders so a refresh between mousedown and mouseup keeps the click. */
const rowNodes = new Map<string, HTMLElement>();
/** Items a Close took off the list, until the stream's re-read drops them too. */
const closing = new Set<string>();
/** Closes not yet sent, by item key: each row reads `Closed — Undo` until its own timer sends it. */
const pending = new Map<string, { problem: string; chain: string; timer: ReturnType<typeof setTimeout> }>();
const UNDO_MS = 5000;
/** In place of a row whose Close waits: Undo is the only control, the row's key kept so focus and search find it. */
const undoNodes = new Map<string, HTMLElement>();
/** A render's rows in order, the Sessions section's rows and, by key, the chain of each item row, the bot each row wears,
 *  the rows a lead's session stands behind and how long each row has been in its status. */
interface Listed {
  ordered: OpenItemPresentation[]; loose: OpenItemPresentation[]; chainOf: Map<string, OpenItem["chain"]>; bots: Map<string, ItemChain | undefined>; leads: Set<string>; times: Map<string, string>;
}
/** Where `key`'s row stands in the Items list while the focus is inside it, else -1. */
const focusedRow = (key: string): number =>
  [...railList.children].findIndex((li) => (li as HTMLElement).dataset.rowKey === key && li.contains(document.activeElement));

/** Items keep their own identity even when they hold the same session; only independent sessions deduplicate.
 *  `loose` lists every session, an item's run's too, so a session an item holds is in both sections; `ordered`,
 *  what the bar leads with and counts, has it once. A session a queued or running run holds, an unlisted one or an
 *  item's, shows as that run's row. In the server's order, whichever chain the pane shows. */
function listed(now: number): Listed & { sessions: SessionInfo[]; dropped: string[] } {
  const open = deps.open() ?? { items: [], unlisted: [] };
  const target = (r: OpenRun): string[] => (r.targetSessionId ? [r.targetSessionId] : []);
  const heldByItem = new Set(open.items.flatMap((i) => i.runs).flatMap(target).map((id) => `session:${id}`));
  // An item's live run is a Sessions row too: a fresh worker's session is not in /api/sessions, the server leaving task-owned ones out.
  // Titled by its own name: its session's creation name is what titles the item, so the two rows would read alike.
  const itemRuns = [...new Map(open.items.flatMap((i) => i.runs.filter((r) => r.state === "queued" || r.state === "running")
    .map((r): [string, OpenRun & { chain?: ItemChain }] => [r.runId, { ...r, title: r.name, chain: i.chain }]))).values()];
  const runs = [...open.unlisted, ...itemRuns];
  const heldByRun = new Set(runs.flatMap(target));
  const sessions = inProgress(deps.sessions(), deps.chain(), deps.chains());
  const chainOf = new Map(open.items.map((i) => [itemKey(i.problem, i.chain?.id), i.chain]));
  const bots = new Map([...chainOf, ...runs.map((r): [string, ItemChain | undefined] => [`run:${r.runId}`, r.chain]),
    ...sessions.map((s): [string, ItemChain | undefined] => [`session:${s.id}`, s.chain])]);
  // One rule on every row: a lead's session behind it — an item's tree, a run's launches (`OpenRun.workers`), a session's phase.
  const leads = new Set([...open.items.flatMap((i) => (i.tree?.lead ? [itemKey(i.problem, i.chain?.id)] : [])),
    ...runs.flatMap((r) => (r.workers ? [`run:${r.runId}`] : [])), ...sessions.flatMap((s) => (s.phase ? [`session:${s.id}`] : []))]);
  for (const key of closing) if (!chainOf.has(key)) closing.delete(key);
  // Its item left the list while its Undo showed, closed elsewhere: nothing is left to close.
  const dropped = [...pending.keys()].filter((key) => !chainOf.has(key));
  for (const key of dropped) { clearTimeout(pending.get(key)!.timer); pending.delete(key); }
  const time = (at: number | undefined): string => at === undefined ? "" : since(at, now);
  const times = new Map([
    ...open.items.map((i): [string, string] => [itemKey(i.problem, i.chain?.id), time(itemSince(i))]),
    ...runs.map((r): [string, string] => [`run:${r.runId}`, time(r.queuedAt)]),
    ...sessions.map((s): [string, string] => [`session:${s.id}`, time(rowSince(s))]),
  ]);
  const runRows = open.unlisted.map((r) => unlistedRow(r, now));
  const sessionRows = sessions.flatMap((s) => {
    const mark = markOf(s);
    return mark && !heldByRun.has(s.id) ? [sessionRow(s, mark)] : [];
  });
  const loose = [...runRows, ...itemRuns.map((r) => unlistedRow(r, now, sessions.find((s) => s.id === r.targetSessionId))), ...sessionRows];
  // An item's run is left out: the bar counts its item once.
  const ordered = [
    ...open.items.map((i) => itemRow(i, now)).filter((p) => !closing.has(p.key)),
    ...runRows, ...sessionRows.filter((p) => !heldByItem.has(p.key)),
  ];
  return { ordered, loose, chainOf, bots, leads, times, sessions, dropped };
}

/** The row nodes for the item rows and `loose`, reused by key; a node whose row left is dropped. */
function rowsOf({ ordered, loose, chainOf, bots, leads, times }: Listed): { items: HTMLElement[]; loose: HTMLElement[]; leads: string[] } {
  const keys = new Set([...ordered, ...loose].map((p) => p.key));
  for (const [key, node] of rowNodes) if (!keys.has(key)) { node.remove(); rowNodes.delete(key); }
  for (const [key, node] of undoNodes) if (!pending.has(key)) { node.remove(); undoNodes.delete(key); }
  const drawn = (p: OpenItemPresentation): HTMLElement => {
    if (pending.has(p.key)) return undoRow(p);
    const chain = chainOf.get(p.key);
    const node = openItemRow(p, {
      currentId: deps.currentId(),
      openItem: (target) => { leave(); deps.openItem(target, chain?.id); },
      menu: { view: (problem) => toView(problem, chain?.id),
        ...(chain ? { markDone: (item: OpenItemPresentation) => closeItem(item, chain.id),
          stop: (item: OpenItemPresentation) => void stopItem(item, chain.id),
          runs: (item: OpenItemPresentation) => getJson<ItemRun[]>(
            `/api/continuous/items/${encodeURIComponent(chain.id)}/${encodeURIComponent(item.problem)}/runs`, "Could not list the item's runs"),
          openRun: (item: OpenItemPresentation, r: ItemRun) => {
            leave();
            deps.openItem({ problem: item.problem, runs: [{ runId: r.runId, targetSessionId: r.targetSessionId }], direct: true }, chain.id);
          } } : {}) },
      bot: botOf(bots.get(p.key)),
      lead: leads.has(p.key),
      time: times.get(p.key),
      ...(chain?.archived ? { reopen: () => { leave(); deps.reopen(chain.id, p.problem); } } : {}),
    }, rowNodes.get(p.key));
    rowNodes.set(p.key, node);
    return node;
  };
  const shownLeads: string[] = [];
  const withWorkers = (p: OpenItemPresentation): HTMLElement[] => {
    const node = drawn(p);
    const session = leads.has(p.key) ? p.runs[0]?.targetSessionId ?? null : null;
    paintWorkersToggle(node, session, p.title, deps.sessions().find((s) => s.id === session)?.activeRuns ?? 0);
    if (!session) return [node];
    shownLeads.push(session);
    return [node, ...workerRows(session, deps.currentId())];
  };
  return { items: ordered.filter((p) => !p.direct).map(drawn), loose: loose.flatMap(withWorkers), leads: shownLeads };
}

function undoRow(p: OpenItemPresentation): HTMLElement {
  const known = undoNodes.get(p.key);
  if (known) return known;
  const undo = h("button", "item-undo cursor-pointer rounded px-1 text-sm text-indigo-700 hover:underline", "Undo");
  undo.setAttribute("type", "button");
  undo.setAttribute("aria-label", `Undo closing ${p.title}`);
  undo.onclick = () => undoClose(p.key);
  const li = h("li", "open-item flex items-center gap-1.5 px-1.5 py-2 text-sm text-neutral-500", h("span", "", "Closed \u2014"), undo);
  li.dataset.rowKey = p.key;
  // As tall as the row it stands in for, so the rows under it hold still.
  const was = rowNodes.get(p.key)?.offsetHeight;
  if (was) li.style.minHeight = `${was}px`;
  undoNodes.set(p.key, li);
  return li;
}

// --- the lead and the sections ------------------------------------------------------------

let ordered: OpenItemPresentation[] = [];
/** The sidebar's Items section (index.html): its head and its list, filled by every render, on screen or not. */
const railItems = $("#rail-items");
const railHeadLabel = h("span", "", "Items");
railHeadLabel.id = "rail-items-head"; // the section's `aria-labelledby`
/** `N need you`: each press takes the focus to the next item row waiting on you, round to the first. */
const railNeed = h("button", "rail-need");
railNeed.setAttribute("type", "button");
/** The row the last press went to: a pointer's press focuses the button itself, so the focus cannot say it. */
let needLast = "";
const waitingRows = (): OpenItemPresentation[] => ordered.filter((p) => !p.direct && waitsOnYou(p.status));
railNeed.onclick = () => {
  const after = ordered.findIndex((p) => p.key === needLast);
  const waiting = waitingRows();
  const next = waiting.find((p) => ordered.indexOf(p) > after) ?? waiting[0];
  const to = next && rowNodes.get(next.key)?.querySelector<HTMLElement>(".session-open");
  if (!to) return;
  needLast = next.key;
  reveal(to).focus({ preventScroll: true });
};
/** Sticky over the rows, so `N need you` stays in reach when the bots scroll away. */
const railHead = h("p", "rail-head", railHeadLabel, railNeed);
const railList = h("ul", "");
railList.dataset.list = ""; // the arrows' walk, by section (chains.ts)
const railEmpty = h("p", "rail-empty", "Nothing open");
let railRows: HTMLElement[] = [];
/** The sidebar's Sessions section (index.html): every unlisted run, every item's live run and every live session. */
const railSessions = $("#rail-sessions");
const railSessionsHead = h("p", "rail-head", "Sessions");
railSessionsHead.id = "rail-sessions-head";
const railLoose = h("ul", "");
railLoose.dataset.list = "";
const railLooseEmpty = h("p", "rail-empty", "No sessions");
/** The section's nodes, an open lead's workers among them, and how many of them are rows of their own. */
let railLooseRows: HTMLElement[] = [];
let looseCount = 0;
/** The last rail Close's or Stop's refusal, atop its list until the next Close or Stop. */
let railError: HTMLElement | null = null;

/** Short-circuit: a rebuild replaces every node, and
 *  one landing between mousedown and mouseup swallows the click. */
const renderKey = (): string =>
  `${Math.floor(Date.now() / 60_000)}\n${[...closing].join("\0")}\n${[...pending.keys()].join("\0")}\n${deps.currentId() ?? ""}\n${JSON.stringify(deps.chain())}\n${JSON.stringify(deps.chains())}\n${sidebarReady()}${deps.listFailed()}\n${JSON.stringify(deps.sessions())}\n${JSON.stringify(deps.open())}\n${workersKey()}`;

let drawn = "";
/** The leads whose rows the last render drew, and the session list their workers were last read with. */
let shownLeads: string[] = [];
let readWith: SessionInfo[] | null = null;

export function renderDrawer(): void {
  paintDrawer();
  // Every re-list — a run's change, a reconnect, the page shown again — replaces the array: the open leads' workers follow it.
  if (deps.sessions() === readWith) return;
  readWith = deps.sessions();
  refreshWorkers(shownLeads);
}

function paintDrawer(): void {
  const key = renderKey();
  if (key === drawn) return;
  drawn = key;
  const got = listed(Date.now());
  // A dropped Close's Undo that holds the focus: read before its row goes.
  const left = got.dropped.map(focusedRow).find((at) => at >= 0);
  // A row waiting on its Close is no longer what the bar leads with or counts.
  ordered = got.ordered.filter((p) => !pending.has(p.key));
  const sessions = got.sessions;
  ({ items: railRows, loose: railLooseRows, leads: shownLeads } = rowsOf(got));
  looseCount = got.loose.length;
  // A refusal stands while its row does: an item closed another way takes its sentence with it.
  railError = standing(railError);
  // The app icon counts a turn to look at — an unread one —
  // plus each chain's unread head reply, which the bar and the chain list stand for instead of a row.
  const heads = deps.chains().length ? deps.chains().filter((c) => c.unread).length : headSession()?.unread ? 1 : 0;
  setUnreadBadge(sessions.filter((s) => needsYou(markOf(s))).length + heads);
  paintLead();
  fillRail();
  if (left !== undefined) focusRow(left);
}

/** Focus stays in the list for the keys' walk: on the row now at `at`, where one left. The last
 *  row leaves its list for `Nothing open`, so the current chain's row above takes it. */
function focusRow(at: number): void {
  const row = railList.children[at] ?? railList.lastElementChild;
  const to = railList.isConnected ? [row, row?.previousElementSibling, row?.nextElementSibling].map((r) => r?.querySelector("button")).find(Boolean)
    : $("#rail-chains").querySelector<HTMLElement>("[aria-current]") ?? $("#rail-chains").querySelector("button");
  to?.focus({ preventScroll: true });
}

const standing = (error: HTMLElement | null): HTMLElement | null =>
  error && ordered.some((p) => p.key === error.dataset.refused) ? error : null;

/** `Items · N` over the item rows, or `Nothing open`; `Sessions · M` over the loose rows, or `No sessions`; each head bare at none. */
function fillRail(): void {
  const items = ordered.filter((p) => !p.direct).length;
  const need = waitingRows().length;
  railHeadLabel.textContent = items ? `Items \u00b7 ${items}` : "Items";
  railNeed.textContent = `${need} need${need === 1 ? "s" : ""} you`;
  railNeed.classList.toggle("hidden", !need);
  fill(railList, [...(railError ? [railError] : []), ...railRows]);
  fill(railItems, [railHead, railRows.length || railError ? railList : railEmpty]);
  railSessionsHead.textContent = looseCount ? `Sessions \u00b7 ${looseCount}` : "Sessions";
  fill(railLoose, railLooseRows);
  fill(railSessions, [railSessionsHead, railLooseRows.length ? railLoose : railLooseEmpty]);
}

/** The most urgent row's mark and the row count; the tooltip names that row. */
function paintLead(): void {
  const p = mostUrgent(ordered);
  lead.classList.toggle("hidden", !p);
  lead.classList.toggle("flex", !!p);
  if (!p) return;
  const ready = sidebarReady();
  lead.toggleAttribute("disabled", !ready);
  paintMark(leadState, p);
  leadCount.textContent = String(ordered.length);
  lead.title = `${ordered.length} open — ${p.title}${p.runName ? ` (${p.runName})` : ""} — ${stageLine(p)}${ready ? "" : deps.listFailed() ? "\nCould not load the sidebar — retrying" : "\nLoading the sidebar…"}`;
  lead.setAttribute("aria-label", `Status: ${lead.title}`);
}

/** Refill moving only what is out of place: a node taken out and put back loses the focus and the click a press on it began. */
function fill(into: HTMLElement, shown: HTMLElement[]): void {
  const focused = into.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const top = into.scrollTop;
  shown.forEach((row, index) => { if (into.children[index] !== row) into.insertBefore(row, into.children[index] ?? null); });
  while (into.children.length > shown.length) into.lastElementChild!.remove();
  if (focused?.isConnected) focused.focus({ preventScroll: true });
  into.scrollTop = top;
}

/** A pick navigates: the drawer it was made in closes behind it. */
const leave = (): void => { closeMenu(); closeSidebar(); };
const toView = (problem: string, chain?: string): void => { leave(); deps.itemView(problem, chain); };

/** Says a Close and its Undo to a screen reader; the row's own change is not announced. */
const announcer = h("p", "sr-only");
announcer.setAttribute("role", "status");

/** Asked first while any of its runs is live, which it stops at once: an Undo gives the item back, not its runs.
 *  The Close itself is deferred: the row reads `Closed — Undo` and nothing is sent until its timer ends, or the page hides. */
function closeItem(item: OpenItemPresentation, chain: string): void {
  const { problem } = item;
  const key = itemKey(problem, chain);
  if (pending.has(key)) return;
  const live = liveRuns(item);
  if (live && !window.confirm(stopQuestion(`Mark ${item.title} done?`, item))) return;
  const focused = focusedRow(key) >= 0;
  pending.set(key, { problem, chain, timer: setTimeout(() => void sendClose(key), UNDO_MS) });
  railError = null;
  renderDrawer();
  if (focused) undoNodes.get(key)?.querySelector("button")?.focus({ preventScroll: true });
  if (!announcer.isConnected) document.body.append(announcer);
  announcer.textContent = `${problem} closed \u2014 Undo for ${UNDO_MS / 1000} seconds.`;
  // Its runs ended while it asked is what the stop is for: their 409 is no refusal.
  if (live) void stopRuns(item, chain, 409).then((refusal) => {
    if (refusal === undefined) return;
    // Its runs still going, the item is not done: a Close still waiting is dropped with them, the row back under the refusal.
    const close = pending.get(key);
    if (close) { clearTimeout(close.timer); pending.delete(key); renderDrawer(); }
    refusedOn(key, refusal);
  });
}

function undoClose(key: string): void {
  const close = pending.get(key);
  if (!close) return;
  clearTimeout(close.timer);
  pending.delete(key);
  renderDrawer();
  rowNodes.get(key)?.querySelector("button")?.focus({ preventScroll: true });
  announcer.textContent = `${close.problem} kept open.`;
}

/** A page leaving sends every waiting Close now: `keepalive` outlives the page. */
const sendAll = (): void => { for (const key of pending.keys()) void sendClose(key); };

/** Optimistic from here: the row leaves at once and `open-items-changed` reconciles; a refusal puts it back
 *  under its sentence atop the list. */
async function sendClose(key: string): Promise<void> {
  const close = pending.get(key);
  if (!close) return;
  const { problem, chain, timer } = close;
  clearTimeout(timer);
  pending.delete(key);
  const row = focusedRow(key);
  // The previous refusal atop the list leaves with this Close: the rows below it move up one.
  const at = railError?.parentElement === railList ? row - 1 : row;
  closing.add(key);
  railError = null;
  renderDrawer();
  if (row >= 0) focusRow(at);
  const refusal = await refused(`/api/continuous/items/${encodeURIComponent(chain)}/${encodeURIComponent(problem)}/close`, "POST", "Could not close the item", true);
  if (refusal === undefined) return;
  closing.delete(key);
  renderDrawer();
  refusedOn(key, refusal);
}

/** A refusal atop the Items list, until the next Close or Stop, or its row leaves. */
function refusedOn(key: string, refusal: string): void {
  const said = railError = h("li", "px-1.5 py-2 text-xs text-red-600", refusal);
  said.dataset.refused = key;
  said.tabIndex = -1;
  fillRail();
  // Not laid out in a shut drawer or a rail ⌘B hid: the sidebar comes on screen to say it. The drawer's focus goes to
  // the sentence itself, where a key typed as it arrives picks nothing; the docked rail takes none from the composer.
  if (!said.getClientRects().length) openSidebar(document.activeElement, () => (sidebarDocked() ? null : said));
}

/** Stop's and Mark done's question: the runs that will be cancelled, a lead's workers named. */
function stopQuestion(ask: string, item: OpenItemPresentation): string {
  const live = liveRuns(item);
  const runs = live === 1 ? "1 run" : `${live} runs`;
  return item.tree?.lead
    ? `${ask} Its lead and every worker it launched will be cancelled \u2014 ${runs}.`
    : `${ask} Its ${live === 1 ? "run" : runs} will be cancelled.`;
}

/** Every queued or running run of the item's tree cancelled, a lead's workers with it; the refusal, if any. The row's
 *  status follows from `task-run-changed`. */
function stopRuns(item: OpenItemPresentation, chain: string, already?: number): Promise<string | undefined> {
  // Filled directly: the render is keyed on the rows, which a Stop does not change.
  railError = null;
  fillRail();
  return refused(`/api/continuous/items/${encodeURIComponent(chain)}/${encodeURIComponent(item.problem)}/stop`, "POST", "Could not stop the item", false, already);
}

/** Asked first; only a refusal is said here. */
async function stopItem(item: OpenItemPresentation, chain: string): Promise<void> {
  if (!window.confirm(stopQuestion(`Stop ${item.title}?`, item))) return;
  const refusal = await stopRuns(item, chain);
  if (refusal !== undefined) refusedOn(item.key, refusal);
}

/** A row scrolled into the sidebar's view, clear of the sticky head (style.css `scroll-margin`). */
const reveal = (control: HTMLElement): HTMLElement => {
  control.closest("li")?.scrollIntoView({ block: "nearest" });
  return control;
};

/** Past the render key's minute: the rows' times read now. */
const repaint = (): void => { drawn = ""; renderDrawer(); };

/** The sidebar came on screen (chains.ts): its times read now, and `N need you` starts again at the first waiting row. */
export function sidebarShown(): void {
  needLast = "";
  repaint();
}

/** The lead and ⌘⇧P: the sidebar with the focus on the lead's row, the most urgent. */
const showRows = (opener: Element | null): void => {
  repaint();
  openSidebar(opener, () => {
    const to = rowNodes.get(mostUrgent(ordered)?.key ?? "")?.querySelector<HTMLElement>(".session-open");
    return to ? reveal(to) : null;
  });
};

export function initDrawer(d: DrawerDeps): void {
  deps = d;
  initWorkerRuns({ changed: renderDrawer, open: (target) => { leave(); deps.openItem(target); } });
  lead.onclick = () => showRows(lead);
  // Stands down under a modal: it is in the top layer, so the sidebar would open behind it.
  chord("shift+p", () => showRows(document.activeElement), modalOpen);
  window.addEventListener("pagehide", sendAll);
  // The rows' times age while the sidebar is on screen, at most a minute old; a shut one is repainted as it opens.
  setInterval(() => { if (railItems.getClientRects().length) renderDrawer(); }, 60_000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") sendAll(); });
}

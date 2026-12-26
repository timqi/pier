// A lead's workers under its Sessions row: the row's toggle, which leads are open, and their runs as last read.

import { ChevronRight } from "lucide";
import { since } from "../../core/open-items.js";
import { TASK_RUN_STATES, type OpenItemTarget, type TaskRunState } from "../../core/types.js";
import type { ItemRun } from "../../tasks/types.js";
import { getJson } from "./api.js";
import { h } from "./dom.js";
import { icon } from "./icons.js";
import { hoverCard } from "./row-card.js";
import { stateGlyph, stateWord } from "./turn-activity.js";

interface Deps {
  /** An open lead's rows changed. */
  changed: () => void;
  open: (target: OpenItemTarget) => void;
}

/** One open lead. Its nodes are kept by run, so a refresh between mousedown and mouseup keeps the click. */
interface Opened { runs?: ItemRun[]; error?: string; read: number; nodes: Map<string, HTMLElement>; said: HTMLElement }

const READ_MS = 10_000;
let deps: Deps;
let reads = 0;
/** By the lead's session, not its row: the row's key changes from its run's to its session's when its turn ends. */
const opened = new Map<string, Opened>();
const toggles = new WeakMap<HTMLElement, HTMLElement>();

export const initWorkerRuns = (d: Deps): void => { deps = d; };

/** What the open leads show, for the sidebar's render key. */
export const workersKey = (): string => JSON.stringify([...opened].map(([id, { runs, error }]) => [id, runs, error]));

/** Each open lead of `leads` read again; an answer older than the one on hand is dropped. */
export function refreshWorkers(leads: string[]): void {
  for (const lead of leads) {
    const at = opened.get(lead);
    if (at) void read(lead, at);
  }
}

async function read(lead: string, at: Opened): Promise<void> {
  const seq = ++reads;
  const got = await getJson<ItemRun[]>(`/api/sessions/${encodeURIComponent(lead)}/workers`, "Could not list the workers", { signal: AbortSignal.timeout(READ_MS) });
  if (seq < at.read) return;
  at.read = seq;
  if (got.ok) [at.runs, at.error] = [got.value, undefined];
  else at.error = got.error;
  deps.changed();
}

/** `row`'s toggle for `lead`'s workers, `active` of them running or queued; none on a row with no lead's session. */
export function paintWorkersToggle(row: HTMLElement, lead: string | null, title: string, active: number): void {
  let toggle = toggles.get(row);
  if (!lead) return toggle?.remove();
  if (!toggle) {
    toggle = h("button", "workers-toggle flex h-6 min-w-6 flex-none items-center justify-center gap-0.5 rounded text-xs tabular-nums text-neutral-500",
      h("span", ""), icon(ChevronRight, "h-3 w-3"));
    toggle.setAttribute("type", "button");
    toggles.set(row, toggle);
  }
  if (toggle.parentElement !== row) row.append(toggle);
  toggle.firstElementChild!.textContent = active ? String(active) : "";
  toggle.setAttribute("aria-label", `Workers of ${title}${active ? ` · ${active} active` : ""}`);
  toggle.setAttribute("aria-expanded", String(opened.has(lead)));
  toggle.onclick = () => {
    if (!opened.delete(lead)) {
      opened.set(lead, { read: 0, nodes: new Map(), said: h("li", "worker-said") });
      refreshWorkers([lead]);
    }
    deps.changed();
  };
}

/** The rows under an open lead's, newest first; none while it is closed. */
export function workerRows(lead: string, currentId: string | null): HTMLElement[] {
  const at = opened.get(lead);
  if (!at) return [];
  const { runs, error, nodes, said } = at;
  for (const id of nodes.keys()) if (!runs?.some((r) => r.runId === id)) nodes.delete(id);
  const rows = (runs ?? []).map((r) => {
    const node = nodes.get(r.runId) ?? h("li", "worker-run", h("button", "worker-open"));
    nodes.set(r.runId, node);
    paintRun(node.firstElementChild as HTMLButtonElement, r, currentId);
    return node;
  });
  said.textContent = error ?? (runs ? "No workers yet" : "Loading workers…");
  said.classList.toggle("text-red-600", !!error);
  return error || !rows.length ? [said, ...rows] : rows;
}

const isRunState = (state: string): state is TaskRunState => (TASK_RUN_STATES as readonly string[]).includes(state);

/** The state's glyph, the name, a state the glyph undersells in words, and how long the run took or has been going. */
function paintRun(button: HTMLButtonElement, r: ItemRun, currentId: string | null): void {
  const session = r.targetSessionId;
  const took = since(r.queuedAt, r.finishedAt ?? Date.now());
  const opens = session ? "Opens its session" : "No session to open";
  button.setAttribute("type", "button");
  button.replaceChildren(h("span", "worker-state", ...(isRunState(r.state) ? [stateGlyph(r.state)] : [])),
    h("span", "min-w-0 flex-1 truncate", r.name),
    h("span", "flex-none text-neutral-500", (isRunState(r.state) && stateWord(r.state).label) || ""),
    h("span", "flex-none tabular-nums text-neutral-500", took));
  button.setAttribute("aria-label", [r.name, r.state, took, opens.toLowerCase()].join(" · "));
  if (session && session === currentId) button.setAttribute("aria-current", "page");
  else button.removeAttribute("aria-current");
  button.disabled = !session;
  button.onclick = session ? () => deps.open({ problem: r.name, runs: [{ runId: r.runId, targetSessionId: session }], direct: true }) : null;
  hoverCard(button, () => ({ title: r.name, status: r.state, state: r.state, time: took, lines: [opens] }));
}

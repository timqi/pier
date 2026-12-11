// The open-item row used by the status panel, the sidebar, its lead in the bar and fixed command cards.

import { Check, CircleAlert, Clock, Ellipsis, X, type IconNode } from "lucide";
import { openItemDestination, openItemGroups, since, UNMATCHED_DONE } from "../../core/open-items.js";
import { waitsOnYou } from "../../core/reply.js";
import type { LiveRun, OpenItemPresentation, OpenItemsSnapshot, OpenItemTarget } from "../../core/types.js";
import { h } from "./dom.js";
import { icon } from "./icons.js";
import { closeMenu, openMenu, type MenuItem } from "./menu.js";
import { topicColour } from "./topics.js";
import { runningDot } from "./turn-activity.js";

interface Actions {
  openItem: (target: OpenItemTarget) => void;
  currentId?: string | null;
  grouped?: boolean;
  /** A live row's (the status panel's and the sidebar's), giving an item row its ⋯: the menu's Item view, Mark done,
   *  and Stop — the item's queued and running runs, a lead's with its workers. */
  menu?: { view: (problem: string) => void; markDone?: (problem: string) => void; stop?: (item: OpenItemPresentation) => void };
  /** The status panel's and the sidebar's: the bot a row of another bot belongs to, its chip in the bot's ramp. */
  tag?: { label: string; accent?: string; face: HTMLElement };
  /** An archived chain's row: unarchive it and open the item there. */
  reopen?: () => void;
}

/** A status's word, tone and glyph; running wears the still sky dot every run does.
 *  `stopped` is a run that failed, was cancelled or interrupted: the metadata names which. */
const STATUS: Record<OpenItemPresentation["status"], { label: string; tone: string; glyph: IconNode | null }> = {
  "waiting on you": { label: "waiting on you", tone: "text-amber-700", glyph: CircleAlert },
  running: { label: "in progress", tone: "text-sky-700", glyph: null },
  queued: { label: "queued", tone: "text-neutral-500", glyph: Clock },
  "wrapping up": { label: "wrapping up", tone: "text-green-700", glyph: Check },
  stopped: { label: "failed", tone: "text-red-600", glyph: X },
};

/** The whole second line, the tooltip's: status word, then the stage as worded. */
export const stageLine = (item: OpenItemPresentation): string =>
  [STATUS[item.status].label, item.stage].filter(Boolean).join(" · ");

/** The stage as one short phrase beside the status mark: a wait's place and age leave
 *  (the click goes there, the tooltip keeps them) and the first clause stays, a question
 *  with its mark. */
export function stagePhrase(item: OpenItemPresentation): string {
  const parts = item.stage.split(" · ");
  while (waitsOnYou(item.status) && /^(?:in the design session|<1m|\d+[mhd])$/.test(parts[0] ?? "")) parts.shift();
  const rest = parts.join(" · ");
  const cut = /(?<=[?？!！])|[。；，;]|[.,](?=\s)/.exec(rest);
  return (cut?.index ? rest.slice(0, cut.index) : rest) || (item.waitsIn ? "in the design session" : "");
}

/** The status mark: glyph and word in the status's tone; `labelled` false leaves the glyph.
 *  Only the tone is swapped, so the element keeps its own classes (the bar's lead its size). */
export function paintStatus(el: HTMLElement, item: OpenItemPresentation, labelled = true): void {
  const { label, tone, glyph } = STATUS[item.status];
  el.classList.remove(...Object.values(STATUS).map((s) => s.tone));
  el.classList.add("open-item-status", "inline-flex", "flex-none", "items-center", "gap-1", "font-medium", tone);
  el.replaceChildren(glyph ? icon(glyph, "h-3 w-3") : runningDot(), ...(labelled ? [h("span", "status-label", label)] : []));
}

/** The topic dot, the same on a row and on the bar's lead item. */
export function paintDot(dot: HTMLElement, item: OpenItemPresentation): void {
  dot.style.background = item.key.startsWith("item:") ? topicColour(item.problem) : "var(--color-neutral-400)";
  dot.title = item.status;
}

const OPENS_SESSION = "Opens its session";

const treeWords = ({ runs, running }: NonNullable<OpenItemPresentation["tree"]>): string =>
  `${runs} run${runs === 1 ? "" : "s"} behind this item, ${running} running — its own and the ones they launched`;

const updates = new WeakMap<HTMLElement, (p: OpenItemPresentation, actions: Actions) => void>();

/** Reuse the row while facts change: a refresh between pointerdown and click must still activate it. */
export function openItemRow(p: OpenItemPresentation, actions: Actions, existing?: HTMLElement): HTMLElement {
  if (existing) {
    updates.get(existing)!(p, actions);
    return existing;
  }
  const dot = h("span", "open-item-dot h-2 w-2 flex-none rounded-full");
  const title = h("span", "open-item-title block min-w-0 text-sm text-neutral-900");
  const tag = chainChip();
  const status = h("span", "");
  const phrase = h("span", "open-item-phrase min-w-0 text-neutral-600");
  const expected = h("span", "open-item-expected min-w-0 text-neutral-500");
  const stage = h("span", "open-item-stage flex items-center gap-1.5 text-xs", status, phrase, expected);
  const metadata = h("span", "open-item-meta block text-xs text-neutral-500");
  const reopen = h("button", "open-item-reopen cursor-pointer text-xs text-indigo-700 hover:underline", "Open its bot");
  reopen.setAttribute("type", "button");
  const main = h("button", "session-open flex w-full min-w-0 items-start gap-2 text-left", dot,
    h("span", "open-item-text min-w-0 flex-1", h("span", "flex items-start gap-1.5", title, tag), stage, metadata));
  main.setAttribute("type", "button");
  const column = h("div", "min-w-0 flex-1", main);
  const li = h("li", "open-item", column);
  // A row's key is its identity, so whether it is an item never changes under the row.
  const more = actions.menu && p.key.startsWith("item:") ? moreButton() : null;
  if (more) li.append(more);
  const runs = more ? liveRunsFold(li, more) : null;
  // A right click opens the same menu, anchored on the ⋯.
  if (more) li.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    more.click();
  });
  updates.set(li, (item, a) => {
    li.dataset.rowKey = item.key;
    title.textContent = item.title;
    phrase.textContent = stagePhrase(item);
    const to = openItemDestination(item);
    const leaves = !to.topic && !!to.session && to.session !== a.currentId;
    // Title and phrase are short; the head's full wording, the age and the whole run tree stay one hover away.
    const full = [item.title !== item.problem ? item.problem : item.runName ?? "", phrase.textContent !== item.stage ? stageLine(item) : "",
      [item.age, item.tree && treeWords(item.tree)].filter(Boolean).join(" · "), leaves ? OPENS_SESSION : ""];
    if (full.some(Boolean)) main.title = full.filter(Boolean).join("\n");
    else main.removeAttribute("title");
    // A grouped card's head already says `Waiting on you`.
    paintStatus(status, item, !(a.grouped && waitsOnYou(item.status)));
    tag.replaceChildren(...(a.tag ? [a.tag.face, h("span", "open-item-chain-name", a.tag.label)] : []));
    if (a.tag?.accent) tag.dataset.accent = a.tag.accent;
    else delete tag.dataset.accent;
    tag.classList.toggle("hidden", !a.tag);
    // In the row only when it has somewhere to go: a row is one control otherwise.
    if (a.reopen) column.append(reopen);
    else reopen.remove();
    reopen.onclick = a.reopen ?? null;
    expected.textContent = item.expected ?? "";
    expected.classList.toggle("hidden", !expected.textContent);
    metadata.textContent = item.metadata.join(" · ");
    metadata.classList.toggle("hidden", !metadata.textContent);
    paintDot(dot, item);
    main.setAttribute("aria-label", `${item.title} · ${STATUS[item.status].label}${expected.textContent ? ` · ${expected.textContent}` : ""}${leaves ? ` · ${OPENS_SESSION.toLowerCase()}` : ""}`);
    if (!to.topic && to.session && to.session === a.currentId) main.setAttribute("aria-current", "page");
    else main.removeAttribute("aria-current");
    main.onclick = () => a.openItem(item);
    if (more) {
      more.setAttribute("aria-label", `Actions for ${item.title}`);
      more.onclick = () => a.menu && openMenu(more, itemMenu(item, a.menu), item.title);
    }
    runs?.paint(item, a);
  });
  updates.get(li)!(p, actions);
  return li;
}

/** Item rows whose running runs are unfolded, by key, kept across reloads, and each key's folds on every surface,
 *  repainted together on a toggle; `forgetUnfolded` drops an item that left. */
const UNFOLDED = "pier.itemRuns";
let unfolded: Set<string> | null = null;
const folds = new Map<string, Set<() => void>>();
function unfoldedKeys(): Set<string> {
  if (unfolded) return unfolded;
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(UNFOLDED) ?? "[]");
    unfolded = new Set(Array.isArray(kept) ? kept.filter((k): k is string => typeof k === "string") : []);
  } catch (err) {
    console.warn(`dropped a malformed ${UNFOLDED}`, err);
    unfolded = new Set();
  }
  return unfolded;
}
const saveUnfolded = (keys: Set<string>): void =>
  keys.size ? localStorage.setItem(UNFOLDED, JSON.stringify([...keys])) : localStorage.removeItem(UNFOLDED);

export function forgetUnfolded(listed: ReadonlySet<string>): void {
  const keys = unfoldedKeys();
  const left = [...keys].filter((k) => !listed.has(k));
  for (const k of left) keys.delete(k);
  if (left.length) saveUnfolded(keys);
  for (const k of folds.keys()) if (!listed.has(k)) folds.delete(k);
}

/** The unfolded sub-rows' elapsed times, by start and item; one timer moves them while any item is unfolded — a closed
 *  panel's rows too, which reopen without a repaint. */
const clocks = new Map<HTMLElement, { at: number; key: string }>();
let ticker: ReturnType<typeof setInterval> | undefined;
function tick(): void {
  for (const [age, { at, key }] of clocks) if (unfoldedKeys().has(key)) age.textContent = since(at, Date.now()); else clocks.delete(age);
  if (clocks.size) return;
  clearInterval(ticker);
  ticker = undefined;
}

/** An item row's running runs: the `● N` mark before its ⋯, its own control, and folded under the row one sub-row per run
 *  — dot, name, elapsed — that opens the run's session. Each is out of the row while absent; each sub-row node is
 *  reused, so a refresh between pointerdown and click still clicks. */
function liveRunsFold(li: HTMLElement, more: HTMLElement): { paint: (item: OpenItemPresentation, a: Actions) => void } {
  const count = h("span", "");
  const mark = h("button", "item-runs-mark", h("span", "item-runs-pill", runningDot(), count));
  mark.setAttribute("type", "button");
  const list = h("ul", "item-runs");
  const rows = new Map<string, ReturnType<typeof subRow>>();
  let last: [OpenItemPresentation, Actions] | null = null;
  const repaint = (): void => { if (last) paint(...last); };
  mark.onclick = () => {
    if (!last) return;
    const { key } = last[0], keys = unfoldedKeys();
    if (!keys.delete(key)) keys.add(key);
    saveUnfolded(keys);
    for (const fold of folds.get(key) ?? [repaint]) fold();
  };
  const paint = (item: OpenItemPresentation, a: Actions): void => {
    last = [item, a];
    folds.set(item.key, (folds.get(item.key) ?? new Set()).add(repaint));
    const live = item.tree?.live ?? [];
    const open = live.length > 0 && unfoldedKeys().has(item.key);
    count.textContent = String(live.length);
    if (live.length) more.before(mark);
    else mark.remove();
    mark.setAttribute("aria-expanded", String(open));
    mark.setAttribute("aria-label", `${live.length} running run${live.length === 1 ? "" : "s"}`);
    if (open) li.append(list);
    else list.remove();
    const shown = open ? live : [];
    for (const [id, row] of rows) if (!shown.some((r) => r.runId === id)) { row.li.remove(); clocks.delete(row.age); rows.delete(id); }
    shown.forEach((r, i) => {
      const row = rows.get(r.runId) ?? subRow();
      rows.set(r.runId, row);
      if (list.children[i] !== row.li) list.insertBefore(row.li, list.children[i] ?? null);
      row.name.textContent = row.open.title = r.name;
      row.open.toggleAttribute("disabled", !r.targetSessionId);
      row.open.onclick = () => a.openItem(runTarget(r));
      row.age.textContent = since(r.startedAt, Date.now());
      clocks.set(row.age, { at: r.startedAt, key: item.key });
    });
    if (clocks.size) ticker ??= setInterval(tick, 30_000);
  };
  return { paint };
}

function subRow(): { li: HTMLElement; open: HTMLElement; name: HTMLElement; age: HTMLElement } {
  const name = h("span", "item-run-name");
  const age = h("span", "item-run-age");
  const open = h("button", "item-run", runningDot(), name, age);
  open.setAttribute("type", "button");
  return { li: h("li", "", open), open, name, age };
}

/** A sub-row's click: its run's session, opened directly as an unlisted run's is. */
const runTarget = (r: LiveRun): OpenItemTarget =>
  ({ problem: r.name, status: "running", runs: [{ runId: r.runId, targetSessionId: r.targetSessionId }], direct: true });

/** What an item's Stop cancels: its tree's running and queued runs. */
export const liveRuns = (item: OpenItemPresentation): number => (item.tree?.running ?? 0) + (item.tree?.queued ?? 0);

/** A live item row's menu: the item's conversation, Mark done, and Stop, offered while any of its runs runs or waits queued. */
function itemMenu(item: OpenItemPresentation, a: NonNullable<Actions["menu"]>): MenuItem[] {
  const live = liveRuns(item);
  const hint = live ? `${live} run${live === 1 ? "" : "s"}` : "nothing running";
  return [
    { label: "Item view", hint: "its conversation", onSelect: () => { closeMenu(); a.view(item.problem); } },
    ...(a.markDone ? [{ label: "Mark done", onSelect: () => { closeMenu(); a.markDone?.(item.problem); } }] : []),
    ...(a.stop ? [{ label: "Stop\u2026", hint, disabled: !live, separatorBefore: true,
      onSelect: () => { closeMenu(); a.stop?.(item); } }] : []),
  ];
}

function moreButton(): HTMLElement {
  const b = h("button", "item-more flex h-8 w-8 flex-none items-center justify-center rounded-full text-neutral-500 hover:bg-neutral-200", icon(Ellipsis));
  b.setAttribute("type", "button");
  b.setAttribute("aria-haspopup", "menu");
  return b;
}

/** A row's chain, where a lead's phase sits on its own row (drawer.ts `phaseTag`). */
const chainChip = (): HTMLElement =>
  h("span", "open-item-chain hidden flex-none rounded px-1 text-[0.6875rem] font-medium leading-4 mt-0.5");

export function openItemsCard(snapshot: OpenItemsSnapshot, actions: Actions): HTMLElement {
  const content = h("div", "open-items-card");
  for (const group of openItemGroups(snapshot.items)) {
    content.append(h("h3", "mt-3 mb-2 text-xs text-neutral-500", `${group.title} · ${group.items.length}`),
      h("ul", "", ...group.items.map((p) => openItemRow(p, { ...actions, grouped: true }))));
  }
  if (snapshot.unmatched?.length) content.append(h("h3", "mt-3 mb-2 text-xs text-neutral-500", `${UNMATCHED_DONE} · ${snapshot.unmatched.length}`), h("ul", "", ...snapshot.unmatched.map((p) => h("li", "text-sm text-amber-700", p))));
  if (!snapshot.items.length) content.append(h("p", "mt-1.5 text-xs text-neutral-500", "Nothing open."));
  return content;
}

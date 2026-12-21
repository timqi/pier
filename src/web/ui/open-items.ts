// The open-item row used by the sidebar, its lead in the bar and fixed command cards.

import { Check, CircleAlert, Ellipsis, Network, X, type IconNode } from "lucide";
import { openItemDestination, openItemGroups, UNMATCHED_DONE } from "../../core/open-items.js";
import { waitsOnYou } from "../../core/reply.js";
import { TASK_RUN_STATES, type OpenItemPresentation, type OpenItemsSnapshot, type OpenItemTarget, type TaskRunState } from "../../core/types.js";
import type { ItemRun } from "../../tasks/types.js";
import type { Fetched } from "./api.js";
import { h, onHold } from "./dom.js";
import { icon } from "./icons.js";
import { closeMenu, openMenu, type MenuItem } from "./menu.js";
import { hoverCard } from "./row-card.js";
import { eatNextClick } from "./row-gestures.js";
import { stateGlyph } from "./turn-activity.js";

interface Actions {
  openItem: (target: OpenItemTarget) => void;
  currentId?: string | null;
  grouped?: boolean;
  /** A live row's (the sidebar's), giving an item row its ⋯: the menu's Item view, Mark done — which stops its runs
   *  too — and Stop, the item's queued and running runs, a lead's with its workers; `runs` reads the item's runs its
   *  status line lists, `openRun` opens one's session. */
  menu?: {
    view: (problem: string) => void; markDone?: (item: OpenItemPresentation) => void; stop?: (item: OpenItemPresentation) => void;
    runs?: (item: OpenItemPresentation) => Promise<Fetched<ItemRun[]>>; openRun?: (item: OpenItemPresentation, run: ItemRun) => void;
  };
  /** The sidebar's, with more than one bot: the bot an item row belongs to, its face beside the title, its name the face's tooltip. */
  bot?: { name: string; face: HTMLElement };
  /** The sidebar's: a lead's session is behind the row, a muted glyph before the face; a worker's wears none. */
  lead?: boolean;
  /** The sidebar's: how long the row has been in its status, `12m`; a card's rows are a snapshot and have none. */
  time?: string;
  /** An archived chain's row: unarchive it and open the item there. */
  reopen?: () => void;
}

/** The status in the tooltips and the `aria-label`: core's `statusLabel`, the row's own word, lowercased mid-sentence; it names no run in progress. */
const statusWord = (item: OpenItemPresentation): string => (item.statusLabel || "in progress").toLowerCase();

/** The status word, then the stage as worded: the tooltips'. */
export const stageLine = (item: OpenItemPresentation): string =>
  [statusWord(item), item.stage].filter(Boolean).join(" · ");

/** The stage without a wait's place and age, which the tooltip and the row's time say. */
function stageOf(item: OpenItemPresentation): string {
  const parts = item.stage.split(" · ");
  while (waitsOnYou(item.status) && /^(?:in the design session|<1m|\d+[mhd])$/.test(parts[0] ?? "")) parts.shift();
  return parts.join(" · ");
}

/** The stage as one short phrase, the row's line under its title: the first clause stays, a question with its mark. */
export function stagePhrase(item: OpenItemPresentation): string {
  const rest = stageOf(item);
  const cut = /(?<=[?？!！])|[。；，;]|[.,](?=\s)/.exec(rest);
  return (cut?.index ? rest.slice(0, cut.index) : rest) || (item.waitsIn ? "in the design session" : "");
}

/** The one count of an item's runs wherever it is said — tooltips, Stop and Mark done: its tree's running and queued
 *  runs, what a Stop cancels. */
export const liveRuns = (item: OpenItemPresentation): number => (item.tree?.running ?? 0) + (item.tree?.queued ?? 0);

/** The status and that count in words: the mark's tooltip, the row's `aria-label`. */
const stateWords = (item: OpenItemPresentation): string =>
  [statusWord(item), liveRuns(item) ? `${liveRuns(item)} active` : ""].filter(Boolean).join(" · ");

/** The word a running row with no stage says, so its status line is never empty. */
const RUNNING = "Running";

const GLYPHS: Partial<Record<OpenItemPresentation["status"], IconNode>> = { "waiting on you": CircleAlert, "wrapping up": Check, stopped: X };

/** A row's status mark, the bar's lead's too: one shape per status, so it reads without its colour (style.css `.item-mark`). */
export function paintMark(mark: HTMLElement, item: OpenItemPresentation): void {
  mark.classList.add("item-mark");
  if (mark.dataset.status === item.status) return;
  mark.dataset.status = item.status;
  const glyph = GLYPHS[item.status];
  mark.replaceChildren(glyph ? icon(glyph) : h("span", "item-mark-dot"));
}

const OPENS_SESSION = "Opens its session";

const treeWords = (item: OpenItemPresentation): string =>
  `${item.tree!.runs} run${item.tree!.runs === 1 ? "" : "s"} behind this item, ${liveRuns(item)} active — its own and the ones they launched`;

const updates = new WeakMap<HTMLElement, (p: OpenItemPresentation, actions: Actions) => void>();

/** Reuse the row while facts change: a refresh between pointerdown and click must still activate it. */
export function openItemRow(p: OpenItemPresentation, actions: Actions, existing?: HTMLElement): HTMLElement {
  if (existing) {
    updates.get(existing)!(p, actions);
    return existing;
  }
  const mark = h("span", "item-mark");
  // Off once played, so a sidebar shown again does not replay it.
  mark.addEventListener("animationend", () => mark.removeAttribute("data-enter"));
  const title = h("span", "open-item-title block text-sm text-neutral-900");
  const face = h("span", "open-item-bot");
  const role = h("span", "open-item-role", icon(Network, "h-3 w-3"));
  const word = h("span", "open-item-state flex-none font-medium");
  const phrase = h("span", "open-item-phrase min-w-0 flex-1 text-neutral-600");
  const time = h("span", "open-item-time flex-none tabular-nums text-neutral-500");
  const reopen = h("button", "open-item-reopen cursor-pointer text-xs text-indigo-700 hover:underline", "Open its bot");
  reopen.setAttribute("type", "button");
  const main = h("button", "session-open flex w-full min-w-0 items-start gap-2 text-left", mark,
    h("span", "open-item-text min-w-0 flex-1", h("span", "open-item-head flow-root", face, role, title),
      h("span", "open-item-line flex min-w-0 items-baseline text-xs", word, phrase, time)));
  main.setAttribute("type", "button");
  const column = h("div", "min-w-0 flex-1", main);
  const li = h("li", "open-item", column);
  // A row's key is its identity, so whether it is an item never changes under the row.
  const more = actions.menu && p.key.startsWith("item:") ? moreButton() : null;
  if (more) {
    li.append(more);
    rowMenu(main, more);
  }
  updates.set(li, (item, a) => {
    li.dataset.rowKey = item.key;
    li.dataset.status = item.status;
    title.textContent = item.title;
    phrase.textContent = stagePhrase(item);
    // Never empty, so no status change moves the rows under it. A grouped card's `Waiting on you` head already says it, as IM's does.
    word.textContent = item.statusLabel;
    if (a.grouped && waitsOnYou(item.status) && phrase.textContent) word.textContent = "";
    if (!word.textContent && !phrase.textContent) word.textContent = RUNNING;
    word.dataset.status = item.status;
    time.textContent = a.time ?? "";
    const to = openItemDestination(item);
    const leaves = !!to.session && to.session !== a.currentId;
    // The row says the title, the status word and the stage's phrase; the card one hover away says all of it.
    hoverCard(main, () => ({
      title: item.title, state: item.status, ...(a.time ? { time: a.time } : {}),
      who: [a.bot?.name ?? "", a.lead ? "lead" : ""].filter(Boolean).join(" · "),
      status: [a.grouped ? statusWord(item) : stateWords(item), item.stage, item.expected ?? ""].filter(Boolean).join(" · "),
      lines: [item.title !== item.problem ? item.problem : item.runName ?? "",
        [item.age, ...item.metadata, item.tree && treeWords(item)].filter(Boolean).join(" · "),
        leaves ? OPENS_SESSION : ""].filter(Boolean),
    }));
    role.hidden = !a.lead;
    face.replaceChildren(...(a.bot ? [a.bot.face] : []));
    // In the row only when it has somewhere to go: a row is one control otherwise.
    if (!a.reopen) reopen.remove();
    else if (reopen.parentElement !== column) column.append(reopen);
    reopen.onclick = a.reopen ?? null;
    const was = mark.dataset.status;
    paintMark(mark, item);
    // A row's one motion: its mark comes in on the render it starts waiting on you, never on its first; a re-render in the
    // same status leaves a motion under way.
    if (was !== item.status) mark.toggleAttribute("data-enter", !!was && waitsOnYou(item.status));
    main.setAttribute("aria-label", [item.title, stateWords(item), a.time ?? "", a.lead && !/\blead\b/i.test(item.title) ? "lead" : "", a.bot?.name ?? "", item.expected ?? "", leaves ? OPENS_SESSION.toLowerCase() : ""].filter(Boolean).join(" · "));
    if (to.session && to.session === a.currentId) main.setAttribute("aria-current", "page");
    else main.removeAttribute("aria-current");
    main.onclick = () => a.openItem(item);
    if (more) {
      more.setAttribute("aria-label", `Actions for ${item.title}`);
      more.onclick = () => {
        listing++;
        if (a.menu) openMenu(more, itemMenu(item, a.menu, more, a.time), item.title);
      };
    }
  });
  updates.get(li)!(p, actions);
  return li;
}

/** The row's right click and a held finger open its ⋯'s menu, anchored there; a hold eats the click its release makes. */
function rowMenu(main: HTMLElement, more: HTMLElement): void {
  const hold = (): void => {
    eatNextClick();
    navigator.vibrate?.(10);
    more.click();
  };
  const endPress = onHold(main, hold, true);
  main.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    // Android's own hold arrives as a contextmenu too; the hold's menu is the one it gets.
    if (endPress()) hold();
    else if (more.getAttribute("aria-expanded") !== "true") more.click();
  });
}

const runsWord = (n: number): string => `${n} run${n === 1 ? "" : "s"}`;

/** A live item row's menu: its whole status line, read there on a phone that has no tooltip and opening its runs, then the
 *  item's conversation, Mark done, and Stop, offered while any of its runs runs or waits queued. */
function itemMenu(item: OpenItemPresentation, a: NonNullable<Actions["menu"]>, more: HTMLElement, time?: string): MenuItem[] {
  const live = liveRuns(item);
  const runs = !!(a.runs && a.openRun && item.tree?.runs);
  const hint = [time, runs ? "runs" : ""].filter(Boolean).join(" · ");
  return [
    { label: [item.statusLabel || RUNNING, stageOf(item)].filter(Boolean).join(" · "), status: item.status, ...(hint ? { hint } : {}),
      disabled: !runs, onSelect: () => void runsMenu(item, a, more) },
    { label: "Item view", hint: "its conversation", onSelect: () => { closeMenu(); a.view(item.problem); } },
    ...(a.markDone ? [{ label: "Mark done", ...(live ? { hint: `stops ${runsWord(live)}` } : {}), onSelect: () => { closeMenu(); a.markDone?.(item); } }] : []),
    ...(a.stop ? [{ label: "Stop\u2026", hint: live ? `${live} active` : "nothing active", disabled: !live, separatorBefore: true,
      onSelect: () => { closeMenu(); a.stop?.(item); } }] : []),
  ];
}

/** Which status line's pick the run list answers: a later pick or menu, or a closed one, drops an earlier read. */
let listing = 0;

/** The item's runs in the menu's place, a session's newest run a row — lead first, its sessions before a handoff so named,
 *  then its workers after a separator — each opening that session; a run with no session yet is read, not picked. Drawn at
 *  once, filled when the read lands. */
async function runsMenu(item: OpenItemPresentation, a: NonNullable<Actions["menu"]>, more: HTMLElement): Promise<void> {
  const asked = ++listing;
  const said = (label: string): MenuItem[] => [{ label, disabled: true, onSelect: () => {} }];
  openMenu(more, said("Loading runs…"), item.title);
  const got = await a.runs!(item);
  if (asked !== listing || more.getAttribute("aria-expanded") !== "true") return;
  if (!got.ok) return openMenu(more, said(got.error), item.title);
  openMenu(more, got.value.length ? got.value.map((r, i): MenuItem => ({
    label: r.name, glyph: isRunState(r.state) ? stateGlyph(r.state) : h("span", "w-3 flex-none"),
    hint: r.handedOff ? "handed off" : !r.worker && r.targetSessionId && item.tree?.lead ? `lead · ${r.state}` : r.state, separatorBefore: i > 0 && r.worker && !got.value[i - 1]!.worker,
    disabled: !r.targetSessionId, onSelect: () => { closeMenu(); a.openRun!(item, r); },
  })) : said("No runs"), item.title);
}

const isRunState = (state: string): state is TaskRunState => (TASK_RUN_STATES as readonly string[]).includes(state);

function moreButton(): HTMLElement {
  const b = h("button", "item-more flex h-8 w-8 flex-none items-center justify-center rounded-full text-neutral-500 hover:bg-neutral-200", icon(Ellipsis));
  b.setAttribute("type", "button");
  b.setAttribute("aria-haspopup", "menu");
  return b;
}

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

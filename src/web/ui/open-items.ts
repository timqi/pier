// The open-item row used by the sidebar, its lead in the bar and fixed command cards.

import { Ellipsis } from "lucide";
import { openItemDestination, openItemGroups, UNMATCHED_DONE } from "../../core/open-items.js";
import { waitsOnYou } from "../../core/reply.js";
import type { OpenItemPresentation, OpenItemsSnapshot, OpenItemTarget } from "../../core/types.js";
import { h, onHold } from "./dom.js";
import { icon } from "./icons.js";
import { closeMenu, openMenu, type MenuItem } from "./menu.js";
import { eatNextClick } from "./row-gestures.js";
import { topicColour } from "./topics.js";

interface Actions {
  openItem: (target: OpenItemTarget) => void;
  currentId?: string | null;
  grouped?: boolean;
  /** A live row's (the sidebar's), giving an item row its ⋯: the menu's Item view, Mark done — which stops its runs
   *  too — and Stop, the item's queued and running runs, a lead's with its workers. */
  menu?: { view: (problem: string) => void; markDone?: (item: OpenItemPresentation) => void; stop?: (item: OpenItemPresentation) => void };
  /** The sidebar's: the bot an item row belongs to, its chip in the bot's ramp. */
  tag?: { label: string; accent?: string; face: HTMLElement };
  /** An archived chain's row: unarchive it and open the item there. */
  reopen?: () => void;
}

/** The status in the tooltips and the `aria-label`: core's `statusLabel`, the row's own word, lowercased mid-sentence; it names no run in progress. */
const statusWord = (item: OpenItemPresentation): string => (item.statusLabel || "in progress").toLowerCase();

/** The status word, then the stage as worded: the tooltips'. */
export const stageLine = (item: OpenItemPresentation): string =>
  [statusWord(item), item.stage].filter(Boolean).join(" · ");

/** The stage as one short phrase, the row's line under its title: a wait's place and age leave
 *  (the tooltip keeps them) and the first clause stays, a question with its mark. */
export function stagePhrase(item: OpenItemPresentation): string {
  const parts = item.stage.split(" · ");
  while (waitsOnYou(item.status) && /^(?:in the design session|<1m|\d+[mhd])$/.test(parts[0] ?? "")) parts.shift();
  const rest = parts.join(" · ");
  const cut = /(?<=[?？!！])|[。；，;]|[.,](?=\s)/.exec(rest);
  return (cut?.index ? rest.slice(0, cut.index) : rest) || (item.waitsIn ? "in the design session" : "");
}

/** The one count of an item's runs wherever it is said — tooltips, Stop and Mark done: its tree's running and queued
 *  runs, what a Stop cancels. */
export const liveRuns = (item: OpenItemPresentation): number => (item.tree?.running ?? 0) + (item.tree?.queued ?? 0);

/** The status and that count in words: the dot's tooltip, the row's `aria-label`. */
const stateWords = (item: OpenItemPresentation): string =>
  [statusWord(item), liveRuns(item) ? `${liveRuns(item)} active` : ""].filter(Boolean).join(" · ");

/** A row's topic dot, the bar's lead's too: filled in the topic's colour, its state a still ring in the status colours —
 *  sky while a run is in flight, amber while it waits on you, red once its run failed with none left, none otherwise. */
export function paintDot(dot: HTMLElement, item: OpenItemPresentation): void {
  const state = waitsOnYou(item.status) ? "waiting"
    : liveRuns(item) || item.status === "running" || item.status === "queued" ? "active"
    : item.status === "stopped" ? "failed" : null;
  dot.classList.add("topic-dot");
  dot.style.background = item.key.startsWith("item:") ? topicColour(item.problem) : "var(--color-neutral-400)";
  if (state) dot.dataset.state = state;
  else delete dot.dataset.state;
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
  const dot = h("span", "open-item-dot h-2 w-2 flex-none rounded-full");
  const title = h("span", "open-item-title min-w-0 flex-1 text-sm text-neutral-900");
  const tag = chainChip();
  const word = h("span", "open-item-state flex-none font-medium");
  const phrase = h("span", "open-item-phrase min-w-0 text-neutral-600");
  const reopen = h("button", "open-item-reopen cursor-pointer text-xs text-indigo-700 hover:underline", "Open its bot");
  reopen.setAttribute("type", "button");
  const main = h("button", "session-open flex w-full min-w-0 items-start gap-2 text-left", dot,
    h("span", "open-item-text min-w-0 flex-1", h("span", "flex items-start gap-1.5", title, tag),
      h("span", "open-item-line flex min-w-0 items-baseline text-xs", word, phrase)));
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
    title.textContent = item.title;
    // A grouped card's `Waiting on you` head already says it, as IM's does.
    word.textContent = a.grouped && waitsOnYou(item.status) ? "" : item.statusLabel;
    word.dataset.status = item.status;
    phrase.textContent = stagePhrase(item);
    const to = openItemDestination(item);
    const leaves = !!to.session && to.session !== a.currentId;
    // The title, the status word and the stage's phrase; the head's full wording, the usual time, the metadata, the age and the
    // whole run tree stay one hover away.
    const full = [item.title !== item.problem ? item.problem : item.runName ?? "", [stageLine(item), item.expected ?? ""].filter(Boolean).join(" · "),
      [item.age, ...item.metadata, item.tree && treeWords(item)].filter(Boolean).join(" · "), leaves ? OPENS_SESSION : ""];
    if (full.some(Boolean)) main.title = full.filter(Boolean).join("\n");
    else main.removeAttribute("title");
    tag.replaceChildren(...(a.tag ? [a.tag.face, h("span", "open-item-chain-name", a.tag.label)] : []));
    if (a.tag?.accent) tag.dataset.accent = a.tag.accent;
    else delete tag.dataset.accent;
    tag.classList.toggle("hidden", !a.tag);
    // In the row only when it has somewhere to go: a row is one control otherwise.
    if (!a.reopen) reopen.remove();
    else if (reopen.parentElement !== column) column.append(reopen);
    reopen.onclick = a.reopen ?? null;
    paintDot(dot, item);
    dot.title = a.grouped ? statusWord(item) : stateWords(item);
    main.setAttribute("aria-label", [item.title, stateWords(item), item.expected ?? "", leaves ? OPENS_SESSION.toLowerCase() : ""].filter(Boolean).join(" · "));
    if (to.session && to.session === a.currentId) main.setAttribute("aria-current", "page");
    else main.removeAttribute("aria-current");
    main.onclick = () => a.openItem(item);
    if (more) {
      more.setAttribute("aria-label", `Actions for ${item.title}`);
      more.onclick = () => a.menu && openMenu(more, itemMenu(item, a.menu), item.title);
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

/** A live item row's menu: the item's conversation, Mark done, and Stop, offered while any of its runs runs or waits queued. */
function itemMenu(item: OpenItemPresentation, a: NonNullable<Actions["menu"]>): MenuItem[] {
  const live = liveRuns(item);
  return [
    { label: "Item view", hint: "its conversation", onSelect: () => { closeMenu(); a.view(item.problem); } },
    ...(a.markDone ? [{ label: "Mark done", ...(live ? { hint: `stops ${runsWord(live)}` } : {}), onSelect: () => { closeMenu(); a.markDone?.(item); } }] : []),
    ...(a.stop ? [{ label: "Stop\u2026", hint: live ? `${live} active` : "nothing active", disabled: !live, separatorBefore: true,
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

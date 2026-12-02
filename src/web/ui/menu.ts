// Anchored popover: one open at a time — a menu anchored inside a panel marked
// `data-holds-menus` (the status panel) opens over it, the only nesting; any
// other replaces the open one — closed by outside pointerdown, focus or wheel,
// Esc, a scroll that moves the anchor, or resize. Used by the session context menu,
// the model picker and the status panel's item menus.

import { Check, X } from "lucide";
import { icon } from "./icons.js";
import { h } from "./dom.js";

export interface MenuItem {
  label: string;
  hint?: string; // right-aligned secondary text
  /** A keyboard shortcut's label, in the hint's place; hidden on a coarse pointer. */
  chord?: string;
  checked?: boolean;
  separatorBefore?: boolean;
  /** Shown, not offered; the hint says why. Skipped by the arrow keys. */
  disabled?: boolean;
  onSelect: () => void;
}

let panel: HTMLElement | null = null;
let trigger: HTMLElement | null = null;
let backdrop: HTMLElement | null = null;
/** The panels under the open one, each holding the anchor of the one above it. */
const below: { panel: HTMLElement; trigger: HTMLElement | null; backdrop: HTMLElement | null }[] = [];

function onOutside(ev: Event): void {
  // A trigger that declares its popup toggles it on click; closing here on the
  // press (or the focus it moves) would let that click reopen it.
  const toggles = (): boolean => ev.type !== "wheel" && !!trigger?.hasAttribute("aria-haspopup") && trigger.contains(ev.target as Node);
  // A press in a panel below, or on its trigger, closes only the ones above it.
  while (panel && !toggles() && !panel.contains(ev.target as Node) && ev.target !== backdrop) closeMenu();
}

const closeAll = (): void => { while (panel) closeMenu(); };

// Arrows, readline's ⌃P/⌃N, and ⌃J/⌃K because ⌃N is a reserved chord in
// Chrome and Firefox (new window, no `preventDefault` can stop it). Bare Ctrl
// only: ⌃⇧N is the incognito window.
const ARROW_STEP: Record<string, number | undefined> = { ArrowDown: 1, ArrowUp: -1 };
const CTRL_STEP: Record<string, number | undefined> = { n: 1, j: 1, p: -1, k: -1 };

/** Which way this keypress walks a list, if it does. Shared with the composer's
 *  command list, so the menu and the composer answer to the same keys. */
export function listStep(ev: KeyboardEvent): number | undefined {
  if (ev.altKey || ev.metaKey || ev.shiftKey || !ev.key) return undefined; // no `key`: synthetic event
  return ev.ctrlKey ? CTRL_STEP[ev.key.toLowerCase()] : ARROW_STEP[ev.key];
}

/** From outside the list the first step lands on the near end. False when
 *  there is nothing to walk, so the caller can leave the key alone. */
export function walkRows(list: HTMLElement, to: number | "first" | "last"): boolean {
  const rows = [...list.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  if (!rows.length) return false;
  const index = rows.indexOf(document.activeElement as HTMLButtonElement);
  const next = to === "first" ? 0 : to === "last" ? rows.length - 1
    : index < 0 ? (to > 0 ? 0 : rows.length - 1)
    : (index + to + rows.length) % rows.length;
  rows[next]?.focus();
  return true;
}

const GRID_STEP: Record<string, [number, number] | undefined> = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };

/** A list laid out as a grid (`data-grid`) takes the bare arrows two ways: ←→
 *  along the row, ↑↓ to the nearest column a row away, stopping at the edges.
 *  ←→ outside it stay the caret's. False when the key is not the grid's. */
export function walkGrid(list: HTMLElement, ev: KeyboardEvent): boolean {
  const step = GRID_STEP[ev.key];
  if (!("grid" in list.dataset) || !step || ev.altKey || ev.metaKey || ev.shiftKey || ev.ctrlKey) return false;
  const [dr, dc] = step;
  const cells = [...list.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const index = cells.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return dr !== 0 && walkRows(list, dr);
  // Rows as laid out: a cell whose top differs from the one before it opens a row.
  const rows: HTMLButtonElement[][] = [];
  cells.forEach((cell, i) => {
    if (i === 0 || cell.offsetTop !== cells[i - 1]!.offsetTop) rows.push([]);
    rows.at(-1)!.push(cell);
  });
  const r = rows.findIndex((row) => row.includes(cells[index]!));
  const col = rows[r]!.indexOf(cells[index]!);
  const row = rows[r + dr];
  row?.[Math.max(0, Math.min(col + dc, row.length - 1))]?.focus();
  return true;
}

/** A menu is all list; any other panel says which part of it is one
 *  (`data-list`). Handled here rather than by the panel's own content, because
 *  the keys have to walk from wherever the focus sits — the path line above
 *  the tree, or nothing at all. Home/End are the list's only in a menu: a
 *  panel with a text field owes them to the caret. */
function listIn(p: HTMLElement): { rows: HTMLElement; ends: boolean } | null {
  if (p.dataset.menu === "true") return { rows: p, ends: true };
  const rows = p.querySelector<HTMLElement>("[data-list]");
  return rows ? { rows, ends: false } : null;
}

function onKey(ev: KeyboardEvent): void {
  const walk = panel ? listIn(panel) : null;
  if (walk) {
    const end = walk.ends ? (ev.key === "Home" ? "first" : ev.key === "End" ? "last" : undefined) : undefined;
    const to = end ?? listStep(ev);
    if (walkGrid(walk.rows, ev) || (to !== undefined && walkRows(walk.rows, to))) {
      ev.preventDefault();
      return;
    }
  }
  // An IME's Esc cancels its composition; a field that owns its Esc (Rename's) answers it itself.
  if (ev.key !== "Escape" || ev.isComposing || (ev.target as HTMLElement | null)?.dataset?.ownEscape !== undefined) return;
  // The topmost overlay consumes Escape: a panel anchored inside a modal
  // <dialog> must not dismiss the dialog underneath it on the way out.
  ev.preventDefault();
  ev.stopPropagation();
  closeMenu();
}

/** Only a scroller holding the anchor moves it away from the panel. `scroll`
 *  also fires for the page's own writes (the transcript pinning a new reply),
 *  so the user's scrolling elsewhere is read from `wheel`, never from here. */
function onScroll(ev: Event): void {
  if (trigger && (ev.target as Node).contains(trigger)) closeMenu();
}

/** Closes the open panel, the one under it, if any, open again. */
export function closeMenu(): void {
  if (!panel) return;
  const [closing, opener] = [panel, trigger];
  backdrop?.remove();
  const under = below.pop();
  // Restored before the focus moves: its focusin is judged against the panel left open.
  ({ panel, trigger, backdrop } = under ?? { panel: null, trigger: null, backdrop: null });
  if (!under) {
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("focusin", onOutside, true);
    document.removeEventListener("wheel", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", closeAll);
  }
  if (closing.contains(document.activeElement)) opener?.focus({ preventScroll: true });
  opener?.removeAttribute("aria-expanded");
  closing.inert = true;
  closing.dataset.closing = "";
  // Pending transitions include an interrupted entrance. Cancellation still
  // removes only this panel, never a replacement opened while it fades out.
  void Promise.allSettled(closing.getAnimations().map((animation) => animation.finished))
    .then(() => closing.remove());
}

/** Follow-up panels keep the prior position if a list re-render removed their anchor. */
let placed: { anchor: HTMLElement; top: number; left: number } | null = null;

/** Under the anchor, or where the panel this one replaces already sat when the
 *  anchor is no longer laid out. */
function anchorBox(anchor: HTMLElement): { top: number; left: number } {
  const r = anchor.getBoundingClientRect();
  const under = { top: r.bottom + 4, left: r.left };
  if (r.width || r.height) return under;
  return placed?.anchor === anchor ? { top: placed.top, left: placed.left } : under;
}

/** A narrow screen has no room beside the anchor and thumbs reach the bottom,
 *  so the panel becomes a sheet there — anchoring below is a desktop idea, and
 *  a sheet's rows are sized for a fingertip rather than a cursor. */
const isSheet = (): boolean => window.innerWidth < 640;

/** A sheet's head (06 §Menus): what it is for, and a close control a thumb reaches. */
function sheetHead(title: string, closeLabel: string): HTMLElement {
  const close = h("button", "icon-btn h-11 w-11", icon(X));
  close.setAttribute("aria-label", closeLabel);
  close.onclick = closeMenu;
  return h("div", "flex items-center gap-3 border-b border-neutral-200 px-3 pb-1 mb-1",
    h("span", "min-w-0 flex-1 truncate text-sm font-medium text-neutral-500", title), close);
}

/** Float arbitrary content under an anchor, clamped to the viewport. Returns
 *  the floated panel, for a caller that must know when the pointer leaves it.
 *  `title` heads the panel when it is a sheet, beside its close control. */
export function openPanel(anchor: HTMLElement, content: HTMLElement, title?: string, closeLabel = `Close ${title}`): HTMLElement {
  while (panel && !("holdsMenus" in panel.dataset && panel.contains(anchor))) closeMenu();
  if (panel) below.push({ panel, trigger, backdrop });
  // Replacing a menu is one surface changing content, not stacked exits.
  document.querySelectorAll(".popover[data-closing]").forEach((el) => el.remove());
  const sheet = isSheet();
  panel = h(
    "div",
    `popover fixed z-50 border border-(--line) p-2 font-sans leading-6 ${
      sheet
        ? "rounded-[10px] inset-x-2 bottom-2 max-h-[70dvh] overflow-y-auto pb-[calc(0.25rem+env(safe-area-inset-bottom))] text-[16px]"
        : "rounded-[10px] min-w-60 max-w-[min(42rem,calc(100vw-1rem))] max-h-[calc(100dvh-1rem)] overflow-y-auto text-[15px]"
    }`,
  );
  panel.dataset.presentation = sheet ? "sheet" : "popover";
  if (sheet && title) panel.append(sheetHead(title, closeLabel));
  panel.append(content);
  // A modal <dialog> paints in the top layer, above anything in the document —
  // so a panel anchored inside one has to live in that dialog, not on body,
  // or no z-index can bring it in front.
  const host = anchor.closest("dialog[open]") ?? document.body;
  if (sheet) {
    backdrop = h("div", "fixed inset-0 z-50 bg-black/15");
    backdrop.onclick = (ev) => {
      ev.stopPropagation();
      closeMenu();
    };
    host.append(backdrop);
  }
  host.append(panel);
  if (!sheet) {
    // Remembered before the clamp: it is where the panel was *meant* to go, and
    // the next panel is a different size with a clamp of its own.
    const box = anchorBox(anchor);
    placed = { anchor, ...box };
    panel.style.top = `${Math.max(8, Math.min(box.top, window.innerHeight - panel.offsetHeight - 8))}px`;
    panel.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - panel.offsetWidth - 8))}px`;
  }
  trigger = anchor;
  trigger.setAttribute("aria-expanded", "true");
  panel.tabIndex = -1;
  // The content's first live control, not the head's close: a disabled one takes no focus.
  (content.querySelector<HTMLElement>("button:not(:disabled), input, select, [tabindex='0']") ?? panel).focus({ preventScroll: true });
  // Safe to bind now: the pointerdown that opened this already fired.
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("focusin", onOutside, true);
  document.addEventListener("wheel", onOutside, { capture: true, passive: true });
  document.addEventListener("keydown", onKey, true);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", closeAll);
  return panel;
}

function menuItem(item: MenuItem): HTMLElement {
  const row = h(
    "button",
    `flex w-full cursor-pointer items-center gap-2 rounded-md px-3 text-left transition-colors hover:bg-indigo-50 hover:text-indigo-700 active:bg-indigo-100 ${
      isSheet() ? "min-h-12 py-3" : "min-h-10 py-2 pointer-coarse:min-h-11"
    }`,
    ...(item.checked === undefined ? [] : [icon(Check, `h-3 w-3 text-indigo-600 ${item.checked ? "" : "invisible"}`)]),
    h("span", "min-w-0 truncate", item.label),
  );
  const hintText = item.hint ?? item.chord;
  if (hintText) {
    const hint = h("span", "ml-auto max-w-28 shrink-[999] truncate text-[13px] text-neutral-500", hintText);
    hint.title = hintText;
    if (!item.hint) hint.classList.add("menu-chord");
    row.append(hint);
  }
  if (item.disabled) {
    (row as HTMLButtonElement).disabled = true;
    row.classList.add("cursor-default", "text-neutral-400", "hover:bg-transparent", "hover:text-neutral-400");
  }
  row.onclick = () => item.onSelect();
  return row;
}

/** A list of actions; call from a click handler with the trigger element. */
export function openMenu(anchor: HTMLElement, items: MenuItem[], title?: string): void {
  const content = h("div", "");
  for (const item of items) {
    if (item.separatorBefore) content.append(h("hr", "my-2 border-neutral-200"));
    content.append(menuItem(item));
  }
  openPanel(anchor, content, title, "Close menu");
  if (panel) {
    panel.dataset.menu = "true";
    panel.setAttribute("aria-label", title ? `Actions for ${title}` : "Actions");
    panel.setAttribute("role", "group");
  }
}

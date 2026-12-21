// A status row's hover card: everything the row leaves out, in the popover's material beside the row, for a fine pointer's
// rest, the keyboard's focus or a held finger. The row's `aria-label` says the same to a screen reader, so the card is hidden from it.

import { h, onHold } from "./dom.js";
import { eatNextClick } from "./row-gestures.js";

/** What a row's card shows: the whole title, the status line in its word's colour with the row's time, then the row's
 *  bot and lead (`who`) and the rest. */
export interface RowCard { title: string; status: string; state: string; time?: string; who?: string; lines: string[] }

const cards = new WeakMap<HTMLElement, () => RowCard>();
const SHOW_MS = 450;
const GAP = 8;
let card: HTMLElement | null = null;
let shownFor: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
/** Rows a finger is pressing: their `contextmenu`, Android's own hold, is the card's, not the platform's or the row's menu. */
const pressed = new WeakSet<HTMLElement>();

/** The card `row` would show now; the tests' read of it. */
export const rowCard = (row: HTMLElement): RowCard | undefined => cards.get(row)?.();

/** Whether `ev` on `row` is a finger's hold, the card's to answer; a mouse's right click is not. */
export const touchHold = (row: HTMLElement, ev: Event): boolean =>
  (ev as PointerEvent).pointerType === "touch" || pressed.has(row) || (shownFor === row && !!card?.hasAttribute("data-held"));

/** Gives `row` its card, read from `read` each time it opens; a second call only replaces what it reads. */
export function hoverCard(row: HTMLElement, read: () => RowCard): void {
  const had = cards.has(row);
  cards.set(row, read);
  if (shownFor === row) show(row, card!.hasAttribute("data-held"));
  if (had) return;
  row.addEventListener("pointerenter", (ev) => {
    if ((ev as PointerEvent).pointerType !== "mouse") return;
    clearTimeout(timer);
    timer = setTimeout(() => show(row), SHOW_MS);
  });
  row.addEventListener("focus", () => { if (row.matches(":focus-visible")) show(row); });
  for (const ends of ["pointerleave", "pointerdown", "pointerup", "pointercancel", "blur", "keydown"]) row.addEventListener(ends, hide);
  // The finger's hold shows it until the finger lifts; the release's click is eaten, so a tap still opens the row.
  const held = (): void => {
    eatNextClick();
    navigator.vibrate?.(10);
    show(row, true);
  };
  const endPress = onHold(row, held, true);
  row.addEventListener("pointerdown", (ev) => { if ((ev as PointerEvent).pointerType === "touch") pressed.add(row); });
  for (const ends of ["pointerup", "pointercancel"]) row.addEventListener(ends, () => pressed.delete(row));
  row.addEventListener("contextmenu", (ev) => {
    if (!touchHold(row, ev)) return;
    ev.preventDefault();
    if (endPress()) held();
  });
}

function show(row: HTMLElement, held = false): void {
  const read = cards.get(row);
  if (!read || !row.isConnected) return hide();
  const c = read();
  card ??= h("div", "row-card popover fixed z-50 rounded-[10px] border border-(--line) px-3 py-2 font-sans text-[13px] leading-5");
  card.setAttribute("aria-hidden", "true");
  card.toggleAttribute("data-held", held);
  const status = h("p", "row-card-status flex gap-3", h("span", "menu-status min-w-0 flex-1", c.status));
  status.firstElementChild!.setAttribute("data-status", c.state);
  if (c.time) status.append(h("span", "flex-none tabular-nums text-neutral-500", c.time));
  card.replaceChildren(h("p", "row-card-title font-medium text-neutral-900", c.title), status,
    ...[c.who ?? "", ...c.lines].filter(Boolean).map((l) => h("p", "text-neutral-500", l)));
  shownFor = row;
  if (!card.isConnected) {
    document.body.append(card);
    window.addEventListener("scroll", hide, { capture: true, once: true });
  }
  place(row.getBoundingClientRect(), card);
}

/** Right of the row's sidebar where it fits, else under the row or over it; held inside the window. */
function place(at: DOMRect, el: HTMLElement): void {
  const box = el.getBoundingClientRect();
  const right = at.right + GAP + box.width <= window.innerWidth - GAP;
  const left = right ? at.right + GAP : Math.min(at.left, window.innerWidth - GAP - box.width);
  const under = at.bottom + GAP + box.height <= window.innerHeight - GAP;
  const top = right ? at.top : under ? at.bottom + GAP : at.top - GAP - box.height;
  el.style.left = `${Math.max(GAP, left)}px`;
  el.style.top = `${Math.max(GAP, Math.min(top, window.innerHeight - GAP - box.height))}px`;
}

function hide(): void {
  clearTimeout(timer);
  card?.remove();
  shownFor = null;
}

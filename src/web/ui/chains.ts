// The sidebar: the bot grid (docs/plans/40-ui-refresh.md §1) over the open items,
// docked as the wide screen's left rail and a drawer over a scrim below it.

import { failure, sendJson } from "./api.js";
import { $, h, HOLD_SLOP, onHold } from "./dom.js";
import { input, field as labelled, swatches, textInput } from "./form.js";
import { closeMenu, listStep, openMenu, openPanel, walkGrid, walkRows, type MenuItem } from "./menu.js";
import { EDGE, eatNextClick, SWIPE_AT } from "./row-gestures.js";
import { chord, chordLabel, hint, modalOpen } from "./shortcut.js";
import { openCharter } from "./charter.js";
import type { ChainInfo, ChainList } from "../types.js";

/** Everything the list needs from the orchestrator (main.ts). */
interface ChainsDeps {
  /** `GET /api/chains`; null before it answers. */
  list: () => ChainList | null;
  /** The chain the conversation pane shows. */
  current: () => string | null;
  /** Navigate to a chain's conversation, `#/chain/<id>`. */
  go: (id: string) => void;
  /** Re-read the list now rather than on the `chains-changed` that follows. */
  refresh: () => void;
  /** The bar's title, the sidebar's way in while it is not docked. */
  anchor: () => HTMLElement;
  /** The docked sidebar came on or went off screen: the bar's title changes shape (session-header.ts). */
  docked: () => void;
  /** An item open in the chain is running, as the open items say. */
  running: (id: string) => boolean;
  /** The sidebar came on screen: the drawer opened, or ⌘B showed the docked rail again. */
  shown: () => void;
}

let deps: ChainsDeps;

const rail = $("#chain-rail");
/** The rail's bot section; its items sections are drawer.ts's (`renderDrawer`). */
const railChains = $("#rail-chains");
const scrim = $("#rail-scrim");
/** The bar's sidebar button, hidden below 48rem (style.css); its hover card teaches ⌘B. */
const toggle = $<HTMLButtonElement>("#sidebar-toggle");
const SIDEBAR_KEY = "b";
/** `off` while ⌘B has hidden the docked rail; absent is shown, the default. */
const RAIL = "pier.rail";
/** Where the reading column and the sidebar both fit: `--read-w` 46rem + two
 *  `--col-pad` of 1rem + the 16rem rail. A media query reads no custom property,
 *  so style.css carries the same number; change the three together. */
const DOCKED = "(width >= 64rem)";
/** While the drawer is open: what opened it, which the focus returns to, and what it made inert. */
let opened: { opener: HTMLElement | null; held: HTMLElement[] } | null = null;

// A grid with a focused field is not redrawn under it.
let renaming: { id: string; value: string; error?: string } | null = null;
/** A refused archive, said under the grid it was asked from. */
let notice: string | null = null;
/** The open Appearance panel's preview, repainted as the list changes under it. */
let appearance: { id: string; preview: HTMLElement } | null = null;

const active = (): ChainInfo[] => deps.list()?.chains.filter((c) => c.archivedAt === undefined) ?? [];
const byId = (id: string | undefined): ChainInfo | undefined => deps.list()?.chains.find((c) => c.id === id);

/** Every chain, archived included, for the Console's Bots tab (bots.ts); null before the list is read. */
export const allChains = (): ChainInfo[] | null => deps.list()?.chains ?? null;
/** Told of every list render, so the Bots tab repaints with the grid. */
let rendered: () => void = () => {};
export const onChainsRendered = (fn: typeof rendered): void => {
  rendered = fn;
};

const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
/** The name's first grapheme, capitalised: `Pier dev` → `P`, `审计` → `审`. */
const initial = (name: string): string =>
  ((segmenter ? segmenter.segment(name.trim())[Symbol.iterator]().next().value?.segment : [...name.trim()][0]) ?? "").toUpperCase();
const EMOJI = /\p{Extended_Pictographic}/u;

/** A bot's face: its glyph, else its name's first letter capitalised, on its ramp's
 *  600 in white, an emoji on the ramp's 100. The size is the place's (style.css). */
export function botFace(c: Pick<ChainInfo, "name" | "glyph"> & { accent?: string | undefined }): HTMLElement {
  const glyph = c.glyph ?? initial(c.name);
  const emoji = EMOJI.test(glyph);
  // A lone code point such as ⚓ may draw from a text font, monochrome; VS16 asks for its emoji form.
  const face = h("span", "bot-face", emoji && [...glyph].length === 1 ? `${glyph}\uFE0F` : glyph);
  if (c.accent) face.dataset.accent = c.accent;
  face.toggleAttribute("data-emoji", emoji);
  face.setAttribute("aria-hidden", "true");
  return face;
}

/** Top right what waits on you — the count, else an unread dot; bottom right a
 *  still sky dot while it replies, a ring while an item of it runs. */
const corners = (c: ChainInfo): [string, string] => [
  c.waiting > 0 ? "bot-count" : c.unread ? "bot-unread" : "",
  c.head?.state === "streaming" ? "bot-replying" : deps.running(c.id) ? "bot-running" : "",
];
const WORDS: Record<string, string> = { "bot-unread": "unread", "bot-replying": "replying", "bot-running": "an item running" };

/** Each bot's corners as last rendered, and the `<id> <badge>`s the current render
 *  saw appear: only those pulse, so a redraw, a switch or a reopened sidebar does not. */
const seen = new Map<string, [string, string]>();
const entering = new Set<string>();

function badges(c: ChainInfo): { marks: HTMLElement[]; words: string[] } {
  const marks: HTMLElement[] = [];
  const words: string[] = [];
  for (const kind of corners(c).filter(Boolean)) {
    const mark = h("span", `bot-badge ${kind}`, ...(kind === "bot-count" ? [String(c.waiting)] : []));
    mark.toggleAttribute("data-enter", entering.has(`${c.id} ${kind}`));
    marks.push(mark);
    words.push(WORDS[kind] ?? `${c.waiting} waiting`);
  }
  return { marks, words };
}

/** A corner pulses when it lights from empty, or the bottom one swaps ring and dot;
 *  a count going 1 → 2 or unread → count does not. A bot's first render never does. */
function noteCorners(): void {
  entering.clear();
  for (const c of active()) {
    const [top, bottom] = corners(c);
    const was = seen.get(c.id);
    if (was && top && !was[0]) entering.add(`${c.id} ${top}`);
    if (was && bottom && bottom !== was[1]) entering.add(`${c.id} ${bottom}`);
    seen.set(c.id, [top, bottom]);
  }
}

function paintSlot(slot: HTMLElement, c: ChainInfo): void {
  const { marks, words } = badges(c);
  slot.dataset.accent = c.accent;
  slot.replaceChildren(h("span", "bot-avatar", botFace(c), ...marks), h("span", "bot-name", c.name));
  slot.title = c.name;
  slot.setAttribute("aria-label", [c.name, ...words].join(" · "));
  if (c.id === deps.current()) slot.setAttribute("aria-current", "page");
  else slot.removeAttribute("aria-current");
}

/** A slot kept across redraws by its bot: an open menu stays anchored to it, a hold in flight keeps its timer. */
const slots = new Map<string, HTMLElement>();

function slotOf(c: ChainInfo): HTMLElement {
  let slot = slots.get(c.id);
  if (!slot) {
    slot = h("button", "bot-slot");
    slot.setAttribute("type", "button");
    slot.dataset.chain = c.id;
    wireSlot(slot);
    slots.set(c.id, slot);
  }
  paintSlot(slot, c);
  return slot;
}

/** Click picks; right click, the keyboard's menu key and a held finger open its menu. */
function wireSlot(slot: HTMLElement): void {
  const menu = (): void => {
    const c = byId(slot.dataset.chain);
    if (c) openMenu(slot, botMenu(c, slot), c.name);
  };
  const hold = (): void => {
    eatNextClick();
    navigator.vibrate?.(10);
    menu();
  };
  const endPress = onHold(slot, hold, true);
  slot.onclick = () => { if (slot.dataset.chain) choose(slot.dataset.chain); };
  slot.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    // Android's own hold arrives as a contextmenu too; the hold's menu is the one it gets.
    if (endPress()) hold();
    else if (slot.getAttribute("aria-expanded") !== "true") menu();
  });
}

/** A slot's menu; the Bots tab (bots.ts) offers the same as buttons. */
function botMenu(c: ChainInfo, anchor: HTMLElement): MenuItem[] {
  return [
    { label: "Rename…", onSelect: () => { closeMenu(); renaming = { id: c.id, value: c.name }; draw(true); focusField(); } },
    { label: "Appearance…", onSelect: () => openAppearance(c, anchor) },
    { label: "Charter…", onSelect: () => { closeMenu(); openCharter(c); } },
    { label: "Archive", onSelect: () => { closeMenu(); void archiveSlot(c); } },
  ];
}

/** Rename's field, under the grid or in a Bots tab row: ↵ saves, Esc cancels. */
export function nameField(value: string, label: string, save: (v: string) => void, edit: (v: string) => void, cancel: () => void): HTMLElement {
  const input = textInput(value, "Name", edit);
  input.maxLength = 40;
  input.setAttribute("aria-label", label);
  input.onkeydown = (ev) => {
    if (ev.isComposing) return;
    if (ev.key === "Enter" && input.value.trim()) { ev.preventDefault(); save(input.value.trim()); }
    // The field's own Esc: the sidebar or Settings around it stays open.
    if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cancel(); }
  };
  return labelled("Name", input);
}

const error = (text: string): HTMLElement => h("p", "px-2 pt-1 text-xs text-red-600", text);

/** The grid: active bots by creation, Rename's field under them. */
function fill(): void {
  const grid = h("div", "bot-grid", ...active().map(slotOf));
  grid.dataset.list = ""; // the arrows' walk (`initChains`), two ways (menu.ts `walkGrid`)
  grid.dataset.grid = "";
  const parts: HTMLElement[] = [grid];
  const r = renaming;
  const named = byId(r?.id);
  if (r && named) {
    parts.push(h("div", "px-2 pt-2",
      // Forced: the focus is still in the field, which an unforced draw leaves alone.
      nameField(r.value, `Rename ${named.name}`, (name) => void rename(named, name), (v) => { r.value = v; }, () => closeField(named.id)),
      ...(r.error ? [error(r.error)] : [])));
  }
  if (notice) parts.push(error(notice));
  railChains.replaceChildren(...parts);
}

const typing = (): boolean => railChains.contains(document.activeElement) && document.activeElement?.localName === "input";

/** `force` redraws a grid holding a field too, keeping the focus where it was by slot. */
function draw(force = false): void {
  if (!force && typing()) return;
  const at = railChains.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.chain : undefined;
  fill();
  if (at) slots.get(at)?.focus({ preventScroll: true });
}

/** The list changed, or which chain is current did; the rail coming on or going off
 *  (the list read, ⌘B) changes the bar title's shape, so it is told here, the one place that flips. */
export function renderChains(): void {
  const was = sidebarDocked();
  rail.toggleAttribute("data-on", deps.list() !== null && localStorage.getItem(RAIL) !== "off");
  noteCorners();
  draw();
  entering.clear();
  const shownFace = appearance?.preview.isConnected ? byId(appearance.id) : undefined;
  if (shownFace) appearance?.preview.replaceChildren(botFace(shownFace));
  rendered();
  paintToggle();
  if (sidebarDocked() !== was) deps.docked();
}

/** The button says whether the sidebar is on screen, docked or as the drawer. */
function paintToggle(): void {
  toggle.disabled = !sidebarReady();
  toggle.setAttribute("aria-expanded", String(sidebarDocked() || opened !== null));
}

/** The sidebar is on screen beside the column, so the chain list needs no
 *  other way in: the bar's title is a plain heading while this holds. */
export const sidebarDocked = (): boolean => rail.hasAttribute("data-on") && window.matchMedia(DOCKED).matches;

/** The list is read, so `openSidebar` opens it: until then the bar's lead is disabled (drawer.ts). */
export const sidebarReady = (): boolean => deps?.list() != null;

/** ⌘B and the bar's button: one action for "the sidebar" — the docked rail
 *  where it is laid out (its choice kept in `pier.rail`), the drawer below
 *  64rem. Nothing before the list is read. */
function toggleSidebar(opener = document.activeElement): void {
  closeMenu(); // a slot's is anchored in what this hides
  if (!deps.list()) return;
  if (!window.matchMedia(DOCKED).matches) return opened ? closeSidebar() : openSidebar(opener);
  // Focus on the surface this takes away goes to the list's other way in: the title, or the rail's current row.
  const held = rail.contains(document.activeElement) || deps.anchor() === document.activeElement;
  if (localStorage.getItem(RAIL) === "off") localStorage.removeItem(RAIL);
  else localStorage.setItem(RAIL, "off");
  renderChains();
  if (sidebarDocked()) deps.shown();
  if (held) (sidebarDocked() ? rail.querySelector<HTMLElement>("[aria-current]") : deps.anchor())?.focus();
}

/** Rename's field, opened from a slot: the sidebar comes on screen to hold it. */
const focusField = (): void => openSidebar(null, () => railChains.querySelector("input"));

/** Rename's field gone, saved or cancelled: the focus it held goes back to its bot's slot, not to the page. */
function closeField(id: string): void {
  renaming = null;
  draw(true);
  slots.get(id)?.focus({ preventScroll: true });
}

/** The current bot too: from Settings or an item view, its slot is the way back to the conversation. */
function choose(id: string): void {
  closeMenu();
  closeSidebar();
  deps.go(id);
}

/** The sidebar on screen with the focus on `to` (the current slot by default): from 64rem the docked rail,
 *  shown again if ⌘B hid it; below, the drawer over its scrim, a modal until it closes — the rest of `main` inert.
 *  Nothing before the list is read. */
export function openSidebar(opener: Element | null, to = (): HTMLElement | null => railChains.querySelector("[aria-current]")): void {
  if (!deps.list()) return;
  if (window.matchMedia(DOCKED).matches) {
    if (localStorage.getItem(RAIL) === "off") {
      localStorage.removeItem(RAIL);
      renderChains();
      deps.shown();
    }
    return to()?.focus({ preventScroll: true });
  }
  if (!opened) {
    const held = [...rail.parentElement!.children].filter((el): el is HTMLElement => el !== rail && el !== scrim && !(el as HTMLElement).inert);
    for (const el of held) el.inert = true;
    // Nothing to go back to when the focus was nowhere, or in the rail this hides once it closes.
    opened = { opener: opener === document.body || rail.contains(opener) ? null : (opener as HTMLElement | null), held };
    notice = null;
    rail.setAttribute("data-open", "");
    rail.setAttribute("role", "dialog");
    rail.setAttribute("aria-modal", "true");
    scrim.hidden = false;
    if (opener?.getAttribute("aria-controls") === rail.id) opener.setAttribute("aria-expanded", "true");
    paintToggle();
    deps.shown();
  }
  (to() ?? rail.querySelector<HTMLElement>("button"))?.focus({ preventScroll: true });
}

/** The drawer closed, the page live again and the focus back on what opened it; nothing while it is shut. */
export function closeSidebar(): void {
  if (!opened) return;
  const { opener, held } = opened;
  opened = null;
  for (const el of held) el.inert = false;
  rail.removeAttribute("data-open");
  rail.removeAttribute("role");
  rail.removeAttribute("aria-modal");
  scrim.hidden = true;
  if (opener?.getAttribute("aria-controls") === rail.id) opener.removeAttribute("aria-expanded");
  paintToggle();
  // Picked or dismissed, the focus left in the drawer goes back; the title may have been redrawn meanwhile.
  if (rail.contains(document.activeElement) || document.activeElement === document.body)
    (opener?.isConnected ? opener : deps.anchor()).focus({ preventScroll: true });
}

/** Appearance…: the face, its letter or emoji and its colour, each change written at
 *  once; the preview and the grid follow the list the change event re-reads. */
export function openAppearance(c: ChainInfo, anchor: HTMLElement): void {
  const preview = h("span", "flex");
  appearance = { id: c.id, preview };
  preview.append(botFace(c));
  const said = h("p", "text-[12px] text-red-600");
  said.setAttribute("role", "alert");
  const write = async (body: { accent?: string; glyph?: string | null }): Promise<boolean> => {
    said.textContent = "";
    const why = await patch(c.id, body, "Could not change the bot");
    said.textContent = why ?? "";
    return why === null;
  };
  // The server judges "one grapheme"; a refusal stays said until the next keystroke.
  // An IME's composition is not a pick: its end is.
  const glyph = input(c.glyph ?? "");
  glyph.placeholder = initial(c.name);
  const save = (): void => void write({ glyph: glyph.value.trim() || null });
  glyph.oninput = (ev) => { if (!(ev as InputEvent).isComposing) save(); };
  glyph.addEventListener("compositionend", save);
  glyph.setAttribute("aria-label", "Letter or emoji");
  const colours = h("div", "");
  const paintColours = (accent: string): void => {
    colours.replaceChildren(swatches(Object.entries(deps.list()?.accents ?? {}), accent, (picked) => void write({ accent: picked }).then((ok) => {
      if (!ok) paintColours(byId(c.id)?.accent ?? accent);
    })));
  };
  paintColours(c.accent);
  const content = h("div", "flex w-80 max-w-full flex-col gap-4 p-2",
    h("div", "flex items-center gap-3", preview, h("span", "min-w-0 truncate text-sm font-medium text-neutral-900", c.name)),
    labelled("Letter or emoji", glyph, { hint: "Empty for the name's first letter." }), labelled("Colour", colours), said);
  openPanel(anchor, content, "Appearance").setAttribute("aria-label", `Appearance of ${c.name}`);
}

/** A refusal in the browser's word, bot: the server's (core/chains.ts) is shared with IM and the CLI.
 *  Matched at its ends only, so a name holding "chain" stays as it is. */
const inBots = (why: string): string => why
  .replace(/^chain: (?:no chain (?=\S+$))?/, (head) => (head === "chain: " ? "" : "no bot "))
  .replace(/ is the only active chain$/, " is the only active bot")
  .replace(/ is a \/chain verb — pick another name$/, " is a reserved word — pick another name");

/** One write to a bot, the list re-read after it; the refusal, null once written. */
async function patch(id: string, body: unknown, failed: string): Promise<string | null> {
  const res = await sendJson(`/api/chains/${id}`, body, "PATCH");
  if (!res.ok) return inBots(await failure(res, failed));
  deps.refresh();
  return null;
}

export const renameChain = (id: string, name: string): Promise<string | null> => patch(id, { name }, "Could not rename the bot");

async function rename(c: ChainInfo, name: string): Promise<void> {
  const why = await renameChain(c.id, name);
  if (why === null) return closeField(c.id);
  renaming = { id: c.id, value: name, error: why };
  draw(true);
  focusField();
}

/** Open items ask first (§归档): the server says how many, the confirm repeats it.
 *  True once archived; a refusal goes to `refused`, a declined confirm nowhere. */
export async function archive(c: ChainInfo, refused: (why: string) => void): Promise<boolean> {
  const res = await sendJson(`/api/chains/${c.id}`, { archived: true }, "PATCH");
  let why: string | null = null;
  if (res.status === 409) {
    const { error, open } = (await res.json()) as { error: string; open?: number };
    if (open === undefined) why = inBots(error);
    else if (!window.confirm(`Archive ${c.name}? It has ${open} open item${open === 1 ? "" : "s"}; they stay in the sidebar, tagged archived.`)) return false;
    else why = await patch(c.id, { archived: true, force: true }, "Could not archive the bot");
  } else if (!res.ok) why = inBots(await failure(res, "Could not archive the bot"));
  else deps.refresh();
  if (why !== null) refused(why);
  return why === null;
}

/** From a slot: a refusal is said under the grid, the sidebar brought on screen for it. */
async function archiveSlot(c: ChainInfo): Promise<void> {
  notice = null;
  if (!(await archive(c, say))) return;
  // The pane leaves an archived chain for the first one, as `/chain archive` does.
  const next = active().find((x) => x.id !== c.id);
  if (c.id === deps.current() && next) deps.go(next.id);
  else draw(true);
}

/** Back into the active list. */
export const unarchive = (id: string): Promise<string | null> => patch(id, { archived: false }, "Could not unarchive the bot");

function say(text: string): void {
  // Laid out: display:none below 64rem until the drawer opens, and while ⌘B hides it.
  if (!rail.getClientRects().length) openSidebar(null);
  notice = text;
  draw(true);
}

/** ⌘⇧[ / ⌘⇧]: the previous or next active chain in the list's order, wrapping. */
function cycle(step: 1 | -1): void {
  const rows = active();
  if (rows.length < 2) return;
  const at = rows.findIndex((c) => c.id === deps.current());
  const next = rows[(at + step + rows.length) % rows.length];
  if (next) choose(next.id);
}

/** In the installed app a finger swipes the drawer in from the left edge and back out to the left; in a browser
 *  tab that edge stays the browser's back. iOS starts its own back swipe there unless the touchstart is refused,
 *  which also refuses that touch's tap and scroll, so a control under the finger keeps its touch. */
function initSwipe(): void {
  if (!window.matchMedia("(display-mode: standalone)").matches) return;
  let from: { x: number; y: number } | null = null;
  document.addEventListener("touchstart", (ev) => {
    from = null; // a second finger's too: a pinch is not a swipe
    const [touch, second] = ev.touches;
    if (!touch || second || !deps.list() || modalOpen() || window.matchMedia(DOCKED).matches) return;
    // An open sheet's backdrop closes it by its click, which a refused touch would not send.
    if (document.querySelector(".popover[data-presentation='sheet']:not([data-closing])")) return;
    const target = ev.target as Element;
    const edge = touch.clientX < EDGE && !target.closest("a, button, input, textarea, summary, [role=button], .thumb");
    if (edge && "standalone" in navigator) ev.preventDefault(); // iOS alone has the property
    if (opened ? target === scrim || (rail.contains(target) && !target.closest("input")) : edge) from = { x: touch.clientX, y: touch.clientY };
  }, { passive: false });
  document.addEventListener("touchmove", (ev) => {
    const touch = ev.touches[0];
    if (!from || !touch) return;
    const dx = (touch.clientX - from.x) * (opened ? -1 : 1);
    const dy = Math.abs(touch.clientY - from.y);
    if (Math.hypot(dx, dy) <= HOLD_SLOP) return;
    if (dx >= 2 * dy && dx < SWIPE_AT) return;
    from = null; // decided: the swipe, or a scroll
    if (dx >= 2 * dy) toggleSidebar();
  }, { passive: true });
}

export function initChains(d: ChainsDeps): void {
  deps = d;
  // The rail walks by the arrows as a menu does in menu.ts, within the
  // section the focus is in: Bots or Items (drawer.ts), Tab between them.
  const escape = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape" || !opened || ev.isComposing) return;
    ev.preventDefault();
    ev.stopPropagation();
    closeSidebar();
  };
  // The focus falls to the page when the row holding it leaves or the drawer's blank is clicked. On body, so an open
  // menu's Esc (document, capturing) is taken before it and the page's (shortcut.ts `escapeKey`, document) is not reached.
  document.body.addEventListener("keydown", (ev) => { if (ev.target === document.body && !modalOpen()) escape(ev); });
  rail.addEventListener("keydown", (ev) => {
    // Bubbling: an open menu's Esc and Rename's are taken before it, and it is taken before the page's.
    if (ev.key === "Escape") return escape(ev);
    const focused = document.activeElement;
    const section = (rail.contains(focused) ? focused?.closest<HTMLElement>("section") : null) ?? rail;
    const list = section.querySelector<HTMLElement>("[data-list]");
    const to = listStep(ev);
    if (list && !typing() && (walkGrid(list, ev) || (to !== undefined && walkRows(list, to)))) ev.preventDefault();
  });
  scrim.onclick = closeSidebar;
  initSwipe();
  chord("shift+[", () => cycle(-1), modalOpen);
  chord("shift+]", () => cycle(1), modalOpen);
  chord(SIDEBAR_KEY, () => toggleSidebar(), modalOpen);
  hint(toggle, "Sidebar", chordLabel(SIDEBAR_KEY));
  // Named, not read from the focus: Safari does not focus a clicked button.
  toggle.onclick = () => toggleSidebar(toggle);
  // A window resized across 64rem docks the sidebar or takes it away, an open drawer with it; the title follows.
  window.matchMedia(DOCKED).addEventListener("change", () => { closeSidebar(); paintToggle(); deps.docked(); });
  // A route taken from outside it — Back, a notification — is not shown behind its scrim.
  window.addEventListener("hashchange", closeSidebar);
}

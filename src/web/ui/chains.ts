// The bot grid (docs/plans/40-ui-refresh.md §1): one set of slots, floated
// from the bar's title and docked as the wide screen's left rail.

import { failure, sendJson } from "./api.js";
import { $, h, onHold } from "./dom.js";
import { input, field as labelled, swatches, textInput } from "./form.js";
import { closeMenu, listStep, openMenu, openPanel, walkGrid, walkRows, type MenuItem } from "./menu.js";
import { eatNextClick } from "./row-gestures.js";
import { chord, modalOpen } from "./shortcut.js";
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
  /** The bar's title, which the list floats from. */
  anchor: () => HTMLElement;
  /** The docked sidebar came on or went off screen: the bar's title changes shape (session-header.ts). */
  docked: () => void;
  /** An item open in the chain is running, as the open items say. */
  running: (id: string) => boolean;
}

let deps: ChainsDeps;

const rail = $("#chain-rail");
/** The rail's bot section; its items section is the drawer's (`renderDrawer`). */
const railChains = $("#rail-chains");
/** ⌘B, the sidebar's key; the ⋯ menu's Sidebar row teaches it (session-header.ts). */
export const SIDEBAR_KEY = "b";
/** `off` while ⌘B has hidden the docked rail; absent is shown, the default. */
const RAIL = "pier.rail";
/** Where the reading column and the sidebar both fit: `--read-w` 46rem + two
 *  `--col-pad` of 1rem + the 16rem rail. A media query reads no custom property,
 *  so style.css carries the same number; change the three together. */
const DOCKED = "(width >= 64rem)";
/** The floated list's root while it is open. */
let floated: HTMLElement | null = null;

// One state for both surfaces; a surface with a focused field is not redrawn under it.
let renaming: { id: string; value: string; error?: string } | null = null;
let archivedOpen = false;
/** A refused archive or unarchive, said where it was asked. */
let notice: string | null = null;
/** The open Appearance panel's preview, repainted as the list changes under it. */
let appearance: { id: string; preview: HTMLElement } | null = null;

const active = (): ChainInfo[] => deps.list()?.chains.filter((c) => c.archivedAt === undefined) ?? [];
const archived = (): ChainInfo[] => deps.list()?.chains.filter((c) => c.archivedAt !== undefined) ?? [];
const byId = (id: string | undefined): ChainInfo | undefined => deps.list()?.chains.find((c) => c.id === id);

const SMALL = "cursor-pointer rounded-md px-2 py-1 text-[0.8125rem] text-neutral-600 hover:bg-(--row-hover)";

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
const slots = new WeakMap<HTMLElement, Map<string, HTMLElement>>();

function slotOf(c: ChainInfo, root: HTMLElement): HTMLElement {
  let mine = slots.get(root);
  if (!mine) slots.set(root, (mine = new Map()));
  let slot = mine.get(c.id);
  if (!slot) {
    slot = h("button", "bot-slot");
    slot.setAttribute("type", "button");
    slot.dataset.chain = c.id;
    wireSlot(slot, root);
    mine.set(c.id, slot);
  }
  paintSlot(slot, c);
  return slot;
}

/** Click picks; right click, the keyboard's menu key and a held finger open its menu. */
function wireSlot(slot: HTMLElement, root: HTMLElement): void {
  const menu = (): void => {
    const c = byId(slot.dataset.chain);
    if (c) openMenu(slot, botMenu(c, slot, root), c.name);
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

/** A bot's menu, on its slot and, for the current one, in the bar's ⋯ (session-header.ts).
 *  `root` is the surface it was asked from: the rail, else the floated list. */
function botMenu(c: ChainInfo, anchor: HTMLElement, root: HTMLElement | null): MenuItem[] {
  return [
    { label: "Rename…", onSelect: () => { closeMenu(); renaming = { id: c.id, value: c.name }; reopen(root); focusField(); } },
    { label: "Appearance…", onSelect: () => openAppearance(c, anchor) },
    { label: "Charter…", onSelect: () => { closeMenu(); openCharter(c); } },
    { label: "Archive", onSelect: () => { closeMenu(); void archive(c, root); } },
  ];
}

/** The bar's ⋯ for the current bot: what a slot's menu offers, said on the rail when it is on screen. */
export const currentBotMenu = (c: ChainInfo, anchor: HTMLElement): MenuItem[] => botMenu(c, anchor, shown(rail) ? rail : null);

/** Rename's field under the grid: ↵ saves, Esc puts the grid back as it was. */
function nameField(value: string, label: string, save: (v: string) => void, edit: (v: string) => void, cancel: () => void): HTMLElement {
  const input = textInput(value, "Name", edit);
  input.maxLength = 40;
  input.setAttribute("aria-label", label);
  input.dataset.ownEscape = ""; // not the floated list's: it stays open (menu.ts)
  input.onkeydown = (ev) => {
    if (ev.isComposing) return;
    if (ev.key === "Enter" && input.value.trim()) { ev.preventDefault(); save(input.value.trim()); }
    // The field's own Esc: the list stays open, the grid goes back to what it was.
    if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cancel(); }
  };
  return labelled("Name", input);
}

const error = (text: string): HTMLElement => h("p", "px-2 pt-1 text-xs text-red-600", text);

/** What the menu led to, shown on the surface that asked: the floated list
 *  still under the menu, or opened again when the bar's ⋯ asked. */
function reopen(root: HTMLElement | null): void {
  if (root === rail || shown(floated)) draw(true);
  else openChains();
}

function archivedRow(c: ChainInfo): HTMLElement {
  const back = h("button", SMALL, "Unarchive");
  back.setAttribute("aria-label", `Unarchive ${c.name}`);
  back.onclick = () => void unarchiveRow(c);
  return h("li", "flex items-center gap-2 py-1 pl-2 pr-2", h("span", "chain-name min-w-0 flex-1 text-sm text-neutral-500", c.name), back);
}

/** The grid into `root`: active bots by creation, Rename's field under them, then the archived, folded. */
function fill(root: HTMLElement): void {
  const grid = h("div", "bot-grid", ...active().map((c) => slotOf(c, root)));
  grid.dataset.list = ""; // the arrows' walk (menu.ts listIn), two ways (walkGrid)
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
  const old = archived();
  if (old.length) {
    const fold = h("button", `${SMALL} w-full text-left text-xs`, `Archived · ${old.length}`);
    fold.setAttribute("aria-expanded", String(archivedOpen));
    fold.onclick = () => { archivedOpen = !archivedOpen; draw(true); };
    // The rail's Items section opens on a line of its own, so the fold is the list's plain tail there.
    parts.push(...(root === rail ? [] : [h("hr", "my-1 border-neutral-200")]), fold, ...(archivedOpen ? [h("ul", "", ...old.map(archivedRow))] : []));
  }
  // The rail names its sections; the floated list is the bots alone.
  if (root === rail) {
    const label = h("span", "", "Bots");
    label.id = "rail-chains-head"; // the section's `aria-labelledby`
    railChains.replaceChildren(h("div", "rail-head", label), ...parts);
  }
  else root.replaceChildren(...parts);
}

/** Laid out and not fading: the rail is display:none below 64rem and off before the list is read. */
const shown = (root: HTMLElement | null): root is HTMLElement =>
  !!root?.isConnected && !root.closest("[inert]") && root.getClientRects().length > 0;
const typing = (root: HTMLElement): boolean => root.contains(document.activeElement) && document.activeElement?.localName === "input";

/** Both surfaces; `force` redraws one holding a field too, keeping the focus where it was by row. */
function draw(force = false): void {
  for (const root of [rail, floated]) {
    if (!shown(root) || (!force && typing(root))) continue;
    const focused = root.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const at = focused?.dataset.chain;
    fill(root);
    if (at) root.querySelector<HTMLElement>(`[data-chain="${at}"]`)?.focus({ preventScroll: true });
  }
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
  if (sidebarDocked() !== was) deps.docked();
}

/** The sidebar is on screen beside the column, so the chain list needs no
 *  other way in: the bar's title is a plain heading while this holds. */
export const sidebarDocked = (): boolean => rail.hasAttribute("data-on") && window.matchMedia(DOCKED).matches;

/** ⌘B and the ⋯ menu's Sidebar: one key for "the sidebar" — the docked rail
 *  where it is laid out (its choice kept in `pier.rail`), the floated list below
 *  64rem. Nothing before the list is read. */
export function toggleSidebar(): void {
  if (!deps.list()) return;
  if (!window.matchMedia(DOCKED).matches) return openChains();
  // Focus on the surface this takes away goes to the list's other way in: the title, or the rail's current row.
  const held = rail.contains(document.activeElement) || deps.anchor() === document.activeElement;
  if (localStorage.getItem(RAIL) === "off") localStorage.removeItem(RAIL);
  else localStorage.setItem(RAIL, "off");
  renderChains();
  if (held) (sidebarDocked() ? rail.querySelector<HTMLElement>("[aria-current]") : deps.anchor())?.focus();
}

const focusField = (): void => (shown(floated) ? floated : rail).querySelector<HTMLInputElement>("input")?.focus();

/** Rename's field gone, saved or cancelled: the focus it held goes back to its bot's slot, not to the page. */
function closeField(id: string): void {
  renaming = null;
  draw(true);
  (shown(floated) ? floated : rail).querySelector<HTMLElement>(`[data-chain="${id}"]`)?.focus({ preventScroll: true });
}

/** The current bot too: from Settings or an item view, its slot is the way back to the conversation. */
function choose(id: string): void {
  closeMenu();
  deps.go(id);
}

/** The floated list under the bar's title: a popover, or a sheet on a phone (menu.ts). */
export function openChains(): void {
  const anchor = deps.anchor();
  if (anchor.getAttribute("aria-expanded") === "true") return closeMenu();
  notice = null;
  const root = h("div", "chain-list w-[min(20rem,calc(100vw-2rem))] max-sm:w-full font-sans");
  floated = root;
  fill(root);
  const panel = openPanel(anchor, root, "Bots");
  panel.setAttribute("aria-label", "Bots");
  // A slot's menu and Appearance open over the grid, anchored to the slot, which Escape or a pick returns to (menu.ts).
  panel.dataset.holdsMenus = "";
  root.querySelector<HTMLElement>("[aria-current]")?.focus({ preventScroll: true });
}

/** Appearance…: the face, its letter or emoji and its colour, each change written at
 *  once; the preview and the grid follow the list the change event re-reads. */
function openAppearance(c: ChainInfo, anchor: HTMLElement): void {
  const preview = h("span", "flex");
  appearance = { id: c.id, preview };
  preview.append(botFace(c));
  const said = h("p", "text-[12px] text-red-600");
  said.setAttribute("role", "alert");
  const write = async (body: { accent?: string; glyph?: string | null }): Promise<boolean> => {
    said.textContent = "";
    const res = await sendJson(`/api/chains/${c.id}`, body, "PATCH");
    if (!res.ok) said.textContent = await failure(res, "Could not change the bot");
    else deps.refresh();
    return res.ok;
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

async function rename(c: ChainInfo, name: string): Promise<void> {
  const res = await sendJson(`/api/chains/${c.id}`, { name }, "PATCH");
  if (!res.ok) {
    renaming = { id: c.id, value: name, error: await failure(res, "Could not rename the bot") };
    draw(true);
    return focusField();
  }
  closeField(c.id);
  deps.refresh();
}

/** Open items ask first (§归档): the server says how many, the confirm repeats it.
 *  A refusal is said on the surface that asked, the floated list reopened for it. */
async function archive(c: ChainInfo, root: HTMLElement | null): Promise<void> {
  notice = null;
  let res = await sendJson(`/api/chains/${c.id}`, { archived: true }, "PATCH");
  if (res.status === 409) {
    const { error: why, open } = (await res.json()) as { error: string; open?: number };
    if (open === undefined) return say(why, root);
    if (!window.confirm(`Archive ${c.name}? It has ${open} open item${open === 1 ? "" : "s"}; they stay in the status panel, tagged archived.`)) return;
    res = await sendJson(`/api/chains/${c.id}`, { archived: true, force: true }, "PATCH");
  }
  if (!res.ok) return say(await failure(res, "Could not archive the bot"), root);
  deps.refresh();
  // The pane leaves an archived chain for the first one, as `/chain archive` does.
  const next = active().find((x) => x.id !== c.id);
  if (c.id === deps.current() && next) deps.go(next.id);
  else draw(true);
}

/** Back into the active list. */
export async function unarchive(id: string): Promise<string | null> {
  const res = await sendJson(`/api/chains/${id}`, { archived: false }, "PATCH");
  if (!res.ok) return failure(res, "Could not unarchive the bot");
  deps.refresh();
  return null;
}

async function unarchiveRow(c: ChainInfo): Promise<void> {
  const why = await unarchive(c.id);
  if (why) say(why);
}

function say(text: string, root: HTMLElement | null = rail): void {
  if (root !== rail && !shown(floated)) openChains();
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

export function initChains(d: ChainsDeps): void {
  deps = d;
  // The rail walks by the arrows as the floated list does in menu.ts, within the
  // section the focus is in: Bots or Items (drawer.ts), Tab between them.
  rail.addEventListener("keydown", (ev) => {
    const focused = document.activeElement;
    const section = (rail.contains(focused) ? focused?.closest<HTMLElement>("section") : null) ?? rail;
    const list = section.querySelector<HTMLElement>("[data-list]");
    const to = listStep(ev);
    if (list && !typing(rail) && (walkGrid(list, ev) || (to !== undefined && walkRows(list, to)))) ev.preventDefault();
  });
  chord("shift+[", () => cycle(-1), modalOpen);
  chord("shift+]", () => cycle(1), modalOpen);
  chord(SIDEBAR_KEY, toggleSidebar, modalOpen);
  // A window resized across 64rem docks or floats the list; the title follows.
  window.matchMedia(DOCKED).addEventListener("change", () => { draw(); deps.docked(); });
}

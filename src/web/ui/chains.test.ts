// The sidebar: the bot grid's slots and badges, the slot menu, rename, Appearance, archive's confirm, the archived fold,
// the chords, and the drawer it is below 64rem.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChainInfo, ChainList } from "../types.js";
import { fake, FakeElement, installPage } from "./dom.testkit.js";

/** menu.ts as far as the grid needs it: one panel on body, replacing the open one, the focus back to its anchor on close. */
const menu = vi.hoisted(() => {
  const m = {
    open: null as { panel: HTMLElement; anchor: HTMLElement } | null,
    get panel(): HTMLElement | null { return m.open?.panel ?? null; },
    /** The slot menu's items, by label, as it last opened. */
    items: new Map<string, () => void>(),
    closeMenu: vi.fn(() => {
      const top = m.open;
      if (!top) return;
      m.open = null;
      if (top.panel.contains(document.activeElement)) top.anchor.focus();
      top.anchor.removeAttribute("aria-expanded");
      top.panel.remove();
    }),
    openPanel: vi.fn((anchor: HTMLElement, content: HTMLElement) => {
      m.closeMenu();
      const panel = document.createElement("div");
      panel.append(content);
      document.body.append(panel);
      m.open = { panel, anchor };
      anchor.setAttribute("aria-expanded", "true");
      return panel;
    }),
    openMenu: vi.fn((anchor: HTMLElement, items: { label: string; onSelect: () => void }[]) => {
      m.items = new Map(items.map((i) => [i.label, i.onSelect]));
      m.openPanel(anchor, document.createElement("div"));
    }),
  };
  return m;
});
vi.mock("./menu.js", async (actual) => ({ ...(await actual<typeof import("./menu.js")>()), ...menu }));
const api = vi.hoisted(() => ({ sendJson: vi.fn<(url: string, body: unknown, method?: string) => Promise<Response>>() }));
vi.mock("./api.js", async (actual) => ({ ...(await actual<typeof import("./api.js")>()), sendJson: api.sendJson }));
const chords = vi.hoisted(() => new Map<string, () => void>());
vi.mock("./shortcut.js", () => ({ chord: (key: string, run: () => void) => chords.set(key, run), modalOpen: () => false }));
const charter = vi.hoisted(() => ({ openCharter: vi.fn() }));
vi.mock("./charter.js", () => charter);

const chain = (id: string, over: Partial<ChainInfo> = {}): ChainInfo =>
  ({ id, name: id, createdAt: 1, unread: false, waiting: 0, accent: "indigo", ...over });
const accents = { indigo: "#0066df", amber: "#b45309", rose: "#be123c" };
let list: ChainList | null;
let current: string | null;
/** Chains with an open item running or queued (main.ts reads the open items). */
let running: string[] = [];
const go = vi.fn();
const refresh = vi.fn();
const retitle = vi.fn();
const shown = vi.fn();
let chains: typeof import("./chains.js");
const confirm = vi.fn(() => true);
/** The sidebar's `pier.rail` and whether the viewport docks it (≥ 64rem). */
const stored = new Map<string, string>();
let docked = true;
/** Installed to the home screen: the edge swipe is on. */
let standalone = false;
/** The viewport crossing 64rem (chains.ts DOCKED's `change`). */
let crossed: () => void = () => {};
let routed: () => void = () => {};

beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks(); chords.clear(); menu.open = null; docked = true; standalone = false;
  installPage();
  // Laid out: the grid redraws only while on screen.
  vi.spyOn(FakeElement.prototype, "getClientRects").mockReturnValue([{}]);
  vi.stubGlobal("window", { confirm, matchMedia: (q: string) => ({ matches: q.includes("standalone") ? standalone : docked, addEventListener: (_: string, fn: () => void) => { crossed = fn; } }),
    addEventListener: (_: "hashchange", fn: () => void) => { routed = fn; } });
  stored.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) });
  list = { chains: [chain("main", { waiting: 2 }), chain("ops", { createdAt: 2, accent: "amber", glyph: "🛠️", head: { sessionId: "h", state: "streaming" } }),
    chain("old", { archivedAt: 3 })], accents };
  current = "main";
  running = [];
  chains = await import("./chains.js");
  init();
});
const init = (): void =>
  chains.initChains({ list: () => list, current: () => current, go, refresh, anchor: () => document.querySelector("#chat-title")!, docked: retitle,
    running: (id) => running.includes(id), shown });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The sidebar, docked or the drawer: one node at every width. */
const sidebar = (): FakeElement => fake(document.querySelector("#chain-rail"));
const names = (root: FakeElement) => root.querySelector("[data-list]")!.querySelectorAll(".bot-name").map((n) => n.textContent);
const slot = (id: string, root = sidebar()) => root.querySelector(`[data-chain="${id}"]`)!;
const marks = (id: string) => slot(id).querySelectorAll(".bot-badge").map((b) => b.className.replace("bot-badge ", ""));
const button = (root: FakeElement, text: string) => root.querySelectorAll("button").find((b) => b.textContent === text)!;
const settled = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const key = (input: FakeElement, k: string) => input.onkeydown?.({ key: k, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn() });
const press = (el: FakeElement, type: string, x = 0, pointerType = "touch") => {
  const ev = Object.assign(new Event(type, { cancelable: true }), { pointerType, isPrimary: true, clientX: x, clientY: 0 });
  el.dispatchEvent(ev);
  return ev;
};
/** The slot menu as a right click or the keyboard's menu key asks for it. */
const menuOf = (id: string, root = sidebar()) => {
  const ev = new Event("contextmenu", { cancelable: true });
  slot(id, root).dispatchEvent(ev);
  return ev;
};

// One grid: a face over a name per active bot, by creation; the current one marked; the rail is there once the list is read.
it("lays the active bots out in the server's order with their faces, the rail once the list is read", () => {
  chains.renderChains();
  const rail = fake(document.querySelector("#chain-rail"));
  expect(rail.hasAttribute("data-on")).toBe(true);
  expect(fake(document.querySelector("#rail-chains")).querySelector(".rail-head")).toBeNull();
  expect(names(sidebar())).toEqual(["main", "ops"]);
  expect(sidebar().querySelector("[data-list]")!.classList.contains("bot-grid")).toBe(true);
  expect(slot("main").getAttribute("aria-current")).toBe("page");
  expect(slot("ops").hasAttribute("aria-current")).toBe(false);
  // The face: a letter on the bot's ramp, an emoji marked for its own size; the slot scopes the ramp.
  const face = (id: string) => slot(id).querySelector(".bot-face")!;
  expect([face("main").textContent, face("main").hasAttribute("data-emoji"), face("main").getAttribute("aria-hidden")]).toEqual(["M", false, "true"]);
  expect([face("ops").textContent, face("ops").hasAttribute("data-emoji"), face("ops").dataset.accent]).toEqual(["🛠️", true, "amber"]);
  // A lone code point is asked for its emoji form; a sequence is left as written.
  expect(["⚓", "🌉", "🧑‍💻"].map((glyph) => chains.botFace({ name: "x", glyph }).textContent)).toEqual(["⚓\uFE0F", "🌉\uFE0F", "🧑‍💻"]);
  expect(slot("ops").dataset.accent).toBe("amber");
  expect(button(sidebar(), "Archived · 1").getAttribute("aria-expanded")).toBe("false");
  slot("ops").onclick?.();
  expect(go).toHaveBeenCalledWith("ops");
  expect(menu.closeMenu).toHaveBeenCalled();
  // The current bot's slot goes too: it is the way back from Settings or an item view.
  slot("main").onclick?.();
  expect(go).toHaveBeenLastCalledWith("main");
  list = null;
  chains.renderChains();
  expect(rail.hasAttribute("data-on")).toBe(false);
});

it("has no way to create a bot from the browser", () => {
  chains.renderChains();
  const root = sidebar();
  expect(root.textContent).not.toContain("New");
  expect(root.querySelector("input")).toBeNull();
  expect(root.querySelectorAll("button").filter((b) => !b.dataset.chain).map((b) => b.textContent)).toEqual(["Archived · 1"]);
  expect(chords.has("shift+o")).toBe(false);
});

// Two corners: what waits on you top right (a count over an unread dot), what runs bottom right (replying over an item running).
it("badges a slot's two corners and says them in its label", () => {
  list = { chains: [chain("main", { waiting: 2, unread: true }), chain("ops", { head: { sessionId: "h", state: "streaming" } }),
    chain("seen", { unread: true }), chain("busy"), chain("idle")], accents };
  running = ["main", "ops", "seen", "busy"];
  chains.renderChains();
  expect(marks("main")).toEqual(["bot-count", "bot-running"]);
  expect(slot("main").querySelector(".bot-count")!.textContent).toBe("2");
  expect(marks("ops")).toEqual(["bot-replying"]);
  expect(marks("seen")).toEqual(["bot-unread", "bot-running"]);
  expect(marks("busy")).toEqual(["bot-running"]);
  expect(marks("idle")).toEqual([]);
  expect(slot("main").getAttribute("aria-label")).toBe("main · 2 waiting · an item running");
  expect(slot("ops").getAttribute("aria-label")).toBe("ops · replying");
  expect(slot("seen").getAttribute("aria-label")).toBe("seen · unread · an item running");
  expect(slot("idle").getAttribute("aria-label")).toBe("idle");
  // The badges are inside the face's box, so they sit on its corners.
  expect(slot("main").querySelector(".bot-avatar")!.querySelectorAll(".bot-badge")).toHaveLength(2);
});

// A badge pulses once as it appears (style.css): the render that saw its corner light marks it, and only that render.
it("marks a badge entering only when its corner lights, never on a bot's first render, a redraw or a reopened sidebar", () => {
  const rail = fake(document.querySelector("#chain-rail"));
  const set = (id: string, over: Partial<ChainInfo>) => { list = { ...list!, chains: list!.chains.map((c) => (c.id === id ? { ...c, ...over } : c)) }; };
  const entering = (id: string, root = rail) => slot(id, root).querySelectorAll("[data-enter]").map((b) => b.className.replace("bot-badge ", ""));
  chains.renderChains();
  expect([entering("main"), entering("ops")]).toEqual([[], []]);
  // A count going 2 → 3 rests; a corner lit from empty pulses.
  set("main", { waiting: 3 });
  set("ops", { waiting: 1 });
  running = ["main"];
  chains.renderChains();
  expect([entering("main"), entering("ops")]).toEqual([["bot-running"], ["bot-count"]]);
  // Switching bot repaints the same corners: nothing pulses again.
  current = "ops";
  chains.renderChains();
  expect([entering("main"), entering("ops")]).toEqual([[], []]);
  // The bottom corner swapping ring for dot pulses; the top one going count → unread does not.
  set("main", { head: { sessionId: "h", state: "streaming" } });
  set("ops", { waiting: 0, unread: true });
  chains.renderChains();
  expect([entering("main"), entering("ops")]).toEqual([["bot-replying"], []]);
  // Lit while the sidebar was off screen: reopening it does not replay that.
  const rects = vi.spyOn(FakeElement.prototype, "getClientRects").mockReturnValue([]);
  set("main", { waiting: 0, head: undefined });
  chains.renderChains();
  set("main", { waiting: 1 });
  chains.renderChains();
  rects.mockReturnValue([{}]);
  chains.renderChains();
  expect(marks("main")).toEqual(["bot-count", "bot-running"]);
  expect(entering("main")).toEqual([]);
});

// The slot menu: right click, the menu key or a held finger; no ⋯ on a slot. Rename's field opens under the grid.
it("opens a slot's menu, renames under the grid, opens the charter, and archives after the open count's confirm", async () => {
  chains.renderChains();
  expect(slot("main").querySelectorAll("button")).toEqual([]);
  expect(menuOf("main").defaultPrevented).toBe(true);
  expect(menu.openMenu).toHaveBeenLastCalledWith(slot("main"), expect.anything(), "main");
  expect([...menu.items.keys()]).toEqual(["Rename…", "Appearance…", "Charter…", "Archive"]);
  menu.items.get("Charter…")!();
  expect(menu.open).toBeNull();
  expect(charter.openCharter).toHaveBeenCalledWith(expect.objectContaining({ id: "main", name: "main" }));
  menuOf("main");
  // Rename… puts the field below the grid.
  menu.items.get("Rename…")!();
  expect(menu.open).toBeNull();
  const input = sidebar().querySelector("input")!;
  expect(input.value).toBe("main");
  expect(input.getAttribute("aria-label")).toBe("Rename main");
  expect(sidebar().querySelector(".field-label")!.textContent).toBe("Name");
  // Under the grid: the section's second part.
  expect(fake(document.querySelector("#rail-chains")).children.indexOf(input.closest("div.px-2")!)).toBe(1);
  api.sendJson.mockResolvedValueOnce(Response.json({ error: 'chain: "ops" exists' }, { status: 409 }));
  input.value = "ops";
  key(input, "Enter");
  await settled();
  expect(sidebar().textContent).toContain('chain: "ops" exists');
  api.sendJson.mockResolvedValueOnce(Response.json(chain("main", { name: "Home" })));
  const again = sidebar().querySelector("input")!;
  again.value = "Home";
  key(again, "Enter");
  await settled();
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/main", { name: "Home" }, "PATCH");
  expect(sidebar().querySelector("input")).toBeNull();
  // The field's focus goes back to its slot, saved or cancelled.
  expect(document.activeElement).toBe(slot("main"));
  menuOf("ops");
  menu.items.get("Rename…")!();
  key(sidebar().querySelector("input")!, "Escape");
  expect(sidebar().querySelector("input")).toBeNull();
  expect(document.activeElement).toBe(slot("ops"));

  menuOf("main");
  api.sendJson
    .mockResolvedValueOnce(Response.json({ error: "chain: main has 3 open — /status first", open: 3 }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(chain("main", { archivedAt: 9 })));
  menu.items.get("Archive")!();
  await settled();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("3 open items"));
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/main", { archived: true, force: true }, "PATCH");
  expect(go).toHaveBeenCalledWith("ops");

  // Declined: nothing forced. The last active bot's refusal is said under the grid.
  confirm.mockReturnValueOnce(false);
  api.sendJson.mockResolvedValueOnce(Response.json({ error: "chain: ops has 1 open", open: 1 }, { status: 409 }));
  menuOf("ops");
  menu.items.get("Archive")!();
  await settled();
  expect(api.sendJson).toHaveBeenCalledTimes(5);
  api.sendJson.mockResolvedValueOnce(Response.json({ error: "chain: ops is the last active chain" }, { status: 400 }));
  menu.closeMenu();
  menu.items.get("Archive")!();
  await settled();
  expect(sidebar().textContent).toContain("chain: ops is the last active chain");
});

it("opens a slot's menu on a held finger and eats the click it would have been, not on a moved one or a mouse", () => {
  vi.useFakeTimers();
  try {
    chains.renderChains();
    const ops = slot("ops");
    press(ops, "pointerdown", 0, "mouse");
    vi.advanceTimersByTime(500);
    expect(menu.openMenu).not.toHaveBeenCalled();
    press(ops, "pointerdown");
    press(ops, "pointermove", 20);
    vi.advanceTimersByTime(500);
    expect(menu.openMenu).not.toHaveBeenCalled();
    press(ops, "pointerdown");
    vi.advanceTimersByTime(450);
    expect(menu.openMenu).toHaveBeenLastCalledWith(ops, expect.anything(), "ops");
    // The release's click is the hold's, not a pick.
    const click = new Event("click", { cancelable: true });
    document.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    // Android's own hold, a contextmenu after it, opens nothing twice.
    menuOf("ops");
    expect(menu.openMenu).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

// The bar's ⋯ carries the current bot's four entries: the same menu, asked from the bar.
it("gives the bar's ⋯ the slot menu's entries", () => {
  const items = chains.currentBotMenu(list!.chains[0]!, fake(document.querySelector("#chat-title")) as unknown as HTMLElement);
  expect(items.map((i) => i.label)).toEqual(["Rename…", "Appearance…", "Charter…", "Archive"]);
  items[2]!.onSelect();
  expect(charter.openCharter).toHaveBeenCalledWith(list!.chains[0]);
});

// Appearance…: each change written at once; the face redraws from the list the change event re-reads.
it("writes a face's letter or emoji and colour at once, the preview following the list", async () => {
  chains.renderChains();
  const main = slot("main");
  menuOf("main");
  menu.items.get("Appearance…")!();
  expect(menu.openPanel).toHaveBeenLastCalledWith(main, expect.anything(), "Appearance");
  const panel = fake(menu.panel);
  expect(panel.getAttribute("aria-label")).toBe("Appearance of main");
  expect(panel.querySelectorAll(".field-label").map((l) => l.textContent)).toEqual(["Letter or emoji", "Colour"]);
  const glyph = panel.querySelector("input")!;
  expect([glyph.value, glyph.placeholder, glyph.getAttribute("aria-label")]).toEqual(["", "M", "Letter or emoji"]);
  expect(panel.querySelector(".bot-face")!.textContent).toBe("M");

  api.sendJson.mockResolvedValueOnce(Response.json(chain("main", { glyph: "🦊" })));
  glyph.value = " 🦊 ";
  glyph.oninput?.({ isComposing: false });
  await settled();
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/main", { glyph: "🦊" }, "PATCH");
  expect(refresh).toHaveBeenCalledTimes(1);
  // An IME's composition writes nothing until it ends.
  glyph.oninput?.({ isComposing: true });
  expect(api.sendJson).toHaveBeenCalledTimes(1);

  const swatch = (name: string) => panel.querySelector(`[aria-label='${name}']`)!;
  expect(panel.querySelectorAll("[role='radio']").map((b) => b.getAttribute("aria-label"))).toEqual(["indigo", "amber", "rose"]);
  expect(swatch("indigo").getAttribute("aria-checked")).toBe("true");
  api.sendJson.mockResolvedValueOnce(Response.json({ error: "chain: accent must be one of indigo" }, { status: 400 }));
  swatch("rose").onclick?.();
  await settled();
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/main", { accent: "rose" }, "PATCH");
  // Refused: said in the panel, the pick back on what the list holds.
  expect(panel.querySelector("[role='alert']")!.textContent).toBe("chain: accent must be one of indigo");
  expect(panel.querySelector("[aria-label='indigo']")!.getAttribute("aria-checked")).toBe("true");

  // The change event's list redraws the preview.
  list = { ...list!, chains: list!.chains.map((c) => (c.id === "main" ? { ...c, glyph: "🦊", accent: "rose" } : c)) };
  chains.renderChains();
  const face = panel.querySelector(".bot-face")!;
  expect([face.textContent, face.dataset.accent, face.hasAttribute("data-emoji")]).toEqual(["🦊\uFE0F", "rose", true]);
  // Cleared: back to the name's letter.
  api.sendJson.mockResolvedValueOnce(Response.json(chain("main")));
  glyph.value = "";
  glyph.oninput?.({ isComposing: false });
  await settled();
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/main", { glyph: null }, "PATCH");
});

it("folds the archived chains under Archived · N, each with Unarchive", async () => {
  chains.renderChains();
  button(sidebar(), "Archived · 1").onclick?.();
  const back = sidebar().querySelector("[aria-label='Unarchive old']")!;
  api.sendJson.mockResolvedValueOnce(Response.json(chain("old")));
  back.onclick?.();
  await settled();
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/old", { archived: false }, "PATCH");
  expect(refresh).toHaveBeenCalled();
  api.sendJson.mockResolvedValueOnce(Response.json({ error: "no chain old" }, { status: 404 }));
  expect(await chains.unarchive("old")).toBe("no chain old");
});

it("cycles the active chains with ⌘⇧[ and ⌘⇧], wrapping, and stays on a lone one", () => {
  chords.get("shift+]")!();
  expect(go).toHaveBeenLastCalledWith("ops");
  chords.get("shift+[")!();
  expect(go).toHaveBeenLastCalledWith("ops");
  current = "ops";
  chords.get("shift+]")!();
  expect(go).toHaveBeenLastCalledWith("main");
  list = { chains: list!.chains.filter((c) => c.id !== "ops"), accents };
  chords.get("shift+]")!();
  expect(go).toHaveBeenCalledTimes(3);
});

// One key for the sidebar: the docked rail where it is laid out, kept in pier.rail; the drawer below 64rem.
it("⌘B hides and shows the docked rail, remembered, and opens and closes the drawer where there is no rail", () => {
  const rail = fake(document.querySelector("#chain-rail"));
  const read = list;
  list = null;
  chains.renderChains();
  expect(retitle).not.toHaveBeenCalled();
  // The list read docks the rail: the title is told, whoever re-rendered first (main.ts commitSessions).
  list = read;
  chains.renderChains();
  expect(chains.sidebarDocked()).toBe(true);
  expect(retitle).toHaveBeenCalledTimes(1);
  chains.renderChains();
  expect(retitle).toHaveBeenCalledTimes(1);
  // Hidden with the focus in it: the focus goes to the bar's title, the list's way in again.
  slot("ops", rail).focus();
  chords.get("b")!();
  expect(rail.hasAttribute("data-on")).toBe(false);
  expect(stored.get("pier.rail")).toBe("off");
  // A slot's menu is anchored in what this hides: it goes too.
  expect(menu.closeMenu).toHaveBeenCalled();
  // The bar's title turns back into the list's way in (session-header.ts).
  expect(retitle).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(document.querySelector("#chat-title"));
  expect(chains.sidebarDocked()).toBe(false);
  // Shown from the title, which becomes a heading: the focus goes to the rail's current row.
  chords.get("b")!();
  expect(rail.hasAttribute("data-on")).toBe(true);
  expect(stored.has("pier.rail")).toBe(false);
  expect(retitle).toHaveBeenCalledTimes(3);
  expect(document.activeElement).toBe(slot("main", rail));
  docked = false;
  expect(chains.sidebarDocked()).toBe(false);
  chords.get("b")!();
  expect(rail.hasAttribute("data-open")).toBe(true);
  expect(rail.hasAttribute("data-on")).toBe(true);
  chords.get("b")!();
  expect(rail.hasAttribute("data-open")).toBe(false);
});

// The rail's arrows walk the section the focus is in — Bots, or the Items the drawer fills — never across them.
it("walks the arrows within the focused rail section, Bots or Items", () => {
  list!.chains.push(chain("a", { createdAt: 4 }), chain("b", { createdAt: 5 }));
  chains.renderChains();
  const rail = fake(document.querySelector("#chain-rail"));
  const items = fake(document.querySelector("#rail-items"));
  const ul = fake(document.createElement("ul"));
  ul.dataset.list = "";
  const row = (name: string) => { const li = document.createElement("li"); const b = document.createElement("button"); b.textContent = name; li.append(b); return fake(li); };
  ul.append(row("auth"), row("deploy"));
  items.append(ul);
  const press = (k: string) => { const ev = Object.assign(new Event("keydown", { cancelable: true }), { key: k, altKey: false, metaKey: false, shiftKey: false, ctrlKey: false }); rail.dispatchEvent(ev); return ev.defaultPrevented; };
  const down = () => press("ArrowDown");
  // Laid out two to a row: main ops / a b.
  for (const [id, top] of [["main", 0], ["ops", 0], ["a", 60], ["b", 60]] as const) Object.defineProperty(slot(id, rail), "offsetTop", { value: top });
  // The grid walks two ways, stopping at its edges: ↑↓ across rows, ←→ within one.
  slot("ops", rail).focus();
  expect(down()).toBe(true);
  expect(document.activeElement).toBe(slot("b", rail));
  expect(down()).toBe(true);
  expect(document.activeElement).toBe(slot("b", rail));
  expect(press("ArrowLeft")).toBe(true);
  expect(document.activeElement).toBe(slot("a", rail));
  expect(press("ArrowLeft")).toBe(true);
  expect(document.activeElement).toBe(slot("a", rail));
  expect(press("ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(slot("main", rail));
  expect(press("ArrowRight")).toBe(true);
  expect(document.activeElement).toBe(slot("ops", rail));
  items.querySelectorAll("button")[0]!.focus();
  expect(down()).toBe(true);
  expect(fake(document.activeElement).textContent).toBe("deploy");
  expect(down()).toBe(true);
  expect(fake(document.activeElement).textContent).toBe("auth");
});

/** Five active bots, laid out three to a row in `root`: main ops a / b c. */
const shortLastRow = (root: FakeElement) => {
  for (const [id, top] of [["main", 0], ["ops", 0], ["a", 0], ["b", 60], ["c", 60]] as const) Object.defineProperty(slot(id, root), "offsetTop", { value: top });
};
const keydown = (on: EventTarget, k: string) => {
  const ev = Object.assign(new Event("keydown", { cancelable: true }), { key: k, altKey: false, metaKey: false, shiftKey: false, ctrlKey: false });
  on.dispatchEvent(ev);
  return ev.defaultPrevented;
};

it("lands ↓ on a shorter last row's last slot, and enters the grid from outside on ↑↓ only", () => {
  list!.chains.push(chain("a", { createdAt: 4 }), chain("b", { createdAt: 5 }), chain("c", { createdAt: 6 }));
  chains.renderChains();
  const rail = fake(document.querySelector("#chain-rail"));
  shortLastRow(rail);
  slot("a", rail).focus();
  expect(keydown(rail, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(slot("c", rail));
  expect(keydown(rail, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(slot("ops", rail));
  // From outside the grid ↓ lands on the first slot, ↑ on the last; ←→ stay the caret's.
  slot("ops", rail).blur();
  expect(keydown(rail, "ArrowLeft")).toBe(false);
  expect(document.activeElement).toBe(document.body);
  expect(keydown(rail, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(slot("main", rail));
  slot("main", rail).blur();
  expect(keydown(rail, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(slot("c", rail));
});

/** The page around the sidebar, which an open drawer makes inert. */
const page = () => fake(document.querySelector("#chain-rail")).parentElement!.children.filter((el) => el.id !== "chain-rail" && el.id !== "rail-scrim");
const scrim = () => fake(document.querySelector("#rail-scrim"));
const escape = (on: FakeElement) => {
  const ev = Object.assign(new Event("keydown", { cancelable: true, bubbles: true }), { key: "Escape", isComposing: false });
  on.dispatchEvent(ev);
  return ev.defaultPrevented;
};

// Below 64rem the sidebar is a modal drawer over a scrim: the focus moved in and back, the page inert meanwhile.
it("opens the drawer over a scrim, the page inert and the focus in it, and closes it by the scrim, Escape or a pick", () => {
  docked = false;
  chains.renderChains();
  const rail = sidebar();
  const title = fake(document.querySelector("#chat-title"));
  const lead = fake(document.querySelector("#status-item"));
  expect(scrim().hidden).toBe(true);
  // The bar's title: in, on the current slot.
  title.focus();
  chains.openSidebar(title as unknown as HTMLElement);
  expect([rail.hasAttribute("data-open"), rail.getAttribute("role"), rail.getAttribute("aria-modal"), scrim().hidden]).toEqual([true, "dialog", "true", false]);
  expect(page().length).toBeGreaterThan(3);
  expect(page().every((el) => el.inert)).toBe(true);
  expect(document.activeElement).toBe(slot("main"));
  // The scrim: out, the focus back on the title, the page live again.
  scrim().onclick?.();
  expect([rail.hasAttribute("data-open"), rail.hasAttribute("role"), scrim().hidden]).toEqual([false, false, true]);
  expect(page().some((el) => el.inert)).toBe(false);
  expect(document.activeElement).toBe(title);
  // The bar's lead (drawer.ts): in on the row it asks for, `aria-expanded` while open; Escape out, back on the lead.
  const row = fake(document.createElement("button"));
  fake(document.querySelector("#rail-items")).append(row);
  chains.openSidebar(lead as unknown as HTMLElement, () => row as unknown as HTMLElement);
  expect(document.activeElement).toBe(row);
  expect(lead.getAttribute("aria-expanded")).toBe("true");
  // A second way in while open leaves the page's state alone.
  chains.openSidebar(title as unknown as HTMLElement);
  expect(escape(rail)).toBe(true);
  expect(rail.hasAttribute("data-open")).toBe(false);
  expect(lead.hasAttribute("aria-expanded")).toBe(false);
  expect(page().some((el) => el.inert)).toBe(false);
  expect(document.activeElement).toBe(lead);
  // Escape while shut is the page's.
  expect(escape(rail)).toBe(false);
  // The focus fell to the page, its row gone or the drawer's blank clicked: Escape there is still the drawer's.
  const onPage = (): boolean => {
    const ev = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape", isComposing: false });
    document.body.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  chains.openSidebar(title as unknown as HTMLElement);
  expect(onPage()).toBe(true);
  expect([rail.hasAttribute("data-open"), page().some((el) => el.inert)]).toEqual([false, false]);
  expect(onPage()).toBe(false);
  // A route taken from outside it — Back, a notification — is not shown behind the scrim.
  chains.openSidebar(title as unknown as HTMLElement);
  routed();
  expect([rail.hasAttribute("data-open"), page().some((el) => el.inert)]).toEqual([false, false]);
  // Nothing to open before the list is read.
  const read = list;
  list = null;
  chains.openSidebar(title as unknown as HTMLElement);
  expect(rail.hasAttribute("data-open")).toBe(false);
  list = read;
  // A pick: a bot's slot closes it before going there.
  chains.openSidebar(title as unknown as HTMLElement);
  slot("ops").onclick?.();
  expect(rail.hasAttribute("data-open")).toBe(false);
  expect(go).toHaveBeenLastCalledWith("ops");
  expect(page().some((el) => el.inert)).toBe(false);
});

// The rows' times and `N need you`'s cycle start over each time the sidebar comes on screen (drawer.ts `sidebarShown`).
it("tells the rows each time the sidebar comes on screen, and not while it stays", () => {
  chains.renderChains();
  chords.get("b")!();
  expect(shown).not.toHaveBeenCalled();
  chords.get("b")!();
  expect(shown).toHaveBeenCalledTimes(1);
  chains.openSidebar(null);
  expect(shown).toHaveBeenCalledTimes(1);
  chords.get("b")!();
  chains.openSidebar(null);
  expect(shown).toHaveBeenCalledTimes(2);
  docked = false;
  chains.openSidebar(null);
  chains.openSidebar(null);
  expect(shown).toHaveBeenCalledTimes(3);
  chains.closeSidebar();
  chords.get("b")!();
  expect(shown).toHaveBeenCalledTimes(4);
});

// A slot's menu and Appearance open over the drawer, on body, and leave it open; their Escape is theirs.
it("keeps the drawer open under a slot's menu and Appearance", () => {
  docked = false;
  chains.renderChains();
  const rail = sidebar();
  chains.openSidebar(fake(document.querySelector("#chat-title")) as unknown as HTMLElement);
  menuOf("ops");
  expect(menu.openMenu).toHaveBeenLastCalledWith(slot("ops"), expect.anything(), "ops");
  menu.items.get("Appearance…")!();
  expect(menu.openPanel).toHaveBeenLastCalledWith(slot("ops"), expect.anything(), "Appearance");
  expect(rail.hasAttribute("data-open")).toBe(true);
  expect(fake(menu.panel).inert).toBeFalsy();
  menu.closeMenu();
  expect(rail.hasAttribute("data-open")).toBe(true);
  // Rename's field keeps its own Esc: the drawer stays.
  menuOf("ops");
  menu.items.get("Rename…")!();
  const input = rail.querySelector("input")!;
  expect(document.activeElement).toBe(input);
  key(input, "Escape");
  expect(rail.hasAttribute("data-open")).toBe(true);
  expect(document.activeElement).toBe(slot("ops"));
});

// A resize across 64rem while the drawer is open docks the sidebar with nothing left inert or covered.
it("closes the drawer on crossing 64rem, leaving no scrim or inert page", () => {
  docked = false;
  chains.renderChains();
  const rail = sidebar();
  chains.openSidebar(fake(document.querySelector("#chat-title")) as unknown as HTMLElement);
  docked = true;
  crossed();
  expect([rail.hasAttribute("data-open"), scrim().hidden]).toEqual([false, true]);
  expect(page().some((el) => el.inert)).toBe(false);
  expect(retitle).toHaveBeenCalled();
  // Crossing back leaves it shut.
  docked = false;
  crossed();
  expect(rail.hasAttribute("data-open")).toBe(false);
});

// From 64rem the ways in move the focus to the docked rail, showing it again when ⌘B hid it; nothing goes inert.
it("moves the focus to the docked rail from the ways in, showing it when ⌘B hid it", () => {
  chains.renderChains();
  const rail = sidebar();
  const row = fake(document.createElement("button"));
  fake(document.querySelector("#rail-items")).append(row);
  chains.openSidebar(null, () => row as unknown as HTMLElement);
  expect(document.activeElement).toBe(row);
  expect(rail.hasAttribute("data-open")).toBe(false);
  expect(page().some((el) => el.inert)).toBe(false);
  chords.get("b")!();
  expect(rail.hasAttribute("data-on")).toBe(false);
  chains.openSidebar(null, () => row as unknown as HTMLElement);
  expect(rail.hasAttribute("data-on")).toBe(true);
  expect(stored.has("pier.rail")).toBe(false);
  expect(document.activeElement).toBe(row);
});

/** A finger from `from` through `to`, on `on`; says whether the page kept its start from the platform. */
const swipe = (on: FakeElement, from: number, ...to: [x: number, y: number][]): boolean => {
  const send = (type: string, x: number, y: number) => {
    const ev = Object.assign(new Event(type, { cancelable: true }), { touches: [{ clientX: x, clientY: y }] });
    Object.defineProperty(ev, "target", { value: on });
    document.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  const kept = send("touchstart", from, 0);
  for (const [x, y] of to) send("touchmove", x, y);
  return kept;
};

it("swipes the drawer in from the left edge and out to the left in the installed app", () => {
  docked = false;
  standalone = true;
  vi.stubGlobal("navigator", { standalone: true });
  init();
  chains.renderChains();
  const page = fake(document.querySelector("#turns"));
  const scrim = fake(document.querySelector("#rail-scrim"));
  const open = () => sidebar().hasAttribute("data-open");
  // Off the edge, a scroll, short of the distance, or on a control: nothing opens.
  expect(swipe(page, 40, [120, 0])).toBe(false);
  swipe(page, 5, [8, 30], [90, 40]);
  swipe(page, 5, [55, 0]);
  expect(swipe(fake(document.querySelector("#chat-title")), 5, [90, 0])).toBe(false);
  const el = (cls: string, attr: string, value: string) => {
    const made = fake(document.createElement("div"));
    made.className = cls;
    made.setAttribute(attr, value);
    fake(document.body).append(made);
    return made;
  };
  expect(swipe(el("", "role", "button"), 5, [90, 0])).toBe(false);
  expect(swipe(el("thumb", "alt", ""), 5, [90, 0])).toBe(false);
  // Under an open sheet the edge is its backdrop's; one fading out no longer counts.
  const sheet = el("popover", "data-presentation", "sheet");
  expect(swipe(page, 5, [90, 0])).toBe(false);
  expect(open()).toBe(false);
  sheet.setAttribute("data-closing", "");
  expect(swipe(page, 5, [30, 2], [70, 4], [140, 6])).toBe(true);
  expect(open()).toBe(true);
  // Rightwards or down it stays; leftwards it closes, from a slot or the scrim.
  swipe(slot("main"), 100, [180, 0]);
  swipe(slot("main"), 100, [98, 40], [20, 60]);
  expect(open()).toBe(true);
  expect(swipe(slot("main"), 200, [170, 0], [130, 0])).toBe(false);
  expect(open()).toBe(false);
  swipe(page, 5, [70, 0]);
  swipe(scrim, 350, [280, 0]);
  expect(open()).toBe(false);
  // Docked, there is no drawer to swipe and the edge is left alone.
  docked = true;
  expect(swipe(page, 5, [90, 0])).toBe(false);
  expect(stored.has("pier.rail")).toBe(false);
});

it("leaves the edge to the browser in a tab", () => {
  docked = false;
  chains.renderChains();
  expect(swipe(fake(document.querySelector("#turns")), 5, [90, 0])).toBe(false);
  expect(sidebar().hasAttribute("data-open")).toBe(false);
});

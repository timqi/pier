// The bot grid: its slots and badges, the slot menu, rename, Appearance, archive's confirm, the archived fold and the chords.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChainInfo, ChainList } from "../types.js";
import { fake, FakeElement, installPage } from "./dom.testkit.js";

/** menu.ts's stack as far as the grid needs it: a panel opens over one that holds menus and
 *  contains its anchor, replaces any other, and gives the focus back to its anchor on close. */
const menu = vi.hoisted(() => {
  const m = {
    stack: [] as { panel: HTMLElement; anchor: HTMLElement }[],
    get panel(): HTMLElement | null { return m.stack.at(-1)?.panel ?? null; },
    /** The slot menu's items, by label, as it last opened. */
    items: new Map<string, () => void>(),
    closeMenu: vi.fn(() => {
      const top = m.stack.pop();
      if (!top) return;
      if (top.panel.contains(document.activeElement)) top.anchor.focus();
      top.anchor.removeAttribute("aria-expanded");
      top.panel.remove();
    }),
    openPanel: vi.fn((anchor: HTMLElement, content: HTMLElement) => {
      while (m.panel && !("holdsMenus" in m.panel.dataset && m.panel.contains(anchor))) m.closeMenu();
      const panel = document.createElement("div");
      panel.append(content);
      document.body.append(panel);
      m.stack.push({ panel, anchor });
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
let chains: typeof import("./chains.js");
const confirm = vi.fn(() => true);
/** The sidebar's `pier.rail` and whether the viewport docks it (≥ 64rem). */
const stored = new Map<string, string>();
let docked = true;

beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks(); chords.clear(); menu.stack.length = 0;
  installPage();
  // Laid out: the list redraws only a surface on screen.
  vi.spyOn(FakeElement.prototype, "getClientRects").mockReturnValue([{}]);
  vi.stubGlobal("window", { confirm, matchMedia: () => ({ matches: docked, addEventListener: vi.fn() }) });
  stored.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) });
  list = { chains: [chain("main", { waiting: 2 }), chain("ops", { createdAt: 2, accent: "amber", glyph: "🛠️", head: { sessionId: "h", state: "streaming" } }),
    chain("old", { archivedAt: 3 })], accents };
  current = "main";
  running = [];
  chains = await import("./chains.js");
  chains.initChains({ list: () => list, current: () => current, go, refresh, anchor: () => document.querySelector("#chat-title")!, docked: retitle,
    running: (id) => running.includes(id) });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The floated grid: the bottom of the stack, a slot's menu or Appearance over it. */
const floated = (): FakeElement => fake(menu.stack[0]?.panel ?? null);
const names = (root: FakeElement) => root.querySelector("[data-list]")!.querySelectorAll(".bot-name").map((n) => n.textContent);
const slot = (id: string, root = floated()) => root.querySelector(`[data-chain="${id}"]`)!;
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
const menuOf = (id: string, root = floated()) => {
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
  chains.openChains();
  // Titled, so a phone's sheet is named and closable as the menus' are (menu.ts).
  expect(menu.openPanel).toHaveBeenLastCalledWith(document.querySelector("#chat-title"), expect.anything(), "Bots");
  expect(names(floated())).toEqual(["main", "ops"]);
  expect(floated().querySelector("[data-list]")!.classList.contains("bot-grid")).toBe(true);
  expect(slot("main").getAttribute("aria-current")).toBe("page");
  expect(slot("ops").hasAttribute("aria-current")).toBe(false);
  // The face: a letter on the bot's ramp, an emoji marked for its own size; the slot scopes the ramp.
  const face = (id: string) => slot(id).querySelector(".bot-face")!;
  expect([face("main").textContent, face("main").hasAttribute("data-emoji"), face("main").getAttribute("aria-hidden")]).toEqual(["M", false, "true"]);
  expect([face("ops").textContent, face("ops").hasAttribute("data-emoji"), face("ops").dataset.accent]).toEqual(["🛠️", true, "amber"]);
  // A lone code point is asked for its emoji form; a sequence is left as written.
  expect(["⚓", "🌉", "🧑‍💻"].map((glyph) => chains.botFace({ name: "x", glyph }).textContent)).toEqual(["⚓\uFE0F", "🌉\uFE0F", "🧑‍💻"]);
  expect(slot("ops").dataset.accent).toBe("amber");
  expect(button(floated(), "Archived · 1").getAttribute("aria-expanded")).toBe("false");
  slot("ops").onclick?.();
  expect(go).toHaveBeenCalledWith("ops");
  expect(menu.closeMenu).toHaveBeenCalled();
  // The current bot's slot goes too: it is the way back from Settings or an item view.
  chains.openChains();
  slot("main").onclick?.();
  expect(go).toHaveBeenLastCalledWith("main");
  list = null;
  chains.renderChains();
  expect(rail.hasAttribute("data-on")).toBe(false);
});

it("has no way to create a bot from the browser", () => {
  chains.renderChains();
  chains.openChains();
  for (const root of [floated(), fake(document.querySelector("#chain-rail"))]) {
    expect(root.textContent).not.toContain("New");
    expect(root.querySelector("input")).toBeNull();
    expect(root.querySelectorAll("button").filter((b) => !b.dataset.chain).map((b) => b.textContent)).toEqual(["Archived · 1"]);
  }
  expect(chords.has("shift+o")).toBe(false);
});

// Two corners: what waits on you top right (a count over an unread dot), what runs bottom right (replying over an item running).
it("badges a slot's two corners and says them in its label", () => {
  list = { chains: [chain("main", { waiting: 2, unread: true }), chain("ops", { head: { sessionId: "h", state: "streaming" } }),
    chain("seen", { unread: true }), chain("busy"), chain("idle")], accents };
  running = ["main", "ops", "seen", "busy"];
  chains.openChains();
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

// A badge pulses once as it appears (style.css): the render that saw its corner light marks it, on every surface, and only that render.
it("marks a badge entering only when its corner lights, never on a bot's first render, a redraw or a reopened sidebar", () => {
  const rail = fake(document.querySelector("#chain-rail"));
  const set = (id: string, over: Partial<ChainInfo>) => { list = { ...list!, chains: list!.chains.map((c) => (c.id === id ? { ...c, ...over } : c)) }; };
  const entering = (id: string, root = rail) => slot(id, root).querySelectorAll("[data-enter]").map((b) => b.className.replace("bot-badge ", ""));
  chains.renderChains();
  expect([entering("main"), entering("ops")]).toEqual([[], []]);
  // A count going 2 → 3 rests; a corner lit from empty pulses, on the floated list too.
  chains.openChains();
  set("main", { waiting: 3 });
  set("ops", { waiting: 1 });
  running = ["main"];
  chains.renderChains();
  expect([entering("main"), entering("ops"), entering("ops", floated())]).toEqual([["bot-running"], ["bot-count"], ["bot-count"]]);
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
  chains.openChains();
  expect(slot("main").querySelectorAll("button")).toEqual([]);
  expect(menuOf("main").defaultPrevented).toBe(true);
  expect(menu.openMenu).toHaveBeenLastCalledWith(slot("main"), expect.anything(), "main");
  // Over the grid, anchored to a slot still laid out: Escape or a pick goes back to it.
  expect([menu.stack.length, slot("main").isConnected]).toEqual([2, true]);
  expect([...menu.items.keys()]).toEqual(["Rename…", "Appearance…", "Charter…", "Archive"]);
  menu.items.get("Charter…")!();
  expect(menu.stack.length).toBe(1);
  expect(charter.openCharter).toHaveBeenCalledWith(expect.objectContaining({ id: "main", name: "main" }));
  menuOf("main");
  // Rename… puts the field below the grid, in the list the menu closed back to.
  menu.items.get("Rename…")!();
  expect(menu.stack.length).toBe(1);
  const input = floated().querySelector("input")!;
  expect(input.value).toBe("main");
  expect(input.getAttribute("aria-label")).toBe("Rename main");
  // Its Esc is its own, not the floated list's (menu.ts).
  expect(input.dataset.ownEscape).toBe("");
  expect(floated().querySelector(".field-label")!.textContent).toBe("Name");
  // Under the grid: the list root's second part.
  expect(floated().firstElementChild!.children.indexOf(input.closest("div.px-2")!)).toBe(1);
  api.sendJson.mockResolvedValueOnce(Response.json({ error: 'chain: "ops" exists' }, { status: 409 }));
  input.value = "ops";
  key(input, "Enter");
  await settled();
  expect(floated().textContent).toContain('chain: "ops" exists');
  api.sendJson.mockResolvedValueOnce(Response.json(chain("main", { name: "Home" })));
  const again = floated().querySelector("input")!;
  again.value = "Home";
  key(again, "Enter");
  await settled();
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/main", { name: "Home" }, "PATCH");
  expect(floated().querySelector("input")).toBeNull();
  // The field's focus goes back to its slot, saved or cancelled.
  expect(document.activeElement).toBe(slot("main"));
  menuOf("ops");
  menu.items.get("Rename…")!();
  key(floated().querySelector("input")!, "Escape");
  expect(floated().querySelector("input")).toBeNull();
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

  // Declined: nothing forced. The last active bot's refusal is said in the list, opened again for it.
  confirm.mockReturnValueOnce(false);
  api.sendJson.mockResolvedValueOnce(Response.json({ error: "chain: ops has 1 open", open: 1 }, { status: 409 }));
  menuOf("ops");
  menu.items.get("Archive")!();
  await settled();
  expect(api.sendJson).toHaveBeenCalledTimes(5);
  api.sendJson.mockResolvedValueOnce(Response.json({ error: "chain: ops is the last active chain" }, { status: 400 }));
  menu.closeMenu();
  expect(menu.stack.length).toBe(0);
  menu.items.get("Archive")!();
  await settled();
  expect(floated().textContent).toContain("chain: ops is the last active chain");
});

it("opens a slot's menu on a held finger and eats the click it would have been, not on a moved one or a mouse", () => {
  vi.useFakeTimers();
  try {
    chains.openChains();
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
  chains.openChains();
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
  chains.openChains();
  button(floated(), "Archived · 1").onclick?.();
  const back = floated().querySelector("[aria-label='Unarchive old']")!;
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

// One key for the sidebar: the docked rail where it is laid out, kept in pier.rail; the floated list below 64rem.
it("⌘B hides and shows the docked rail, remembered, and opens the floated list where there is no rail", () => {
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
  expect(menu.openPanel).not.toHaveBeenCalled();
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
  expect(menu.openPanel).toHaveBeenCalledTimes(1);
  expect(rail.hasAttribute("data-on")).toBe(true);
  docked = true;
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

// The floated grid is walked by menu.ts's own keydown, not the rail's: the real panel, not this file's stack.
it("walks the floated grid two ways through the open panel's keys", async () => {
  list!.chains.push(chain("a", { createdAt: 4 }), chain("b", { createdAt: 5 }), chain("c", { createdAt: 6 }));
  chains.openChains();
  const content = menu.openPanel.mock.calls[0]![1];
  vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 800, matchMedia: () => ({ matches: false, addEventListener: vi.fn() }), addEventListener: vi.fn(), removeEventListener: vi.fn() });
  const real = await vi.importActual<typeof import("./menu.js")>("./menu.js");
  const panel = fake(real.openPanel(document.querySelector<HTMLElement>("#chat-title")!, content, "Bots"));
  shortLastRow(panel);
  slot("ops", panel).focus();
  expect(keydown(document, "ArrowDown")).toBe(true);
  expect(document.activeElement).toBe(slot("c", panel));
  expect(keydown(document, "ArrowLeft")).toBe(true);
  expect(document.activeElement).toBe(slot("b", panel));
  expect(keydown(document, "ArrowUp")).toBe(true);
  expect(document.activeElement).toBe(slot("main", panel));
  // ⌃N keeps the walk in order, across the row's end.
  slot("a", panel).focus();
  const ctrlN = Object.assign(new Event("keydown", { cancelable: true }), { key: "n", altKey: false, metaKey: false, shiftKey: false, ctrlKey: true });
  document.dispatchEvent(ctrlN);
  expect(ctrlN.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(slot("b", panel));
  real.closeMenu();
});

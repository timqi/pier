// The sidebar's rows, the bar's lead and retained row controls; layout and navigation run in the browser fixture.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NOT_IN_LEDGER, type ChainMember } from "../../core/types.js";
import { fake, installPage, type FakeDocument } from "./dom.testkit.js";

const menu = vi.hoisted(() => ({ closeMenu: vi.fn(), openMenu: vi.fn() }));
vi.mock("./menu.js", async (actual) => ({ ...(await actual<typeof import("./menu.js")>()), ...menu }));
const sidebar = vi.hoisted(() => ({ openSidebar: vi.fn(), closeSidebar: vi.fn(), sidebarDocked: vi.fn(() => false), sidebarReady: vi.fn(() => true) }));
vi.mock("./chains.js", async (actual) => ({ ...(await actual<typeof import("./chains.js")>()), ...sidebar }));
const badge = vi.hoisted(() => vi.fn());
vi.mock("./notifications.js", () => ({ setUnreadBadge: badge }));
const chords = vi.hoisted(() => new Map<string, [() => void, (() => boolean) | undefined]>());
vi.mock("./shortcut.js", () => ({
  chord: (key: string, run: () => void, unless?: () => boolean) => chords.set(key, [run, unless]), modalOpen: () => false,
}));

type Row = import("./drawer.js").SessionInfo;
const row = (id: string, over: Partial<Row> = {}): Row =>
  ({ id, cwd: `/${id}`, title: id, createdAt: 0, state: "idle", unread: false, channel: "web", activeRuns: 0, ...over });
const member = (sessionId: string): ChainMember => ({ sessionId, startedAt: 1, reason: "idle" });
const run = (runId: string, over: Partial<import("../../tasks/types.js").OpenItems["unlisted"][number]> = {}) =>
  ({ runId, name: runId, state: "running", targetSessionId: `s-${runId}`, cwd: null, queuedAt: 0, finishedAt: null, chain: { id: "a", name: "Main", archived: false }, ...over });
let doc: FakeDocument;
let drawer: typeof import("./drawer.js");
let rowCard: typeof import("./row-card.js").rowCard;
/** A row's hover card as text: its status line, then its other lines. */
const tip = (el: unknown): string => { const c = rowCard(el as HTMLElement)!; return [c.status, ...c.lines].join("\n"); };

let sessions: Row[] = [];
let chain: ChainMember[] = [];
let current: string | null = null;
let open: import("../../tasks/types.js").OpenItems | null = null;
let chains: import("../types.js").ChainInfo[] = [];
let listFailed = false;
const openItem = vi.fn();
const itemView = vi.fn();
const reopen = vi.fn();
const onWindow = new Map<string, () => void>();
const stored = new Map<string, string>();
beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks(); chords.clear();
  doc = installPage();
  onWindow.clear(); stored.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) });
  vi.stubGlobal("window", { addEventListener: (name: string, fn: () => void) => onWindow.set(name, fn) });
  drawer = await import("./drawer.js");
  ({ rowCard } = await import("./row-card.js"));
  sessions = []; chain = []; current = null; open = null; chains = []; listFailed = false;
  drawer.initDrawer({ sessions: () => sessions, currentId: () => current, chain: () => chain,
    chains: () => chains, listFailed: () => listFailed, open: () => open, openItem, itemView, reopen });
});
afterEach(() => vi.restoreAllMocks());
const lead = () => doc.querySelector("#status-item")!;
const shown = (sel: string) => doc.querySelector(sel)!.textContent;
/** The sidebar's Items and Sessions sections, in order. */
const sections = () => doc.querySelector("#rail-body")!;
const rows = () => sections().querySelectorAll(".session-open");
const labels = () => rows().map((b) => b.querySelector(".open-item-title")!.textContent);
const item = (key: string) => sections().querySelector(`[data-row-key='${key}']`)!;
const cardOf = (key: string) => rowCard(item(key).querySelector(".session-open") as unknown as HTMLElement)!;
const rail = () => doc.querySelector("#rail-items")!;
const railRows = () => rail().querySelectorAll(".open-item-title").map((t) => t.textContent);
/** The sidebar's Sessions section: every unlisted run, item's live run and live session, apart from the items. */
const railSessions = () => doc.querySelector("#rail-sessions")!;
const railLoose = () => railSessions().querySelectorAll(".open-item-title").map((t) => t.textContent);

it("keeps independent session marks and phase tags", () => {
  const dot = (over: Partial<Row>) => fake(drawer.stateDot(row("x", over))[0] ?? null as never);
  expect(drawer.stateDot(row("x"))).toEqual([]);
  expect(dot({ state: "streaming" }).className).toContain("bg-green-500");
  expect(dot({ unread: true }).className).toContain("bg-amber-500");
  expect(dot({ activeRuns: 2 }).title).toBe("2 subagents running");
  expect(drawer.stateDot(row("x", { phase: "design" }))).toEqual([]);
  expect(dot({ phase: "design", runLive: true }).title).toBe("lead — run queued");
  expect(drawer.phaseTag(row("x"))).toEqual([]);
  expect(fake(drawer.phaseTag(row("x", { phase: "build" }))[0]).title).toBe("lead — building per the design");
});

it("leads with the most urgent row's mark and the row count, and is absent with no rows", () => {
  drawer.renderDrawer();
  expect(lead().classList.contains("hidden")).toBe(true);
  expect(badge).toHaveBeenLastCalledWith(0);
  sessions = [row("run", { state: "streaming" }), row("q", { runLive: true }), row("idle")];
  drawer.renderDrawer();
  expect(lead().classList.contains("hidden")).toBe(false);
  expect(shown("#status-item-count")).toBe("2");
  expect(lead().title).toBe("2 open — run — in progress");
  expect(doc.querySelector("#status-item-state")!.dataset.status).toBe("running");
  sessions = [row("run", { state: "streaming" }), row("done", { unread: true }), row("design", { phase: "design", unread: true })];
  drawer.renderDrawer();
  expect(badge).toHaveBeenLastCalledWith(2);
  // The mark alone, the most urgent row's, no count in it; its word and stage are the tooltip's.
  expect(shown("#status-item-state")).toBe("");
  expect(doc.querySelector("#status-item-state")!.dataset.status).toBe("waiting on you");
  expect(doc.querySelector("#status-item-state")!.hasAttribute("title")).toBe(false);
  expect(lead().title).toBe("3 open — done — needs you · turn finished — not viewed yet");
  expect(lead().getAttribute("aria-label")).toBe(`Status: ${lead().title}`);
  sessions = [];
  open = { items: [{ problem: "a", stage: "", status: "stopped", runs: [] }], unlisted: [] };
  drawer.renderDrawer();
  expect([shown("#status-item-count"), lead().title]).toEqual(["1", "1 open — a — stopped"]);
  expect(doc.querySelector("#status-item-state")!.dataset.status).toBe("stopped");
  open = { items: [], unlisted: [] }; drawer.renderDrawer();
  expect(lead().classList.contains("hidden")).toBe(true);
});

it("leaves the chain off the list and counts the head's unread on the app badge", () => {
  chain = [member("h1"), member("h0")];
  sessions = [row("h1", { unread: true }), row("h0", { state: "streaming" }), row("c", { unread: true })];
  drawer.renderDrawer(); expect(lead().title).toMatch(/^1 open — c — /);
  expect(shown("#status-item-count")).toBe("1");
  expect(badge).toHaveBeenLastCalledWith(2);
  expect(drawer.inProgress(sessions, chain).map((s) => s.id)).toEqual(["c"]);
});

it("lists the items, then every session — an item's run's too — under their own head, short titles, visible questions and metadata, one control a row with the full wording as its tooltip", () => {
  vi.spyOn(Date, "now").mockReturnValue(10 * 60_000);
  sessions = [row("s-lead", { state: "streaming" }), row("free", { unread: true }), row("queued", { phase: "build", runLive: true })];
  open = { items: [
    { problem: "原始完整问题", title: "稳定标题", stage: "waiting on you: 是否合并？授权只限本分支。", status: "waiting on you", runs: [run("lead", { state: "succeeded", queuedAt: 1, finishedAt: 0 })] },
    { problem: "merged", stage: "restart pending", status: "wrapping up", runs: [] },
    { problem: "gone", stage: "", status: "stopped", runs: [run("missing", { state: NOT_IN_LEDGER, targetSessionId: null })] },
    { problem: "auth", stage: "实现中", status: "running", runs: [run("work", { name: "auth review", queuedAt: 5 * 60_000, usual: 8 * 60_000 })], openedAt: 0, tree: { runs: 7, running: 2, queued: 0 } },
  ], unlisted: [run("q", { name: "Queued one", state: "queued", targetSessionId: null })] };
  drawer.renderDrawer();
  // The server's order, whatever each row's status; the sidebar keeps the items apart from the rest.
  expect(labels()).toEqual(["原始完整问题", "merged", "gone", "auth", "Queued one", "auth review", "s-lead", "free", "queued"]);
  // The item's lead session and its live run are in both sections; the bar counts each item once.
  expect(shown("#status-item-count")).toBe("7");
  expect(sections().querySelectorAll("[data-list]").map((list) => list.children.map((li) => li.dataset.rowKey))).toEqual(
    [["item:原始完整问题", "item:merged", "item:gone", "item:auth"], ["run:q", "run:work", "session:s-lead", "session:free", "session:queued"]]);
  expect([shown("#rail-items-head"), shown("#rail-sessions-head")]).toEqual(["Items \u00b7 4", "Sessions \u00b7 5"]);
  expect(railRows()).toEqual(["原始完整问题", "merged", "gone", "auth"]);
  expect(railLoose()).toEqual(["Queued one", "auth review", "s-lead", "free", "queued"]);
  // An item is titled by its problem, its topic tags' name; the runs' name is the tooltip's.
  expect(lead().title).toBe("7 open — 原始完整问题 (稳定标题) — needs you · 10m · 是否合并？授权只限本分支。");
  // The question's first clause is the second line; the wait and the rest are the tooltip's.
  const mark = (key: string) => item(key).querySelector(".item-mark")!;
  const phrase = (key: string) => item(key).querySelector(".open-item-phrase")!.textContent;
  expect(phrase("item:原始完整问题")).toBe("是否合并？");
  expect(phrase("item:auth")).toBe("实现中");
  // The status label before the phrase tells waiting, done and stopped apart at a glance; a row in progress has its stage.
  const word = (key: string) => item(key).querySelector(".open-item-state")!.textContent;
  expect(["item:原始完整问题", "item:merged", "item:gone", "item:auth", "run:q"].map(word)).toEqual(["Needs you", "Done", "Stopped", "", "Queued"]);
  // Each row's mark is its status, the same on every surface, no count.
  expect(["item:原始完整问题", "item:merged", "item:gone", "item:auth", "session:free", "run:q", "session:queued"].map((k) => mark(k).dataset.status))
    .toEqual(["waiting on you", "wrapping up", "stopped", "running", "waiting on you", "queued", "queued"]);
  const status = (key: string) => cardOf(key).status.split(" · ")[0];
  expect([status("item:merged"), status("item:gone")]).toEqual(["done", "stopped"]);
  expect([mark("item:auth").textContent, cardOf("item:auth").status]).toEqual(["", "in progress · 2 active · 实现中 · usually ~8m"]);
  expect([status("run:q"), status("item:原始完整问题")]).toEqual(["queued", "needs you"]);
  // How long each row has been in its status: a live run's queueing, a finished one's end, a session's last activity.
  const time = (key: string) => item(key).querySelector(".open-item-time")!.textContent;
  expect(["item:原始完整问题", "item:merged", "item:auth", "run:q", "session:free"].map(time)).toEqual(["10m", "", "5m", "10m", "10m"]);
  expect(sections().querySelectorAll(".open-item-status, .open-item-meta, .open-item-expected, .running-dot")).toHaveLength(0);
  // The usual time and the metadata are the tooltip's and the label's, never a line of their own.
  expect(item("item:auth").querySelector("button")!.getAttribute("aria-label")).toBe("auth · in progress · 2 active · 5m · usually ~8m");
  expect(tip(item("item:gone").querySelector(".session-open"))).toContain(NOT_IN_LEDGER);
  expect(sections().querySelectorAll(".row-status")).toHaveLength(0);
  expect(sections().querySelectorAll(".topic-dot")).toHaveLength(0);
  expect(phrase("session:free")).toBe("turn finished — not viewed yet");
  // An item's row has its menu's ⋯ beside the row's one control; a run's or a session's has nothing else, a lead's its workers' toggle.
  expect(sections().querySelectorAll(".open-item").map((li) => li.querySelectorAll("button").length)).toEqual([2, 2, 2, 2, 1, 1, 1, 1, 2]);
  expect(tip(item("item:原始完整问题").querySelector(".session-open"))).toBe("needs you · 10m · 是否合并？授权只限本分支。\n稳定标题");
  expect(tip(item("item:auth").querySelector(".session-open"))).toBe("in progress · 2 active · 实现中 · usually ~8m\nauth review\nopen 10m \u00b7 elapsed 5m \u00b7 7 runs behind this item, 2 active \u2014 its own and the ones they launched");
  expect(tip(item("item:merged").querySelector(".session-open"))).toBe("done · restart pending");
  item("item:原始完整问题").querySelector(".session-open")!.onclick?.();
  expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ problem: "原始完整问题" }), undefined);
  // A pick closes the drawer it was made in, and any menu over it.
  expect(menu.closeMenu).toHaveBeenCalled();
  expect(sidebar.closeSidebar).toHaveBeenCalledOnce();
  expect(item("item:auth").querySelector(".item-more")!.getAttribute("aria-label")).toBe("Actions for auth");
  choose(item("item:auth"), "Item view");
  expect(itemView).toHaveBeenCalledWith("auth", undefined);
});

it("lists an item's live run in Sessions though /api/sessions leaves its fresh worker session out, wearing the item's bot", () => {
  const info = (id: string, name: string) => ({ id, name, createdAt: 1, unread: false, waiting: 0, accent: "indigo" });
  chains = [info("a", "Main"), info("b", "Ops")];
  const ops = { id: "b", name: "Ops", archived: false };
  sessions = [row("s-reused", { runLive: true, unread: true })];
  open = { items: [{ problem: "p", stage: "", status: "running", chain: ops, runs: [
    run("fresh", { name: "worker", title: "p" }), run("reused", { state: "queued", title: "p" }), run("old", { state: "succeeded" }),
  ] }], unlisted: [] };
  drawer.renderDrawer();
  // A finished run has no row; a live one's session has no row of its own beside it. A run's row is its own name, not its
  // session's creation name, which titles the item.
  expect(railLoose()).toEqual(["worker", "reused"]);
  expect(railSessions().querySelectorAll("[data-row-key]").map((li) => li.dataset.rowKey)).toEqual(["run:fresh", "run:reused"]);
  expect(cardOf("run:fresh").who).toBe("Ops");
  // The held session's unread turn stays on the run's row that stands in for it.
  const mark = (key: string) => item(key).querySelector(".item-mark")!.dataset.status;
  expect([mark("run:fresh"), mark("run:reused")]).toEqual(["running", "waiting on you"]);
  expect(item("run:reused").querySelector(".open-item-phrase")!.textContent).toBe("turn finished — not viewed yet");
  expect(shown("#status-item-count")).toBe("1");
  item("run:fresh").querySelector(".session-open")!.onclick?.();
  expect(openItem).toHaveBeenLastCalledWith(expect.objectContaining({ direct: true, runs: [expect.objectContaining({ runId: "fresh", targetSessionId: "s-fresh" })] }), undefined);
});

it("keeps controls and focus on problem identity across title and state refreshes", () => {
  open = { items: [
    { problem: "first", title: "short", stage: "", status: "running", runs: [run("r")] },
    { problem: "second", title: "short", stage: "", status: "running", runs: [run("r")] },
  ], unlisted: [] };
  drawer.renderDrawer();
  const second = item("item:second");
  const control = second.querySelector(".session-open")!;
  control.focus();
  open.items[1] = { ...open.items[1]!, stage: "new phase", runs: [run("r2", { name: "a long steering prompt", targetSessionId: "s-r" })] };
  drawer.renderDrawer();
  expect(item("item:second")).toBe(second);
  expect(doc.activeElement).toBe(control);
  expect(second.querySelector(".open-item-title")!.textContent).toBe("second");
  second.querySelector(".session-open")!.onclick?.();
  expect(openItem).toHaveBeenLastCalledWith(expect.objectContaining({ problem: "second", runs: [{ runId: "r2", targetSessionId: "s-r" }] }), undefined);
  expect(second.querySelector(".session-open")!.getAttribute("aria-current")).toBeNull();
});

it("retains same-titled designs on refresh, focus and navigation", () => {
  const name = "Same design name";
  open = { items: ["held", "first", "second"].map((id) => ({
    problem: id, title: name, stage: "", status: "waiting on you",
    runs: [run(`root-${id}`, { name, state: "succeeded", targetSessionId: id })],
  })), unlisted: [] };
  drawer.renderDrawer();
  expect(shown("#status-item-count")).toBe("3");
  expect(labels()).toEqual(["held", "first", "second"]);
  const first = item("item:first");
  const control = first.querySelector(".session-open")!;
  control.focus();
  open.items[1] = { ...open.items[1]!, runs: [run("followup", { name: "New steering title", state: "succeeded", targetSessionId: "first" })] };
  open.items.reverse();
  drawer.renderDrawer();
  expect(labels()).toEqual(["second", "first", "held"]);
  expect(item("item:first")).toBe(first);
  expect(doc.activeElement).toBe(control);
  for (const id of ["first", "second", "held"]) {
    const node = item(`item:${id}`);
    node.querySelector(".session-open")!.onclick?.();
    expect(openItem).toHaveBeenLastCalledWith(expect.objectContaining({ problem: id,
      runs: [{ runId: id === "first" ? "followup" : `root-${id}`, targetSessionId: id }] }), undefined);
  }
});

it("says where a design's wait is answered: the phrase when nothing else is, the tooltip always", () => {
  vi.spyOn(Date, "now").mockReturnValue(2 * 3_600_000);
  open = { items: [
    { problem: "rail", stage: "two layouts", status: "waiting on you", waitsIn: "d", runs: [run("r", { state: "succeeded", finishedAt: 0, targetSessionId: "d" })] },
    { problem: "bare", stage: "", status: "waiting on you", waitsIn: "e", runs: [run("q", { state: "succeeded", finishedAt: 0, targetSessionId: "e" })] },
  ], unlisted: [] };
  drawer.renderDrawer();
  const phrase = (key: string) => item(key).querySelector(".open-item-phrase")!.textContent;
  expect(phrase("item:rail")).toBe("two layouts");
  expect(phrase("item:bare")).toBe("in the design session");
  expect(tip(item("item:rail").querySelector(".session-open"))).toBe("needs you · in the design session · 2h · two layouts\nr");
});

// An item's click lands in the conversation, so no item row is current, even on its own run's or wait's session.
it("marks only a session's row current, never an item's", () => {
  current = "answer";
  open = { items: [
    { problem: "d", stage: "", status: "waiting on you", waitsIn: "answer", runs: [run("first", { state: "succeeded", targetSessionId: "answer" })] },
  ], unlisted: [] };
  drawer.renderDrawer();
  item("item:d").querySelector(".session-open")!.onclick?.();
  expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ problem: "d", waitsIn: "answer" }), undefined);
  expect(item("item:d").querySelector(".session-open")!.getAttribute("aria-current")).toBeNull();
  current = "solo";
  sessions = [row("solo", { state: "streaming" })];
  drawer.renderDrawer();
  expect(item("session:solo").querySelector(".session-open")!.getAttribute("aria-current")).toBe("page");
});

// A row whose click leaves the conversation for a session says so in its label and tooltip; no glyph, so the row's width never changes.
it("marks a row whose click opens a session, never an item's, which lands in the conversation", () => {
  current = "s-here";
  open = { items: [
    { problem: "work", stage: "", status: "running", runs: [run("w")] },
    { problem: "ask", stage: "waiting on you: which?", status: "waiting on you", runs: [run("a", { state: "succeeded" })] },
    { problem: "bare", stage: "", status: "wrapping up", runs: [] },
    { problem: "here", stage: "", status: "running", runs: [run("h", { targetSessionId: "s-here" })] },
  ], unlisted: [] };
  sessions = [row("solo", { state: "streaming" })];
  drawer.renderDrawer();
  const away = (key: string) => item(key).querySelector(".session-open")!.getAttribute("aria-label")!.endsWith("opens its session");
  expect(["item:work", "item:ask", "item:bare", "item:here", "session:solo"].map(away)).toEqual([false, false, false, false, true]);
  const main = item("item:work").querySelector(".session-open")!;
  expect(main.getAttribute("aria-label")).toBe("work · in progress");
  expect(tip(main).split("\n")).toEqual(["in progress", "w", expect.stringMatching(/^elapsed /)]);
  expect(item("session:solo").querySelector(".session-open")!.getAttribute("aria-label")).toMatch(/opens its session$/);
  expect(item("item:ask").querySelector(".session-open")!.getAttribute("aria-label")).toBe("ask · needs you");
  main.onclick?.();
  expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ problem: "work" }), undefined);
});

// Before `GET /api/chains` answers the sidebar cannot open: the lead is disabled and says why — loading, or a failed
// read being retried — and the list's answer enables it.
it("disables the lead until the sidebar can open", () => {
  sidebar.sidebarReady.mockReturnValue(false);
  sessions = [row("a", { state: "streaming" })];
  drawer.renderDrawer();
  expect([lead().disabled, lead().title.split("\n").at(-1)]).toEqual([true, "Loading the sidebar…"]);
  listFailed = true;
  drawer.renderDrawer();
  expect([lead().disabled, lead().title.split("\n").at(-1)]).toEqual([true, "Could not load the sidebar — retrying"]);
  expect(lead().getAttribute("aria-label")).toMatch(/Could not load the sidebar — retrying$/);
  listFailed = false;
  sidebar.sidebarReady.mockReturnValue(true);
  drawer.renderDrawer();
  expect([lead().disabled, lead().title.includes("Loading")]).toEqual([false, false]);
});

it("opens the sidebar on its most urgent row from the lead and ⌘⇧P", () => {
  current = "b";
  sessions = [row("a", { state: "streaming" }), row("b", { unread: true })];
  drawer.renderDrawer(); lead().onclick?.();
  expect(sidebar.openSidebar).toHaveBeenLastCalledWith(lead(), expect.any(Function));
  // With no item, the Sessions section's rows, in their order; the one waiting on you is the lead's.
  expect(labels()).toEqual(["a", "b"]);
  expect(sidebar.openSidebar.mock.lastCall![1]()).toBe(rows()[1]);
  expect(rows().map((b) => b.getAttribute("aria-current"))).toEqual([null, "page"]);
  rows()[0]!.focus();
  chords.get("shift+p")![0](); expect(sidebar.openSidebar).toHaveBeenLastCalledWith(rows()[0], expect.any(Function));
  expect(chords.get("shift+p")![1]).toBeTypeOf("function");
  // Stopped outranks running, wherever it is listed.
  open = { items: [{ problem: "i", stage: "", status: "running", runs: [run("r")] }, { problem: "s", stage: "", status: "stopped", runs: [] }], unlisted: [] };
  sessions = [row("a", { state: "streaming" })];
  drawer.renderDrawer();
  expect([sidebar.openSidebar.mock.lastCall![1](), doc.querySelector("#status-item-state")!.dataset.status]).toEqual([item("item:s").querySelector(".session-open"), "stopped"]);
  item("session:a").querySelector(".session-open")!.onclick?.();
  expect(openItem).toHaveBeenCalledWith(expect.objectContaining({ direct: true, runs: [{ runId: "a", targetSessionId: "a" }] }), undefined);
});


it("trims a stage to its first clause, a question keeping its mark, never inside a version or a file name", async () => {
  const { stagePhrase } = await import("./open-items.js");
  const { openItemPresentation } = await import("../../core/open-items.js");
  const phrase = (stage: string, status: "running" | "waiting on you" = "running") =>
    stagePhrase(openItemPresentation({ problem: "p", stage, status, runs: [] }, 0));
  expect(phrase("waiting on you: merge chat-layout? review clean after round 2", "waiting on you")).toBe("merge chat-layout?");
  expect(phrase("Cobo 按策略拒签 input #0，需把 0x21 哈希发 Cobo 加白后重提")).toBe("Cobo 按策略拒签 input #0");
  expect(phrase("release v0.4.20 from main.ts. Then tag it")).toBe("release v0.4.20 from main.ts");
  expect(phrase("开发中：待办状态化、间距统一")).toBe("开发中：待办状态化、间距统一");
  expect(phrase("")).toBe("");
});

// Every chain's items in the server's order, each wearing its bot's face; an archived chain's offers to reopen it.
it("faces every chain's rows with their bot, keeps the server's order, and reopens an archived chain's item", () => {
  const c = (id: string, name: string, archived = false) => ({ id, name, archived });
  const info = (id: string, name: string, accent: string, glyph?: string) => ({ id, name, createdAt: 1, unread: false, waiting: 0, accent, ...(glyph ? { glyph } : {}) });
  chains = [info("a", "Main", "indigo"), info("b", "Ops", "violet", "🛠"), info("z", "Past", "amber")];
  open = { items: [
    { problem: "other", stage: "", status: "running", runs: [], chain: c("b", "Ops") },
    { problem: "here", stage: "", status: "running", runs: [], chain: c("a", "Main") },
    { problem: "asks", stage: "", status: "waiting on you", runs: [], chain: c("b", "Ops") },
    { problem: "old", stage: "", status: "running", runs: [], chain: c("z", "Past", true) },
  ], unlisted: [] };
  drawer.renderDrawer();
  expect(labels()).toEqual(["other", "here", "asks", "old"]);
  // A row wears its bot's face, the shown chain's too, in its own ramp; the name is the face's tooltip and in the row's label.
  const bot = (key: string) => item(key).querySelector(".open-item-bot")!;
  const face = (key: string) => [cardOf(key).who, bot(key).querySelector(".bot-face")!.getAttribute("data-accent"), bot(key).textContent];
  expect([face("item:a/here"), face("item:b/asks"), face("item:z/old")]).toEqual([["Main", "indigo", "M"], ["Ops", "violet", "🛠\uFE0F"], ["Past · archived", "amber", "P"]]);
  expect(item("item:b/asks").querySelector(".session-open")!.getAttribute("aria-label")).toBe("asks · needs you · Ops");
  item("item:b/other").querySelector(".session-open")!.onclick?.();
  expect(openItem).toHaveBeenLastCalledWith(expect.objectContaining({ problem: "other" }), "b");
  choose(item("item:b/other"), "Item view");
  expect(itemView).toHaveBeenLastCalledWith("other", "b");
  const reopenButton = (key: string) => item(key).querySelector(".open-item-reopen")!;
  expect(reopenButton("item:b/other")).toBeNull();
  expect(reopenButton("item:z/old").textContent).toBe("Open its bot");
  reopenButton("item:z/old").onclick?.();
  expect(reopen).toHaveBeenCalledWith("z", "old");
});

// Every chain's head reply counts on the app icon, and no head is an In progress row.
it("counts each chain's unread head on the badge and leaves every head off the list", () => {
  const info = (id: string, head: string, unread: boolean) =>
    ({ id, name: id, createdAt: 1, unread, waiting: 0, accent: "indigo", head: { sessionId: head, state: "idle" as const } });
  chains = [info("a", "ha", true), info("b", "hb", true), info("c", "hc", false)];
  sessions = [row("ha", { unread: true }), row("hb", { unread: true }), row("x", { unread: true })];
  drawer.renderDrawer();
  expect(badge).toHaveBeenLastCalledWith(3);
  expect(drawer.inProgress(sessions, chain, chains).map((s) => s.id)).toEqual(["x"]);
});

// Shown from another chain, the first chain's earlier members are still that chain's, never In progress rows.
it("leaves every chain's earlier members off the list and the badge", () => {
  chain = [member("s1")];
  sessions = [row("old", { unread: true, member: "main" }), row("s1", { member: "sec" }), row("x", { unread: true })];
  drawer.renderDrawer();
  expect(shown("#status-item-count")).toBe("1");
  expect(badge).toHaveBeenLastCalledWith(1);
  expect(drawer.inProgress(sessions, chain).map((s) => s.id)).toEqual(["x"]);
});

/** A Close's Undo window running out (drawer.ts UNDO_MS). */
const lapse = () => vi.advanceTimersByTime(5000);
const undoOf = (li: { querySelector: (s: string) => unknown }) => fake(li.querySelector(".item-undo"));
type Entry = { label: string; hint?: string; disabled?: boolean; separatorBefore?: boolean; onSelect: () => void };
/** The sidebar row's menu as its ⋯ opens it, the ⋯ focused first: the menu hands the focus back to it. */
const menuOf = (li: ReturnType<typeof item>): Entry[] => {
  const more = li.querySelector(".item-more")!;
  more.focus();
  more.onclick?.();
  return menu.openMenu.mock.lastCall![1] as Entry[];
};
/** Its entry `label` chosen. */
const choose = (li: ReturnType<typeof item>, label: string): void => menuOf(li).find((e) => e.label === label)!.onSelect();

// A row's Close waits out its Undo, then the row leaves before the server answers; the stream's re-read agrees, a refusal brings it back.
it("defers an item row's Close behind Undo, keeps focus in the list, and restores it with the error on a refusal", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const c = { id: "a", name: "Main", archived: false };
  const asked: string[] = [];
  let answer: { ok: boolean; status: number; json: () => Promise<unknown> } = { ok: true, status: 200, json: async () => ({ closed: "auth" }) };
  const fetcher = vi.fn(async (url: string, init: RequestInit) => { asked.push(`${String(init.method)} ${url}`); return answer; });
  vi.stubGlobal("fetch", fetcher);
  open = { items: [{ problem: "auth", stage: "", status: "running", runs: [], chain: c }, { problem: "sign in", stage: "", status: "running", runs: [], chain: c }], unlisted: [] };
  sessions = [row("solo", { state: "streaming" })];
  drawer.renderDrawer();
  const close = (key: string) => choose(item(key), "Mark done");
  expect(item("session:solo").querySelector(".item-more")).toBeNull();
  Object.defineProperty(item("item:a/auth"), "offsetHeight", { value: 52 });
  close("item:a/auth");
  // In place and as tall, nothing sent: the row reads `Closed — Undo`, its Undo focused, the bar no longer counting it.
  expect(item("item:a/auth").textContent).toBe("Closed \u2014Undo");
  expect(item("item:a/auth").style.minHeight).toBe("52px");
  expect(undoOf(item("item:a/auth")).getAttribute("aria-label")).toBe("Undo closing auth");
  expect(doc.activeElement).toBe(undoOf(item("item:a/auth")));
  expect(doc.querySelector("p[role='status']")!.textContent).toBe("auth closed \u2014 Undo for 5 seconds.");
  expect(shown("#status-item-count")).toBe("2");
  vi.advanceTimersByTime(4999);
  expect(asked).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(labels()).toEqual(["sign in", "solo"]);
  expect(sections().querySelector(".item-undo")).toBeNull();
  expect(doc.activeElement).toBe(item("item:a/sign in").querySelector(".session-open"));
  await vi.waitFor(() => expect(asked).toEqual(["POST /api/continuous/items/a/auth/close"]));
  expect(fetcher).toHaveBeenCalledWith("/api/continuous/items/a/auth/close", { method: "POST", keepalive: true });
  open = { items: [open.items[1]!], unlisted: [] };
  drawer.renderDrawer();
  expect(labels()).toEqual(["sign in", "solo"]);

  // Undo sends nothing and gives the row, and the focus, back.
  close("item:a/sign in");
  undoOf(item("item:a/sign in")).onclick?.();
  expect(labels()).toEqual(["sign in", "solo"]);
  expect(doc.activeElement).toBe(item("item:a/sign in").querySelector(".session-open"));
  expect(doc.querySelector("p[role='status']")!.textContent).toBe("sign in kept open.");
  lapse();
  expect(asked).toHaveLength(1);

  answer = { ok: false, status: 404, json: async () => ({ error: "no open item \"sign in\"" }) };
  close("item:a/sign in");
  lapse();
  expect(labels()).toEqual(["solo"]);
  await vi.waitFor(() => expect(labels()).toEqual(["sign in", "solo"]));
  const list = sections().querySelector("[data-list]")!;
  expect(list.children[0]!.textContent).toBe("no open item \"sign in\"");
  expect(list.children[0]!.className).toContain("text-red-600");

  // The next Close takes that refusal off the top: focus lands on the row that took the closed one's place.
  answer = { ok: true, status: 200, json: async () => ({ closed: "sign in" }) };
  open = { items: [open.items[0]!, { problem: "deploy", stage: "", status: "running", runs: [], chain: c }], unlisted: [] };
  drawer.renderDrawer();
  close("item:a/sign in");
  expect(sections().querySelector("[data-list]")!.children[0]!.textContent).toBe("Closed \u2014Undo");
  lapse();
  expect(labels()).toEqual(["deploy", "solo"]);
  expect(doc.activeElement).toBe(item("item:a/deploy").querySelector(".session-open"));
  vi.useRealTimers();
});

// Each Close keeps its own Undo window; a page that hides or leaves sends every waiting one at once.
it("times each deferred Close on its own and sends the waiting ones when the page hides or leaves", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const c = { id: "a", name: "Main", archived: false };
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url.split("/")[5]!); return { ok: true, status: 200, json: async () => ({}) }; }));
  const items = ["one", "two", "three", "four"].map((problem) => ({ problem, stage: "", status: "running" as const, runs: [], chain: c }));
  open = { items, unlisted: [] };
  drawer.renderDrawer();
  const close = (problem: string) => choose(item(`item:a/${problem}`), "Mark done");
  close("one");
  vi.advanceTimersByTime(2000);
  close("two");
  expect(rail().querySelectorAll(".item-undo")).toHaveLength(2);
  vi.advanceTimersByTime(3000);
  expect(asked).toEqual(["one"]);
  vi.advanceTimersByTime(2000);
  expect(asked).toEqual(["one", "two"]);
  close("three");
  let hidden = false;
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => hidden ? "hidden" : "visible" });
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(asked).toEqual(["one", "two"]);
  hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(asked).toEqual(["one", "two", "three"]);
  close("four");
  onWindow.get("pagehide")!();
  vi.advanceTimersByTime(5000);
  expect(asked).toEqual(["one", "two", "three", "four"]);
  vi.useRealTimers();
});

// The stream's re-read lands while a Close waits: the waiting row is neither a live row again nor gone with its Undo.
it("keeps a waiting Close's Undo through a re-read of the items, and sends it once though the item left another way", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const c = { id: "a", name: "Main", archived: false };
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url.split("/")[5]!); return { ok: true, status: 200, json: async () => ({}) }; }));
  const of = (problem: string, status: "running" | "waiting on you" = "running") => ({ problem, stage: "", status, runs: [], chain: c });
  open = { items: [of("auth"), of("deploy")], unlisted: [] };
  drawer.renderDrawer();
  choose(item("item:a/auth"), "Mark done");

  // Another item arrives and the waiting one changes state: its row is still the Undo, uncounted.
  open = { items: [of("auth", "waiting on you"), of("deploy"), of("billing")], unlisted: [] };
  drawer.renderDrawer();
  expect(labels()).toEqual(["deploy", "billing"]);
  expect(item("item:a/auth").textContent).toBe("Closed \u2014Undo");
  expect(rail().querySelectorAll(".item-undo")).toHaveLength(1);
  expect(shown("#rail-items-head")).toBe("Items \u00b7 2");
  expect(asked).toEqual([]);

  // Closed elsewhere meanwhile: the Undo leaves with the item and its timer, and no Close is sent.
  open = { items: [of("deploy"), of("billing")], unlisted: [] };
  drawer.renderDrawer();
  expect(rail().querySelector(".item-undo")).toBeNull();
  lapse();
  await Promise.resolve();
  expect(asked).toEqual([]);
  expect(labels()).toEqual(["deploy", "billing"]);
  vi.useRealTimers();
});

// One count of an item's runs, running and queued — what Stop cancels — in the tooltips, never on the mark; the mark is
// the item's status, whatever runs it still has in flight.
it("says an item's runs in flight in its mark's tooltip, no count on it", () => {
  open = { items: [
    { problem: "idle", stage: "", status: "wrapping up", runs: [], tree: { runs: 3, running: 0, queued: 0 } },
    { problem: "retried", stage: "", status: "stopped", runs: [], tree: { runs: 2, running: 1, queued: 0 } },
    { problem: "one", stage: "", status: "running", runs: [], tree: { runs: 1, running: 1, queued: 0 } },
    { problem: "lined", stage: "", status: "running", runs: [], tree: { runs: 3, running: 1, queued: 1 } },
    { problem: "asks", stage: "", status: "waiting on you", runs: [], tree: { runs: 4, running: 2, queued: 0 } },
  ], unlisted: [] };
  drawer.renderDrawer();
  const mark = (key: string) => item(key).querySelector(".item-mark")!;
  expect(["item:idle", "item:retried", "item:one", "item:lined", "item:asks"].map((k) => [mark(k).dataset.status, mark(k).textContent, cardOf(k).status]))
    .toEqual([["wrapping up", "", "done"], ["stopped", "", "stopped · 1 active"], ["running", "", "in progress · 1 active"], ["running", "", "in progress · 2 active"],
      ["waiting on you", "", "needs you · 2 active"]]);
  expect(tip(item("item:idle").querySelector(".session-open"))).toContain("3 runs behind this item, 0 active");
  // The mark is part of the row's one control; nothing under the row.
  expect(mark("item:lined").parentElement).toBe(item("item:lined").querySelector(".session-open"));
  expect(item("item:lined").querySelectorAll("ul")).toHaveLength(0);
});

// The sidebar's Items section (§侧边栏): its own head and empty line, chips and tooltips, nodes kept across a refresh,
// a Close's Undo in place and a refusal said atop its list.
it("fills the rail's Items section, closes behind Undo and says a refusal atop its list", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const c = { id: "a", name: "Main", archived: false };
  const asked: string[] = [];
  let answer: { ok: boolean; status: number; json: () => Promise<unknown> } = { ok: true, status: 200, json: async () => ({ closed: "auth" }) };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { asked.push(`${String(init.method)} ${url}`); return answer; }));
  drawer.renderDrawer();
  expect(rail().getAttribute("aria-labelledby")).toBe("rail-items-head");
  expect(shown("#rail-items-head")).toBe("Items");
  expect(rail().textContent).toContain("Nothing open");
  open = { items: [
    { problem: "auth", stage: "", status: "running", runs: [], chain: c, openedAt: Date.now() - 2 * 3_600_000 },
    { problem: "asks", stage: "", status: "waiting on you", runs: [], chain: { id: "b", name: "Ops", archived: false } },
    { problem: "deploy", stage: "", status: "running", runs: [], chain: c },
  ], unlisted: [] };
  sessions = [row("solo", { state: "streaming" })];
  drawer.renderDrawer();
  expect(shown("#rail-items-head")).toBe("Items · 3");
  expect(labels()).toEqual(["auth", "asks", "deploy", "solo"]);
  expect(item("item:a/auth").querySelector(".open-item-time")!.textContent).toBe("2h");
  expect(tip(item("item:a/auth").querySelector("button"))).toBe("in progress\nopen 2h");
  // A refresh keeps the node.
  const before = item("item:a/auth");
  open = { ...open, items: [{ ...open.items[0]!, stage: "signing in" }, ...open.items.slice(1)] };
  drawer.renderDrawer();
  expect(item("item:a/auth")).toBe(before);
  // Mark done: `Closed — Undo` in place, the drawer left open, then gone; focus stays in the Items list.
  choose(item("item:a/auth"), "Mark done");
  expect(item("item:a/auth").textContent).toBe("Closed \u2014Undo");
  expect(sidebar.closeSidebar).not.toHaveBeenCalled();
  expect(shown("#rail-items-head")).toBe("Items · 2");
  expect(doc.activeElement).toBe(undoOf(item("item:a/auth")));
  lapse();
  expect(railRows()).toEqual(["asks", "deploy"]);
  // The row that took its place takes the focus; the session sits in its own section.
  expect(doc.activeElement).toBe(item("item:b/asks").querySelector(".session-open"));
  expect(railLoose()).toEqual(["solo"]);
  await vi.waitFor(() => expect(asked).toEqual(["POST /api/continuous/items/a/auth/close"]));
  open = { ...open, items: open.items.slice(1) };
  drawer.renderDrawer();
  // Refused: the row is back, the sentence atop the Items list.
  answer = { ok: false, status: 409, json: async () => ({ error: "auth is still running" }) };
  choose(item("item:b/asks"), "Mark done");
  lapse();
  expect(railRows()).toEqual(["deploy"]);
  await vi.waitFor(() => expect(railRows()).toEqual(["asks", "deploy"]));
  const list = rail().querySelector("[data-list]")!;
  expect(list.children[0]!.textContent).toBe("auth is still running");
  expect(list.children[0]!.className).toContain("text-red-600");
  // Said where it is read: the drawer was shut, so the sidebar comes on screen, the drawer's focus on the sentence;
  // a rail ⌘B hid is shown without taking the focus from where the user is typing.
  expect(sidebar.openSidebar).toHaveBeenCalledOnce();
  const to = (sidebar.openSidebar.mock.calls[0] as unknown as [unknown, () => unknown])[1];
  expect([to(), list.children[0]!.tabIndex]).toEqual([list.children[0], -1]);
  sidebar.sidebarDocked.mockReturnValueOnce(true);
  expect(to()).toBeNull();
  // The refusal stands while its row does: closed another way, the sentence leaves with it.
  const kept = open;
  open = { ...open, items: [open.items[1]!] };
  drawer.renderDrawer();
  expect(railRows()).toEqual(["deploy"]);
  expect(rail().textContent).not.toContain("still running");
  open = kept;
  drawer.renderDrawer();
  // On screen already, the docked rail or the open drawer: nothing opens and the focus stays where it is.
  vi.spyOn(Object.getPrototypeOf(rail()) as { getClientRects: () => object[] }, "getClientRects").mockReturnValue([{}]);
  choose(item("item:b/asks"), "Mark done");
  lapse();
  await vi.waitFor(() => expect(rail().querySelector("[data-list]")!.children[0]!.textContent).toBe("auth is still running"));
  expect(sidebar.openSidebar).toHaveBeenCalledOnce();
  // The next Close takes it down.
  answer = { ok: true, status: 200, json: async () => ({ closed: "asks" }) };
  choose(item("item:b/asks"), "Mark done");
  lapse();
  expect(railRows()).toEqual(["deploy"]);
  expect(rail().textContent).not.toContain("still running");
  vi.useRealTimers();
});

// An item row has one ⋯, and the row's own right click and held finger open it: the item view, Mark done and Stop.
it("gives an item row one menu of its item view, Mark done and Stop", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const c = { id: "a", name: "Main", archived: false };
  const asked: string[] = [];
  let answer: { ok: boolean; status: number; json: () => Promise<unknown> } = { ok: true, status: 200, json: async () => ({ stopped: 3 }) };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { asked.push(`${String(init.method)} ${url}`); return answer; }));
  const confirm = vi.fn(() => true);
  vi.stubGlobal("window", { addEventListener: (name: string, fn: () => void) => onWindow.set(name, fn), confirm });
  open = { items: [{ problem: "auth", stage: "", status: "running", runs: [], chain: c, tree: { runs: 4, running: 3, queued: 1, lead: true } },
    { problem: "idle", stage: "", status: "waiting on you", runs: [], chain: c, tree: { runs: 1, running: 0, queued: 0 } },
    { problem: "next", stage: "", status: "running", runs: [], chain: c, tree: { runs: 1, running: 0, queued: 1 } }], unlisted: [] };
  sessions = [row("solo", { state: "streaming" })];
  drawer.renderDrawer();
  const railItem = (key: string) => rail().querySelector(`[data-row-key='${key}']`)!;
  expect(railSessions().querySelector("[data-row-key='session:solo']")!.querySelector(".item-more")).toBeNull();
  const more = railItem("item:a/auth").querySelector(".item-more")!;
  expect([more.getAttribute("aria-label"), more.getAttribute("aria-haspopup")]).toEqual(["Actions for auth", "menu"]);
  more.onclick?.();
  const [anchor, entries, title] = menu.openMenu.mock.calls[0]! as [unknown, Entry[], string];
  expect([anchor, title]).toEqual([more, "auth"]);
  // The whole status line first, picked to list the item's runs — not counted there, the list showing a session once;
  // one count, the tree's running and queued, for Mark done and Stop alike.
  expect(entries.map(({ label, hint, disabled }) => [label, hint, disabled])).toEqual([["Running", "runs", false],
    ["Item view", "its conversation", undefined], ["Mark done", "stops 4 runs", undefined], ["Stop\u2026", "4 active", false]]);
  // The menu opened over the drawer left it open; Item view is a pick that closes it.
  expect(sidebar.closeSidebar).not.toHaveBeenCalled();
  entries[1]!.onSelect();
  expect(itemView).toHaveBeenCalledWith("auth", "a");
  expect(sidebar.closeSidebar).toHaveBeenCalledOnce();
  // A right click on the row opens the same menu on the ⋯, the browser's own kept away; the ⋯'s own is the browser's.
  const right = new Event("contextmenu", { cancelable: true });
  railItem("item:a/auth").querySelector(".session-open")!.dispatchEvent(right);
  expect([right.defaultPrevented, menu.openMenu.mock.lastCall![0], menu.openMenu.mock.calls.length]).toEqual([true, more, 2]);
  const onMore = new Event("contextmenu", { cancelable: true });
  more.dispatchEvent(onMore);
  expect([onMore.defaultPrevented, menu.openMenu.mock.calls.length]).toEqual([false, 2]);
  // Nothing running: Stop is shown, not offered, and Mark done says nothing of runs.
  expect(menuOf(railItem("item:a/idle")).map((e) => [e.label, e.hint, e.disabled])).toEqual([["Needs you", "runs", false],
    ["Item view", "its conversation", undefined], ["Mark done", undefined, undefined], ["Stop\u2026", "nothing active", true]]);
  // A queued run is stopped too: a worker's item asks for its run alone.
  expect(menuOf(railItem("item:a/next")).at(-1)).toMatchObject({ hint: "1 active", disabled: false });
  confirm.mockReturnValueOnce(false);
  choose(railItem("item:a/next"), "Stop\u2026");
  expect(confirm).toHaveBeenLastCalledWith("Stop next? Its run will be cancelled.");

  // Stop asks first; declined, nothing is sent.
  confirm.mockReturnValueOnce(false);
  choose(railItem("item:a/auth"), "Stop\u2026");
  expect(confirm).toHaveBeenLastCalledWith("Stop auth? Its lead and every worker it launched will be cancelled \u2014 4 runs.");
  expect(asked).toEqual([]);
  choose(railItem("item:a/auth"), "Stop\u2026");
  await vi.waitFor(() => expect(asked).toEqual(["POST /api/continuous/items/a/auth/stop"]));
  expect(railRows()).toEqual(["auth", "idle", "next"]);
  // A refusal stands atop the rail's list.
  answer = { ok: false, status: 409, json: async () => ({ error: 'nothing of "auth" is running or queued' }) };
  choose(railItem("item:a/auth"), "Stop\u2026");
  await vi.waitFor(() => expect(rail().querySelector("[data-list]")!.children[0]!.textContent).toBe('nothing of "auth" is running or queued'));
  // The next Stop takes the standing refusal with it.
  answer = { ok: true, status: 200, json: async () => ({ stopped: 1 }) };
  choose(railItem("item:a/next"), "Stop\u2026");
  expect(rail().querySelector("[data-list]")!.querySelector("[data-refused]")).toBeNull();
  await vi.waitFor(() => expect(asked.filter((a) => a.endsWith("/stop"))).toHaveLength(3));

  // Mark done with runs in flight asks first, naming them; declined, nothing happens.
  asked.length = 0;
  confirm.mockReturnValueOnce(false);
  choose(railItem("item:a/auth"), "Mark done");
  expect(confirm).toHaveBeenLastCalledWith("Mark auth done? Its lead and every worker it launched will be cancelled \u2014 4 runs.");
  expect([railItem("item:a/auth").textContent.includes("Undo"), asked]).toEqual([false, []]);
  // Accepted, its runs stop at once and the Close waits out its Undo; Undo gives the item back, not its runs.
  choose(railItem("item:a/auth"), "Mark done");
  await vi.waitFor(() => expect(asked).toEqual(["POST /api/continuous/items/a/auth/stop"]));
  expect(railItem("item:a/auth").textContent).toBe("Closed \u2014Undo");
  undoOf(railItem("item:a/auth")).onclick?.();
  lapse();
  expect(asked).toEqual(["POST /api/continuous/items/a/auth/stop"]);
  expect(railRows()).toEqual(["auth", "idle", "next"]);
  // A refused stop leaves the item open: the waiting Close is dropped, the row back under the refusal.
  answer = { ok: false, status: 404, json: async () => ({ error: 'no open item "auth"' }) };
  choose(railItem("item:a/auth"), "Mark done");
  await vi.waitFor(() => expect(rail().querySelector("[data-list]")!.children[0]!.textContent).toBe('no open item "auth"'));
  expect(railRows()).toEqual(["auth", "idle", "next"]);
  lapse();
  expect(asked.filter((a) => a.endsWith("/close"))).toEqual([]);
  // Its runs ended while it asked: nothing left to stop is what the stop was for, and the Close still goes.
  asked.length = 0;
  answer = { ok: false, status: 409, json: async () => ({ error: 'nothing of "auth" is running or queued' }) };
  choose(railItem("item:a/auth"), "Mark done");
  await vi.waitFor(() => expect(asked).toEqual(["POST /api/continuous/items/a/auth/stop"]));
  await Promise.resolve();
  expect([railItem("item:a/auth").textContent, rail().querySelector("[data-refused]")]).toEqual(["Closed \u2014Undo", null]);
  answer = { ok: true, status: 200, json: async () => ({ closed: "auth" }) };
  lapse();
  await vi.waitFor(() => expect(asked).toEqual(["POST /api/continuous/items/a/auth/stop", "POST /api/continuous/items/a/auth/close"]));
  open = { ...open!, items: open!.items.filter((i) => i.problem !== "auth") };
  drawer.renderDrawer();
  // Nothing in flight: no question, no stop, the Close alone.
  answer = { ok: true, status: 200, json: async () => ({ closed: "idle" }) };
  asked.length = 0;
  confirm.mockClear();
  choose(railItem("item:a/idle"), "Mark done");
  lapse();
  expect(confirm).not.toHaveBeenCalled();
  expect(railRows()).toEqual(["next"]);
  expect(railLoose()).toEqual(["solo"]);
  await vi.waitFor(() => expect(asked).toEqual(["POST /api/continuous/items/a/idle/close"]));
  vi.useRealTimers();
});

// The menu's status line lists the item's runs, a session's newest a row, lead first; a pick opens that run's session.
it("lists an item's lead and workers from its status line, each opening its session", async () => {
  const c = { id: "a", name: "Main", archived: false };
  const asked: string[] = [];
  const runs = [run("L1", { name: "auth lead", targetSessionId: "lead1" }), { ...run("L0", { name: "auth lead", state: "succeeded", targetSessionId: "lead0" }), handedOff: true },
    { ...run("w1", { name: "build", state: "succeeded", targetSessionId: "ws1" }), worker: true },
    { ...run("w2", { name: "queued one", state: "queued", targetSessionId: null }), worker: true }];
  let answer: { ok: boolean; status: number; json: () => Promise<unknown> } = { ok: true, status: 200, json: async () => runs };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url); return answer; }));
  open = { items: [{ problem: "auth", stage: "", status: "running", runs: [], chain: c, tree: { runs: 3, running: 1, queued: 1, lead: true } },
    { problem: "own", stage: "", status: "waiting on you", runs: [], chain: c }], unlisted: [] };
  drawer.renderDrawer();
  // An item with no run counted has nothing to list: its status line is read, not picked.
  expect(menuOf(item("item:a/own"))[0]).toMatchObject({ label: "Needs you", disabled: true });
  const more = item("item:a/auth").querySelector(".item-more")!;
  const line = menuOf(item("item:a/auth"))[0]!;
  more.setAttribute("aria-expanded", "true");
  line.onSelect();
  // Drawn at once, filled when the read lands.
  expect((menu.openMenu.mock.lastCall![1] as Entry[]).map((e) => [e.label, e.disabled])).toEqual([["Loading runs\u2026", true]]);
  await vi.waitFor(() => expect(menu.openMenu).toHaveBeenCalledTimes(4));
  expect(asked).toEqual(["/api/continuous/items/a/auth/runs"]);
  const [anchor, entries, title] = menu.openMenu.mock.lastCall! as [unknown, Entry[], string];
  expect([anchor, title]).toEqual([more, "auth"]);
  // The lead's session before its handoff named so, the workers after a separator; a run with no session yet is read, not picked.
  expect(entries.map((e) => [e.label, e.hint, e.disabled, !!e.separatorBefore])).toEqual([["auth lead", "lead \u00b7 running", false, false],
    ["auth lead", "handed off", false, false], ["build", "succeeded", false, true], ["queued one", "queued", true, false]]);
  entries[2]!.onSelect();
  expect(openItem).toHaveBeenCalledWith({ problem: "auth", runs: [{ runId: "w1", targetSessionId: "ws1" }], direct: true }, "a");
  expect(sidebar.closeSidebar).toHaveBeenCalled();
  // A refused read is said in the menu's place; a menu closed before the read lands is left closed.
  answer = { ok: false, status: 404, json: async () => ({ error: 'no open item "auth"' }) };
  menuOf(item("item:a/auth"))[0]!.onSelect();
  await vi.waitFor(() => expect((menu.openMenu.mock.lastCall![1] as Entry[])[0]!.label).toBe('no open item "auth"'));
  answer = { ok: true, status: 200, json: async () => runs };
  menuOf(item("item:a/auth"))[0]!.onSelect();
  const calls = menu.openMenu.mock.calls.length;
  more.removeAttribute("aria-expanded");
  await vi.waitFor(() => expect(asked).toHaveLength(3));
  await new Promise((r) => setTimeout(r, 0));
  expect(menu.openMenu).toHaveBeenCalledTimes(calls);
});

// A held finger on a row shows its card, not its menu, and eats the click its release makes; a mouse's press or a moved finger does not.
it("shows a row's card on a held finger until it lifts, not on a mouse or a moved finger, and never the menu", () => {
  vi.useFakeTimers();
  const c = { id: "a", name: "Main", archived: false };
  open = { items: [{ problem: "auth", stage: "", status: "running", runs: [], chain: c }], unlisted: [] };
  drawer.renderDrawer();
  const main = item("item:a/auth").querySelector(".session-open")!;
  const press = (type: string, x = 0, pointerType = "touch") =>
    main.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { pointerType, isPrimary: true, clientX: x, clientY: 0 }));
  const card = () => doc.querySelector(".row-card");
  press("pointerdown", 0, "mouse");
  vi.advanceTimersByTime(500);
  press("pointerdown");
  press("pointermove", 20);
  vi.advanceTimersByTime(500);
  expect(card()).toBeNull();
  press("pointerdown");
  vi.advanceTimersByTime(450);
  expect(card()!.querySelector(".row-card-title")!.textContent).toBe("auth");
  // Android's own hold, a contextmenu during it, is the card's: neither the platform's menu nor the row's.
  const android = new Event("contextmenu", { cancelable: true });
  main.dispatchEvent(android);
  expect([android.defaultPrevented, menu.openMenu.mock.calls.length]).toEqual([true, 0]);
  press("pointerup");
  expect(card()).toBeNull();
  const click = new Event("click", { cancelable: true });
  doc.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
  expect(menu.openMenu).not.toHaveBeenCalled();
  vi.useRealTimers();
});

// The rail's last row closed leaves `Nothing open` and no list to keep the focus in: the current chain's row above takes it.
it("moves the focus to the current chain's row when the rail's last item row closes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const c = { id: "a", name: "Main", archived: false };
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ closed: "auth" }) })));
  const chainRow = doc.createElement("button");
  chainRow.setAttribute("aria-current", "page");
  doc.querySelector("#rail-chains")!.append(chainRow);
  open = { items: [{ problem: "auth", stage: "", status: "running", runs: [], chain: c }], unlisted: [] };
  drawer.renderDrawer();
  choose(rail().querySelector("[data-row-key='item:a/auth']")!, "Mark done");
  lapse();
  expect(rail().textContent).toContain("Nothing open");
  expect(doc.activeElement).toBe(chainRow);
  vi.useRealTimers();
});

// An item closed elsewhere takes its focused Undo away with no timer to hand the focus on: the render does, as a sent Close does.
it("keeps the focus in the list when a focused Undo's item closes elsewhere, on the chain's row after the rail's last", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const c = { id: "a", name: "Main", archived: false };
  const asked = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
  vi.stubGlobal("fetch", asked);
  const chainRow = doc.createElement("button");
  chainRow.setAttribute("aria-current", "page");
  doc.querySelector("#rail-chains")!.append(chainRow);
  const of = (problem: string) => ({ problem, stage: "", status: "running" as const, runs: [], chain: c });
  const railItem = (key: string) => rail().querySelector(`[data-row-key='${key}']`)!;
  const closeFocused = (li: () => ReturnType<typeof item>): void => {
    choose(li(), "Mark done");
    expect(doc.activeElement).toBe(undoOf(li()));
  };
  open = { items: [of("auth"), of("deploy"), of("billing")], unlisted: [] };
  drawer.renderDrawer();

  // A middle row: the row that takes its place takes the focus.
  closeFocused(() => item("item:a/deploy"));
  open = { items: [of("auth"), of("billing")], unlisted: [] };
  drawer.renderDrawer();
  expect(doc.activeElement).toBe(item("item:a/billing").querySelector(".session-open"));
  // The bottom row: the one above it.
  closeFocused(() => railItem("item:a/billing"));
  open = { items: [of("auth")], unlisted: [] };
  drawer.renderDrawer();
  expect(doc.activeElement).toBe(railItem("item:a/auth").querySelector(".session-open"));
  // The rail's last row: `Nothing open` has no list, so the current chain's row.
  closeFocused(() => railItem("item:a/auth"));
  open = { items: [], unlisted: [] };
  drawer.renderDrawer();
  expect(rail().textContent).toContain("Nothing open");
  expect(doc.activeElement).toBe(chainRow);
  lapse();
  expect(asked).not.toHaveBeenCalled();
  vi.useRealTimers();
});

// Sessions stands as Items does: a bare head over its empty line, never gone.
it("keeps the Sessions section with no row, saying so", () => {
  drawer.renderDrawer();
  expect([railSessions().classList.contains("hidden"), shown("#rail-sessions-head"), railSessions().textContent]).toEqual([false, "Sessions", "SessionsNo sessions"]);
  sessions = [row("solo", { state: "streaming" })];
  drawer.renderDrawer();
  expect([shown("#rail-sessions-head"), railLoose()]).toEqual(["Sessions \u00b7 1", ["solo"]]);
});

// A Sessions row wears its bot as an item row does, and a lead's row, item or not, its muted glyph; a worker's none.
it("faces the rows no item holds with their bot and marks a lead's rows", () => {
  const info = (id: string, name: string) => ({ id, name, createdAt: 1, unread: false, waiting: 0, accent: "indigo" });
  chains = [info("a", "Main"), info("b", "Ops")];
  const ops = { id: "b", name: "Ops", archived: false };
  open = { items: [
    { problem: "big", stage: "", status: "running", runs: [], chain: ops, tree: { runs: 3, running: 2, queued: 0, lead: true } },
    { problem: "small", stage: "", status: "running", runs: [], chain: ops, tree: { runs: 1, running: 1, queued: 0 } },
  ], unlisted: [
    run("w", { targetSessionId: null, chain: ops }),
    run("l", { targetSessionId: null, chain: ops, workers: { queued: 0, running: 1, succeeded: 0, failed: 0, cancelled: 0, interrupted: 0, skipped: 0 } }),
  ] };
  sessions = [row("lead", { phase: "build", unread: true, chain: { id: "a", name: "Main", archived: false } }), row("free", { unread: true })];
  drawer.renderDrawer();
  const bot = (key: string) => cardOf(key).who?.replace(/ · lead$/, "");
  const isLead = (key: string) => !(item(key).querySelector(".open-item-role") as unknown as { hidden: boolean }).hidden;
  const keys = ["item:b/big", "item:b/small", "run:w", "run:l", "session:lead", "session:free"];
  expect(keys.map(bot)).toEqual(["Ops", "Ops", "Ops", "Ops", "Main", ""]);
  expect(keys.map(isLead)).toEqual([true, false, false, true, true, false]);
  expect(item("session:lead").querySelector(".session-open")!.getAttribute("aria-label")).toMatch(/^lead · needs you · \S+ · Main · opens its session$/);
  expect(item("item:b/big").querySelector(".session-open")!.getAttribute("aria-label")).toBe("big · in progress · 2 active · lead · Ops");
});

// The items' read can name a bot the list has not caught up with: its face takes its surroundings' ramp.
it("leaves the face of a bot not yet listed without an accent, and draws none with one bot", () => {
  const info = (id: string, name: string) => ({ id, name, createdAt: 1, unread: false, waiting: 0, accent: "indigo" });
  chains = [info("a", "Main"), info("b", "Ops")];
  open = { items: [{ problem: "fresh", stage: "", status: "running", runs: [], chain: { id: "n", name: "New", archived: false } }], unlisted: [] };
  drawer.renderDrawer();
  const bot = () => item("item:n/fresh").querySelector(".open-item-bot")!;
  expect([cardOf("item:n/fresh").who, bot().textContent, bot().querySelector(".bot-face")!.hasAttribute("data-accent")]).toEqual(["New", "N", false]);
  // With one bot every row is its, and a face would say nothing.
  chains = [info("a", "Main")];
  open = { items: [{ problem: "auth", stage: "", status: "running", runs: [], chain: { id: "a", name: "Main", archived: false } }], unlisted: [] };
  drawer.renderDrawer();
  expect([item("item:a/auth").querySelector(".open-item-bot")!.children.length, item("item:a/auth").querySelector(".session-open")!.getAttribute("aria-label")]).toEqual([0, "auth · in progress"]);
});

type Status = import("../../core/types.js").OpenItemPresentation["status"];
/** Rows in the given statuses: an item's, or a queued run's that no item holds, the one way a row is `queued`. */
const listOf = (statuses: Status[]): void => {
  open = { items: [], unlisted: [] };
  statuses.forEach((status, i) => status === "queued"
    ? open!.unlisted.push(run(`p${i}`, { state: "queued", targetSessionId: null }))
    : open!.items.push({ problem: `p${i}`, stage: "", status, runs: [] }));
  drawer.renderDrawer();
};

// The rows' two invariants: a status change neither moves a row nor empties its line, the line its height rests on.
// An item is never `queued` (`OpenStatus`); a run no item holds is the row that is.
it("keeps every row in its place and its status line full through all five statuses", () => {
  const STATUSES: import("../../tasks/types.js").OpenStatus[] = ["running", "waiting on you", "wrapping up", "stopped"];
  const orders = new Set<string>();
  for (let turn = 0; turn < 5; turn++) {
    open = { items: [0, 1, 2, 3].map((i) => ({ problem: `p${i}`, stage: "", status: STATUSES[(i + turn) % 4]!, runs: [] })),
      unlisted: [run("q", { state: turn % 2 ? "running" : "queued", targetSessionId: null })] };
    drawer.renderDrawer();
    orders.add(sections().querySelectorAll("li").map((li) => li.dataset.rowKey!).join());
    expect(sections().querySelectorAll(".open-item-line").map((l) => l.textContent)).not.toContain("");
  }
  expect([...orders]).toEqual(["item:p0,item:p1,item:p2,item:p3,run:q"]);
  // The one motion: a mark comes in on the render its row starts waiting on you, not on a row's first nor the next.
  const entering = () => rail().querySelectorAll(".item-mark[data-enter]").map((m) => m.closest("li")!.dataset.rowKey);
  const played = () => rail().querySelectorAll(".item-mark").forEach((m) => m.dispatchEvent(new Event("animationend")));
  played();
  listOf(["running", "waiting on you"]);
  expect(entering()).toEqual([]);
  listOf(["waiting on you", "waiting on you"]);
  expect(entering()).toEqual(["item:p0"]);
  // A re-render within the motion, its status unchanged (`sessions-changed` after `open-items-changed`), lets it play out.
  open!.items[0]!.stage = "waiting on you: merge?";
  drawer.renderDrawer();
  expect(entering()).toEqual(["item:p0"]);
  played();
  open!.items[0]!.stage = "waiting on you: ship?";
  drawer.renderDrawer();
  expect(entering()).toEqual([]);
  // A row new to the list waiting on you is a first render, whatever the rows beside it did.
  open!.items.push({ problem: "fresh", stage: "", status: "waiting on you", runs: [] });
  drawer.renderDrawer();
  expect(entering()).toEqual([]);
});

// The lead picks by urgency, a tie by the list's order; `N need you` takes the focus round the waiting rows.
it("leads with the most urgent row and cycles `N need you` through the rows waiting on you", () => {
  const lead = (statuses: Status[]) => {
    listOf(statuses);
    return [doc.querySelector("#status-item-state")!.dataset.status, doc.querySelector("#status-item")!.title.split(" — ")[1]];
  };
  expect(lead(["wrapping up", "queued", "running", "stopped", "waiting on you"])).toEqual(["waiting on you", "p4"]);
  expect(lead(["wrapping up", "queued", "running", "stopped", "stopped"])).toEqual(["stopped", "p3"]);
  expect(lead(["wrapping up", "queued", "running"])).toEqual(["running", "p2"]);
  expect(lead(["wrapping up", "queued"])).toEqual(["queued", "p1"]);
  expect(lead(["wrapping up"])).toEqual(["wrapping up", "p0"]);
  const need = () => doc.querySelector(".rail-need")!;
  expect(need().classList.contains("hidden")).toBe(true);
  listOf(["running", "waiting on you", "stopped", "waiting on you"]);
  expect([need().classList.contains("hidden"), need().textContent]).toEqual([false, "2 need you"]);
  const focused = () => doc.activeElement?.closest("li")?.dataset.rowKey;
  // A pointer's press focuses the button before its click: the cycle goes on from the row it went to last.
  expect([0, 1, 2].map(() => { need().focus(); need().onclick?.(); return focused(); })).toEqual(["item:p1", "item:p3", "item:p1"]);
  // The sidebar shut and shown again: the first press goes to the first waiting row.
  need().onclick?.();
  drawer.sidebarShown();
  need().onclick?.();
  expect(focused()).toBe("item:p1");
  listOf(["running", "waiting on you"]);
  expect(need().textContent).toBe("1 needs you");
});

// The rows' times age each minute while the sidebar is on screen, and not while it is shut.
it("repaints the rows' times each minute only while the sidebar is on screen", async () => {
  vi.useFakeTimers({ now: 1_000, toFake: ["setInterval", "Date"] });
  vi.resetModules();
  drawer = await import("./drawer.js");
  drawer.initDrawer({ sessions: () => sessions, currentId: () => current, chain: () => chain,
    chains: () => chains, listFailed: () => listFailed, open: () => open, openItem, itemView, reopen });
  open = { items: [{ problem: "auth", stage: "", status: "running", runs: [run("r", { queuedAt: 1_000 })] }], unlisted: [] };
  drawer.renderDrawer();
  const time = () => item("item:auth").querySelector(".open-item-time")!.textContent;
  expect(time()).toBe("<1m");
  vi.advanceTimersByTime(3 * 60_000);
  expect(time()).toBe("<1m");
  vi.spyOn(Object.getPrototypeOf(rail()) as { getClientRects: () => object[] }, "getClientRects").mockReturnValue([{}]);
  vi.advanceTimersByTime(60_000);
  expect(time()).toBe("4m");
  // Shown again, or opened on its rows by the lead: the times read then, not at the next tick.
  vi.setSystemTime(Date.now() + 30_000);
  drawer.sidebarShown();
  expect(time()).toBe("5m");
  vi.setSystemTime(Date.now() + 60_000);
  lead().onclick?.();
  expect(time()).toBe("6m");
  vi.useRealTimers();
});

// A screen reader hears the time a sighted reader sees at the row's end; a card's rows have none.
it("says the row's time in its aria-label", () => {
  vi.spyOn(Date, "now").mockReturnValue(6 * 60_000);
  open = { items: [{ problem: "auth", stage: "", status: "running", runs: [run("r", { queuedAt: 60_000 })] }], unlisted: [] };
  drawer.renderDrawer();
  expect(item("item:auth").querySelector(".session-open")!.getAttribute("aria-label")).toBe("auth · in progress · 5m");
});

// A row's time is how long it has been in its status: a wait from when it began, a stream from its turn's start.
it("times a waiting item from its wait and a streaming session from its turn, a state event timing a turn it saw start", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(30 * 60_000);
  open = { items: [{ problem: "asks", stage: "waiting on you: merge?", status: "waiting on you", waitingSince: 27 * 60_000,
    runs: [run("r", { state: "succeeded", queuedAt: 60_000, finishedAt: 20 * 60_000 })] }], unlisted: [] };
  sessions = [row("live", { state: "streaming", modified: 30 * 60_000, streamingSince: 22 * 60_000 }), row("idle", { modified: 0 })];
  drawer.renderDrawer();
  const time = (key: string) => item(key).querySelector(".open-item-time")!.textContent;
  expect([time("item:asks"), time("session:live")]).toEqual(["3m", "8m"]);
  // A list older than the turn: the event's arrival is its start, until the next list says when.
  const idle = sessions[1]!;
  drawer.enterState(idle, "streaming");
  expect(idle).toMatchObject({ state: "streaming", streamingSince: 30 * 60_000 });
  clock.mockReturnValue(31 * 60_000);
  drawer.enterState(idle, "streaming");
  expect(idle.streamingSince).toBe(30 * 60_000);
  drawer.enterState(sessions[0]!, "idle");
  expect(sessions[0]).not.toHaveProperty("streamingSince");
});

// A lead's workers fold out under its Sessions row, closed at first; they are neither rows of their own nor counted as such.
it("folds a lead's workers out under its row, re-reads them with the list and opens one's session", async () => {
  vi.spyOn(Date, "now").mockReturnValue(10 * 60_000);
  const worker = (runId: string, over: object = {}) => ({ ...run(runId, { queuedAt: 6 * 60_000, ...over }), worker: true as const });
  let answer: () => Response = () => Response.json([worker("w2", { name: "tests" }), worker("w1", { name: "api", state: "failed", finishedAt: 9 * 60_000 }),
    worker("w0", { state: "queued", targetSessionId: null })]);
  const fetched = vi.fn(async (_url: string) => answer());
  vi.stubGlobal("fetch", fetched);
  sessions = [row("lead", { phase: "build", activeRuns: 2 }), row("plain", { state: "streaming" })];
  drawer.renderDrawer();
  const keys = () => railSessions().querySelectorAll("li").map((li) => li.dataset.rowKey ?? li.textContent);
  const toggle = () => railSessions().querySelector(".workers-toggle")!;
  expect(railSessions().querySelectorAll(".workers-toggle")).toHaveLength(1);
  expect([toggle().textContent, toggle().getAttribute("aria-expanded"), toggle().getAttribute("aria-label")]).toEqual(["2", "false", "Workers of lead · 2 active"]);
  expect(keys()).toEqual(["session:lead", "session:plain"]);
  expect(fetched).not.toHaveBeenCalled();

  toggle().onclick?.();
  expect(keys()).toEqual(["session:lead", "Loading workers…", "session:plain"]);
  await vi.waitFor(() => expect(keys()).toEqual(["session:lead", "tests4m", "apifailed3m", "w0queued4m", "session:plain"]));
  expect(fetched.mock.calls.map(([url]) => url)).toEqual(["/api/sessions/lead/workers"]);
  expect([toggle().getAttribute("aria-expanded"), shown("#rail-sessions-head"), shown("#status-item-count")]).toEqual(["true", "Sessions \u00b7 2", "2"]);
  const [first, , queued] = railSessions().querySelectorAll(".worker-open");
  expect([first!.disabled, queued!.disabled]).toEqual([false, true]);
  first!.onclick?.();
  expect(openItem).toHaveBeenCalledWith({ problem: "tests", runs: [{ runId: "w2", targetSessionId: "s-w2" }], direct: true });
  expect(sidebar.closeSidebar).toHaveBeenCalled();

  // The lead's row becomes its run's while its turn is live: still open, its nodes kept, no worker left counted.
  answer = () => Response.json([worker("w2", { name: "tests", state: "succeeded", finishedAt: 8 * 60_000 })]);
  sessions = [row("lead", { phase: "build", runLive: true })];
  open = { items: [], unlisted: [run("L", { targetSessionId: "lead", workers: { queued: 0, running: 0, succeeded: 1, failed: 0, cancelled: 0, interrupted: 0, skipped: 0 } })] };
  drawer.renderDrawer();
  await vi.waitFor(() => expect(keys()).toEqual(["run:L", "tests2m"]));
  expect(railSessions().querySelector(".worker-open")).toBe(first);
  expect(toggle().textContent).toBe("");

  // A failed re-read says so over the rows it had.
  answer = () => Response.json({ error: "ledger gone" }, { status: 400 });
  sessions = [...sessions];
  drawer.renderDrawer();
  await vi.waitFor(() => expect(keys()).toEqual(["run:L", expect.stringContaining("ledger gone"), "tests2m"]));
  toggle().onclick?.();
  expect([keys(), toggle().getAttribute("aria-expanded")]).toEqual([["run:L"], "false"]);
});

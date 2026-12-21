// The sidebar's rows beside the continuous conversation, drawn on index.html: the
// conversation's own sessions are the bar, not rows; what is in progress is,
// and so is every open item, once.
import { beforeEach, expect, it, vi } from "vitest";
import { NOT_IN_LEDGER, type ChainMember } from "../../core/types.js";
import type { OpenItems, OpenRun } from "../../tasks/types.js";
import { installPage, type FakeDocument } from "./dom.testkit.js";

vi.mock("./menu.js", () => ({ closeMenu: vi.fn() }));
vi.mock("./chains.js", () => ({ openSidebar: vi.fn(), closeSidebar: vi.fn(), sidebarReady: () => true }));
vi.mock("./notifications.js", () => ({ setUnreadBadge: vi.fn() }));
vi.mock("./shortcut.js", () => ({ chord: vi.fn(), modalOpen: vi.fn() }));

type Row = import("./drawer.js").SessionInfo;
const row = (id: string, over: Partial<Row> = {}): Row =>
  ({ id, cwd: `/${id}`, title: id, createdAt: 0, state: "idle", unread: false, channel: "web", activeRuns: 0, ...over });
const member = (sessionId: string): ChainMember => ({ sessionId, startedAt: 1, reason: "idle" });

let doc: FakeDocument;
let drawer: typeof import("./drawer.js");
let rowCard: typeof import("./row-card.js").rowCard;
/** A row's hover card as text: its status line, then its other lines. */
const tip = (el: unknown): string => { const c = rowCard(el as HTMLElement)!; return [c.status, ...c.lines].join("\n"); };

const state = { chain: [] as ChainMember[], current: null as string | null, items: null as OpenItems | null };
const openItem = vi.fn();
let sessions: Row[] = [];

beforeEach(async () => {
  vi.resetModules();
  doc = installPage();
  vi.stubGlobal("window", { addEventListener: vi.fn(), matchMedia: () => ({ matches: false, addEventListener: vi.fn() }) });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  drawer = await import("./drawer.js");
  ({ rowCard } = await import("./row-card.js"));
  Object.assign(state, { chain: [], current: null, items: null });
  drawer.initDrawer({
    sessions: () => sessions, currentId: () => state.current, chain: () => state.chain, open: () => state.items,
    openItem, itemView: vi.fn(), chains: () => [], listFailed: () => false, reopen: vi.fn(),
  });
});

const open = () => drawer.renderDrawer();

it("leaves the conversation's own sessions out of In progress", () => {
  expect(drawer.inProgress([row("h0", { state: "streaming" }), row("c", { unread: true }), row("i")], [member("h0")]).map((s) => s.id))
    .toEqual(["c"]);
});

// Needs you = unread: a finished lead stays while unread and leaves once viewed;
// In progress is the live sessions less the chain, and nothing else.
it("keeps a finished lead in progress while unread and drops it once viewed", () => {
  const lead = (id: string, over: Partial<Row> = {}) => row(id, { phase: "design", ...over });
  const rows = [
    lead("viewed"), lead("unread", { unread: true }), lead("queued", { runLive: true }),
    lead("workers", { activeRuns: 1 }), lead("talking", { state: "streaming", unread: true }),
    row("built", { phase: "build" }), row("built-unread", { phase: "build", unread: true }),
  ];
  const ids = drawer.inProgress(rows, []).map((s) => s.id);
  expect(ids.sort()).toEqual(["built-unread", "queued", "talking", "unread", "workers"]);
  expect(ids).toEqual(rows.filter(drawer.isLive).map((s) => s.id).sort());
});

const ledgerRun = (runId: string, over: Partial<OpenRun> = {}): OpenRun =>
  ({ runId, name: runId, state: "running", targetSessionId: `s-${runId}`, cwd: null, queuedAt: 0, finishedAt: null, ...over });

// The item is the row in Items: its live runs, the lead's included, are rows only in Sessions, standing for their sessions,
// and a failed unlisted run is not in progress.
it("lists each open item once among the items, in the server's order, with who runs it and where it stands", () => {
  state.chain = [member("h1")];
  sessions = [row("h1"), row("s-lead1abcdef", { title: "open items 视图", phase: "design", runLive: true })];
  state.items = {
    items: [
      { problem: "open items 视图", stage: "lead designing", status: "running", runs: [
        ledgerRun("lead1abcdef", { name: "open items 视图", workers: { queued: 0, running: 1, succeeded: 1, failed: 0, cancelled: 0, interrupted: 0, skipped: 0 } }),
      ] },
      { problem: "model menu", stage: "waiting on you: merge?", status: "waiting on you", runs: [ledgerRun("gone1", { state: NOT_IN_LEDGER, targetSessionId: null })] },
      { problem: "auth review", stage: "worker running", status: "running", runs: [ledgerRun("w1", { name: "Review src/auth" })] },
    ],
    unlisted: [{ ...ledgerRun("q1", { name: "Queued one", state: "queued", targetSessionId: null }), chain: { id: "main", name: "Main", archived: false } }],
  };
  open();
  const rows = () => doc.querySelectorAll("[data-row-key]");
  const ids = rows().map((el) => el.dataset.rowKey);
  expect(ids).toEqual(["item:open items 视图", "item:model menu", "item:auth review", "run:q1", "run:lead1abcdef", "run:w1"]);
  const byId = (id: string) => rows().find((el) => el.dataset.rowKey === id)!;
  expect(byId("item:open items 视图").querySelector(".open-item-phrase")!.textContent).toBe("lead designing");
  expect(tip(byId("item:open items 视图").querySelector(".session-open"))).toContain("workers: 1 running");
  expect(tip(byId("item:model menu").querySelector(".session-open"))).toContain("not in the ledger");
  byId("item:auth review").querySelector("button")!.onclick?.();
  expect(openItem).toHaveBeenLastCalledWith(expect.objectContaining({ problem: "auth review" }), undefined);
  byId("run:q1").querySelector("button")!.onclick?.();
  expect(openItem).toHaveBeenLastCalledWith(expect.objectContaining({ direct: true, runs: [{ runId: "q1", targetSessionId: null }] }), undefined);
});

it("adds no row when nothing is open, and hides the lead with nothing to list", () => {
  state.chain = [member("h1")];
  sessions = [row("h1", { state: "streaming" })];
  state.items = { items: [], unlisted: [] };
  open();
  expect(doc.querySelectorAll(".session-open")).toHaveLength(0);
  expect(doc.querySelector("#status-item")!.classList.contains("hidden")).toBe(true);
});

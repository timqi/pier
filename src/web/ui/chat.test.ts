// The turns pane on index.html: the `/status` card opens its runs' sessions;
// callbacks, delegations and runs are chips of the reply's bubble, each
// opening in place to its detail.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOpenItemsSnapshot, openItemPresentation } from "../../core/open-items.js";
import { RUNS_IN_NO_ITEM, type OpenItemsSnapshot, type SystemInputOrigin } from "../../core/types.js";
import { fake, installPage, type FakeDocument, type FakeElement } from "./dom.testkit.js";

let doc: FakeDocument;
let chat: typeof import("./chat.js");
let rowCard: typeof import("./row-card.js").rowCard;
/** A row's hover card as text: its status line, then its other lines. */
const tip = (el: unknown): string => { const c = rowCard(el as HTMLElement)!; return [c.status, ...c.lines].join("\n"); };


// A reply renders through marked; the sanitizer and the highlighter want a real DOM.
vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));
vi.mock("./highlight.js", () => ({ highlightCode: async () => {} }));
const select = vi.fn();
const openItem = vi.fn();
const quote = vi.fn();
const send = vi.fn();
const itemView = vi.fn();
let viewing: string | null = null;
let transcriptOnly = false;

beforeEach(async () => {
  vi.resetModules();
  select.mockClear();
  openItem.mockClear();
  itemView.mockClear();
  viewing = null;
  transcriptOnly = false;
  doc = installPage();
  // Only the tail-follow uses them, and the fake DOM has no layout to follow.
  for (const name of ["ResizeObserver", "MutationObserver"]) vi.stubGlobal(name, class { observe(): void {} });
  chat = await import("./chat.js");
  ({ rowCard } = await import("./row-card.js"));
  chat.initChat({
    sessionId: () => "h1", sessionCwd: () => null, sessionChannel: () => "web", sessionState: () => "idle", continuous: () => true,
    select, openItem, send, ownTurn: vi.fn(), reload: vi.fn(async () => {}), quote, itemView, item: () => viewing, transcriptOnly: () => transcriptOnly,
  });
  quote.mockClear();
  send.mockClear();
});

afterEach(() => vi.unstubAllGlobals());

const text = [
  "Open",
  "- open items 视图 — lead designing · run 1prwmabc… running 23m · workers: 1 running",
  "- model menu — merged · run gone1 — not in the ledger · run short running 1m",
].join("\n");
const origin: SystemInputOrigin = { kind: "chat-command", command: "status", sessions: { "1prwmabcdefghijk": "s-lead", short: "s-short" } };
const card = () => doc.querySelector("#turns")!.querySelectorAll("[data-kind='system']").at(-1)!;
const links = () => card().querySelectorAll("button").filter((b) => b.textContent.startsWith("run "));

it("links every run token whose session the answer carries, and leaves the rest as text", () => {
  chat.appendSystemInput(text, origin);
  expect(card().textContent).toContain("/status");
  expect(card().textContent).toContain(text);
  expect(links().map((b) => b.textContent)).toEqual(["run 1prwmabc…", "run short"]);
  links()[0]!.onclick?.();
  expect(select).toHaveBeenLastCalledWith("s-lead");
  links()[1]!.onclick?.();
  expect(select).toHaveBeenLastCalledWith("s-short");
});

it("draws the same links from a reloaded transcript, and none for an answer without the map", () => {
  chat.renderSnapshot([{ role: "system", text, origin, at: 1 }], "idle", []);
  expect(links().map((b) => b.textContent)).toEqual(["run 1prwmabc…", "run short"]);
  chat.appendSystemInput(text, { kind: "chat-command", command: "status" });
  expect(links()).toEqual([]);
  expect(card().textContent).toContain(text);
});

it("replays fixed status rows as one control each, titled by the problem, the run name its tooltip, without guessing ambiguous old links", () => {
  const p = openItemPresentation({ problem: "original problem", title: "Stable title", stage: "waiting on you: merge only this branch?",
    status: "waiting on you", runs: [{ runId: "full-run", name: "a later prompt", state: "running", targetSessionId: "full-design-session", queuedAt: 0, finishedAt: null, cwd: "/repo" }] }, 120_000);
  const origin: SystemInputOrigin = { kind: "chat-command", command: "status", statusSnapshot: { version: 1, items: [p] } };
  vi.spyOn(Date, "now").mockReturnValue(600_000);
  chat.renderSnapshot([{ role: "system", text: "compact original text", origin }], "idle", []);
  expect(card().textContent).toContain("Waiting on you · 1");
  expect(card().querySelector(".open-item-phrase")!.textContent).toBe("merge only this branch?");
  // Its group's head says it waits on you, as IM's does: the row carries no `Needs you`.
  expect(card().querySelector(".open-item-state")!.textContent).toBe("");
  // The status is the row's mark, as in the sidebar; the metadata is the tooltip's. A card's rows have no time and no bot.
  expect(card().querySelector(".item-mark")!.dataset.status).toBe("waiting on you");
  expect([card().querySelector(".open-item-time")!.textContent, card().querySelector(".open-item-bot")!.children.length]).toEqual(["", 0]);
  expect(card().querySelector(".open-item")!.querySelectorAll("button").length).toBe(1);
  expect(card().querySelector(".open-item-title")!.textContent).toBe("original problem");
  expect(tip(card().querySelector(".session-open"))).toBe("needs you · merge only this branch?\nStable title\nelapsed 2m");
  expect(isOpenItemsSnapshot({ version: 1, items: [{ ...p, runName: 7 }] })).toBe(false);
  card().querySelector(".session-open")!.onclick?.();
  expect(openItem).toHaveBeenCalledWith(p);
  chat.appendSystemInput("run shared12… failed", { kind: "chat-command", command: "status", sessions: { "shared12-first": "one", "shared12-second": "two" } });
  expect(links()).toEqual([]);
  expect(card().textContent).toContain("ambiguous run prefix");
  chat.appendSystemInput("Original status", { kind: "chat-command", command: "status", statusSnapshotError: "Invalid snapshot" });
  expect(card().textContent).toContain("Original status");
  expect(card().textContent).toContain("Invalid snapshot");
  // A snapshot stored with its tree's running runs is still a card, one control a row: no card draws them.
  const stored = { version: 1 as const, items: [{ ...p, tree: { runs: 2, running: 1, live: [{ runId: "r", name: "build", targetSessionId: null, startedAt: 1 }] } }] };
  expect(isOpenItemsSnapshot(stored)).toBe(true);
  chat.appendSystemInput("stored status", { kind: "chat-command", command: "status", statusSnapshot: stored });
  expect(card().querySelector(".open-item")!.querySelectorAll("button").length).toBe(1);
  // Every row's mark is its status's, no count, its word the tooltip; a running row with no stage says `Running`.
  const others = (["running", "queued", "wrapping up", "stopped"] as const).map((status) =>
    openItemPresentation({ problem: status, title: status, stage: "", runs: [], status, ...(status === "running" ? { tree: { runs: 3, running: 2, queued: 0 } } : {}) }, 0));
  chat.appendSystemInput("status", { kind: "chat-command", command: "status", statusSnapshot: { version: 1, items: others } });
  expect([...card().querySelectorAll(".item-mark")].map((m) => [m.dataset.status, m.textContent]))
    .toEqual([["running", ""], ["queued", ""], ["wrapping up", ""], ["stopped", ""]]);
  expect([...card().querySelectorAll(".session-open")].map((b) => rowCard(b as unknown as HTMLElement)!.status)).toEqual(["in progress", "queued", "done", "stopped"]);
  expect([...card().querySelectorAll(".open-item-state")].map((w) => w.textContent)).toEqual(["Running", "Queued", "Done", "Stopped"]);
  vi.restoreAllMocks();
});

it("shows a /status snapshot's unmatched <done> keys, and an open-items note as a card of its own", () => {
  const statusSnapshot: OpenItemsSnapshot = { version: 1, items: [], unmatched: ["fix parser"] };
  expect(isOpenItemsSnapshot(statusSnapshot)).toBe(true);
  expect(isOpenItemsSnapshot({ ...statusSnapshot, unmatched: [7] })).toBe(false);
  chat.appendSystemInput("old", { kind: "chat-command", command: "status", statusSnapshot });
  expect(card().textContent).toContain("Unmatched done · 1fix parser");
  const named = { ...statusSnapshot, chain: "pier" };
  expect(isOpenItemsSnapshot(named)).toBe(true);
  expect(isOpenItemsSnapshot({ ...statusSnapshot, chain: 7 })).toBe(false);
  chat.appendSystemInput("old", { kind: "chat-command", command: "status", statusSnapshot: { ...named, unmatched: [] } });
  expect(card().textContent).toContain("/status · pier");
  expect(card().textContent).not.toContain("Chain:");
  expect(card().querySelector(".open-items-card")!.textContent).toBe("Nothing open.");
  chat.appendSystemInput("[Pier: <done>x</done> closed no open item.]", { kind: "open-items" });
  expect(card().dataset.kind).toBe("system");
  expect(card().textContent).toContain("open items");
  // Read, not as written for the head: no brackets, the marker as code.
  expect(card().textContent).toContain("<done>x</done> closed no open item.");
  expect(card().textContent).not.toContain("[Pier:");
  expect(card().querySelector("code")!.textContent).toBe("<done>x</done>");
  // With the snapshot the listed keys are the sidebar's rows, the dash list gone.
  const note = "[Pier: <done>x</done> closed no open item. Resend <done> with one of these keys exactly:\n- fix parser]";
  chat.appendSystemInput(note, { kind: "open-items" });
  expect(card().textContent).toContain("- fix parser");
  chat.appendSystemInput(note, { kind: "open-items", statusSnapshot: { version: 1, items: [openItemPresentation({ problem: "fix parser", title: "fix parser", stage: "", runs: [], status: "running" }, 0)] } });
  expect(card().textContent).not.toContain("- fix parser");
  expect(card().querySelector(".open-items-card")!.querySelector(".open-item-title")!.textContent).toBe("fix parser");
  // A compacted head's note carries the seed: the heading of its runs in no item goes with their lines.
  const rows = ["fix parser", "build"].map((problem) => openItemPresentation({ problem, title: problem, stage: "", runs: [], status: "running" }, 0));
  chat.appendSystemInput(`[Pier: the context was compacted. The open items as they stand, keys exact:]\n- fix parser · running\n\n${RUNS_IN_NO_ITEM} — not keys:\n- run u1 · build · running`, { kind: "open-items", statusSnapshot: { version: 1, items: rows } });
  expect(card().textContent).toContain("keys exact:");
  expect(card().textContent).not.toContain(RUNS_IN_NO_ITEM);
  expect(card().querySelectorAll(".open-item-title").length).toBe(2);
});

it("renders every card of a version-1 snapshot written with per-run details", () => {
  const item = (problem: string) => ({ key: `item:${problem}`, problem, title: problem, status: "running", statusLabel: "", stage: "", metadata: [],
    runs: [{ runId: `r-${problem}`, targetSessionId: null }], details: [{ text: problem, summary: "old", runId: `r-${problem}` }] });
  const statusSnapshot: unknown = { version: 1, items: [item("one"), item("two")] };
  expect(isOpenItemsSnapshot(statusSnapshot)).toBe(true);
  chat.renderSnapshot([{ role: "system", text: "old", origin: { kind: "chat-command", command: "status", statusSnapshot: statusSnapshot as OpenItemsSnapshot } }], "idle", []);
  expect(card().querySelectorAll(".open-item-title").map((t) => t.textContent)).toEqual(["one", "two"]);
  expect(tip(card().querySelector(".session-open"))).toBe("in progress");
});

/** A cause chip (`data-kind="system"` on the chip) and the detail it opens. */
const toggle = () => card();
/** The chip's words: what a reader sees with the detail closed. */
const line = () => toggle().textContent;
const bubble = () => doc.querySelector("#turns")!.querySelectorAll("[data-kind='assistant'], [data-kind='error']").at(-1)!;
const detail = () => bubble().querySelector(".chip-details")!.children.at(-1)!;
const body = () => detail().children.at(-1)!;
const model = { provider: "anthropic", id: "claude-x" };

it("folds a session seed into the divider that opened its session, opening to its reason and the previous session's id", () => {
  chat.appendDivider("idle", 5);
  chat.appendSystemInput("Memory\n\nlast exchanges…", { kind: "session-seed", reason: "idle", previousSessionId: "prev1234abcd" });
  const rows = doc.querySelector("#turns")!.children;
  expect(rows.map((r) => r.dataset.kind)).toEqual(["divider", "system"]);
  const fold = rows[0]!.querySelector("button")!;
  expect(fold.textContent).toMatch(/^new session — idle 1h · /);
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  expect(card().hidden).toBe(true);
  expect(card().querySelector(".run-head")!.textContent).toContain("session seedidle");
  expect(card().querySelector(".run-session")!.textContent).toBe("prev1234");
  fold.onclick?.();
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  expect(card().hidden).toBe(false);
  fold.onclick?.();
  expect(card().hidden).toBe(true);
});

it("draws a seed its own divider, in the divider's words, where none opened its session", () => {
  chat.appendSystemInput("Memory", { kind: "session-seed", reason: "full", previousSessionId: null });
  const rows = doc.querySelector("#turns")!.children;
  expect(rows.map((r) => r.dataset.kind)).toEqual(["divider", "system"]);
  expect(rows[0]!.textContent).toBe("new session — the previous one was full");
  expect(card().hidden).toBe(true);
});

it("paints a streamed block without its `<say>` tags, one split across deltas too", () => {
  chat.appendDelta("Merged.\n<sa");
  chat.appendDelta("y>Tests green.</s");
  chat.appendDelta("ay>");
  chat.interruptTurn();
  expect(bubble().textContent).toContain("Merged.\nTests green.");
  expect(bubble().textContent).not.toContain("say>");
});

it("trims a seed's card with the divider that opens it", () => {
  chat.appendDivider("idle", 5);
  chat.appendSystemInput("Memory", { kind: "session-seed", reason: "idle", previousSessionId: null });
  const kinds = () => doc.querySelector("#turns")!.children.map((r) => r.dataset.kind);
  for (let i = 0; i < 400; i++) chat.appendTurn("user", `m${i}`);
  expect(kinds().slice(0, 2)).toEqual(["divider", "system"]);
  while (kinds().includes("divider")) chat.appendTurn("user", "more");
  expect(kinds().slice(0, 2)).toEqual(["trim", "user"]);
  expect(doc.querySelector("#turns")!.querySelector("[data-seed]")).toBeNull();
});

it("replays only the tail a long snapshot keeps, and an edit still names its turn", async () => {
  const fetch = vi.fn(async (_url: string) => Response.json({ error: "nope" }, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const turns = Array.from({ length: 1200 }, (_, i) => [
    { role: "user" as const, text: `u${i}` },
    { role: "assistant" as const, text: `a${i}`, meta: { completedAt: i, durationMs: 1, tokens: 1 } },
  ]).flat();
  chat.renderSnapshot(turns, "idle", []);
  const pane = doc.querySelector("#turns")!;
  expect(pane.childElementCount).toBe(501);
  // The skipped head is counted by the rows it was sure to open: here every one.
  expect(pane.children[0]!.textContent).toMatch(/^1900\+ earlier rows not shown/);
  const user = pane.children[1]!;
  expect(user.textContent).toContain("u950");
  expect(pane.children.at(-1)!.textContent).toContain("a1199");
  fake(user.querySelector(".message-tools")!.querySelector("button")).onclick!();
  fake(user.querySelectorAll("button").find((b) => b.textContent === "Send edit")).onclick!();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  expect(fetch.mock.calls[0]![0]).toBe("/api/sessions/h1/turns/950/edit");
});

it("shows a callback without the language stamp the model reads", () => {
  chat.appendSystemInput('[lang=zh]\nTask "fix it" finished with state: succeeded\nrun r1\n\nAll green.', {
    kind: "task-callback", taskId: "t1", runId: "run45678xyz", sourceSessionId: "s-run", state: "succeeded",
  });
  // No source of its own: the caption is the first line, which the stamp must not be.
  expect(line()).toBe('Task "fix it" finished with state: succeeded');
  expect(card().textContent).not.toContain("lang=zh");
});

it("draws a callback whose result is its session's own reply as a chip that opens it, with no detail of its own", () => {
  chat.appendSystemInput('Task "fix it" finished with state: succeeded\nrun r1\n\nAll green.', {
    kind: "task-callback", taskId: "t1", runId: "run45678xyz", sourceSessionId: "s-run",
    source: { taskName: "fix it", tier: "balanced", model, thinking: "high" }, state: "succeeded", ownReply: true,
  });
  expect(line()).toBe("fix it");
  expect(toggle().localName).toBe("button"); // Enter and Space are the browser's
  expect(toggle().getAttribute("type")).toBe("button");
  expect(toggle().hasAttribute("aria-expanded")).toBe(false);
  expect(bubble().querySelector(".chip-details")!.children).toHaveLength(0);
  toggle().onclick?.();
  expect(select).toHaveBeenLastCalledWith("s-run");
  expect(toggle().hasAttribute("data-open")).toBe(false);
});

it("folds a callback that says more than its session (a goal's end) to state and name; the detail carries model, ids and the text", () => {
  chat.appendSystemInput('Goal: merged after 1 review round\nTask "fix it" finished with state: succeeded\nrun r1\n\nAll green.', {
    kind: "task-callback", taskId: "t1", runId: "run45678xyz", sourceSessionId: "s-run",
    source: { taskName: "fix it", tier: "balanced", model, thinking: "high" }, state: "succeeded",
  });
  // Mode, model and ids leave the chip for its opened head.
  expect(line()).toBe("fix it");
  expect(toggle().querySelector(".chip-name")!.textContent).toBe("fix it");
  const head = detail().querySelector(".run-head")!;
  // The chip already says kind and state; the head under it does not repeat them.
  expect(head.textContent).toBe("fix itbalancedclaude-xhighrun45678s-run");
  expect(head.querySelector(".run-label")).toBeNull();
  // One badge, `tier · id · level`: the stylesheet draws the dots between its parts.
  const badge = head.querySelector(".run-model")!;
  expect([...badge.children].map((part) => [part.className, part.textContent]))
    .toEqual([["run-tier", "balanced"], ["run-model-id", "claude-x"], ["run-thinking", "high"]]);
  expect(badge.getAttribute("title")).toBe("Tier balanced · anthropic / claude-x · Reasoning high");
  expect(body().textContent.trim()).toBe("All green.");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  toggle().onclick?.();
  expect(toggle().hasAttribute("data-open")).toBe(true);
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(detail().hidden).toBe(false);
  expect(select).not.toHaveBeenCalled();
  detail().querySelector(".run-session")!.onclick?.();
  expect(select).toHaveBeenLastCalledWith("s-run");
  toggle().onclick?.();
  expect(toggle().hasAttribute("data-open")).toBe(false);
  expect(detail().hidden).toBe(true);
});

it("folds a failed run's callback over the error Pier wrote, which its session never shows", () => {
  chat.appendSystemInput('Task "deploy" finished with state: interrupted\nrun r2\n\nPier restarted while the run was active', {
    kind: "task-callback", taskId: "t2", runId: "run2", sourceSessionId: "s-deploy", source: { taskName: "deploy" }, state: "interrupted",
  });
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(detail().querySelector(".run-failure")!.textContent).toBe("Pier restarted while the run was active");
  toggle().onclick?.();
  expect(select).not.toHaveBeenCalled();
});

it("renders a callback's result as markdown, its local images through the files route, and leaves a delegation's prompt as sent", () => {
  chat.appendSystemInput('Task "ui" finished with state: succeeded\n\n已完成**桌面截图**。\n\n| 页面 | 截图 |\n|---|---|\n| 聊天 | [截图](/tmp/ui/chat.jpg) |', {
    kind: "task-callback", taskId: "t1", runId: "r1", sourceSessionId: "s-child", source: { taskName: "ui" }, state: "succeeded",
  });
  expect(body().classList.contains("md")).toBe(true);
  expect(body().querySelector("strong")!.textContent).toBe("桌面截图");
  const scroll = body().querySelector(".table-scroll")!;
  expect(scroll.children[0]!.localName).toBe("table");
  const thumb = scroll.querySelector("img.thumb")!;
  expect((thumb as unknown as HTMLImageElement).src).toBe(`/api/sessions/s-child/files?path=${encodeURIComponent("/tmp/ui/chat.jpg")}`);
  // In a cell the strip goes inside it: the cell stays a cell.
  expect(thumb.parentElement!.classList.contains("thumbs")).toBe(true);
  expect(thumb.parentElement!.parentElement!.localName).toBe("td");
  chat.appendSystemInput("Task: review\n\nRead **the** diff.", { kind: "task-delegation", taskId: "t4", runId: "run4", sourceSessionId: "s-lead" });
  expect(body().textContent).toBe("Read **the** diff.");
});

it("keeps a failed callback's reason on the line, its glyph in the state's colour and the words grey", () => {
  chat.appendSystemInput('Task "deploy" finished with state: failed\nrun r2\n\n\nprovider 529: overloaded\nstack…', {
    kind: "task-callback", taskId: "t2", runId: "run2", sourceSessionId: null, source: { taskName: "deploy" }, state: "failed",
  });
  expect(line()).toBe("faileddeploy");
  expect(toggle().children[0]!.classList.contains("text-red-600")).toBe(true);
  expect(toggle().classList.contains("text-neutral-500")).toBe(true);
  expect(detail().querySelector(".run-failure")!.textContent).toBe("provider 529: overloaded");
  expect(detail().querySelector(".run-model")).toBeNull(); // nothing recorded, no empty badge
  chat.appendSystemInput("x\n\n", {
    kind: "task-callback", taskId: "t3", runId: "run3", sourceSessionId: null, source: { taskName: "probe" }, state: "interrupted",
  });
  expect(line()).toBe("interruptedprobe");
  expect(toggle().children[0]!.classList.contains("text-amber-700")).toBe(true);
  expect(detail().querySelector(".run-failure")!.textContent).toBe("interrupted");
});

it("folds a delegation and a task message to name and run id; a command answer stays open", () => {
  chat.appendSystemInput("Task: review\n\nRead the diff.", { kind: "task-delegation", taskId: "t4", runId: "run4abcdefg", sourceSessionId: "s-lead" });
  expect(line()).toBe("Task: review");
  expect(detail().querySelector(".run-id")!.textContent).toBe("run4abcd");
  chat.appendSystemInput("steer text", {
    kind: "task-message", taskId: "t5", runId: "run5", sourceSessionId: "s5", messageId: "m", messageKind: "follow_up", source: { taskName: "lead" },
  });
  expect(line()).toBe("follow-uplead");
  chat.appendSystemInput("Started a new session.", { kind: "chat-command", command: "new" });
  expect(card().classList.contains("chip")).toBe(false);
  expect(card().querySelector("button[aria-expanded]")).toBeNull();
  expect(card().children.at(-1)!.hidden).toBe(false);
  expect(card().parentElement).toBe(doc.querySelector("#turns"));
});

const runChip = () => doc.querySelector("#turns")!.querySelectorAll("[data-kind='background-run']").at(-1)!;

it("draws a run as a chip that opens its session, with no detail of its own, repainted in place on a status update", async () => {
  const run = {
    runId: "qvv3qbffxyz", taskId: "t6", taskName: "IM conversation", state: "running" as const, targetSessionId: "s-run6",
    sessionMode: "fresh" as const, prompt: "Build per the design doc.", queuedAt: 1, startedAt: 1, finishedAt: null, queuedMessages: 0,
    model, thinking: "medium" as const,
  };
  const { renderBackgroundRun } = await import("./turn-activity.js");
  renderBackgroundRun(run);
  expect(runChip().classList.contains("chip")).toBe(true);
  expect(runChip().textContent).toBe("IM conversation");
  expect(runChip().hasAttribute("aria-expanded")).toBe(false);
  expect(bubble().querySelector(".chip-details")!.children).toHaveLength(0);
  runChip().onclick?.();
  expect(select).toHaveBeenLastCalledWith("s-run6");
  renderBackgroundRun({ ...run, state: "failed", finishedAt: 142_001 });
  expect(doc.querySelector("#turns")!.querySelectorAll("[data-kind='background-run']")).toHaveLength(1);
  expect(runChip().textContent).toBe("failedIM conversation");
  expect(runChip().children[0]!.classList.contains("text-red-600")).toBe(true);
});

it("leaves a queued run's chip inert until the run has a session to open", async () => {
  const run = {
    runId: "ykt7hre3nzenaweb", taskId: "t7", taskName: "Pier 产品简化合并", state: "queued" as const, targetSessionId: null,
    sessionMode: "fresh" as const, prompt: "研究一下", queuedAt: 1, startedAt: null, finishedAt: null, queuedMessages: 0,
  };
  const { renderBackgroundRun } = await import("./turn-activity.js");
  renderBackgroundRun(run);
  expect(runChip().disabled).toBe(true);
  expect(runChip().onclick).toBeNull();
  expect(runChip().getAttribute("title")).toBe("run queued · Pier 产品简化合并 · no session yet");
  // No tooltip on touch: the clock and the word say it is waiting.
  expect(runChip().textContent).toBe("queuedPier 产品简化合并");
  expect(runChip().children[0]!.classList.contains("text-amber-700")).toBe(true);
  renderBackgroundRun({ ...run, state: "running", targetSessionId: "s7abcdef1234", startedAt: 2 });
  expect(runChip().disabled).toBe(false);
  runChip().onclick?.();
  expect(select).toHaveBeenLastCalledWith("s7abcdef1234");
});

it("leaves a Console run's chip inert without promising it a session", async () => {
  const { renderBackgroundRun } = await import("./turn-activity.js");
  renderBackgroundRun({
    runId: "c0nsole1run", taskId: "t8", taskName: "Console run", state: "running", targetSessionId: "console",
    sessionMode: "fresh", prompt: "go", queuedAt: 1, startedAt: 1, finishedAt: null, queuedMessages: 0,
  });
  expect(runChip().disabled).toBe(true);
  expect(runChip().getAttribute("title")).toBe("run running · Console run");
});

it("draws a running run and the current turn's steps chip as a still dot, so running work animates nothing", async () => {
  const activity = await import("./turn-activity.js");
  expect(activity.stateGlyph("running").classList.contains("running-dot")).toBe(true);
  chat.appendTurn("user", "go", false, 1);
  activity.activityToolStart(2, "t1", "bash", { command: "ls" });
  const steps = doc.querySelector("[data-kind='activity']")!;
  expect(steps.dataset.status).toBe("running");
  expect(steps.querySelector(".running-dot")).not.toBeNull();
});

it("ships no endless animation anywhere under web/ui: no spin, pulse, ping, bounce or infinite keyframes", () => {
  const sources = import.meta.glob<string>(["./**/*.{ts,css,html,js}", "!./**/*.test.ts"], { query: "?raw", import: "default", eager: true });
  expect(Object.keys(sources)).toEqual(expect.arrayContaining(["./style.css", "./public/sw.js"]));
  for (const [file, text] of Object.entries(sources)) {
    expect(text, file).not.toMatch(/animate-(spin|pulse|ping|bounce)\b|\binfinite\b|\.spinner\b/);
  }
});

it("replays a refused prompt as the user's row and the reason", () => {
  chat.renderSnapshot([
    { role: "user", text: "hello" },
    { role: "assistant", text: "", error: "No API key found for anthropic" },
  ], "idle", []);
  const rows = doc.querySelector("#turns")!.querySelectorAll("[data-kind]");
  expect(rows.map((r) => [r.dataset.kind, r.textContent])).toEqual([
    ["user", "hello"],
    ["error", "No API key found for anthropic"],
  ]);
});

it.each([["failed", { error: "overloaded" }], ["was cut by a restart", { cut: "restart" as const }]])("keeps the prior answer's buttons when the turn after it %s", (_, after) => {
  chat.renderSnapshot([
    { role: "assistant", text: "Done.\n\n---\n[Ship it] | [Wait]" },
    { role: "user", text: "Ship it" },
    { role: "assistant", text: "Half.\n\n---\n[Half]", ...after },
  ], "idle", []);
  const buttons = doc.querySelector("#turns")!.querySelectorAll("button").filter((b) => b.dataset.kind !== "activity").map((b) => b.textContent).filter(Boolean);
  expect(buttons).toEqual(["Ship it", "Wait"]);
});

describe("an earlier turn's next steps", () => {
  const labels = () => doc.querySelector("#turns")!.querySelectorAll("button")
    .filter((b) => ["Ship it", "Wait", "Next"].includes(b.textContent) && !b.closest("[hidden]"))
    .map((b) => b.textContent);
  const earlier = "<open>auth — review</open>\nReview?\n\n---\n[Ship it] | [Wait]";
  const snapshot = (first = earlier) => chat.renderSnapshot([
    { role: "user", text: "go", at: 1 },
    { role: "assistant", text: first, meta: { completedAt: 2, durationMs: 1, tokens: 1 } },
    { role: "user", text: "else", at: 3 },
    { role: "assistant", text: "Other.\n\n---\n[Next]", meta: { completedAt: 4, durationMs: 1, tokens: 1 } },
  ], "idle", []);

  it("shows them muted while the topic is open, hides them once it is done, the last turn's live throughout", async () => {
    const topics = await import("./topics.js");
    const { refreshSuggestions } = await import("./suggestions.js");
    topics.setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    snapshot();
    expect(labels()).toEqual(["Ship it", "Wait", "Next"]);
    const group = doc.querySelector(".earlier-options")!;
    expect(group.querySelectorAll("button")[0]!.className).toContain("text-neutral-500");
    expect(doc.querySelectorAll(".earlier-options")).toHaveLength(1);
    topics.setOpenTopics([]);
    refreshSuggestions();
    expect(labels()).toEqual(["Next"]);
    topics.setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    refreshSuggestions();
    expect(labels()).toEqual(["Ship it", "Wait", "Next"]);
  });

  it("offers nothing on an earlier turn without a topic", async () => {
    (await import("./topics.js")).setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    snapshot("Review?\n\n---\n[Ship it] | [Wait]");
    expect(labels()).toEqual(["Next"]);
  });

  it("mutes the live group when a newer turn ends, and sends a pick as a reply to the turn that offered it", async () => {
    (await import("./topics.js")).setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    chat.appendTurn("user", "go", false, 1);
    chat.completeTurn(earlier, { completedAt: 2, durationMs: 1, tokens: 1 });
    expect(doc.querySelectorAll(".earlier-options")).toHaveLength(0);
    chat.appendTurn("user", "else", false, 3);
    chat.completeTurn("Other.", { completedAt: 4, durationMs: 1, tokens: 1 });
    expect(labels()).toEqual(["Ship it", "Wait"]);
    const pick = doc.querySelector(".earlier-options")!.querySelectorAll("button")[1]!;
    pick.onclick!();
    expect(send).toHaveBeenCalledWith("auto", "Wait", { role: "assistant", at: 2, text: earlier });
    expect(labels()).toEqual([]);
  });

  it("keeps a picked row away after a reload once the topic has a newer reply", async () => {
    (await import("./topics.js")).setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    const { withQuote } = await import("../../core/identity.js");
    chat.renderSnapshot([
      { role: "user", text: "go", at: 1 },
      { role: "assistant", text: earlier, meta: { completedAt: 2, durationMs: 1, tokens: 1 } },
      { role: "user", text: withQuote({ role: "assistant", at: 2, text: earlier }, "Wait"), at: 3 },
      { role: "assistant", text: "<topic>auth</topic>\nWaiting.", meta: { completedAt: 4, durationMs: 1, tokens: 1 } },
    ], "idle", []);
    expect(labels()).toEqual([]);
  });

  it("shows only the open topic's newest reply's row, none when that reply offers none", async () => {
    (await import("./topics.js")).setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    const reply = (at: number, text: string) => [
      { role: "user" as const, text: "go", at: at - 1 },
      { role: "assistant" as const, text, meta: { completedAt: at, durationMs: 1, tokens: 1 } },
    ];
    const newer = "<topic>auth</topic>\nAgain?\n\n---\n[Next]";
    chat.renderSnapshot([...reply(2, earlier), ...reply(4, newer), ...reply(6, "Other.")], "idle", []);
    expect(labels()).toEqual(["Next"]);
    chat.renderSnapshot([...reply(2, earlier), ...reply(4, "<topic>auth</topic>\nNoted."), ...reply(6, "Other.")], "idle", []);
    expect(labels()).toEqual([]);
  });

  it("reads a running snapshot's last reply as earlier: muted while its topic's newest", async () => {
    (await import("./topics.js")).setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    chat.renderSnapshot([
      { role: "user", text: "go", at: 1 },
      { role: "assistant", text: earlier, meta: { completedAt: 2, durationMs: 1, tokens: 1 } },
      { role: "user", text: "something else", at: 3 },
      { role: "assistant", text: "Work" },
    ], "streaming", []);
    expect(labels()).toEqual(["Ship it", "Wait"]);
    expect(doc.querySelector(".earlier-options")!.querySelectorAll("button")[0]!.getAttribute("aria-description")).toBe("option from an earlier reply");
  });

  it("hides the muted row live once a newer reply of the same topic ends", async () => {
    (await import("./topics.js")).setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    chat.appendTurn("user", "go", false, 1);
    chat.completeTurn(earlier, { completedAt: 2, durationMs: 1, tokens: 1 });
    chat.appendTurn("user", "else", false, 3);
    chat.completeTurn("Other.", { completedAt: 4, durationMs: 1, tokens: 1 });
    expect(labels()).toEqual(["Ship it", "Wait"]);
    chat.appendTurn("user", "more", false, 5);
    chat.completeTurn("<topic>auth</topic>\nStill on it.", { completedAt: 6, durationMs: 1, tokens: 1 });
    expect(labels()).toEqual([]);
  });

  it("drops a demoted group whose turn names no topic", () => {
    chat.appendTurn("user", "go", false, 1);
    chat.completeTurn("Plain.\n\n---\n[Ship it]", { completedAt: 2, durationMs: 1, tokens: 1 });
    chat.completeTurn("Other.", { completedAt: 4, durationMs: 1, tokens: 1 });
    expect(labels()).toEqual([]);
  });

  it("offers no Edit, Reply or next step in a transcript-only session, replayed or live", () => {
    transcriptOnly = true;
    chat.renderSnapshot([
      { role: "user", text: "go", at: 1 },
      { role: "assistant", text: "Ready.\n\n---\n[Ship it]", meta: { completedAt: 2, durationMs: 1, tokens: 1 } },
    ], "idle", []);
    chat.appendTurn("user", "more", false, 3);
    chat.completeTurn("Done.\n\n---\n[Wait]", { completedAt: 4, durationMs: 1, tokens: 1 });
    expect(doc.querySelector("#turns")!.querySelectorAll("[data-action]")).toEqual([]);
    expect(labels()).toEqual([]);
  });

  it("keeps each open item's newest row across other topics; a newer row or a <done> folds it, an untagged one keeps only the last turn's", async () => {
    const topics = await import("./topics.js");
    const shown = () => doc.querySelector("#turns")!.querySelectorAll("button")
      .filter((b) => ["Ship it", "Wait", "Now", "Next", "Push", "Later"].includes(b.textContent) && !b.closest("[hidden]")).map((b) => b.textContent);
    const reply = (at: number, text: string) => [
      { role: "user" as const, text: "go", at: at - 1 },
      { role: "assistant" as const, text, meta: { completedAt: at, durationMs: 1, tokens: 1 } },
    ];
    const auth = reply(2, "<open>auth — review</open>\nReview?\n\n---\n[Ship it] | [Wait]");
    const deploy = reply(4, "<open>deploy — waiting on you: when?</open>\nWhen?\n\n---\n[Now]");
    const chatter = reply(6, "Other.\n\n---\n[Next]");
    topics.setOpenTopics([{ problem: "auth", status: "running", runs: [] }, { problem: "deploy", status: "waiting on you", runs: [] }]);
    chat.renderSnapshot([...auth, ...deploy, ...chatter], "idle", []);
    expect(shown()).toEqual(["Ship it", "Wait", "Now", "Next"]);
    topics.setOpenTopics([{ problem: "auth", status: "running", runs: [] }]);
    chat.renderSnapshot([...auth, ...deploy, ...chatter, ...reply(8, "Shipped.\n<done>deploy</done>\n\n---\n[Push]"), ...reply(10, "Chat.\n\n---\n[Later]")], "idle", []);
    expect(shown()).toEqual(["Ship it", "Wait", "Later"]);
    chat.renderSnapshot([...auth, ...deploy, ...reply(6, "<topic>auth</topic>\nStill."), ...reply(8, "Chat.\n\n---\n[Later]")], "idle", []);
    expect(shown()).toEqual(["Later"]);
  });

  it("keeps a live reply's options about an item closed before it through an untagged reply, until the item's next reply", async () => {
    (await import("./topics.js")).setOpenTopics([]);
    const turn = (at: number, text: string) => {
      chat.appendTurn("user", "go", false, at - 1);
      chat.completeTurn(text, { completedAt: at, durationMs: 1, tokens: 1 });
    };
    turn(2, "Merged.\n<done>auth</done>\n\n---\n[Ship it]");
    turn(4, "Checked.\n<topic>auth</topic>\n\n---\n[Wait]");
    turn(6, "Other.\n\n---\n[Next]");
    expect(labels()).toEqual(["Wait", "Next"]);
    turn(8, "<topic>auth</topic>\nDone.");
    expect(labels()).toEqual([]);
  });

  it("keeps a closed item's options when no marker of it is on screen, and folds them on a later <done> under another topic", async () => {
    (await import("./topics.js")).setOpenTopics([]);
    const reply = (at: number, text: string) => [
      { role: "user" as const, text: "go", at: at - 1 },
      { role: "assistant" as const, text, meta: { completedAt: at, durationMs: 1, tokens: 1 } },
    ];
    const asked = reply(2, "Checked.\n<topic>auth</topic>\n\n---\n[Wait]");
    chat.renderSnapshot([...asked, ...reply(4, "Other.\n\n---\n[Next]")], "idle", []);
    expect(labels()).toEqual(["Wait", "Next"]);
    chat.renderSnapshot([...asked, ...reply(4, "<topic>deploy</topic>\nShipped.\n<done>auth</done>"), ...reply(6, "Other.\n\n---\n[Next]")], "idle", []);
    expect(labels()).toEqual(["Next"]);
  });
});

// A snapshot re-arms tail follow; a page of history above the reader must not
// leave it armed, or the next repin takes them to the newest row.
it("keeps a reader put above the tail after a re-render, and follows one who was at it", () => {
  const pane = doc.querySelector("#turns")!;
  Object.defineProperties(pane, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
  chat.renderSnapshot([{ role: "user", text: "hello" }], "idle", []);
  expect(pane.scrollTop).toBe(2000);
  chat.keepScroll(1990);
  expect(pane.scrollTop).toBe(10);
  chat.scrollBottom();
  expect(pane.scrollTop).toBe(10);
  chat.keepScroll(500);
  pane.scrollTop = 1500;
  chat.scrollBottom();
  expect(pane.scrollTop).toBe(2000);
});

// A chain returned to (main.ts returnTo) is the same rows redrawn, unless one landed while the reader was away.
it("dots the to-bottom button for a redraw that holds a message the reader has not seen", () => {
  const pane = doc.querySelector("#turns")!;
  const button = fake(doc.querySelector("#to-bottom"));
  Object.defineProperties(pane, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
  chat.renderSnapshot([{ role: "user", text: "hello" }], "idle", []);
  chat.keepScroll(1990);
  expect([button.hasAttribute("data-show"), button.hasAttribute("data-unread")]).toEqual([true, false]);
  chat.renderSnapshot([{ role: "user", text: "hello" }, { role: "user", text: "while away" }], "idle", []);
  chat.keepScroll(1990, true);
  expect([button.hasAttribute("data-show"), button.hasAttribute("data-unread")]).toEqual([true, true]);
});

// The final reply replaces the streamed block: the pin taken between the two
// sees the shorter pane, and its scroll event lands after the reply grew it back.
describe("tail follow across the final render", () => {
  let mutated: () => void;
  let frames: FrameRequestCallback[];
  let pane: FakeElement;
  let top: number;

  beforeEach(async () => {
    vi.resetModules();
    doc = installPage();
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("ResizeObserver", class { observe(): void {} });
    vi.stubGlobal("MutationObserver", class { constructor(cb: () => void) { mutated = cb; } observe(): void {} });
    pane = doc.querySelector("#turns")!;
    // A layout: the pane is as tall as its text, and scrollTop clamps to it.
    top = 0;
    const height = (): number => 500 + pane.textContent.length * 20;
    Object.defineProperties(pane, {
      clientHeight: { value: 500 },
      scrollHeight: { get: height },
      scrollTop: { get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, height() - 500)); } },
    });
    chat = await import("./chat.js");
    chat.initChat({
      sessionId: () => "h1", sessionCwd: () => null, sessionChannel: () => "web", sessionState: () => "streaming", continuous: () => true,
      select, openItem: vi.fn(), send, ownTurn: vi.fn(), reload: vi.fn(async () => {}), quote, itemView, item: () => viewing, transcriptOnly: () => false,
    });
  });

  /** One frame: the scroll event — a browser fires one only when the offset
   *  moved — then the observers' re-pin. */
  let seen = 0;
  const frame = (): void => {
    if (top !== seen) pane.dispatchEvent(new Event("scroll"));
    seen = top;
    mutated();
    for (const cb of frames.splice(0)) cb(0);
  };
  const atEnd = (): boolean => top === pane.scrollHeight - 500;

  it("keeps a reader at the tail pinned to the end of the rendered reply", async () => {
    chat.appendTurn("user", "go", false, 1);
    const activity = await import("./turn-activity.js");
    activity.activityToolStart(2, "t1", "bash", { command: "ls" });
    activity.activityToolEnd("t1", false, "ok");
    chat.appendDelta("Looking at it");
    frame();
    expect(atEnd()).toBe(true);
    chat.completeTurn(`Looking at it.\n\n${"A long paragraph of the final answer. ".repeat(20)}`, { completedAt: 3, durationMs: 1, tokens: 1 });
    frame();
    expect(atEnd()).toBe(true);
  });

  it("leaves a reader who scrolled up where they are while the reply types and lands", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      chat.appendTurn("user", "go", false, 1);
      chat.appendDelta("Looking at it. ".repeat(20));
      frame();
      expect(atEnd()).toBe(true);
      pane.scrollTop = 100;
      frame();
      const before = pane.scrollHeight;
      chat.appendDelta("More. ".repeat(20));
      frame();
      expect(pane.scrollHeight).toBe(before); // the typing mark does not grow with the text
      chat.completeTurn(undefined, { completedAt: 3, durationMs: 1, tokens: 1 });
      frame();
      expect(top).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases follow for a reader who drags up between the final render and its frame", () => {
    chat.appendTurn("user", "go", false, 1);
    chat.appendDelta("Looking at it. ".repeat(20));
    frame();
    expect(atEnd()).toBe(true);
    chat.completeTurn(`Looking at it.\n\n${"A long paragraph of the final answer. ".repeat(20)}`, { completedAt: 3, durationMs: 1, tokens: 1 });
    pane.scrollTop = 100;
    frame();
    expect(top).toBe(100);
    chat.scrollBottom(); // unforced: moves only a reader who is still followed
    frame();
    expect(top).toBe(100);
  });

  // The floating "to the bottom" button: there once follow is released, dotted
  // for a row that landed while away, and its click is the way back to following.
  it("shows the to-bottom button away from the tail, dots a new row, and re-arms follow on click", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const button = fake(doc.querySelector("#to-bottom"));
    chat.appendTurn("user", "go", false, 1);
    chat.completeTurn("Looking at it. ".repeat(40), { completedAt: 2, durationMs: 1, tokens: 1 });
    frame();
    expect(atEnd()).toBe(true);
    expect(button.hasAttribute("data-show")).toBe(false);
    pane.scrollTop = 100;
    frame();
    expect(button.hasAttribute("data-show")).toBe(true);
    expect(button.hasAttribute("data-unread")).toBe(false);
    chat.appendTurn("user", "from another tab", false, 3);
    frame();
    expect(top).toBe(100);
    expect(button.hasAttribute("data-unread")).toBe(true);
    expect(button.getAttribute("aria-label")).toBe("Scroll to the end (new messages)");
    button.click();
    frame();
    expect(atEnd()).toBe(true);
    expect(button.hasAttribute("data-show")).toBe(false);
    expect(button.hasAttribute("data-unread")).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("Scroll to the end");
    chat.appendDelta("Streaming on. ".repeat(20));
    frame();
    expect(atEnd()).toBe(true); // following again
  });

  // The reply the reader left is not news when it lands: not redrawn in its
  // bubble, nor re-placed below a message delivered mid-turn. Streaming into it
  // away from the tail asks for no frame.
  it("keeps the dot off for the reply the reader left, however its row is redrawn, with no frame per delta", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const button = fake(doc.querySelector("#to-bottom"));
      chat.appendTurn("user", "go", false, 1);
      chat.appendDelta("Looking at it. ".repeat(40));
      frame();
      pane.scrollTop = 100;
      frame();
      expect(button.hasAttribute("data-show")).toBe(true);
      chat.appendDelta("More. ".repeat(20));
      mutated();
      expect(frames).toHaveLength(0);
      chat.completeTurn("Looking at it. Done.".repeat(40), { completedAt: 2, durationMs: 1, tokens: 1 });
      frame();
      expect(button.hasAttribute("data-unread")).toBe(false);

      pane.scrollTop = pane.scrollHeight;
      frame();
      chat.appendTurn("user", "next", false, 3);
      chat.appendDelta("Streaming. ".repeat(40));
      chat.appendTurn("user", "steered in", false, 4); // closes the bubble; the reply lands below it
      frame();
      pane.scrollTop = 100;
      frame();
      expect(button.hasAttribute("data-unread")).toBe(false);
      chat.completeTurn("Streaming. Final.".repeat(40), { completedAt: 5, durationMs: 1, tokens: 1 });
      frame();
      expect(pane.lastElementChild!.previousElementSibling!.textContent).toContain("steered in");
      expect(button.hasAttribute("data-unread")).toBe(false);

      chat.appendTurn("user", "from another tab", false, 6);
      frame();
      expect(button.hasAttribute("data-unread")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("file references", () => {
  /** Answers the existence check from `onDisk`, recording every path asked. */
  const disk = (onDisk: string[]): string[][] => {
    const asked: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== "/api/fs/exists") return Response.json({ error: "unexpected" }, { status: 404 });
      const { paths } = JSON.parse(String(init?.body)) as { paths: string[] };
      asked.push(paths);
      return Response.json({ exists: paths.map((p) => onDisk.includes(p)) });
    }));
    return asked;
  };
  const codes = (root: FakeElement) => root.querySelectorAll("code") as unknown as HTMLElement[];
  const refs = (root: FakeElement | HTMLElement) => codes(root as FakeElement).filter((c) => c.classList.contains("fileref")).map((c) => c.title);

  it("resolves a reply's relative paths against its session's cwd, and links only what exists", async () => {
    const asked = disk(["/w/main/src/a.ts"]);
    // A reply's code spans as renderMarkdown hands them over.
    const { renderFileRefs } = await import("./attachments.js");
    const reply = doc.createElement("div");
    reply.innerHTML = "<p>See <code>src/a.ts:3</code> and <code>gone.ts</code> and <code>~/x.md</code>.</p>";
    renderFileRefs(codes(reply), "h1", ["/w/main"]);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    // One request for the whole reply; `~` with no home to expand to is never asked.
    expect(asked[0]).toEqual(["/w/main/src/a.ts", "/w/main/gone.ts"]);
    await vi.waitFor(() => expect(refs(reply)).toEqual(["/w/main/src/a.ts:3"]));
  });

  it("falls back to the cwds earlier callbacks carried, most recent first, when the session's own has nothing", async () => {
    const asked = disk(["/w/main/src/a.ts", "/w/one/src/b.ts", "/w/two/src/b.ts", "/w/one/src/c.ts"]);
    const deps = { sessionId: () => "h1", sessionCwd: () => "/w/main" as string | null, sessionChannel: () => "web", sessionState: () => "idle" as const, continuous: () => true, select, openItem: vi.fn(), send: vi.fn(), ownTurn: vi.fn(), reload: vi.fn(async () => {}), quote, itemView, item: () => viewing, transcriptOnly: () => false };
    chat.initChat(deps);
    const callback = (cwd: string) => chat.appendSystemInput("Task \"t\" finished with state: succeeded\n\nok", {
      kind: "task-callback", taskId: "t1", runId: "r1", sourceSessionId: "s", source: { taskName: "t" }, state: "succeeded", cwd,
    });
    callback("/w/one");
    callback("/w/two");
    callback("/w/one");
    const reply = chat.appendTurn("assistant", "See `src/a.ts`, `src/b.ts:2`, `src/c.ts` and `src/d.ts`.", true);
    await vi.waitFor(() => expect(refs(reply)).toEqual(["/w/main/src/a.ts", "/w/one/src/b.ts:2", "/w/one/src/c.ts"]));
    // One request for the reply: every candidate of every path, the session's own cwd first.
    expect(asked).toEqual([[
      "/w/main/src/a.ts", "/w/one/src/a.ts", "/w/two/src/a.ts",
      "/w/main/src/b.ts", "/w/one/src/b.ts", "/w/two/src/b.ts",
      "/w/main/src/c.ts", "/w/one/src/c.ts", "/w/two/src/c.ts",
      "/w/main/src/d.ts", "/w/one/src/d.ts", "/w/two/src/d.ts",
    ]]);
    // Another session's transcript starts with no callbacks of its own.
    chat.resetChat();
    deps.sessionCwd = () => null;
    const fresh = chat.appendTurn("assistant", "See `src/b.ts`.", true);
    await new Promise((r) => setTimeout(r, 5));
    expect(refs(fresh)).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it("resolves a callback's paths against the child's cwd, never the recipient's", async () => {
    const asked = disk(["/w/child/src/config-sync.ts", "/tmp/run.log"]);
    const text = 'Task "sync" finished with state: succeeded\nRun: r1\n\nFixed `src/config-sync.ts:239`; log at `/tmp/run.log`, not `res.text`.';
    chat.appendSystemInput(text, {
      kind: "task-callback", taskId: "t1", runId: "r1", sourceSessionId: "s-child",
      source: { taskName: "sync" }, state: "succeeded", cwd: "/w/child",
    });
    const callback = detail();
    await vi.waitFor(() => expect(refs(callback)).toEqual(["/w/child/src/config-sync.ts:239", "/tmp/run.log"]));
    expect(asked.flat()).toEqual(["/w/child/src/config-sync.ts", "/tmp/run.log"]);
    // The body is the child's markdown, rendered: the spans are code, not backticks.
    expect(body().textContent.trim()).toBe("Fixed src/config-sync.ts:239; log at /tmp/run.log, not res.text.");
    expect(codes(callback).map((c) => c.textContent)).toEqual(["src/config-sync.ts:239", "/tmp/run.log", "res.text"]);
  });

  it("leaves a batch callback's relative paths plain: no one cwd is theirs", async () => {
    const asked = disk(["/tmp/run.log", "/w/main/src/a.ts"]);
    chat.appendSystemInput("2 task callbacks\n\n`src/a.ts` and `/tmp/run.log`", {
      kind: "task-callback", taskId: "t1", runId: "r1", sourceSessionId: null, runIds: ["r1", "r2"],
    });
    await vi.waitFor(() => expect(refs(detail())).toEqual(["/tmp/run.log"]));
    expect(asked.flat()).toEqual(["/tmp/run.log"]);
  });
});

describe("the reply quote", () => {
  const noon = new Date(2024, 5, 1, 12, 0, 0).getTime();
  const pane = () => doc.querySelector("#turns")!;
  const tools = (row: FakeElement) => row.querySelector(".message-tools")!.querySelectorAll("button").map((b) => b.getAttribute("aria-label"));

  it("offers Reply on every chat row and Edit only on the head's user rows", () => {
    const user = fake(chat.appendTurn("user", "hi", false, noon).parentElement);
    const reply = fake(chat.appendTurn("assistant", "Merged.\n<topic>auth</topic>", true, noon + 1000).parentElement);
    expect(tools(user)).toEqual(["Edit message", "Reply to this message"]);
    expect(tools(reply)).toEqual(["Reply to this message"]);
    fake(reply.querySelector(".message-tools")!.querySelector("button")).onclick!();
    // The raw text, marker and all.
    expect(quote).toHaveBeenCalledWith({ role: "assistant", at: noon + 1000, text: "Merged.\n<topic>auth</topic>" });
    chat.renderSnapshot([{ role: "user", text: "old", at: noon }], "idle", [], true);
    expect(tools(fake(pane().querySelectorAll("[data-kind='user']").at(-1)))).toEqual(["Reply to this message"]);
  });

  it("draws the quote over the reply's own words and a click reveals the source", () => {
    const reply = fake(chat.appendTurn("assistant", "Merged.\n<topic>auth</topic>\n\nNext: deploy.", true, noon).parentElement);
    const stored = "[operator<web> 12:01]\n[re assistant 2024-06-01 12:00]\n> Merged.\n> <topic>auth</topic>\n>\n> Next: deploy.\n\nship it";
    const user = fake(chat.appendTurn("user", stored, false, noon + 60_000).parentElement);
    const block = fake(user.querySelector(".quote-block"));
    expect(block.textContent).toBe("assistant · 12:00Merged.\nNext: deploy.");
    // The bar is neutral: a topic's colour lives on its tag alone.
    expect(block.style.getPropertyValue("--topic")).toBe("");
    expect(fake(user.querySelector(".whitespace-pre-wrap")).textContent).toBe("ship it");
    // Editing resends the quote with the words.
    expect(fake(user.querySelector(".whitespace-pre-wrap")).dataset.raw).toBe(stored);
    block.onclick!();
    expect(reply.dataset.reveal).toBe("");
  });

  it("shows a quoted reply's markdown as its words, and still finds the source by the raw text", () => {
    const reply = fake(chat.appendTurn("assistant", "## 结论\n\n**已合并**，见 `src/a.ts`。", true, noon).parentElement);
    const stored = "[re assistant 2024-06-01 12:00]\n> ## 结论\n>\n> **已合并**，见 `src/a.ts`。\n\n好";
    const user = fake(chat.appendTurn("user", stored, false, noon + 60_000).parentElement);
    const block = fake(user.querySelector(".quote-block"));
    expect(block.textContent).toBe("assistant · 12:00结论\n已合并，见 src/a.ts。");
    expect(fake(user.querySelector(".whitespace-pre-wrap")).dataset.raw).toBe(stored);
    block.onclick!();
    expect(reply.dataset.reveal).toBe("");
  });

  it("quotes a user row's shown words, header and markers off, and finds the source by them", () => {
    const stored = "[qiqi<U1> 2024-06-01 12:00 lang=zh]\n看一下";
    const user = fake(chat.appendTurn("user", stored, false, noon).parentElement);
    fake(user.querySelector("[data-action='Reply']")).onclick!();
    expect(quote).toHaveBeenCalledWith({ role: "user", at: noon, text: "看一下" });
    const reply = fake(chat.appendTurn("user", "[re user 2024-06-01 12:00]\n> 看一下\n\n好", false, noon + 60_000).parentElement);
    fake(reply.querySelector(".quote-block")).onclick!();
    expect(user.dataset.reveal).toBe("");
  });

  it("offers Reply only once the row has a time to name", () => {
    chat.renderSnapshot([
      { role: "assistant", text: "Cut off." },
      { role: "assistant", text: "Done.", meta: { completedAt: noon, durationMs: 1, tokens: 1 } },
    ], "idle", []);
    const [cut, done] = pane().querySelectorAll("[data-action='Reply']");
    expect(cut!.hidden).toBe(true);
    expect(done!.hidden).toBe(false);
  });

  it("stays inert when the source is not on screen", () => {
    const user = fake(chat.appendTurn("user", "[re user 2024-06-01 11:00]\n> gone\n\nok", false, noon).parentElement);
    const block = fake(user.querySelector(".quote-block"));
    block.onclick!();
    expect(pane().querySelector("[data-reveal]")).toBeNull();
    expect(block.title).toMatch(/Not on this screen/);
  });
});

// A finger has no hover: it swipes a row to reply and holds it for the toolbar's actions.
describe("a touch on a row", () => {
  const noon = new Date(2024, 5, 1, 12, 0, 0).getTime();
  const pane = () => doc.querySelector("#turns")!;
  const written: string[] = [];
  beforeEach(() => {
    written.length = 0;
    vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 800 }));
    vi.stubGlobal("navigator", { clipboard: { writeText: async (t: string) => void written.push(t) } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => vi.useRealTimers());
  const pointer = (row: FakeElement, type: string, x: number, y = 100, pointerType = "touch"): Event => {
    const ev = Object.assign(new Event(type, { cancelable: true }), { pointerType, isPrimary: true, clientX: x, clientY: y });
    row.dispatchEvent(ev);
    return ev;
  };
  const swipe = (row: FakeElement, to: number, dy = 0): void => {
    pointer(row, "pointerdown", 100);
    for (let x = 100; x <= 100 + to; x += 10) pointer(row, "pointermove", x, 100 + (dy * (x - 100)) / (to || 1));
  };
  const sheet = () => doc.querySelector(".popover");
  const items = () => sheet()?.querySelectorAll("button").map((b) => b.textContent) ?? [];
  const pick = (label: string) => sheet()!.querySelectorAll("button").find((b) => b.textContent === label)!.onclick!();

  it("replies to a row swiped right past the threshold, the row following the finger and springing back", () => {
    const row = fake(chat.appendTurn("assistant", "Merged.", true, noon).parentElement);
    swipe(row, 70);
    expect(row.style.transform).toMatch(/^translateX\(\d+(\.\d+)?px\)$/);
    expect(row.querySelector(".swipe-hint")!.hasAttribute("data-armed")).toBe(true);
    pointer(row, "pointerup", 170);
    expect(quote).toHaveBeenCalledWith({ role: "assistant", at: noon, text: "Merged." });
    expect(row.style.transform).toBe("");
    expect(row.querySelector(".swipe-hint")).toBeNull();
  });

  it("lets go of a short swipe, a scroll, a mouse and a row with no time without replying", () => {
    const row = fake(chat.appendTurn("assistant", "Merged.", true, noon).parentElement);
    swipe(row, 30);
    pointer(row, "pointerup", 130);
    swipe(row, 70, 200); // mostly down: the pane's scroll
    expect(row.style.transform).toBe("");
    pointer(row, "pointerup", 170);
    pointer(row, "pointerdown", 100, 100, "mouse");
    pointer(row, "pointermove", 200, 100, "mouse");
    pointer(row, "pointerup", 200, 100, "mouse");
    swipe(row, 70);
    pointer(row, "pointercancel", 170);
    expect(quote).not.toHaveBeenCalled();
    expect(row.style.transform).toBe("");
    // A reply cut off before its time was recorded has no Reply to slide to.
    chat.renderSnapshot([{ role: "assistant", text: "Cut off." }], "idle", []);
    const cut = fake(pane().querySelectorAll("[data-kind='assistant']").at(-1));
    expect(fake(cut.querySelector("[data-action='Reply']")).hidden).toBe(true);
    swipe(cut, 70);
    expect(cut.style.transform ?? "").toBe("");
    pointer(cut, "pointerup", 170);
    expect(quote).not.toHaveBeenCalled();
  });

  it("holds a head's user row open to Reply, Copy, Edit and Select text, and edits from there", () => {
    const row = fake(chat.appendTurn("user", "[re user 2024-06-01 11:00]\n> gone\n\nship it", false, noon).parentElement);
    pointer(row, "pointerdown", 100);
    vi.advanceTimersByTime(450);
    expect(items()).toEqual(["Reply", "Copy", "Edit", "Select text"]);
    // The release clicks what is under the finger by then — the sheet's
    // backdrop — and that one click is the hold's, not a close.
    const click = (): boolean => {
      const ev = new Event("click", { cancelable: true });
      doc.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    doc.dispatchEvent(new Event("pointerup"));
    expect(click()).toBe(true);
    expect(click()).toBe(false);
    pick("Edit");
    expect(sheet()?.hasAttribute("data-closing") ?? true).toBe(true);
    expect(row.dataset.editing).toBe("");
    // An editing row keeps its textarea's own touch.
    pointer(row, "pointerdown", 100);
    vi.advanceTimersByTime(450);
    expect(doc.querySelectorAll(".popover").filter((m) => !m.hasAttribute("data-closing"))).toEqual([]);
  });

  it("copies a reply's words without its markers, and an earlier session's rows offer no Edit", async () => {
    const row = fake(chat.appendTurn("assistant", "Merged.\n<topic>auth</topic>", true, noon).parentElement);
    pointer(row, "pointerdown", 100);
    vi.advanceTimersByTime(450);
    expect(items()).toEqual(["Reply", "Copy", "Select text"]);
    pick("Copy");
    await vi.waitFor(() => expect(row.dataset.copied).toBe("ok"));
    expect(written).toEqual(["Merged."]);
    // A second copy before the first flash fades restarts it.
    vi.advanceTimersByTime(100);
    pointer(row, "pointerdown", 100);
    vi.advanceTimersByTime(450);
    pick("Copy");
    await vi.waitFor(() => expect(written).toHaveLength(2));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    vi.advanceTimersByTime(300); // past the first copy's 700 ms
    expect(row.dataset.copied).toBe("ok");
    vi.advanceTimersByTime(400);
    expect(row.dataset.copied).toBeUndefined();
    chat.renderSnapshot([{ role: "user", text: "old", at: noon }], "idle", [], true);
    const old = fake(pane().querySelectorAll("[data-kind='user']").at(-1));
    pointer(old, "pointerdown", 100);
    vi.advanceTimersByTime(450);
    expect(items()).toEqual(["Reply", "Copy", "Select text"]);
  });

  it("opens on Android's contextmenu after a cancelled touch, and the next tap on the menu is not eaten", () => {
    const row = fake(chat.appendTurn("user", "go", false, noon).parentElement);
    pointer(row, "pointerdown", 100);
    pointer(row, "pointercancel", 100);
    const menu = pointer(row, "contextmenu", 100);
    expect(menu.defaultPrevented).toBe(true);
    expect(items()).toEqual(["Reply", "Copy", "Edit", "Select text"]);
    // No release reaches the page; the tap on a menu item starts with its own press.
    doc.dispatchEvent(new Event("pointerdown"));
    const tap = new Event("click", { cancelable: true });
    doc.dispatchEvent(tap);
    expect(tap.defaultPrevented).toBe(false);
    // A contextmenu without pointerType is a touch's only while one is pressed.
    const idle = fake(chat.appendTurn("user", "and", false, noon).parentElement);
    const bare = new Event("contextmenu", { cancelable: true });
    idle.dispatchEvent(bare);
    expect(bare.defaultPrevented).toBe(false);
    // Nor on the held row once a mouse presses it: the hold is over.
    pointer(row, "pointerdown", 100, 100, "mouse");
    const right = new Event("contextmenu", { cancelable: true });
    row.dispatchEvent(right);
    expect(right.defaultPrevented).toBe(false);
  });

  it("leaves a row whose text is being selected to the platform's handles", () => {
    let selected = "";
    vi.stubGlobal("getSelection", () => ({ selectAllChildren: () => void (selected = "go"), toString: () => selected }));
    const row = fake(chat.appendTurn("user", "go", false, noon).parentElement);
    pointer(row, "pointerdown", 100);
    vi.advanceTimersByTime(450);
    pick("Select text");
    expect(row.dataset.selecting).toBe("");
    doc.dispatchEvent(new Event("pointerup"));
    vi.advanceTimersByTime(400);
    pointer(row, "pointerdown", 100);
    vi.advanceTimersByTime(450);
    expect(doc.querySelectorAll(".popover").filter((m) => !m.hasAttribute("data-closing"))).toEqual([]);
    swipe(row, 70);
    expect(row.style.transform ?? "").toBe("");
    pointer(row, "pointerup", 170);
    expect(quote).not.toHaveBeenCalled();
    expect(pointer(row, "contextmenu", 100).defaultPrevented).toBe(false);
    // A collapsed selection gives the row back to the finger.
    selected = "";
    doc.dispatchEvent(new Event("selectionchange"));
    expect(row.dataset.selecting).toBeUndefined();
  });

  it("leaves a finger that moves before the hold, or holds a code span, to what it was doing", () => {
    const row = fake(chat.appendTurn("assistant", "Run `npm test` now.", true, noon).parentElement);
    pointer(row, "pointerdown", 100);
    pointer(row, "pointermove", 100, 140);
    vi.advanceTimersByTime(450);
    expect(sheet()).toBeNull();
    const code = fake(row.querySelector("code"));
    expect(code.dataset.hold).toBe("");
    const ev = Object.assign(new Event("pointerdown"), { pointerType: "touch", isPrimary: true, clientX: 100, clientY: 100 });
    Object.defineProperty(ev, "target", { value: code });
    row.dispatchEvent(ev);
    vi.advanceTimersByTime(450);
    expect(sheet()).toBeNull();
  });
});

describe("the turn's bubble", () => {
  const pane = () => doc.querySelector("#turns")!;
  const kinds = () => pane().children.map((r) => r.dataset.kind);
  const bubble = () => pane().querySelectorAll("[data-kind='assistant'], [data-kind='error']").at(-1)!;
  const chipRow = (b = bubble()) => b.children.find((el) => el.classList.contains("chip-row"))!;
  const chips = (b = bubble()) => chipRow(b)?.children.map((c) => c.dataset.kind ?? c.className.split(" ")[0]) ?? [];
  const details = () => bubble().children.find((el) => el.classList.contains("chip-details"))!.children;
  const stepsChip = () => chipRow().querySelector("[data-kind='activity']")!;
  /** The bubble's parts, top to bottom, by the class that names each. */
  const parts = () => bubble().children.map((el) => ["chip-row", "chip-details", "reply-face", "typing", "md", "message-tools"].find((c) => el.classList.contains(c)) ?? el.className);
  const run = (runId: string, over: Partial<import("../../core/types.js").BackgroundRun> = {}) => ({
    runId, taskId: "t", taskName: runId, state: "running" as const, targetSessionId: null, sessionMode: "fresh" as const,
    prompt: "go", queuedAt: 1, startedAt: 1, finishedAt: null, queuedMessages: 0, ...over,
  });
  const callback = (runId: string, state: "succeeded" | "failed" = "succeeded") => chat.appendSystemInput("done\n\nok", {
    kind: "task-callback", taskId: "t", runId, sourceSessionId: null, source: { taskName: runId }, state,
  });
  const steps = [{ kind: "tool" as const, id: "c1", toolName: "bash", args: {}, done: true }];
  let activity: typeof import("./turn-activity.js");
  beforeEach(async () => {
    activity = await import("./turn-activity.js");
  });

  it("tags an `<open>` reply and the user message above it; a tag opens its item view", () => {
    chat.renderSnapshot([
      { role: "user", text: "review auth please", at: 1 },
      { role: "assistant", text: "On it.\n<open>auth review — worker running</open>" },
      { role: "user", text: "and later", at: 2 },
      { role: "assistant", text: "Merged.\n<done>auth review</done>" },
      { role: "user", text: "thanks", at: 3 },
      { role: "assistant", text: "Welcome." },
    ], "idle", []);
    const [u1, a1, u2, a2, u3, a3] = pane().children.filter((r) => r.dataset.kind !== "time");
    for (const r of [u1, a1, u2, a2]) expect(r!.dataset.topic).toBe("auth review");
    expect(a1!.querySelector(".topic-tag")!.textContent).toBe("auth review");
    expect(a1!.textContent).not.toContain("<open>");
    for (const r of [u3, a3]) expect(r!.dataset.topic).toBeUndefined();
    a2!.querySelector(".topic-tag")!.onclick!();
    u2!.querySelector(".topic-tag")!.onclick!();
    expect(itemView.mock.calls).toEqual([["auth review"], ["auth review"]]);
    expect(pane().querySelectorAll("[data-reveal]")).toHaveLength(0);
    // The sidebar row's landing: the newest reply of the topic, or false.
    expect(chat.revealTopic("auth review")).toBe(true);
    expect("reveal" in a2!.dataset).toBe(true);
    expect(chat.revealTopic("deploy")).toBe(false);
  });

  describe("a run's session", () => {
    let continuous = false;
    beforeEach(() => {
      continuous = false;
      chat.initChat({
        sessionId: () => "w1", sessionCwd: () => null, sessionChannel: () => "web", sessionState: () => "streaming", continuous: () => continuous,
        select, openItem, send, ownTurn: vi.fn(), reload: vi.fn(async () => {}), quote, itemView, item: () => null, transcriptOnly: () => false,
      });
    });
    const log = () => details().find((d) => d.classList.contains("activity-log"))!;
    const open = () => stepsChip().getAttribute("aria-expanded");
    const running = [{ role: "user" as const, text: "go", at: 1 }, { role: "assistant" as const, text: "", steps }];

    it("opens its one running bubble's steps at the pane's height, and a reader's close holds through steps, the end and a reload", () => {
      chat.appendTurn("user", "go", false, 1);
      activity.activityToolStart(1, "c1", "bash", { command: "ls" });
      expect(open()).toBe("true");
      expect(log().hidden).toBe(false);
      expect("tall" in log().dataset).toBe(true);
      stepsChip().onclick!();
      activity.activityToolEnd("c1", false, "ok");
      activity.activityToolStart(2, "c2", "bash", { command: "pwd" });
      expect(open()).toBe("false");
      chat.completeTurn("Done.", { completedAt: 5, durationMs: 1000, tokens: 1 });
      expect(open()).toBe("false");
      chat.resetChat();
      chat.renderSnapshot(running, "streaming", []);
      expect(open()).toBe("false");
      // Opened again by hand, a reload opens it once more.
      stepsChip().onclick!();
      chat.resetChat();
      chat.renderSnapshot(running, "streaming", []);
      expect(open()).toBe("true");
    });

    it("stays closed for a settled turn, a second bubble and the conversation", () => {
      chat.renderSnapshot([...running.slice(0, 1), { role: "assistant", text: "Done.", steps }], "idle", []);
      expect(open()).toBe("false");
      expect("tall" in log().dataset).toBe(false);
      chat.appendTurn("user", "more", false, 2);
      activity.activityToolStart(3, "c3", "bash", {});
      expect(open()).toBe("false");
      chat.resetChat();
      continuous = true;
      chat.renderSnapshot(running, "streaming", []);
      expect(open()).toBe("false");
    });
  });

  describe("a turn that only dispatched", () => {
    const answered = (runId: string) => chat.appendSystemInput("done\n\nAll green.", {
      kind: "task-callback", taskId: "t", runId, sourceSessionId: `s-${runId}`, source: { taskName: runId }, state: "succeeded", ownReply: true,
    });
    const dispatch = (tools: number, runId = "r1") => {
      chat.appendTurn("user", "check it", false, 1);
      for (let i = 0; i < tools; i++) {
        activity.activityToolStart(Date.now(), `c${i}`, "bash", { command: "pier task run" });
        activity.activityToolEnd(`c${i}`, false, "queued");
      }
      activity.renderBackgroundRun(run(runId, { targetSessionId: `s-${runId}` }));
      chat.completeTurn("", { completedAt: 2, durationMs: 1000, tokens: 1 });
      return bubble();
    };

    it("folds into the callback's chip: the bubble hides, the chip opens to the steps with the session in its head", () => {
      const launched = dispatch(2);
      answered("r1");
      chat.completeTurn("Verified.");
      expect(launched.hidden).toBe(true);
      expect("dispatchFolded" in launched.dataset).toBe(true); // no row lookup lands on it
      expect(pane().children.filter((r) => !r.hidden).map((r) => r.dataset.kind)).toEqual(["time", "user", "assistant"]);
      const cause = chipRow().children[0]!;
      expect(cause.getAttribute("aria-expanded")).toBe("false");
      cause.onclick!();
      expect(select).not.toHaveBeenCalled();
      const card = details()[0]!;
      expect(card.hidden).toBe(false);
      expect(card.textContent).not.toContain("All green."); // the session's own reply stays the session's
      expect(card.textContent).toMatch(/dispatched · 2 steps · \d+s/);
      expect(card.querySelector(".activity-log")!.querySelectorAll("details")).toHaveLength(2);
      card.querySelector(".run-session")!.onclick!();
      expect(select).toHaveBeenLastCalledWith("s-r1");
      // A run Pier launches for the same task joins the bubble on screen.
      activity.renderBackgroundRun(run("next", { byPier: true }));
      expect(chips()).toEqual(["system", "background-run"]);
    });

    it("stands as its own bubble when the head worked: many steps, a body, or a run the callback does not answer", () => {
      const busy = dispatch(4);
      answered("r1");
      expect(busy.hidden).toBe(false);
      expect(chipRow().children[0]!.hasAttribute("aria-expanded")).toBe(false);
      chat.completeTurn("Verified.");
      const other = dispatch(1, "r3");
      answered("r2");
      expect(other.hidden).toBe(false);
    });

    it("folds on a reload too, its log fetched on the callback chip's first open", async () => {
      const fetch = vi.fn(async () => Response.json({ steps: [{ kind: "tool", id: "c1", toolName: "bash", args: { command: "pier task run" }, done: true }] }));
      vi.stubGlobal("fetch", fetch);
      chat.renderSnapshot([
        { role: "user", text: "check it", at: 1 },
        { role: "assistant", text: "", steps: [{ kind: "tool", id: "c1", toolName: "bash", done: true }], meta: { completedAt: 2, durationMs: 1000, tokens: 1 } },
        { role: "system", text: "done\n\nAll green.", origin: { kind: "task-callback", taskId: "t", runId: "r1", sourceSessionId: "s-r1", state: "succeeded", ownReply: true }, at: 3 },
        { role: "assistant", text: "Verified.", meta: { completedAt: 4, durationMs: 1, tokens: 1 } },
      ], "idle", [run("r1", { targetSessionId: "s-r1", state: "succeeded", finishedAt: 2 })]);
      const [launched, reply] = pane().querySelectorAll("[data-kind='assistant']");
      expect(launched!.hidden).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
      chipRow(reply).children[0]!.onclick!();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(details()[0]!.querySelector("pre")!.textContent).toContain("pier task run"));
    });
  });

  it("previews a tool's arguments by their values: a lone key's value, else key=value; anything else its JSON", () => {
    const calls: [string, unknown][] = [
      ["bash", { command: "cd /w &&\n  npm test" }],
      ["read", { path: "src/a.ts", offset: 10, limit: 50 }],
      ["write", { path: "b.md", content: "x".repeat(500) }],
      ["echo", "plain"],
      ["noop", {}],
    ];
    for (const [i, [name, args]] of calls.entries()) activity.activityToolStart(1, `c${i}`, name, args);
    const previews = details().at(-1)!.querySelectorAll("summary").map((s) => s.children[2]!.textContent);
    expect(previews).toEqual([
      "cd /w && npm test",
      "path=src/a.ts offset=10 limit=50",
      `path=b.md content=${"x".repeat(48)}…`,
      '"plain"',
      "{}",
    ]);
  });

  describe("a topic waiting on the user", () => {
    const asks = "<open>auth — waiting on you: 60K or 80K?</open>\n60K or 80K?\n\n---\n[60K] | [80K]";
    const dotted = () => pane().querySelectorAll(".topic-tag").map((t) => t.hasAttribute("data-waiting"));
    const load = async () => {
      const topics = await import("./topics.js");
      topics.setOpenTopics([{ problem: "auth", status: "waiting on you", runs: [] }]);
      chat.renderSnapshot([
        { role: "user", text: "review auth", at: 1 },
        { role: "assistant", text: asks, meta: { completedAt: 2, durationMs: 1, tokens: 1 } },
        // A callback's turn: another reply the user said nothing to.
        { role: "system", text: "done\n\nok", at: 3, origin: { kind: "task-callback", taskId: "t", runId: "r1", sourceSessionId: null, source: { taskName: "r1" }, state: "succeeded" } },
        { role: "assistant", text: "Other.", meta: { completedAt: 4, durationMs: 1, tokens: 1 } },
      ], "idle", []);
      return { topics, withQuote: (await import("../../core/identity.js")).withQuote };
    };

    it("is dotted on its tags, which name the problem alone", async () => {
      await load();
      expect(dotted()).toEqual([true, true]);
      expect(pane().querySelectorAll(".topic-tag").map((t) => t.textContent)).toEqual(["auth", "auth"]);
    });

    it("loses the dot to a pick of its option past another reply, and a live reply does not bring it back before the items do", async () => {
      const { topics, withQuote } = await load();
      doc.querySelector(".earlier-options")!.querySelectorAll("button")[1]!.onclick!();
      const [, label, quote] = send.mock.lastCall as [string, string, { role: "assistant"; at: number; text: string }];
      // What the composer renders for a pick (composer.ts send).
      chat.appendTurn("user", withQuote(quote, label), false, 5);
      expect(dotted()).toEqual([false, false]);
      // Ends while the items on hand still say `waiting on you`: not asking again yet.
      chat.completeTurn(asks, { completedAt: 6, durationMs: 1, tokens: 1 });
      expect(dotted()).toEqual([false, false, false, false]);
      topics.setOpenTopics([{ problem: "auth", status: "waiting on you", runs: [] }]);
      expect(dotted()).toEqual([true, true, true, true]);
    });

    it("reads a quote whose words match no row as the first row of its minute", async () => {
      const { withQuote } = await load();
      chat.appendTurn("user", withQuote({ role: "assistant", at: 2, text: "words since edited away" }, "ok"), false, 5);
      expect(pane().children.filter((r) => r.dataset.kind === "user").at(-1)!.dataset.answers).toBe("auth");
      expect(dotted()).toEqual([false, false]);
    });
  });

  it("puts the topic tag first in the chip row, whichever of tag and chip came first", () => {
    chat.appendTurn("user", "go", false, 1);
    callback("r1");
    chat.completeTurn("Other.\n<topic>deploy</topic>", { completedAt: 4, durationMs: 1, tokens: 1 });
    expect(chips()).toEqual(["topic-tag", "system"]);
    expect(chipRow().children[0]!.classList.contains("mb-1.5")).toBe(false);
    expect(bubble().dataset.topic).toBe("deploy");
    // A bare tagged reply grows its chip row when a run lands after it.
    chat.appendTurn("user", "more", false, 5);
    chat.completeTurn("Later.\n<topic>docs</topic>", { completedAt: 6, durationMs: 1, tokens: 1 });
    expect(chipRow()).toBeUndefined();
    expect(bubble().children[0]!.classList.contains("mb-1.5")).toBe(true);
    activity.renderBackgroundRun(run("r2"));
    expect(chips()).toEqual(["topic-tag", "background-run"]);
    expect(chipRow().children[0]!.classList.contains("mb-1.5")).toBe(false);
    expect(parts()).toEqual(["chip-row", "chip-details", "reply-face", "md", "message-tools"]);
  });

  it("tags a reply naming no topic by the open item holding the run its callback is about", async () => {
    (await import("./topics.js")).setOpenTopics([
      { problem: "auth", status: "running", runs: [{ runId: "r2" }] },
    ]);
    chat.appendSystemInput("2 task callbacks\n\nok", { kind: "task-callback", taskId: "t", runId: "r1", sourceSessionId: null, runIds: ["r1", "r2"] });
    expect(chipRow().querySelector("[data-cause]")!.dataset.runs).toBe("r1,r2");
    chat.completeTurn("Both green.", { completedAt: 4, durationMs: 1, tokens: 1 });
    expect(bubble().dataset.topic).toBe("auth");
    expect(chips()).toEqual(["topic-tag", "system"]);
    // A reply to the user, not to the callback, stays untagged.
    chat.appendTurn("user", "thanks", false, 5);
    chat.completeTurn("Sure.", { completedAt: 6, durationMs: 1, tokens: 1 });
    expect(bubble().dataset.topic).toBeUndefined();
  });

  it("opens the bubble with its first chip and fills it with the reply; a plain reply has no chip row", () => {
    chat.appendTurn("user", "go", false, 1);
    chat.appendTurn("assistant", "Sure.", true);
    expect(kinds()).toEqual(["time", "user", "assistant"]);
    expect(chipRow()).toBeUndefined();
    callback("r1");
    expect(kinds()).toEqual(["time", "user", "assistant", "assistant"]);
    expect("pending" in bubble().dataset).toBe(true);
    activity.activityToolStart(1, "c1", "bash", {});
    activity.activityToolEnd("c1", false, "ok");
    expect(chips()).toEqual(["system", "activity"]);
    chat.completeTurn("Done.\n<topic>deploy</topic>", { completedAt: 5, durationMs: 1000, tokens: 1 });
    expect(kinds()).toEqual(["time", "user", "assistant", "assistant"]);
    expect("pending" in bubble().dataset).toBe(false);
    expect(chips()).toEqual(["topic-tag", "system", "activity"]);
    expect(parts()).toEqual(["chip-row", "chip-details", "reply-face", "md", "message-tools"]);
    expect(bubble().children.find((el) => el.classList.contains("md"))!.textContent.trim()).toBe("Done.");
    // The steps chip says the count, not an outcome; its detail is the log, closed.
    expect(stepsChip().textContent).toMatch(/^1 step · \d+s$/);
    expect(stepsChip().getAttribute("aria-expanded")).toBe("false");
    expect(details().map((d) => d.hidden)).toEqual([true, true]);
    expect(bubble().dataset.topic).toBe("deploy");
  });

  it("folds an open-items note that opens a turn behind a background-update line, then that turn's reply in a bubble of its own, live and on replay", () => {
    const note = "[Pier: <done>x</done> closed no open item. If it meant one of these, resend <done> with that key exactly; if its item is already closed, send nothing:\n- fix parser]";
    const origin: SystemInputOrigin = { kind: "open-items", turn: true };
    // Pi answers the note in the run that queued it: the first reply's end, the note, the second reply.
    chat.appendDelta("Done.\n<done>x</done>");
    chat.completeTurn("Done.\n<done>x</done>", { completedAt: 5, durationMs: 1000, tokens: 1 });
    chat.finalizeStreaming();
    chat.appendSystemInput(note, origin);
    chat.appendDelta("Fixed.");
    chat.completeTurn("Fixed.\n<done>fix parser</done>", { completedAt: 6, durationMs: 1000, tokens: 1 });
    // Written for the head: closed under its line, the spoken reply after it shown.
    expect(kinds()).toEqual(["assistant", "fold", "system", "assistant"]);
    expect(pane().children[1]!.querySelector("button")!.textContent).toBe("· 1 background update");
    expect(pane().children.map((r) => r.hidden)).toEqual([false, false, true, false]);
    expect(pane().children[2]!.textContent).toContain("<done>x</done> closed no open item.");
    expect(bubble().textContent).toContain("Fixed.");
    pane().children[1]!.querySelector("button")!.onclick?.();
    expect(pane().children[2]!.hidden).toBe(false);
    chat.resetChat();
    chat.renderSnapshot([
      { role: "assistant", text: "Done.\n<done>x</done>", meta: { completedAt: 5, durationMs: 1000, tokens: 1 } },
      { role: "system", text: note, origin, at: 5 },
      { role: "assistant", text: "Fixed.\n<done>fix parser</done>", meta: { completedAt: 6, durationMs: 1000, tokens: 1 } },
    ], "idle", []);
    expect(kinds()).toEqual(["assistant", "fold", "system", "assistant"]);
    expect(pane().children[2]!.hidden).toBe(true);
    expect(bubble().textContent).toContain("Fixed.");
  });

  it("folds an open-items note and the silent reply answering it under one line", () => {
    chat.completeTurn("Fixed it.");
    chat.appendSystemInput(`[Pier: run r1 ended; open item "fix parser" still has its old stage. Close it with <done>, or <open> it again with a stage saying waiting on you.]`, { kind: "open-items", turn: true });
    chat.completeTurn("<done>fix parser</done>\n<silent>closed</silent>");
    expect(kinds()).toEqual(["assistant", "fold", "system", "assistant"]);
    expect(pane().children[1]!.querySelector("button")!.textContent).toBe("· 2 background updates");
    expect(pane().children.map((r) => r.hidden)).toEqual([false, false, true, true]);
  });

  it("types from the turn's start, lands the reply whole with its rise, and leaves no bubble for a turn that did nothing", () => {
    chat.appendTurn("user", "go", false, 1);
    chat.startTurn();
    expect(kinds()).toEqual(["time", "user", "assistant"]);
    expect(parts()).toEqual(["reply-face", "typing"]);
    chat.appendDelta("Half a sen");
    expect(bubble().textContent).toBe("");
    // A message delivered mid-turn closes the bubble; the turn types on under it.
    chat.appendTurn("user", "steer", false, 1);
    chat.appendStatusLine("Context compacted", 1);
    expect(kinds()).toEqual(["time", "user", "user", "status", "assistant"]);
    expect(parts()).toEqual(["reply-face", "typing"]);
    chat.completeTurn("Whole.", { completedAt: 2, durationMs: 1, tokens: 1 });
    expect(parts()).toEqual(["reply-face", "md", "message-tools"]);
    expect("rise" in bubble().children.find((el) => el.classList.contains("md"))!.dataset).toBe(true);
    chat.appendTurn("user", "again", false, 3);
    chat.startTurn();
    chat.completeTurn("", { completedAt: 4, durationMs: 1, tokens: 1 });
    expect(kinds()).toEqual(["time", "user", "user", "status", "assistant", "user"]);
    // A snapshot of a running turn types too.
    chat.renderSnapshot([{ role: "user", text: "go", at: 1 }], "streaming", []);
    expect(parts()).toEqual(["reply-face", "typing"]);
  });

  it("types under the chip row while the text streams, and moves it to the log at a tool boundary", () => {
    callback("r1");
    chat.appendDelta("Looking");
    expect(parts()).toEqual(["chip-row", "chip-details", "reply-face", "typing"]);
    expect(bubble().textContent).not.toContain("Looking");
    chat.finalizeStreaming();
    activity.activityToolStart(1, "c1", "bash", {});
    activity.activityToolEnd("c1", false, "ok");
    expect(chips()).toEqual(["system", "activity"]);
    const log = details().at(-1)!;
    expect(log.querySelectorAll("[data-kind='progress']").map((r) => r.textContent)).toEqual(["Looking"]);
    chat.appendDelta("Done");
    expect(parts()).toEqual(["chip-row", "chip-details", "reply-face", "typing"]);
    chat.completeTurn("Done.", { completedAt: 5, durationMs: 1000, tokens: 1 });
    expect(stepsChip().textContent).toMatch(/^2 steps · \d+s$/);
    expect(parts()).toEqual(["chip-row", "chip-details", "reply-face", "md", "message-tools"]);
    expect(kinds()).toEqual(["assistant"]);
  });

  it("keeps chips in arrival order across a steered input, and a launched run joins the reply's bubble", () => {
    activity.activityToolStart(1, "c1", "bash", {});
    activity.activityToolEnd("c1", false, "");
    activity.renderBackgroundRun(run("r1"));
    callback("r2");
    activity.activityToolStart(2, "c2", "read", {});
    activity.activityToolEnd("c2", false, "");
    expect(kinds()).toEqual(["assistant"]);
    expect(chips()).toEqual(["activity", "background-run", "system", "activity"]);
    chat.completeTurn("Both done.");
    expect(kinds()).toEqual(["assistant"]);
    // A run launched after the reply landed joins the same row; a status update stays in place.
    activity.renderBackgroundRun(run("r3"));
    activity.renderBackgroundRun(run("r1", { state: "succeeded", finishedAt: 9 }));
    expect(chips()).toEqual(["activity", "background-run", "system", "activity", "background-run"]);
    expect(chipRow().querySelectorAll("[data-kind='background-run']").map((r) => r.dataset.state)).toEqual(["succeeded", "running"]);
    expect(details().map((d) => d.className.split(" ")[0])).toEqual(["activity-log", "system-card", "activity-log"]);
  });

  it("opens one chip's detail per bubble: another chip in its row closes, another bubble's stays", () => {
    callback("r1");
    activity.activityToolStart(1, "c1", "bash", {});
    activity.activityToolEnd("c1", false, "");
    chat.completeTurn("First.");
    const firstDetails = details();
    const [cause, steps] = chipRow().children.filter((c) => c.classList.contains("chip"));
    chat.appendTurn("user", "more", false, 1);
    callback("r3");
    const other = chipRow().children.at(-1)!;
    cause!.onclick?.();
    steps!.onclick?.();
    expect([cause, steps].map((c) => c!.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
    expect(firstDetails.map((d) => d.hidden)).toEqual([true, false]);
    other.onclick?.();
    expect([steps, other].map((c) => c!.hasAttribute("data-open"))).toEqual([true, true]);
    steps!.onclick?.();
    expect(firstDetails.map((d) => d.hidden)).toEqual([true, true]);
  });

  it("opens a run chip's session and leaves the row's open detail as it was, through a status update", () => {
    callback("r1");
    activity.renderBackgroundRun(run("r2", { targetSessionId: "s-r2" }));
    const [cause, launched] = chipRow().children.filter((c) => c.classList.contains("chip"));
    cause!.onclick?.();
    launched!.onclick?.();
    expect(select).toHaveBeenLastCalledWith("s-r2");
    activity.renderBackgroundRun(run("r2", { state: "succeeded", finishedAt: 9, targetSessionId: "s-r2" }));
    expect(launched!.dataset.state).toBe("succeeded");
    expect(cause!.getAttribute("aria-expanded")).toBe("true");
    expect(details().map((d) => d.hidden)).toEqual([false]);
  });

  it("leaves a chip-row-only bubble when a user bubble separates it from the reply", () => {
    callback("r1");
    chat.appendTurn("user", "and this", false, 1);
    chat.completeTurn("Reply.");
    expect(kinds()).toEqual(["assistant", "time", "user", "assistant"]);
    const [orphan] = pane().querySelectorAll("[data-kind='assistant']");
    expect("pending" in orphan!.dataset).toBe(false);
    expect(chips(orphan)).toEqual(["system"]);
    expect(chipRow()).toBeUndefined();
    // A run launched by a bare reply grows its chip row after the fact.
    activity.renderBackgroundRun(run("r2"));
    expect(kinds()).toEqual(["assistant", "time", "user", "assistant"]);
    expect(chips()).toEqual(["background-run"]);
  });

  it("puts a goal's step in its goal's bubble, never on the reply its loop happened to run under", () => {
    const names = (b: FakeElement) => b.querySelectorAll("[data-kind='background-run']").map((c) => c.textContent);
    chat.appendTurn("user", "build it", false, 1);
    activity.activityToolStart(1, "c1", "bash", {});
    activity.activityToolEnd("c1", false, "");
    activity.renderBackgroundRun(run("root", { goalId: "g1" }));
    chat.completeTurn("Launched.");
    const launched = bubble();
    chat.appendTurn("user", "and the report?", false, 2);
    callback("other");
    activity.renderBackgroundRun(run("review", { goalId: "g1", byPier: true }));
    // A step whose goal is not on screen: a closed bubble of its own, above the turn in flight.
    activity.renderBackgroundRun(run("lost", { goalId: "g2", byPier: true }));
    chat.completeTurn("Report.");
    expect(names(launched)).toEqual(["root", "review"]);
    expect(launched.children.find((el) => el.classList.contains("chip-details"))!.children).toHaveLength(1);
    expect(chips()).toEqual(["system"]);
    const lone = pane().querySelectorAll("[data-kind='assistant']").at(-2)!;
    expect(names(lone)).toEqual(["lost"]);
    expect("pending" in lone.dataset).toBe(false);
    expect(bubble().children.find((el) => el.classList.contains("md"))!.textContent.trim()).toBe("Report.");
  });

  it("leaves a goal's step out of the turn that finished after it was queued, on a reload", () => {
    const meta = (completedAt: number) => ({ completedAt, durationMs: 1, tokens: 1 });
    chat.renderSnapshot([
      { role: "user", text: "build it", at: 1 },
      { role: "assistant", text: "Launched.", steps, meta: meta(2) },
      { role: "user", text: "and the report?", at: 3 },
      { role: "assistant", text: "Report.", steps, meta: meta(10) },
    ], "idle", [run("root", { goalId: "g1", queuedAt: 1 }), run("review", { goalId: "g1", byPier: true, queuedAt: 5 })]);
    const [first, second] = pane().querySelectorAll("[data-kind='assistant']");
    expect(chips(first)).toEqual(["activity", "background-run", "background-run"]);
    expect(chips(second)).toEqual(["activity"]);
  });

  it("puts a lead's milestone resume with the lead's run, never on the silent reply at the tail", () => {
    const names = (b: FakeElement) => b.querySelectorAll("[data-kind='background-run']").map((c) => c.textContent);
    chat.appendTurn("user", "optimize the prompts", false, 1);
    activity.renderBackgroundRun(run("lead", { taskId: "prompts" }));
    chat.completeTurn("<silent>dispatched</silent>\n<open>prompts — lead running</open>");
    const launched = bubble();
    chat.appendTurn("user", "fix twitter search", false, 2);
    activity.renderBackgroundRun(run("twitter", { taskId: "twitter" }));
    chat.completeTurn("<silent>dispatched</silent>\n<open>twitter — worker running</open>");
    const tail = bubble();
    // No turn in flight: the resume the lead's wave triggered lands while the tail is another topic's.
    activity.renderBackgroundRun(run("milestone", { taskId: "prompts", byPier: true, state: "succeeded", finishedAt: 9 }));
    expect(names(launched)).toEqual(["lead", "milestone"]);
    expect(names(tail)).toEqual(["twitter"]);
    // Its callback and the reply to it are a bubble of their own, below.
    callback("milestone");
    chat.completeTurn("<silent>milestone</silent>\n<open>prompts — integrated</open>");
    expect(chips()).toEqual(["topic-tag", "system"]);
    expect(names(tail)).toEqual(["twitter"]);
  });

  it("places a lead's milestone resume with the lead's run on a reload, not on the reply above its callback", () => {
    const meta = (completedAt: number) => ({ completedAt, durationMs: 1, tokens: 1 });
    chat.renderSnapshot([
      { role: "user", text: "optimize the prompts", at: 1 },
      { role: "assistant", text: "<silent>dispatched</silent>", steps, meta: meta(2) },
      { role: "user", text: "fix twitter search", at: 3 },
      { role: "assistant", text: "<silent>dispatched</silent>", steps, meta: meta(4) },
      { role: "system", text: "done\n\nok", origin: { kind: "task-callback", taskId: "prompts", runId: "milestone", sourceSessionId: null, runIds: ["milestone"] }, at: 8 },
      { role: "assistant", text: "<silent>milestone</silent>", meta: meta(9) },
    ], "idle", [
      run("lead", { taskId: "prompts", queuedAt: 1 }),
      run("twitter", { taskId: "twitter", queuedAt: 3 }),
      run("milestone", { taskId: "prompts", byPier: true, queuedAt: 6 }),
    ]);
    const [first, second] = pane().querySelectorAll("[data-kind='assistant']");
    expect(first!.querySelectorAll("[data-kind='background-run']").map((c) => c.textContent)).toEqual(["lead", "milestone"]);
    expect(second!.querySelectorAll("[data-kind='background-run']").map((c) => c.textContent)).toEqual(["twitter"]);
  });

  it("shows angle brackets in a reply as written, in text and in code, and never as markup", () => {
    chat.completeTurn("弹出\"取消 / Delete <slug>\"，`Delete <slug>` <img src=x onerror=alert(1)>\n\n<script>alert(1)</script>");
    const md = bubble().querySelector(".md")!;
    expect(md.querySelector("code")!.textContent).toBe("Delete <slug>");
    expect(md.textContent).toContain("弹出\"取消 / Delete <slug>\"，Delete <slug> <img src=x onerror=alert(1)>");
    expect(md.textContent).toContain("<script>alert(1)</script>");
    expect(md.querySelectorAll("img, script, slug")).toHaveLength(0);
  });

  it("carries the chip row on a silent, an interrupted and a failed turn's own material", () => {
    callback("r1");
    chat.completeTurn("<silent>nothing to add</silent>");
    expect(chips()).toEqual(["system"]);
    expect(bubble().textContent).toContain("Stayed silent — nothing to add");
    activity.activityToolStart(1, "c1", "bash", {});
    chat.interruptTurn();
    expect(kinds()).toEqual(["fold", "assistant", "assistant"]);
    expect(chips()).toEqual(["activity"]);
    expect(stepsChip().textContent).toMatch(/^interrupted · 1 step/);
    expect(stepsChip().children[0]!.classList.contains("text-amber-700")).toBe(true);
    // A turn that ends on a failure: the turn-end carries it, then the error row is its result.
    activity.activityToolStart(2, "c2", "bash", {});
    activity.activityToolEnd("c2", true, "boom");
    chat.completeTurn("", undefined, "provider 529");
    expect("pending" in bubble().dataset).toBe(true);
    chat.appendTurn("error", "provider 529");
    expect(kinds()).toEqual(["fold", "assistant", "assistant", "error"]);
    expect(chips()).toEqual(["activity"]);
    expect(stepsChip().textContent).toMatch(/^failed · 1 step/);
    expect(stepsChip().children[0]!.classList.contains("text-red-600")).toBe(true);
    // Nothing pending: a turn that ends with nothing draws nothing.
    chat.completeTurn(undefined);
    expect(kinds()).toEqual(["fold", "assistant", "assistant", "error"]);
    // A chat command's answer is Pier's, never a turn's.
    chat.appendSystemInput("ok", { kind: "chat-command", command: "new" });
    chat.completeTurn("Hi.");
    expect(kinds()).toEqual(["fold", "assistant", "assistant", "error", "system", "assistant"]);
    expect(chipRow()).toBeUndefined();
  });

  it("draws a turn Pier's stop cut as a grey restarted chip, keeping its text, never a red failure", () => {
    const steps = [{ kind: "tool" as const, id: "c1", toolName: "bash", args: {}, done: false }];
    const meta = { completedAt: 5000, durationMs: 5000, tokens: 1 };
    const restart = { kind: "restart" as const, at: 6000, downMs: 500 };
    chat.renderSnapshot([
      { role: "user", text: "go", at: 1 },
      { role: "assistant", text: "", cut: "restart", steps, meta },
      { role: "system", text: "continue", origin: restart, at: 6000 },
      { role: "assistant", text: "Half an answer", cut: "restart", steps, meta },
      { role: "system", text: "continue", origin: restart, at: 7000 },
      { role: "assistant", text: "", cut: "restart", meta },
      { role: "system", text: "continue", origin: restart, at: 8000 },
    ], "idle", []);
    expect(kinds()).not.toContain("error");
    const cut = pane().querySelectorAll("[data-kind='activity']");
    // Cut before any step: the chip alone says it, with no step count.
    expect([...cut].map((c) => c.textContent)).toEqual(["restarted \u00b7 1 step \u00b7 5s", "restarted \u00b7 1 step \u00b7 5s", "restarted \u00b7 5s"]);
    for (const chip of cut) {
      expect(chip.dataset.status).toBe("restarted");
      expect(chip.classList.contains("text-neutral-500")).toBe(true);
      expect(chip.querySelector("svg")).toBeTruthy(); // a glyph, which a plain done chip has not
    }
    // With steps the chip discloses its log; with none it is not a disclosure at all.
    expect([...cut].map((c) => c.getAttribute("aria-expanded"))).toEqual(["false", "false", null]);
    expect(pane().querySelectorAll(".activity-log")).toHaveLength(2);
    // No text: the chip row is the bubble's whole content; with text, the text stays.
    const [empty, partial, bare] = pane().querySelectorAll("[data-kind='assistant']");
    expect(chips(empty)).toEqual(["activity"]);
    expect(chips(bare)).toEqual(["system", "activity"]); // the restart input is its cause
    for (const bubble of [empty, bare]) {
      expect(bubble!.querySelector(".md, .typing")).toBeNull();
      expect("pending" in bubble!.dataset).toBe(false);
    }
    expect(partial!.textContent).toContain("Half an answer");
  });

  it("folds consecutive silent replies under one closed grey line that its click opens and closes", () => {
    chat.renderSnapshot([
      { role: "user", text: "go", at: 1 },
      { role: "assistant", text: "<silent>progress: dispatched</silent>" },
      { role: "assistant", text: "<silent>progress: sent back</silent>" },
      { role: "assistant", text: "Done." },
    ], "idle", []);
    expect(kinds()).toEqual(["time", "user", "fold", "assistant", "assistant", "assistant"]);
    const rows = pane().children;
    const fold = rows[2]!.querySelector("button")!;
    expect(fold.textContent).toBe("· 2 background updates");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(rows.map((r) => r.hidden)).toEqual([false, false, false, true, true, false]);
    // The final reply follows the line, not the hidden bubble it was grouped with.
    expect("grouped" in rows[5]!.dataset).toBe(false);
    fold.onclick?.();
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(rows[3]!.hidden || rows[4]!.hidden).toBe(false);
    expect(rows[3]!.textContent).toContain("Stayed silent — progress: dispatched");
    fold.onclick?.();
    expect(rows[3]!.hidden && rows[4]!.hidden).toBe(true);
  });

  it("grows a fold live and keeps it closed after the final reply", () => {
    chat.completeTurn("Started.");
    chat.completeTurn("<silent>one</silent>");
    const fold = () => pane().querySelector("[data-kind='fold']")!.querySelector("button")!;
    expect(kinds()).toEqual(["assistant", "fold", "assistant"]);
    expect(fold().textContent).toBe("· 1 background update");
    chat.completeTurn("<silent>two</silent>\n<topic>t</topic>");
    expect(kinds()).toEqual(["assistant", "fold", "assistant", "assistant"]);
    expect(fold().textContent).toBe("· 2 background updates");
    chat.completeTurn("All done.\n<topic>t</topic>");
    expect(fold().getAttribute("aria-expanded")).toBe("false");
    expect(pane().children.map((r) => r.hidden)).toEqual([false, false, true, true, false]);
    expect(chat.revealTopic("t")).toBe(true); // the newest reply of the topic: the final one, already shown
    expect(fold().getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves a silent reply out of the fold while a cause of it failed or was cut short", () => {
    chat.renderSnapshot([
      { role: "assistant", text: "<silent>one</silent>" },
      { role: "system", text: "x\n\nboom", origin: { kind: "task-callback", taskId: "t", runId: "r1", sourceSessionId: null, state: "failed" } },
      { role: "assistant", text: "<silent>saw the failure</silent>" },
      { role: "system", text: "x\n\ncut", origin: { kind: "task-callback", taskId: "t", runId: "r2", sourceSessionId: null, state: "interrupted" } },
      { role: "assistant", text: "<silent>saw the cut</silent>" },
      { role: "assistant", text: "<silent>two</silent>" },
    ], "idle", []);
    expect(kinds()).toEqual(["fold", "assistant", "assistant", "assistant", "fold", "assistant"]);
    expect(pane().children.map((r) => r.hidden)).toEqual([false, true, false, false, false, true]);
    expect(pane().children[2]!.textContent).toContain("Stayed silent — saw the failure");
    expect(pane().children[4]!.querySelector("button")!.textContent).toBe("· 1 background update");
  });

  it("lets a folded reply go while a run it launched is in flight, and folds it again at the next reply", () => {
    chat.completeTurn("<silent>launched</silent>");
    expect(kinds()).toEqual(["fold", "assistant"]);
    activity.renderBackgroundRun(run("r1"));
    expect(kinds()).toEqual(["assistant"]);
    expect(bubble().hidden).toBe(false);
    expect(chips()).toEqual(["background-run"]);
    activity.renderBackgroundRun(run("r1", { state: "succeeded", finishedAt: 2 }));
    chat.completeTurn("<silent>it finished</silent>");
    expect(kinds()).toEqual(["fold", "assistant", "assistant"]);
    expect(pane().children[0]!.querySelector("button")!.textContent).toBe("· 2 background updates");
  });

  describe("a turn that answered a cause and said nothing", () => {
    const work = (id: string) => {
      activity.activityToolStart(Date.now(), id, "bash", { command: "pier task run" });
      activity.activityToolEnd(id, false, "queued");
    };

    it("folds as a silent reply once its run settled; a user's turn with no body stands", () => {
      chat.appendTurn("user", "go", false, 1);
      work("c0");
      chat.completeTurn("");
      expect("silent" in bubble().dataset).toBe(false);
      callback("r1");
      work("c1");
      activity.renderBackgroundRun(run("r2"));
      chat.completeTurn("");
      const quiet = bubble();
      expect("silent" in quiet.dataset).toBe(true);
      expect(quiet.hidden).toBe(false); // its run is in flight
      activity.renderBackgroundRun(run("r2", { state: "succeeded", finishedAt: 2 }));
      callback("r2");
      chat.completeTurn("Verified.");
      expect(kinds()).toEqual(["time", "user", "assistant", "fold", "assistant", "assistant"]);
      expect(quiet.hidden).toBe(true);
      expect(pane().querySelector("[data-kind='fold']")!.querySelector("button")!.textContent).toBe("· 1 background update");
    });

    it("folds on a reload too, a cut one aside", () => {
      const cb = (runId: string) => ({ role: "system" as const, text: "done\n\nok", origin: { kind: "task-callback" as const, taskId: "t", runId, sourceSessionId: null, state: "succeeded" as const } });
      chat.renderSnapshot([
        cb("r1"),
        { role: "assistant", text: "", steps, meta: { completedAt: 2, durationMs: 1000, tokens: 1 } },
        cb("r2"),
        { role: "assistant", text: "", steps, cut: "restart" },
        cb("r3"),
        { role: "assistant", text: "Verified.", meta: { completedAt: 4, durationMs: 1, tokens: 1 } },
      ], "idle", []);
      expect(kinds()).toEqual(["fold", "assistant", "assistant", "assistant"]);
      expect(pane().children.map((r) => r.hidden)).toEqual([false, true, false, false]);
    });
  });

  it("never groups a reply, streaming or final, with the folded reply above it", () => {
    chat.completeTurn("Started.");
    chat.completeTurn("<silent>quiet</silent>");
    chat.appendDelta("Here it");
    const tail = () => pane().children.at(-1)!;
    expect("grouped" in tail().dataset).toBe(false);
    chat.completeTurn("Here it is.");
    expect(kinds()).toEqual(["assistant", "fold", "assistant", "assistant"]);
    expect("grouped" in tail().dataset).toBe(false);
  });

  it("leaves an error reported mid-flight a bare row, never the turn's result", () => {
    callback("r1");
    activity.activityToolStart(1, "c1", "bash", {});
    chat.appendTurn("error", "notify slack failed");
    // The row goes above the turn's bubble, which stays pending for its result.
    expect(kinds()).toEqual(["error", "assistant"]);
    expect(chipRow(pane().children[0]!)).toBeUndefined();
    activity.activityToolEnd("c1", false, "ok");
    // In the gap after a tool answered, before the next step, the turn is still on.
    chat.appendTurn("error", "notify slack failed again");
    activity.activityToolStart(2, "c2", "bash", {});
    activity.activityToolEnd("c2", false, "ok");
    activity.activityThinking(3, "hm");
    chat.appendTurn("error", "session title: no auth");
    chat.appendDelta("Still");
    chat.appendTurn("error", "notify lark failed");
    expect(kinds()).toEqual(["error", "error", "error", "error", "assistant"]);
    chat.completeTurn("Done.");
    expect(kinds()).toEqual(["error", "error", "error", "error", "assistant"]);
    // One group, all of it: no error split the steps.
    expect(chips(pane().children[4]!)).toEqual(["system", "activity"]);
    expect(stepsChip().textContent).toMatch(/^3 steps/);
    expect(stepsChip().dataset.status).toBe("done");
    expect(pane().children[4]!.textContent).toContain("Done.");
  });

  it("builds the same bubbles from a snapshot as the live stream drew", () => {
    const shape = () => pane().children.map((r) => [r.dataset.kind, r.dataset.topic, chips(r), r.querySelector("[data-kind='activity']")?.dataset.status]);
    chat.appendTurn("user", "go", false, 1);
    chat.appendSystemInput("done\n\nok", { kind: "task-callback", taskId: "t", runId: "r0", sourceSessionId: null, source: { taskName: "r0" }, state: "succeeded" });
    activity.activityToolStart(1, "c1", "bash", {});
    activity.activityToolEnd("c1", false, "");
    activity.renderBackgroundRun(run("r1"));
    chat.completeTurn("Launched.\n<topic>deploy</topic>", { completedAt: 5, durationMs: 1000, tokens: 1 });
    activity.activityToolStart(6, "c2", "bash", {});
    chat.interruptTurn();
    activity.activityToolStart(7, "c3", "bash", {});
    activity.activityToolEnd("c3", false, "");
    chat.completeTurn("", undefined, "overloaded");
    chat.appendTurn("error", "overloaded");
    // Failed with a tool still owed: the failure names the group, not the cut.
    activity.activityToolStart(8, "c4", "bash", {});
    chat.completeTurn("", undefined, "overloaded");
    chat.appendTurn("error", "overloaded");
    const live = shape();
    expect(live).toEqual([
      ["time", undefined, [], undefined], ["user", "deploy", [], undefined],
      ["assistant", "deploy", ["topic-tag", "system", "activity", "background-run"], "done"],
      ["assistant", undefined, ["activity"], "interrupted"],
      ["error", undefined, ["activity"], "failed"],
      ["error", undefined, ["activity"], "failed"],
    ]);
    chat.resetChat();
    chat.renderSnapshot([
      { role: "user", text: "go", at: 1 },
      { role: "system", text: "done\n\nok", origin: { kind: "task-callback", taskId: "t", runId: "r0", sourceSessionId: null, source: { taskName: "r0" }, state: "succeeded" } },
      { role: "assistant", text: "Launched.\n<topic>deploy</topic>", steps, meta: { completedAt: 5, durationMs: 1000, tokens: 1 } },
      { role: "assistant", text: "", steps: [{ kind: "tool", id: "c2", toolName: "bash", args: {}, done: false }] },
      { role: "assistant", text: "", error: "overloaded", steps: [{ kind: "tool", id: "c3", toolName: "bash", args: {}, done: true }] },
      { role: "assistant", text: "", error: "overloaded", steps: [{ kind: "tool", id: "c4", toolName: "bash", args: {}, done: false }] },
    ], "idle", [run("r1")]);
    expect(shape()).toEqual(live);
    expect(pane().querySelectorAll("[data-enter]")).toEqual([]); // history replay does not animate
  });

  it("counts what an edit drops by messages, not bubbles: a cause chip is one, a bubble of chips alone none", () => {
    const user = chat.appendTurn("user", "go", false, 1).parentElement!;
    callback("r1");
    chat.appendTurn("user", "and this", false, 2);
    callback("r2");
    chat.completeTurn("Done.");
    activity.renderBackgroundRun(run("r3"));
    // r1's chip-only bubble, the second user row, r2 and the reply: four messages.
    fake(user.querySelector(".message-tools")!.querySelector("button")).onclick!();
    expect(user.textContent).toContain("sending drops the 4 messages after this one");
  });

  it("sends a picked next step as a reply to the bubble that offered it", () => {
    chat.appendTurn("user", "go", false, 1);
    chat.completeTurn("Done.\n\n---\n[Ship it] | [Wait]", { completedAt: 2, durationMs: 1, tokens: 1 });
    const buttons = bubble().querySelectorAll("button").filter((b) => b.textContent === "Ship it");
    buttons[0]!.onclick?.();
    expect(send).toHaveBeenCalledWith("auto", "Ship it", { role: "assistant", at: 2, text: "Done.\n\n---\n[Ship it] | [Wait]" });
  });

  it("draws a replayed log on its first open, as the live stream left it", () => {
    const log = () => details()[0]!;
    const rows = () => log().children.map((r) => [r.dataset.kind, r.dataset.state, r.textContent]);
    chat.appendTurn("user", "go", false, 1);
    activity.activityThinking(1, "weighing it\n");
    activity.activityThinking(1, "the plan");
    activity.activityToolStart(1, "c1", "bash", { cmd: "ls" });
    activity.activityToolEnd("c1", true, "boom");
    activity.activityProgress(1, "Looking");
    activity.activityToolStart(1, "c2", "read", { path: "a" });
    chat.completeTurn("Done.", { completedAt: 5, durationMs: 1000, tokens: 1 });
    const live = [rows(), stepsChip().dataset.status];
    chat.resetChat();
    chat.renderSnapshot([
      { role: "user", text: "go", at: 1 },
      { role: "assistant", text: "Done.", meta: { completedAt: 5, durationMs: 1000, tokens: 1 }, steps: [
        { kind: "thinking", text: "weighing it\n" },
        { kind: "thinking", text: "the plan" },
        { kind: "tool", id: "c1", toolName: "bash", args: { cmd: "ls" }, done: true, isError: true, output: "boom" },
        { kind: "progress", text: "Looking" },
        { kind: "tool", id: "c2", toolName: "read", args: { path: "a" }, done: false },
      ] },
    ], "idle", []);
    expect(stepsChip().textContent).toMatch(/^interrupted · 4 steps/);
    expect(log().children).toEqual([]);
    stepsChip().onclick?.();
    expect([rows(), stepsChip().dataset.status]).toEqual(live);
    stepsChip().onclick?.();
    stepsChip().onclick?.();
    expect(log().children).toHaveLength(4);
  });

  // The label is a long line's tail: it starts on a word, except in CJK, which has no spaces to start on.
  it("starts a thinking label's tail at a word, and CJK at a character", () => {
    const label = (text: string): string | null => {
      chat.resetChat();
      chat.appendTurn("user", "go", false, 1);
      activity.activityThinking(1, text);
      chat.completeTurn("Done.", { completedAt: 2, durationMs: 1, tokens: 1 });
      return details()[0]!.children[0]!.querySelector("summary")!.lastElementChild!.textContent;
    };
    const english = "I could ask the user, but the answer is in the repo; the other one is further. So I'll rely on the docs I already have open here, and the plan they laid out for me.";
    expect(english.slice(-90)).toMatch(/^her\. So /); // the cut the review saw, mid-word
    expect(label(english)).toBe("…" + english.slice(english.indexOf("So I'll")));
    const cjk = "先读仓库里的设计文档".repeat(10);
    expect(label(cjk)).toBe("…" + cjk.slice(-90));
  });

  it("opens each chip on its own click only; a replayed log fetches its detail on the first", async () => {
    const fetch = vi.fn(async () => Response.json({ steps: [{ kind: "tool", id: "c1", toolName: "bash", args: { cmd: "ls" }, done: true }] }));
    vi.stubGlobal("fetch", fetch);
    chat.renderSnapshot([
      { role: "user", text: "go", at: 1 },
      { role: "assistant", text: "Done.", steps: [{ kind: "tool", id: "c1", toolName: "bash", done: true }], meta: { completedAt: 2, durationMs: 1, tokens: 1 } },
      { role: "user", text: "again", at: 3 },
      { role: "assistant", text: "Done.", steps, meta: { completedAt: 4, durationMs: 1, tokens: 1 } },
    ], "idle", []);
    const [lazy, held] = pane().querySelectorAll("[data-kind='activity']");
    expect([lazy!.getAttribute("aria-expanded"), held!.getAttribute("aria-expanded")]).toEqual(["false", "false"]);
    expect("lazy" in lazy!.dataset).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    held!.onclick?.();
    expect(held!.getAttribute("aria-expanded")).toBe("true");
    expect(fetch).not.toHaveBeenCalled();
    // Tool rows inside the log stay per row: opening every output would fetch every output.
    expect(details().at(-1)!.querySelector("details")!.open).toBe(false);
    lazy!.onclick?.();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect("lazy" in lazy!.dataset).toBe(false));
    lazy!.onclick?.();
    lazy!.onclick?.();
    expect(fetch).toHaveBeenCalledOnce();
  });
});

// Exercise the real orchestrator with deferred HTTP and EventSource delivery;
// surface renderers are spies while icons and error
// reporting run on index.html's body, so no browser, Pi session or network is needed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatTurn } from "../../core/types.js";
import { fake, FakeElement, installPage } from "./dom.testkit.js";

const h = vi.hoisted(() => ({
  drawer: null as unknown as Parameters<typeof import("./drawer.js").initDrawer>[0],
  header: null as unknown as Parameters<typeof import("./session-header.js").initHeader>[0],
  composer: null as unknown as Parameters<typeof import("./composer.js").initComposer>[0],
  views: null as unknown as Parameters<typeof import("./views.js").initViews>[0],
  history: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  itemTurns: vi.fn<(url: string) => Promise<Response>>(),
  itemFilter: vi.fn(),
  renderItem: vi.fn(),
  itemMissing: vi.fn(),
  renderSnapshot: vi.fn(),
  appendTurn: vi.fn(),
  startTurn: vi.fn(),
  streamDied: vi.fn(),
  matchVersion: vi.fn(async () => {}),
  setSkills: vi.fn(),
  appendDivider: vi.fn(),
  appendPager: vi.fn(),
  paneListen: vi.fn<(name: string, fn: () => void) => void>(),
  pane: { scrollHeight: 0, scrollTop: 0 },
  keepScroll: vi.fn(),
  resetChat: vi.fn(),
  revealTopic: vi.fn(() => true),
  content: [] as string[],
  isIOS: vi.fn(() => false),
  openCharter: vi.fn(),
  charterSaved: (_id: string, _head: boolean): void => {},
}));
vi.mock("./charter.js", () => ({ openCharter: h.openCharter, onCharterSaved: (fn: typeof h.charterSaved) => { h.charterSaved = fn; } }));
vi.mock("./auth.js", () => ({ bundleVersion: "test", guardFetch: vi.fn(), matchVersion: h.matchVersion, streamDied: h.streamDied }));
vi.mock("./chat.js", () => ({
  appendDivider: h.appendDivider, appendPager: h.appendPager,
  turnsPane: Object.assign(h.pane, { addEventListener: h.paneListen }), keepScroll: h.keepScroll,
  appendDelta: vi.fn(), appendSystemInput: vi.fn(), appendTurn: h.appendTurn,
  appendStatusLine: (text: string) => { h.content.push(text); }, setReplyFace: vi.fn(), startTurn: h.startTurn,
  chatLoading: vi.fn(), completeTurn: vi.fn(), finalizeStreaming: vi.fn(),
  initChat: vi.fn(), interruptTurn: vi.fn(), renderSnapshot: h.renderSnapshot, revealTopic: h.revealTopic,
  resetChat: () => { h.content = []; h.resetChat(); }, scrollBottom: vi.fn(),
}));
vi.mock("./composer.js", () => ({
  clearOptimistic: vi.fn(), dropParked: vi.fn(), dropStaged: vi.fn(), focusInput: vi.fn(),
  initComposer: (deps: typeof h.composer) => { h.composer = deps; },
  markOptimisticUser: vi.fn(), reconcileOptimisticUser: vi.fn(() => false),
  renderQueue: vi.fn(), restoreDraft: vi.fn(), saveDraft: vi.fn(), send: vi.fn(), setQuote: vi.fn(), setSkills: h.setSkills, updateComposer: vi.fn(),
}));
vi.mock("./voice-input.js", () => ({ cancelVoice: vi.fn(), endVoice: vi.fn() }));
vi.mock("./notifications.js", () => ({ initPush: vi.fn(), isIOS: h.isIOS }));
vi.mock("./session-header.js", () => ({
  initHeader: (deps: typeof h.header) => { h.header = deps; }, noteTurnMeta: vi.fn(), renderHeader: vi.fn(), resetHeaderState: vi.fn(),
  setHeaderState: vi.fn(),
}));
vi.mock("./theme.js", () => ({ initTheme: vi.fn() }));
vi.mock("./item-view.js", () => ({
  itemMissing: h.itemMissing, renderItem: h.renderItem,
  itemTurnsUrl: (problem: string, chain: string) => `/api/continuous/items/${chain}/${encodeURIComponent(problem)}/turns`,
}));
vi.mock("./version.js", () => ({ initVersion: vi.fn() }));
vi.mock("./drawer.js", () => ({
  initDrawer: (deps: typeof h.drawer) => { h.drawer = deps; }, renderDrawer: vi.fn(),
}));
vi.mock("./turn-activity.js", () => ({
  activityThinking: vi.fn(), activityToolEnd: vi.fn(), activityToolStart: vi.fn(),
  renderBackgroundRun: vi.fn(),
}));
vi.mock("./views.js", () => ({
  // The router's one call main.ts relies on here: a bare address opens the conversation (views.test.ts covers the rest).
  applyRoute: vi.fn(() => { if (typeof location !== "undefined" && !location.hash) h.views.openChain(null, null); }),
  initViews: (deps: typeof h.views) => { h.views = deps; }, isChatVisible: vi.fn(() => true),
  setConversationHash: vi.fn(), setItemHash: vi.fn(), setSessionHash: vi.fn(), showChat: vi.fn(),
  showConsole: vi.fn(), showFiles: vi.fn(),
  toggleFiles: vi.fn(),
}));

class Stream extends EventTarget {
  static all: Stream[] = [];
  static readonly CLOSED = 2;
  readyState = 1;
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) { super(); Stream.all.push(this); }
  close(): void { this.closed = true; this.readyState = Stream.CLOSED; }
  reset(): void { this.dispatchEvent(new Event("reset")); }
  message(seq: number, text: string, id = "a"): void {
    this.onmessage?.({ data: JSON.stringify({ sessionId: id, seq, ts: 1, type: "user-message", text }) });
  }
}

function deferred<T = Response>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const snapshot = (text: string, lastSeq = 0, epoch = "new") => Response.json({
  turns: [{ role: "user", text }], lastSeq, epoch, model: null, state: "idle",
  context: null, thinkingLevel: "medium", queue: { steering: [], followUp: [], parked: [] }, backgroundRuns: [], skills: [],
});
const latest = () => Stream.all.at(-1)!;
/** A read of the chain's sessions, named or not. */
const chainUrl = (url: string) => /^\/api\/continuous(\?|$)/.test(url);
/** `GET /api/chains`: the one chain. */
const chainList = () => Response.json({ chains: [{ id: "c1", name: "main", createdAt: 1, unread: false, waiting: 0, accent: "indigo" }], accents: {} });
const settled = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const saidSaved = "charter saved · applies from the next session — /new starts one";

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  Stream.all = [];
  h.content = [];
  h.history.mockReset().mockImplementation(() => Promise.resolve(snapshot("loaded")));
  h.revealTopic.mockReset().mockReturnValue(true);
  h.renderSnapshot.mockImplementation((turns: ChatTurn[]) => { h.content.push(...turns.flatMap((t) => t.text ? [t.text] : [])); });
  // The row's body, in a row of its own in a pane: the empty pane puts its bot over the row and its Charter… after the body.
  h.appendTurn.mockImplementation((_role: string, text: string) => {
    h.content.push(text);
    const row = document.createElement("div");
    document.createElement("div").append(row);
    row.append(document.createElement("div"));
    return row.firstElementChild;
  });
  vi.stubGlobal("EventSource", Stream);
  Object.assign(installPage(), { hidden: true, visibilityState: "hidden", hasFocus: () => false });
  // Listed oldest first, with `modified` the other way round: the client orders by birth.
  const rows = ["a", "b"].map((id, i) => ({ id, cwd: "/test", createdAt: 1 + i, modified: 9 - i, state: "idle" }));
  const fetcher = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith("/history")) return h.history(url);
    if (chainUrl(url)) return Promise.resolve(Response.json({ chainId: "c1", chain: [], rotateAt: 60_000 }));
    if (url === "/api/chains") return Promise.resolve(chainList());
    if (url === "/api/continuous/open") return Promise.resolve(Response.json({ items: [], unlisted: [] }));
    const one = /^\/api\/sessions\/([^/]+)$/.exec(url);
    if (one && !init?.method) {
      const id = one[1] as string;
      return Promise.resolve(id === "gone"
        ? Response.json({ error: "no session" }, { status: 404 })
        : Response.json({ id, cwd: "/run", createdAt: 2, state: "idle" }));
    }
    return Promise.resolve(Response.json(rows));
  });
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("window", { addEventListener: vi.fn(), fetch: fetcher, matchMedia: () => ({ matches: false, addEventListener: vi.fn() }) });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  await import("./main.js");
  await settled();
});
afterEach(() => vi.unstubAllGlobals());

// `modified` is deliberately ignored: ordering by it makes rows jump under the pointer.
it("orders the sessions by birth, newest first, once for every surface", () => {
  expect(h.drawer.sessions().map((s) => s.id)).toEqual(["b", "a"]);
});

// A boot read cut short — a page suspended as it loaded — routes on the retry's data, not before it.
it("routes at boot only once a read cut short has been retried", async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const base = vi.mocked(fetch).getMockImplementation()!;
    let cut = 1;
    vi.mocked(fetch).mockImplementation((url, init) => url === "/api/sessions" && cut-- > 0
      ? Promise.reject(new DOMException("Fetch is aborted", "AbortError"))
      : base(url, init));
    const views = vi.mocked(await import("./views.js"));
    views.applyRoute.mockClear();
    await import("./main.js");
    await settled();
    expect(views.applyRoute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(views.applyRoute).toHaveBeenCalledOnce();
    expect(h.drawer.sessions().map((s) => s.id)).toEqual(["b", "a"]);
  } finally {
    vi.useRealTimers();
  }
});

describe("session loads", () => {
  it("hands the snapshot's skills to the composer, and clears them with the pane", async () => {
    const skills = [{ name: "pier-tasks", description: "Delegate." }];
    h.history.mockResolvedValueOnce(Response.json({ ...await snapshot("loaded").json(), skills }));
    h.views.select("a");
    expect(h.setSkills).toHaveBeenLastCalledWith([]);
    await settled();
    expect(h.setSkills).toHaveBeenLastCalledWith(skills);
  });

  // Opened from a run card's session chip: a task run's own session is never a row, and
  // the header would otherwise have nothing to name or to open its info panel on.
  it("fetches the summary of a selected session the listing does not carry", async () => {
    h.history.mockImplementation(() => Promise.resolve(snapshot("loaded")));
    h.views.select("run-1");
    await settled();
    expect(h.header.currentSession()).toMatchObject({ id: "run-1", cwd: "/run" });
    h.views.select("a");
    await settled();
    expect(h.header.currentSession()).toMatchObject({ id: "a", cwd: "/test" });
    h.views.select("gone");
    await settled();
    expect(h.header.currentSession()).toBeUndefined();
  });

  it("reselecting during a load or on a healthy stream keeps the current generation", async () => {
    const history = deferred();
    h.history.mockReturnValueOnce(history.promise);
    h.views.select("a");
    h.views.select("a");
    expect(h.history).toHaveBeenCalledTimes(1);
    history.resolve(snapshot("loaded"));
    await settled();
    const stream = latest();
    h.views.select("a");
    stream.message(1, "live");
    expect(h.history).toHaveBeenCalledTimes(1);
    expect(h.content).toEqual(["loaded", "live"]);
    expect(stream.closed).toBe(false);
  });

  it.each(["success", "error"])("ignores stale A -> B -> A history %s after the newer stream starts", async (outcome) => {
    const first = deferred(), second = deferred(), third = deferred();
    h.history.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    h.views.select("a");
    h.views.select("b");
    h.views.select("a");
    third.resolve(snapshot("latest", 10));
    await settled();
    const stream = latest();
    stream.message(11, "live");
    first.resolve(outcome === "success" ? snapshot("stale") : Response.json({ error: "obsolete failure" }, { status: 503 }));
    second.resolve(snapshot("other session"));
    await settled();
    expect(h.content).toEqual(["latest", "live"]);
    expect(h.renderSnapshot).toHaveBeenCalledTimes(1);
    expect(latest()).toBe(stream);
    expect(stream.closed).toBe(false);
  });

  it.each(["success", "error"])("ignores an older same-session reload %s", async (outcome) => {
    h.history.mockResolvedValueOnce(snapshot("initial"));
    h.views.select("a");
    await settled();
    const older = deferred(), newer = deferred();
    h.history.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const p1 = h.composer.reload("a");
    const p2 = h.composer.reload("a");
    newer.resolve(snapshot("newer", 5));
    await p2;
    const stream = latest();
    stream.message(6, "live");
    older.resolve(outcome === "success" ? snapshot("older") : Response.json({ error: "obsolete" }, { status: 500 }));
    await p1;
    expect(h.content).toEqual(["newer", "live"]);
    expect(latest()).toBe(stream);
    expect(stream.closed).toBe(false);
  });

  it("repeated resets replace snapshots once and ignore obsolete stream callbacks", async () => {
    h.history.mockResolvedValueOnce(snapshot("old", 20, "old"));
    h.views.select("a");
    await settled();
    for (const epoch of ["new", "newer"]) {
      const previous = latest();
      const recovery = deferred();
      h.history.mockReturnValueOnce(recovery.promise);
      const calls = h.history.mock.calls.length;
      previous.reset();
      previous.reset();
      previous.message(99, "obsolete");
      previous.onerror?.();
      expect(previous.closed).toBe(true);
      expect(h.history).toHaveBeenCalledTimes(calls + 1);
      recovery.resolve(snapshot("recovered", 0, epoch));
      await settled();
      expect(latest().url).toContain(`after=${epoch}:0`);
      latest().message(1, "live");
      latest().message(1, "duplicate");
      previous.reset();
      expect(h.content).toEqual(["recovered", "live"]);
      expect(h.streamDied).not.toHaveBeenCalled();
    }
  });

  it("recovery cannot select its old session or display its failure after navigation", async () => {
    h.history.mockResolvedValueOnce(snapshot("initial"));
    h.views.select("a");
    await settled();
    const recovery = deferred();
    h.history.mockReturnValueOnce(recovery.promise).mockResolvedValueOnce(snapshot("b"));
    const old = latest();
    old.reset();
    h.views.select("b");
    await settled();
    recovery.resolve(Response.json({ error: "obsolete recovery" }, { status: 503 }));
    await settled();
    old.reset();
    expect(h.drawer.currentId()).toBe("b");
    expect(h.content).toEqual(["b"]);
    expect(h.history).toHaveBeenCalledTimes(3);
  });

  it("shows a recovery failure and allows reselecting the session to retry", async () => {
    h.history.mockResolvedValueOnce(snapshot("initial"));
    h.views.select("a");
    await settled();
    h.history.mockResolvedValueOnce(Response.json({ error: "busy snapshot" }, { status: 503 }));
    const old = latest();
    old.reset();
    await settled();
    old.message(1, "stale");
    expect(h.content).toEqual(["busy snapshot"]);
    expect(old.closed).toBe(true);
    h.history.mockResolvedValueOnce(snapshot("retried", 3));
    h.views.select("a");
    await settled();
    latest().message(4, "live");
    expect(h.content).toEqual(["retried", "live"]);
    expect(latest()).not.toBe(old);
    expect(latest().closed).toBe(false);
  });

  // A page woken before its network: the snapshot read is dropped, and the pane waits for the retry instead of saying so.
  it("reads a snapshot the network dropped again with backoff, unreported, and says so only after fifteen seconds of it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let drops = 2;
      h.history.mockImplementation(() => drops-- > 0 ? Promise.reject(new TypeError("Load failed")) : Promise.resolve(snapshot("woken")));
      h.views.select("a");
      await vi.advanceTimersByTimeAsync(2999);
      expect([h.history.mock.calls.length, h.content]).toEqual([2, []]);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.content).toEqual(["woken"]);
      expect(latest().url).toContain("/api/sessions/a/events");

      h.history.mockImplementation(() => Promise.reject(new TypeError("Load failed")));
      h.views.select("b");
      await vi.advanceTimersByTimeAsync(14_999);
      expect(h.content).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.history.mock.calls.length).toBe(3 + 5);
      expect(h.content).toEqual(["failed to load session: TypeError: Load failed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops retrying a dropped snapshot read once the pane moved on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      h.history.mockImplementationOnce(() => Promise.reject(new TypeError("Load failed")));
      h.views.select("a");
      await vi.advanceTimersByTimeAsync(0);
      h.views.select("b");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.history.mock.calls.map(([url]) => url)).toEqual(["/api/sessions/a/history", "/api/sessions/b/history"]);
      expect(h.content).toEqual(["loaded"]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** What `main.ts` registered on the window for `name`. */
  const onWindow = (name: string) => vi.mocked(window.addEventListener).mock.calls.find(([n]) => n === name)![1] as () => void;
  const comeBack = (): void => {
    Object.assign(document, { visibilityState: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it.each([["back online", () => onWindow("online")()], ["shown again", comeBack]])("reads a pane whose load failed again when %s", async (_, wake) => {
    h.history.mockResolvedValueOnce(Response.json({ error: "busy snapshot" }, { status: 503 }));
    h.views.select("a");
    await settled();
    expect(h.content).toEqual(["busy snapshot"]);
    wake();
    await settled();
    expect(h.content).toEqual(["loaded"]);
    expect(latest().url).toContain("/api/sessions/a/events");
  });

  it("reads a dropped snapshot again as soon as the network is back, not at its next retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      h.history.mockImplementationOnce(() => Promise.reject(new TypeError("Load failed")));
      h.views.select("a");
      await vi.advanceTimersByTimeAsync(0);
      expect(h.content).toEqual([]);
      onWindow("online")();
      await vi.advanceTimersByTimeAsync(0);
      expect([h.history.mock.calls.length, h.content]).toEqual([2, ["loaded"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a live pane and a load in flight alone on a wake, and reloads a stream the browser closed", async () => {
    h.views.select("a");
    await settled();
    onWindow("online")();
    await settled();
    expect(h.history).toHaveBeenCalledTimes(1);

    const pending = deferred();
    h.history.mockReturnValueOnce(pending.promise);
    latest().reset();
    onWindow("online")();
    await settled();
    expect(h.history).toHaveBeenCalledTimes(2);
    pending.resolve(snapshot("reset"));
    await settled();

    latest().close();
    onWindow("online")();
    await settled();
    expect(h.history).toHaveBeenCalledTimes(3);
    expect(latest().closed).toBe(false);
  });

  it("reopens a workspace stream the browser closed on a wake, once whatever revives it after", async () => {
    const streams = () => Stream.all.filter((s) => s.url === "/api/events");
    const [workspace] = streams() as [Stream];
    workspace.close();
    workspace.onerror?.();
    const revive = h.streamDied.mock.calls[0]![2] as () => void;
    onWindow("online")();
    revive();
    expect(streams()).toHaveLength(2);
  });

  // A switch re-reads one session, not every chain's list: only a turn's end changes that.
  it("re-lists the sessions when a turn ends, not when a load reads idle", async () => {
    const fetcher = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const lists = () => fetcher.mock.calls.filter(([url]) => url === "/api/sessions" || url === "/api/continuous/open").length;
    fetcher.mockClear();
    h.views.select("a");
    await settled();
    h.views.select("b");
    await settled();
    expect(lists()).toBe(0);

    const event = (seq: number, body: object) => latest().onmessage?.({ data: JSON.stringify({ sessionId: "b", seq, ts: 1, ...body }) });
    event(1, { type: "state", state: "idle" });
    await settled();
    expect(lists()).toBe(0);
    event(2, { type: "state", state: "streaming" });
    event(3, { type: "state", state: "idle" });
    await settled();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining(["/api/sessions", "/api/continuous/open"]));
  });

  // The stream dropped mid-turn and came back after it: the reload's snapshot is the only word of that turn's end.
  it("re-lists the sessions when a reload's snapshot ends the turn the pane showed streaming", async () => {
    const fetcher = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const lists = () => fetcher.mock.calls.filter(([url]) => url === "/api/sessions" || url === "/api/continuous/open").length;
    h.views.select("a");
    await settled();
    latest().onmessage?.({ data: JSON.stringify({ sessionId: "a", seq: 1, ts: 1, type: "state", state: "streaming" }) });
    fetcher.mockClear();
    latest().reset();
    await settled();
    expect(h.composer.sessionState()).toBe("idle");
    expect(lists()).toBe(2);

    fetcher.mockClear();
    latest().reset();
    await settled();
    expect(lists()).toBe(0);
  });

  // Pi can refuse a prompt before its turn starts (no model, no auth): the
  // error is the only event, and the optimistic streaming must not outlive it.
  it("clears the optimistic streaming state on an error with no turn open", async () => {
    h.history.mockResolvedValueOnce(snapshot("loaded"));
    h.views.select("a");
    await settled();
    h.composer.setState("streaming");
    const event = (seq: number, body: object) => latest().onmessage?.({ data: JSON.stringify({ sessionId: "a", seq, ts: 1, ...body }) });
    event(1, { type: "error", message: "no model" });
    expect(h.composer.sessionState()).toBe("idle");

    // Inside a turn the error is part of it; the turn's own state events settle it.
    h.composer.setState("streaming");
    event(2, { type: "state", state: "streaming" });
    event(3, { type: "turn-start" });
    event(4, { type: "error", message: "tool failed" });
    expect(h.composer.sessionState()).toBe("streaming");

    // Between two turns of one run (a drained follow-up) no turn is open, but
    // the server said streaming: an error there takes nothing back.
    event(5, { type: "turn-end", text: "done" });
    event(6, { type: "error", message: "session title: no auth" });
    expect(h.composer.sessionState()).toBe("streaming");
  });

  it("types from the turn's start", async () => {
    h.history.mockResolvedValueOnce(snapshot("loaded"));
    h.views.select("a");
    await settled();
    h.startTurn.mockClear();
    const event = (seq: number, body: object) => latest().onmessage?.({ data: JSON.stringify({ sessionId: "a", seq, ts: 1, ...body }) });
    event(1, { type: "turn-start" });
    expect(h.startTurn).toHaveBeenCalledTimes(1);
  });
});

/** A failed refresh still rejects, for report.ts; here it is caught to be asserted.
 *  Node's process, typed here: the web tsconfig has no Node types. */
async function catchingRejections(body: (rejected: unknown[]) => Promise<void>): Promise<void> {
  type Listener = (reason: unknown) => void;
  const node = (globalThis as unknown as { process: {
    listeners(event: string): Listener[]; removeAllListeners(event: string): void; on(event: string, fn: Listener): void;
  } }).process;
  const listeners = node.listeners("unhandledRejection");
  const rejected: unknown[] = [];
  node.removeAllListeners("unhandledRejection");
  node.on("unhandledRejection", (reason) => rejected.push(reason));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await body(rejected);
  } finally {
    node.removeAllListeners("unhandledRejection");
    for (const l of listeners) node.on("unhandledRejection", l);
    vi.useRealTimers();
  }
}

// A turn counts as seen only on a visible, focused page showing it (web/push.ts).
describe("acking an unread session", () => {
  const page = { visibilityState: "visible", focus: true };
  const onWindow = new Map<string, () => void>();
  let fetcher: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    Stream.all = [];
    Object.assign(page, { visibilityState: "visible", focus: true });
    h.isIOS.mockReturnValue(false);
    const doc = installPage();
    Object.defineProperties(doc, {
      hidden: { get: () => page.visibilityState !== "visible" },
      visibilityState: { get: () => page.visibilityState },
    });
    Object.assign(doc, { hasFocus: () => page.focus });
    let unread = true; // as the server keeps it: cleared by the ack
    fetcher = vi.fn((url: string) => {
      if (url === "/api/sessions/a/read") unread = false;
      return Promise.resolve(url.endsWith("/history") ? snapshot("loaded")
        : chainUrl(url) ? Response.json({ chainId: "c1", chain: [], rotateAt: 60_000 })
        : url === "/api/chains" ? chainList()
        : url === "/api/continuous/open" ? Response.json({ items: [], unlisted: [] })
        : Response.json([{ id: "a", cwd: "/test", createdAt: 1, state: "idle", unread }]));
    });
    vi.stubGlobal("fetch", fetcher);
    onWindow.clear();
    vi.stubGlobal("window", {
      addEventListener: (name: string, fn: () => void) => onWindow.set(name, fn),
      fetch: fetcher, matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
    });
    await import("./main.js");
    await settled();
  });
  const acks = () => fetcher.mock.calls.filter(([url]) => url === "/api/sessions/a/read").length;

  it("acks a session opened on a visible, focused page", async () => {
    h.views.select("a");
    await settled();
    expect(acks()).toBe(1);
    expect(h.drawer.sessions()[0]?.unread).toBe(false);
  });

  it("does not ack on a visible page another app has the focus from, until it comes back", async () => {
    page.focus = false;
    onWindow.get("blur")?.();
    h.views.select("a");
    await settled();
    expect(acks()).toBe(0);

    page.focus = true;
    onWindow.get("focus")?.();
    expect(acks()).toBe(1);
  });

  it("trusts the blur over a hasFocus() that stayed true behind another app", async () => {
    onWindow.get("blur")?.();
    h.views.select("a");
    await settled();
    expect(acks()).toBe(0);
  });

  const hideAndReturn = () => {
    page.visibilityState = "hidden";
    onWindow.get("blur")?.();
    document.dispatchEvent(new Event("visibilitychange"));
    h.views.select("a");
    page.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it("waits for the focus event after coming back visible, whatever hasFocus() says", async () => {
    hideAndReturn();
    await settled();
    expect(acks()).toBe(0);

    onWindow.get("focus")?.();
    expect(acks()).toBe(1);
  });

  it("keeps a blurred window unfocused across a visibility change", async () => {
    onWindow.get("blur")?.();
    document.dispatchEvent(new Event("visibilitychange"));
    h.views.select("a");
    await settled();
    expect(acks()).toBe(0);
  });

  // A hidden tab may have missed `open-items-changed`.
  it("re-reads the open items coming back visible", async () => {
    page.visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await settled();
    fetcher.mockClear();
    page.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await settled();
    expect(fetcher.mock.calls.map(([url]) => url)).toContain("/api/continuous/open");
  });

  /** The next `times` acks are dropped by the network; the ones after them answer. */
  const dropAcks = (times: number): void => {
    const answer = fetcher.getMockImplementation() as (url: string) => Promise<Response>;
    fetcher.mockImplementation((url: string) => url === "/api/sessions/a/read" && times-- > 0
      ? Promise.reject(new TypeError("Load failed"))
      : answer(url));
  };

  // A page acks as it wakes, before the network is back.
  it("sends an ack the network dropped once more, unreported", async () => {
    await catchingRejections(async (rejected) => {
      dropAcks(1);
      h.views.select("a");
      await vi.advanceTimersByTimeAsync(999);
      expect(acks()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect([acks(), rejected]).toEqual([2, []]);
    });
  });

  it("reports an ack still dropped fifteen seconds after the first under its sentence", async () => {
    await catchingRejections(async (rejected) => {
      dropAcks(5);
      h.views.select("a");
      await vi.advanceTimersByTimeAsync(14_999);
      expect([acks(), rejected]).toEqual([4, []]);
      await vi.advanceTimersByTimeAsync(1);
      expect(acks()).toBe(5);
      expect(rejected.map(String)).toEqual(["Error: Could not mark the session read: TypeError: Load failed"]);
    });
  });

  it("acks on iOS coming back visible, which sends no focus event", async () => {
    h.isIOS.mockReturnValue(true);
    hideAndReturn();
    await settled();
    expect(acks()).toBe(1);
  });
});

// A reconnect follows a gap whose events are gone, maybe a release: re-list, compare versions.
it("re-lists the sessions and checks the version when the workspace stream reconnects", async () => {
  const workspace = Stream.all.find((s) => s.url === "/api/events");
  vi.clearAllMocks();
  (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockClear();

  workspace?.onopen?.();
  await settled();

  expect(globalThis.fetch).toHaveBeenCalledWith("/api/sessions", { signal: expect.any(AbortSignal) });
  expect(h.matchVersion).toHaveBeenCalledOnce();
});

// A stream the browser gave up on is reopened by auth.ts's probe: the session from a fresh snapshot.
it("reopens dead streams through the revive it hands streamDied", async () => {
  h.views.select("a");
  await settled();
  const workspace = Stream.all.find((s) => s.url === "/api/events")!;
  const session = latest();
  // streamDied acts on a stream the browser gave up on, which is CLOSED.
  workspace.close();
  workspace.onerror?.();
  session.onerror?.();
  const [reconnectWorkspace, reviveSession] = h.streamDied.mock.calls.map((call) => call[2] as () => void) as [() => void, () => void];
  const calls = h.history.mock.calls.length;

  reconnectWorkspace();
  reviveSession();
  await settled();

  expect(Stream.all.filter((s) => s.url === "/api/events")).toHaveLength(2);
  expect(h.history).toHaveBeenCalledTimes(calls + 1);
  expect(latest()).not.toBe(session);
  expect(latest().url).toContain("/api/sessions/a/events");
});

// An item closed and its run's session settled land together: one read, so no row is left showing a run as queued.
it("re-lists the sessions with the open items when an item changes", async () => {
  const drawer = await import("./drawer.js");
  const workspace = Stream.all.find((s) => s.url === "/api/events")!;
  const fetcher = vi.mocked(fetch);
  const open = { items: [{ problem: "p", stage: "s", runs: [], status: "waiting on you" }], unlisted: [] };
  const rows = [{ id: "c", cwd: "/test", createdAt: 3, state: "idle" }];
  const base = fetcher.getMockImplementation()!;
  fetcher.mockClear();
  fetcher.mockImplementation((url, init) => url === "/api/continuous/open" ? Promise.resolve(Response.json(open))
    : url === "/api/sessions" ? Promise.resolve(Response.json(rows)) : base(url, init));
  vi.mocked(drawer.renderDrawer).mockClear();

  workspace.onmessage?.({ data: JSON.stringify({ type: "open-items-changed" }) });
  await settled();

  expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual(["/api/chains", "/api/continuous/open", "/api/continuous?chain=c1", "/api/sessions"]);
  expect(h.drawer.open()).toEqual(open);
  expect(h.drawer.sessions().map((s) => s.id)).toEqual(["c"]);
  expect(vi.mocked(drawer.renderDrawer)).toHaveBeenCalled();
});

// The list's read and a held session's read race: the one started later wins whichever answers last.
it("drops an open-items read that answers after a later one", async () => {
  const workspace = Stream.all.find((s) => s.url === "/api/events")!;
  const fetcher = vi.mocked(fetch);
  const held = { items: [], unlisted: [{ targetSessionId: "b" }] };
  const base = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((url, init) => url === "/api/continuous/open" ? Promise.resolve(Response.json(held)) : base(url, init));
  workspace.onmessage?.({ data: JSON.stringify({ type: "open-items-changed" }) });
  await settled();
  const answers = [deferred(), deferred()];
  const reads = [...answers];
  fetcher.mockImplementation((url, init) => url === "/api/continuous/open" ? reads.shift()!.promise : base(url, init));
  const items = (problem: string) => ({ items: [{ problem, stage: "s", runs: [], status: "running" }], unlisted: [] });

  workspace.onmessage?.({ data: JSON.stringify({ type: "sessions-changed" }) });
  workspace.onmessage?.({ data: JSON.stringify({ type: "session-state", sessionId: "b", state: "running" }) });
  await settled();
  answers[1]!.resolve(Response.json(items("newer")));
  await settled();
  answers[0]!.resolve(Response.json(items("older")));
  await settled();

  expect(h.drawer.open()?.items.map((i) => i.problem)).toEqual(["newer"]);
});

// A lead's session is saved after its run-changed refetch, so its first state names an unlisted id.
it("re-lists sessions on a state change for an unknown session, and updates a known one in place", async () => {
  const drawer = await import("./drawer.js");
  const workspace = Stream.all.find((s) => s.url === "/api/events")!;
  const fetcher = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
  const sessionsFetches = () => fetcher.mock.calls.filter(([url]) => url === "/api/sessions").length;
  const state = (sessionId: string) => workspace.onmessage?.({ data: JSON.stringify({ type: "session-state", sessionId, state: "running" }) });
  fetcher.mockClear();
  vi.mocked(drawer.renderDrawer).mockClear();

  state("b");
  await settled();
  expect(sessionsFetches()).toBe(0);
  expect(h.drawer.sessions().find((s) => s.id === "b")?.state).toBe("running");
  expect(vi.mocked(drawer.renderDrawer)).toHaveBeenCalled();

  state("lead");
  await settled();
  expect(sessionsFetches()).toBe(1);
});

describe("the continuous conversation", () => {
  const member = (sessionId: string, reason = "idle", startedAt = 1) => ({ sessionId, startedAt, reason });
  let chain: ReturnType<typeof member>[] = [];
  const earlier = (id: string) => Response.json({ turns: [{ role: "user", text: `said in ${id}` }], backgroundRuns: [], readonly: true });
  /** A head of six messages, long enough to open without the sessions before it. */
  const long = async (text: string) => {
    const body = (await snapshot(text).json()) as { turns: ChatTurn[] };
    return Response.json({ ...body, turns: [...body.turns, ...Array.from({ length: 5 }, (_, i) => ({ role: i % 2 ? "user" : "assistant", text: "" }))] });
  };

  let chainRead = (_init?: RequestInit) => Promise.resolve(Response.json({ chainId: "c1", chain, rotateAt: 60_000 }));
  async function boot(members: ReturnType<typeof member>[], head: (text: string) => Promise<Response> = long) {
    chain = members;
    chainRead = () => Promise.resolve(Response.json({ chainId: "c1", chain, rotateAt: 60_000 }));
    vi.resetModules();
    Stream.all = [];
    Object.assign(installPage(), { hidden: true, visibilityState: "hidden", hasFocus: () => false });
    const rows = ["h2", "h1", "h0", "other"].map((id) => ({ id, cwd: "/home", createdAt: 1, state: "idle" }));
    const fetcher = vi.fn((url: string, init?: RequestInit) => {
      if (chainUrl(url)) return chainRead(init);
      if (url === "/api/chains") return Promise.resolve(chainList());
      if (url === "/api/continuous/open") return Promise.resolve(Response.json({ items: [], unlisted: [] }));
      if (url.endsWith("/history")) return h.history(url, init);
      if (url.startsWith("/api/continuous/items/")) return h.itemTurns(url);
      return Promise.resolve(Response.json(rows));
    });
    vi.stubGlobal("fetch", fetcher);
    vi.stubGlobal("location", { hash: "" });
    vi.stubGlobal("history", { replaceState: vi.fn() });
    h.history.mockReset();
    h.history.mockImplementation((url: string) =>
      url.includes("/h2/") || (chain[0]?.sessionId === "h1" && url.includes("/h1/")) ? head("head") : Promise.resolve(earlier(url.split("/")[3]!)));
    await import("./main.js");
    await settled();
  }
  const historyCalls = () => h.history.mock.calls.map(([url]) => url);

  it("opens at the head on a bare address, and any of its sessions opens the head", async () => {
    await boot([member("h1"), member("h0", "first")]);
    expect(historyCalls()).toEqual(["/api/sessions/h1/history"]);
    expect(h.header.continuousOpen()).toBe(true);
    expect(h.composer.continuous()).toBe(true);
    h.views.select("h0");
    await settled();
    expect(historyCalls()).toEqual(["/api/sessions/h1/history"]);
  });

  it("moves to the head the server started when the head it opened was gone from Pi", async () => {
    await boot([member("h1"), member("h0", "first")]);
    h.history.mockImplementation((url: string) => {
      if (!url.includes("/h1/")) return Promise.resolve(snapshot("head"));
      // The server rotates before it answers the failed read.
      chain = [member("h2", "lost"), member("h0", "first")];
      return Promise.resolve(Response.json({ error: "Error: unknown session: h1 \u2014 the conversation goes on in session h2" }, { status: 404 }));
    });
    latest().reset();
    for (let i = 0; i < 3; i++) await settled();
    // The new head read with its earlier session above it, as any rotation followed.
    expect(historyCalls().slice(1)).toEqual(["/api/sessions/h1/history", "/api/sessions/h0/history", "/api/sessions/h2/history"]);
    expect(h.header.continuousOpen()).toBe(true);
    expect(h.content).toContain("head");
  });

  // The item view: the head's pane drawn from the item's turns, its stream resumed at their cursor.
  it("opens an item's view at the head, follows its stream from the turns' cursor, and returns to the tail", async () => {
    await boot([member("h1"), member("h0", "first")]);
    const view = { problem: "auth", aliases: ["auth review"], sessions: [{ sessionId: "h1", startedAt: 1, turns: [] }], epoch: "ep", lastSeq: 7 };
    h.itemTurns.mockResolvedValue(Response.json(view));
    h.renderItem.mockReturnValue(h.itemFilter);
    const views = await import("./views.js");
    h.views.openChain("c1", "auth review");
    await settled();
    expect(h.itemTurns).toHaveBeenCalledWith("/api/continuous/items/c1/auth%20review/turns");
    // Opened by an alias: the item's key replaces it in the hash, the bar and the stamp.
    expect(views.setItemHash).toHaveBeenCalledWith("auth review");
    expect(views.setItemHash).toHaveBeenLastCalledWith("auth", true);
    expect(h.renderItem).toHaveBeenCalledWith(view, { id: "h1", state: "idle", turns: expect.any(Number) }, []);
    expect(h.composer.item?.()).toBe("auth");
    expect(h.header.item()).toBe("auth");
    expect(latest().url).toBe("/api/sessions/h1/events?after=ep:7");
    latest().message(8, "elsewhere", "h1");
    expect(h.itemFilter).toHaveBeenCalled();
    h.header.openContinuous();
    await settled();
    expect(h.header.item()).toBeNull();
    expect(views.setSessionHash).toHaveBeenLastCalledWith("h1"); // a chain member's route is #/conversation (views.ts)
    expect(h.content.at(-1)).toBe("head");
  });

  it("reads an unknown item's 404 with the way back", async () => {
    await boot([member("h1")]);
    h.itemTurns.mockResolvedValue(Response.json({ error: 'No item "nope"' }, { status: 404 }));
    h.views.openChain("c1", "nope");
    await settled();
    expect(h.itemMissing).toHaveBeenCalledWith('No item "nope"', expect.any(Function));
    expect(h.renderItem).not.toHaveBeenCalled();
    expect(latest().closed).toBe(true); // no stream follows a view that is not there
    (h.itemMissing.mock.calls[0]![1] as () => void)();
    await settled();
    expect(h.header.item()).toBeNull();
    expect(h.content.at(-1)).toBe("head");
  });

  // A child session (a lead's, a task run's) is a route of its own; ‹ goes back.
  it("opens a child session outside the conversation and returns to the head", async () => {
    await boot([member("h1"), member("h0", "first")]);
    h.history.mockImplementation(() => Promise.resolve(snapshot("child")));
    h.views.select("other");
    await settled();
    expect(h.header.continuousOpen()).toBe(false);
    expect(h.composer.continuous()).toBe(false);
    expect(historyCalls().at(-1)).toBe("/api/sessions/other/history");
    h.header.openContinuous();
    await settled();
    expect(h.header.continuousOpen()).toBe(true);
    // A head this short brings the session before it into the same paint.
    expect(historyCalls().slice(-2)).toEqual(["/api/sessions/h1/history", "/api/sessions/h0/history"]);
  });

  it("pages an earlier session in read-only above the head, closed by the rotation's divider", async () => {
    await boot([member("h1", "idle", 5), member("h0", "first")]);
    const pager = h.appendPager.mock.calls.at(-1)![0] as () => void;
    pager();
    await settled();
    expect(historyCalls()).toEqual(["/api/sessions/h1/history", "/api/sessions/h0/history", "/api/sessions/h1/history"]);
    expect(h.renderSnapshot).toHaveBeenCalledWith([{ role: "user", text: "said in h0" }], "idle", [], true, { sessionId: "h0" });
    expect(h.appendDivider).toHaveBeenCalledWith("idle", 5);
    // Everything is paged in: no pager is drawn over the first session.
    expect(h.appendPager).toHaveBeenCalledTimes(1);
  });

  it("opens a head of fewer than six messages with the two sessions before it in one paint, the rest left to the pager", async () => {
    await boot([member("h2", "idle", 5), member("h1", "idle", 3), member("h0", "first"), member("hx", "first")], async (text) => snapshot(text));
    expect(historyCalls()).toEqual(["/api/sessions/h2/history", "/api/sessions/h1/history", "/api/sessions/h0/history"]);
    expect(h.content).toEqual(["said in h0", "said in h1", "head"]);
    expect(h.renderSnapshot).toHaveBeenCalledTimes(3);
    expect(h.appendDivider.mock.calls).toEqual([["idle", 3], ["idle", 5]]);
    // hx is still above: one pager, from the one paint.
    expect(h.appendPager).toHaveBeenCalledOnce();
    (h.appendPager.mock.calls[0]![0] as () => void)();
    await settled();
    expect(historyCalls().slice(3)).toEqual(["/api/sessions/hx/history", "/api/sessions/h2/history"]);
    expect(h.content).toEqual(["said in hx", "said in h0", "said in h1", "head"]);
  });

  it("opens a short head with the one session there is before it", async () => {
    await boot([member("h1", "idle", 5), member("h0", "first")], async (text) => snapshot(text));
    expect(historyCalls()).toEqual(["/api/sessions/h1/history", "/api/sessions/h0/history"]);
    expect(h.content).toEqual(["said in h0", "head"]);
    expect(h.appendPager).not.toHaveBeenCalled();
  });

  it("pages from the top on scroll, but not right after a page", async () => {
    await boot([member("h2", "idle", 5), member("h1", "idle", 3), member("h0", "first")]);
    vi.useFakeTimers({ toFake: ["Date"] });
    const onScroll = h.paneListen.mock.calls.filter(([name]) => name === "scroll").at(-1)![1];
    onScroll();
    await settled();
    expect(historyCalls()).toEqual(["/api/sessions/h2/history", "/api/sessions/h1/history", "/api/sessions/h2/history"]);
    onScroll();
    await settled();
    expect(historyCalls()).toHaveLength(3);
    vi.setSystemTime(Date.now() + 1000);
    onScroll();
    await settled();
    expect(historyCalls().slice(3)).toEqual(["/api/sessions/h0/history", "/api/sessions/h2/history"]);
    vi.useRealTimers();
  });

  // A status panel row lands on its topic in the conversation, from wherever the reader is.
  it("opens the conversation at a topic's latest reply, and says when none is on screen", async () => {
    await boot([member("h1"), member("h0", "first")]);
    h.history.mockImplementation((url: string) => url.includes("/h1/") ? long("head") : Promise.resolve(snapshot("child")));
    h.views.select("other");
    await settled();
    await h.drawer.openItem({ problem: "auth", runs: [], status: "waiting on you" as const });
    expect(h.header.continuousOpen()).toBe(true);
    expect(historyCalls().at(-1)).toBe("/api/sessions/h1/history");
    expect(h.revealTopic).toHaveBeenLastCalledWith("auth");
    // None on screen: the conversation's tail is the landing, not the old scroll.
    const { scrollBottom } = await import("./chat.js");
    vi.mocked(scrollBottom).mockClear();
    h.revealTopic.mockReturnValueOnce(false);
    await h.drawer.openItem({ problem: "gone", runs: [], status: "waiting on you" as const });
    expect(scrollBottom).toHaveBeenCalledWith(true);
    // A row about to open its run's session skips the tail it would leave at once.
    vi.mocked(scrollBottom).mockClear();
    h.revealTopic.mockReturnValueOnce(false);
    await h.drawer.openItem({ problem: "gone", runs: [{ runId: "r", targetSessionId: "child" }], status: "waiting on you" as const });
    expect(scrollBottom).not.toHaveBeenCalled();
  });

  // The reveal waits for the rows a load already on its way brings, and a reader who left is left alone.
  it("reveals a topic only once the conversation's load lands, and not after the reader moved on", async () => {
    await boot([member("h1"), member("h0", "first")]);
    let head = deferred();
    h.history.mockImplementation((url: string) => (url.includes("/h1/") ? head.promise : Promise.resolve(snapshot("child"))));
    h.views.select("other");
    await settled();
    void h.views.select("h1");
    h.revealTopic.mockClear();
    const shown = h.drawer.openItem({ problem: "auth", runs: [], status: "waiting on you" as const });
    await settled();
    expect(h.revealTopic).not.toHaveBeenCalled();
    head.resolve(snapshot("head"));
    await shown;
    expect(h.revealTopic).toHaveBeenCalledOnce();

    h.views.select("other");
    await settled();
    head = deferred();
    h.revealTopic.mockClear();
    const left = h.drawer.openItem({ problem: "auth", runs: [], status: "waiting on you" as const });
    await settled();
    h.views.select("other");
    head.resolve(snapshot("head"));
    await left;
    expect(h.revealTopic).not.toHaveBeenCalled();
    expect(h.header.continuousOpen()).toBe(false);
  });

  it("opens where an item happened: its design, its wait, its topic when answered in the chat, its newest run, else the tail", async () => {
    await boot([member("h1")]);
    h.history.mockImplementation(() => Promise.resolve(snapshot("loaded")));
    const { scrollBottom } = await import("./chat.js");
    h.revealTopic.mockClear();
    const target = { problem: "feature", status: "waiting on you" as const, runs: [{ runId: "newest", targetSessionId: null }, { runId: "full-run", targetSessionId: "worker" }] };
    await h.drawer.openItem({ ...target, designSessionId: "design", waitsIn: "answer" });
    expect(h.header.currentId()).toBe("design");
    expect(h.revealTopic).not.toHaveBeenCalled();
    await h.drawer.openItem({ ...target, waitsIn: "answer" });
    expect(h.header.currentId()).toBe("answer");
    h.revealTopic.mockReturnValueOnce(true);
    await h.drawer.openItem(target);
    expect(h.header.continuousOpen()).toBe(true);
    expect(h.revealTopic).toHaveBeenLastCalledWith("feature");
    h.revealTopic.mockReturnValueOnce(false);
    await h.drawer.openItem(target);
    expect(h.header.currentId()).toBe("worker");
    // Not answered in the chat: the newest run's session at once, no topic lookup.
    h.revealTopic.mockClear();
    await h.drawer.openItem({ problem: "running", status: "running", runs: [{ runId: "b", targetSessionId: "newer" }, { runId: "a", targetSessionId: "older" }] });
    expect(h.header.currentId()).toBe("newer");
    vi.mocked(scrollBottom).mockClear();
    await h.drawer.openItem({ problem: "no run", status: "wrapping up", runs: [] });
    expect(h.header.continuousOpen()).toBe(true);
    expect(scrollBottom).toHaveBeenLastCalledWith(true);
    await h.drawer.openItem({ problem: "free", status: "waiting on you", direct: true, runs: [{ runId: "s", targetSessionId: "own" }] });
    expect(h.header.currentId()).toBe("own");
    expect(h.revealTopic).not.toHaveBeenCalled();
  });

  it.each([404, 503, "network"] as const)("keeps a %s history error visible without treating it as a missing topic", async (failure) => {
    await boot([member("h1")]);
    h.history.mockImplementation(() => Promise.resolve(snapshot("loaded")));
    h.views.select("other");
    await settled();
    h.revealTopic.mockClear();
    h.history.mockReset();
    h.history.mockImplementation(() => failure === "network" ? Promise.reject(new Error("offline"))
      : Promise.resolve(Response.json({ error: "head history unavailable" }, { status: failure })));
    await h.drawer.openItem({ problem: "feature", runs: [{ runId: "full-run", targetSessionId: "worker" }], status: "waiting on you" as const });
    expect(h.header.continuousOpen()).toBe(true);
    expect(h.revealTopic).not.toHaveBeenCalled();
    expect(historyCalls()).toEqual(["/api/sessions/h1/history"]);
    expect(h.content.join(" ")).toMatch(/unavailable|offline/);
  });

  it.each(["newer item", "Console", "browser route"])("lets %s cancel an older topic lookup", async (next) => {
    await boot([member("h1")]);
    h.history.mockImplementation(() => Promise.resolve(snapshot("loaded")));
    h.views.select("other"); await settled();
    const head = deferred();
    h.history.mockImplementation((url: string) => url.includes("/h1/") ? head.promise : Promise.resolve(snapshot("child")));
    h.revealTopic.mockClear();
    h.revealTopic.mockReturnValue(false);
    const older = h.drawer.openItem({ problem: "older", runs: [{ runId: "old-run", targetSessionId: "old-worker" }], status: "waiting on you" as const });
    await settled();
    const newer = next === "newer item" ? h.drawer.openItem({ problem: "newer", runs: [{ runId: "new-run", targetSessionId: "new-worker" }], status: "waiting on you" as const }) : undefined;
    if (next !== "newer item") h.views.cancelNavigation();
    head.resolve(snapshot("head"));
    await older; await newer;
    expect(h.revealTopic).not.toHaveBeenCalledWith("older");
    expect(historyCalls()).not.toContain("/api/sessions/old-worker/history");
    if (next === "newer item") expect(h.header.currentId()).toBe("new-worker");
  });

  it("keeps the pane as it is while a page's head snapshot is on its way", async () => {
    await boot([member("h1", "idle", 5), member("h0", "first")]);
    const head = deferred();
    h.history.mockImplementation((url: string) => Promise.resolve(url.includes("/h0/") ? earlier("h0") : head.promise));
    (h.appendPager.mock.calls.at(-1)![0] as () => void)();
    await settled();
    expect(h.content).toEqual(["head"]);
    head.resolve(snapshot("head"));
    await settled();
    expect(h.content).toEqual(["said in h0", "head"]);
  });

  // Measured once the head is in hand: the reader scrolling, an image loading or a resize moves the pane while it is on its way.
  it("puts the reader back where they were once the page is drawn", async () => {
    await boot([member("h1", "idle", 5), member("h0", "first")]);
    expect(h.keepScroll).not.toHaveBeenCalled();
    const head = deferred();
    h.history.mockImplementation((url: string) => Promise.resolve(url.includes("/h0/") ? earlier("h0") : head.promise));
    Object.assign(h.pane, { scrollHeight: 1000, scrollTop: 10 });
    (h.appendPager.mock.calls.at(-1)![0] as () => void)();
    await settled();
    h.pane.scrollHeight = 1200;
    head.resolve(snapshot("head"));
    await settled();
    expect(h.keepScroll).toHaveBeenCalledExactlyOnceWith(1190);
    expect(h.keepScroll.mock.invocationCallOrder[0]).toBeGreaterThan(h.renderSnapshot.mock.invocationCallOrder.at(-1)!);
  });

  it("follows a send that landed on a new head, keeping the session just left in view", async () => {
    await boot([member("h1"), member("h0", "first")]);
    chain = [member("h2"), member("h1"), member("h0", "first")];
    h.composer.headMoved?.();
    await settled();
    await settled();
    // The new head holds one message: the two sessions before it come in with the page.
    expect(historyCalls().slice(1)).toEqual(["/api/sessions/h1/history", "/api/sessions/h0/history", "/api/sessions/h2/history"]);
    expect(h.renderSnapshot).toHaveBeenCalledWith([{ role: "user", text: "said in h1" }], "idle", [], true, { sessionId: "h1" });
  });

  it("follows a rotation in one paint, the session left live in view until then and its stream ignored", async () => {
    await boot([member("h1"), member("h0", "first")]);
    const left = latest();
    const head = deferred();
    h.history.mockImplementation((url) => url.includes("/h2/") ? head.promise : Promise.resolve(earlier(url.split("/")[3]!)));
    const paints = h.resetChat.mock.calls.length;
    const loadings = vi.mocked((await import("./chat.js")).chatLoading).mock.calls.length;
    const { restoreDraft } = vi.mocked(await import("./composer.js"));
    const { endVoice } = vi.mocked(await import("./voice-input.js"));
    expect(endVoice).not.toHaveBeenCalled(); // opening the conversation was the user's
    chain = [member("h2", "new", 7), member("h1"), member("h0", "first")];
    h.composer.headMoved?.();
    await settled(); await settled();
    expect(h.header.currentId()).toBe("h2");
    // Not the user's switch: a voice take ends with its text kept, before the draft changes hands.
    expect(endVoice.mock.invocationCallOrder[0]).toBeLessThan(restoreDraft.mock.invocationCallOrder.at(-1)!);
    expect(h.content).toEqual(["head"]);
    left.message(1, "stale", "h1");
    head.resolve(snapshot("new head"));
    await settled();
    left.message(2, "stale", "h1");
    expect(h.resetChat).toHaveBeenCalledTimes(paints + 1);
    expect(vi.mocked((await import("./chat.js")).chatLoading).mock.calls.length).toBe(loadings);
    expect(h.content).toEqual(["said in h0", "said in h1", "new head"]);
    expect(h.appendDivider).toHaveBeenLastCalledWith("new", 7);
    expect(latest().url).toContain("/h2/");
  });

  /** A read that never answers, until its signal gives up on it. */
  const hung = (init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });

  it("follows a second rotation while the first one's head read hangs", async () => {
    await boot([member("h1"), member("h0", "first")]);
    let h2Reads = 0;
    h.history.mockImplementation((url, init) => url.includes("/h2/") && !h2Reads++ ? hung(init)
      : Promise.resolve(url.includes("/h3/") ? snapshot("newest head") : earlier(url.split("/")[3]!)));
    chain = [member("h2"), member("h1"), member("h0", "first")];
    h.composer.headMoved?.();
    await settled(); await settled();
    expect(h.header.currentId()).toBe("h2");
    chain = [member("h3"), ...chain];
    h.composer.headMoved?.();
    await settled(); await settled();
    expect(h.header.currentId()).toBe("h3");
    // The hung page still holds paging: the new head is a plain load, its two sessions before it read with it.
    expect(h.content).toEqual(["said in h1", "said in h2", "newest head"]);
    expect(latest().url).toContain("/h3/");
  });

  it("reads the head again as a plain load when a rotation's read never answers", async () => {
    await boot([member("h1"), member("h0", "first")]);
    vi.useFakeTimers();
    // AbortSignal.timeout runs on Node's own clock; this one is on the faked one.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const c = new AbortController();
      setTimeout(() => c.abort(new DOMException("signal timed out", "TimeoutError")), ms);
      return c.signal;
    });
    try {
      let headReads = 0;
      h.history.mockImplementation((url, init) => !url.includes("/h2/") ? Promise.resolve(earlier(url.split("/")[3]!))
        : ++headReads === 1 ? hung(init) : Promise.resolve(snapshot("new head")));
      chain = [member("h2"), member("h1"), member("h0", "first")];
      h.composer.headMoved?.();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(h.content).toEqual(["head"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(historyCalls().slice(1)).toEqual(["/api/sessions/h1/history", "/api/sessions/h0/history", "/api/sessions/h2/history", "/api/sessions/h2/history"]);
      expect(h.content).toEqual(["said in h0", "said in h1", "new head"]);
      expect(latest().url).toContain("/h2/");
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  /** The next `times` chain reads fail as a dropped request does; the ones after them answer. */
  function failChainReads(times: number): void {
    const read = chainRead;
    chainRead = () => times-- > 0 ? Promise.reject(new TypeError("Load failed")) : read();
  }

  it("retries a chain read the network dropped unreported, and follows the head it then finds", async () => {
    await boot([member("h1"), member("h0", "first")]);
    await catchingRejections(async (rejected) => {
      failChainReads(1);
      chain = [member("h2"), member("h1"), member("h0", "first")];
      h.composer.headMoved?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.header.currentId()).toBe("h1");
      await vi.advanceTimersByTimeAsync(1000);
      expect(rejected).toEqual([]);
      expect(h.header.currentId()).toBe("h2");
      expect(h.content).toEqual(["said in h0", "said in h1", "head"]);
    });
  });

  it("reports a chain read still dropped after fifteen seconds of retries under its sentence, and follows on the retry", async () => {
    await boot([member("h1"), member("h0", "first")]);
    await catchingRejections(async (rejected) => {
      failChainReads(5);
      chain = [member("h2"), member("h1"), member("h0", "first")];
      h.composer.headMoved?.();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(rejected).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(rejected.map(String)).toEqual(["Error: Could not load the continuous conversation: TypeError: Load failed"]);
      expect(h.header.currentId()).toBe("h1");
      await vi.advanceTimersByTimeAsync(16_000);
      expect(h.header.currentId()).toBe("h2");
    });
  });

  it("gives up on a re-list read that never answers, retries it unreported, and reports one still hanging after the retries", async () => {
    await boot([member("h1"), member("h0", "first")]);
    await catchingRejections(async (rejected) => {
      // AbortSignal.timeout runs on Node's own clock; this one is on the faked one.
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const c = new AbortController();
        setTimeout(() => c.abort(new DOMException("signal timed out", "TimeoutError")), ms);
        return c.signal;
      });
      try {
        const read = chainRead;
        let hangs = 1;
        chainRead = (init) => hangs-- > 0 ? hung(init) : read(init);
        chain = [member("h2"), member("h1"), member("h0", "first")];
        h.composer.headMoved?.();
        await vi.advanceTimersByTimeAsync(9_999);
        expect(h.header.currentId()).toBe("h1");
        await vi.advanceTimersByTimeAsync(1);
        // A deadline that fired on a suspended page's wake: the retry answers, nothing to report.
        await vi.advanceTimersByTimeAsync(1000);
        expect(rejected).toEqual([]);
        expect(h.header.currentId()).toBe("h2");
        // Fifteen seconds counted from the first deadline, not in waits: three reads of ten seconds, 1 + 2 between them.
        hangs = 3;
        h.composer.headMoved?.();
        await vi.advanceTimersByTimeAsync(32_999);
        expect(rejected).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(rejected.map(String)).toEqual(["Error: Could not load the continuous conversation: TimeoutError: signal timed out"]);
      } finally {
        timeout.mockRestore();
      }
    });
  });

  it("says so when a head answered read-only cannot be followed yet, and follows on the retry", async () => {
    await boot([member("h1"), member("h0", "first")]);
    const chat = vi.mocked(await import("./chat.js"));
    await catchingRejections(async (rejected) => {
      // The server rotated before answering h1's reload, and the re-list that would name h2 is dropped.
      chain = [member("h2"), member("h1"), member("h0", "first")];
      failChainReads(5);
      latest().reset();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(rejected).toHaveLength(1);
      expect(h.header.currentId()).toBe("h1");
      expect(chat.chatLoading).toHaveBeenLastCalledWith(false);
      expect(h.content).toEqual(["This session is no longer the conversation's head, and the new head could not be read yet."]);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(h.header.currentId()).toBe("h2");
      expect(latest().url).toContain("/h2/");
      expect(h.content).toEqual(["said in h0", "said in h1", "head"]);
    });
  });

  it("ends a voice take with its text kept when a read-only answer, not the re-list's follow, moves the pane to the head", async () => {
    await boot([member("h1"), member("h0", "first")]);
    const { endVoice } = vi.mocked(await import("./voice-input.js"));
    const visible = vi.mocked((await import("./views.js")).isChatVisible);
    try {
      // Nothing follows a rotation read behind Settings; back in the chat, h1's reload answers read-only.
      visible.mockReturnValue(false);
      chain = [member("h2"), member("h1"), member("h0", "first")];
      h.composer.headMoved?.();
      await settled();
    } finally {
      visible.mockReturnValue(true);
    }
    expect(endVoice).not.toHaveBeenCalled();
    latest().reset();
    for (let i = 0; i < 3; i++) await settled();
    expect(endVoice).toHaveBeenCalledOnce();
    expect(h.header.currentId()).toBe("h2");
  });

  it("follows a head rotated past while its snapshot was read, instead of drawing it", async () => {
    await boot([member("h1"), member("h0", "first")]);
    h.history.mockImplementation((url) => {
      // The server rotates again before it answers: h2 is an earlier member now, read-only.
      if (url.includes("/h2/")) chain = [member("h3"), member("h2"), member("h1"), member("h0", "first")];
      return Promise.resolve(url.includes("/h3/") ? snapshot("newest head") : earlier(url.split("/")[3]!));
    });
    chain = [member("h2"), member("h1"), member("h0", "first")];
    h.composer.headMoved?.();
    for (let i = 0; i < 3; i++) await settled();
    expect(h.header.currentId()).toBe("h3");
    expect(latest().url).toContain("/h3/");
    expect(h.content).toEqual(["said in h1", "said in h2", "newest head"]);
  });

  it("leaves Settings open across head rotation and cancels delayed rotation paging after newer navigation", async () => {
    await boot([member("h1")]);
    const views = await import("./views.js");
    const visible = vi.mocked(views.isChatVisible);
    const shown = vi.mocked(views.showChat);
    try {
      h.views.cancelNavigation();
      visible.mockReturnValue(false);
      shown.mockClear();
      chain = [member("h2"), member("h1")];
      h.composer.headMoved?.();
      await settled();
      expect(shown).not.toHaveBeenCalled();
      expect(historyCalls()).toEqual(["/api/sessions/h1/history"]);

      visible.mockReturnValue(true);
      h.views.openChain(null, null);
      await settled();
      expect(h.header.currentId()).toBe("h2");
      const next = deferred();
      h.history.mockImplementation((url) => url.includes("/h3/") ? next.promise : Promise.resolve(snapshot("child")));
      chain = [member("h3"), ...chain];
      h.composer.headMoved?.();
      await settled();
      h.views.cancelNavigation();
      visible.mockReturnValue(false);
      const before = historyCalls();
      next.resolve(snapshot("rotated"));
      await settled();
      expect(historyCalls()).toEqual(before);
    } finally {
      visible.mockReturnValue(true);
    }
  });

  it.each([
    ["earlier", 200], ["earlier", 503], ["head", 200], ["head", 503],
  ] as const)("keeps a newer topic navigation when rotation paging's %s request returns %s", async (pending, status) => {
    await boot([member("h1")]);
    const old = deferred();
    let headReads = 0;
    h.history.mockImplementation((url) => {
      if (url.includes("/h1/")) return pending === "earlier" ? old.promise : Promise.resolve(earlier("h1"));
      // Long enough that the navigation's own load reads no earlier session.
      return ++headReads === 1 && pending === "head" ? old.promise : long("navigated head");
    });
    chain = [member("h2"), member("h1")];
    h.composer.headMoved?.();
    await settled(); await settled();
    expect(historyCalls().slice(1)).toEqual(pending === "earlier"
      ? ["/api/sessions/h1/history"]
      : ["/api/sessions/h1/history", "/api/sessions/h2/history"]);
    const shown = h.drawer.openItem({ problem: "newer topic", runs: [], status: "waiting on you" as const });
    await settled();
    expect(h.revealTopic).toHaveBeenLastCalledWith("newer topic");
    const stream = latest();
    stream.message(1, "live while paging", "h2");
    const reads = historyCalls();
    const paints = h.resetChat.mock.calls.length;
    old.resolve(status === 503 ? Response.json({ error: "temporarily unavailable" }, { status })
      : pending === "earlier" ? earlier("h1") : snapshot("obsolete head"));
    await shown; await settled();
    expect(historyCalls()).toEqual(reads);
    expect(h.content).toEqual(["navigated head", "live while paging"]);
    expect(h.resetChat).toHaveBeenCalledTimes(paints);
    expect(h.keepScroll).not.toHaveBeenCalled();
    expect(stream.closed).toBe(false);
    // The cancelled page must neither consume the earlier member nor leave paging locked.
    h.history.mockImplementation((url) => Promise.resolve(url.includes("/h1/") ? earlier("h1") : snapshot("fresh head")));
    (h.appendPager.mock.calls.at(-1)![0] as () => void)();
    await settled();
    expect(h.content).toEqual(["said in h1", "fresh head"]);
  });

  it("opens before its first session exists, and follows the head its first message made", async () => {
    await boot([]);
    expect(h.composer.sessionId()).toBeNull();
    expect(h.composer.continuous()).toBe(true);
    expect(h.content).toContain("Your first message starts the conversation.");
    // No draft is restored on this path, so the voice take is ended by name.
    expect((await import("./voice-input.js")).cancelVoice).toHaveBeenCalled();
    // Before the first message is when a charter is written.
    const hint = fake(h.appendTurn.mock.results.at(-1)!.value);
    // Over the hint, the bot it is: its face, in its colour, and its name.
    const intro = fake(hint.parentElement!.previousElementSibling);
    expect(intro.className).toBe("bot-empty");
    expect([intro.firstElementChild!.className, intro.firstElementChild!.getAttribute("data-accent"), intro.lastElementChild!.textContent])
      .toEqual(["bot-face", "indigo", "main"]);
    // A rename or Appearance while the view is open redraws it from the list's next read.
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) => url === "/api/chains"
      ? Promise.resolve(Response.json({ chains: [{ id: "c1", name: "Writing", createdAt: 1, unread: false, waiting: 0, accent: "rose", glyph: "写" }], accents: {} }))
      : base(url, init));
    Stream.all.find((s) => s.url === "/api/events")!.onmessage?.({ data: JSON.stringify({ type: "chains-changed" }) });
    await settled();
    expect([intro.firstElementChild!.getAttribute("data-accent"), intro.firstElementChild!.textContent, intro.lastElementChild!.textContent])
      .toEqual(["rose", "写", "Writing"]);
    vi.mocked(fetch).mockImplementation(base);
    const charter = hint.nextElementSibling!;
    expect(charter.textContent).toBe("Charter…");
    charter.click();
    expect(h.openCharter).toHaveBeenCalledWith({ id: "c1", name: "main" });
    // No head yet: the next session is the first, nothing to say.
    h.charterSaved("c1", false);
    expect(h.content).not.toContain(saidSaved);
    chain = [member("h1", "first")];
    h.composer.headMoved?.();
    await settled();
    await settled();
    expect(h.composer.sessionId()).toBe("h1");
    expect(historyCalls()).toEqual(["/api/sessions/h1/history"]);
    // The head keeps the charter it opened with; another chain's save is not this pane's to say.
    h.charterSaved("c2", true);
    expect(h.content).not.toContain(saidSaved);
    h.charterSaved("c1", true);
    expect(h.content.at(-1)).toBe(saidSaved);
  });
});

describe("chains", () => {
  const info = (id: string, head: string, over: object = {}) =>
    ({ id, name: id.toUpperCase(), createdAt: id === "c1" ? 1 : 2, unread: false, waiting: 0, accent: "indigo", head: { sessionId: head, state: "idle" }, ...over });
  const heads: Record<string, string> = { c1: "h1", c2: "h2" };
  /** A chain's sessions before its head, newest first. */
  let before: Record<string, string[]> = {};
  // The same key open in both chains, waiting only in c1.
  const chainOf = (id: string) => ({ id, name: id.toUpperCase(), archived: false });
  const open = [
    { problem: "auth", stage: "s", status: "waiting on you", runs: [{ runId: "r1" }], chain: chainOf("c1") },
    { problem: "auth", stage: "s", status: "running", runs: [{ runId: "r2" }], chain: chainOf("c2") },
    { problem: "deploy", stage: "s", status: "running", runs: [], chain: chainOf("c2") },
  ];
  let stored: string | null = null;
  const reads = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));

  beforeEach(async () => {
    vi.resetModules();
    Stream.all = [];
    stored = null;
    before = {};
    h.itemTurns.mockImplementation(async (url) =>
      Response.json({ chain: url.split("/")[4], problem: "auth", aliases: [], sessions: [], epoch: "ep", lastSeq: 1 }));
    Object.assign(installPage(), { hidden: true, visibilityState: "hidden", hasFocus: () => false });
    const fetcher = vi.fn((url: string) => {
      const named = /^\/api\/continuous(?:\?chain=(\w+))?$/.exec(url);
      if (named?.[1] === "gone") return Promise.resolve(Response.json({ error: "chain: no chain gone" }, { status: 404 }));
      if (named) {
        const id = named[1] ?? "c1";
        const members = [heads[id], ...(before[id] ?? [])].map((sessionId) => ({ sessionId, startedAt: 1, reason: "first" }));
        return Promise.resolve(Response.json({ chainId: id, chain: members, rotateAt: 60_000 }));
      }
      if (url === "/api/chains") return Promise.resolve(Response.json({ chains: [info("c1", "h1"), info("c2", "h2"), info("c0", "h0", { archivedAt: 5 })], accents: {} }));
      if (url === "/api/continuous/open") return Promise.resolve(Response.json({ items: open, unlisted: [] }));
      if (url.startsWith("/api/continuous/items/")) return h.itemTurns(url);
      if (url === "/api/sessions/child") return Promise.resolve(Response.json({ id: "child", cwd: "/w", createdAt: 1, state: "idle", chain: "c2" }));
      if (url.endsWith("/history")) return Promise.resolve(snapshot(url.split("/")[3]!));
      return Promise.resolve(Response.json(["h1", "h2", "child"].map((id) => ({ id, cwd: "/w", createdAt: 1, state: "idle" }))));
    });
    vi.stubGlobal("fetch", fetcher);
    vi.stubGlobal("localStorage", { getItem: () => stored, setItem: (_k: string, v: string) => { stored = v; } });
    vi.stubGlobal("location", { hash: "" });
    vi.stubGlobal("history", { replaceState: vi.fn() });
    await import("./main.js");
    await settled();
  });

  // #/conversation lands on the first chain with nothing remembered, else the last one viewed.
  it("opens a chain's head on its route, remembering it for the bare address", async () => {
    expect(h.header.currentId()).toBe("h1");
    expect(h.header.chain()?.name).toBe("C1");
    h.views.openChain("c2", null);
    await settled();
    expect(reads()).toContain("/api/continuous?chain=c2");
    expect(h.header.currentId()).toBe("h2");
    expect(h.composer.chain?.()).toBe("c2");
    expect(stored).toBe("c2");
    h.views.openChain("c1", null);
    await settled();
    stored = "c2";
    h.views.openChain(null, null);
    await settled();
    expect(h.header.currentId()).toBe("h2");
    // An archived chain is no landing.
    stored = "c0";
    h.views.openChain(null, null);
    await settled();
    expect(h.header.currentId()).toBe("h1");
  });

  // The bot slots read the panel's open items, by chain, and redraw when those change.
  it("marks the chain whose open item runs, and unmarks it when the items say it stopped", async () => {
    const laidOut = vi.spyOn(FakeElement.prototype, "getClientRects").mockReturnValue([{}]);
    const dot = (id: string) => fake(document.querySelector("#rail-chains")!.querySelector(`[data-chain="${id}"]`)!).querySelector(".bot-running") !== null;
    const workspace = Stream.all.find((s) => s.url === "/api/events")!;
    workspace.onmessage?.({ data: JSON.stringify({ type: "open-items-changed" }) });
    await settled();
    expect([dot("c1"), dot("c2")]).toEqual([false, true]);
    const was = open.splice(1);
    workspace.onmessage?.({ data: JSON.stringify({ type: "open-items-changed" }) });
    await settled();
    open.push(...was);
    expect(dot("c2")).toBe(false);
    laidOut.mockRestore();
  });

  it("says a link to no chain in the pane, opening no other chain in its place", async () => {
    const before = reads().length;
    h.views.openChain("gone", null);
    await settled();
    expect(h.content.join(" ")).toContain("chain: no chain gone");
    expect(reads().slice(before)).toEqual(["/api/continuous?chain=gone"]);
    expect(stored).not.toBe("gone");
  });

  // A Web Push names a session: another chain's head opens that chain.
  it("opens another chain's head as that chain, and a /chain switch the chain it named", async () => {
    h.views.select("h2");
    await settled();
    expect(h.views.chainId()).toBe("c2");
    expect(h.header.currentId()).toBe("h2");
    h.composer.switched?.("c1");
    await settled();
    expect(h.views.chainId()).toBe("c1");
    expect(h.header.currentId()).toBe("h1");
  });

  // ‹ from a child goes to the chain whose run launched it, which only the session's own row names.
  it("returns from a child to its launcher's chain", async () => {
    h.views.select("child");
    await settled();
    expect(reads()).toContain("/api/sessions/child");
    h.header.back();
    await settled();
    expect(h.views.chainId()).toBe("c2");
    expect(h.header.currentId()).toBe("h2");
  });

  // Every chain's items arrive in one read; the chat's tags, earlier options and callbacks read the chain on screen's.
  it("reads the topics of the chain on screen only, from the first read and after a switch", async () => {
    const topics = await import("./topics.js");
    const row = document.createElement("div");
    row.dataset.kind = "assistant";
    document.querySelector("#turns")!.append(row);
    topics.tagRow(row, "auth", () => {});
    topics.refreshTopicTags();
    const waiting = () => row.querySelector(".topic-tag")!.hasAttribute("data-waiting");
    // The first read started with no chain chosen and named c1.
    expect(h.views.chainId()).toBe("c1");
    expect([waiting(), topics.topicOpen("deploy"), topics.runTopic("r1"), topics.runTopic("r2")]).toEqual([true, false, "auth", undefined]);

    h.views.openChain("c2", null);
    await settled();
    expect([waiting(), topics.topicOpen("deploy"), topics.runTopic("r1"), topics.runTopic("r2")]).toEqual([false, true, undefined, "auth"]);
  });

  // A pre-chain item address opens in the first active chain: every item then was its.
  it("resolves #/conversation/item/<p> to the first active chain", async () => {
    h.views.openChain("c2", null);
    await settled();
    h.views.openChain(null, "auth");
    await settled();
    expect(h.views.chainId()).toBe("c1");
    expect(h.itemTurns).toHaveBeenCalledWith("/api/continuous/items/c1/auth/turns");
  });

  // A switch away and back is back at the row the reader left, in memory; a reply landed meanwhile dots ↓,
  // and a reader at the tail stays pinned there.
  it("returns to a chain where the reader left it, or pinned at the tail", async () => {
    const row = (kind: string, at: number, top: number): HTMLElement => {
      const el = document.createElement("div");
      Object.assign(el.dataset, { kind, at: String(at) });
      for (const [key, value] of Object.entries({ offsetTop: top, offsetHeight: 100 })) Object.defineProperty(el, key, { value });
      return el;
    };
    let rows = [row("user", 1, 0), row("assistant", 2, 100), row("user", 3, 200)];
    Object.assign(h.pane, { offsetTop: 0, scrollTop: 150, scrollHeight: 1000, querySelectorAll: () => rows });
    const toBottom = document.querySelector("#to-bottom")!;
    try {
      toBottom.setAttribute("data-show", "");
      h.views.openChain("c2", null);
      await settled();
      expect(h.keepScroll).not.toHaveBeenCalled();
      toBottom.removeAttribute("data-show"); // c2's reader is at its tail
      rows = [row("user", 1, 0), row("assistant", 2, 100), row("user", 3, 200), row("assistant", 4, 300)];
      h.pane.scrollHeight = 1200;
      h.views.openChain("c1", null);
      await settled();
      // The reply at 2 began 50px above the pane's top.
      expect(h.keepScroll).toHaveBeenCalledExactlyOnceWith(1050, true);
      expect(h.keepScroll.mock.invocationCallOrder[0]).toBeGreaterThan(h.renderSnapshot.mock.invocationCallOrder.at(-1)!);

      h.views.openChain("c2", null);
      await settled();
      h.views.openChain("c1", null);
      await settled();
      expect(h.keepScroll).toHaveBeenCalledOnce();
    } finally {
      toBottom.removeAttribute("data-show");
      Object.assign(h.pane, { scrollTop: 0, scrollHeight: 0, querySelectorAll: () => [] });
    }
  });

  // The row left may belong to a session paged in above the head: the return reads as many again before its one paint.
  it("returns to a chain with the earlier sessions the reader had paged in", async () => {
    before = { c2: ["e1", "e2", "e3"] };
    const toBottom = document.querySelector("#to-bottom")!;
    const row = document.createElement("div");
    Object.assign(row.dataset, { kind: "user", at: "1" });
    for (const [key, value] of Object.entries({ offsetTop: 0, offsetHeight: 100 })) Object.defineProperty(row, key, { value });
    Object.assign(h.pane, { offsetTop: 0, scrollTop: 50, scrollHeight: 1000, querySelectorAll: () => [row] });
    try {
      h.views.openChain("c2", null);
      await settled();
      // The short head opened with two of them; the pager brings the third.
      (h.appendPager.mock.calls.at(-1)![0] as () => void)();
      await settled();
      toBottom.setAttribute("data-show", "");
      h.views.openChain("c1", null);
      await settled();
      toBottom.removeAttribute("data-show");
      const from = reads().length;
      h.keepScroll.mockClear();
      h.views.openChain("c2", null);
      await settled();
      expect(reads().slice(from).filter((url) => url.endsWith("/history")).sort())
        .toEqual(["e1", "e2", "e3", "h2"].map((id) => `/api/sessions/${id}/history`));
      expect(h.keepScroll).toHaveBeenCalledExactlyOnceWith(950, false);
    } finally {
      toBottom.removeAttribute("data-show");
      Object.assign(h.pane, { scrollTop: 0, scrollHeight: 0, querySelectorAll: () => [] });
    }
  });

  // A head of six messages opens alone, so the read is the return's own; a rotation meanwhile puts the head
  // the reader left behind the new one, and the row may be in it.
  it("returns to a chain through every session down to the oldest the reader had, a rotation since included", async () => {
    before = { c2: ["e1", "e2"] };
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const res = await base(url, init);
      if (!/^\/api\/sessions\/h\d\/history$/.test(String(url))) return res;
      const turns = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: "" }));
      return Response.json({ ...(await res.json()) as object, turns });
    });
    const histories = (from: number) => reads().slice(from).filter((url) => url.endsWith("/history")).map((url) => url.split("/")[3]).sort();
    const toBottom = document.querySelector("#to-bottom")!;
    const row = document.createElement("div");
    Object.assign(row.dataset, { kind: "user", at: "1" });
    for (const [key, value] of Object.entries({ offsetTop: 0, offsetHeight: 100 })) Object.defineProperty(row, key, { value });
    Object.assign(h.pane, { offsetTop: 0, scrollTop: 50, scrollHeight: 1000, querySelectorAll: () => [row] });
    // The wrapped reads answer a few turns later than the suite's own.
    const to = async (id: string): Promise<void> => {
      h.views.openChain(id, null);
      await settled();
      await settled();
    };
    const away = async (): Promise<number> => {
      toBottom.setAttribute("data-show", "");
      await to("c1");
      toBottom.removeAttribute("data-show");
      h.keepScroll.mockClear();
      return reads().length;
    };
    try {
      let from = reads().length;
      await to("c2");
      expect(histories(from)).toEqual(["h2"]);
      (h.appendPager.mock.calls.at(-1)![0] as () => void)();
      await settled();
      await settled();
      from = await away();
      await to("c2");
      expect(histories(from)).toEqual(["e1", "h2"]);
      expect(h.keepScroll).toHaveBeenCalledExactlyOnceWith(950, false);

      from = await away();
      heads.c2 = "h3";
      before = { c2: ["h2", "e1", "e2"] };
      await to("c2");
      expect(histories(from)).toEqual(["e1", "h2", "h3"]);
      expect(h.keepScroll).toHaveBeenCalledExactlyOnceWith(950, false);
    } finally {
      heads.c2 = "h2";
      toBottom.removeAttribute("data-show");
      Object.assign(h.pane, { scrollTop: 0, scrollHeight: 0, querySelectorAll: () => [] });
    }
  });

  // The panel's rows of another chain navigate there first.
  it("opens another chain's item view from the status panel", async () => {
    h.drawer.itemView("auth", "c2");
    await settled();
    expect(h.views.chainId()).toBe("c2");
    expect(h.itemTurns).toHaveBeenLastCalledWith("/api/continuous/items/c2/auth/turns");
  });

  // Settings keeps the sidebar, whose item row is the way back: another chain's item leaves Settings for it.
  it("opens another chain's item from Settings, switching there and showing the chat", async () => {
    const views = await import("./views.js");
    vi.mocked(views.isChatVisible).mockReturnValue(false);
    vi.mocked(views.showChat).mockClear();
    try {
      await h.drawer.openItem({ problem: "auth", runs: [], status: "running" as const }, "c2");
      await settled();
      expect(h.views.chainId()).toBe("c2");
      expect(views.showChat).toHaveBeenCalled();
      expect(reads()).toContain("/api/sessions/h2/history");
    } finally {
      vi.mocked(views.isChatVisible).mockReturnValue(true);
    }
  });
});

// Real queue controls with deferred HTTP, drawn into the shell's own markup.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fake, installPage, type FakeDocument, type FakeElement } from "./dom.testkit.js";

const state = vi.hoisted(() => ({
  appendTurn: vi.fn(), fetch: vi.fn(), reload: vi.fn(), id: "a" as string | null, visible: true, transcriptOnly: false, session: "idle" as "idle" | "streaming",
  pane: { offsetWidth: 0, clientWidth: 0 },
  observed: [] as { target: unknown; options?: ResizeObserverOptions; fire: () => void }[],
  pagehide: null as (() => void) | null,
  reads: null as { onload: (() => void) | null; onerror: (() => void) | null; error: Error | null }[] | null,
}));
vi.mock("./chat.js", () => ({
  appendTurn: state.appendTurn, excerptText: (t: string, _role: string) => t.split("\n")[0], followTail: vi.fn(), scrollBottom: vi.fn(), turnsPane: state.pane,
}));
vi.mock("./attachments.js", () => ({ imageThumb: () => document.createElement("img") }));
vi.mock("./shortcut.js", () => ({ escapeKey: vi.fn(), letterKey: vi.fn() }));
// The take is voice.test.ts's; here only what the composer does with its events.
const take = vi.hoisted(() => ({
  on: null as { onEvent: (e: unknown) => void; onState: (s: string) => void } | null,
  stop: vi.fn(), cancel: vi.fn(), resume: vi.fn(),
  available: true,
}));
vi.mock("./voice.js", async (real) => ({
  ...await real<typeof import("./voice.js")>(),
  voiceAvailable: () => Promise.resolve(take.available),
  startTake: (on: NonNullable<typeof take.on>) => {
    take.on = on;
    on.onState("starting");
    return { stop: take.stop, cancel: take.cancel, resume: take.resume };
  },
}));

const node = (selector: string): FakeElement => fake(document.querySelector(selector));
/** The nodes on screen right now: a redraw replaces them even when it reads the same. */
const onScreen = (selector: string): FakeElement[] => [...node(selector).children];
const same = (before: FakeElement[], after: FakeElement[]): boolean =>
  before.length === after.length && before.every((el, i) => el === after[i]);

const settled = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
/** Enough of the Storage interface for a draft: the migration enumerates it. */
const storage = (entries: Map<string, string>) => ({
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, value: string) => entries.set(key, value),
  removeItem: (key: string) => entries.delete(key),
  key: (i: number) => [...entries.keys()][i] ?? null,
  get length() { return entries.size; },
});

let composer: typeof import("./composer.js");
let doc: FakeDocument;
let drafts: Map<string, string>;
let stored: Map<string, string>;
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  state.id = "a"; state.visible = true; state.transcriptOnly = false; state.session = "idle"; state.observed = [];
  drafts = new Map();
  stored = new Map();
  vi.stubGlobal("window", { addEventListener: (type: string, fn: () => void) => { if (type === "pagehide") state.pagehide = fn; } });
  doc = installPage();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("getComputedStyle", () => ({ maxHeight: "192px" }));
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly cb: () => void) {}
    observe(target: unknown, options?: ResizeObserverOptions) { state.observed.push({ target, options, fire: this.cb }); }
  });
  // A pasted screenshot: the reader hands back a data URL, synchronously
  // unless a test holds it in `reads`.
  state.reads = null;
  vi.stubGlobal("FileReader", class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    error: Error | null = null;
    result = "data:image/png;base64,AAAA";
    readAsDataURL() {
      if (state.reads) state.reads.push(this);
      else this.onload?.();
    }
  });
  vi.stubGlobal("fetch", state.fetch);
  // Drafts live in sessionStorage: another page shares this origin but never
  // this tab.
  vi.stubGlobal("sessionStorage", storage(drafts));
  vi.stubGlobal("localStorage", storage(stored));
  composer = await import("./composer.js");
  composer.initComposer({
    sessionId: () => state.id, sessionState: () => state.session,
    chatVisible: () => state.visible, setState: vi.fn(), reload: state.reload, continuous: () => false, transcriptOnly: () => state.transcriptOnly,
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function click(): void {
  node("#queue-recall").onclick!();
}

function type(text: string): void {
  const input = node("#input");
  input.value = text;
  input.oninput!();
}

function select(id: string): void {
  composer.saveDraft();
  state.id = id;
  composer.restoreDraft(id);
  composer.renderQueue([], []);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function recallPending(stage: "fetch" | "body") {
  const response = deferred<Response>();
  const body = deferred<{ messages: string[] }>();
  const json = vi.fn(() => body.promise);
  state.fetch.mockReturnValueOnce(stage === "fetch" ? response.promise : Promise.resolve({ ok: true, json }));
  click();
  await settled();
  if (stage === "body") expect(json).toHaveBeenCalledOnce();
  return async (messages: string[]) => {
    if (stage === "fetch") response.resolve(Response.json({ messages }));
    else body.resolve({ messages });
    await settled();
  };
}

// A content-box round is not delivered for a padding-only change, and the
// composer's bottom padding is the home-indicator inset the keyboard drops and
// pays back — measured that way, --dock-h stayed 34px short and the last
// transcript row sat under the input pill.
it("measures the dock's parts as border-box", () => {
  const dock = state.observed.filter((o) => o.target !== node("#input")).map((o) => o.options);
  expect(dock.length).toBe(2);
  expect(dock).toEqual(dock.map(() => ({ box: "border-box" })));
});

// The pane's two scrollbar gutters come out of its inset, so a reply's edges stay the dock's.
it("hands the pane half its scrollbar's width per edge", () => {
  Object.assign(state.pane, { offsetWidth: 980, clientWidth: 960 });
  state.observed.find((o) => o.target === node("#composer"))!.fire();
  expect(fake(document.querySelector("main")).style.getPropertyValue("--gutter")).toBe("10px");
});

// The height is read at the draft's width: a window resized under a draft reads it again.
it("re-reads the draft's height when its width changes, not its height", () => {
  const input = node("#input");
  type("a draft that fits one line here");
  const watch = state.observed.find((o) => o.target === input)!;
  const before = input.style.height;
  Object.defineProperty(input, "scrollHeight", { value: 60, configurable: true });
  watch.fire();
  expect(input.style.height).toBe(before);
  Object.defineProperty(input, "clientWidth", { value: 240, configurable: true });
  watch.fire();
  expect(input.style.height).toBe("60px");
});

// Voice mode hides an empty draft, where it measures 0 tall: shown again, it is
// read again, or the keyboard's draft is a clipped sliver.
it("re-reads the draft's height when it is shown again after display: none", () => {
  const input = node("#input");
  const watch = state.observed.find((o) => o.target === input)!;
  Object.defineProperty(input, "scrollHeight", { value: 0, configurable: true });
  Object.defineProperty(input, "clientWidth", { value: 0, configurable: true });
  watch.fire();
  expect(input.style.height).toBe("0px");
  Object.defineProperty(input, "scrollHeight", { value: 44, configurable: true });
  Object.defineProperty(input, "clientWidth", { value: 240, configurable: true });
  watch.fire();
  expect(input.style.height).toBe("44px");
});

// localStorage is readable by any script on this origin; a tab-scoped store is not.

it("keeps an unsent draft out of localStorage", () => {
  type("unsent operator secret");
  expect(drafts.get("pier.draft.a")).toBe("unsent operator secret");
  expect([...stored.keys()]).toEqual([]);
});

// A workbench upgraded mid-draft: what the old build wrote is still readable by
// any script on this origin, so the first load after it takes the drafts along and clears
// them. Only drafts — the other pier.* preferences belong in localStorage.
it("moves drafts left in localStorage into this tab and deletes them", async () => {
  stored.set("pier.draft.a", "pre-upgrade secret");
  stored.set("pier.draft.b", "another one");
  stored.set("pier.filesPrefs", "{}");
  drafts.set("pier.draft.b", "typed in this tab");

  vi.resetModules();
  composer = await import("./composer.js");
  composer.initComposer({
    sessionId: () => state.id, sessionState: () => "idle",
    chatVisible: () => state.visible, setState: vi.fn(), reload: state.reload, continuous: () => false, transcriptOnly: () => state.transcriptOnly,
  });

  expect([...stored.keys()]).toEqual(["pier.filesPrefs"]);
  expect(drafts.get("pier.draft.a")).toBe("pre-upgrade secret");
  // The tab's own draft is the newer one and survives the move.
  expect(drafts.get("pier.draft.b")).toBe("typed in this tab");
});

// A request the network dropped rejects with a stackless `TypeError: Load failed`: said in the pane, never left unhandled.
describe("a stop or a recall the network dropped", () => {
  it("says a stop that never reached the server, or that it refused, in the pane", async () => {
    state.fetch.mockRejectedValueOnce(new TypeError("Load failed"));
    node("#stop").onclick!();
    await settled();
    expect(state.appendTurn).toHaveBeenLastCalledWith("error", "Could not stop the turn: TypeError: Load failed");
    state.fetch.mockResolvedValueOnce(Response.json({ error: "nothing is running" }, { status: 409 }));
    node("#stop").onclick!();
    await settled();
    expect(state.appendTurn).toHaveBeenLastCalledWith("error", "nothing is running");
    expect(state.fetch).toHaveBeenLastCalledWith("/api/sessions/a/abort", { method: "POST" });
  });

  it("says a recall that never reached the server in the pane, and recalls again after it", async () => {
    state.fetch.mockRejectedValueOnce(new TypeError("Load failed"));
    click();
    await settled();
    expect(state.appendTurn).toHaveBeenCalledWith("error", "Could not recall queued messages: TypeError: Load failed");
    const finish = await recallPending("fetch");
    await finish(["recalled"]);
    expect(node("#input").value).toBe("recalled");
  });
});

describe("queue recall drafts", () => {
  it.each(["fetch", "body"] as const)("returns delayed %s messages to A without touching B", async (stage) => {
    type(" A draft \n");
    composer.renderQueue(["old queue"], []);
    const finish = await recallPending(stage);
    select("b");
    type(" B draft \n");
    composer.renderQueue([], ["B queue"]);
    const rows = onScreen("#queue-rows");
    const panel = node("#queue-panel").className;
    const input = node("#input");
    const height = input.style.height;
    await finish([" steer\nline ", "", "follow up\n"]);
    expect(input.value).toBe(" B draft \n");
    expect(drafts.get("pier.draft.b")).toBe(" B draft \n");
    expect(input.style.height).toBe(height);
    expect(doc.activeElement).not.toBe(input);
    expect(same(rows, onScreen("#queue-rows"))).toBe(true);
    expect(node("#queue-panel").className).toBe(panel);
    select("a");
    expect(input.value).toBe(" A draft \n\n steer\nline \n\nfollow up\n");
    select("b");
    select("a");
    expect(input.value).toBe(" A draft \n\n steer\nline \n\nfollow up\n");
  });

  it.each(["fetch", "body"] as const)("merges latest A input once after A-B-A during delayed %s", async (stage) => {
    type("original");
    const finish = await recallPending(stage);
    select("b");
    type("B stays");
    select("a");
    type(" edited A \n");
    composer.renderQueue([], ["new A queue"]);
    const rows = onScreen("#queue-rows");
    await finish(["recalled"]);
    const input = node("#input");
    expect(input.value).toBe(" edited A \n\nrecalled");
    expect(doc.activeElement).not.toBe(input);
    expect(same(rows, onScreen("#queue-rows"))).toBe(true);
    select("b");
    expect(input.value).toBe("B stays");
    select("a");
    expect(input.value).toBe(" edited A \n\nrecalled");
  });

  it.each(["typed meanwhile", "", " \n"])("uses the current edited draft %j in the same session", async (latest) => {
    type("old draft");
    composer.renderQueue(["recalled"], []);
    const finish = await recallPending("body");
    type(latest);
    await finish(["recalled", "second\nline"]);
    const expected = `${latest ? `${latest}\n` : ""}recalled\nsecond\nline`;
    expect(node("#input").value).toBe(expected);
    expect(drafts.get("pier.draft.a")).toBe(expected);
    expect(doc.activeElement).toBe(node("#input"));
    expect(onScreen("#queue-rows")).toEqual([]);
  });

  it("does not resurrect text sent while recall was pending", async () => {
    type("sent draft");
    const finish = await recallPending("body");
    state.fetch.mockResolvedValueOnce(Response.json({}));
    await composer.send("auto");
    expect(drafts.has("pier.draft.a")).toBe(false);
    type("next draft");
    await finish(["recalled"]);
    expect(node("#input").value).toBe("next draft\nrecalled");
    expect(state.fetch.mock.calls[1]?.[0]).toBe("/api/sessions/a/messages");
  });

  it("checkpoints A before its selection clears", async () => {
    node("#input").value = "A unsaved input";
    const finish = await recallPending("fetch");
    state.id = null;
    type("new session input");
    await finish(["recalled"]);
    expect(node("#input").value).toBe("new session input");
    expect(doc.activeElement).not.toBe(node("#input"));
    select("a");
    expect(node("#input").value).toBe("A unsaved input\nrecalled");
  });

  it("retains selected recalled text in the input when storage fills up", async () => {
    type("draft");
    const finish = await recallPending("body");
    vi.spyOn(sessionStorage, "setItem").mockImplementation(() => { throw new Error("quota exceeded"); });
    await finish([" first\n", "second"]);
    expect(node("#input").value).toBe("draft\n first\n\nsecond");
    expect(drafts.get("pier.draft.a")).toBe("draft");
    expect(state.appendTurn).toHaveBeenCalledWith("error",
      "Could not save recalled messages for session a: Error: quota exceeded\nRecalled messages (not saved):\n first\n\nsecond");
  });

  it.each(["getItem", "setItem"] as const)("shows an unsaved recovery copy if offscreen storage %s fails", async (method) => {
    type("A draft");
    const finish = await recallPending("body");
    select("b");
    type("B draft");
    composer.renderQueue([], ["B queue"]);
    const rows = onScreen("#queue-rows");
    vi.spyOn(sessionStorage, method).mockImplementation(() => { throw new Error("storage unavailable"); });
    await finish([" first\n", "second"]);
    expect(node("#input").value).toBe("B draft");
    expect(doc.activeElement).not.toBe(node("#input"));
    expect(same(rows, onScreen("#queue-rows"))).toBe(true);
    expect(drafts.get("pier.draft.a")).toBe("A draft");
    expect(drafts.get("pier.draft.b")).toBe("B draft");
    expect(state.appendTurn).toHaveBeenCalledWith("error",
      "Could not save recalled messages for session a: Error: storage unavailable\nRecalled messages (not saved):\n first\n\nsecond");
  });

  it.each([{ messages: [] }, { messages: ["recalled"] }])("preserves a newer authoritative queue for response $messages", async ({ messages }) => {
    const finish = await recallPending("body");
    composer.renderQueue([], ["new queue"]);
    const rows = onScreen("#queue-rows");
    await finish(messages);
    expect(same(rows, onScreen("#queue-rows"))).toBe(true);
  });

  it("keeps an empty response from changing the draft or focus", async () => {
    type("unchanged");
    const finish = await recallPending("body");
    await finish([]);
    expect(node("#input").value).toBe("unchanged");
    expect(doc.activeElement).not.toBe(node("#input"));
  });

  it.each(["focus", "view"])("does not steal focus after a %s change", async (change) => {
    const finish = await recallPending("body");
    if (change === "view") state.visible = false;
    else node("#send").focus();
    await finish(["recalled"]);
    expect(node("#input").value).toBe("recalled");
    expect(doc.activeElement).not.toBe(node("#input"));
  });

  it("coalesces same-session clicks through body parsing and allows the next recall", async () => {
    const finish = await recallPending("body");
    click();
    click();
    expect(state.fetch).toHaveBeenCalledOnce();
    await finish(["first"]);
    const next = await recallPending("fetch");
    await next(["second"]);
    expect(node("#input").value).toBe("first\nsecond");
    expect(state.fetch).toHaveBeenCalledTimes(2);
  });

  it("allows different sessions to recall concurrently and finish out of order", async () => {
    type("A");
    const finishA = await recallPending("body");
    select("b");
    type("B");
    const finishB = await recallPending("fetch");
    await finishB(["B recalled"]);
    await finishA(["A recalled"]);
    expect(node("#input").value).toBe("B\nB recalled");
    expect(drafts.get("pier.draft.a")).toBe("A\nA recalled");
    expect(state.fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/sessions/a/queue/recall", "/api/sessions/b/queue/recall",
    ]);
  });
});

// A `--after` task message is its sender's to cancel: shown, never recalled.
describe("parked task messages", () => {
  const parked = [{ messageId: "m1", runName: "review worker", text: "then run the tests" }];

  it("shows parked rows by run name with no queue actions when they are all there is", () => {
    composer.renderQueue([], [], parked);
    expect(node("#queue-panel").classList.contains("hidden")).toBe(false);
    expect(node("#queue-rows").textContent).toBe("after this turn · review workerthen run the tests");
    expect(node("#queue-label").textContent).toBe("Queued");
    expect(node("#queue-actions").classList.contains("hidden")).toBe(true);
  });

  it("counts them beside Pi's queue and keeps them across its queue-state events", () => {
    composer.renderQueue([], ["mine"], parked);
    expect(node("#queue-label").textContent).toBe("Queued · 2");
    expect(node("#queue-actions").classList.contains("hidden")).toBe(false);
    composer.renderQueue([], []);
    expect(onScreen("#queue-rows")).toHaveLength(1);
    expect(node("#queue-actions").classList.contains("hidden")).toBe(true);
    composer.dropParked("m1");
    expect(node("#queue-panel").classList.contains("hidden")).toBe(true);
  });
});

it("hides the box and the queue's actions in a transcript-only session, the queue itself still shown", () => {
  state.transcriptOnly = true;
  composer.updateComposer();
  composer.renderQueue([], ["queued by the run"]);
  expect(node("#composer").hasAttribute("data-transcript-only")).toBe(true);
  expect(node("#queue-panel").classList.contains("hidden")).toBe(false);
  expect(node("#queue-actions").classList.contains("hidden")).toBe(true);
  state.transcriptOnly = false;
  composer.updateComposer();
  expect(node("#composer").hasAttribute("data-transcript-only")).toBe(false);
});

// Both of Send's icons stay laid out for the cross-fade (style.css); Stop fades out unreachable.
it("turns Send into Queue and shows Stop while a turn streams, Stop inert once it ends", () => {
  const shape = () => [node("#send").hasAttribute("data-queue"), node("#send").title, node("#stop").hasAttribute("data-show"), node("#stop").inert];
  composer.updateComposer();
  expect(shape()).toEqual([false, "Send", false, true]);
  state.session = "streaming";
  composer.updateComposer();
  expect(shape()).toEqual([true, "Queue — delivered when the turn ends", true, false]);
  state.session = "idle";
  composer.updateComposer();
  expect(shape()).toEqual([false, "Send", false, true]);
});

describe("queue control failures", () => {
  it("shows the recall conflict reason", async () => {
    state.fetch.mockResolvedValueOnce(Response.json({ error: "Queue operation in progress" }, { status: 409 }));
    click();
    await settled();
    expect(state.appendTurn).toHaveBeenCalledWith("error", "Queue operation in progress");
  });

  it("allows retry after a failed recall without changing draft or queue", async () => {
    type("draft");
    composer.renderQueue([], ["queued"]);
    const rows = onScreen("#queue-rows");
    state.fetch.mockResolvedValueOnce(Response.json({ error: "Queue operation in progress" }, { status: 409 }));
    click();
    await settled();
    expect(node("#input").value).toBe("draft");
    expect(same(rows, onScreen("#queue-rows"))).toBe(true);
    const finish = await recallPending("fetch");
    await finish(["queued"]);
    expect(node("#input").value).toBe("draft\nqueued");
  });

  it("does not put a delayed recall error body in another session", async () => {
    let finish!: (value: unknown) => void;
    const json = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    state.fetch.mockResolvedValueOnce({ ok: false, json });
    click();
    await settled();
    expect(json).toHaveBeenCalledOnce();
    state.id = "b";
    finish({ error: "Queue operation in progress" });
    await settled();
    expect(state.appendTurn).not.toHaveBeenCalled();
    expect(state.reload).not.toHaveBeenCalled();
  });
});

describe("pending attachments", () => {
  const paste = (name: string): void => {
    node("#input").onpaste!({
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => new File(["png"], name, { type: "image/png" }) }],
        getData: () => "",
      },
    });
  };
  const staged = (): number => node("#image-strip").childElementCount;

  it("stages a file dropped on the transcript, and none in a transcript-only session", () => {
    state.fetch.mockResolvedValue(Response.json({ path: "/inbox/x.png" }));
    const pane = state.pane as unknown as { ondragover: (ev: unknown) => void; ondrop: (ev: unknown) => void };
    const drag = () => ({ preventDefault: vi.fn(), dataTransfer: { dropEffect: "copy", files: [new File(["png"], "drop.png", { type: "image/png" })] } });
    pane.ondrop(drag());
    expect(staged()).toBe(1);
    state.transcriptOnly = true;
    const over = drag();
    pane.ondragover(over);
    expect(over.dataTransfer.dropEffect).toBe("none");
    const drop = drag();
    pane.ondrop(drop);
    expect(drop.preventDefault).toHaveBeenCalled();
    expect(staged()).toBe(1);
  });

  it("uploads a file as it is attached, so Enter does not wait on it", async () => {
    state.fetch.mockResolvedValueOnce(Response.json({ path: "/inbox/shot.png" }));
    paste("shot.png");
    await settled();
    expect(state.fetch.mock.calls.map(([url]) => url)).toEqual(["/api/inbox"]);
  });

  it("leaves a session's staged files where they were when it comes back", () => {
    state.fetch.mockResolvedValue(Response.json({ path: "/inbox/x.png" }));
    paste("shot.png");
    paste("other.png");
    expect(staged()).toBe(2);
    select("b");
    expect(staged()).toBe(0);
    paste("b.png");
    expect(staged()).toBe(1);
    select("a");
    expect(staged()).toBe(2);
  });

  // A screenshot pasted and sent at once used to go out as text alone, the
  // image landing in the strip after the send — or in another session's.
  it("stages a file before its read lands, and the send waits for it", async () => {
    state.reads = [];
    paste("shot.png");
    expect(staged()).toBe(1);
    type("look");
    const sent = composer.send("auto");
    expect(staged()).toBe(0);
    state.fetch
      .mockResolvedValueOnce(Response.json({ path: "/inbox/shot.png" }))
      .mockResolvedValueOnce(Response.json({}, { status: 202 }));
    state.reads[0]!.onload!();
    await sent;
    expect(state.fetch.mock.calls.map(([url]) => url)).toEqual(["/api/inbox", "/api/sessions/a/messages"]);
    expect(JSON.parse(state.fetch.mock.calls[1]?.[1]?.body as string).text).toBe("look\n[shot.png](file:///inbox/shot.png)");
  });

  it("releases a vanished session's previews, never the open one's", () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    state.fetch.mockResolvedValue(Response.json({ path: "/inbox/x.png" }));
    paste("shot.png");
    select("b");
    paste("b.png");
    composer.dropStaged(["a", "b"]);
    expect(revoke).toHaveBeenCalledOnce();
    expect(staged()).toBe(1);
    select("a");
    expect(staged()).toBe(0);
  });

  it("names a failed upload's cause and gives the message and file back", async () => {
    state.reads = [];
    paste("shot.png");
    type("look");
    state.reads[0]!.error = new Error("permission denied");
    state.reads[0]!.onerror!();
    await composer.send("auto");
    expect(state.appendTurn).toHaveBeenCalledWith("error", "attachment upload failed — shot.png: permission denied");
    expect(node("#input").value).toBe("look");
    expect(staged()).toBe(1);
    state.fetch.mockResolvedValueOnce(Response.json({ error: "invalid file" }, { status: 400 }));
    state.reads[1]!.onload!();
    await composer.send("auto");
    expect(state.appendTurn).toHaveBeenLastCalledWith("error", "attachment upload failed — shot.png: invalid file");
  });
});

describe("the reply quote", () => {
  const noon = new Date(2024, 5, 1, 12, 0, 0).getTime();
  const source = { role: "assistant" as const, at: noon, text: "Merged.\n\n---\n[Deploy] | [Show diff]" };
  const strip = () => node("#quote-strip");

  it("shows the excerpt, buttons off, over the input until sent, and the send carries it", async () => {
    composer.setQuote(source);
    expect(strip().classList.contains("hidden")).toBe(false);
    expect(strip().textContent).toBe("Merged.");
    state.fetch.mockResolvedValueOnce(Response.json({}, { status: 202 }));
    type("ship it");
    await composer.send("auto");
    expect(JSON.parse(state.fetch.mock.calls[0]?.[1]?.body as string).text)
      .toBe("[re assistant 2024-06-01 12:00]\n> Merged.\n>\n> ---\n> [Deploy] | [Show diff]\n\nship it");
    expect(strip().classList.contains("hidden")).toBe(true);
  });

  it("goes with a message that opens with a path, and with its files", async () => {
    composer.setQuote(source);
    node("#input").onpaste!({
      clipboardData: { items: [{ kind: "file", getAsFile: () => new File(["png"], "shot.png", { type: "image/png" }) }], getData: () => "" },
    });
    state.fetch
      .mockResolvedValueOnce(Response.json({ path: "/inbox/shot.png" }))
      .mockResolvedValueOnce(Response.json({}, { status: 202 }));
    type("/Users/me/run.log");
    await composer.send("auto");
    expect(JSON.parse(state.fetch.mock.calls[1]?.[1]?.body as string).text)
      .toBe("[re assistant 2024-06-01 12:00]\n> Merged.\n>\n> ---\n> [Deploy] | [Show diff]\n\n/Users/me/run.log\n[shot.png](file:///inbox/shot.png)");
    expect(strip().classList.contains("hidden")).toBe(true);
  });

  it("goes with a one-segment path and is held for a skill ask, by the skill's name", async () => {
    composer.setSkills([{ name: "pier-deploy", description: "" }]);
    for (const text of ["/tmp", "/home some words"]) {
      composer.setQuote(source);
      state.fetch.mockResolvedValueOnce(Response.json({}, { status: 202 }));
      type(text);
      await composer.send("auto");
      expect(JSON.parse(state.fetch.mock.calls.at(-1)?.[1]?.body as string).text).toMatch(/^\[re assistant/);
    }
    composer.setQuote(source);
    state.fetch.mockResolvedValueOnce(Response.json({}, { status: 202 }));
    type("/deploy now");
    await composer.send("auto");
    expect(JSON.parse(state.fetch.mock.calls.at(-1)?.[1]?.body as string).text).toBe("/deploy now");
    expect(strip().textContent).toBe("Merged.");
  });

  it("stays staged past a command, and Esc on an empty draft drops it", async () => {
    composer.setQuote(source);
    state.fetch.mockResolvedValueOnce(Response.json({}, { status: 202 }));
    type("/status");
    await composer.send("auto");
    expect(JSON.parse(state.fetch.mock.calls[0]?.[1]?.body as string).text).toBe("/status");
    expect(strip().textContent).toBe("Merged.");
    const esc = { key: "Escape", preventDefault: vi.fn() } as unknown as KeyboardEvent;
    type("draft");
    node("#input").onkeydown!(esc);
    expect(strip().classList.contains("hidden")).toBe(false);
    type("");
    node("#input").onkeydown!(esc);
    expect(strip().classList.contains("hidden")).toBe(true);
    expect(esc.preventDefault).toHaveBeenCalledOnce();
  });

  it("is the session's, like its files, and goes on × or a next-step button never takes it", async () => {
    composer.setQuote(source);
    select("b");
    expect(strip().classList.contains("hidden")).toBe(true);
    select("a");
    expect(strip().textContent).toBe("Merged.");
    state.fetch.mockResolvedValueOnce(Response.json({}, { status: 202 }));
    await composer.send("auto", "Deploy");
    expect(JSON.parse(state.fetch.mock.calls[0]?.[1]?.body as string).text).toBe("Deploy");
    expect(strip().textContent).toBe("Merged.");
    fake(strip().querySelector("button")).onclick!();
    expect(strip().classList.contains("hidden")).toBe(true);
  });

  it("sends a next-step label as a reply to the bubble that offered it, the staged quote untouched", async () => {
    composer.setQuote({ role: "user", at: noon, text: "earlier" });
    state.fetch.mockResolvedValueOnce(Response.json({}, { status: 202 }));
    await composer.send("auto", "Deploy", source);
    expect(JSON.parse(state.fetch.mock.calls[0]?.[1]?.body as string).text)
      .toBe("[re assistant 2024-06-01 12:00]\n> Merged.\n>\n> ---\n> [Deploy] | [Show diff]\n\nDeploy");
    expect(strip().textContent).toBe("earlier");
  });
});

it("starts no optimistic turn for a continuous command", async () => {
  const setState = vi.fn();
  composer.initComposer({
    sessionId: () => "m1", sessionState: () => "idle",
    chatVisible: () => true, setState, reload: state.reload, continuous: () => true, transcriptOnly: () => false,
  });
  state.appendTurn.mockClear();
  state.fetch.mockResolvedValueOnce(Response.json({ sessionId: "m1", command: "status" }, { status: 202 }));
  type("/status");
  await composer.send("auto");
  expect(state.fetch.mock.calls[0]?.[0]).toBe("/api/continuous/messages");
  expect(setState).not.toHaveBeenCalled();
  expect(state.appendTurn).not.toHaveBeenCalled();
  // A command with an argument is a message to the chain, a turn like any other.
  state.fetch.mockResolvedValueOnce(Response.json({ sessionId: "m1" }, { status: 202 }));
  type("/status please");
  await composer.send("auto");
  expect(setState.mock.calls).toEqual([["streaming"]]);
  expect(state.appendTurn).toHaveBeenCalledWith("user", "/status please", false, expect.any(Number));
});

// A send names the pane's chain; `/chain <name>` answering `switched` moves the pane there, not to a new head.
it("sends the conversation's chain and follows a /chain switch", async () => {
  const switched = vi.fn();
  const headMoved = vi.fn();
  composer.initComposer({
    sessionId: () => "m1", sessionState: () => "idle", chatVisible: () => true, setState: vi.fn(), reload: state.reload,
    continuous: () => true, chain: () => "c2", switched, headMoved, transcriptOnly: () => false,
  });
  state.fetch.mockResolvedValueOnce(Response.json({ sessionId: "m1", chainId: "c2" }, { status: 202 }));
  type("hello");
  await composer.send("auto");
  expect(JSON.parse(state.fetch.mock.calls[0]?.[1]?.body as string)).toMatchObject({ text: "hello", chain: "c2" });
  state.fetch.mockResolvedValueOnce(Response.json({ chainId: "c3", switched: { id: "c3", name: "ops" } }, { status: 202 }));
  type("/chain ops");
  await composer.send("auto");
  expect(JSON.parse(state.fetch.mock.calls[1]?.[1]?.body as string).chain).toBe("c2");
  expect(switched).toHaveBeenCalledWith("c3");
  expect(headMoved).not.toHaveBeenCalled();
  // A chain with no head answers `/chain` to the pane itself.
  state.appendTurn.mockClear();
  state.fetch.mockResolvedValueOnce(Response.json({ chainId: "c2", answer: "✓ ops · 0 open · 0 waiting on you" }, { status: 202 }));
  type("/chain");
  await composer.send("auto");
  expect(state.appendTurn).toHaveBeenCalledWith("system", "✓ ops · 0 open · 0 waiting on you");
  expect(headMoved).not.toHaveBeenCalled();
});

// The item view's sends name the item on their first line, above a quote; a command names nothing.
it("stamps a send from the item view with its item, before the quote, and sends a command unstamped", async () => {
  composer.initComposer({
    sessionId: () => "m1", sessionState: () => "idle",
    chatVisible: () => true, setState: vi.fn(), reload: state.reload, continuous: () => true, item: () => "auth review", transcriptOnly: () => false,
  });
  state.appendTurn.mockClear();
  state.fetch.mockImplementation(async () => Response.json({ sessionId: "m1" }, { status: 202 }));
  composer.setQuote({ role: "assistant", at: Date.UTC(2024, 5, 1, 12), text: "Merged." });
  type("ship it");
  await composer.send("auto");
  const sent = (n: number) => JSON.parse(state.fetch.mock.calls[n]?.[1]?.body as string).text as string;
  expect(state.fetch.mock.calls[0]?.[0]).toBe("/api/continuous/messages");
  expect(sent(0)).toMatch(/^\[item: auth review\]\n\[re assistant .+\]\n> Merged\.\n\nship it$/);
  expect(state.appendTurn).toHaveBeenCalledWith("user", sent(0), false, expect.any(Number));
  type("/status");
  await composer.send("auto");
  expect(sent(1)).toBe("/status");
  type("/status please");
  await composer.send("auto");
  expect(sent(2)).toBe("/status please");
  // Queued, it reads as typed — Pi's queue holds the routed prompt, its language header first.
  composer.renderQueue([sent(0).split("\n\n").at(-1)!, sent(0), "[lang=en]\n[item: menu]\nand also deploy it"], []);
  expect(onScreen("#queue-rows").map((li) => li.textContent.includes("[item:"))).toEqual([false, false, false]);
  expect(onScreen("#queue-rows")[2]?.lastElementChild?.textContent).toBe("and also deploy it");
  state.fetch.mockReset();
});

describe("the chat-command completion", () => {
  const menu = () => node("#command-menu");
  const rows = () => onScreen("#command-menu").map((li) => li.textContent);
  const key = (init: Partial<KeyboardEvent>) => {
    const ev = { preventDefault: vi.fn(), ...init } as unknown as KeyboardEvent;
    node("#input").onkeydown!(ev);
    return ev;
  };
  const continuous = (on: boolean) => composer.initComposer({
    sessionId: () => "m1", sessionState: () => "idle",
    chatVisible: () => true, setState: vi.fn(), reload: state.reload, continuous: () => on, transcriptOnly: () => false,
  });

  it("lists every command with its line at a bare `/`, narrows on the prefix, hides on the exact word", () => {
    continuous(true);
    expect(menu().classList.contains("hidden")).toBe(true);
    type("/");
    expect(menu().classList.contains("hidden")).toBe(false);
    expect(rows()).toEqual(["/statuswhat is open — in flight, or waiting on you", "/newstart a new session now — or /new <text>, its first message", "/stopstop the reply in progress", "/skillsthe skills this session can run, by name", "/chainthe chains — or /chain <name>, new <name>, rename <name>, archive", "/doneclose an open item — /done <words from its name>"]);
    expect(onScreen("#command-menu")[0]!.getAttribute("aria-selected")).toBe("true");
    type("/st");
    expect(rows()).toEqual(["/statuswhat is open — in flight, or waiting on you", "/stopstop the reply in progress"]);
    type("/stop");
    expect(rows()).toEqual([]);
    expect(menu().classList.contains("hidden")).toBe(true);
    type("/stop now");
    expect(rows()).toEqual([]);
    type("status");
    expect(rows()).toEqual([]);
  });

  it("walks with the arrows, picks with Enter or Tab into the draft, and Enter then sends", async () => {
    continuous(true);
    type("/");
    const down = key({ key: "ArrowDown" });
    expect(down.preventDefault).toHaveBeenCalled();
    expect(onScreen("#command-menu").map((li) => li.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false", "false", "false"]);
    key({ key: "ArrowUp" });
    key({ key: "ArrowUp" });
    expect(onScreen("#command-menu")[5]!.getAttribute("aria-selected")).toBe("true");
    key({ key: "ArrowUp" });
    key({ key: "ArrowUp" });
    key({ key: "ArrowUp" });
    const enter = key({ key: "Enter" });
    expect(enter.preventDefault).toHaveBeenCalled();
    expect(node("#input").value).toBe("/stop");
    expect(menu().classList.contains("hidden")).toBe(true);
    expect(state.fetch).not.toHaveBeenCalled();
    state.fetch.mockResolvedValueOnce(Response.json({ sessionId: "m1", command: "stop" }, { status: 202 }));
    key({ key: "Enter" });
    await settled();
    expect(state.fetch.mock.calls[0]?.[0]).toBe("/api/continuous/messages");
    type("/n");
    key({ key: "Tab" });
    expect(node("#input").value).toBe("/new");
    // A tap picks too, without blurring the textarea; a finger that scrolled does not.
    type("/");
    const tap = (row: number, from: number, to: number): void => {
      onScreen("#command-menu")[row]!.onpointerdown!({ preventDefault: vi.fn(), clientY: from });
      onScreen("#command-menu")[row]!.onpointerup!({ clientY: to });
    };
    tap(1, 100, 140);
    expect(node("#input").value).toBe("/");
    tap(0, 100, 103);
    expect(node("#input").value).toBe("/status");
  });

  it("closes on Esc until the draft changes, and never opens outside the continuous conversation", () => {
    continuous(true);
    type("/");
    key({ key: "Escape" });
    expect(menu().classList.contains("hidden")).toBe(true);
    expect(key({ key: "ArrowDown" }).preventDefault).not.toHaveBeenCalled(); // the textarea's key again
    type("/s");
    expect(rows()).toHaveLength(3);
    continuous(false);
    type("/");
    expect(rows()).toEqual([]);
  });

  const skills = [
    { name: "pier-tasks", description: "Delegate work to a run." },
    { name: "pier-web", description: "Search the web." },
  ];

  it("lists the chain commands, then every skill with its description, as one list", () => {
    continuous(true);
    composer.setSkills(skills);
    type("/");
    expect(rows()).toEqual([
      "/statuswhat is open — in flight, or waiting on you", "/newstart a new session now — or /new <text>, its first message", "/stopstop the reply in progress", "/skillsthe skills this session can run, by name", "/chainthe chains — or /chain <name>, new <name>, rename <name>, archive", "/doneclose an open item — /done <words from its name>",
      "/skill:pier-tasksDelegate work to a run.", "/skill:pier-webSearch the web.",
    ]);
    type("/s");
    expect(rows()).toEqual(["/statuswhat is open — in flight, or waiting on you", "/stopstop the reply in progress", "/skillsthe skills this session can run, by name",
      "/skill:pier-tasksDelegate work to a run.", "/skill:pier-webSearch the web."]);
    // The exact chain word hides the list, skills that would match included.
    composer.setSkills([{ name: "stop-all", description: "x" }]);
    type("/stop");
    expect(rows()).toEqual([]);
  });

  it("matches a skill by its name alone, and never takes its full word as exact", () => {
    continuous(true);
    composer.setSkills(skills);
    type("/pier-t");
    expect(rows()).toEqual(["/skill:pier-tasksDelegate work to a run."]);
    type("/skill:pier-w");
    expect(rows()).toEqual(["/skill:pier-webSearch the web."]);
    type("/skill:pier-web");
    expect(rows()).toEqual(["/skill:pier-webSearch the web."]);
  });

  it("fills a skill with a trailing space that closes the list for the ask", () => {
    continuous(true);
    composer.setSkills(skills);
    type("/pier-w");
    key({ key: "Enter" });
    expect(node("#input").value).toBe("/skill:pier-web ");
    expect(menu().classList.contains("hidden")).toBe(true);
    expect(state.fetch).not.toHaveBeenCalled();
    type("/pier");
    onScreen("#command-menu")[0]!.onpointerdown!({ preventDefault: vi.fn(), clientY: 0 });
    onScreen("#command-menu")[0]!.onpointerup!({ clientY: 0 });
    expect(node("#input").value).toBe("/skill:pier-tasks ");
  });

  it("offers skills outside the continuous conversation, and nothing when there are none", () => {
    continuous(false);
    composer.setSkills(skills);
    type("/");
    expect(rows()).toEqual(["/skill:pier-tasksDelegate work to a run.", "/skill:pier-webSearch the web."]);
    type("/status");
    expect(rows()).toEqual([]);
    composer.setSkills([]);
    type("/");
    expect(rows()).toEqual([]);
    expect(menu().classList.contains("hidden")).toBe(true);
  });
});

describe("voice mode", () => {
  type Draft = FakeElement & { selectionStart: number; selectionEnd: number; readOnly?: boolean; setRangeText: (text: string, from: number, to: number) => void };
  let input: Draft;
  let bar: FakeElement & { releasePointerCapture: (id: number) => void };
  /** The textarea's selection and `setRangeText`'s default "preserve", as HTML specifies it: the DOM double lacks both. */
  beforeEach(async () => {
    input = node("#input") as Draft;
    input.selectionStart = input.selectionEnd = 0;
    input.setRangeText = (text, from, to) => {
      const v = input.value;
      input.value = v.slice(0, from) + text + v.slice(to);
      if (input.selectionStart > to) input.selectionStart += text.length - (to - from);
      else if (input.selectionStart > from) input.selectionStart = from;
      if (input.selectionEnd > to) input.selectionEnd += text.length - (to - from);
      else if (input.selectionEnd > from) input.selectionEnd = from + text.length;
    };
    Object.assign(input, { setSelectionRange: (from: number, to: number) => {
      input.selectionStart = from;
      input.selectionEnd = to;
    } });
    bar = node("#voice-hold") as typeof bar;
    Object.assign(bar, { setPointerCapture: vi.fn(), hasPointerCapture: vi.fn(() => true), releasePointerCapture: vi.fn() });
    take.on = null;
    await settled(); // the availability check
    node("#voice").onclick!(); // into voice mode
  });
  /** A pointer event on the bar, whose top edge is at 0. */
  const pointer = (type: string, y = 20, at = 0, x = 10) => {
    const ev = new Event(type);
    Object.defineProperties(ev, { button: { value: 0 }, pointerId: { value: 1 }, clientX: { value: x }, clientY: { value: y }, timeStamp: { value: at } });
    bar.dispatchEvent(ev);
  };
  const key = (k: string) => bar.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: k, repeat: false }));
  const typeAt = (text: string, caret: number) => {
    input.value = text;
    input.selectionStart = input.selectionEnd = caret;
    input.oninput!();
  };
  /** Pressed and held: the take runs until `pointer("pointerup", …, ≥ 300)`. */
  const holdAt = (text: string, caret: number) => {
    typeAt(text, caret);
    pointer("pointerdown");
  };
  const say = (type: string, text: string) => take.on!.onEvent({ type, text });
  const label = () => node("#voice-hold-label").textContent;
  /** The panel as the composer card shows it: its head while a take runs (style.css), the hint while held. */
  const panel = () => {
    const c = node("#composer");
    return { take: c.dataset.take ?? null, cancel: c.hasAttribute("data-cancel"), status: node("#voice-status").textContent, hint: node("#voice-hint").hidden ? null : node("#voice-hint").textContent, placeholder: input.getAttribute("placeholder") };
  };

  it("switches modes from the toggle and remembers voice mode", () => {
    const toggle = node("#voice");
    expect(toggle.hidden).toBe(false);
    expect([toggle.getAttribute("aria-pressed"), toggle.title, node("#composer").hasAttribute("data-voice")]).toEqual(["true", "Keyboard", true]);
    expect(stored.get("pier.voice")).toBe("on");
    toggle.onclick!();
    expect([toggle.getAttribute("aria-pressed"), toggle.title, node("#composer").hasAttribute("data-voice"), document.activeElement]).toEqual(["false", "Voice input", false, input]);
    expect(stored.has("pier.voice")).toBe(false);
    toggle.onclick!();
    expect(document.activeElement).not.toBe(input); // the phone's keyboard goes down
  });

  it("edits the draft on a tap between takes without leaving voice mode, and the next take follows the edit", () => {
    holdAt("", 0);
    say("final", "First.");
    pointer("pointerup", 20, 400);
    take.on!.onState("idle");
    input.focus();
    input.dispatchEvent(new Event("focus")); // the user's tap: the caret stays where it landed
    expect([document.activeElement, node("#composer").hasAttribute("data-voice"), input.readOnly]).toEqual([input, true, false]);
    typeAt("First, edited.", 14);
    pointer("pointerdown");
    expect(document.activeElement).not.toBe(input); // the press takes the keyboard down
    say("final", "Then more.");
    expect(input.value).toBe("First, edited. Then more.");
  });

  // The draft names the bot it is written to; a take speaks over that, and the name comes back after it.
  it("names the bot in the placeholder, under a take's own", async () => {
    const { setRecipient } = await import("./voice-input.js");
    setRecipient("Security");
    expect(panel().placeholder).toBe("Message Security…");
    holdAt("", 0);
    setRecipient("Main");
    expect(panel().placeholder).toBe("Speak now");
    pointer("pointerup", 20, 300);
    take.on!.onState("finishing");
    expect(panel().placeholder).toBe("Message Main…");
    setRecipient(undefined);
    expect(panel().placeholder).toBe("Message…");
  });

  it("hides the switch when the Console turns voice off, cancelling a take, and brings back the remembered mode with it", async () => {
    const { offerVoice } = await import("./voice-input.js");
    holdAt("", 0);
    take.available = false;
    await offerVoice();
    expect(take.cancel).toHaveBeenCalledOnce();
    const toggle = node("#voice");
    expect([toggle.hidden, toggle.getAttribute("aria-pressed"), toggle.title, node("#composer").hasAttribute("data-voice"), stored.get("pier.voice")])
      .toEqual([true, "false", "Voice input", false, "on"]);
    take.available = true;
    await offerVoice();
    expect([node("#voice").hidden, node("#composer").hasAttribute("data-voice")]).toEqual([false, true]);
  });

  it("keeps the draft unfocused for focus nobody asked for, and gives it the keyboard for /", async () => {
    composer.focusInput();
    expect(document.activeElement).not.toBe(input);
    const { letterKey } = vi.mocked(await import("./shortcut.js"));
    const slash = letterKey.mock.calls.find((c) => c[1][0] === "/")![3];
    slash();
    expect([node("#composer").hasAttribute("data-voice"), document.activeElement]).toEqual([false, input]);
  });

  it("holds: the panel's head and hint while the take runs, the release keeps the text in the draft and closes the head", () => {
    holdAt("ask: please", 5);
    expect(panel()).toEqual({ take: "starting", cancel: false, status: "Starting…", hint: "Release to finish · slide up to cancel", placeholder: "Speak now" });
    expect([node("#voice").disabled, input.readOnly, bar.hasAttribute("data-live")]).toEqual([true, true, true]);
    take.on!.onState("recording");
    expect(panel()).toMatchObject({ take: "recording", status: "Listening" });
    say("partial", "hel");
    say("final", "Hello. ");
    say("partial", "wor");
    expect(input.value).toBe("ask: Hello. worplease");
    expect(drafts.get("pier.draft.a")).toBe("ask: Hello. worplease");
    pointer("pointerup", 20, 300);
    expect(take.stop).toHaveBeenCalledOnce();
    take.on!.onState("finishing");
    expect(panel()).toMatchObject({ take: null, hint: null, placeholder: "Message…" });
    expect([label(), bar.getAttribute("aria-disabled")]).toEqual(["Finishing…", "true"]);
    say("final", "world.");
    take.on!.onEvent({ type: "done" });
    take.on!.onState("idle");
    expect(input.value).toBe("ask: Hello. world.please");
    expect([label(), bar.getAttribute("aria-disabled"), node("#voice").disabled, input.readOnly]).toEqual(["Hold to talk", "false", false, false]);
  });

  it("puts each take after the last, the caret moving with the take's end", () => {
    holdAt("Typed", 5);
    say("final", "First.");
    pointer("pointerup", 20, 400);
    take.on!.onState("idle");
    pointer("pointerdown");
    say("final", "Second one.");
    expect(input.value).toBe("Typed First. Second one.");
    expect([input.selectionStart, input.selectionEnd]).toEqual([24, 24]);
  });

  it("marks a slide past 64px above the bar as a pending cancel, undone by sliding back, done by releasing there", () => {
    holdAt("mine ", 5);
    take.on!.onState("recording");
    say("final", "Spoken.");
    pointer("pointermove", -65, 100);
    expect(panel()).toMatchObject({ cancel: true, status: "Release to cancel", hint: "Slide back to keep talking" });
    pointer("pointermove", -10, 200);
    expect(panel()).toMatchObject({ cancel: false, status: "Listening", hint: "Release to finish · slide up to cancel" });
    pointer("pointermove", -80, 300);
    pointer("pointerup", -80, 400);
    expect(take.cancel).toHaveBeenCalledOnce();
    expect(input.value).toBe("mine ");
    take.on!.onState("idle");
    expect(panel()).toMatchObject({ take: null, cancel: false });
  });

  it("turns a tap hands-free, and finishes on the next tap", () => {
    holdAt("", 0);
    pointer("pointerup", 22, 120);
    expect(take.stop).not.toHaveBeenCalled();
    expect([panel().take, panel().hint, label(), node("#voice-hold-stop").hidden, document.activeElement]).toEqual(["starting", null, "Tap to finish", false, bar]);
    pointer("pointerdown", 20, 2000);
    expect(take.stop).toHaveBeenCalledOnce();
  });

  it("turns a press the system took away hands-free, keeping what was said", () => {
    holdAt("", 0);
    say("final", "Kept.");
    pointer("pointercancel", 20, 50);
    expect([take.stop.mock.calls.length, take.cancel.mock.calls.length, label(), input.value]).toEqual([0, 0, "Tap to finish", "Kept."]);
  });

  it("starts hands-free from Enter or Space and finishes on the next", () => {
    key("Enter");
    expect([panel().take, label()]).toEqual(["starting", "Tap to finish"]);
    key(" ");
    expect(take.stop).toHaveBeenCalledOnce();
  });

  it("cancels from the head's ×, removing only what the take wrote", () => {
    holdAt("draft ", 6);
    say("final", "mine now");
    say("partial", " and this");
    node("#voice-cancel").onclick!();
    expect(take.cancel).toHaveBeenCalledOnce();
    expect(input.value).toBe("draft ");
    take.on!.onState("idle");
    pointer("pointerup", 20, 900); // the finger still down: nothing more to end
    expect(take.stop).not.toHaveBeenCalled();
  });

  it("cancels on Esc while the head is up, and leaves Esc alone while finishing", async () => {
    const { escapeKey } = vi.mocked(await import("./shortcut.js"));
    const [, , run, when] = escapeKey.mock.calls.find((c) => c[1] === "Cancel voice input")!;
    expect(when()).toBe(false);
    holdAt("", 0);
    expect(when()).toBe(true);
    run();
    expect(take.cancel).toHaveBeenCalledOnce();
    take.on!.onState("idle");
    expect(bar.releasePointerCapture).toHaveBeenCalledWith(1); // the finger still down holds nothing
    holdAt("", 0);
    pointer("pointerup", 20, 500);
    take.on!.onState("finishing");
    expect(when()).toBe(false);
  });

  it("follows the take's end in the draft unless the reader scrolled it a line away, and again once back", () => {
    // 20px a character, the panel's eight lines 240px; the take writes at the draft's end.
    Object.defineProperties(input, { scrollHeight: { get: () => Math.max(240, input.value.length * 20) }, clientHeight: { value: 240 } });
    holdAt("", 0);
    say("partial", "x".repeat(30));
    expect(input.scrollTop).toBe(360);
    input.scrollTop = 0; // scrolled up past a line
    say("partial", "x".repeat(40));
    expect(input.scrollTop).toBe(0);
    input.scrollTop = 560; // back at the end
    say("partial", "x".repeat(50));
    expect(input.scrollTop).toBe(760);
  });

  it("keeps the draft unfocused and in voice mode on a tap during a take", () => {
    holdAt("draft", 5);
    input.focus();
    input.dispatchEvent(new Event("focus"));
    expect(document.activeElement).toBe(bar); // the phone's keyboard stays down, hands-free still finishes from it
    expect(node("#composer").hasAttribute("data-voice")).toBe(true);
  });

  it("drops the partial on an error, says why, and closes the head", () => {
    holdAt("", 0);
    node("#voice-cancel").focus(); // tabbed to the ×: the focus must not fall to the page
    say("final", "Kept.");
    say("partial", " lost");
    take.on!.onEvent({ type: "error", message: "upstream closed" });
    take.on!.onState("idle");
    expect(input.value).toBe("Kept.");
    expect(state.appendTurn).toHaveBeenCalledWith("error", "voice input: upstream closed");
    expect([panel().take, document.activeElement]).toEqual([null, bar]);
  });

  it("cancels on a session switch, leaving the old draft without the take's text", () => {
    holdAt("draft ", 6);
    say("partial", "spoken");
    select("b");
    expect(take.cancel).toHaveBeenCalledOnce();
    expect(drafts.get("pier.draft.a")).toBe("draft ");
  });

  it("ends with its text kept where the draft leaves unasked, and writes nothing into the next one", async () => {
    const voice = await import("./voice-input.js");
    drafts.set("pier.draft.b", "other");
    holdAt("draft ", 6);
    say("final", "Spoken.");
    say("partial", "and mo");
    voice.endVoice();
    expect(take.cancel).toHaveBeenCalledOnce();
    take.on!.onState("idle"); // the take's own answer to its cancel
    expect(panel().take).toBe(null);
    say("final", "And more."); // a take that ended sends none; were one late, it has no span
    expect(input.value).toBe("draft Spoken. and mo");
    select("b"); // the rotation's own restoreDraft finds no take to cancel
    expect(take.cancel).toHaveBeenCalledOnce();
    expect(input.value).toBe("other");
    expect(drafts.get("pier.draft.a")).toBe("draft Spoken. and mo");
  });

  it("cancels when the page goes away", () => {
    holdAt("", 0);
    state.pagehide!();
    expect(take.cancel).toHaveBeenCalledOnce();
  });

  it("finishes the take on send and sends once its last sentence has settled", async () => {
    holdAt("", 0);
    say("partial", "half a sentence");
    state.fetch.mockResolvedValueOnce(Response.json({}, { status: 202 }));
    const sent = composer.send("auto");
    void composer.send("auto"); // a second Enter while the take settles
    expect(take.stop).toHaveBeenCalledOnce();
    expect(take.cancel).not.toHaveBeenCalled();
    expect(state.fetch).not.toHaveBeenCalled();
    say("final", "Half a sentence.");
    take.on!.onEvent({ type: "done" });
    take.on!.onState("idle");
    await sent;
    expect(state.fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(state.fetch.mock.calls[0]?.[1]?.body as string).text).toBe("Half a sentence.");
    expect(input.value).toBe("");
    expect(panel()).toMatchObject({ take: null, placeholder: "Message…" }); // empty, so the panel is the one-row bar again
  });

  it("keeps the draft unsent when the take it waited for fails", async () => {
    holdAt("", 0);
    say("final", "One.");
    const sent = composer.send("auto");
    take.on!.onEvent({ type: "error", message: "upstream closed" });
    take.on!.onState("idle");
    await sent;
    expect(state.fetch).not.toHaveBeenCalled();
    expect(input.value).toBe("One.");
  });

});

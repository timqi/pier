import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ModelRef, SessionEventPayload, SystemInputOrigin, ThinkingLevel } from "../core/types.js";
import { openDb } from "../db.js";
import type { Relay } from "./relay.js";
import { CodexRuntime, type CodexSession } from "./codex.js";
import { renderConfig, tomlString, type Obj, type Transport } from "./codex-wire.js";
import { RuntimeStore, type RuntimeSessionRow } from "./runtime-store.js";
import { clampThinking, type AdapterLaunch, type RuntimeContext } from "./runtimes.js";
import FIXTURES from "./codex.fixtures.json" with { type: "json" };

const logged = vi.hoisted(() => [] as string[]);
vi.mock("../log.js", () => {
  const at = (level: string) => (message: string, cause?: unknown) =>
    logged.push(`${level} ${message}${cause === undefined ? "" : `: ${String(cause)}`}`);
  return { logger: () => ({ debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }) };
});

// The recorded thread and turn every replayed frame is put on (shapes.md, out/e.jsonl).
const THREAD = "01a29440-135f-7cb1-8a0b-d05202c89049";
const TURN = "01a29440-1365-7752-9b6d-c306cb8efd85";
const TOKEN = "relay-token-0123456789abcdef";
const MODEL: ModelRef = { provider: "openai", id: "gpt-6.2-sol" };
const OTHER: ModelRef = { provider: "openai", id: "gpt-6.2-mini" };

type Heading = keyof typeof FIXTURES;

/** A recorded frame, its `_note` dropped, put on `turnId` of the test's thread. */
function fx(heading: Heading, index = 0, turnId = TURN): Obj {
  const { _note, ...frame } = structuredClone(FIXTURES[heading][index]) as Obj;
  const params = frame.params as Obj | undefined;
  if (params && "threadId" in params) params.threadId = THREAD;
  if (params && "turnId" in params) params.turnId = turnId;
  if (params && typeof params.turn === "object") (params.turn as Obj).id = turnId;
  return frame;
}

const item = (frame: Obj): Obj => (frame.params as Obj).item as Obj;

function userMessage(clientId: string, text: string, turnId = TURN): Obj[] {
  return ["item/started userMessage with clientId (a steer's)", "item/completed userMessage"].map((h, i) => {
    const frame = fx(h as Heading, 0, turnId);
    Object.assign(item(frame), { id: `user-${clientId}`, clientId, content: [{ type: "text", text, text_elements: [] }] });
    if (i === 0) frame.method = "item/started";
    return frame;
  });
}

function finalAnswer(text: string, turnId = TURN, id = "msg_final"): Obj[] {
  const started = fx("item/started agentMessage", 0, turnId);
  Object.assign(item(started), { id, phase: "final_answer" });
  const delta = fx("item/agentMessage/delta", 0, turnId);
  Object.assign(delta.params as Obj, { itemId: id, delta: text.slice(0, 3) });
  const done = fx("item/completed agentMessage (final answer)", 0, turnId);
  Object.assign(item(done), { id, text });
  return [started, delta, done];
}

function completed(turnId = TURN, status = "completed"): Obj {
  const frame = fx("turn/completed, completed", 0, turnId);
  const turn = (frame.params as Obj).turn as Obj;
  // The summary view repeats the final answer `finalAnswer` streamed, under its id.
  if (status === "completed") ((turn.items as Obj[])[0]!).id = "msg_final";
  else Object.assign(turn, { status, items: [], itemsView: "notLoaded" });
  return frame;
}

/** A command, a thinking summary and the closing answer: the turn every test plays. */
function work(turnId = TURN): Obj[] {
  const [rs, rsDone] = [fx("item/started + item/completed reasoning (effort high, summary detailed)", 0, turnId), fx("item/started + item/completed reasoning (effort high, summary detailed)", 1, turnId)];
  // This provider sends an empty summary (shapes.md); a reasoning model's carries text.
  item(rsDone).summary = ["Reading the file first."];
  return [rs, rsDone, fx("item/started commandExecution", 0, turnId), fx("item/completed commandExecution", 0, turnId), fx("thread/tokenUsage/updated", 0, turnId)];
}

// ---- The fake app-server --------------------------------------------------------

type Reply = { result: unknown } | { error: { code: number; message: string } } | "hold";

class FakeCodex implements Transport {
  readonly pid = 4242;
  readonly sent: Obj[] = [];
  private readonly lines: ((line: string) => void)[] = [];
  private readonly exits: ((reason: string) => void)[] = [];
  dead?: string;
  closed = false;
  turnIds = [TURN];
  history: Obj[] = [];
  constructor(readonly env: NodeJS.ProcessEnv, readonly handlers: Partial<Record<string, (params: Obj) => Reply>> = {}) {}

  write(line: string): void {
    if (this.dead) throw new Error(this.dead);
    const frame = JSON.parse(line) as Obj;
    this.sent.push(frame);
    if (typeof frame.method !== "string") return;
    const reply = this.handlers[frame.method]?.(frame.params as Obj) ?? this.answer(frame.method);
    if (reply !== "hold") queueMicrotask(() => this.push({ id: frame.id, ...reply }));
  }

  private answer(method: string): Reply {
    switch (method) {
      case "thread/start":
      case "thread/resume":
        return { result: (fx("thread/start", 1) as { result: unknown }).result };
      case "turn/start": {
        const result = structuredClone((fx("turn/start with clientUserMessageId and effort", 1) as { result: { turn: Obj } }).result);
        result.turn.id = this.turnIds.shift() ?? "turn-x";
        return { result };
      }
      case "turn/steer":
        return { result: { turnId: TURN } };
      case "thread/turns/list":
        return { result: { data: this.history, itemsRevision: 1, nextCursor: null, backwardsCursor: null } };
      default:
        return { result: {} };
    }
  }

  push(frame: Obj): void {
    for (const fn of this.lines) fn(JSON.stringify(frame));
  }

  play(frames: Obj[]): void {
    frames.forEach((f) => this.push(f));
  }

  requests(method: string): Obj[] {
    return this.sent.filter((f) => f.method === method).map((f) => f.params as Obj);
  }

  die(reason: string): void {
    if (this.dead) return;
    this.dead = reason;
    for (const fn of this.exits) fn(reason);
  }

  onLine(fn: (line: string) => void): void {
    this.lines.push(fn);
  }

  onExit(fn: (reason: string) => void): void {
    this.exits.push(fn);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.die("codex app-server exited (closed)");
  }
}

// ---- The harness ------------------------------------------------------------------

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(opts: { handlers?: FakeCodex["handlers"]; compactAt?: number; thinking?: ThinkingLevel } = {}) {
  logged.length = 0;
  const db = openDb(":memory:");
  const home = mkdtempSync(join(tmpdir(), "pier-codex-"));
  onTestFinished(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  const store = new RuntimeStore(db);
  const revoked: string[] = [];
  const spawned: { binary: string; env: NodeJS.ProcessEnv; redact: (s: string) => string; fake: FakeCodex }[] = [];
  const relay = {
    mint: async (provider: string) => ({ token: TOKEN, url: `http://127.0.0.1:9/${provider}` }),
    revoke: (token: string) => void revoked.push(token),
  } as unknown as Relay;
  const capability = { id: MODEL.id, reasoning: true, effort: "xhigh" as const };
  const ctx: RuntimeContext = {
    runtime: "codex",
    store,
    relay,
    home,
    env: (extra = {}) => ({ CODEX_HOME: home, NO_PROXY: "127.0.0.1,localhost", ...extra }),
    binary: async () => ({ path: "/opt/codex", version: "0.179.0" }),
    clampThinking: async (_model, level) => clampThinking(level, capability),
    models: async () => [MODEL, OTHER],
    modelInfo: async () => ({ contextWindow: 272_000, capability }),
    cheapModel: () => undefined,
    suggestTitle: () => undefined,
  };
  let ids = 0;
  const runtime = new CodexRuntime(ctx, {
    spawn: (binary, env, redact) => {
      const fake = new FakeCodex(env, opts.handlers);
      spawned.push({ binary, env, redact, fake });
      return fake;
    },
    timeoutMs: 1_000,
    abortWaitMs: 50,
    newId: () => `in-${++ids}`,
  });
  onTestFinished(() => runtime.disposeAll());
  const launch: AdapterLaunch = { role: "worker", skills: [], ...(opts.compactAt ? { compactAt: opts.compactAt } : {}) };
  const row = (over: Partial<RuntimeSessionRow> = {}): RuntimeSessionRow => {
    const id = over.id ?? "sess-1";
    store.createSession({ id, runtime: "codex", cwd: "/w/a", createdAt: 1, model: MODEL, prompt: { text: "You are a worker.", blocks: [] }, ...(opts.thinking ? { thinking: opts.thinking } : {}), ...over } as Parameters<RuntimeStore["createSession"]>[0]);
    return store.getSession(id)!;
  };
  const open = async (over: Partial<RuntimeSessionRow> = {}) => {
    const session = (await runtime.create(row(over), launch)) as CodexSession;
    const events: SessionEventPayload[] = [];
    session.subscribe((e) => events.push(e));
    return { session, events, fake: spawned.at(-1)!.fake };
  };
  return { store, runtime, launch, row, open, spawned, revoked, home };
}

const types = (events: SessionEventPayload[]) => events.map((e) => e.type);
const states = (store: RuntimeStore, id = "sess-1") => store.inputs(id).map((r) => `${r.inputId}:${r.state}`);

// ---- Tests ----------------------------------------------------------------------

describe("codex app-server", () => {
  it("renders config.toml 0600 with each provider's bare relay URL and its token only in the env", async () => {
    const { open, spawned, home } = setup();
    await open();
    const file = join(home, "config.toml");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const toml = readFileSync(file, "utf8");
    expect(toml).toContain('[model_providers.pier-openai]\nname = "pier-openai"\nbase_url = "http://127.0.0.1:9/openai"\nenv_key = "PIER_CODEX_TOKEN_1"\nwire_api = "responses"\nrequires_openai_auth = false');
    for (const line of ["project_doc_max_bytes = 0", "[agents]\nenabled = false", "goals = false", "sleep_tool = false", "unbounded_connection_retries = false", "[skills]\ninclude_instructions = false", 'exclude = ["PIER_CODEX_TOKEN_1"]']) {
      expect(toml).toContain(line);
    }
    expect(toml).not.toContain(TOKEN);
    const [{ binary, env, fake }] = spawned as [typeof spawned[number]];
    expect(binary).toBe("/opt/codex");
    expect(env.PIER_CODEX_TOKEN_1).toBe(TOKEN);
    const init = fake.requests("initialize")[0]!;
    expect(init.capabilities).toEqual({ experimentalApi: true });
  });

  it("escapes TOML strings and quotes a provider name that is not a bare key", () => {
    expect(tomlString('a"b\\c\n\u0001é')).toBe('"a\\"b\\\\c\\u000a\\u0001é"');
    const toml = renderConfig([{ name: "pier-my provider", url: "http://x", envKey: "K" }]);
    expect(toml).toContain('[model_providers."pier-my provider"]');
  });

  it("refuses with notOnPath when the CLI is absent", async () => {
    const { runtime, row, launch } = setup();
    const ctx = (runtime as unknown as { ctx: RuntimeContext }).ctx;
    ctx.binary = async () => undefined;
    await expect(runtime.create(row(), launch)).rejects.toThrow(/codex is not on the service's PATH/);
  });

  it("declines an approval request and an unowned one; drops an unowned notification", async () => {
    const { open } = setup();
    const { fake, events } = await open();
    fake.push(fx("Server→client request item/commandExecution/requestApproval, and the decline sent"));
    fake.push({ id: 9, method: "item/tool/requestUserInput", params: { threadId: "someone-else" } });
    fake.push({ id: 10, method: "some/new/request", params: {} });
    fake.push({ method: "item/started", params: { threadId: "someone-else", turnId: "t", item: {} } });
    expect(fake.sent.filter((f) => f.method === undefined)).toEqual([
      { id: 0, result: { decision: "decline" } },
      { id: 9, result: { answers: {} } },
      { id: 10, error: { code: -32601, message: "Pier does not answer some/new/request" } },
    ]);
    expect(events).toContainEqual({ type: "error", message: expect.stringContaining("item/commandExecution/requestApproval") });
    expect(logged).toContainEqual(expect.stringMatching(/warn codex item\/started for thread someone-else has no owner, dropped/));
  });

  it("never writes the relay token to argv or a log line", async () => {
    const { open, spawned } = setup();
    const { session, fake } = await open();
    const done = session.prompt("hi");
    await tick();
    fake.play([...userMessage("in-1", "hi"), ...work(), ...finalAnswer("hello"), completed()]);
    await done;
    fake.die("codex app-server exited (signal SIGKILL)");
    expect(spawned[0]!.redact(`auth ${TOKEN} failed`)).toBe("auth [token] failed");
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.filter((l) => l.includes(TOKEN))).toEqual([]);
    expect(JSON.stringify(fake.sent)).not.toContain(TOKEN);
  });
});

describe("CodexSession turns", () => {
  it("opens a thread with Pier's prompt, policy, identity, window and cap", async () => {
    const { open, store } = setup({ compactAt: 150_000 });
    const { fake } = await open();
    expect(fake.requests("thread/start")).toEqual([{
      model: MODEL.id,
      modelProvider: "pier-openai",
      cwd: "/w/a",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      developerInstructions: "You are a worker.",
      config: {
        "shell_environment_policy.set.PIER_SESSION_ID": "sess-1",
        model_auto_compact_token_limit: 150_000,
        model_context_window: 272_000,
      },
    }]);
    expect(store.getSession("sess-1")!.nativeId).toBe(THREAD);
  });

  it("streams text, thinking and a tool call, and moves the receipt handed → confirmed → settled", async () => {
    const { open, store } = setup();
    const { session, events, fake } = await open();
    const done = session.prompt("read the note");
    await tick();
    expect(session.state).toBe("streaming");
    expect(fake.requests("turn/start")).toEqual([{
      threadId: THREAD, clientUserMessageId: "in-1", effort: "medium",
      input: [{ type: "text", text: "read the note", text_elements: [] }],
    }]);
    expect(states(store)).toEqual(["in-1:handed"]);
    fake.play(userMessage("in-1", "read the note"));
    expect(states(store)).toEqual(["in-1:confirmed"]);
    fake.play([...work(), ...finalAnswer("hello")]);
    expect(states(store)).toEqual(["in-1:confirmed"]);
    fake.push(completed());
    await done;
    expect(states(store)).toEqual(["in-1:settled"]);
    expect(store.inputs("sess-1")[0]!.tokens).toBe(8598);
    expect(session.state).toBe("idle");
    expect(events.filter((e) => e.type !== "queue-state").map((e) => (e.type === "tool-start" || e.type === "tool-end" ? `${e.type}:${e.toolCallId}` : e.type))).toEqual([
      "state", "turn-start", "user-message", "thinking-delta",
      "tool-start:exec-1176ef8d-97d4-4053-b5a1-1ed9ad53bf0c", "tool-end:exec-1176ef8d-97d4-4053-b5a1-1ed9ad53bf0c",
      "text-start", "text-delta", "text-delta", "turn-end", "state",
    ]);
    expect(events).toContainEqual({ type: "tool-start", toolCallId: "exec-1176ef8d-97d4-4053-b5a1-1ed9ad53bf0c", toolName: "bash", args: { command: "cat note.txt" } });
    expect(events).toContainEqual({ type: "tool-end", toolCallId: "exec-1176ef8d-97d4-4053-b5a1-1ed9ad53bf0c", isError: false, output: "hello\n" });
    expect(events).toContainEqual({ type: "thinking-delta", text: "Reading the file first." });
    const end = events.find((e) => e.type === "turn-end");
    expect(end).toMatchObject({ type: "turn-end", text: "hello", meta: { tokens: 8598 } });
    expect(session.contextUsage).toEqual({ tokens: 8598, contextWindow: 258_400, compactAt: 258_400 });
  });

  it("drops <say> tags from the answer and replays it the same, and titles the session from it", async () => {
    const { open, runtime, store } = setup();
    const asked: string[][] = [];
    (runtime as unknown as { ctx: RuntimeContext }).ctx.suggestTitle = () => async (first, reply) => (asked.push([first, reply]), "Note");
    const { session, events, fake } = await open();
    const done = session.prompt("read the note");
    await tick();
    fake.play([...userMessage("in-1", "read the note"), ...finalAnswer("<say>hello</say>"), completed()]);
    await done;
    await tick();
    expect(events.find((e) => e.type === "turn-end")).toMatchObject({ text: "hello" });
    expect(asked).toEqual([["read the note", "hello"]]);
    expect(events).toContainEqual({ type: "renamed", title: "Note" });
    expect(store.getSession("sess-1")!.title).toBe("Note");
    const items = [...userMessage("in-1", "read the note"), ...finalAnswer("<say>hello</say>")].filter((f) => f.method === "item/completed").map((f) => item(f));
    fake.history = [{ id: TURN, clientTurnId: null, items, itemsView: "full", status: "completed", error: null, startedAt: 1, completedAt: 2, durationMs: 1 }];
    const history = await runtime.readHistory(store.getSession("sess-1")!);
    expect(history.map((t) => t.text)).toEqual(["read the note", "hello"]);
  });

  it("does not end a turn on an ask-the-user message, and renders it as assistant text", async () => {
    const { open } = setup();
    const { session, events, fake } = await open();
    const done = session.prompt("ask me");
    await tick();
    fake.play(userMessage("in-1", "ask me"));
    fake.push(fx("item/completed agentMessage, delivery \"async\" (send_message_to_user_async)"));
    expect(session.state).toBe("streaming");
    expect(events.slice(-2)).toEqual([{ type: "text-start" }, { type: "text-delta", text: "probe hello" }]);
    fake.play([...finalAnswer("done"), completed()]);
    await done;
    expect(events.find((e) => e.type === "turn-end")).toMatchObject({ text: "done", earlier: "probe hello" });
  });

  it("holds a system input as pending until its echo, and an append seed rides the next prompt", async () => {
    const { open, store } = setup();
    const { session, events, fake } = await open();
    const seed: SystemInputOrigin = { kind: "session-seed", reason: "new", previousSessionId: null };
    await session.systemInput("seed text", seed, "append");
    expect(events).toContainEqual(expect.objectContaining({ type: "system-input", text: "seed text", origin: seed }));
    const origin: SystemInputOrigin = { kind: "task-delegation", taskId: "t", runId: "r", sourceSessionId: null };
    const done = session.systemInput("do the task", origin, "prompt");
    await tick();
    expect(await session.pendingSystemInputs()).toEqual([origin]);
    expect((fake.requests("turn/start")[0]!.input as Obj[])[0]!.text).toBe("seed text\n\ndo the task");
    fake.play(userMessage("in-2", "seed text\n\ndo the task"));
    expect(await session.pendingSystemInputs()).toEqual([]);
    expect(events.filter((e) => e.type === "system-input").map((e) => (e as { text: string }).text)).toEqual(["seed text", "do the task"]);
    fake.play([...finalAnswer("ok"), completed()]);
    await done;
    expect(states(store)).toEqual(["in-1:carried", "in-2:settled"]);
  });

  it("batches follow-ups into one message at turn end, and clearQueue recalls them", async () => {
    const { open } = setup();
    const { session, events, fake } = await open();
    fake.turnIds = [TURN, "turn-2"];
    void session.prompt("first");
    await tick();
    fake.play(userMessage("in-1", "first"));
    await session.followUp("a");
    await session.followUp("b");
    expect(await session.pendingQueue()).toEqual({ steering: [], followUp: ["a", "b"] });
    fake.play([...finalAnswer("one"), completed()]);
    await tick();
    expect(fake.requests("turn/start").map((p) => (p.input as Obj[])[0]!.text)).toEqual(["first", "a\n\nb"]);
    expect(session.state).toBe("streaming");
    fake.play(userMessage("in-2", "a\n\nb", "turn-2"));
    expect(events.filter((e) => e.type === "user-message").map((e) => (e as { text: string }).text)).toEqual(["first", "a", "b"]);
    await session.followUp("c");
    expect(await session.clearQueue()).toEqual({ steering: [], followUp: ["c"] });
    fake.play([...finalAnswer("two", "turn-2"), completed("turn-2")]);
    await tick();
    expect(fake.requests("turn/start")).toHaveLength(2);
    expect(session.state).toBe("idle");
  });

  it("steers into the running turn, and a steer that lost the race becomes a prompt", async () => {
    const { open, store } = setup();
    const { session, fake } = await open();
    fake.turnIds = [TURN, "turn-2"];
    void session.prompt("first");
    await tick();
    fake.play(userMessage("in-1", "first"));
    await session.steer("also this");
    expect(fake.requests("turn/steer")).toEqual([{ threadId: THREAD, expectedTurnId: TURN, clientUserMessageId: "in-2", input: [{ type: "text", text: "also this", text_elements: [] }] }]);
    fake.play([...userMessage("in-2", "also this"), ...finalAnswer("both"), completed()]);
    await tick();
    expect(states(store)).toEqual(["in-1:settled", "in-2:settled"]);

    // Lost: the turn ended between the steer's send and its answer.
    void session.prompt("second");
    await tick();
    const lost = setupSteerRace(fake);
    await session.steer("late");
    await tick();
    expect(lost.calls).toBe(1);
    expect(fake.requests("turn/start").at(-1)).toMatchObject({ clientUserMessageId: "in-4", input: [{ text: "late" }] });
  });

  it("aborts with turn/interrupt then thread/backgroundTerminals/clean, and a late item updates the ended turn", async () => {
    const { open } = setup();
    const { session, events, fake } = await open();
    void session.prompt("sleep");
    await tick();
    fake.play([...userMessage("in-1", "sleep"), fx("item/started commandExecution")]);
    const aborting = session.abort();
    await tick();
    fake.push(completed(TURN, "interrupted"));
    await aborting;
    expect(fake.sent.filter((f) => typeof f.method === "string" && f.method !== "initialize").map((f) => f.method)).toEqual([
      "thread/start", "turn/start", "turn/interrupt", "thread/backgroundTerminals/clean",
    ]);
    expect(events.find((e) => e.type === "turn-end")).toMatchObject({ partial: true });
    const late = fx("item/completed commandExecution after interrupt + backgroundTerminals/clean");
    Object.assign(item(late), { id: "exec-1176ef8d-97d4-4053-b5a1-1ed9ad53bf0c" });
    fake.push(late);
    expect(events.at(-1)).toEqual({ type: "tool-end", toolCallId: "exec-1176ef8d-97d4-4053-b5a1-1ed9ad53bf0c", isError: true, output: "" });
    expect(logged.filter((l) => l.startsWith("warn"))).toEqual([]);
  });

  it("surfaces a turn failed by a dead endpoint, retries named once", async () => {
    const { open } = setup();
    const { session, events, fake } = await open();
    const done = session.prompt("hi");
    await tick();
    fake.play([...userMessage("in-1", "hi"), fx("error notification, retrying and final"), fx("error notification, retrying and final"), fx("error notification, final (willRetry false)")]);
    const failed = fx("turn/completed, failed (relay gone)");
    fake.push(failed);
    await done;
    expect(events.filter((e) => e.type === "error")).toEqual([
      { type: "error", message: "model request failed (Reconnecting... 1/5) — retrying" },
      { type: "error", message: "Connection failed: error sending request" },
    ]);
    expect(events.find((e) => e.type === "turn-end")).toMatchObject({ error: "Connection failed: error sending request" });
  });

  it("fails a killed app-server's turn with an unknown outcome, never re-sends it, and starts a new one", async () => {
    const { open, store, spawned, revoked } = setup();
    const { session, events, fake } = await open();
    const done = session.prompt("work");
    await tick();
    fake.play(userMessage("in-1", "work"));
    fake.die("codex app-server exited (signal SIGKILL)");
    await done;
    expect(events.filter((e) => e.type === "error")).toEqual([{ type: "error", message: expect.stringMatching(/^codex app-server exited \(signal SIGKILL\) — the turn was lost/) }]);
    expect(states(store)).toEqual(["in-1:confirmed"]);
    expect(revoked).toEqual([TOKEN]);
    expect(session.state).toBe("idle");
    const next = session.prompt("again");
    await tick();
    expect(spawned).toHaveLength(2);
    const fresh = spawned[1]!.fake;
    expect(fresh.requests("thread/resume")).toHaveLength(0); // nothing settled yet: started over
    expect(fresh.requests("turn/start").map((p) => p.clientUserMessageId)).toEqual(["in-2"]);
    fresh.play([...userMessage("in-2", "again"), ...finalAnswer("ok"), completed()]);
    await next;
  });

  /** A session whose app-server died, the next thread/start held until `answer`. */
  async function reopening() {
    let starts = 0;
    const held: Obj[] = [];
    const h = setup({ handlers: { "thread/start": (params) => (++starts === 2 ? (held.push(params), "hold") : (undefined as never)) } });
    const opened = await h.open();
    opened.fake.die("codex app-server exited (signal SIGKILL)");
    const fresh = () => h.spawned[1]!.fake;
    const answer = () => {
      const request = fresh().sent.find((f) => f.method === "thread/start")!;
      fresh().push({ id: request.id, result: (fx("thread/start", 1) as { result: unknown }).result });
    };
    return { ...h, ...opened, fresh, answer, held };
  }

  it("an abort while the thread reopens refuses the message, says so, and sends no turn", async () => {
    const { session, events, store, fresh, answer, held } = await reopening();
    const done = session.prompt("x");
    await tick();
    expect(held).toHaveLength(1);
    const stopped = session.abort();
    answer();
    await done;
    await stopped;
    expect(fresh().requests("turn/start")).toEqual([]);
    expect(states(store)).toEqual(["in-1:refused"]);
    expect(events).toContainEqual({ type: "error", message: "stopped before codex started the turn; the message was not sent" });
    expect(session.state).toBe("idle");
  });

  it("a prompt held behind a refused turn is answered, its message left queued", async () => {
    const { session, events, fresh, answer } = await reopening();
    const done = session.prompt("x");
    await tick();
    const behind = session.prompt("y");
    await tick();
    const stopped = session.abort();
    answer();
    await expect(done).resolves.toBeUndefined();
    await stopped;
    await behind;
    expect(fresh().requests("turn/start")).toEqual([]);
    expect(events.filter((e) => e.type === "queue-state").at(-1)).toEqual({ type: "queue-state", steering: [], followUp: ["y"] });
  });

  it("a dispose while the thread reopens refuses the message and sends no turn", async () => {
    const { session, store, fresh, answer, held } = await reopening();
    const done = session.prompt("x");
    await tick();
    expect(held).toHaveLength(1);
    const disposed = session.dispose();
    answer();
    await expect(done).rejects.toThrow(/closed/);
    await disposed;
    expect(fresh().requests("turn/start")).toEqual([]);
    expect(states(store)).toEqual(["in-1:refused"]);
  });

  it("disposeAll during a create's thread/start leaves no session behind", async () => {
    const { runtime, row, launch, spawned } = setup({ handlers: { "thread/start": () => "hold" } });
    const created = runtime.create(row(), launch);
    await tick();
    await tick();
    expect(spawned[0]!.fake.requests("thread/start")).toHaveLength(1);
    await runtime.disposeAll();
    await expect(created).rejects.toThrow();
    expect((runtime as unknown as { sessions: Set<unknown> }).sessions.size).toBe(0);
    expect(spawned[0]!.fake.closed).toBe(true);
  });

  it("clamps thinking to the runtime's levels and sends it as effort", async () => {
    const { open } = setup({ thinking: "off" });
    const { session, fake } = await open();
    expect(session.thinkingLevel).toBe("low");
    expect(session.availableThinkingLevels()).toEqual(["low", "medium", "high", "xhigh"]);
    session.setThinkingLevel("max");
    expect(session.thinkingLevel).toBe("xhigh");
    void session.prompt("x");
    await tick();
    expect(fake.requests("turn/start")[0]!.effort).toBe("xhigh");
  });

  it("refuses rewind and a model of another runtime", async () => {
    const { open } = setup();
    const { session } = await open();
    await expect(session.rewindToUserTurn()).rejects.toThrow(/rewind is not available on a codex session/);
    await expect(session.setModel({ provider: "anthropic", id: "opus" })).rejects.toThrow(/runs on codex/);
    await expect(session.setModel({ provider: "openai", id: "gpt-other" })).rejects.toThrow(/runs on codex/);
    await expect(session.setModel(OTHER)).rejects.toThrow("a codex session keeps the model it started with — start a new session for another");
  });

  it("says at the next turn, once per session, that the long cache it was asked for does not exist", async () => {
    const { open } = setup();
    const { session, events, fake } = await open();
    session.setCacheRetention("short");
    session.setCacheRetention("long");
    fake.turnIds = [TURN, "turn-2", "turn-3"];
    for (const [i, [text, turnId]] of [["x", TURN], ["y", "turn-2"], ["z", "turn-3"]].entries()) {
      // A task run's cycle: short for the run, long again after it.
      if (i === 2) session.setCacheRetention("short");
      if (i === 2) session.setCacheRetention("long");
      const done = session.prompt(text!);
      await tick();
      fake.play([...userMessage(`in-${i + 1}`, text!, turnId), ...finalAnswer("ok", turnId), completed(turnId)]);
      await done;
    }
    expect(events.filter((e) => e.type === "error")).toEqual([
      { type: "error", message: "codex has no cache-TTL switch: the 1h prompt cache asked for is not available, the provider's own caching applies" },
    ]);
  });

  it("cleans the thread's background commands at dispose", async () => {
    const { open } = setup();
    const { session, fake } = await open();
    await session.dispose();
    expect(fake.requests("thread/backgroundTerminals/clean")).toEqual([{ threadId: THREAD }]);
    await expect(session.prompt("x")).rejects.toThrow(/closed/);
  });

  it("closes the app-server at disposeAll", async () => {
    const { open, runtime, revoked } = setup();
    const { fake } = await open();
    await runtime.disposeAll();
    expect(fake.closed).toBe(true);
    expect(revoked).toEqual([TOKEN]);
  });
});

describe("Codex resume and history", () => {
  async function played(over: { compactAt?: number } = {}) {
    const h = setup(over);
    const { session, events, fake } = await h.open();
    void session.prompt("read the note");
    await tick();
    fake.play([...userMessage("in-1", "read the note"), ...work(), ...finalAnswer("hello"), completed()]);
    await tick();
    return { ...h, session, events, fake };
  }

  /** The read API's turn for what `played` streamed, as turns/list returns it. */
  function readBack(): Obj {
    const items = [...userMessage("in-1", "read the note"), ...work(), ...finalAnswer("hello")]
      .filter((f) => f.method === "item/completed").map((f) => item(f));
    return { id: TURN, clientTurnId: null, items, itemsView: "full", status: "completed", error: null, startedAt: 1, completedAt: 2, durationMs: 1 };
  }

  it("readHistory merges the read API's full turns with the receipts, equal to the live turn", async () => {
    const { runtime, store, fake, events } = await played();
    fake.history = [readBack()];
    const history = await runtime.readHistory(store.getSession("sess-1")!);
    expect(fake.requests("thread/turns/list").at(-1)).toEqual({ threadId: THREAD, itemsView: "full", sortDirection: "asc" });
    expect(history.map((t) => [t.role, t.text])).toEqual([["user", "read the note"], ["assistant", "hello"]]);
    const reply = history[1]!;
    expect(reply.steps).toEqual([
      { kind: "thinking", text: "Reading the file first." },
      { kind: "tool", id: "exec-1176ef8d-97d4-4053-b5a1-1ed9ad53bf0c", toolName: "bash", args: { command: "cat note.txt" }, output: "hello\n", isError: false, done: true },
    ]);
    const end = events.find((e) => e.type === "turn-end") as { meta: { tokens: number } };
    expect(reply.meta?.tokens).toBe(end.meta.tokens);
  });

  it("resumes from a settled row with thread/resume and the identity, cap and window again", async () => {
    const { runtime, store, launch, spawned } = await played({ compactAt: 150_000 });
    await runtime.disposeAll();
    const resumed = (await runtime.resume(store.getSession("sess-1")!, launch)) as CodexSession;
    const fake = spawned.at(-1)!.fake;
    expect(spawned).toHaveLength(2);
    expect(fake.requests("thread/resume")).toEqual([expect.objectContaining({
      threadId: THREAD,
      excludeTurns: true,
      config: { "shell_environment_policy.set.PIER_SESSION_ID": "sess-1", model_auto_compact_token_limit: 150_000, model_context_window: 272_000 },
    })]);
    expect(fake.requests("thread/start")).toHaveLength(0);
    expect(resumed.contextUsage).toBeUndefined();
    void resumed.prompt("more");
    await tick();
    fake.push(fx("thread/tokenUsage/updated"));
    expect(resumed.contextUsage).toEqual({ tokens: 8598, contextWindow: 258_400, compactAt: 150_000 });
  });

  it("keeps a resumed thread's stored usage, of an older turn, off the turn being started", async () => {
    const { runtime, store, launch, spawned } = await played();
    await runtime.disposeAll();
    let release!: () => void;
    const resumed = (await runtime.resume(store.getSession("sess-1")!, launch)) as CodexSession;
    const fake = spawned.at(-1)!.fake;
    fake.turnIds = ["turn-2"];
    fake.handlers["turn/start"] = () => {
      // The answer comes after the stored usage, as live.
      queueMicrotask(() => { fake.push(fx("thread/tokenUsage/updated", 0, "turn-old")); release(); });
      return "hold";
    };
    const answered = new Promise<void>((resolve) => { release = resolve; });
    const done = resumed.prompt("more");
    await answered;
    fake.push({ id: fake.sent.find((f) => f.method === "turn/start")!.id, result: { turn: { id: "turn-2" } } });
    fake.play([fx("turn/started", 0, "turn-2"), ...userMessage("in-2", "more", "turn-2"), ...finalAnswer("ok", "turn-2"), completed("turn-2")]);
    await done;
    expect(states(store)).toEqual(["in-1:settled", "in-2:settled"]);
    expect(logged.filter((l) => l.startsWith("warn"))).toEqual([]);
  });

  it("puts a turn Codex started on its own on the stream", async () => {
    const { open } = setup();
    const { session, events, fake } = await open();
    fake.play([fx("turn/started", 0, "turn-own"), ...finalAnswer("news", "turn-own"), completed("turn-own")]);
    expect(types(events)).toEqual(["state", "turn-start", "text-start", "text-delta", "text-delta", "turn-end", "state"]);
    expect(session.state).toBe("idle");
  });

  it("opens a row with no settled turn with thread/start, never thread/resume", async () => {
    const { runtime, row, launch, spawned } = setup();
    await runtime.resume(row({ nativeId: "thread-never-ran" }), launch);
    const fake = spawned[0]!.fake;
    expect(fake.requests("thread/resume")).toHaveLength(0);
    expect(fake.requests("thread/start")[0]!.config).toMatchObject({ "shell_environment_policy.set.PIER_SESSION_ID": "sess-1" });
  });

  it("turns a contextCompaction item into Pi's compaction event", async () => {
    const { open } = setup();
    const { session, events, fake } = await open();
    void session.prompt("x");
    await tick();
    fake.push(fx("thread/tokenUsage/updated"));
    const [started, done] = [fx("item/started + item/completed contextCompaction", 0), fx("item/started + item/completed contextCompaction", 1)];
    const after = fx("thread/tokenUsage/updated");
    Object.assign((((after.params as Obj).tokenUsage as Obj).last as Obj), { inputTokens: 0, totalTokens: 1200 });
    fake.play([started, after, done]);
    expect(events).toContainEqual({ type: "context-compacted", before: 8598, after: 1200 });
    expect(session.contextUsage?.tokens).toBeNull();
  });
});

/** Answers the next `turn/steer` with the error the app-server gives once the turn ended. */
function setupSteerRace(fake: FakeCodex): { calls: number } {
  const state = { calls: 0 };
  fake.handlers["turn/steer"] = () => {
    state.calls++;
    // The turn ended as the steer was sent.
    queueMicrotask(() => fake.play([...userMessage("in-3", "second", "turn-2"), ...finalAnswer("2", "turn-2"), completed("turn-2")]));
    return { error: { code: -32600, message: "no active turn to steer" } };
  };
  return state;
}

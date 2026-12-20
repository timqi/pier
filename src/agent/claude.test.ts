import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Options, SDKUserMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, onTestFinished } from "vitest";
import type { SessionEventPayload, SystemInputOrigin } from "../core/types.js";
import { openDb } from "../db.js";
import type { Logger } from "../log.js";
import { claudeAdapter, type ClaudeDeps, type Wire } from "./claude.js";
import { COMPACTED, toRuntimeTurns } from "./claude-history.js";
import type { Relay } from "./relay.js";
import { RuntimeStore } from "./runtime-store.js";
import { runtimeEnv, type RuntimeContext } from "./runtimes.js";
import type { ModelCapability } from "./types.js";

type Msg = Record<string, unknown>;
const fixture = <T = Msg[]>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./claude.fixtures/${name}`, import.meta.url), "utf8")) as T;
/** The uuid the captured run sent its prompt with; replaced by the id Pier hands. */
const CAPTURED = "4e10823d-2969-4639-a3e4-4aef90caa3cc";
const LIVE = fixture("turn-live.json");
const SHAPES = fixture<Record<string, Msg>>("shapes.json");
const swap = <T>(value: T, from: string, to: string): T => JSON.parse(JSON.stringify(value).replaceAll(from, to)) as T;

const SID = "5e5510f0-0000-4000-8000-000000000001";
const TOKEN = "pier-relay-token-SECRET";
const MODEL = { provider: "anthropic", id: "claude-opus-5-5" };
const CLI = 7000;
const TREE = [7001, 7002];
const callback: SystemInputOrigin = { kind: "task-callback", taskId: "t", runId: "r1", sourceSessionId: null };

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await tick();
  expect(check()).toBe(true);
}

/** The SDK's query as the adapter drives it: the test plays the CLI. */
class FakeWire {
  readonly sent: SDKUserMessage[] = [];
  readonly flags: unknown[] = [];
  onInput?: (m: SDKUserMessage) => void;
  onInterrupt?: () => void;
  interrupted = 0;
  usage: { totalTokens: number; maxTokens: number; rawMaxTokens: number; autoCompactThreshold?: number; isAutoCompactEnabled?: boolean } | Error =
    { totalTokens: 6574, maxTokens: 153_000, rawMaxTokens: 400_000, autoCompactThreshold: 120_000 };
  readonly proc: FakeProc;
  private readonly queue: Msg[] = [];
  private wake?: () => void;
  private failure?: Error;
  private done = false;

  constructor(prompt: AsyncIterable<SDKUserMessage>, readonly options: Options) {
    const controller = new AbortController();
    this.proc = options.spawnClaudeCodeProcess!({
      command: "/opt/claude", args: ["--output-format", "stream-json"], cwd: options.cwd, env: options.env ?? {}, signal: controller.signal,
    }) as unknown as FakeProc;
    void (async () => {
      for await (const m of prompt) {
        this.sent.push(m);
        this.onInput?.(m);
      }
    })();
  }

  emit(...messages: Msg[]): void {
    this.queue.push(...messages);
    this.wake?.();
  }

  end(failure?: Error): void {
    this.failure = failure;
    this.done = true;
    this.proc.emit("exit", failure ? null : 0, failure ? "SIGKILL" : null);
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Msg> {
    for (;;) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.failure) throw this.failure;
      if (this.done) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  async interrupt(): Promise<void> {
    this.interrupted++;
    this.onInterrupt?.();
  }

  async getContextUsage(): Promise<unknown> {
    if (this.usage instanceof Error) throw this.usage;
    return this.usage;
  }

  async applyFlagSettings(settings: unknown): Promise<void> {
    this.flags.push(settings);
  }

  async setModel(): Promise<void> {}
}

class FakeProc extends EventEmitter {
  readonly pid = CLI;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  constructor(readonly command: string, readonly args: string[], readonly env: NodeJS.ProcessEnv) {
    super();
  }
}

/** One turn the CLI answers: the echo of every input, then the reply and its result. */
const answer = (uuids: string[], text: string, id = `msg_${text}`): Msg[] => [
  ...uuids.map((uuid) => ({ type: "user", isReplay: true, uuid, parent_tool_use_id: null, message: { role: "user", content: "…" } })),
  { type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null },
  { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } }, parent_tool_use_id: null },
  { type: "assistant", parent_tool_use_id: null, message: { id, role: "assistant", content: [{ type: "text", text }] } },
  { type: "result", subtype: "success", is_error: false, result: text, user_message_uuids: uuids },
];

const toolCall = (id: string): Msg => ({
  type: "assistant", parent_tool_use_id: null,
  message: { id: "msg_tool", role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "sleep 30" } }] },
});

interface Setup {
  capability?: ModelCapability;
  binary?: boolean;
  bundled?: boolean;
  /** The CLI's transcript has the session already: `resume` rather than a fresh id. */
  exists?: boolean;
  history?: Msg[];
  title?: (first: string, reply: string) => Promise<string>;
  /** Holds the CLI's start at its transcript lookup until it resolves. */
  gate?: Promise<void>;
}

function harness(setup: Setup = {}) {
  const db = openDb(":memory:");
  onTestFinished(() => db.close());
  const store = new RuntimeStore(db);
  const home = mkdtempSync(join(tmpdir(), "pier-claude-"));
  const revoked: string[] = [];
  const relay = {
    mint: async () => ({ token: TOKEN, url: "http://127.0.0.1:9/runtime/claude" }),
    revoke: (token: string) => void revoked.push(token),
  } as unknown as Relay;
  const ctx: RuntimeContext = {
    runtime: "claude",
    store,
    relay,
    home,
    env: (extra) => runtimeEnv({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "inherited" }, { CLAUDE_CONFIG_DIR: home, ...extra }),
    binary: async () => (setup.binary === false ? undefined : { path: "/opt/claude", version: "2.1.353" }),
    clampThinking: async (_model, level) => level,
    models: async () => [MODEL, { provider: "anthropic", id: "claude-haiku-5" }],
    modelInfo: async () => ({ contextWindow: 1_000_000, ...(setup.capability ? { capability: setup.capability } : {}) }),
    cheapModel: () => ({ provider: "anthropic", id: "claude-haiku-5" }),
    suggestTitle: () => setup.title,
  };
  const wires: FakeWire[] = [];
  const procs: FakeProc[] = [];
  const killed: number[] = [];
  const logged: string[] = [];
  const line = (message: string, cause?: unknown) => void logged.push(`${message} ${cause === undefined ? "" : String(cause)}`);
  const log: Logger = { debug: line, info: line, warn: line, error: line };
  let n = 0;
  const deps: Partial<ClaudeDeps> = {
    query: ({ prompt, options }) => {
      const wire = new FakeWire(prompt, options);
      wires.push(wire);
      return wire as unknown as Wire;
    },
    getSessionMessages: async () => (setup.history ?? []) as unknown as SessionMessage[],
    getSessionInfo: async () => {
      await setup.gate;
      return setup.exists ? { sessionId: SID, summary: "", lastModified: 0 } : undefined;
    },
    spawn: (command, args, options) => {
      const proc = new FakeProc(command, args, options.env);
      procs.push(proc);
      return proc as never;
    },
    descendants: (pid) => (pid === CLI ? TREE : []),
    kill: (pid) => {
      killed.push(pid);
      if (pid === CLI) wires.at(-1)?.end(new Error("Claude Code process terminated by signal SIGKILL"));
    },
    bundled: () => (setup.bundled ? "/sdk/claude" : undefined),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    log,
    abortDeadlineMs: 30,
  };
  const adapter = claudeAdapter(ctx, deps);
  store.createSession({ id: SID, runtime: "claude", cwd: "/w", createdAt: 0, model: MODEL, prompt: { text: "PIER PROMPT", tokens: 3, blocks: [] } });
  const open = async (how: "create" | "resume" = "create") => {
    const session = await adapter[how](store.getSession(SID)!, { skills: [], compactAt: 120_000 });
    const events: SessionEventPayload[] = [];
    session.subscribe((e) => events.push(e));
    onTestFinished(() => session.dispose());
    return { session, events };
  };
  const states = () => store.inputs(SID).map((row) => `${row.text}:${row.state}`);
  return { adapter, store, home, wires, procs, killed, revoked, logged, open, states, setup };
}

describe("claude adapter", () => {
  it("translates a live turn with thinking, a tool call and text, and settles its receipt", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("What is 173 * 219?");
    await until(() => h.wires[0]?.sent.length === 1);
    const wire = h.wires[0]!;
    const id = wire.sent[0]!.uuid!;
    expect(h.states()).toEqual(["What is 173 * 219?:handed"]);
    const live = swap(LIVE, CAPTURED, id);
    const echo = live.findIndex((m) => m.isReplay === true);
    wire.emit(...live.slice(0, echo + 1));
    await until(() => h.states()[0]!.endsWith(":confirmed"));
    wire.emit(...live.slice(echo + 1));
    await done;

    expect(h.store.inputs(SID)[0]).toMatchObject({ state: "settled", tokens: 6574 });
    expect(session.state).toBe("idle");
    expect(session.contextUsage).toEqual({ tokens: 6574, contextWindow: 1_000_000, compactAt: 120_000 });
    const kinds = events.map((e) => e.type);
    expect(kinds.slice(0, 4)).toEqual(["state", "turn-start", "turn-start", "user-message"]);
    expect(kinds).toContain("thinking-delta");
    expect(kinds.slice(-2)).toEqual(["turn-end", "state"]);
    const tool = events.find((e) => e.type === "tool-start");
    expect(tool).toMatchObject({ toolName: "Bash", args: { command: "echo done" } });
    expect(events.find((e) => e.type === "tool-end")).toMatchObject({ toolCallId: (tool as { toolCallId: string }).toolCallId, isError: false });
    const end = events.find((e) => e.type === "turn-end");
    expect(end).toMatchObject({ type: "turn-end", text: "37887", meta: { tokens: 6574 } });
    expect(end).not.toHaveProperty("error");
    expect(events.filter((e) => e.type === "error")).toEqual([]);
  });

  it("replays the same turn from the transcript as the live stream showed it", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("What is 173 * 219?");
    await until(() => h.wires[0]?.sent.length === 1);
    const id = h.wires[0]!.sent[0]!.uuid!;
    h.wires[0]!.emit(...swap(LIVE, CAPTURED, id));
    await done;
    h.setup.history = swap(fixture("turn-history.json"), CAPTURED, id);

    const turns = await h.adapter.readHistory(h.store.getSession(SID)!);
    expect(await session.history()).toEqual(turns);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(turns[0]).toMatchObject({ role: "user", text: "What is 173 * 219?" });
    const end = events.find((e) => e.type === "turn-end") as { text: string; meta: object };
    const reply = turns[1]!;
    expect(reply.text).toBe(end.text);
    expect(reply.meta).toMatchObject({ tokens: 6574 });
    expect(reply.steps?.map((s) => s.kind)).toEqual(["thinking", "tool"]);
    const tool = reply.steps![1]!;
    const liveEnd = events.find((e) => e.type === "tool-end") as { toolCallId: string; output: string };
    expect(tool).toMatchObject({ id: liveEnd.toolCallId, toolName: "Bash", output: liveEnd.output, done: true, isError: false });
  });

  it("starts the CLI with Pier's options, and its token only in the environment", async () => {
    const h = harness();
    const { session } = await h.open();
    const done = session.prompt("hi");
    await until(() => h.wires[0]?.sent.length === 1);
    const { options } = h.wires[0]!;
    expect(options).toMatchObject({
      cwd: "/w",
      model: MODEL.id,
      pathToClaudeCodeExecutable: "/opt/claude",
      systemPrompt: { type: "preset", preset: "claude_code", append: "PIER PROMPT" },
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: "bypassPermissions",
      thinking: { type: "adaptive", display: "summarized" },
      effort: "medium",
      settings: { attribution: false },
      settingsDelivery: "initialize",
      sessionId: SID,
    });
    expect(options.resume).toBeUndefined();
    expect(options.disallowedTools).toEqual(expect.arrayContaining(["Agent", "Skill", "CronCreate", "EnterWorktree", "TaskStop"]));
    expect(options.env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9/runtime/claude",
      ANTHROPIC_AUTH_TOKEN: TOKEN,
      ANTHROPIC_API_KEY: "",
      PIER_SESSION_ID: SID,
      CLAUDE_CONFIG_DIR: h.home,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "153000",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5",
      ENABLE_PROMPT_CACHING_1H: "1",
    });
    expect(options.env!.NO_PROXY).toContain("127.0.0.1");
    const proc = h.procs[0]!;
    expect(proc.args.join(" ")).not.toContain(TOKEN);
    // A stderr line quoting the token reaches the stream and the log scrubbed.
    proc.stderr.write(`fatal: bad credential ${TOKEN}\n`);
    await tick();
    h.wires[0]!.end(new Error("exit 1"));
    await done;
    expect(h.revoked).toEqual([TOKEN]);
    expect(h.logged.join("\n")).not.toContain(TOKEN);
    expect(h.logged.join("\n")).toContain("bad credential <token>");
  });

  it("hands a system input composed by Pier, pending until its echo", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.systemInput("/not-a-command run r1 finished", callback, "prompt");
    await until(() => h.wires[0]?.sent.length === 1);
    const sent = h.wires[0]!.sent[0]!;
    expect(sent.client_composed).toBe(true);
    expect(await session.pendingSystemInputs()).toEqual([callback]);
    h.wires[0]!.emit(...answer([sent.uuid!], "noted"));
    await done;
    expect(await session.pendingSystemInputs()).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: "system-input", origin: callback, text: "/not-a-command run r1 finished" }));
    expect(h.states()).toEqual(["/not-a-command run r1 finished:settled"]);
  });

  it("holds an append and carries it in front of the next prompt", async () => {
    const h = harness();
    const { session, events } = await h.open();
    await session.systemInput("seed text", callback, "append");
    expect(events).toContainEqual(expect.objectContaining({ type: "system-input", text: "seed text" }));
    expect(h.wires).toEqual([]);
    const done = session.prompt("go");
    await until(() => h.wires[0]?.sent.length === 1);
    expect(h.wires[0]!.sent[0]!.message.content).toBe("seed text\n\ngo");
    h.wires[0]!.emit(...answer([h.wires[0]!.sent[0]!.uuid!], "ok"));
    await done;
    expect(h.states()).toEqual(["seed text:carried", "go:settled"]);
  });

  it("batches follow-ups at the turn's end, and clears them on request", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const first = session.prompt("a");
    await until(() => h.wires[0]?.sent.length === 1);
    const wire = h.wires[0]!;
    await session.followUp("b");
    await session.followUp("c");
    expect(await session.pendingQueue()).toEqual({ steering: [], followUp: ["b", "c"] });
    expect(events.at(-1)).toEqual({ type: "queue-state", steering: [], followUp: ["b", "c"] });
    expect(wire.sent).toHaveLength(1);
    wire.emit(...answer([wire.sent[0]!.uuid!], "A"));
    await first;
    await until(() => wire.sent.length === 2);
    expect(wire.sent[1]!.message.content).toBe("b\n\nc");
    expect(session.state).toBe("streaming");
    wire.emit(...answer([wire.sent[1]!.uuid!], "BC"));
    await until(() => session.state === "idle");
    expect(h.states()).toEqual(["a:settled", "b:settled", "c:settled"]);

    const second = session.prompt("d");
    await until(() => wire.sent.length === 3);
    await session.followUp("e");
    expect(await session.clearQueue()).toEqual({ steering: [], followUp: ["e"] });
    wire.emit(...answer([wire.sent[2]!.uuid!], "D"));
    await second;
    await tick();
    expect(wire.sent).toHaveLength(3);
    expect(session.state).toBe("idle");
  });

  it("steers into the running turn, answered by the same result", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("a");
    await until(() => h.wires[0]?.sent.length === 1);
    const wire = h.wires[0]!;
    wire.emit(answer([wire.sent[0]!.uuid!], "")[0]!, toolCall("toolu_1"));
    await session.steer("also b");
    expect(wire.sent[1]).toMatchObject({ priority: "next", message: { content: "also b" } });
    const [a, b] = wire.sent.map((m) => m.uuid!);
    wire.emit(answer([b!], "")[0]!, ...answer([a!, b!], "both").slice(1));
    await done;
    expect(events.filter((e) => e.type === "turn-end")).toHaveLength(1);
    expect(events).toContainEqual({ type: "user-message", text: "also b" });
    expect(h.states()).toEqual(["a:settled", "also b:settled"]);
  });

  it("answers a steer that lost the race as a turn of its own", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("a");
    await until(() => h.wires[0]?.sent.length === 1);
    const wire = h.wires[0]!;
    await session.steer("late");
    const [a, late] = wire.sent.map((m) => m.uuid!);
    wire.emit(...answer([a!], "A"));
    await done;
    expect(session.state).toBe("streaming");
    wire.emit(...answer([late!], "L"));
    await until(() => session.state === "idle");
    expect(events.filter((e) => e.type === "turn-end").map((e) => (e as { text: string }).text)).toEqual(["A", "L"]);
    expect(events.filter((e) => e.type === "state").map((e) => (e as { state: string }).state)).toEqual(["streaming", "idle"]);
    expect(h.states()).toEqual(["a:settled", "late:settled"]);
  });

  it("aborts with interrupt(): a partial turn, no error, nothing killed", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("sleep");
    await until(() => h.wires[0]?.sent.length === 1);
    const wire = h.wires[0]!;
    const id = wire.sent[0]!.uuid!;
    const toolResult = SHAPES["interrupt: tool_result after interrupt()"]!;
    const toolId = ((toolResult.message as Msg).content as Msg[])[0]!.tool_use_id as string;
    wire.emit(answer([id], "")[0]!, toolCall(toolId));
    const result = SHAPES["interrupt: result"]!;
    wire.onInterrupt = () => wire.emit(toolResult, swap(result, (result.user_message_uuids as string[])[0]!, id));
    await session.abort();
    await done;
    expect(wire.interrupted).toBe(1);
    expect(h.killed).toEqual([]);
    expect(events.find((e) => e.type === "turn-end")).toMatchObject({ text: "", partial: true });
    expect(events.find((e) => e.type === "turn-end")).not.toHaveProperty("error");
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: "tool-end", toolCallId: toolId, isError: true }));
    expect(session.state).toBe("idle");
  });

  it("past the deadline kills the CLI and every process below it, read first", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("sleep");
    await until(() => h.wires[0]?.sent.length === 1);
    const wire = h.wires[0]!;
    wire.emit(answer([wire.sent[0]!.uuid!], "")[0]!, toolCall("toolu_x"));
    await until(() => h.states()[0] === "sleep:confirmed");
    await session.abort();
    await done;
    expect(h.killed).toEqual([CLI, ...TREE]);
    expect(events.some((e) => e.type === "error" && e.message.includes("did not stop"))).toBe(true);
    expect(session.state).toBe("idle");
  });

  it("a killed child leaves an unknown outcome on the stream and never re-sends it", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("work");
    await until(() => h.wires[0]?.sent.length === 1);
    h.wires[0]!.emit(answer([h.wires[0]!.sent[0]!.uuid!], "")[0]!);
    await until(() => h.states()[0] === "work:confirmed");
    h.wires[0]!.end(new Error("Claude Code process terminated by signal SIGKILL"));
    await done;
    const end = events.find((e) => e.type === "turn-end") as { error?: string };
    expect(end.error).toMatch(/unknown outcome and is not re-sent/);
    expect(events.some((e) => e.type === "error" && e.message.includes("SIGKILL"))).toBe(true);
    expect(h.states()).toEqual(["work:confirmed"]);
    expect(h.revoked).toEqual([TOKEN]);
    expect(await session.pendingSystemInputs()).toEqual([]);

    h.setup.exists = true;
    const next = session.prompt("again");
    await until(() => h.wires[1]?.sent.length === 1);
    expect(h.wires[1]!.sent.map((m) => m.message.content)).toEqual(["again"]);
    expect(h.wires[1]!.options).toMatchObject({ resume: SID });
    h.wires[1]!.emit(...answer([h.wires[1]!.sent[0]!.uuid!], "back"));
    await next;
  });

  it("resumes from a row by its native id, and opens fresh where no turn reached the CLI", async () => {
    const h = harness({ exists: true });
    h.store.updateSession(SID, { nativeId: SID });
    const { session } = await h.open("resume");
    const done = session.prompt("more");
    await until(() => h.wires[0]?.sent.length === 1);
    expect(h.wires[0]!.options).toMatchObject({ resume: SID });
    expect(h.wires[0]!.options.sessionId).toBeUndefined();
    expect(h.wires[0]!.options.env!.PIER_SESSION_ID).toBe(SID);
    h.wires[0]!.emit(...answer([h.wires[0]!.sent[0]!.uuid!], "ok"));
    await done;

    const fresh = harness({ exists: false });
    fresh.store.updateSession(SID, { nativeId: SID });
    // The row a crash left `handed` was never recorded: it is not shown, not re-sent.
    fresh.store.insertInput({ sessionId: SID, inputId: "lost", state: "handed", text: "lost", at: 1 });
    const reopened = await fresh.open("resume");
    expect(await reopened.session.history()).toEqual([]);
    const first = reopened.session.prompt("start");
    await until(() => fresh.wires[0]?.sent.length === 1);
    expect(fresh.wires[0]!.options).toMatchObject({ sessionId: SID });
    expect(fresh.wires[0]!.options.env!.PIER_SESSION_ID).toBe(SID);
    expect(fresh.wires[0]!.sent.map((m) => m.message.content)).toEqual(["start"]);
    fresh.wires[0]!.emit(...answer([fresh.wires[0]!.sent[0]!.uuid!], "ok"));
    await first;
  });

  it("reports context usage, a compaction, and an unreadable usage", async () => {
    const h = harness();
    const { session, events } = await h.open();
    expect(session.contextUsage).toBeUndefined();
    const done = session.prompt("x");
    await until(() => h.wires[0]?.sent.length === 1);
    const wire = h.wires[0]!;
    const id = wire.sent[0]!.uuid!;
    wire.emit(answer([id], "")[0]!, SHAPES["compaction: system/compact_boundary"]!);
    await until(() => events.some((e) => e.type === "context-compacted"));
    expect(events).toContainEqual({ type: "context-compacted", before: 66621, after: 15160 });
    wire.usage = { totalTokens: 15_900, maxTokens: 153_000, rawMaxTokens: 400_000, autoCompactThreshold: 87_000 };
    wire.emit(...answer([id], "after").slice(1));
    await done;
    expect(session.contextUsage).toEqual({ tokens: 15_900, contextWindow: 1_000_000, compactAt: 87_000 });

    wire.usage = new Error("Query closed before response received");
    const second = session.prompt("y");
    await until(() => wire.sent.length === 2);
    wire.emit(...answer([wire.sent[1]!.uuid!], "Y"));
    await second;
    expect(events.some((e) => e.type === "error" && e.message.includes("context usage unavailable"))).toBe(true);
    expect(session.contextUsage).toMatchObject({ tokens: 15_900 });
    expect(h.store.inputs(SID)[1]).toMatchObject({ state: "settled" });
    expect(h.store.inputs(SID)[1]!.tokens).toBeUndefined();
  });

  it("clamps thinking: off and minimal run as low, above the ceiling as the ceiling", async () => {
    const h = harness({ capability: { id: MODEL.id, reasoning: true, effort: "high" } });
    const { session } = await h.open();
    session.setThinkingLevel("off");
    expect(session.thinkingLevel).toBe("low");
    expect(session.availableThinkingLevels()).toEqual(["low", "medium", "high"]);
    const done = session.prompt("x");
    await until(() => h.wires[0]?.sent.length === 1);
    expect(h.wires[0]!.options.effort).toBe("low");
    session.setThinkingLevel("max");
    expect(session.thinkingLevel).toBe("high");
    await tick();
    expect(h.wires[0]!.flags).toEqual([{ effortLevel: "high" }]);
    expect(h.store.getSession(SID)!.thinking).toBe("high");
    h.wires[0]!.emit(...answer([h.wires[0]!.sent[0]!.uuid!], "ok"));
    await done;
  });

  it("dispose kills the CLI and the processes under it, and revokes its token", async () => {
    const h = harness();
    const { session, events } = await h.open();
    void session.prompt("long");
    await until(() => h.wires[0]?.sent.length === 1);
    await session.dispose();
    expect(h.killed).toEqual([CLI, ...TREE]);
    expect(h.revoked).toEqual([TOKEN]);
    expect(events.some((e) => e.type === "turn-end" && e.error?.includes("unknown outcome"))).toBe(true);
    await expect(session.prompt("after")).rejects.toThrow(/closed/);

    const idle = harness();
    const opened = await idle.open();
    const done = opened.session.prompt("x");
    await until(() => idle.wires[0]?.sent.length === 1);
    idle.wires[0]!.emit(...answer([idle.wires[0]!.sent[0]!.uuid!], "ok"));
    await done;
    await idle.adapter.disposeAll();
    expect(idle.killed).toEqual([CLI, ...TREE]);
  });

  it("a dispose during the CLI's start starts nothing and refuses the message", async () => {
    let release!: () => void;
    const h = harness({ gate: new Promise<void>((resolve) => (release = resolve)) });
    const { session } = await h.open();
    const sent = session.prompt("x");
    await until(() => h.states().length === 1);
    const disposed = session.dispose();
    release();
    await expect(sent).rejects.toThrow(/closed/);
    await disposed;
    expect(h.wires).toHaveLength(0);
    expect(h.revoked).toEqual([]);
    expect(h.store.inputs(SID)[0]).toMatchObject({ state: "refused" });
  });

  it("an abort during the CLI's start refuses the message, saying so", async () => {
    let release!: () => void;
    const h = harness({ gate: new Promise<void>((resolve) => (release = resolve)) });
    const { session, events } = await h.open();
    const sent = session.prompt("x");
    await until(() => h.states().length === 1);
    await session.abort();
    release();
    await sent;
    expect(h.wires[0]?.sent ?? []).toEqual([]);
    expect(h.store.inputs(SID)[0]).toMatchObject({ state: "refused" });
    expect(events).toContainEqual({ type: "error", message: "stopped before Claude Code started; the message was not sent" });
    expect(session.state).toBe("idle");
  });

  it("a compaction without its size and a missing threshold are errors, not guesses", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("x");
    await until(() => h.wires[0]?.sent.length === 1);
    const wire = h.wires[0]!;
    const boundary = structuredClone(SHAPES["compaction: system/compact_boundary"]!);
    delete (boundary.compact_metadata as Msg).pre_tokens;
    wire.usage = { totalTokens: 9_000, maxTokens: 153_000, rawMaxTokens: 400_000, isAutoCompactEnabled: true };
    wire.emit(answer([wire.sent[0]!.uuid!], "")[0]!, boundary, ...answer([wire.sent[0]!.uuid!], "ok").slice(1));
    await done;
    expect(events.some((e) => e.type === "context-compacted")).toBe(false);
    expect(events).toContainEqual({ type: "error", message: expect.stringContaining("compacted the context without saying how large it was") });
    expect(events).toContainEqual({ type: "error", message: expect.stringContaining("no auto-compact threshold") });
    expect(session.contextUsage).toEqual({ tokens: 9_000, contextWindow: 1_000_000, compactAt: 1_000_000 });
  });

  it("refuses what this runtime lacks, with the reason", async () => {
    const h = harness();
    const { session, events } = await h.open();
    await expect(session.rewindToUserTurn(0)).rejects.toThrow(/rewind is not available/);
    await expect(session.setModel({ provider: "openai", id: "gpt-5" })).rejects.toThrow(/start a new session/);
    expect(events.filter((e) => e.type === "error")).toHaveLength(2);

    // The TTL is the CLI's environment: set before the first spawn, it applies.
    session.setCacheRetention("short");
    const done = session.prompt("x");
    await until(() => h.wires[0]?.sent.length === 1);
    expect(h.wires[0]!.options.env!.ENABLE_PROMPT_CACHING_1H).toBeUndefined();
    h.wires[0]!.emit(...answer([h.wires[0]!.sent[0]!.uuid!], "ok"));
    await done;
    // After it, the running CLI keeps its TTL, and the next turn says so once per session,
    // though a task run's cycle flips it back and forth.
    session.setCacheRetention("long");
    for (const text of ["y", "z", "w"]) {
      if (text === "w") session.setCacheRetention("short");
      if (text === "w") session.setCacheRetention("long");
      const next = session.prompt(text);
      await until(() => h.wires[0]!.sent.some((m) => m.message.content === text));
      h.wires[0]!.emit(...answer([h.wires[0]!.sent.at(-1)!.uuid!], "ok"));
      await next;
    }
    expect(events.filter((e) => e.type === "error").slice(2)).toEqual([
      { type: "error", message: "cache retention long reaches Claude Code at its next start; this process keeps the 5m cache it started with" },
    ]);

    const none = harness({ binary: false, bundled: false });
    await expect(none.open()).rejects.toThrow(/bundled binary .* is not installed/);
    const bundled = harness({ binary: false, bundled: true });
    const run = (await bundled.open()).session.prompt("x");
    await until(() => bundled.wires[0]?.sent.length === 1);
    expect(bundled.wires[0]!.options.pathToClaudeCodeExecutable).toBeUndefined();
    bundled.wires[0]!.emit(...answer([bundled.wires[0]!.sent[0]!.uuid!], "ok"));
    await run;
  });

  it("a task-notification result with no inputs is a turn of its own", async () => {
    const h = harness();
    const { session, events } = await h.open();
    const done = session.prompt("x");
    await until(() => h.wires[0]?.sent.length === 1);
    h.wires[0]!.emit(...answer([h.wires[0]!.sent[0]!.uuid!], "ok"));
    await done;
    const since = events.length;
    const notification = SHAPES["background task: result origin task-notification"]!;
    expect(notification).not.toHaveProperty("user_message_uuids");
    h.wires[0]!.emit(...answer([], "").slice(0, 3), notification);
    await until(() => events.slice(since).some((e) => e.type === "state" && e.state === "idle"));
    expect(events.slice(since).map((e) => e.type)).toEqual(["state", "turn-start", "text-start", "turn-end", "state"]);
    expect(h.states()).toEqual(["x:settled"]);
  });

  it("drops <say> tags from the answer and titles the session from it", async () => {
    const asked: string[][] = [];
    const h = harness({ title: async (first, reply) => (asked.push([first, reply]), "Greeting") });
    const { session, events } = await h.open();
    const done = session.prompt("say hi");
    await until(() => h.wires[0]?.sent.length === 1);
    h.wires[0]!.emit(...answer([h.wires[0]!.sent[0]!.uuid!], "<say>hi</say>"));
    await done;
    await until(() => events.some((e) => e.type === "renamed"));
    expect(events.find((e) => e.type === "turn-end")).toMatchObject({ text: "hi" });
    expect(asked).toEqual([["say hi", "hi"]]);
    expect(h.store.getSession(SID)!.title).toBe("Greeting");
    const history = toRuntimeTurns([{ type: "assistant", uuid: "a", parent_tool_use_id: null, message: { id: "m", content: [{ type: "text", text: "<say>hi</say>" }] } }] as unknown as SessionMessage[]);
    expect(history.map((t) => t.turn.text)).toEqual(["hi"]);
  });
});

describe("claude transcript replay", () => {
  it("opens a compacted session with the marker, and shows /compact as the user's", () => {
    const turns = toRuntimeTurns(fixture("compacted-history.json") as unknown as SessionMessage[]).map((t) => t.turn);
    expect(turns[0]).toEqual({ role: "system", text: COMPACTED });
    expect(turns.map((t) => `${t.role}:${t.text.split("\n")[0]}`)).toEqual([
      `system:${COMPACTED}`,
      "assistant:id=verify-session",
      "user:/compact",
      "user:What word did you reply with first? One word.",
      "assistant:ALPHA",
      "user:/clear-is-not-a-command please reply OK",
      "assistant:OK",
    ]);
  });

  it("replays a steer, an interrupt and a resume as the user saw them", () => {
    const turns = toRuntimeTurns(fixture("steer-abort-history.json") as unknown as SessionMessage[]).map((t) => t.turn);
    expect(turns.map((t) => `${t.role}:${t.text.slice(0, 12)}`)).toEqual([
      "user:Reply with e", "assistant:PONG",
      "user:Run `echo id", "assistant:id=b808769e-",
      "user:Run `sleep 6", "assistant:", "user:Also end you", "assistant:DONE KIWI",
      "user:Run `sleep 1", "assistant:",
      "user:What exact w", "assistant:PONG",
      "user:Run `echo id", "assistant:id=b808769e-",
    ]);
    expect(turns[9]!.steps).toEqual([expect.objectContaining({ kind: "tool", isError: true, done: true })]);
  });

  it("replays a turn a killed child cut as interrupted, not as a reply", () => {
    const turns = toRuntimeTurns(fixture("killed-history.json") as unknown as SessionMessage[]).map((t) => t.turn);
    expect(turns.some((t) => t.text.includes("No response requested."))).toBe(false);
    const cut = turns[3]!;
    expect(cut).toMatchObject({ role: "assistant", text: "" });
    expect(cut.steps).toEqual([expect.objectContaining({ kind: "tool", toolName: "Bash", isError: true, done: true })]);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(turns[5]!.steps?.[0]?.kind).toBe("thinking");
  });
});

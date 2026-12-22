// The one thing the Pi seam must refuse: work handed to a session that is
// already closed. Pi answers such a call by running a turn nobody records, so
// every delivery path upstream would count a lost message as delivered.
// Plus the one rule that decides which copy of a bundled extension runs, and
// the runtime state that must remain private to one session.

import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentRole, LeadPhase, SessionEventPayload } from "../core/types.js";
import type { PiEvent, PiMessage } from "./events.js";

type Stream = (model: unknown, context: unknown, options?: unknown) => unknown;
type Runtime = { providers: Set<string>; registerProvider(name: string): void; streamSimple: Stream };
const runtimes: Runtime[] = [];
const streamed: unknown[] = [];
/** The Pi sessions the factory opened, for the settings it applies to them. */
const opened: { agent: { followUpMode: string }; overrides: unknown[]; settings: { getFollowUpMode(): string } }[] = [];
type Skill = { name: string; filePath: string };
type Files = { agentsFiles: { path: string; content: string }[] };
type LoaderOptions = { systemPromptOverride: (user?: string) => string; skillsOverride: (base: { skills: Skill[] }) => { skills: Skill[] }; agentsFilesOverride: (f: Files) => Files };
/** What each open handed Pi's resource loader. */
const loaders: LoaderOptions[] = [];

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  SessionManager: {
    create: (cwd: string) => ({ path: `${cwd}/new`, getSessionDir: () => cwd }),
    open: (path: string) => ({ path }),
  },
  ModelRuntime: {
    create: async () => {
      const runtime: Runtime = {
        providers: new Set(),
        registerProvider(name) { this.providers.add(name); },
        streamSimple: (_model, _context, options) => {
          streamed.push(options);
          return {};
        },
      };
      runtimes.push(runtime);
      return runtime;
    },
  },
  DefaultResourceLoader: class {
    constructor(options: unknown) { loaders.push(options as LoaderOptions); }
    async reload(): Promise<void> {}
  },
  createAgentSession: async ({ cwd, modelRuntime, settingsManager }: { cwd: string; modelRuntime: Runtime; settingsManager: { getFollowUpMode(): string } }) => {
    // Pi extensions register providers onto the runtime handed to this session.
    modelRuntime.registerProvider(cwd);
    const session = {
      sessionId: cwd,
      isStreaming: false,
      messages: [],
      // Pi reads the queue modes off the settings manager it was handed.
      agent: { followUpMode: settingsManager.getFollowUpMode() },
      settings: settingsManager,
      model: { provider: "p", id: "m", contextWindow: 400_000 },
      overrides: [] as unknown[],
      settingsManager: {
        getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
        applyOverrides: (o: unknown) => session.overrides.push(o),
      },
      dispose() {},
    };
    opened.push(session);
    return { session };
  },
}));

const { PiAgentFactory, PiSession, chatCommandsOffContext, dispatchEndsTurn, titleFromAnswer } = await import("./pi.js");

/** Only what PiSession touches on these paths. */
function fakePi() {
  const calls: string[] = [];
  /** Pi's own subscribers, so a test can be the Pi session emitting an event. */
  const listeners = new Set<(event: PiEvent) => void>();
  /** What each prompt was queued as, kept apart from `calls` so the ordering
   *  assertions elsewhere stay about ordering. */
  const promptOptions: unknown[] = [];
  /** What `sendCustomMessage` was handed, as Pi would later emit it. */
  const custom: unknown[] = [];
  return {
    calls,
    custom,
    promptOptions,
    emit: (event: PiEvent) => {
      for (const fn of listeners) fn(event);
    },
    pi: {
      sessionId: "s1",
      isStreaming: false,
      messages: [] as PiMessage[],
      subscribe(fn: (event: PiEvent) => void) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      // Pi's manager, as far as a title is concerned: one append, and the
      // latest name is what it reads back.
      sessionManager: {
        name: undefined as string | undefined,
        appendSessionInfo(name: string) {
          calls.push(`appendSessionInfo:${name}`);
          this.name = name.trim() || undefined;
        },
        getSessionName() {
          return this.name;
        },
        // In memory: nothing for a system input to write.
        getSessionFile: () => undefined,
      },
      prompt: (_text: string, options?: unknown) => {
        calls.push("prompt");
        promptOptions.push(options);
        return Promise.resolve();
      },
      steer: () => {
        calls.push("steer");
        return Promise.resolve();
      },
      followUp: () => {
        calls.push("followUp");
        return Promise.resolve();
      },
      sendCustomMessage: (message: unknown) => {
        calls.push("sendCustomMessage");
        custom.push(message);
        return Promise.resolve();
      },
      getSteeringMessages: () => [] as string[],
      getFollowUpMessages: () => [] as string[],
      clearQueue: () => {
        calls.push("clearQueue");
        return { steering: [], followUp: [] };
      },
      dispose: () => calls.push("dispose"),
    },
  };
}

function session() {
  const fake = fakePi();
  // The seam is typed against the SDK's session; a full double would be noise.
  return { fake, session: new PiSession(fake.pi as never) };
}

describe("a chat command's answer", () => {
  it("is left out of the turn's request and of what compaction summarizes", async () => {
    const handlers = new Map<string, (event: unknown) => unknown>();
    chatCommandsOffContext({ on: (name: string, fn: (event: unknown) => unknown) => void handlers.set(name, fn) } as never);
    const input = (kind: string) => ({ role: "custom", customType: "pier.system-input", content: kind, details: { kind } });
    const messages = [input("chat-command"), input("session-seed"), { role: "user", content: "hi" }];
    const kept = [messages[1], messages[2]];
    expect(await handlers.get("context")!({ type: "context", messages })).toEqual({ messages: kept });
    const preparation = { messagesToSummarize: messages, turnPrefixMessages: [input("chat-command")] };
    await handlers.get("session_before_compact")!({ type: "session_before_compact", preparation });
    expect(preparation).toEqual({ messagesToSummarize: kept, turnPrefixMessages: [] });
  });

  it("is shown while a turn runs, and not again when Pi records it after the turn", async () => {
    const { fake, session: s } = session();
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    const origin = { kind: "chat-command", command: "status" } as const;
    fake.pi.isStreaming = true;
    await s.systemInput("2 running", origin, "append");
    expect(seen).toMatchObject([{ type: "system-input", text: "2 running", origin }]);
    // Pi's flush after the turn: the same message, `details` the same origin.
    fake.emit({ type: "message_start", message: { role: "custom", ...(fake.custom[0] as object), timestamp: 2 } as PiMessage });
    expect(seen).toHaveLength(1);
    expect(await s.pendingSystemInputs()).toEqual([]);
  });

  it("is left to Pi's own message when no turn runs, which opens no turn", async () => {
    const { fake, session: s } = session();
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    const origin = { kind: "chat-command", command: "stop" } as const;
    await s.systemInput("nothing running", origin, "append");
    expect(seen).toEqual([]);
    fake.emit({ type: "message_start", message: { role: "custom", ...(fake.custom[0] as object), timestamp: 2 } as PiMessage });
    expect(seen).toEqual([{ type: "system-input", text: "nothing running", origin, at: 2 }]);
    // Drained into a running turn, the same kind of message does open one.
    fake.pi.isStreaming = true;
    fake.emit({ type: "message_start", message: { role: "user", content: "next", timestamp: 3 } as PiMessage });
    expect(seen.slice(1)).toEqual([{ type: "turn-start" }, { type: "user-message", text: "next" }]);
  });

  it("is taken when its session's file cannot be written, and the write's failure is told as such", async () => {
    const { fake, session: s } = session();
    const file = join(mkdtempSync(join(tmpdir(), "pier-persist-")), "missing-dir", "s.jsonl");
    Object.assign(fake.pi.sessionManager, { getSessionFile: () => file, getHeader: () => ({ type: "session" }), getEntries: () => [] });
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    await expect(s.systemInput("seed", { kind: "session-seed", reason: "first", previousSessionId: null }, "append")).resolves.toBeUndefined();
    expect(fake.custom).toHaveLength(1);
    expect(seen).toEqual([{ type: "error", message: expect.stringContaining(`could not be written to ${file}`) }]);
  });
});

describe("session model runtimes", () => {
  it("keeps extension providers and cache retention private to one session", async () => {
    const factory = new PiAgentFactory();
    const a = await factory.create({ cwd: "/tmp/a" });
    const b = await factory.create({ cwd: "/tmp/b" });

    expect(runtimes).toHaveLength(2);
    expect([...runtimes[0]!.providers]).toEqual(["/tmp/a"]);
    expect([...runtimes[1]!.providers]).toEqual(["/tmp/b"]);
    a.setCacheRetention("short");
    runtimes[0]!.streamSimple({}, {});
    runtimes[1]!.streamSimple({}, {}, { cacheRetention: "none" });
    expect(streamed).toEqual([
      { cacheRetention: "short" },
      { cacheRetention: "none" },
    ]);
    await Promise.all([a.dispose(), b.dispose()]);
  });

  it("takes Pi's whole follow-up queue at each turn boundary, not one message", async () => {
    const factory = new PiAgentFactory();
    const session = await factory.create({ cwd: "/tmp/queue" });
    // Pi's default drains one queued follow-up per boundary, so N progress
    // reports cost N model turns and a message behind them waits them all out.
    // Set on the session's own settings manager, where Pi reads it from.
    expect(opened.at(-1)?.settings.getFollowUpMode()).toBe("all");
    expect(opened.at(-1)?.agent.followUpMode).toBe("all");
    await session.dispose();
  });
});

describe("the pier package's skills off-list", () => {
  it("drops only Pier's own skill of that name, at session open", async () => {
    const factory = new PiAgentFactory(undefined, ["/pier/skills"], undefined, undefined, undefined,
      () => ({ skillsOff: ["pier-help"] }));
    await (await factory.create({ cwd: "/tmp/off" })).dispose();
    const skills = [
      { name: "pier-help", filePath: "/pier/skills/pier-help/SKILL.md" },
      { name: "pier-help", filePath: "/home/u/.pier/pi/skills/pier-help/SKILL.md" },
      { name: "pier-tasks", filePath: "/pier/skills/pier-tasks/SKILL.md" },
    ];
    expect(loaders.at(-1)!.skillsOverride({ skills }).skills.map((s) => s.filePath)).toEqual([
      "/home/u/.pier/pi/skills/pier-help/SKILL.md",
      "/pier/skills/pier-tasks/SKILL.md",
    ]);
  });

  it("opens a worker without pier-tasks and with its contract, a lead with its phase's, created or reopened", async () => {
    const roles: Record<string, { role: AgentRole; phase?: LeadPhase }> = {
      "worker-1": { role: "worker" }, "lead-1": { role: "lead", phase: "design" }, "lead-2": { role: "lead", phase: "build" },
    };
    const factory = new PiAgentFactory((role) => `surface for ${role ?? "anyone"}`, ["/pier/skills"], undefined, undefined, undefined, undefined, undefined, {
      scan: async () => Object.keys(roles).map((id) => ({ id, path: join(mkdtempSync(join(tmpdir(), "pier-role-")), "f.jsonl"), cwd: "/tmp/wt", created: 1, modified: 2 })),
    }, (id) => roles[id] ?? {});
    const skills = [
      { name: "pier-tasks", filePath: "/pier/skills/pier-tasks/SKILL.md" },
      { name: "pier-help", filePath: "/pier/skills/pier-help/SKILL.md" },
    ];
    // The preamble runs general to specific: baseline, its surface after
    // Working style, the user's SYSTEM.md, then the contract; no Pier file
    // poses as a project's.
    const opened = async (session: Promise<{ dispose(): Promise<void> }>) => {
      await (await session).dispose();
      const loader = loaders.at(-1)!;
      expect(loader.agentsFilesOverride({ agentsFiles: [] }).agentsFiles).toEqual([]);
      const prompt = loader.systemPromptOverride("user rules");
      const surface = prompt.match(/\n\n(surface for \w+)\n\nuser rules/)?.[1];
      expect(prompt.indexOf("# Working style")).toBeLessThan(prompt.indexOf("surface for"));
      const contract = prompt.split("\n\nuser rules")[1]?.replace(/^\n\n/, "") ?? "";
      return [...loader.skillsOverride({ skills }).skills.map((s) => s.name), surface, contract.split("\n")[0], contract.match(/^## (Design|Build)$/m)?.[1]].filter(Boolean);
    };
    expect(await opened(factory.create({ cwd: "/tmp/wt", role: "worker" }))).toEqual(["pier-help", "surface for worker", "# You are a worker"]);
    expect(await opened(factory.resume("worker-1"))).toEqual(["pier-help", "surface for worker", "# You are a worker"]);
    expect(await opened(factory.create({ cwd: "/tmp/wt", role: "lead", phase: "design" }))).toEqual(["pier-tasks", "pier-help", "surface for lead", "# You are a feature lead", "Design"]);
    expect(await opened(factory.resume("lead-1"))).toEqual(["pier-tasks", "pier-help", "surface for lead", "# You are a feature lead", "Design"]);
    expect(await opened(factory.resume("lead-2"))).toEqual(["pier-tasks", "pier-help", "surface for lead", "# You are a feature lead", "Build"]);
    // A lead with no recorded phase builds.
    expect(await opened(factory.create({ cwd: "/tmp/wt", role: "lead" }))).toEqual(["pier-tasks", "pier-help", "surface for lead", "# You are a feature lead", "Build"]);
    expect(await opened(factory.create({ cwd: "/tmp/wt" }))).toEqual(["pier-tasks", "pier-help", "surface for anyone"]);
  });
});

describe("tool calls", () => {
  it("gives every session the reading rule", async () => {
    const factory = new PiAgentFactory();
    const reads = async (role?: AgentRole) => {
      await (await factory.create({ cwd: "/tmp/cm", ...(role ? { role } : {}) })).dispose();
      return loaders.at(-1)!.systemPromptOverride().includes("# Tool calls\n- Every tool result stays in your context");
    };
    expect(await reads("worker")).toBe(true);
    expect(await reads("lead")).toBe(true);
    expect(await reads()).toBe(true);
  });
});

describe("a head's dispatch", () => {
  type Bash = { execute(id: string, params: { command: string }, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<{ terminate?: boolean; details?: Record<string, unknown> }> };
  const bash = (): Bash => {
    let tool: Bash | undefined;
    dispatchEndsTurn(mkdtempSync(join(tmpdir(), "pier-dispatch-")), {})({ registerTool: (t: Bash) => { tool = t; } } as never);
    return tool!;
  };
  const run = (command: string) => bash().execute("t1", { command }, undefined, undefined, { cwd: undefined, sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined, getSessionDir: () => "/tmp" } });

  it("ends the turn on `pier task run`'s receipt, and on nothing else", async () => {
    // `pier` is a shell function here: the receipt is what the CLI prints, the command what the model wrote.
    const pier = (line: string) => `pier() { printf '%s\\n' ${JSON.stringify(line)}; }; pier task run --name x`;
    expect(await run(pier("queued r1 · the result arrives as a callback"))).toMatchObject({ terminate: true, details: { pierDispatch: true } });
    expect(await run(pier("steer → run r1 · delivered"))).toMatchObject({ terminate: true });
    expect(await run(pier('{"runId":"r1"}'))).not.toHaveProperty("terminate");
    expect(await run("echo 'queued r1 · x'")).not.toHaveProperty("terminate");
    expect(await run(`${pier("queued r1 · x")}; exit 1`)).not.toHaveProperty("terminate");
  });
});

describe("a disposed session", () => {
  it("refuses every way of putting work into it, instead of dropping it", async () => {
    const { fake, session: s } = session();
    await s.dispose();
    await expect(s.prompt("hi")).rejects.toThrow("closed");
    await expect(s.steer("hi")).rejects.toThrow("closed");
    await expect(s.followUp("hi")).rejects.toThrow("closed");
    await expect(
      s.systemInput("result", { kind: "task-callback", taskId: "t", runId: "r", sourceSessionId: null }, "followUp"),
    ).rejects.toThrow("closed");
    // A rejection is what makes a callback retry; a resolved promise would
    // have marked the run delivered and lost it.
    await expect(s.history()).rejects.toThrow("closed");
    expect(fake.calls).toEqual(["dispose"]);
  });

  it("still takes work before that", async () => {
    const { fake, session: s } = session();
    await s.prompt("hi");
    await s.systemInput(
      "x",
      { kind: "task-callback", taskId: "t", runId: "r", sourceSessionId: null },
      "followUp",
    );
    expect(fake.calls).toEqual(["prompt", "sendCustomMessage"]);
  });
});

describe("a prompt that races a turn", () => {
  it("is queued rather than thrown away", async () => {
    const { fake, session: s } = session();
    await s.prompt("hi");
    // Bare, Pi refuses a prompt that arrives while a turn is running and the
    // message is gone. The core decided "prompt" against a state it read one
    // step earlier, so the queue is where a turn that started since must put
    // it — the same place core/queue.ts sends an auto message mid-turn.
    expect(fake.promptOptions).toMatchObject([{ streamingBehavior: "followUp" }]);
  });

});

it("lists the skills its loader holds — the set /skill: expands — as name and description only", () => {
  const fake = fakePi();
  const skill = { name: "pier-tasks", description: "Delegate.", filePath: "/s/SKILL.md", baseDir: "/s", disableModelInvocation: true };
  const pi = { ...fake.pi, resourceLoader: { getSkills: () => ({ skills: [skill], diagnostics: [] }) } };
  expect(new PiSession(pi as never).skills()).toEqual([{ name: "pier-tasks", description: "Delegate." }]);
});

describe("a system input handed to a streaming session", () => {
  const origin = {
    kind: "task-message", taskId: "t", runId: "r", sourceSessionId: "parent",
    messageId: "m1", messageKind: "follow_up",
  } as const;

  it("is reported as in flight — Pi's own queues cannot see it", async () => {
    const { fake, session: s } = session();
    fake.pi.isStreaming = true;
    await s.systemInput("guidance", origin, "followUp");
    // Pi parks a custom message on the agent, so both of these stay empty and
    // the transcript has nothing either: a sender asking them would re-send
    // the same guidance every sweep until it gave up on a delivered message.
    expect(await s.pendingQueue()).toEqual({ steering: [], followUp: [] });
    expect(await s.pendingSystemInputs()).toEqual([origin]);
  });

  it("stops being in flight once the turn that would drain it is over", async () => {
    const { fake, session: s } = session();
    fake.pi.isStreaming = true;
    await s.systemInput("guidance", origin, "followUp");
    fake.pi.isStreaming = false;
    // Idle means drained, aborted or cleared — never "still on its way": a
    // sender told otherwise waits on it forever (§5).
    expect(await s.pendingSystemInputs()).toEqual([]);
  });

  it("is dropped from the queue the composer recalls, though it is nobody's draft", async () => {
    const { fake, session: s } = session();
    fake.pi.isStreaming = true;
    await s.systemInput("guidance", origin, "followUp");
    await s.clearQueue();
    expect(await s.pendingSystemInputs()).toEqual([]);
    expect(fake.calls).toEqual(["sendCustomMessage", "clearQueue"]);
  });

  it("is not in flight when the session took it as a turn", async () => {
    const { session: s } = session();
    await s.systemInput("guidance", origin, "followUp");
    // Idle: Pi appended it and started a turn, so the transcript is the answer.
    expect(await s.pendingSystemInputs()).toEqual([]);
  });
});

describe("a turn the provider never answered", () => {
  const outage = '503 {"error":{"message":"Upstream service overloaded"},"type":"error"}';
  /** What Pi records for an attempt that never reached the model: an assistant
   *  message with no content at all, and the reason on the side. */
  const stopped = (): PiMessage => ({
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: outage,
    timestamp: 1,
  });

  it("crosses the seam as a failure carrying the provider's words", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    const final = stopped();
    fake.pi.messages.push(final);
    fake.emit({ type: "agent_end", messages: [final] });
    // An empty turn-end alone is what every surface reads as "said nothing";
    // the error is on the turn *and* delivered, so neither can miss it.
    expect(seen).toMatchObject([
      { type: "turn-end", text: "", error: outage },
      { type: "error", message: outage },
    ]);
  });

  it("ends exactly once after Pi's retries are exhausted", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    const final = stopped();
    fake.pi.messages.push(final);
    // Pi retried this one four times in a row on a real outage. Each attempt
    // ends an agent run of its own; only the last of them ended the turn.
    fake.emit({ type: "agent_end", willRetry: true, messages: [final] });
    expect(seen).toEqual([{ type: "error", message: `model request failed (${outage}) — retrying` }]);
    fake.emit({ type: "agent_end", willRetry: false, messages: [final] });
    fake.emit({ type: "agent_settled" });
    expect(seen.slice(1)).toMatchObject([
      { type: "turn-end", text: "", error: outage },
      { type: "error", message: outage },
      { type: "state", state: "idle" },
    ]);
  });

  it("tells the chat once that a failed request is being retried", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    const timeout = { ...stopped(), errorMessage: "Request timed out." };
    fake.emit({ type: "agent_end", willRetry: true, messages: [timeout] });
    fake.emit({ type: "agent_end", willRetry: true, messages: [timeout] });
    expect(seen).toEqual([{ type: "error", message: "model request failed (Request timed out.) — retrying" }]);
    fake.emit({ type: "agent_settled" });
    // The next run's retries are news again.
    fake.emit({ type: "agent_end", willRetry: true, messages: [timeout] });
    expect(seen.filter((e) => e.type === "error")).toHaveLength(2);
  });

  it("settles as aborted when retry backoff is cancelled", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    const attempt = stopped();
    fake.pi.messages.push(attempt);
    fake.emit({ type: "agent_end", willRetry: true, messages: [attempt] });
    fake.emit({ type: "auto_retry_end" });
    fake.emit({ type: "agent_settled" });
    expect(seen.slice(1)).toMatchObject([
      { type: "turn-end", text: "" },
      { type: "state", state: "idle" },
    ]);
  });
});

describe("the moment the seam calls a session idle", () => {
  it("already reads idle inside the subscriber the idle event wakes", () => {
    const fake = fakePi();
    // Pi's real order: `_isAgentRunActive` stays true across the last
    // `agent_end` — auto-compaction and queued continuations run past it — and
    // is cleared one statement before `agent_settled` is emitted.
    fake.pi.isStreaming = true;
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    const readBack: string[] = [];
    s.subscribe((event) => {
      seen.push(event);
      if (event.type === "state" && event.state === "idle") readBack.push(s.state);
    });
    const answer: PiMessage = { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 1 };
    fake.pi.messages.push(answer);
    fake.emit({ type: "agent_end", messages: [answer] });
    // An idle here would be the seam contradicting itself, which is what left
    // tasks/agent.ts re-arming for an event it had already been handed.
    expect(seen).toMatchObject([{ type: "turn-end", text: "done" }]);
    expect(s.state).toBe("streaming");

    fake.pi.isStreaming = false;
    fake.emit({ type: "agent_settled" });
    expect(seen.at(-1)).toEqual({ type: "state", state: "idle" });
    // The inverted assertion is the contract: whoever the idle wakes may act
    // on `state` without racing Pi.
    expect(readBack).toEqual(["idle"]);
  });
});

describe("a turn's text before its answer", () => {
  const working = (text: string, stopReason = "toolUse"): PiMessage => ({
    role: "assistant",
    content: [{ type: "text", text }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }],
    stopReason,
    timestamp: 1,
  });
  const answer = (text: string): PiMessage => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 });
  const turnEnds = (seen: SessionEventPayload[]) => seen.filter((e) => e.type === "turn-end");

  it("rides on the turn's one turn-end, and only on that turn's", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    fake.emit({ type: "turn_end", message: working("<open>a — b</open>") });
    fake.emit({ type: "turn_end", message: working("   ") });
    fake.emit({ type: "turn_end", message: working("<note>n</note>") });
    fake.emit({ type: "turn_end", message: answer("Done.") });
    fake.emit({ type: "turn_end", message: answer("Next.") });
    expect(turnEnds(seen)).toMatchObject([{ text: "Done.", earlier: "<open>a — b</open>\n<note>n</note>" }, { text: "Next." }]);
    expect(turnEnds(seen)[1]).not.toHaveProperty("earlier");
  });

  it("carries a non-dispatch call's text without its `<say>` tags", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    fake.emit({ type: "turn_end", message: working("Checking.\n<say>On it.</say>"), toolResults: [{ role: "toolResult", toolCallId: "t1", content: "ok" }] });
    fake.emit({ type: "turn_end", message: answer("Done.") });
    expect(turnEnds(seen)).toMatchObject([{ text: "Done.", earlier: "Checking.\nOn it." }]);
  });

  it("is the reply only in its `<say>` when Pi ended the turn on a dispatch's receipt", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    const receipt: PiMessage = { role: "toolResult", toolCallId: "t1", content: "queued r1 · x", details: { pierDispatch: true } };
    const text = "Let me launch a worker. <note>x</note>\n<say>Opus, high: a long one.</say>";
    fake.emit({ type: "turn_end", message: working(text), toolResults: [receipt] });
    fake.emit({ type: "agent_end", messages: [working(text), receipt] });
    expect(turnEnds(seen)).toEqual([expect.objectContaining({ text: "Opus, high: a long one.", earlier: "Let me launch a worker. <note>x</note>" })]);
  });

  it("never carries an errored or aborted attempt's text", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    const failed = working("<done>x</done>", "error");
    fake.emit({ type: "turn_end", message: failed });
    fake.emit({ type: "turn_end", message: working("<done>y</done>", "aborted") });
    fake.emit({ type: "agent_end", messages: [working("<done>y</done>", "aborted")] });
    expect(turnEnds(seen)).toHaveLength(1);
    expect(turnEnds(seen)[0]).not.toHaveProperty("earlier");
  });

  it("rides on the turn-end of a retry cancelled in its backoff", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    fake.emit({ type: "turn_end", message: working("<note>kept</note>") });
    const attempt: PiMessage = { role: "assistant", content: [], stopReason: "error", errorMessage: "503" };
    fake.emit({ type: "agent_end", willRetry: true, messages: [attempt] });
    fake.emit({ type: "agent_settled" });
    expect(turnEnds(seen)).toMatchObject([{ text: "", earlier: "<note>kept</note>" }]);
  });

  it("spans a retried request, once, for each subscriber", () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never);
    const seen: SessionEventPayload[][] = [[], []];
    s.subscribe((event) => seen[0]!.push(event));
    s.subscribe((event) => seen[1]!.push(event));
    // Pi's order: the failed attempt ends its run, the retry is a run of its own with no input.
    fake.emit({ type: "turn_end", message: working("<open>a — b</open>") });
    const attempt = working("<done>lost</done>", "error");
    fake.emit({ type: "turn_end", message: attempt });
    fake.emit({ type: "agent_end", willRetry: true, messages: [attempt] });
    fake.emit({ type: "agent_start" });
    fake.emit({ type: "turn_end", message: working("<note>n</note>") });
    fake.emit({ type: "turn_end", message: answer("Done.") });
    fake.emit({ type: "agent_end", messages: [answer("Done.")] });
    fake.emit({ type: "turn_end", message: answer("Next.") });
    for (const events of seen) {
      expect(turnEnds(events)).toMatchObject([{ text: "Done.", earlier: "<open>a — b</open>\n<note>n</note>" }, { text: "Next." }]);
      expect(turnEnds(events)[1]).not.toHaveProperty("earlier");
    }
  });
});

describe("a session naming itself after its first exchange", () => {
  const exchange = (fake: ReturnType<typeof fakePi>, users = 1): void => {
    for (let i = 0; i < users; i++) {
      fake.pi.messages.push({ role: "user", content: `[operator<web> 10:12] fix the parser (${i})`, timestamp: 1 });
      fake.pi.messages.push({ role: "assistant", content: [{ type: "text", text: "Done — parser.ts" }], timestamp: 2 });
    }
    fake.emit({ type: "agent_end", messages: fake.pi.messages });
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("asks the title model once, appends the answer and announces the rename", async () => {
    const suggest = vi.fn(async () => "Parser fix");
    const wrote = vi.fn();
    const fake = fakePi();
    const s = new PiSession(fake.pi as never, () => [], wrote, { value: "long" }, () => suggest);
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    s.subscribe(() => {}); // a second consumer (a task run) sees the same turn-end
    exchange(fake);
    await settle();
    expect(suggest).toHaveBeenCalledExactlyOnceWith("[operator<web> 10:12] fix the parser (0)", "Done — parser.ts");
    expect(fake.calls).toContain("appendSessionInfo:Parser fix");
    expect(wrote).toHaveBeenCalledOnce();
    expect(seen).toContainEqual({ type: "renamed", title: "Parser fix" });
  });

  it("reports a failed request as an error on the session, and keeps the prompt title", async () => {
    const fake = fakePi();
    const s = new PiSession(fake.pi as never, () => [], () => {}, { value: "long" }, () => async () => {
      throw new Error("401 invalid key");
    });
    const seen: SessionEventPayload[] = [];
    s.subscribe((event) => seen.push(event));
    exchange(fake);
    await settle();
    expect(fake.calls).not.toContainEqual(expect.stringMatching(/^appendSessionInfo/));
    expect(seen).toContainEqual({ type: "error", message: expect.stringContaining("401 invalid key") });
  });

  it("leaves alone a session that has a name, has history, or whose operator picked no model", async () => {
    const suggest = vi.fn(async () => "never");
    // Named (a task's).
    const named = fakePi();
    named.pi.sessionManager.appendSessionInfo("digest");
    named.calls.length = 0;
    new PiSession(named.pi as never, () => [], () => {}, { value: "long" }, () => suggest).subscribe(() => {});
    exchange(named);
    // Resumed with more than one exchange behind it.
    const old = fakePi();
    new PiSession(old.pi as never, () => [], () => {}, { value: "long" }, () => suggest).subscribe(() => {});
    exchange(old, 2);
    // Off.
    const off = fakePi();
    new PiSession(off.pi as never).subscribe(() => {});
    exchange(off);
    await settle();
    expect(suggest).not.toHaveBeenCalled();
    expect([...named.calls, ...old.calls, ...off.calls]).not.toContainEqual(expect.stringMatching(/^appendSessionInfo/));
  });

});

describe("a directory reached through a symlink", () => {
  const real = realpathSync(mkdtempSync(join(tmpdir(), "pier-real-")));
  const link = join(mkdtempSync(join(tmpdir(), "pier-link-")), "proj");
  symlinkSync(real, link);

  it("is created under its real path, so one directory is one project", async () => {
    const factory = new PiAgentFactory();
    const session = await factory.create({ cwd: link });
    // The mocked SessionManager/createAgentSession name the session after the
    // cwd they were handed.
    expect(session.id).toBe(real);
    await session.dispose();
  });

  /** A factory whose disk is one session in `cwd`. */
  const listing = (cwd: string) =>
    new PiAgentFactory(undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
      scan: async () => [{ id: "s", path: `${cwd}/f.jsonl`, cwd, created: 1, modified: 2 }],
    });

  it("is listed under its real path, however an older session recorded it", async () => {
    expect((await listing(link).list())[0]?.cwd).toBe(real);
  });

  // A worktree that was merged and removed: the session list must still read it as a
  // branch of the repository beside it, which only holds if the part of the
  // path that does exist is spelled the way that repository's own session is.
  it("resolves as much of a deleted directory's path as still exists", async () => {
    const gone = join(link, "pier.merged-branch");
    expect((await listing(gone).list())[0]?.cwd).toBe(join(real, "pier.merged-branch"));
  });
});

describe("titleFromAnswer", () => {
  it("takes one clean line out of whatever the model said", () => {
    expect(titleFromAnswer('"Parser fix."\nsecond line')).toBe("Parser fix");
    expect(titleFromAnswer("「解析器修复」。")).toBe("解析器修复");
    expect(titleFromAnswer("  \n")).toBe("");
    expect(titleFromAnswer("x".repeat(100))).toHaveLength(80);
  });
});

describe("the continuous conversation's seam", () => {
  const injected = async (cwd: string, role?: "worker"): Promise<string[]> => {
    const factory = new PiAgentFactory(() => "pier notes", [], undefined, undefined, undefined, () => ({ skillsOff: [] }));
    await (await factory.create({ cwd, role })).dispose();
    const loader = loaders.at(-1)!;
    const contract = loader.systemPromptOverride().split("\n").find((line) => line.startsWith("# You are ")) ?? "no contract";
    return [contract, ...loader.agentsFilesOverride({ agentsFiles: [{ path: "/repo/AGENTS.md", content: "repo" }] }).agentsFiles.map((f) => f.path)];
  };

  it("gives the dispatcher contract only to a session in the home, and the project context only real files", async () => {
    const home = join(process.env.PIER_HOME!, "home");
    expect(await injected(home)).toEqual(["# You are the main session of Pier's continuous conversation", "/repo/AGENTS.md"]);
    expect(await injected("/tmp/elsewhere")).toEqual(["no contract", "/repo/AGENTS.md"]);
    expect(await injected(home, "worker")).toEqual(["# You are a worker", "/repo/AGENTS.md"]);
  });

  it("appends the launch's context files after the cwd's own, created or reopened", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pier-context-"));
    const charter = join(dir, "AGENTS.md");
    writeFileSync(charter, "charter");
    // A directory cannot be read as a file: it stands for any unreadable one.
    const contextFiles = [join(dir, "missing.md"), charter, dir];
    const factory = new PiAgentFactory(() => "", [], undefined, undefined, undefined, () => ({ skillsOff: [] }), undefined, {
      scan: async () => [{ id: "head-1", path: join(dir, "f.jsonl"), cwd: "/tmp/home", created: 1, modified: 2 }],
    }, (id) => (id === "head-1" ? { contextFiles } : {}));
    const files = async (open: Promise<{ dispose(): Promise<void> }>) => {
      await (await open).dispose();
      return loaders.at(-1)!.agentsFilesOverride({ agentsFiles: [{ path: "/home/AGENTS.md", content: "home" }] }).agentsFiles;
    };
    for (const open of [() => factory.create({ cwd: "/tmp/home", contextFiles }), () => factory.resume("head-1")]) {
      const loaded = await files(open());
      expect(loaded.map((f) => f.path)).toEqual(["/home/AGENTS.md", charter, dir]);
      expect(loaded[1]?.content).toBe("charter");
      expect(loaded[2]?.content).toMatch(/^\(could not be read: EISDIR/);
    }
  });

  it("compacts a main session at 140K, a worker and a lead at 260K, and no other session", async () => {
    const home = join(process.env.PIER_HOME!, "home");
    const path = () => join(mkdtempSync(join(tmpdir(), "pier-cap-")), "f.jsonl");
    const factory = new PiAgentFactory(() => "", [], undefined, undefined, undefined,
      () => ({ skillsOff: [] }), undefined, {
        scan: async () => [["member", home], ["worker-1", "/tmp/wt"], ["user-1", "/tmp/wt"]]
          .map(([id, cwd]) => ({ id: id!, path: path(), cwd: cwd!, created: 1, modified: 2 })),
      }, (id) => (id === "worker-1" ? { role: "worker" } : {}));
    const reserves = async (open: Promise<{ dispose(): Promise<void> }>) => {
      await (await open).dispose();
      return opened.at(-1)!.overrides;
    };
    const main = [{ compaction: { reserveTokens: 260_000 } }];
    expect(await reserves(factory.create({ cwd: home }))).toEqual(main);
    expect(await reserves(factory.create({ cwd: "/tmp/wt", role: "lead" }))).toEqual([{ compaction: { reserveTokens: 140_000 } }]);
    expect(await reserves(factory.create({ cwd: home, role: "worker" }))).toEqual([{ compaction: { reserveTokens: 140_000 } }]);
    expect(await reserves(factory.resume("worker-1"))).toEqual([{ compaction: { reserveTokens: 140_000 } }]);
    // Decided by what the session is, not by who opens it: a run reusing a
    // chain member leaves it at main's cap, and a user's session uncapped.
    expect(await reserves(factory.resume("member"))).toEqual(main);
    expect(await reserves(factory.resume("user-1"))).toEqual([]);
    expect(await reserves(factory.create({ cwd: "/tmp/wt" }))).toEqual([]);
  });

  /** A session whose model and settings manager are what the cap reads and writes. */
  function capped(window: number, cap?: number, instanceReserve = 16_384) {
    const fake = fakePi();
    const overrides: unknown[] = [];
    const models: Record<string, { provider: string; id: string; contextWindow: number }> = {
      big: { provider: "p", id: "big", contextWindow: 1_000_000 },
      mid: { provider: "p", id: "mid", contextWindow: 272_000 },
      small: { provider: "p", id: "small", contextWindow: 64_000 },
    };
    Object.assign(fake.pi, {
      model: { provider: "p", id: "m", contextWindow: window },
      getContextUsage: () => ({ tokens: 50_000, contextWindow: window }),
      settingsManager: {
        getCompactionSettings: () => ({ enabled: true, reserveTokens: instanceReserve, keepRecentTokens: 20_000 }),
        applyOverrides: (o: unknown) => overrides.push(o),
      },
      modelRuntime: { getModel: (_p: string, id: string) => models[id] },
      setModel(m: { contextWindow: number }) { (fake.pi as unknown as { model: unknown }).model = m; },
    });
    return { s: new PiSession(fake.pi as never, () => [], () => {}, { value: "long" }, () => undefined, cap), overrides };
  }

  it("turns a cap into a reserve for the model's window, and recomputes it on a model switch", async () => {
    const { s, overrides } = capped(400_000, 260_000);
    expect(overrides).toEqual([{ compaction: { reserveTokens: 140_000 } }]);
    await s.setModel({ provider: "p", id: "big" });
    // A window the cap would nearly fill compacts at 80% of itself, and never later than the instance's reserve.
    await s.setModel({ provider: "p", id: "mid" });
    await s.setModel({ provider: "p", id: "small" });
    expect(overrides.slice(1)).toEqual([
      { compaction: { reserveTokens: 740_000 } },
      { compaction: { reserveTokens: 54_400 } },
      { compaction: { reserveTokens: 16_384 } },
    ]);
  });

  it("reports where the session compacts: at its cap, else at the instance's reserve", () => {
    expect(capped(400_000, 100_000).s.contextUsage).toEqual({ tokens: 50_000, contextWindow: 400_000, compactAt: 100_000 });
    expect(capped(400_000).s.contextUsage?.compactAt).toBe(400_000 - 16_384);
  });

  it("leaves a session without a cap on the instance's setting", async () => {
    const { s, overrides } = capped(400_000);
    await s.setModel({ provider: "p", id: "big" });
    expect(overrides).toEqual([]);
  });

  it("appends a seed without starting a turn", async () => {
    const { fake, session: s } = session();
    const sent: unknown[] = [];
    fake.pi.sendCustomMessage = (...args: unknown[]) => {
      sent.push(args[1]);
      return Promise.resolve();
    };
    await s.systemInput("seed", { kind: "session-seed", reason: "first", previousSessionId: null }, "append");
    expect(sent).toEqual([{ triggerTurn: false, deliverAs: undefined }]);
    expect(await s.pendingSystemInputs()).toEqual([]);
  });

  it("reads the branch, so a compaction that kept no user turn still shows the last one", async () => {
    const { fake, session: s } = session();
    const reply = { role: "assistant", content: [{ type: "text", text: "a long answer" }], timestamp: 3 };
    Object.assign(fake.pi.sessionManager, {
      getBranch: () => [
        { type: "message", message: { role: "user", content: "before the compaction", timestamp: 2 } },
        { type: "compaction", summary: "summary", tokensBefore: 9, timestamp: "2026-01-01T00:00:00Z" },
        { type: "message", message: reply },
      ],
    });
    // The model's context after the compaction: not one user turn left in it.
    fake.pi.messages = [reply] as PiMessage[];
    expect((await s.history()).filter((t) => t.role === "user")).toEqual([{ role: "user", text: "before the compaction", at: 2 }]);
  });
});

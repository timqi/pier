import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatCommandRefused, ItemNotFound, MainChain } from "../core/chain.js";
import { Chains } from "../core/chains.js";
import type { ChainList } from "./types.js";
import { splitItem, splitSpeaker, withItem } from "../core/identity.js";
import { CHAIN_FULL_TOKENS, CHAIN_IDLE_MS as IDLE_MS } from "../core/types.js";
import { EventHub } from "../core/hub.js";
import { Router } from "../core/router.js";
import { fakeSession as sharedFake, type FakeSession } from "../core/session.testkit.js";
import type {
  AgentFactory,
  AgentSession,
  ChatTurn,
  LedgerRun,
} from "../core/types.js";
import type {
  ConfigStore,
  PackageStore,
  ProviderManager,
} from "../agent/types.js";
import { CUSTOM_TOOL_RULES, normalizeCustomTools } from "../tools.js";
import { TaskService } from "../tasks/service.js";
import { TaskStore } from "../tasks/store.js";
import type { ItemRecord, ItemRun, OpenItems, TaskDefinition, TaskRun } from "../tasks/types.js";
import { ACCENTS, ICON_PLATE, SettingsStore } from "../settings.js";
import { UpdateCheck } from "../update.js";
import { openDb } from "../db.js";
import { ProviderFlows } from "./provider-flows.js";
import { SessionStateStore } from "./session-state.js";
import { AuthStore, requireAuth } from "./auth.js";
import { MAX_FILE_BYTES } from "./fs.js";
import { createServer, instanceManifest, tabPrefix, withAccent, withAccentIcon, withInstanceName, withTabPrefix } from "./server.js";
import type { SecretsControl } from "./instance.js";
import type { ToolsSyncNote } from "./types.js";

/** Pi's side scripted by each test, on a two-model menu, with a queue to recall. */
const fakeSession = (id: string): FakeSession => sharedFake(id, {
  scripted: true,
  model: { provider: "anthropic", id: "claude-opus-4-5" },
  models: [{ provider: "anthropic", id: "claude-opus-4-5" }, { provider: "openai", id: "gpt-5.2" }],
  thinkingLevel: "medium",
  levels: ["off", "low", "medium", "high"],
  contextUsage: { tokens: 1200, contextWindow: 200_000, compactAt: 183_616 },
  history: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }],
  queue: { steering: ["s-msg"], followUp: ["f-msg"] },
});

/** A run row as the store keeps it: queued, background, launched by s1. */
const storedRun = (task: TaskDefinition, id: string, over: Partial<TaskRun> = {}): TaskRun => ({
  id, taskId: task.id, taskRevision: 1, parentRunId: null, groupId: null,
  resumedFromRunId: null, triggerSource: "agent",
  invokedBySessionId: "s1", sourceSessionId: null, targetSessionId: null,
  sessionMode: null, callbackSessionId: null, background: true, callbackState: null,
  callbackAttempts: 0, callbackError: null, callbackNextAttemptAt: null,
  state: "queued", input: null, context: { definition: task }, probe: null,
  matched: null, result: null, error: null, skipReason: null,
  queuedAt: 1, startedAt: null, finishedAt: null,
  ...over,
});

/** The managed CLI tools this test pretends Pier can install, as main.ts
 *  assembles them. */
const TOOLS = [{
  name: "rg",
  summary: "searches a tree by content",
  binary: { spec: "github:BurntSushi/ripgrep", installed: false, version: null, path: null, error: null },
}, {
  name: "fd",
  summary: "finds files by name",
  binary: { spec: "github:sharkdp/fd", installed: false, version: null, path: null, error: null },
}];
/** GET /api/settings on a fresh instance. */
const SETTINGS_JSON = {
  publicUrl: "",
  modelMenu: [],
  autoUpdate: false,
  skillsOff: [],
  tools: [],
  customTools: [],
  accent: "",
  voice: "doubao",
  accents: ACCENTS,
  catalog: TOOLS.map((entry) => ({ ...entry, enabled: false })),
  toolsTaskId: null,
};

/** The chain register, as main.ts wires it over `db`; `/done` is the route's test's. */
const chainsOf = (db: DatabaseSync, openCount: (chainId: string) => number = () => 0) =>
  ({ chains: new Chains(db, openCount), changed: () => {}, close: (): string => { throw new Error("unused"); }, launcher: () => null });

/** A chain with no members, for the rigs that never send to it. */
const idleChain = (factory: AgentFactory, router: Router, hub: EventHub, db = openDb(":memory:")): MainChain =>
  new MainChain(db, { factory, router, home: join(tmpdir(), "pier-unused-home"), ...chainsOf(db), ledger: () => [], status: () => ({ text: "Nothing open.", seed: "Nothing open.", snapshot: { version: 1, items: [] }, sessions: {} }), defaults: async () => ({ defaultModel: null, defaultThinkingLevel: null }) });

/** Scripted ConfigStore — records calls, echoes canned content. */
function fakeConfig(): ConfigStore & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    globalDir: "/home/t/.pier/pi",
    listFiles: async () => {
      calls.push("listFiles");
      return [{ name: "SYSTEM.md", exists: true, readonly: false }];
    },
    readFile: async (name) => {
      calls.push(`read:${name}`);
      if (name === "nope.md") throw new Error("not an editable config file");
      return "content";
    },
    writeFile: async (name, content) => {
      calls.push(`write:${name}=${content}`);
    },
    readDefaults: async () => {
      calls.push("readDefaults");
      return { defaultModel: { provider: "anthropic", id: "claude" }, defaultThinkingLevel: "high" };
    },
    writeDefaults: async (defaults) => {
      calls.push(`writeDefaults:${JSON.stringify(defaults)}`);
    },
  };
}

/** An empty registry; the route contract itself is packages.test.ts. */
const fakePackages = (): PackageStore => {
  const registry = { packages: [], checkedAt: null, busy: null };
  const refuse = async (): Promise<never> => { throw new Error("not in this test"); };
  return { list: async () => registry, install: refuse, remove: refuse, update: refuse, setEnabled: refuse, checkUpdates: refuse };
};

/** Provider-owned prompts/events without a Pi runtime or real credentials. */
function fakeProviders(): ProviderManager & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    providers: async () => [
      {
        id: "anthropic",
        name: "Anthropic",
        builtin: true,
        methods: [
          { type: "api_key", name: "Anthropic API key" },
          { type: "oauth", name: "Claude Pro/Max", subscription: true },
        ],
        configured: false,
      },
    ],
    setup: async (input) => void calls.push(`setup:${input.kind}:${input.id}:${input.endpoint ?? "default"}`),
    check: async (providerId, modelId) => {
      calls.push(`check:${providerId}/${modelId}`);
      const sent = `{"model":"${modelId}","messages":[{"role":"user","content":"hi"}]}`;
      return providerId === "anthropic"
        ? { ok: true, model: modelId, ms: 42, request: sent, response: "Hi!" }
        : { ok: false, model: modelId, ms: 7, request: sent, response: "401 invalid_api_key" };
    },
    login: async (providerId, type, interaction) => {
      calls.push(`login:${providerId}:${type}`);
      if (type === "oauth") {
        interaction.notify({ type: "auth_url", url: "https://auth.example/authorize" });
      }
      const value = await interaction.prompt({
        type: type === "api_key" ? "secret" : "manual_code",
        message: type === "api_key" ? "API key" : "Authorization code",
      });
      calls.push(`response:${value}`);
      return async () => void calls.push(`rollback:${providerId}`);
    },
    logout: async (providerId) => void calls.push(`logout:${providerId}`),
  };
}

/** Scripted SecretsControl — in memory, never touches disk or vt. */
function fakeSecrets(opts: { unlockError?: string; doctorError?: string } = {}): SecretsControl & { calls: string[] } {
  const calls: string[] = [];
  let mode: "vt" | "file" | undefined;
  let lockedReason = "unlock() has not run";
  return {
    calls,
    get state() {
      return mode ? ("unlocked" as const) : ("locked" as const);
    },
    get mode() {
      return mode;
    },
    get lockedReason() {
      return lockedReason;
    },
    unlock: async () => {
      calls.push("unlock");
      if (opts.unlockError) {
        lockedReason = opts.unlockError;
        throw new Error(opts.unlockError);
      }
      mode = "file";
      lockedReason = "";
    },
    rotateKek: async (next?: "vt" | "file") => {
      calls.push(`rotate:${next ?? "keep"}`);
      if (!mode) throw new Error(`secrets locked: ${lockedReason}`);
      if (next) mode = next;
    },
    doctor: async () => {
      calls.push("doctor");
      if (opts.doctorError) throw new Error(opts.doctorError);
      return "vt doctor — vt v1\n\nAgent:\n  no agent listening";
    },
  };
}

function setup(
  cwd = "/tmp",
  secrets = fakeSecrets(),
  /** Latest published version, and how (or whether) this instance can take it. */
  update: {
    latest?: string;
    updater?: {
      apply: () => Promise<"started" | "not-installed" | "failed">;
      problem?: () => string | null;
    } | null;
  } = {},
  prepareState: (db: DatabaseSync) => void = () => {},
) {
  const session = fakeSession("s1");
  const factory: AgentFactory = {
    availableModels: vi.fn(async () => [{ provider: "anthropic", id: "claude-opus-4-5" }]),
    create: vi.fn(async () => session),
    resume: vi.fn(async () => session),
    // `modified` is the listing's own date for a session: the transcript's
    // mtime, which is the only record of a turn that survives a restart.
    list: vi.fn(async () => [{ id: "s1", cwd, createdAt: 1, modified: Date.now() }]),
    // Derived from the same list, like the real seam: a fake that answers the
    // two independently can agree with nothing.
    find: vi.fn(async (id: string) => (await factory.list()).find((s) => s.id === id)),
    search: vi.fn(async () => []),
    readHistory: vi.fn(async () => undefined),
    readSystemPrompt: vi.fn(async () => undefined),
  };
  const hub = new EventHub();
  const router = new Router(hub, () => factory.resume("s1"));
  // Hermetic: every store shares one in-memory database, never the real $HOME.
  const db = openDb(":memory:");
  prepareState(db);
  const state = new SessionStateStore(db);
  const config = fakeConfig();
  const providers = fakeProviders();
  const settings = new SettingsStore(db);
  const updates = new UpdateCheck("0.0.1", () => Promise.resolve(update.latest ?? "0.0.1"));
  const updater = update.updater
    ? { apply: update.updater.apply, problem: update.updater.problem ?? (() => null) }
    : null;
  const continuous = idleChain(factory, router, hub, db);
  const tasks = new TaskService(new TaskStore(db), factory, router, hub, { modelMenu: () => [], continuous, chains: continuous.chains });
  /** The configuration subscription's switch, as main.ts reads it from ConfigSync. */
  const subscription = { enabled: false };
  const app = new Hono();
  const onUnlocked = vi.fn();
  // Stands in for channels/conversations.ts: session id → the IM channel that owns it.
  const imOwners = new Map<string, string>();
  // Wired like main.ts: the adapters are its business, the eviction core's.
  const reload = vi.fn(() => router.evictIdle(0, Date.now(), { includeWatched: true }));
  // Stands in for main.ts's task lifecycle: web/ stores the set and says so,
  // the instance layer is what installs anything.
  const onToolsChanged = vi.fn(() => Promise.resolve<ToolsSyncNote | null>({ state: "started" }));
  /** What ubix would say about a declared block, for the tests that need it to
   *  say something other than "not installed". */
  const catalogState = new Map<string, { installed: boolean; error: string | null }>();
  /** Set by a test to hold the *next* catalog read open. */
  let parked: Promise<void> | null = null;
  const parkNextCatalogRead = (): { release: () => void } => {
    let release = (): void => {};
    parked = new Promise<void>((resolve) => (release = resolve));
    return { release };
  };
  app.route("/", createServer({
    factory, router, hub, sessions: state, config, packages: fakePackages(), providers, settings, host: "g1", updates, updater, secrets, onUnlocked,
    continuous,
    subscribed: () => subscription.enabled,
    // Assembled like main.ts does: data only, never a subprocess — spawning
    // ubix is the instance layer's business.
    catalog: async () => {
      const answer = {
        entries: [
          ...TOOLS.map((tool) => ({ ...tool, enabled: settings.get().tools.includes(tool.name) })),
          // The blocks the operator declared are rows too, exactly as
          // ManagedTools.status lists them — a fake that leaves them out cannot
          // show what a request replacing them does.
          ...settings.get().customTools.map((tool) => ({
            name: tool.name,
            summary: "",
            enabled: settings.get().tools.includes(tool.name),
            binary: {
              spec: tool.toml,
              installed: catalogState.get(tool.name)?.installed ?? false,
              version: null,
              path: null,
              error: catalogState.get(tool.name)?.error ?? null,
            },
            custom: true,
          })),
        ],
        toolsTaskId: null,
      };
      // The snapshot is taken here, as the real one is: a test that parks a
      // request inside this read is holding a request between what it saw and
      // what it writes — the only window a check made before the transaction
      // has to be wrong in.
      const park = parked;
      parked = null;
      if (park) await park;
      return answer;
    },
    // Composed like main.ts: names are code, and a switch is validated against
    // them rather than against a catalog the same request may be rewriting.
    names: TOOLS.map((tool) => tool.name),
    onToolsChanged,
    // main.ts owns the rule (tools.ts); the route only gets an answer.
    validateCustomTools: (raw: unknown) => {
      const tools = normalizeCustomTools(raw);
      return tools ? { tools } : { error: CUSTOM_TOOL_RULES };
    },
    reload,
    backgroundRuns: (id) => tasks.backgroundRuns(id),
    activeBackgroundRunCounts: () => tasks.activeBackgroundRunCounts(),
    parkedMessages: (id) => tasks.parkedMessages(id),
    taskSessions: () => tasks.taskSessions(),
    leads: () => tasks.store.leads(),
    channelOf: (id) => imOwners.get(id),
  }));
  return {
    app,
    db,
    continuous,
    imOwners,
    session,
    factory,
    hub,
    router,
    state,
    config,
    providers,
    settings,
    tasks,
    secrets,
    onUnlocked,
    onToolsChanged,
    catalogState,
    parkNextCatalogRead,
    subscription,
    reload,
  };
}

/** The session list as a surface reads it: the listing joined with what the
 *  store owns, and the route is where that happens. */
const listed = async (app: Hono): Promise<{ id: string; title?: string; modified?: number; unread: boolean }[]> =>
  (await (await app.request("/api/sessions")).json()) as { id: string; title?: string; modified?: number; unread: boolean }[];

describe("workbench server", () => {
  // `modified` is forwarded for the row's tooltip; it orders nothing.
  it("lists sessions with live state, dated by their transcript", async () => {
    const { app } = setup();
    const res = await app.request("/api/sessions");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { id: "s1", cwd: "/tmp", createdAt: 1, modified: expect.any(Number), state: "idle", unread: false, activeRuns: 0, channel: "web" },
    ]);
  });

  // The dot is a number, so the list asks for the numbers once: a finished run
  // and a foreground one are not in flight, and a session that launched
  // nothing says so. The per-session route still reads whole run objects.
  it("counts the background runs each session has in flight", async () => {
    const { app, db, factory, tasks } = setup();
    vi.mocked(factory.list).mockResolvedValue([
      { id: "s1", cwd: "/tmp", createdAt: 1, modified: Date.now() },
      { id: "s2", cwd: "/tmp", createdAt: 2, modified: Date.now() },
    ]);
    const task = await tasks.create({
      name: "delegate",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: "s1" }, prompt: "work" },
    });
    const store = new TaskStore(db);
    store.saveRun(storedRun(task, "in-flight"));
    store.saveRun(storedRun(task, "finished", { state: "succeeded", finishedAt: 2 }));
    store.saveRun(storedRun(task, "foreground", { background: false, state: "running" }));
    const rows = (await (await app.request("/api/sessions")).json()) as
      { id: string; activeRuns: number }[];
    expect(rows.map((row) => [row.id, row.activeRuns])).toEqual([["s1", 1], ["s2", 0]]);
  });

  // A run's own session is the agent talking to itself: not the operator's
  // conversation, so not a row. A run that *borrowed* a session (reuse) made
  // nothing, and the session it ran in stays the operator's. Still readable by
  // id — a run card's session chip links there — which is /history's business.
  it("leaves the sessions task runs created out of the list", async () => {
    const { app, db, factory, tasks } = setup();
    vi.mocked(factory.list).mockResolvedValue([
      { id: "s1", cwd: "/tmp", createdAt: 1, modified: 1 },
      { id: "child", cwd: "/tmp", createdAt: 2, modified: 2 },
    ]);
    const task = await tasks.create({
      name: "delegate",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd: "/tmp" }, prompt: "work" },
    });
    const store = new TaskStore(db);
    const done = { state: "succeeded", startedAt: 1, finishedAt: 2 } as const;
    store.saveRun(storedRun(task, "made-one", { ...done, sessionMode: "fresh", targetSessionId: "child", context: { definition: task, sessionId: "child" } }));
    store.saveRun(storedRun(task, "borrowed", { ...done, sessionMode: "reuse", targetSessionId: "s1", context: { definition: task, sessionId: "s1" } }));
    const rows = (await (await app.request("/api/sessions")).json()) as { id: string }[];
    expect(rows.map((row) => row.id)).toEqual(["s1"]);
    // Not a row, but a header and an info panel of its own: the by-id route
    // presents it like any other session.
    const res = await app.request("/api/sessions/child");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "child", cwd: "/tmp", createdAt: 2, state: "idle" });
    expect((await app.request("/api/sessions/gone")).status).toBe(404);
  });

  // A lead's live run keeps it in the sidebar (ui/drawer.ts `isLive`);
  // the role is the task store's, only a lead's row carries a phase.
  it("marks a lead's session with its phase and live run", async () => {
    const { app, db, factory, tasks } = setup();
    vi.mocked(factory.list).mockResolvedValue([
      { id: "s1", cwd: "/tmp", createdAt: 1, modified: 1 },
      { id: "lead", cwd: "/tmp", createdAt: 2, modified: 2 },
      { id: "builder", cwd: "/tmp", createdAt: 3, modified: 3 },
    ]);
    const lead = async (runId: string, sessionId: string, design?: true, live = false) => {
      const task = await tasks.create({
        name: "feature",
        trigger: { type: "manual" },
        action: { type: "agent", session: { mode: "fresh", cwd: "/tmp" }, prompt: "go", launch: { role: "lead", ...(design ? { design } : {}) } },
      });
      new TaskStore(db).saveRun(storedRun(task, runId, {
        sourceSessionId: "s1", targetSessionId: sessionId, sessionMode: "fresh", callbackSessionId: "s1",
        context: { definition: task, sessionId }, startedAt: 1,
        ...(live ? { state: "running" } : { state: "succeeded", finishedAt: 2 }),
      }));
    };
    await lead("lead-run", "lead", true);
    await lead("build-run", "builder", undefined, true);
    expect(await (await app.request("/api/sessions")).json()).toEqual([
      { id: "s1", cwd: "/tmp", createdAt: 1, modified: 1, state: "idle", unread: false, activeRuns: 1, channel: "web" },
      { id: "lead", cwd: "/tmp", createdAt: 2, modified: 2, state: "idle", unread: false, activeRuns: 0, channel: "web", phase: "design" },
      { id: "builder", cwd: "/tmp", createdAt: 3, modified: 3, state: "idle", unread: false, activeRuns: 0, channel: "web", phase: "build", runLive: true },
    ]);
  });

  // Stop and instructions to a task run's session go through the head (ui/composer.ts hides the box).
  it("snapshots a worker's and a build lead's session transcript-only, a design lead's and the head's not", async () => {
    const { app, db, tasks } = setup();
    const run = async (runId: string, sessionId: string, launch?: { role: "lead"; design?: true }) => {
      const task = await tasks.create({
        name: runId,
        trigger: { type: "manual" },
        action: { type: "agent", session: { mode: "fresh", cwd: "/tmp" }, prompt: "go", ...(launch ? { launch } : {}) },
      });
      new TaskStore(db).saveRun(storedRun(task, runId, {
        sourceSessionId: "s1", targetSessionId: sessionId, sessionMode: "fresh", callbackSessionId: "s1",
        context: { definition: task, sessionId }, state: "succeeded", startedAt: 1, finishedAt: 2,
      }));
    };
    await run("design-run", "designer", { role: "lead", design: true });
    await run("build-run", "builder", { role: "lead" });
    await run("worker-run", "worker");
    const only = async (id: string) => ((await (await app.request(`/api/sessions/${id}/history`)).json()) as { transcriptOnly?: true }).transcriptOnly;
    expect(await Promise.all(["s1", "designer", "builder", "worker"].map(only))).toEqual([undefined, undefined, true, true]);
  });

  // The badge counts "web" rows only (ui/drawer.ts): an IM turn is delivered
  // to its own chat, and no Console visit is owed for it.
  it("names the IM channel that owns a session", async () => {
    const { app, imOwners } = setup();
    imOwners.set("s1", "slack");
    const rows = (await (await app.request("/api/sessions")).json()) as { channel: string }[];
    expect(rows[0]?.channel).toBe("slack");
  });

  // One source, one shape: the unread mark is joined onto the listing's row,
  // and the title comes off the transcript like everywhere else.
  it("joins what it owns onto the listing", async () => {
    const { app, factory, state } = setup();
    vi.mocked(factory.list).mockResolvedValue([
      { id: "s1", cwd: "/tmp", createdAt: 1, title: "Worked on", modified: 5 },
      { id: "s2", cwd: "/other", createdAt: 2, modified: 6 },
    ]);
    state.setUnread("s1", true);
    expect(await listed(app)).toEqual([
      { id: "s1", cwd: "/tmp", createdAt: 1, title: "Worked on", modified: 5, state: "idle", unread: true, activeRuns: 0, channel: "web" },
      { id: "s2", cwd: "/other", createdAt: 2, modified: 6, state: "idle", unread: false, activeRuns: 0, channel: "web" },
    ]);
  });

  // Every chain's earlier members too: another chain's pane holds only its own, so the row has to say.
  it("names the chain each listed member belongs to", async () => {
    const { app, db, factory } = setup();
    db.exec("INSERT INTO chains(id, name, created_at, archived_at) VALUES ('sec', 'security', 2, NULL); INSERT INTO main_chain VALUES ('old', 'main', 1, 'first'), ('s', 'sec', 2, 'first')");
    vi.mocked(factory.list).mockResolvedValue([
      { id: "old", cwd: "/tmp", createdAt: 1 }, { id: "s", cwd: "/tmp", createdAt: 2 }, { id: "free", cwd: "/tmp", createdAt: 3 },
    ]);
    expect((await listed(app)).map((r) => [r.id, (r as { member?: string }).member])).toEqual([["old", "main"], ["s", "sec"], ["free", undefined]]);
  });

  it("coalesces concurrent full session listings", async () => {
    const { app, factory } = setup();
    let resolve!: (rows: { id: string; cwd: string; createdAt: number }[]) => void;
    vi.mocked(factory.list).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const requests = [app.request("/api/sessions"), app.request("/api/sessions")];
    expect(factory.list).toHaveBeenCalledOnce();
    resolve([{ id: "s1", cwd: "/tmp", createdAt: 1 }]);
    expect((await Promise.all(requests)).map((res) => res.status)).toEqual([200, 200]);
  });

  // A streaming row's time is its turn's, not its transcript's last write.
  it("lists a streaming session with its turn's start, and an idle one without", async () => {
    const { app, session, router } = setup();
    router.attach({ channelId: "web", conversationId: "s1" }, session);
    const row = async () => ((await (await app.request("/api/sessions")).json()) as { streamingSince?: number }[])[0]!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(5_000);
    session.setState("streaming");
    clock.mockRestore();
    expect((await row()).streamingSince).toBe(5_000);
    session.setState("idle");
    expect(await row()).not.toHaveProperty("streamingSince");
  });

  it("marks a session unread when an operator's turn settles, until a client acks", async () => {
    const { app, session, hub, router, state } = setup();
    router.attach({ channelId: "web", conversationId: "s1" }, session);

    // Idle without a witnessed start (e.g. boot) never marks unread.
    session.emit({ type: "state", state: "idle" });
    expect(state.unread("s1")).toBe(false);

    const changed = vi.fn();
    hub.subscribeWorkspace(changed);
    await app.request("/api/sessions/s1/messages", { method: "POST", body: JSON.stringify({ text: "go" }) });
    session.emit({ type: "state", state: "streaming" });
    session.emit({ type: "state", state: "idle" });
    expect(state.unread("s1")).toBe(true);
    expect(changed).toHaveBeenCalledWith({ type: "sessions-changed" });
    const rows = (await (await app.request("/api/sessions")).json()) as { unread: boolean }[];
    expect(rows[0]!.unread).toBe(true);

    // Seen = read: the ack clears the mark and broadcasts the change.
    changed.mockClear();
    expect((await app.request("/api/sessions/s1/read", { method: "POST" })).status).toBe(200);
    expect(state.unread("s1")).toBe(false);
    expect(changed).toHaveBeenCalledWith({ type: "sessions-changed" });

    // Acking a session that isn't unread is a no-op, not a broadcast.
    changed.mockClear();
    await app.request("/api/sessions/s1/read", { method: "POST" });
    expect(changed).not.toHaveBeenCalled();
  });

  // The turn was delivered to a chat or to a supervisor, and no browser is its
  // reader: a mark here would be one nothing could clear.
  it("leaves the turns it is not the reader of unmarked", async () => {
    const { db, hub, router, state, imOwners, tasks } = setup();
    imOwners.set("im", "slack");
    const task = await tasks.create({
      name: "delegate",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd: "/tmp" }, prompt: "work" },
    });
    new TaskStore(db).saveRun(storedRun(task, "made-one", {
      targetSessionId: "child", sessionMode: "fresh",
      state: "succeeded", context: { definition: task, sessionId: "child" }, startedAt: 1, finishedAt: 2,
    }));

    // Attached before the subscription: the attach is not the broadcast under test.
    const sessions = ["im", "child"].map((id) => {
      const own = fakeSession(id);
      router.attach({ channelId: "web", conversationId: id }, own);
      return own;
    });
    const changed = vi.fn();
    hub.subscribeWorkspace(changed);
    for (const own of sessions) {
      own.emit({ type: "state", state: "streaming" });
      own.emit({ type: "state", state: "idle" });
      expect(state.unread(own.id)).toBe(false);
    }
    expect(changed).not.toHaveBeenCalledWith({ type: "sessions-changed" });
  });

  // A lead's dispatch or callback turn reports through main; only a turn the
  // operator sent into, or the conversation's own, is theirs to read.
  it("marks only the turns the operator sent into, and every turn of the conversation", async () => {
    const { app, session, router, state, continuous } = setup();
    router.attach({ channelId: "web", conversationId: "s1" }, session);
    const settle = () => {
      session.emit({ type: "state", state: "streaming" });
      session.emit({ type: "state", state: "idle" });
    };

    settle();
    expect(state.unread("s1")).toBe(false);

    await app.request("/api/sessions/s1/messages", { method: "POST", body: JSON.stringify({ text: "look", mode: "steer" }) });
    settle();
    expect(state.unread("s1")).toBe(true);

    // Consumed by the turn it marked: the next unprompted one is not the operator's.
    await app.request("/api/sessions/s1/read", { method: "POST" });
    settle();
    expect(state.unread("s1")).toBe(false);

    const head = fakeSession("head");
    router.attach({ channelId: "web", conversationId: "head" }, head);
    vi.spyOn(continuous, "chainOf").mockImplementation((id) => (id === "head" ? { chainId: "main", members: ["head"] } : undefined));
    head.emit({ type: "state", state: "streaming" });
    head.emit({ type: "state", state: "idle" });
    expect(state.unread("head")).toBe(true);
  });

  // A dispatch or a moved stage is traced by the status line; a mark would
  // ask the operator to read a turn that said nothing.
  it("leaves a head turn that stayed silent unmarked, and marks one that spoke", async () => {
    const { app, router, state, continuous } = setup();
    const head = fakeSession("head");
    router.attach({ channelId: "web", conversationId: "head" }, head);
    vi.spyOn(continuous, "chainOf").mockImplementation((id) => (id === "head" ? { chainId: "main", members: ["head"] } : undefined));
    const turn = (...texts: string[]) => {
      head.emit({ type: "state", state: "streaming" });
      for (const text of texts) head.emit({ type: "turn-end", text });
      head.emit({ type: "state", state: "idle" });
    };

    turn("<silent>dispatched</silent>\n<open>fix the parser — build</open>", "");
    expect(state.unread("head")).toBe(false);

    // A callback answered in steps alone: its chips are the whole of it.
    turn("");
    expect(state.unread("head")).toBe(false);

    // A failure is news, even after a quiet turn.
    head.emit({ type: "state", state: "streaming" });
    head.emit({ type: "turn-end", text: "" });
    head.emit({ type: "turn-end", text: "", error: "model overloaded" });
    head.emit({ type: "state", state: "idle" });
    expect(state.unread("head")).toBe(true);
    await app.request("/api/sessions/head/read", { method: "POST" });

    turn("<done>fix the parser</done>\nMerged — restart when you like.");
    expect(state.unread("head")).toBe(true);

    // The operator typed: their turn is theirs to read, silent or not.
    await app.request("/api/sessions/head/read", { method: "POST" });
    await app.request("/api/sessions/head/messages", { method: "POST", body: JSON.stringify({ text: "ok", mode: "steer" }) });
    turn("<silent>acknowledged</silent>");
    expect(state.unread("head")).toBe(true);
  });

  it("reloads channels, recycles idle sessions and counts the ones mid-turn", async () => {
    const { app, session, router, reload } = setup();
    // The fixture's standing queue would pin it (core/router.ts); a real idle one is empty.
    session.pendingQueue = async () => ({ steering: [], followUp: [] });
    router.attach({ channelId: "web", conversationId: "s1" }, session);
    const busy = fakeSession("s2");
    busy.setState("streaming");
    router.attach({ channelId: "web", conversationId: "s2" }, busy);

    const res = await app.request("/api/reload", { method: "POST" });
    expect(res.status).toBe(200);
    // The idle one goes so its next message re-reads the agent files; the
    // streaming one is never interrupted, and saying so is the point.
    expect(await res.json()).toEqual({ recycled: 1, busy: 1 });
    expect(reload).toHaveBeenCalledOnce();
    expect(router.stateOf("s1")).toBeUndefined();
    expect(router.stateOf("s2")).toBe("streaming");
  });

  it("reports a reload that could not re-read channel configuration", async () => {
    const { app, reload } = setup();
    reload.mockRejectedValueOnce(new Error("slack: invalid_auth"));
    const res = await app.request("/api/reload", { method: "POST" });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("invalid_auth");
  });

  it("accepts an inbox upload and refuses a malformed one", async () => {
    const { app } = setup();
    const res = await app.request("/api/inbox", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "shot.png", mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64") }),
    });
    expect(res.status).toBe(200);
    const { path } = (await res.json()) as { path: string };
    expect(path.startsWith(join(process.env.PIER_HOME!, "inbox", "web"))).toBe(true);
    expect(path.endsWith("-shot.png")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("png-bytes");

    const bad = await app.request("/api/inbox", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mimeType: "image/png" }), // no data
    });
    expect(bad.status).toBe(400);

    // Buffer.from would "decode" this garbage to bytes; the seam must not.
    const garbage = await app.request("/api/inbox", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mimeType: "image/png", data: "!!!!" }),
    });
    expect(garbage.status).toBe(400);
  });

  it("serves any readable file the agent linked, wherever it wrote it", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pier-files-")));
    writeFileSync(join(root, "report.md"), "# hi");
    const outside = join(realpathSync(mkdtempSync(join(tmpdir(), "pier-outside-"))), "elsewhere.md");
    writeFileSync(outside, "# there");
    symlinkSync(outside, join(root, "link.md"));
    const { app } = setup(root);
    const url = (p: string) => `/api/sessions/s1/files?path=${encodeURIComponent(p)}`;

    const ok = await app.request(url(join(root, "report.md")));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    // Fresh for a minute, so a redraw of the chat asks nothing; validated after.
    expect(ok.headers.get("cache-control")).toBe("private, max-age=60");
    expect(ok.headers.get("etag")).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    expect(await ok.text()).toBe("# hi");
    expect((await app.request(`${url(join(root, "report.md"))}&download=1`)).headers.get("content-disposition"))
      .toBe("attachment; filename*=UTF-8''report.md");

    // A file in Pier's inbox (an inbound user attachment) is also served.
    const inbox = join(process.env.PIER_HOME!, "inbox", "web");
    mkdirSync(inbox, { recursive: true });
    const sent = join(inbox, "1-ab-sent.txt");
    writeFileSync(sent, "from user");
    const fromInbox = await app.request(url(sent));
    expect(fromInbox.status).toBe(200);
    expect(await fromInbox.text()).toBe("from user");

    // A file outside the session's cwd is served: the cwd was never the
    // boundary (the Console password is), and confining to it left a report
    // the agent wrote in another project as a dead card in the chat.
    const elsewhere = await app.request(url(outside));
    expect(elsewhere.status).toBe(200);
    expect(await elsewhere.text()).toBe("# there");
    // A symlink is followed and judged by what it landed on, not by the tree.
    expect(await (await app.request(url(join(root, "link.md")))).text()).toBe("# there");

    // Relative paths, a missing file, a directory, no path at all: refused.
    expect((await app.request(url("report.md"))).status).toBe(404);
    expect((await app.request(url(join(root, "gone.md")))).status).toBe(404);
    expect((await app.request(url(root))).status).toBe(404); // a directory is not a file
    expect((await app.request("/api/sessions/s1/files")).status).toBe(400);

    // Still capped: sparse, because the cap is on what a browser is asked to
    // hold and 32MB of real bytes buys the test nothing.
    const big = join(root, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, MAX_FILE_BYTES + 1);
    expect((await app.request(url(big))).status).toBe(413);
  });

  it("downloads an attachment past the size ceiling as its own bytes, not an error body", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pier-files-")));
    const video = join(root, "muldiv.mp4");
    writeFileSync(video, "");
    truncateSync(video, MAX_FILE_BYTES + 1);
    const log = join(root, "big.log");
    writeFileSync(log, "");
    truncateSync(log, MAX_FILE_BYTES + 1);
    const { app } = setup(root);
    const url = (p: string) => `/api/sessions/s1/files?path=${encodeURIComponent(p)}`;

    const dl = await app.request(`${url(video)}&download=1`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("video/mp4");
    expect(dl.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''muldiv.mp4");
    expect(dl.headers.get("content-length")).toBe(String(MAX_FILE_BYTES + 1));
    expect((await dl.arrayBuffer()).byteLength).toBe(MAX_FILE_BYTES + 1);
    // Played inline, by Range, like the Files viewer.
    const part = await app.request(url(video), { headers: { range: "bytes=0-0" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 0-0/${MAX_FILE_BYTES + 1}`);
    // Any big file downloads; only showing it whole stays capped.
    expect((await app.request(`${url(log)}&download=1`)).status).toBe(200);
    expect((await app.request(url(log))).status).toBe(413);
  });

  it("snapshots history, live state and pending queue on demand", async () => {
    const { app, hub, session } = setup();
    hub.emit("s1", { type: "turn-start" });
    session.setState("streaming");
    session.skills = () => [{ name: "pier-tasks", description: "Delegate work." }];
    const res = await app.request("/api/sessions/s1/history");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      turns: [
        { role: "user", text: "hi" },
        { role: "assistant", text: "hello" },
      ],
      lastSeq: 1,
      epoch: expect.any(String),
      model: { provider: "anthropic", id: "claude-opus-4-5" },
      state: "streaming",
      context: { tokens: 1200, contextWindow: 200_000, compactAt: 183_616 },
      thinkingLevel: "medium",
      queue: { steering: ["s-msg"], followUp: ["f-msg"], parked: [] },
      backgroundRuns: [],
      skills: [{ name: "pier-tasks", description: "Delegate work." }],
    });
    session.setState("idle");
    // ensure() attached the session: its events now reach the hub
    const seen = vi.fn();
    hub.subscribe("s1", seen);
    session.emit({ type: "turn-start" });
    expect(seen).toHaveBeenCalledOnce();
  });

  // A `--after` follow-up waits in the outbox, not in Pi's queue: the snapshot
  // is the only place its target can see it.
  it("snapshots a parked task message beside Pi's queue, named by its run", async () => {
    const { app, db, tasks } = setup();
    const task = await tasks.create({
      name: "review worker",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: "s1" }, prompt: "review" },
    });
    const store = new TaskStore(db);
    store.saveRun(storedRun(task, "worker-run", {
      invokedBySessionId: "lead", sourceSessionId: "lead", targetSessionId: "s1", sessionMode: "reuse",
      state: "running", context: { definition: task, sessionId: "s1" }, startedAt: 1,
    }));
    store.saveMessage({
      id: "m1", runId: "worker-run", kind: "follow_up", fromSessionId: "lead", toSessionId: "s1",
      state: "pending", content: "then run the tests", createdAt: 2, deliveredAt: null,
      error: null, attempts: 1, nextAttemptAt: null,
    });
    const snapshot = await (await app.request("/api/sessions/s1/history")).json() as { queue: unknown };
    expect(snapshot.queue).toEqual({
      steering: ["s-msg"],
      followUp: ["f-msg"],
      parked: [{ messageId: "m1", runName: "review worker", text: "then run the tests" }],
    });
  });

  it("leaves a step's args and output off the snapshot, and serves them per turn", async () => {
    const { app, session } = setup();
    const steps = [
      { kind: "thinking" as const, text: "hmm" },
      { kind: "progress" as const, text: "Inspecting the file." },
      { kind: "tool" as const, id: "t1", toolName: "read", args: { path: "a.ts" }, output: "file", isError: false, done: true },
    ];
    session.history = async () => [
      { role: "user" as const, text: "hi" },
      { role: "assistant" as const, text: "hello", steps },
    ];
    const snapshot = (await (await app.request("/api/sessions/s1/history")).json()) as {
      turns: { steps?: unknown[] }[];
    };
    // The headline needs the thinking text and the step's identity; the bulk
    // — args and output — waits until a group is opened.
    expect(snapshot.turns[1]?.steps).toEqual([
      { kind: "thinking", text: "hmm" },
      { kind: "progress", text: "Inspecting the file." },
      { kind: "tool", id: "t1", toolName: "read", isError: false, done: true },
    ]);

    const detail = await app.request("/api/sessions/s1/turns/1/steps");
    expect(detail.status).toBe(200);
    expect(await detail.json()).toEqual({ steps });
    // A turn with no activity answers with an empty list, not a 404 — and an
    // index past the transcript is the 404.
    expect(await (await app.request("/api/sessions/s1/turns/0/steps")).json()).toEqual({ steps: [] });
    expect((await app.request("/api/sessions/s1/turns/9/steps")).status).toBe(404);
    expect((await app.request("/api/sessions/s1/turns/x/steps")).status).toBe(400);
  });

  it("gzips a long transcript, and only the transcript", async () => {
    const { app, session } = setup();
    const filler = "x".repeat(2000);
    session.history = async () =>
      Array.from({ length: 20 }, () => ({ role: "assistant" as const, text: filler }));
    const res = await app.request("/api/sessions/s1/history", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const body = gunzipSync(Buffer.from(await res.arrayBuffer())).toString();
    expect((JSON.parse(body) as { turns: unknown[] }).turns).toHaveLength(20);
    // The SSE streams must stay uncompressed: an encoder would sit on events
    // until its buffer filled, which is the opposite of a live stream.
    const stream = await app.request("/api/sessions/s1/events", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(stream.headers.get("content-encoding")).toBeNull();
  });

  it("serves the system prompt the transcript holds, without opening the session", async () => {
    const { app, factory } = setup();
    const prompt = { text: "base\n\n<cwd>\n/tmp\n</cwd>", tokens: 6, blocks: [{ label: "Pier baseline", text: "base" }, { label: "Working directory", text: "/tmp" }] };
    vi.mocked(factory.readSystemPrompt).mockImplementation(async (id) => (id === "s1" ? prompt : id === "fresh" ? null : undefined));
    const res = await app.request("/api/sessions/s1/system-prompt");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(prompt);
    expect(factory.resume).not.toHaveBeenCalled();
    const fresh = await app.request("/api/sessions/fresh/system-prompt");
    expect(fresh.status).toBe(404);
    expect(await fresh.json()).toEqual({ error: "No request has carried a system prompt yet" });
    expect((await app.request("/api/sessions/nope/system-prompt")).status).toBe(404);
  });

  // The route sits behind the one boundary every session route does, wired as main.ts wires it.
  it("refuses the system prompt to a caller without the operator's cookie", async () => {
    const { app, factory } = setup();
    const outer = new Hono();
    outer.use("*", requireAuth(new AuthStore(openDb(":memory:"), () => {})));
    outer.route("/", app);
    const res = await outer.request("/api/sessions/s1/system-prompt");
    expect(res.status).toBe(401);
    expect(factory.readSystemPrompt).not.toHaveBeenCalled();
  });

  it("answers the version badge with a real first check, not 'no idea yet'", async () => {
    const apply = vi.fn(() => Promise.resolve("started" as const));
    const { app } = setup("/tmp", fakeSecrets(), { latest: "0.9.0", updater: { apply } });
    // The whole point of statusNow: a browser loading right after a restart is
    // told the truth instead of latest: null.
    expect(await (await app.request("/api/update")).json()).toEqual({
      current: "0.0.1", latest: "0.9.0", available: true, canApply: true, autoUpdate: false, problem: null,
    });

    const res = await app.request("/api/update", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: true, latest: "0.9.0" });
    expect(apply).toHaveBeenCalledOnce();
  });

  it("answers the running version alone, for the reconnect probe", async () => {
    const { app } = setup("/tmp", fakeSecrets(), { latest: "0.9.0" });
    const res = await app.request("/api/version");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ current: "0.0.1" });
  });

  it("refuses to apply an update it cannot apply, and says which reason it is", async () => {
    // Nothing supervises the process: the button is not offered, and the route
    // behind it says what to type instead.
    const bare = setup("/tmp", fakeSecrets(), { latest: "0.9.0" });
    expect((await (await bare.app.request("/api/update")).json() as { canApply: boolean }).canApply).toBe(false);
    const noService = await bare.app.request("/api/update", { method: "POST" });
    expect(noService.status).toBe(409);
    expect(await noService.json()).toEqual({ error: expect.stringContaining("pier update") });

    // Already current: nothing to install, and the updater is never started.
    const apply = vi.fn(() => Promise.resolve("started" as const));
    const current = setup("/tmp", fakeSecrets(), { updater: { apply } });
    expect((await current.app.request("/api/update", { method: "POST" })).status).toBe(409);
    expect(apply).not.toHaveBeenCalled();

    // The unit is gone under a running Pier: a failure, reported as one.
    const broken = setup("/tmp", fakeSecrets(), {
      latest: "0.9.0",
      updater: { apply: () => Promise.resolve("not-installed" as const) },
    });
    const failed = await broken.app.request("/api/update", { method: "POST" });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: expect.stringContaining("pier service install") });
  });

  it("reports a stale updater instead of attempting a handover that cannot happen", async () => {
    // The fnm case: the recorded Node is gone, so the unit would fail to run.
    // Reported whether or not an update is pending, and never attempted.
    const apply = vi.fn(() => Promise.resolve("started" as const));
    const { app } = setup("/tmp", fakeSecrets(), {
      latest: "0.9.0",
      updater: { apply, problem: () => "the node the updater would use is gone" },
    });
    expect(await (await app.request("/api/update")).json()).toMatchObject({
      canApply: true,
      problem: "the node the updater would use is gone",
    });
    const res = await app.request("/api/update", { method: "POST" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "the node the updater would use is gone" });
    expect(apply).not.toHaveBeenCalled();
  });

  it("stores the auto-update switch and rejects a non-boolean", async () => {
    const { app, settings } = setup();
    const put = (autoUpdate: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoUpdate }),
      });
    expect((await put(true)).status).toBe(200);
    expect(settings.get().autoUpdate).toBe(true);
    expect((await put("yes")).status).toBe(400);
    expect(settings.get().autoUpdate).toBe(true);
    expect((await put(false)).status).toBe(200);
    expect(settings.get().autoUpdate).toBe(false);
  });

  it("stores the title model, clears it with null, and rejects anything else", async () => {
    const { app, settings } = setup();
    const put = (titleModel: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ titleModel }),
      });
    expect((await put({ provider: "openai", id: "gpt-5-nano" })).status).toBe(200);
    expect(settings.get().titleModel).toEqual({ provider: "openai", id: "gpt-5-nano" });
    expect((await put("gpt-5-nano")).status).toBe(400);
    expect((await put({ provider: "openai" })).status).toBe(400);
    expect(settings.get().titleModel).toEqual({ provider: "openai", id: "gpt-5-nano" });
    expect((await put(null)).status).toBe(200);
    expect(settings.get().titleModel).toBeUndefined();
  });

  it("switches a managed tool on, tells the instance layer, and refuses a bad delta", async () => {
    const { app, settings, onToolsChanged } = setup();
    const put = (tool: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool }),
      });
    const ok = await put({ name: "rg", on: true });
    expect(ok.status).toBe(200);
    expect(settings.get().tools).toEqual(["rg"]);
    // The answer carries the switch back already flipped, so the Console never
    // draws a state nobody stored.
    expect(await ok.json()).toMatchObject({
      catalog: [{ name: "rg", enabled: true }, { name: "fd" }],
    });
    expect(onToolsChanged).toHaveBeenCalledTimes(1);

    expect((await put("rg")).status).toBe(400);
    expect((await put({ name: "rg", on: "yes" })).status).toBe(400);
    // A refused write changes nothing and installs nothing.
    expect(settings.get().tools).toEqual(["rg"]);
    expect(onToolsChanged).toHaveBeenCalledTimes(1);

    expect((await put({ name: "rg", on: false })).status).toBe(200);
    expect(settings.get().tools).toEqual([]);
  });

  // The bug this test exists for: the set was stored, nothing installed it,
  // and the only trace was a line in the journal the person who flipped the
  // switch never sees.
  it("says on the switch when the set was stored and nothing will install it", async () => {
    const { app, settings, onToolsChanged } = setup();
    onToolsChanged.mockResolvedValueOnce({
      state: "refused",
      reason: "no CLI to run: /opt/pier/cli.js does not exist",
    });
    const res = await app.request("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: { name: "rg", on: true } }),
    });
    // Stored — the switch shows what was written — and the reason rides back
    // with it rather than only reaching the log.
    expect(res.status).toBe(200);
    expect(settings.get().tools).toEqual(["rg"]);
    expect(await res.json()).toMatchObject({
      toolsSync: { state: "refused", reason: "no CLI to run: /opt/pier/cli.js does not exist" },
    });
  });

  // The bug this test exists for: two quick clicks each sent the whole list as
  // the page knew it a moment earlier, so the second silently dropped the
  // first — the sync race, one layer up.
  it("applies a switch as a delta, so two overlapping flips both survive", async () => {
    const { app, settings } = setup();
    const flip = (body: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    // Both are computed from the same starting state — an empty set — exactly
    // as two clicks on a page that has not been redrawn yet would be.
    const [first, second] = await Promise.all([
      flip({ tool: { name: "rg", on: true } }),
      flip({ tool: { name: "fd", on: true } }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(settings.get().tools.sort()).toEqual(["fd", "rg"]);

    // Off is the same delta, and switching one off leaves the other alone.
    expect((await flip({ tool: { name: "rg", on: false } })).status).toBe(200);
    expect(settings.get().tools).toEqual(["fd"]);
    // Mis-shaped deltas are refused, not guessed at.
    expect((await flip({ tool: { name: "rg" } })).status).toBe(400);
    expect((await flip({ tool: { on: true } })).status).toBe(400);
  });

  // The switch cannot say "saved" and leave it there while its work sits
  // behind a sync already running — that is what left four switches on and two
  // tools installed.
  it("passes back that a change is waiting behind a running sync", async () => {
    const { app, onToolsChanged } = setup();
    onToolsChanged.mockResolvedValueOnce({ state: "waiting" });
    const res = await app.request("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: { name: "rg", on: true } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ toolsSync: { state: "waiting" } });
  });

  // The bug this test exists for: any name at all was accepted. `{tool:{name:
  // "web"}}` or a typo answered 200, stored a setting no surface can show, and
  // ran a sync with nothing to install.
  it("refuses a switch for a name this instance has no switch for, and names it", async () => {
    const { app, settings, onToolsChanged } = setup();
    const put = (body: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const [body, named] of [
      [{ tool: { name: "rgg", on: true } }, "rgg"],
      // A bundled extension is the `pier` package's, not a binary.
      [{ tool: { name: "web", on: true } }, "web"],
    ] as const) {
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining(named) });
    }
    expect(settings.get().tools).toEqual([]);
    expect(onToolsChanged).not.toHaveBeenCalled();

    // A name the catalog no longer has can still be taken *out* of the set it
    // is stored in: that is the repair, not the mistake.
    settings.setTools(["gone"]);
    expect((await put({ tool: { name: "gone", on: false } })).status).toBe(200);
    expect(settings.get().tools).toEqual([]);
  });

  // The bug this test exists for: the catalog is what is declared *now*, so a
  // request that deletes a block and switches its tool on in the same write
  // was checked against the row it was about to remove — and stored an enabled
  // tool nothing declares.
  it("checks a switch against the blocks the same request declares, not the ones it deletes", async () => {
    const { app, settings } = setup();
    const put = (body: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const eza = { name: "eza", toml: `spec = "github:eza-community/eza"` };
    expect((await put({ customTools: [eza], tool: { name: "eza", on: true } })).status).toBe(200);
    expect((await put({ tool: { name: "eza", on: false } })).status).toBe(200);

    const gone = await put({ customTools: [], tool: { name: "eza", on: true } });
    expect(gone.status).toBe(400);
    expect(await gone.json()).toMatchObject({ error: expect.stringContaining("eza") });
    // Neither half was stored: the block is still declared and nothing is on.
    expect(settings.get().customTools).toEqual([eza]);
    expect(settings.get().tools).toEqual([]);

    // Replacing the blocks with a *different* one, and switching that one on,
    // is the Add flow and still works.
    const uv = { name: "uv", toml: `spec = "github:astral-sh/uv"` };
    expect((await put({ customTools: [uv], tool: { name: "uv", on: true } })).status).toBe(200);
    expect(settings.get().customTools).toEqual([uv]);
    expect(settings.get().tools).toEqual(["uv"]);
    // Dropping uv's block while uv is on is refused whatever else the request
    // carries — the block is the only thing that can uninstall the binary.
    const early = await put({ customTools: [], tool: { name: "rg", on: true } });
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ error: expect.stringContaining("still switched on") });
    expect(settings.get().customTools).toEqual([uv]);
    expect(settings.get().tools).toEqual(["uv"]);

    // Off first, and then both halves go through: a built-in row is not a
    // custom one, so replacing the blocks leaves it switchable.
    expect((await put({ tool: { name: "uv", on: false } })).status).toBe(200);
    expect((await put({ customTools: [], tool: { name: "rg", on: true } })).status).toBe(200);
    expect(settings.get().customTools).toEqual([]);
    expect(settings.get().tools).toEqual(["rg"]);
  });

  // The bug this test exists for: the rule that a declaration outlives its
  // binary lived only in the Console's helper, so `PUT {customTools: []}`
  // answered 200 and left the tool enabled with nothing left to uninstall it.
  it("refuses to drop a block while the binary it declares is still there", async () => {
    const { app, settings, catalogState } = setup();
    const put = (body: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const eza = { name: "eza", toml: `spec = "github:eza-community/eza"` };
    expect((await put({ customTools: [eza], tool: { name: "eza", on: true } })).status).toBe(200);

    const on = await put({ customTools: [] });
    expect(on.status).toBe(409);
    expect(await on.json()).toMatchObject({ error: expect.stringContaining("still switched on") });

    // Switched off, but the binary is still installed: the block is what the
    // next sync uninstalls it with.
    expect((await put({ tool: { name: "eza", on: false } })).status).toBe(200);
    catalogState.set("eza", { installed: true, error: null });
    const installed = await put({ customTools: [] });
    expect(installed.status).toBe(409);
    expect(await installed.json()).toMatchObject({ error: expect.stringContaining("still installed") });

    // Broken, or unreadable: neither is "gone".
    catalogState.set("eza", { installed: false, error: "state.toml is locked" });
    expect((await put({ customTools: [] })).status).toBe(409);
    expect(settings.get().customTools).toEqual([eza]);

    // Gone, as ubix reports it: now the block may go.
    catalogState.set("eza", { installed: false, error: null });
    expect((await put({ customTools: [] })).status).toBe(200);
    expect(settings.get().customTools).toEqual([]);
  });

  // The bug this test exists for: validation ran before the transaction, so a
  // request dropping a declaration and one switching that tool on both passed
  // their checks and left an enabled tool nothing declares.
  it("settles two racing writes inside the transaction, not before it", async () => {
    const { app, settings, parkNextCatalogRead } = setup();
    const put = (body: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const eza = { name: "eza", toml: `spec = "github:eza-community/eza"` };
    expect((await put({ customTools: [eza] })).status).toBe(200);

    // A request that reads the world, is held there, and writes afterwards:
    // the drop below saw eza switched off and not installed, which is exactly
    // what a check made before the write would still be believing.
    const held = parkNextCatalogRead();
    const dropping = put({ customTools: [] });
    await new Promise((resolve) => setImmediate(resolve));
    // Meanwhile the tool is switched on — legitimately: it is still declared.
    expect((await put({ tool: { name: "eza", on: true } })).status).toBe(200);
    held.release();

    // The held request is judged on the state as it is when it writes, not on
    // what it read: the block stays, because something is using it now.
    const dropped = await dropping;
    expect(dropped.status).toBe(409);
    expect(await dropped.json()).toMatchObject({ error: expect.stringContaining("still switched on") });
    expect(settings.get()).toMatchObject({ tools: ["eza"], customTools: [eza] });
  });

  it("declares a custom tool and its switch in one write, or neither", async () => {
    const { app, settings } = setup();
    const put = (body: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const eza = { name: "eza", toml: `spec = "github:eza-community/eza"` };
    const ok = await put({ customTools: [eza], tool: { name: "eza", on: true } });
    expect(ok.status).toBe(200);
    expect(settings.get().customTools).toEqual([eza]);
    expect(settings.get().tools).toEqual(["eza"]);

    // A block that opens a section beside a good switch: neither half is
    // stored, so the Console never shows a tool that is on and undeclared —
    // and install_dir is never something a text field can move.
    const bad = await put({
      customTools: [eza, { name: "nope", toml: `spec = "github:x/y"\n[settings]\ninstall_dir = "/usr/bin"` }],
      tool: { name: "nope", on: true },
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: expect.stringContaining("spec line") });
    expect(settings.get().customTools).toEqual([eza]);
    expect(settings.get().tools).toEqual(["eza"]);
  });

  it("reads and writes the public URL, normalizing it and refusing a non-URL", async () => {
    const { app, settings } = setup();
    expect(await (await app.request("/api/settings")).json()).toEqual(SETTINGS_JSON);

    const put = (publicUrl: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ publicUrl }),
      });
    const ok = await put("pier.example.com/");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ...SETTINGS_JSON, publicUrl: "https://pier.example.com" });
    expect(settings.get().publicUrl).toBe("https://pier.example.com");

    expect((await put("not a url")).status).toBe(400);
    expect((await put(42)).status).toBe(400);
    // A rejected write leaves the stored value alone.
    expect(settings.get().publicUrl).toBe("https://pier.example.com");
  });

  it("writes the model menu without disturbing the URL, and rejects a bad one", async () => {
    const { app, settings } = setup();
    settings.setPublicUrl("https://pier.example.com");
    const put = (modelMenu: unknown) =>
      app.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelMenu }),
      });
    // Two pins on one tier are its first choice and fallback; a note an older Console sends is dropped.
    const menu = [
      { provider: "anthropic", id: "claude-opus-4-5", thinking: "high", tier: "hardest" },
      { provider: "openai", id: "gpt-5", thinking: "high", tier: "hardest" },
    ];
    const ok = await put([{ ...menu[0], note: "hard problems" }, menu[1]]);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      ...SETTINGS_JSON,
      publicUrl: "https://pier.example.com",
      modelMenu: menu,
    });

    expect((await put("nope")).status).toBe(400);
    // The refusal names the row and the field.
    const bad = await put([...menu, { provider: "a", id: "b", tier: "fastest" }]);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "modelMenu row 3 (a/b): tier must be one of hardest, balanced, cheap, or none" });
    expect(settings.get().modelMenu).toEqual(menu);

    // Neither field is also "no request".
    const empty = await app.request("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(empty.status).toBe(400);
  });

  it("returns 404 for unknown sessions, on a read and on a compact", async () => {
    const { factory } = setup();
    const hub = new EventHub();
    const router = new Router(hub, async () => {
      throw new Error("unknown session: nope");
    });
    const app = createServer({
      factory,
      router,
      hub,
      sessions: new SessionStateStore(openDb(":memory:")),
      config: fakeConfig(),
      packages: fakePackages(),
      providers: fakeProviders(),
      settings: new SettingsStore(openDb(":memory:")),
      host: "g1",
      updates: new UpdateCheck("0.0.1", () => Promise.resolve("0.0.1")),
      secrets: fakeSecrets(),
      continuous: idleChain(factory, router, hub),
    });
    expect((await app.request("/api/sessions/nope/history")).status).toBe(404);
    expect((await app.request("/api/sessions/nope/compact", { method: "POST" })).status).toBe(404);
  });

  it("relays API-key and OAuth login flows without returning submitted secrets", async () => {
    const { app, providers } = setup();
    const start = async (type: "api_key" | "oauth") => {
      const res = await app.request("/api/providers/setup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          setup: { kind: "builtin", id: "anthropic", endpoint: "https://proxy.example/v1" },
          authType: type,
        }),
      });
      expect(res.status).toBe(202);
      return (await res.json()) as {
        id: string;
        state: string;
        prompt?: { id: string; type: string };
        events: { type: string; url?: string }[];
      };
    };

    const apiKey = await start("api_key");
    expect(apiKey.prompt?.type).toBe("secret");
    const answered = await app.request(`/api/providers/flows/${apiKey.id}/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptId: apiKey.prompt!.id, value: "sk-live-secret" }),
    });
    expect(answered.status).toBe(204);
    expect(await answered.text()).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const flowStatus = await app.request(`/api/providers/flows/${apiKey.id}`);
    expect(flowStatus.headers.get("cache-control")).toBe("no-store");
    expect(await flowStatus.json()).toMatchObject({ state: "succeeded" });

    const oauth = await start("oauth");
    expect(oauth.events).toContainEqual({ type: "auth_url", url: "https://auth.example/authorize" });
    expect(oauth.prompt?.type).toBe("manual_code");
    await app.request(`/api/providers/flows/${oauth.id}/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptId: oauth.prompt!.id, value: "oauth-code" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const providerList = await app.request("/api/providers");
    expect(providerList.status).toBe(200);
    expect(providerList.headers.get("cache-control")).toBe("no-store");
    expect((await app.request("/api/providers/anthropic/logout", { method: "POST" })).status).toBe(200);
    expect(providers.calls).toEqual([
      "login:anthropic:api_key",
      "response:sk-live-secret",
      "setup:builtin:anthropic:https://proxy.example/v1",
      "login:anthropic:oauth",
      "response:oauth-code",
      "setup:builtin:anthropic:https://proxy.example/v1",
      "logout:anthropic",
    ]);
  });

  it("answers a provider probe, and a refusal is an answer rather than a 500", async () => {
    const { app, providers } = setup();
    const probe = (id: string, body: unknown) =>
      app.request(`/api/providers/${id}/check`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const worked = await probe("anthropic", { model: " claude-haiku-4-5 " });
    expect(worked.status).toBe(200);
    expect(await worked.json()).toMatchObject({
      ok: true,
      model: "claude-haiku-4-5",
      response: "Hi!",
      request: expect.stringContaining("claude-haiku-4-5"),
    });

    // "The key is revoked" is the answer to "does this work", not an error of
    // the request that asked — and the provider's own words are kept.
    const refused = await probe("someone-else", { model: "m" });
    expect(refused.status).toBe(200);
    expect(await refused.json()).toMatchObject({ ok: false, response: "401 invalid_api_key" });

    // Nothing picks a model here: without one there is nothing to answer.
    expect((await probe("anthropic", {})).status).toBe(400);
    expect((await probe("anthropic", { model: "  " })).status).toBe(400);
    expect(providers.calls).toEqual(["check:anthropic/claude-haiku-4-5", "check:someone-else/m"]);
  });

  it("sanitizes provider-owned flow data and redacts submitted values from failures", async () => {
    const providers = fakeProviders();
    providers.login = async (_providerId, _type, interaction) => {
      interaction.notify({
        type: "info",
        message: "Provider message",
        links: [{ url: "https://auth.example", label: "Open" }],
        internal: "event-secret",
      } as Parameters<typeof interaction.notify>[0]);
      const value = await interaction.prompt({
        type: "secret",
        message: "API key",
        internal: "prompt-secret",
      } as Parameters<typeof interaction.prompt>[0]);
      interaction.notify({ type: "progress", message: `checking ${value}` });
      const confirmation = await interaction.prompt({ type: "text", message: "Continue" });
      throw new Error(`provider rejected ${value} ${confirmation}`);
    };
    const flows = new ProviderFlows(providers);
    const flow = await flows.start("anthropic", "api_key");
    expect(JSON.stringify(flow)).not.toContain("event-secret");
    expect(JSON.stringify(flow)).not.toContain("prompt-secret");
    flows.respond(flow.id, flow.prompt!.id, "submitted-secret");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const running = flows.get(flow.id)!;
    expect(running.events).toContainEqual({ type: "progress", message: "checking [redacted]" });
    expect(JSON.stringify(running)).not.toContain("submitted-secret");
    flows.respond(flow.id, running.prompt!.id, "x");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const failed = flows.get(flow.id)!;
    expect(failed.state).toBe("failed");
    expect(failed.events).toEqual([]);
    expect(failed.error).toContain("[redacted]");
    expect(failed.error).not.toContain("submitted-secret");
    expect(failed.error).not.toContain("x");
  });

  it("restores a committed credential when provider setup fails", async () => {
    const providers = fakeProviders();
    let restored = false;
    providers.login = async (_providerId, _type, interaction) => {
      await interaction.prompt({ type: "secret", message: "API key" });
      return async () => { restored = true; };
    };
    const flows = new ProviderFlows(providers);
    const flow = await flows.start(
      "anthropic",
      "api_key",
      undefined,
      async () => { throw new Error("models.json changed"); },
    );
    flows.respond(flow.id, flow.prompt!.id, "new-secret");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(restored).toBe(true);
    expect(flows.get(flow.id)).toMatchObject({ state: "failed" });
  });

  it("expires a stalled authentication flow at its absolute deadline", async () => {
    vi.useFakeTimers();
    try {
      const providers = fakeProviders();
      let aborted = false;
      providers.login = async (_providerId, _type, interaction) => new Promise<() => Promise<void>>((_resolve, reject) => {
        interaction.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
      const flows = new ProviderFlows(providers);
      const flow = await flows.start("anthropic", "oauth");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(aborted).toBe(true);
      expect(flows.get(flow.id)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels an authentication flow and validates unsupported methods", async () => {
    const { app, providers } = setup();
    const bad = await app.request("/api/providers/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ setup: { kind: "builtin", id: "anthropic" }, authType: "password" }),
    });
    expect(bad.status).toBe(400);
    const unsafeEndpoint = await app.request("/api/providers/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        setup: { kind: "builtin", id: "anthropic", endpoint: "https://proxy.example/v1?key=secret" },
        authType: "api_key",
      }),
    });
    expect(unsafeEndpoint.status).toBe(400);
    // A level Pi has no name for would be written into the catalog verbatim.
    const unknownEffort = await app.request("/api/providers/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        setup: {
          kind: "custom",
          id: "my-proxy",
          endpoint: "https://llm.example/v1",
          api: "openai-completions",
          models: [{ id: "reasoner", reasoning: true, effort: "ultra" }],
        },
        authType: "api_key",
      }),
    });
    expect(unknownEffort.status).toBe(400);
    expect(providers.calls).toEqual([]);

    const started = await app.request("/api/providers/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ setup: { kind: "builtin", id: "anthropic" }, authType: "oauth" }),
    });
    const flow = (await started.json()) as { id: string };
    const duplicate = await app.request("/api/providers/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        setup: { kind: "builtin", id: "anthropic", endpoint: "https://other.example/v1" },
        authType: "oauth",
      }),
    });
    expect(duplicate.status).toBe(400);
    expect((await duplicate.json()) as { error: string }).toMatchObject({
      error: expect.stringContaining("authentication already running"),
    });
    expect(providers.calls.filter((call) => call.startsWith("setup:"))).toHaveLength(0);
    const cancelled = await app.request(`/api/providers/flows/${flow.id}/cancel`, { method: "POST" });
    expect(await cancelled.json()).toMatchObject({ state: "cancelled" });
    // Existing provider structure is committed only after authentication succeeds.
    expect(providers.calls.filter((call) => call.startsWith("setup:"))).toHaveLength(0);
  });

  it("reports secrets status — state, mode and the locked reason, never key material", async () => {
    const { app } = setup();
    const res = await app.request("/api/secrets");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: "locked", mode: null, reason: "unlock() has not run" });
  });

  it("unlocks secrets and starts the held-back channels", async () => {
    const { app, onUnlocked, secrets } = setup();
    const res = await app.request("/api/secrets/unlock", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: "unlocked", mode: "file" });
    expect(onUnlocked).toHaveBeenCalledOnce();
    expect(secrets.calls).toEqual(["unlock"]);
  });

  it("surfaces a failed unlock as text and does not start channels", async () => {
    const { app, onUnlocked } = setup("/tmp", fakeSecrets({ unlockError: "vt read denied" }));
    const res = await app.request("/api/secrets/unlock", { method: "POST" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Error: vt read denied" });
    expect(onUnlocked).not.toHaveBeenCalled();
    // The reason the unlock failed is what the next GET shows.
    expect(await (await app.request("/api/secrets")).json()).toEqual({
      state: "locked",
      mode: null,
      reason: "vt read denied",
    });
  });

  it("reports vt's own diagnosis while locked, failures included", async () => {
    const { app, secrets } = setup();
    const res = await app.request("/api/secrets/doctor");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { report: string }).report).toContain("no agent listening");
    expect(secrets.calls).toEqual(["doctor"]);

    // An absent binary is a diagnosis too, and must reach the page (§5).
    const broken = setup("/tmp", fakeSecrets({ doctorError: "spawn vt ENOENT" }));
    const failed = await broken.app.request("/api/secrets/doctor");
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "Error: spawn vt ENOENT" });
  });

  it("rotates the KEK, switching mode on request and rejecting bad modes", async () => {
    const { app, secrets } = setup();
    const post = (body?: unknown) =>
      app.request("/api/secrets/rotate", {
        method: "POST",
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });

    // Locked: the error is surfaced, never swallowed.
    const locked = await post({});
    expect(locked.status).toBe(500);
    expect(((await locked.json()) as { error: string }).error).toContain("secrets locked");

    await app.request("/api/secrets/unlock", { method: "POST" });
    const keep = await post({});
    expect(keep.status).toBe(200);
    expect(await keep.json()).toEqual({ state: "unlocked", mode: "file" });

    const toVt = await post({ mode: "vt" });
    expect(await toVt.json()).toEqual({ state: "unlocked", mode: "vt" });

    expect((await post({ mode: "paper" })).status).toBe(400);
    expect(secrets.calls).toEqual(["rotate:keep", "unlock", "rotate:keep", "rotate:vt"]);
  });

  it("serves the agent files with the directory they live in", async () => {
    const { app, config } = setup();
    const globalRes = await app.request("/api/config");
    expect(globalRes.status).toBe(200);
    expect(globalRes.headers.get("cache-control")).toBe("no-store");
    expect(await globalRes.json()).toEqual({
      dir: "/home/t/.pier/pi",
      files: [{ name: "SYSTEM.md", exists: true, readonly: false, managed: false }],
    });
    expect(config.calls).toEqual(["listFiles"]);
  });

  it("reads and writes config files, surfacing store errors as 400", async () => {
    const { app, config } = setup();
    const read = await app.request("/api/config/files/SYSTEM.md");
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual({ content: "content" });
    expect(config.calls).toEqual(["read:SYSTEM.md"]);
    const write = await app.request("/api/config/files/SYSTEM.md", {
      method: "PUT",
      body: JSON.stringify({ content: "new", expected: "content" }),
    });
    expect(write.status).toBe(200);
    expect(await write.json()).toEqual({ ok: true, content: "content" });
    expect(config.calls).toContain("write:SYSTEM.md=new");
    expect((await app.request("/api/config/files/nope.md")).status).toBe(400);
    const noBody = await app.request("/api/config/files/SYSTEM.md", {
      method: "PUT",
      body: "{}",
    });
    expect(noBody.status).toBe(400);
  });

  it("marks the synced fields managed while subscribed and refuses to edit them", async () => {
    const { app, config, settings, subscription } = setup();
    subscription.enabled = true;
    const index = await app.request("/api/config");
    expect(((await index.json()) as { files: { managed: boolean }[] }).files).toEqual([
      { name: "SYSTEM.md", exists: true, readonly: false, managed: true },
    ]);
    const before = config.calls.length;
    const refused = [
      await app.request("/api/config/files/SYSTEM.md", { method: "PUT", body: JSON.stringify({ content: "new", expected: "content" }) }),
      await app.request("/api/config/defaults", { method: "PUT", body: JSON.stringify({ defaultModel: null, defaultThinkingLevel: null }) }),
      await app.request("/api/settings", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelMenu: [{ provider: "anthropic", id: "claude-opus-4-5", thinking: "high", tier: "hardest" }] }),
      }),
    ];
    for (const res of refused) {
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(/Managed by the configuration subscription/);
    }
    expect(config.calls.length).toBe(before);
    expect(settings.get().modelMenu).toEqual([]);
    // The public URL is the machine's, never the source's.
    const url = await app.request("/api/settings", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ publicUrl: "https://pier.example.com" }),
    });
    expect(url.status).toBe(200);
  });

  it("reads and writes the session defaults as a unit, answering with the stored state", async () => {
    const { app, config } = setup();
    const read = await app.request("/api/config/defaults");
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual({
      defaultModel: { provider: "anthropic", id: "claude" }, defaultThinkingLevel: "high",
    });
    const put = (body: unknown) => app.request("/api/config/defaults", { method: "PUT", body: JSON.stringify(body) });
    const cleared = await put({ defaultModel: null, defaultThinkingLevel: null });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({
      defaultModel: { provider: "anthropic", id: "claude" }, defaultThinkingLevel: "high",
    });
    expect(config.calls).toContain('writeDefaults:{"defaultModel":null,"defaultThinkingLevel":null}');
    await put({ defaultModel: { provider: "openai", id: "o" }, defaultThinkingLevel: "low" });
    expect(config.calls).toContain(
      'writeDefaults:{"defaultModel":{"provider":"openai","id":"o"},"defaultThinkingLevel":"low"}',
    );
    // Half a body, a half pair or an unknown level never reaches the store.
    const before = config.calls.length;
    for (const body of [
      {},
      { defaultModel: null },
      { defaultModel: { provider: "openai" }, defaultThinkingLevel: null },
      { defaultModel: null, defaultThinkingLevel: "deep" },
      "nope",
    ]) expect((await put(body)).status).toBe(400);
    expect(config.calls.length).toBe(before);
  });

  it.each([0, 1, 20])("resets a foreign epoch even with a current server seq of %i", async (count) => {
    const previous = setup();
    const old = await (await previous.app.request("/api/sessions/s1/history")).json() as { epoch: string };
    const { app, hub } = setup();
    for (let i = 0; i < count; i++) hub.emit("s1", { type: "turn-start" });
    for (const seq of [0, 1]) {
      const res = await app.request(`/api/sessions/s1/events?after=${old.epoch}:${seq}`);
      expect(await res.text()).toContain("event: reset\n");
      expect(hub.hasSubscribers("s1")).toBe(false);
    }
  });

  it.each(["overflow", "drop"])("resets an uncovered cursor after %s", async (kind) => {
    const { app, hub } = setup();
    const { epoch } = await (await app.request("/api/sessions/s1/history")).json() as { epoch: string };
    for (let i = 0; i < (kind === "overflow" ? 1001 : 1); i++) hub.emit("s1", { type: "turn-start" });
    if (kind === "drop") hub.dropReplay("s1");
    const res = await app.request(`/api/sessions/s1/events?after=${epoch}:0`);
    expect(await res.text()).toContain("event: reset\n");
    expect(hub.hasSubscribers("s1")).toBe(false);
  });

  it("resets missing, numeric, malformed and future cursors without falling back from a bad header", async () => {
    const { app } = setup();
    const { epoch } = await (await app.request("/api/sessions/s1/history")).json() as { epoch: string };
    for (const cursor of ["", "0", `${epoch}:-1`, `${epoch}:1.5`, `${epoch}:1`, `${epoch}:9007199254740992`]) {
      const res = await app.request(`/api/sessions/s1/events?after=${epoch}:0`, {
        headers: { "Last-Event-ID": cursor },
      });
      expect(await res.text()).toContain("event: reset\n");
    }
    expect(await (await app.request("/api/sessions/s1/events")).text()).toContain("event: reset\n");
  });

  it("accepts a zero cursor with no events and preserves it across an empty reconnect", async () => {
    const { app, hub } = setup();
    const { epoch, lastSeq } = await (await app.request("/api/sessions/s1/history")).json() as { epoch: string; lastSeq: number };
    expect(lastSeq).toBe(0);
    const url = `/api/sessions/s1/events?after=${epoch}:0`;
    const first = await app.request(url);
    expect(hub.hasSubscribers("s1")).toBe(true);
    await first.body!.cancel();
    const second = await app.request(url);
    const reader = second.body!.getReader();
    hub.emit("s1", { type: "turn-start" });
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain(`id: ${epoch}:1`);
    expect(frame).not.toContain("event: reset");
    await reader.cancel();
  });

  it("does not mistake a large live-only text gap for lost replay coverage", async () => {
    const { app, hub } = setup();
    const { epoch } = await (await app.request("/api/sessions/s1/history")).json() as { epoch: string };
    for (let i = 0; i < 2000; i++) hub.emit("s1", { type: "text-delta", text: "x" });
    hub.emit("s1", { type: "turn-end", text: "done" });
    const res = await app.request(`/api/sessions/s1/events?after=${epoch}:0`);
    const reader = res.body!.getReader();
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain('"seq":2001');
    expect(frame).not.toContain("event: reset");
    await reader.cancel();
  });

  it.each(["history", "queue"])("retries a snapshot when events arrive during %s, then replays only later events", async (during) => {
    const { app, hub, session } = setup();
    let turns: ChatTurn[] = [{ role: "user", text: "before" }];
    const change = () => {
      turns = [...turns, { role: "user", text: "during" }];
      hub.emit("s1", { type: "user-message", text: "during" });
    };
    session.history = vi.fn(async () => turns);
    if (during === "history") {
      vi.mocked(session.history).mockImplementationOnce(async () => {
        const old = turns;
        await Promise.resolve();
        change();
        return old;
      });
    } else {
      const pending = session.pendingQueue;
      session.pendingQueue = vi.fn(pending).mockImplementationOnce(async () => {
        await Promise.resolve();
        change();
        return pending();
      });
    }
    const snap = await (await app.request("/api/sessions/s1/history")).json() as { epoch: string; lastSeq: number; turns: ChatTurn[] };
    expect(snap.turns).toEqual(turns);
    expect(snap.lastSeq).toBe(1);
    expect(session.history).toHaveBeenCalledTimes(2);
    hub.emit("s1", { type: "user-message", text: "after" });
    const res = await app.request(`/api/sessions/s1/events?after=${snap.epoch}:${snap.lastSeq}`);
    const reader = res.body!.getReader();
    const frame = new TextDecoder().decode((await reader.read()).value);
    expect(frame).toContain('"text":"after"');
    expect(frame).not.toContain('"text":"during"');
    await reader.cancel();
  });

  it("reports a bounded failure when every snapshot read races a new event", async () => {
    const { app, hub, session } = setup();
    session.history = vi.fn(async () => {
      hub.emit("s1", { type: "text-delta", text: "busy" });
      return [];
    });
    const res = await app.request("/api/sessions/s1/history");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Session changed while loading history; retry loading the session" });
    expect(session.history).toHaveBeenCalledTimes(3);
  });

  it("SSE honors the after query param", async () => {
    const { app, hub } = setup();
    const { epoch } = await (await app.request("/api/sessions/s1/history")).json() as { epoch: string };
    hub.emit("s1", { type: "turn-start" });
    hub.emit("s1", { type: "state", state: "idle" });
    const res = await app.request(`/api/sessions/s1/events?after=${epoch}:1`);
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    await reader.cancel();
    expect(chunk).toContain('"seq":2');
    expect(chunk).not.toContain('"seq":1,');
  });

  it("lists available models for a session", async () => {
    const { app } = setup();
    const res = await app.request("/api/sessions/s1/models");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { provider: "anthropic", id: "claude-opus-4-5" },
      { provider: "openai", id: "gpt-5.2" },
    ]);
  });

  it("switches the model and rejects bad input", async () => {
    const { app, session } = setup();
    const post = (body: unknown) =>
      app.request("/api/sessions/s1/model", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const ok = await post({ provider: "openai", id: "gpt-5.2" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ model: { provider: "openai", id: "gpt-5.2" }, thinkingLevel: "medium" });
    expect(session.calls).toContain("setModel:openai/gpt-5.2");
    expect((await post({ provider: "x" })).status).toBe(400);
    expect((await post({ provider: "x", id: "nope" })).status).toBe(400);
  });

  it("reports and changes the reasoning level, rejecting invalid levels", async () => {
    const { app, session } = setup();
    const get = await app.request("/api/sessions/s1/thinking");
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({
      level: "medium",
      levels: ["off", "low", "medium", "high"],
    });

    const post = (body: unknown) =>
      app.request("/api/sessions/s1/thinking", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const ok = await post({ level: "low" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ level: "low" });
    expect(session.calls).toContain("setThinkingLevel:low");
    expect((await post({ level: "extreme" })).status).toBe(400);
  });

  it("routes messages through the queue policy", async () => {
    const { app, session } = setup();
    const post = (body: unknown) =>
      app.request("/api/sessions/s1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    let res = await post({ text: "hello from the web" });
    expect(res.status).toBe(202);
    // The first web message carries the operator header (core/identity.ts);
    // the follow-ups below are the same speaker and minute, so only the language.
    expect(session.calls).toHaveLength(1);
    expect(session.calls[0]).toMatch(
      /^prompt:\[operator<web> \d{4}-\d{2}-\d{2} \d{1,2}:\d{2} lang=en\]\nhello from the web$/,
    );

    session.setState("streaming");
    await post({ text: "wait for it" });
    await post({ text: "!change course" });
    await post({ text: "explicit", mode: "steer" });
    expect(session.calls.slice(1)).toEqual([
      "followUp:[lang=en]\nwait for it",
      "steer:[lang=en]\nchange course",
      "steer:[lang=en]\nexplicit",
    ]);
  });

  it("rejects messages without text", async () => {
    const { app } = setup();
    const res = await app.request("/api/sessions/s1/messages", {
      method: "POST",
      body: JSON.stringify({ text: "   " }),
    });
    expect(res.status).toBe(400);
  });


  it("edits a user turn: rewind, then re-dispatch the new text", async () => {
    const { app, session } = setup();
    const res = await app.request("/api/sessions/s1/turns/0/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "fixed" }),
    });
    expect(res.status).toBe(202);
    expect(session.calls).toHaveLength(2);
    expect(session.calls[0]).toBe("rewind:0");
    // The rewind forgot the sender, so the re-dispatch is headed again.
    expect(session.calls[1]).toMatch(
      /^prompt:\[operator<web> \d{4}-\d{2}-\d{2} \d{1,2}:\d{2}\]\nfixed$/,
    );
  });

  it("edits an older user turn, and refuses one the transcript no longer has", async () => {
    const { app, session } = setup();
    session.history = async () => [
      { role: "user", text: "first" }, { role: "assistant", text: "reply" },
      { role: "user", text: "latest" }, { role: "assistant", text: "final" },
    ];
    const edit = (index: number) => app.request(`/api/sessions/s1/turns/${index}/edit`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "fixed" }),
    });
    expect((await edit(2)).status).toBe(409);
    expect(session.calls).toEqual([]);
    expect((await edit(0)).status).toBe(202);
    expect(session.calls[0]).toBe("rewind:0");
  });

  it("rechecks idle state after reading the edit target", async () => {
    const { app, session } = setup();
    session.history = async () => { session.setState("streaming"); return [{ role: "user", text: "latest" }]; };
    const res = await app.request("/api/sessions/s1/turns/0/edit", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "fixed" }),
    });
    expect(res.status).toBe(409);
    expect(session.calls).toEqual([]);
  });

  it("rejects edits while streaming or with bad input", async () => {
    const { app, session } = setup();
    session.setState("streaming");
    const busy = await app.request("/api/sessions/s1/turns/0/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "fixed" }),
    });
    expect(busy.status).toBe(409);
    session.setState("idle");
    const bad = await app.request("/api/sessions/s1/turns/x/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "fixed" }),
    });
    expect(bad.status).toBe(400);
    expect(session.calls).toEqual([]);
  });

  it("recalls the pending queue", async () => {
    const { app, session } = setup();
    const res = await app.request("/api/sessions/s1/queue/recall", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: ["s-msg", "f-msg"] });
    expect(session.calls).toContain("clearQueue");
  });

  it("delivers the queue as steering", async () => {
    const { app, session } = setup();
    session.setState("streaming");
    const res = await app.request("/api/sessions/s1/queue/deliver", {
      method: "POST",
      body: JSON.stringify({ mode: "steer" }),
    });
    expect(res.status).toBe(202);
    expect(session.calls).toEqual(["clearQueue", "steer:s-msg\nf-msg"]);
    session.setState("idle");
  });

  it("restart aborts the run before re-prompting, and rejects bad modes", async () => {
    const { app, session } = setup();
    session.setState("streaming");
    const res = await app.request("/api/sessions/s1/queue/deliver", {
      method: "POST",
      body: JSON.stringify({ mode: "restart" }),
    });
    expect(res.status).toBe(202);
    // abort runs first; state is idle by then, so the queue lands as a prompt
    expect(session.calls).toEqual(["clearQueue", "abort", "prompt:s-msg\nf-msg"]);

    const bad = await app.request("/api/sessions/s1/queue/deliver", {
      method: "POST",
      body: JSON.stringify({ mode: "nope" }),
    });
    expect(bad.status).toBe(400);
  });

  it("returns launch acknowledgement before settlement; a later rejection reports the originals and keeps nothing", async () => {
    const { app, session, hub } = setup();
    let reject!: (err: Error) => void;
    session.prompt = () => new Promise<void>((_done, fail) => { reject = fail; });
    const originals = { steering: ["[Ada<U1> 09:00]\nfirst\n", "  second"], followUp: ["[Bob<U2>]\n" + "third ".repeat(200)] };
    session.clearQueue = async () => structuredClone(originals);
    const post = (path: string, body = {}) => app.request(`/api/sessions/s1/queue/${path}`, {
      method: "POST", body: JSON.stringify(body),
    });
    const text = [...originals.steering, ...originals.followUp].join("\n");
    const launched = await post("deliver", { mode: "steer" });
    expect(launched.status).toBe(202);
    expect(await launched.json()).toEqual({ submitted: text });
    // Ordinary recall is not locked behind the whole model turn.
    expect((await post("recall")).status).toBe(200);
    reject(new Error("failed after launch"));
    await new Promise((done) => setTimeout(done, 0));
    const errors = hub.replay("s1", 0).filter((e) => e.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: expect.stringContaining("failed after launch") });
    expect(errors[0]).toMatchObject({ message: expect.stringContaining(text) }); // the hub is not cut
    const snapshot = await (await app.request("/api/sessions/s1/history")).json() as Record<string, unknown>;
    expect(Object.keys(snapshot).filter((k) => k.startsWith("queue"))).toEqual(["queue"]);
    expect((await post("recovery/any/ack")).status).toBe(404);
    expect((await post("retry")).status).toBe(404);
  });

  it("reports the originals after a post-clear abort failure", async () => {
    const { app, session, hub } = setup();
    session.abort = async () => { throw new Error("abort failed"); };
    const res = await app.request("/api/sessions/s1/queue/deliver", {
      method: "POST", body: JSON.stringify({ mode: "restart" }),
    });
    expect(res.status).toBe(404);
    const errors = hub.replay("s1", 0).filter((e) => e.type === "error");
    expect(errors).toEqual([expect.objectContaining({ message: expect.stringContaining("s-msg\nf-msg") })]);
    expect(session.calls).toEqual(["clearQueue"]);
  });

  it("logs a client report, rejects an empty one, and caps the rate", async () => {
    // What the line looks like is log.ts's test; what this route owes is
    // validation, a cap, and never an error the browser has to handle.
    const { app } = setup();
    const post = (body: unknown) =>
      app.request("/api/client-log", {
        method: "POST",
        headers: { "user-agent": "TestBrowser/1.0" },
        body: JSON.stringify(body),
      });

    expect((await post({ message: "boom", view: "#/session/s1", stack: "at x" })).status).toBe(204);
    expect((await post({ message: "   " })).status).toBe(400);

    // The cap is the whole point: a looping browser must not own the journal.
    let capped = 0;
    for (let i = 0; i < 70; i++) {
      if ((await post({ message: `distinct ${String(i)}` })).status === 429) capped += 1;
    }
    expect(capped).toBeGreaterThan(0);
  });

  it("aborts via the router", async () => {
    const { app, session, router } = setup();
    router.attach({ channelId: "web", conversationId: "s1" }, session);
    const res = await app.request("/api/sessions/s1/abort", { method: "POST" });
    expect(res.status).toBe(202);
    expect(session.calls).toContain("abort");
  });

  it("SSE replays buffered events after Last-Event-ID, in one write", async () => {
    const { app, hub } = setup();
    const { epoch } = await (await app.request("/api/sessions/s1/history")).json() as { epoch: string };
    hub.emit("s1", { type: "turn-start" });
    hub.emit("s1", { type: "text-delta", text: "a" }); // live-only, never replayed
    hub.emit("s1", { type: "thinking-delta", text: "considering" });
    hub.emit("s1", { type: "state", state: "streaming" });
    hub.emit("s1", { type: "turn-end", text: "a" });

    const res = await app.request(`/api/sessions/s1/events?after=${epoch}:0`, {
      headers: { "Last-Event-ID": `${epoch}:1` },
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    // The replay write is waiting on this unread body, but the live subscription
    // must already exist or an event in this interval disappears.
    expect(hub.hasSubscribers("s1")).toBe(true);
    hub.emit("s1", { type: "state", state: "idle" });
    const reader = res.body!.getReader();
    const replay = new TextDecoder().decode((await reader.read()).value);
    const live = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    // One read carries the whole replay: the frames were joined into a single
    // write instead of one await per event, and the later live frame follows it.
    expect(replay).toContain('"seq":4');
    expect(replay).toContain('"seq":5');
    expect(replay).toContain(`id: ${epoch}:5\n\n`);
    expect(replay).not.toContain("event: reset");
    expect(replay).not.toContain('"seq":1,');
    expect(replay).not.toContain('"seq":6');
    expect(live).toContain('"seq":6');
    // The client rebuilds the text from turn-end, so the delta is not missed.
    expect(replay).not.toContain('"text-delta"');
    expect(replay).toContain('"thinking-delta"');
  });

  it("drops a reader that stopped reading instead of queueing without bound", async () => {
    // Nobody consumes the body: every write stays queued, and without a
    // ceiling one stalled tab would hold a turn's worth of events in memory.
    // The reason goes to the log, which the suite runs silent (vitest.config).
    const { app, hub } = setup();
    const { epoch } = await (await app.request("/api/sessions/s1/history")).json() as { epoch: string };
    const res = await app.request(`/api/sessions/s1/events?after=${epoch}:0`);
    expect(hub.hasSubscribers("s1")).toBe(true);
    const big = "x".repeat(64 * 1024);
    let emitted = 0;
    while (hub.hasSubscribers("s1") && emitted < 500) {
      hub.emit("s1", { type: "tool-end", toolCallId: "t", isError: false, output: big });
      emitted++;
      await Promise.resolve();
    }
    // Dropped once past the ceiling, well before 500 x 64KB could queue up.
    expect(hub.hasSubscribers("s1")).toBe(false);
    expect(emitted).toBeLessThan(200);
    await res.body!.cancel().catch(() => {});
  });

  it("drops a workspace reader that stopped reading, and unsubscribes it", async () => {
    // The workspace stream shares the session stream's ceiling: pointers are
    // small, but a tab that never drains would queue them without bound.
    // The hub has no accessor for workspace subscribers; the set is the leak.
    const { app, hub } = setup();
    const subscribers = () => (hub as unknown as { workspace: Set<unknown> }).workspace.size;
    const before = subscribers();
    const res = await app.request("/api/events");
    expect(subscribers()).toBe(before + 1);
    let emitted = 0;
    while (subscribers() > before && emitted < 200_000) {
      hub.emitWorkspace({ type: "task-run-changed", taskId: "t", runId: "r" });
      emitted++;
    }
    // Dropped past the ceiling, and the subscription went with the stream.
    expect(subscribers()).toBe(before);
    expect(emitted).toBeLessThan(200_000);
    await res.body!.cancel().catch(() => {});
  });

  it("forwards a notification only to the browser it targets, every one when untargeted", async () => {
    const { app, hub } = setup();
    const open = async (cookie?: string) =>
      (await app.request("/api/events", cookie ? { headers: { cookie } } : {})).body!.getReader();
    const readers = { a: await open("pier_session=a.sig"), b: await open("pier_session=b.sig"), none: await open() };
    const note = { headline: "g1 · pier", title: "pier", body: "done", url: "/app/#/session/s1", tag: "s1" };
    hub.emitWorkspace({ type: "notification", ...note, browser: "a" });
    hub.emitWorkspace({ type: "notification", ...note, tag: "all" });
    hub.emitWorkspace({ type: "sessions-changed" });
    const frames = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
      let text = "";
      while (!text.includes("sessions-changed")) text += new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      return text;
    };
    const a = await frames(readers.a);
    expect(a).toContain(`data: ${JSON.stringify({ type: "notification", ...note })}\n\n`);
    expect(a).toContain('"tag":"all"');
    // Neither another browser nor one without a session sees a targeted one.
    for (const other of [await frames(readers.b), await frames(readers.none)]) {
      expect(other).not.toContain('"tag":"s1"');
      expect(other).toContain('"tag":"all"');
    }
    expect(a).not.toContain("browser");
  });
});

describe("configuration reaching live sessions", () => {
  /** Attached, idle, nothing queued, watched by nobody — the state the recycle is about. */
  const attached = (router: Router, session: AgentSession) => {
    session.pendingQueue = async () => ({ steering: [], followUp: [] });
    router.attach({ channelId: "web", conversationId: "s1" }, session);
    expect(router.stateOf("s1")).toBe("idle");
  };
  const json = (body: unknown) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  it("lets go of idle sessions when providers, agent files or the URL change", async () => {
    const { app, router, session } = setup();
    // A session opened before the change keeps the providers, files and prompt
    // it opened with; recycling is what makes the save take effect.
    const recycled = async (what: string, res: Response) => {
      expect(res.status, what).toBe(200);
      await vi.waitFor(() => expect(router.stateOf("s1"), what).toBeUndefined());
    };

    attached(router, session);
    await recycled(
      "provider setup",
      await app.request("/api/providers/setup", json({
        setup: { kind: "builtin", id: "anthropic" },
        authType: null,
      })),
    );

    attached(router, session);
    await recycled(
      "logout",
      await app.request("/api/providers/anthropic/logout", { method: "POST" }),
    );

    attached(router, session);
    await recycled(
      "agent file",
      await app.request("/api/config/files/SYSTEM.md", {
        ...json({ content: "new", expected: "content" }),
        method: "PUT",
      }),
    );

    attached(router, session);
    await recycled(
      "session defaults",
      await app.request("/api/config/defaults", {
        ...json({ defaultModel: null, defaultThinkingLevel: "low" }),
        method: "PUT",
      }),
    );

    attached(router, session);
    await recycled(
      "public URL",
      await app.request("/api/settings", { ...json({ publicUrl: "pier.example.com" }), method: "PUT" }),
    );
  });

  it("recycles the session the operator is looking at, but never a live turn", async () => {
    const { app, hub, router, session } = setup();
    attached(router, session);
    // The tab that saved the change has this session's SSE stream open; it is
    // the likeliest one to need the new configuration.
    hub.subscribe("s1", () => {});
    session.setState("streaming");
    await app.request("/api/providers/anthropic/logout", { method: "POST" });
    expect(router.stateOf("s1")).toBe("streaming");

    session.setState("idle");
    await app.request("/api/providers/anthropic/logout", { method: "POST" });
    await vi.waitFor(() => expect(router.stateOf("s1")).toBeUndefined());
  });

  it("leaves a session alone for a setting it reads per call", async () => {
    const { app, router, session } = setup();
    attached(router, session);
    // The model menu is read by every picker call, not baked into a session.
    const res = await app.request("/api/settings", {
      ...json({ modelMenu: [{ provider: "anthropic", id: "claude-opus-4-5" }] }),
      method: "PUT",
    });
    expect(res.status).toBe(200);
    expect(router.stateOf("s1")).toBe("idle");
  });
});

describe("the app shell", () => {
  it("loads protected install metadata without browser deprecation warnings", () => {
    const html = readFileSync(new URL("./ui/index.html", import.meta.url), "utf8");
    expect(html).toContain('rel="manifest" href="/app/manifest.webmanifest" crossorigin="use-credentials"');
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />');
  });

  it("lives under /app/, so an installed Pier never captures the routes outside it", async () => {
    const { app } = setup();
    const root = await app.request("/");
    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("/app/");
    // Every path the manifest names is inside its own scope; /login is not.
    const manifest = JSON.parse(readFileSync(new URL("./ui/public/manifest.webmanifest", import.meta.url), "utf8"));
    expect(manifest.scope).toBe("/app/");
    expect(manifest.start_url).toBe("/app/");
    expect(manifest.id).toBe("/app/");
    const urls = [
      ...manifest.icons.map((i: { src: string }) => i.src),
      ...manifest.shortcuts.flatMap((s: { url: string; icons: { src: string }[] }) => [s.url, ...s.icons.map((i) => i.src)]),
    ];
    for (const url of urls) expect(url).toMatch(/^\/app\//);
    // Nothing is served at the old root any more.
    expect((await app.request("/icon.svg")).status).toBe(404);
  });

  it("keeps no copy a rebuild would invalidate: the shell, and a bundle it no longer names", async () => {
    // The server reads the shell from the vite output, which a clean tree has
    // not built; a stand-in is created only where none exists, and only it removed.
    const bundle = new URL("./public/", import.meta.url);
    const index = new URL("index.html", bundle);
    const madeDir = !existsSync(bundle);
    const madeIndex = !existsSync(index);
    if (madeIndex) {
      mkdirSync(bundle, { recursive: true });
      writeFileSync(index, readFileSync(new URL("./ui/index.html", import.meta.url)));
    }
    onTestFinished(() => {
      if (madeDir) rmSync(bundle, { recursive: true, force: true });
      else if (madeIndex) rmSync(index, { force: true });
    });
    const { app } = setup();
    const shell = await app.request("/app/");
    expect(shell.status).toBe(200);
    // Safari restores a no-cache document without revalidating it, and the
    // hashes it names are gone the moment the next build runs.
    expect(shell.headers.get("cache-control")).toBe("private, no-store");
    // A previewed HTML page's frame cannot navigate off Pier's origin.
    expect(shell.headers.get("content-security-policy")).toBe("frame-src 'self'");
    const gone = await app.request("/app/assets/index-DeadBeef.css");
    expect(gone.status).toBe(404);
    expect(gone.headers.get("cache-control")).toBe("private, no-store");
  });

  it("carries the instance's accent on <html>, so the first paint is already in it", () => {
    const html = readFileSync(new URL("./ui/index.html", import.meta.url), "utf8");
    expect(withAccent(html, "teal")).toContain('<html lang="en" data-accent="teal">');
    expect(withAccent(html, "")).toBe(html);
  });

  it("points Safari's PNG icons at the preset's pre-rendered copy, which exists for every preset", () => {
    const html = readFileSync(new URL("./ui/index.html", import.meta.url), "utf8");
    const pub = new URL("./ui/public/", import.meta.url);
    for (const name of Object.keys(ACCENTS).filter((n) => n !== "indigo")) {
      const patched = withAccent(html, name);
      for (const file of [`icon-32-${name}.png`, `icon-touch-192-${name}.png`]) {
        expect(patched).toContain(`/app/${file}`);
        expect(existsSync(new URL(file, pub))).toBe(true);
      }
    }
  });

  it("names and colours the manifest and the icon per instance", () => {
    const template = JSON.parse(readFileSync(new URL("./ui/public/manifest.webmanifest", import.meta.url), "utf8"));
    const svg = readFileSync(new URL("./ui/public/icon.svg", import.meta.url), "utf8");
    // The substitution is by exact string: a re-authored mark has to keep this plate or fail here.
    expect(svg).toContain(`fill="${ICON_PLATE}"`);
    const teal = instanceManifest(template, "staging box for the team", "g1", "teal");
    expect(teal.name).toBe("staging box for the team");
    expect((teal.short_name as string).length).toBeLessThanOrEqual(12);
    expect(teal.theme_color).toBe("#037f75");
    // The Dock reads the manifest's PNGs, icons and shortcuts alike: every one
    // has a pre-rendered copy per preset, and the SVG entry stays.
    const pub = new URL("./ui/public/", import.meta.url);
    const pngs = (m: Record<string, unknown>) => JSON.stringify(m).match(/\/app\/icon-[\w-]+\.png/g) ?? [];
    expect(new Set(pngs(template))).toEqual(new Set(["/app/icon-192.png", "/app/icon-512.png", "/app/icon-maskable-512.png"]));
    for (const name of Object.keys(ACCENTS).filter((n) => n !== "indigo")) {
      const m = instanceManifest(template, undefined, "", name);
      expect(JSON.stringify(m)).toContain('"/app/icon.svg"');
      expect(new Set(pngs(m))).toEqual(new Set([`/app/icon-192-${name}.png`, `/app/icon-512-${name}.png`, `/app/icon-maskable-512-${name}.png`]));
      for (const src of new Set(pngs(m))) expect(existsSync(new URL(src.slice("/app/".length), pub))).toBe(true);
    }
    expect(withAccentIcon(svg, "teal")).toContain('fill="#037f75"');
    expect(withAccentIcon(svg, "teal")).not.toContain(ICON_PLATE);
    // Unset: the machine, as the sidebar's head and the shell's tab; Pier when there is none,
    // in the default ramp's blue — the same on both assets.
    expect(instanceManifest(template, "  ", "g1", "").name).toBe("g1");
    const plain = instanceManifest(template, undefined, "", "");
    expect(plain.name).toBe("Pier");
    expect(plain.short_name).toBe("Pier");
    expect(plain.theme_color).toBe("#0066df");
    expect(plain.icons).toEqual(template.icons);
    expect(withAccentIcon(svg, "")).toContain('fill="#0066df"');
    // Everything else is the shipped file's.
    expect(plain.scope).toBe("/app/");
    expect(plain.background_color).toBe(template.background_color);
  });

  it("stores an accent preset and refuses a colour", async () => {
    const { app, settings } = setup();
    const json = (body: unknown) => ({
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const ok = await app.request("/api/settings", json({ accent: "rose" }));
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.accent).toBe("rose");
    expect(Object.keys(body.accents)).toContain("rose");
    expect(settings.get().accent).toBe("rose");
    const bad = await app.request("/api/settings", json({ accent: "#ff0000" }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain("rose");
    expect(settings.get().accent).toBe("rose");
    // The default's own name clears the override.
    const back = await app.request("/api/settings", json({ accent: "indigo" }));
    expect((await back.json()).accent).toBe("");
  });

  it("stores the voice recognizer and refuses one it does not know", async () => {
    const { app, settings } = setup();
    const put = (voice: unknown) =>
      app.request("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ voice }) });
    const ok = await put("off");
    expect(ok.status).toBe(200);
    expect((await ok.json()).voice).toBe("off");
    const bad = await put("mock");
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("voice must be one of doubao, qwen, off");
    expect(settings.get().voice).toBe("off");
  });

  it("names the instance in the tab title", () => {
    const html = "<head><title>Pier</title></head>";
    expect(withTabPrefix(html, tabPrefix(undefined, "g1"))).toContain("<title>g1 - Pier</title>");
    // $PIER_TITLE leads: a narrow tab must still say which environment it is.
    expect(tabPrefix("staging", "g1")).toBe("staging - g1");
    expect(tabPrefix("  ", "g1")).toBe("g1");
    expect(tabPrefix("staging", "")).toBe("staging");
    // An instance named after its machine is not said twice.
    expect(tabPrefix("g1", "g1")).toBe("g1");
    expect(tabPrefix("x".repeat(80), "g1").length).toBe(60);
    // Neither value is typed here, and neither may open a tag.
    expect(withTabPrefix(html, "a<b&c")).toContain("<title>a&lt;b&amp;c - Pier</title>");
    // Nothing to say, and any shell that does not say Pier: served as built.
    expect(withTabPrefix(html, "")).toBe(html);
    expect(withTabPrefix("<title>Other</title>", "g1")).toBe("<title>Other</title>");
    // The sidebar's head says the name the title leads with: $PIER_TITLE, else the machine, else Pier.
    const head = '<h1 id="rail-title" class="rail-title">Pier</h1>';
    expect(withInstanceName(head, "stag<ing", "g1")).toBe('<h1 id="rail-title" class="rail-title">stag&lt;ing</h1>');
    expect(withInstanceName(head, "  ", "g1")).toBe('<h1 id="rail-title" class="rail-title">g1</h1>');
    expect(withInstanceName(head, "  ", "")).toBe(head);
    // Taken as text, not as a replacement pattern.
    expect(withInstanceName(head, "a$&b", "")).toBe('<h1 id="rail-title" class="rail-title">a$&amp;b</h1>');
  });
});

describe("the continuous conversation's routes", () => {
  /** Sessions opened only through the factory, so a test can tell "read off disk" from "opened". */
  function chainRig(
    ledger: () => LedgerRun[] = () => [], open?: OpenItems,
    { openCount, ...record }: {
      itemHistory?: (problem: string, chainId: string) => ItemRecord | undefined;
      closeItem?: (chainId: string, problem: string) => string;
      stopItem?: (chainId: string, problem: string) => number;
      itemRuns?: (chainId: string, problem: string) => ItemRun[];
      itemSent?: (item: string, sessionId: string) => void;
      invokedBy?: (sessionId: string) => string | undefined;
      openCount?: (chainId: string) => number;
    } = {},
  ) {
    const db = openDb(":memory:");
    const settings = new SettingsStore(db);
    const sessions = new Map<string, FakeSession>();
    let n = 0;
    const factory = {
      availableModels: vi.fn(async () => []),
      create: vi.fn(async () => {
        const s = sharedFake(`m${String(++n)}`);
        sessions.set(s.id, s);
        return s;
      }),
      resume: vi.fn(async (id: string) => {
        const s = sessions.get(id);
        if (!s) throw new Error(`unknown session: ${id}`);
        return s;
      }),
      list: vi.fn(async () => []),
      find: vi.fn(async (id: string) => (sessions.has(id) ? { id, cwd: "/h", createdAt: 1 } : undefined)),
      search: vi.fn(async () => []),
      readHistory: vi.fn(async (id: string): Promise<ChatTurn[] | undefined> =>
        sessions.has(id) ? [{ role: "user", text: `on disk: ${id}` }, { role: "assistant", text: "ok" }] : undefined),
      readSystemPrompt: vi.fn(async () => undefined),
    } satisfies AgentFactory;
    const hub = new EventHub();
    const router = new Router(hub, (key) => factory.resume(key.conversationId));
    const clock = { now: Date.now() };
    const chain = new MainChain(db, {
      factory, router, home: join(mkdtempSync(join(tmpdir(), "pier-home-")), "home"), ...chainsOf(db, openCount),
      ledger, status: () => ({ text: "Nothing open.", seed: "Nothing open.", snapshot: { version: 1, items: [] }, sessions: {} }), now: () => clock.now,
      defaults: async () => ({ defaultModel: null, defaultThinkingLevel: null }),
      changed: () => hub.emitWorkspace({ type: "chains-changed" }),
    });
    const app = createServer({
      factory, router, hub, sessions: new SessionStateStore(db), config: fakeConfig(), packages: fakePackages(),
      providers: fakeProviders(), settings, host: "g1", updates: new UpdateCheck("0.0.1", () => Promise.resolve("0.0.1")),
      secrets: fakeSecrets(), continuous: chain, ...(open ? { openItems: () => open } : {}), ...record,
    });
    const workspace: string[] = [];
    hub.subscribeWorkspace((e) => workspace.push(e.type));
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", body: JSON.stringify(body) });
    /** Two members as a restart finds them: on disk, neither open. */
    const restarted = () => {
      for (const [id, at] of [["old", clock.now - 3 * IDLE_MS], ["head", clock.now]] as const) {
        sessions.set(id, sharedFake(id));
        db.prepare("INSERT INTO main_chain VALUES (?, 'main', ?, 'idle')").run(id, at);
      }
    };
    const send = (path: string, body: unknown, method: "PATCH" | "PUT", headers: Record<string, string> = {}) =>
      app.request(path, { method, body: JSON.stringify(body), headers });
    return { app, db, factory, sessions, clock, workspace, post, send, settings, chain, restarted };
  }

  it("answers the open items the task service lists", async () => {
    const live: LedgerRun = { runId: "r1", name: "Build it", state: "running", targetSessionId: "s-r1", cwd: "/w", queuedAt: 1, finishedAt: null };
    const stray: LedgerRun = { ...live, runId: "r2", name: "Review", state: "queued", targetSessionId: null };
    const open: OpenItems = { items: [{ problem: "open items", stage: "worker running", runs: [live], status: "running" }], unlisted: [stray] };
    const res = await chainRig(undefined, open).app.request("/api/continuous/open");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(open);
  });

  it("closes exactly the item the panel names: its key, 404 for none, 409 for a refusal", async () => {
    const closeItem = vi.fn((_chain: string, problem: string): string => {
      if (problem === "gone") throw new ItemNotFound('no open item "gone"');
      if (problem === "Login") throw new ChatCommandRefused("/done Login matches Login, login — say more");
      return problem;
    });
    const { app } = chainRig(undefined, undefined, { closeItem });
    const res = await app.request(`/api/continuous/items/main/${encodeURIComponent("sign in")}/close`, { method: "POST" });
    expect([res.status, await res.json()]).toEqual([200, { closed: "sign in" }]);
    expect(closeItem).toHaveBeenCalledWith("main", "sign in");
    const gone = await app.request("/api/continuous/items/main/gone/close", { method: "POST" });
    expect([gone.status, await gone.json()]).toEqual([404, { error: 'no open item "gone"' }]);
    expect((await app.request("/api/continuous/items/main/Login/close", { method: "POST" })).status).toBe(409);
    const nowhere = await app.request("/api/continuous/items/c9/x/close", { method: "POST" });
    expect([nowhere.status, await nowhere.json()]).toEqual([404, { error: "chain: no chain c9" }]);
    closeItem.mockImplementationOnce(() => { throw new Error("database is locked"); });
    const broken = await app.request("/api/continuous/items/main/x/close", { method: "POST" });
    expect([broken.status, await broken.json()]).toEqual([400, { error: "Error: database is locked" }]);
    expect(closeItem).toHaveBeenCalledTimes(4);
  });

  it("stops the runs of the item the panel names: how many, 404 for none, 409 with nothing running", async () => {
    const stopItem = vi.fn((_chain: string, problem: string): number => {
      if (problem === "gone") throw new ItemNotFound('no open item "gone"');
      return problem === "idle" ? 0 : 3;
    });
    const { app } = chainRig(undefined, undefined, { stopItem });
    const res = await app.request(`/api/continuous/items/main/${encodeURIComponent("sign in")}/stop`, { method: "POST" });
    expect([res.status, await res.json()]).toEqual([200, { stopped: 3 }]);
    expect(stopItem).toHaveBeenCalledWith("main", "sign in");
    const gone = await app.request("/api/continuous/items/main/gone/stop", { method: "POST" });
    expect([gone.status, await gone.json()]).toEqual([404, { error: 'no open item "gone"' }]);
    const idle = await app.request("/api/continuous/items/main/idle/stop", { method: "POST" });
    expect([idle.status, await idle.json()]).toEqual([409, { error: 'nothing of "idle" is running or queued' }]);
    const nowhere = await app.request("/api/continuous/items/c9/x/stop", { method: "POST" });
    expect([nowhere.status, await nowhere.json()]).toEqual([404, { error: "chain: no chain c9" }]);
    expect(stopItem).toHaveBeenCalledTimes(3);
  });

  it("lists the runs of the item the menu names, 404 for none", async () => {
    const runs: ItemRun[] = [{ runId: "L1", name: "lead", state: "running", targetSessionId: "s1", cwd: null, queuedAt: 1, finishedAt: null },
      { runId: "w1", name: "build", state: "succeeded", targetSessionId: "s2", cwd: null, queuedAt: 2, finishedAt: 3, worker: true }];
    const itemRuns = vi.fn((_chain: string, problem: string): ItemRun[] => {
      if (problem === "gone") throw new ItemNotFound('no open item "gone"');
      return runs;
    });
    const { app } = chainRig(undefined, undefined, { itemRuns });
    const res = await app.request(`/api/continuous/items/main/${encodeURIComponent("sign in")}/runs`);
    expect([res.status, await res.json()]).toEqual([200, runs]);
    expect(itemRuns).toHaveBeenCalledWith("main", "sign in");
    const gone = await app.request("/api/continuous/items/main/gone/runs");
    expect([gone.status, await gone.json()]).toEqual([404, { error: 'no open item "gone"' }]);
    const nowhere = await app.request("/api/continuous/items/c9/x/runs");
    expect([nowhere.status, await nowhere.json()]).toEqual([404, { error: "chain: no chain c9" }]);
  });

  it("answers an item's rows across its sessions oldest first, the head's up to its cursor, and 404 for no item", async () => {
    const record: ItemRecord = { chain: "main", problem: "login", aliases: ["sign in"], closedAt: 9, sessions: ["head", "gone", "old"], runIds: ["w1"] };
    const itemHistory = vi.fn((p: string) => (p === "login" || p === "sign in" ? record : undefined));
    const { app, factory, sessions, restarted } = chainRig(undefined, undefined, { itemHistory });
    restarted();
    factory.readHistory.mockImplementation(async (id: string) => (id === "old"
      ? [{ role: "user", text: "fix sign in" }, { role: "assistant", text: "On it.\n<open>sign in</open>", steps: [{ id: "t1", name: "bash", args: { cmd: "ls" }, output: "x" }] }, { role: "user", text: "other" }, { role: "assistant", text: "Sure." }]
      : undefined) as ChatTurn[] | undefined);
    sessions.set("head", sharedFake("head", { history: [{ role: "user", text: "go on" }, { role: "assistant", text: "Done.\n<done>sign in \u2192 login</done>" }] }));
    const res = await app.request(`/api/continuous/items/main/${encodeURIComponent("sign in")}/turns`);
    expect(res.status).toBe(200);
    const body = await res.json() as { epoch: string; lastSeq: number };
    expect(body).toEqual({
      chain: "main", problem: "login", aliases: ["sign in"], closedAt: 9, epoch: expect.any(String), lastSeq: 0,
      sessions: [
        { sessionId: "gone", startedAt: 0, turns: [
          { index: 0, turn: { role: "system", text: "Session gone is no longer in the conversation's chain; its rows cannot be shown." } },
        ] },
        { sessionId: "old", startedAt: expect.any(Number), turns: [
          { index: 0, turn: { role: "user", text: "fix sign in" } },
          { index: 1, turn: { role: "assistant", text: "On it.\n<open>sign in</open>", steps: [{ id: "t1", name: "bash" }] } },
        ] },
        { sessionId: "head", startedAt: expect.any(Number), turns: [
          { index: 0, turn: { role: "user", text: "go on" } },
          { index: 1, turn: { role: "assistant", text: "Done.\n<done>sign in \u2192 login</done>" } },
        ] },
      ],
    });
    const missing = await app.request("/api/continuous/items/main/nope/turns");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "No item \"nope\"" });
  });

  it("shows an item's unreadable session as one row saying so, its other sessions still read", async () => {
    const record: ItemRecord = { chain: "main", problem: "login", aliases: [], sessions: ["old", "head"], runIds: [] };
    const { app, factory, sessions, restarted } = chainRig(undefined, undefined, { itemHistory: () => record });
    restarted();
    factory.readHistory.mockRejectedValue(new Error("bad JSON at line 3"));
    sessions.set("head", sharedFake("head", { history: [{ role: "user", text: "go on" }, { role: "assistant", text: "Done.\n<topic>login</topic>" }] }));
    const res = await app.request("/api/continuous/items/main/login/turns");
    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: { sessionId: string; turns: { index: number; turn: ChatTurn }[] }[] };
    expect(body.sessions.map((s) => [s.sessionId, s.turns.map((t) => t.turn.role)])).toEqual([["old", ["system"]], ["head", ["user", "assistant"]]]);
    expect(body.sessions[0]!.turns[0]!.turn.text).toBe("Session old could not be read: bad JSON at line 3");
  });

  it("shows an item's session the chain no longer holds as one row saying so, first", async () => {
    const record: ItemRecord = { chain: "main", problem: "login", aliases: [], sessions: ["old", "lost", "head"], runIds: [] };
    const { app, factory, sessions, restarted } = chainRig(undefined, undefined, { itemHistory: () => record });
    restarted();
    factory.readHistory.mockResolvedValue([{ role: "user", text: "fix login" }, { role: "assistant", text: "On it.\n<open>login</open>" }]);
    sessions.set("head", sharedFake("head", { history: [{ role: "user", text: "go on" }, { role: "assistant", text: "Done.\n<topic>login</topic>" }] }));
    const res = await app.request("/api/continuous/items/main/login/turns");
    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: { sessionId: string; turns: { index: number; turn: ChatTurn }[] }[] };
    expect(body.sessions.map((s) => [s.sessionId, s.turns.map((t) => t.turn.role)]))
      .toEqual([["lost", ["system"]], ["old", ["user", "assistant"]], ["head", ["user", "assistant"]]]);
    expect(body.sessions[0]!.turns[0]!.turn.text).toBe("Session lost is no longer in the conversation's chain; its rows cannot be shown.");
  });

  it("shows the head's unreadable transcript as one row saying so, the earlier sessions still read", async () => {
    const record: ItemRecord = { chain: "main", problem: "login", aliases: [], sessions: ["old", "head"], runIds: [] };
    const { app, factory, sessions, restarted } = chainRig(undefined, undefined, { itemHistory: () => record });
    restarted();
    factory.readHistory.mockResolvedValue([{ role: "user", text: "fix login" }, { role: "assistant", text: "On it.\n<open>login</open>" }]);
    const head = sharedFake("head");
    head.history = () => Promise.reject(new Error("transcript truncated"));
    sessions.set("head", head);
    const res = await app.request("/api/continuous/items/main/login/turns");
    expect(res.status).toBe(200);
    const body = await res.json() as { sessions: { sessionId: string; turns: { index: number; turn: ChatTurn }[] }[] };
    expect(body.sessions.map((s) => [s.sessionId, s.turns.map((t) => t.turn.role)])).toEqual([["old", ["user", "assistant"]], ["head", ["system"]]]);
    expect(body.sessions[1]!.turns[0]!.turn.text).toBe("Session head could not be read: transcript truncated");
  });

  it("carries a message stamped in the item view to a new head's transcript and back as one of the item's rows", async () => {
    const problem = "CI / deploy 修复";
    const store = new TaskStore(openDb(":memory:"));
    const { app, post, clock } = chainRig(undefined, undefined, {
      itemHistory: (p, chain) => store.itemHistory(chain, p),
      itemSent: (item, sessionId) => { store.markOpenItems([], clock.now, sessionId, "main", { topic: item }); },
    });
    await post("/api/continuous/messages", { text: "one" });
    store.markOpenItems([{ op: "open", problem, stage: "", runIds: [] }], clock.now, "m1", "main");
    clock.now += 2 * IDLE_MS;
    expect((await post("/api/continuous/messages", { text: withItem(problem, "ship it"), mode: "auto" })).status).toBe(202);
    // Read before any reply: an untagged one, or none yet, records nothing at the turn end.
    const res = await app.request(`/api/continuous/items/main/${encodeURIComponent(problem)}/turns`);
    expect(res.status).toBe(200);
    const { sessions } = await res.json() as { sessions: { sessionId: string; turns: { turn: ChatTurn }[] }[] };
    expect(sessions.map((s) => s.sessionId)).toEqual(["m1", "m2"]);
    const [user] = sessions.find((s) => s.sessionId === "m2")!.turns.map((t) => t.turn).filter((t) => t.role === "user");
    // What the bubble reads (chat.ts appendTurn): the item off the first line under any header.
    expect(splitItem(splitSpeaker(user!.text).text)).toEqual({ item: problem, text: "ship it" });
  });

  it("sends to the head through the alias, and to the next head across a rotation", async () => {
    const { app, sessions, clock, workspace, post } = chainRig();
    const first = await post("/api/continuous/messages", { text: "one" });
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ sessionId: "m1", chainId: "main", rotated: "first" });
    expect((await post("/api/continuous/messages", { text: "" })).status).toBe(400);

    // The client still thinks m1 is the head; the server decides.
    clock.now += 2 * IDLE_MS;
    const second = await post("/api/continuous/messages", { text: "two" });
    expect(await second.json()).toEqual({ sessionId: "m2", chainId: "main", rotated: "idle" });
    expect(sessions.get("m1")!.prompts.map((p) => p.includes("two"))).toEqual([false]);
    expect(sessions.get("m2")!.prompts.some((p) => p.includes("two"))).toBe(true);
    expect(workspace).toContain("sessions-changed");
    expect(workspace).toContain("chains-changed");
    const { chain, rotateAt } = await (await app.request("/api/continuous")).json() as { chain: { sessionId: string; reason: string }[]; rotateAt: number };
    expect(chain.map((m) => [m.sessionId, m.reason])).toEqual([["m2", "idle"], ["m1", "first"]]);
    expect(rotateAt).toBe(CHAIN_FULL_TOKENS);
  });

  it("starts the next head when a read finds the head gone from Pi, and names it in the read's error", async () => {
    const { app, db, sessions, workspace } = chainRig();
    sessions.set("old", sharedFake("old"));
    db.prepare("INSERT INTO main_chain VALUES ('old', 'main', 1, 'first'), ('gone', 'main', 2, 'idle')").run();
    const read = await app.request("/api/sessions/gone/history");
    expect(read.status).toBe(404);
    expect(await read.json()).toEqual({ error: "Error: unknown session: gone \u2014 the conversation goes on in session m1" });
    expect(workspace).toContain("sessions-changed");
    const { chain } = await (await app.request("/api/continuous")).json() as { chain: { sessionId: string; reason: string }[] };
    expect(chain.map((m) => [m.sessionId, m.reason])).toEqual([["m1", "lost"], ["old", "first"]]);
    expect((await app.request("/api/sessions/m1/history")).status).toBe(200);
    // Not the conversation's head: an unknown session stays a plain 404.
    expect(await (await app.request("/api/sessions/nope/history")).json()).toEqual({ error: "Error: unknown session: nope" });
  });

  it("answers a send whose new session cannot be seeded with the reason, and creates none", async () => {
    const { factory, post } = chainRig(() => {
      throw new Error("database is locked");
    });
    const sent = await post("/api/continuous/messages", { text: "hi" });
    expect(sent.status).toBe(400);
    expect(await sent.json()).toEqual({ error: "Error: a new session could not start — its seed failed: Error: database is locked" });
    expect(factory.create).not.toHaveBeenCalled();
  });

  it("answers `/new` with the rotation, a replying head stopped first, and `/new <text>` with the text sent to the next head", async () => {
    const { sessions, workspace, post } = chainRig();
    await post("/api/continuous/messages", { text: "one" });
    const fresh = await post("/api/continuous/messages", { text: "/new" });
    expect(fresh.status).toBe(202);
    expect(await fresh.json()).toEqual({ sessionId: "m2", chainId: "main", rotated: "new" });
    expect(workspace).toContain("sessions-changed");
    sessions.get("m2")!.setState("streaming");
    const stopped = await post("/api/continuous/messages", { text: "/new next subject" });
    expect(stopped.status).toBe(202);
    expect(await stopped.json()).toEqual({ sessionId: "m3", chainId: "main", rotated: "new" });
    expect(sessions.get("m2")!.calls).toContain("abort");
    expect(sessions.get("m3")!.prompts.map((p) => p.includes("next subject"))).toEqual([true]);
  });

  it("reads an earlier session off disk without opening it, and refuses to edit it", async () => {
    const { app, factory, post, restarted } = chainRig();
    restarted();
    const history = await app.request("/api/sessions/old/history");
    expect(await history.json()).toEqual({
      turns: [{ role: "user", text: "on disk: old" }, { role: "assistant", text: "ok" }], backgroundRuns: [], skills: [], readonly: true,
    });
    expect((await app.request("/api/sessions/old/turns/1/steps")).status).toBe(200);
    const edit = await post("/api/sessions/old/turns/0/edit", { text: "rewrite" });
    expect(edit.status).toBe(409);
    expect(await edit.json()).toEqual({ error: "an earlier session of the continuous conversation is read-only" });
    expect(factory.resume).not.toHaveBeenCalled();
  });

  describe("chains", () => {
    const listed = async (app: Hono) => (await (await app.request("/api/chains")).json()) as ChainList;
    const idOf = async (app: Hono, name: string) => (await listed(app)).chains.find((c) => c.name === name)!.id;

    it("lists Main alone at first, and has no route that creates a chain", async () => {
      const { app, post, chain } = chainRig();
      expect(await listed(app)).toEqual({ chains: [expect.objectContaining({ id: "main", name: "Main", unread: false, waiting: 0, accent: "indigo" })],
        accents: ACCENTS });
      expect((await post("/api/chains", { name: "Design" })).status).toBe(404);
      expect(chain.chains.list().map((c) => c.name)).toEqual(["Main"]);
      chain.chains.create("Design");
      expect((await listed(app)).chains[1]).toEqual({ id: expect.any(String), name: "Design", createdAt: expect.any(Number), unread: false, waiting: 0, accent: "amber" });
    });

    it("lists active chains by creation with their head, waiting count and unread, archived last", async () => {
      const open: OpenItems = { items: [
        { problem: "ask", stage: "", runs: [], status: "waiting on you", chain: { id: "main", name: "Main", archived: false } },
        { problem: "build", stage: "", runs: [], status: "running", chain: { id: "main", name: "Main", archived: false } },
      ], unlisted: [] };
      const { app, post, send, clock, chain } = chainRig(undefined, open);
      chain.chains.create("Design");
      chain.chains.create("Old");
      await send(`/api/chains/${await idOf(app, "Old")}`, { archived: true }, "PATCH");
      // Design spoken to after Main: a slot keeps its place all the same.
      clock.now = Date.now() + 60_000;
      await post("/api/continuous/messages", { text: "hi" });
      await post("/api/continuous/messages", { text: "hi", chain: await idOf(app, "Design") });
      const { chains } = await listed(app);
      expect(chains.map((c) => [c.name, c.archivedAt === undefined])).toEqual([["Main", true], ["Design", true], ["Old", false]]);
      expect(chains[0]).toMatchObject({ head: { sessionId: "m1", state: expect.any(String) }, unread: true, waiting: 1 });
      expect(chains[0]).not.toHaveProperty("lastUserAt");
    });

    it("writes a chain's face: an accent key and one grapheme, null back to automatic, the instance accent leading Main", async () => {
      const { app, send, workspace, chain } = chainRig();
      chain.chains.create("Security");
      const id = await idOf(app, "Security");
      workspace.length = 0;
      const set = await send(`/api/chains/${id}`, { accent: "violet", glyph: " 🛡️ " }, "PATCH");
      expect(await set.json()).toMatchObject({ id, accent: "violet", glyph: "🛡️" });
      expect(workspace).toEqual(["chains-changed"]);
      // Kept when left out; refused whole when either is wrong.
      expect(await (await send(`/api/chains/${id}`, { glyph: "S" }, "PATCH")).json()).toMatchObject({ accent: "violet", glyph: "S" });
      const bad = await send(`/api/chains/${id}`, { accent: "blue" }, "PATCH");
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toMatch(/^chain: accent must be one of indigo, /);
      const two = await send(`/api/chains/${id}`, { glyph: "ab", name: "Sec" }, "PATCH");
      expect(await two.json()).toEqual({ error: "chain: glyph must be one letter or emoji" });
      expect(await idOf(app, "Security")).toBe(id);
      const typed = await send(`/api/chains/${id}`, { accent: 3 }, "PATCH");
      expect([typed.status, await typed.json()]).toEqual([400, { error: "chain: accent must be a string or null" }]);
      const cleared = await send(`/api/chains/${id}`, { accent: null, glyph: null }, "PATCH");
      expect(await cleared.json()).not.toHaveProperty("glyph");
      workspace.length = 0;
      expect((await send("/api/settings", { accent: "teal" }, "PUT")).status).toBe(200);
      expect(workspace).toEqual(["chains-changed"]);
      expect((await listed(app)).chains.map((c) => c.accent)).toEqual(["teal", "indigo"]);
    });

    it("renames, archives once the open items are confirmed, and unarchives", async () => {
      const { app, send, workspace, chain } = chainRig(undefined, undefined, { openCount: (id) => (id === "main" ? 2 : 0) });
      chain.chains.create("Design");
      const id = await idOf(app, "Design");
      const renamed = await send(`/api/chains/${id}`, { name: "Desk" }, "PATCH");
      expect(await renamed.json()).toMatchObject({ id, name: "Desk" });
      expect((await send(`/api/chains/${id}`, { name: "main" }, "PATCH")).status).toBe(409);
      expect((await send("/api/chains/nope", { name: "x" }, "PATCH")).status).toBe(404);
      expect((await send(`/api/chains/${id}`, {}, "PATCH")).status).toBe(400);
      const asked = await send("/api/chains/main", { name: "Home", archived: true }, "PATCH");
      expect(asked.status).toBe(409);
      expect(await asked.json()).toEqual({ error: "chain: Main has 2 open — /status first", open: 2 });
      // One write: the refused archive took the rename with it.
      expect(await idOf(app, "Main")).toBe("main");
      workspace.length = 0;
      const archived = await send("/api/chains/main", { archived: true, force: true }, "PATCH");
      expect(await archived.json()).toMatchObject({ id: "main", archivedAt: expect.any(Number) });
      expect(workspace).toEqual(["chains-changed"]);
      // The last active chain stays.
      expect((await send(`/api/chains/${id}`, { archived: true }, "PATCH")).status).toBe(400);
      const back = await send("/api/chains/main", { archived: false }, "PATCH");
      expect(await back.json()).not.toHaveProperty("archivedAt");
    });

    it("reads and writes a chain's charter: blank deletes it, 400 past the limit, 404 for no chain", async () => {
      const { app, post, send, chain } = chainRig();
      const path = chain.charterPath("main");
      expect(await (await app.request("/api/chains/main/charter")).json()).toEqual({ text: "" });
      const saved = await send("/api/chains/main/charter", { text: "Focus: parsers\n" }, "PUT");
      expect(await saved.json()).toEqual({ text: "Focus: parsers\n", head: false });
      expect(readFileSync(path, "utf8")).toBe("Focus: parsers\n");
      expect(await (await app.request("/api/chains/main/charter")).json()).toEqual({ text: "Focus: parsers\n" });
      // The limit is the editor's: the file stays as it was.
      const long = await send("/api/chains/main/charter", { text: "x".repeat(4001) }, "PUT");
      expect(long.status).toBe(400);
      expect(await long.json()).toEqual({ error: "charter: 4001 characters — at most 4000" });
      expect((await send("/api/chains/main/charter", { text: "x".repeat(4000) }, "PUT")).status).toBe(200);
      expect((await send("/api/chains/main/charter", {}, "PUT")).status).toBe(400);
      // A head keeps the charter it opened with: the answer says so.
      await post("/api/continuous/messages", { text: "hi" });
      const cleared = await send("/api/chains/main/charter", { text: " \n" }, "PUT");
      expect(await cleared.json()).toEqual({ text: "", head: true });
      expect(existsSync(path)).toBe(false);
      expect((await app.request("/api/chains/nope/charter")).status).toBe(404);
      expect((await send("/api/chains/nope/charter", { text: "x" }, "PUT")).status).toBe(404);
    });

    it("has no Chain mode switch to turn", async () => {
      const { send } = chainRig();
      expect((await send("/api/chains/mode", { chain: false, force: true }, "PUT")).status).toBe(404);
    });

    it("reads and sends to the chain named, refuses an archived one, and answers a `/chain` switch", async () => {
      const { app, post, send, workspace, chain } = chainRig();
      chain.chains.create("Design");
      const id = await idOf(app, "Design");
      expect(await (await app.request(`/api/continuous?chain=${id}`)).json()).toEqual({ chainId: id, chain: [], rotateAt: CHAIN_FULL_TOKENS });
      expect((await app.request("/api/continuous?chain=nope")).status).toBe(404);
      expect(await (await app.request("/api/continuous")).json()).toMatchObject({ chainId: "main" });
      const sent = await post("/api/continuous/messages", { text: "draw it", chain: id });
      expect(await sent.json()).toEqual({ sessionId: "m1", chainId: id, rotated: "first" });
      expect(workspace).toContain("chains-changed");
      expect((await post("/api/continuous/messages", { text: "hi", chain: "nope" })).status).toBe(404);
      workspace.length = 0;
      const switched = await post("/api/continuous/messages", { text: "/chain main", chain: id });
      expect(switched.status).toBe(202);
      expect(await switched.json()).toMatchObject({ chainId: "main", switched: { id: "main", name: "Main" } });
      expect(workspace).toEqual(["chains-changed"]);
      await send(`/api/chains/${id}`, { archived: true }, "PATCH");
      const refused = await post("/api/continuous/messages", { text: "more", chain: id });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "chain: Design is archived — unarchive first" });
      expect((await post("/api/continuous/messages", { text: "/chain new main", chain: "main" })).status).toBe(409);
      // The list an archived chain, or one with no head, cannot say on a head comes back to show.
      const listed = await post("/api/continuous/messages", { text: "/chain", chain: id });
      expect(listed.status).toBe(202);
      expect(await listed.json()).toEqual({ chainId: id, answer: "Main · 0 open · 0 waiting on you\n✓ Design · 0 open · 0 waiting on you (archived)" });
    });

    it("finds an item in the chain its route names", async () => {
      const record: ItemRecord = { chain: "c2", problem: "login", aliases: [], sessions: [], runIds: [] };
      const itemHistory = vi.fn((_p: string, chainId: string) => (chainId === "c2" ? record : undefined));
      const { app } = chainRig(undefined, undefined, { itemHistory });
      expect((await app.request("/api/continuous/items/c2/login/turns")).status).toBe(200);
      expect(itemHistory).toHaveBeenLastCalledWith("login", "c2");
      expect((await app.request("/api/continuous/items/main/login/turns")).status).toBe(404);
      // The route of bookmarks made before chains is gone.
      expect((await app.request("/api/continuous/items/login/turns")).status).toBe(404);
    });

    it("names the chain a task run's session was launched from", async () => {
      const { app, factory, post } = chainRig(undefined, undefined, { invokedBy: (id) => (id === "run" ? "m1" : undefined) });
      await post("/api/continuous/messages", { text: "go" });
      factory.list.mockResolvedValue([{ id: "run", cwd: "/w", createdAt: 1 }, { id: "solo", cwd: "/w", createdAt: 1 }] as never);
      expect(await (await app.request("/api/sessions/run")).json()).toMatchObject({ id: "run", chain: "main" });
      expect(await (await app.request("/api/sessions/solo")).json()).not.toHaveProperty("chain");
    });
  });
});

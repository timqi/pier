import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { AgentLaunchOptions, AgentSession, ChatTurn, ModelRef, SessionSummary } from "../core/types.js";
import { openDb } from "../db.js";
import { pierPath } from "../paths.js";
import { Relay } from "./relay.js";
import { RuntimeStore } from "./runtime-store.js";
import {
  checkBinary,
  clampThinking,
  modelChangeRefusal,
  runtimeEnv,
  RuntimeFactory,
  versionAtLeast,
  type AdapterLaunch,
  type PiSide,
  type RuntimeAdapter,
  type RuntimeContext,
} from "./runtimes.js";
import type { ProviderInfo, RegistryModel } from "./types.js";

const opus: ModelRef = { provider: "anthropic", id: "claude-opus" };
const CATALOG: RegistryModel[] = [
  { provider: "anthropic", id: "claude-opus", api: "anthropic-messages", contextWindow: 1_000_000 },
  { provider: "openai", id: "gpt", api: "openai-responses" },
  // Built-in providers declare no models: their catalog flags are the capability.
  { provider: "openai", id: "gpt-x", api: "openai-responses", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: null } },
  { provider: "openai", id: "gpt-mini", api: "openai-responses", reasoning: false },
];
const PROVIDERS: ProviderInfo[] = [{
  id: "anthropic", name: "Anthropic", builtin: false, methods: [], configured: true,
  models: [{ id: "claude-opus", reasoning: true, effort: "xhigh" }],
}];

/** Pi's side as the router sees it: one session of its own, a recorder of what it was asked. */
function fakePi(calls: string[]): PiSide {
  const piSummary: SessionSummary = { id: "pi-1", cwd: "/w", createdAt: 1, modified: 2 };
  return {
    availableModels: async () => [opus],
    create: async (opts) => { calls.push(`pi.create ${opts.cwd}`); return { id: "pi-new" } as AgentSession; },
    resume: async (id) => { calls.push(`pi.resume ${id}`); return { id } as AgentSession; },
    list: async () => [piSummary],
    find: async (id) => (id === "pi-1" ? piSummary : undefined),
    readHistory: async (id) => { calls.push(`pi.readHistory ${id}`); return []; },
    readSystemPrompt: async (id) => { calls.push(`pi.readSystemPrompt ${id}`); return null; },
    search: async (q) => { calls.push(`pi.search ${q}`); return []; },
    webContext: async () => ({
      modelRegistry: { getAll: () => CATALOG, hasConfiguredAuth: () => true, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }) },
    }),
    providers: async () => PROVIDERS,
    promptSources: async (_runtime, { contextFiles = [] }) => ({
      surface: "", append: [], contextFiles: contextFiles.map((path) => ({ path, content: `from ${path}` })),
      skills: [{ name: "deploy", description: "Ship it", path: "/s/deploy/SKILL.md" }],
    }),
    compactionCap: (_cwd, role) => (role === "worker" ? 180_000 : undefined),
    titleSuggester: () => async (first) => `title for ${first}`,
  };
}

/** An adapter that opens nothing: it records what the router handed it. */
function fakeAdapter(log: string[], seen: { ctx?: RuntimeContext; launch?: AdapterLaunch }): RuntimeAdapter {
  return {
    create: async (row, launch) => {
      if (row.name === "fail") {
        seen.ctx!.store.insertInput({ sessionId: row.id, inputId: "i", state: "handed", text: "hi", at: 1 });
        log.push(`failed ${row.id}`);
        throw new Error("codex below MIN_VERSION");
      }
      log.push(`create ${row.runtime} ${row.id}`);
      seen.launch = launch;
      return { id: row.id } as AgentSession;
    },
    resume: async (row, launch) => { log.push(`resume ${row.id}`); seen.launch = launch; return { id: row.id } as AgentSession; },
    readHistory: async (row): Promise<ChatTurn[]> => [{ role: "user", text: `history of ${row.id}` }],
    disposeAll: async () => { log.push("disposeAll"); },
  };
}

function setup(over: Partial<ConstructorParameters<typeof RuntimeFactory>[1]> = {}) {
  const db = openDb(":memory:");
  onTestFinished(() => db.close());
  const store = new RuntimeStore(db);
  const calls: string[] = [];
  const seen: { ctx?: RuntimeContext; launch?: AdapterLaunch } = {};
  const pi = fakePi(calls);
  const factory = new RuntimeFactory(pi, {
    store,
    relay: new Relay({ auth: pi, storedAuth: async () => "api_key" }),
    roleOf: () => ({ role: "worker" }),
    registry: {
      claude: async () => ({ adapter: (ctx) => { seen.ctx = ctx; return fakeAdapter(calls, seen); } }),
    },
    env: { PATH: "" },
    menu: () => [
      { provider: "openai", id: "gpt-mini", tier: "cheap" },
      { provider: "anthropic", id: "claude-haiku", tier: "cheap" },
    ],
    ...over,
  });
  onTestFinished(() => factory.dispose());
  return { factory, store, calls, seen };
}

const launch = (over: Partial<AgentLaunchOptions> = {}): AgentLaunchOptions =>
  ({ cwd: "/w", model: opus, runtime: "claude", role: "worker", ...over });

describe("RuntimeFactory routing", () => {
  it("sends a launch without a runtime, or with pi, to Pi", async () => {
    const { factory, calls } = setup();
    await factory.create({ cwd: "/a" });
    await factory.create({ cwd: "/b", runtime: "pi" });
    expect(calls).toEqual(["pi.create /a", "pi.create /b"]);
  });

  it("writes the row with its prompt and clamped thinking, then hands it to the adapter", async () => {
    const { factory, store, calls, seen } = setup();
    const session = await factory.create(launch({ thinking: "max", name: "build it", contextFiles: ["/w/PLAN.md"] }));
    const row = store.getSession(session.id)!;
    expect(row).toMatchObject({ runtime: "claude", cwd: "/w", name: "build it", model: opus, thinking: "xhigh" });
    expect(row.prompt?.blocks.map((b) => b.label)).toContain("PLAN.md");
    expect(await factory.find(session.id)).toMatchObject({ title: "build it" });
    expect(row.prompt?.text).toContain("<skills>");
    expect(calls).toEqual([`create claude ${session.id}`]);
    expect(seen.launch).toMatchObject({ role: "worker", contextFiles: ["/w/PLAN.md"], skills: [{ name: "deploy" }], compactAt: 180_000 });
    expect(seen.ctx).toMatchObject({ runtime: "claude", home: pierPath("claude") });
  });

  it("refuses a runtime whose adapter is not registered", async () => {
    const { factory } = setup();
    await expect(factory.create(launch({ runtime: "codex", model: { provider: "openai", id: "gpt" } })))
      .rejects.toThrow("codex runtime is not built yet");
  });

  it("refuses the main conversation, a launch without a model, and a provider on the wrong wire", async () => {
    const { factory, store } = setup();
    await expect(factory.create(launch({ cwd: pierPath("home"), role: undefined }))).rejects.toThrow("the main conversation stays on pi");
    await expect(factory.create(launch({ model: undefined }))).rejects.toThrow("needs a model from the menu");
    await expect(factory.create(launch({ model: { provider: "openai", id: "gpt" } }))).rejects.toThrow("openai-responses");
    expect(store.listSessions()).toEqual([]);
  });

  it("removes the row, inputs and all, of a session the adapter failed to open", async () => {
    const { factory, store, calls } = setup();
    await expect(factory.create(launch({ name: "fail" }))).rejects.toThrow("codex below MIN_VERSION");
    expect(store.listSessions()).toEqual([]);
    expect(store.inputs(calls[0]!.replace("failed ", ""))).toEqual([]);
    expect(await factory.list()).toEqual([expect.objectContaining({ id: "pi-1" })]);
  });

  it("goes by the session's row for resume, find, history and prompt; a miss is Pi's", async () => {
    const { factory, store, calls, seen } = setup();
    const { id } = await factory.create(launch());
    calls.length = 0;
    await factory.resume(id);
    await factory.resume("pi-1");
    expect(calls).toEqual([`resume ${id}`, "pi.resume pi-1"]);
    expect(seen.launch).toMatchObject({ role: "worker", skills: [{ name: "deploy" }], compactAt: 180_000 });

    expect(await factory.find(id)).toMatchObject({ id, runtime: "claude", cwd: "/w" });
    expect(await factory.find("pi-1")).toMatchObject({ id: "pi-1" });
    expect(await factory.readHistory(id)).toEqual([{ role: "user", text: `history of ${id}` }]);
    const prompt = await factory.readSystemPrompt(id);
    expect(prompt?.blocks[0]?.label).toBe("Claude Code's own prompt");
    expect(prompt?.text).toBe(store.getSession(id)!.prompt!.text);
    calls.length = 0;
    await factory.readHistory("pi-1");
    await factory.readSystemPrompt("pi-1");
    expect(calls).toEqual(["pi.readHistory pi-1", "pi.readSystemPrompt pi-1"]);
  });

  it("merges the lists, and searches only Pi's transcripts", async () => {
    const { factory, calls } = setup();
    const { id } = await factory.create(launch());
    expect((await factory.list()).map((s) => [s.id, s.runtime])).toEqual([["pi-1", undefined], [id, "claude"]]);
    calls.length = 0;
    await factory.search("x", { limit: 5 });
    await factory.search("y", { limit: 5, sessions: ["pi-1", id] });
    expect(calls).toEqual(["pi.search x", "pi.search y"]);
    await expect(factory.search("z", { limit: 5, sessions: [id] })).rejects.toThrow(`session ${id} runs on claude, whose transcripts are not searchable yet`);
  });

  it("disposes every adapter it loaded", async () => {
    const { factory, calls } = setup();
    await factory.create(launch());
    await factory.dispose();
    expect(calls).toContain("disposeAll");
  });

  it("gives an adapter its runtime's models and no binary when PATH has none", async () => {
    const { factory, seen } = setup();
    await factory.create(launch());
    expect(await seen.ctx!.models()).toEqual([opus]);
    expect(await seen.ctx!.binary()).toBeUndefined();
    expect(seen.ctx!.env()).toMatchObject({ CLAUDE_CONFIG_DIR: pierPath("claude") });
  });

  it("checks the binary on PATH once while it passes, and again after a refusal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pier-bin-"));
    writeFileSync(join(dir, "claude"), "", { mode: 0o755 });
    const answers = ["1.0.0", "9.9.9"];
    let asked = 0;
    const { factory, seen } = setup({ env: { PATH: dir }, exec: async () => ({ stdout: answers[asked++] ?? "" }) });
    await factory.create(launch());
    await expect(seen.ctx!.binary()).rejects.toThrow("older than");
    expect(await seen.ctx!.binary()).toEqual({ path: join(dir, "claude"), version: "9.9.9" });
    expect(await seen.ctx!.binary()).toEqual({ path: join(dir, "claude"), version: "9.9.9" });
    expect(asked).toBe(2);
  });

  it("gives an adapter a model's window and capability, the provider's cheap pin and Pi's titles", async () => {
    const { factory, seen } = setup();
    await factory.create(launch());
    const ctx = seen.ctx!;
    expect(await ctx.modelInfo(opus)).toEqual({ contextWindow: 1_000_000, capability: { id: "claude-opus", reasoning: true, effort: "xhigh" } });
    expect(await ctx.modelInfo({ provider: "openai", id: "gpt" })).toEqual({});
    expect(await ctx.modelInfo({ provider: "openai", id: "gpt-x" })).toEqual({ capability: { id: "gpt-x", reasoning: true, effort: "xhigh" } });
    expect(await ctx.clampThinking({ provider: "openai", id: "gpt-x" }, "max")).toBe("xhigh");
    expect(await ctx.clampThinking({ provider: "openai", id: "gpt-mini" }, "high")).toBe("low");
    expect(await ctx.modelInfo({ provider: "anthropic", id: "gone" })).toBeUndefined();
    expect(ctx.cheapModel("anthropic")).toEqual({ provider: "anthropic", id: "claude-haiku" });
    expect(ctx.cheapModel("acme")).toBeUndefined();
    expect(await ctx.suggestTitle()?.("fix it", "done")).toBe("title for fix it");
  });
});

describe("shared runtime rules", () => {
  it("blanks credential variables without deleting them and keeps loopback off the proxy", () => {
    const env = runtimeEnv({ ANTHROPIC_API_KEY: "a", ANTHROPIC_BASE_URL: "b", CLAUDE_CODE_USE_BEDROCK: "1", OPENAI_API_KEY: "o", CODEX_API_KEY: "c", HOME: "/h", NO_PROXY: "corp" }, { CODEX_HOME: "/x" });
    expect(env).toEqual({ ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "", CLAUDE_CODE_USE_BEDROCK: "", OPENAI_API_KEY: "", CODEX_API_KEY: "", HOME: "/h", NO_PROXY: "corp,127.0.0.1,localhost", CODEX_HOME: "/x" });
    expect(runtimeEnv({}).NO_PROXY).toBe("127.0.0.1,localhost");
  });

  it("compares versions numerically and refuses a CLI older than P0's", async () => {
    expect(versionAtLeast("0.180.0", "0.179.0")).toBe(true);
    expect(versionAtLeast("2.1.353", "2.1.353")).toBe(true);
    expect(versionAtLeast("2.1.99", "2.1.353")).toBe(false);
    const answering = (stdout: string) => async () => ({ stdout });
    await expect(checkBinary("codex", "/bin/codex", answering("codex-cli 0.181.2\n"))).resolves.toEqual({ path: "/bin/codex", version: "0.181.2" });
    await expect(checkBinary("claude", "/bin/claude", answering("2.0.1 (Claude Code)"))).rejects.toThrow("older than 2.1.353");
    await expect(checkBinary("codex", "/bin/codex", answering("garbage"))).rejects.toThrow("printed no version");
  });

  it("clamps thinking to the model's ceiling, and off and minimal to low", () => {
    expect(clampThinking("max", { id: "m", reasoning: true })).toBe("high");
    expect(clampThinking("max", { id: "m", reasoning: true, effort: "max" })).toBe("max");
    expect(clampThinking("high", { id: "m", reasoning: false })).toBe("low");
    expect(clampThinking("off")).toBe("low");
    expect(clampThinking("minimal", { id: "m", reasoning: true })).toBe("low");
    expect(clampThinking("xhigh")).toBe("xhigh");
  });

  it("refuses a model change to another runtime's model", () => {
    const own = [opus];
    expect(modelChangeRefusal("claude", opus, own)).toBeUndefined();
    expect(modelChangeRefusal("claude", { provider: "openai", id: "gpt" }, own)?.message).toBe("this session runs on claude — start a new session");
  });
});

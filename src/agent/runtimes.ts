// The factory every surface holds: a session on Pi goes to PiAgentFactory, one
// on Claude Code or Codex to that runtime's adapter, by the session's
// `runtime_sessions` row. What both adapters share lives here — the relay, the
// private homes, the child env, the binaries, the thinking clamp and the
// refusals (docs/plans/43-runtime-swap.md §Runtime boundary).

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import {
  THINKING_LEVELS,
  type AgentFactory,
  type AgentLaunchOptions,
  type AgentSession,
  type ChatTurn,
  type ModelRef,
  type ModelTier,
  type SearchHit,
  type SearchScope,
  type SessionSummary,
  type SystemPrompt,
  type ThinkingLevel,
} from "../core/types.js";
import { logger } from "../log.js";
import { isMainSession, realPath, runtimeHome } from "../paths.js";
import type { PiAgentFactory } from "./pi.js";
import { assembleSystemPrompt, type SkillEntry } from "./prompt.js";
import { Relay } from "./relay.js";
import { RuntimeStore, type ForeignRuntime, type RuntimeSessionRow } from "./runtime-store.js";
import type { TitleSuggester } from "./title.js";
import { runtimeRefusal, RUNTIME_API, type ModelCapability, type WebAuth } from "./types.js";

const log = logger("runtimes");

/** What a session on a runtime is opened with, beside its row. */
export interface AdapterLaunch extends Pick<AgentLaunchOptions, "role" | "phase" | "contextFiles"> {
  /** The catalog its prompt lists and `/skill:<name>` expands (prompt.ts `expandSkillCommand`). */
  skills: SkillEntry[];
  /** Auto-compaction triggers once the context passes this many tokens, as on
   *  Pi; undefined is the runtime's own default. */
  compactAt?: number;
}

/** A model as the catalog and the Console's provider form declare it. */
export interface ModelInfo {
  contextWindow?: number;
  /** Undefined when the provider declares nothing for it. */
  capability?: ModelCapability;
}

/** One runtime beside Pi. Internal to `agent/`: core sees only `AgentSession`. */
export interface RuntimeAdapter {
  /** A session whose row was just written, prompt and all: its first open. */
  create(row: RuntimeSessionRow, launch: AdapterLaunch): Promise<AgentSession>;
  /** A session from its row, after an eviction or a restart. */
  resume(row: RuntimeSessionRow, launch: AdapterLaunch): Promise<AgentSession>;
  /** `history()` without a process: the runtime's read API merged with the
   *  session's `runtime_inputs` (receipts.ts `mergeHistory`). */
  readHistory(row: RuntimeSessionRow): Promise<ChatTurn[]>;
  /** At shutdown: every process this adapter started ends. */
  disposeAll(): Promise<void>;
}

/** Everything an adapter shares with the other, handed to it once. */
export interface RuntimeContext {
  runtime: ForeignRuntime;
  store: RuntimeStore;
  relay: Relay;
  /** `CLAUDE_CONFIG_DIR` / `CODEX_HOME`. */
  home: string;
  /** The child's environment: the inherited one blanked of every credential
   *  variable either runtime reads, loopback kept off any proxy, `home` in its
   *  variable, then `extra`. */
  env(extra?: Record<string, string>): NodeJS.ProcessEnv;
  /** The CLI on the service's PATH, refused below the version P0 passed on,
   *  checked once per path while it passes; undefined when PATH has none —
   *  Claude then runs the SDK's bundled binary, Codex refuses with `notOnPath`. */
  binary(): Promise<Binary | undefined>;
  /** A level the model accepts on this runtime (`clampThinking`). */
  clampThinking(model: ModelRef, level: ThinkingLevel): Promise<ThinkingLevel>;
  /** The models this runtime can drive: those whose provider speaks its wire API. */
  models(): Promise<ModelRef[]>;
  /** Undefined when the catalog does not have the model. */
  modelInfo(model: ModelRef): Promise<ModelInfo | undefined>;
  /** The menu's first `cheap` pin on `provider`, for a runtime's own small
   *  model; undefined when that provider has none. */
  cheapModel(provider: string): ModelRef | undefined;
  /** Pi's title suggestion from the first message and reply, read per turn;
   *  undefined while auto-titling is off. */
  suggestTitle(): TitleSuggester | undefined;
}

type AdapterModule = { adapter: (ctx: RuntimeContext) => RuntimeAdapter };

/** One line per runtime, loaded on its first session so neither SDK loads
 *  before it is needed. A P2 adapter replaces its own `undefined`. */
const REGISTRY: Record<ForeignRuntime, (() => Promise<AdapterModule>) | undefined> = {
  claude: () => import("./claude.js"),
  // Kept apart so the two registrations land as separate hunks.
  codex: () => import("./codex.js"),
};

/** The pair P0 passed on: an older CLI is refused, a newer one logged. */
export const MIN_VERSION: Record<ForeignRuntime, string> = { claude: "2.1.353", codex: "0.179.0" };

export const notOnPath = (runtime: ForeignRuntime): Error =>
  new Error(`${runtime} is not on the service's PATH, and Pier has no bundled ${runtime} to run instead`);

export interface Binary {
  path: string;
  version: string;
}

/** Credential variables either runtime would read before Pier's: blanked, never
 *  deleted, because the Agent SDK merges the env it is given over `process.env`. */
const BLANKED = [/^ANTHROPIC_/, /^CLAUDE_CODE_USE_/, /^OPENAI_/, /^CODEX_API_KEY$/];
const LOOPBACK = "127.0.0.1,localhost";
const HOME_VARIABLE: Record<ForeignRuntime, string> = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

export function runtimeEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of Object.keys(env)) {
    if (BLANKED.some((pattern) => pattern.test(name))) env[name] = "";
  }
  // Without it an inherited HTTP_PROXY takes the relay's traffic and no request arrives.
  const noProxy = env.NO_PROXY || env.no_proxy;
  env.NO_PROXY = noProxy ? `${noProxy},${LOOPBACK}` : LOOPBACK;
  if (env.no_proxy !== undefined) env.no_proxy = env.NO_PROXY;
  return { ...env, ...extra };
}

/** The first executable `name` on PATH; undefined when none is. */
export function findOnPath(name: string, path = process.env.PATH ?? ""): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; the next directory may have it.
    }
  }
  return undefined;
}

const parts = (version: string): number[] => version.split(".").map(Number);

/** Numeric semver core; a pre-release suffix is ignored. */
export function versionAtLeast(version: string, min: string): boolean {
  const a = parts(version);
  const b = parts(min);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

const run = promisify(execFile);

/** `<runtime> --version` of the CLI at `path`, refused below `MIN_VERSION`. */
export async function checkBinary(runtime: ForeignRuntime, path: string, exec: (file: string, args: string[]) => Promise<{ stdout: string }> = (file, args) => run(file, args, { timeout: 15_000 })): Promise<Binary> {
  let stdout: string;
  try {
    ({ stdout } = await exec(path, ["--version"]));
  } catch (err) {
    throw new Error(`${runtime} at ${path} did not answer --version: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const version = /\d+\.\d+\.\d+/.exec(stdout)?.[0];
  if (!version) throw new Error(`${runtime} at ${path} printed no version: ${stdout.trim().slice(0, 80)}`);
  if (!versionAtLeast(version, MIN_VERSION[runtime])) {
    throw new Error(`${runtime} ${version} at ${path} is older than ${MIN_VERSION[runtime]}, the version Pier was tested with — update it`);
  }
  log.info(`${runtime} ${version} at ${path}`);
  return { path, version };
}

/** Neither Claude Code (S3) nor Codex has a working thinking-off, so `off`
 *  and `minimal` run, and are reported, as `low`, as does a model that does not
 *  reason; above the model's declared ceiling runs at the ceiling. An
 *  undeclared model keeps any level from `low` up. */
export function clampThinking(level: ThinkingLevel, capability?: ModelCapability): ThinkingLevel {
  if (capability && !capability.reasoning) return "low";
  const ceiling = capability?.effort ?? (capability ? "high" : undefined);
  const clamped = ceiling && THINKING_LEVELS.indexOf(level) > THINKING_LEVELS.indexOf(ceiling) ? ceiling : level;
  return clamped === "off" || clamped === "minimal" ? "low" : clamped;
}

/** P2 has no rewind: a runtime session's `rewindToUserTurn` rejects with this. */
export const rewindRefusal = (runtime: ForeignRuntime): Error =>
  new Error(`rewind is not available on a ${runtime} session yet — start a new session`);

/** A model another runtime drives cannot join a running session; undefined
 *  when `next` is one of the session's own runtime's (`RuntimeContext.models`). */
export function modelChangeRefusal(runtime: ForeignRuntime, next: ModelRef, ownModels: readonly ModelRef[]): Error | undefined {
  return ownModels.some((m) => m.provider === next.provider && m.id === next.id)
    ? undefined
    : new Error(`this session runs on ${runtime} — start a new session`);
}

/** The vendor's own part of the prompt comes before Pier's, and Pier cannot read it. */
const VENDOR_PART: Record<ForeignRuntime, SystemPrompt["blocks"][number]> = {
  claude: { label: "Claude Code's own prompt", text: "Claude Code's claude_code preset comes first; Pier appends the blocks below and cannot read the preset." },
  codex: { label: "Codex's own prompt", text: "Codex's base instructions come first; Pier's blocks below are its developer instructions, and Pier cannot read the base." },
};

const summaryOf = (row: Omit<RuntimeSessionRow, "prompt">): SessionSummary => ({
  id: row.id,
  cwd: row.cwd,
  createdAt: row.createdAt,
  modified: row.modifiedAt,
  // Pi records `--name` as the session's name, which its listing shows as the title.
  ...(row.title ?? row.name ? { title: row.title ?? row.name } : {}),
  runtime: row.runtime,
});

/** What the router needs of Pi's factory: its sessions, its catalog and auth, and the prompt's sources. */
export type PiSide = AgentFactory & WebAuth & Pick<PiAgentFactory, "promptSources" | "providers" | "compactionCap" | "titleSuggester">;

export interface RuntimeFactoryDeps {
  store?: RuntimeStore;
  relay?: Relay;
  /** A reopened session's role, phase and context files, as PiAgentFactory reads them. */
  roleOf?: (sessionId: string) => Pick<AgentLaunchOptions, "role" | "phase" | "contextFiles">;
  /** Read per call: the Console can change it while a session runs. */
  menu?: () => readonly (ModelRef & { tier?: ModelTier })[];
  /** Tests replace the registry; production uses `REGISTRY`. */
  registry?: Partial<Record<ForeignRuntime, () => Promise<AdapterModule>>>;
  env?: NodeJS.ProcessEnv;
  exec?: Parameters<typeof checkBinary>[2];
}

export class RuntimeFactory implements AgentFactory {
  private readonly store: RuntimeStore;
  readonly relay: Relay;
  private readonly adapters = new Map<ForeignRuntime, Promise<RuntimeAdapter>>();
  private readonly binaries = new Map<string, Promise<Binary>>();

  constructor(private readonly pi: PiSide, private readonly deps: RuntimeFactoryDeps = {}) {
    this.store = deps.store ?? new RuntimeStore();
    this.relay = deps.relay ?? new Relay({
      auth: pi,
      storedAuth: async (provider) => (await pi.providers()).find((p) => p.id === provider)?.stored,
    });
  }

  availableModels(): Promise<ModelRef[]> {
    return this.pi.availableModels();
  }

  async create(opts: AgentLaunchOptions): Promise<AgentSession> {
    const runtime = opts.runtime;
    if (!runtime || runtime === "pi") return this.pi.create(opts);
    // C5: only a task run's resolved menu row sets a runtime (chats are refused in
    // channels/panel.ts); this backstops the main conversation.
    if (isMainSession(opts.cwd, opts.role)) {
      throw new Error(`the main conversation stays on pi; ${runtime} runs task sessions only`);
    }
    if (!opts.model) throw new Error(`a ${runtime} session needs a model from the menu`);
    const adapter = await this.adapter(runtime);
    const { modelRegistry } = await this.pi.webContext();
    const refused = runtimeRefusal({ ...opts.model, runtime }, modelRegistry.getAll());
    if (refused) throw new Error(refused);
    const cwd = realPath(opts.cwd);
    const sources = await this.pi.promptSources(runtime, { ...opts, cwd });
    const thinking = opts.thinking && await this.clamp(opts.model, opts.thinking);
    const row = this.store.createSession({
      id: randomUUID(),
      runtime,
      cwd,
      ...(opts.name ? { name: opts.name } : {}),
      createdAt: Date.now(),
      model: opts.model,
      ...(thinking ? { thinking } : {}),
      prompt: assembleSystemPrompt(runtime, { ...opts, cwd }, sources),
    });
    try {
      return await adapter.create(row, {
        role: opts.role,
        phase: opts.phase,
        contextFiles: opts.contextFiles,
        skills: sources.skills,
        ...this.cap(cwd, opts.role),
      });
    } catch (err) {
      // No run owns a session that never opened; left, it lists as an empty one.
      this.store.deleteSession(row.id);
      throw err;
    }
  }

  async resume(sessionId: string): Promise<AgentSession> {
    const row = this.store.getSession(sessionId);
    if (!row) return this.pi.resume(sessionId);
    const adapter = await this.adapter(row.runtime);
    const launch = this.deps.roleOf?.(sessionId) ?? {};
    // The skills are re-read for `/skill:` and `skills()`; the prompt stays the row's.
    const { skills } = await this.pi.promptSources(row.runtime, { ...launch, cwd: row.cwd });
    return adapter.resume(row, { ...launch, skills, ...this.cap(row.cwd, launch.role) });
  }

  async list(): Promise<SessionSummary[]> {
    return [...await this.pi.list(), ...this.store.listSessions().map(summaryOf)];
  }

  async find(sessionId: string): Promise<SessionSummary | undefined> {
    const row = this.store.getSession(sessionId);
    return row ? summaryOf(row) : this.pi.find(sessionId);
  }

  async readHistory(sessionId: string): Promise<ChatTurn[] | undefined> {
    const row = this.store.getSession(sessionId);
    if (!row) return this.pi.readHistory(sessionId);
    return (await this.adapter(row.runtime)).readHistory(row);
  }

  async readSystemPrompt(sessionId: string): Promise<SystemPrompt | null | undefined> {
    const row = this.store.getSession(sessionId);
    if (!row) return this.pi.readSystemPrompt(sessionId);
    if (!row.prompt) return null;
    return { ...row.prompt, blocks: [VENDOR_PART[row.runtime], ...row.prompt.blocks] };
  }

  /** Runtime sessions are not indexed until P3: only Pi's transcripts answer,
   *  and a search only of runtime sessions is refused rather than found empty. */
  search(query: string, scope: SearchScope): Promise<SearchHit[]> {
    const rows = scope.sessions?.map((id) => this.store.getSession(id));
    const row = rows?.[0];
    if (row && rows.every(Boolean)) {
      return Promise.reject(new Error(`session ${row.id} runs on ${row.runtime}, whose transcripts are not searchable yet`));
    }
    return this.pi.search(query, scope);
  }

  /** At shutdown, after the router let go of its sessions. */
  async dispose(): Promise<void> {
    const started = [...this.adapters.values()];
    const results = await Promise.allSettled(started.map(async (adapter) => (await adapter).disposeAll()));
    for (const result of results) {
      if (result.status === "rejected") log.error("a runtime adapter did not dispose", result.reason);
    }
    await this.relay.close();
  }

  private adapter(runtime: ForeignRuntime): Promise<RuntimeAdapter> {
    let adapter = this.adapters.get(runtime);
    if (!adapter) {
      const load = (this.deps.registry ?? REGISTRY)[runtime];
      if (!load) return Promise.reject(new Error(`${runtime} runtime is not built yet`));
      adapter = load().then(({ adapter: make }) => make(this.context(runtime)));
      // A failed load is retried by the next session rather than cached.
      adapter.catch(() => this.adapters.delete(runtime));
      this.adapters.set(runtime, adapter);
    }
    return adapter;
  }

  private context(runtime: ForeignRuntime): RuntimeContext {
    return {
      runtime,
      store: this.store,
      relay: this.relay,
      home: runtimeHome(runtime),
      env: (extra) => runtimeEnv(this.deps.env ?? process.env, { [HOME_VARIABLE[runtime]]: runtimeHome(runtime), ...extra }),
      binary: async () => {
        const path = findOnPath(runtime, (this.deps.env ?? process.env).PATH);
        if (!path) return undefined;
        let checked = this.binaries.get(path);
        if (!checked) {
          checked = checkBinary(runtime, path, this.deps.exec);
          // A refusal is checked again next time: the operator may have updated it since.
          checked.catch(() => this.binaries.delete(path));
          this.binaries.set(path, checked);
        }
        return checked;
      },
      clampThinking: (model, level) => this.clamp(model, level),
      models: async () => (await this.pi.webContext()).modelRegistry.getAll()
        .filter((m) => m.api === RUNTIME_API[runtime])
        .map((m) => ({ provider: m.provider, id: m.id })),
      modelInfo: async (model) => {
        const known = (await this.pi.webContext()).modelRegistry.getAll().find((m) => m.provider === model.provider && m.id === model.id);
        if (!known) return undefined;
        const capability = await this.capability(model);
        return { ...(known.contextWindow !== undefined ? { contextWindow: known.contextWindow } : {}), ...(capability ? { capability } : {}) };
      },
      cheapModel: (provider) => {
        const pin = this.deps.menu?.().find((p) => p.tier === "cheap" && p.provider === provider);
        return pin && { provider: pin.provider, id: pin.id };
      },
      suggestTitle: () => this.pi.titleSuggester(),
    };
  }

  private cap(cwd: string, role: AgentLaunchOptions["role"]): { compactAt?: number } {
    const compactAt = this.pi.compactionCap(cwd, role);
    return compactAt === undefined ? {} : { compactAt };
  }

  /** A custom provider's declaration, else the catalog's own flags: a built-in provider declares no models. */
  private async capability(model: ModelRef): Promise<ModelCapability | undefined> {
    const declared = (await this.pi.providers()).find((p) => p.id === model.provider)?.models?.find((m) => m.id === model.id);
    if (declared) return declared;
    const known = (await this.pi.webContext()).modelRegistry.getAll().find((m) => m.provider === model.provider && m.id === model.id);
    if (known?.reasoning === undefined) return undefined;
    const effort = (["max", "xhigh"] as const).find((level) => typeof known.thinkingLevelMap?.[level] === "string");
    return { id: known.id, reasoning: known.reasoning, ...(effort ? { effort } : {}) };
  }

  private async clamp(model: ModelRef, level: ThinkingLevel): Promise<ThinkingLevel> {
    return clampThinking(level, await this.capability(model));
  }
}

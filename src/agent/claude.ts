// Claude Code as a runtime beside Pi: one CLI child per live session, fed through
// the Agent SDK's streaming input, its messages translated into Pier's event
// stream, and its transcript read back for replay (docs/plans/43-runtime-swap.md).
// The only file that imports the Agent SDK.

import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import type { UUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  getSessionInfo,
  getSessionMessages,
  query,
  type EffortLevel,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SessionKey,
  type SessionMessage,
  type SessionStore,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import {
  MAX_STEP_OUTPUT,
  THINKING_LEVELS,
  type ActivityStep,
  type AgentSession,
  type ChatTurn,
  type ContextUsage,
  type ModelRef,
  type SessionEventPayload,
  type SessionState,
  type SystemInputOrigin,
  type ThinkingLevel,
} from "../core/types.js";
import { logger, type Logger } from "../log.js";
import { expandSkillCommand } from "./prompt.js";
import { mergeHistory, Receipts, type Input, type RuntimeTurn } from "./receipts.js";
import type { RuntimeSessionRow } from "./runtime-store.js";
import {
  clampThinking,
  modelChangeRefusal,
  rewindRefusal,
  type AdapterLaunch,
  type ModelInfo,
  type RuntimeAdapter,
  type RuntimeContext,
} from "./runtimes.js";

/** Leaves Bash, Edit, Monitor, NotebookEdit, Read, ReportFindings, ToolSearch,
 *  WebFetch, WebSearch, Write: delegation, scheduling and worktrees are Pier's. */
const DISALLOWED_TOOLS = [
  "Agent", "ListAgents", "SendMessage", "Workflow", "TaskStop", "Skill",
  "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "EnterWorktree", "ExitWorktree",
];

/** Claude Code compacts this far below `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (measured). */
const COMPACT_MARGIN = 33_000;

/** `off` and `minimal` never reach here: `clampThinking` reports them as `low`. */
const EFFORT: Record<ThinkingLevel, EffortLevel> = {
  off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
};

/** Pi's default level, which a row created without one runs at. */
const DEFAULT_THINKING: ThinkingLevel = "medium";

/** How many lines of the CLI's stderr an exit report quotes. */
const STDERR_TAIL = 8;

/** What the adapter drives of a running query; the SDK's `Query`, or a test's fake. */
export type Wire = AsyncIterable<SDKMessage> & Pick<Query, "interrupt" | "getContextUsage" | "applyFlagSettings" | "setModel">;

export interface ClaudeDeps {
  query(params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): Wire;
  getSessionMessages: typeof getSessionMessages;
  getSessionInfo: typeof getSessionInfo;
  spawn(command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }): ChildProcess;
  /** Every pid below `pid`, read before anything is killed: the tool shell is
   *  `setsid`, so once the CLI dies it is reparented out of the tree. */
  descendants(pid: number): number[];
  kill(pid: number, signal: NodeJS.Signals): void;
  /** The SDK's own binary for this platform; undefined when the optional package was not installed. */
  bundled(): string | undefined;
  newId(): string;
  log: Logger;
  /** How long an interrupt may take before the CLI and its tools are killed. */
  abortDeadlineMs: number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The CLI's own binary package, as the SDK names it; musl first where it applies is the SDK's choice, so either counts. */
function bundledBinary(): string | undefined {
  const require = createRequire(import.meta.url);
  for (const suffix of ["", "-musl"]) {
    try {
      const dir = dirname(require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`));
      const binary = join(dir, process.platform === "win32" ? "claude.exe" : "claude");
      if (existsSync(binary)) return binary;
    } catch {
      // Not installed: an optional dependency for another platform, or --omit=optional.
    }
  }
  return undefined;
}

/** Linux `/proc`: every process whose parent chain reaches `root`. */
export function procDescendants(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, "utf8");
    } catch {
      continue; // exited between the listing and the read
    }
    // `comm` may hold spaces and parentheses; the fields after its last `)` are fixed.
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const siblings = children.get(ppid) ?? [];
    siblings.push(Number(name));
    children.set(ppid, siblings);
  }
  const out: number[] = [];
  for (let queue = [root]; queue.length;) {
    const next = children.get(queue.shift()!) ?? [];
    out.push(...next);
    queue.push(...next);
  }
  return out;
}

/** The private home's transcripts, read per call: Pier's own environment never
 *  carries `CLAUDE_CONFIG_DIR`, which every tool shell would inherit. */
function readOnlyStore(home: string, log: Logger): SessionStore {
  const dir = (projectKey: string) => join(home, "projects", projectKey);
  return {
    append: async () => {
      throw new Error("Pier reads Claude Code's transcripts and never writes them");
    },
    load: async (key: SessionKey) => {
      const file = join(dir(key.projectKey), key.subpath ? join(key.sessionId, `${key.subpath}.jsonl`) : `${key.sessionId}.jsonl`);
      if (!existsSync(file)) return null;
      const entries: SessionStoreEntry[] = [];
      for (const [i, line] of readFileSync(file, "utf8").split("\n").entries()) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line) as SessionStoreEntry);
        } catch (err) {
          // A live child may be mid-write on the last line.
          log.warn(`${file}:${i + 1} is not JSON; skipped: ${message(err)}`);
        }
      }
      return entries;
    },
    listSessions: async (projectKey: string) => {
      const d = dir(projectKey);
      if (!existsSync(d)) return [];
      return readdirSync(d).filter((f) => f.endsWith(".jsonl"))
        .map((f) => ({ sessionId: f.slice(0, -6), mtime: statSync(join(d, f)).mtimeMs }));
    },
  };
}

/** Read loosely: the wire carries fields and message types the SDK's union does not declare. */
type Loose = Record<string, unknown>;
type Block = { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };

const blocksOf = (m: Loose): Block[] => {
  const content = (m.message as Loose | undefined)?.content;
  return Array.isArray(content) ? content as Block[] : typeof content === "string" ? [{ type: "text", text: content }] : [];
};

const resultText = (content: unknown): string => typeof content === "string"
  ? content
  : Array.isArray(content) ? (content as Block[]).map((b) => b.text ?? "").join("") : "";

/** Rows the CLI writes for itself — a local command's output, a meta reminder —
 *  are no turn of the conversation. */
const isHarnessRow = (m: Loose): boolean => m.is_meta === true || m.isMeta === true || m.isSynthetic === true;

/** The row the CLI writes where an interrupt cut a turn; the read API drops the flag that marks it. */
const INTERRUPTED = /^\[Request interrupted by user( for tool use)?\]$/;

/** A local command as the transcript records it; its own uuid is the one Pier sent it with. */
const COMMAND = /<command-name>([^<]*)<\/command-name>(?:[\s\S]*<command-args>([^<]*)<\/command-args>)?/;

/** Where replay opens on a compacted session: Claude Code's transcript keeps only
 *  its summary of what came before, so those turns cannot be shown. */
export const COMPACTED = "Context compacted — Claude Code keeps only its summary of the turns before this point, so they cannot be replayed.";

/** The transcript Claude Code keeps, in the shape `mergeHistory` takes: one
 *  assistant turn per answer with its activity as steps. A turn with activity and
 *  no answer — an interrupt, a killed child — is an assistant turn with empty
 *  text; the CLI's synthetic `No response requested.` is not a reply. */
export function toRuntimeTurns(messages: readonly SessionMessage[]): RuntimeTurn[] {
  const out: RuntimeTurn[] = [];
  let steps: ActivityStep[] = [];
  const tools = new Map<string, ActivityStep>();
  let group: { id: unknown; text: string; tools: boolean } | undefined;
  let candidate: ChatTurn | undefined;

  const closeGroup = (): void => {
    if (group && !group.tools && group.text) {
      candidate = { role: "assistant", text: group.text, ...(steps.length ? { steps } : {}) };
      out.push({ turn: candidate });
      steps = [];
    }
    group = undefined;
  };
  const closeTurn = (): void => {
    closeGroup();
    candidate = undefined;
    if (steps.length) out.push({ turn: { role: "assistant", text: "", steps } });
    steps = [];
  };

  for (const raw of messages) {
    const m = raw as unknown as Loose;
    if (raw.parent_tool_use_id) continue;
    if (m.isCompactSummary === true) {
      closeTurn();
      out.push({ turn: { role: "system", text: COMPACTED } });
      continue;
    }
    if (isHarnessRow(m)) continue;
    if (raw.type === "assistant") {
      const msg = (m.message ?? {}) as Loose;
      if (msg.model === "<synthetic>") continue;
      let g = group;
      if (!g || g.id !== msg.id) {
        closeGroup();
        if (candidate) {
          // Text, then more work in the same turn: the text was progress, not the answer.
          out.pop();
          steps = [...(candidate.steps ?? []), { kind: "progress", text: candidate.text }];
          candidate = undefined;
        }
        g = group = { id: msg.id, text: "", tools: false };
      }
      for (const block of blocksOf(m)) {
        if (block.type === "thinking" && block.thinking) steps.push({ kind: "thinking", text: block.thinking });
        else if (block.type === "text" && block.text) {
          if (g.tools) steps.push({ kind: "progress", text: block.text });
          else g.text += block.text;
        } else if (block.type === "tool_use") {
          if (g.text && !g.tools) steps.push({ kind: "progress", text: g.text });
          g.tools = true;
          const step: ActivityStep = { kind: "tool", id: block.id, toolName: block.name ?? "", args: block.input };
          steps.push(step);
          if (block.id) tools.set(block.id, step);
        }
      }
      continue;
    }
    if (raw.type !== "user") continue;
    const blocks = blocksOf(m);
    if (blocks.some((b) => b.type === "tool_result")) {
      closeGroup();
      for (const block of blocks) {
        const step = block.type === "tool_result" ? tools.get(block.tool_use_id ?? "") : undefined;
        if (!step) continue;
        const output = resultText(block.content);
        step.output = output.length > MAX_STEP_OUTPUT ? `${output.slice(0, MAX_STEP_OUTPUT)}…` : output;
        step.isError = block.is_error ?? false;
        step.done = true;
      }
      continue;
    }
    let text = blocks.map((b) => b.text ?? "").join("");
    if (INTERRUPTED.test(text)) continue;
    if (m.isCompletedLocalCommand === true) {
      const command = COMMAND.exec(text);
      if (!command) continue; // the command's output, which Pier never sent
      text = [command[1], command[2]?.trim()].filter(Boolean).join(" ");
    }
    closeTurn();
    const at = typeof m.timestamp === "string" ? Date.parse(m.timestamp) : NaN;
    out.push({ turn: { role: "user", text, ...(Number.isNaN(at) ? {} : { at }) }, inputId: raw.uuid });
  }
  closeTurn();
  return out;
}

/** The SDK reads its prompt from this: Pier's messages, in the order handed. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;

  push(m: SDKUserMessage): void {
    this.queue.push(m);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.closed) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = undefined;
    }
  }
}

/** One CLI process and what belongs to it: its relay token dies with it. */
interface Child {
  wire: Wire;
  inbox: Inbox;
  token: string;
  pid?: number;
  exited: boolean;
  stderr: string[];
  pump?: Promise<void>;
}

/** The turn being translated: one group per assistant message (`message.id`). */
interface LiveTurn {
  groups: { id: unknown; text: string; tools: boolean }[];
  error?: string;
}

class ClaudeSession implements AgentSession {
  private readonly listeners = new Set<(e: SessionEventPayload) => void>();
  private readonly receipts: Receipts;
  /** Handed and not settled, by input id: what a `result` settles. */
  private readonly waiting = new Map<string, { settle: () => void; at: number }>();
  private readonly idleWaiters: (() => void)[] = [];
  private readonly store: SessionStore;
  private child?: Child;
  private starting?: Promise<Child>;
  private turn?: LiveTurn;
  private usage?: ContextUsage;
  private current: SessionState = "idle";
  private thinking: ThinkingLevel;
  /** Read at spawn: the TTL is an environment variable of the CLI. */
  private retention: "short" | "long" = "long";
  /** Messages are handled in order, a `result` waiting on the context read. */
  private work: Promise<void> = Promise.resolve();
  private disposed = false;
  private titleDecided = false;
  private retrying = false;

  constructor(
    private row: RuntimeSessionRow & { model: ModelRef },
    private readonly launch: AdapterLaunch,
    private readonly ctx: RuntimeContext,
    private readonly deps: ClaudeDeps,
    private info: ModelInfo | undefined,
    private readonly opened: Set<ClaudeSession>,
  ) {
    this.receipts = new Receipts(ctx.store, row.id, Date.now, deps.newId);
    this.store = readOnlyStore(ctx.home, deps.log);
    this.thinking = clampThinking(row.thinking ?? DEFAULT_THINKING, info?.capability);
    opened.add(this);
  }

  get id(): string {
    return this.row.id;
  }

  get state(): SessionState {
    return this.current;
  }

  get model(): ModelRef {
    return this.row.model;
  }

  get thinkingLevel(): ThinkingLevel {
    return this.thinking;
  }

  get contextUsage(): ContextUsage | undefined {
    return this.usage;
  }

  history(): Promise<ChatTurn[]> {
    this.live();
    return readHistory(this.row, this.ctx, this.deps, this.store);
  }

  async setModel(next: ModelRef): Promise<void> {
    this.live();
    const refused = modelChangeRefusal("claude", next, await this.ctx.models())
      ?? (next.provider === this.row.model.provider ? undefined
        : new Error(`this session's relay token reaches ${this.row.model.provider} only — start a new session for ${next.provider}`));
    if (refused) return this.refuse(refused);
    if (this.child && !this.child.exited) await this.child.wire.setModel(next.id);
    this.info = await this.ctx.modelInfo(next);
    this.thinking = clampThinking(this.thinking, this.info?.capability);
    this.row = { ...this.row, model: next, thinking: this.thinking };
    this.ctx.store.updateSession(this.row.id, { model: next, thinking: this.thinking });
  }

  availableModels(): Promise<ModelRef[]> {
    return this.ctx.models();
  }

  availableThinkingLevels(): ThinkingLevel[] {
    return [...new Set(THINKING_LEVELS.map((level) => clampThinking(level, this.info?.capability)))];
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this.thinking = clampThinking(level, this.info?.capability);
    this.row = { ...this.row, thinking: this.thinking };
    this.ctx.store.updateSession(this.row.id, { thinking: this.thinking });
    const child = this.child;
    if (child && !child.exited) {
      child.wire.applyFlagSettings({ effortLevel: EFFORT[this.thinking] })
        .catch((err: unknown) => this.report(`thinking level ${this.thinking} did not reach Claude Code: ${message(err)}`));
    }
  }

  /** The TTL is fixed when the CLI starts: a change reaches the next process, never the running one. */
  setCacheRetention(retention: "short" | "long"): void {
    this.retention = retention;
  }

  skills(): { name: string; description: string }[] {
    return this.launch.skills.map(({ name, description }) => ({ name, description }));
  }

  async pendingQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    return this.receipts.pendingQueue();
  }

  async pendingSystemInputs(): Promise<SystemInputOrigin[]> {
    return this.receipts.pendingSystemInputs();
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    const queue = this.receipts.clearQueue();
    this.emitQueue();
    return queue;
  }

  rewindToUserTurn(): Promise<void> {
    return this.refuse(rewindRefusal("claude"));
  }

  async prompt(text: string): Promise<void> {
    this.live();
    await this.send({ text: this.expand(text) });
  }

  async steer(text: string): Promise<void> {
    this.live();
    await this.steerInput({ text: this.expand(text) });
  }

  async followUp(text: string): Promise<void> {
    this.live();
    await this.send({ text: this.expand(text) });
  }

  async systemInput(text: string, origin: SystemInputOrigin, mode: "prompt" | "steer" | "followUp" | "append"): Promise<void> {
    this.live();
    if (mode === "append") {
      this.receipts.hold(text, origin);
      this.emit({ type: "system-input", text, origin, at: Date.now() });
      return;
    }
    await (mode === "steer" ? this.steerInput({ text, origin }) : this.send({ text, origin }));
  }

  /** Held through a running turn, sent at its end; otherwise a turn of its own, awaited. */
  private async send(input: Input): Promise<void> {
    if (this.current === "streaming") return this.queueFollowUp(input);
    await (await this.handOver([input])).settled;
  }

  /** Read after the running tool's result and answered in the same turn; with no
   *  turn running it is a prompt. Resolves once handed: a steer cannot be recalled. */
  private async steerInput(input: Input): Promise<void> {
    if (this.current === "idle") await this.send(input);
    else await this.handOver([input], "next");
  }

  async abort(): Promise<void> {
    const child = this.child;
    if (!child || child.exited || this.current === "idle") return;
    const idle = new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    try {
      await child.wire.interrupt();
    } catch (err) {
      this.report(`interrupt failed: ${message(err)}`);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), this.deps.abortDeadlineMs)));
    const timedOut = await Promise.race([idle.then(() => false), late]);
    clearTimeout(timer);
    if (!timedOut) return;
    this.report(`Claude Code did not stop within ${this.deps.abortDeadlineMs} ms of the interrupt — killing it and its tools`);
    this.killTree(child);
    await child.pump;
  }

  subscribe(fn: (e: SessionEventPayload) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.opened.delete(this);
    const child = this.child;
    if (!child) return;
    child.inbox.close();
    this.killTree(child);
    await child.pump;
  }

  // --- inputs ---------------------------------------------------------------

  private expand(text: string): string {
    const expanded = expandSkillCommand(text, this.launch.skills);
    if (expanded.error) this.report(expanded.error);
    return expanded.text;
  }

  private queueFollowUp(input: Input): void {
    this.receipts.followUp(input);
    this.emitQueue();
  }

  /** Rows first, then the message: a crash between leaves an unknown outcome,
   *  never a message without a row. A process that cannot start refuses it. */
  private async handOver(given: Input[], priority?: "next"): Promise<{ settled: Promise<void> }> {
    // Follow-ups an abort left held go first, as Pi drains its queue into the next run.
    const held = priority || this.current !== "idle" ? [] : this.receipts.takeFollowUps();
    if (held.length) this.emitQueue();
    const inputs = [...held, ...given];
    const handed = this.receipts.hand(inputs, { carrySeeds: true });
    let child: Child;
    try {
      child = await this.ensureChild();
    } catch (err) {
      this.receipts.refuse(handed.inputId, message(err));
      this.emit({ type: "error", message: message(err) });
      throw err;
    }
    const settled = new Promise<void>((settle) => this.waiting.set(handed.inputId, { settle, at: Date.now() }));
    if (this.current === "idle") {
      this.setState("streaming");
      this.emit({ type: "turn-start" });
    }
    child.inbox.push({
      type: "user",
      message: { role: "user", content: handed.text },
      parent_tool_use_id: null,
      uuid: handed.inputId as UUID,
      ...(priority ? { priority } : {}),
      // Pier's own text: a leading `/` in a callback is no slash command.
      ...(inputs.every((input) => input.origin) ? { client_composed: true as const } : {}),
    });
    return { settled };
  }

  /** Every follow-up held through the turn, as one message; false when none was. */
  private flushFollowUps(): boolean {
    const batch = this.receipts.takeFollowUps();
    if (!batch.length) return false;
    this.emitQueue();
    this.handOver(batch).catch((err: unknown) => this.deps.log.warn(`session ${this.id}: follow-ups refused (reported on the stream): ${message(err)}`));
    return true;
  }

  // --- the process ----------------------------------------------------------

  private ensureChild(): Promise<Child> {
    if (this.child && !this.child.exited) return Promise.resolve(this.child);
    this.starting ??= this.start().finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async start(): Promise<Child> {
    const binary = await this.ctx.binary();
    if (!binary && !this.deps.bundled()) throw new Error(noBinary());
    const nativeId = this.row.nativeId ?? this.row.id;
    // A row with no transcript yet (no message reached the CLI) opens fresh under its own id.
    const resume = await this.deps.getSessionInfo(nativeId, { dir: this.row.cwd, sessionStore: this.store }) !== undefined;
    const model = this.row.model;
    const { token, url } = await this.ctx.relay.mint(model.provider);
    const cheap = this.ctx.cheapModel(model.provider);
    const env = this.ctx.env({
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_AUTH_TOKEN: token,
      PIER_SESSION_ID: this.row.id,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: cheap?.id ?? model.id,
      ...(this.launch.compactAt !== undefined ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(this.launch.compactAt + COMPACT_MARGIN) } : {}),
      ...(this.retention === "long" ? { ENABLE_PROMPT_CACHING_1H: "1" } : {}),
    });
    const child: Partial<Child> & Pick<Child, "inbox" | "token" | "exited" | "stderr"> = { inbox: new Inbox(), token, exited: false, stderr: [] };
    const options: Options = {
      cwd: this.row.cwd,
      model: model.id,
      ...(binary ? { pathToClaudeCodeExecutable: binary.path } : {}),
      spawnClaudeCodeProcess: (spawned) => this.spawnProcess(child, spawned.command, spawned.args, { cwd: spawned.cwd, env: spawned.env, signal: spawned.signal }),
      env,
      systemPrompt: { type: "preset", preset: "claude_code", append: this.row.prompt?.text ?? "" },
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      disallowedTools: DISALLOWED_TOOLS,
      thinking: { type: "adaptive", display: "summarized" },
      effort: EFFORT[this.thinking],
      // Over stdin, not argv, where any user of the machine could read them.
      settings: { attribution: false },
      settingsDelivery: "initialize",
      includePartialMessages: true,
      extraArgs: { "replay-user-messages": null },
      ...(resume ? { resume: nativeId } : { sessionId: nativeId }),
    };
    try {
      child.wire = this.deps.query({ prompt: child.inbox, options });
    } catch (err) {
      this.ctx.relay.revoke(token);
      throw err;
    }
    if (!this.row.nativeId) {
      this.ctx.store.updateSession(this.row.id, { nativeId });
      this.row = { ...this.row, nativeId };
    }
    const live = child as Child;
    live.pump = this.pump(live);
    this.child = live;
    this.deps.log.info(`session ${this.id}: claude ${resume ? "resumed" : "started"} on ${model.provider}/${model.id}`);
    return live;
  }

  private spawnProcess(child: Partial<Child> & Pick<Child, "token" | "stderr" | "exited">, command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) {
    const proc = this.deps.spawn(command, args, options);
    if (!proc.stdin || !proc.stdout) throw new Error(`claude ${command} started without pipes`);
    child.pid = proc.pid;
    proc.stderr?.setEncoding("utf8").on("data", (data: string) => {
      for (const line of data.split("\n")) {
        if (!line.trim()) continue;
        child.stderr.push(line.split(child.token).join("<token>"));
        if (child.stderr.length > STDERR_TAIL) child.stderr.shift();
      }
    });
    proc.once("exit", () => this.exited(child));
    return proc as ChildProcess & { stdin: Writable; stdout: Readable };
  }

  /** Its token dies with it, once: the process's exit and its stream's end both say so. */
  private exited(child: Pick<Child, "exited" | "token">): void {
    if (child.exited) return;
    child.exited = true;
    this.ctx.relay.revoke(child.token);
  }

  /** The CLI first, so it starts nothing more; its tree was read before it died. */
  private killTree(child: Child): void {
    if (child.pid === undefined) return;
    let tree: number[] = [];
    try {
      tree = this.deps.descendants(child.pid);
    } catch (err) {
      this.report(`could not read the processes under claude ${child.pid}; its tools may outlive it: ${message(err)}`);
    }
    for (const pid of [child.pid, ...tree]) {
      try {
        this.deps.kill(pid, "SIGKILL");
      } catch (err) {
        // ESRCH: it ended on its own between the read and the kill.
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") this.report(`could not kill ${pid} under claude ${child.pid}: ${message(err)}`);
      }
    }
  }

  private async pump(child: Child): Promise<void> {
    let failure: string | undefined;
    try {
      for await (const m of child.wire) {
        this.work = this.work.then(() => this.handle(child, m as unknown as Loose))
          .catch((err: unknown) => this.report(`a Claude Code message could not be handled: ${message(err)}`));
      }
    } catch (err) {
      failure = message(err);
    }
    this.exited(child);
    await this.work;
    if (this.child === child) this.child = undefined;
    this.ended(child, failure);
  }

  /** The process is gone: whatever it held has an unknown outcome and is never re-sent. */
  private ended(child: Child, failure: string | undefined): void {
    const lost = [...this.waiting.keys()];
    const stderr = child.stderr.length ? `; stderr: ${child.stderr.join(" | ")}` : "";
    if (!lost.length && !this.turn) {
      if (failure && !this.disposed) this.report(`Claude Code exited: ${failure}${stderr}`);
      else this.deps.log.info(`session ${this.id}: claude exited`);
      return;
    }
    const reason = `Claude Code exited mid-turn (${failure ?? "its stream ended"}${stderr}); ` +
      `${lost.length} input${lost.length === 1 ? "" : "s"} in flight ha${lost.length === 1 ? "s" : "ve"} an unknown outcome and ${lost.length === 1 ? "is" : "are"} not re-sent`;
    for (const id of lost) this.receipts.lost(id);
    this.turn = undefined;
    this.emit({ type: "turn-end", text: "", error: reason });
    this.report(reason);
    for (const id of lost) this.waiting.get(id)?.settle();
    this.waiting.clear();
    this.toIdle();
  }

  // --- translation ----------------------------------------------------------

  private async handle(child: Child, m: Loose): Promise<void> {
    if (m.parent_tool_use_id) return; // a subagent's, and Agent is disallowed
    switch (m.type) {
      case "stream_event":
        return this.streamEvent(m.event as Loose);
      case "assistant":
        return this.assistant(m);
      case "user":
        return m.isReplay === true ? this.echo(String(m.uuid)) : this.toolResults(m);
      case "result":
        return this.finish(child, m);
      case "system":
        return this.system(m);
      default:
        return;
    }
  }

  private open(): LiveTurn {
    if (!this.turn) {
      this.turn = { groups: [] };
      // A turn nobody asked for (a background task's notification) still opens on the stream.
      if (this.current === "idle") {
        this.setState("streaming");
        this.emit({ type: "turn-start" });
      }
    }
    return this.turn;
  }

  private streamEvent(e: Loose): void {
    this.open();
    const delta = (e.delta ?? {}) as Loose;
    if (e.type === "message_start") this.emit({ type: "text-start" });
    else if (delta.type === "text_delta" && delta.text) this.emit({ type: "text-delta", text: String(delta.text) });
    else if (delta.type === "thinking_delta" && delta.thinking) this.emit({ type: "thinking-delta", text: String(delta.thinking) });
  }

  private assistant(m: Loose): void {
    const turn = this.open();
    this.retrying = false;
    const msg = (m.message ?? {}) as Loose;
    let group = turn.groups.at(-1);
    if (!group || group.id !== msg.id) turn.groups.push(group = { id: msg.id, text: "", tools: false });
    if (typeof m.error === "string") turn.error = `model request failed: ${m.error}`;
    for (const block of blocksOf(m)) {
      if (block.type === "text" && block.text) group.text += block.text;
      else if (block.type === "tool_use") {
        group.tools = true;
        this.emit({ type: "tool-start", toolCallId: block.id ?? "", toolName: block.name ?? "", args: block.input });
      }
    }
  }

  private toolResults(m: Loose): void {
    for (const block of blocksOf(m)) {
      if (block.type !== "tool_result") continue;
      this.emit({ type: "tool-end", toolCallId: block.tool_use_id ?? "", isError: block.is_error ?? false, output: resultText(block.content) });
    }
  }

  /** The input entered the model's context: confirmed, shown as the inputs it carried. */
  private echo(uuid: string): void {
    if (!this.waiting.has(uuid)) return; // the CLI's own rows (a local command's output) are no input of Pier's
    this.receipts.confirm(uuid);
    this.open();
    this.emit({ type: "turn-start" });
    for (const row of this.ctx.store.batch(this.row.id, uuid)) {
      this.emit(row.origin
        ? { type: "system-input", text: row.text, origin: row.origin, at: row.at }
        : { type: "user-message", text: row.text });
    }
  }

  private system(m: Loose): void {
    if (m.subtype === "compact_boundary") {
      const meta = (m.compact_metadata ?? {}) as Loose;
      const before = Number(meta.pre_tokens);
      if (this.usage) this.usage = { ...this.usage, tokens: null };
      this.emit({ type: "context-compacted", before, after: typeof meta.post_tokens === "number" ? meta.post_tokens : before });
    } else if (m.subtype === "status" && m.compact_result === "failed") {
      this.report(`compaction failed: ${String(m.compact_error ?? "no reason given")}`);
    } else if (m.subtype === "api_retry" && !this.retrying) {
      // The CLI's backoff is otherwise silent: a slow retry reads as a hung reply.
      this.retrying = true;
      this.report(`model request failed (${String(m.error_status ?? m.error ?? "unknown error")}) — retrying`);
    }
  }

  /** A `result` ends the turn and settles the inputs it names; one that names
   *  none (a background task's notification) is a turn of its own. */
  private async finish(child: Child, m: Loose): Promise<void> {
    const turn = this.open();
    this.turn = undefined;
    const ids = (Array.isArray(m.user_message_uuids) ? m.user_message_uuids as string[] : []).filter((id) => this.waiting.has(id));
    const tokens = await this.readUsage(child);
    const final = turn.groups.at(-1);
    const answered = final && !final.tools ? final.text : "";
    const earlier = turn.groups.slice(0, final && !final.tools ? -1 : undefined).map((g) => g.text).filter(Boolean).join("\n");
    const aborted = typeof m.terminal_reason === "string" && m.terminal_reason.startsWith("aborted");
    const failure = turn.error ?? (m.is_error === true && !aborted
      ? (Array.isArray(m.errors) && m.errors.length ? (m.errors as string[]).join("; ") : String(m.result ?? m.subtype))
      : undefined);
    const partial = aborted || m.stop_reason === "max_tokens";
    const now = Date.now();
    const started = Math.min(now, ...ids.map((id) => this.waiting.get(id)!.at));
    this.emit({
      type: "turn-end",
      text: answered,
      ...(tokens !== undefined ? { meta: { completedAt: now, durationMs: now - started, tokens } } : {}),
      ...(failure ? { error: failure } : {}),
      ...(earlier ? { earlier } : {}),
      ...(partial ? { partial: true as const } : {}),
    });
    if (failure) this.report(failure);
    for (const id of ids) {
      this.receipts.settle(id, tokens);
      this.waiting.get(id)!.settle();
      this.waiting.delete(id);
    }
    if (!failure && answered) this.autoTitle(answered);
    // Stopped: what was queued behind the turn waits for the next prompt, recallable meanwhile.
    if (!this.waiting.size && (aborted || !this.flushFollowUps())) this.toIdle();
  }

  /** The last request's total, as Claude Code counts it; undefined when it cannot say. */
  private async readUsage(child: Child): Promise<number | undefined> {
    try {
      const u = await child.wire.getContextUsage({ detail: "summary" });
      // With a compaction window set, the CLI reports it as the model's window too.
      this.usage = { tokens: u.totalTokens, contextWindow: this.info?.contextWindow ?? u.rawMaxTokens, compactAt: u.autoCompactThreshold ?? u.maxTokens };
      return u.totalTokens;
    } catch (err) {
      this.report(`context usage unavailable: ${message(err)}`);
      return undefined;
    }
  }

  private autoTitle(reply: string): void {
    if (this.titleDecided) return;
    const suggest = this.ctx.suggestTitle();
    if (!suggest) return; // off is not decided: switched on later, the next turn still counts
    this.titleDecided = true;
    if (this.row.title || this.row.name) return;
    const typed = this.ctx.store.inputs(this.row.id, ["settled"]).filter((row) => !row.origin);
    if (typed.length !== 1) return;
    suggest(typed[0]!.text, reply).then(
      (title) => {
        if (this.disposed) return;
        this.row = { ...this.row, title };
        this.ctx.store.updateSession(this.row.id, { title });
        this.emit({ type: "renamed", title });
      },
      (err: unknown) => this.report(`session title: ${message(err)} — the first message stays the title`),
    );
  }

  // --- plumbing -------------------------------------------------------------

  private live(): void {
    if (this.disposed) throw new Error(`session ${this.id} is closed`);
  }

  private setState(state: SessionState): void {
    this.current = state;
    this.emit({ type: "state", state });
  }

  private toIdle(): void {
    if (this.current !== "idle") this.setState("idle");
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  private emitQueue(): void {
    this.emit({ type: "queue-state", ...this.receipts.pendingQueue() });
  }

  private emit(e: SessionEventPayload): void {
    for (const fn of this.listeners) fn(e);
  }

  /** Every failure reaches the stream, not only the log. */
  private report(text: string): void {
    this.deps.log.warn(`session ${this.id}: ${text}`);
    this.emit({ type: "error", message: text });
  }

  private refuse(err: Error): Promise<never> {
    this.emit({ type: "error", message: err.message });
    return Promise.reject(err);
  }
}

const noBinary = (): string =>
  `claude is not on the service's PATH and the Agent SDK's bundled binary for ${process.platform}-${process.arch} is not installed` +
  " (an install with --omit=optional skips it)";

async function readHistory(row: RuntimeSessionRow, ctx: RuntimeContext, deps: ClaudeDeps, store: SessionStore): Promise<ChatTurn[]> {
  const messages = await deps.getSessionMessages(row.nativeId ?? row.id, { dir: row.cwd, sessionStore: store });
  return mergeHistory(toRuntimeTurns(messages), ctx.store.inputs(row.id));
}

export function claudeAdapter(ctx: RuntimeContext, overrides: Partial<ClaudeDeps> = {}): RuntimeAdapter {
  const deps: ClaudeDeps = {
    query: (params) => query(params),
    getSessionMessages,
    getSessionInfo,
    spawn: (command, args, options) => spawnChild(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }),
    descendants: procDescendants,
    kill: (pid, signal) => process.kill(pid, signal),
    bundled: bundledBinary,
    newId: () => crypto.randomUUID(),
    log: logger("claude"),
    abortDeadlineMs: 5_000,
    ...overrides,
  };
  const opened = new Set<ClaudeSession>();
  const open = async (row: RuntimeSessionRow, launch: AdapterLaunch): Promise<AgentSession> => {
    const { model } = row;
    if (!model) throw new Error(`claude session ${row.id} has no model`);
    // Refused at open, not at the first message: a session that can never run is not created.
    if (!await ctx.binary() && !deps.bundled()) throw new Error(noBinary());
    return new ClaudeSession({ ...row, model }, launch, ctx, deps, await ctx.modelInfo(model), opened);
  };
  return {
    create: open,
    resume: open,
    readHistory: (row) => readHistory(row, ctx, deps, readOnlyStore(ctx.home, deps.log)),
    disposeAll: async () => {
      await Promise.all([...opened].map((session) => session.dispose()));
    },
  };
}

export const adapter = (ctx: RuntimeContext): RuntimeAdapter => claudeAdapter(ctx);

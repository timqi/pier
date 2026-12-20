// Codex behind `AgentSession`: one thread per session on the instance's
// app-server, each input's receipt in `runtime_inputs`, and Codex's items
// translated into Pier's event stream live and into turns on replay
// (docs/plans/43-runtime-swap.md §Inputs, receipts, queue; §History and events).

import {
  capStepOutput,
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
import { logger } from "../log.js";
import {
  AppServer, isObj, readItem, readThreadId, readTokenUsage, readTurn, readTurnId, readTurnsPage, RpcError, spawnAppServer,
  startAppServer, type Item, type Obj, type Spawn, type ThreadOwner, type Turn,
} from "./codex-wire.js";
import { retryNotice, unsay } from "./events.js";
import { expandSkillCommand } from "./prompt.js";
import { mergeHistory, Receipts, type Handed, type Input, type RuntimeTurn } from "./receipts.js";
import type { RuntimeSessionRow } from "./runtime-store.js";
import { clampThinking, modelChangeRefusal, rewindRefusal, type AdapterLaunch, type RuntimeAdapter, type RuntimeContext } from "./runtimes.js";
import { AutoTitle, titledRow } from "./title.js";
import type { ModelCapability } from "./types.js";

const log = logger("codex");

/** How long `abort()` waits for the interrupted turn's `turn/completed`. */
const ABORT_WAIT_MS = 10_000;
/** Ended turns kept for an `item/completed` that arrives after them. */
const RECENT_TURNS = 8;
/** The two messages a steer gets when the turn it named is over (shapes.md). */
const STEER_RACE = /no active turn|expected active turn id/;

// ---- Items → Pier --------------------------------------------------------------

type ToolItem = Exclude<Item, { type: "userMessage" | "agentMessage" | "reasoning" | "contextCompaction" }>;

const isTool = (item: Item): item is ToolItem =>
  item.type === "commandExecution" || item.type === "fileChange" || item.type === "other";

/** `bash` for a command, as Pi names its shell tool, so a surface reads one vocabulary. */
function toolStart(item: ToolItem): { toolName: string; args: unknown } {
  if (item.type === "commandExecution") return { toolName: "bash", args: { command: item.command } };
  if (item.type === "fileChange") return { toolName: "apply_patch", args: { paths: item.paths } };
  const { id: _id, type: _type, ...args } = item.raw;
  return { toolName: item.kind, args };
}

function toolEnd(item: ToolItem): { isError: boolean; output: string; done: boolean } {
  if (item.type === "commandExecution") {
    return {
      isError: item.status !== "completed" || (item.exitCode ?? 0) !== 0,
      output: item.output ?? (item.status === "declined" ? "declined" : ""),
      done: item.status !== "inProgress",
    };
  }
  const status = item.status ?? "completed";
  return { isError: status === "failed" || status === "declined", output: item.type === "fileChange" ? item.diff : "", done: status !== "inProgress" };
}

type AgentItem = Extract<Item, { type: "agentMessage" }>;

/** The turn's answer: its last final answer that is not an ask-the-user
 *  message (`delivery: "async"`, which carries `final_answer` while the turn
 *  goes on), else a closing message no tool followed. `<say>` tags are
 *  dropped from both, as Pi drops them (events.ts `unsay`). */
function answerOf(items: readonly Item[]): { final?: AgentItem; text: string; earlier: string[] } {
  const messages = items.filter((i): i is AgentItem => i.type === "agentMessage");
  let final = messages.filter((m) => m.phase === "final_answer" && m.delivery !== "async").at(-1);
  const last = items.filter((i) => i.type === "agentMessage" || isTool(i)).at(-1);
  if (!final && last?.type === "agentMessage" && last.delivery !== "async") final = last;
  return {
    ...(final ? { final } : {}),
    text: unsay(final?.text ?? ""),
    earlier: messages.filter((m) => m !== final && m.text).map((m) => unsay(m.text)),
  };
}

/** The read API's turns as Pier's, one family with the live stream: a user
 *  message carries the input id Pier sent it with; a turn's work becomes the
 *  steps of its answer. */
export function toRuntimeTurns(turns: readonly Turn[]): RuntimeTurn[] {
  const out: RuntimeTurn[] = [];
  for (const turn of turns) {
    const { final, text } = answerOf(turn.items);
    let steps: ActivityStep[] = [];
    const reply = (text: string, extra: Partial<ChatTurn> = {}): void => {
      out.push({ turn: { role: "assistant", text, ...(steps.length ? { steps } : {}), ...extra } });
      steps = [];
    };
    for (const item of turn.items) {
      if (item.type === "userMessage") {
        out.push({
          turn: { role: "user", text: item.text, ...(item.startedAtMs !== undefined ? { at: item.startedAtMs } : {}) },
          ...(item.clientId ? { inputId: item.clientId } : {}),
        });
      } else if (item.type === "agentMessage") {
        if (item === final || !item.text) continue;
        if (item.delivery === "async") reply(unsay(item.text));
        else steps.push({ kind: "progress", text: unsay(item.text) });
      } else if (item.type === "reasoning") {
        if (item.text) steps.push({ kind: "thinking", text: item.text });
      } else if (isTool(item)) {
        const { isError, output, done } = toolEnd(item);
        steps.push({ kind: "tool", id: item.id, ...toolStart(item), output: capStepOutput(output), isError, ...(done ? { done } : {}) });
      }
    }
    if (turn.status === "failed") reply(text, { error: turn.error?.message ?? "the codex turn failed" });
    else if (final) reply(text);
    else if (steps.length) reply("");
  }
  return out;
}

// ---- One turn in flight --------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface LiveTurn {
  id?: string;
  /** Resolves with the turn id; rejects when the turn ends before it is known. */
  ready: Deferred<string>;
  /** Input ids this turn carries: its opening message and accepted steers. */
  inputs: string[];
  startedAt: number;
  /** Completed items by id: a late one replaces its earlier state. */
  items: Map<string, Item>;
  /** Text emitted per agentMessage or reasoning item. */
  streamed: Map<string, string>;
  tokens?: number;
  error?: string;
  retrying?: boolean;
  aborted?: boolean;
  /** Aborted by a dispose: a turn not yet sent is refused as closed. */
  disposing?: boolean;
  ended?: boolean;
  done: Deferred<void>;
}

function newTurn(): LiveTurn {
  const turn: LiveTurn = { ready: deferred(), inputs: [], startedAt: Date.now(), items: new Map(), streamed: new Map(), done: deferred() };
  // Nobody may be waiting for the id of a turn that never got one.
  turn.ready.promise.catch(() => {});
  return turn;
}

const textInput = (text: string): Obj[] => [{ type: "text", text, text_elements: [] }];

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ---- The session ---------------------------------------------------------------

export class CodexSession implements AgentSession {
  private readonly receipts: Receipts;
  private readonly listeners = new Set<(e: SessionEventPayload) => void>();
  /** The app-server the thread is loaded on; a new one needs `thread/resume`. */
  private server?: AppServer;
  private threadId?: string;
  private opening?: Promise<{ server: AppServer; threadId: string }>;
  private turn?: LiveTurn;
  private readonly recent = new Map<string, LiveTurn>();
  /** Input ids this process handed: their echo opens a turn on the stream. */
  private readonly handedHere = new Set<string>();
  /** Waiting for the turn their held follow-up will open. */
  private heldWaiters: (() => void)[] = [];
  private usage?: { tokens: number | null; window: number };
  private compaction?: { before: number | null; after?: number };
  private thinking: ThinkingLevel;
  private capability?: ModelCapability;
  private readonly title: AutoTitle;
  private longCacheAsked = false;
  /** Said once per session: task runs ask for the long cache after every run. */
  private longCacheSaid = false;
  private disposed = false;
  private readonly owner: ThreadOwner = {
    notify: (method, params) => this.notify(method, params),
    declined: (method) => this.emit({ type: "error", message: `codex asked for ${method}; Pier declined it — approvals are off on a Pier session` }),
  };

  constructor(
    private readonly runtime: CodexRuntime,
    private readonly ctx: RuntimeContext,
    private row: RuntimeSessionRow,
    private readonly launch: AdapterLaunch,
    now?: () => number,
    newId?: () => string,
  ) {
    this.receipts = new Receipts(ctx.store, row.id, now, newId);
    this.thinking = clampThinking(row.thinking ?? "medium");
    this.title = new AutoTitle(() => ctx.suggestTitle());
  }

  get id(): string {
    return this.row.id;
  }

  get state(): SessionState {
    return this.turn ? "streaming" : "idle";
  }

  get model(): ModelRef | undefined {
    return this.row.model;
  }

  get thinkingLevel(): ThinkingLevel {
    return this.thinking;
  }

  /** `tokens` is the last request's total; `compactAt` is the cap Pier set, else the window. */
  get contextUsage(): ContextUsage | undefined {
    if (!this.usage) return undefined;
    return { tokens: this.usage.tokens, contextWindow: this.usage.window, compactAt: this.launch.compactAt ?? this.usage.window };
  }

  /** The thread loaded on the running app-server; opened or reopened on demand. */
  async open(): Promise<{ server: AppServer; threadId: string }> {
    if (this.disposed) throw new Error(`session ${this.id} is closed`);
    const server = await this.runtime.server();
    if (this.server === server && this.threadId) return { server, threadId: this.threadId };
    this.opening ??= this.openOn(server).finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private async openOn(server: AppServer): Promise<{ server: AppServer; threadId: string }> {
    const model = this.row.model;
    if (!model) throw new Error(`codex session ${this.id} has no model`);
    const info = await this.ctx.modelInfo(model);
    this.capability = info?.capability;
    this.thinking = clampThinking(this.thinking, this.capability);
    const config: Obj = {
      // Not persisted by Codex: a resume without it runs commands with the variable empty.
      "shell_environment_policy.set.PIER_SESSION_ID": this.id,
      ...(this.launch.compactAt !== undefined ? { model_auto_compact_token_limit: this.launch.compactAt } : {}),
      // Codex's own idea of a model's window is not the catalog's.
      ...(info?.contextWindow !== undefined ? { model_context_window: info.contextWindow } : {}),
    };
    const params: Obj = {
      model: model.id,
      modelProvider: server.providerName(model.provider),
      cwd: this.row.cwd,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      ...(this.row.prompt ? { developerInstructions: this.row.prompt.text } : {}),
      config,
    };
    // A thread is on disk only from its first turn: a row with none settled starts over.
    const settled = this.ctx.store.inputs(this.id, ["settled"]).length > 0;
    const resume = settled ? this.row.nativeId : null;
    const method = resume ? "thread/resume" : "thread/start";
    // A resume's first notifications (the stored token usage) can beat its answer.
    if (resume) server.own(resume, this.owner);
    let threadId: string | undefined;
    try {
      threadId = readThreadId(await server.request(method, resume ? { ...params, threadId: resume, excludeTurns: true } : params));
      if (!threadId) throw new Error(`codex ${method} answered without a thread id`);
    } catch (err) {
      if (resume) server.disown(resume, this.owner);
      throw err;
    }
    if (this.disposed) {
      if (resume) server.disown(resume, this.owner);
      throw new Error(`session ${this.id} was closed while codex opened its thread`);
    }
    if (!resume) {
      this.ctx.store.updateSession(this.id, { nativeId: threadId });
      this.row = { ...this.row, nativeId: threadId };
    }
    server.own(threadId, this.owner);
    server.onExit((reason) => this.lost(server, reason));
    this.server = server;
    this.threadId = threadId;
    log.info(`session ${this.id}: ${method} ${threadId}`);
    return { server, threadId };
  }

  history(): Promise<ChatTurn[]> {
    return this.runtime.readHistory(this.ctx.store.getSession(this.id) ?? this.row);
  }

  async setModel(model: ModelRef): Promise<void> {
    const current = this.row.model;
    if (current && current.provider === model.provider && current.id === model.id) return;
    throw modelChangeRefusal("codex", model, await this.ctx.models())
      ?? new Error("a codex session keeps the model it started with — start a new session for another");
  }

  availableModels(): Promise<ModelRef[]> {
    return this.ctx.models();
  }

  availableThinkingLevels(): ThinkingLevel[] {
    return THINKING_LEVELS.filter((level) => clampThinking(level, this.capability) === level);
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this.thinking = clampThinking(level, this.capability);
    this.ctx.store.updateSession(this.id, { thinking: this.thinking });
  }

  /** Codex has no cache-TTL switch: the provider caches briefly on its own,
   *  which is what `short` asks; a request for the long cache is said at the next turn. */
  setCacheRetention(retention: "short" | "long"): void {
    this.longCacheAsked = retention === "long";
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
    this.releaseHeldWaiters();
    this.emitQueue();
    return queue;
  }

  rewindToUserTurn(): Promise<void> {
    return Promise.reject(rewindRefusal("codex"));
  }

  async prompt(text: string): Promise<void> {
    this.live();
    await this.deliver({ text: this.expand(text) }, "prompt");
  }

  async steer(text: string): Promise<void> {
    this.live();
    await this.deliver({ text: this.expand(text) }, "steer");
  }

  async followUp(text: string): Promise<void> {
    this.live();
    await this.deliver({ text: this.expand(text) }, "followUp");
  }

  async systemInput(text: string, origin: SystemInputOrigin, mode: "prompt" | "steer" | "followUp" | "append"): Promise<void> {
    this.live();
    if (mode !== "append") return this.deliver({ text, origin }, mode);
    // A chat command's answer never reaches the model; a seed rides in front of the next prompt.
    if (origin.kind === "chat-command") this.receipts.show(text, origin);
    else this.receipts.hold(text, origin);
    this.emit({ type: "system-input", text, origin, at: Date.now() });
  }

  async abort(): Promise<void> {
    const turn = this.turn;
    if (!turn) return this.cleanTerminals();
    turn.aborted = true;
    let turnId: string;
    try {
      turnId = await turn.ready.promise;
    } catch {
      return; // it ended before it began
    }
    const server = this.server;
    if (!server || !this.threadId) return;
    try {
      await server.request("turn/interrupt", { threadId: this.threadId, turnId: turn.id ?? turnId });
    } catch (err) {
      if (!(err instanceof RpcError)) this.emit({ type: "error", message: `codex turn/interrupt: ${message(err)}` });
      else log.info(`session ${this.id}: turn/interrupt: ${err.message}`);
    }
    // An interrupt leaves the turn's command running.
    await this.cleanTerminals();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([turn.done.promise, new Promise((resolve) => { timer = setTimeout(resolve, this.runtime.abortWaitMs); })]);
    clearTimeout(timer);
  }

  subscribe(fn: (e: SessionEventPayload) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    if (this.turn) this.turn.disposing = true;
    if (this.turn && this.server?.ended === undefined) await this.abort();
    else await this.cleanTerminals();
    this.disposed = true;
    if (this.server && this.threadId) this.server.disown(this.threadId, this.owner);
    this.runtime.forget(this);
  }

  // ---- Inputs ----

  private live(): void {
    if (this.disposed) throw new Error(`session ${this.id} is closed`);
  }

  private expand(text: string): string {
    const expanded = expandSkillCommand(text, this.launch.skills);
    if (expanded.error) this.emit({ type: "error", message: expanded.error });
    return expanded.text;
  }

  /** Idle, every mode opens a turn and resolves when it settles. Streaming, a
   *  steer joins the turn, a follow-up waits for its end — as does a prompt,
   *  which resolves only when the turn carrying it settles. */
  private async deliver(input: Input, mode: "prompt" | "steer" | "followUp"): Promise<void> {
    const turn = this.turn;
    if (this.longCacheAsked && !this.longCacheSaid) {
      this.longCacheSaid = true;
      this.emit({ type: "error", message: "codex has no cache-TTL switch: the 1h prompt cache asked for is not available, the provider's own caching applies" });
    }
    if (!turn) return this.run(this.receipts.hand([input], { carrySeeds: true }));
    if (mode === "steer") return this.steerInto(turn, this.receipts.hand([input]));
    this.receipts.followUp(input);
    this.emitQueue();
    if (mode === "prompt") await new Promise<void>((resolve) => this.heldWaiters.push(resolve));
  }

  /** Opens a turn for one handed message and resolves when it settles; a
   *  refusal before the turn rejects, an unknown outcome resolves with the
   *  error on the stream and is never re-sent. */
  private async run(handed: Handed, waiters: (() => void)[] = []): Promise<void> {
    const turn = newTurn();
    turn.inputs.push(handed.inputId);
    this.turn = turn;
    this.handedHere.add(handed.inputId);
    void turn.done.promise.then(() => waiters.forEach((w) => w()));
    this.emit({ type: "state", state: "streaming" });
    let opened: { server: AppServer; threadId: string };
    try {
      opened = await this.open();
      // A dispose waits on this turn's abort, which waits here: neither may send it.
      if (this.disposed || turn.disposing) throw new Error(`session ${this.id} was closed before codex started the turn; the message was not sent`);
    } catch (err) {
      this.refuse(turn, handed.inputId, err);
      throw err;
    }
    if (turn.aborted) {
      const reason = "stopped before codex started the turn; the message was not sent";
      this.refuse(turn, handed.inputId, new Error(reason));
      this.emit({ type: "error", message: reason });
      return;
    }
    try {
      const result = await opened.server.request("turn/start", {
        threadId: opened.threadId,
        clientUserMessageId: handed.inputId,
        input: textInput(handed.text),
        effort: await this.effort(),
      });
      const turnId = readTurnId(result);
      if (!turnId) throw new Error("codex turn/start answered without a turn id");
      this.adopt(turn, turnId);
    } catch (err) {
      if (err instanceof RpcError) {
        this.refuse(turn, handed.inputId, err);
        throw err;
      }
      this.receipts.lost(handed.inputId);
      this.fail(turn, `codex turn/start: ${message(err)} — whether the message arrived is unknown; it is not sent again`);
    }
    await turn.done.promise;
  }

  private async effort(): Promise<ThinkingLevel> {
    return this.row.model ? this.ctx.clampThinking(this.row.model, this.thinking) : this.thinking;
  }

  /** `turn/steer` into the running turn. Lost to the turn's end, the same
   *  message is sent as a prompt under the same id, or into the turn that
   *  replaced it. */
  private async steerInto(turn: LiveTurn, handed: Handed, retried = false): Promise<void> {
    this.handedHere.add(handed.inputId);
    let turnId: string | undefined;
    try {
      turnId = await turn.ready.promise;
    } catch {
      turnId = undefined;
    }
    try {
      if (!turnId || !this.server || !this.threadId) throw new RpcError("turn/steer", -32600, "no active turn to steer");
      await this.server.request("turn/steer", { threadId: this.threadId, expectedTurnId: turn.id ?? turnId, clientUserMessageId: handed.inputId, input: textInput(handed.text) });
    } catch (err) {
      if (err instanceof RpcError && STEER_RACE.test(err.message) && !retried) {
        log.info(`session ${this.id}: steer lost to the turn's end (${err.message}); sent on`);
        if (this.turn) return this.steerInto(this.turn, handed, true);
        void this.run(handed).catch((runErr: unknown) => log.warn(`session ${this.id}: a steer sent as a prompt was refused`, runErr));
        return;
      }
      if (err instanceof RpcError) {
        this.receipts.refuse(handed.inputId, err.message);
        throw err;
      }
      this.receipts.lost(handed.inputId);
      this.emit({ type: "error", message: `codex turn/steer: ${message(err)} — whether the steer arrived is unknown; it is not sent again` });
      return;
    }
    // Accepted into a turn that already ended: it settles with that turn.
    if (turn.ended) this.receipts.settle(handed.inputId, turn.tokens);
    else turn.inputs.push(handed.inputId);
  }

  private releaseHeldWaiters(): void {
    const waiters = this.heldWaiters;
    this.heldWaiters = [];
    waiters.forEach((w) => w());
  }

  // ---- The stream ----

  private emit(payload: SessionEventPayload): void {
    for (const fn of this.listeners) {
      try {
        fn(payload);
      } catch (err) {
        log.error(`session ${this.id}: a listener threw on ${payload.type}`, err);
      }
    }
  }

  private emitQueue(): void {
    this.emit({ type: "queue-state", ...this.receipts.pendingQueue() });
  }

  private adopt(turn: LiveTurn, turnId: string): void {
    if (turn.id) return;
    turn.id = turnId;
    turn.ready.resolve(turnId);
  }

  private turnFor(turnId: string | undefined, method?: string): LiveTurn | undefined {
    if (!turnId) return this.turn;
    if (this.turn?.id === turnId) return this.turn;
    const recent = this.recent.get(turnId);
    if (recent) return recent;
    if (method !== "turn/started") return undefined;
    // A thread runs one turn at a time, so a turn starting while ours is live
    // is ours: its `turn/started` may beat the `turn/start` answer.
    if (this.turn) {
      if (this.turn.id) log.info(`session ${this.id}: turn ${this.turn.id} runs as ${turnId}`);
      this.turn.id = turnId;
      this.turn.ready.resolve(turnId);
      return this.turn;
    }
    // One Pier did not start is still a turn on the stream, never an answer to an input.
    log.warn(`session ${this.id}: codex started turn ${turnId} on its own`);
    const turn = newTurn();
    this.adopt(turn, turnId);
    this.turn = turn;
    this.emit({ type: "state", state: "streaming" });
    this.emit({ type: "turn-start" });
    return turn;
  }

  private notify(method: string, params: Obj): void {
    const turnId = typeof params.turnId === "string" ? params.turnId : isObj(params.turn) && typeof params.turn.id === "string" ? params.turn.id : undefined;
    if (method === "thread/tokenUsage/updated") return this.tokenUsage(params, turnId);
    const turn = this.turnFor(turnId, method);
    if (!turn && !turnId) {
      log.debug(`session ${this.id}: codex ${method} between turns not read`);
      return;
    }
    if (!turn) {
      log.warn(`session ${this.id}: codex ${method} for turn ${String(turnId)}, which is not this session's; dropped`);
      return;
    }
    switch (method) {
      case "turn/started":
        return;
      case "item/started":
      case "item/completed": {
        const item = readItem(params.item);
        if (!item) {
          log.warn(`session ${this.id}: codex ${method} with an item Pier does not read; dropped: ${JSON.stringify(params.item).slice(0, 200)}`);
          return;
        }
        return method === "item/started" ? this.itemStarted(turn, item) : this.itemCompleted(turn, item);
      }
      case "item/agentMessage/delta":
        return this.delta(turn, params, "text");
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return this.delta(turn, params, "thinking");
      case "error":
        return this.turnError(turn, params);
      case "turn/completed": {
        const ended = readTurn(params.turn);
        if (!ended) {
          this.fail(turn, `codex turn/completed in a shape Pier does not read: ${JSON.stringify(params.turn).slice(0, 200)}`);
          return;
        }
        return this.complete(turn, ended);
      }
      default:
        log.debug(`session ${this.id}: codex ${method} not read`);
    }
  }

  private itemStarted(turn: LiveTurn, item: Item): void {
    if (item.type === "userMessage") return this.echoed(item);
    if (item.type === "agentMessage") {
      turn.streamed.set(item.id, "");
      this.emit({ type: "text-start" });
    } else if (item.type === "contextCompaction") {
      this.compaction = { before: this.usage?.tokens ?? null };
    } else if (isTool(item)) {
      this.emit({ type: "tool-start", toolCallId: item.id, ...toolStart(item) });
    }
  }

  /** Confirmed: the message is in the transcript; on the stream it opens a turn. */
  private echoed(item: Extract<Item, { type: "userMessage" }>): void {
    if (!item.clientId || !this.handedHere.has(item.clientId)) {
      this.emit({ type: "turn-start" });
      this.emit({ type: "user-message", text: item.text });
      return;
    }
    this.handedHere.delete(item.clientId);
    const shown = this.receipts.confirm(item.clientId);
    this.emit({ type: "turn-start" });
    for (const e of shown) this.emit(e);
  }

  private delta(turn: LiveTurn, params: Obj, kind: "text" | "thinking"): void {
    const itemId = typeof params.itemId === "string" ? params.itemId : "";
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (!delta) return;
    if (kind === "text" && !turn.streamed.has(itemId)) this.emit({ type: "text-start" });
    turn.streamed.set(itemId, (turn.streamed.get(itemId) ?? "") + delta);
    this.emit(kind === "text" ? { type: "text-delta", text: delta } : { type: "thinking-delta", text: delta });
  }

  private itemCompleted(turn: LiveTurn, item: Item): void {
    turn.items.set(item.id, item);
    const streamed = turn.streamed.get(item.id);
    if (item.type === "agentMessage") {
      if (streamed === undefined) this.emit({ type: "text-start" });
      // Deltas may stop short of the final text, or never come (an ask-the-user message).
      const rest = streamed && item.text.startsWith(streamed) ? item.text.slice(streamed.length) : streamed ? "" : item.text;
      if (rest) this.emit({ type: "text-delta", text: rest });
      turn.streamed.set(item.id, item.text);
    } else if (item.type === "reasoning") {
      if (item.text && !streamed) this.emit({ type: "thinking-delta", text: item.text });
    } else if (item.type === "userMessage") {
      if (item.clientId && this.handedHere.has(item.clientId)) this.echoed(item);
    } else if (item.type === "contextCompaction") {
      const before = this.compaction?.before ?? this.usage?.tokens ?? 0;
      this.emit({ type: "context-compacted", before, after: this.compaction?.after ?? before });
      this.compaction = undefined;
      if (this.usage) this.usage.tokens = null;
    } else {
      const { isError, output } = toolEnd(item);
      this.emit({ type: "tool-end", toolCallId: item.id, isError, output });
    }
  }

  private tokenUsage(params: Obj, turnId: string | undefined): void {
    const usage = readTokenUsage(params.tokenUsage);
    if (!usage) {
      log.warn(`session ${this.id}: codex thread/tokenUsage/updated in a shape Pier does not read; dropped`);
      return;
    }
    // Mid-compaction one report carries `inputTokens: 0`: the estimate after it.
    if (this.compaction && usage.lastInput === 0) this.compaction.after = usage.last;
    this.usage = { tokens: usage.last, window: usage.window };
    const turn = this.turnFor(turnId);
    if (turn) turn.tokens = usage.last;
  }

  /** A retry is said once; the final error is what the turn failed with. */
  private turnError(turn: LiveTurn, params: Obj): void {
    const error = isObj(params.error) && typeof params.error.message === "string" ? params.error.message : JSON.stringify(params.error);
    if (params.willRetry !== true) {
      turn.error = error;
      return;
    }
    if (turn.retrying) return;
    turn.retrying = true;
    this.emit({ type: "error", message: retryNotice(error) });
  }

  private complete(turn: LiveTurn, ended: Turn): void {
    if (turn.ended) return;
    // The live answer carries only the final message: the items came one by one.
    for (const item of ended.items) if (!turn.items.has(item.id)) turn.items.set(item.id, item);
    const { final, text, earlier } = answerOf([...turn.items.values()]);
    const more = earlier.length ? { earlier: earlier.join("\n") } : {};
    if (ended.status === "failed") {
      const error = ended.error?.message ?? turn.error ?? "the codex turn failed";
      this.end(turn, { type: "turn-end", text, error, ...more }, error);
    } else {
      const partial = ended.status === "interrupted";
      // Cut short, the answer is what had streamed.
      const answer = partial && !final ? unsay([...turn.streamed.values()].at(-1) ?? "") : text;
      this.end(turn, { type: "turn-end", text: answer, ...(partial ? { partial } : {}), ...more });
      this.title.offer(answer, titledRow(this.ctx.store, this.id, () => !this.disposed, (e) => this.emit(e)));
    }
    // Held follow-ups go as one message once a turn completes; after an abort
    // they stay, and after a failure they are offered back to the queue's reader.
    const next = ended.status === "completed" ? this.receipts.takeFollowUps() : [];
    if (next.length) {
      this.emitQueue();
      const waiters = this.heldWaiters;
      this.heldWaiters = [];
      void this.run(this.receipts.hand(next, { carrySeeds: true }), waiters).catch((err: unknown) => {
        this.emit({ type: "error", message: `queued messages were refused: ${message(err)}` });
      });
      return;
    }
    this.idle();
  }

  /** Follow-ups a stopped or failed turn leaves stay queued for the composer;
   *  a prompt waiting behind them is answered now rather than never. */
  private idle(): void {
    this.emit({ type: "state", state: "idle" });
    this.releaseHeldWaiters();
    if (this.receipts.pendingQueue().followUp.length) this.emitQueue();
  }

  /** Settles every input the turn carried and closes it on the stream. */
  private end(turn: LiveTurn, payload: Extract<SessionEventPayload, { type: "turn-end" }>, error?: string): void {
    turn.ended = true;
    const now = Date.now();
    for (const inputId of turn.inputs) this.receipts.settle(inputId, turn.tokens);
    this.ctx.store.updateSession(this.id, { modifiedAt: now });
    this.emit({ ...payload, meta: { completedAt: now, durationMs: now - turn.startedAt, tokens: turn.tokens ?? 0 } });
    if (error) this.emit({ type: "error", message: error });
    this.close(turn);
  }

  private close(turn: LiveTurn): void {
    turn.ended = true;
    turn.ready.reject(new Error("the turn ended"));
    if (turn.id) {
      this.recent.set(turn.id, turn);
      if (this.recent.size > RECENT_TURNS) this.recent.delete(this.recent.keys().next().value!);
    }
    if (this.turn === turn) this.turn = undefined;
    turn.done.resolve();
  }

  /** Nothing reached Codex: the input is refused with its reason, replayed so. */
  private refuse(turn: LiveTurn, inputId: string, err: unknown): void {
    this.receipts.refuse(inputId, message(err));
    this.handedHere.delete(inputId);
    this.close(turn);
    this.idle();
  }

  /** The turn's outcome is unknown: its inputs are never re-sent or settled. */
  private fail(turn: LiveTurn, error: string): void {
    if (turn.ended) return;
    for (const inputId of turn.inputs) this.receipts.lost(inputId);
    turn.inputs = [];
    this.end(turn, { type: "turn-end", text: "" }, error);
    this.idle();
  }

  /** The app-server died: a live turn fails with its reason; the next use starts another. */
  private lost(server: AppServer, reason: string): void {
    if (this.server !== server) return;
    this.server = undefined;
    this.threadId = undefined;
    if (this.turn) this.fail(this.turn, `${reason} — the turn was lost; whether its input arrived is unknown, and it is not sent again`);
  }

  private async cleanTerminals(): Promise<void> {
    const server = this.server;
    if (!server || !this.threadId || server.ended !== undefined) return;
    try {
      await server.request("thread/backgroundTerminals/clean", { threadId: this.threadId });
    } catch (err) {
      this.emit({ type: "error", message: `codex could not stop this session's background commands: ${message(err)}` });
    }
  }
}

// ---- The adapter ---------------------------------------------------------------

export interface CodexDeps {
  spawn?: Spawn;
  timeoutMs?: number;
  abortWaitMs?: number;
  now?: () => number;
  newId?: () => string;
}

export class CodexRuntime implements RuntimeAdapter {
  private started?: Promise<AppServer>;
  private readonly sessions = new Set<CodexSession>();

  constructor(private readonly ctx: RuntimeContext, private readonly deps: CodexDeps = {}) {}

  get abortWaitMs(): number {
    return this.deps.abortWaitMs ?? ABORT_WAIT_MS;
  }

  /** The instance's app-server, started on first use and again after it died. */
  server(): Promise<AppServer> {
    if (this.started) return this.started;
    const started = startAppServer(this.ctx, this.deps.spawn ?? spawnAppServer, this.deps.timeoutMs);
    this.started = started;
    started.then(
      (server) => server.onExit(() => { if (this.started === started) this.started = undefined; }),
      () => { if (this.started === started) this.started = undefined; },
    );
    return started;
  }

  async create(row: RuntimeSessionRow, launch: AdapterLaunch): Promise<CodexSession> {
    return this.open(row, launch);
  }

  async resume(row: RuntimeSessionRow, launch: AdapterLaunch): Promise<CodexSession> {
    return this.open(row, launch);
  }

  /** Tracked from before its thread opens, so a disposeAll meanwhile reaches it. */
  private async open(row: RuntimeSessionRow, launch: AdapterLaunch): Promise<CodexSession> {
    const session = new CodexSession(this, this.ctx, row, launch, this.deps.now, this.deps.newId);
    this.sessions.add(session);
    try {
      await session.open();
    } catch (err) {
      this.sessions.delete(session);
      throw err;
    }
    return session;
  }

  forget(session: CodexSession): void {
    this.sessions.delete(session);
  }

  /** `thread/turns/list` with every item, oldest first, merged with the rows;
   *  a thread Codex has no rollout for yet has only the rows. */
  async readHistory(row: RuntimeSessionRow): Promise<ChatTurn[]> {
    const rows = this.ctx.store.inputs(row.id);
    if (!row.nativeId) return mergeHistory([], rows);
    const server = await this.server();
    const turns: Turn[] = [];
    let cursor: string | null = null;
    try {
      do {
        const answer = await server.request("thread/turns/list", { threadId: row.nativeId, itemsView: "full", sortDirection: "asc", ...(cursor ? { cursor } : {}) });
        const page = readTurnsPage(answer);
        if (!page) throw new Error(`codex thread/turns/list answered a shape Pier does not read: ${JSON.stringify(answer).slice(0, 200)}`);
        turns.push(...page.turns);
        cursor = page.next;
      } while (cursor);
    } catch (err) {
      if (!(err instanceof RpcError) || rows.some((r) => r.state === "settled")) throw err;
      log.info(`session ${row.id}: thread ${row.nativeId} has no turns on disk (${err.message}); history is Pier's rows`);
    }
    return mergeHistory(toRuntimeTurns(turns), rows);
  }

  async disposeAll(): Promise<void> {
    const results = await Promise.allSettled([...this.sessions].map((s) => s.dispose()));
    for (const r of results) if (r.status === "rejected") log.error("a codex session did not dispose", r.reason);
    const started = this.started;
    this.started = undefined;
    if (started) await (await started.catch(() => undefined))?.close();
  }
}

export const adapter = (ctx: RuntimeContext): RuntimeAdapter => new CodexRuntime(ctx);

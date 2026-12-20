// One `codex app-server` per Pier instance: the config.toml it starts on, the
// relay tokens it holds, and the newline-delimited JSON-RPC on its stdio with
// each notification routed to the thread that owns it. The frames read here are
// declared below and validated as they arrive (docs/plans/43-runtime-swap.md
// §Runtime boundary; the samples are p1-verify/codex/shapes.md).

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../log.js";
import { notOnPath, type RuntimeContext } from "./runtimes.js";

const log = logger("codex");

/** How long a request may go unanswered before its outcome is unknown. */
const REQUEST_TIMEOUT_MS = 60_000;
/** After stdin closes, how long the app-server gets to exit before SIGKILL. */
const EXIT_GRACE_MS = 3_000;

/** Frames every turn brings that no session reads. */
const UNREAD = new Set([
  "thread/status/changed", "thread/readState/changed", "thread/settings/updated", "thread/started",
  "turn/moderationMetadata", "turn/diff/updated", "account/rateLimits/updated", "remoteControl/status/changed",
  "serverRequest/resolved", "item/commandExecution/outputDelta", "item/fileChange/outputDelta",
]);

/** The `result` that declines each server→client request (shapes.md); any
 *  other method gets a JSON-RPC error. None arrives under `approvalPolicy: "never"`. */
const DECLINE: Record<string, unknown> = {
  "item/commandExecution/requestApproval": { decision: "decline" },
  "item/fileChange/requestApproval": { decision: "decline" },
  "item/permissions/requestApproval": { permissions: {}, scope: "turn" },
  "item/tool/requestUserInput": { answers: {} },
  "mcpServer/elicitation/request": { action: "decline", content: null, _meta: null },
  "item/tool/call": { contentItems: [], success: false },
  applyPatchApproval: { decision: { denied: { rejection: "declined by host" } } },
  execCommandApproval: { decision: { denied: { rejection: "declined by host" } } },
};

// ---- Shapes ------------------------------------------------------------------

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);

/** The thread items Pier renders; any other type is a generic tool step. */
export type Item = { id: string; startedAtMs?: number } & (
  | { type: "userMessage"; clientId: string | null; text: string }
  | { type: "agentMessage"; text: string; phase: string | null; delivery: string | null }
  | { type: "reasoning"; text: string }
  | { type: "commandExecution"; command: string; status: string; output: string | null; exitCode: number | null }
  | { type: "fileChange"; paths: string[]; diff: string; status: string }
  | { type: "contextCompaction" }
  | { type: "other"; kind: string; status: string | null; raw: Obj }
);

/** The wrapped `/bin/zsh -lc '…'` is Codex's; the model's own command is in `commandActions`. */
const commandOf = (item: Obj): string => {
  const own = Array.isArray(item.commandActions) ? item.commandActions.flatMap((a) => (isObj(a) && str(a.command) ? [a.command as string] : [])) : [];
  return own.length ? own.join(" && ") : str(item.command) ?? "";
};

export function readItem(v: unknown): Item | undefined {
  if (!isObj(v)) return undefined;
  const id = str(v.id);
  const type = str(v.type);
  if (!id || !type) return undefined;
  const base = { id, ...(num(v.startedAtMs) !== undefined ? { startedAtMs: num(v.startedAtMs)! } : {}) };
  switch (type) {
    case "userMessage": {
      const content = Array.isArray(v.content) ? v.content : [];
      const text = content.flatMap((c) => (isObj(c) && c.type === "text" && str(c.text) !== undefined ? [c.text as string] : [])).join("\n");
      return { ...base, type, clientId: str(v.clientId) ?? null, text };
    }
    case "agentMessage":
      return { ...base, type, text: str(v.text) ?? "", phase: str(v.phase) ?? null, delivery: str(v.delivery) ?? null };
    case "reasoning":
      return { ...base, type, text: [...strs(v.summary), ...strs(v.content)].join("\n\n") };
    case "commandExecution":
      return { ...base, type, command: commandOf(v), status: str(v.status) ?? "", output: str(v.aggregatedOutput) ?? null, exitCode: num(v.exitCode) ?? null };
    case "fileChange": {
      const changes = Array.isArray(v.changes) ? v.changes.filter(isObj) : [];
      return {
        ...base, type, status: str(v.status) ?? "",
        paths: changes.flatMap((c) => (str(c.path) ? [c.path as string] : [])),
        diff: changes.map((c) => str(c.diff) ?? "").filter(Boolean).join("\n"),
      };
    }
    case "contextCompaction":
      return { ...base, type };
    default:
      return { ...base, type: "other", kind: type, status: str(v.status) ?? null, raw: v };
  }
}

export interface TurnError {
  message: string;
}

export interface Turn {
  id: string;
  status: "inProgress" | "completed" | "interrupted" | "failed";
  items: Item[];
  error: TurnError | null;
}

const TURN_STATUSES = new Set<Turn["status"]>(["inProgress", "completed", "interrupted", "failed"]);

export function readTurn(v: unknown): Turn | undefined {
  if (!isObj(v) || !str(v.id) || !TURN_STATUSES.has(v.status as Turn["status"])) return undefined;
  const items = Array.isArray(v.items) ? v.items.map(readItem) : [];
  if (items.some((i) => !i)) return undefined;
  const error = isObj(v.error) && str(v.error.message) !== undefined ? { message: v.error.message as string } : null;
  return { id: v.id as string, status: v.status as Turn["status"], items: items as Item[], error };
}

export interface TokenUsage {
  /** The last request's total: the context, never a sum. */
  last: number;
  /** 95% of the configured window. */
  window: number;
  lastInput: number;
}

export function readTokenUsage(v: unknown): TokenUsage | undefined {
  if (!isObj(v) || !isObj(v.last)) return undefined;
  const last = num(v.last.totalTokens);
  const window = num(v.modelContextWindow);
  if (last === undefined || window === undefined) return undefined;
  return { last, window, lastInput: num(v.last.inputTokens) ?? 0 };
}

/** `thread/start` and `thread/resume` answer `{thread: {id}}`. */
export const readThreadId = (v: unknown): string | undefined =>
  isObj(v) && isObj(v.thread) ? str(v.thread.id) : undefined;

/** `turn/start` answers `{turn}`; `turn/steer` answers `{turnId}`. */
export const readTurnId = (v: unknown): string | undefined =>
  isObj(v) ? (isObj(v.turn) ? str(v.turn.id) : str(v.turnId)) : undefined;

export function readTurnsPage(v: unknown): { turns: Turn[]; next: string | null } | undefined {
  if (!isObj(v) || !Array.isArray(v.data)) return undefined;
  const turns = v.data.map(readTurn);
  if (turns.some((t) => !t)) return undefined;
  return { turns: turns as Turn[], next: str(v.nextCursor) ?? null };
}

// ---- config.toml ---------------------------------------------------------------

/** TOML basic string: quotes, backslashes and control characters escaped. */
export const tomlString = (s: string): string =>
  `"${[...s].map((c) => {
    const code = c.charCodeAt(0);
    if (c === "\\" || c === '"') return `\\${c}`;
    return code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : c;
  }).join("")}"`;

/** A bare key where TOML allows one, else quoted. */
const tomlKey = (s: string): string => (/^[A-Za-z0-9_-]+$/.test(s) ? s : tomlString(s));

export interface RenderedProvider {
  /** `pier-<provider>`, the `modelProvider` a thread names. */
  name: string;
  url: string;
  envKey: string;
}

/** Rendered at every start: one file serves every thread, which carries its own window, cap and identity. */
export function renderConfig(providers: readonly RenderedProvider[]): string {
  return [
    "# Written by Pier at each codex app-server start; edits are overwritten.",
    "project_doc_max_bytes = 0",
    "",
    "[agents]",
    "enabled = false",
    "",
    "[features]",
    "goals = false",
    "sleep_tool = false",
    "unbounded_connection_retries = false",
    "",
    "[skills]",
    "include_instructions = false",
    "",
    "[shell_environment_policy]",
    `exclude = [${providers.map((p) => tomlString(p.envKey)).join(", ")}]`,
    ...providers.flatMap((p) => [
      "",
      `[model_providers.${tomlKey(p.name)}]`,
      `name = ${tomlString(p.name)}`,
      `base_url = ${tomlString(p.url)}`,
      `env_key = ${tomlString(p.envKey)}`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
    ]),
    "",
  ].join("\n");
}

// ---- Transport -----------------------------------------------------------------

/** The app-server's stdio; tests replay recorded frames through their own. */
export interface Transport {
  readonly pid?: number;
  /** Throws once the process is gone. */
  write(line: string): void;
  onLine(fn: (line: string) => void): void;
  /** Once, with why the process ended. */
  onExit(fn: (reason: string) => void): void;
  /** Ends the process: stdin closed, then SIGKILL after a grace period. */
  close(): Promise<void>;
}

export type Spawn = (binary: string, env: NodeJS.ProcessEnv, redact: (s: string) => string) => Transport;

export const spawnAppServer: Spawn = (binary, env, redact) => {
  const child = spawn(binary, ["app-server"], { env, stdio: ["pipe", "pipe", "pipe"] });
  const lines: ((line: string) => void)[] = [];
  const exits: ((reason: string) => void)[] = [];
  let ended: string | undefined;
  const exited = new Promise<void>((resolve) => {
    const end = (reason: string): void => {
      resolve();
      if (ended !== undefined) return;
      ended = reason;
      for (const fn of exits) fn(reason);
    };
    child.once("exit", (code, signal) => end(`codex app-server exited (${signal ?? `code ${String(code)}`})`));
    child.once("error", (err) => end(`codex app-server failed: ${err.message}`));
  });
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      if (line.trim()) for (const fn of lines) fn(line);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) if (line.trim()) log.debug(`app-server: ${redact(line)}`);
  });
  // A write after the child died surfaces as the exit, which fails every turn.
  child.stdin.on("error", (err) => log.warn(`codex app-server stdin: ${err.message}`));
  return {
    pid: child.pid,
    write(line) {
      if (ended !== undefined || !child.stdin.writable) throw new Error(ended ?? "codex app-server stdin is closed");
      child.stdin.write(line);
    },
    onLine: (fn) => void lines.push(fn),
    onExit: (fn) => (ended !== undefined ? fn(ended) : void exits.push(fn)),
    async close() {
      if (ended !== undefined) return;
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), EXIT_GRACE_MS);
      await exited;
      clearTimeout(timer);
    },
  };
};

// ---- The client ------------------------------------------------------------------

/** The server answered with an error: the request was refused, nothing ran. */
export class RpcError extends Error {
  constructor(readonly method: string, readonly code: number, message: string) {
    super(message);
  }
}

/** No answer: the process died or went silent, and whether it acted is unknown. */
export class WireLost extends Error {}

export interface ThreadOwner {
  notify(method: string, params: Obj): void;
  /** A server→client request on this thread that Pier answered with a decline. */
  declined(method: string): void;
}

interface Pending {
  method: string;
  resolve(result: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

export class AppServer {
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly owners = new Map<string, ThreadOwner>();
  private readonly exits: ((reason: string) => void)[] = [];
  /** Why the process ended; undefined while it runs. */
  ended?: string;

  constructor(
    private readonly transport: Transport,
    /** Pier provider id → its `model_providers` name, or why it has none. */
    private readonly providers: ReadonlyMap<string, { name: string } | { refused: string }>,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
  ) {
    transport.onLine((line) => this.receive(line));
    transport.onExit((reason) => {
      this.ended = reason;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new WireLost(`${p.method}: ${reason}`));
      }
      this.pending.clear();
      for (const fn of this.exits) fn(reason);
    });
  }

  get pid(): number | undefined {
    return this.transport.pid;
  }

  /** The provider a thread names, or the reason it cannot run here. */
  providerName(provider: string): string {
    const entry = this.providers.get(provider);
    if (!entry) throw new Error(`provider ${provider} has no openai-responses model in Pier's catalog, so Codex cannot reach it`);
    if ("refused" in entry) throw new Error(entry.refused);
    return entry.name;
  }

  onExit(fn: (reason: string) => void): void {
    if (this.ended !== undefined) fn(this.ended);
    else this.exits.push(fn);
  }

  own(threadId: string, owner: ThreadOwner): void {
    this.owners.set(threadId, owner);
  }

  disown(threadId: string, owner: ThreadOwner): void {
    if (this.owners.get(threadId) === owner) this.owners.delete(threadId);
  }

  request(method: string, params: Obj): Promise<unknown> {
    if (this.ended !== undefined) return Promise.reject(new WireLost(`${method}: ${this.ended}`));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new WireLost(`${method}: no answer from codex app-server in ${this.timeoutMs / 1000} s`));
      }, this.timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.transport.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new WireLost(`${method}: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  close(): Promise<void> {
    return this.transport.close();
  }

  private receive(line: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      log.warn(`codex app-server sent a line that is not JSON, dropped: ${line.slice(0, 200)}`);
      return;
    }
    if (!isObj(frame)) {
      log.warn(`codex app-server sent a frame that is not an object, dropped: ${line.slice(0, 200)}`);
      return;
    }
    const method = str(frame.method);
    const params = isObj(frame.params) ? frame.params : {};
    if (frame.id !== undefined && method) return this.answer(frame.id, method, params);
    if (frame.id !== undefined) return this.settle(frame);
    if (!method) {
      log.warn(`codex app-server sent a frame with neither id nor method, dropped: ${line.slice(0, 200)}`);
      return;
    }
    const threadId = str(params.threadId);
    const owner = threadId ? this.owners.get(threadId) : undefined;
    if (owner) return owner.notify(method, params);
    if (method === "deprecationNotice") log.info(`codex: ${str(params.summary) ?? line.slice(0, 200)}`);
    else if (UNREAD.has(method)) log.debug(`codex ${method} with no owner, dropped`);
    else log.warn(`codex ${method}${threadId ? ` for thread ${threadId}` : ""} has no owner, dropped`);
  }

  private settle(frame: Obj): void {
    const pending = typeof frame.id === "number" ? this.pending.get(frame.id) : undefined;
    if (!pending) {
      log.warn(`codex app-server answered request ${JSON.stringify(frame.id)}, which nothing is waiting for; dropped`);
      return;
    }
    this.pending.delete(frame.id as number);
    clearTimeout(pending.timer);
    if (isObj(frame.error)) {
      pending.reject(new RpcError(pending.method, num(frame.error.code) ?? 0, str(frame.error.message) ?? JSON.stringify(frame.error)));
    } else {
      pending.resolve(frame.result);
    }
  }

  /** Every server request is declined: Pier runs with approvals off, so one
   *  that arrives anyway is a question nobody is there to answer. */
  private answer(id: unknown, method: string, params: Obj): void {
    const result = DECLINE[method];
    const reply = result !== undefined ? { id, result } : { id, error: { code: -32601, message: `Pier does not answer ${method}` } };
    log.warn(`codex asked ${method}; declined`);
    try {
      this.transport.write(`${JSON.stringify(reply)}\n`);
    } catch (err) {
      log.error(`codex ${method}: the decline could not be written`, err);
    }
    const threadId = str(params.threadId);
    const owner = threadId ? this.owners.get(threadId) : undefined;
    owner?.declined(method);
  }
}

// ---- Starting one --------------------------------------------------------------

/** Env variable names stay out of the provider's own spelling: one per rendered provider. */
const envKeyOf = (index: number): string => `PIER_CODEX_TOKEN_${index + 1}`;

/** Renders config.toml with a token per provider, spawns the app-server and
 *  initializes it. The tokens die with the process. */
export async function startAppServer(ctx: RuntimeContext, spawnFn: Spawn = spawnAppServer, timeoutMs?: number): Promise<AppServer> {
  const binary = await ctx.binary();
  if (!binary) throw notOnPath("codex");
  const ids = [...new Set((await ctx.models()).map((m) => m.provider))];
  const providers = new Map<string, { name: string } | { refused: string }>();
  const rendered: RenderedProvider[] = [];
  const tokens: string[] = [];
  for (const id of ids) {
    try {
      const { token, url } = await ctx.relay.mint(id);
      tokens.push(token);
      const name = `pier-${id}`;
      rendered.push({ name, url, envKey: envKeyOf(rendered.length) });
      providers.set(id, { name });
    } catch (err) {
      const refused = err instanceof Error ? err.message : String(err);
      log.warn(`codex: provider ${id} not rendered: ${refused}`);
      providers.set(id, { refused });
    }
  }
  const revoke = (): void => tokens.forEach((t) => ctx.relay.revoke(t));
  const redact = (s: string): string => tokens.reduce((out, t) => out.split(t).join("[token]"), s);
  let transport: Transport;
  try {
    mkdirSync(ctx.home, { recursive: true, mode: 0o700 });
    const file = join(ctx.home, "config.toml");
    writeFileSync(file, renderConfig(rendered), { mode: 0o600 });
    // `mode` applies only to a file the write creates.
    chmodSync(file, 0o600);
    transport = spawnFn(binary.path, ctx.env(Object.fromEntries(rendered.map((p, i) => [p.envKey, tokens[i]!]))), redact);
  } catch (err) {
    revoke();
    throw err;
  }
  const server = new AppServer(transport, providers, timeoutMs);
  server.onExit((reason) => {
    revoke();
    log.info(reason);
  });
  try {
    await server.request("initialize", { clientInfo: { name: "pier", title: "Pier", version: binary.version }, capabilities: { experimentalApi: true } });
  } catch (err) {
    await server.close();
    throw new Error(`codex app-server did not initialize: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  log.info(`codex app-server ${binary.version} started (pid ${String(transport.pid)}), ${rendered.length} provider(s)`);
  return server;
}

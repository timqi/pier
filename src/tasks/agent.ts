// A run that *is* a Pi session: which session it opens, what the child is told
// before the prompt, and how many may run at once (an agent run costs a
// model's context and someone's rate limit, so the caps are here).

import { RUN_RESULT } from "../agent/roles.js";
import type { AgentFactory, AgentRole, AgentSession } from "../core/types.js";
import { quietLabel, restartInput, splitReply } from "../core/reply.js";
import { userLanguage, withLanguage } from "../core/identity.js";
import type { Router } from "../core/router.js";
import { logger } from "../log.js";
import { FROM_SUPERVISOR, MILESTONE, runSource } from "./callbacks.js";
import type { TaskMessenger } from "./messages.js";
import type { TaskStore } from "./store.js";
import { createdPhase, createdRole, type AgentTaskAction, type TaskResult, type TaskRun } from "./types.js";

// Agent runs are I/O-bound: the cap is there for API pressure and runaway
// fan-out, not for this machine's CPU.
const MAX_ACTIVE_AGENTS = 6;
const log = logger("tasks");

/** The restart a resumed run's turn is told about (service.ts's boot pass);
 *  `queued` is what the stop saved for its session (src/stop.ts), owed to no
 *  other resume. */
export interface Restart { at: number; downMs: number; queued: string[] }

/** What each run's message says before the prompt: the run, and for a
 *  role-less session who reads its result and the result contract, since a
 *  cron or user session has no other place to hear them; a worker's or lead's
 *  role prompt (agent/roles.ts) already says both. Skipped on resume. */
const preamble = (run: TaskRun, role: AgentRole | undefined): string => {
  const tag = `[Pier task run ${run.id} — "${run.context.definition.name}"]`;
  if (role) return `${tag}\n\n`;
  // A cron/watch task with a session callback is read by an agent too.
  const audience = run.invokedBySessionId
    ? "read by your supervisor"
    : run.callbackSessionId
      ? "read by the agent session it is delivered to"
      : "read by the operator";
  return `${tag} Your final reply is recorded verbatim as the run result, ${audience}; ` +
    `next-step buttons and file:// attachments do not render there.${RUN_RESULT}\n\n`;
};

/** A turn a session sent on a lead's existing session: neither the run that
 *  opened it, whose wave reports as a milestone, nor Pier's milestone resume. */
const fromSupervisor = (run: TaskRun): boolean => run.invokedBySessionId !== null &&
  !(run.sessionMode === "fresh" && run.resumedFromRunId === null) && run.context.resumePrompt?.startsWith(MILESTONE) !== true;

export class AgentTaskRunner {
  private readonly active = new Set<string>();
  private readonly slotWaiters = new Set<() => void>();
  private readonly sessionTails = new Map<string, Promise<void>>();
  /** Per running run, when its turn started or a tool call last started or ended, and the calls not yet ended.
   *  In memory only, as the turn is. */
  private readonly tools = new Map<string, { at: number; open: Set<string> }>();

  constructor(
    private readonly factory: AgentFactory,
    private readonly router: Router,
    private readonly store: TaskStore,
    private readonly messages: TaskMessenger,
    private readonly changed: (run: TaskRun) => void,
  ) {}

  /** Since when a running run's turn has started no tool call nor seen one end; undefined before its turn starts
   *  and while a call runs, since a long build or test suite is work, not silence. */
  quietSince(runId: string): number | undefined {
    const tools = this.tools.get(runId);
    return tools && !tools.open.size ? tools.at : undefined;
  }

  async execute(
    run: TaskRun,
    action: AgentTaskAction,
    signal: AbortSignal,
    start: () => void,
    restart?: Restart,
  ): Promise<TaskResult> {
    // Reserve reuse order before resolving the session: a slow resume must not
    // let a later run pass it. Fresh runs each have their own queue key.
    return this.withSession(run.targetSessionId ?? run.id, signal, async () => {
      const reused = run.targetSessionId
        ? await this.resolveSession(run, action, signal).catch((error: unknown) => {
          throw restart ? new Error(`could not resume after a restart: ${error instanceof Error ? error.message : String(error)}`) : error;
        })
        : undefined;
      if (reused) await this.waitUntilIdle(reused, signal);
      await this.acquireSlot(run, signal);
      try {
        const session = reused ?? await this.resolveSession(run, action, signal);
        // A reused session may have become busy while we waited for a slot.
        await this.waitUntilIdle(session, signal);
        // Settles in a microtask: no user input lands between this read and the send.
        const turns = await this.untilAborted(session.history(), signal);
        signal.throwIfAborted();
        // Task requests come seconds apart, so the 1h cache-write premium never
        // earns back; after idle, so a reused session's in-flight turn keeps its 1h.
        session.setCacheRetention("short");
        // Before start(): the running card reads its model off this record.
        run.context.model = session.model;
        // The level the session settled on: an unspecified effort inherits the caller's.
        run.context.thinking = session.thinkingLevel;
        start();
        // No input is no block. `<\/` is the same JSON, so a value cannot close
        // the fence early.
        const input = run.input === undefined || run.input === null
          ? ""
          : `\n\n<task_input>\n${JSON.stringify(run.input).replaceAll("</task_input>", "<\\/task_input>")}\n</task_input>`;
        // A session already prompted has the prompt in its transcript; one
        // that was not has heard nothing, so it gets the prompt.
        const resumed = restart && run.context.sessionId ? restart : undefined;
        // A handoff is a new session's first message, so it hears the preamble too.
        const role = this.store.roleOf(session.id);
        const label = role === "lead" && fromSupervisor(run) ? `${FROM_SUPERVISOR}\n\n` : "";
        const prompt = resumed ? restartInput(resumed.at, resumed.downMs, resumed.queued)
          : run.context.resumePrompt && !run.handoff ? `${label}${run.context.resumePrompt}`
            : `${preamble(run, role)}${label}${run.context.resumePrompt ?? action.prompt}${input}`;
        run.context.sessionId = session.id;
        if (!resumed) run.context.renderedPrompt = prompt;
        this.store.saveRun(run);
        let text = "";
        // How it ended, too: a provider outage ends with an empty reply, which
        // would otherwise report as a turn that chose to say nothing (§5).
        let failure: string | undefined;
        // A resume after a restart lost the calls before the stop: not counted.
        if (resumed) delete run.toolCalls;
        else Object.assign(run, { toolCalls: 0, compactions: 0 });
        // Within a turn the context only grows, so its peak is a turn's end or a compaction's start.
        const usage = session.contextUsage;
        if (usage) run.compactAt = usage.compactAt;
        const peak = (tokens: number | null | undefined): void => {
          if (tokens) run.peakTokens = Math.max(run.peakTokens ?? 0, tokens);
        };
        peak(usage?.tokens);
        const tools = { at: Date.now(), open: new Set<string>() };
        this.tools.set(run.id, tools);
        const unsubscribe = session.subscribe((event) => {
          if (event.type === "tool-start" || event.type === "tool-end") {
            tools.at = Date.now();
            if (event.type === "tool-start") tools.open.add(event.toolCallId);
            else tools.open.delete(event.toolCallId);
          }
          if (event.type === "tool-start" && run.toolCalls !== undefined) run.toolCalls++;
          if (event.type === "context-compacted") {
            run.compactions = (run.compactions ?? 0) + 1;
            peak(event.before);
          }
          if (event.type === "turn-end") {
            text = event.text;
            failure = event.error;
            peak(event.meta?.tokens);
          }
        });
        // Cancel the SDK turn, but release our wait even if its abort hangs.
        const abort = (): void => {
          void Promise.resolve().then(() => session.abort())
            .catch((error: unknown) => log.warn(`run ${run.id} session abort failed`, error));
        };
        signal.addEventListener("abort", abort, { once: true });
        try {
          // Pre-abort does not fire a newly registered listener; keep the check
          // inside finally's scope so it also restores retention/subscriptions.
          signal.throwIfAborted();
          const fields = { taskId: run.taskId, runId: run.id, sourceSessionId: run.sourceSessionId, source: runSource(run) };
          const turn = session.systemInput(
            withLanguage(userLanguage(turns), prompt),
            resumed ? { kind: "restart", at: resumed.at, downMs: resumed.downMs, ...fields } : { kind: "task-delegation", ...fields },
            "prompt",
          );
          await Promise.resolve();
          this.messages.deliverPendingControls(run);
          await this.untilAborted(turn, signal);
          if (signal.aborted) throw new Error("cancelled");
          // Before the fallback: on a reused session it would read the previous
          // turn's answer back as this run's result.
          if (failure) throw new Error(failure);
          if (!text) {
            const history = await this.untilAborted(session.history(), signal);
            text = [...history].reverse().find((turn) => turn.role === "assistant")?.text ?? "";
          }
          // The result is read by a supervisor, never a chat renderer: buttons
          // are dropped, and an empty turn names which kind of nothing (§5).
          const reply = splitReply(text);
          return { type: "agent", text: reply.text || quietLabel(reply.silence), sessionId: session.id };
        } finally {
          // A reused interactive session goes back to chat afterwards.
          session.setCacheRetention("long");
          signal.removeEventListener("abort", abort);
          unsubscribe();
          this.tools.delete(run.id);
        }
      } finally {
        this.releaseSlot(run.id);
      }
    });
  }

  private async resolveSession(run: TaskRun, action: AgentTaskAction, signal: AbortSignal): Promise<AgentSession> {
    signal.throwIfAborted();
    if (run.targetSessionId) {
      return this.untilAborted(this.router.ensure({ channelId: "task", conversationId: run.targetSessionId }), signal);
    }
    const policy = action.session;
    // Stored definitions may still say `"fork"`. Refused by name: any directory
    // picked instead is a guess, and a child in the wrong tree edits real files.
    if (run.sessionMode === "fork" || (policy as { mode: string }).mode === "fork") {
      throw new Error(
        `task "${run.context.definition.name}" uses the removed fork session mode; recreate it with {"mode":"fresh","cwd":"/abs/path"}`,
      );
    }
    const cwd = policy.mode === "fresh"
      ? policy.cwd
      : (await this.untilAborted(this.factory.find(policy.sessionId), signal))?.cwd ?? "";
    signal.throwIfAborted();
    if (!cwd) throw new Error("could not resolve child working directory");
    const opts = {
      cwd,
      // The session list's title: the caller's `--name`, else the prompt's first line.
      name: run.context.definition.name,
      model: action.launch?.model,
      thinking: action.launch?.thinking,
      role: createdRole(run),
      phase: createdPhase(run),
    };
    const opening = this.factory.create(opts).then(async (session) => {
      // SDK creation cannot be cancelled; a late session still belongs to this
      // run. Cancellation's final save can race this callback, so both records get it.
      run.targetSessionId = session.id;
      run.context.sessionId = session.id;
      run.context.cwd = cwd;
      const owner = signal.aborted ? this.store.getRun(run.id) ?? run : run;
      owner.targetSessionId = run.targetSessionId;
      owner.context = run.context;
      try {
        this.store.saveRun(owner);
        this.changed(owner);
      } finally {
        if (signal.aborted) await session.dispose();
        else this.router.attach({ channelId: "task", conversationId: session.id }, session);
      }
      return session;
    });
    // A late rejection cannot reach execute's already-cancelled race.
    void opening.catch((error: unknown) => {
      if (signal.aborted) log.warn(`session creation for cancelled run ${run.id} failed`, error);
    });
    const session = await this.untilAborted(opening, signal);
    signal.throwIfAborted();
    return session;
  }

  private async acquireSlot(run: TaskRun, signal: AbortSignal): Promise<void> {
    while (this.active.size >= MAX_ACTIVE_AGENTS) {
      let wake = (): void => {};
      try {
        await this.untilAborted(new Promise<void>((resolve) => {
          wake = resolve;
          this.slotWaiters.add(wake);
        }), signal);
      } finally {
        this.slotWaiters.delete(wake);
      }
    }
    signal.throwIfAborted();
    this.active.add(run.id);
  }

  private releaseSlot(id: string): void {
    this.active.delete(id);
    for (const wake of this.slotWaiters) wake();
  }

  private async untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort = (): void => {};
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new Error("cancelled"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      return await Promise.race([promise, cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private async withSession<T>(sessionId: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const previous = this.sessionTails.get(sessionId) ?? Promise.resolve();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.sessionTails.set(sessionId, tail);
    // Even if this waiter is cancelled, its tail still includes its predecessor.
    // Only delete after that tail drains, or a new arrival could skip the queue.
    void tail.then(() => {
      if (this.sessionTails.get(sessionId) === tail) this.sessionTails.delete(sessionId);
    });
    try {
      await this.untilAborted(previous, signal);
      signal.throwIfAborted();
      return await fn();
    } finally {
      release();
    }
  }

  private async waitUntilIdle(session: AgentSession, signal: AbortSignal): Promise<void> {
    // The session's own event stream is the only busy/idle signal — no polling.
    while (session.state === "streaming") {
      let unsubscribe = (): void => {};
      try {
        await this.untilAborted(new Promise<void>((resolve) => {
          unsubscribe = session.subscribe((event) => {
            if (event.type === "state" && event.state === "idle") resolve();
          });
        }), signal);
      } finally {
        unsubscribe();
      }
    }
  }
}

// The `/task` route's boundary: who may call it, what a caller owns and may
// read back, how a model name resolves. Service-level behaviour lives in
// service.test.ts; here the host is a stub over a real in-memory store.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { THINKING_LEVELS } from "../core/types.js";
import { openDb } from "../db.js";
import { PIER_WORKSPACE } from "../paths.js";
import type { TaskService } from "./service.js";
import { TaskStore } from "./store.js";
import { handleTask, type GroupSummary, type RunSummary } from "./operations.js";
import type { TaskDefinition, TaskGroup, TaskRun } from "./types.js";
import type { TaskDefinitions } from "./definitions.js";
import { fakeChains } from "./chain.testkit.js";

const now = 1_700_000_000_000;

const task: TaskDefinition = {
  id: "t1", kind: "subagent", name: "worker", description: "", enabled: true, archived: false, revision: 1,
  trigger: { type: "manual" }, action: { type: "agent", session: { mode: "fresh", cwd: "/tmp" }, prompt: "Work" },
  callback: { type: "origin" }, timeoutSeconds: 900, nextRunAt: null, creator: "session:s1",
  createdBySessionId: "s1", createdAt: now, updatedAt: now,
};

const run = (id: string, over: Partial<TaskRun> = {}): TaskRun => ({
  id, taskId: task.id, taskRevision: 1, parentRunId: null, groupId: null,
  resumedFromRunId: null, triggerSource: "agent", invokedBySessionId: "s1", sourceSessionId: "s1",
  targetSessionId: `session-${id}`, sessionMode: "fresh", callbackSessionId: "s1", background: true,
  callbackState: "delivered", callbackAttempts: 1, callbackError: null, callbackNextAttemptAt: null,
  state: "succeeded", input: null, context: { definition: task }, probe: null, matched: null,
  result: { type: "agent", text: "x".repeat(2500), sessionId: `session-${id}` },
  error: null, skipReason: null, queuedAt: now, startedAt: now, finishedAt: now,
  ...over,
});

const group = (id: string, memberRunIds: string[], over: Partial<TaskGroup> = {}): TaskGroup => ({
  id, join: "all", invokedBySessionId: "s1", callbackSessionId: "s1", memberRunIds, winnerRunId: null,
  createdAt: now, finishedAt: now, callbackState: "delivered", callbackAttempts: 1, callbackError: null,
  callbackNextAttemptAt: null, ...over,
});

const menu = [
  { provider: "anthropic", id: "claude-opus-4", thinking: "high" },
  { provider: "openai", id: "gpt-5", thinking: "medium", tier: "balanced" },
  { provider: "openai", id: "gpt-5-mini", thinking: "low" },
  { provider: "xai", id: "grok-4", thinking: "high", tier: "balanced" },
];

/** A store with these rows and a host that only knows how to read them: the
 *  recover branch touches nothing else on the service. */
function rig(runs: TaskRun[], groups: TaskGroup[] = [], filed: TaskDefinition[] = [], main = false) {
  const db = openDb(":memory:");
  onTestFinished(() => db.close());
  const store = new TaskStore(db);
  store.saveTask(task);
  for (const t of filed) store.saveTask(t);
  for (const r of runs) store.saveRun(r);
  const changed: string[] = [];
  const dispatched: unknown[][] = [];
  for (const g of groups) store.saveGroup(g);
  const host = {
    getRun: (id: string) => {
      const found = store.getRun(id);
      if (!found) throw new Error(`unknown task run: ${id}`);
      return found;
    },
    getGroup: (id: string) => {
      const found = store.getGroup(id);
      if (!found) throw new Error(`unknown task group: ${id}`);
      return { group: found, members: found.memberRunIds.map((m) => store.getRun(m)!) };
    },
    control: async (id: string, _from: string, kind: string, message: string) => ({ id: "m1", runId: id, kind, content: message }),
    models: async () => ({ source: "menu", models: menu }),
    listRuns: (id: string, limit: number) => store.listRuns(id, limit),
    setEnabled: (id: string, enabled: boolean) => {
      changed.push(`${id} ${enabled ? "resumed" : "paused"}`);
      return { ...store.getTask(id)!, enabled };
    },
    archive: (id: string) => {
      changed.push(`${id} archived`);
      return { ...store.getTask(id)!, archived: true, enabled: false };
    },
    run: (_taskId: string, _input: unknown, _source: string, _parent: null, prov: Partial<TaskRun>) =>
      run("new", { state: "queued", callbackState: null, finishedAt: null, result: null, callbackSessionId: prov.callbackSessionId ?? null, callbackMode: prov.callbackMode }),
    handoff: async () => undefined,
    dispatched: (...args: unknown[]) => dispatched.push(args),
    openKey: (_caller: string, named: string) => {
      if (named === "gone") throw new Error(`--item "${named}" names no open item`);
      return named.toUpperCase();
    },
    resume: (_id: string, _message: string, prov: Partial<TaskRun>) =>
      run("resumed", { state: "queued", callbackState: null, finishedAt: null, result: null, callbackSessionId: prov.callbackSessionId ?? null, callbackMode: prov.callbackMode }),
  } as unknown as TaskService;
  const created: Record<string, unknown>[] = [];
  const definitions = {
    get: (id: string) => {
      const found = store.getTask(id);
      if (!found) throw new Error(`unknown task: ${id}`);
      return found;
    },
    list: () => [task, ...filed],
    sessionExists: async () => true,
    sessionCwd: async () => "/tmp",
    create: async (draft: Record<string, unknown>) => {
      created.push(draft);
      return task;
    },
  } as unknown as TaskDefinitions;
  const ask = (input: Record<string, unknown>) => handleTask(host, definitions, store, input, "s1", fakeChains(main ? { main: ["s1"] } : {}).continuous);
  return Object.assign(ask, { created, changed, dispatched });
}

const notYet = /not recoverable yet/;

describe("task operations", () => {
  it("needs a reason", async () => {
    const ask = rig([run("r1")]);
    await expect(ask({ operation: "recover", run_id: "r1" })).rejects.toThrow(/reason/);
  });

  it("returns a delivered result whole, with no truncation note", async () => {
    const ask = rig([run("r1")]);
    const got = await ask({ operation: "recover", run_id: "r1", reason: "callback text was truncated" }) as RunSummary;
    expect(got.runId).toBe("r1");
    expect(got.result?.type === "agent" && got.result.text.length).toBe(2500);
    expect(got.next).toBeUndefined();
  });

  it("allows abandoned and none callbacks once the run is terminal", async () => {
    const ask = rig([
      run("r1", { callbackState: "abandoned", callbackError: "undeliverable after 8 attempts" }),
      run("r2", { callbackSessionId: null, callbackState: null }),
    ]);
    expect(((await ask({ operation: "recover", run_id: "r1", reason: "callback abandoned" })) as RunSummary).state).toBe("succeeded");
    expect(((await ask({ operation: "recover", run_id: "r2", reason: "launched with none" })) as RunSummary).state).toBe("succeeded");
  });

  it("refuses queued, running, pending and failed with the same words — no state leaks", async () => {
    const ask = rig([
      run("q1", { state: "queued", callbackState: null, finishedAt: null, startedAt: null, result: null }),
      run("r2", { state: "running", callbackState: null, finishedAt: null, result: null }),
      run("p3", { callbackState: "pending" }),
      run("f4", { callbackState: "failed", callbackError: "busy" }),
    ]);
    const errors: string[] = [];
    for (const id of ["q1", "r2", "p3", "f4"]) {
      errors.push(await ask({ operation: "recover", run_id: id, reason: "checking" }).then(() => "resolved", (e: Error) => e.message.replace(`run ${id}`, "run <id>")));
    }
    expect(new Set(errors).size).toBe(1);
    expect(errors[0]).toMatch(notYet);
    for (const word of ["queued", "running", "pending", "failed"]) expect(errors[0]).not.toContain(word);
  });

  it("tells a callback:none caller nothing will be delivered instead of promising a callback", async () => {
    const ask = rig([run("n", { state: "running", callbackSessionId: null, callbackState: null, finishedAt: null, result: null })]);
    await expect(ask({ operation: "recover", run_id: "n", reason: "x" })).rejects.toThrow(/callback none.*cannot wait/);
  });

  it("checks a member through its group, so a member cannot bypass the group callback", async () => {
    const member = (id: string, over: Partial<TaskRun> = {}) => run(id, { groupId: "g", callbackSessionId: null, callbackState: null, ...over });
    const pending = rig([member("a"), member("b")], [group("g", ["a", "b"], { callbackState: "pending" })]);
    await expect(pending({ operation: "recover", run_id: "a", reason: "x" })).rejects.toThrow(notYet);
    await expect(pending({ operation: "recover", group_id: "g", reason: "x" })).rejects.toThrow(notYet);

    // join:first finishes while the loser is still being cancelled.
    const losing = rig(
      [member("w"), member("l", { state: "running", finishedAt: null, result: null })],
      [group("g", ["w", "l"], { join: "first", winnerRunId: "w" })],
    );
    await expect(losing({ operation: "recover", group_id: "g", reason: "x" })).rejects.toThrow(/recover its winning result with --run w/);
    expect((await losing({ operation: "recover", run_id: "w", reason: "winner callback was truncated" }) as RunSummary).runId).toBe("w");
    await expect(losing({ operation: "recover", run_id: "l", reason: "x" })).rejects.toThrow(/cannot wait for this member/);

    // Each member is capped at 2000 by its head and its tail, where the contract puts the decision.
    const tail = "Needs your decision: merge or hold?";
    const at = (id: string, text: string) => member(id, { result: { type: "agent", text, sessionId: `session-${id}` } });
    const done = rig([at("a", `${"x".repeat(2500)}\n${tail}`), at("b", "y".repeat(2000))], [group("g", ["a", "b"])]);
    const got = await done({ operation: "recover", group_id: "g", reason: "x" }) as GroupSummary;
    expect(got.members.map((m) => m.runId)).toEqual(["a", "b"]);
    const text = (i: number) => (got.members[i]!.result as { text: string }).text;
    expect(text(0)).toMatch(/^x{1500}\n\[… 536 chars omitted — pier task recover --run a --reason … returns the full text\]\nx+\nNeeds your decision: merge or hold\?$/);
    expect(text(0).length).toBeLessThan(2100);
    expect(text(1)).toBe("y".repeat(2000));
    expect(((await done({ operation: "recover", run_id: "a", reason: "x" })) as RunSummary).result?.type === "agent").toBe(true);
  });

  it("run receipts say how the result arrives, and none promises nothing", async () => {
    const ask = rig([]);
    const followUp = await ask({ operation: "run", task_id: task.id }) as RunSummary;
    expect(followUp.next).toMatch(/callback message once your turn ends; nothing to query/);
    const steer = await ask({ operation: "run", task_id: task.id, callback: "steer" }) as RunSummary;
    expect(steer.next).toMatch(/interrupts your running turn/);
    const none = await ask({ operation: "run", task_id: task.id, callback: "none" }) as RunSummary;
    expect(none.next).toBe("callback none: the result is not delivered to anyone");
    const remote = await ask({ operation: "run", task_id: task.id, callback_session_id: "other" }) as RunSummary;
    expect(remote.next).toBe("the result is delivered to session other; this session will not receive a callback");
  });

  it("every launch tells the host its item, and an unknown --item launches nothing", async () => {
    const ask = rig([run("r1")]);
    await ask({ operation: "run", task_id: task.id });
    await ask({ operation: "run", task_id: task.id, item: "login bug" });
    await ask({ operation: "message", run_id: "r1", message: "more" });
    expect(ask.dispatched).toEqual([
      ["s1", [{ id: "new", name: "worker" }], undefined],
      ["s1", [{ id: "new", name: "worker" }], "LOGIN BUG"],
      ["s1", [{ id: "resumed", name: "worker" }], undefined],
    ]);
    await expect(ask({ operation: "run", task_id: task.id, item: "gone" })).rejects.toThrow(/names no open item/);
    expect(ask.dispatched).toHaveLength(3);
  });

  it("refuses every delivery option it cannot honour, misspelt ones included", async () => {
    const top = rig([run("r1")]);
    await expect(top({ operation: "run", tasks: [{ task_id: task.id }, { task_id: task.id }], callback_session_id: "other" }))
      .rejects.toThrow("callback_session_id applies to a single run only");
    await expect(top({ operation: "run", task_id: task.id, callback: "none", callback_session_id: "other" }))
      .rejects.toThrow(/callback none and callback_session_id conflict/);
    await expect(top({ operation: "run", task: { action: { type: "agent", session: { mode: "fresh", cwd: "/tmp" }, prompt: "Work", launch: { model: "test/model" } }, callback: { type: "session", sessionId: "other" } } }))
      .rejects.toThrow(/inline task draft cannot set callback/);
    // A misspelt mode is refused, never read as its default.
    await expect(top({ operation: "run", task_id: task.id, callback: "later" })).rejects.toThrow("callback must be one of origin, none, steer");
    await expect(top({ operation: "run", tasks: [{ task_id: task.id }, { task_id: task.id }], join: "sometimes" })).rejects.toThrow("join must be one of all, first");
    await expect(top({ operation: "message", run_id: "r1", message: "x", callback: "later" })).rejects.toThrow(/callback must be one of/);
  });

  it("a message on a finished run honours its callback options under the same subagent rule as run", async () => {
    const ask = rig([run("r1")]);
    const resumed = async (input: Record<string, unknown>) => (await ask({ operation: "message", run_id: "r1", message: "go on", ...input }) as { run: RunSummary }).run;
    const none = await resumed({ callback: "none" });
    expect(none.callbackSessionId).toBeUndefined();
    expect(none.next).toBe("callback none: the result is not delivered to anyone");
    const remote = await resumed({ callback_session_id: "other" });
    expect(remote.callbackSessionId).toBe("other");
    expect(remote.next).toBe("the result is delivered to session other; this session will not receive a callback");
  });

  // The caller is the run's own session (`targetSessionId: "s1"`), still running.
  const REFUSAL = "a run cannot launch a run: put work to split up or hand off in your result, each piece with its prompt; your supervisor launches it";
  const live = (id: string, over: Partial<TaskRun> = {}) =>
    run(id, { state: "running", targetSessionId: "s1", sessionMode: "reuse", callbackState: null, finishedAt: null, result: null, ...over });

  it("a supervised run is refused every operation, save and list included", async () => {
    const own = rig([live("child", { callbackSessionId: "parent" }), run("sibling")]);
    for (const input of [
      { operation: "run", prompt: "Work" },
      { operation: "run", task_id: task.id },
      { operation: "run", tasks: [{ task_id: task.id }, { task_id: task.id }] },
      { operation: "message", run_id: "sibling", message: "go on" },
      { operation: "save", task: { name: "nightly", action: { type: "bash", script: "true", cwd: "/tmp" } } },
      { operation: "list" },
      { operation: "cancel", run_id: "sibling" },
      { operation: "recover", run_id: "sibling", reason: "x" },
    ]) await expect(own(input)).rejects.toThrow(REFUSAL);
    expect(own.created).toEqual([]);

    // A group member has no callback of its own; its group's is the supervisor.
    const member = rig([live("m", { groupId: "g", callbackSessionId: null })], [group("g", ["m"], { callbackState: "pending" })]);
    await expect(member({ operation: "list" })).rejects.toThrow(REFUSAL);
  });

  it("a run nobody waits on may delegate, and a top-level session always may", async () => {
    const scheduled = rig([live("cron", { triggerSource: "cron", invokedBySessionId: null, callbackSessionId: null })]);
    expect(await scheduled({ operation: "list" })).toEqual([]);
    expect((await scheduled({ operation: "run", prompt: "Work", launch: { model: "test/model" } }) as RunSummary).runId).toBe("new");
    const detached = rig([live("m", { groupId: "g", callbackSessionId: null })], [group("g", ["m"], { callbackSessionId: null, callbackState: null })]);
    expect(await detached({ operation: "list" })).toEqual([]);
    // A finished run's session is nobody's turn any more; a queued one has not taken it yet.
    const after = rig([run("done", { targetSessionId: "s1", sessionMode: "reuse" })]);
    expect(await after({ operation: "list" })).toEqual([]);
    const queued = rig([live("waiting", { state: "queued", startedAt: null, callbackSessionId: "parent" })]);
    expect(await queued({ operation: "list" })).toEqual([]);
  });

  it("ownership is the launching session or the run's own; anyone else is refused", async () => {
    const ask = rig([
      run("mine", { state: "running", callbackState: null, finishedAt: null, result: null }),
      run("self", { state: "running", invokedBySessionId: null, callbackSessionId: null, callbackState: null, targetSessionId: "s1", finishedAt: null, result: null, triggerSource: "cron" }),
      run("theirs", { invokedBySessionId: "s2", callbackSessionId: "s2" }),
    ], [group("g", ["theirs"], { invokedBySessionId: "s2", callbackSessionId: "s2" })]);
    expect(await ask({ operation: "message", run_id: "mine", message: "x" })).toMatchObject({ delivery: "steer" });
    expect(await ask({ operation: "message", run_id: "self", message: "x" })).toMatchObject({ delivery: "steer" });
    await expect(ask({ operation: "message", run_id: "theirs", message: "x" })).rejects.toThrow("session does not own this run");
    await expect(ask({ operation: "cancel", run_id: "theirs" })).rejects.toThrow("session does not own this run");
    await expect(ask({ operation: "cancel", group_id: "g" })).rejects.toThrow("session does not own this run");
  });

  it("message picks steer, follow-up or resume from the run's state and says which", async () => {
    const ask = rig([
      run("live", { state: "running", callbackState: null, finishedAt: null, result: null }),
      run("done"),
    ]);
    expect(await ask({ operation: "message", run_id: "live", message: "stop" }))
      .toEqual({ delivery: "steer", message: { id: "m1", runId: "live", kind: "steer", content: "stop" } });
    expect(await ask({ operation: "message", run_id: "live", message: "then", after: true }))
      .toMatchObject({ delivery: "follow_up", message: { kind: "follow_up" } });
    const resumed = await ask({ operation: "message", run_id: "done", message: "go on", callback: "steer" }) as { delivery: string; run: RunSummary };
    expect(resumed.delivery).toBe("resume");
    expect(resumed.run.callbackMode).toBe("steer");
    expect(resumed.run.next).toMatch(/interrupts your running turn/);
    // Only a resume is a new run with its own callback; on a live run the option would be dropped, so it is refused.
    await expect(ask({ operation: "message", run_id: "live", message: "x", callback: "steer" }))
      .rejects.toThrow("run live is running: callback options apply to a resumed run only");
    await expect(ask({ operation: "message", run_id: "live", message: "x", callback_session_id: "other" }))
      .rejects.toThrow(/callback options apply to a resumed run only/);
    await expect(ask({ operation: "message", run_id: "live" })).rejects.toThrow("message required");
  });

  it("resolves launch.model by name against the menu, defaulting thinking to the pin's", async () => {
    const ask = rig([]);
    const launchOf = async (launch: Record<string, unknown>) => {
      await ask({ operation: "run", prompt: "Work", launch });
      return (ask.created.at(-1)!.action as { launch: unknown }).launch;
    };
    // One hit: id or provider, any case.
    expect(await launchOf({ model: "Opus" })).toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "high" });
    expect(await launchOf({ model: "anthropic" })).toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "high" });
    // The caller's thinking wins over the pin's.
    expect(await launchOf({ model: "mini", thinking: "off" })).toEqual({ model: { provider: "openai", id: "gpt-5-mini" }, thinking: "off" });
    // An exact provider/id is its pin even where the substring would be ambiguous.
    // The pin's tier is recorded for the run's cards, whatever name reached the pin.
    expect(await launchOf({ model: "openai/gpt-5" })).toEqual({ model: { provider: "openai", id: "gpt-5" }, thinking: "medium", tier: "balanced" });
    // A provider/id nobody pinned is taken as written, no thinking implied.
    expect(await launchOf({ model: "openrouter/meta/llama-4" })).toEqual({ model: { provider: "openrouter", id: "meta/llama-4" } });
    // Many or none: the lines to pick from, and the run does not start.
    await expect(launchOf({ model: "gpt" })).rejects.toThrow(
      'model "gpt" matches 2 of the menu:\nbalanced · openai/gpt-5 · medium\nopenai/gpt-5-mini · low',
    );
    // A tier is its first pin in menu order, at its level unless the caller named one.
    expect(await launchOf({ model: "Balanced" })).toEqual({ model: { provider: "openai", id: "gpt-5" }, thinking: "medium", tier: "balanced" });
    expect(await launchOf({ model: "balanced", thinking: "low" })).toEqual({ model: { provider: "openai", id: "gpt-5" }, thinking: "low", tier: "balanced" });
    // A tier is never the caller's to claim: only a resolved name writes one.
    expect(await launchOf({ model: "Opus", tier: "cheap" })).toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "high" });
    expect(await launchOf({ model: { provider: "openai", id: "gpt-5" }, tier: "balanced" })).toEqual({ model: { provider: "openai", id: "gpt-5" } });
    // Never a substring: "cheap" names no pin here.
    await expect(launchOf({ model: "cheap" })).rejects.toThrow(
      /^model "cheap": tier cheap is unassigned — the operator's menu:\nanthropic\/claude-opus-4 · high\nbalanced · openai/,
    );
    await expect(launchOf({ model: "gemini" })).rejects.toThrow(/model "gemini" matches 0 of the menu:\nanthropic\/claude-opus-4 · high\n/);
    // `?` is the menu itself, in the same lines a refusal lists, in place of a run.
    expect(await ask({ operation: "run", prompt: "Work", launch: { model: "?" } })).toBe(
      "the operator's menu — --model takes a tier, a provider/id or a unique substring of one:\n"
      + "anthropic/claude-opus-4 · high\nbalanced · openai/gpt-5 · medium\nopenai/gpt-5-mini · low\nbalanced · xai/grok-4 · high",
    );
    // No model at all is refused with the same lines, whatever else the launch says.
    await expect(launchOf({ thinking: "low" })).rejects.toThrow(
      /^--model is required — a tier \(hardest \| balanced \| cheap\) or a model on the operator's menu:\nanthropic\/claude-opus-4 · high\nbalanced · openai/,
    );
    // An object passes through as it always did.
    expect(await launchOf({ model: { provider: "x", id: "y" } })).toEqual({ model: { provider: "x", id: "y" } });
    expect(ask.created).toHaveLength(10);
    // One model at several levels is one model: its first row, by id or substring.
    menu.push({ provider: "anthropic", id: "claude-opus-4", thinking: "low", tier: "cheap" });
    onTestFinished(() => void menu.pop());
    expect(await launchOf({ model: "anthropic/claude-opus-4" })).toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "high" });
    expect(await launchOf({ model: "opus" })).toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "high" });
    // Its tier is that row's, at that row's level.
    expect(await launchOf({ model: "cheap" })).toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "low", tier: "cheap" });
    await expect(ask({ operation: "models" })).rejects.toThrow("unknown task operation");
  });

  it("carries a row's runtime as launch.runtime; the same model on two runtimes is two names", async () => {
    const ask = rig([]);
    const launchOf = async (launch: Record<string, unknown>) => {
      await ask({ operation: "run", prompt: "Work", launch });
      return (ask.created.at(-1)!.action as { launch: unknown }).launch;
    };
    menu.push({ provider: "anthropic", id: "claude-opus-4", thinking: "high", tier: "hardest", runtime: "claude" } as (typeof menu)[number]);
    onTestFinished(() => void menu.pop());
    expect(await launchOf({ model: "hardest" }))
      .toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "high", tier: "hardest", runtime: "claude" });
    expect(await launchOf({ model: "anthropic/claude-opus-4 @claude" }))
      .toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "high", tier: "hardest", runtime: "claude" });
    // The exact name without a runtime is the Pi row.
    expect(await launchOf({ model: "anthropic/claude-opus-4" })).toEqual({ model: { provider: "anthropic", id: "claude-opus-4" }, thinking: "high" });
    await expect(launchOf({ model: "opus" })).rejects.toThrow(
      'model "opus" matches 2 of the menu:\nanthropic/claude-opus-4 · high\nhardest · anthropic/claude-opus-4 @claude · high',
    );
    await expect(launchOf({ model: "openai/gpt-5 @codex" })).rejects.toThrow('model "openai/gpt-5 @codex": no row runs on codex');
    // A caller never names the runtime: only a resolved row writes one.
    expect(await launchOf({ model: "mini", runtime: "codex" })).toEqual({ model: { provider: "openai", id: "gpt-5-mini" }, thinking: "low" });
    expect(await ask({ operation: "run", prompt: "Work", launch: { model: "?" } })).toMatch(/\nhardest · anthropic\/claude-opus-4 @claude · high$/);
  });

  it("gives an inline bash action the caller's directory and a name off its script", async () => {
    const ask = rig([]);
    expect((await ask({ operation: "run", task: { action: { type: "bash", script: "make check\nsecond line" } } }) as RunSummary).runId).toBe("new");
    expect(await ask({ operation: "run", task: { action: { type: "bash", script: "make", cwd: "sub/dir" } } })).toBeTruthy();
    expect(await ask({ operation: "run", task: { name: "build", action: { type: "bash", script: "make", cwd: "/elsewhere" } } })).toBeTruthy();
    // An absolute path is normalized too: a goal is found in its tree by the stored string.
    expect(await ask({ operation: "run", task: { name: "slash", action: { type: "bash", script: "make", cwd: "/elsewhere/tree/" } } })).toBeTruthy();
    expect(await ask({ operation: "run", prompt: "Work", launch: { model: "test/model" }, cwd: "/elsewhere/./tree/" })).toBeTruthy();
    expect(ask.created.map((draft) => [draft.name, draft.action])).toEqual([
      ["make check", { type: "bash", script: "make check\nsecond line", cwd: "/tmp" }],
      ["make", { type: "bash", script: "make", cwd: "/tmp/sub/dir" }],
      ["build", { type: "bash", script: "make", cwd: "/elsewhere" }],
      ["slash", { type: "bash", script: "make", cwd: "/elsewhere/tree" }],
      ["Work", { type: "agent", session: { mode: "fresh", cwd: "/elsewhere/tree" }, prompt: "Work", launch: { model: { provider: "test", id: "model" } } }],
    ]);
  });

  it("starts a main session's run without a cwd, or with a relative one, in the workspace, never in its home", async () => {
    rmSync(PIER_WORKSPACE, { recursive: true, force: true });
    const ask = rig([], [], [], true);
    expect(await ask({ operation: "run", prompt: "Work", launch: { model: "test/model" } })).toBeTruthy();
    expect(await ask({ operation: "run", task: { action: { type: "bash", script: "make", cwd: "sub" } } })).toBeTruthy();
    expect(await ask({ operation: "run", prompt: "Work", launch: { model: "test/model" }, cwd: "/elsewhere" })).toBeTruthy();
    expect(ask.created.map((draft) => {
      const action = draft.action as { cwd?: string; session?: { cwd?: string } };
      return action.cwd ?? action.session?.cwd;
    }))
      .toEqual([PIER_WORKSPACE, join(PIER_WORKSPACE, "sub"), "/elsewhere"]);
    expect(existsSync(PIER_WORKSPACE)).toBe(true);
  });

  it("does not take task_id", async () => {
    const ask = rig([run("r1")]);
    await expect(ask({ operation: "recover", task_id: task.id, reason: "x" })).rejects.toThrow(/run_id/);
  });

  it("save --task-id cannot rewrite a one-shot's hidden definition", async () => {
    const ask = rig([]);
    await expect(ask({ operation: "save", task_id: task.id, task: { name: "nightly", action: { type: "bash", script: "true", cwd: "/tmp" } } }))
      .rejects.toThrow("t1 is a one-shot run's own definition; save without --task-id to file a task");
  });

  it("pauses, resumes and archives a filed definition, never a one-shot's", async () => {
    const nightly: TaskDefinition = { ...task, id: "t2", kind: "task", name: "nightly" };
    const ask = rig([], [], [nightly]);
    expect(await ask({ operation: "pause", task_id: "t2" })).toMatchObject({ id: "t2", enabled: false });
    expect(await ask({ operation: "resume", task_id: "t2" })).toMatchObject({ id: "t2", enabled: true });
    expect(await ask({ operation: "archive", task_id: "t2" })).toMatchObject({ id: "t2", archived: true });
    expect(ask.changed).toEqual(["t2 paused", "t2 resumed", "t2 archived"]);
    for (const operation of ["pause", "resume", "archive"]) {
      await expect(ask({ operation, task_id: task.id })).rejects.toThrow("t1 is a one-shot run's own definition");
    }
    await expect(ask({ operation: "pause" })).rejects.toThrow("task_id required");
    expect(ask.changed).toHaveLength(3);
  });

  it("lists each filed definition with its next occurrence and its last run's state", async () => {
    const nightly: TaskDefinition = { ...task, id: "t2", kind: "task", name: "nightly", trigger: { type: "cron", expression: "0 3 * * *", timezone: "UTC" }, nextRunAt: now + 60_000 };
    const idle: TaskDefinition = { ...task, id: "t3", kind: "task", name: "idle" };
    const ask = rig([
      run("old", { taskId: "t2", queuedAt: now - 2000 }),
      run("last", { taskId: "t2", state: "failed", queuedAt: now - 1000, startedAt: now - 900, finishedAt: now - 500 }),
    ], [], [nightly, idle]);
    const listed = await ask({ operation: "list" }) as Record<string, unknown>[];
    expect(listed.map((t) => [t.id, t.nextRun, t.lastRun])).toEqual([
      ["t2", now + 60_000, { runId: "last", state: "failed", startedAt: now - 900, finishedAt: now - 500 }],
      ["t3", null, null],
    ]);
    expect(listed[0]).not.toHaveProperty("nextRunAt");
  });

  // The skill is what the agent acts on; a level added here and not there is a
  // drift no agent can see.
  it("the pier-tasks skill lists every thinking level", () => {
    const skill = readFileSync(new URL("../../skills/pier-tasks/SKILL.md", import.meta.url), "utf8");
    expect(skill).toContain(`\`${THINKING_LEVELS.join("/")}\``);
  });
});

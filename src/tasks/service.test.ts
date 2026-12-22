import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db.js";
import { EventHub } from "../core/hub.js";
import { Router } from "../core/router.js";
import type {
  AgentFactory,
  AgentSession,
  ChatTurn,
  ModelRef,
  ThinkingLevel,
} from "../core/types.js";
import { restartInput } from "../core/reply.js";
import { RUN_RESULT } from "../agent/roles.js";
import { abnormalNote, runRef, runResultText, TaskCallbacks } from "./callbacks.js";
import { idSymbol, newId } from "./definitions.js";
import { TaskMessenger } from "./messages.js";
import { owesNotice, TaskService } from "./service.js";
import type { GroupSummary, RunSummary } from "./operations.js";
import { TaskStore } from "./store.js";
import { fakeSession, type FakeSession } from "../core/session.testkit.js";
import {
  MAX_DELIVERY_ATTEMPTS,
  retryDelay,
  type AgentLaunchPolicy,
  type TaskDefinition,
  type TaskRun,
} from "./types.js";
import { fakeChains } from "./chain.testkit.js";

/** A boot pass with nothing saved for any session. */
const RESTART = { at: Date.now(), downMs: 7_000, queuedFor: () => [] };
/** No model menu, and no session is a member of the continuous conversation. */
const BARE = { modelMenu: () => [], ...fakeChains() };

function setup(session = fakeSession(), instance: ConstructorParameters<typeof TaskService>[4] = BARE) {
  const cwd = mkdtempSync(join(tmpdir(), "pier-task-"));
  const factory: AgentFactory = {
    availableModels: vi.fn(async () => []),
    create: vi.fn(async () => session),
    resume: vi.fn(async () => session),
    list: vi.fn(async () => [{ id: session.id, cwd, createdAt: 1 }]),
    // Derived from the same list, like the real seam: a fake that answers the
    // two independently can agree with nothing.
    find: vi.fn(async (id: string) => (await factory.list()).find((s) => s.id === id)),
    search: vi.fn(async () => []),
    readHistory: vi.fn(async () => undefined),
    readSystemPrompt: vi.fn(async () => undefined), readUsage: vi.fn(async () => new Map()),
  };
  const hub = new EventHub();
  const router = new Router(hub, () => factory.resume(session.id));
  const db = openDb(":memory:");
  const store = new TaskStore(db);
  const service = new TaskService(store, factory, router, hub, instance);
  return { cwd, session, factory, hub, router, db, store, service };
}

/** The caller asks twice: its child's session must not be its own, or the
 *  caller would be a worker (docs/design/10-continuous-session.md §Feature lead). */
function callerAndChild() {
  const rig = setup();
  vi.mocked(rig.factory.create).mockResolvedValue(fakeSession("child"));
  return rig;
}

/** A stored run row. The literal is long and a dozen tests need one, differing
 *  only in the handful of fields each is about. */
function storedRun(id: string, task: TaskDefinition, now: number, over: Partial<TaskRun> = {}): TaskRun {
  return {
    id, taskId: task.id, taskRevision: 1, parentRunId: null, groupId: null,
    resumedFromRunId: null,
    triggerSource: "agent", invokedBySessionId: null, sourceSessionId: null,
    targetSessionId: null, sessionMode: null,
    callbackSessionId: null, background: false, callbackState: null,
    callbackAttempts: 0, callbackError: null, callbackNextAttemptAt: null,
    state: "succeeded", input: null,
    context: { definition: task }, probe: null, matched: null,
    result: { type: "bash", exitCode: 0, stdout: "done", stderr: "", stdoutTruncated: false, stderrTruncated: false },
    error: null, skipReason: null, queuedAt: now, startedAt: now, finishedAt: now,
    ...over,
  };
}

/** Moves the sweep's clock past a backoff instead of sleeping it out. */
function skewClock(): (ms: number) => void {
  const real = Date.now;
  let skew = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + skew);
  onTestFinished(() => spy.mockRestore());
  return (ms) => { skew += ms; };
}

const bashDraft = (cwd: string, script: string) => ({
  name: "command",
  trigger: { type: "manual" },
  action: { type: "bash", cwd, script },
  timeoutSeconds: 5,
});

describe("newId", () => {
  // Spelled out rather than derived: a character that drifts out of the
  // alphabet has to fail against something written independently of it.
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";

  it("maps all 256 byte values onto Crockford's 32 lowercase symbols, evenly", () => {
    const counts = new Map<string, number>();
    for (let byte = 0; byte < 256; byte++) {
      const symbol = idSymbol(byte);
      counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
    }
    // Exact set, exact order, and no symbol reachable more often than another:
    // duplication, omission and modulo bias all show up here and nowhere else.
    expect([...Array(32).keys()].map(idSymbol).join("")).toBe(alphabet);
    expect([...counts.keys()].sort().join("")).toBe([...alphabet].sort().join(""));
    expect([...counts.values()]).toEqual(Array(32).fill(8));
    expect("ilou".split("").some((c) => counts.has(c))).toBe(false);
  });

  it("mints 16 characters from that alphabet, distinct across a large sample", () => {
    const ids = Array.from({ length: 10_000 }, newId);
    expect(ids.filter((id) => id.length !== 16 || [...id].some((c) => !alphabet.includes(c)))).toEqual([]);
    // Not a guarantee — 80 bits makes a repeat here a ~1e-13 event, so one
    // would mean the source stopped being random, not that luck ran out.
    expect(new Set(ids).size).toBe(10_000);
  });
});

describe("outbox backoff", () => {
  it("doubles from 1s and caps at 60s", () => {
    expect([0, 1, 2, 6, 7, 99].map(retryDelay)).toEqual([1000, 2000, 4000, 60000, 60000, 60000]);
  });
});

describe("callback recovery across database connections", () => {
  function diskRig() {
    const home = mkdtempSync(join(tmpdir(), "pier-callback-restart-"));
    const proof = join(home, "recipient.json");
    writeFileSync(proof, "[]");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PIER_HOME", home);
    const boots: { close(): void }[] = [];
    onTestFinished(() => {
      for (const boot of boots) boot.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    const history = (): ChatTurn[] => JSON.parse(readFileSync(proof, "utf8")) as ChatTurn[];
    const boot = (mode: "record" | "accept" | "reject" = "record") => {
      const db = openDb(join(home, "db", "pier.db"));
      const store = new TaskStore(db);
      const parent = fakeSession("parent");
      // Fixture-owned proof, deliberately independent of process-local inputs.
      // This tests the AgentSession contract, not Pi on-disk semantics.
      parent.history = async () => history();
      parent.systemInput = vi.fn(async (text, origin, delivery) => {
        parent.systemInputs.push({ text, origin, mode: delivery });
        if (mode === "record") {
          writeFileSync(proof, JSON.stringify([...history(), { role: "system", text, origin }]));
        }
      });
      const factory: AgentFactory = {
        availableModels: async () => [],
        create: async () => fakeSession(newId()),
        resume: async (id) => {
          if (mode === "reject") throw new Error("fixture recipient unavailable");
          if (id !== parent.id) throw new Error(`unexpected recipient ${id}`);
          return parent;
        },
        list: async () => [{ id: parent.id, cwd: home, createdAt: 1 }],
        find: async (id) => id === parent.id ? { id, cwd: home, createdAt: 1 } : undefined,
        search: async () => [],
        readHistory: async () => undefined,
        readSystemPrompt: async () => undefined, readUsage: async () => new Map(),
      };
      const hub = new EventHub();
      const router = new Router(hub, (key) => factory.resume(key.conversationId));
      const service = new TaskService(store, factory, router, hub, BARE);
      let closed = false;
      const rig = { store, service, parent, hub, close() {
        if (closed) return;
        service.stop();
        db.close();
        closed = true;
      } };
      boots.push(rig);
      return rig;
    };
    return { home, boot, history };
  }

  it("writes off a running bash row after reopen and tells its parent once; a queued row runs on its own id", async () => {
    const disk = diskRig();
    const first = disk.boot();
    const task = await first.service.create(bashDraft(disk.home, "true"));
    for (const state of ["queued", "running"] as const) {
      first.store.saveRun(storedRun(state, task, Date.now(), {
        state, startedAt: state === "queued" ? null : Date.now(), finishedAt: null, result: null,
        invokedBySessionId: "parent", callbackSessionId: "parent", background: true,
      }));
    }
    first.close();
    const second = disk.boot();
    const statuses: { runId: string; state: string }[] = [];
    second.hub.subscribe("parent", (event) => {
      if (event.type === "task-status") statuses.push({ runId: event.run.runId, state: event.run.state });
    });
    second.service.start(60_000);
    // Not before the pass: the boot waits for credentials to resume anything.
    expect(second.service.getRun("running").state).toBe("running");
    second.service.resumeAfterRestart(RESTART);
    await vi.waitFor(() => {
      expect(second.service.getRun("running")).toMatchObject({
        state: "interrupted", callbackState: "delivered", finishedAt: expect.any(Number),
        error: "Pier restarted while the run was active",
      });
      expect(second.service.getRun("queued")).toMatchObject({ state: "succeeded", callbackState: "delivered" });
    });
    expect(statuses).toEqual(expect.arrayContaining([
      { runId: "running", state: "interrupted" }, { runId: "queued", state: "succeeded" },
    ]));
    expect(statuses).not.toContainEqual({ runId: "queued", state: "interrupted" });
    const interrupted = second.parent.systemInputs.find((input) => input.text.includes("state: interrupted"));
    expect(interrupted?.origin).toMatchObject({ runIds: ["running"] });
    expect(interrupted?.text).toContain("Pier restarted while the run was active");
    const delivered = second.parent.systemInputs.length;
    second.close();
    const third = disk.boot();
    third.service.start(60_000);
    third.service.resumeAfterRestart(RESTART);
    expect(third.store.listPendingCallbacks()).toEqual([]);
    expect(third.parent.systemInputs).toEqual([]);
    expect(disk.history()).toHaveLength(delivered);
  });

  it.each(["accept", "reject"] as const)("recovers pending callbacks after a boot that can only %s input", async (mode) => {
    const disk = diskRig();
    const seed = disk.boot();
    const task = await seed.service.create(bashDraft(disk.home, "true"));
    seed.store.saveRun(storedRun("pending", task, Date.now(), {
      callbackSessionId: "parent", callbackState: "pending",
    }));
    seed.close();
    const first = disk.boot(mode);
    const errors: string[] = [];
    first.hub.subscribe("parent", (event) => { if (event.type === "error") errors.push(event.message); });
    first.service.start(60_000);
    await vi.waitFor(() => expect(first.service.getRun("pending")).toMatchObject({
      callbackState: mode === "accept" ? "pending" : "failed", callbackAttempts: 1,
    }));
    expect(disk.history()).toEqual([]);
    if (mode === "reject") {
      expect(errors.join(" ")).toContain("fixture recipient unavailable");
      expect(first.service.getRun("pending").callbackError).toContain("fixture recipient unavailable");
    } else expect(first.parent.systemInputs).toHaveLength(1);
    first.close();
    const second = disk.boot();
    const pending = second.service.getRun("pending");
    expect(pending.callbackNextAttemptAt).toEqual(expect.any(Number));
    // Move the clock to the persisted due time, without sleeping out backoff.
    const clock = vi.spyOn(Date, "now").mockReturnValue(pending.callbackNextAttemptAt!);
    try {
      second.service.start(60_000);
      await vi.waitFor(() => expect(second.service.getRun("pending")).toMatchObject({
        callbackState: "delivered", callbackAttempts: 2, callbackError: null, callbackNextAttemptAt: null,
      }));
    } finally { clock.mockRestore(); }
    expect(second.parent.systemInputs).toHaveLength(1);
    expect(disk.history()).toHaveLength(1);
  });

  it.each(["run", "group"] as const)("settles a pending %s from persisted recipient proof without reinjection", async (kind) => {
    const disk = diskRig();
    const first = disk.boot();
    const task = await first.service.create({
      name: "worker", action: { type: "agent", session: { mode: "fresh", cwd: disk.home }, prompt: "work" },
    });
    const id = kind === "run"
      ? first.service.run(task.id, null, "agent", null, { callbackSessionId: "parent" }).id
      : first.service.runGroup([task, task], "all", "parent", "parent", "followUp").group.id;
    const record = () => kind === "run" ? first.store.getRun(id)! : first.store.getGroup(id)!;
    await vi.waitFor(() => expect(record().callbackState).toBe("delivered"));
    expect(disk.history()).toHaveLength(1);
    // Crash window: the recipient committed its proof, but Pier retained the
    // pre-confirmation row. Both new connections and a fresh router are used.
    if (kind === "run") {
      first.store.saveRun({ ...first.store.getRun(id)!, callbackState: "pending" });
    } else first.store.saveGroup({ ...first.store.getGroup(id)!, callbackState: "pending" });
    first.close();
    const second = disk.boot();
    second.service.start(60_000);
    await vi.waitFor(() => expect((kind === "run" ? second.store.getRun(id) : second.store.getGroup(id)))
      .toMatchObject({ callbackState: "delivered", callbackAttempts: 1 }));
    expect(second.parent.systemInputs).toEqual([]);
    expect(disk.history()).toHaveLength(1);
  });
});

describe("task service", () => {
  it("records Bash input, context, output and timestamps", async () => {
    const { cwd, service } = setup();
    const task = await service.create(bashDraft(cwd, `printf '%s' "$PIER_TASK_INPUT"`));
    const queued = service.run(task.id, { pr: 42 });
    const run = await service.waitForRun(queued.id);

    expect(run.state).toBe("succeeded");
    expect(run.input).toEqual({ pr: 42 });
    expect(run.context.definition.revision).toBe(1);
    expect(run.result).toMatchObject({ type: "bash", exitCode: 0, stdout: '{"pr":42}' });
    expect(run.startedAt).toEqual(expect.any(Number));
    expect(run.finishedAt).toEqual(expect.any(Number));
  });

  it("treats watch exit 1 as no match and exit 0 as a match", async () => {
    const { cwd, service } = setup();
    const noMatch = await service.create({
      ...bashDraft(cwd, "echo action"),
      name: "watch-no",
      trigger: { type: "watch", cwd, script: "exit 1", intervalSeconds: 60, mode: "repeat" },
    });
    const noRun = await service.waitForRun(service.run(noMatch.id).id);
    expect(noRun.state).toBe("succeeded");
    expect(noRun.matched).toBe(false);
    expect(noRun.result).toEqual({ type: "watch", matched: false });

    const once = await service.create({
      ...bashDraft(cwd, "echo fixed"),
      name: "watch-yes",
      trigger: { type: "watch", cwd, script: "echo review; exit 0", intervalSeconds: 60, mode: "once" },
    });
    const yesRun = await service.waitForRun(service.run(once.id).id);
    expect(yesRun.probe).toMatchObject({ exitCode: 0, stdout: "review\n" });
    expect(yesRun.result).toMatchObject({ type: "bash", stdout: "fixed\n" });
    expect(service.get(once.id).enabled).toBe(false);
  });

  it("bounds the history of a watch that keeps finding nothing", async () => {
    const { cwd, service, store } = setup();
    const task = await service.create({
      ...bashDraft(cwd, "echo action"),
      name: "watcher",
      trigger: { type: "watch", cwd, script: "exit 1", intervalSeconds: 5, mode: "repeat" },
    });
    const now = Date.now();
    for (let i = 0; i < 60; i++) {
      store.saveRun(storedRun(`probe-${i}`, task, now - 60_000 + i * 100, { matched: false, triggerSource: "watch" }));
    }
    // The oldest probe still carries a message, so retention has to keep it.
    store.saveMessage({
      id: "m1", runId: "probe-0", kind: "steer", fromSessionId: "parent", toSessionId: "child",
      state: "delivered", content: "look again", createdAt: now - 60_000,
      deliveredAt: now - 60_000, error: null, attempts: 1, nextAttemptAt: null,
    });
    const run = await service.waitForRun(service.run(task.id, null, "watch").id);
    expect(run.matched).toBe(false);
    const kept = store.listRuns(task.id, 200).map((stored) => stored.id);
    expect(kept).toHaveLength(51);
    expect(kept).toContain("probe-0");
    expect(kept).toContain("probe-59");
    expect(kept).toContain(run.id);
    expect(kept).not.toContain("probe-1");
  });

  it("keeps an unmatched probe that a parent run's result names", async () => {
    const { cwd, service, store } = setup();
    const watch = await service.create({
      ...bashDraft(cwd, "echo action"),
      name: "watcher",
      trigger: { type: "watch", cwd, script: "exit 1", intervalSeconds: 5, mode: "repeat" },
    });
    const parent = await service.create({
      name: "parent", trigger: { type: "manual" }, action: { type: "task", taskId: watch.id },
    });
    const done = await service.waitForRun(service.run(parent.id).id);
    const child = (done.result as { type: "task"; runId: string }).runId;
    expect(store.getRun(child)?.matched).toBe(false);
    const now = Date.now();
    for (let i = 0; i < 60; i++) {
      store.saveRun(storedRun(`probe-${i}`, watch, now - 60_000 + i * 100, { matched: false, triggerSource: "watch" }));
    }
    const run = await service.waitForRun(service.run(watch.id, null, "watch").id);
    const kept = store.listRuns(watch.id, 200).map((stored) => stored.id);
    expect(kept).toHaveLength(51);
    expect(kept).toContain(child);
    expect(kept).toContain(run.id);
    expect(kept).not.toContain("probe-0");
  });

  it("settles an unmatched probe's waiter even when retention fails", async () => {
    const { cwd, service, store } = setup();
    const task = await service.create({
      ...bashDraft(cwd, "echo action"),
      name: "watcher",
      trigger: { type: "watch", cwd, script: "exit 1", intervalSeconds: 5, mode: "repeat" },
    });
    store.pruneUnmatchedProbes = () => { throw new Error("database is locked"); };
    const run = await service.waitForRun(service.run(task.id, null, "watch").id);
    expect(run).toMatchObject({ state: "succeeded", matched: false });
    expect(store.getRun(run.id)?.state).toBe("succeeded");
  });

  it("links an Agent result to its session and exact rendered prompt", async () => {
    const { service, session } = setup();
    const task = await service.create({
      name: "review",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Review the PR" },
    });
    const run = await service.waitForRun(service.run(task.id, { pr: 7 }).id);
    expect(run.state).toBe("succeeded");
    expect(run.result).toEqual({ type: "agent", text: "agent result", sessionId: "s1" });
    expect(run.context.model).toEqual({ provider: "test", id: "model" });
    expect(run.context.renderedPrompt).toContain('"pr":7');
    expect(session.systemInputs).toHaveLength(1);
    expect(session.systemInputs[0]).toMatchObject({
      // The card rendering this input names what produced it without fetching
      // the run: the task, and the model and effort the session settled on.
      origin: {
        kind: "task-delegation",
        taskId: task.id,
        runId: run.id,
        sourceSessionId: null,
        source: { taskName: "review", model: { provider: "test", id: "model" }, thinking: "off" },
      },
      mode: "prompt",
    });
  });

  it("names a run's tier, model and level on its cards while the model is the tier's pin", async () => {
    const { cwd, service, session } = setup();
    const launched = async (model: { provider: string; id: string }) => {
      const task = await service.create({
        name: "tiered",
        trigger: { type: "manual" },
        action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work", launch: { model, tier: "balanced" } },
      });
      const run = await service.waitForRun(service.run(task.id, null, "agent", null, { invokedBySessionId: "owner", sourceSessionId: "owner", background: true }).id);
      return { run, input: session.systemInputs.at(-1)!, card: service.backgroundRuns("owner").find((r) => r.runId === run.id)! };
    };
    const pinned = await launched({ provider: "test", id: "model" });
    expect(pinned.input.origin).toMatchObject({ source: { taskName: "tiered", tier: "balanced", model: { provider: "test", id: "model" }, thinking: "off" } });
    expect(pinned.card).toMatchObject({ tier: "balanced", model: { provider: "test", id: "model" }, thinking: "off" });
    // The session opened on another model: the tier named the pin, not this one.
    const other = await launched({ provider: "test", id: "retired" });
    expect(other.card).toMatchObject({ model: { provider: "test", id: "model" }, thinking: "off" });
    expect(other.card.tier).toBeUndefined();
    expect((other.input.origin as { source?: object }).source).not.toHaveProperty("tier");
    await expect(service.create({
      name: "bare tier", trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work", launch: { tier: "balanced" } },
    })).rejects.toThrow("agent tier must be a model tier, beside a model");
  });

  it("prefixes a role-less run with the whole run contract, a worker's with the run and its reader only", async () => {
    const { cwd, service, session, store } = setup();
    const task = await service.create({
      name: "review",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Review the PR" },
    });
    // A user's session has no role prompt, so the message carries the contract and what of the chat surface does not apply.
    const manual = await service.waitForRun(service.run(task.id).id);
    expect(manual.context.renderedPrompt).toBe(`[Pier task run ${manual.id} — "review"] Your final reply is recorded verbatim as the run result, read by the operator; next-step buttons and file:// attachments do not render there.${RUN_RESULT}\n\nReview the PR`);
    expect(RUN_RESULT).toContain("The answer resumes this session");
    // The refusal a supervised run meets is the CLI's, not the message's.
    const owed = await service.waitForRun(service.run(task.id, null, "agent", null, { callbackSessionId: "s9" }).id);
    expect(owed.context.renderedPrompt).toContain("read by the agent session it is delivered to; next-step buttons");
    expect(owed.context.renderedPrompt).not.toContain("`pier task`");

    const delegated = await service.handle({
      operation: "run",
      task: { name: "child", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Review the PR", launch: { model: "test/model" } } },
    }, "s9") as RunSummary;
    const done = await service.waitForRun(delegated.runId);
    expect(store.roleOf(done.targetSessionId!)).toBe("worker");
    expect(done.context.renderedPrompt).toBe(`[Pier task run ${done.id} — "child"]\n\nReview the PR`);
    // A --session continuation of the worker is the worker's session still: the same short head each time.
    const again = await service.handle({
      operation: "run",
      task: { name: "again", action: { type: "agent", session: { mode: "reuse", sessionId: done.targetSessionId! }, prompt: "And the tests" } },
    }, "s9") as RunSummary;
    const continued = await service.waitForRun(again.runId);
    expect(continued.context.renderedPrompt).toBe(`[Pier task run ${continued.id} — "again"]\n\nAnd the tests`);
    // A --run continuation carries the message as is: the session heard the head on its first run.
    const followUp = await service.handle({ operation: "message", run_id: done.id, message: "And the docs" }, "s9") as { run: RunSummary };
    const resumed = await service.waitForRun(followUp.run.runId);
    expect(resumed.context.resumePrompt).toBe("And the docs");
    expect(resumed.context.renderedPrompt).toBe("And the docs");
  });

  it("strips chat-only markup from a child result", async () => {
    const { service, session } = setup(fakeSession("s1", { reply: "Done.\n\n---\n[Merge it] | [Show diff]" }));
    const task = await service.create({
      name: "buttons",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Go" },
    });
    const run = await service.waitForRun(service.run(task.id).id);
    expect(run.result).toEqual({ type: "agent", text: "Done.", sessionId: "s1" });
  });

  it("--model ?: the operator's menu when set, the catalog otherwise", async () => {
    const { factory } = setup();
    (factory.availableModels as ReturnType<typeof vi.fn>).mockResolvedValue([
      { provider: "test", id: "model" },
    ]);
    const menu: { provider: string; id: string; tier?: "cheap" }[] = [];
    const service = new TaskService(new TaskStore(openDb(":memory:")), factory, new Router(new EventHub(), () => factory.resume("s1")), new EventHub(), { ...BARE, modelMenu: () => menu });
    expect(await service.handle({ operation: "run", launch: { model: "?" } }, "s1")).toBe(
      "the live catalog (no model pinned) — --model takes a tier, a provider/id or a unique substring of one:\ntest/model",
    );
    menu.push({ provider: "test", id: "model", tier: "cheap" });
    expect(await service.handle({ operation: "run", launch: { model: "?" } }, "s1")).toBe(
      "the operator's menu — --model takes a tier, a provider/id or a unique substring of one:\ncheap · test/model",
    );
  });

  it("clips a chatty callback to its head and tail, and recovers the full result", async () => {
    const long = `start ${"x".repeat(9000)}\nNeeds your decision: ship it?`;
    const { service, session } = setup(fakeSession("s1", { reply: long }));
    const task = await service.create({
      name: "chatty",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Go" },
    });
    const run = await service.waitForRun(service.run(task.id).id);
    const callback = runResultText(run);
    expect(callback.length).toBeLessThan(8200);
    expect(callback).toContain(`chars omitted — pier task recover --run ${run.id} --reason`);
    expect(callback.startsWith("start x")).toBe(true);
    expect(callback.endsWith("\nNeeds your decision: ship it?")).toBe(true);
    expect(runResultText({ ...run, result: { type: "agent", text: "x".repeat(8000), sessionId: "s1" } })).toBe("x".repeat(8000));
    const single = await service.handle({ operation: "recover", run_id: run.id, reason: "callback text was truncated" }, "s1") as RunSummary;
    expect((single.result as { text: string }).text).toBe(long);
  });

  it("names a silent child turn instead of storing an empty result", async () => {
    const { service, session } = setup(fakeSession("s1", { reply: "<silent>humans talking</silent>" }));
    const task = await service.create({
      name: "quiet",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Watch" },
    });
    const run = await service.waitForRun(service.run(task.id).id);
    expect(run.result).toEqual({ type: "agent", text: "stayed silent — humans talking", sessionId: "s1" });
  });

  it("stamps a callback with the language its users last wrote in", async () => {
    const { cwd, service, session } = setup(fakeSession("s1", { history: [{ role: "user", text: "[Ada<U1> 12:00 lang=zh]\n跑一下这个命令" }] }));
    const task = await service.handle({ operation: "save", task: bashDraft(cwd, "echo all tests passed in English") }, "s1") as TaskDefinition;
    const queued = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    await vi.waitFor(() => expect(service.getRun(queued.runId).callbackState).toBe("delivered"));
    expect(session.systemInputs.at(-1)!.text).toMatch(/^\[lang=zh\]\nTask "command" finished/);
  });

  it("tracks the invoking session and durably calls back for background work", async () => {
    const { cwd, service, session, hub, store, factory, router } = setup();
    const task = await service.handle({ operation: "save", task: bashDraft(cwd, "echo delegated") }, "s1") as TaskDefinition;
    expect(task.createdBySessionId).toBe("s1");
    const statuses: string[] = [];
    hub.subscribe("s1", (event) => {
      if (event.type === "task-status") statuses.push(event.run.state);
    });

    const queued = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    expect(queued).not.toHaveProperty("context");
    const done = await service.waitForRun(queued.runId);
    await vi.waitFor(() => expect(service.getRun(done.id).callbackState).toBe("delivered"));
    const stored = service.getRun(done.id);
    expect(stored).toMatchObject({
      invokedBySessionId: "s1",
      callbackSessionId: "s1",
      background: true,
      callbackAttempts: 1,
    });
    expect(statuses).toContain("running");
    expect(statuses).toContain("succeeded");
    expect(session.systemInputs.at(-1)).toMatchObject({
      origin: { kind: "task-callback", runId: done.id, source: { taskName: "command" } },
      mode: "followUp",
    });
    // A bash run has no model and no effort, and the card must not invent one.
    expect(session.systemInputs.at(-1)?.origin).toHaveProperty("source", { taskName: "command" });
    // The result's relative paths are the run's, so the card carries where it ran.
    expect(session.systemInputs.at(-1)?.origin).toHaveProperty("cwd", cwd);

    // Simulate a crash after Pi persisted the custom message but before Pier
    // committed delivery: startup detects runId in transcript and does not resend.
    const callbackCount = session.systemInputs.length;
    stored.callbackState = "pending";
    stored.callbackNextAttemptAt = null;
    store.saveRun(stored);
    const restarted = new TaskService(store, factory, router, hub, BARE);
    restarted.start(60_000);
    await vi.waitFor(() => expect(restarted.getRun(done.id).callbackState).toBe("delivered"));
    expect(session.systemInputs).toHaveLength(callbackCount);
    restarted.stop();

    const silent = await service.handle({ operation: "run", task_id: task.id, callback: "none" }, "s1") as RunSummary;
    expect((await service.waitForRun(silent.runId))).toMatchObject({
      background: true,
      callbackSessionId: null,
      callbackState: null,
    });
  });

  it("hands off a control message without awaiting the recipient, then sweeps a failed one", async () => {
    const { cwd, service, factory, store } = setup();
    const child = fakeSession("steer-child", { hold: true });
    const hangingInput = child.systemInput;
    child.systemInput = async (text, origin, mode) => {
      if (origin.kind === "task-message") throw new Error("session gone");
      await hangingInput(text, origin, mode);
    };
    vi.mocked(factory.create).mockResolvedValueOnce(child);
    const task = await service.create({
      name: "steerable",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" },
    });
    const run = service.run(task.id, null, "agent", null, {
      invokedBySessionId: "owner",
      sourceSessionId: "s1",
      background: true,
    });
    await vi.waitFor(() => expect(service.getRun(run.id).targetSessionId).toBe("steer-child"));

    // The sender never waits for the recipient's turn, so the receipt is a
    // hand-off, not a delivery: `delivered` needs the recipient's transcript to
    // show it, and this injection is rejected before anything is recorded.
    expect(await service.control(run.id, "owner", "steer", "Change direction")).toMatchObject({ state: "pending" });
    await vi.waitFor(() => expect(store.listMessages(run.id)[0]).toMatchObject({
      state: "failed",
      error: expect.stringContaining("session gone"),
    }));

    // A control message aimed at a finished run is dead: the sweep expires it.
    service.cancel(run.id);
    await service.waitForRun(run.id);
    service.start(20);
    await vi.waitFor(() => expect(store.listMessages(run.id)[0]).toMatchObject({
      state: "expired",
      error: expect.stringContaining("run finished"),
    }));
    service.stop();
  });

  it("records callback delivery from the transcript, without waiting out the recipient's turn", async () => {
    // Pi resolves `systemInput` only when the turn it triggers settles; the
    // proof is in the transcript as the turn starts, so a recipient turn
    // running for minutes must not leave the run "pending".
    const { cwd, service, session } = setup(fakeSession("s1", { hold: true }));
    const task = await service.handle({ operation: "save", task: bashDraft(cwd, "echo accepted") }, "s1") as TaskDefinition;
    const queued = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    const done = await service.waitForRun(queued.runId);

    await vi.waitFor(() => expect(service.getRun(done.id)).toMatchObject({
      callbackState: "delivered",
      callbackAttempts: 1,
      callbackNextAttemptAt: null,
    }));
    expect(session.systemInputs.at(-1)).toMatchObject({
      origin: { kind: "task-callback", runId: done.id },
      mode: "followUp",
    });
    await session.abort();
  });

  it("will not call a callback delivered on a recipient that recorded nothing", async () => {
    // Pi's queues are memory: an input an abort or a restart throws away leaves
    // no transcript entry, and a resolved send proves nothing. This recipient
    // accepts everything and records none of it.
    const amnesiac = fakeSession();
    amnesiac.systemInput = async () => {};
    const { cwd, service } = setup(amnesiac);
    const advance = skewClock();
    service.start(20);
    const task = await service.handle({ operation: "save", task: bashDraft(cwd, "echo lost") }, "s1") as TaskDefinition;
    const queued = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    const done = await service.waitForRun(queued.runId);

    await vi.waitFor(() => expect(service.getRun(done.id).callbackAttempts).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(service.getRun(done.id).callbackState).toBe("pending");
    // ...and it keeps trying, on the backoff curve rather than every tick.
    advance(retryDelay(1) + 100);
    await vi.waitFor(() => expect(service.getRun(done.id).callbackAttempts).toBe(2));
    expect(service.getRun(done.id).callbackState).toBe("pending");
    service.stop();
  });

  it("counts a target that will not resolve, and gives up after the ceiling", async () => {
    // The original incident's worst case: the recipient's transcript is gone,
    // so every attempt fails before a send. Nothing counted those, and the
    // callback retried at attempt 0 forever.
    const { cwd, service, store, hub } = setup();
    const router = new Router(hub, () => Promise.reject(new Error("unknown session")));
    const told: string[] = [];
    const callbacks = new TaskCallbacks(store, router, () => {}, (id, what, why) => told.push(`${id}|${what}|${why}`));
    const task = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    store.saveRun(storedRun("lost", task, now, { callbackSessionId: "s1", callbackState: "pending" }));

    for (let i = 1; i <= MAX_DELIVERY_ATTEMPTS; i++) {
      callbacks.recover(now + i * 600_000);
      await vi.waitFor(() => expect(store.getRun("lost")?.callbackAttempts).toBe(i));
    }
    callbacks.recover(now + 999 * 600_000);
    await vi.waitFor(() => expect(store.getRun("lost")).toMatchObject({
      callbackState: "abandoned",
      callbackError: expect.stringContaining("undeliverable"),
    }));
    expect(told).toHaveLength(1);
  });

  it("lets proof win over the ceiling: a callback that did land is not given up on", async () => {
    const { cwd, service, store, session, router, hub } = setup();
    const task = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    store.saveRun(storedRun("landed", task, now, {
      callbackSessionId: session.id,
      callbackState: "failed",
      callbackAttempts: MAX_DELIVERY_ATTEMPTS,
    }));
    // Its last attempt did reach the transcript; the proof read happens before
    // the ceiling, or a delivered result would be reported as undeliverable.
    await session.systemInput(
      "result",
      { kind: "task-callback", taskId: task.id, runId: "landed", sourceSessionId: null },
      "followUp",
    );
    const told: string[] = [];
    const callbacks = new TaskCallbacks(store, router, () => {}, (...args) => told.push(args.join("|")));

    callbacks.recover(now + 600_000);
    await vi.waitFor(() => expect(store.getRun("landed")?.callbackState).toBe("delivered"));
    expect(told).toEqual([]);
    expect(hub.lastSeq(session.id)).toBeDefined();
  });

  it("does not send a steer twice while the first one waits in Pi's queue", async () => {
    // A steer is not deferred on a busy target — reaching the running turn is
    // the point — so it sits in Pi's in-memory queue, invisible in the
    // transcript until the turn drains it. Re-sending it there is a duplicate.
    const busy = fakeSession("busy");
    busy.setState("streaming");
    const { cwd, service, store, router, hub } = setup(busy);
    const messenger = new TaskMessenger(store, router, hub, () => {}, () => {});
    const task = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    store.saveRun(storedRun("steered", task, now, {
      state: "running", finishedAt: null, result: null,
      targetSessionId: busy.id, sessionMode: "reuse", invokedBySessionId: "owner",
    }));
    const message = await messenger.control(store.getRun("steered")!, "owner", "steer", "Change direction");

    await vi.waitFor(async () => expect(await busy.pendingSystemInputs()).toHaveLength(1));
    for (let i = 1; i <= 3; i++) {
      messenger.retryUndelivered(now + i * 600_000);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await busy.pendingSystemInputs()).toHaveLength(1);
    expect(store.getMessage(message.id)).toMatchObject({ state: "pending", attempts: 1 });

    // The turn drains it: now it is in the transcript, and only now delivered.
    busy.deliverSteering();
    messenger.retryUndelivered(now + 999 * 600_000);
    await vi.waitFor(() => expect(store.getMessage(message.id)?.state).toBe("delivered"));
    expect(await busy.pendingSystemInputs()).toHaveLength(0);
  });

  it("waits out a long turn instead of spending a follow-up's attempts on it", async () => {
    // A follow-up is drained when the turn ends, so a recipient that streams
    // for an hour holds it that long. Every sweep in between is a wait, not an
    // attempt: counting them expires a message that was never undeliverable —
    // and queues a copy of it per sweep, all of which land at once.
    const busy = fakeSession("long-turn");
    busy.setState("streaming");
    const { cwd, service, store, router, hub } = setup(busy);
    const told: string[] = [];
    const messenger = new TaskMessenger(store, router, hub, (...args) => told.push(args.join("|")), () => {});
    const task = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    store.saveRun(storedRun("guided", task, now, {
      state: "running", finishedAt: null, result: null,
      targetSessionId: busy.id, sessionMode: "reuse", invokedBySessionId: "owner",
    }));
    const message = await messenger.control(store.getRun("guided")!, "owner", "follow_up", "Also check the tests");

    await vi.waitFor(async () => expect(await busy.pendingSystemInputs()).toHaveLength(1));
    for (let i = 1; i <= MAX_DELIVERY_ATTEMPTS + 2; i++) {
      messenger.retryUndelivered(now + i * 600_000);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await busy.pendingSystemInputs()).toHaveLength(1);
    expect(store.getMessage(message.id)).toMatchObject({ state: "pending", attempts: 1 });
    expect(told).toEqual([]);

    busy.setState("idle");
    messenger.retryUndelivered(now + 999 * 600_000);
    await vi.waitFor(() => expect(store.getMessage(message.id)?.state).toBe("delivered"));
  });

  // One task-status per transition is all the card has: nothing polls the count.
  it("shows a parked follow-up in its target's queue and on its sender's run card until it lands", async () => {
    const busy = fakeSession("busy-target");
    busy.setState("streaming");
    const { service, store, hub } = setup(busy);
    const advance = skewClock();
    // Before the message: start()'s boot recovery expires pending ones.
    service.start(20);
    onTestFinished(() => service.stop());
    const queued: number[] = [];
    hub.subscribe("owner", (event) => { if (event.type === "task-status") queued.push(event.run.queuedMessages); });
    const task = await service.create({
      name: "worker",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: busy.id }, prompt: "Work" },
    });
    const now = Date.now();
    store.saveRun(storedRun("guided", task, now, {
      state: "running", finishedAt: null, result: null, background: true,
      targetSessionId: busy.id, sessionMode: "reuse", invokedBySessionId: "owner",
    }));

    const message = await service.control("guided", "owner", "follow_up", "Also check the tests");
    expect(queued).toEqual([1]);
    expect(store.countPendingFollowUps("guided")).toBe(1);
    expect(service.parkedMessages(busy.id)).toEqual([{ messageId: message.id, runName: "worker", text: "Also check the tests" }]);
    expect(service.backgroundRuns("owner")[0]?.queuedMessages).toBe(1);

    busy.setState("idle");
    advance(retryDelay(1) + 100);
    await vi.waitFor(() => expect(store.getMessage(message.id)?.state).toBe("delivered"));
    expect(queued).toEqual([1, 0]);
    expect(service.parkedMessages(busy.id)).toEqual([]);
  });

  it("gives up on an unreachable callback target and reports it instead of retrying forever", async () => {
    const { cwd, service, store, hub } = setup();
    const errors: string[] = [];
    hub.subscribe("s1", (event) => { if (event.type === "error") errors.push(event.message); });
    const task = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    store.saveRun(storedRun("spent", task, now, {
      invokedBySessionId: "s1", sourceSessionId: "s1", callbackSessionId: "s1", background: true,
      callbackState: "failed", callbackAttempts: MAX_DELIVERY_ATTEMPTS,
      callbackError: "unknown session", callbackNextAttemptAt: now,
    }));
    service.start(20);

    await vi.waitFor(() => expect(service.getRun("spent")).toMatchObject({
      callbackState: "abandoned",
      callbackError: expect.stringContaining("undeliverable"),
      callbackNextAttemptAt: null,
    }));
    // The session that was owed the result hears about it — the whole point of
    // stopping is that stopping is visible.
    expect(errors.join(" ")).toContain("could not be delivered");
    service.stop();
  });

  it("counts a message pass that dies before the send, so its ceiling arrives too", async () => {
    const { cwd, service, store, hub } = setup();
    const messenger = new TaskMessenger(store, new Router(hub, () => Promise.reject(new Error("unknown session"))), hub, () => {}, () => {});
    const task = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    store.saveRun(storedRun("gone", task, now, {
      state: "running", finishedAt: null, result: null,
      targetSessionId: "gone-session", sessionMode: "reuse", invokedBySessionId: "owner",
    }));
    const message = await messenger.control(store.getRun("gone")!, "owner", "steer", "Change direction");

    for (let i = 1; i <= MAX_DELIVERY_ATTEMPTS; i++) {
      await vi.waitFor(() => expect(store.getMessage(message.id)?.attempts).toBe(i));
      messenger.retryUndelivered(now + i * 600_000);
    }
    await vi.waitFor(() => expect(store.getMessage(message.id)).toMatchObject({
      state: "expired",
      error: expect.stringContaining("undeliverable"),
    }));
  });

  it("gives up on an undeliverable message and tells the session it was aimed at", async () => {
    const amnesiac = fakeSession("target");
    amnesiac.systemInput = async () => {};
    const { cwd, service, store, router, hub } = setup(amnesiac);
    const told: string[] = [];
    const messenger = new TaskMessenger(store, router, hub, (sessionId, what, why) => told.push(`${sessionId}|${what}|${why}`), () => {});
    const task = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    store.saveRun(storedRun("live", task, now, {
      state: "running", finishedAt: null, result: null,
      targetSessionId: "target", sessionMode: "reuse", invokedBySessionId: "owner", sourceSessionId: "owner", background: true,
    }));
    const run = store.getRun("live")!;
    const message = await messenger.control(run, "owner", "steer", "Change direction");
    expect(message.state).toBe("pending");

    // The hand-off spent attempt 1; each sweep past the backoff spends the
    // next, and the one past the ceiling gives up without sending.
    await vi.waitFor(() => expect(store.getMessage(message.id)?.attempts).toBe(1));
    for (let i = 1; i < MAX_DELIVERY_ATTEMPTS; i++) {
      messenger.retryUndelivered(now + i * 600_000);
      await vi.waitFor(() => expect(store.getMessage(message.id)?.attempts).toBe(i + 1));
    }
    messenger.retryUndelivered(now + MAX_DELIVERY_ATTEMPTS * 600_000);
    await vi.waitFor(() => expect(store.getMessage(message.id)).toMatchObject({
      state: "expired",
      attempts: MAX_DELIVERY_ATTEMPTS,
      error: expect.stringContaining("undeliverable"),
    }));
    // Both ends: the session that was owed it, and the sender waiting on it.
    expect(told).toHaveLength(2);
    expect(told[0]).toContain("target|a steer from run live");
    expect(told[1]).toContain("owner|your steer on run live");
  });

  it("does not spend a delivery attempt while the callback target is busy", async () => {
    const { cwd, service, session } = setup();
    const advance = skewClock();
    service.start(20);
    const task = await service.handle({ operation: "save", task: bashDraft(cwd, "echo busy") }, "s1") as TaskDefinition;
    session.setState("streaming");
    const queued = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    const done = await service.waitForRun(queued.runId);

    // Retries keep rescheduling while the target streams; waiting is not an
    // attempt, so the counter stays clean and the failure backoff stays short.
    await vi.waitFor(() => expect(service.getRun(done.id).callbackNextAttemptAt).toEqual(expect.any(Number)));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(service.getRun(done.id)).toMatchObject({ callbackState: "pending", callbackAttempts: 0 });

    session.setState("idle");
    advance(1100);
    await vi.waitFor(() => expect(service.getRun(done.id).callbackState).toBe("delivered"));
    expect(service.getRun(done.id).callbackAttempts).toBe(1);
    service.stop();
  });

  it("steers a callback into the running turn only when the delegation asked for it", async () => {
    // A busy recipient: the steer has to land mid-stream, and the follow-up
    // beside it must not.
    const { cwd, service, session } = setup();
    const advance = skewClock();
    service.start(20);
    const task = await service.handle({ operation: "save", task: bashDraft(cwd, "echo busy") }, "s1") as TaskDefinition;
    session.setState("streaming");
    const waiting = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    const urgent = await service.handle({ operation: "run", task_id: task.id, callback: "steer" }, "s1") as RunSummary;
    expect(urgent.callbackMode).toBe("steer");
    expect(waiting.callbackMode).toBeUndefined();
    await service.waitForRun(waiting.runId);
    await service.waitForRun(urgent.runId);

    // The steer rides the running turn; the default callback keeps waiting for
    // it to end, and is not batched into the delivery that overtook it.
    await vi.waitFor(() => expect(session.systemInputs).toHaveLength(1));
    // Pi takes it in at the next tool boundary; the sweep past the backoff reads the proof.
    session.deliverSteering();
    await vi.waitFor(() => {
      advance(1100);
      expect(service.getRun(urgent.runId).callbackState).toBe("delivered");
    });
    expect(session.systemInputs).toHaveLength(1);
    expect(session.systemInputs[0]).toMatchObject({ mode: "steer" });
    expect(session.systemInputs[0]!.text).toContain(urgent.runId);
    expect(session.systemInputs[0]!.text).not.toContain(waiting.runId);
    expect(service.getRun(waiting.runId)).toMatchObject({ callbackState: "pending", callbackAttempts: 0 });

    session.setState("idle");
    // The deferred sweep is a second away, not a tick away — and a deferral
    // written mid-flight as the turn ended is another second out.
    await vi.waitFor(() => {
      advance(1100);
      expect(service.getRun(waiting.runId).callbackState).toBe("delivered");
    });
    expect(session.systemInputs.at(-1)).toMatchObject({ mode: "followUp" });
    service.stop();
  });

  it("does not send a steered callback twice while the first one waits in Pi's queue", async () => {
    // A steer is handed to a running turn, so until that turn drains it the
    // result is in Pi's memory queue and nowhere in the transcript. Proof by
    // transcript alone would read that as "never arrived" and send it again.
    const busy = fakeSession("s1");
    busy.setState("streaming");
    const { cwd, service, store } = setup(busy);
    const advance = skewClock();
    service.start(20);
    const task = await service.handle({ operation: "save", task: bashDraft(cwd, "echo busy") }, "s1") as TaskDefinition;
    const urgent = await service.handle({ operation: "run", task_id: task.id, callback: "steer" }, "s1") as RunSummary;
    await service.waitForRun(urgent.runId);

    await vi.waitFor(async () => expect(await busy.pendingSystemInputs()).toHaveLength(1));
    // Past the first retry's backoff, which is when the re-send would happen.
    advance(retryDelay(1) + 100);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await busy.pendingSystemInputs()).toHaveLength(1);
    // Waiting on the queue is not an attempt either: one send, one count.
    expect(store.getRun(urgent.runId)).toMatchObject({ callbackState: "pending", callbackAttempts: 1 });

    busy.deliverSteering();
    advance(1100);
    await vi.waitFor(() => expect(store.getRun(urgent.runId)?.callbackState).toBe("delivered"));
    expect(await busy.pendingSystemInputs()).toHaveLength(0);
    service.stop();
  });

  it("creates a persisted fresh child session with lineage", async () => {
    const { cwd, service, factory } = setup();
    const freshChild = fakeSession("fresh-child");
    vi.mocked(factory.create).mockResolvedValueOnce(freshChild);

    const fresh = await service.create({
      name: "fresh reviewer",
      trigger: { type: "manual" },
      action: {
        type: "agent",
        session: { mode: "fresh", cwd },
        launch: { thinking: "low" },
        prompt: "Review independently",
      },
    });
    const freshRun = await service.waitForRun(service.run(fresh.id, { diff: true }, "agent", null, {
      invokedBySessionId: "s1",
      sourceSessionId: "s1",
    }).id);
    expect(factory.create).toHaveBeenCalledWith(expect.objectContaining({
      cwd,
      thinking: "low",
    }));
    expect(freshRun).toMatchObject({
      state: "succeeded",
      sourceSessionId: "s1",
      targetSessionId: "fresh-child",
      sessionMode: "fresh",
    });
  });

  it("refuses a definition stored with the removed fork mode instead of guessing a directory", async () => {
    const { cwd, service, store, factory } = setup();
    // Written past validation, the way the 23 definitions on disk were: created
    // when `fork` was still a mode, and runnable by id ever since.
    const legacy = await service.create({
      name: "legacy forker",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Continue from context" },
    });
    store.saveTask({
      ...legacy,
      action: { type: "agent", session: { mode: "fork" } as never, prompt: "Continue from context" },
    });

    const queued = await service.handle({ operation: "run", task_id: legacy.id }, "s1") as RunSummary;
    const run = await service.waitForRun(queued.runId);
    expect(run.state).toBe("failed");
    expect(run.error).toContain("removed fork session mode");
    expect(factory.create).not.toHaveBeenCalled();
  });

  it("allows concurrent interactive fresh runs of one role", async () => {
    const { cwd, service, factory } = setup();
    vi.mocked(factory.create)
      .mockResolvedValueOnce(fakeSession("review-a"))
      .mockResolvedValueOnce(fakeSession("review-b"));
    const task = await service.create({
      name: "parallel reviewer",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Review" },
    });
    const first = service.run(task.id, { angle: "correctness" }, "agent");
    const second = service.run(task.id, { angle: "tests" }, "agent");
    expect(first.state).toBe("queued");
    expect(second.state).toBe("queued");
    const done = await Promise.all([first, second].map((run) => service.waitForRun(run.id)));
    expect(done.map((run) => run.state)).toEqual(["succeeded", "succeeded"]);
    expect(done.map((run) => run.targetSessionId)).toEqual(["review-a", "review-b"]);
  });

  it.each([
    { cancelQueued: false },
    { cancelQueued: true },
  ])("keeps six agent slots instance-wide, queued cancellation: $cancelQueued", async ({ cancelQueued }) => {
    const { cwd, service, factory } = setup();
    onTestFinished(() => service.stop());
    const sessions: FakeSession[] = [];
    vi.mocked(factory.create).mockImplementation(async () => {
      const session = fakeSession(`worker-${sessions.length}`, { hold: true });
      sessions.push(session);
      return session;
    });
    const task = await service.create({
      name: "slot worker",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" },
    });
    const runs = Array.from({ length: 7 }, () => service.run(task.id, null, "agent"));
    await vi.waitFor(() => expect(runs.slice(0, 6).map((run) => service.getRun(run.id).state))
      .toEqual(Array.from({ length: 6 }, () => "running")));
    expect(factory.create).toHaveBeenCalledTimes(6);
    expect(service.getRun(runs[6]!.id)).toMatchObject({ state: "queued", startedAt: null, targetSessionId: null });

    let waiting = runs[6]!;
    if (cancelQueued) {
      service.cancel(waiting.id);
      expect(await service.waitForRun(waiting.id)).toMatchObject({ state: "cancelled", startedAt: null, targetSessionId: null });
      waiting = service.run(task.id, null, "agent");
      runs.push(waiting);
      expect(factory.create).toHaveBeenCalledTimes(6);
      expect(service.getRun(waiting.id)).toMatchObject({ state: "queued", startedAt: null, targetSessionId: null });
    }

    // Complete the fake turn without cancelling its run, freeing exactly one slot.
    await sessions[0]!.abort();
    expect((await service.waitForRun(runs[0]!.id)).state).toBe("succeeded");
    await vi.waitFor(() => expect(service.getRun(waiting.id).state).toBe("running"));
    expect(factory.create).toHaveBeenCalledTimes(7);
    expect(runs.filter((run) => service.getRun(run.id).state === "running")).toHaveLength(6);
    await Promise.all(sessions.slice(1).map((session) => session.abort()));
    const done = await Promise.all(runs.map((run) => service.waitForRun(run.id)));
    expect(done.map((run) => run.state)).toEqual(cancelQueued
      ? [...Array.from({ length: 6 }, () => "succeeded"), "cancelled", "succeeded"]
      : Array.from({ length: 7 }, () => "succeeded"));
  });

  it("leaves slots available to a fresh run behind six runs reusing one session", async () => {
    const { cwd, service, session, factory } = setup(fakeSession("shared", { hold: true }));
    onTestFinished(() => service.stop());
    const reuse = await service.create({
      name: "reuse", trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Work" },
    });
    const runs = Array.from({ length: 6 }, () => service.run(reuse.id, null, "agent"));
    await vi.waitFor(() => expect(session.systemInputs).toHaveLength(1));
    vi.mocked(factory.create).mockResolvedValueOnce(fakeSession("independent"));
    const fresh = await service.create({
      name: "fresh", trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Independent" },
    });
    const independent = service.run(fresh.id);
    await vi.waitFor(() => expect(service.getRun(independent.id).state).toBe("succeeded"));
    expect(runs.map((run) => service.getRun(run.id).state))
      .toEqual(["running", ...Array.from({ length: 5 }, () => "queued")]);
    for (const run of runs) {
      await vi.waitFor(() => expect(service.getRun(run.id).state).toBe("running"));
      await session.abort();
      expect((await service.waitForRun(run.id)).state).toBe("succeeded");
    }
    expect(session.systemInputs.map((input) => input.origin)).toEqual(runs.map((run) =>
      expect.objectContaining({ runId: run.id })));
  });

  it("cancels a session waiter promptly without letting later arrivals pass its predecessor", async () => {
    const { service, session } = setup(fakeSession("shared", { hold: true }));
    onTestFinished(() => service.stop());
    const task = await service.create({
      name: "serial", trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Work" },
    });
    const first = service.run(task.id, null, "agent");
    await vi.waitFor(() => expect(session.systemInputs).toHaveLength(1));
    const middle = service.run(task.id, null, "agent");
    await new Promise<void>((resolve) => setImmediate(resolve));
    service.cancel(middle.id);
    await vi.waitFor(() => expect(service.getRun(middle.id)).toMatchObject({ state: "cancelled", startedAt: null }));
    const third = service.run(task.id, null, "agent");
    const fourth = service.run(task.id, null, "agent");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(session.systemInputs).toHaveLength(1);
    expect(service.getRun(third.id).state).toBe("queued");
    for (const run of [first, third, fourth]) {
      await vi.waitFor(() => expect(service.getRun(run.id).state).toBe("running"));
      expect(session.systemInputs.at(-1)?.origin).toMatchObject({ runId: run.id });
      await session.abort();
      expect((await service.waitForRun(run.id)).state).toBe("succeeded");
    }
  });

  it("leaves a session wait outside the timeout, which the waiter's own turn arms", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { service, session } = setup(fakeSession("shared", { hold: true }));
    onTestFinished(() => service.stop());
    const task = await service.create({
      name: "serial timeout", trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Work" },
      timeoutSeconds: 3600,
    });
    const first = service.run(task.id, null, "agent");
    await vi.waitFor(() => expect(session.systemInputs).toHaveLength(1));
    // The waiter's own revision carries the short budget; the run holding the
    // session keeps the long one.
    await service.update(task.id, { ...task, timeoutSeconds: 1 });
    const waiter = service.run(task.id, null, "agent");
    await vi.advanceTimersByTimeAsync(3000);
    expect(service.getRun(waiter.id)).toMatchObject({ state: "queued", startedAt: null, error: null });
    expect(service.getRun(first.id).state).toBe("running");
    expect(session.systemInputs).toHaveLength(1);
    await session.abort();
    expect((await service.waitForRun(first.id)).state).toBe("succeeded");
    await vi.waitFor(() => expect(session.systemInputs).toHaveLength(2));
    await session.abort();
    expect(await service.waitForRun(waiter.id)).toMatchObject({ state: "succeeded", error: null });
  });

  it("starts a run held behind a full slot table long past its timeout", async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const { cwd, service, factory } = setup();
    onTestFinished(() => service.stop());
    const sessions: FakeSession[] = [];
    vi.mocked(factory.create).mockImplementation(async () => {
      const session = fakeSession(`worker-${sessions.length}`, { hold: true });
      sessions.push(session);
      return session;
    });
    const agentAction = { type: "agent" as const, session: { mode: "fresh" as const, cwd }, prompt: "Work" };
    const blocker = await service.create({
      name: "slot filler", trigger: { type: "manual" }, action: agentAction, timeoutSeconds: 3600,
    });
    const impatient = await service.create({
      name: "queued behind", trigger: { type: "manual" }, action: agentAction, timeoutSeconds: 1,
    });
    const filling = Array.from({ length: 6 }, () => service.run(blocker.id, null, "agent"));
    await vi.waitFor(() => expect(filling.map((run) => service.getRun(run.id).state))
      .toEqual(Array.from({ length: 6 }, () => "running")));
    const waiter = service.run(impatient.id, null, "agent");
    await vi.advanceTimersByTimeAsync(3000);
    expect(service.getRun(waiter.id)).toMatchObject({ state: "queued", startedAt: null, error: null });
    await sessions[0]!.abort();
    expect((await service.waitForRun(filling[0]!.id)).state).toBe("succeeded");
    await vi.waitFor(() => expect(service.getRun(waiter.id).state).toBe("running"));
    await sessions.at(-1)!.abort();
    expect(await service.waitForRun(waiter.id)).toMatchObject({ state: "succeeded", error: null });
  });

  it("never resolves or starts an agent cancelled immediately after enqueue", async () => {
    const { cwd, service, factory, session } = setup();
    const task = await service.create({
      name: "pre-cancelled", trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" },
    });
    const run = service.run(task.id);
    service.cancel(run.id);
    expect(await service.waitForRun(run.id)).toMatchObject({ state: "cancelled", startedAt: null });
    expect(factory.create).not.toHaveBeenCalled();
    expect(factory.resume).not.toHaveBeenCalled();
    expect(session.systemInputs).toHaveLength(0);
  });

  it("answers `pier task cancel` with the cancelled state, not the instant before the flip", async () => {
    const { cwd, service } = setup();
    const task = await service.create({
      name: "cancel receipt", trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" },
    });
    const run = service.run(task.id, null, "agent", null, { invokedBySessionId: "s1", sourceSessionId: "s1" });
    const receipt = await service.handle({ operation: "cancel", run_id: run.id }, "s1") as RunSummary;
    expect(receipt.state).toBe("cancelled");
  });

  it.each([
    { mode: "fresh", resolveBeforeCancel: false },
    { mode: "reuse", resolveBeforeCancel: false },
    { mode: "fresh", resolveBeforeCancel: true },
  ] as const)("cancels slow $mode resolution, resolve before cancel: $resolveBeforeCancel", async ({ mode, resolveBeforeCancel }) => {
    const { cwd, service, session, factory, store } = setup();
    onTestFinished(() => service.stop());
    const dispose = vi.spyOn(session, "dispose");
    let resolve = (_session: AgentSession): void => {};
    const slow = new Promise<AgentSession>((done) => { resolve = done; });
    const resolveSession = vi.mocked(mode === "fresh" ? factory.create : factory.resume);
    resolveSession.mockReturnValueOnce(slow);
    const task = await service.create({
      name: "slow resolve", trigger: { type: "manual" },
      action: { type: "agent", session: mode === "fresh" ? { mode, cwd } : { mode, sessionId: session.id }, prompt: "Work" },
    });
    const run = service.run(task.id);
    await vi.waitFor(() => expect(resolveSession).toHaveBeenCalledTimes(1));
    if (resolveBeforeCancel) resolve(session);
    service.cancel(run.id);
    await vi.waitFor(() => expect(service.getRun(run.id)).toMatchObject({ state: "cancelled", startedAt: null }));
    if (mode === "fresh") store.saveRun({ ...service.getRun(run.id), callbackState: "abandoned", callbackAttempts: 8 });
    resolve(session);
    await new Promise<void>((done) => setImmediate(done));
    expect(session.systemInputs).toHaveLength(0);
    expect(service.getRun(run.id)).toMatchObject({ state: "cancelled", startedAt: null });
    if (mode === "fresh") {
      expect(service.getRun(run.id)).toMatchObject({ targetSessionId: session.id, callbackState: "abandoned", callbackAttempts: 8 });
      expect(store.taskOwnedSessionIds().has(session.id)).toBe(true);
      expect(dispose).toHaveBeenCalledTimes(1);
    } else expect(dispose).not.toHaveBeenCalled();
  });

  it("persists steering and resumes a completed Agent run in the same session", async () => {
    const { service, session, store } = setup();
    const advance = skewClock();
    service.start(20);
    onTestFinished(() => service.stop());
    const task = await service.create({
      name: "controlled agent",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Start" },
    });
    session.setState("streaming");
    const queued = service.run(task.id, null, "agent", null, { invokedBySessionId: "owner" });
    const message = await service.control(queued.id, "owner", "steer", "Change direction");
    expect(message).toMatchObject({ kind: "steer", state: "pending", runId: queued.id });
    await vi.waitFor(() => expect(session.systemInputs).toContainEqual(expect.objectContaining({
      origin: expect.objectContaining({ kind: "task-message", messageId: message.id }),
      mode: "steer",
    })));
    // Delivered once the recipient's own transcript carries it, not before.
    expect(store.listMessages(queued.id)[0]?.state).toBe("pending");
    session.deliverSteering();
    advance(retryDelay(1) + 100);
    await vi.waitFor(() => expect(store.listMessages(queued.id)[0]?.state).toBe("delivered"));
    session.setState("idle");
    const done = await service.waitForRun(queued.id);
    const resumed = await service.waitForRun(service.resume(done.id, "Check one more edge case").id);
    expect(resumed).toMatchObject({
      state: "succeeded",
      resumedFromRunId: done.id,
      targetSessionId: session.id,
      sessionMode: "reuse",
    });
    expect(resumed.context.renderedPrompt).toBe("Check one more edge case");
  });

  it("runs inline subagent drafts atomically and filters them from lists", async () => {
    const { cwd, service, store } = callerAndChild();
    const queued = await service.handle({
      operation: "run",
      task: {
        name: "inline reviewer",
        action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Review", launch: { model: "test/model" } },
      },
    }, "s1") as RunSummary;
    await service.waitForRun(queued.runId);
    await vi.waitFor(() => expect(service.getRun(queued.runId).callbackState).toBe("delivered"));
    const run = await service.handle({ operation: "recover", run_id: queued.runId, reason: "result was lost from context" }, "s1") as RunSummary;
    expect(run.state).toBe("succeeded");
    expect(service.getRun(run.runId).invokedBySessionId).toBe("s1");

    // Definition is persisted (auditable, taskId resolves) but kind-tagged.
    const task = service.get(run.taskId);
    expect(task).toMatchObject({ kind: "subagent", trigger: { type: "manual" }, createdBySessionId: "s1" });
    expect(store.listRuns(task.id).map((row) => row.id)).toContain(run.runId);

    // Hidden from the agent-facing list; visible in the unfiltered service list.
    expect(await service.handle({ operation: "list" }, "s1")).toEqual([]);
    expect(service.list().map((row) => row.id)).toContain(task.id);

    await expect(service.handle({
      operation: "run",
      task: {
        ...bashDraft(cwd, "true"),
        trigger: { type: "cron", expression: "* * * * *", timezone: "UTC" },
      },
    }, "s1")).rejects.toThrow("manual trigger");
  });

  it("runs a prompt shorthand in the caller's directory with a name from the prompt", async () => {
    const { cwd, service } = callerAndChild();
    mkdirSync(join(cwd, "sub"));
    const summary = await service.handle({
      operation: "run",
      prompt: "## Review the **auth** module\nLook at src/auth for injection risks.",
      launch: { model: "test/model" },
    }, "s1") as RunSummary;
    expect(summary.taskName).toBe("Review the auth module");
    expect(service.get(summary.taskId)).toMatchObject({
      kind: "subagent",
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: expect.stringContaining("injection") },
    });

    // Relative cwd resolves against the caller; a long first line is cut, not dropped.
    const long = `${"word ".repeat(20).trim()}`;
    const nested = await service.handle({ operation: "run", prompt: long, cwd: "sub", launch: { model: "test/model" } }, "s1") as RunSummary;
    expect(service.get(nested.taskId).action).toMatchObject({ session: { cwd: join(cwd, "sub") } });
    expect(nested.taskName.length).toBe(60);
    expect(nested.taskName.endsWith("…")).toBe(true);

    // The same defaults inside a full draft: no cwd means the caller's.
    const full = await service.handle({
      operation: "run",
      task: { action: { type: "agent", session: { mode: "fresh" }, prompt: "Plain", launch: { model: "test/model" } } },
    }, "s1") as RunSummary;
    expect(service.get(full.taskId)).toMatchObject({ name: "Plain", action: { session: { cwd } } });

    // Fan-out members are shorthand drafts; a bare prompt names no model and is refused.
    await expect(service.handle({ operation: "run", tasks: ["angle a", "angle b"] }, "s1")).rejects.toThrow("--model is required");
    const group = await service.handle({ operation: "run", tasks: [{ prompt: "angle a", launch: { model: "test/model" } }, { prompt: "angle b", cwd: "./sub", launch: { model: "test/model" } }] }, "s1") as GroupSummary;
    expect(group.members.map((m) => m.taskName)).toEqual(["angle a", "angle b"]);
    // The fake factory hands every fresh run the session "s1": while one of
    // them still runs, "s1" is a supervised run and refused as one.
    for (const id of [summary.runId, nested.runId, full.runId, ...group.members.map((m) => m.runId)]) await service.waitForRun(id);

    await expect(service.handle({ operation: "run", prompt: "x", task: { name: "y", action: { type: "bash", cwd, script: "true" } } }, "s1"))
      .rejects.toThrow("either prompt or task");
    await expect(service.handle({ operation: "run", prompt: "x", cwd: "missing", launch: { model: "test/model" } }, "s1"))
      .rejects.toThrow("working directory does not exist");
    // A caller Pier cannot place has no directory to resolve against.
    await expect(service.handle({ operation: "run", prompt: "x", launch: { model: "test/model" } }, "nobody"))
      .rejects.toThrow("no working directory");
  });

  it("takes timeoutSeconds from the prompt shorthand, defaulting to an hour", async () => {
    const { service } = callerAndChild();
    const long = await service.handle({ operation: "run", prompt: "Slow work", timeoutSeconds: 7200, launch: { model: "test/model" } }, "s1") as RunSummary;
    expect(service.get(long.taskId).timeoutSeconds).toBe(7200);
    const plain = await service.handle({ operation: "run", prompt: "Ordinary work", launch: { model: "test/model" } }, "s1") as RunSummary;
    expect(service.get(plain.taskId).timeoutSeconds).toBe(3600);
    // Same boundary as the draft form, not a second range.
    await expect(service.handle({ operation: "run", prompt: "x", timeoutSeconds: 86_401, launch: { model: "test/model" } }, "s1"))
      .rejects.toThrow("timeoutSeconds must be between 1 and 86400");
  });

  it("takes timeoutSeconds from a tasks[] entry", async () => {
    const { service } = setup();
    const group = await service.handle({
      operation: "run",
      tasks: [{ prompt: "patient member", timeoutSeconds: 7200, launch: { model: "test/model" } }, { prompt: "default member", launch: { model: "test/model" } }],
    }, "s1") as GroupSummary;
    expect(group.members.map((m) => service.get(m.taskId).timeoutSeconds)).toEqual([7200, 3600]);
    await expect(service.handle({
      operation: "run",
      tasks: [{ prompt: "x", timeoutSeconds: 0, launch: { model: "test/model" } }, { prompt: "y", launch: { model: "test/model" } }],
    }, "s1")).rejects.toThrow("timeoutSeconds must be between 1 and 86400");
  });

  it("defaults a trigger-less save to manual but keeps an update strict", async () => {
    const { cwd, service } = setup();
    const { trigger: _trigger, ...noTrigger } = bashDraft(cwd, "echo untriggered");
    const task = await service.handle({ operation: "save", task: noTrigger }, "s1") as TaskDefinition;
    expect(task).toMatchObject({ kind: "task", trigger: { type: "manual" }, nextRunAt: null });

    await expect(service.handle({ operation: "save", task_id: task.id, task: noTrigger }, "s1"))
      .rejects.toThrow("trigger required");
  });

  it("refuses a fresh agent draft without launch.model, naming the menu", async () => {
    const menu = [{ provider: "anthropic", id: "claude-opus-4", thinking: "high", tier: "hardest" as const }, { provider: "openai", id: "gpt-5-mini" }];
    const { cwd, service, factory } = setup(fakeSession(), { ...BARE, modelMenu: () => menu });
    const refusal = "--model is required — a tier (hardest | balanced | cheap) or a model on the operator's menu:\n"
      + "hardest · anthropic/claude-opus-4 · high\nopenai/gpt-5-mini";
    const fresh = { name: "unnamed", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "go", launch: { thinking: "low" } } };
    await expect(service.handle({ operation: "run", task: fresh }, "s1")).rejects.toThrow(refusal);
    await expect(service.handle({ operation: "run", prompt: "go", cwd }, "s1")).rejects.toThrow(refusal);
    await expect(service.handle({ operation: "run", tasks: [{ prompt: "a" }, { prompt: "b", launch: { model: "test/model" } }] }, "s1")).rejects.toThrow(refusal);
    await expect(service.handle({ operation: "save", task: { ...fresh, trigger: { type: "manual" } } }, "s1")).rejects.toThrow(refusal);
    expect(factory.create).not.toHaveBeenCalled();
    expect(service.list()).toEqual([]);
  });

  it("opens a fresh child on the model its launch names", async () => {
    // No caller attached: the model can only have come from the launch.
    const { cwd, service, session, factory } = setup();
    vi.mocked(factory.create).mockResolvedValueOnce(fakeSession("fresh-named"));
    const queued = await service.handle({
      operation: "run",
      task: { name: "named", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "go", launch: { model: "test/model" } } },
    }, session.id) as RunSummary;
    expect((await service.waitForRun(queued.runId)).state).toBe("succeeded");
    expect(factory.create).toHaveBeenCalledWith(expect.objectContaining({
      model: { provider: "test", id: "model" },
    }));
  });

  it("resumes a watch Agent without re-running its probe", async () => {
    const { cwd, service, session } = setup();
    const task = await service.create({
      name: "watch agent",
      trigger: { type: "watch", cwd, script: "exit 1", intervalSeconds: 60, mode: "repeat" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "Handle match" },
    });
    const first = await service.waitForRun(service.run(task.id).id);
    expect(first.result).toEqual({ type: "watch", matched: false });
    const resumed = await service.waitForRun(service.resume(first.id, "Continue manually").id);
    expect(resumed).toMatchObject({
      state: "succeeded",
      probe: null,
      matched: null,
      result: { type: "agent", text: "agent result" },
    });
  });

  it("stays queued until a busy Agent session becomes idle", async () => {
    const { service, session } = setup();
    const task = await service.create({
      name: "queued agent",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "later" },
    });
    session.setState("streaming");
    const queued = service.run(task.id);
    await Promise.resolve();
    expect(service.getRun(queued.id)).toMatchObject({ state: "queued", startedAt: null });
    session.setState("idle");
    expect((await service.waitForRun(queued.id)).state).toBe("succeeded");
  });

  it("runs another task and records the parent-child relation", async () => {
    const { cwd, service } = setup();
    const child = await service.create(bashDraft(cwd, "echo child"));
    const parent = await service.create({
      name: "parent",
      trigger: { type: "manual" },
      action: { type: "task", taskId: child.id },
    });
    const parentRun = await service.waitForRun(service.run(parent.id, { issue: 1 }).id);
    expect(parentRun.state).toBe("succeeded");
    expect(parentRun.result).toMatchObject({ type: "task" });
    if (parentRun.result?.type !== "task") throw new Error("missing child result");
    expect(service.getRun(parentRun.result.runId).parentRunId).toBe(parentRun.id);
  });

  it("skips overlap, cancels active work, and rejects dependency cycles", async () => {
    const { cwd, service } = setup();
    const slow = await service.create(bashDraft(cwd, "sleep 5"));
    const first = service.run(slow.id);
    const overlap = service.run(slow.id);
    expect(overlap.state).toBe("skipped");
    expect(overlap.skipReason).toBe("overlap");
    service.cancel(first.id);
    expect((await service.waitForRun(first.id)).state).toBe("cancelled");

    const child = await service.create(bashDraft(cwd, "true"));
    const parent = await service.create({
      name: "parent",
      trigger: { type: "manual" },
      action: { type: "task", taskId: child.id },
    });
    await expect(service.update(child.id, {
      name: "cycle",
      trigger: { type: "manual" },
      action: { type: "task", taskId: parent.id },
    })).rejects.toThrow("cycle");
  });

  it("fails a run whose turn died on the provider, instead of reporting 'no reply'", async () => {
    const outage = '503 {"error":{"message":"Upstream service overloaded"},"type":"error"}';
    const { service, session } = setup(fakeSession("s1", { error: outage }));
    const task = await service.create({
      name: "review",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "reuse", sessionId: "s1" }, prompt: "Review the PR" },
    });
    const queued = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    const run = await service.waitForRun(queued.runId);
    // "succeeded" with "no reply" is the same answer as an agent that chose to
    // stay silent — the caller cannot tell an outage from a decision (§5).
    expect(run.state).toBe("failed");
    expect(run.error).toContain("Upstream service overloaded");
    expect(run.result).toBeNull();

    // And the agent that delegated it is told, in the words the provider used.
    await vi.waitFor(() => expect(service.getRun(run.id).callbackState).toBe("delivered"));
    expect(session.systemInputs.at(-1)?.text).toContain("state: failed");
    expect(session.systemInputs.at(-1)?.text).toContain("Upstream service overloaded");
  });

  it("runs paused tasks on demand and lists a task's run history", async () => {
    const { cwd, service, store } = setup();
    const task = await service.create(bashDraft(cwd, "echo paused"));
    // enabled:false pauses scheduling only — manual and agent triggers still fire.
    await service.update(task.id, { ...bashDraft(cwd, "echo paused"), enabled: false });
    const run = await service.waitForRun(service.run(task.id).id);
    expect(run.state).toBe("succeeded");

    const history = store.listRuns(task.id);
    expect(history.map((row) => row.id)).toEqual([run.id]);
    expect(history[0]).toMatchObject({ state: "succeeded", triggerSource: "manual" });

    service.archive(task.id);
    expect(() => service.run(task.id)).toThrow("archived tasks cannot run");
  });

  it("a run whose final save throws still settles its waiters", async () => {
    const { cwd, store, service } = setup();
    const original = store.saveRun.bind(store);
    vi.spyOn(store, "saveRun").mockImplementation((run) => {
      if (run.finishedAt) throw new Error("disk full");
      original(run);
    });
    const task = await service.create(bashDraft(cwd, "echo ok"));
    const queued = service.run(task.id);
    // A regression hangs waitForRun forever (and group joins with it): fail
    // fast instead of at the suite timeout.
    const run = await Promise.race([
      service.waitForRun(queued.id),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waiter never settled")), 2_000)),
    ]);
    expect(run.state).toBe("succeeded");
    // The throw really fired: the stored row is one save behind.
    expect(store.getRun(queued.id)?.finishedAt).toBeNull();
  });

  it("observes cancellation reentered from a child's queued event", async () => {
    const { cwd, service, hub, store } = setup();
    const childTask = await service.create(bashDraft(cwd, "sleep 1"));
    const parentTask = await service.create({ name: "parent", action: { type: "task", taskId: childTask.id } });
    const unsubscribe = hub.subscribeWorkspace((event) => {
      if (event.type !== "task-run-changed") return;
      const run = service.getRun(event.runId);
      if (run.parentRunId && run.state === "queued") service.cancel(run.parentRunId);
    });
    onTestFinished(() => { unsubscribe(); service.stop(); });
    const parent = service.run(parentTask.id);
    expect(await service.waitForRun(parent.id)).toMatchObject({ state: "cancelled" });
    const child = store.listRuns(childTask.id)[0]!;
    expect(await service.waitForRun(child.id)).toMatchObject({ state: "cancelled" });
  });

  it("cancels a run while its final history read is stalled", async () => {
    const { cwd, service, session } = setup(fakeSession("history", { reply: "" }));
    session.history = vi.fn(() => new Promise<ChatTurn[]>(() => {}));
    const task = await service.create({ name: "history", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" } });
    const run = service.run(task.id);
    await vi.waitFor(() => expect(session.history).toHaveBeenCalled());
    service.cancel(run.id);
    expect(await service.waitForRun(run.id)).toMatchObject({ state: "cancelled", error: "cancelled" });
  });

  it.each(["ignore", "reject", "throw"] as const)("releases the slot when a hung session's abort will %s", async (abortMode) => {
    const { cwd, service, factory } = setup();
    // A session that ignores its abort: systemInput never settles.
    const deaf = fakeSession("deaf", { hold: true });
    deaf.abort = () => {
      if (abortMode === "throw") throw new Error("fixture abort threw");
      return abortMode === "reject" ? Promise.reject(new Error("fixture abort rejected")) : Promise.resolve();
    };
    vi.mocked(factory.create)
      .mockResolvedValueOnce(deaf)
      .mockResolvedValueOnce(fakeSession("second"));
    const task = await service.create({
      name: "deaf child",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" },
    });
    const first = service.run(task.id);
    await vi.waitFor(() => expect(deaf.systemInputs.length).toBe(1));
    service.cancel(first.id);
    // Our cancellable wait settles even though the SDK turn never does.
    expect((await service.waitForRun(first.id)).state).toBe("cancelled");
    // …and the slot is free again: a second run on the same task succeeds.
    const second = await service.waitForRun(service.run(task.id).id);
    expect(second.state).toBe("succeeded");
  });

  it("joins an all-group in core and delivers one aggregated callback", async () => {
    const { cwd, service, session, factory } = setup();
    vi.mocked(factory.create)
      .mockResolvedValueOnce(fakeSession("member-a"))
      .mockResolvedValueOnce(fakeSession("member-b"));
    const draft = (name: string) => ({ name, action: { type: "agent", session: { mode: "fresh", cwd }, prompt: name, launch: { model: "test/model" } } });
    const group = await service.handle({ operation: "run", tasks: [draft("angle-a"), draft("angle-b")] }, "s1") as GroupSummary;
    expect(group).toMatchObject({ join: "all", state: "running" });
    // No per-member callback — the group delivers one. Absent rather than
    // null: the model-facing summary drops its empty fields.
    expect(group.members.every((member) => member.callbackSessionId === undefined)).toBe(true);
    await Promise.all(group.members.map((member) => service.waitForRun(member.runId)));
    await vi.waitFor(() => expect(service.getGroup(group.groupId).group.callbackState).toBe("delivered"));
    const callback = session.systemInputs.at(-1)!;
    expect(callback).toMatchObject({
      origin: { kind: "task-callback", runId: group.groupId },
      mode: "followUp",
    });
    expect(callback.text).toContain("angle-a");
    expect(callback.text).toContain("angle-b");
    const fetched = await service.handle({ operation: "recover", group_id: group.groupId, reason: "group results were lost from context" }, "s1") as GroupSummary;
    expect(fetched.state).toBe("finished");
    expect(fetched.members.map((member) => member.state)).toEqual(["succeeded", "succeeded"]);
  });

  it("first-join delivers the winner and cancels losers as resumable", async () => {
    const { cwd, service, session, factory } = setup();
    vi.mocked(factory.create)
      .mockResolvedValueOnce(fakeSession("fast-member"))
      .mockResolvedValueOnce(fakeSession("slow-member", { hold: true }));
    const draft = (name: string) => ({ name, action: { type: "agent", session: { mode: "fresh", cwd }, prompt: name, launch: { model: "test/model" } } });
    const group = await service.handle({ operation: "run", tasks: [draft("fast"), draft("slow")], join: "first" }, "s1") as GroupSummary;
    await vi.waitFor(() => expect(service.getGroup(group.groupId).group.callbackState).toBe("delivered"));
    const { group: finished, members } = service.getGroup(group.groupId);
    const winner = members.find((run) => run.id === finished.winnerRunId)!;
    expect(winner.state).toBe("succeeded");
    const loser = members.find((run) => run.id !== finished.winnerRunId)!;
    await vi.waitFor(() => expect(service.getRun(loser.id).state).toBe("cancelled"));
    expect(session.systemInputs.at(-1)!.text).toContain("resume its session");
  });

  it("cancel cascades to descendants and cancels whole groups", async () => {
    const { cwd, service, factory } = setup();
    const slowA = await service.create({ ...bashDraft(cwd, "sleep 5"), name: "slow-a" });
    const slowB = await service.create({ ...bashDraft(cwd, "sleep 5"), name: "slow-b" });
    const parent = service.run(slowA.id);
    const child = service.run(slowB.id, null, "task", parent.id);
    expect(child.parentRunId).toBe(parent.id);
    service.cancel(parent.id);
    expect((await service.waitForRun(parent.id)).state).toBe("cancelled");
    expect((await service.waitForRun(child.id)).state).toBe("cancelled");

    vi.mocked(factory.create)
      .mockResolvedValueOnce(fakeSession("hang-a", { hold: true }))
      .mockResolvedValueOnce(fakeSession("hang-b", { hold: true }));
    const draft = (name: string) => ({ name, action: { type: "agent", session: { mode: "fresh", cwd }, prompt: name, launch: { model: "test/model" } } });
    const group = await service.handle({ operation: "run", tasks: [draft("one"), draft("two")] }, "s1") as GroupSummary;
    await service.handle({ operation: "cancel", group_id: group.groupId }, "s1");
    for (const member of group.members) {
      await vi.waitFor(() => expect(service.getRun(member.runId).state).toBe("cancelled"));
    }
  });

  it("names the worker's session in a single run's callback, not only a group's", async () => {
    const { cwd, service, session, factory } = setup();
    vi.mocked(factory.create).mockResolvedValueOnce(fakeSession("worker-1"));
    const task = await service.handle({
      operation: "run",
      task: { name: "review", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Review", launch: { model: "test/model" } } },
    }, "s1") as RunSummary;
    const run = await service.waitForRun(task.runId);
    await vi.waitFor(() => expect(service.getRun(run.id).callbackState).toBe("delivered"));
    // The relay's next move is a deep link to the session that did the work;
    // without this line finding it costs the reader another tool call.
    expect(session.systemInputs.at(-1)!.text).toContain(`Run: ${run.id} / Session: worker-1`);
    // Its result is worker-1's last reply as worker-1 shows it: the card may open the session instead.
    expect(session.systemInputs.at(-1)!.origin).toMatchObject({ sourceSessionId: "worker-1", ownReply: true });
  });

  it("marks no failed run's callback as its session's own reply: the error is Pier's, not the session's", async () => {
    const { cwd, service, session, factory } = setup();
    vi.mocked(factory.create).mockResolvedValueOnce(fakeSession("worker-2", { error: "provider 529: overloaded" }));
    const task = await service.handle({
      operation: "run",
      task: { name: "flaky", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Try", launch: { model: "test/model" } } },
    }, "s1") as RunSummary;
    const run = await service.waitForRun(task.runId);
    expect(run.state).toBe("failed");
    await vi.waitFor(() => expect(service.getRun(run.id).callbackState).toBe("delivered"));
    expect(session.systemInputs.at(-1)!.origin).toMatchObject({ sourceSessionId: "worker-2", state: "failed" });
    expect(session.systemInputs.at(-1)!.origin).not.toHaveProperty("ownReply");
  });

  it("batches pending callbacks for one session into a single input", async () => {
    const { cwd, service, session } = setup();
    const task = await service.handle({ operation: "save", task: bashDraft(cwd, "echo done") }, "s1") as TaskDefinition;
    session.setState("streaming");
    const first = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    await service.waitForRun(first.runId);
    const second = await service.handle({ operation: "run", task_id: task.id }, "s1") as RunSummary;
    await service.waitForRun(second.runId);
    session.setState("idle");
    const before = session.systemInputs.length;
    skewClock()(1100);
    service.start(50);
    await vi.waitFor(() => expect(service.getRun(first.runId).callbackState).toBe("delivered"));
    expect(service.getRun(second.runId).callbackState).toBe("delivered");
    expect(session.systemInputs).toHaveLength(before + 1);
    expect(session.systemInputs.at(-1)!.origin).toMatchObject({
      kind: "task-callback",
      runIds: expect.arrayContaining([first.runId, second.runId]) as unknown,
    });
    // Several runs in one input: the first one's name and model as the card's
    // caption would attribute the others' results to it, so the batch carries
    // no provenance at all — the text names every run it contains.
    expect(session.systemInputs.at(-1)!.origin).not.toHaveProperty("source");
    expect(session.systemInputs.at(-1)!.origin).not.toHaveProperty("cwd");
    service.stop();
  });

  it("fires cron only at the next future occurrence", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:59.000Z"));
      const { service, session, store } = setup();
      const task = await service.create({
        name: "cron agent",
        trigger: { type: "cron", expression: "* * * * *", timezone: "UTC" },
        action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "tick" },
      });
      service.start(1000);
      expect(service.get(task.id).nextRunAt).toBe(Date.parse("2026-01-01T00:01:00.000Z"));
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      const runs = store.listRuns(task.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ triggerSource: "cron", state: "succeeded" });
      service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the remaining due tasks when one occurrence cannot be enqueued", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:59.000Z"));
      const { service, store, session } = setup();
      const cron = (name: string) => ({
        name,
        trigger: { type: "cron", expression: "* * * * *", timezone: "UTC" },
        action: { type: "agent", session: { mode: "reuse", sessionId: session.id }, prompt: "tick" },
      });
      const broken = await service.create(cron("broken"));
      const healthy = await service.create(cron("healthy"));
      const save = store.saveRun.bind(store);
      vi.spyOn(store, "saveRun").mockImplementation((run) => {
        if (run.taskId === broken.id) throw new Error("fixture run insert failed");
        save(run);
      });
      const due = Date.parse("2026-01-01T00:01:00.000Z");
      service.start(1000);
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.resolve();
      expect(store.listRuns(healthy.id)).toHaveLength(1);
      expect(store.listRuns(broken.id)).toEqual([]);
      // The failed insert rolled its advance back, so the occurrence is retried.
      expect(service.get(broken.id).nextRunAt).toBe(due);
      expect(service.get(healthy.id).nextRunAt).toBe(due + 60_000);
      service.stop();
    } finally {
      vi.useRealTimers();
    }
  });

});

describe("task admission and delivery regressions", () => {
  it.each(["all", "first"] as const)("rejects an entire %s group before creating sessions or starting scripts", async (joinMode) => {
    const { cwd, db, service, store, factory, hub, session } = setup();
    onTestFinished(() => { service.stop(); rmSync(cwd, { recursive: true, force: true }); });
    const good = await service.create(bashDraft(cwd, "echo ran > marker"));
    const archived = await service.create(bashDraft(cwd, "true"));
    service.archive(archived.id);
    const changed: string[] = [];
    hub.subscribeWorkspace((event) => {
      if (event.type === "task-run-changed" || event.type === "task-group-changed") changed.push(event.type);
    });
    const saves = vi.spyOn(store, "saveGroup");
    await expect(service.handle({ operation: "run", join: joinMode, tasks: [
      { prompt: "work", cwd, launch: { model: "test/model" } }, { task_id: good.id }, { task_id: archived.id },
    ] }, "s1")).rejects.toThrow("archived tasks cannot run");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(factory.create).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, "marker"))).toBe(false);
    expect(db.prepare("SELECT 1 FROM task_runs").all()).toEqual([]);
    expect(store.listOpenGroups()).toEqual([]);
    expect(saves).not.toHaveBeenCalled();
    expect(changed).toEqual([]);
    service.start(60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(session.systemInputs).toEqual([]);
  });

  it("does not execute a group when persisting a later member fails", async () => {
    const { cwd, service, store, factory, db } = setup();
    const task = await service.create({ name: "member", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "work" } });
    const save = store.saveRun.bind(store);
    let attempts = 0;
    vi.spyOn(store, "saveRun").mockImplementation((run) => {
      save(run);
      if (++attempts === 2) throw new Error("fixture disk failure");
    });
    expect(() => service.runGroup([task, task], "all", "s1", "s1", "followUp"))
      .toThrow("fixture disk failure");
    expect(db.prepare("SELECT 1 FROM task_runs").all()).toEqual([]);
    expect(store.listOpenGroups()).toEqual([]);
    expect(factory.create).not.toHaveBeenCalled();
  });

  it("settles a group consisting entirely of overlap skips", async () => {
    const { cwd, service, store } = setup();
    const task = await service.create(bashDraft(cwd, "true"));
    store.saveRun(storedRun("already-going", task, 1, { state: "running" }));
    const { group, runs } = service.runGroup([task, task], "all", "s1", null, "followUp");
    expect(runs.map((run) => run.state)).toEqual(["skipped", "skipped"]);
    expect(group.finishedAt).not.toBeNull();
    expect(group.memberRunIds).toEqual(runs.map((run) => run.id));
    expect(store.listOpenGroups()).toEqual([]);
  });

  it("keeps first-join's any-terminal rule when a member is skipped for overlap", async () => {
    const { cwd, service, store, factory } = setup();
    const busy = await service.create(bashDraft(cwd, "true"));
    store.saveRun(storedRun("already-going", busy, 1, { state: "running" }));
    const worker = await service.create({ name: "worker", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "work" } });
    const { group, runs } = service.runGroup([worker, busy], "first", "s1", null, "followUp");
    expect(group.winnerRunId).toBe(runs[1]!.id);
    expect(runs[1]!.state).toBe("skipped");
    expect(await service.waitForRun(runs[0]!.id)).toMatchObject({ state: "cancelled" });
    expect(factory.create).not.toHaveBeenCalled();
  });

  it.each(["all", "first"] as const)("retires a legacy empty %s group with an error instead of a fake completion", async (joinMode) => {
    const { service, store, hub, session } = setup();
    const errors: string[] = [];
    hub.subscribe("s1", (event) => { if (event.type === "error") errors.push(event.message); });
    store.saveGroup({ id: "empty", join: joinMode, invokedBySessionId: "s1", callbackSessionId: "s1",
      memberRunIds: [], winnerRunId: null, createdAt: 1, finishedAt: null,
      callbackState: null, callbackAttempts: 0, callbackError: null, callbackNextAttemptAt: null });
    service.start(60_000);
    onTestFinished(() => service.stop());
    expect(store.getGroup("empty")).toMatchObject({ callbackState: "abandoned", finishedAt: expect.any(Number) });
    expect(store.listOpenGroups()).toEqual([]);
    expect(errors.join(" ")).toContain("admission failed");
    expect(session.systemInputs).toEqual([]);
  });

  it("refuses an edit archived while its draft was still being validated", async () => {
    const { cwd, service } = setup();
    const task = await service.create(bashDraft(cwd, "true"));
    // Parked on the draft's directory check; archiving lands before it returns.
    const edit = service.update(task.id, bashDraft(cwd, "echo edited"));
    service.archive(task.id);
    await expect(edit).rejects.toThrow("archived tasks cannot be edited");
    expect(service.get(task.id)).toMatchObject({ archived: true, enabled: false, nextRunAt: null, revision: 1 });
  });

  it.each(["reject", "throw", "proof"] as const)("charges one callback attempt when delivery fails after send: %s", async (failure) => {
    const { cwd, service, store, router, session } = setup();
    const task = await service.create(bashDraft(cwd, "true"));
    const run = storedRun("result", task, 1, { callbackSessionId: "s1", callbackState: "pending" });
    store.saveRun(run);
    const send = vi.spyOn(session, "systemInput").mockImplementation(() => {
      if (failure === "throw") throw new Error("fixture synchronous refusal");
      return failure === "reject" ? Promise.reject(new Error("fixture refused")) : Promise.resolve();
    });
    let reads = 0;
    session.history = async () => {
      if (failure === "proof" && ++reads % 2 === 0) throw new Error("fixture proof read failed");
      return [];
    };
    const unreachable = vi.fn();
    const callbacks = new TaskCallbacks(store, router, () => {}, unreachable);
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
      await callbacks.deliver(run);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(send).toHaveBeenCalledTimes(attempt);
      expect(store.getRun(run.id)).toMatchObject({
        callbackAttempts: attempt, callbackState: attempt === MAX_DELIVERY_ATTEMPTS ? "abandoned" : "failed",
      });
    }
    expect(unreachable).toHaveBeenCalledTimes(1);
    await callbacks.deliver(run);
    expect(send).toHaveBeenCalledTimes(MAX_DELIVERY_ATTEMPTS);
  });
});

describe("task definitions from a public surface", () => {
  it("refuses a session policy that is not a mode at all", async () => {
    const { service } = setup();
    // Refused by the parser, not stored and run into the runner.
    await expect(service.create({
      name: "fork",
      trigger: { type: "manual" },
      action: { type: "agent", session: { mode: "fork" }, prompt: "Use context" },
    })).rejects.toThrow("agent session policy required");
  });
});

describe("owned system actions", () => {
  const draft = (name = "config-sync") => ({
    name: "Configuration sync",
    trigger: { type: "cron", expression: "*/5 * * * *", timezone: "UTC" },
    action: { type: "system", name },
  });
  const instance = (handler: (signal: AbortSignal) => Promise<string>) => ({
    ...BARE, systemActions: { "config-sync": handler },
  });

  it("reconciles by owner, preserves scheduling policy, and runs in process", async () => {
    const handler = vi.fn(async () => "Applied revision 2");
    const { service, factory } = setup(fakeSession(), instance(handler));
    const task = await service.create(draft(), "config-sync");
    expect(task).toMatchObject({ creator: "config-sync", revision: 1, enabled: true });
    expect(task.nextRunAt).not.toBeNull();
    const updated = await service.update(task.id, { ...draft(), enabled: false }, "config-sync");
    expect(updated).toMatchObject({ id: task.id, revision: 2, enabled: false, nextRunAt: null });
    service.start(60_000);
    onTestFinished(() => service.stop());
    expect(service.get(task.id)).toMatchObject({ enabled: false, nextRunAt: null });
    // Disabled only suspends scheduling; the owning Settings action still runs it.
    const done = await service.waitForRun(service.run(task.id).id);
    expect(done).toMatchObject({ state: "succeeded", result: { type: "system", text: "Applied revision 2" }, error: null });
    expect(done.startedAt).not.toBeNull();
    expect(handler).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    expect(factory.create).not.toHaveBeenCalled();
    expect(factory.resume).not.toHaveBeenCalled();
    expect(service.get(task.id)).toMatchObject({ enabled: false, nextRunAt: null });
    expect((await service.update(task.id, { ...draft(), enabled: true }, "config-sync")).nextRunAt).not.toBeNull();
    expect(service.archive(task.id, "config-sync")).toMatchObject({ enabled: false, archived: true, nextRunAt: null });
  });

  it("rejects an unnamed owner, `pier task` and inline spoofing while preserving owner guards", async () => {
    const handler = vi.fn(async () => "applied");
    const { cwd, service } = setup(fakeSession(), instance(handler));
    const task = await service.create(draft(), "config-sync");
    const publicTask = await service.create(bashDraft(cwd, "echo public"));
    const spoofed = { ...draft(), creator: "config-sync", by: "config-sync", id: task.id };
    for (const creator of ["http", "session:s1", "other"]) {
      await expect(service.create(draft(), creator)).rejects.toThrow(/trusted owner/);
    }
    for (const name of ["unknown", "toString", "__proto__"]) {
      await expect(service.create(draft(name), name)).rejects.toThrow(/unregistered/);
    }
    for (const name of ["http", "session:s1"]) {
      const rig = setup(fakeSession(), { ...BARE, systemActions: { [name]: handler } });
      await expect(rig.service.create(draft(name), name)).rejects.toThrow(/trusted owner/);
    }
    await expect(service.create(spoofed)).rejects.toThrow(/trusted owner/);
    await expect(service.update(task.id, spoofed)).rejects.toThrow(/reconciled by Pier/);
    await expect(service.update(publicTask.id, spoofed)).rejects.toThrow(/trusted owner/);
    for (const operation of ["save", "run"]) {
      await expect(service.handle({ operation, task: { ...spoofed, trigger: { type: "manual" } }, creator: "config-sync" }, "s1")).rejects.toThrow(/trusted owner/);
      await expect(service.handle({ operation, task: { ...draft("unknown"), trigger: { type: "manual" } } }, "s1")).rejects.toThrow(/trusted owner/);
    }
    await expect(service.handle({ operation: "save", task_id: task.id, task: bashDraft(cwd, "echo spoof"), by: "config-sync" }, "s1")).rejects.toThrow(/reconciled by Pier/);
    await expect(service.handle({ operation: "save", task_id: publicTask.id, task: spoofed }, "s1")).rejects.toThrow(/trusted owner/);
    await expect(service.update(publicTask.id, draft(), "config-sync")).rejects.toThrow(/trusted owner/);
    await expect(service.update(task.id, draft(), "other")).rejects.toThrow(/reconciled by Pier/);
    await expect(service.update(task.id, draft("unknown"), "config-sync")).rejects.toThrow(/trusted owner/);
    expect(() => service.archive(task.id)).toThrow(/reconciled by Pier/);
    expect(service.get(task.id)).toEqual(task);
    expect(handler).not.toHaveBeenCalled();
  });

  it("reports handler errors through the persisted run", async () => {
    const { service } = setup(fakeSession(), instance(async () => { throw new Error("apply failed"); }));
    const task = await service.create(draft(), "config-sync");
    const done = await service.waitForRun(service.run(task.id).id);
    expect(done).toMatchObject({ state: "failed", error: "Error: apply failed", result: null });
    expect(service.getRun(done.id)).toMatchObject({ state: "failed", error: "Error: apply failed" });
  });

  it.each(["cancel", "timeout"] as const)("observes %s even when the cooperative handler resolves after abort", async (operation) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const handler = vi.fn((signal: AbortSignal) => new Promise<string>((resolve) => {
      signal.addEventListener("abort", () => resolve("aborted work"), { once: true });
    }));
    const { service } = setup(fakeSession(), instance(handler));
    onTestFinished(() => service.stop());
    const task = await service.create({ ...draft(), timeoutSeconds: 1 }, "config-sync");
    const run = service.run(task.id);
    expect(service.getRun(run.id).state).toBe("running");
    expect(service.activeRunCount()).toBe(1);
    expect(service.run(task.id)).toMatchObject({ state: "skipped", skipReason: "overlap" });
    if (operation === "cancel") service.cancel(run.id);
    else await vi.advanceTimersByTimeAsync(1000);
    const done = await service.waitForRun(run.id);
    expect(handler.mock.calls[0]![0].aborted).toBe(true);
    expect(done).toMatchObject({
      state: { cancel: "cancelled", timeout: "failed" }[operation],
      error: { cancel: "cancelled", timeout: "task timed out" }[operation],
      result: null,
    });
    expect(service.activeRunCount()).toBe(0);
  });

  it("recovers interrupted runs without replay and fails observably when registration is missing", async () => {
    const handler = vi.fn(async () => "applied");
    const { store, factory, router, hub, service } = setup(fakeSession(), instance(handler));
    const task = await service.create(draft(), "config-sync");
    const now = Date.now();
    store.saveRun(storedRun("interrupted-system", task, now, { state: "running", result: null, finishedAt: null }));
    const restarted = new TaskService(store, factory, router, hub, BARE);
    restarted.start(60_000);
    onTestFinished(() => restarted.stop());
    restarted.resumeAfterRestart(RESTART);
    expect(restarted.getRun("interrupted-system")).toMatchObject({ state: "interrupted", error: "Pier restarted while the run was active" });
    expect(restarted.get(task.id)).toMatchObject({ enabled: true, creator: "config-sync" });
    expect(restarted.get(task.id).nextRunAt).toBeGreaterThan(now);
    const manual = restarted.run(task.id, null, "manual");
    expect(await restarted.waitForRun(manual.id)).toMatchObject({ state: "failed", error: "Error: unregistered system action: config-sync" });
    const cliRun = await restarted.handle({ operation: "run", task_id: task.id, callback: "none" }, "s1") as RunSummary;
    expect(await restarted.waitForRun(cliRun.runId)).toMatchObject({ state: "failed", error: "Error: unregistered system action: config-sync" });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(["http", "session:s1", "other"])("does not invoke a registered handler for a persisted definition owned by %s", async (creator) => {
    const handler = vi.fn(async () => "applied");
    const { service, store } = setup(fakeSession(), instance(handler));
    const task = await service.create(draft(), "config-sync");
    store.saveTask({ ...task, creator });
    const manual = service.run(task.id, null, "manual");
    expect(await service.waitForRun(manual.id)).toMatchObject({ state: "failed", error: expect.stringContaining("trusted owner") });
    const cliRun = await service.handle({ operation: "run", task_id: task.id, callback: "none", creator: "config-sync" }, "s1") as RunSummary;
    expect(await service.waitForRun(cliRun.runId)).toMatchObject({ state: "failed", error: expect.stringContaining("trusted owner") });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("a definition Pier's own code created", () => {
  // The bug this test exists for: the tools update task was reconciled at boot
  // and before every switch-triggered run, and an HTTP or `pier task` edit in
  // between still changed what the CRON run executed — while the switch went
  // on saying Pier keeps the tools current.
  it("is reconciled by its owner and edited, paused or archived by neither surface", async () => {
    const { cwd, service } = setup();
    // Created the way main.ts creates the tools update task.
    const owned = await service.create(bashDraft(cwd, "echo tools sync"), "tools");
    const mine = await service.create(bashDraft(cwd, "echo hi"));
    await expect(service.update(owned.id, bashDraft(cwd, "echo something else"))).rejects.toThrow(/reconciled by Pier/);
    expect(() => service.archive(owned.id)).toThrow(/reconciled by Pier/);
    // The other way in: `pier task`, which has no owner to name either.
    await expect(service.handle({
      operation: "save",
      task_id: owned.id,
      task: bashDraft(cwd, "echo something else"),
    }, "s1")).rejects.toThrow(/reconciled by Pier/);

    // Nothing moved: same script, still enabled, still not archived.
    expect(service.get(owned.id)).toMatchObject({
      enabled: true,
      archived: false,
      action: { script: "echo tools sync" },
    });
    // Running it is not editing it — that is what a flipped switch does.
    expect((await service.waitForRun(service.run(owned.id).id)).state).toBe("succeeded");
    // A task a person wrote is nobody's but theirs.
    expect(service.archive(mine.id).archived).toBe(true);

    // And the owner reconciles it, which is the whole point of the exception.
    const repaired = await service.update(owned.id, bashDraft(cwd, "echo repaired"), "tools");
    expect(repaired.action).toMatchObject({ script: "echo repaired" });
    expect(service.archive(owned.id, "tools").archived).toBe(true);
  });

  // The bug this test exists for: the guard is reachable from *inside* the
  // task layer too. A one-shot watch retires itself after a successful run,
  // and with no owner named that mutation was refused — so an owned task
  // failed immediately after succeeding.
  it("still retires itself when it is a one-shot watch, however it was created", async () => {
    const { cwd, service } = setup();
    const once = await service.create({
      ...bashDraft(cwd, "echo fixed"),
      name: "owned one-shot",
      trigger: { type: "watch", cwd, script: "exit 0", intervalSeconds: 60, mode: "once" },
    }, "tools");
    const run = await service.waitForRun(service.run(once.id).id);
    expect(run.state).toBe("succeeded");
    expect(run.error).toBeNull();
    expect(service.get(once.id).enabled).toBe(false);
  });
});

describe("continuing a run in a new session", () => {
  const usage = { tokens: 20_000, contextWindow: 200_000, compactAt: 100_000 };

  it("records a run's compactions and peak context, printed by runs and the callback", async () => {
    const { cwd, service, factory, session } = setup();
    const child = fakeSession("counted", { hold: true, contextUsage: usage });
    vi.mocked(factory.create).mockResolvedValueOnce(child);
    const task = await service.create({ name: "counted", trigger: { type: "manual" }, action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" } });
    const run = service.run(task.id, null, "agent", null, { invokedBySessionId: "owner", callbackSessionId: session.id, background: true });
    await vi.waitFor(() => expect(child.systemInputs).toHaveLength(1));
    child.emit({ type: "turn-end", text: "", meta: { completedAt: 1, durationMs: 1, tokens: 60_000 } });
    child.emit({ type: "context-compacted", before: 90_000, after: 15_000 });
    service.cancel(run.id);
    expect(await service.waitForRun(run.id)).toMatchObject({ compactions: 1, peakTokens: 90_000, compactAt: 100_000 });
    expect(service.ledger(null, 0)[0]).toMatchObject({ runId: run.id, context: "peak 90% of the compaction point, 1 compaction" });
    await vi.waitFor(() => expect(session.systemInputs.at(-1)?.text).toContain("Context: peak 90% of the compaction point, 1 compaction"));
  });

  /** A worker launched by s9 in a fresh session, ended, its record carrying `over`. */
  async function ended(over: Partial<TaskRun>) {
    const rig = setup();
    vi.mocked(rig.factory.create).mockResolvedValueOnce(fakeSession("old", { reply: "Did step one at abc1234." }));
    rig.service.branchLog = vi.fn(async (dir: string) => `${dir}: 1 commit`);
    const launched = await rig.service.handle({
      operation: "run",
      task: { name: "fix", action: { type: "agent", session: { mode: "fresh", cwd: rig.cwd }, prompt: "Fix the parser", launch: { model: "test/model", thinking: "high" } } },
    }, "s9") as RunSummary;
    const done = await rig.service.waitForRun(launched.runId);
    rig.store.saveRun({ ...done, ...over });
    vi.mocked(rig.factory.create).mockResolvedValueOnce(fakeSession("new"));
    return { ...rig, done };
  }
  const message = (service: TaskService, runId: string, extra: Record<string, unknown> = {}) =>
    service.handle({ operation: "message", run_id: runId, message: "Now the lexer", ...extra }, "s9") as Promise<{ delivery: string; reason?: string; run: RunSummary }>;

  it("hands a compacted session's continuation to a new one, briefed, in the same directory, role and model", async () => {
    const { service, store, done, cwd, factory } = await ended({ compactions: 1, peakTokens: 50_000, compactAt: 100_000 });
    const answer = await message(service, done.id);
    expect(answer).toMatchObject({ delivery: "handoff", reason: "the old session compacted 1 time" });
    const run = await service.waitForRun(answer.run.runId);
    expect(run).toMatchObject({ targetSessionId: "new", sessionMode: "fresh", resumedFromRunId: done.id, handoff: { fromSessionId: "old", reason: "the old session compacted 1 time", prompt: "Now the lexer" } });
    expect(store.roleOf("new")).toBe("worker");
    expect(vi.mocked(factory.create).mock.calls.at(-1)?.[0]).toMatchObject({ cwd, model: { provider: "test", id: "model" }, thinking: "off", role: "worker" });
    const text = run.context.renderedPrompt!;
    expect(text).toMatch(/^\[Pier task run \S+ — "fix"\]\n\n\[Pier: this continues run \S+ in a new session, because the old session compacted 1 time\. .*read a file's latest version before you change it\.\]/);
    for (const part of ["## Original task\n\nFix the parser", `## Last report (run ${done.id})\n\nDid step one at abc1234.`, `## Branch\n\n${cwd}: 1 commit`, "## Continue with\n\nNow the lexer"]) expect(text).toContain(part);
    expect(text.endsWith("Now the lexer")).toBe(true);
  });

  it("hands over past 70% of the compaction point, resumes in place below it", async () => {
    const worn = await ended({ compactions: 0, peakTokens: 71_000, compactAt: 100_000 });
    expect(await message(worn.service, worn.done.id)).toMatchObject({ delivery: "handoff", reason: "the old session's context peaked at 71% of its compaction point" });
    const fit = await ended({ compactions: 0, peakTokens: 70_000, compactAt: 100_000 });
    const answer = await message(fit.service, fit.done.id);
    expect(answer.delivery).toBe("resume");
    expect(await fit.service.waitForRun(answer.run.runId)).toMatchObject({ targetSessionId: "old", sessionMode: "reuse" });
  });

  it("--fresh forces one, names a failed branch summary, and is refused where no run made the session", async () => {
    const { service, done } = await ended({});
    service.branchLog = vi.fn(async () => { throw new Error("git log: not a repository"); });
    const answer = await message(service, done.id, { fresh: true });
    expect(answer).toMatchObject({ delivery: "handoff", reason: "the supervisor passed --fresh" });
    expect((await service.waitForRun(answer.run.runId)).context.renderedPrompt).toContain("## Branch\n\nunavailable: git log: not a repository");

    const own = setup();
    const task = await own.service.create({ name: "chat", trigger: { type: "manual" }, action: { type: "agent", session: { mode: "reuse", sessionId: own.session.id }, prompt: "Go" } });
    const inChat = await own.service.waitForRun(own.service.run(task.id, null, "agent", null, { invokedBySessionId: "s9" }).id);
    await expect(message(own.service, inChat.id, { fresh: true })).rejects.toThrow(`--fresh continues a session a run created; session ${own.session.id} is not one`);
    await expect(message(own.service, inChat.id, { fresh: "yes" })).rejects.toThrow("fresh must be true");
  });

  it("a session owed a result, its lead's worker still running, resumes in place; --fresh is refused", async () => {
    const { service, store, done } = await ended({ compactions: 2 });
    store.saveRun(storedRun("worker", done.context.definition, Date.now(), { state: "running", callbackSessionId: "old", finishedAt: null, result: null }));
    await expect(message(service, done.id, { fresh: true })).rejects.toThrow("1 run(s) still owe session old a result; --fresh waits for them");
    const answer = await message(service, done.id);
    expect(answer.delivery).toBe("resume");
    expect(await service.waitForRun(answer.run.runId)).toMatchObject({ targetSessionId: "old" });
  });

  it("refuses --run on a run whose session a handoff replaced, naming the replacing run", async () => {
    const { service, done } = await ended({ compactions: 1 });
    const { run } = await message(service, done.id);
    await service.waitForRun(run.runId);
    await expect(message(service, done.id)).rejects.toThrow(`session old was continued in a new session by run ${run.runId}; continue the newest run of that session instead`);
    await expect(message(service, done.id, { fresh: true })).rejects.toThrow(`by run ${run.runId}`);
  });

  it("a handoff that never opened its session replaces nothing: the old run hands off again, the failed one points at it", async () => {
    const { service, factory, done } = await ended({ compactions: 1 });
    vi.mocked(factory.create).mockReset().mockRejectedValueOnce(new Error("no such model")).mockResolvedValueOnce(fakeSession("new"));
    const failed = await service.waitForRun((await message(service, done.id)).run.runId);
    expect(failed).toMatchObject({ state: "failed", targetSessionId: null, handoff: { fromSessionId: "old" } });
    await expect(message(service, failed.id)).rejects.toThrow(`run ${failed.id} ended before its new session opened; --run ${done.id} to continue that work`);
    const again = await message(service, done.id);
    expect(again.delivery).toBe("handoff");
    expect(await service.waitForRun(again.run.runId)).toMatchObject({ targetSessionId: "new" });
  });

  it("two concurrent --run of one ended run open one new session, the second refused", async () => {
    const { service, done } = await ended({ compactions: 1 });
    const [first, second] = await Promise.allSettled([message(service, done.id), message(service, done.id)]);
    expect(first).toMatchObject({ status: "fulfilled", value: { delivery: "handoff" } });
    const winner = (first as PromiseFulfilledResult<{ run: RunSummary }>).value.run.runId;
    expect(second).toMatchObject({ status: "rejected", reason: { message: `session old was continued in a new session by run ${winner}; continue the newest run of that session instead` } });
    await service.waitForRun(winner);
  });
});

describe("pier task stats", () => {
  it("records on the run the calls its own turn made, a cancel too", async () => {
    const { cwd, service, factory } = setup();
    const child = fakeSession("counted", { hold: true });
    vi.mocked(factory.create).mockResolvedValueOnce(child);
    const task = await service.create({ name: "counted", trigger: { type: "manual" }, action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" } });
    const run = service.run(task.id, null, "agent", null, { invokedBySessionId: "owner", sourceSessionId: "s1", background: true });
    await vi.waitFor(() => expect(child.systemInputs).toHaveLength(1));
    for (const [toolCallId, toolName] of [["c", "bash"], ["d", "read"]]) child.emit({ type: "tool-start", toolCallId: toolCallId!, toolName: toolName!, args: {} });
    service.cancel(run.id);
    expect(await service.waitForRun(run.id)).toMatchObject({ state: "cancelled", toolCalls: 2 });
  });

  it("groups dispatched agent runs in the window by tier, role and model, cancelled apart", async () => {
    const { cwd, service, store } = setup();
    const base = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    const day = 86_400_000;
    const opus = { provider: "anthropic", id: "opus" };
    let n = 0;
    const seed = (name: string, launch: AgentLaunchPolicy, over: Partial<TaskRun> = {}, model: ModelRef | null = opus, thinking?: ThinkingLevel) => {
      const task: TaskDefinition = { ...base, name, action: { type: "agent", session: { mode: "fresh", cwd }, prompt: name, launch } };
      store.saveRun(storedRun(`r${String(++n)}`, task, now, { invokedBySessionId: "head", context: { definition: task, model: model ?? undefined, thinking }, finishedAt: now - n * 1000, ...over }));
    };
    // review-0's resume counts its own calls; a run without a count is uncounted, not zero.
    for (let i = 0; i < 7; i++) seed(`review-${String(i)}`, { tier: "hardest" }, i < 2 ? { toolCalls: 2 + i * 2 } : {}, opus, "high");
    seed("review-0", { tier: "hardest" }, { state: "failed", toolCalls: 3 }, opus, "high");
    seed("stopped", { tier: "hardest" }, { state: "cancelled", toolCalls: 1 }, opus, "high");
    seed("restarted", { tier: "hardest" }, { state: "interrupted" }, opus, "high");
    seed("plan", { tier: "hardest", role: "lead" }, { invokedBySessionId: null, triggerSource: "manual", toolCalls: 0 });
    seed("named-a", {});
    seed("named-b", {}, {}, { provider: "openai", id: "gpt" });
    seed("cheap", { tier: "cheap" });
    // Each of these is outside the measurement.
    seed("old", { tier: "cheap" }, { finishedAt: now - 31 * day });
    seed("head", { tier: "cheap" }, { invokedBySessionId: null });
    seed("cron", { tier: "cheap" }, { triggerSource: "cron" });
    seed("skipped", { tier: "cheap" }, { state: "skipped" });
    seed("live", { tier: "cheap" }, { state: "running", finishedAt: null });
    seed("unopened", { tier: "cheap" }, {}, null);

    const none = { toolCalls: 0, uncounted: 1 };
    // No transcript here: what they spent is unknown, not zero.
    const all = await service.stats(30);
    expect(all.rows.every((row) => row.usage === "unknown" && row.unknownRuns === row.runs + row.cancelled)).toBe(true);
    const rows = all.rows.map(({ usage: _usage, context: _context, unknownRuns: _unknown, ...row }) => row);
    expect({ ...all, rows }).toEqual({ days: 30, by: "model", total: 5, rows: [
      { tier: "hardest", role: "lead", provider: "anthropic", id: "opus", runs: 1, cancelled: 0, names: ["plan"], ...none, uncounted: 0 },
      { tier: "hardest", role: "worker", provider: "anthropic", id: "opus", thinking: "high", runs: 8, cancelled: 2,
        names: ["review-0", "review-1", "review-2", "review-3", "review-4"], toolCalls: 10, uncounted: 6 },
      { tier: "cheap", role: "worker", provider: "anthropic", id: "opus", runs: 1, cancelled: 0, names: ["cheap"], ...none },
      { tier: "named", role: "worker", provider: "anthropic", id: "opus", runs: 1, cancelled: 0, names: ["named-a"], ...none },
      { tier: "named", role: "worker", provider: "openai", id: "gpt", runs: 1, cancelled: 0, names: ["named-b"], ...none },
    ], goals: [] });
    expect((await service.stats(40)).rows.find((row) => row.tier === "cheap")?.names).toEqual(["cheap", "old"]);
    await expect(service.handle({ operation: "stats", days: 0 }, "head")).rejects.toThrow("days must be a positive whole number");
    await expect(service.handle({ operation: "stats", days: 1 }, "head")).resolves.toMatchObject({ days: 1 });
    await expect(service.handle({ operation: "stats", days: 1, by: "cost" }, "head")).rejects.toThrow("by must be one of model, role, tier, step, item, run");
    await expect(service.handle({ operation: "stats", days: 1, limit: 0 }, "head")).rejects.toThrow("limit must be a positive whole number");
  });

  it("splits a session's requests among its runs, and sums them by step, item and role", async () => {
    const { cwd, service, store, factory } = setup();
    const base = await service.create(bashDraft(cwd, "true"));
    const t0 = Date.now() - 3_600_000;
    const min = 60_000;
    const seed = (id: string, from: number, to: number, over: Partial<TaskRun>, launch: AgentLaunchPolicy = { tier: "balanced" }) => {
      const task: TaskDefinition = { ...base, name: id, action: { type: "agent", session: { mode: "fresh", cwd }, prompt: id, launch } };
      store.saveRun(storedRun(id, task, t0 + from * min, {
        invokedBySessionId: "head", sessionMode: "fresh", context: { definition: task, model: { provider: "anthropic", id: "opus" } },
        startedAt: t0 + from * min, finishedAt: t0 + to * min, ...over,
      }));
    };
    seed("work", 0, 10, { targetSessionId: "w", goalId: "g", peakTokens: 180_000, compactAt: 180_000 });
    seed("review", 10, 15, { targetSessionId: "r", goalId: "g", triggerSource: "goal", peakTokens: 90_000, compactAt: 180_000 });
    seed("fix", 15, 20, { targetSessionId: "w", goalId: "g", triggerSource: "goal", sessionMode: "reuse", peakTokens: 126_000, compactAt: 180_000 });
    seed("next", 20, 25, { targetSessionId: "w2", handoff: { fromSessionId: "w", reason: "the old session compacted 1 time", prompt: "go on" } });
    seed("lead", 0, 5, { targetSessionId: "l" }, { tier: "hardest", role: "lead" });
    seed("lead again", 6, 8, { targetSessionId: "l", sessionMode: "reuse" }, {});
    seed("gone", 0, 5, { targetSessionId: "deleted" });
    store.saveGoal({ id: "g", rootRunId: "work", supervisorSessionId: "head", cap: 3, round: 1, step: "review", currentRunId: "review", outcome: "done", reason: null, reviewModel: null, createdAt: t0, finishedAt: t0 });
    store.markOpenItems([{ op: "open", problem: "feature", stage: "built", runIds: ["work"] }], t0, "head", "main");

    const tokens = (n: number) => ({ input: n, output: n * 10, cacheRead: n * 100, cacheWrite: 0 });
    const at = (m: number, n: number) => ({ at: t0 + m * min, ms: 1000, tokens: tokens(n) });
    vi.mocked(factory.readUsage).mockResolvedValue(new Map([
      // At 30 the user spoke in the worker's session, outside every run: the fix's, the last before it.
      ["w", { requests: [at(1, 1), { at: t0 + 2 * min, ms: null, tokens: null }, at(16, 2), at(30, 9)], compactions: [{ at: t0 + 7 * min, before: 180_500, tokens: tokens(5) }] }],
      ["r", { requests: [at(11, 4)], compactions: [] }],
      ["w2", { requests: [at(21, 8)], compactions: [] }],
      ["l", { requests: [at(1, 1), at(7, 1)], compactions: [] }],
    ]));
    const outside = { runs: 1, usage: { requests: 1, ...tokens(9) } };

    const steps = Object.fromEntries((await service.stats(1, "step")).rows.map((r) => [r.step, r]));
    expect(steps.work).toMatchObject({ runs: 1, unknownRuns: 0, usage: { requests: 2, ...tokens(1), modelMs: 1000, unknownTokens: 1, unknownMs: 1, compaction: { ...tokens(5), modelMs: "unknown" } } });
    expect(steps.review?.usage).toEqual({ requests: 1, ...tokens(4), modelMs: 1000, unknownTokens: 0, unknownMs: 0 });
    expect(steps.fix).toMatchObject({ usage: { requests: 1, ...tokens(2) }, outside });
    expect(steps.work).not.toHaveProperty("outside");
    expect(steps.none).toMatchObject({ runs: 4, unknownRuns: 1, usage: { requests: 3, ...tokens(10) } });

    // The review is its goal's item's, and so is the run that continued the worker in a new session.
    expect((await service.stats(1, "item")).rows).toMatchObject([
      { item: "feature", chain: "main", runs: 4, usage: { requests: 5, ...tokens(15) },
        context: { peakPct: { p50: 70, p90: 100, max: 100 }, worn: 1, unknownPeak: 1, compactedRuns: 1, compactions: 1, compactedAtMin: { p50: 7, max: 7 }, handoffs: 1 } },
      { item: "unknown", runs: 3, unknownRuns: 1 },
    ]);
    // A lead's session resumed by a launch with no role is still the lead's.
    expect((await service.stats(1, "role")).rows.find((r) => r.role === "lead")).toMatchObject({ runs: 2, context: { peakPct: "unknown", unknownPeak: 2 } });

    const top = await service.stats(1, "run", 2);
    expect(top).toMatchObject({ total: 7, rows: [{ run: { id: "fix", compactAt: 180_000, ms: 5 * min, compactions: [] } }, { run: { id: "next", handoff: "the old session compacted 1 time" } }] });
    expect((await service.stats(1, "run")).rows.find((r) => r.run?.id === "work")?.run?.compactions).toEqual([{ min: 7, before: 180_500 }]);
  });

  it("counts compactions off the ledger where the transcript is gone, and calls them unknown where neither has them", async () => {
    const { cwd, service, store } = setup();
    const base = await service.create(bashDraft(cwd, "true"));
    const task: TaskDefinition = { ...base, action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "go", launch: { tier: "balanced" } } };
    const seed = (id: string, compactions?: number) => {
      store.saveRun(storedRun(id, task, Date.now(), {
        invokedBySessionId: "head", sessionMode: "fresh", targetSessionId: `s-${id}`, context: { definition: task, model: { provider: "anthropic", id: "opus" } },
        ...(compactions === undefined ? {} : { compactions }),
      }));
    };
    seed("uncounted");
    expect((await service.stats(1)).rows).toMatchObject([{ usage: "unknown", context: { compactedRuns: "unknown", compactions: "unknown", unknownCompactions: 1 } }]);
    seed("twice", 2);
    seed("never", 0);
    const [row] = (await service.stats(1)).rows;
    expect(row).toMatchObject({ unknownRuns: 3, context: { compactedRuns: 1, compactions: 2, unknownCompactions: 1 } });
    expect(row?.context).not.toHaveProperty("compactedAtMin");
    const facts = Object.fromEntries((await service.stats(1, "run")).rows.map((r) => [r.run?.id, r.run?.compactions]));
    expect(facts).toEqual({ uncounted: "unknown", twice: "unknown", never: [] });
  });

  it("reports a lead's turns outside its runs beside them, each with the run before it", async () => {
    const { cwd, service, store, factory } = setup();
    const base = await service.create(bashDraft(cwd, "true"));
    const now = Date.now();
    const min = 60_000;
    const task: TaskDefinition = { ...base, name: "lead", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "lead", launch: { tier: "hardest", role: "lead" } } };
    const seed = (id: string, from: number, to: number | null, over: Partial<TaskRun>) => {
      store.saveRun(storedRun(id, task, now + from * min, {
        invokedBySessionId: "head", sessionMode: "reuse", context: { definition: task, model: { provider: "anthropic", id: "opus" } },
        startedAt: now + from * min, finishedAt: to === null ? null : now + to * min, state: to === null ? "running" : "succeeded", ...over,
      }));
    };
    const day = -24 * 60;
    seed("before the window", 3 * day, 3 * day + 5, { targetSessionId: "l", sessionMode: "fresh", compactAt: 1000 });
    seed("first", -100, -90, { targetSessionId: "l", peakTokens: 100, compactAt: 1000 });
    // A milestone reported from a turn outside runs: a record with no model and no length.
    seed("milestone", -80, -80, { targetSessionId: "l", context: { definition: task } });
    seed("second", -50, -40, { targetSessionId: "l", peakTokens: 200, compactAt: 1000 });
    seed("in flight", -20, null, { targetSessionId: "l" });
    // A run in a session no run made: its other turns are the user's own.
    seed("visitor", -100, -90, { targetSessionId: "user" });

    const at = (m: number, input: number) => ({ at: now + m * min, ms: 1000, tokens: { input, output: 0, cacheRead: 0, cacheWrite: 0 } });
    vi.mocked(factory.readUsage).mockResolvedValue(new Map([
      ["l", {
        requests: [at(3 * day + 1, 1), at(2 * day, 2), at(-95, 10), at(-85, 600), at(-70, 950), at(-50, 20), at(-30, 300), at(-20, 7)],
        compactions: [{ at: now - 60 * min, before: 990, tokens: null }],
      }],
      ["user", { requests: [at(-95, 40), at(-60, 5000)], compactions: [] }],
    ]));

    const rows = Object.fromEntries((await service.stats(1, "run")).rows.map((r) => [r.run?.id, r]));
    expect(Object.keys(rows).sort()).toEqual(["first", "second", "visitor"]);
    expect(rows.first).toMatchObject({
      usage: { requests: 1, input: 10 }, context: { peakPct: { max: 10 }, compactions: 0 },
      outside: { runs: 1, usage: { requests: 2, input: 1550, modelMs: 2000, compaction: { unknownTokens: 1 } },
        context: { peakPct: { p50: 99, p90: 99, max: 99 }, worn: 1, unknownPeak: 0, compactedRuns: 1, compactions: 1, compactedAtMin: { p50: 40, max: 40 } } },
    });
    // A run's first request in the millisecond it started is the run's; the one in flight owns its own, and the ledger does not count it yet.
    expect(rows.second).toMatchObject({ usage: { requests: 1, input: 20 }, outside: { usage: { requests: 1, input: 300 }, context: { peakPct: { max: 30 }, compactions: 0 } } });
    expect(rows.visitor).toMatchObject({ usage: { requests: 1, input: 40 } });
    expect(rows.visitor).not.toHaveProperty("outside");

    expect((await service.stats(1, "role")).rows.find((r) => r.role === "lead")).toMatchObject({
      usage: { input: 30 + 40 }, outside: { runs: 2, usage: { requests: 3, input: 1850 }, context: { compactions: 1 } },
    });
  });
});

describe("resume after a restart", () => {
  /** Sessions opened by id, so the run's session and its callback's are two. */
  async function rig(sessions: Record<string, AgentSession | Error>) {
    const { cwd, factory, hub, store } = setup();
    const router = new Router(hub, async ({ conversationId }) => {
      const session = sessions[conversationId];
      if (!session) throw new Error(`no session ${conversationId}`);
      if (session instanceof Error) throw session;
      return session;
    });
    const task = await new TaskService(store, factory, router, hub, BARE)
      .create({ name: "worker", action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "Work" } });
    /** The row the last process left, then the boot that finds it. */
    const cut = (prompted: boolean): TaskService => {
      store.saveRun(storedRun("cut", task, 1000, {
        state: "running", startedAt: 1000, finishedAt: null, result: null,
        targetSessionId: "child", sessionMode: "fresh", invokedBySessionId: "parent", sourceSessionId: "parent",
        callbackSessionId: "parent", background: true, toolCalls: 2,
        context: { definition: task, ...(prompted ? { sessionId: "child", renderedPrompt: "the prompt" } : {}) },
      }));
      return new TaskService(store, factory, router, hub, BARE);
    };
    return { router, store, task, cut };
  }

  it("continues a prompted agent run on its own row with the restart input, and still calls back", async () => {
    const child = fakeSession("child");
    const parent = fakeSession("parent");
    const { store, task, cut } = await rig({ child, parent });
    const service = cut(true);
    const at = Date.now();
    // The stop's queue for the run's session goes in with the restart text: the run owns it.
    service.resumeAfterRestart({ at, downMs: 7_000, queuedFor: (id) => (id === "child" ? ["DO NOT DEPLOY"] : []) });
    expect(await service.waitForRun("cut")).toMatchObject({
      state: "succeeded", startedAt: 1000, error: null,
      result: { type: "agent", text: "agent result", sessionId: "child" },
      context: { sessionId: "child", renderedPrompt: "the prompt" },
    });
    // The calls before the stop were never saved: uncounted, not a partial count.
    expect(store.getRun("cut")).not.toHaveProperty("toolCalls");
    expect(child.systemInputs).toEqual([{
      text: restartInput(at, 7_000, ["DO NOT DEPLOY"]),
      origin: { kind: "restart", at, downMs: 7_000, taskId: task.id, runId: "cut", sourceSessionId: "parent", source: expect.objectContaining({ taskName: "worker" }) },
      mode: "prompt",
    }]);
    expect(child.systemInputs[0]!.text).toContain("> DO NOT DEPLOY");
    await vi.waitFor(() => expect(store.getRun("cut")?.callbackState).toBe("delivered"));
    expect(parent.systemInputs).toEqual([expect.objectContaining({ origin: expect.objectContaining({ kind: "task-callback", runId: "cut" }) })]);
  });

  it("opens the restart input with the session's users' language", async () => {
    const child = fakeSession("child", { history: [{ role: "user", text: "[Ada<U1> 12:00 lang=zh]\n跑一下" }] });
    const { cut } = await rig({ child, parent: fakeSession("parent") });
    const service = cut(true);
    const at = Date.now();
    service.resumeAfterRestart({ at, downMs: 7_000, queuedFor: () => [] });
    expect(await service.waitForRun("cut")).toMatchObject({ state: "succeeded", context: { renderedPrompt: "the prompt" } });
    expect(child.systemInputs.map((input) => input.text)).toEqual([`[lang=zh]\n${restartInput(at, 7_000, [])}`]);
  });

  it("gives a run whose session was never prompted its prompt, not the restart text", async () => {
    const child = fakeSession("child");
    const { cut } = await rig({ child, parent: fakeSession("parent") });
    const service = cut(false);
    service.resumeAfterRestart(RESTART);
    expect(await service.waitForRun("cut")).toMatchObject({ state: "succeeded", toolCalls: 0 });
    expect(child.systemInputs).toHaveLength(1);
    expect(child.systemInputs[0]).toMatchObject({ origin: { kind: "task-delegation", runId: "cut" }, mode: "prompt" });
    // Its session is the worker the row made, so the head is the worker's short one.
    expect(child.systemInputs[0]!.text).toBe('[Pier task run cut — "worker"]\n\nWork');
  });

  it("fails a resume whose session cannot open, with why, and calls back", async () => {
    const parent = fakeSession("parent");
    const { store, cut } = await rig({ child: new Error("session file gone"), parent });
    const service = cut(true);
    service.resumeAfterRestart(RESTART);
    const done = await service.waitForRun("cut");
    expect(done.state).toBe("failed");
    expect(done.error).toContain("could not resume after a restart: ");
    expect(done.error).toContain("session file gone");
    await vi.waitFor(() => expect(store.getRun("cut")?.callbackState).toBe("delivered"));
  });

  it.each(["aborted", "rejected"] as const)("leaves the row running when its turn is %s while stopping", async (end) => {
    const child = fakeSession("child", { hold: true });
    if (end === "rejected") {
      const held = child.systemInput.bind(child);
      child.systemInput = async (...args) => {
        await held(...args);
        throw new Error("turn cut");
      };
    }
    const { router, store, cut } = await rig({ child, parent: fakeSession("parent") });
    const service = cut(true);
    service.resumeAfterRestart(RESTART);
    await vi.waitFor(() => expect(child.state).toBe("streaming"));
    router.stopping();
    await child.abort();
    let settled = false;
    void service.waitForRun("cut").then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    expect(store.getRun("cut")).toMatchObject({ state: "running", finishedAt: null, callbackState: null });
  });

  it.each(["unproven", "in the transcript"] as const)("keeps a control message the stop left pending for a resumed run: %s", async (proof) => {
    const guidance = { kind: "task-message" as const, messageId: "m1" };
    const child = fakeSession("child", proof === "in the transcript"
      ? { history: [{ role: "system", text: "old guidance", origin: { ...guidance, taskId: "t", runId: "cut", sourceSessionId: "parent", messageKind: "steer" } }] }
      : {});
    const { store, cut } = await rig({ child, parent: fakeSession("parent") });
    const service = cut(true);
    onTestFinished(() => service.stop());
    store.saveMessage({
      id: "m1", runId: "cut", kind: "steer", fromSessionId: "parent", toSessionId: "child",
      state: "pending", content: "DO NOT DEPLOY", createdAt: 900, deliveredAt: null, error: null, attempts: 1, nextAttemptAt: null,
    });
    service.start(60_000);
    service.resumeAfterRestart(RESTART);
    expect(await service.waitForRun("cut")).toMatchObject({ state: "succeeded" });
    await vi.waitFor(() => expect(store.getMessage("m1")?.state).toBe("delivered"));
    // The outbox's transcript proof: a landed one is not sent again.
    const sent = child.systemInputs.filter((input) => input.origin.kind === "task-message");
    expect(sent).toHaveLength(proof === "unproven" ? 1 : 0);
    if (proof === "unproven") expect(sent[0]!.text).toContain("DO NOT DEPLOY");
  });

  it("leaves a run this process launched before the pass alone: it is neither re-executed nor written off", async () => {
    const { cwd, hub, store, service } = setup();
    onTestFinished(() => service.stop());
    const marks = join(cwd, "marks");
    const task = await service.create(bashDraft(cwd, `sleep 0.2; echo ran >> ${marks}`));
    const statuses: string[] = [];
    // Launched while the boot still waits for its secrets, say: it is in flight
    // when the pass runs, but it is this process's, not the last one's.
    const mine = service.run(task.id, null, "agent", null, { invokedBySessionId: "parent", callbackSessionId: null, background: true });
    hub.subscribe("parent", (event) => { if (event.type === "task-status") statuses.push(event.run.state); });
    expect(store.getRun(mine.id)?.state).toBe("running");
    service.resumeAfterRestart(RESTART);
    expect(await service.waitForRun(mine.id)).toMatchObject({ state: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(readFileSync(marks, "utf8")).toBe("ran\n");
    expect(statuses).not.toContain("interrupted");
    expect(store.getRun(mine.id)?.state).toBe("succeeded");
  });

  it("runs the last process's row once, however many times it is started", async () => {
    const child = fakeSession("child", { hold: true });
    const { store, cut } = await rig({ child, parent: fakeSession("parent") });
    const service = cut(true);
    service.resumeAfterRestart(RESTART);
    await vi.waitFor(() => expect(child.state).toBe("streaming"));
    // A second pass has nothing left; a second start of the same row is refused.
    service.resumeAfterRestart(RESTART);
    (service as unknown as { execution: { start(run: TaskRun): void } }).execution.start(store.getRun("cut")!);
    await child.abort();
    expect(await service.waitForRun("cut")).toMatchObject({ state: "succeeded" });
    // A refused start is not a queued one: nothing runs the row again once it ends.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(child.state).toBe("idle");
    expect(child.systemInputs).toHaveLength(1);
    expect(store.getRun("cut")?.state).toBe("succeeded");
  });
});

describe("abnormal-end notice", () => {
  const withHead = (abnormalEnd: (run: TaskRun) => void) => ({
    ...BARE,
    ...fakeChains({ main: ["head"] }),
    abnormalEnd,
  });

  it("owes one for an interruption always, a failure or an unasked cancel only off the head, never a root run", () => {
    const task = { id: "t" } as TaskDefinition;
    const run = (over: Partial<TaskRun>) => storedRun("r", task, 1, { invokedBySessionId: "lead", ...over });
    expect(owesNotice(run({ state: "interrupted" }), false, true)).toBe(true);
    expect(owesNotice(run({ state: "failed" }), false, false)).toBe(true);
    expect(owesNotice(run({ state: "failed" }), false, true)).toBe(false);
    expect(owesNotice(run({ state: "cancelled" }), true, false)).toBe(true);
    expect(owesNotice(run({ state: "cancelled" }), false, false)).toBe(false);
    expect(owesNotice(run({ state: "cancelled" }), true, true)).toBe(false);
    expect(owesNotice(run({ state: "succeeded" }), false, false)).toBe(false);
    expect(owesNotice(run({ state: "skipped" }), false, false)).toBe(false);
    expect(owesNotice(run({ state: "interrupted", invokedBySessionId: null }), false, false)).toBe(false);
  });

  it("notices a failed child whose result goes to a lead or nobody, not one the head's callback carries", async () => {
    const noticed: TaskRun[] = [];
    const { cwd, service } = setup(fakeSession("head"), withHead((run) => noticed.push(run)));
    const task = await service.create(bashDraft(cwd, "exit 3"));
    const fail = (callbackSessionId: string | null, invokedBySessionId: string | null = "lead") =>
      service.waitForRun(service.run(task.id, null, invokedBySessionId ? "agent" : "manual", null, { invokedBySessionId, callbackSessionId }).id);
    const toLead = await fail("lead");
    const toNobody = await fail(null);
    await fail("head", "head");
    await fail(null, null);
    expect(noticed.map((run) => run.id)).toEqual([toLead.id, toNobody.id]);
    expect(abnormalNote(toLead)).toBe(`"command" ended failed — Error: bash exited 3\n${runRef(toLead)}`);
  });

  it("notices a cancel asked by a session other than the head, not the head's, the cascade's or the internal one", async () => {
    const noticed: TaskRun[] = [];
    const { cwd, service } = setup(fakeSession("head"), withHead((run) => noticed.push(run)));
    const task = await service.create(bashDraft(cwd, "sleep 5"));
    const cancel = (by?: string) => {
      const run = service.run(task.id, null, "agent", null, { invokedBySessionId: "lead", callbackSessionId: "lead" });
      service.cancel(run.id, by);
      return service.waitForRun(run.id);
    };
    const byLead = await cancel("lead");
    await cancel("head");
    await cancel();
    // `pier task cancel` names its caller.
    const viaCli = service.run(task.id, null, "agent", null, { invokedBySessionId: "lead", callbackSessionId: null });
    await service.handle({ operation: "cancel", run_id: viaCli.id }, "lead");
    await service.waitForRun(viaCli.id);
    expect(noticed.map((run) => [run.id, run.state])).toEqual([[byLead.id, "cancelled"], [viaCli.id, "cancelled"]]);
    expect(abnormalNote(byLead)).toBe(`"command" ended cancelled\n${runRef(byLead)}`);
  });

  it("notices a cancel of a chain's run asked from another chain, not one asked from its own", async () => {
    const noticed: TaskRun[] = [];
    const { cwd, service } = setup(fakeSession("head"), { ...BARE, ...fakeChains({ main: ["head"], design: ["other"] }), abnormalEnd: (run: TaskRun) => noticed.push(run) });
    const task = await service.create(bashDraft(cwd, "sleep 5"));
    const cancel = (by: string) => {
      const run = service.run(task.id, null, "agent", null, { invokedBySessionId: "head", callbackSessionId: null });
      service.cancel(run.id, by);
      return service.waitForRun(run.id);
    };
    const byOther = await cancel("other");
    await cancel("head");
    expect(noticed.map((run) => run.id)).toEqual([byOther.id]);
  });

  it("notices a run written off at boot even when its result goes to the head", async () => {
    const noticed: TaskRun[] = [];
    const { cwd, store, factory, router, hub, service } = setup(fakeSession("head"), withHead((run) => noticed.push(run)));
    const task = await service.create(bashDraft(cwd, "true"));
    store.saveRun(storedRun("cut", task, Date.now(), {
      state: "running", finishedAt: null, result: null, invokedBySessionId: "head", callbackSessionId: "head",
    }));
    const booted = new TaskService(store, factory, router, hub, withHead((run) => noticed.push(run)));
    onTestFinished(() => booted.stop());
    booted.resumeAfterRestart(RESTART);
    expect(noticed.map((run) => [run.id, run.state])).toEqual([["cut", "interrupted"]]);
    expect(abnormalNote(noticed[0]!)).toContain("ended interrupted — Pier restarted while the run was active");
  });

  it("a reporter that throws does not unwind the settle", async () => {
    const { cwd, service } = setup(fakeSession("head"), withHead(() => { throw new Error("ledger down"); }));
    const task = await service.create(bashDraft(cwd, "exit 1"));
    const done = await service.waitForRun(service.run(task.id, null, "agent", null, { invokedBySessionId: "lead" }).id);
    expect(done.state).toBe("failed");
  });
});

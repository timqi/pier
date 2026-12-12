// What a run of its kind usually takes, on the item row, and the head's note once one runs past it or goes quiet.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db.js";
import { EventHub } from "../core/hub.js";
import { Router } from "../core/router.js";
import { fakeSession } from "../core/session.testkit.js";
import type { AgentFactory } from "../core/types.js";
import { fakeChains } from "./chain.testkit.js";
import { expectations, runKind } from "./expected.js";
import { openItemsStatus } from "./open-items.js";
import { TaskService } from "./service.js";
import { TaskStore } from "./store.js";
import type { AgentLaunchPolicy, TaskDefinition, TaskRun } from "./types.js";

const MIN = 60_000;

describe("expectations", () => {
  const fields = { tier: "balanced", role: null, source: "agent", mode: "fresh" };

  it("names a kind by tier and role, a goal's fresh run a review and a continued session's a follow-up", () => {
    expect(runKind(fields)).toBe("balanced worker");
    expect(runKind({ ...fields, mode: "reuse" })).toBe("balanced worker follow-up");
    expect(runKind({ ...fields, tier: "hardest", role: "lead" })).toBe("hardest lead");
    expect(runKind({ ...fields, source: "goal" })).toBe("balanced review");
    expect(runKind({ ...fields, source: "goal", mode: "reuse" })).toBe("balanced worker follow-up");
    expect(runKind({ ...fields, tier: null })).toBe("named worker");
  });

  const rows = (n: number, over = {}) => Array.from({ length: n }, (_, i) => ({ ...fields, state: "succeeded", ...over, ms: (n - i) * MIN }));

  it("reads the median and the 90th percentile by nearest rank, only for a kind with ten succeeded runs", () => {
    const kinds = expectations([...rows(10), ...rows(9, { tier: "cheap" }), ...rows(5, { tier: "cheap", state: "failed" })]);
    expect([...kinds]).toEqual([["balanced worker", { p50: 5 * MIN, p90: 9 * MIN }]]);
  });

  it("reads the 90th percentile over every ended run, so the long failed, cancelled and timed-out tail raises it", () => {
    const tail = [40, 50].map((m) => ({ ...fields, state: "failed", ms: m * MIN }));
    expect(expectations([...rows(10), ...tail]).get("balanced worker")).toEqual({ p50: 5 * MIN, p90: 40 * MIN });
  });
});

/** The chain `main` with the attached head `h0`; its agent runs work in a held session of their own. */
function rig() {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const cwd = mkdtempSync(join(tmpdir(), "pier-expected-"));
  const hub = new EventHub();
  const h0 = fakeSession("h0");
  const worker = fakeSession("w1", { hold: true });
  const factory = { create: vi.fn(async () => worker), find: vi.fn(async () => ({ id: "w1", cwd, createdAt: 1 })) } as unknown as AgentFactory;
  const router = new Router(hub, () => Promise.resolve(h0));
  router.attach({ channelId: "web", conversationId: "h0" }, h0);
  const db = openDb(":memory:");
  onTestFinished(() => db.close());
  const store = new TaskStore(db);
  const service = new TaskService(store, factory, router, hub, { modelMenu: () => [], ...fakeChains({ main: ["h0"] }) });
  onTestFinished(() => service.stop());
  const definition = (launch?: AgentLaunchPolicy): TaskDefinition => ({
    id: "t1", kind: "subagent", name: "Build it", description: "", enabled: true, archived: false, revision: 1,
    trigger: { type: "manual" }, callback: { type: "origin" }, timeoutSeconds: 7200, nextRunAt: null,
    action: { type: "agent", session: { mode: "fresh", cwd }, prompt: "go", ...(launch ? { launch } : {}) },
    creator: "session:h0", createdBySessionId: "h0", createdAt: 0, updatedAt: 0,
  });
  const run = (id: string, over: Partial<TaskRun>): TaskRun => ({
    id, taskId: "t1", taskRevision: 1, parentRunId: null, groupId: null, resumedFromRunId: null,
    triggerSource: "agent", invokedBySessionId: "h0", sourceSessionId: "h0", targetSessionId: null,
    sessionMode: "fresh", callbackSessionId: "h0", background: true,
    callbackState: null, callbackAttempts: 0, callbackError: null, callbackNextAttemptAt: null,
    state: "succeeded", input: null, context: { definition: definition({ tier: "balanced" }) }, probe: null, matched: null,
    result: null, error: null, skipReason: null, queuedAt: 0, startedAt: null, finishedAt: null, ...over,
  });
  /** Ten balanced workers that took 1 to 10 minutes. */
  const history = () => {
    const now = Date.now();
    for (let i = 1; i <= 10; i++) store.saveRun(run(`old${i}`, { queuedAt: now - DAY + i, finishedAt: now - DAY + i + i * MIN }));
  };
  const notes = () => h0.systemInputs.filter((i) => i.origin.kind === "open-items");
  return { cwd, h0, worker, store, service, run, definition, history, notes };
}
const DAY = 86_400_000;

describe("a run's expected time", () => {
  it("shows a live run's usual time on its item row, nothing for a kind with no history", () => {
    const r = rig();
    r.history();
    const now = Date.now();
    r.store.saveRun(r.run("live", { state: "running", queuedAt: now - 3 * MIN }));
    r.store.saveRun(r.run("fresh", { state: "running", queuedAt: now - 3 * MIN, context: { definition: r.definition({ tier: "cheap" }) } }));
    r.store.markOpenItems([{ op: "open", problem: "build", stage: "worker running", runIds: ["live"] }, { op: "open", problem: "other", stage: "worker running", runIds: ["fresh"] }], now, "h0", "main", {});
    const open = r.service.openItems("main");
    expect(open.items.map((i) => i.runs[0]!.usual)).toEqual([5 * MIN, undefined]);
    expect(openItemsStatus(open, now).snapshot.items.map((i) => [i.metadata, i.expected])).toEqual([[["elapsed 3m"], "usually ~5m"], [["elapsed 3m"], undefined]]);
  });

  it("reads the durations of every ended agent run a session launched, never a skipped one", () => {
    const r = rig();
    r.history();
    const now = Date.now();
    r.store.saveRun(r.run("timeout", { state: "failed", error: "task timed out", queuedAt: now - 2 * DAY, finishedAt: now - 2 * DAY + 60 * MIN }));
    r.store.saveRun(r.run("skip", { state: "skipped", queuedAt: now - 2 * DAY, finishedAt: now - 2 * DAY }));
    r.store.saveRun(r.run("live", { state: "running", queuedAt: now - MIN }));
    const read = r.store.runDurations(now - 30 * DAY);
    expect(read).toHaveLength(11);
    expect(read.filter((d) => d.state === "failed").map((d) => d.ms)).toEqual([60 * MIN]);
  });

  it("tells the head once of a run past twice its kind's 90th percentile, in a turn of its own; one just past it is normal", async () => {
    const r = rig();
    r.history();
    const now = Date.now();
    r.store.saveRun(r.run("slow", { state: "running", queuedAt: now - 19 * MIN, startedAt: now - 19 * MIN }));
    r.store.saveRun(r.run("ok", { state: "running", queuedAt: now - 12 * MIN, startedAt: now - 12 * MIN }));
    r.service.start(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.notes()).toEqual([{ mode: "followUp", origin: { kind: "open-items", turn: true }, text: expect.stringContaining(
      "[Pier: run slow \"Build it\" has run 19m: 9 in 10 balanced worker runs finish within 9m, usually 5m; told only past 18m, twice that and at least 5m over it. This is for the user, not <silent>",
    ) }]);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(r.notes()).toHaveLength(1);
  });

  it("waits 5 minutes past a short 90th percentile, though twice it has passed", async () => {
    const r = rig();
    const now = Date.now();
    const cheap = { context: { definition: r.definition({ tier: "cheap" }) } };
    // Ten cheap workers, eight of 1m, then 2m and 3m: the 90th percentile 2m, twice it 4m.
    [1, 1, 1, 1, 1, 1, 1, 1, 2, 3].forEach((m, i) => r.store.saveRun(r.run(`old${i}`, { ...cheap, queuedAt: now - DAY + i, finishedAt: now - DAY + i + m * MIN })));
    r.store.saveRun(r.run("short", { ...cheap, state: "running", queuedAt: now - 5 * MIN, startedAt: now - 5 * MIN }));
    r.service.start(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.notes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(r.notes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(r.notes().map((n) => n.text)).toEqual([expect.stringContaining(
      "[Pier: run short \"Build it\" has run 7m: 9 in 10 cheap worker runs finish within 2m, usually 1m; told only past 7m, twice that and at least 5m over it.",
    )]);
  });

  it("carries a lead's live worker on the lead's item: its usual time on the row, its lateness to the lead's head", async () => {
    const r = rig();
    r.history();
    const now = Date.now();
    // The lead's turn ended once it launched its worker; the worker does the item's work.
    r.store.saveRun(r.run("lead", { targetSessionId: "lead1", queuedAt: now - 31 * MIN, finishedAt: now - 30 * MIN, context: { definition: r.definition({ tier: "balanced", role: "lead" }) } }));
    r.store.saveRun(r.run("lw", { state: "running", invokedBySessionId: "lead1", sourceSessionId: "lead1", callbackSessionId: "lead1", targetSessionId: "lw1", queuedAt: now - 30 * MIN, startedAt: now - 30 * MIN }));
    r.store.markOpenItems([{ op: "open", problem: "big", stage: "lead running", runIds: ["lead"] }], now, "h0", "main", {});
    const open = r.service.openItems("main");
    expect(open.items.map((i) => i.runs.map((run) => [run.runId, run.usual]))).toEqual([[["lead", 5 * MIN]]]);
    expect(openItemsStatus(open, now).snapshot.items[0]!.expected).toBe("usually ~5m");
    r.service.start(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.notes().map((n) => n.text)).toEqual([expect.stringContaining("[Pier: run lw \"Build it\" has run 30m: 9 in 10 balanced worker runs finish within 9m")]);
  });

  it("tells the head of a run with no tool call for ten minutes, once", async () => {
    const r = rig();
    r.service.start(1000);
    const task = await r.service.create({ name: "Build it", trigger: { type: "manual" }, action: { type: "agent", session: { mode: "fresh", cwd: r.cwd }, prompt: "go" }, timeoutSeconds: 7200 });
    const launched = r.service.run(task.id, null, "agent", null, { invokedBySessionId: "h0", callbackSessionId: "h0" });
    await vi.waitFor(() => expect(r.worker.systemInputs).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(8 * MIN);
    r.worker.emit({ type: "tool-start", toolCallId: "c1", toolName: "bash", args: {} });
    // A call in flight — a long build or test suite — is work, however long it runs.
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(r.notes()).toEqual([]);
    r.worker.emit({ type: "tool-end", toolCallId: "c1", isError: false, output: "ok" });
    await vi.advanceTimersByTimeAsync(9 * MIN);
    expect(r.notes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(r.notes().map((n) => n.text)).toEqual([expect.stringContaining(`[Pier: run ${launched.id} "Build it" has run 48m: no tool call for 10m.`)]);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(r.notes()).toHaveLength(1);
    await r.worker.abort();
  });
});

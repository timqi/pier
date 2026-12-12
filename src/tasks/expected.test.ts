// What a run of its kind usually takes, on the item row.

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

  const rows = (n: number, over = {}) => Array.from({ length: n }, (_, i) => ({ ...fields, ...over, ms: (n - i) * MIN }));

  it("reads the median by nearest rank, only for a kind with ten runs", () => {
    expect([...expectations([...rows(10), ...rows(9, { tier: "cheap" })])]).toEqual([["balanced worker", 5 * MIN]]);
  });
});

/** The chain `main` with the attached head `h0`. */
function rig() {
  const cwd = mkdtempSync(join(tmpdir(), "pier-expected-"));
  const hub = new EventHub();
  const h0 = fakeSession("h0");
  const factory = { create: vi.fn(), find: vi.fn() } as unknown as AgentFactory;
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
  return { store, service, run, definition, history };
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

  it("reads the durations of the succeeded agent runs a session launched only", () => {
    const r = rig();
    r.history();
    const now = Date.now();
    r.store.saveRun(r.run("timeout", { state: "failed", error: "task timed out", queuedAt: now - 2 * DAY, finishedAt: now - 2 * DAY + 60 * MIN }));
    r.store.saveRun(r.run("skip", { state: "skipped", queuedAt: now - 2 * DAY, finishedAt: now - 2 * DAY }));
    r.store.saveRun(r.run("live", { state: "running", queuedAt: now - MIN }));
    expect(r.store.runDurations(now - 30 * DAY).map((d) => d.ms).sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, i) => (i + 1) * MIN));
  });

  it("carries a lead's live worker's usual time on the lead's item", () => {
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
  });
});

import { describe, expect, it, onTestFinished } from "vitest";
import { openDb } from "../db.js";
import { RuntimeStore } from "./runtime-store.js";

const store = () => {
  const db = openDb(":memory:");
  onTestFinished(() => db.close());
  return new RuntimeStore(db);
};

const origin = { kind: "task-delegation", taskId: "t", runId: "r", sourceSessionId: null } as const;

describe("runtime sessions", () => {
  it("has a row before its first prompt, then takes the runtime's id, a title and a model change", () => {
    const s = store();
    const prompt = { text: "base", tokens: 1, blocks: [{ label: "Pier baseline", text: "base" }] };
    expect(s.createSession({ id: "a", runtime: "codex", cwd: "/w", name: "fix", createdAt: 10, model: { provider: "openai", id: "gpt" }, thinking: "high", prompt }))
      .toEqual({ id: "a", runtime: "codex", nativeId: null, cwd: "/w", name: "fix", createdAt: 10, modifiedAt: 10, model: { provider: "openai", id: "gpt" }, thinking: "high", prompt });
    s.createSession({ id: "b", runtime: "claude", nativeId: "b", cwd: "/v", createdAt: 20 });
    expect(s.listSessions().map((r) => r.id)).toEqual(["b", "a"]);
    expect(s.listSessions()[1]).not.toHaveProperty("prompt");
    s.updateSession("a", { nativeId: "thr-1", title: "Fix the parser", thinking: "low", modifiedAt: 30 });
    s.updateSession("a", {});
    expect(s.getSession("a")).toMatchObject({ nativeId: "thr-1", title: "Fix the parser", thinking: "low", modifiedAt: 30, name: "fix" });
    s.updateSession("a", { name: "", model: { provider: "openai", id: "gpt-2" } });
    expect(s.getSession("a")?.name).toBeUndefined();
    expect(s.getSession("a")?.model).toEqual({ provider: "openai", id: "gpt-2" });
    expect(s.listSessions().map((r) => r.id)).toEqual(["a", "b"]);
    expect(s.getSession("none")).toBeUndefined();
  });
});

describe("runtime inputs", () => {
  it("moves handed → confirmed → settled, never back, and keeps the settle's tokens", () => {
    const s = store();
    s.createSession({ id: "a", runtime: "claude", cwd: "/w", createdAt: 1 });
    s.insertInput({ sessionId: "a", inputId: "i1", origin, state: "handed", text: "do it", at: 2 });
    s.insertInput({ sessionId: "a", inputId: "i2", state: "shown", text: "nothing running", at: 3, origin: { kind: "chat-command", command: "stop" } });
    expect(s.moveInput("a", "i1", "confirmed", ["handed"])).toBe(true);
    expect(s.settleInput("a", "i1", 9, 1234)).toBe(true);
    // A late echo does not undo the settle, and a second settle changes nothing.
    expect(s.moveInput("a", "i1", "confirmed", ["handed"])).toBe(false);
    expect(s.settleInput("a", "i1", 10)).toBe(false);
    expect(s.inputs("a")).toEqual([
      { sessionId: "a", inputId: "i1", origin, state: "settled", text: "do it", at: 2, settledAt: 9, tokens: 1234 },
      { sessionId: "a", inputId: "i2", origin: { kind: "chat-command", command: "stop" }, state: "shown", text: "nothing running", at: 3 },
    ]);
    expect(s.inputs("a", ["shown"]).map((r) => r.inputId)).toEqual(["i2"]);
  });

  it("records a refusal's reason, never on a settled input", () => {
    const s = store();
    s.createSession({ id: "a", runtime: "claude", cwd: "/w", createdAt: 1 });
    s.insertInput({ sessionId: "a", inputId: "p", state: "handed", text: "hi", at: 2 });
    expect(s.refuseInput("a", "p", "claude is not installed")).toBe(true);
    expect(s.inputs("a")[0]).toMatchObject({ state: "refused", error: "claude is not installed" });
    s.insertInput({ sessionId: "a", inputId: "q", state: "handed", text: "ok", at: 3 });
    s.settleInput("a", "q", 4);
    expect(s.refuseInput("a", "q", "late")).toBe(false);
    expect(s.inputs("a")[1]).toMatchObject({ state: "settled" });
  });

  it("reads one message's rows by its id and its companions only", () => {
    const s = store();
    s.createSession({ id: "a", runtime: "codex", cwd: "/w", createdAt: 1 });
    for (const id of ["m", "m.1", "m.2", "m2", "mx.1", "n"]) s.insertInput({ sessionId: "a", inputId: id, state: "handed", text: id, at: 2 });
    expect(s.batch("a", "m").map((r) => r.inputId)).toEqual(["m", "m.1", "m.2"]);
  });
});

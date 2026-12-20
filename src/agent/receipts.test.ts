import { describe, expect, it, onTestFinished } from "vitest";
import type { SystemInputOrigin } from "../core/types.js";
import { openDb } from "../db.js";
import { mergeHistory, Receipts, type RuntimeTurn } from "./receipts.js";
import { RuntimeStore } from "./runtime-store.js";

const callback = (runId: string): SystemInputOrigin => ({ kind: "task-callback", taskId: "t", runId, sourceSessionId: null });
const seed: SystemInputOrigin = { kind: "session-seed", reason: "first", previousSessionId: null };

/** A clock and ids a test can read; the runtime is the test itself, echoing by id. */
function setup() {
  const db = openDb(":memory:");
  onTestFinished(() => db.close());
  const store = new RuntimeStore(db);
  store.createSession({ id: "s", runtime: "codex", cwd: "/w", createdAt: 0 });
  let t = 100;
  let n = 0;
  const receipts = new Receipts(store, "s", () => (t += 10), () => `id${++n}`);
  return { store, receipts, states: () => store.inputs("s").map((r) => `${r.inputId}:${r.state}`) };
}

describe("Receipts", () => {
  it("moves an input handed → confirmed → settled, pending only until the echo", () => {
    const { receipts, states, store } = setup();
    const { inputId, text } = receipts.hand([{ text: "result", origin: callback("r1") }]);
    expect(text).toBe("result");
    expect(receipts.pendingSystemInputs()).toEqual([callback("r1")]);
    receipts.confirm(inputId);
    expect(receipts.pendingSystemInputs()).toEqual([]);
    receipts.settle(inputId, 4200);
    expect(states()).toEqual(["id1:settled"]);
    expect(store.inputs("s")[0]).toMatchObject({ tokens: 4200, settledAt: 120 });
  });

  it("never reports an unknown outcome as pending, and never re-sends it", () => {
    const { receipts, states } = setup();
    const { inputId } = receipts.hand([{ text: "x", origin: callback("r1") }]);
    receipts.lost(inputId);
    expect(receipts.pendingSystemInputs()).toEqual([]);
    expect(states()).toEqual(["id1:handed"]);
  });

  it("holds follow-ups for one batch at turn end, and clearQueue recalls them exactly", () => {
    const { receipts, states } = setup();
    receipts.followUp({ text: "and this" });
    receipts.followUp({ text: "run done", origin: callback("r2") });
    expect(receipts.pendingQueue()).toEqual({ steering: [], followUp: ["and this", "run done"] });
    expect(receipts.pendingSystemInputs()).toEqual([callback("r2")]);
    expect(receipts.clearQueue()).toEqual({ steering: [], followUp: ["and this", "run done"] });
    expect(receipts.takeFollowUps()).toEqual([]);

    receipts.followUp({ text: "one" });
    receipts.followUp({ text: "two", origin: callback("r3") });
    const batch = receipts.takeFollowUps();
    const { inputId, text } = receipts.hand(batch);
    expect(text).toBe("one\n\ntwo");
    expect(states()).toEqual(["id1:handed", "id1.1:handed"]);
    receipts.confirm(inputId);
    receipts.settle(inputId);
    expect(states()).toEqual(["id1:settled", "id1.1:settled"]);
  });

  it("prefixes a held seed to the next prompt, carried once that prompt is confirmed", () => {
    const { receipts, states } = setup();
    receipts.hold("digest", seed);
    expect(receipts.hand([{ text: "steer" }]).text).toBe("steer");
    const prompt = receipts.hand([{ text: "hello" }], { carrySeeds: true });
    expect(prompt.text).toBe("digest\n\nhello");
    // In flight with the first prompt: a second one does not carry it too.
    expect(receipts.hand([{ text: "again" }], { carrySeeds: true }).text).toBe("again");
    expect(states()).toEqual(["id1:held", "id2:handed", "id3:handed", "id4:handed"]);
    receipts.confirm(prompt.inputId);
    expect(states()).toEqual(["id1:carried", "id2:handed", "id3:confirmed", "id4:handed"]);
    expect(receipts.hand([{ text: "later" }], { carrySeeds: true }).text).toBe("later");
  });

  it("gives a seed back when its prompt is refused or lost", () => {
    const { receipts, states } = setup();
    receipts.hold("digest", seed);
    receipts.refuse(receipts.hand([{ text: "hello" }], { carrySeeds: true }).inputId, "no key");
    const retry = receipts.hand([{ text: "retry" }], { carrySeeds: true });
    expect(retry.text).toBe("digest\n\nretry");
    receipts.lost(retry.inputId);
    const third = receipts.hand([{ text: "third" }], { carrySeeds: true });
    expect(third.text).toBe("digest\n\nthird");
    receipts.settle(third.inputId);
    expect(states()).toEqual(["id1:carried", "id2:refused", "id3:handed", "id4:settled"]);
  });

  it("keeps a chat command's answer as a row only", () => {
    const { receipts, states } = setup();
    receipts.show("nothing running", { kind: "chat-command", command: "stop" });
    expect(states()).toEqual(["id1:shown"]);
    expect(receipts.pendingSystemInputs()).toEqual([]);
  });
});

describe("mergeHistory", () => {
  it("puts Pier's rows back into the runtime's transcript by input id", () => {
    const { receipts, store } = setup();
    receipts.hold("digest", seed);                                            // id1 @110
    const first = receipts.hand([{ text: "hello" }], { carrySeeds: true });   // id2 @120
    receipts.settle(first.inputId, 900);                                      // @130
    receipts.show("nothing running", { kind: "chat-command", command: "stop" }); // id3 @140
    const batch = receipts.hand([{ text: "result", origin: callback("r1") }, { text: "and you?" }]); // id4, id4.1 @150
    receipts.confirm(batch.inputId);
    const refused = receipts.hand([{ text: "late" }]);                       // id5 @160
    receipts.refuse(refused.inputId, "no key");
    const unknown = receipts.hand([{ text: "lost" }]);                       // id6 @170
    receipts.lost(unknown.inputId);

    // What the runtime replays: the carried text whole, its own reply, a turn it started itself.
    const runtime: RuntimeTurn[] = [
      { turn: { role: "user", text: "digest\n\nhello" }, inputId: first.inputId },
      { turn: { role: "assistant", text: "hi" } },
      { turn: { role: "user", text: "result\n\nand you?" }, inputId: batch.inputId },
      { turn: { role: "assistant", text: "noted" } },
      { turn: { role: "assistant", text: "background job ended" } },
    ];
    expect(mergeHistory(runtime, store.inputs("s"))).toEqual([
      { role: "system", text: "digest", origin: seed, at: 110 },
      { role: "user", text: "hello", at: 120 },
      { role: "assistant", text: "hi", meta: { completedAt: 130, durationMs: 10, tokens: 900 } },
      { role: "system", text: "nothing running", origin: { kind: "chat-command", command: "stop" }, at: 140 },
      { role: "system", text: "result", origin: callback("r1"), at: 150 },
      { role: "user", text: "and you?", at: 150 },
      { role: "assistant", text: "noted" },
      { role: "assistant", text: "background job ended" },
      { role: "user", text: "late", at: 160 },
      { role: "assistant", text: "", error: "no key" },
    ]);
  });
});

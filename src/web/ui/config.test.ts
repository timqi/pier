// The one decision in Settings → Agent that is not about drawing anything:
// what a write that did not land turns into.

import { afterEach, describe, expect, it } from "vitest";
import { writeSettings } from "./config.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** One answer from PUT /api/settings, as the route sends it. */
const answering = (body: unknown, status = 200): void => {
  globalThis.fetch = () =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
};

describe("a settings write that did not land", () => {
  // The bug this test exists for: the switch stayed visually flipped and
  // nothing at all appeared on screen (§5).
  it("is a failed outcome with no state to redraw from, not a rejection", async () => {
    globalThis.fetch = () => Promise.reject(new Error("Failed to fetch"));
    const { outcome, answer } = await writeSettings({ tool: { name: "rg", on: true } }, "Saved.");
    expect(outcome.state).toBe("failed");
    expect(outcome.text).toContain("Failed to fetch");
    expect(answer).toBeUndefined();
  });

  it("says what the server refused, when it is the server that refused", async () => {
    answering({ error: "this Pier manages no tool called rgg" }, 400);
    const { outcome, answer } = await writeSettings({ tool: { name: "rgg", on: true } }, "Saved.");
    expect(outcome).toEqual({ state: "failed", text: "this Pier manages no tool called rgg" });
    expect(answer).toBeUndefined();
  });

  it("does not claim saved when the answer cannot be read", async () => {
    globalThis.fetch = () => Promise.resolve(new Response("<html>proxy error</html>", { status: 200 }));
    const { outcome, answer } = await writeSettings({ tool: { name: "rg", on: true } }, "Saved.");
    expect(outcome.state).toBe("failed");
    expect(outcome.text).toContain("could not be read");
    expect(answer).toBeUndefined();
  });

  it("carries the state back, and what became of the install, when it did land", async () => {
    answering({ catalog: [], toolsTaskId: "t1", toolsSync: { state: "waiting" } });
    const waiting = await writeSettings({ tool: { name: "rg", on: true } }, "Saved.");
    expect(waiting.outcome).toEqual({
      state: "saved",
      text: "Saved — a sync is already running; this change goes in the run right after it.",
    });
    expect(waiting.answer?.toolsTaskId).toBe("t1");

    answering({ catalog: [], toolsTaskId: null, toolsSync: { state: "refused", reason: "no CLI to run" } });
    const refused = await writeSettings({ tool: { name: "rg", on: true } }, "Saved.");
    expect(refused.outcome).toEqual({ state: "failed", text: "Saved, but nothing will install it: no CLI to run" });
    // Refused is still stored: the page redraws from what came back.
    expect(refused.answer).toBeDefined();
  });
});

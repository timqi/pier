import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { readUsage } from "./usage.js";

it("reads each request's and compaction's tokens, a missing report unknown rather than zero", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pier-usage-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const usage = { input: 2, output: 30, cacheRead: 400, cacheWrite: 50 };
  const zeros = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const message = (over: object): string => JSON.stringify({ type: "message", timestamp: "2026-01-01T00:00:01Z", message: { role: "assistant", ...over } });
  const path = join(dir, "s.jsonl");
  writeFileSync(path, [
    JSON.stringify({ type: "session", id: "s" }),
    // Quoted in a tool result, a transcript's own words are no request.
    JSON.stringify({ type: "message", message: { role: "toolResult", content: message({ timestamp: 1, usage }) } }),
    message({ timestamp: 1000, durationMs: 700, usage: { ...usage, totalTokens: 482 } }),
    message({ timestamp: 2000, stopReason: "error", usage: zeros }),
    '{"type":"message","message":{"role":"assistant",broken',
    JSON.stringify({ type: "compaction", timestamp: "2026-01-01T00:00:03Z", tokensBefore: 180_100, usage }),
    message({ timestamp: 4000, usage }).slice(0, -5), // still being appended
  ].join("\n"));
  expect(await readUsage(path)).toEqual({
    requests: [{ at: 1000, ms: 700, tokens: usage }, { at: 2000, ms: null, tokens: null }],
    compactions: [{ at: Date.parse("2026-01-01T00:00:03Z"), before: 180_100, tokens: usage }],
  });
});

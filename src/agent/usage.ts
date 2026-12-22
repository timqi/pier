// What a session's model requests spent, read off its transcript: Pi stamps
// each assistant message and compaction with the provider's usage as it lands.

import { promises as fs } from "node:fs";
import type { SessionUsage, TokenUsage } from "../core/types.js";
import { logger } from "../log.js";

const log = logger("agent");

const NEWLINE = 0x0a;

interface Entry {
  type?: string;
  timestamp?: string;
  tokensBefore?: number;
  usage?: Partial<TokenUsage>;
  message?: { role?: string; timestamp?: number; durationMs?: number; usage?: Partial<TokenUsage> };
}

/** A request that failed or was cut before the provider reported carries zeros: unknown, not free. */
function tokensOf(usage: Partial<TokenUsage> | undefined): TokenUsage | null {
  const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = usage ?? {};
  return input + output + cacheRead + cacheWrite > 0 ? { input, output, cacheRead, cacheWrite } : null;
}

/** Every entry in the file, a rewound branch's included: its requests were spent. */
export async function readUsage(path: string): Promise<SessionUsage> {
  const bytes = await fs.readFile(path);
  const usage: SessionUsage = { requests: [], compactions: [] };
  let malformed = 0;
  // A partial last line, one Pi is still appending, has no newline and is left out.
  for (let start = 0, end = bytes.indexOf(NEWLINE); end !== -1; start = end + 1, end = bytes.indexOf(NEWLINE, start)) {
    // Most of a transcript is tool results, never decoded.
    const line = bytes.subarray(start, end);
    if (!line.includes('"role":"assistant"') && !line.includes('"type":"compaction"')) continue;
    let entry: Entry;
    try {
      entry = JSON.parse(line.toString("utf8")) as Entry;
    } catch {
      malformed++;
      continue;
    }
    const { message } = entry;
    if (entry.type === "message" && message?.role === "assistant" && typeof message.timestamp === "number") {
      usage.requests.push({ at: message.timestamp, ms: message.durationMs ?? null, tokens: tokensOf(message.usage) });
    } else if (entry.type === "compaction" && typeof entry.tokensBefore === "number") {
      usage.compactions.push({ at: Date.parse(entry.timestamp ?? ""), before: entry.tokensBefore, tokens: tokensOf(entry.usage) });
    }
  }
  if (malformed) log.warn(`${path}: ${String(malformed)} malformed line(s) left out of the usage count`);
  return usage;
}

// Claude Code's transcript read back for replay: the private home's files as a
// read-only store, and its rows as Pier's turns. SDK-free: the shapes are
// declared here, and claude.ts hands them to the SDK, whose types check them.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { capStepOutput, type ActivityStep, type ChatTurn } from "../core/types.js";
import type { Logger } from "../log.js";
import { unsay } from "./events.js";
import { mergeHistory, type RuntimeTurn } from "./receipts.js";
import type { RuntimeInputRow, RuntimeSessionRow } from "./runtime-store.js";

/** The SDK's `SessionKey`. */
interface TranscriptKey {
  projectKey: string;
  sessionId: string;
  subpath?: string;
}

/** The SDK's `SessionStoreEntry`: one line of a transcript file. */
type TranscriptEntry = { type: string; uuid?: string; timestamp?: string; [k: string]: unknown };

/** The read half of the SDK's `SessionStore`. */
export interface TranscriptStore {
  append(key: TranscriptKey, entries: TranscriptEntry[]): Promise<void>;
  load(key: TranscriptKey): Promise<TranscriptEntry[] | null>;
  listSessions(projectKey: string): Promise<{ sessionId: string; mtime: number }[]>;
}

/** The SDK's `SessionMessage`, as `getSessionMessages` returns it. */
export interface TranscriptMessage {
  type: string;
  uuid: string;
  message: unknown;
  parent_tool_use_id: string | null;
}

/** `getSessionMessages`, which only claude.ts imports. */
export type ReadTranscript = (sessionId: string, options: { dir: string; sessionStore: TranscriptStore }) => Promise<readonly TranscriptMessage[]>;

/** The private home's transcripts, read per call: Pier's own environment never
 *  carries `CLAUDE_CONFIG_DIR`, which every tool shell would inherit. */
export function readOnlyStore(home: string, log: Logger): TranscriptStore {
  const dir = (projectKey: string) => join(home, "projects", projectKey);
  return {
    append: async () => {
      throw new Error("Pier reads Claude Code's transcripts and never writes them");
    },
    load: async (key) => {
      const file = join(dir(key.projectKey), key.subpath ? join(key.sessionId, `${key.subpath}.jsonl`) : `${key.sessionId}.jsonl`);
      if (!existsSync(file)) return null;
      const entries: TranscriptEntry[] = [];
      for (const [i, line] of readFileSync(file, "utf8").split("\n").entries()) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line) as TranscriptEntry);
        } catch (err) {
          // A live child may be mid-write on the last line.
          log.warn(`${file}:${i + 1} is not JSON; skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return entries;
    },
    listSessions: async (projectKey) => {
      const d = dir(projectKey);
      if (!existsSync(d)) return [];
      return readdirSync(d).filter((f) => f.endsWith(".jsonl"))
        .map((f) => ({ sessionId: f.slice(0, -6), mtime: statSync(join(d, f)).mtimeMs }));
    },
  };
}

/** Read loosely: the wire carries fields and message types the SDK's union does not declare. */
export type Loose = Record<string, unknown>;
export type Block = { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };

/** A message's content blocks; a plain string is one text block. */
export function blocksOf(m: Loose): Block[] {
  const content = (m.message as Loose | undefined)?.content;
  if (Array.isArray(content)) return content as Block[];
  if (typeof content === "string") return [{ type: "text", text: content }];
  return [];
}

/** A tool result's text, whether the CLI sent a string or blocks. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return (content as Block[]).map((b) => b.text ?? "").join("");
  return "";
}

/** Rows the CLI writes for itself — a local command's output, a meta reminder —
 *  are no turn of the conversation. */
const isHarnessRow = (m: Loose): boolean => m.is_meta === true || m.isMeta === true || m.isSynthetic === true;

/** The row the CLI writes where an interrupt cut a turn; the read API drops the flag that marks it. */
const INTERRUPTED = /^\[Request interrupted by user( for tool use)?\]$/;

/** A local command as the transcript records it; its own uuid is the one Pier sent it with. */
const COMMAND = /<command-name>([^<]*)<\/command-name>(?:[\s\S]*<command-args>([^<]*)<\/command-args>)?/;

/** Where replay opens on a compacted session: Claude Code's transcript keeps only
 *  its summary of what came before, so those turns cannot be shown. */
export const COMPACTED = "Context compacted — Claude Code keeps only its summary of the turns before this point, so they cannot be replayed.";

/** The transcript Claude Code keeps, in the shape `mergeHistory` takes: one
 *  assistant turn per answer with its activity as steps. A turn with activity and
 *  no answer — an interrupt, a killed child — is an assistant turn with empty
 *  text; the CLI's synthetic `No response requested.` is not a reply. */
export function toRuntimeTurns(messages: readonly TranscriptMessage[]): RuntimeTurn[] {
  const out: RuntimeTurn[] = [];
  let steps: ActivityStep[] = [];
  const tools = new Map<string, ActivityStep>();
  let group: { id: unknown; text: string; tools: boolean } | undefined;
  let candidate: ChatTurn | undefined;

  const closeGroup = (): void => {
    if (group && !group.tools && group.text) {
      candidate = { role: "assistant", text: unsay(group.text), ...(steps.length ? { steps } : {}) };
      out.push({ turn: candidate });
      steps = [];
    }
    group = undefined;
  };
  const closeTurn = (): void => {
    closeGroup();
    candidate = undefined;
    if (steps.length) out.push({ turn: { role: "assistant", text: "", steps } });
    steps = [];
  };

  for (const raw of messages) {
    const m = raw as unknown as Loose;
    if (raw.parent_tool_use_id) continue;
    if (m.isCompactSummary === true) {
      closeTurn();
      out.push({ turn: { role: "system", text: COMPACTED } });
      continue;
    }
    if (isHarnessRow(m)) continue;
    if (raw.type === "assistant") {
      const msg = (m.message ?? {}) as Loose;
      if (msg.model === "<synthetic>") continue;
      let g = group;
      if (!g || g.id !== msg.id) {
        closeGroup();
        if (candidate) {
          // Text, then more work in the same turn: the text was progress, not the answer.
          out.pop();
          steps = [...(candidate.steps ?? []), { kind: "progress", text: candidate.text }];
          candidate = undefined;
        }
        g = group = { id: msg.id, text: "", tools: false };
      }
      for (const block of blocksOf(m)) {
        if (block.type === "thinking" && block.thinking) steps.push({ kind: "thinking", text: block.thinking });
        else if (block.type === "text" && block.text) {
          if (g.tools) steps.push({ kind: "progress", text: unsay(block.text) });
          else g.text += block.text;
        } else if (block.type === "tool_use") {
          if (g.text && !g.tools) steps.push({ kind: "progress", text: unsay(g.text) });
          g.tools = true;
          const step: ActivityStep = { kind: "tool", id: block.id, toolName: block.name ?? "", args: block.input };
          steps.push(step);
          if (block.id) tools.set(block.id, step);
        }
      }
      continue;
    }
    if (raw.type !== "user") continue;
    const blocks = blocksOf(m);
    if (blocks.some((b) => b.type === "tool_result")) {
      closeGroup();
      for (const block of blocks) {
        const step = block.type === "tool_result" ? tools.get(block.tool_use_id ?? "") : undefined;
        if (!step) continue;
        step.output = capStepOutput(resultText(block.content));
        step.isError = block.is_error ?? false;
        step.done = true;
      }
      continue;
    }
    let text = blocks.map((b) => b.text ?? "").join("");
    if (INTERRUPTED.test(text)) continue;
    if (m.isCompletedLocalCommand === true) {
      const command = COMMAND.exec(text);
      if (!command) continue; // the command's output, which Pier never sent
      text = [command[1], command[2]?.trim()].filter(Boolean).join(" ");
    }
    closeTurn();
    const at = typeof m.timestamp === "string" ? Date.parse(m.timestamp) : NaN;
    out.push({ turn: { role: "user", text, ...(Number.isNaN(at) ? {} : { at }) }, inputId: raw.uuid });
  }
  closeTurn();
  return out;
}

/** The session's history without a process: the transcript, by the row's native id, merged with its inputs. */
export async function readHistory(read: ReadTranscript, row: RuntimeSessionRow, store: TranscriptStore, inputs: readonly RuntimeInputRow[]): Promise<ChatTurn[]> {
  const messages = await read(row.nativeId ?? row.id, { dir: row.cwd, sessionStore: store });
  return mergeHistory(toRuntimeTurns(messages), inputs);
}

// Pure Pi-event → SessionEventPayload translation. Structurally typed: no Pi
// imports, so it is unit-testable without Pi and Pi types never leak past the
// seam. The golden table in events.test.ts is the mapping's spec.

import { isOpenItemsSnapshot } from "../core/open-items.js";
import { logger } from "../log.js";
import { isChatCommand, isModelTier, isThinkingLevel, MAX_STEP_OUTPUT } from "../core/types.js";
import type {
  ActivityStep,
  ChatTurn,
  OpenItemsSnapshot,
  SessionEventPayload,
  SystemInputOrigin,
  SystemInputSource,
  TurnMeta,
} from "../core/types.js";

interface TextPart {
  type: string;
  text?: string;
  thinking?: string;
  id?: string; // toolCall
  name?: string; // toolCall
  arguments?: unknown; // toolCall
}

export interface PiMessage {
  role?: string;
  content?: string | TextPart[];
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number; // ms epoch, stamped by Pi at message creation
  usage?: { totalTokens?: number };
  // toolResult messages
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  // persisted custom messages
  customType?: string;
  details?: unknown;
}

export interface PiEvent {
  type: string;
  message?: PiMessage;
  messages?: PiMessage[];
  assistantMessageEvent?: { type: string; delta?: string };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  isError?: boolean;
  // One field, two events: a tool's result content, and compaction's token counts.
  result?: { content?: TextPart[]; tokensBefore?: number; estimatedTokensAfter?: number };
  errorMessage?: string;
  steering?: readonly string[];
  followUp?: readonly string[];
  // agent_end: Pi's own auto-retry will continue this turn.
  willRetry?: boolean;
  // turn_end: the results of `message`'s tool calls.
  toolResults?: PiMessage[];
}

/** An assistant message that calls a tool is work in progress, not a reply. */
export const hasToolCalls = (message: PiMessage | undefined): boolean =>
  Array.isArray(message?.content) && message.content.some((part) => part.type === "toolCall");

/** `pier task run`'s receipt line (tasks/cli.ts `receiptLine`), the last a dispatch prints. */
export const DISPATCH_RECEIPT = /^(?:resumed(?: in a new session \(.*\))?: )?(?:[a-z]+ (?:group )?[0-9a-z]+(?:: [^·]*)? · |(?:steer|follow_up) → run [0-9a-z]+ · )/;

/** The `details` key a head's dispatch result carries (agent/pi.ts `dispatchEndsTurn`). */
export const DISPATCH = "pierDispatch";

const isDispatch = (m: PiMessage): boolean =>
  m.role === "toolResult" && !m.isError && (m.details as Record<string, unknown> | undefined)?.[DISPATCH] === true;

/** A message whose every tool call was a dispatch: Pi ended the turn on their receipts, so its
 *  `<say>` lines (`saidBeside`) are the turn's answer and the rest of its text its work. */
export const endsOnDispatch = (m: PiMessage | undefined, results: readonly PiMessage[] | undefined): boolean =>
  m?.role === "assistant" && hasToolCalls(m) && !!results?.length && results.every(isDispatch);

const SAY = /<say>([\s\S]*?)<\/say>/gi;

/** A dispatch's text split: what the head wrote to the user in `<say>`, and the narration around it. */
export const saidBeside = (text: string): { said: string; work: string } => ({
  said: [...text.matchAll(SAY)].map((m) => m[1]!.trim()).filter(Boolean).join("\n"),
  work: text.replace(SAY, "").trim(),
});

/** A reply that dispatched nothing is all said: its `<say>` tags are dropped, their text kept. */
const unsay = (text: string): string => text.replace(/<\/?say>/gi, "");

/** The text a tool-calling message wrote beside its calls: a dispatch's work, any other's all of it. */
export const besideCalls = (m: PiMessage, results: readonly PiMessage[] | undefined): string =>
  endsOnDispatch(m, results) ? saidBeside(textOf(m.content)).work : unsay(textOf(m.content));

const resultsAfter = (messages: PiMessage[], index: number): PiMessage[] => {
  const out: PiMessage[] = [];
  for (let i = index + 1; messages[i]?.role === "toolResult"; i++) out.push(messages[i]!);
  return out;
};

export function textOf(content: string | TextPart[] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
}


/** A status snapshot as written, or the error that keeps its card's text when it is malformed. */
function snapshotOf(statusSnapshot: unknown): { statusSnapshot?: OpenItemsSnapshot; statusSnapshotError?: string } {
  if (statusSnapshot === undefined) return {};
  if (isOpenItemsSnapshot(statusSnapshot)) return { statusSnapshot };
  const statusSnapshotError = "Status details unavailable — invalid snapshot; showing original text.";
  logger("agent").warn(statusSnapshotError);
  return { statusSnapshotError };
}

function systemOrigin(message: PiMessage): SystemInputOrigin | null {
  if (message.role !== "custom" || message.customType !== "pier.system-input") return null;
  const value = message.details;
  if (!value || typeof value !== "object") return null;
  const { source: raw, cwd, ownReply, ...origin } = value as Record<string, unknown>;
  if (origin.kind === "session-seed") {
    const { reason, previousSessionId } = origin;
    return (reason === "first" || reason === "idle" || reason === "lost" || reason === "full" || reason === "new") &&
      (previousSessionId === null || typeof previousSessionId === "string")
      ? { kind: "session-seed", reason, previousSessionId }
      : null;
  }
  if (origin.kind === "chat-command") {
    const { command, sessions, statusSnapshot } = origin;
    if (!isChatCommand(command)) return null;
    // A malformed map costs the card its links, not the card.
    const links = sessions && typeof sessions === "object" && !Array.isArray(sessions) && Object.values(sessions).every((v) => typeof v === "string")
      ? { sessions: sessions as Record<string, string> }
      : {};
    return { kind: "chat-command", command, ...links, ...(command === "status" ? snapshotOf(statusSnapshot) : {}) };
  }
  if (origin.kind === "open-items") return { kind: "open-items", ...(origin.turn === true ? { turn: true } : {}), ...snapshotOf(origin.statusSnapshot) };
  if (origin.kind === "restart") {
    const { at, downMs, taskId, runId, sourceSessionId } = origin;
    if (typeof at !== "number" || typeof downMs !== "number") return null;
    const source = inputSource(raw);
    // The run fields only as a set: a card that links half a run links nothing.
    const run = typeof taskId === "string" && typeof runId === "string" && (sourceSessionId === null || typeof sourceSessionId === "string")
      ? { taskId, runId, sourceSessionId, ...(source ? { source } : {}) }
      : {};
    return { kind: "restart", at, downMs, ...run };
  }
  if (
    typeof origin.taskId !== "string" ||
    typeof origin.runId !== "string" ||
    (origin.sourceSessionId !== null && typeof origin.sourceSessionId !== "string")
  ) return null;
  // A half-valid `source` drawn by the card is an `undefined` in a chip.
  const source = inputSource(raw);
  // A callback's, and relative paths resolve against it, so only an absolute one is kept.
  const shape = {
    ...origin,
    ...(source ? { source } : {}),
    ...(origin.kind === "task-callback" && typeof cwd === "string" && cwd.startsWith("/") ? { cwd } : {}),
    ...(origin.kind === "task-callback" && ownReply === true ? { ownReply } : {}),
  };
  if (origin.kind === "task-delegation" || origin.kind === "task-callback") {
    return shape as SystemInputOrigin;
  }
  if (
    origin.kind === "task-message" &&
    typeof origin.messageId === "string" &&
    (origin.messageKind === "steer" || origin.messageKind === "follow_up")
  ) return shape as SystemInputOrigin;
  return null;
}

function inputSource(value: unknown): SystemInputSource | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { taskName, model, thinking, tier } = value as Record<string, unknown>;
  if (typeof taskName !== "string") return undefined;
  const ref = (model ?? {}) as Record<string, unknown>;
  return {
    taskName,
    ...(typeof ref.provider === "string" && typeof ref.id === "string"
      ? { model: { provider: ref.provider, id: ref.id } }
      : {}),
    ...(isThinkingLevel(thinking) ? { thinking } : {}),
    ...(isModelTier(tier) ? { tier } : {}),
  };
}

/** `length`, `aborted` and `error` are Pi's to recover from (a truncated answer
 *  is compacted and asked again), so they stay on the `agent_end` path. */
const isAnswer = (m: PiMessage | undefined): boolean =>
  m?.role === "assistant" && m.stopReason === "stop" && !hasToolCalls(m);

export function lastAssistant(messages: PiMessage[] | undefined): PiMessage | undefined {
  if (!messages) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages[i];
  }
  return undefined;
}

/** Pi stamps a message's timestamp at stream start, so a live turn-end passes
 *  its own `completedAt`. `tokens` is not a sum: each `totalTokens` already
 *  covers the whole request. */
export function turnMetaAt(
  messages: PiMessage[],
  index: number,
  completedAt?: number,
): TurnMeta | undefined {
  const m = messages[index];
  if (m?.role !== "assistant" || typeof m.timestamp !== "number") return undefined;
  const end = completedAt ?? m.timestamp;
  let started = end;
  for (let i = index - 1; i >= 0; i--) {
    const t = messages[i];
    if (t && (t.role === "user" || systemOrigin(t) !== null) && typeof t.timestamp === "number") {
      started = t.timestamp;
      break;
    }
  }
  let tokens = 0;
  for (let i = index; i >= 0; i--) {
    const t = messages[i];
    if (t?.role === "assistant" && t.usage?.totalTokens) {
      tokens = t.usage.totalTokens;
      break;
    }
  }
  return { completedAt: end, durationMs: Math.max(0, end - started), tokens };
}

/** The renderable transcript, activity included, so a reload shows the same
 *  step counts the live stream built. */
export function toChatTurns(messages: PiMessage[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let steps: ActivityStep[] = []; // activity seen since the last emitted turn
  const pendingTools = new Map<string, ActivityStep>();
  let candidate: ChatTurn | undefined; // text-only reply, until another assistant message follows

  const flush = (
    role: ChatTurn["role"],
    text: string,
    meta?: TurnMeta,
    origin?: SystemInputOrigin,
    at?: number,
  ): void => {
    const turn: ChatTurn = { role, text };
    if (meta) turn.meta = meta;
    if (origin) turn.origin = origin;
    // An assistant turn's meta says when it finished; user and system turns
    // would have no time at all after a reload.
    if (at !== undefined && role !== "assistant") turn.at = at;
    if (steps.length) {
      turn.steps = steps;
      steps = [];
    }
    turns.push(turn);
  };

  for (const [i, m] of messages.entries()) {
    if (m.role === "toolResult") {
      const step = pendingTools.get(m.toolCallId ?? "");
      if (step) {
        // Capped here: a long session's tool results are megabytes nobody sees.
        const output = textOf(m.content);
        step.output = output.length > MAX_STEP_OUTPUT ? output.slice(0, MAX_STEP_OUTPUT) + "…" : output;
        step.isError = m.isError ?? false;
        step.done = true;
        pendingTools.delete(m.toolCallId ?? "");
      }
      continue;
    }
    const origin = systemOrigin(m);
    if (origin) {
      candidate = undefined;
      const text = textOf(m.content);
      if (text) flush("system", text, undefined, origin, m.timestamp);
      continue;
    }
    if (m.role !== "user" && m.role !== "assistant") continue;
    if (m.role === "user") candidate = undefined;
    else if (candidate) {
      // Some providers separate commentary from the following tool-call message.
      turns.pop();
      steps = candidate.steps ?? [];
      steps.push({ kind: "progress", text: candidate.text });
      candidate = undefined;
    }

    const hasTools = m.role === "assistant" && hasToolCalls(m);
    const results = resultsAfter(messages, i);
    const dispatch = endsOnDispatch(m, results);
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const part of m.content) {
        const work = dispatch && part.type === "text" ? saidBeside(part.text ?? "").work : part.text;
        if (hasTools && part.type === "text" && work) {
          steps.push({ kind: "progress", text: work });
        } else if (part.type === "thinking" && part.thinking) {
          steps.push({ kind: "thinking", text: part.thinking });
        } else if (part.type === "toolCall") {
          const step: ActivityStep = {
            kind: "tool",
            id: part.id,
            toolName: part.name ?? "",
            args: part.arguments,
          };
          steps.push(step);
          if (part.id) pendingTools.set(part.id, step);
        }
      }
    }

    const text = textOf(m.content);
    // Its tool steps are filled in by the results that follow, the same objects.
    // It ends on its last receipt, not at its call's stream start: the runs it
    // queued in between are placed by that end (web/ui/chat.ts `queuedBy`).
    if (dispatch) {
      flush("assistant", saidBeside(text).said, turnMetaAt(messages, i, results.at(-1)?.timestamp), undefined, m.timestamp);
      candidate = undefined;
      continue;
    }
    // Only the attempt that ended the turn: one Pi retried past is no failure.
    if (m.role === "assistant" && m.stopReason === "error" && messages[i + 1]?.role !== "assistant") {
      flush("assistant", hasTools ? "" : unsay(text), turnMetaAt(messages, i), undefined, m.timestamp);
      // Pier's stop aborts the run as an error; the restart input picking it
      // back up says it was a cut, not a failure. A provider error the stop
      // landed on while Pi waited to retry is still the error.
      if (/aborted/i.test(m.errorMessage ?? "") && restartFollows(messages, i)) turns[turns.length - 1]!.cut = "restart";
      else turns[turns.length - 1]!.error = m.errorMessage || "unknown agent error";
      candidate = undefined;
      continue;
    }
    // Tool-bearing messages are intermediate work, even when they include text.
    if (hasTools) continue;
    // A turn that worked and ended saying nothing is still a turn: its empty last
    // message, stamped after every receipt, is the end its runs are placed by.
    if (!text) {
      if (m.role === "assistant" && steps.length) flush("assistant", "", turnMetaAt(messages, i), undefined, m.timestamp);
      continue;
    }
    flush(m.role, m.role === "assistant" ? unsay(text) : text, m.role === "assistant" ? turnMetaAt(messages, i) : undefined, undefined, m.timestamp);
    if (m.role === "assistant") candidate = turns[turns.length - 1];
  }
  // Activity with no answer after it (aborted run) still belongs on the page.
  if (steps.length) flush("assistant", "");
  return turns;
}

/** The next message that renders as a turn is a restart input; a system
 *  prompt record between them is no turn. */
function restartFollows(messages: PiMessage[], index: number): boolean {
  for (let i = index + 1; i < messages.length; i++) {
    const m = messages[i]!;
    const origin = systemOrigin(m);
    if (origin) return origin.kind === "restart";
    if (m.role === "user" || m.role === "assistant") return false;
  }
  return false;
}

/** Translate one Pi session event into zero or more Pier payloads; `streaming`:
 *  Pi has a run active as it emits `e`. */
export function toSessionEvents(e: PiEvent, streaming: boolean): SessionEventPayload[] {
  switch (e.type) {
    case "agent_start":
      return [{ type: "state", state: "streaming" }, { type: "turn-start" }];
    // One turn-end per answer, not per run: Pi drains a queued follow-up
    // inside the run and emits a single agent_end for all of it.
    case "turn_end":
      if (endsOnDispatch(e.message, e.toolResults)) return [{ type: "turn-end", text: saidBeside(textOf(e.message?.content)).said }];
      return isAnswer(e.message) ? [{ type: "turn-end", text: unsay(textOf(e.message?.content)) }] : [];
    case "agent_end": {
      // Pi emits one agent_end per retry attempt; only the last ends the turn.
      if (e.willRetry) return [];
      const final = lastAssistant(e.messages);
      // An answer ended its own turn above; what is left is every way a run
      // ends without one.
      if (isAnswer(final) || endsOnDispatch(final, resultsAfter(e.messages ?? [], e.messages?.lastIndexOf(final!) ?? -1))) return [];
      // Carried twice: on turn-end because it is how the turn ended (what a
      // task run settles on), and as the error event every chat surface reports.
      // `toolUse` without a tool call is a provider protocol violation (the
      // block was billed but never delivered); Pi ends the run on it, so it
      // reaches the conversation as the failure it is, not as an empty turn.
      const failure = final?.stopReason === "error"
        ? final.errorMessage || "unknown agent error"
        : final?.stopReason === "toolUse" && !hasToolCalls(final)
        ? "the provider stopped on tool_use but sent no tool call"
        : undefined;
      const partial = !hasToolCalls(final) && (final?.stopReason === "aborted" || final?.stopReason === "length");
      const out: SessionEventPayload[] = [
        { type: "turn-end", text: hasToolCalls(final) ? "" : unsay(textOf(final?.content)), ...(failure ? { error: failure } : {}), ...(partial ? { partial: true } : {}) },
      ];
      if (failure) out.push({ type: "error", message: failure });
      return out;
    }
    // Pi clears `isStreaming` one statement before emitting this, many
    // microtasks after the last `agent_end`; idle rides on it so the `state`
    // getter and this stream agree. Auto-compaction runs past `agent_end` too.
    case "agent_settled":
      return [{ type: "state", state: "idle" }];
    case "message_start": {
      const m = e.message;
      if (!m) return [];
      if (m.role === "assistant") return [{ type: "text-start" }];
      const origin = systemOrigin(m);
      if (!origin && m.role !== "user") return [];
      // A message inside a run opens a turn — one drained mid-run has no `agent_start`
      // of its own; one appended while idle is recorded, not answered, and opens none.
      // On the message, not its text: an attachment with no caption is still a turn.
      const out: SessionEventPayload[] = streaming ? [{ type: "turn-start" }] : [];
      const text = textOf(m.content);
      if (text) {
        out.push(origin
          // `at` is what `turnMetaAt` will read back as this turn's start.
          ? { type: "system-input", text, origin, at: m.timestamp }
          : { type: "user-message", text });
      }
      return out;
    }
    case "message_update": {
      const ame = e.assistantMessageEvent;
      if (ame?.type === "text_delta" && ame.delta) {
        // Raw: a tag may split across deltas; the web drops `<say>` tags from the whole block (web/ui/chat.ts `takeStreaming`).
        return [{ type: "text-delta", text: ame.delta }];
      }
      if (ame?.type === "thinking_delta" && ame.delta) {
        return [{ type: "thinking-delta", text: ame.delta }];
      }
      return [];
    }
    case "tool_execution_start":
      return [
        {
          type: "tool-start",
          toolCallId: e.toolCallId ?? "",
          toolName: e.toolName ?? "",
          args: e.args,
        },
      ];
    case "queue_update":
      return [
        {
          type: "queue-state",
          steering: [...(e.steering ?? [])],
          followUp: [...(e.followUp ?? [])],
        },
      ];
    case "compaction_end": {
      // The only trace compaction leaves: `toChatTurns` renders nothing for the
      // summary message (§5).
      const r = e.result;
      if (r && typeof r.tokensBefore === "number") {
        return [{
          type: "context-compacted",
          before: r.tokensBefore,
          after: r.estimatedTokensAfter ?? r.tokensBefore,
        }];
      }
      // No result: cancelled or failed. An automatic compaction has no route
      // to report through; this is all it has.
      return [{ type: "error", message: e.errorMessage ?? "compaction cancelled" }];
    }
    case "tool_execution_end":
      return [
        {
          type: "tool-end",
          toolCallId: e.toolCallId ?? "",
          isError: e.isError ?? false,
          output: textOf(e.result?.content),
        },
      ];
    default:
      return [];
  }
}

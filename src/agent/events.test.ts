import { describe, expect, it } from "vitest";
import { MAX_STEP_OUTPUT } from "../core/types.js";
import { toChatTurns, toSessionEvents, turnMetaAt, type PiEvent, type PiMessage } from "./events.js";

describe("toSessionEvents", () => {
  // `streaming`: whether Pi has a run active as it emits `input`; true unless a case says otherwise.
  const cases: { name: string; input: PiEvent; streaming?: false; expected: unknown[] }[] = [
    {
      name: "agent_start → streaming + turn-start",
      input: { type: "agent_start" },
      expected: [
        { type: "state", state: "streaming" },
        { type: "turn-start" },
      ],
    },
    {
      // Ends the turn and nothing else: Pi is still run-active here (it has
      // auto-compaction and queued continuations to run), so an idle on this
      // event would contradict the seam's own `state` getter.
      name: "agent_end → turn-end with last assistant text, and no idle",
      input: {
        type: "agent_end",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "text", text: "hello " }, { type: "text", text: "world" }] },
          { role: "toolResult" },
        ],
      },
      expected: [{ type: "turn-end", text: "hello world" }],
    },
    {
      // The turn boundary a run with a drained follow-up has, and the only one
      // its first answer will ever get.
      name: "turn_end with an answer → turn-end",
      input: {
        type: "turn_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
      },
      expected: [{ type: "turn-end", text: "done" }],
    },
    {
      name: "turn_end on a tool call is work in progress, not an answer",
      input: {
        type: "turn_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "text", text: "reading" }, { type: "toolCall", id: "a", name: "read" }],
        },
      },
      expected: [],
    },
    {
      // Both stay on the agent_end path: an error may be Pi's to retry, and a
      // truncated answer is compacted and asked again with no new user message
      // — published here, the partial would arrive before the real one.
      name: "turn_end with a failed message leaves the turn to agent_end",
      input: {
        type: "turn_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "boom", content: [] },
      },
      expected: [],
    },
    {
      name: "turn_end on a truncated answer leaves the turn to agent_end",
      input: {
        type: "turn_end",
        message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "half" }] },
      },
      expected: [],
    },
    {
      // The answer ended its own turn; ending it again posts the reply twice.
      name: "agent_end after an answer ends nothing a second time",
      input: {
        type: "agent_end",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
        ],
      },
      expected: [],
    },
    {
      // Pi's own "the run-active flag is now false", and the only thing idle
      // rides on.
      name: "agent_settled → idle",
      input: { type: "agent_settled" },
      expected: [{ type: "state", state: "idle" }],
    },
    {
      name: "agent_end with error stopReason ends the turn *as* the failure",
      input: {
        type: "agent_end",
        messages: [
          { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" },
        ],
      },
      expected: [
        // On the turn (what a task run settles on) and as the error event
        // (what a chat surface reports) — never as a turn that said nothing.
        { type: "turn-end", text: "", error: "boom" },
        { type: "error", message: "boom" },
      ],
    },
    {
      name: "agent_end with an empty provider error still names the failure",
      input: {
        type: "agent_end",
        messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "" }],
      },
      expected: [
        { type: "turn-end", text: "", error: "unknown agent error" },
        { type: "error", message: "unknown agent error" },
      ],
    },
    {
      // Seen in the wild: stop_reason tool_use, output tokens billed, zero
      // tool_use blocks on the message. Nothing ran and nothing was said.
      name: "agent_end on tool_use with no tool call ends the turn as a failure",
      input: {
        type: "agent_end",
        messages: [{ role: "assistant", content: [], stopReason: "toolUse" }],
      },
      expected: [
        {
          type: "turn-end",
          text: "",
          error: "the provider stopped on tool_use but sent no tool call",
        },
        { type: "error", message: "the provider stopped on tool_use but sent no tool call" },
      ],
    },
    {
      // Pi emits one agent_end per attempt. Reported, four 503s would be four
      // "no reply" turns and four errors for one turn that has not ended.
      name: "agent_end Pi is about to retry is not the end of anything",
      input: {
        type: "agent_end",
        willRetry: true,
        messages: [
          { role: "assistant", content: [], stopReason: "error", errorMessage: "503 overloaded" },
        ],
      },
      expected: [],
    },
    {
      name: "text_delta → text-delta",
      input: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "abc" } },
      expected: [{ type: "text-delta", text: "abc" }],
    },
    {
      name: "thinking_delta → thinking-delta",
      input: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } },
      expected: [{ type: "thinking-delta", text: "hmm" }],
    },
    {
      name: "toolcall deltas are dropped",
      input: { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "{" } },
      expected: [],
    },
    {
      name: "tool_execution_start → tool-start",
      input: { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { cmd: "ls" } },
      expected: [{ type: "tool-start", toolCallId: "t1", toolName: "bash", args: { cmd: "ls" } }],
    },
    {
      name: "tool_execution_end → tool-end with joined text output",
      input: {
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "bash",
        isError: false,
        result: { content: [{ type: "text", text: "a.txt\n" }, { type: "image" }, { type: "text", text: "b.txt" }] },
      },
      expected: [{ type: "tool-end", toolCallId: "t1", isError: false, output: "a.txt\nb.txt" }],
    },
    {
      // The transcript renders nothing for a compaction (see toChatTurns
      // below), so this event is the only thing that ever says the context
      // shrank.
      name: "compaction_end → context-compacted with the tokens either side",
      input: {
        type: "compaction_end",
        result: { tokensBefore: 148_000, estimatedTokensAfter: 12_400 },
      },
      expected: [{ type: "context-compacted", before: 148_000, after: 12_400 }],
    },
    {
      name: "compaction_end without an estimate reports no shrink rather than guessing",
      input: { type: "compaction_end", result: { tokensBefore: 900 } },
      expected: [{ type: "context-compacted", before: 900, after: 900 }],
    },
    {
      name: "compaction_end with no result is a failure, not a silence",
      input: { type: "compaction_end", errorMessage: "Compaction failed: 429" },
      expected: [{ type: "error", message: "Compaction failed: 429" }],
    },
    {
      name: "queue_update → queue-state snapshot",
      input: { type: "queue_update", steering: ["a"], followUp: ["b", "c"] },
      expected: [{ type: "queue-state", steering: ["a"], followUp: ["b", "c"] }],
    },
    {
      name: "queue_update with empty queues",
      input: { type: "queue_update" },
      expected: [{ type: "queue-state", steering: [], followUp: [] }],
    },
    {
      // The turn-start is what a message drained *mid-run* has: Pi's own
      // agent_start announced the turn the run began with, and never this one.
      name: "message_start with a user message → turn-start + user-message (queued delivery)",
      input: { type: "message_start", message: { role: "user", content: "do it" } },
      expected: [{ type: "turn-start" }, { type: "user-message", text: "do it" }],
    },
    {
      // An image with no caption is still somebody's turn: the message opens it
      // even though there is no text to show for it.
      name: "message_start with a text-less user message still opens a turn",
      input: { type: "message_start", message: { role: "user", content: [{ type: "image" }] } },
      expected: [{ type: "turn-start" }],
    },
    {
      name: "message_start with a Pier custom message preserves provenance",
      input: {
        type: "message_start",
        message: {
          role: "custom",
          customType: "pier.system-input",
          content: "delegated work",
          details: { kind: "task-delegation", taskId: "t1", runId: "r1", sourceSessionId: "s1" },
        },
      },
      expected: [{ type: "turn-start" }, {
        type: "system-input",
        text: "delegated work",
        origin: { kind: "task-delegation", taskId: "t1", runId: "r1", sourceSessionId: "s1" },
      }],
    },
    {
      // A chat command's answer Pi appends while idle: recorded, with no turn to end.
      name: "message_start with a custom message appended while idle opens no turn",
      input: {
        type: "message_start",
        message: { role: "custom", customType: "pier.system-input", content: "Nothing open.", details: { kind: "chat-command", command: "status" } },
      },
      streaming: false,
      expected: [{ type: "system-input", text: "Nothing open.", origin: { kind: "chat-command", command: "status" } }],
    },
    {
      name: "message_start preserves task control message identity",
      input: {
        type: "message_start",
        message: {
          role: "custom",
          customType: "pier.system-input",
          content: "change direction",
          details: {
            kind: "task-message",
            taskId: "t1",
            runId: "r1",
            sourceSessionId: "s1",
            messageId: "m1",
            messageKind: "steer",
          },
        },
      },
      expected: [{ type: "turn-start" }, {
        type: "system-input",
        text: "change direction",
        origin: {
          kind: "task-message",
          taskId: "t1",
          runId: "r1",
          sourceSessionId: "s1",
          messageId: "m1",
          messageKind: "steer",
        },
      }],
    },
    {
      name: "assistant message_start preserves the boundary between text blocks",
      input: { type: "message_start", message: { role: "assistant", content: "hi" } },
      expected: [{ type: "text-start" }],
    },
    {
      name: "tool-result message_start is dropped",
      input: { type: "message_start", message: { role: "toolResult", content: "file" } },
      expected: [],
    },
    {
      name: "unknown events are dropped",
      input: { type: "compaction_start" },
      expected: [],
    },
  ];

  it("ends a turn per answer when Pi drains a queued message inside one run", () => {
    const first: PiMessage = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "first answer" }],
    };
    const second: PiMessage = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "second answer" }],
    };
    // Pi's order for a follow-up queued mid-turn: it is drained *inside* the
    // run, so the whole exchange has one agent_start and one agent_end.
    const run: PiEvent[] = [
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: "question one" } },
      { type: "turn_end", message: first },
      { type: "message_start", message: { role: "user", content: "question two" } },
      { type: "turn_end", message: second },
      { type: "agent_end", messages: [first, second] },
      { type: "agent_settled" },
    ];
    const out = run.flatMap((e) => toSessionEvents(e, true));
    expect(out.filter((p) => p.type === "turn-end")).toEqual([
      { type: "turn-end", text: "first answer" },
      { type: "turn-end", text: "second answer" },
    ]);
    // And the second question opened a turn of its own, which agent_start did
    // not announce and the web client's abort handling reads.
    expect(out.filter((p) => p.type === "turn-start")).toHaveLength(3);
  });

  it("ends the turn on a head's dispatch, only its `<say>` beside the call the reply, once", () => {
    const call: PiMessage = { role: "assistant", stopReason: "toolUse", timestamp: 1, content: [
      { type: "text", text: "Let me launch a worker.\n<say>On it, opus.</say>" }, { type: "toolCall", id: "a", name: "bash", arguments: {} },
    ] };
    const receipt: PiMessage = { role: "toolResult", toolCallId: "a", content: "queued r1 · x", details: { pierDispatch: true } };
    expect(toSessionEvents({ type: "turn_end", message: call, toolResults: [receipt] }, true)).toEqual([{ type: "turn-end", text: "On it, opus." }]);
    // Narration alone says nothing to the user: the turn is silent, its run tag the receipt.
    const narrated: PiMessage = { ...call, content: [{ type: "text", text: "Let me launch a worker." }, { type: "toolCall", id: "a", name: "bash", arguments: {} }] };
    expect(toSessionEvents({ type: "turn_end", message: narrated, toolResults: [receipt] }, true)).toEqual([{ type: "turn-end", text: "" }]);
    expect(toChatTurns([{ role: "user", content: "fix it" }, narrated, receipt]).at(-1)).toMatchObject({
      role: "assistant", text: "", steps: [{ kind: "progress", text: "Let me launch a worker." }, { kind: "tool", id: "a" }],
    });
    expect(toSessionEvents({ type: "agent_end", messages: [call, receipt] }, true)).toEqual([]);
    // A batch Pi did not end: a second call's result is no dispatch, so the turn goes on.
    const other: PiMessage = { role: "toolResult", toolCallId: "b", content: "ok" };
    expect(toSessionEvents({ type: "turn_end", message: call, toolResults: [receipt, other] }, true)).toEqual([]);
    expect(toSessionEvents({ type: "turn_end", message: call, toolResults: [{ ...receipt, isError: true }] }, true)).toEqual([]);
    expect(toChatTurns([{ role: "user", content: "fix it" }, call, receipt]).at(-1)).toMatchObject({
      role: "assistant", text: "On it, opus.", steps: [{ kind: "progress", text: "Let me launch a worker." }, { kind: "tool", id: "a", output: "queued r1 · x", done: true }],
    });
  });

  it("ends a dispatch turn on its last receipt, after the runs it queued, not at its call's stream start", () => {
    // Pi stamps the call at stream start; the run is queued while the tool runs, before the receipt.
    const call: PiMessage = { role: "assistant", stopReason: "toolUse", timestamp: 2000, content: [{ type: "toolCall", id: "a", name: "bash", arguments: {} }] };
    const receipt: PiMessage = { role: "toolResult", toolCallId: "a", timestamp: 9000, content: "queued r1 · x", details: { pierDispatch: true } };
    expect(toChatTurns([{ role: "user", content: "research it", timestamp: 1000 }, call, receipt]).at(-1)).toMatchObject({
      role: "assistant", text: "", meta: { completedAt: 9000, durationMs: 8000 },
    });
    // Beside another call Pi goes on; an empty answer then ends the turn after every receipt, steps and all.
    const mixed: PiMessage = { ...call, content: [{ type: "toolCall", id: "a", name: "bash", arguments: {} }, { type: "toolCall", id: "b", name: "bash", arguments: {} }] };
    const turns = toChatTurns([
      { role: "user", content: "research it", timestamp: 1000 }, mixed, receipt,
      { role: "toolResult", toolCallId: "b", timestamp: 9100, content: "ok" },
      { role: "assistant", stopReason: "stop", timestamp: 9200, content: [] },
      { role: "user", content: "and then?", timestamp: 20_000 },
    ]);
    expect(turns[1]).toMatchObject({ role: "assistant", text: "", meta: { completedAt: 9200 }, steps: [{ kind: "tool", id: "a" }, { kind: "tool", id: "b" }] });
    expect(turns[2]).toEqual({ role: "user", text: "and then?", at: 20_000 });
  });

  it("drops a reply's `<say>` tags, keeping their text, when it dispatched nothing", () => {
    const reply: PiMessage = { role: "assistant", stopReason: "stop", timestamp: 1, content: [{ type: "text", text: "Run r1 done.\n<say>Merged, tests green.</say>" }] };
    expect(toSessionEvents({ type: "turn_end", message: reply }, true)).toEqual([{ type: "turn-end", text: "Run r1 done.\nMerged, tests green." }]);
    expect(toChatTurns([{ role: "user", content: "callback" }, reply]).at(-1)).toMatchObject({ role: "assistant", text: "Run r1 done.\nMerged, tests green." });
    const cut: PiMessage = { ...reply, stopReason: "length" };
    expect(toSessionEvents({ type: "agent_end", messages: [cut] }, true)).toEqual([{ type: "turn-end", text: "Run r1 done.\nMerged, tests green.", partial: true }]);
  });

  it("does not promote tool commentary to a final answer when a call is interrupted", () => {
    const messages: PiMessage[] = [
      { role: "user", content: "review" },
      { role: "assistant", stopReason: "aborted", content: [
        { type: "text", text: "Reading the file." },
        { type: "toolCall", id: "a", name: "read", arguments: {} },
      ] },
    ];
    expect(toSessionEvents({ type: "agent_end", messages }, true)).toEqual([{ type: "turn-end", text: "" }]);
    // An answer cut short says so: its text may stop inside a marker.
    for (const stopReason of ["aborted", "length"]) {
      const cut: PiMessage = { role: "assistant", stopReason, content: [{ type: "text", text: "Merged.\n<done>fix pars" }] };
      expect(toSessionEvents({ type: "agent_end", messages: [cut] }, true)).toEqual([{ type: "turn-end", text: "Merged.\n<done>fix pars", partial: true }]);
    }
    const turn = toChatTurns(messages)[1]!;
    expect(turn.text).toBe("");
    expect(turn.steps?.[0]).toEqual({ kind: "progress", text: "Reading the file." });
  });

  for (const c of cases) {
    it(c.name, () => {
      expect(toSessionEvents(c.input, c.streaming ?? true)).toEqual(c.expected);
    });
  }
});

describe("toChatTurns", () => {
  it("keeps a failed turn's reason, but not an attempt Pi retried past", () => {
    const turns = toChatTurns([
      { role: "user", content: "one", timestamp: 1000 },
      { role: "assistant", timestamp: 1500, content: [], stopReason: "error", errorMessage: "overloaded" },
      { role: "assistant", timestamp: 2000, content: [{ type: "text", text: "hi" }], stopReason: "stop" },
      { role: "user", content: "two", timestamp: 3000 },
      { role: "assistant", timestamp: 3000, content: [], stopReason: "error", errorMessage: "No API key found" },
    ]);
    expect(turns.map(({ role, text, error }) => ({ role, text, error }))).toEqual([
      { role: "user", text: "one", error: undefined },
      { role: "assistant", text: "hi", error: undefined },
      { role: "user", text: "two", error: undefined },
      { role: "assistant", text: "", error: "No API key found" },
    ]);
  });

  it("reads a turn Pier's stop aborted as cut when a restart input continues it, else as failed", () => {
    const cutShort: PiMessage[] = [
      { role: "user", content: "go", timestamp: 1000 },
      { role: "assistant", timestamp: 1500, content: [{ type: "toolCall", id: "a", name: "bash", arguments: {} }], stopReason: "toolUse" },
      { role: "toolResult", toolCallId: "a", content: "ok", timestamp: 2000 },
      { role: "assistant", timestamp: 3000, content: [{ type: "text", text: "Half" }], stopReason: "error", errorMessage: "This operation was aborted" },
    ];
    const restart = { kind: "restart", at: 4000, downMs: 500 };
    const restarted = toChatTurns([
      ...cutShort,
      // A system prompt record between them is no turn.
      { role: "system", content: "" },
      { role: "custom", customType: "pier.system-input", content: "continue", details: restart, timestamp: 4000 },
    ]);
    expect(restarted[1]).toMatchObject({ role: "assistant", text: "Half", cut: "restart" });
    expect(restarted[1]!.error).toBeUndefined();
    expect(restarted[1]!.steps).toHaveLength(1);
    expect(restarted[2]).toMatchObject({ role: "system", origin: { kind: "restart" } });
    // No restart picked it up, or another turn came first: it stays a failure.
    for (const after of [[], [{ role: "user", content: "hello", timestamp: 4000 }]] as PiMessage[][]) {
      const failed = toChatTurns([...cutShort, ...after]);
      expect(failed[1]).toMatchObject({ role: "assistant", error: "This operation was aborted" });
      expect(failed[1]!.cut).toBeUndefined();
    }
    // A provider error the stop landed on mid-retry is a failure the restart does not hide.
    const overloaded = toChatTurns([
      ...cutShort.slice(0, -1),
      { role: "assistant", timestamp: 3000, content: [], stopReason: "error", errorMessage: "overloaded" },
      { role: "custom", customType: "pier.system-input", content: "continue", details: restart, timestamp: 4000 },
    ]);
    expect(overloaded[1]).toMatchObject({ role: "assistant", error: "overloaded" });
    expect(overloaded[1]!.cut).toBeUndefined();
  });

  it("attaches the thinking + tool activity that preceded each answer", () => {
    const turns = toChatTurns([
      { role: "user", content: "go", timestamp: 1000 },
      {
        role: "assistant",
        timestamp: 2000,
        content: [
          { type: "thinking", thinking: "hmm" },
          { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
        ],
      },
      { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "file" }], isError: false },
      { role: "assistant", timestamp: 3000, content: [{ type: "text", text: "done" }] },
    ]);
    expect(turns).toEqual([
      { role: "user", text: "go", at: 1000 },
      {
        role: "assistant",
        text: "done",
        meta: { completedAt: 3000, durationMs: 2000, tokens: 0 },
        steps: [
          { kind: "thinking", text: "hmm" },
          { kind: "tool", id: "t1", toolName: "read", args: { path: "a.ts" }, output: "file", isError: false, done: true },
        ],
      },
    ]);
  });

  it("keeps intermediate text in ordered steps and emits only the final answer", () => {
    const turns = toChatTurns([
      { role: "user", content: "review", timestamp: 1000 },
      { role: "assistant", timestamp: 2000, content: [
        { type: "thinking", thinking: "inspect" },
        { type: "text", text: "Checking the first file." },
        { type: "toolCall", id: "a", name: "read", arguments: { path: "a.ts" } },
      ] },
      { role: "toolResult", toolCallId: "a", content: "first file", isError: false },
      { role: "assistant", timestamp: 3000, content: [
        { type: "text", text: "Now checking the second file." },
        { type: "toolCall", id: "b", name: "read", arguments: { path: "b.ts" } },
      ] },
      { role: "toolResult", toolCallId: "b", content: "second file", isError: false },
      { role: "assistant", timestamp: 4000, content: [{ type: "text", text: "Final review." }] },
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.text).toBe("Final review.");
    expect(turns[1]?.steps?.map((step) => step.kind)).toEqual(["thinking", "progress", "tool", "progress", "tool"]);
    expect(turns[1]?.steps?.filter((step) => step.kind === "progress").map((step) => step.text))
      .toEqual(["Checking the first file.", "Now checking the second file."]);
    expect(turns[1]?.steps?.filter((step) => step.kind === "tool").map((step) => [step.id, step.output, step.done]))
      .toEqual([["a", "first file", true], ["b", "second file", true]]);
    expect(turns[1]?.meta?.completedAt).toBe(4000);
  });

  it("retains progress without inventing a final answer when tools are interrupted", () => {
    const turns = toChatTurns([
      { role: "user", content: "review" },
      { role: "assistant", content: [
        { type: "text", text: "Reading the file." },
        { type: "toolCall", id: "a", name: "read", arguments: {} },
      ] },
    ]);
    expect(turns[1]).toEqual({ role: "assistant", text: "", steps: [
      { kind: "progress", text: "Reading the file." },
      { kind: "tool", id: "a", toolName: "read", args: {} },
    ] });
  });

  it("folds a separate commentary message into the following tool activity", () => {
    const turns = toChatTurns([
      { role: "user", content: "review" },
      { role: "assistant", content: "Starting the review." },
      { role: "assistant", content: [{ type: "toolCall", id: "a", name: "read" }] },
      { role: "toolResult", toolCallId: "a", content: "file" },
      { role: "assistant", content: "Final review." },
    ]);
    expect(turns.map((turn) => turn.text)).toEqual(["review", "Final review."]);
    expect(turns[1]?.steps?.map((step) => step.kind)).toEqual(["progress", "tool"]);
    expect(turns[1]?.steps?.[0]?.text).toBe("Starting the review.");
  });

  it("does not fold a completed answer across a new user message", () => {
    const turns = toChatTurns([
      { role: "user", content: "first" },
      { role: "assistant", content: "First answer." },
      { role: "user", content: "second" },
      { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "toolCall", id: "a", name: "read" }] },
      { role: "assistant", content: "Second answer." },
    ]);
    expect(turns.map((turn) => turn.text)).toEqual(["first", "First answer.", "second", "Second answer."]);
    expect(turns[1]?.steps).toBeUndefined();
    expect(turns[3]?.steps?.[0]).toEqual({ kind: "progress", text: "Checking." });
  });

  // Kept as a test because it is the reason the `context-compacted` event
  // exists. Pi replaces the summarized entries with one `compactionSummary`
  // message (session-manager.ts, sessionEntryToContextMessages) — a role this
  // rebuild does not know, so the compaction leaves *no* trace in the
  // transcript a reload renders. If that ever changes, this expectation changes
  // with it and the event's reason for existing has to be re-argued.
  it("renders nothing for a compaction — which is why the event exists", () => {
    expect(toChatTurns([
      { role: "compactionSummary", content: "earlier work, summarized", timestamp: 1000 } as PiMessage,
      { role: "user", content: "carry on", timestamp: 2000 },
      { role: "assistant", content: "ok", timestamp: 3000 },
    ])).toEqual([
      { role: "user", text: "carry on", at: 2000 },
      { role: "assistant", text: "ok", meta: { completedAt: 3000, durationMs: 1000, tokens: 0 } },
    ]);
  });

  it("rebuilds persisted Pier system inputs with their origin", () => {
    const origin = { kind: "task-callback" as const, taskId: "t1", runId: "r1", sourceSessionId: "s2" };
    expect(toChatTurns([
      { role: "custom", customType: "pier.system-input", content: "result", details: origin, timestamp: 1000 },
      { role: "assistant", content: "handled", timestamp: 2000 },
    ])).toEqual([
      { role: "system", text: "result", origin, at: 1000 },
      { role: "assistant", text: "handled", meta: { completedAt: 2000, durationMs: 1000, tokens: 0 } },
    ]);
  });

  it("rebuilds a session seed, and drops one whose reason it cannot name", () => {
    const origin = { kind: "session-seed" as const, reason: "idle" as const, previousSessionId: "s0" };
    expect(toChatTurns([
      { role: "custom", customType: "pier.system-input", content: "seed", details: origin, timestamp: 1 },
      { role: "custom", customType: "pier.system-input", content: "odd", details: { ...origin, reason: "bored" }, timestamp: 2 },
    ])).toEqual([{ role: "system", text: "seed", origin, at: 1 }]);
  });

  it("rebuilds an open-items note, its snapshot kept or its error named", () => {
    expect(toChatTurns([{ role: "custom", customType: "pier.system-input", content: "[Pier: …]", details: { kind: "open-items" }, timestamp: 1 }]))
      .toEqual([{ role: "system", text: "[Pier: …]", origin: { kind: "open-items" }, at: 1 }]);
    const statusSnapshot = { version: 1, items: [] };
    expect(toChatTurns([{ role: "custom", customType: "pier.system-input", content: "[Pier: …]", details: { kind: "open-items", statusSnapshot }, timestamp: 1 }]))
      .toEqual([{ role: "system", text: "[Pier: …]", origin: { kind: "open-items", statusSnapshot }, at: 1 }]);
    expect(toChatTurns([{ role: "custom", customType: "pier.system-input", content: "[Pier: …]", details: { kind: "open-items", statusSnapshot: { version: 2 } }, timestamp: 1 }])[0]!.origin)
      .toEqual({ kind: "open-items", statusSnapshotError: expect.stringContaining("invalid snapshot") });
    // A note that opened a turn reads back as one; any other `turn` is dropped.
    expect(toChatTurns([{ role: "custom", customType: "pier.system-input", content: "[Pier: …]", details: { kind: "open-items", turn: true, statusSnapshot }, timestamp: 1 }])[0]!.origin)
      .toEqual({ kind: "open-items", turn: true, statusSnapshot });
    expect(toChatTurns([{ role: "custom", customType: "pier.system-input", content: "[Pier: …]", details: { kind: "open-items", turn: "yes" }, timestamp: 1 }])[0]!.origin)
      .toEqual({ kind: "open-items" });
  });

  it("rebuilds a chat command's answer, and drops a command it does not know", () => {
    const origin = { kind: "chat-command" as const, command: "status" as const, sessions: { r1: "s1" } };
    const bare = { kind: "chat-command" as const, command: "status" as const };
    expect(toChatTurns([
      { role: "custom", customType: "pier.system-input", content: "Nothing open.", details: origin, timestamp: 1 },
      { role: "custom", customType: "pier.system-input", content: "odd", details: { ...origin, command: "ls" }, timestamp: 2 },
      { role: "custom", customType: "pier.system-input", content: "odd", details: { ...origin, command: "toString" }, timestamp: 2 },
      // A malformed link map costs the card its links, not the card.
      { role: "custom", customType: "pier.system-input", content: "Open", details: { ...origin, sessions: { r1: 7 } }, timestamp: 3 },
    ])).toEqual([{ role: "system", text: "Nothing open.", origin, at: 1 }, { role: "system", text: "Open", origin: bare, at: 3 }]);
  });

  it("keeps a malformed optional status snapshot's original text and a visible fallback reason", () => {
    for (const statusSnapshot of [{ version: 2, items: [] }, { version: 1, items: [{}] }, { version: 1, items: "bad" }, null]) {
      const [turn] = toChatTurns([{ role: "custom", customType: "pier.system-input", content: "Original complete status", details: {
        kind: "chat-command", command: "status", statusSnapshot, sessions: { "full-run": "full-session" },
      }, timestamp: 1 }]);
      expect(turn?.text).toBe("Original complete status");
      expect(turn?.origin).toMatchObject({ kind: "chat-command", command: "status", sessions: { "full-run": "full-session" }, statusSnapshotError: expect.any(String) });
      expect(turn?.origin).not.toHaveProperty("statusSnapshot");
    }
  });

  it("stamps user and system turns with when they arrived, and invents nothing", () => {
    // An assistant turn carries `meta.completedAt`; these two had no time at
    // all after a reload, so the hover chip had nothing to show.
    expect(toChatTurns([{ role: "user", content: "go", timestamp: 1000 }]))
      .toEqual([{ role: "user", text: "go", at: 1000 }]);
    expect(toChatTurns([{ role: "user", content: "go" }]))
      .toEqual([{ role: "user", text: "go" }]);
  });

  it("carries a system input's provenance back out of the transcript, checked", () => {
    const origin = { kind: "task-callback" as const, taskId: "t1", runId: "r1", sourceSessionId: "s2" };
    const source = { taskName: "review-web", tier: "hardest", model: { provider: "anthropic", id: "claude-opus-5" }, thinking: "high" };
    expect(toChatTurns([
      { role: "custom", customType: "pier.system-input", content: "done", details: { ...origin, source }, timestamp: 1 },
    ])).toEqual([{ role: "system", text: "done", origin: { ...origin, source }, at: 1 }]);
    // A source is metadata read off disk, so each half is kept only in the
    // shape it claims: a card drawing `undefined` in a chip reads as a bug in
    // the card, not as bad metadata.
    expect(toChatTurns([{
      role: "custom",
      customType: "pier.system-input",
      content: "done",
      details: { ...origin, source: { taskName: "review-web", tier: "hardish", model: "claude-opus-5", thinking: "very" } },
    }])).toEqual([{ role: "system", text: "done", origin: { ...origin, source: { taskName: "review-web" } } }]);
    // Nameless, or not an object at all: no card caption rather than an empty one.
    for (const bad of [{ model: { provider: "a", id: "b" } }, "review-web", null]) {
      expect(toChatTurns([{ role: "custom", customType: "pier.system-input", content: "done", details: { ...origin, source: bad } }]))
        .toEqual([{ role: "system", text: "done", origin }]);
    }
  });

  it("keeps a callback's cwd only when it is absolute — relative paths resolve against it", () => {
    const origin = { kind: "task-callback" as const, taskId: "t1", runId: "r1", sourceSessionId: "s2" };
    const read = (cwd: unknown) =>
      toChatTurns([{ role: "custom", customType: "pier.system-input", content: "done", details: { ...origin, cwd } }])[0]?.origin;
    expect(read("/home/u/wt")).toEqual({ ...origin, cwd: "/home/u/wt" });
    for (const bad of ["wt", 3, null]) expect(read(bad)).toEqual(origin);
    // Only a callback's result has paths written elsewhere.
    const delegation = { ...origin, kind: "task-delegation" as const };
    expect(toChatTurns([{ role: "custom", customType: "pier.system-input", content: "go", details: { ...delegation, cwd: "/home/u/wt" } }])[0]?.origin).toEqual(delegation);
  });

  it("keeps a callback's ownReply only as true, and on a callback only — it lets the card open a session", () => {
    const origin = { kind: "task-callback" as const, taskId: "t1", runId: "r1", sourceSessionId: "s2" };
    const read = (details: object) => toChatTurns([{ role: "custom", customType: "pier.system-input", content: "done", details }])[0]?.origin;
    expect(read({ ...origin, ownReply: true })).toEqual({ ...origin, ownReply: true });
    for (const bad of ["true", 1, false]) expect(read({ ...origin, ownReply: bad })).toEqual(origin);
    const delegation = { ...origin, kind: "task-delegation" as const };
    expect(read({ ...delegation, ownReply: true })).toEqual(delegation);
  });

  it("keeps activity from an aborted run as a text-less turn", () => {
    const turns = toChatTurns([
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] },
    ]);
    expect(turns).toEqual([
      { role: "user", text: "go" },
      { role: "assistant", text: "", steps: [{ kind: "tool", id: "t1", toolName: "bash", args: {} }] },
    ]);
  });

  it("caps a tool result at what a surface shows", () => {
    // A session's tool output is most of its history payload; the bytes past
    // the cap were downloaded only to be sliced off at render time.
    const turns = toChatTurns([
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] },
      { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "y".repeat(MAX_STEP_OUTPUT * 2) }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ]);
    expect(turns[1]?.steps?.[0]?.output).toBe("y".repeat(MAX_STEP_OUTPUT) + "…");
  });

  it("renders only the text of a legacy message with inline image blocks", () => {
    // Old transcripts carry base64 image blocks from before the inbox model;
    // they are simply not rendered — the text still is.
    const messages: PiMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ];
    expect(toChatTurns(messages)).toEqual([
      { role: "user", text: "look" },
      { role: "assistant", text: "ok" },
    ]);
  });
});

describe("turnMetaAt", () => {
  const msgs: PiMessage[] = [
    { role: "user", timestamp: 1000 },
    { role: "assistant", timestamp: 3000, usage: { totalTokens: 100 } },
    { role: "toolResult", timestamp: 4000 },
    { role: "user", timestamp: 10_000 },
    { role: "assistant", timestamp: 12_000, usage: { totalTokens: 250 } },
  ];

  it("computes duration from the preceding user message and context size", () => {
    // 250, not 350: totalTokens is already the whole request's context.
    expect(turnMetaAt(msgs, 4)).toEqual({ completedAt: 12_000, durationMs: 2000, tokens: 250 });
  });

  it("prefers a caller-supplied completion clock (live turn-end)", () => {
    expect(turnMetaAt(msgs, 4, 15_000)).toEqual({ completedAt: 15_000, durationMs: 5000, tokens: 250 });
  });

  it("reads the context size of the given turn, not later ones", () => {
    expect(turnMetaAt(msgs, 1)).toEqual({ completedAt: 3000, durationMs: 2000, tokens: 100 });
  });

  it("falls back to the last message that reported usage", () => {
    const withGap: PiMessage[] = [
      { role: "user", timestamp: 1000 },
      { role: "assistant", timestamp: 2000, usage: { totalTokens: 500 } },
      { role: "toolResult", timestamp: 2500 },
      { role: "assistant", timestamp: 3000 }, // aborted turn: no usage
    ];
    expect(turnMetaAt(withGap, 3)?.tokens).toBe(500);
  });

  it("returns undefined for non-assistant or untimestamped messages", () => {
    expect(turnMetaAt(msgs, 0)).toBeUndefined();
    expect(turnMetaAt([{ role: "assistant" }], 0)).toBeUndefined();
  });
});

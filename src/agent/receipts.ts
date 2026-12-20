// What happened to each input a runtime session was given, for both adapters:
// handed, confirmed by the runtime's echo, settled at its turn's end — kept in
// `runtime_inputs` — and the replay that puts those rows back into the
// runtime's own transcript (docs/plans/43-runtime-swap.md §Inputs, receipts, queue).

import { randomUUID } from "node:crypto";
import type { ChatTurn, SessionEventPayload, SystemInputOrigin } from "../core/types.js";
import type { RuntimeInputRow, RuntimeStore } from "./runtime-store.js";

export interface Input {
  text: string;
  /** A system input's provenance; absent on the user's own text. */
  origin?: SystemInputOrigin;
}

/** One message to the runtime: the id it echoes back, and the text it carries. */
export interface Handed {
  inputId: string;
  text: string;
}

/** A batch's later inputs are stored under the id the runtime knows, plus `.n`
 *  (runtime-store.ts `batch`): one runtime message, several rows, each replayed
 *  as its own turn. */
const companionOf = (anchor: string) => (row: RuntimeInputRow): boolean =>
  row.inputId === anchor || row.inputId.startsWith(`${anchor}.`);

export class Receipts {
  /** Handed by this process and not yet echoed: what `pendingSystemInputs` answers. */
  private readonly unconfirmed = new Map<string, SystemInputOrigin[]>();
  /** Follow-ups the adapter holds until the turn ends, sent then as one batch. */
  private held: Input[] = [];
  /** Seeds a handed prompt carries: `carried` once it is confirmed, `held`
   *  again if it is refused or lost, never carried by two prompts at once. */
  private readonly carrying = new Map<string, string[]>();

  constructor(
    private readonly store: RuntimeStore,
    private readonly sessionId: string,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = randomUUID,
  ) {}

  /** Writes the rows for one runtime message, before it is written: a crash
   *  between the two leaves an unknown outcome, never a message without a row.
   *  A prompt carries the held seeds in front of its own text. */
  hand(inputs: readonly Input[], { carrySeeds = false } = {}): Handed {
    if (!inputs.length) throw new Error("nothing to hand");
    const inputId = this.newId();
    const at = this.now();
    inputs.forEach((input, i) => this.store.insertInput({
      sessionId: this.sessionId,
      inputId: i === 0 ? inputId : `${inputId}.${i}`,
      ...(input.origin ? { origin: input.origin } : {}),
      state: "handed",
      text: input.text,
      at,
    }));
    const inFlight = new Set([...this.carrying.values()].flat());
    const seeds = carrySeeds ? this.store.inputs(this.sessionId, ["held"]).filter((seed) => !inFlight.has(seed.inputId)) : [];
    if (seeds.length) this.carrying.set(inputId, seeds.map((seed) => seed.inputId));
    const origins = inputs.flatMap((input) => input.origin ? [input.origin] : []);
    if (origins.length) this.unconfirmed.set(inputId, origins);
    return { inputId, text: [...seeds, ...inputs].map((input) => input.text).join("\n\n") };
  }

  /** The runtime echoed the message: it is in the transcript from here on.
   *  Returns what the stream shows of it, the inputs it carried. */
  confirm(inputId: string): SessionEventPayload[] {
    this.unconfirmed.delete(inputId);
    this.delivered(inputId);
    const rows = this.batch(inputId);
    for (const row of rows) this.store.moveInput(this.sessionId, row.inputId, "confirmed", ["handed"]);
    return rows.map((row) => row.origin
      ? { type: "system-input", text: row.text, origin: row.origin, at: row.at }
      : { type: "user-message", text: row.text });
  }

  /** Its turn ended; `tokens` is the context then, which only the live stream says. */
  settle(inputId: string, tokens?: number): void {
    this.unconfirmed.delete(inputId);
    this.delivered(inputId);
    const at = this.now();
    for (const row of this.batch(inputId)) this.store.settleInput(this.sessionId, row.inputId, at, tokens);
  }

  /** Refused before any turn began: replayed with its reason. */
  refuse(inputId: string, error: string): void {
    this.unconfirmed.delete(inputId);
    this.carrying.delete(inputId);
    for (const row of this.batch(inputId)) this.store.refuseInput(this.sessionId, row.inputId, error);
  }

  /** EOF mid-write, a timeout, a killed child: never re-sent, never pending —
   *  the sender's next sweep decides from history. The row stays `handed`;
   *  its seeds go to the next prompt. */
  lost(inputId: string): void {
    this.unconfirmed.delete(inputId);
    this.carrying.delete(inputId);
  }

  /** Handed and not yet echoed, then held follow-ups: both are on their way. */
  pendingSystemInputs(): SystemInputOrigin[] {
    return [...[...this.unconfirmed.values()].flat(), ...this.held.flatMap((input) => input.origin ? [input.origin] : [])];
  }

  /** An `append` seed: in the transcript at once, sent in front of the next prompt. */
  hold(text: string, origin: SystemInputOrigin): void {
    this.store.insertInput({ sessionId: this.sessionId, inputId: this.newId(), origin, state: "held", text, at: this.now() });
  }

  /** A chat command's answer: shown in the transcript, never sent to the model. */
  show(text: string, origin: SystemInputOrigin): void {
    this.store.insertInput({ sessionId: this.sessionId, inputId: this.newId(), origin, state: "shown", text, at: this.now() });
  }

  followUp(input: Input): void {
    this.held.push(input);
  }

  /** At the turn's end: everything held, for one `hand`. */
  takeFollowUps(): Input[] {
    const batch = this.held;
    this.held = [];
    return batch;
  }

  /** What the composer may recall: steers are already handed and cannot be. */
  pendingQueue(): { steering: string[]; followUp: string[] } {
    return { steering: [], followUp: this.held.map((input) => input.text) };
  }

  clearQueue(): { steering: string[]; followUp: string[] } {
    const queue = this.pendingQueue();
    this.held = [];
    return queue;
  }

  private batch(inputId: string): RuntimeInputRow[] {
    return this.store.batch(this.sessionId, inputId);
  }

  private delivered(inputId: string): void {
    for (const seed of this.carrying.get(inputId) ?? []) this.store.moveInput(this.sessionId, seed, "carried", ["held"]);
    this.carrying.delete(inputId);
  }
}

/** One turn of the runtime's own transcript: a user message carries the input
 *  id Pier sent it with, when Pier sent it. */
export interface RuntimeTurn {
  turn: ChatTurn;
  inputId?: string;
}

const asTurn = (row: RuntimeInputRow): ChatTurn => row.origin
  ? { role: "system", text: row.text, origin: row.origin, at: row.at }
  : { role: "user", text: row.text, at: row.at };

/** Rows only Pier holds, shown in the order they happened. */
const DISPLAYED = new Set<RuntimeInputRow["state"]>(["held", "carried", "shown", "refused"]);

/** The runtime's transcript with Pier's rows put back by input id: a message Pier
 *  sent shows as the inputs it carried (seeds, batch members, typed origins),
 *  its turn takes the settled meta the runtime did not keep, and the rows that
 *  never reached the runtime go in by time. A handed row the runtime never
 *  recorded is not shown: whether it arrived is unknown. */
export function mergeHistory(runtime: readonly RuntimeTurn[], rows: readonly RuntimeInputRow[]): ChatTurn[] {
  const byId = new Map(rows.map((row) => [row.inputId, row]));
  const loose = rows.filter((row) => DISPLAYED.has(row.state)).sort((a, b) => a.at - b.at);
  const out: ChatTurn[] = [];
  let anchor: RuntimeInputRow | undefined;
  let lastReply = -1;

  const flush = (until: number): void => {
    while (loose.length && loose[0]!.at <= until) {
      const row = loose.shift()!;
      out.push(asTurn(row));
      if (row.state === "refused") out.push({ role: "assistant", text: "", error: row.error ?? "refused" });
    }
  };
  const closeTurn = (): void => {
    const reply = out[lastReply];
    if (anchor?.settledAt !== undefined && anchor.tokens !== undefined && reply && !reply.meta) {
      reply.meta = { completedAt: anchor.settledAt, durationMs: anchor.settledAt - anchor.at, tokens: anchor.tokens };
    }
    anchor = undefined;
    lastReply = -1;
  };

  for (const { turn, inputId } of runtime) {
    const row = inputId === undefined ? undefined : byId.get(inputId);
    if (turn.role !== "assistant") closeTurn();
    if (!row) {
      if (turn.role === "assistant") lastReply = out.length;
      out.push(turn);
      continue;
    }
    flush(row.at);
    out.push(...rows.filter(companionOf(row.inputId)).filter((r) => !DISPLAYED.has(r.state)).map(asTurn));
    anchor = row;
  }
  closeTurn();
  flush(Infinity);
  return out;
}

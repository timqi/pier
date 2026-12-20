// The rows a Claude Code or Codex session keeps in Pier's database: the session
// itself, from before its first prompt, and the inputs its runtime's transcript
// cannot say (docs/plans/43-runtime-swap.md §Runtime boundary).

import type { DatabaseSync } from "node:sqlite";
import type { AgentRuntime, ModelRef, SystemInputOrigin, SystemPrompt, ThinkingLevel } from "../core/types.js";
import { pierDb, statements } from "../db.js";

export type ForeignRuntime = Exclude<AgentRuntime, "pi">;

export interface RuntimeSessionRow {
  /** Pier's UUID, the id every surface knows the session by. */
  id: string;
  runtime: ForeignRuntime;
  /** The runtime's own id: Claude's session id (the row's until a fork), Codex's
   *  thread id once `thread/start` returned it; null before. */
  nativeId: string | null;
  cwd: string;
  name?: string;
  title?: string;
  createdAt: number;
  modifiedAt: number;
  model?: ModelRef;
  thinking?: ThinkingLevel;
  /** The prompt as assembled at creation: fixed for the session's life. */
  prompt?: SystemPrompt;
}

/** `held` an append seed the next prompt carries, `carried` once it did;
 *  `handed` written to the runtime, `confirmed` echoed back, `settled` its turn
 *  ended; `refused` before any turn, with its reason; `shown` a chat command's
 *  answer that never reaches the model. */
export const INPUT_STATES = ["held", "carried", "handed", "confirmed", "settled", "refused", "shown"] as const;
export type InputState = (typeof INPUT_STATES)[number];

export interface RuntimeInputRow {
  sessionId: string;
  inputId: string;
  /** A system input's provenance; absent on the user's own text. */
  origin?: SystemInputOrigin;
  state: InputState;
  text: string;
  at: number;
  settledAt?: number;
  /** The context size when its turn settled: live-only on both runtimes, so stored. */
  tokens?: number;
  error?: string;
}

interface SessionRecord {
  id: string;
  runtime: string;
  native_id: string | null;
  cwd: string;
  name: string | null;
  title: string | null;
  created_at: number;
  modified_at: number;
  model: string | null;
  thinking: string | null;
  prompt: string | null;
}

interface InputRecord {
  session_id: string;
  input_id: string;
  origin: string | null;
  state: string;
  text: string;
  at: number;
  settled_at: number | null;
  tokens: number | null;
  error: string | null;
}

const sessionOf = (r: SessionRecord): RuntimeSessionRow => ({
  id: r.id,
  runtime: r.runtime as ForeignRuntime,
  nativeId: r.native_id,
  cwd: r.cwd,
  ...(r.name !== null ? { name: r.name } : {}),
  ...(r.title !== null ? { title: r.title } : {}),
  createdAt: r.created_at,
  modifiedAt: r.modified_at,
  ...(r.model !== null ? { model: JSON.parse(r.model) as ModelRef } : {}),
  ...(r.thinking !== null ? { thinking: r.thinking as ThinkingLevel } : {}),
  ...(r.prompt !== null ? { prompt: JSON.parse(r.prompt) as SystemPrompt } : {}),
});

const inputOf = (r: InputRecord): RuntimeInputRow => ({
  sessionId: r.session_id,
  inputId: r.input_id,
  ...(r.origin !== null ? { origin: JSON.parse(r.origin) as SystemInputOrigin } : {}),
  state: r.state as InputState,
  text: r.text,
  at: r.at,
  ...(r.settled_at !== null ? { settledAt: r.settled_at } : {}),
  ...(r.tokens !== null ? { tokens: r.tokens } : {}),
  ...(r.error !== null ? { error: r.error } : {}),
});

export type SessionPatch = Partial<Pick<RuntimeSessionRow, "nativeId" | "name" | "title" | "model" | "thinking" | "modifiedAt">>;

export class RuntimeStore {
  private readonly sql: ReturnType<typeof statements>;

  constructor(db: DatabaseSync = pierDb()) {
    this.sql = statements(db);
  }

  createSession(row: Omit<RuntimeSessionRow, "modifiedAt" | "nativeId"> & { nativeId?: string | null }): RuntimeSessionRow {
    this.sql(`
      INSERT INTO runtime_sessions(id, runtime, native_id, cwd, name, title, created_at, modified_at, model, thinking, prompt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.runtime, row.nativeId ?? null, row.cwd, row.name ?? null, row.title ?? null, row.createdAt, row.createdAt,
      row.model ? JSON.stringify(row.model) : null, row.thinking ?? null, row.prompt ? JSON.stringify(row.prompt) : null,
    );
    return this.getSession(row.id)!;
  }

  /** A session that never opened: its inputs go with it. */
  deleteSession(id: string): void {
    this.sql("DELETE FROM runtime_sessions WHERE id = ?").run(id);
  }

  getSession(id: string): RuntimeSessionRow | undefined {
    const r = this.sql("SELECT * FROM runtime_sessions WHERE id = ?").get(id) as SessionRecord | undefined;
    return r && sessionOf(r);
  }

  /** Newest activity first, as Pi's listing is; without the prompt, tens of KB
   *  a row that only `getSession` reads. */
  listSessions(): Omit<RuntimeSessionRow, "prompt">[] {
    return (this.sql(`
      SELECT id, runtime, native_id, cwd, name, title, created_at, modified_at, model, thinking, NULL AS prompt
      FROM runtime_sessions ORDER BY modified_at DESC, rowid DESC
    `).all() as unknown as SessionRecord[]).map(sessionOf);
  }

  /** A field given as `undefined` is left as it is; `name`/`title` cleared by `""` is stored as none. */
  updateSession(id: string, patch: SessionPatch): void {
    const columns: [string, string | number | null][] = [];
    if ("nativeId" in patch) columns.push(["native_id", patch.nativeId ?? null]);
    if (patch.name !== undefined) columns.push(["name", patch.name || null]);
    if (patch.title !== undefined) columns.push(["title", patch.title || null]);
    if (patch.model !== undefined) columns.push(["model", JSON.stringify(patch.model)]);
    if (patch.thinking !== undefined) columns.push(["thinking", patch.thinking]);
    if (patch.modifiedAt !== undefined) columns.push(["modified_at", patch.modifiedAt]);
    if (!columns.length) return;
    // Built from the fixed names above, never from input: prepared once per shape.
    this.sql(`UPDATE runtime_sessions SET ${columns.map(([c]) => `${c} = ?`).join(", ")} WHERE id = ?`)
      .run(...columns.map(([, v]) => v), id);
  }

  insertInput(row: Omit<RuntimeInputRow, "settledAt" | "tokens" | "error">): void {
    this.sql(`
      INSERT INTO runtime_inputs(session_id, input_id, origin, state, text, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(row.sessionId, row.inputId, row.origin ? JSON.stringify(row.origin) : null, row.state, row.text, row.at);
  }

  /** Moves an input only out of a state in `from`: a late echo never undoes a
   *  settle. True when the row moved. */
  moveInput(sessionId: string, inputId: string, to: InputState, from: readonly InputState[]): boolean {
    const marks = from.map(() => "?").join(", ");
    return Number(this.sql(`UPDATE runtime_inputs SET state = ? WHERE session_id = ? AND input_id = ? AND state IN (${marks})`)
      .run(to, sessionId, inputId, ...from).changes) > 0;
  }

  /** The turn the input opened ended: its time and context size, which only the live stream carried. */
  settleInput(sessionId: string, inputId: string, settledAt: number, tokens?: number): boolean {
    return Number(this.sql(`
      UPDATE runtime_inputs SET state = 'settled', settled_at = ?, tokens = ?
      WHERE session_id = ? AND input_id = ? AND state IN ('handed', 'confirmed')
    `).run(settledAt, tokens ?? null, sessionId, inputId).changes) > 0;
  }

  /** Only an input on its way: a settled one is never refused after the fact. */
  refuseInput(sessionId: string, inputId: string, error: string): boolean {
    return Number(this.sql(`
      UPDATE runtime_inputs SET state = 'refused', error = ?
      WHERE session_id = ? AND input_id = ? AND state IN ('handed', 'confirmed')
    `).run(error, sessionId, inputId).changes) > 0;
  }

  /** One runtime message's rows: the id it was sent with and that id's `.n` companions. */
  batch(sessionId: string, inputId: string): RuntimeInputRow[] {
    return (this.sql(`
      SELECT * FROM runtime_inputs
      WHERE session_id = ? AND (input_id = ? OR (input_id >= ? || '.' AND input_id < ? || '/'))
      ORDER BY at, rowid
    `).all(sessionId, inputId, inputId, inputId) as unknown as InputRecord[]).map(inputOf);
  }

  inputs(sessionId: string, states?: readonly InputState[]): RuntimeInputRow[] {
    const only = states ? ` AND state IN (${states.map(() => "?").join(", ")})` : "";
    return (this.sql(`SELECT * FROM runtime_inputs WHERE session_id = ?${only} ORDER BY at, rowid`)
      .all(sessionId, ...(states ?? [])) as unknown as InputRecord[]).map(inputOf);
  }
}

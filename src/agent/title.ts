// A session's automatic title on every runtime: asked once, through the
// title model, from the one message the user typed and the answer to it.

import type { SessionEventPayload } from "../core/types.js";
import { logger } from "../log.js";
import type { RuntimeStore } from "./runtime-store.js";

const log = logger("agent");

/** The title model's suggestion; undefined while auto-titling is off. */
export type TitleSuggester = (first: string, reply: string) => Promise<string>;

/** What a session shows the title helper of itself. */
export interface Titled {
  readonly id: string;
  /** A name or title it already has: none is suggested over it. */
  named(): boolean;
  /** The one message the user typed; undefined once there are more. */
  onlyTyped(): string | undefined;
  /** False once disposed: a late title is dropped. */
  open(): boolean;
  /** Persists the title; `renamed` is emitted by the helper. */
  rename(title: string): void;
  emit(e: SessionEventPayload): void;
}

export class AutoTitle {
  /** Several subscribers see every turn-end; this is what makes the request one. */
  private decided = false;

  /** Read per turn: switching auto-titling on takes effect without a restart. */
  constructor(private readonly suggester: () => TitleSuggester | undefined) {}

  /** On a turn-end without an error. A failure is announced too: a title that
   *  silently stayed the prompt looks like the setting did nothing (§5). */
  offer(reply: string, session: Titled): void {
    if (this.decided) return;
    const suggest = this.suggester();
    if (!suggest) return; // off is not decided: switched on later, the next turn still counts
    this.decided = true;
    if (session.named()) return;
    const first = session.onlyTyped();
    if (!first?.trim()) return;
    void suggest(first, reply).then(
      (title) => {
        if (!session.open()) return;
        session.rename(title);
        session.emit({ type: "renamed", title });
      },
      (err: unknown) => {
        log.warn(`session ${session.id} could not be titled`, err);
        session.emit({ type: "error", message: `session title: ${err instanceof Error ? err.message : String(err)} — the first message stays the title` });
      },
    );
  }
}

/** A Claude Code or Codex session's side of it, read from its rows: typed
 *  means an input without an origin, counted once its turn settled. */
export function titledRow(store: RuntimeStore, id: string, open: () => boolean, emit: (e: SessionEventPayload) => void): Titled {
  return {
    id,
    named: () => {
      const row = store.getSession(id);
      return !!(row?.title || row?.name);
    },
    onlyTyped: () => {
      const typed = store.inputs(id, ["settled"]).filter((row) => !row.origin);
      return typed.length === 1 ? typed[0]!.text : undefined;
    },
    open,
    rename: (title) => store.updateSession(id, { title }),
    emit,
  };
}

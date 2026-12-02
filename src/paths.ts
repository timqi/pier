// Where Pier keeps its state, resolved once, in a leaf every area may import.

import { homedir } from "node:os";
import { join } from "node:path";

/** Empty is unset, not a value: `PIER_HOME=` would otherwise resolve every
 *  path relative to the working directory. */
export const resolveHome = (value: string | undefined, home: string = homedir()): string =>
  value || join(home, ".pier");

export const PIER_HOME = resolveHome(process.env.PIER_HOME);

export const pierPath = (...parts: string[]): string => join(PIER_HOME, ...parts);

/** Where an IM session starts when neither its chat nor its platform names a
 *  directory; `home` is the main session's memory, never a chat's scratch. */
export const PIER_WORKSPACE = pierPath("workspace");

/** An agent's notes and temp files, apart from the chats that start in the
 *  workspace itself. */
export const PIER_SCRATCH = join(PIER_WORKSPACE, "scratch");

/** An agent's deliverables that belong to no project; `web/` is `pier web
 *  fetch`'s, pruned on its own retention, the rest Pier never deletes. */
export const PIER_ARTIFACTS = pierPath("artifacts");

/** In its own directory so db.ts can lock it down to 0700 without touching
 *  the rest of PIER_HOME. */
export const PIER_DB = pierPath("db", "pier.db");

/** At the root of PIER_HOME: the claim is the whole instance directory, not the
 *  database (lock.ts). */
export const PIER_LOCK = pierPath("pier.lock");

/** Where the `pier` CLI reaches the running Pier; the CLI needs the name
 *  without opening the database (socket.ts). */
export const PIER_SOCK = pierPath("pier.sock");

/** `PI_CODING_AGENT_DIR` is an operator override — unless it equals
 *  `PIER_AGENT_DIR`, the value Pier itself set: then a Pier spawned from inside
 *  another inherited it, and a leak is not an instruction. */
export function resolveAgentDir(
  env: { PI_CODING_AGENT_DIR?: string; PIER_AGENT_DIR?: string },
  derived: string = pierPath("pi"),
): string {
  const given = env.PI_CODING_AGENT_DIR;
  return !given || given === env.PIER_AGENT_DIR ? derived : given;
}

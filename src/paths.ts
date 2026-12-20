// Where things are on disk, resolved once, in a leaf every area may import:
// Pier's state under PIER_HOME, and the real path a session's cwd is compared by.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { logger } from "./log.js";

/** Empty is unset, not a value: `PIER_HOME=` would otherwise resolve every
 *  path relative to the working directory. */
export const resolveHome = (value: string | undefined, home: string = homedir()): string =>
  value || join(home, ".pier");

export const PIER_HOME = resolveHome(process.env.PIER_HOME);

export const pierPath = (...parts: string[]): string => join(PIER_HOME, ...parts);

/** Sessions are grouped by directory, so two names for one directory (a
 *  symlinked home) are two projects. A directory that is gone is still a cwd:
 *  the deepest resolvable ancestor carries the rest of the path. */
const realPaths = new Map<string, string>();
export function realPath(cwd: string): string {
  const known = realPaths.get(cwd);
  if (known !== undefined) return known;
  let real = cwd;
  const missing: string[] = [];
  for (let head = cwd; ; ) {
    try {
      real = join(realpathSync(head), ...missing);
      break;
    } catch (err) {
      const parent = dirname(head);
      if (parent === head) {
        logger("paths").debug(`cwd ${cwd} has no resolvable ancestor; using it as recorded`, err);
        break;
      }
      missing.unshift(basename(head));
      head = parent;
    }
  }
  realPaths.set(cwd, real);
  return real;
}

/** The continuous conversation's sessions run in the home: only they dispatch.
 *  A role is a run's, never main's. */
export const isMainSession = (cwd: string, role: string | undefined): boolean =>
  !role && realPath(cwd) === realPath(pierPath("home"));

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

/** Claude Code's and Codex's private homes (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`):
 *  Pier is their one writer, and the operator's own `~/.claude` and `~/.codex`
 *  are never read. */
export const runtimeHome = (runtime: "claude" | "codex"): string => pierPath(runtime);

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

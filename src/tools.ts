// The binaries Pier manages for itself: a fixed recipe each, downloaded from
// the project's latest GitHub release, verified against GitHub's sha256 digest
// of the asset and installed into one directory that goes first on PATH. A new
// tool is a row in MANAGED.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { CatalogBinary, CatalogEntry } from "./agent/types.js";
import { pierDb, transact } from "./db.js";
import { logger } from "./log.js";
import { pierPath, resolveAgentDir } from "./paths.js";

const log = logger("tools");

/** The machines Pier installs for: `${process.platform}-${process.arch}`. */
type Platform = "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64";

/** One binary Pier will install and keep current on request. */
interface ManagedTool {
  /** Also the executable's name, in the archive and in bin/. */
  name: string;
  /** One line, shown beside the switch that turns it on. */
  summary: string;
  /** `owner/repo` on GitHub; only its latest release is installed. */
  repo: string;
  /** The release asset per machine, `{tag}` standing for the release tag. A
   *  `.tar.gz`/`.tar.xz` is unpacked and searched for `name`; anything else is
   *  the executable itself. */
  assets: Record<Platform, string>;
}

/** Musl builds on Linux: they run whatever the distribution's libc. */
export const MANAGED: readonly ManagedTool[] = [
  {
    name: "rtk",
    summary:
      "Compresses long bash output before it reaches the model. Installing it runs " +
      "`rtk init` for Pi, which writes its extension (extensions/rtk.ts), refreshed on " +
      "every update and removed with the switch. Each sync adds `npm run lint` and " +
      "`pnpm [run] lint` to exclude_commands in rtk's config.toml: rtk would run them as ESLint.",
    repo: "rtk-ai/rtk",
    assets: {
      "linux-x64": "rtk-x86_64-unknown-linux-musl.tar.gz",
      "linux-arm64": "rtk-aarch64-unknown-linux-musl.tar.gz",
      "darwin-x64": "rtk-x86_64-apple-darwin.tar.gz",
      "darwin-arm64": "rtk-aarch64-apple-darwin.tar.gz",
    },
  },
  {
    name: "rg",
    summary: "ripgrep: searches a tree by content, fast enough to be the default.",
    repo: "BurntSushi/ripgrep",
    assets: {
      "linux-x64": "ripgrep-{tag}-x86_64-unknown-linux-musl.tar.gz",
      "linux-arm64": "ripgrep-{tag}-aarch64-unknown-linux-musl.tar.gz",
      "darwin-x64": "ripgrep-{tag}-x86_64-apple-darwin.tar.gz",
      "darwin-arm64": "ripgrep-{tag}-aarch64-apple-darwin.tar.gz",
    },
  },
  {
    name: "fd",
    summary: "Finds files by name, respecting .gitignore — what `find` should feel like.",
    repo: "sharkdp/fd",
    assets: {
      "linux-x64": "fd-{tag}-x86_64-unknown-linux-musl.tar.gz",
      "linux-arm64": "fd-{tag}-aarch64-unknown-linux-musl.tar.gz",
      "darwin-x64": "fd-{tag}-x86_64-apple-darwin.tar.gz",
      "darwin-arm64": "fd-{tag}-aarch64-apple-darwin.tar.gz",
    },
  },
  {
    name: "wt",
    summary: "worktrunk: git worktrees as one command — branch, switch, merge, clean up.",
    repo: "max-sixty/worktrunk",
    assets: {
      "linux-x64": "worktrunk-x86_64-unknown-linux-musl.tar.xz",
      "linux-arm64": "worktrunk-aarch64-unknown-linux-musl.tar.xz",
      "darwin-x64": "worktrunk-x86_64-apple-darwin.tar.xz",
      "darwin-arm64": "worktrunk-aarch64-apple-darwin.tar.xz",
    },
  },
  {
    name: "jq",
    summary: "Slices, filters and reshapes JSON on the command line.",
    repo: "jqlang/jq",
    assets: {
      "linux-x64": "jq-linux-amd64",
      "linux-arm64": "jq-linux-arm64",
      "darwin-x64": "jq-macos-amd64",
      "darwin-arm64": "jq-macos-arm64",
    },
  },
];

/** rtk's own Pi wiring: `--auto-patch` keeps it non-interactive and overwrites a
 *  stale copy, which is right because nothing else writes Pier's agent dir. */
const RTK_INIT = ["init", "-g", "--agent", "pi", "--auto-patch"];
const RTK_UNINIT = ["init", "--uninstall", "--agent", "pi", "--global", "--auto-patch"];

/** Script invocations rtk rewrites to `rtk lint`, which runs ESLint whatever
 *  the script runs (rtk-ai/rtk#1489). rtk matches each as a word prefix, so
 *  `npm run lint -- --fix` is excluded too and `npm run lint:fix` is not. */
export const RTK_EXCLUDES: readonly string[] = ["npm run lint", "pnpm run lint", "pnpm lint"];

/** Where rtk reads its config: Rust's `dirs::config_dir()`. */
const rtkConfigPath = (): string =>
  join(
    process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support")
      : process.env.XDG_CONFIG_HOME?.startsWith("/") ? process.env.XDG_CONFIG_HOME : join(homedir(), ".config"),
    "rtk",
    "config.toml",
  );

const TOML_TOKEN = /\s+|#[^\n]*|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|,|\[|\]/y;

/** Adds what `[hooks] exclude_commands` lacks and changes no other byte: the
 *  file is the operator's. Throws on a shape a text edit cannot be sure of. */
export function mergeRtkExcludes(toml: string, wanted: readonly string[]): string {
  const list = (items: readonly string[]): string => items.map((item) => JSON.stringify(item)).join(", ");
  if (/^\s*(hooks\s*[.=]|\[\s*hooks\s*\.|\[\[\s*hooks\s*\]\])/m.test(toml)) {
    throw new Error("its hooks table is written in a form Pier does not edit");
  }
  const header = /^[ \t]*\[[ \t]*hooks[ \t]*\][ \t]*(#.*)?$/m.exec(toml);
  if (!header) {
    const sep = !toml ? "" : toml.endsWith("\n") ? "\n" : "\n\n";
    return `${toml}${sep}[hooks]\nexclude_commands = [${list(wanted)}]\n`;
  }
  const bodyAt = header.index + header[0].length;
  const next = /^[ \t]*\[/m.exec(toml.slice(bodyAt));
  const body = toml.slice(bodyAt, next ? bodyAt + next.index : toml.length);
  const key = /^[ \t]*exclude_commands[ \t]*=/m.exec(body);
  if (!key) {
    return `${toml.slice(0, bodyAt)}\nexclude_commands = [${list(wanted)}]${toml.slice(bodyAt)}`;
  }
  TOML_TOKEN.lastIndex = bodyAt + key.index + key[0].length;
  const have: string[] = [];
  let last = "";
  for (;;) {
    const at = TOML_TOKEN.lastIndex;
    const token = TOML_TOKEN.exec(toml)?.[0];
    if (token === undefined || (last === "" && token.trim() && !token.startsWith("#") && token !== "[")) {
      throw new Error("its exclude_commands is not an array of strings");
    }
    if (!token.trim() || token.startsWith("#")) continue;
    if (token === "]" && last) {
      const missing = wanted.filter((item) => !have.includes(item));
      if (!missing.length) return toml;
      const add = last === "[" || last === "," ? list(missing) : `, ${list(missing)}`;
      return `${toml.slice(0, at)}${add}${toml.slice(at)}`;
    }
    if (token === "[" && last) throw new Error("its exclude_commands is not an array of strings");
    if (token.startsWith('"')) have.push(JSON.parse(token) as string);
    else if (token.startsWith("'")) have.push(token.slice(1, -1));
    last = token;
  }
}

const toolsDir = (...parts: string[]): string => pierPath("tools", ...parts);

const toolsBin = (): string => toolsDir("bin");

/** First, not last: a tool switched on in the Console is Pier's copy at Pier's
 *  version, whatever /usr/bin has. */
export function prependPath(env: NodeJS.ProcessEnv = process.env, bin: string = toolsBin()): void {
  const current = env.PATH ?? "";
  if (current.split(delimiter).includes(bin)) return;
  mkdirSync(bin, { recursive: true }); // a PATH entry that does not exist is a shell's problem
  env.PATH = current ? `${bin}${delimiter}${current}` : bin;
}

/** `pier` on an agent's PATH is this process's own cli — the same source, the
 *  same loader (`tsx` in dev) — not whichever install `npm i -g` left behind.
 *  Placed from this module, not argv[1]: `pier serve` enters through cli.*.
 *  The one line naming the harness variable: the cli reads `PIER_SESSION_ID`
 *  only, and an explicit one wins. */
export function writePierShim(
  bin: string = toolsBin(),
  proc: { execPath: string; execArgv: readonly string[] } = process,
  cli: string = fileURLToPath(import.meta.url).replace(/tools(\.[cm]?[jt]s)$/, "cli$1"),
): string {
  const quote = (s: string): string => `'${s.replaceAll("'", String.raw`'\''`)}'`;
  const script = `#!/bin/sh\nexport PIER_SESSION_ID="\${PIER_SESSION_ID:-$PI_SESSION_ID}"\nexec ${[proc.execPath, ...proc.execArgv, cli].map(quote).join(" ")} "$@"\n`;
  mkdirSync(bin, { recursive: true });
  const path = join(bin, "pier");
  const tmp = `${path}.${randomUUID()}`;
  writeFileSync(tmp, script);
  chmodSync(tmp, 0o755);
  renameSync(tmp, path); // a shell mid-exec never sees a half-written file
  return path;
}

/** Structural rather than the settings type: settings.ts imports this file. */
interface EnabledTools {
  tools: readonly string[];
}

/** `stale` is heartbeat age, never how long the work has taken; `wait` is what
 *  a waiter gives a live holder before giving up with a reason. */
const LOCK_TIMING = { heartbeatMs: 5_000, staleMs: 30_000, waitMs: 20 * 60_000, pollMs: 200 };

/** One tools sync at a time on this machine, whichever process asked: a row
 *  and a random token, taken over on heartbeat age, and fenced before every
 *  step because a heartbeat cannot prove a holder dead. The fence bounds
 *  overlap to one started step; closing that would need a kernel lock. */
export class SyncLock {
  readonly #db: DatabaseSync;
  readonly #timing: typeof LOCK_TIMING;

  constructor(db: DatabaseSync, timing: Partial<typeof LOCK_TIMING> = {}) {
    this.#db = db;
    this.#timing = { ...LOCK_TIMING, ...timing };
  }

  /** `work` must call the fence before every step that changes anything
   *  outside this process. */
  async run<T>(work: (fence: () => void) => Promise<T>): Promise<T> {
    const token = randomUUID();
    const deadline = Date.now() + this.#timing.waitMs;
    while (!this.#acquire(token)) {
      if (Date.now() > deadline) {
        throw new Error(
          `another tools sync has held the lock for ${String(Math.round(this.#timing.waitMs / 60_000))}` +
            ` minutes — nothing was changed`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, this.#timing.pollMs));
    }
    const beat = setInterval(() => this.#refresh(token), this.#timing.heartbeatMs);
    beat.unref();
    try {
      return await work(() => this.#fence(token));
    } finally {
      clearInterval(beat);
      this.#db.prepare("DELETE FROM tools_sync_lock WHERE token = ?").run(token);
    }
  }

  /** One transaction, so two waiters cannot both win a takeover. */
  #acquire(token: string): boolean {
    const now = Date.now();
    const { stale, taken } = transact(this.#db, () => ({
      stale: this.#db.prepare("DELETE FROM tools_sync_lock WHERE heartbeat_at <= ?")
        .run(now - this.#timing.staleMs),
      taken: this.#db.prepare("INSERT OR IGNORE INTO tools_sync_lock (id, token, heartbeat_at) VALUES (1, ?, ?)")
        .run(token, now),
    }));
    if (stale.changes && taken.changes) log.warn("took over a tools sync lock whose holder stopped beating");
    return taken.changes === 1;
  }

  /** The authority is the row, asked now — a stopped process's heartbeat
   *  bookkeeping did not run either. */
  #fence(token: string): void {
    const row = this.#db.prepare("SELECT token FROM tools_sync_lock").get() as { token: string } | undefined;
    if (row?.token !== token) {
      throw new Error(
        "this sync lost its lock — another tools sync took it over while this one was stopped, so it went no further",
      );
    }
  }

  #refresh(token: string): void {
    const beat = this.#db.prepare("UPDATE tools_sync_lock SET heartbeat_at = ? WHERE token = ?").run(Date.now(), token);
    if (!beat.changes) log.warn("this tools sync no longer holds the lock — it stops at its next step");
  }
}

/** `waiting`: a sync was already running and this request rides the run that follows. */
type SyncRequest = "started" | "waiting";

/** Always something to wait for: "refused, nothing in flight" would loop with
 *  nothing to loop on, so the type cannot spell it. */
export type SyncAttempt =
  | { ran: "started"; settled: Promise<void> }
  | { ran: "overlapped"; settled: Promise<void> };

/** The task layer refuses an overlapping run, so a request landing on a running
 *  sync is remembered as one bit (no backlog from a click storm) and exactly one
 *  more run follows, reading the set as it is by then. */
export function coalescedSync(
  /** Structural, so this file knows nothing about tasks/. */
  run: () => SyncAttempt,
  onFailure: (err: unknown) => void,
): () => SyncRequest {
  let chain: Promise<void> | null = null;
  let pending = false;

  const drive = async (): Promise<void> => {
    do {
      // Cleared before the run: a request arriving mid-flight earns its own follow-up.
      pending = false;
      const { ran, settled } = run();
      await settled;
      if (ran === "overlapped") pending = true;
    } while (pending);
  };

  return () => {
    if (chain) {
      pending = true;
      return "waiting";
    }
    let finish!: () => void;
    // Assigned before `drive`: one that never awaits would finish first.
    chain = new Promise<void>((resolve) => (finish = resolve));
    void drive().catch(onFailure).finally(() => {
      chain = null;
      pending = false;
      finish();
    });
    return "started";
  };
}

/** Never rejects: a failed tool is a report, and `code: null` is "could not
 *  start". Injected so tests never spawn tar or rtk. */
export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
export type Exec = (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<ExecResult>;

const spawnExec: Exec = (file, args, env) =>
  new Promise((resolve) => {
    execFile(file, [...args], { env, maxBuffer: 8 * 1024 * 1024, timeout: 15 * 60_000 }, (err, stdout, stderr) => {
      const failure = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      const code = typeof failure?.code === "number" ? failure.code : failure ? null : 0;
      resolve({
        code,
        stdout,
        // A spawn that never happened (ENOENT, EACCES) writes nothing to stderr.
        stderr: failure && code === null ? `${stderr}${failure.message}` : stderr,
      });
    });
  });

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** What one tool did in one sync, and what it is now. */
interface ToolSyncEntry {
  name: string;
  /** installed / upgraded / current / removed / failed. */
  action: string;
  version: string | null;
  error: string | null;
}

interface ToolSyncReport {
  entries: ToolSyncEntry[];
  /** True when anything at all went wrong — the CLI's exit code. */
  failed: boolean;
  /** One line per tool, then one per leftover (`leftovers`), for a human reading a task run. */
  summary: string;
}

/** What Pier installed, per tool: the release it came from and the asset's digest. */
interface InstalledTool {
  tag: string;
  asset: string;
  sha256: string;
}
type Installed = Record<string, InstalledTool>;

/** Anything not exactly as written throws: a record read as absent would draw
 *  an installed tool as missing (§5). */
function parseInstalled(text: string): Installed {
  const doc = record(JSON.parse(text));
  if (!doc) throw new Error("not an object");
  const out: Installed = {};
  for (const [name, value] of Object.entries(doc)) {
    const entry = record(value);
    const { tag, asset, sha256 } = entry ?? {};
    if (typeof tag !== "string" || typeof asset !== "string" || typeof sha256 !== "string") {
      throw new Error(`${name} is not {tag, asset, sha256}`);
    }
    out[name] = { tag, asset, sha256 };
  }
  return out;
}

export function assetFor(tool: ManagedTool, tag: string, platform: string, arch: string): string {
  const asset = tool.assets[`${platform}-${arch}` as Platform] as string | undefined;
  if (!asset) throw new Error(`${tool.repo} ships no build Pier knows for ${platform}/${arch}`);
  return asset.replaceAll("{tag}", tag);
}

const isTarball = (asset: string): boolean => /\.(tar\.gz|tgz|tar\.xz)$/.test(asset);

interface ReleaseAsset {
  name: string;
  url: string;
  /** GitHub's own sha256 of the upload, lowercase hex; null when it has none. */
  sha256: string | null;
}

/** A shape that is not understood is an error, not an empty list. */
export function parseRelease(doc: unknown, repo: string): { tag: string; assets: ReleaseAsset[] } {
  const value = record(doc);
  const text = (raw: unknown): string | null => (typeof raw === "string" && raw.trim() ? raw.trim() : null);
  const tag = text(value?.tag_name);
  const rawAssets = value?.assets;
  if (!tag || !Array.isArray(rawAssets)) throw new Error(`the latest ${repo} release has no tag or assets`);
  const assets: ReleaseAsset[] = [];
  for (const raw of rawAssets) {
    const asset = record(raw);
    const name = text(asset?.name);
    const url = text(asset?.browser_download_url);
    const digest = /^sha256:([0-9a-f]{64})$/i.exec(text(asset?.digest) ?? "")?.[1]?.toLowerCase() ?? null;
    if (name && url) assets.push({ name, url, sha256: digest });
  }
  return { tag, assets };
}

/** One object so subprocesses and the network are injected once, for tests. */
export class ManagedTools {
  readonly #exec: Exec;
  readonly #fetch: typeof fetch;
  readonly #root: string;
  #lock: SyncLock | undefined;
  /** Why a tool is absent lives only here: the installed record never names one that failed to install. */
  #lastSync: ToolSyncReport | undefined;
  readonly #db: () => DatabaseSync;
  readonly #rtkConfig: string;

  constructor(
    options: { exec?: Exec; fetch?: typeof fetch; root?: string; db?: () => DatabaseSync; rtkConfig?: string } = {},
  ) {
    this.#exec = options.exec ?? spawnExec;
    this.#rtkConfig = options.rtkConfig ?? rtkConfigPath();
    this.#fetch = options.fetch ?? ((...args) => fetch(...args));
    this.#root = options.root ?? toolsDir();
    // Opened on the first sync: `status()` and the catalog need no database.
    this.#db = options.db ?? pierDb;
  }

  get bin(): string {
    return join(this.#root, "bin");
  }

  get #installedPath(): string {
    return join(this.#root, "installed.json");
  }

  /** Throws on a file it cannot read as written. */
  #readInstalled(): Installed {
    if (!existsSync(this.#installedPath)) return {};
    try {
      return parseInstalled(readFileSync(this.#installedPath, "utf8"));
    } catch (err) {
      throw new Error(`${this.#installedPath} is unreadable (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  #writeInstalled(installed: Installed): void {
    mkdirSync(this.#root, { recursive: true });
    writeFileSync(`${this.#installedPath}.writing`, `${JSON.stringify(installed, null, 2)}\n`);
    renameSync(`${this.#installedPath}.writing`, this.#installedPath);
  }

  /** Per-tool outcomes; whole-run failures throw. The set is read inside the
   *  lock, so a queued sync converges on the set as it is by then. */
  async sync(read: () => EnabledTools): Promise<ToolSyncReport> {
    this.#lock ??= new SyncLock(this.#db());
    return this.#lock.run(async (fence) => {
      this.#lastSync = await this.#converge(read().tools, fence);
      return this.#lastSync;
    });
  }

  async #converge(enabled: readonly string[], fence: () => void): Promise<ToolSyncReport> {
    const wanted = MANAGED.filter((tool) => enabled.includes(tool.name));
    let installed: Installed;
    try {
      installed = this.#readInstalled();
    } catch (err) {
      // Starting over reinstalls what is on; what it forgot shows as a leftover.
      log.warn(`${err instanceof Error ? err.message : String(err)} — starting from an empty record`);
      installed = {};
    }
    const entries: ToolSyncEntry[] = [];
    fence();
    if (this.#retireUbix()) entries.push({ name: "ubix", action: "removed", version: null, error: null });
    // A managed name in bin/ with no record is an older Pier's install (ubix's):
    // switched off, it is removed like one this Pier recorded, rtk's uninstall first.
    const removable = [...new Set([
      ...Object.keys(installed),
      ...MANAGED.filter((tool) => existsSync(join(this.bin, tool.name))).map((tool) => tool.name),
    ])].filter((name) => !wanted.some((tool) => tool.name === name));
    // A first boot must not reach the network to find out it has no work.
    if (!wanted.length && !removable.length) return report(entries, this.#leftovers(enabled, installed));
    const env = this.#env();

    for (const name of removable) {
      fence();
      const error = name === "rtk" && existsSync(join(this.bin, "rtk"))
        ? await this.#run(join(this.bin, "rtk"), RTK_UNINIT, env)
        : null;
      // A failed uninstall keeps the binary and its record, so the next sync tries again.
      if (error === null) {
        rmSync(join(this.bin, name), { force: true });
        delete installed[name];
        this.#writeInstalled(installed);
      }
      entries.push({ name, action: error ? "failed" : "removed", version: null, error });
    }

    for (const tool of wanted) {
      fence();
      try {
        entries.push(await this.#ensure(tool, installed, env, fence));
      } catch (err) {
        entries.push({ name: tool.name, action: "failed", version: null, error: err instanceof Error ? err.message : String(err) });
      }
    }

    const rtk = entries.find((entry) => entry.name === "rtk" && entry.error === null && entry.action !== "removed");
    if (rtk && existsSync(join(this.bin, "rtk"))) {
      fence();
      rtk.error = await this.#excludeFromRtk(env);
    }
    return report(entries, this.#leftovers(enabled, installed));
  }

  /** Latest release → this machine's asset → sha256 against GitHub's digest →
   *  unpack → atomic rename. Every failure throws with what failed. */
  async #ensure(tool: ManagedTool, installed: Installed, env: NodeJS.ProcessEnv, fence: () => void): Promise<ToolSyncEntry> {
    const api = `https://api.github.com/repos/${tool.repo}/releases/latest`;
    const { tag, assets } = parseRelease(JSON.parse(await this.#getText(api)), tool.repo);
    const wanted = assetFor(tool, tag, process.platform, process.arch);
    const target = join(this.bin, tool.name);
    const had = installed[tool.name];
    if (had?.tag === tag && existsSync(target)) return { name: tool.name, action: "current", version: tag, error: null };
    const asset = assets.find((a) => a.name === wanted);
    if (!asset) {
      throw new Error(`${tool.repo} ${tag} has no ${wanted} — it ships ${assets.map((a) => a.name).join(", ") || "nothing"}`);
    }
    if (!asset.sha256) throw new Error(`${tool.repo} ${tag}: GitHub gives no sha256 digest for ${wanted} — refusing to install an unverified binary`);

    mkdirSync(this.bin, { recursive: true });
    // Same root as bin/, so the install is a rename, never a half-written binary on PATH.
    const staging = mkdtempSync(join(this.#root, ".install-"));
    try {
      const bytes = await this.#getBytes(asset.url);
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== asset.sha256) throw new Error(`${wanted} checksum mismatch: expected ${asset.sha256}, got ${actual}`);
      const download = join(staging, wanted);
      writeFileSync(download, bytes);
      let executable = download;
      if (isTarball(wanted)) {
        const out = join(staging, "x");
        mkdirSync(out);
        // The system tar, which reads gzip and xz alike: unpacking does not earn an npm package (AGENTS.md 8).
        const untar = await this.#exec("tar", ["-xf", download, "-C", out], process.env);
        if (untar.code !== 0) throw new Error(failedRun(`tar on ${wanted}`, untar));
        executable = findFile(out, tool.name, wanted);
      }
      chmodSync(executable, 0o755);
      fence();
      renameSync(executable, target);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    installed[tool.name] = { tag, asset: wanted, sha256: asset.sha256 };
    this.#writeInstalled(installed);
    log.info(`installed ${tool.name} ${tag} into ${this.bin}`);
    // On every update, not only the first: a new rtk may write a new extension.
    const error = tool.name === "rtk" ? await this.#run(target, RTK_INIT, env) : null;
    return { name: tool.name, action: had ? "upgraded" : "installed", version: tag, error };
  }

  /** ubix and the files it kept under Pier's tools directory, from before Pier
   *  installed its tools itself; the binaries it put in bin/ stay where they are. */
  #retireUbix(): boolean {
    const paths = [join(this.bin, "ubix"), join(this.#root, "config"), join(this.#root, "state")].filter((p) => existsSync(p));
    for (const path of paths) rmSync(path, { recursive: true, force: true });
    if (paths.length) log.info(`removed ubix and its files: ${paths.join(", ")}`);
    return paths.length > 0;
  }

  /** What Pier no longer manages and still sees: a switch with no recipe (a
   *  custom tool of an older Pier) and a binary in bin/ nothing installed.
   *  Said on every sync, never deleted: it is on PATH and may be in use. */
  #leftovers(enabled: readonly string[], installed: Installed): string[] {
    // A switched-on tool's binary is its row's business, failed install or not.
    const known = new Set(["pier", ...Object.keys(installed), ...MANAGED.filter((t) => enabled.includes(t.name)).map((t) => t.name)]);
    const files = existsSync(this.bin)
      ? readdirSync(this.bin).filter((name) => !name.startsWith(".") && !known.has(name))
      : [];
    const switched = enabled.filter((name) => !MANAGED.some((tool) => tool.name === name));
    const only = `Pier installs only ${MANAGED.map((tool) => tool.name).join(", ")}`;
    return [...new Set([...files, ...switched])].sort().map((name) =>
      files.includes(name)
        ? `${name}: ${join(this.bin, name)} is not Pier's to update — ${only}; install it on your PATH yourself and delete this copy`
        : `${name}: switched on, but ${only} — install it on your PATH yourself; flipping any tool's switch in the Console forgets it`
    );
  }

  /** Never throws: a page that 500s says less than a row saying why its
   *  version is unknown (§5). */
  status(enabled: readonly string[]): CatalogEntry[] {
    const base = MANAGED.map((tool): CatalogEntry => ({
      name: tool.name,
      summary: tool.summary,
      enabled: enabled.includes(tool.name),
      binary: { repo: tool.repo, installed: false, version: null, path: null, error: null },
    }));
    let installed: Installed;
    try {
      installed = this.#readInstalled();
    } catch (err) {
      // A row drawn as "not installed" because a read failed is the lie §5 is about.
      const error = err instanceof Error ? err.message : String(err);
      return base.map((entry) => withBinary(entry, { error }));
    }
    return base.map((entry) => {
      const had = installed[entry.name];
      const path = join(this.bin, entry.name);
      if (!had) {
        if (!entry.enabled) return entry;
        const synced = this.#lastSync?.entries.find((e) => e.name === entry.name);
        // An older Pier's (ubix's) install works until the first sync records it.
        if (existsSync(path)) return withBinary(entry, { installed: true, path, error: synced?.error ?? null });
        return withBinary(entry, { error: synced?.error ?? "not installed — the last sync did not reach it" });
      }
      const present = existsSync(path);
      return withBinary(entry, {
        installed: present,
        version: had.tag,
        path,
        error: present ? null : `installed but missing on disk: ${path}`,
      });
    });
  }

  /** Hooks get Pier's agent dir: `pier tools sync` typed in a shell has no
   *  main.ts parent exporting PI_CODING_AGENT_DIR, and rtk would then write
   *  its extension into ~/.pi. */
  #env(): NodeJS.ProcessEnv {
    const agentDir = resolveAgentDir(process.env);
    if (process.env.PI_CODING_AGENT_DIR !== agentDir) {
      log.info(`PI_CODING_AGENT_DIR was ${process.env.PI_CODING_AGENT_DIR ?? "unset"} — rtk gets ${agentDir}`);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
    prependPath(env, this.bin);
    return env;
  }

  /** The failure as words, null when it exited 0. */
  async #run(file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string | null> {
    const result = await this.#exec(file, args, env);
    return result.code === 0 ? null : failedRun(`${file.split("/").pop() ?? file} ${args.join(" ")}`, result);
  }

  /** Every sync, not only on install: an upgrade or a hand edit may drop the
   *  entries. Proven by asking rtk, since it reads a config it cannot parse as
   *  none at all. */
  async #excludeFromRtk(env: NodeJS.ProcessEnv): Promise<string | null> {
    // Through a symlink, not over it: a dotfiles checkout keeps its link.
    let path = this.#rtkConfig;
    try {
      if (existsSync(path)) path = realpathSync(path);
      const before = existsSync(path) ? readFileSync(path, "utf8") : "";
      const after = mergeRtkExcludes(before, RTK_EXCLUDES);
      if (after !== before) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(`${path}.writing`, after);
        renameSync(`${path}.writing`, path);
        log.info(`added ${RTK_EXCLUDES.join(", ")} to rtk's exclude_commands in ${path}`);
      }
    } catch (err) {
      return `could not add ${RTK_EXCLUDES.join(", ")} to exclude_commands in ${path}: ${err instanceof Error ? err.message : String(err)}`;
    }
    const probe = await this.#exec(join(this.bin, "rtk"), ["rewrite", RTK_EXCLUDES[0] ?? ""], env);
    // Exit 1 is rtk's "no rewrite".
    if (probe.code === 1) return null;
    return `rtk still rewrites \`${RTK_EXCLUDES[0] ?? ""}\` (to \`${probe.stdout.trim()}\`, exit ${String(probe.code)})` +
      ` — the exclude_commands in ${path} did not take`;
  }

  async #getText(url: string): Promise<string> {
    return new TextDecoder().decode(await this.#getBytes(url, "application/vnd.github+json"));
  }

  async #getBytes(url: string, accept = "application/octet-stream"): Promise<Uint8Array> {
    const res = await this.#fetch(url, {
      // GitHub refuses an anonymous request with no user agent.
      headers: { "user-agent": "pier", accept },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`GET ${url} → ${String(res.status)} ${res.statusText}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/** The one regular file called `name` anywhere in an unpacked archive. */
function findFile(dir: string, name: string, archive: string): string {
  const found = (readdirSync(dir, { recursive: true }) as string[])
    .map((rel) => join(dir, rel))
    .filter((path) => path.split("/").pop() === name && lstatSync(path).isFile());
  if (found.length !== 1) {
    throw new Error(`${archive} holds ${String(found.length)} files called "${name}" — expected exactly one`);
  }
  return found[0] ?? "";
}

const withBinary = (entry: CatalogEntry, patch: Partial<CatalogBinary>): CatalogEntry =>
  ({ ...entry, binary: { ...entry.binary, ...patch } });

/** Never empty: an exit code with no words is not a report. */
const failedRun = (what: string, result: ExecResult): string =>
  `${what} exited ${String(result.code)}: ${result.stderr.trim().slice(0, 300) || "(no output)"}`;

/** One line per tool, failures included (§5), then the leftovers. */
function report(entries: ToolSyncEntry[], leftovers: readonly string[]): ToolSyncReport {
  const lines = entries.map((entry) =>
    entry.error
      ? `${entry.name}: FAILED — ${entry.error}`
      : `${entry.name}: ${entry.action}${entry.version ? ` ${entry.version}` : ""}`
  );
  return {
    entries,
    failed: entries.some((entry) => entry.error !== null),
    summary: [...(lines.length ? lines : ["no tools switched on"]), ...leftovers].join("\n"),
  };
}

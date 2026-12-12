import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "./db.js";
import { resolveAgentDir } from "./paths.js";
import {
  assetFor,
  coalescedSync,
  type Exec,
  type ExecResult,
  MANAGED,
  ManagedTools,
  mergeRtkExcludes,
  parseRelease,
  type SyncAttempt,
  SyncLock,
  RTK_EXCLUDES,
  writePierShim,
} from "./tools.js";

describe("the recipes", () => {
  it("name an asset for every machine Pier runs on, the tag where the project puts it in", () => {
    for (const t of MANAGED) {
      for (const [platform, arch] of [["linux", "x64"], ["linux", "arm64"], ["darwin", "x64"], ["darwin", "arm64"]]) {
        expect(assetFor(t, "v9", platform ?? "", arch ?? "")).not.toContain("{tag}");
      }
    }
    expect(assetFor(MANAGED.find((t) => t.name === "rg")!, "15.1.0", "linux", "x64")).toBe("ripgrep-15.1.0-x86_64-unknown-linux-musl.tar.gz");
    expect(assetFor(MANAGED.find((t) => t.name === "jq")!, "jq-1.8.1", "darwin", "arm64")).toBe("jq-macos-arm64");
  });

  it("say so rather than guessing where there is no build", () => {
    expect(() => assetFor(MANAGED[0]!, "v1", "win32", "x64")).toThrow(/rtk-ai\/rtk ships no build Pier knows for win32\/x64/);
  });
});

describe("a GitHub release", () => {
  it("reads the tag, the assets and GitHub's sha256 of each", () => {
    const digest = "A".repeat(64);
    expect(parseRelease({
      tag_name: "v1",
      assets: [
        { name: "a.tar.gz", browser_download_url: "https://x/a", digest: `sha256:${digest}` },
        { name: "b", browser_download_url: "https://x/b", digest: null },
        { name: "", browser_download_url: "https://x/c" },
      ],
    }, "o/r")).toEqual({
      tag: "v1",
      assets: [{ name: "a.tar.gz", url: "https://x/a", sha256: digest.toLowerCase() }, { name: "b", url: "https://x/b", sha256: null }],
    });
  });

  it("refuses a document it does not understand instead of reporting no assets", () => {
    expect(() => parseRelease({ message: "Not Found" }, "o/r")).toThrow(/latest o\/r release has no tag or assets/);
  });
});

describe("rtk's exclude_commands", () => {
  const want = ["npm run lint", "pnpm lint"];

  it("adds a hooks table, or the key to one, and leaves the rest as written", () => {
    expect(mergeRtkExcludes("", want)).toBe(`[hooks]\nexclude_commands = ["npm run lint", "pnpm lint"]\n`);
    expect(mergeRtkExcludes("[a]\nx = 1", want)).toBe(`[a]\nx = 1\n\n[hooks]\nexclude_commands = ["npm run lint", "pnpm lint"]\n`);
    expect(mergeRtkExcludes("[hooks] # mine\ntransparent_prefixes = []\n[tee]\n", want)).toBe(
      `[hooks] # mine\nexclude_commands = ["npm run lint", "pnpm lint"]\ntransparent_prefixes = []\n[tee]\n`,
    );
  });

  it("appends only what is missing, inside the operator's own array", () => {
    expect(mergeRtkExcludes(`[hooks]\nexclude_commands = []\n`, want)).toBe(`[hooks]\nexclude_commands = ["npm run lint", "pnpm lint"]\n`);
    expect(mergeRtkExcludes(`[hooks]\nexclude_commands = ["curl", 'pnpm lint'] # keep\n[tee]\n`, want)).toBe(
      `[hooks]\nexclude_commands = ["curl", 'pnpm lint', "npm run lint"] # keep\n[tee]\n`,
    );
    const multiline = `[hooks]\nexclude_commands = [\n  "curl", # why [not]\n  "gh",\n]\n`;
    expect(mergeRtkExcludes(multiline, want)).toBe(`[hooks]\nexclude_commands = [\n  "curl", # why [not]\n  "gh",\n"npm run lint", "pnpm lint"]\n`);
    const done = `[hooks]\nexclude_commands = ["pnpm lint", "npm run lint"]\n`;
    expect(mergeRtkExcludes(done, want)).toBe(done);
  });

  it("refuses a shape it cannot edit rather than guessing", () => {
    for (const toml of [
      `[hooks]\nexclude_commands = "curl"\n`,
      `[hooks]\nexclude_commands = [["curl"]]\n`,
      `[hooks]\nexclude_commands = ["curl"\n`,
      `hooks.exclude_commands = ["curl"]\n`,
      `hooks = { exclude_commands = [] }\n`,
    ]) {
      expect(() => mergeRtkExcludes(toml, want)).toThrow();
    }
  });
});

describe("the pier shim", () => {
  it("execs this process's own cli with the same node and loader flags", () => {
    const bin = mkdtempSync(join(tmpdir(), "pier-shim-"));
    const path = writePierShim(bin, {
      execPath: "/opt/node/bin/node",
      execArgv: ["--import", "file:///repo/node_modules/tsx/dist/loader.mjs"],
    }, "/repo/src/cli.ts");
    expect(path).toBe(join(bin, "pier"));
    expect(readFileSync(path, "utf8")).toBe(
      "#!/bin/sh\nexport PIER_SESSION_ID=\"${PIER_SESSION_ID:-$PI_SESSION_ID}\"\n" +
        "exec '/opt/node/bin/node' '--import' 'file:///repo/node_modules/tsx/dist/loader.mjs' '/repo/src/cli.ts' \"$@\"\n",
    );
    expect(statSync(path).mode & 0o111).toBe(0o111);
  });

  it("places the cli beside this module, whichever entry point the process came in through", () => {
    // `pier serve` enters through cli.*, so argv[1] cannot say where main is.
    const bin = mkdtempSync(join(tmpdir(), "pier-shim-"));
    const path = writePierShim(bin, { execPath: "/usr/bin/node", execArgv: [] });
    expect(readFileSync(path, "utf8")).toContain(`\nexec '/usr/bin/node' '${fileURLToPath(new URL("./cli.ts", import.meta.url))}' "$@"\n`);
  });

  it("hands the cli the harness's session as PIER_SESSION_ID, an explicit one winning", () => {
    const bin = mkdtempSync(join(tmpdir(), "pier-shim-"));
    // A cli that prints the one variable the shim is there to set.
    const path = writePierShim(bin, { execPath: "/bin/sh", execArgv: ["-c", 'echo "$PIER_SESSION_ID"'] }, "sh");
    const see = (env: Record<string, string>): string =>
      execFileSync("sh", [path], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" }).trim();
    expect(see({ PI_SESSION_ID: "x" })).toBe("x");
    expect(see({ PI_SESSION_ID: "x", PIER_SESSION_ID: "mine" })).toBe("mine");
    expect(see({})).toBe("");
  });
});

// --- the operation surface, with both seams replaced -------------------------

interface Call {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

const tool = (name: string) => MANAGED.find((t) => t.name === name)!;
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The release asset `name` ships at `tag`, built for real: a tarball with the
 *  executable one directory down, as ripgrep's is, or the bare binary. */
const assets = new Map<string, { asset: string; bytes: Uint8Array }>();

/** Built once per (name, tag): tar records mtimes, so a second build in another
 *  second would not match the digest the first one's release claimed. */
function assetBytes(name: string, tag: string): { asset: string; bytes: Uint8Array } {
  const key = `${name}@${tag}`;
  const built = assets.get(key) ?? buildAsset(name, tag);
  assets.set(key, built);
  return built;
}

function buildAsset(name: string, tag: string): { asset: string; bytes: Uint8Array } {
  const asset = assetFor(tool(name), tag, process.platform, process.arch);
  const script = Buffer.from(`#!/bin/sh\necho ${name} ${tag}\n`);
  if (!/\.tar\.(gz|xz)$/.test(asset)) return { asset, bytes: script };
  const dir = mkdtempSync(join(tmpdir(), "pier-asset-"));
  mkdirSync(join(dir, "pkg", "doc"), { recursive: true });
  writeFileSync(join(dir, "pkg", name), script);
  writeFileSync(join(dir, "pkg", "doc", "README.md"), "docs\n");
  execFileSync("tar", ["-caf", join(dir, asset), "-C", dir, "pkg"]);
  const bytes = readFileSync(join(dir, asset));
  rmSync(dir, { recursive: true, force: true });
  return { asset, bytes };
}

/** A GitHub that answers for the tags in `releases`; `digest` rewrites what it
 *  claims an asset's sha256 is. */
function github(
  releases: Record<string, string>,
  digest: (name: string, real: string) => string | null = (_name, real) => `sha256:${real}`,
) {
  const urls: string[] = [];
  const fetcher = ((input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    for (const [name, tag] of Object.entries(releases)) {
      const { asset, bytes } = assetBytes(name, tag);
      if (url === `https://api.github.com/repos/${tool(name).repo}/releases/latest`) {
        const claimed = digest(name, sha(bytes));
        return Promise.resolve(Response.json({
          tag_name: tag,
          assets: [
            { name: "checksums.txt", browser_download_url: "https://dl.test/checksums.txt", digest: null },
            { name: asset, browser_download_url: `https://dl.test/${name}/${asset}`, ...(claimed ? { digest: claimed } : {}) },
          ],
        }));
      }
      if (url === `https://dl.test/${name}/${asset}`) return Promise.resolve(new Response(new Uint8Array(bytes)));
    }
    return Promise.resolve(new Response("not found", { status: 404, statusText: "Not Found" }));
  }) as typeof fetch;
  return { fetcher, urls };
}

/** A machine with its own tools directory and database; tar is the real one,
 *  rtk a stand-in that answers `answer` or succeeds. */
function rig(options: { fetch?: typeof fetch; answer?: (call: Call) => ExecResult | undefined } = {}) {
  /** Swapped by `serve`: a later release on the same machine. */
  let network = options.fetch ?? (() => Promise.reject(new Error("the network is not open in tests")));
  const root = mkdtempSync(join(tmpdir(), "pier-tools-"));
  const calls: Call[] = [];
  const exec: Exec = (file, args, env) => {
    if (file === "tar") {
      execFileSync("tar", [...args]);
      return Promise.resolve(ok(""));
    }
    const call = { file, args: [...args], env };
    calls.push(call);
    const answer = options.answer?.(call);
    if (answer) return Promise.resolve(answer);
    // rtk's "no rewrite": the exclusions took.
    if (args[0] === "rewrite") return Promise.resolve({ code: 1, stdout: "", stderr: "" });
    return Promise.resolve(ok(""));
  };
  // Its own database, like its own directory: one lock per machine, and a test
  // is a machine of its own.
  const db = openDb(":memory:");
  const rtkConfig = join(root, "rtk-home", "rtk", "config.toml");
  return {
    root,
    calls,
    db,
    rtkConfig,
    tools: new ManagedTools({
      root,
      exec,
      rtkConfig,
      db: () => db,
      fetch: (...args) => network(...args),
    }),
    serve: (next: typeof fetch): void => {
      network = next;
    },
    installed: (): Record<string, { tag: string }> => JSON.parse(readFileSync(join(root, "installed.json"), "utf8")) as Record<string, { tag: string }>,
    /** Every rtk command line, in order — the assertions below are about order. */
    lines: () => calls.map((c) => `${c.file.split("/").pop() ?? ""} ${c.args.join(" ")}`),
  };
}

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });

/** The switched-on set a sync reads when its turn comes. */
const on = (...tools: string[]) => () => ({ tools });

describe("ManagedTools.sync", () => {
  it("does nothing at all when nothing is on and nothing is installed", async () => {
    const root = mkdtempSync(join(tmpdir(), "pier-tools-empty-"));
    const tools = new ManagedTools({
      root,
      db: () => openDb(":memory:"),
      exec: () => Promise.reject(new Error("nothing may be spawned")),
      fetch: () => Promise.reject(new Error("nothing may be fetched")),
    });
    expect(await tools.sync(on())).toEqual({ entries: [], failed: false, summary: "no tools switched on" });
  });

  it("installs the executable out of this machine's asset, verified and recorded", async () => {
    const gh = github({ rg: "15.1.0", jq: "jq-1.8.1" });
    const r = rig({ fetch: gh.fetcher });
    const report = await r.tools.sync(on("rg", "jq"));
    expect(report).toMatchObject({ failed: false, summary: "rg: installed 15.1.0\njq: installed jq-1.8.1" });
    // Unpacked and searched for by name, a directory down; a bare asset is the binary itself.
    expect(execFileSync(join(r.root, "bin", "rg"), { encoding: "utf8" })).toBe("rg 15.1.0\n");
    expect(execFileSync(join(r.root, "bin", "jq"), { encoding: "utf8" })).toBe("jq jq-1.8.1\n");
    expect(r.installed()).toMatchObject({ rg: { tag: "15.1.0" }, jq: { tag: "jq-1.8.1" } });
    // Nothing of the archive but the executable, and no staging, is left behind.
    expect(readdirSync(join(r.root, "bin")).sort()).toEqual(["jq", "rg"]);
    expect(readdirSync(r.root).sort()).toEqual(["bin", "installed.json"]);
  });

  it("leaves a current tool alone, upgrades one behind, and removes one switched off", async () => {
    const r = rig({ fetch: github({ rg: "15.1.0", fd: "v10.3.0" }).fetcher });
    await r.tools.sync(on("rg", "fd"));
    const gh = github({ rg: "15.1.0", fd: "v10.4.0" });
    r.serve(gh.fetcher);
    const again = await r.tools.sync(on("rg", "fd"));
    expect(again.summary).toBe("rg: current 15.1.0\nfd: upgraded v10.4.0");
    expect(gh.urls.filter((url) => url.startsWith("https://dl.test/"))).toEqual([
      `https://dl.test/fd/${assetFor(tool("fd"), "v10.4.0", process.platform, process.arch)}`,
    ]);
    expect(execFileSync(join(r.root, "bin", "fd"), { encoding: "utf8" })).toBe("fd v10.4.0\n");

    const off = await r.tools.sync(on("rg"));
    expect(off.summary).toBe("fd: removed\nrg: current 15.1.0");
    expect(existsSync(join(r.root, "bin", "fd"))).toBe(false);
    expect(Object.keys(r.installed())).toEqual(["rg"]);
  });

  it("refuses an asset whose digest does not match, or that has none, and installs nothing", async () => {
    const r = rig({
      fetch: github({ rg: "15.1.0", fd: "v10.3.0" }, (name, real) => (name === "rg" ? `sha256:${"0".repeat(64)}` : name === "fd" ? null : real))
        .fetcher,
    });
    const report = await r.tools.sync(on("rg", "fd"));
    expect(report.failed).toBe(true);
    expect(report.summary).toMatch(/^rg: FAILED — .* checksum mismatch: expected 0{64}, got [0-9a-f]{64}\n/);
    expect(report.summary).toMatch(/fd: FAILED — sharkdp\/fd v10.3.0: GitHub gives no sha256 digest .* refusing/);
    expect(existsSync(join(r.root, "bin", "rg"))).toBe(false);
    expect(existsSync(join(r.root, "installed.json"))).toBe(false);
  });

  it("says what it looked for when the release does not ship it, and keeps going", async () => {
    const gh = github({ fd: "v10.3.0" });
    const fetcher = ((input: string | URL | Request) =>
      String(input).includes("BurntSushi")
        ? Promise.resolve(Response.json({ tag_name: "15.1.0", assets: [{ name: "rg.deb", browser_download_url: "https://dl.test/rg.deb" }] }))
        : gh.fetcher(input)) as typeof fetch;
    const report = await rig({ fetch: fetcher }).tools.sync(on("rg", "fd"));
    expect(report.summary).toBe(
      `rg: FAILED — BurntSushi/ripgrep 15.1.0 has no ${assetFor(tool("rg"), "15.1.0", process.platform, process.arch)} — it ships rg.deb\n` +
        "fd: installed v10.3.0",
    );
  });

  it("runs rtk's Pi init on every install and its uninstall before removing it, with Pier's agent dir", async () => {
    const r = rig({ fetch: github({ rtk: "v1.3.0" }).fetcher });
    expect((await r.tools.sync(on("rtk"))).summary).toBe("rtk: installed v1.3.0");
    const off = await new ManagedTools({ root: r.root, db: () => r.db, rtkConfig: r.rtkConfig, exec: (file, args, env) => {
      r.calls.push({ file, args: [...args], env });
      return Promise.resolve(ok(""));
    } }).sync(on());
    expect(off.summary).toBe("rtk: removed");
    expect(r.lines()).toEqual([
      "rtk init -g --agent pi --auto-patch",
      "rtk rewrite npm run lint",
      "rtk init --uninstall --agent pi --global --auto-patch",
    ]);
    // A shell's `pier tools sync` has no main.ts parent exporting it, and rtk would write into ~/.pi.
    expect(r.calls[0]?.env.PI_CODING_AGENT_DIR).toBe(resolveAgentDir(process.env));
    expect(existsSync(join(r.root, "bin", "rtk"))).toBe(false);
  });

  it("keeps rtk installed when its uninstall fails, and fails its row when its init does", async () => {
    const refuse = (verb: string) => (call: Call): ExecResult | undefined =>
      call.args.includes(verb) || (verb === "-g" && call.args[1] === "-g") ? { code: 3, stdout: "", stderr: "unknown agent: pi" } : undefined;
    const r = rig({ fetch: github({ rtk: "v1.3.0" }).fetcher, answer: refuse("-g") });
    const report = await r.tools.sync(on("rtk"));
    expect(report.failed).toBe(true);
    expect(report.summary).toBe("rtk: FAILED — rtk init -g --agent pi --auto-patch exited 3: unknown agent: pi");

    const kept = rig({ fetch: github({ rtk: "v1.3.0" }).fetcher, answer: refuse("--uninstall") });
    await kept.tools.sync(on("rtk"));
    const off = await kept.tools.sync(on());
    expect(off.summary).toMatch(/^rtk: FAILED — rtk init --uninstall .* exited 3/);
    expect(existsSync(join(kept.root, "bin", "rtk"))).toBe(true);
    expect(Object.keys(kept.installed())).toEqual(["rtk"]);
  });

  it("adds rtk's exclusions to the operator's rtk config, once, and proves them with rtk", async () => {
    const r = rig({ fetch: github({ rtk: "v1.3.0" }).fetcher });
    mkdirSync(join(r.rtkConfig, ".."), { recursive: true });
    writeFileSync(r.rtkConfig, "# mine\n[display]\ncolors = true\n");
    expect((await r.tools.sync(on("rtk"))).failed).toBe(false);
    const merged = readFileSync(r.rtkConfig, "utf8");
    expect(merged).toBe(`# mine\n[display]\ncolors = true\n\n[hooks]\nexclude_commands = [${RTK_EXCLUDES.map((c) => JSON.stringify(c)).join(", ")}]\n`);
    const mtime = statSync(r.rtkConfig).mtimeMs;
    await r.tools.sync(on("rtk"));
    expect(readFileSync(r.rtkConfig, "utf8")).toBe(merged);
    expect(statSync(r.rtkConfig).mtimeMs).toBe(mtime);
    // Probed against Pier's own rtk.
    const probe = r.calls.find((c) => c.args[0] === "rewrite");
    expect(probe?.file).toBe(join(r.root, "bin", "rtk"));
  });

  it("edits the file an rtk config symlink points at, and keeps the link", async () => {
    const r = rig({ fetch: github({ rtk: "v1.3.0" }).fetcher });
    const target = join(r.root, "dotfiles-rtk.toml");
    writeFileSync(target, "");
    mkdirSync(join(r.rtkConfig, ".."), { recursive: true });
    symlinkSync(target, r.rtkConfig);
    expect((await r.tools.sync(on("rtk"))).failed).toBe(false);
    expect(lstatSync(r.rtkConfig).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toContain(`exclude_commands = ["npm run lint"`);
  });

  it("fails rtk's row when rtk still rewrites the lint script, or its config cannot be edited", async () => {
    const still = rig({
      fetch: github({ rtk: "v1.3.0" }).fetcher,
      answer: (call) => (call.args[0] === "rewrite" ? { code: 3, stdout: "rtk lint\n", stderr: "" } : undefined),
    });
    const report = await still.tools.sync(on("rtk"));
    expect(report.failed).toBe(true);
    expect(report.summary).toMatch(/^rtk: FAILED — rtk still rewrites `npm run lint` \(to `rtk lint`, exit 3\)/);

    const odd = rig({ fetch: github({ rtk: "v1.3.0" }).fetcher });
    mkdirSync(join(odd.rtkConfig, ".."), { recursive: true });
    writeFileSync(odd.rtkConfig, "[hooks]\nexclude_commands = \"curl\"\n");
    const refused = await odd.tools.sync(on("rtk"));
    expect(refused.summary).toMatch(/could not add .* not an array of strings/);
    expect(readFileSync(odd.rtkConfig, "utf8")).toBe("[hooks]\nexclude_commands = \"curl\"\n");
    expect(odd.lines()).not.toContain("rtk rewrite npm run lint");
  });

  it("retires ubix, and names what it left that Pier no longer manages without deleting it", async () => {
    // An instance that ran the ubix-backed Pier: ubix, its config and state,
    // the managed rg it installed and a custom tool, still switched on.
    const r = rig({ fetch: github({ rg: "15.1.0" }).fetcher });
    mkdirSync(join(r.root, "bin"));
    mkdirSync(join(r.root, "config"));
    mkdirSync(join(r.root, "state"));
    for (const name of ["ubix", "rg", "eza", "pier"]) writeFileSync(join(r.root, "bin", name), "#!/bin/sh\n");
    const report = await r.tools.sync(on("rg", "eza", "uv"));
    expect(report.failed).toBe(false);
    const bin = join(r.root, "bin");
    expect(report.summary).toBe([
      "ubix: removed",
      "rg: installed 15.1.0",
      `eza: ${join(bin, "eza")} is not Pier's to update — Pier installs only rtk, rg, fd, wt, jq; install it on your PATH yourself and delete this copy`,
      "uv: switched on, but Pier installs only rtk, rg, fd, wt, jq — install it on your PATH yourself; flipping any tool's switch in the Console forgets it",
    ].join("\n"));
    expect(readdirSync(bin).sort()).toEqual(["eza", "pier", "rg"]);
    expect(existsSync(join(r.root, "config")) || existsSync(join(r.root, "state"))).toBe(false);
  });

  it("removes what ubix installed of its own tools once switched off, rtk's uninstall first", async () => {
    const r = rig();
    mkdirSync(join(r.root, "bin"));
    for (const name of ["ubix", "rtk", "fd"]) writeFileSync(join(r.root, "bin", name), "#!/bin/sh\n");
    const report = await r.tools.sync(on());
    expect(report.summary).toBe("ubix: removed\nrtk: removed\nfd: removed");
    expect(r.lines()).toEqual(["rtk init --uninstall --agent pi --global --auto-patch"]);
    expect(readdirSync(join(r.root, "bin"))).toEqual([]);
  });
});

describe("two syncs at once", () => {
  it("serializes them across processes, so neither installs under the other", async () => {
    const root = mkdtempSync(join(tmpdir(), "pier-tools-lock-"));
    const gh = github({ rg: "15.1.0", fd: "v10.3.0" });
    /** The repos asked about, in order. */
    const seen: string[] = [];
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const fetcher = ((input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/")) seen.push(url.split("/")[5] ?? "");
      // The first sync's first request stays in flight until the test lets it go.
      return seen.length === 1 && url.startsWith("https://api.github.com/")
        ? held.then(() => gh.fetcher(input))
        : gh.fetcher(input);
    }) as typeof fetch;
    const exec: Exec = (file, args) => {
      if (file === "tar") execFileSync("tar", [...args]);
      return Promise.resolve(ok(""));
    };
    // Two instances on one machine: separate connections to one database, which
    // is what two processes have.
    const dbPath = join(root, "pier.db");
    const options = { root, exec, fetch: fetcher };
    // Both syncs and the lock they contend for live in this process, so the
    // clock is one this test owns: "the second one did not run yet" is then a
    // fact about elapsed lock polls, not about how loaded the machine is.
    vi.useFakeTimers();
    try {
      const first = new ManagedTools({ ...options, db: () => openDb(dbPath) }).sync(on("rg"));
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      const second = new ManagedTools({ ...options, db: () => openDb(dbPath) }).sync(on("fd"));

      // Long enough that an unserialized second sync would have asked by now.
      await vi.advanceTimersByTimeAsync(600);
      expect(seen).toEqual(["ripgrep"]);

      release();
      // Past the waiter's next poll of the row the first run just gave up.
      await vi.advanceTimersByTimeAsync(600);
      const [one, two] = await Promise.all([first, second]);
      expect(one.summary).toBe("rg: installed 15.1.0");
      // The second converges on its own set, which drops the first one's rg.
      expect(two.summary).toBe("rg: removed\nfd: installed v10.3.0");
      expect(seen).toEqual(["ripgrep", "fd"]);
      // Nothing left holding it.
      expect(openDb(dbPath).prepare("SELECT count(*) AS n FROM tools_sync_lock").get()).toEqual({ n: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The lock itself, against real processes.
 *
 * It is in the database rather than in a lock file because a file protocol has
 * to invent mutual exclusion badly: the version this replaced declared a live
 * 30-minute install dead at 20, trusted a pid a dead holder's number could be
 * reused for, let two waiters each unlink what the other had just created, and
 * let a finished holder delete its successor's lock — the last of which is
 * why every write to the row matches on the token that wrote it.
 */
describe("the sync lock", () => {
  const tsx = import.meta.resolve("tsx");
  const toolsUrl = new URL("./tools.ts", import.meta.url).href;
  const dbUrl = new URL("./db.ts", import.meta.url).href;

  /** A rig with a database on disk and a log every party appends to. */
  function machine() {
    const dir = mkdtempSync(join(tmpdir(), "pier-lock-"));
    const dbPath = join(dir, "pier.db");
    const log = join(dir, "turns.log");
    writeFileSync(log, "");
    const mark = (what: string, who: string): void => {
      writeFileSync(log, `${readFileSync(log, "utf8")}${what} ${who} ${String(Date.now())}\n`);
    };
    return {
      dir,
      dbPath,
      log,
      mark,
      db: () => openDb(dbPath),
      /** in/out pairs, in the order they were written. */
      turns: (): { what: string; who: string }[] =>
        readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => {
          const [what = "", who = ""] = line.split(" ");
          return { what, who };
        }),
      /** One node process that takes the lock, says so, holds, and lets go.
       *  `holdMs: 0` means "hold it until killed". */
      child: (who: string, holdMs: number) =>
        spawn(process.execPath, [
          "--import",
          tsx,
          "--input-type=module",
          "-e",
          `
          import { appendFileSync } from "node:fs";
          import { SyncLock } from ${JSON.stringify(toolsUrl)};
          import { openDb } from ${JSON.stringify(dbUrl)};
          const mark = (what) => appendFileSync(process.env.LOCK_LOG, what + " " + process.env.WHO + " " + Date.now() + "\\n");
          const hold = Number(process.env.HOLD_MS);
          await new SyncLock(openDb(process.env.LOCK_DB), { heartbeatMs: 50, staleMs: 3_000, pollMs: 20 })
            .run(async () => {
              mark("in");
              await new Promise((resolve) => setTimeout(resolve, hold || 60_000));
              mark("out");
            });
          `,
        ], {
          env: { ...process.env, PIER_LOG: "silent", LOCK_DB: dbPath, LOCK_LOG: log, WHO: who, HOLD_MS: String(holdMs) },
          stdio: ["ignore", "ignore", "pipe"],
        }),
      /** The stepper's starting gun. */
      go: join(dir, "go"),
      /** A holder that works in fenced steps, the way a sync does: it asks the
       *  lock whether it is still the holder before each one. It does no step
       *  before `go` exists, so the pause that stages a takeover cannot arrive
       *  a step too late on a loaded machine. */
      stepper: (who: string) =>
        spawn(process.execPath, [
          "--import",
          tsx,
          "--input-type=module",
          "-e",
          `
          import { appendFileSync, existsSync } from "node:fs";
          import { SyncLock } from ${JSON.stringify(toolsUrl)};
          import { openDb } from ${JSON.stringify(dbUrl)};
          const mark = (what) => appendFileSync(process.env.LOCK_LOG, what + " " + process.env.WHO + " " + Date.now() + "\\n");
          await new SyncLock(openDb(process.env.LOCK_DB), { heartbeatMs: 50, staleMs: 3_000, pollMs: 20 })
            .run(async (fence) => {
              mark("in");
              while (!existsSync(process.env.GO_FILE)) await new Promise((resolve) => setTimeout(resolve, 10));
              for (const step of ["one", "two", "three"]) {
                fence();
                mark(step);
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
              mark("out");
            });
          `,
        ], {
          env: { ...process.env, PIER_LOG: "silent", LOCK_DB: dbPath, LOCK_LOG: log, WHO: who, GO_FILE: join(dir, "go") },
          stdio: ["ignore", "ignore", "pipe"],
        }),
    };
  }

  /** Wait for a line the child writes, so nothing here sleeps on a guess. */
  const until = async (test: () => boolean, ms = 5000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!test()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the lock test to get somewhere");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  /** Nobody was inside while somebody else was. */
  const neverOverlapped = (turns: { what: string; who: string }[]): boolean => {
    let inside: string | null = null;
    for (const turn of turns) {
      if (turn.what === "in") {
        if (inside) return false;
        inside = turn.who;
      } else inside = null;
    }
    return true;
  };

  it("makes two processes take turns", async () => {
    const m = machine();
    const a = m.child("a", 400);
    const b = m.child("b", 400);
    const codes = await Promise.all([a, b].map((child) =>
      new Promise<number | null>((resolve) => child.once("close", resolve))
    ));
    expect(codes).toEqual([0, 0]);
    const turns = m.turns();
    expect(turns).toHaveLength(4);
    expect(neverOverlapped(turns)).toBe(true);
    expect(new Set(turns.map((t) => t.who))).toEqual(new Set(["a", "b"]));
  });

  it("takes over from a holder that died, without ever trusting a pid", async () => {
    // A killed holder writes no release. Identity is a random token, so the
    // number the operating system hands the *next* process cannot make a dead
    // holder look alive: what says it is alive is the heartbeat, nothing else.
    const m = machine();
    const dead = m.child("dead", 0);
    await until(() => m.turns().some((t) => t.what === "in"));
    dead.kill("SIGKILL"); // a pid this test started, and only that one
    await new Promise((resolve) => dead.once("close", resolve));
    // Read after it is gone: this is its last heartbeat, and staleness is
    // measured from that beat — not from when this test got around to asking,
    // which under load is an unknown amount of the window already spent.
    const before = m.db().prepare("SELECT token, heartbeat_at FROM tools_sync_lock").get() as {
      token: string;
      heartbeat_at: number;
    };

    const mine = new SyncLock(m.db(), { heartbeatMs: 50, staleMs: 400, pollMs: 20 });
    await mine.run(async () => {
      // Only once the dead holder's heartbeat aged out — never on the strength
      // of "its process is gone", which no other machine can even ask.
      expect(Date.now() - before.heartbeat_at).toBeGreaterThanOrEqual(400);
      const now = m.db().prepare("SELECT token FROM tools_sync_lock").get() as { token: string };
      expect(now.token).not.toBe(before.token);
    });
    expect(m.db().prepare("SELECT count(*) AS n FROM tools_sync_lock").get()).toEqual({ n: 0 });
  });

  it("keeps the lock through work that outlives the stale window", async () => {
    // The hole this closes: a legitimate 30-minute install was declared stale
    // at 20 minutes and stolen. Staleness is heartbeat age, not runtime, so a
    // holder that keeps beating keeps its lock however long the work takes.
    const m = machine();
    const timing = { heartbeatMs: 20, staleMs: 300, pollMs: 10 };
    const order: string[] = [];
    // Holder, waiter and the staleness judgement are all in this process, so a
    // clock this test drives makes "three stale windows" exact and instant.
    vi.useFakeTimers();
    try {
      const long = new SyncLock(m.db(), timing).run(async () => {
        order.push("long in");
        await new Promise((resolve) => setTimeout(resolve, 900)); // three stale windows
        order.push("long out");
      });
      expect(order).toEqual(["long in"]); // acquired on the first try, no poll to wait for
      const waiter = new SyncLock(m.db(), timing).run(async () => order.push("waiter in"));
      await vi.advanceTimersByTimeAsync(1_000);
      await long;
      await waiter;
      expect(order).toEqual(["long in", "long out", "waiter in"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets exactly one of two waiters in at a time, and never deletes the other's row", async () => {
    // Both holes at once: two waiters that each unlink what the other created,
    // and an old holder whose cleanup takes its successor's lock with it.
    const m = machine();
    const timing = { heartbeatMs: 20, staleMs: 1_000, pollMs: 5 };
    const hold = async (who: string): Promise<void> => {
      await new SyncLock(m.db(), timing).run(async () => {
        m.mark("in", who);
        await new Promise((resolve) => setTimeout(resolve, 120));
        m.mark("out", who);
      });
    };
    vi.useFakeTimers();
    try {
      const first = hold("first");
      expect(m.turns()).toHaveLength(1); // acquired on the first try, no poll to wait for
      const all = Promise.all([first, hold("second"), hold("third")]);
      await vi.advanceTimersByTimeAsync(1_000);
      await all;
    } finally {
      vi.useRealTimers();
    }
    const turns = m.turns();
    expect(turns).toHaveLength(6);
    expect(neverOverlapped(turns)).toBe(true);
    expect(m.db().prepare("SELECT count(*) AS n FROM tools_sync_lock").get()).toEqual({ n: 0 });
  });

  it("stops a holder that was taken over while it could not notice", async () => {
    // The hole a heartbeat cannot close: SIGSTOP long enough to look dead,
    // taken over, SIGCONT — and the old holder carried on writing next to the
    // new one. A heartbeat cannot prove a holder is dead, so the holder does
    // not get to assume it is still the holder: it asks the row before every
    // step. What it can still have done is bounded by one step — the one whose
    // fence had already passed when the takeover happened.
    const m = machine();
    const child = m.stepper("stopped");
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    await until(() => m.turns().some((t) => t.what === "in"));
    child.kill("SIGSTOP"); // a pid this test started — paused, so it beats no more

    let held = false;
    let woken = (): void => {};
    const ran = new Promise<void>((resolve) => (woken = resolve));
    const taker = new SyncLock(m.db(), { heartbeatMs: 20, staleMs: 200, pollMs: 10 }).run(async () => {
      held = true;
      m.mark("in", "taker");
      // Hold until the woken holder has had its turn and exited: the fact this
      // test is about, rather than a duration hoped to outlast it.
      await ran;
      m.mark("out", "taker");
    });
    await until(() => held);
    writeFileSync(m.go, ""); // its first step is now unblocked — and fenced
    child.kill("SIGCONT");
    const code = await new Promise((resolve) => child.once("close", resolve));
    woken();
    await taker;

    // It failed, and it said why — an outcome, not a line in a log under work
    // that carried on.
    expect(code).not.toBe(0);
    expect(stderr).toContain("lost its lock");
    // And it did nothing after the takeover: no step of its own follows the
    // taker's own "in".
    const turns = m.turns();
    const after = turns.slice(turns.findIndex((t) => t.who === "taker"));
    expect(after.some((t) => t.who === "stopped")).toBe(false);
    expect(turns.filter((t) => t.who === "stopped")).toEqual([{ what: "in", who: "stopped" }]);
  });
});

describe("ManagedTools.status", () => {
  it("has no error and no versions before anything is installed", () => {
    const root = mkdtempSync(join(tmpdir(), "pier-tools-status-"));
    const entries = new ManagedTools({ root }).status(["rg"]);
    expect(entries.map((e) => e.name)).toEqual(MANAGED.map((t) => t.name));
    expect(entries[0]).toEqual({
      name: "rtk",
      summary: expect.any(String),
      enabled: false,
      binary: { repo: "rtk-ai/rtk", installed: false, version: null, path: null, error: null },
    });
  });

  it("shows what is installed, and a recorded tool the disk lost as broken, not ready", async () => {
    const r = rig({ fetch: github({ rg: "15.1.0", fd: "v10.3.0" }).fetcher });
    await r.tools.sync(on("rg", "fd"));
    rmSync(join(r.root, "bin", "fd"));
    const rows = r.tools.status(["rg", "fd"]);
    expect(rows.find((e) => e.name === "rg")?.binary).toEqual({
      repo: "BurntSushi/ripgrep", installed: true, version: "15.1.0", path: join(r.root, "bin", "rg"), error: null,
    });
    expect(rows.find((e) => e.name === "fd")?.binary).toMatchObject({
      installed: false,
      error: `installed but missing on disk: ${join(r.root, "bin", "fd")}`,
    });
  });

  it("names why a switched-on tool is absent from the last sync's report", async () => {
    const r = rig({ fetch: () => Promise.resolve(new Response("rate limited", { status: 403, statusText: "Forbidden" })) });
    expect(r.tools.status(["rtk"]).find((e) => e.name === "rtk")?.binary.error)
      .toBe("not installed — the last sync did not reach it");
    await r.tools.sync(on("rtk"));
    const after = r.tools.status(["rtk"]);
    expect(after.find((e) => e.name === "rtk")?.binary).toMatchObject({
      installed: false,
      error: "GET https://api.github.com/repos/rtk-ai/rtk/releases/latest → 403 Forbidden",
    });
    // A tool that is off and absent is simply off.
    expect(after.find((e) => e.name === "rg")?.binary.error).toBeNull();
  });

  it("shows an older Pier's unrecorded binary of a switched-on tool as installed, version unknown", () => {
    const root = mkdtempSync(join(tmpdir(), "pier-tools-status-"));
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "rg"), "");
    const rows = new ManagedTools({ root }).status(["rg", "fd"]);
    expect(rows.find((e) => e.name === "rg")?.binary).toEqual({
      repo: "BurntSushi/ripgrep", installed: true, version: null, path: join(root, "bin", "rg"), error: null,
    });
    expect(rows.find((e) => e.name === "fd")?.binary.error).toBe("not installed — the last sync did not reach it");
    rmSync(root, { recursive: true, force: true });
  });

  it("answers with the reason rather than throwing when the install record cannot be read", () => {
    const root = mkdtempSync(join(tmpdir(), "pier-tools-status-"));
    writeFileSync(join(root, "installed.json"), `{"rtk": {"tag": 1}}`);
    const [rtk] = new ManagedTools({ root }).status([]);
    expect(rtk?.binary.error).toMatch(/installed\.json is unreadable \(rtk is not \{tag, asset, sha256\}\)/);
    expect(rtk?.enabled).toBe(false);
  });
});

describe("three switches flipped while a sync is running", () => {
  /** A stand-in for tasks/: one run at a time, an overlapping request is
   *  refused exactly as `tasks/runs.ts` refuses it, and a run reads the
   *  enabled set at the moment it starts. */
  function fakeTasks() {
    const started: string[][] = [];
    const skipped: string[] = [];
    let enabled = ["rtk"];
    let settle: (() => void) | null = null;
    const run = (): SyncAttempt => {
      if (settle) {
        // The overlap guard: the run is recorded as skipped and the caller
        // is handed the run that is actually in flight.
        skipped.push("overlap");
        return { ran: "overlapped", settled: inFlight };
      }
      started.push([...enabled]);
      inFlight = new Promise<void>((resolve) => (settle = resolve));
      return { ran: "started", settled: inFlight };
    };
    let inFlight = Promise.resolve();
    return {
      run,
      started,
      skipped,
      flip: (name: string) => enabled.push(name),
      finish: () => {
        const resolve = settle;
        settle = null;
        resolve?.();
        // Let the coalescer's follow-up start before the test looks.
        return Promise.resolve().then(() => Promise.resolve()).then(() => undefined);
      },
    };
  }

  it("coalesces them into exactly one follow-up run, with the final set", async () => {
    const rig = fakeTasks();
    const failures: unknown[] = [];
    const sync = coalescedSync(rig.run, (err) => failures.push(err));

    // rtk goes on and its sync starts running.
    expect(sync()).toBe("started");
    expect(rig.started).toEqual([["rtk"]]);

    // Three more switches, each its own request, all while that run is busy.
    for (const name of ["rg", "fd", "wt"]) {
      rig.flip(name);
      expect(sync()).toBe("waiting");
    }
    // Nothing has been started behind its back, and nothing is queued per click.
    expect(rig.started).toHaveLength(1);

    await rig.finish();
    // Exactly one follow-up — not three — and it read the set as it is now.
    expect(rig.started).toEqual([["rtk"], ["rtk", "rg", "fd", "wt"]]);
    await rig.finish();
    expect(rig.started).toHaveLength(2);
    expect(failures).toEqual([]);
  });

  it("keeps trying when the task layer refuses its run as an overlap", async () => {
    // The other half of the race: the run in flight is somebody else's (the
    // cron, or the boot), so ours is refused outright. Dropping it is what
    // left the config missing two tools.
    let release = (): void => {};
    const busy = new Promise<void>((resolve) => (release = resolve));
    const started: number[] = [];
    let refuse = true;
    const sync = coalescedSync((): SyncAttempt => {
      if (refuse) return { ran: "overlapped", settled: busy };
      started.push(Date.now());
      return { ran: "started", settled: Promise.resolve() };
    }, (err) => expect.unreachable(String(err)));

    expect(sync()).toBe("started");
    expect(started).toEqual([]);
    refuse = false;
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The refused request was not dropped: it ran once the other run settled.
    expect(started).toHaveLength(1);
  });

  it("reports a failure instead of swallowing it, and takes requests again", async () => {
    const failures: unknown[] = [];
    let fail = true;
    const sync = coalescedSync((): SyncAttempt => {
      if (fail) throw new Error("no tools update task to run");
      return { ran: "started", settled: Promise.resolve() };
    }, (err) => failures.push(err));
    sync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(String(failures[0])).toContain("no tools update task");
    fail = false;
    expect(sync()).toBe("started");
  });
});

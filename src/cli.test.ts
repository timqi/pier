import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const tsx = import.meta.resolve("tsx");

function run(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--import", tsx, cli, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => stdout += String(chunk));
    child.stderr.on("data", (chunk) => stderr += String(chunk));
    child.once("close", (code) => done({ code, stdout, stderr }));
  });
}

describe("pier CLI", () => {
  it("prints the usage instead of starting a server when typed bare", async () => {
    const home = mkdtempSync(join(tmpdir(), "pier-cli-bare-"));
    const result = await run([], { env: { ...process.env, HOME: home } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("pier serve");
    // Starting one would have printed a first-run password and kept the port.
    expect(result.stdout).not.toMatch(/listening/i);
  });

  it("rejects unknown options instead of silently using defaults", async () => {
    const result = await run(["service", "install", "--porrt", "8080"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/unknown option.*porrt/i);
  });

  it("rejects a port the server cannot listen on", async () => {
    const result = await run(["service", "install", "--port", "NaN"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--port must be an integer from 1 to 65535");
  });

  it("backs up explicitly instead of mutating state while only checking an update", async () => {
    const home = mkdtempSync(join(tmpdir(), "pier-cli-backup-"));
    const result = await run(["backup"], { env: { ...process.env, HOME: home } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("no database yet");
  });

  it("syncs the managed tools without reaching the network when none are on", async () => {
    const home = mkdtempSync(join(tmpdir(), "pier-cli-tools-"));
    const env = { ...process.env, HOME: home, PIER_HOME: join(home, ".pier") };
    const result = await run(["tools", "sync"], { env });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("no tools switched on");
    // An action nobody implements must not read as one that did nothing.
    expect((await run(["tools"], { env })).code).toBe(2);
    expect((await run(["tools", "list"], { env })).stderr).toMatch(/unknown action "list"/);
  });

  it("returns failure when systemd cannot load the installed unit", async () => {
    const home = mkdtempSync(join(tmpdir(), "pier-cli-failure-"));
    const bin = join(home, "bin");
    mkdirSync(bin);
    for (const command of ["systemctl", "loginctl"]) {
      const path = join(bin, command);
      writeFileSync(path, "#!/bin/sh\nexit 1\n");
      chmodSync(path, 0o755);
    }

    const result = await run(
      ["service", "install"],
      { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` } },
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/systemctl --user daemon-reload/);
  });

  it("resolves PIER_HOME and safely writes paths containing spaces", async () => {
    const home = mkdtempSync(join(tmpdir(), "pier-cli-home-"));
    const bin = join(home, "bin");
    mkdirSync(bin);
    for (const command of ["systemctl", "loginctl"]) {
      const path = join(bin, command);
      writeFileSync(path, "#!/bin/sh\nexit 0\n");
      chmodSync(path, 0o755);
    }

    const result = await run(
      ["service", "install", "--port", "8080", "--pier-home", "state dir"],
      { cwd: home, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` } },
    );
    expect(result.code).toBe(0);
    const unit = readFileSync(join(home, ".config", "systemd", "user", "pier.service"), "utf8");
    expect(unit).toContain(`Environment="PIER_HOME=${resolve(home, "state dir")}"`);
    expect(unit).toContain('Environment="PORT=8080"');
  });
});

describe("pier vault run", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
  });

  /** The test's own env: the shim is not in the path here, so the session
   *  variable is set as the shim would have set it. */
  const SESSION = { PIER_SESSION_ID: "sess-1" };

  /** A cli socket answering one scripted response; records what it was asked. */
  /** `route`, when given, answers 200 for the requests it returns a body for. */
  async function fakePier(
    status: number,
    body: unknown,
    route?: (url: string, request: { params?: { op?: string } }) => unknown,
  ): Promise<{ home: string; asked: unknown[] }> {
    // Short: a Unix socket path is capped near 108 bytes.
    const home = mkdtempSync(join(tmpdir(), "pv-"));
    const asked: unknown[] = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => {
        const request = JSON.parse(raw) as { params?: { op?: string } };
        asked.push({ method: req.method, url: req.url, body: request });
        const routed = route?.(req.url ?? "", request);
        res.writeHead(routed === undefined ? status : 200, { "content-type": "application/json" });
        res.end(JSON.stringify(routed ?? body));
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(join(home, "pier.sock"), done));
    return { home, asked };
  }

  /** A `vt` that prints its arguments and the variable it was asked to swap. */
  function fakeVt(home: string, envName = "DEPLOY_KEY"): string {
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "vt"), `#!/bin/sh\necho "vt $*"\necho "env $${envName}"\n`);
    chmodSync(join(bin, "vt"), 0o755);
    return bin;
  }

  const child = (script: string): string[] => [process.execPath, "-e", script];

  it("puts plain values in the command's env and passes its exit code through", async () => {
    const { home, asked } = await fakePier(200, {
      values: { SLACK_TOKEN: { kind: "plain", value: "xoxb-1" }, OTHER: { kind: "plain", value: "o" } },
    });
    const result = await run(
      ["vault", "run", "SLACK_BOT_TOKEN=SLACK_TOKEN", "OTHER", "--", ...child(
        'process.stdout.write(process.env.SLACK_BOT_TOKEN + "|" + process.env.OTHER + "|" + process.argv.length); process.exit(3)',
      )],
      { env: { ...process.env, ...SESSION, PIER_HOME: home } },
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("xoxb-1|o|1");
    expect(result.code).toBe(3);
    expect(asked).toEqual([{
      method: "POST",
      url: "/resolve",
      body: { names: ["SLACK_TOKEN", "OTHER"], sessionId: "sess-1" },
    }]);
  });

  it("wraps the command in vt inject for record values, naming only their variables", async () => {
    const { home } = await fakePier(200, {
      values: { DEPLOY: { kind: "record", value: "vt://rec" }, PLAIN: { kind: "plain", value: "p" } },
    });
    const bin = fakeVt(home);
    const result = await run(
      ["vault", "run", "DEPLOY_KEY=DEPLOY", "PLAIN", "--", "deploy.sh", "--to", "prod"],
      { env: { ...process.env, ...SESSION, PIER_HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` } },
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("vt inject --only-env DEPLOY_KEY -- deploy.sh --to prod\nenv vt://rec\n");
    expect(result.code).toBe(0);
  });

  it("stops before running anything when a record needs a vt that is not there", async () => {
    const { home } = await fakePier(200, { values: { DEPLOY: { kind: "record", value: "vt://rec" } } });
    const empty = join(home, "empty");
    mkdirSync(empty);
    const result = await run(
      ["vault", "run", "DEPLOY_KEY=DEPLOY", "--", "deploy.sh"],
      { env: { ...process.env, ...SESSION, PIER_HOME: home, PATH: empty } },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toBe("vault: vt is required for DEPLOY (approve level) and was not found\n");
  });

  it("says Pier is not running when there is no socket", async () => {
    const home = mkdtempSync(join(tmpdir(), "pv-"));
    const result = await run(["vault", "run", "A", "--", "true"], { env: { ...process.env, ...SESSION, PIER_HOME: home } });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(`pier: Pier is not running (no ${join(home, "pier.sock")})\n`);
  });

  it("relays an unknown name with its filing link, and a locked store with its reason", async () => {
    const missing = await fakePier(404, { error: "no secret named A", file: "https://pier.example/#/settings/vault?name=A" });
    const unknown = await run(["vault", "run", "A", "--", "true"], { env: { ...process.env, ...SESSION, PIER_HOME: missing.home } });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toBe("vault: no secret named A — file it at https://pier.example/#/settings/vault?name=A\n");

    const sealed = await fakePier(423, { error: "locked — unlock() has not run" });
    const locked = await run(["vault", "run", "A", "--", "true"], { env: { ...process.env, ...SESSION, PIER_HOME: sealed.home } });
    expect(locked.code).toBe(2);
    expect(locked.stderr).toBe("vault: locked — unlock() has not run\n");
  });

  it("relays a refused identity as one pier: line, and sends none when the env has none", async () => {
    const refused = await fakePier(403, { error: "sess-1 is not a session of this Pier" });
    const foreign = await run(["vault", "run", "A", "--", "true"], { env: { ...process.env, ...SESSION, PIER_HOME: refused.home } });
    expect(foreign.code).toBe(2);
    expect(foreign.stderr).toBe("pier: sess-1 is not a session of this Pier\n");

    const required = await fakePier(400, { error: "PIER_SESSION_ID is required" });
    const bare = await run(["vault", "run", "A", "--", "true"], { env: { ...process.env, PIER_SESSION_ID: undefined, PIER_HOME: required.home } });
    expect(bare.stderr).toBe("pier: PIER_SESSION_ID is required\n");
    expect(required.asked).toEqual([{ method: "POST", url: "/resolve", body: { names: ["A"] } }]);
  });

  it("relays a refused body and an unreadable answer as one pier: line", async () => {
    const large = await fakePier(413, { error: "body exceeds 64 KiB" });
    const refused = await run(["vault", "run", "A", "--", "true"], { env: { ...process.env, ...SESSION, PIER_HOME: large.home } });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toBe("pier: body exceeds 64 KiB\n");

    const garbled = await fakePier(200, undefined);
    const unreadable = await run(["task", "list"], { env: { ...process.env, ...SESSION, PIER_HOME: garbled.home } });
    expect(unreadable.code).toBe(2);
    expect(unreadable.stderr).toBe(`pier: unreadable answer from ${join(garbled.home, "pier.sock")} (status 200)\n`);

    // The status arrived, the body never finished: the same line, not a hang.
    const home = mkdtempSync(join(tmpdir(), "pv-"));
    const cut = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write('{"result"');
      setTimeout(() => res.destroy(), 50);
    });
    servers.push(cut);
    await new Promise<void>((done) => cut.listen(join(home, "pier.sock"), done));
    const half = await run(["task", "list"], { env: { ...process.env, ...SESSION, PIER_HOME: home } });
    expect(half.code).toBe(2);
    expect(half.stderr).toBe(`pier: unreadable answer from ${join(home, "pier.sock")} (status 200)\n`);
  });

  it("prints the usage for bad syntax, never asking the socket", async () => {
    const { home, asked } = await fakePier(200, { values: {} });
    const env = { ...process.env, ...SESSION, PIER_HOME: home };
    for (const args of [
      ["vault"],
      ["vault", "list"],
      ["vault", "run", "A"],
      ["vault", "run", "--", "true"],
      ["vault", "run", "A", "--"],
      ["vault", "run", "a-b=A", "--", "true"],
      ["vault", "run", "A=B=C", "--", "true"],
    ]) {
      const result = await run(args, { env });
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stderr).toBe("usage: pier vault run [ENV=NAME | NAME]... -- <command> [args...]\n");
    }
    expect(asked).toEqual([]);
  });

  it("resolves the token for `pier slack` the same way, re-running itself under vt inject for an approve record", async () => {
    // No user token: Pier answers no owner, and the command is the bot's.
    const noOwner = (url: string): unknown => (url === "/slack" ? { result: { owner: null, bot: "UBOT" } } : undefined);
    const record = await fakePier(200, { values: { SLACK_TOKEN: { kind: "record", value: "vt://rec" } } }, noOwner);
    const bin = fakeVt(record.home, "SLACK_BOT_TOKEN");
    const env: NodeJS.ProcessEnv = { ...process.env, ...SESSION, PIER_HOME: record.home, SLACK_BOT_TOKEN: undefined, PATH: `${bin}:${process.env.PATH ?? ""}` };
    const wrapped = await run(["slack", "post", "C1", "hello world", "--thread", "1700.1"], { env });
    expect(wrapped.stderr).toBe("");
    expect(wrapped.code).toBe(0);
    // The fake vt prints its argv: the same node, loader and cli file, then the slack arguments verbatim.
    expect(wrapped.stdout).toBe(
      `vt inject --only-env SLACK_BOT_TOKEN -- ${process.execPath} --import ${tsx} ${cli} slack post C1 hello world --thread 1700.1\nenv vt://rec\n`,
    );
    expect(record.asked).toEqual([
      { method: "POST", url: "/slack", body: { params: { op: "whoami" }, sessionId: "sess-1" } },
      { method: "POST", url: "/resolve", body: { names: ["SLACK_TOKEN"], sessionId: "sess-1" } },
    ]);

    const missing = await fakePier(404, { error: "no secret named SLACK_TOKEN", file: "https://pier.example/#/settings/vault?name=SLACK_TOKEN" }, noOwner);
    const unfiled = await run(["slack", "whoami"], { env: { ...env, PIER_HOME: missing.home } });
    expect(unfiled.code).toBe(2);
    expect(unfiled.stderr).toBe("vault: no secret named SLACK_TOKEN — file it at https://pier.example/#/settings/vault?name=SLACK_TOKEN\n");

    const down = await run(["slack", "whoami"], { env: { ...env, PIER_HOME: join(record.home, "none") } });
    expect(down.code).toBe(2);
    expect(down.stderr).toBe(`pier: Pier is not running (no ${join(record.home, "none", "pier.sock")})\n`);
  });

  it("asks Pier to act as the user when it holds a user token, the vault never asked", async () => {
    const asUser = (url: string, request: { params?: { op?: string } }): unknown =>
      url !== "/slack" ? undefined
      : request.params?.op === "whoami" ? { result: { owner: { id: "UOWNER", name: "qiqi" }, bot: "UBOT" } }
      : { result: { channel: "C1", ts: "1700.000200" } };
    const { home, asked } = await fakePier(500, { error: "not this route" }, asUser);
    const env: NodeJS.ProcessEnv = { ...process.env, ...SESSION, PIER_HOME: home, SLACK_BOT_TOKEN: undefined };
    const sent = await run(["slack", "post", "C1", "hello"], { env });
    expect(sent.stderr).toBe("");
    expect(sent.stdout).toBe("1700.000200\n");
    expect(asked.map((a) => (a as { url: string }).url)).toEqual(["/slack", "/slack"]);
    expect((asked[1] as { body: unknown }).body).toEqual({ params: { op: "post", channel: "C1", text: "hello" }, sessionId: "sess-1" });

    // --bot and a given bot token skip the question: the vault, or nothing, is asked instead.
    const late = ["slack", "history", "C1", "--since", "nonsense"];
    const forced = await run([...late, "--bot"], { env });
    expect(forced.stderr).toBe("vault: not this route\n");
    const given = await run(late, { env: { ...env, SLACK_BOT_TOKEN: "xoxb-given" } });
    expect(given.stderr).toBe("slack: time: not a time: nonsense\n");
    expect(asked.map((a) => (a as { url: string }).url)).toEqual(["/slack", "/slack", "/resolve"]);
  });

  it("drives `pier task` over the same socket: the params object under the session, the result as one JSON line", async () => {
    const { home, asked } = await fakePier(200, { result: { runId: "r1", state: "cancelled" } });
    const env: NodeJS.ProcessEnv = { ...process.env, ...SESSION, PIER_HOME: home };
    const done = await run(["task", "cancel", "--run", "r1"], { env });
    expect(done.stderr).toBe("");
    expect(done.stdout).toBe('{"runId":"r1","state":"cancelled"}\n');
    expect(done.code).toBe(0);
    expect(asked).toEqual([{ method: "POST", url: "/task", body: { params: { operation: "cancel", run_id: "r1" }, sessionId: "sess-1" } }]);
    // `--run` is `pier task`'s option, not `pier`'s; usage never touches the socket.
    const stray = await run(["task", "list", "--run", "r1"], { env });
    expect(stray.code).toBe(2);
    expect(stray.stderr).toContain("--run is not an option of list");
    expect(asked).toHaveLength(1);

    const refused = await fakePier(422, { error: "session does not own this run" });
    const denied = await run(["task", "cancel", "--run", "r1"], { env: { ...env, PIER_HOME: refused.home } });
    expect(denied.code).toBe(1);
    expect(denied.stderr).toBe("task: session does not own this run\n");
  });

  it("prints one line per `pier search` hit, `no hits`, the object with --json, and a refusal as one search: line", async () => {
    const at = Date.UTC(2025, 0, 2, 3, 4);
    const hits = [
      { sessionId: "p1", place: "Pier", pier: true, role: "user", at, text: "the parser\nbroke" },
      { sessionId: "s2", place: "Fix the\nbuild", pier: false, role: "assistant", at, text: "fixed" },
    ];
    const { home, asked } = await fakePier(200, { result: { hits } });
    const env: NodeJS.ProcessEnv = { ...process.env, ...SESSION, PIER_HOME: home, TZ: "UTC" };
    const lines = await run(["search", "the", "parser", "--limit", "5", "--in", "main", "--role", "user", "--since", "2025-01-01"], { env });
    expect(lines.stdout).toBe("2025-01-02 03:04 \u00b7 Pier \u00b7 user: the parser broke\n2025-01-02 03:04 \u00b7 Fix the build \u00b7 assistant: fixed\n");
    expect(lines.code).toBe(0);
    expect(asked).toEqual([{ method: "POST", url: "/search", body: {
      params: { q: "the parser", limit: 5, in: "main", role: "user", since: Date.UTC(2025, 0, 1) }, sessionId: "sess-1",
    } }]);
    // `--around` copies a hit line's time back and replaces the words.
    const replay = await run(["search", "--around", "2025-01-02 03:04", "--in", "s2", "--limit", "30"], { env });
    expect(replay.code).toBe(0);
    expect(replay.stdout).toBe(lines.stdout);
    expect(asked[1]).toEqual({ method: "POST", url: "/search", body: { params: { around: at, in: "s2", limit: 30 }, sessionId: "sess-1" } });
    await run(["search", "--around", "2025-01-02"], { env });
    expect((asked[2] as { body: { params: unknown } }).body.params).toEqual({ around: Date.UTC(2025, 0, 2) });
    const json = await run(["search", "parser", "--json"], { env });
    expect(JSON.parse(json.stdout)).toEqual({ hits });
    const before = Date.now();
    await run(["search", "parser", "--since", "2d"], { env });
    const since = (asked[4] as { body: { params: { since: number } } }).body.params.since;
    expect(since).toBeGreaterThanOrEqual(before - 2 * 86_400_000);
    expect(since).toBeLessThanOrEqual(Date.now() - 2 * 86_400_000);

    const none = await fakePier(200, { result: { hits: [] } });
    const empty = await run(["search", "nothing"], { env: { ...env, PIER_HOME: none.home } });
    expect(empty).toEqual({ code: 0, stdout: "no hits\n", stderr: "" });

    const refused = await fakePier(422, { error: "limit must be an integer from 1 to 50" });
    const denied = await run(["search", "x", "--limit", "a"], { env: { ...env, PIER_HOME: refused.home } });
    expect(denied.code).toBe(1);
    expect(denied.stderr).toBe("search: limit must be an integer from 1 to 50\n");
    // Usage and a bad scope never touch the socket.
    const bare = await run(["search"], { env: { ...env, PIER_HOME: refused.home } });
    expect(bare.code).toBe(2);
    for (const [flag, value, why] of [["--since", "last week", "--since takes <N>h, <N>d or YYYY-MM-DD"], ["--since", "2025-02-30", "--since takes <N>h, <N>d or YYYY-MM-DD"], ["--since", "2025-01-02 03:04", "--since takes <N>h, <N>d or YYYY-MM-DD"], ["--role", "tool", "--role takes user or assistant"]]) {
      const bad = await run(["search", "x", flag!, value!], { env: { ...env, PIER_HOME: refused.home } });
      expect(bad.code).toBe(2);
      expect(bad.stderr.startsWith(`search: ${why!}\nusage: pier search`)).toBe(true);
    }
    for (const [argv, why] of [
      [["--around", "2025-01-02 24:00"], "--around takes YYYY-MM-DD HH:MM or YYYY-MM-DD"],
      [["--around", "2025-01-02T03:04"], "--around takes YYYY-MM-DD HH:MM or YYYY-MM-DD"],
      [["x", "--around", "2025-01-02"], "--around replays the conversation: no words, --since or --role beside it"],
      [["--around", "2025-01-02", "--since", "7d"], "--around replays the conversation: no words, --since or --role beside it"],
      [["--around", "2025-01-02", "--role", "user"], "--around replays the conversation: no words, --since or --role beside it"],
    ] as [string[], string][]) {
      const bad = await run(["search", ...argv], { env: { ...env, PIER_HOME: refused.home } });
      expect(bad.code).toBe(2);
      expect(bad.stderr.startsWith(`search: ${why}\nusage: pier search`)).toBe(true);
    }
    const twice = await run(["search", "x", "--in", "main", "--in", "s2"], { env: { ...env, PIER_HOME: refused.home } });
    expect(twice.code).toBe(2);
    expect(twice.stderr).toContain("search: --in takes one place");
    expect(refused.asked).toHaveLength(1);
  });

  it("drives `pier chain new|set` over `/chain`: one `<id> <name>` line, a refusal one chain: line, usage never asking", async () => {
    const { home, asked } = await fakePier(200, { result: { id: "a1b2c3d4", name: "Security" } });
    const env: NodeJS.ProcessEnv = { ...process.env, ...SESSION, PIER_HOME: home };
    const made = await run(["chain", "new", "Security", "desk", "--glyph", "🛡️", "--accent", "rose"], { env });
    expect(made).toEqual({ code: 0, stdout: "a1b2c3d4 Security\n", stderr: "" });
    const set = await run(["chain", "set", "sec", "--name", "Audit", "--no-glyph", "--accent", "teal"], { env });
    expect(set.code).toBe(0);
    await run(["chain", "set", "a1b2c3d4", "--glyph", "A", "--no-accent"], { env });
    expect(asked).toEqual([
      { method: "POST", url: "/chain", body: { params: { op: "new", name: "Security desk", glyph: "🛡️", accent: "rose" }, sessionId: "sess-1" } },
      { method: "POST", url: "/chain", body: { params: { op: "set", query: "sec", name: "Audit", glyph: null, accent: "teal" }, sessionId: "sess-1" } },
      { method: "POST", url: "/chain", body: { params: { op: "set", query: "a1b2c3d4", glyph: "A", accent: null }, sessionId: "sess-1" } },
    ]);

    // The register's words reach the shell as they are, under one `chain:`.
    for (const error of ['chain: "security" exists', 'chain: no chain "nope"', "chain: name must be 1–40 characters", "chain: glyph must be one letter or emoji"]) {
      const refused = await fakePier(422, { error });
      expect(await run(["chain", "set", "x", "--glyph", "ab"], { env: { ...env, PIER_HOME: refused.home } })).toEqual({ code: 1, stdout: "", stderr: `${error}\n` });
    }
    const ambiguous = await fakePier(422, { error: "/chain au matches Audit, Auth — say more" });
    expect((await run(["chain", "set", "au", "--glyph", "A"], { env: { ...env, PIER_HOME: ambiguous.home } })).stderr)
      .toBe("chain: /chain au matches Audit, Auth — say more\n");

    const help = await run(["chain", "--help"], { env });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("usage: pier chain new <name>");
    for (const [argv, why] of [
      [[], "new <name> or set <name|id>"],
      [["archive", "Main"], "new <name> or set <name|id>"],
      [["new"], "new <name> or set <name|id>"],
      [["set", "Main"], "set what: --name, --glyph or --accent"],
      [["set", "Main", "--glyph", "A", "--no-glyph"], "--glyph or --no-glyph, not both"],
      [["set", "Main", "--accent", "rose", "--no-accent"], "--accent or --no-accent, not both"],
      [["new", "Ops", "--name", "Other"], "new takes the name as words, and --glyph or --accent"],
      [["new", "Ops", "--colour", "rose"], "Unknown option '--colour'"],
    ] as [string[], string][]) {
      const bad = await run(["chain", ...argv], { env });
      expect(bad.code).toBe(2);
      expect(bad.stderr.startsWith(`chain: ${why}`)).toBe(true);
      expect(bad.stderr).toContain("\n       pier chain set <name|id>");
    }
    expect(asked).toHaveLength(3);
  });

  it("hands `pier slack` its own options, and asks the vault nothing for usage", async () => {
    const { home, asked } = await fakePier(200, { values: {} });
    const env: NodeJS.ProcessEnv = { ...process.env, PIER_HOME: home, SLACK_BOT_TOKEN: undefined };
    const help = await run(["slack", "--help"], { env });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("history <channel> [--since X]");
    // `--since` is not a `pier` option; it must reach the subcommand untouched.
    const stray = await run(["slack", "history", "C1", "--since", "2024-01-01", "--dir", "x"], { env });
    expect(stray.code).toBe(2);
    expect(stray.stderr).toContain("--dir is not an option of history");
    expect(asked).toEqual([]);
  });

  it("forwards SIGTERM to the command and exits with its signal status", async () => {
    const { home } = await fakePier(200, { values: { A: { kind: "plain", value: "a" } } });
    const proc = spawn(process.execPath, [
      "--import", tsx, cli, "vault", "run", "A", "--",
      ...child('process.stdout.write("up"); setTimeout(() => {}, 30_000)'),
    ], { env: { ...process.env, ...SESSION, PIER_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((done) => proc.stdout.once("data", () => done()));
    proc.kill("SIGTERM");
    const code = await new Promise<number | null>((done) => proc.once("close", done));
    expect(code).toBe(128 + 15);
  });
});

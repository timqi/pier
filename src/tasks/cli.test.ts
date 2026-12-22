// Argv → the exact params object posted, and the answer's two shapes; the
// socket is a recorder, as cli.test.ts's fakePier is for `vault run`.

import { describe, expect, it } from "vitest";
import { DISPATCH_RECEIPT } from "../agent/events.js";
import { runTaskCli, type TaskCliIo, type TaskPost } from "./cli.js";

function rig(answer: { status: number; body: { result?: unknown; error?: string } } = { status: 200, body: { result: { ok: true } } }, stdin = "") {
  const posted: Record<string, unknown>[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let reads = 0;
  const io: TaskCliIo = {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    stdin: () => {
      reads++;
      return stdin;
    },
  };
  const post: TaskPost = async (params) => {
    posted.push(params);
    return answer;
  };
  const run = (...argv: string[]) => runTaskCli(argv, post, io);
  return { run, posted, out, err, reads: () => reads };
}

describe("pier task", () => {
  it("maps every command onto the server's parameter names", async () => {
    const { run, posted, out } = rig();
    const cases: [string[], Record<string, unknown>][] = [
      [["list"], { operation: "list" }],
      [["pause", "--task-id", "t1"], { operation: "pause", task_id: "t1" }],
      [["resume", "--task-id", "t1"], { operation: "resume", task_id: "t1" }],
      [["archive", "--task-id", "t1"], { operation: "archive", task_id: "t1" }],
      [["runs"], { operation: "runs", limit: 20 }],
      [["runs", "--state", "failed,interrupted", "--since", "7d", "--limit", "50"], { operation: "runs", states: ["failed", "interrupted"], since_ms: 7 * 86_400_000, limit: 50 }],
      [["runs", "--since", "90m"], { operation: "runs", since_ms: 90 * 60_000, limit: 20 }],
      [["runs", "--since", "2h"], { operation: "runs", since_ms: 2 * 3_600_000, limit: 20 }],
      [["stats"], { operation: "stats", days: 30 }],
      [["stats", "--days", "7"], { operation: "stats", days: 7 }],
      [["stats", "--by", "item", "--limit", "5"], { operation: "stats", days: 30, by: "item", limit: 5 }],
      [["run", "--prompt", "design it", "--name", "d", "--role", "lead", "--model", "opus"], { operation: "run", prompt: "design it", name: "d", launch: { model: "opus", role: "lead" } }],
      [["run", "--prompt", "design it", "--name", "d", "--role", "lead", "--design"], { operation: "run", prompt: "design it", name: "d", launch: { role: "lead", design: true } }],
      [["run", "--prompt", "build it", "--name", "b", "--role", "lead", "--worktree", "feat"], { operation: "run", prompt: "build it", name: "b", launch: { role: "lead", worktree: "feat" } }],
      [["run", "--prompt", "fix it", "--name", "f", "--model", "balanced", "--worktree", "fix-x"], { operation: "run", prompt: "fix it", name: "f", launch: { model: "balanced", worktree: "fix-x" } }],
      // 0 passes as typed; definitions.ts drops the key, and with it the goal.
      [["run", "--prompt", "fix it", "--name", "f", "--model", "balanced", "--rounds", "0"], { operation: "run", prompt: "fix it", name: "f", launch: { model: "balanced", rounds: 0 } }],
      [["run", "--prompt", "fix it", "--name", "f", "--model", "balanced", "--worktree", "fix-x", "--rounds", "5", "--risk", "high", "--review-model", "hardest"],
        { operation: "run", prompt: "fix it", name: "f", launch: { model: "balanced", worktree: "fix-x", rounds: 5, risk: "high", reviewModel: "hardest" } }],
      [["run", "--run", "r1", "--prompt", "keep it", "--rounds", "2", "--risk", "low"], { operation: "message", run_id: "r1", message: "keep it", rounds: 2, risk: "low" }],
      [["run", "--run", "r1", "--prompt", "keep it", "--rounds", "1", "--review-model", "hardest"], { operation: "message", run_id: "r1", message: "keep it", rounds: 1, review_model: "hardest" }],
      [["cancel", "--run", "r1"], { operation: "cancel", run_id: "r1" }],
      [["cancel", "--group", "g1"], { operation: "cancel", group_id: "g1" }],
      [["recover", "--run", "r1", "--reason", "truncated"], { operation: "recover", run_id: "r1", reason: "truncated" }],
      [["recover", "--group", "g1", "--reason", "lost"], { operation: "recover", group_id: "g1", reason: "lost" }],
      [["run", "--prompt", "Review", "--cwd", "/repo", "--name", "rev", "--timeout", "600", "--callback", "none"],
        { operation: "run", prompt: "Review", cwd: "/repo", name: "rev", timeoutSeconds: 600, callback: "none" }],
      [["run", "--prompt", "Review", "--name", "r", "--model", "gpt", "--thinking", "high", "--callback-session", "s9"],
        { operation: "run", prompt: "Review", name: "r", launch: { model: "gpt", thinking: "high" }, callback_session_id: "s9" }],
      [["run", "--task-id", "t1", "--callback", "steer"], { operation: "run", task_id: "t1", callback: "steer" }],
      [["run", "--prompt", "Build", "--name", "b", "--item", "login bug"], { operation: "run", prompt: "Build", name: "b", item: "login bug" }],
      [["run", "--run", "r1", "--prompt", "more", "--item", "login bug"], { operation: "message", run_id: "r1", message: "more", item: "login bug" }],
      [["run", "--session", "s2", "--prompt", "Check the result", "--timeout", "60"],
        { operation: "run", task: { timeoutSeconds: 60, action: { type: "agent", session: { mode: "reuse", sessionId: "s2" }, prompt: "Check the result" } } }],
    ];
    for (const [argv] of cases) expect(await run(...argv), argv.join(" ")).toBe(0);
    expect(posted).toEqual(cases.map(([, params]) => params));
    expect(out).toEqual(cases.map(() => '{"ok":true}'));
  });

  it("puts a prompt on an existing run as one message request; the server picks steer, follow-up or resume", async () => {
    const { run, posted, out } = rig({ status: 200, body: { result: { delivery: "steer" } } });
    expect(await run("run", "--run", "r1", "--prompt", "stop")).toBe(0);
    expect(await run("run", "--run", "r1", "--prompt", "then this", "--after")).toBe(0);
    expect(await run("run", "--run", "r1", "--prompt", "again", "--callback", "steer", "--callback-session", "s9")).toBe(0);
    expect(await run("run", "--run", "r1", "--prompt", "new direction", "--fresh")).toBe(0);
    expect(posted).toEqual([
      { operation: "message", run_id: "r1", message: "stop" },
      { operation: "message", run_id: "r1", message: "then this", after: true },
      { operation: "message", run_id: "r1", message: "again", callback: "steer", callback_session_id: "s9" },
      { operation: "message", run_id: "r1", message: "new direction", fresh: true },
    ]);
    expect(out).toEqual(Array(4).fill('{"delivery":"steer"}'));
    // The run's state lives on the server: callback options on a running run are its refusal, exit 1.
    const running = rig({ status: 422, body: { error: "run r1 is running: callback options apply to a resumed run only; drop them to steer or follow up" } });
    expect(await running.run("run", "--run", "r1", "--prompt", "again", "--callback", "steer")).toBe(1);
    expect(running.err).toEqual(["task: run r1 is running: callback options apply to a resumed run only; drop them to steer or follow up"]);
  });

  it("prints a run's receipt as one line, and the whole answer with --json", async () => {
    const next = "the result arrives as a callback message once your turn ends; nothing to query";
    const receipts: [unknown, string][] = [
      [{ runId: "r1", taskId: "t1", state: "queued", callbackSessionId: "s1", next }, `queued r1 · ${next}`],
      [{ groupId: "g1", state: "running", members: [{ runId: "a" }, { runId: "b" }], next }, `running group g1: a, b · ${next}`],
      [{ delivery: "resume", run: { runId: "r2", state: "queued", next } }, `resumed: queued r2 · ${next}`],
      [{ delivery: "handoff", reason: "the old session compacted 1 time", run: { runId: "r3", state: "queued", next } }, `resumed in a new session (the old session compacted 1 time): queued r3 · ${next}`],
      [{ delivery: "steer", message: { id: "m1", runId: "r1", state: "delivered", error: null } }, "steer → run r1 · delivered"],
    ];
    for (const [result, line] of receipts) {
      const { run, out, posted } = rig({ status: 200, body: { result } });
      expect(await run("run", "--prompt", "go", "--name", "go", "--model", "balanced")).toBe(0);
      expect(await run("run", "--prompt", "go", "--name", "go", "--json", "--model", "balanced")).toBe(0);
      expect(out).toEqual([line, JSON.stringify(result)]);
      expect(posted[1]).toEqual(posted[0]);
      // The line agent/pi.ts ends a head's turn on.
      expect(line).toMatch(DISPATCH_RECEIPT);
    }
    const other = rig();
    expect(await other.run("list", "--json")).toBe(2);
    expect(other.posted).toEqual([]);
  });

  it("turns --member into tasks[]: flags before the first are every member's defaults, each member overrides them", async () => {
    const { run, posted } = rig();
    expect(await run("run", "--cwd", "/repo", "--model", "gpt", "--join", "first", "--callback", "steer", "--name", "review",
      "--member", "--prompt", "Review correctness",
      "--member", "--prompt", "Review tests", "--cwd", "/repo/tests", "--thinking", "low", "--name", "tests",
      "--member", "--task-id", "t1")).toBe(0);
    expect(posted).toEqual([{
      operation: "run",
      join: "first",
      callback: "steer",
      tasks: [
        { prompt: "Review correctness", cwd: "/repo", launch: { model: "gpt" }, name: "review" },
        { prompt: "Review tests", cwd: "/repo/tests", launch: { model: "gpt", thinking: "low" }, name: "tests" },
        { task_id: "t1" },
      ],
    }]);
  });

  it("runs a command with no definition filed: --bash on its own, or on a member", async () => {
    const { run, posted } = rig();
    expect(await run("run", "--bash", "make check", "--cwd", "/repo", "--timeout", "7200")).toBe(0);
    expect(await run("run", "--member", "--bash", "pier web search a", "--member", "--bash", "pier web search b", "--name", "b")).toBe(0);
    expect(posted).toEqual([
      { operation: "run", task: { timeoutSeconds: 7200, action: { type: "bash", script: "make check", cwd: "/repo" } } },
      { operation: "run", tasks: [
        { action: { type: "bash", script: "pier web search a" } },
        { name: "b", action: { type: "bash", script: "pier web search b" } },
      ] },
    ]);
  });

  it("saves a definition, --task-id naming the one to update; one action, one trigger", async () => {
    const { run, posted } = rig();
    expect(await run("save", "--name", "nightly", "--bash", "make", "--cwd", "/repo", "--cron", "0 3 * * *", "--tz", "UTC", "--timeout", "900")).toBe(0);
    expect(await run("save", "--task-id", "t1", "--name", "watcher", "--prompt", "Look", "--watch", "test -f flag", "--every", "30", "--repeat", "--cwd", "/repo", "--model", "gpt", "--callback-session", "s9")).toBe(0);
    expect(await run("save", "--name", "role", "--prompt", "Do the thing")).toBe(0);
    expect(await run("save", "--name", "quiet", "--bash", "true", "--callback-session", "none")).toBe(0);
    expect(posted).toEqual([
      { operation: "save", task: { name: "nightly", timeoutSeconds: 900, trigger: { type: "cron", expression: "0 3 * * *", timezone: "UTC" }, callback: { type: "conversation" }, action: { type: "bash", script: "make", cwd: "/repo" } } },
      { operation: "save", task_id: "t1", task: {
        name: "watcher", trigger: { type: "watch", script: "test -f flag", cwd: "/repo", intervalSeconds: 30, mode: "repeat" },
        callback: { type: "session", sessionId: "s9" }, prompt: "Look", cwd: "/repo", launch: { model: "gpt" },
      } },
      { operation: "save", task: { name: "role", trigger: { type: "manual" }, callback: { type: "conversation" }, prompt: "Do the thing" } },
      { operation: "save", task: { name: "quiet", trigger: { type: "manual" }, callback: { type: "none" }, action: { type: "bash", script: "true" } } },
    ]);
  });

  it("reads `-` from stdin for --prompt, once per command", async () => {
    const { run, posted, reads } = rig(undefined, "multi\nline\n");
    expect(await run("run", "--run", "r1", "--prompt", "-")).toBe(0);
    expect(await run("run", "--prompt", "-", "--name", "n")).toBe(0);
    expect(await run("save", "--name", "n", "--prompt", "-")).toBe(0);
    expect(await run("run", "--name", "n", "--member", "--prompt", "a", "--member", "--prompt", "-")).toBe(0);
    expect(posted).toEqual([
      { operation: "message", run_id: "r1", message: "multi\nline\n" },
      { operation: "run", prompt: "multi\nline\n", name: "n" },
      { operation: "save", task: { name: "n", trigger: { type: "manual" }, callback: { type: "conversation" }, prompt: "multi\nline\n" } },
      { operation: "run", tasks: [{ prompt: "a", name: "n" }, { prompt: "multi\nline\n", name: "n" }] },
    ]);
    expect(reads()).toBe(4);
    const twice = rig(undefined, "x");
    expect(await twice.run("run", "--name", "n", "--member", "--prompt", "-", "--member", "--prompt", "-")).toBe(2);
    expect(twice.err[0]).toMatch(/^task: only one --prompt may read stdin/);
    expect(twice.posted).toEqual([]);
    const empty = rig(undefined, "");
    expect(await empty.run("run", "--prompt", "-", "--name", "n")).toBe(2);
    expect(empty.err[0]).toMatch(/^task: --prompt - read nothing from stdin/);
    expect(empty.posted).toEqual([]);
  });

  it("asks the server for the menu on --model ?, whatever else was said", async () => {
    const { run, posted } = rig();
    expect(await run("run", "--prompt", "Review", "--model", "?")).toBe(0);
    expect(await run("save", "--name", "n", "--prompt", "x", "--model", "?")).toBe(0);
    expect(posted).toEqual([{ operation: "run", launch: { model: "?" } }, { operation: "run", launch: { model: "?" } }]);
    // The menu comes back written in lines; printing it as JSON would escape them.
    const lines = rig({ status: 200, body: { result: "the operator's menu:\nopenai/gpt-5 · medium" } });
    expect(await lines.run("run", "--model", "?")).toBe(0);
    expect(lines.out).toEqual(["the operator's menu:\nopenai/gpt-5 · medium"]);
  });

  it("exits 2 on argv it cannot shape, without posting", async () => {
    const { run, posted, err, out } = rig();
    const bad: [string[], unknown][] = [
      [[], "usage"],
      [["frobnicate"], 'task: unknown command "frobnicate"; commands: run, save, list, pause, resume, archive, runs, stats, cancel, recover'],
      [["list", "--run", "r1"], "task: --run is not an option of list"],
      [["pause"], "task: pause needs --task-id"],
      [["stats", "--days", "0"], "task: --days must be a positive whole number"],
      [["stats", "--days", "1.5"], "task: --days must be a positive whole number"],
      [["stats", "--by", "cost"], "task: --by takes one of model, role, tier, step, item, run"],
      [["stats", "--limit", "0"], "task: --limit must be a positive whole number"],
      [["runs", "--since", "24"], "task: --since takes <n>m, <n>h or <n>d"],
      [["runs", "--since", "1w"], "task: --since takes <n>m, <n>h or <n>d"],
      [["runs", "--limit", "0"], "task: --limit must be a positive whole number"],
      [["runs", "--days", "1"], "task: --days is not an option of runs"],
      [["archive", "--task-id", "t1", "--name", "x"], "task: --name is not an option of archive"],
      [["cancel", "--porrt", "1"], expect.stringMatching(/^task: Unknown option '--porrt'/)],
      [["cancel", "r1"], expect.stringMatching(/^task: Unexpected argument 'r1'/)],
      [["cancel"], "task: cancel takes exactly one of --run or --group"],
      [["recover", "--run", "r", "--group", "g", "--reason", "x"], "task: recover takes exactly one of --run or --group"],
      [["recover", "--run", "r"], "task: recover needs --reason"],
      [["run", "--prompt", "x", "--timeout", "soon"], "task: --timeout must be a positive whole number of seconds"],
      [["run", "--prompt", "x", "--name", "n", "--timeout", "0"], "task: --timeout must be a positive whole number of seconds"],
      [["run", "--prompt", "x", "--name", "n", "--timeout", "86401"], "task: --timeout must be at most 86400 seconds"],
      [["run", "--prompt", " ", "--name", "n"], "task: --prompt is empty"],
      [["run", "--prompt", "x", "--name", " "], "task: a new run needs --name: the session's title, a few words in the user's language naming this step, not the item's problem"],
      [["run"], "task: a new run needs --prompt, --bash or --task-id"],
      [["run", "--prompt", "x", "--bash", "y"], "task: a run takes exactly one of --prompt or --bash"],
      [["run", "--bash", "x", "--model", "gpt"], "task: --model/--thinking/--role/--design apply to a prompt, not --bash"],
      [["run", "--session", "s1", "--bash", "x"], "task: --session continues an agent session; --bash is a command, not a turn"],
      [["run", "--task-id", "t1", "--bash", "x"], "task: --bash does not apply to a saved definition (--task-id)"],
      [["run", "--run", "r1", "--bash", "x"], "task: --bash does not apply to --run r1: drop it and resend"],
      [["run", "--task-id", "t1", "--prompt", "x"], "task: --prompt does not apply to a saved definition (--task-id)"],
      [["run", "--session", "s1", "--prompt", "x", "--cwd", "/x"], "task: --cwd does not apply to --session s1, which keeps its directory: drop it, or drop --session for a fresh run"],
      [["run", "--session", "s1", "--prompt", "x", "--model", "cheap"], "task: --model does not apply to --session s1, which keeps its model: drop it, or drop --session for a fresh run"],
      [["run", "--member", "--session", "s1", "--prompt", "x", "--member", "--session", "s2", "--prompt", "y", "--thinking", "high"], "task: --thinking does not apply to --session s2, which keeps its thinking level: drop it, or drop --session for a fresh run"],
      [["run", "--run", "r1"], "task: --run needs --prompt"],
      [["run", "--run", "r1", "--prompt", "x", "--cwd", "/x"], "task: --cwd does not apply to --run r1, which keeps its directory: drop it and resend"],
      [["run", "--run", "r1", "--prompt", "x", "--member", "--prompt", "y"], "task: --run addresses one existing run; --member starts new ones"],
      [["run", "--prompt", "x", "--after"], "task: --after applies to --run only"],
      [["run", "--prompt", "x", "--name", "n", "--fresh"], "task: --fresh applies to --run only"],
      [["run", "--run", "r1", "--prompt", "x", "--fresh", "--after"], "task: --fresh continues an ended run; --after queues behind a running turn"],
      [["run", "--prompt", "x", "--join", "first"], "task: --join applies to a batch (--member)"],
      [["run", "--member", "--prompt", "x"], "task: a batch needs at least two --member"],
      [["run", "--task-id", "t1", "--member", "--prompt", "x", "--member", "--prompt", "y"], "task: --task-id names one member's definition; put it after a --member"],
      [["run", "--member", "--prompt", "x", "--member", "--prompt", "y", "--join", "all"], "task: --join belongs before the first --member"],
      [["run", "--prompt", "x"], "task: a new run needs --name: the session's title, a few words in the user's language naming this step, not the item's problem"],
      [["run", "--member", "--prompt", "x", "--name", "a", "--member", "--prompt", "y"], "task: a new run needs --name: the session's title, a few words in the user's language naming this step, not the item's problem"],
      [["run", "--prompt", "x", "--name", "n", "--review-model", "hardest"], "task: --review-model applies beside --rounds or --worktree"],
      [["run", "--prompt", "x", "--name", "n", "--risk", "low"], "task: --risk applies beside --rounds 1-9 or --worktree"],
      [["run", "--prompt", "x", "--name", "n", "--worktree", "b", "--rounds", "0", "--risk", "low"], "task: --risk applies beside --rounds 1-9 or --worktree"],
      [["run", "--prompt", "x", "--name", "n", "--role", "lead", "--worktree", "b", "--risk", "low"], "task: --risk applies to a worker, not beside --role"],
      [["run", "--run", "r1", "--prompt", "x", "--risk", "low"], "task: --risk beside --run applies with --rounds"],
      [["run", "--prompt", "x", "--name", "n", "--rounds", "two"], "task: --rounds must be a whole number from 0 to 9"],
      [["run", "--prompt", "x", "--name", "n", "--rounds", "10"], "task: --rounds must be a whole number from 0 to 9"],
      [["run", "--bash", "x", "--worktree", "b"], "task: --worktree applies to a fresh --prompt run, not beside --bash"],
      [["run", "--task-id", "t1", "--rounds", "2"], "task: --rounds applies to a fresh --prompt run, not beside --task-id"],
      [["run", "--session", "s1", "--prompt", "x", "--worktree", "b"], "task: --worktree applies to a fresh --prompt run, not beside --session"],
      [["run", "--prompt", "x", "--name", "n", "--role", "lead", "--rounds", "2"], "task: --rounds applies to a worker, not beside --role"],
      [["run", "--prompt", "x", "--name", "n", "--role", "lead", "--worktree", "b", "--review-model", "hardest"], "task: --review-model applies to a worker, not beside --role"],
      [["run", "--run", "r1", "--prompt", "x", "--rounds", "2", "--after"], "task: --rounds resumes an ended goal's root; --after queues behind a running turn"],
      [["run", "--run", "r1", "--prompt", "x", "--review-model", "hardest"], "task: --review-model beside --run applies with --rounds"],
      [["run", "--run", "r1", "--prompt", "x", "--worktree", "b"], "task: --worktree does not apply to --run r1: drop it and resend"],
      [["run", "--run", "r1", "--prompt", "x", "--name", "n"], "task: --name does not apply to --run r1, which keeps its name: drop it and resend"],
      [["run", "--run", "r1", "--prompt", "x", "--model", "cheap"], "task: --model does not apply to --run r1, which keeps its model: drop it and resend; another model or thinking level is a new run, --cwd <its worktree>"],
      [["run", "--run", "r1", "--prompt", "x", "--thinking", "high"], "task: --thinking does not apply to --run r1, which keeps its thinking level: drop it and resend; another model or thinking level is a new run, --cwd <its worktree>"],
      [["save", "--name", "n"], "task: save takes exactly one of --prompt or --bash"],
      [["save", "--name", "n", "--prompt", "x", "--bash", "y"], "task: save takes exactly one of --prompt or --bash"],
      [["save", "--name", "n", "--prompt", "x", "--cron", "* * * * *"], "task: --cron and --tz go together"],
      [["save", "--name", "n", "--prompt", "x", "--watch", "true"], "task: --watch and --every go together"],
      [["save", "--name", "n", "--prompt", "x", "--cron", "* * * * *", "--tz", "UTC", "--every", "5"], "task: a task has one trigger: --cron/--tz or --watch/--every/--repeat"],
      [["save", "--name", "n", "--bash", "x", "--model", "gpt"], "task: --model/--thinking apply to a prompt, not --bash"],
      [["save", "--name", "n", "--prompt", "x", "--watch", "true", "--every", "soon"], "task: --every must be a positive whole number of seconds"],
    ];
    for (const [argv] of bad) expect(await run(...argv), argv.join(" ")).toBe(2);
    expect(posted).toEqual([]);
    // Bare `pier task` is the usage on stdout; every other refusal is one task: line on stderr, so a `tail` keeps it.
    expect(out[0]).toContain("pier task <command>");
    expect(err).toEqual(bad.slice(1).map(([, line]) => line));
    expect(await run("--help")).toBe(0);
    expect(await run("save", "-h")).toBe(0);
    expect(out.at(-1)).toContain("pier task save [--task-id <id>] --name <text> (--prompt <text|-> --model <tier|model> | --bash <script>)");
  });

  it("prints the server's refusal as one task: line, exit 1", async () => {
    const { run, err, out } = rig({ status: 422, body: { error: "session does not own this run" } });
    expect(await run("cancel", "--run", "r1")).toBe(1);
    expect(err).toEqual(["task: session does not own this run"]);
    expect(out).toEqual([]);
    const broken = rig({ status: 500, body: {} });
    expect(await broken.run("list")).toBe(1);
    expect(broken.err).toEqual(["task: socket answered 500"]);
  });

  it("says when runs filled its --limit, since a full page reads like the whole ledger", async () => {
    const full = rig({ status: 200, body: { result: [{ runId: "a" }, { runId: "b" }] } });
    expect(await full.run("runs", "--limit", "2")).toBe(0);
    expect(full.out).toEqual([JSON.stringify([{ runId: "a" }, { runId: "b" }])]);
    expect(full.err).toEqual(["task: 2 shown, the --limit; there may be more (--state, --since, --limit)"]);
    const short = rig({ status: 200, body: { result: [{ runId: "a" }] } });
    expect(await short.run("runs", "--limit", "2")).toBe(0);
    expect(short.err).toEqual([]);
  });
});

// `pier task <command> …`: argv → the params object `/task` takes. Argv shape
// is the only thing checked here; the server validates the operation, and its
// answer comes back verbatim.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { STATS_BY } from "./types.js";

export interface TaskCliIo {
  stdout(line: string): void;
  stderr(line: string): void;
  stdin(): string;
}

/** `POST /task` as cli.ts performs it; the socket's own refusals never return. */
export type TaskPost = (params: Record<string, unknown>) => Promise<{ status: number; body: { result?: unknown; error?: string } }>;

const OPTIONS = {
  prompt: { type: "string" }, run: { type: "string" }, after: { type: "boolean" },
  "task-id": { type: "string" }, session: { type: "string" },
  model: { type: "string" }, thinking: { type: "string" }, cwd: { type: "string" }, name: { type: "string" }, item: { type: "string" },
  timeout: { type: "string" }, callback: { type: "string" }, "callback-session": { type: "string" }, join: { type: "string" },
  bash: { type: "string" }, cron: { type: "string" }, tz: { type: "string" },
  watch: { type: "string" }, every: { type: "string" }, repeat: { type: "boolean" },
  group: { type: "string" }, reason: { type: "string" }, role: { type: "string" }, design: { type: "boolean" },
  worktree: { type: "string" }, rounds: { type: "string" }, risk: { type: "string" }, "review-model": { type: "string" }, fresh: { type: "boolean" },
  days: { type: "string" }, by: { type: "string" }, state: { type: "string" }, since: { type: "string" }, limit: { type: "string" }, help: { type: "boolean", short: "h" },
} as const;
type Flag = keyof typeof OPTIONS;
type Values = Partial<Record<Flag, string | boolean>>;
type Params = Record<string, unknown>;

/** The usage line is the contract (docs/design/09-tasks-cli.md); the flags a
 *  command accepts are read off it, so the two cannot drift. */
const COMMANDS: Record<string, { usage: string; help: string }> = {
  run: {
    usage: "run [--prompt <text|-> --model <tier|model|?> | --bash <script>] [--run <id> [--after | --rounds <n> --risk <risk>] [--fresh]] [--task-id <id>] [--session <id>]\n" +
      "        [--thinking <level>] [--role lead [--design]] [--worktree <branch>] [--rounds <n>] [--risk mechanical|low|routine|high] [--review-model <tier|model>]\n" +
      "        [--cwd <dir>] --name <text> [--item <problem>] [--timeout <seconds>]\n" +
      "        [--callback origin|none|steer] [--callback-session <id>] [--join all|first] [--member <flags…>]… [--json]",
    help: "a new run (--prompt | --bash | --task-id | --session … --prompt), a batch (--member), or a prompt on an existing one (--run)",
  },
  save: {
    usage: "save [--task-id <id>] --name <text> (--prompt <text|-> --model <tier|model> | --bash <script>)\n" +
      "        [--cron \"<expr>\" --tz <zone> | --watch <script> --every <seconds> [--repeat]]\n" +
      "        [--cwd <dir>] [--timeout <seconds>] [--thinking <level>] [--callback-session <id|none>]",
    help: "file a definition the operator sees, or update one by --task-id; no trigger means manual; results reach the continuous conversation unless --callback-session",
  },
  list: { usage: "list", help: "stored definitions with nextRun and lastRun, as JSON" },
  pause: { usage: "pause --task-id <id>", help: "stop a definition's schedule; run --task-id still runs it" },
  resume: { usage: "resume --task-id <id>", help: "restart a paused definition's schedule" },
  archive: { usage: "archive --task-id <id>", help: "retire a definition for good" },
  runs: {
    usage: "runs [--state <state>[,<state>…]] [--since <n>m|h|d] [--limit <n>]",
    help: "the runs you launched (in the continuous conversation, any of its sessions): in flight, then finished within --since (24h), at most --limit (20, up to 200), as JSON",
  },
  stats: {
    usage: `stats [--days <n>] [--by ${STATS_BY.join("|")}] [--limit <n>]`,
    help: "finished agent runs of the last n days (30) by launch tier, role and model, or --by one other key: runs, tokens and model time, context against the compaction point, and the goals ended by --risk and --rounds, as JSON; item and run answer the 20 that spent most uncached tokens unless --limit",
  },
  cancel: { usage: "cancel (--run <id> | --group <id>)", help: "a run or a group, descendants included" },
  recover: { usage: "recover (--run <id> | --group <id>) --reason <text>", help: "a finished result after its callback settled; never a progress check" },
};

const USAGE = [
  "usage: pier task <command> … — subagents and scheduled tasks (skills/pier-tasks)",
  ...Object.values(COMMANDS).map(({ usage, help }) => `  ${usage}\n      ${help}`),
  "`--prompt -` reads stdin. A run's receipt is one line, `<state> <runId> · <where the result goes>` (its JSON with --json), any other answer one line of JSON (`--model ?` one pin per line), exit 0; a refusal is one `task:` line, exit 1.",
].join("\n");

/** Flags that belong to the batch, never to one member. */
const GROUP_FLAGS: Flag[] = ["join", "callback", "callback-session", "item"];

const processIo: TaskCliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  stdin: () => readFileSync(0, "utf8"),
};

class ArgvError extends Error {}
const refuse = (message: string): never => {
  throw new ArgvError(message);
};

const compact = (value: Record<string, unknown>): Params =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

const flagsOf = (values: Values): Flag[] => (Object.keys(values) as Flag[]).filter((flag) => flag !== "help");

const seconds = (flag: Flag, raw: string | boolean | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) refuse(`--${flag} must be a positive whole number of seconds`);
  // parseDraft's bound, here so no worktree is made for a run it then refuses.
  if (flag === "timeout" && n > 86_400) refuse("--timeout must be at most 86400 seconds");
  return n;
};

/** `launch` as the server takes it: `model` is a menu name it resolves. */
const launchOf = (v: Values): Params | undefined => {
  if (v["review-model"] !== undefined && v.rounds === undefined && v.worktree === undefined) refuse("--review-model applies beside --rounds or --worktree");
  const rounds = roundsOf(v);
  if (v.risk !== undefined && (rounds === 0 || (rounds === undefined && v.worktree === undefined))) refuse("--risk applies beside --rounds 1-9 or --worktree");
  const launch = compact({ model: v.model, thinking: v.thinking, role: v.role, design: v.design, worktree: v.worktree, rounds, risk: v.risk, reviewModel: v["review-model"] });
  return Object.keys(launch).length ? launch : undefined;
};

const roundsOf = (v: Values): number | undefined =>
  v.rounds === undefined ? undefined : /^\d$/.test(String(v.rounds)) ? Number(v.rounds) : refuse("--rounds must be a whole number from 0 to 9");

/** What an existing run or session keeps, named so the refusal says why dropping the flag loses nothing. */
const KEPT: Partial<Record<Flag, string>> = { name: "its name", cwd: "its directory", model: "its model", thinking: "its thinking level", role: "its role", design: "its role" };
const kept = (flag: Flag): string => (KEPT[flag] ? `, which keeps ${KEPT[flag]}` : "");

/** Argv is split at each bare `--member`; a value equal to it is unreachable,
 *  since parseArgs (strict) refuses option-like values anyway. */
function segments(argv: string[]): string[][] {
  const out: string[][] = [[]];
  for (const arg of argv) {
    if (arg === "--member") out.push([]);
    else out.at(-1)!.push(arg);
  }
  return out;
}

type Receipt = { runId?: string; groupId?: string; state?: string; next?: string; members?: { runId: string }[]; delivery?: string; reason?: string; run?: Receipt; message?: { runId: string; state: string; error: string | null } };

/** A run's receipt in one line: the ids and where the result goes are all a model keeps of it. */
function receiptLine(result: unknown): string | undefined {
  const r = result as Receipt | null;
  if (r?.run) return `${r.reason ? `resumed in a new session (${r.reason})` : "resumed"}: ${receiptLine(r.run) ?? JSON.stringify(r.run)}`;
  if (r?.message) return `${r.delivery ?? "message"} → run ${r.message.runId} · ${r.message.state}${r.message.error ? `: ${r.message.error}` : ""}`;
  if (r?.groupId && r.members) return `${r.state} group ${r.groupId}: ${r.members.map((m) => m.runId).join(", ")} · ${r.next}`;
  return r?.runId ? `${r.state} ${r.runId} · ${r.next}` : undefined;
}

export async function runTaskCli(argv: string[], post: TaskPost, io: TaskCliIo = processIo): Promise<number> {
  const [name, ...all] = argv;
  // `--json` shapes the output, never the request: it is taken off before argv is read.
  const json = name === "run" && all.includes("--json");
  const rest = json ? all.filter((arg) => arg !== "--json") : all;
  if (!name || name === "--help" || name === "-h") {
    io.stdout(USAGE);
    return name ? 0 : 2;
  }
  const cmd = COMMANDS[name];
  // One line: a shell's `tail` keeps the reason, and the reason names the fix; the usage is --help's.
  const usage = (message: string): number => {
    io.stderr(`task: ${message}`);
    return 2;
  };
  if (!cmd) return usage(`unknown command "${name}"; commands: ${Object.keys(COMMANDS).join(", ")}`);
  const allowed = new Set((cmd.usage.match(/--[a-z-]+/g) ?? []).map((flag) => flag.slice(2)));
  let params: Params;
  try {
    const parsed = (name === "run" ? segments(rest) : [rest]).map((args) => {
      const values = parseArgs({ args, options: OPTIONS, allowPositionals: false, strict: true }).values as Values;
      const stray = flagsOf(values).find((flag) => !allowed.has(flag));
      return stray ? refuse(`--${stray} is not an option of ${name}`) : values;
    });
    if (parsed.some((values) => values.help)) {
      io.stdout(`pier task ${cmd.usage}\n    ${cmd.help}`);
      return 0;
    }
    params = build(name, parsed, io);
  } catch (err) {
    return usage(err instanceof Error ? err.message : String(err));
  }
  const { status, body } = await post(params);
  if (status === 200) {
    // Compact: the reader is a model, and the ids are what it keeps; an answer
    // the server already wrote in lines (`--model ?`) is printed as it came.
    io.stdout(typeof body.result === "string" ? body.result : (name === "run" && !json && receiptLine(body.result)) || JSON.stringify(body.result));
    // A full page looks the same as "that is all" unless it says otherwise.
    if (params.operation === "runs" && Array.isArray(body.result) && body.result.length === params.limit) {
      io.stderr(`task: ${String(params.limit)} shown, the --limit; there may be more (--state, --since, --limit)`);
    }
    return 0;
  }
  io.stderr(`task: ${body.error ?? `socket answered ${String(status)}`}`);
  return 1;
}

/** Argv → the exact params object, or an ArgvError before the socket is touched. */
function build(name: string, parsed: Values[], io: TaskCliIo): Params {
  let stdinReads = 0;
  const text = (raw: string | boolean | undefined): string | undefined => {
    if (raw !== "-") return raw === undefined ? undefined : String(raw).trim() ? String(raw) : refuse("--prompt is empty");
    if (stdinReads++) refuse("only one --prompt may read stdin (-)");
    // An agent's shell has no TTY: a `-` with nothing piped is an empty prompt, named here rather than by the server.
    return io.stdin() || refuse("--prompt - read nothing from stdin");
  };
  if (parsed.some((v) => v.model === "?")) return { operation: "run", launch: { model: "?" } };
  const [values, ...members] = parsed as [Values, ...Values[]];
  if (name === "list") return { operation: name };
  if (name === "runs") {
    const since = values.since === undefined ? undefined : /^(\d+)([mhd])$/.exec(String(values.since)) ?? refuse("--since takes <n>m, <n>h or <n>d");
    const limit = Number(values.limit ?? 20);
    if (!(Number.isInteger(limit) && limit > 0)) refuse("--limit must be a positive whole number");
    return compact({
      operation: "runs",
      states: values.state === undefined ? undefined : String(values.state).split(","),
      since_ms: since && Number(since[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[since[2] as "m" | "h" | "d"],
      limit,
    });
  }
  if (name === "stats") {
    const days = Number(values.days ?? 30);
    if (!(Number.isInteger(days) && days > 0)) refuse("--days must be a positive whole number");
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) refuse("--limit must be a positive whole number");
    if (values.by !== undefined && !(STATS_BY as readonly unknown[]).includes(values.by)) refuse(`--by takes one of ${STATS_BY.join(", ")}`);
    return compact({ operation: "stats", days, by: values.by, limit });
  }
  if (name === "cancel" || name === "recover") {
    if ((values.run === undefined) === (values.group === undefined)) refuse(`${name} takes exactly one of --run or --group`);
    if (name === "recover" && values.reason === undefined) refuse("recover needs --reason");
    return compact({ operation: name, run_id: values.run, group_id: values.group, reason: values.reason });
  }
  if (name === "save") return saveParams(values, text);
  if (name === "pause" || name === "resume" || name === "archive") {
    return { operation: name, task_id: values["task-id"] ?? refuse(`${name} needs --task-id`) };
  }

  /** One new run, in the three shapes `tasks[]` accepts. A saved
   *  definition runs as is: batch defaults pass it by, its own flags are refused. */
  const entry = (v: Values, own = v): Params => {
    const goal = (["worktree", "rounds"] as const).find((flag) => v[flag] !== undefined);
    if (goal) {
      const beside = (["bash", "task-id", "session"] as const).find((flag) => v[flag] !== undefined);
      if (beside) refuse(`--${goal} applies to a fresh --prompt run, not beside --${beside}`);
    }
    // A lead's --worktree makes its worktree only: its goal is its own review.
    const review = (["rounds", "risk", "review-model"] as const).find((flag) => v[flag] !== undefined);
    if (review && v.role !== undefined) refuse(`--${review} applies to a worker, not beside --role`);
    const launch = launchOf(v);
    const timeoutSeconds = seconds("timeout", v.timeout);
    if (v["task-id"] !== undefined) {
      const extra = flagsOf(own).find((flag) => ["prompt", "bash", "session", "cwd", "model", "thinking", "role", "design", "worktree", "rounds", "risk", "review-model", "name", "timeout"].includes(flag));
      if (extra) refuse(`--${extra} does not apply to a saved definition (--task-id)`);
      return { task_id: v["task-id"] };
    }
    if (v.bash !== undefined) {
      if (v.prompt !== undefined) refuse("a run takes exactly one of --prompt or --bash");
      if (launch) refuse("--model/--thinking/--role/--design apply to a prompt, not --bash");
      if (v.session !== undefined) refuse("--session continues an agent session; --bash is a command, not a turn");
      return compact({ name: v.name, timeoutSeconds, action: compact({ type: "bash", script: v.bash, cwd: v.cwd }) });
    }
    const prompt = text(v.prompt) ?? refuse("a new run needs --prompt, --bash or --task-id");
    if (v.session === undefined) {
      if (v.name === undefined || !String(v.name).trim()) refuse("a new run needs --name: the session's title, a few words in the user's language naming this step, not the item's problem");
      return compact({ prompt, cwd: v.cwd, launch, name: v.name, timeoutSeconds });
    }
    const fresh = (["cwd", "model", "thinking", "role", "design"] as const).find((flag) => v[flag] !== undefined);
    if (fresh) refuse(`--${fresh} does not apply to --session ${String(v.session)}${kept(fresh)}: drop it, or drop --session for a fresh run`);
    return compact({ name: v.name, timeoutSeconds, action: compact({ type: "agent", session: { mode: "reuse", sessionId: v.session }, prompt, launch }) });
  };
  const delivery = compact({ callback: values.callback, callback_session_id: values["callback-session"], item: values.item });

  if (values.run !== undefined) {
    if (members.length) refuse("--run addresses one existing run; --member starts new ones");
    // Beside --run, --rounds opens a new goal of that many reviews on an ended goal's root.
    if (values.rounds !== undefined && values.after) refuse("--rounds resumes an ended goal's root; --after queues behind a running turn");
    const alone = (["review-model", "risk"] as const).find((flag) => values[flag] !== undefined);
    if (alone && values.rounds === undefined) refuse(`--${alone} beside --run applies with --rounds`);
    if (values.fresh && values.after) refuse("--fresh continues an ended run; --after queues behind a running turn");
    const extra = flagsOf(values).find((flag) => !["run", "after", "rounds", "risk", "review-model", "fresh", "prompt", "callback", "callback-session", "item"].includes(flag));
    const model = extra === "model" || extra === "thinking" ? "; another model or thinking level is a new run, --cwd <its worktree>" : "";
    if (extra) refuse(`--${extra} does not apply to --run ${String(values.run)}${kept(extra)}: drop it and resend${model}`);
    const message = text(values.prompt) ?? refuse("--run needs --prompt");
    return compact({ operation: "message", run_id: values.run, message, after: values.after || undefined, rounds: roundsOf(values), risk: values.risk, review_model: values["review-model"], fresh: values.fresh || undefined, ...delivery });
  }
  if (values.after) refuse("--after applies to --run only");
  if (values.fresh) refuse("--fresh applies to --run only");
  if (members.length) {
    if (members.length < 2) refuse("a batch needs at least two --member");
    if (values["task-id"] !== undefined) refuse("--task-id names one member's definition; put it after a --member");
    const grouped = members.find((m) => flagsOf(m).some((flag) => GROUP_FLAGS.includes(flag)));
    if (grouped) refuse(`--${flagsOf(grouped).find((flag) => GROUP_FLAGS.includes(flag))!} belongs before the first --member`);
    const defaults = Object.fromEntries(Object.entries(values).filter(([flag]) => !GROUP_FLAGS.includes(flag as Flag)));
    return compact({ operation: "run", tasks: members.map((m) => entry({ ...defaults, ...m }, m)), join: values.join, ...delivery });
  }
  if (values.join !== undefined) refuse("--join applies to a batch (--member)");
  const single = entry(values);
  if (single.task_id !== undefined || single.action === undefined) return { operation: "run", ...single, ...delivery };
  return { operation: "run", task: single, ...delivery };
}

function saveParams(v: Values, text: (raw: string | boolean | undefined) => string | undefined): Params {
  if ((v.prompt === undefined) === (v.bash === undefined)) refuse("save takes exactly one of --prompt or --bash");
  const cron = v.cron !== undefined || v.tz !== undefined;
  const watch = v.watch !== undefined || v.every !== undefined || v.repeat !== undefined;
  if (cron && watch) refuse("a task has one trigger: --cron/--tz or --watch/--every/--repeat");
  if (cron && (v.cron === undefined || v.tz === undefined)) refuse("--cron and --tz go together");
  if (watch && (v.watch === undefined || v.every === undefined)) refuse("--watch and --every go together");
  const launch = launchOf(v);
  if (launch && v.bash !== undefined) refuse("--model/--thinking apply to a prompt, not --bash");
  const trigger = cron
    ? { type: "cron", expression: v.cron, timezone: v.tz }
    : watch
      ? compact({ type: "watch", script: v.watch, cwd: v.cwd, intervalSeconds: seconds("every", v.every), mode: v.repeat ? "repeat" : "once" })
      : { type: "manual" };
  const task = compact({
    name: v.name,
    timeoutSeconds: seconds("timeout", v.timeout),
    trigger,
    callback: v["callback-session"] === undefined
      ? { type: "conversation" }
      : v["callback-session"] === "none" ? { type: "none" } : { type: "session", sessionId: v["callback-session"] },
    ...(v.bash === undefined
      ? { prompt: text(v.prompt), cwd: v.cwd, launch }
      : { action: compact({ type: "bash", script: v.bash, cwd: v.cwd }) }),
  });
  return compact({ operation: "save", task_id: v["task-id"], task });
}

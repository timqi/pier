// What a turn did besides speak: the per-turn Activity group (thinking + tool
// steps) and the background runs, rendered as chips in the reply bubble's chip
// row (chat.ts): a run chip opens the run's session, as does a callback that is
// its session's own reply; the others fold over their detail.

import { Check, Clock, Minus, Pause, RefreshCcw, X, type IconNode } from "lucide";
import { icon } from "./icons.js";
import { getJson } from "./api.js";
import type { ChatDeps } from "./chat.js";
import { detailsRow, h, STREAM_PAINT_MS } from "./dom.js";
import { MAX_STEP_OUTPUT } from "../../core/types.js";
import type { ActivityStep, BackgroundRun, RunModel } from "../../core/types.js";

/** Handed over at init rather than imported: chat.ts imports this module, and
 *  importing it back is a runtime cycle. */
interface TurnsPane {
  el: HTMLElement;
  scroll: (force?: boolean) => void;
  /** A whole snapshot is being replayed: no step may measure layout. */
  bulk: () => boolean;
  /** A chip and its detail into the turn's bubble: the tail while it is still
   *  this turn's, else a new one opened there. `join`: a run chip joins the
   *  tail bubble even after its text landed; `alone`: a closed bubble of its
   *  own; a bubble: that one. */
  chip: (chip: HTMLElement, detail: HTMLElement | null, place?: "join" | "alone" | HTMLElement) => void;
}

let deps: ChatDeps;
let turns: TurnsPane;

/** Wired by initChat — the two modules share one deps object. */
export function initTurnActivity(d: ChatDeps, pane: TurnsPane): void {
  deps = d;
  turns = pane;
}

// --- the run head ---------------------------------------------------------------------
// Every card that names a run, here and in chat.ts, says the same things in
// the same places.

const shortId = (id: string): string => id.slice(0, 8);

interface RunHead {
  glyph?: Element;
  /** The kind of card or the run's state, whichever the card is about;
   *  absent under a chip that already says it. */
  label?: string;
  labelCls: string;
  taskName?: string;
  /** What the run worked on, as it recorded it: one badge, `tier · id · level`. */
  model?: RunModel;
  /** Absent on a card no run produced (a session seed). */
  runId?: string;
  /** The session doing the work when it is not this one; "console" is nobody. */
  sessionId?: string | null;
  /** A failed or interrupted run's first line. */
  failure?: string;
}

/** Quiet card body; the coloured edge and labelled chip carry type/status. */
export const runCard = (tone: string): HTMLElement => h("div", `system-card relative rounded-xl px-3 py-2.5 ${tone}`);
export const runBody = (text: string): HTMLElement =>
  h("div", "mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-normal text-neutral-500", text);

/** `/status`'s text names a run as `run <id8>…` (core/reply.ts `openRunText`);
 *  each one whose session `sessions` carries opens it — in the chat card and the Status panel. */
export function linkRuns(content: HTMLElement, sessions: Record<string, string>, open: (sessionId: string) => void): void {
  const text = content.textContent ?? "";
  const parts: (Node | string)[] = [];
  let at = 0;
  for (const m of text.matchAll(/\brun ([\w-]+)(…?)/g)) {
    const [token, id = "", cut] = m;
    const matches = Object.keys(sessions).filter((r) => (cut ? r.startsWith(id) : r === id));
    if (matches.length > 1) {
      parts.push(text.slice(at, m.index), h("span", "", `${token} (ambiguous run prefix — cannot locate session)`));
      at = m.index + token.length;
      continue;
    }
    const runId = matches[0];
    if (!runId) continue;
    const link = h("button", "text-indigo-600 hover:underline", token);
    link.setAttribute("type", "button");
    link.title = `Open run ${runId}'s session`;
    link.onclick = () => open(sessions[runId]!);
    parts.push(text.slice(at, m.index), link);
    at = m.index + token.length;
  }
  if (parts.length) content.replaceChildren(...parts, text.slice(at));
}

/** Anything the caller appends after this lands right of the ids. */
export function runHead(o: RunHead): HTMLElement {
  const head = h("div", "run-head flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-neutral-500");
  if (o.glyph) head.append(o.glyph);
  if (o.label) head.append(h("span", `run-label flex-none font-semibold ${o.labelCls}`, o.label));
  // `basis-0`: a wrapping flex row breaks before it shrinks an item, and a
  // subagent's name is its whole prompt line.
  if (o.taskName) head.append(h("span", "min-w-0 grow basis-0 truncate text-[13px] font-medium text-neutral-800 max-md:order-1 max-md:basis-full max-md:whitespace-normal max-md:line-clamp-2", o.taskName));
  if (o.failure) {
    const failure = h("span", `run-failure min-w-0 truncate text-[13px] ${o.labelCls}`, o.failure);
    failure.title = o.failure;
    head.append(failure);
  }
  const { tier, model, thinking } = o.model ?? {};
  if (tier || model || thinking) {
    const badge = h("span", "run-model font-mono text-neutral-500");
    if (tier) badge.append(h("span", "run-tier", tier));
    if (model) badge.append(h("span", "run-model-id", model.id));
    if (thinking) badge.append(h("span", "run-thinking", thinking));
    badge.title = [tier && `Tier ${tier}`, model && `${model.provider} / ${model.id}`, thinking && `Reasoning ${thinking}`].filter(Boolean).join(" · ");
    head.append(h("span", "run-model-line flex-none", badge));
  }
  const meta = h("div", "run-meta ml-auto flex min-w-0 flex-wrap items-center gap-x-2 font-mono");
  // The run id is text; the indigo session chip is the link. What each is
  // stays in its tooltip.
  if (o.runId) {
    const run = h("span", "run-id flex-none", shortId(o.runId));
    run.title = `Run ${o.runId}`;
    meta.append(run);
  }
  if (o.sessionId && o.sessionId !== "console") {
    const id = o.sessionId;
    const session = h("button", "run-session flex-none cursor-pointer text-indigo-600 hover:underline pointer-coarse:min-h-11", shortId(id));
    session.title = `Open session ${id}`;
    session.onclick = () => deps.select(id);
    meta.append(session);
  }
  head.append(meta);
  return head;
}

// --- chips ------------------------------------------------------------------------
// A chip with a detail is its fold: the button naming one thing the turn did,
// and while open its detail lies under the chip row. Every chip starts closed
// and opens only by its own click, closing any other open chip in its row: one
// detail per bubble; a run's session opens its running steps (ensureActivity).
// A replayed steps log fetches its detail on the first one.

/** What a chip says; a chip re-painted keeps its element, detail and state.
 *  A run chip or an `ownReply` callback is drawn without a detail: it navigates, it does not fold. */
interface ChipSpec {
  /** The chip's one colour: the text is grey metadata whatever the state. */
  glyph?: Element;
  /** Absent where the glyph says it all (a run that succeeded, a callback's kind). */
  label?: string;
  /** The run's name. */
  name?: string;
  /** The whole sentence the glyph and the name stand for. */
  title?: string;
}

const CHIP_CLASS = "chip inline-flex max-w-full items-center gap-1 text-left text-[11px] text-neutral-500";
const chipDetails = new WeakMap<Element, HTMLElement>();
const lazyLoaders = new WeakMap<Element, () => void>();

export function chip(o: ChipSpec, detail?: HTMLElement): HTMLElement {
  const el = h("button", CHIP_CLASS);
  el.setAttribute("type", "button");
  paintChip(el, o);
  if (detail) foldOver(el, detail);
  return el;
}

function foldOver(el: HTMLElement, detail: HTMLElement): void {
  detail.hidden = true;
  chipDetails.set(el, detail);
  el.setAttribute("aria-expanded", "false");
  el.onclick = () => setChipOpen(el, detail.hidden === true);
}

export function paintChip(el: HTMLElement, o: ChipSpec): void {
  if (o.title) el.title = o.title;
  el.replaceChildren(
    ...(o.glyph ? [o.glyph] : []),
    ...(o.label ? [h("span", "flex-none", o.label)] : []),
    ...(o.name ? [h("span", "chip-name min-w-0 truncate", o.name)] : []),
  );
}

export function setChipOpen(el: HTMLElement, open: boolean): void {
  const detail = chipDetails.get(el);
  if (!detail) return;
  if (open) for (const other of el.parentElement?.children ?? []) {
    if (other !== el && other.hasAttribute("data-open")) setChipOpen(other as HTMLElement, false);
  }
  detail.hidden = !open;
  el.setAttribute("aria-expanded", String(open));
  el.toggleAttribute("data-open", open);
  if (open) lazyLoaders.get(el)?.();
}

// --- background runs (detached task calls made from this session) ------------------

/** Run state colours are shared by detached runs and callback summaries. */
export const STATE_STYLE: Record<BackgroundRun["state"], { edge: string; label: string; glyph: IconNode | null }> = {
  queued: { edge: "border-l-amber-400", label: "text-amber-700", glyph: Clock },
  running: { edge: "border-l-sky-500", label: "text-sky-700", glyph: null },
  succeeded: { edge: "border-l-green-500", label: "text-green-700", glyph: Check },
  failed: { edge: "border-l-red-500", label: "text-red-600", glyph: X },
  cancelled: { edge: "border-l-neutral-300", label: "text-neutral-500", glyph: Minus },
  interrupted: { edge: "border-l-amber-400", label: "text-amber-700", glyph: Pause },
  skipped: { edge: "border-l-neutral-300", label: "text-neutral-500", glyph: Minus },
};

/** Running is a still dot, never a spinner: a run lasts minutes, and an endless
 *  animation repaints the page for all of them. */
export const runningDot = (): HTMLElement => h("span", "running-dot mx-0.5 h-2 w-2 flex-none rounded-full bg-sky-500");

export const stateGlyph = (state: BackgroundRun["state"]): HTMLElement | SVGElement => {
  const glyph = STATE_STYLE[state].glyph;
  return glyph ? icon(glyph, `h-3 w-3 flex-none ${STATE_STYLE[state].label}`) : runningDot();
};

/** A chip's state in words only where the glyph alone would undersell it: a
 *  success and a running dot need none; a failure, a cut or a wait says so. */
export const stateWord = (state: BackgroundRun["state"]): { label?: string } =>
  state === "succeeded" || state === "running" ? {} : { label: state };

const runChips = new Map<string, HTMLElement>();

/** A run chip opens the run's session, where its prompt, model and stop are;
 *  queued, it has none yet and does nothing, its glyph and word saying why. */
export function renderBackgroundRun(run: BackgroundRun): void {
  // Chips leave the pane without telling us (rewind, trim); one held here
  // after the pane let go is where the trimmed DOM survives.
  for (const [id, el] of runChips) if (!el.isConnected) runChips.delete(id);
  let el = runChips.get(run.runId);
  const fresh = !el;
  const session = run.targetSessionId === "console" ? null : run.targetSessionId;
  const spec = { glyph: stateGlyph(run.state), ...stateWord(run.state), name: run.taskName, title: `run ${run.state} · ${run.taskName}${run.targetSessionId === null ? " · no session yet" : ""}` };
  if (!el) {
    el = chip(spec);
    el.dataset.kind = "background-run";
    if (run.goalId) el.dataset.goal = run.goalId;
    el.dataset.task = run.taskId;
    el.dataset.run = run.runId;
    runChips.set(run.runId, el);
  } else paintChip(el, spec);
  el.dataset.state = run.state;
  (el as HTMLButtonElement).disabled = !session;
  el.onclick = session ? () => deps.select(session) : null;
  // Pier launched it, not the reply at the tail: it joins the bubble of its
  // goal's latest chip, or outside a goal its task's (a lead's earlier run).
  if (fresh && run.byPier) turns.chip(el, null, kinBubble(run) ?? "alone");
  else if (fresh) turns.chip(el, null, "join");
  turns.scroll();
}

const BUBBLE = "[data-kind='assistant'], [data-kind='error']";

/** A kin chip in a dispatch folded away (foldDispatch) stands for the callback that took it. */
function kinBubble(run: BackgroundRun): HTMLElement | null {
  const kin = [...turns.el.querySelectorAll<HTMLElement>("[data-kind='background-run']")]
    .filter((c) => (run.goalId ? c.dataset.goal === run.goalId : c.dataset.task === run.taskId)).at(-1);
  const bubble = kin?.closest<HTMLElement>(BUBBLE) ?? null;
  return (bubble && foldedInto.get(bubble)?.closest<HTMLElement>(BUBBLE)) ?? bubble;
}

// --- a dispatch folded into its callback ------------------------------------------
// A turn that only launched the runs a callback answers — no body, one quick
// settled steps chip and those runs' chips — says nothing the callback's chip
// does not: its bubble hides, and its log becomes that chip's detail.

const DISPATCH_MAX_STEPS = 3;
const DISPATCH_MAX_SECS = 15;
/** A hidden dispatch bubble → the callback chip that took its log. */
const foldedInto = new WeakMap<Element, HTMLElement>();

/** `bubble`'s steps chip when the bubble is a bare dispatch of `runIds`: no body,
 *  one quick settled steps chip with its log, and only chips of runs in `runIds`. */
function isBareDispatch(bubble: HTMLElement | null, runIds: string[]): HTMLElement | null {
  if (bubble?.dataset.kind !== "assistant" || bubble.hidden || "pending" in bubble.dataset) return null;
  if (![...bubble.children].every((c) => ["chip-row", "chip-details", "reply-face"].some((k) => c.classList.contains(k)))) return null;
  const chips = [...(bubble.querySelector(".chip-row")?.children ?? [])] as HTMLElement[];
  const [group, ...rest] = chips.filter((c) => c.dataset.kind === "activity");
  const runs = chips.filter((c) => c.dataset.kind === "background-run");
  if (!group || rest.length || !chipDetails.has(group) || !runs.length || runs.length + 1 !== chips.length) return null;
  const quick = Number(group.dataset.steps) <= DISPATCH_MAX_STEPS && Number(group.dataset.secs) <= DISPATCH_MAX_SECS;
  if (group.dataset.status !== "done" || !quick) return null;
  return runs.every((r) => runIds.includes(r.dataset.run ?? "")) ? group : null;
}

/** Called before the callback's chip goes in: the row above the tail's pending
 *  bubble, or the tail, is the dispatch. True when `cause` now folds over `card`, the log in it. */
export function foldDispatch(runIds: string[], cause: HTMLElement, card: HTMLElement): boolean {
  const tail = turns.el.lastElementChild as HTMLElement | null;
  const bubble = (tail && "pending" in tail.dataset ? tail.previousElementSibling : tail) as HTMLElement | null;
  const group = isBareDispatch(bubble, runIds);
  const log = group && chipDetails.get(group);
  if (!bubble || !group || !log) return false;
  chipDetails.delete(group);
  log.hidden = false;
  delete log.dataset.tall; // at most DISPATCH_MAX_STEPS rows: never tall enough to cap
  const head = [stepCount(Number(group.dataset.steps)), `${group.dataset.secs}s`].filter(Boolean).join(" · ");
  card.append(h("div", "mt-2 mb-1 text-[11px] text-neutral-500", `dispatched · ${head}`), log);
  if (!chipDetails.has(cause)) foldOver(cause, card);
  const load = lazyLoaders.get(group);
  if (load) lazyLoaders.set(cause, () => {
    lazyLoaders.delete(cause);
    load();
  });
  bubble.hidden = true;
  bubble.dataset.dispatchFolded = ""; // not a row to land on, stamp or stop a topic at (chat, main, topics)
  foldedInto.set(bubble, cause);
  return true;
}

// --- activity group ------------------------------------------------------------------

type ActivityStatus = "running" | "done" | "failed" | "interrupted" | "restarted";

interface ToolRow {
  el: HTMLDetailsElement;
  statusEl: HTMLElement;
  outputPre: HTMLElement;
}

interface Activity {
  /** The steps chip, `data-kind="activity"`; its detail is `rowsEl`, the log. */
  chip: HTMLElement;
  statusIcon: HTMLElement | SVGElement;
  headline: HTMLElement;
  rowsEl: HTMLElement;
  toolRows: Map<string, ToolRow>;
  thinking: Thinking | null;
  steps: number;
  tools: number;
  failedSteps: number;
  startTs: number;
  sawError: boolean; // turn-level error event — fails the whole group
}

let activity: Activity | null = null; // the live (running) group

/** Run sessions whose reader closed the log that opened by itself: a reload
 *  must not open it on them again. */
const keptClosed = new Set<string>();

// --- the thinking row -----------------------------------------------------------------
// Painted on the stream's cadence like the reply text: per token it would
// re-read and re-split the whole tail for a row most turns never open.

/** `text` is everything the row has been handed, painted or not. */
interface Thinking {
  pre: HTMLElement;
  summary: HTMLElement;
  text: string;
}

/** The row deltas are accumulating into. Outlives `activity.thinking`, which a
 *  tool call clears: the tail still owed then belongs to *this* row's pre. */
let think: Thinking | null = null;
let thinkTimer: ReturnType<typeof setTimeout> | null = null;
let thinkDirty = false;

function drawThinking(row = think): void {
  if (!row) return;
  row.text = row.text.slice(-4000);
  row.pre.textContent = row.text;
  // Markdown emphasis and heading marks on the label line read as noise.
  const line = (row.text.split("\n").filter(Boolean).pop() ?? "").replace(/^[\s*_#]+|[\s*_]+$/g, "") || "thinking…";
  const label = row.summary.lastElementChild as HTMLElement;
  label.textContent = line.length > 90 ? "…" + wordTail(line, 90) : line;
}

/** A cut inside a word moves on to the next word; CJK, written without spaces, is cut by character. */
function wordTail(line: string, max: number): string {
  const tail = line.slice(-max);
  const space = tail.search(/\s/);
  const midWord = /^(?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])[\p{L}\p{N}'’_-]){2}$/u.test(line.slice(-max - 1, -max + 1));
  return (midWord && space >= 0 && space < max / 2 ? tail.slice(space) : tail).trimStart();
}

/** Leading-edge then coalesced, the same shape chat.ts paints text with. */
function paintThinking(): void {
  if (thinkTimer) {
    thinkDirty = true;
    return;
  }
  thinkDirty = false;
  drawThinking();
  thinkTimer = setTimeout(() => {
    thinkTimer = null;
    if (thinkDirty) paintThinking();
  }, STREAM_PAINT_MS);
}

/** Each place a row stops receiving text paints what the last tick still held. */
function flushThinking(): void {
  if (thinkTimer) clearTimeout(thinkTimer);
  thinkTimer = null;
  if (thinkDirty) drawThinking();
  thinkDirty = false;
}

/** Keyed by the steps chip so a transcript reload collects them with it. */
interface DetailRow {
  tool: string;
  call: string;
  preview: HTMLElement;
  argsPre: HTMLElement;
  outputPre: HTMLElement;
}
const detailRows = new WeakMap<HTMLElement, DetailRow[]>();
const rowsOf = (group: HTMLElement): DetailRow[] => {
  const rows = detailRows.get(group) ?? [];
  detailRows.set(group, rows);
  return rows;
};

/** A chat row is going in below: later steps belong to a new group underneath,
 *  or work shows above the answer it came after. A group still waiting on a
 *  tool result stays open for that tool-end. */
export function sealActivity(): void {
  if (activity && !activity.toolRows.size) finishActivity("done");
}

/** A group still collecting steps (a tool result owed): the turn is not over,
 *  so a row going in now is not its result. */
export const activityLive = (): boolean => activity !== null;

/** Reset before a session snapshot re-render (chat.ts resetChat). */
export function resetActivity(): void {
  activity = null;
  think = null; // the pre it was painting goes with the pane
  flushThinking();
  runChips.clear();
}

/** The steps chip's glyph names the outcome in its colour; running is the sky still dot, like a background run. */
const STATUS_ICON: Record<Exclude<ActivityStatus, "running" | "done">, [IconNode, string]> = {
  failed: [X, "text-red-600"],
  interrupted: [Pause, "text-amber-700"],
  // Pier's own stop cut it, and the next turn continues it: no failure.
  restarted: [RefreshCcw, "text-neutral-500"],
};

function statusIconEl(status: ActivityStatus): HTMLElement | SVGElement {
  if (status === "running") return runningDot();
  // Done is the common case and has nothing to say — the step count is the
  // whole message, so only the states that want attention carry a glyph.
  if (status === "done") return h("span", "hidden");
  const [glyph, cls] = STATUS_ICON[status];
  return icon(glyph, `h-3 w-3 flex-none ${cls}`);
}

/** `running`: a live turn's group, not a settled one replayed. */
function ensureActivity(ts: number, running = true): Activity {
  if (activity) return activity;
  const statusIcon = statusIconEl("running");
  // Caps at ~10 step rows, then scrolls: an opened log can't swallow the chat.
  const rowsEl = h("div", "activity-log flex max-h-64 flex-col gap-1 overflow-y-auto overscroll-contain rounded-xl px-2 py-1.5 text-[12px] leading-normal ring-1 ring-inset ring-neutral-200 bg-black/[0.02] dark:bg-neutral-100");
  const el = chip({ glyph: statusIcon, label: "steps" }, rowsEl);
  const headline = el.lastElementChild as HTMLElement;
  headline.classList.add("min-w-0", "truncate");
  el.dataset.kind = "activity";
  el.dataset.status = "running";
  tailFollow(el, rowsEl);
  turns.chip(el, rowsEl);
  // A run's session is opened to watch it work: while its one bubble runs,
  // the log is open and as tall as the pane.
  if (running && !deps.continuous() && turns.el.querySelectorAll("[data-kind='assistant']").length === 1) {
    rowsEl.dataset.tall = "";
    const id = deps.sessionId();
    if (!id || !keptClosed.has(id)) {
      setChipOpen(el, true);
      // A replay measures nothing (tailSteps); its tail lands once the snapshot is in.
      queueMicrotask(() => {
        if (!rowsEl.hidden && rowsEl.dataset.follow) rowsEl.scrollTop = rowsEl.scrollHeight;
      });
    }
  }
  turns.scroll();
  activity = { chip: el, statusIcon, headline, rowsEl, toolRows: new Map(), thinking: null, steps: 0, tools: 0, failedSteps: 0, startTs: ts, sawError: false };
  return activity;
}

/** Text a tool or reasoning boundary confirmed as an update, not the reply:
 *  it leaves the bubble for the log (chat.ts finalizeStreaming). */
export function activityProgress(ts: number, text: string): void {
  const a = ensureActivity(ts);
  flushThinking();
  a.thinking = null;
  a.steps += 1;
  a.rowsEl.append(progressRow(text));
  activityHeadline(a, "running", "writing…");
  tailSteps(a);
  turns.scroll();
}

function progressRow(text: string): HTMLElement {
  const node = h("div", "whitespace-pre-wrap break-words text-[13px] text-neutral-600", text);
  // 2px edge + pl-5 lands the text on the tool rows' column (px-1 + h-3 chevron + gap-1.5);
  // the hairline is the one mark that says the model is speaking.
  const row = h("div", "border-l-2 border-neutral-200 py-0.5 pl-5", node);
  row.dataset.kind = "progress";
  return row;
}

/** Opening lands on the newest step and a running group follows the tail;
 *  scrolling off the bottom stops the following until they come back down. */
function tailFollow(el: HTMLElement, rowsEl: HTMLElement): void {
  rowsEl.dataset.follow = "1";
  rowsEl.addEventListener("scroll", () => {
    const atBottom = rowsEl.scrollHeight - rowsEl.scrollTop - rowsEl.clientHeight < 24;
    rowsEl.dataset.follow = atBottom ? "1" : "";
  });
  const toggle = el.onclick;
  el.onclick = (ev) => {
    toggle?.call(el, ev);
    const id = deps.sessionId();
    if ("tall" in rowsEl.dataset && id) {
      if (rowsEl.hidden) keptClosed.add(id);
      else keptClosed.delete(id);
    }
    if (rowsEl.hidden) return;
    rowsEl.scrollTop = rowsEl.scrollHeight;
    rowsEl.dataset.follow = "1";
  };
}

/** Skipped on replay and while closed: reading scrollHeight flushes layout for
 *  the whole transcript, once per step, for nothing on screen. */
function tailSteps(a: Activity): void {
  if (turns.bulk() || a.rowsEl.hidden || !a.rowsEl.dataset.follow) return;
  a.rowsEl.scrollTop = a.rowsEl.scrollHeight;
}

const stepCount = (n: number): string => (n ? `${n} step${n === 1 ? "" : "s"}` : "");

function activityHeadline(a: Activity, status: ActivityStatus, latest?: string): void {
  const secs = Math.max(1, Math.round((Date.now() - a.startTs) / 1000));
  // Running is the dot and done has nothing to say: the step count is the whole line.
  const outcome = status === "running" || status === "done" ? "" : status;
  const parts = [outcome, stepCount(a.steps), `${secs}s`, status === "running" ? latest : ""];
  a.headline.textContent = parts.filter(Boolean).join(" · ");
  Object.assign(a.chip.dataset, { status, steps: String(a.steps), secs: String(secs) });
  const icon = statusIconEl(status);
  a.statusIcon.replaceWith(icon);
  a.statusIcon = icon;
}

export function finishActivity(status: ActivityStatus): void {
  if (!activity) return;
  flushThinking(); // the last tokens of the turn are part of the turn
  // Any still-running tool rows were cut short; a log not drawn yet marks its own (drawSteps).
  for (const row of activity.toolRows.values()) {
    if (row.el.dataset.state === "running") toolState(row, "interrupted");
  }
  // One failed step doesn't fail the group — its red row says enough. All-red
  // is reserved for every tool step failing, or a turn-level error (sawError),
  // which wins over a tool it cut short so live and replay agree.
  const allFailed = activity.tools > 0 && activity.failedSteps === activity.tools;
  activityHeadline(
    activity,
    activity.sawError || (allFailed && status === "done") ? "failed"
      : status === "done" && activity.toolRows.size ? "interrupted" : status,
  );
  // A log with nothing in it (a turn cut before its first step) is no disclosure.
  if (!activity.steps) {
    chipDetails.delete(activity.chip);
    activity.chip.removeAttribute("aria-expanded");
    activity.chip.onclick = null;
    activity.rowsEl.remove();
  }
  activity = null;
}

/** A turn-level error event fails the whole group when it closes. */
export function noteTurnError(): void {
  if (activity) activity.sawError = true;
}

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max) + "…" : text);

/** The values tell one call from the next, not the JSON around them: a lone
 *  key's value, else `key=value` pairs; anything not an object, its JSON.
 *  Sliced before the collapse so a 200KB `write` argument isn't regex-scanned
 *  for 100 characters. */
function argsPreview(args: unknown, argsText: string): string {
  const value = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v) ?? "").slice(0, 400).replace(/\s+/g, " ");
  const entries = args && typeof args === "object" && !Array.isArray(args) ? Object.entries(args) : [];
  const text = entries.length === 1 ? value(entries[0]![1])
    : entries.length ? entries.map(([k, v]) => `${k}=${clip(value(v), 48)}`).join(" ")
    : argsText.slice(0, 400).replace(/\s+/g, " ");
  return clip(text, 100);
}

export function activityToolStart(ts: number, id: string, name: string, args: unknown): void {
  const a = ensureActivity(ts);
  a.steps += 1;
  a.tools += 1;
  flushThinking(); // the preceding thinking row stops receiving text here
  a.thinking = null;
  const row = toolRow(a.chip, id, name, args);
  toolState(row, "running");
  a.toolRows.set(id, row);
  a.rowsEl.append(row.el);
  tailSteps(a);
  activityHeadline(a, "running", name);
  turns.scroll();
}

function toolRow(group: HTMLElement, id: string, name: string, args: unknown): ToolRow {
  const argsText = JSON.stringify(args, null, 2) ?? "";
  const statusEl = h("span", "ml-auto flex flex-none");
  // min-w-0, or a flex item's min-content floor keeps an unbreakable argument
  // (a path, a URL) at full width and truncate never gets to run.
  const preview = h("span", "min-w-0 truncate text-neutral-500", argsPreview(args, argsText));
  const { el } = detailsRow("rounded-md px-1 py-0.5 font-mono text-[13px] hover:bg-black/[0.03] dark:hover:bg-neutral-100", [
    h("span", "flex-none font-semibold", name),
    preview,
    statusEl,
  ]);
  const argsPre = h("pre", "max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-black/[0.04] p-1.5 text-[12px] dark:bg-neutral-100", argsText);
  const outputPre = h("pre", "hidden max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded bg-black/[0.04] p-1.5 text-[12px] dark:bg-neutral-100");
  el.append(h("div", "mt-1.5 flex flex-col gap-1 pl-4", argsPre, outputPre));
  // A replayed row arrives without args or output — they are fetched when the
  // group is opened, and this is where that fill writes.
  rowsOf(group).push({ tool: name, call: id, preview, argsPre, outputPre });
  return { el, statusEl, outputPre };
}

/** The row's state is on its element, the glyph its only rendering: the same
 *  vocabulary as a run card's. Failure colours the summary alone, so args and
 *  output below it stay readable. */
function toolState(row: ToolRow, state: "running" | "succeeded" | "failed" | "interrupted"): void {
  row.el.dataset.state = state;
  row.statusEl.replaceChildren(stateGlyph(state));
  row.statusEl.title = state;
  const summary = row.el.firstElementChild as HTMLElement;
  for (const cls of ["rounded", "bg-red-50", "text-red-700"]) summary.classList.toggle(cls, state === "failed");
}

export function activityToolEnd(id: string, isError: boolean, output: string): void {
  const a = activity;
  if (!a) return;
  const row = a.toolRows.get(id);
  a.toolRows.delete(id);
  if (row) {
    endTool(row, isError, output);
    if (isError) a.failedSteps += 1;
  }
  activityHeadline(a, "running");
}

function endTool(row: ToolRow, isError: boolean, output: string): void {
  toolState(row, isError ? "failed" : "succeeded");
  if (!output) return;
  row.outputPre.textContent = output.length > MAX_STEP_OUTPUT ? output.slice(0, MAX_STEP_OUTPUT) + "…" : output;
  row.outputPre.classList.remove("hidden");
}

export function activityThinking(ts: number, text: string): void {
  const a = ensureActivity(ts);
  if (!a.thinking) {
    flushThinking(); // whatever the previous row was still owed
    const { el, row } = thinkingRow();
    a.rowsEl.append(el);
    a.steps += 1;
    a.thinking = row;
    think = a.thinking;
    tailSteps(a);
    activityHeadline(a, "running", "thinking…");
  }
  a.thinking.text += text;
  paintThinking();
}

function thinkingRow(): { el: HTMLElement; row: Thinking } {
  const { el, summary } = detailsRow("rounded-md px-1 py-0.5 text-[13px] italic text-neutral-500 hover:bg-black/[0.03] dark:hover:bg-neutral-100", [
    h("span", "min-w-0 truncate", "thinking…"),
  ]);
  const pre = h("div", "mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap break-words pl-4 not-italic text-neutral-500", "");
  el.append(pre);
  return { el, row: { pre, summary, text: "" } };
}

/** Through the same functions the live stream drives, so a reload shows the
 *  same step count and duration. */
let replaySeq = 0;

export function replayActivity(
  steps: ActivityStep[],
  durationMs = 0,
  live = false,
  /** Index of this turn in the snapshot, for fetching its detail on demand.
   *  Absent only for a group with no turn to point at. */
  turnIndex?: number,
  /** The turn ended on an error: the group settles as failed, as the live one
   *  did; or Pier's stop cut it (ChatTurn.cut). */
  end?: "failed" | "restarted",
  /** The session the turn is read from, when not the one on screen: an earlier member of the conversation. */
  sessionId?: string,
): void {
  const start = Date.now() - durationMs; // headline duration is now - startTs
  // Detail still on the server: fetched on the first open.
  const lazy = turnIndex !== undefined && steps.some((s) => s.kind === "tool" && s.args === undefined);
  const a = ensureActivity(start, live);
  const group = a.chip;
  if (lazy) group.dataset.lazy = "";
  // The turn still running keeps its group open, so the live stream counts on
  // into it instead of opening a second bubble beneath the replayed one.
  if (live) {
    for (const s of steps) {
      if (s.kind === "progress") activityProgress(start, s.text ?? "");
      else if (s.kind === "thinking") activityThinking(start, s.text ?? "");
      else {
        // Real tool call ids when the snapshot has them: a live tool-end for a
        // replayed row then closes that row instead of missing it.
        const id = s.id ?? `replay-${++replaySeq}`;
        activityToolStart(start, id, s.toolName ?? "", s.args);
        // `done` and not "has output": the snapshot carries no output, so reading
        // absence as "cut short" marked every replayed step interrupted.
        if (s.done) activityToolEnd(id, s.isError ?? false, s.output ?? "");
      }
    }
    if (lazy) onFirstOpen(group, () => void fillDetail(group, turnIndex!, sessionId));
    return;
  }
  // A settled group's log is drawn on its first open: most are never opened.
  const tools = steps.filter((s) => s.kind === "tool");
  // Thinking runs on into the row before it until a tool or progress row (activityThinking).
  a.steps = steps.filter((s, i) => s.kind !== "thinking" || steps[i - 1]?.kind !== "thinking").length;
  a.tools = tools.length;
  a.failedSteps = tools.filter((s) => s.done && s.isError).length;
  if (steps.length) onFirstOpen(group, () => {
    drawSteps(group, a.rowsEl, steps);
    if (lazy) void fillDetail(group, turnIndex!, sessionId);
  });
  if (end === "failed") noteTurnError();
  finishActivity(end === "restarted" ? "restarted" : tools.some((s) => !s.done) ? "interrupted" : "done");
}

/** The rows the live functions would have appended, in their final state. */
function drawSteps(group: HTMLElement, rowsEl: HTMLElement, steps: ActivityStep[]): void {
  let thinking: Thinking | null = null;
  for (const s of steps) {
    if (s.kind === "thinking") {
      if (!thinking) {
        const made = thinkingRow();
        rowsEl.append(made.el);
        thinking = made.row;
      }
      thinking.text += s.text ?? "";
      drawThinking(thinking);
      continue;
    }
    thinking = null;
    if (s.kind === "progress") rowsEl.append(progressRow(s.text ?? ""));
    else {
      const row = toolRow(group, s.id ?? `replay-${++replaySeq}`, s.toolName ?? "", s.args);
      if (s.done) endTool(row, s.isError ?? false, s.output ?? "");
      else toolState(row, "interrupted");
      rowsEl.append(row.el);
    }
  }
}

/** Args and output are ~90% of a transcript and live behind this very chip,
 *  so they travel per opened group, one request for the whole group. */
function onFirstOpen(group: HTMLElement, open: () => void): void {
  lazyLoaders.set(group, () => {
    lazyLoaders.delete(group);
    open();
  });
  // Opened by itself before its rows were in (ensureActivity).
  if (group.hasAttribute("data-open")) lazyLoaders.get(group)!();
}

async function fillDetail(group: HTMLElement, turnIndex: number, from?: string): Promise<void> {
  const sessionId = from ?? deps.sessionId();
  const rows = rowsOf(group);
  // Steps the live stream delivered in full keep their place but are never overwritten.
  const fillable = new Set(rows.filter((row) => !row.argsPre.textContent));
  const say = (text: string): void => {
    for (const row of fillable) row.argsPre.textContent = text;
  };
  // An evicted session makes this fetch wait on a full reopen; an empty pane
  // would read as a tool that did nothing.
  say("loading…");
  if (!sessionId) return say("no session");
  // A refusal and a fetch that never answered both end up in the pane (§5).
  const got = await getJson<{ steps: ActivityStep[] }>(
    `/api/sessions/${sessionId}/turns/${turnIndex}/steps`,
    "could not load these steps",
  );
  if (!got.ok) return say(got.error);
  delete group.dataset.lazy;
  const steps = got.value.steps;
  const tools = steps.filter((s) => s.kind === "tool");
  for (const [i, row] of rows.entries()) {
    if (!fillable.has(row)) continue;
    const step = tools[i];
    // Position pairs, identity confirms: a rewind under the snapshot makes this
    // index name a different turn, whose output must not show as this tool's.
    const matches = step && (step.id ? step.id === row.call : step.toolName === row.tool);
    if (!matches) {
      row.argsPre.textContent = "detail no longer available — reload the session";
      continue;
    }
    const argsText = JSON.stringify(step.args, null, 2) ?? "";
    row.argsPre.textContent = argsText;
    row.preview.textContent = argsPreview(step.args, argsText);
    if (step.output) {
      row.outputPre.textContent = step.output;
      row.outputPre.classList.remove("hidden");
    }
  }
}

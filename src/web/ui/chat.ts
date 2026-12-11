// The turns pane: chat rows, markdown, the reply bubble whose chip row carries
// the turn's causes, steps and runs over a typing mark until its text lands,
// and inline user-message edit. Renders into #turns only.

import { ArrowUpRight, Bot, CornerDownLeft, History, ListX, Pencil, RefreshCcw, Reply, SquareSlash, type IconNode } from "lucide";
import { icon } from "./icons.js";
import { isSilentReply, originLabel, replyTopic, silentReason, splitReply } from "../../core/reply.js";
import { failure, sendJson } from "./api.js";
import { imageRow, inboundAttachment, renderAttachments, renderFileRefs, rewriteFileLinks } from "./attachments.js";
import { splitInboundFiles } from "../../core/inbound-file.js";
import { splitItem, splitQuote, splitSpeaker, withoutHeaderLanguage, withoutLanguage, type Quote, type Speaker } from "../../core/identity.js";
import { highlightCode } from "./highlight.js";
import { plainText } from "../plain-text.js";
import { $, addCodeCopy, agoLabel, h, holdToCopy, markdownBox, stampTime } from "./dom.js";
import { botFace } from "./chains.js";
import { openItemsCard } from "./open-items.js";
import { RUNS_IN_NO_ITEM, type OpenItemsSnapshot, type OpenItemTarget } from "../../core/types.js";
import { button } from "./form.js";
import { refreshSuggestions, renderSuggestions, resetSuggestions } from "./suggestions.js";
import {
  activityLive,
  activityProgress,
  chip,
  finishActivity,
  foldDispatch,
  initTurnActivity,
  linkRuns,
  noteTurnError,
  renderBackgroundRun,
  replayActivity,
  resetActivity,
  runBody,
  runCard,
  runHead,
  sealActivity,
  STATE_STYLE,
  stateGlyph,
  stateWord,
} from "./turn-activity.js";
import { dividerLine, foldNote, foldSeed, foldSilence, unfold } from "./folds.js";
import { refreshTopicTags, tagReply, tagRow } from "./topics.js";
import { rowGestures } from "./row-gestures.js";
import type {
  BackgroundRun,
  ChainReason,
  ChatTurn,
  SessionState,
  SystemInputOrigin,
  TurnMeta,
} from "../../core/types.js";

/** Everything chat rendering needs from the orchestrator (main.ts). */
export interface ChatDeps {
  sessionId: () => string | null;
  /** Where a `src/x.ts:12` in a reply resolves from; null when unknown. */
  sessionCwd: () => string | null;
  /** The IM channel answering this session, `"web"` or null when unknown. */
  sessionChannel: () => string | null;
  sessionState: () => SessionState;
  /** The continuous conversation is what the pane shows, not a run's session. */
  continuous: () => boolean;
  select: (id: string) => void;
  openItem: (target: OpenItemTarget) => void;
  /** A topic tag's click: that item's view. */
  itemView: (problem: string) => void;
  /** The item view's problem while it is open: no edit there, its rewind drops rows the view hides. */
  item: () => string | null;
  /** `quote`: the reply a next-step label answers, sent as a Reply to it. */
  send: (mode: "auto" | "steer", label?: string, quote?: QuoteSource) => void;
  /** A user turn this client just drew itself: ledger it so the `user-message`
   *  event reconciles instead of drawing it twice, and show the run as live. */
  ownTurn: (text: string) => void;
  /** Reload the session snapshot if `id` is still the selected session. */
  reload: (id: string) => Promise<void>;
  /** Reply pressed on a row: the composer takes the source to quote. */
  quote: (source: QuoteSource) => void;
  /** A task run's session other than a design lead's: no composer, so no row sends, edits or quotes. */
  transcriptOnly: () => boolean;
}

/** The row a reply answers, as `withQuote` (core/identity.ts) needs it. */
export interface QuoteSource {
  role: Quote["role"];
  at: number;
  text: string;
}

let deps: ChatDeps;

export const turnsPane = $("#turns");

export function initChat(d: ChatDeps): void {
  deps = d;
  // The pane is handed over rather than imported back: see TurnsPane there.
  initTurnActivity(d, { el: turnsPane, scroll: scrollBottom, bulk: () => bulk, chip: chipInto });
}

// --- the turn's bubble ---------------------------------------------------------------
// The reply bubble is the card: a chip row at its top — one chip per cause,
// steps group and launched run, in arrival order, each its own fold over a
// detail under the row — then the text. The bubble opens at the tail when the
// turn starts or with its first chip (`data-pending`), a typing mark where the
// text goes, and the body replaces the mark when the turn ends; a user bubble
// in between leaves it a chip-row-only bubble where it was.

const isBubble = (el: HTMLElement | null): el is HTMLElement =>
  el?.dataset.kind === "assistant" || el?.dataset.kind === "error";

/** The tail while it is still this turn's. */
function pendingBubble(): HTMLElement | null {
  const tail = turnsPane.lastElementChild as HTMLElement | null;
  return tail && "pending" in tail.dataset ? tail : null;
}

/** `closed`: a bubble no turn fills, above a turn still in flight, which keeps the tail. */
function openBubble(closed = false): HTMLElement {
  const bubble = h("div", `group relative ${ROW_STYLE.assistant.row}`);
  bubble.dataset.kind = "assistant";
  bubble.append(replyFace());
  if (!closed) bubble.dataset.pending = "";
  markReadonly(bubble);
  if (!bulk) bubble.dataset.enter = "";
  turnsPane.insertBefore(bubble, closed ? pendingBubble() : null);
  landed(!closed);
  return bubble;
}

/** Where the text goes while the turn runs: the reply lands whole, never token by token. */
function typingMark(): HTMLElement {
  const mark = h("div", "typing", h("span", ""), h("span", ""), h("span", ""));
  mark.setAttribute("role", "status");
  mark.setAttribute("aria-label", "Replying");
  return mark;
}

/** The bubble's mark gone: its text, or nothing, is what the turn left. */
function dropTyping(bubble: HTMLElement): void {
  for (const mark of bubble.querySelectorAll(".typing")) mark.remove();
}

/** The conversation's bot, worn at the foot of its bubbles; null: a session no bot speaks in. */
let faceOf: Parameters<typeof botFace>[0] | null = null;
let faceKey = "";

function replyFace(): HTMLElement {
  const face = faceOf ? botFace(faceOf) : h("span", "bot-face", icon(Bot, "h-3.5 w-3.5"));
  face.setAttribute("aria-hidden", "true");
  return h("span", "reply-face", face);
}

/** The bot the pane's replies come from; every bubble on screen wears the new face. */
export function setReplyFace(bot: Parameters<typeof botFace>[0] | undefined): void {
  const key = bot ? `${bot.name}\0${bot.glyph ?? ""}\0${bot.accent ?? ""}` : "";
  if (key === faceKey) return;
  faceKey = key;
  faceOf = bot ?? null;
  for (const face of turnsPane.querySelectorAll(".reply-face")) face.replaceWith(replyFace());
}

/** An error row is the turn's result only once nothing is in flight: one
 *  reported mid-tool or mid-text (a notify failure, a title fetch) is not. */
const errorSettles = (): boolean => streamRaw === null && !activityLive();

/** The bubble's chip row and the details under it, made on the first chip. A
 *  topic tag already on the bubble moves in as the row's first chip. */
function chipSlots(bubble: HTMLElement): [row: HTMLElement, details: HTMLElement] {
  const kids = [...bubble.children] as HTMLElement[];
  const row = kids.find((el) => el.classList.contains("chip-row"));
  if (row) return [row, row.nextElementSibling as HTMLElement];
  const made = h("div", "chip-row mb-2 flex flex-wrap items-center gap-1.5 text-[12px] leading-tight");
  const details = h("div", "chip-details");
  const tag = kids.find((el) => el.classList.contains("topic-tag"));
  if (tag) {
    tag.classList.remove("mb-1.5"); // the row's gap is the tag's now
    made.append(tag);
  }
  bubble.prepend(made, details);
  return [made, details];
}

/** A chip into the turn's bubble: the tail while it is still this turn's, else
 *  a new one opened there. `join`: a run chip joins the tail bubble even after
 *  its text landed — the run was launched by that reply. `alone`: a closed
 *  bubble of its own. A bubble: that one. */
function chipInto(el: HTMLElement, detail: HTMLElement | null, place?: "join" | "alone" | HTMLElement): void {
  const tail = turnsPane.lastElementChild as HTMLElement | null;
  const bubble = typeof place === "object" ? place : place === "alone" ? openBubble(true) : pendingBubble() ?? (place === "join" && isBubble(tail) ? tail : openBubble());
  const [row, details] = chipSlots(bubble);
  row.append(el);
  if (detail) details.append(detail);
  // A run joining a folded reply is in flight: the fold lets that row go.
  if (!bulk && "silent" in bubble.dataset) foldSilence(turnsPane);
  trimRows();
}

/** A turn that ended without a body leaves its bubble as it stands, its chips
 *  alone; a bubble with nothing in it but the mark was no turn's and goes.
 *  `ended`: the turn is over, not cut by a row landing below; one that answered
 *  a cause and said nothing is a silent reply, folded with them (folds.ts). */
function endTurn(ended = false): void {
  const bubble = pendingBubble();
  if (!bubble) return;
  delete bubble.dataset.pending;
  dropTyping(bubble);
  if (!bubble.querySelector(".chip-row")) bubble.remove();
  else if (ended && bubble.querySelector("[data-cause]")) {
    bubble.dataset.silent = "";
    if (!bulk) foldSilence(turnsPane);
  }
}

/** A turn is running: its bubble, typing, holds the tail until the reply fills it. */
export function startTurn(): void {
  const bubble = pendingBubble() ?? openBubble();
  if (!bubble.querySelector(".typing")) bubble.append(typingMark());
}

/** A row is landing below the turn's bubble: the bubble closes as it stands,
 *  and the returned call, made once the row is in, types a turn still typing on under it. */
function landBelow(): () => void {
  const typing = !!pendingBubble()?.querySelector(".typing");
  endTurn();
  return typing ? startTurn : () => {};
}

// --- scrolling -------------------------------------------------------------------

/** A whole snapshot is going in: reading scrollHeight per row flushes layout
 *  for the entire transcript, a thousand times over a growing pane. */
let bulk = false;

const atBottom = (): boolean =>
  turnsPane.scrollHeight - turnsPane.scrollTop - turnsPane.clientHeight < 80;

/** Tail follow is a state re-applied from what the pane does, not a per-append
 *  test: the pane shrinks under the keyboard and grows after appends (footers,
 *  buttons, highlighting) with no call site to ask. Released when the user
 *  scrolls up, re-armed when their scroll reaches the end. */
let follow = true;

/** For telling a direction from a position: a pin writes scrollTop too, and by
 *  the time that event lands the content has grown (~100px of footer and
 *  buttons), which judged by the bottom alone reads as "the user left". */
let lastTop = 0;

/** Every write of ours moves `lastTop` with it: a pin taken mid-rebuild (the
 *  streamed block gone, the final reply not yet in) lands above where the
 *  reply then ends, and that event must not read as a drag upward. */
function setTop(top: number): void {
  turnsPane.scrollTop = top;
  lastTop = turnsPane.scrollTop;
}

turnsPane.addEventListener("scroll", () => {
  const top = turnsPane.scrollTop;
  // A few pixels of slack: a pin lands on a fractional offset, and rounding
  // must not pass for a drag upward.
  const up = top < lastTop - 4;
  lastTop = top;
  if (!bulk && (up || atBottom())) follow = atBottom();
  paintToBottom();
}, { passive: true });

const toBottom = $("#to-bottom");
/** Messages landed in the pane. A turn's reply counts once: its row is redrawn
 *  when the turn ends, and re-placed below a message delivered mid-turn. */
let landedSeq = 0;
/** The open turn's reply is counted; cleared when the turn ends. */
let replied = false;
/** `landedSeq` when the reader was last at the tail, and at the last paint. */
let seenSeq = 0;
let paintedSeq = 0;

function landed(reply = false): void {
  if (reply && replied) return;
  if (reply) replied = true;
  landedSeq++;
}

/** Shown once follow is released away from the end, dotted when a message landed since. */
function paintToBottom(): void {
  const away = !follow && !atBottom();
  if (!away) seenSeq = landedSeq;
  paintedSeq = landedSeq;
  const unread = landedSeq !== seenSeq;
  toBottom.toggleAttribute("data-show", away);
  toBottom.toggleAttribute("data-unread", unread);
  toBottom.setAttribute("aria-label", unread ? "Scroll to the end (new messages)" : "Scroll to the end");
}

toBottom.onclick = () => {
  follow = true;
  paintToBottom();
  const instant = matchMedia("(prefers-reduced-motion: reduce)").matches;
  turnsPane.scrollTo({ top: turnsPane.scrollHeight, behavior: instant ? "auto" : "smooth" });
};

/** At most one re-pin per frame: a streaming block mutates every ~80ms and
 *  each scrollTop write flushes layout. 0 = nothing scheduled. */
let pinning = 0;

function repin(): void {
  // Away from the tail the only news is a landed message: streaming into the
  // reply must not read layout every paint.
  if ((!follow && landedSeq === paintedSeq) || bulk || pinning) return;
  pinning = requestAnimationFrame(() => {
    pinning = 0;
    // Re-checked: a frame is long enough for the user to have scrolled away.
    if (follow && !bulk) setTop(turnsPane.scrollHeight);
    paintToBottom(); // a reader away from the tail gets no scroll event when a row lands
  });
}

new ResizeObserver(repin).observe(turnsPane);
// An image or a thumbnail that finishes decoding after its row was appended
// moves the bottom with no mutation of its own. Capture: `load` never bubbles.
turnsPane.addEventListener("load", repin, true);
new MutationObserver(repin).observe(turnsPane, {
  childList: true,
  subtree: true,
  characterData: true,
});

/** Re-arm tail follow when the user comes back to the end — focusing the
 *  composer there means "I'm watching the tail", so keep it in view. */
export function followTail(): void {
  if (atBottom()) follow = true;
}

/** A re-render with rows added above the reader puts them back `fromBottom`
 *  px above the end; follow stays armed only if that is the end, or the next
 *  repin would take them to the tail. `unread`: the redraw holds a message the reader has not seen. */
export function keepScroll(fromBottom: number, unread = false): void {
  setTop(turnsPane.scrollHeight - fromBottom);
  follow = atBottom();
  seenSeq = landedSeq - Number(unread);
  paintToBottom();
}

export function scrollBottom(force = false): void {
  if (bulk) return;
  if (force) follow = true;
  if (follow) setTop(turnsPane.scrollHeight);
  paintToBottom();
}

/** How long a revealed row stays lit — the CSS animation's length, kept here
 *  too because reduced motion draws the mark without an animation to end. */
const REVEAL_MS = 1200;

/** How a status panel row lands (ui/drawer.ts): the topic's newest reply on screen. `false` when there is none. */
export function revealTopic(problem: string): boolean {
  const row = ([...turnsPane.children] as HTMLElement[]).reverse().find((r) => r.dataset.kind === "assistant" && !("dispatchFolded" in r.dataset) && r.dataset.topic === problem);
  if (row) reveal(row);
  return !!row;
}

function reveal(row: HTMLElement): void {
  unfold(row);
  follow = false; // walking back into history is leaving the tail
  // Centred, unless the row is taller than the pane: a long reply centred
  // opens on its middle, and reading starts at the top.
  row.scrollIntoView({ block: row.offsetHeight > turnsPane.clientHeight ? "start" : "center" });
  row.dataset.reveal = "";
  setTimeout(() => delete row.dataset.reveal, REVEAL_MS);
}

// --- chat bubbles ------------------------------------------------------------------
// Direction identifies the speaker; system and error rows keep their status tint.

/** The transcript lives on the server; a reload draws the tail again. */
const MAX_ROWS = 500;

/** User turns the trim dropped, so the Nth user row *on screen* still names the
 *  right turn of history() in submitEdit. */
let trimmedUserTurns = 0;
let trimmedRows = 0;
/** The cwds this conversation's callback cards carried, most recent first: a
 *  reply relays its children's paths as they were written, relative to those. */
let callbackCwds: string[] = [];
/** Says how many rows left, because a transcript that just starts in the middle
 *  is indistinguishable from a transcript that lost its beginning. */
let trimNotice: HTMLElement | null = null;

/** An earlier session of the continuous conversation, rendered read-only above the head. */
let readonlyRows = false;
/** A `data-readonly` row is in the pane: only resetChat takes those out. */
let readonlyShown = false;
/** The snapshot's head was never drawn, so the notice's count is a floor. */
let trimmedAtLeast = false;

function markReadonly(row: HTMLElement): void {
  if (!readonlyRows) return;
  row.dataset.readonly = "";
  readonlyShown = true;
}

/** Called after every append: the pane grows only from the bottom. Never while
 *  earlier sessions are paged in above: they are exactly what was asked for. */
function trimRows(): void {
  if (readonlyShown) return;
  let trimmed = false;
  // A seed card on top lost the divider that opens it (folds.ts foldSeed) and goes too.
  while (turnsPane.childElementCount > MAX_ROWS || (turnsPane.firstElementChild as HTMLElement | null)?.dataset.seed !== undefined) {
    const row = turnsPane.firstElementChild as HTMLElement;
    row.remove();
    if (row === trimNotice) continue; // re-placed at the top below
    if (row.dataset.kind === "user") trimmedUserTurns++;
    trimmedRows++;
    trimmed = true;
  }
  if (trimmed) foldSilence(turnsPane); // the fold line may have gone off the top without its rows
  if (!trimmedRows) return;
  if (!trimNotice) {
    trimNotice = h("div", "px-5 py-1.5 text-center text-[12px] italic text-neutral-400");
    trimNotice.dataset.kind = "trim"; // every row in the pane names its kind
  }
  trimNotice.textContent = `${trimmedRows}${trimmedAtLeast ? "+" : ""} earlier row${trimmedRows === 1 ? "" : "s"} not shown — still in the transcript, not on this screen`;
  if (turnsPane.firstElementChild !== trimNotice) turnsPane.prepend(trimNotice);
}

const ROW_STYLE = {
  user: { row: "", body: "text-inherit" },
  assistant: { row: "", body: "text-neutral-900" },
  error: { row: "border-l-red-400 bg-red-50", body: "text-red-700" },
  system: { row: "system-card border-l-cyan-500", body: "text-neutral-500" },
};

// Message direction and material live in CSS; data-kind also keeps edits,
// history trimming and tool activity attached to the same row.
export function appendTurn(
  kind: keyof typeof ROW_STYLE,
  text: string,
  markdown = false,
  at?: number,
): HTMLElement {
  // An error while the turn is still in flight — text streaming, a tool owed or
  // just answered — is not its result: a bare row above the bubble, which stays
  // pending, and the group it interrupts keeps collecting. Decided before the
  // seal, which would close a thinking-only group and read the turn as over.
  const mid = kind === "error" && !errorSettles() ? pendingBubble() : null;
  if (!mid) sealActivity();
  const s = ROW_STYLE[kind];
  // A reply or a failed turn is a turn's result: it fills the bubble the turn's
  // chips opened. A user bubble or a status line closes that bubble as it stands.
  const pending = kind === "assistant" || (kind === "error" && !mid) ? pendingBubble() : null;
  const typeOn = pending || mid ? null : landBelow();
  if (!pending) landed(kind === "assistant");
  // Only user messages introduce a clock separator after a conversation gap.
  const stamp = kind === "user" && at !== undefined && stampDue(at) ? at : undefined;
  // Consecutive rows from the same sender read as one block (Slack grouping) —
  // except across a stamp, which is a break in the conversation.
  const prev = ((pending ?? mid)?.previousElementSibling ?? (pending || mid ? null : turnsPane.lastElementChild)) as HTMLElement | null;
  const grouped = stamp === undefined && prev?.dataset.kind === kind;
  const row = pending ?? h("div", "");
  row.className = `group relative ${s.row}`;
  row.dataset.kind = kind;
  delete row.dataset.pending;
  if (pending) dropTyping(row);
  // A turn's failure is Pier's word, not the bot's: its row wears no face.
  if (pending && kind !== "assistant") row.querySelector(".reply-face")?.remove();
  else if (!pending && kind === "assistant") row.append(replyFace());
  markReadonly(row);
  if (grouped) row.dataset.grouped = "";
  if (!bulk && !pending) row.dataset.enter = ""; // History replay must not animate every old message.
  const files = kind === "user" ? splitInboundFiles(text) : null;
  const body = files?.text ?? text;
  // The speaker header (core/identity.ts) is written for the model; as body
  // text it buries the message under a raw platform id.
  const speaker = kind === "user" ? splitSpeaker(body) : null;
  const named = speaker?.id || speaker?.when || speaker?.where || speaker?.lang ? speaker : null;
  // The item view's line names the item; the row's tag says so instead.
  const item = kind === "user" ? splitItem(named?.text ?? body) : null;
  const quoted = item ? splitQuote(item.text) : null;
  // Here the operator is the reader; their own name over every message is noise.
  // A platform with opaque ids names the speaker and nothing else, so the
  // caption cannot be gated on the id.
  const caption = named && (named.id ? named.id !== "web" : !!named.name) ? named : null;
  const node = h("div", `whitespace-pre-wrap break-words ${s.body}`, quoted?.text ?? named?.text ?? body);
  // Editing resends the raw text, markers, header and quote included — stripping
  // them from the bubble must not detach the files, or drop who was speaking.
  if (files?.paths.length || named || item?.item || quoted?.quote || kind === "assistant") node.dataset.raw = text;
  if (markdown) renderMarkdown(node, text);
  // The text lands whole into the bubble its chips already hold: it rises, they stay.
  if (pending && !bulk) node.dataset.rise = "";
  if (at !== undefined) setRowTime(row, at);
  if (caption) row.append(speakerLine(caption));
  if (quoted?.quote) {
    row.append(quoteBlock(quoted.quote));
    // A Reply to a topic's row answers it (topics.ts refreshTopicTags), whatever came between.
    const answers = quoteSource(quoted.quote)?.dataset.topic;
    if (answers) row.dataset.answers = answers;
  }
  row.append(node);
  if (item?.item) tagRow(row, item.item, deps.itemView);
  const sessionId = deps.sessionId();
  if (files?.paths.length && sessionId) {
    const strip = imageRow(row);
    for (const path of files.paths) strip.append(inboundAttachment(sessionId, path));
  }
  if (kind === "user" || kind === "assistant") row.append(rowGestures(row, rowTools(kind, row, node), node));
  if (stamp !== undefined) {
    const time = h("div", "my-4 text-center text-[12px] text-neutral-400");
    time.dataset.kind = "time";
    time.dataset.at = String(stamp);
    paintTime(time);
    timeTimer ??= setInterval(paintTimes, 60_000);
    time.title = stampTime(stamp);
    turnsPane.append(time);
  }
  if (mid) mid.before(row);
  else if (!pending) turnsPane.append(row);
  typeOn?.();
  trimRows();
  if (kind === "user" && !bulk) refreshTopicTags();
  scrollBottom();
  return node;
}

/** The caption identifies the IM speaker; clocks sit outside the bubble. */
function speakerLine(speaker: Omit<Speaker, "text">): HTMLElement {
  const line = h("div", "speaker-line mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[12px] leading-tight text-neutral-600");
  const who = speaker?.name ?? speaker?.id;
  if (who) {
    const label = h("span", "font-semibold text-inherit", who);
    if (speaker?.id) label.title = speaker.id;
    line.append(label);
  }
  // A named speaker means the message came through an IM; the header's own
  // `place` appears only on a change, so the session's channel names it.
  const channel = deps.sessionChannel();
  if (channel && channel !== "web") {
    line.append(h("span", "text-[11px] uppercase tracking-wide opacity-60", channel));
  }
  return line;
}

/** The row's toolbar in the gutter beside it: Reply on every chat row, Edit on
 *  a user row that is the head's (an earlier session is read-only), neither in
 *  a transcript-only session. A touch
 *  screen shows it only to a keyboard; a finger has the row's gestures. */
function rowTools(kind: "user" | "assistant", row: HTMLElement, node: HTMLElement): HTMLElement {
  const tools = h("div", `message-tools absolute top-1 flex ${kind === "user" ? "right-full flex-row-reverse" : "left-full"}`);
  if (deps.transcriptOnly()) return tools;
  const tool = (glyph: IconNode, action: string, label: string, title: string, onclick: () => void): HTMLElement => {
    const b = h("button", "flex h-8 w-8 items-center justify-center rounded-full", icon(glyph));
    b.setAttribute("type", "button");
    b.dataset.action = action; // its name in the touch menu (row-gestures.ts)
    b.setAttribute("aria-label", label);
    b.title = title;
    b.onclick = onclick;
    return b;
  };
  if (kind === "user" && !readonlyRows && !deps.item()) {
    cancelEdit?.();
    tools.append(tool(Pencil, "Edit", "Edit message", "Edit message — resends it and drops everything after it", () => startEdit(row, node)));
  }
  // What the bubble shows: a user row's header and markers are not its words.
  const reply = tool(Reply, "Reply", "Reply to this message", "Reply — quotes this message under yours", () =>
    deps.quote({ role: kind, at: Number(row.dataset.at), text: shownText(kind, node) }));
  reply.hidden = !("at" in row.dataset); // a streaming reply has no time yet: setRowTime shows it
  tools.append(reply);
  return tools;
}

/** The text a quote of this row carries, and what `quoteSource` matches on. */
const shownText = (kind: "user" | "assistant", node: HTMLElement): string =>
  (kind === "assistant" ? node.dataset.raw : undefined) ?? node.textContent ?? "";

/** Two clamped lines, so a blank line in the source must not be one of them;
 *  a reply's markdown shows as its words, a user's plain text as typed. */
export const excerptText = (excerpt: string, role: Quote["role"]): string =>
  (role === "assistant" ? plainText(splitReply(excerpt).text) : excerpt).replace(/\n{2,}/g, "\n").trim();

/** The quote at the top of a user bubble: `role · time` and the excerpt as the
 *  source showed it; a click jumps to the source when it is on screen. */
function quoteBlock(quote: Quote): HTMLElement {
  const block = h("button", "quote-block mb-1.5 block w-full cursor-pointer text-left");
  block.setAttribute("type", "button");
  block.append(
    h("div", "font-mono text-[11px] leading-tight opacity-70", `${quote.role} · ${quote.when.slice(11)}`),
    h("div", "quote-excerpt text-[13px] leading-snug opacity-85", excerptText(quote.excerpt, quote.role)),
  );
  block.onclick = () => {
    const source = quoteSource(quote);
    if (source) reveal(source);
    else block.title = "Not on this screen — an earlier session, or a message trimmed off the top";
  };
  return block;
}

/** The row a quote names: same role and minute, then the one whose text opens
 *  with the excerpt — two replies in one minute are told apart by their words. */
function quoteSource(quote: Quote): HTMLElement | null {
  const rows = [...turnsPane.querySelectorAll<HTMLElement>(`[data-kind="${quote.role}"][data-at]`)]
    .filter((row) => stampTime(Number(row.dataset.at)).slice(0, 16) === quote.when);
  const head = quote.excerpt.slice(0, 40);
  return rows.find((row) => {
    const node = [...row.children].find((c) => c.classList.contains("md") || c.classList.contains("whitespace-pre-wrap")) as HTMLElement | undefined;
    return !!node && shownText(quote.role, node).trim().startsWith(head);
  }) ?? rows[0] ?? null;
}

/** Glyph and caption per input kind. */
const INPUT_KIND: Record<string, [glyph: IconNode, label: string, cls: string]> = {
  "task-delegation": [ArrowUpRight, "delegation", "text-cyan-700"],
  "task-callback": [CornerDownLeft, "callback", "text-cyan-700"],
  "session-seed": [History, "session seed", "text-cyan-700"],
  "chat-command": [SquareSlash, "command", "text-cyan-700"],
  "open-items": [ListX, "open items", "text-amber-700"],
  restart: [RefreshCcw, "restarted \u00b7 continuing", "text-cyan-700"],
};

/** A cause chip's word beside its glyph: only where the glyph is not the whole message. */
const CHIP_WORD: Record<string, string> = { steer: "steer", follow_up: "follow-up", restart: "restarted" };

/** Every task text opens with `Key: value` lines naming the run, which the
 *  head row already says; only a card with no source of its own borrows the
 *  first line as a caption. */
function splitMetaBlock(text: string): [meta: string | null, body: string] {
  const at = text.indexOf("\n\n");
  if (at < 0) return [null, text];
  const meta = text.slice(0, at);
  if (meta.length > 600 || meta.split("\n").length > 6) return [null, text];
  return [meta, text.slice(at + 2)];
}

/** An open-items note is written for the head — `[Pier: …]`, markers as tags, keys as a dash list —
 *  and is read here without its brackets, the tags as code, and the keys as the status panel's
 *  rows when the snapshot carries them, its lists and their headings gone; without it they stay as text. */
function openItemsNote(text: string, snapshot?: OpenItemsSnapshot): HTMLElement {
  const lines = text.replace(/^\[Pier: /gm, "").replace(/\]$/gm, "").split("\n").filter((l) => !(snapshot && (!l || l.startsWith("- ") || l.startsWith(RUNS_IN_NO_ITEM))));
  const note = runBody("");
  lines.forEach((line, i) => {
    if (i) note.append("\n");
    for (const part of line.split(/(<(?:done|open)>.*?<\/(?:done|open)>|<\/?(?:done|open)>)/)) {
      if (part) note.append(part.startsWith("<") ? h("code", "rounded bg-neutral-200/60 px-1 text-neutral-700", part) : part);
    }
  });
  const wrap = h("div", "", note);
  if (snapshot?.items.length) wrap.append(openItemsCard(snapshot, deps));
  return wrap;
}

function noteCallbackCwd(cwd: string | undefined): void {
  if (cwd) callbackCwds = [cwd, ...callbackCwds.filter((c) => c !== cwd)];
}

/** Callbacks and delegations are a cause chip of the turn that answers them,
 *  opening to the exchange: the exchange is the reading, the chip its receipt.
 *  A callback whose result is its run session's own reply opens that session
 *  instead. A seed folds into its session's divider. A chat command's answer is
 *  what the user asked to see, so it is a standalone open card and never a turn's;
 *  an open-items note is written for the head, so its card folds as a silent reply does. */

export function appendSystemInput(text: string, origin: SystemInputOrigin): void {
  const kindKey = origin.kind === "task-message" ? origin.messageKind : origin.kind;
  const [glyph, label, cls] = INPUT_KIND[kindKey] ?? [CornerDownLeft, kindKey.replace("_", " "), "text-cyan-700"];
  sealActivity();
  const state = origin.kind === "task-callback" ? origin.state : undefined;
  const opens = origin.kind === "task-callback" && origin.ownReply ? origin.sourceSessionId : null;
  const card = runCard(state ? STATE_STYLE[state].edge : "border-l-cyan-500");
  const [meta, body] = splitMetaBlock(withoutLanguage(text));
  // A result is the child's reply, so it reads as one; what was sent stays as sent.
  const content = origin.kind === "chat-command" && origin.statusSnapshot
    ? openItemsCard(origin.statusSnapshot, deps)
    : origin.kind === "open-items" ? openItemsNote(withoutLanguage(text), origin.statusSnapshot) // no meta block: its blank line parts two lists
    : origin.kind === "task-callback" ? h("div", "mt-1.5") : runBody(body);
  const glyphEl = (): HTMLElement | SVGElement => (state ? stateGlyph(state) : icon(glyph, `h-3 w-3 ${cls}`));
  const labelCls = state ? STATE_STYLE[state].label : cls;
  const name = origin.kind === "session-seed" ? origin.reason
    : origin.kind === "chat-command" || origin.kind === "open-items" ? undefined
    : origin.source?.taskName ?? meta?.split("\n")[0];
  // Under its chip the card says what the chip does not: the chip names kind and state.
  const head = origin.kind === "session-seed"
    ? runHead({ glyph: glyphEl(), label, labelCls, taskName: name, sessionId: origin.previousSessionId })
    : origin.kind === "chat-command" || origin.kind === "open-items"
    ? runHead({ glyph: glyphEl(), label: origin.kind === "chat-command" ? originLabel(origin) : label, labelCls })
    : runHead({
      labelCls,
      ...(name ? { taskName: name } : {}),
      ...(origin.source ? { model: origin.source } : {}),
      ...(state === "failed" || state === "interrupted"
        ? { failure: body.split("\n").find((line) => line.trim())?.trim() ?? state }
        : {}),
      runId: origin.runId,
      sessionId: origin.sourceSessionId,
    });
  if (origin.kind === "chat-command" && !origin.statusSnapshot) {
    if (origin.sessions) linkRuns(content, origin.sessions, deps.select);
    if (origin.statusSnapshotError) content.append(h("p", "text-amber-700 mt-1.5", origin.statusSnapshotError));
  }
  if (origin.kind === "task-callback") {
    // The child wrote these paths, so they resolve against its cwd, not this session's.
    renderMarkdown(content, body, origin.sourceSessionId ?? deps.sessionId(), origin.cwd ? [origin.cwd] : []);
    noteCallbackCwd(origin.cwd);
  }
  card.append(head, content);
  if (origin.kind === "chat-command" || origin.kind === "open-items" || origin.kind === "session-seed") {
    card.dataset.kind = "system";
    const typeOn = landBelow();
    if (origin.kind === "session-seed") foldSeed(turnsPane, card, origin.reason);
    else if (origin.kind === "open-items") foldNote(turnsPane, card, !bulk);
    else turnsPane.append(card);
    typeOn();
    landed();
    trimRows();
  } else {
    // The kind is the glyph, in the state's colour; words only for what the glyph cannot say.
    const word = state ? stateWord(state).label : CHIP_WORD[kindKey];
    const cause = chip({
      glyph: icon(glyph, `h-3 w-3 ${labelCls}`),
      ...(word ? { label: word } : {}),
      ...(name ? { name } : {}),
      title: [label, state, name].filter(Boolean).join(" \u00b7 "),
    }, opens ? undefined : card);
    const folded = origin.kind === "task-callback" && foldDispatch(origin.runIds ?? [origin.runId], cause, card);
    if (folded && opens) content.remove(); // the session's own reply stays the session's, a link in the head
    if (opens && !folded) cause.onclick = () => deps.select(opens);
    Object.assign(cause.dataset, { kind: "system", cause: "" });
    if (state) cause.dataset.state = state;
    // The reply's topic when it names none (topics.ts `tagReply`).
    if (origin.kind === "task-callback") cause.dataset.runs = (origin.runIds ?? [origin.runId]).join(",");
    chipInto(cause, opens && !folded ? null : card);
  }
  scrollBottom();
}

// --- edit user message ------------------------------------------------------------

let cancelEdit: (() => void) | null = null;
/** Any user row in the pane: the send rewinds the transcript to it, so the
 *  turns under it leave with it. */
const editable = (row: HTMLElement): boolean => row.isConnected && row.dataset.kind === "user";

const hasBody = (row: HTMLElement): boolean => [...row.children].some((c) => c.classList.contains("break-words"));

/** What the rewind takes with the edited row — invisible from the row itself,
 *  and the whole difference between editing the last message and an older one. */
function droppedAfter(row: HTMLElement): number {
  let n = 0;
  for (let el = row.nextElementSibling as HTMLElement | null; el; el = el.nextElementSibling as HTMLElement | null) {
    const kind = el.dataset.kind;
    // A bubble of chips alone holds no message of its own; its cause chips are messages.
    if ((kind === "user" || kind === "assistant" || kind === "system") && hasBody(el)) n++;
    n += el.querySelectorAll("[data-cause]").length;
  }
  return n;
}

function startEdit(row: HTMLElement, node: HTMLElement): void {
  if (!editable(row)) return;
  if (row.querySelector("textarea")) return;
  // One editor at a time: every row has a pencil, and the open one is only
  // reachable through the closure `cancelEdit` holds.
  cancelEdit?.();
  if (deps.sessionState() !== "idle") {
    appendTurn("error", "can't edit while streaming — stop the turn first");
    return;
  }
  const area = document.createElement("textarea");
  area.value = withoutHeaderLanguage(node.dataset.raw ?? node.textContent ?? ""); // user turns are plain text
  area.className =
    "block w-full resize-none rounded-xl border border-indigo-300 bg-white px-3 py-2 text-neutral-900 focus:outline-none";
  // Grow with content like the composer does; same 192px cap (max-h-48).
  area.setAttribute("aria-label", "Edit message");
  const submit = button("Send edit", true);
  const dismiss = button("Cancel");
  const dropped = droppedAfter(row);
  const controls = h("div", "mt-2 flex flex-wrap items-center justify-end gap-2");
  if (dropped) {
    controls.append(h(
      "div",
      "mr-auto text-[12px] text-neutral-500",
      `sending drops the ${dropped} message${dropped === 1 ? "" : "s"} after this one`,
    ));
  }
  controls.append(dismiss, submit);
  const editor = h("div", "message-editor", area, controls);
  const grow = (): void => {
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, 192)}px`;
    submit.disabled = !area.value.trim();
  };
  area.oninput = grow;
  row.dataset.editing = "";
  node.classList.add("hidden");
  node.after(editor);
  grow();
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
  const cancel = (): void => {
    editor.remove();
    node.classList.remove("hidden");
    delete row.dataset.editing;
    cancelEdit = null;
  };
  cancelEdit = cancel;
  dismiss.onclick = () => {
    cancel();
    row.querySelector<HTMLButtonElement>(".message-tools button")?.focus({ preventScroll: true });
  };
  submit.onclick = () => {
    const text = area.value.trim();
    if (text) void submitEdit(row, text);
  };
  editor.onkeydown = (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      dismiss.click();
    }
    if (ev.key === "Enter" && !ev.shiftKey && ev.target === area) {
      ev.preventDefault();
      submit.click();
    }
  };
}

async function submitEdit(row: HTMLElement, text: string): Promise<void> {
  const id = deps.sessionId();
  if (!id || !editable(row)) return;
  if (deps.sessionState() !== "idle") {
    appendTurn("error", "can't edit while streaming — stop the turn first");
    return;
  }
  cancelEdit?.();
  // The Nth user row on screen is the Nth user turn of history() — plus the
  // ones the trim took off the top, which history() still holds.
  const users = [...turnsPane.querySelectorAll<HTMLElement>('[data-kind="user"]:not([data-readonly])')];
  const at = users.indexOf(row);
  const index = trimmedUserTurns + at;
  const previousTime = users[at - 1]?.dataset.at;
  lastStampAt = previousTime === undefined ? null : Number(previousTime);
  const separator = row.previousElementSibling as HTMLElement | null;
  if (separator?.dataset.kind === "time") separator.remove();
  // Drawn before the round trip (principle 7): a rewind is exactly "this row
  // and everything under it leaves".
  while (row.nextElementSibling) row.nextElementSibling.remove();
  row.remove();
  foldSilence(turnsPane);
  deps.ownTurn(text);
  // The reconciling event never draws a second row, so this one needs its clock.
  appendTurn("user", text, false, Date.now());
  scrollBottom(true);
  const res = await sendJson(`/api/sessions/${id}/turns/${index}/edit`, { text });
  if (!res.ok) {
    // The optimistic prune was a lie — the server still holds those turns. The
    // reload wipes the pane, so the reason goes in after it, not before.
    const why = await failure(res, "edit failed");
    await deps.reload(id);
    appendTurn("error", why);
  }
}

// --- when things happened ---------------------------------------------------------

/** A new day, or this much silence, is what makes the clock worth a line. */
const STAMP_GAP_MS = 10 * 60_000;

/** When the last stamped row happened — a stamp is a diff against it. */
let lastStampAt: number | null = null;
let timeTimer: ReturnType<typeof setInterval> | undefined;

function paintTime(el: HTMLElement): void {
  const at = Number(el.dataset.at);
  el.textContent = `${stampTime(at).slice(0, 16)} · ${agoLabel(at)}`;
}

function paintTimes(): void {
  const times = turnsPane.querySelectorAll<HTMLElement>('[data-kind="time"]');
  for (const time of times) paintTime(time);
  if (!times.length) { clearInterval(timeTimer); timeTimer = undefined; }
}

const sameDay = (a: number, b: number): boolean =>
  new Date(a).toDateString() === new Date(b).toDateString();

/** Only user rows ask: an agent turn's time restates the one above it. The
 *  first row always gets one. */
function stampDue(at: number): boolean {
  const prev = lastStampAt;
  lastStampAt = at;
  return prev === null || at - prev >= STAMP_GAP_MS || !sameDay(prev, at);
}

/** Beside the bubble on hover: a native `title` floats an opaque box over the
 *  message under it. Only the clock; the day is on the separator above. */
function setRowTime(row: HTMLElement, at: number): void {
  row.dataset.at = String(at);
  row.dataset.time = stampTime(at).slice(11);
  const reply = row.querySelector<HTMLElement>("[data-action='Reply']");
  if (reply) reply.hidden = false;
}

/** Attachment links are rewritten to the files route first: the sanitizer
 *  drops `file:` URLs. */
function mdBox(raw: string, id = deps.sessionId()): HTMLElement {
  return markdownBox(id ? rewriteFileLinks(raw, id) : raw, false);
}

/** Swap a plain-text bubble to sanitized rendered markdown. `cwds` resolve its
 *  relative file references; by default the session's own, then its callbacks'. */
function renderMarkdown(node: HTMLElement, raw: string, id = deps.sessionId(), cwds?: string[]): void {
  node.replaceChildren(...mdBox(raw, id).childNodes);
  node.classList.remove("whitespace-pre-wrap");
  node.classList.add("md");
  // Colour lands when its chunk does, which may be after the copy buttons —
  // those hang off <pre>, the element highlightCode() never replaces.
  void highlightCode(node);
  addCodeCopy(node);
  // Ahead of renderFileRefs: holding a path copies it instead of opening it,
  // and the hold can only swallow a click it was wired before.
  const codes = [...node.querySelectorAll<HTMLElement>("code")].filter((code) => !code.closest("pre"));
  for (const code of codes) holdToCopy(code, () => code.textContent ?? "");
  renderAttachments(node);
  const cwd = deps.sessionCwd();
  if (id) renderFileRefs(codes, id, cwds ?? [...(cwd ? [cwd] : []), ...callbackCwds.filter((c) => c !== cwd)]);
}

/** `offer`: the live next-step buttons, on the turn that just ended or the
 *  last one on replay; an older turn's are muted and follow its topic. */
function renderAssistant(
  node: HTMLElement,
  raw: string,
  meta?: TurnMeta,
  offer = false,
): HTMLElement {
  const { text, suggestions } = splitReply(raw);
  node.dataset.raw = raw; // what a reply to this row quotes; appendTurn's "" is the placeholder's
  // An empty bubble reads as a bug; this is the view the operator debugs in.
  const silent = isSilentReply({ text, suggestions });
  node.parentElement?.toggleAttribute("data-silent", silent);
  if (silent) renderSilence(node, silentReason(raw));
  else renderMarkdown(node, text);
  if (!readonlyRows && !deps.transcriptOnly()) {
    // A pick answers this reply: sent as a Reply to it, so the model reads which offer was taken.
    const row = node.parentElement ?? node;
    const pick = (label: string): void => deps.send("auto", label, { role: "assistant", at: Number(row.dataset.at), text: raw });
    renderSuggestions(row, suggestions, pick, offer, replyTopic(raw));
  }
  // Last, so the clock reads under the whole turn — buttons included.
  if (meta) setRowTime(node.parentElement ?? node, meta.completedAt);
  return node;
}

/** The placeholder for a turn that chose to say nothing. */
function renderSilence(node: HTMLElement, reason: string | undefined): void {
  node.classList.remove("md", "whitespace-pre-wrap");
  node.replaceChildren(
    h("span", "text-[13px] italic text-neutral-400", reason ? `Stayed silent — ${reason}` : "Stayed silent."),
  );
}

function appendAssistant(raw: string, meta?: TurnMeta, offer = false): void {
  const node = renderAssistant(appendTurn("assistant", ""), raw, meta, offer);
  tagReply(node.parentElement!, raw, deps.itemView, !bulk);
  if (!bulk) {
    foldSilence(turnsPane);
    refreshSuggestions();
    refreshTopicTags();
  }
}

// --- streaming text ---------------------------------------------------------------

/** The in-flight text block, held unpainted: the bubble types until the turn
 *  says whether it was the reply or an update; null when no block is open. */
let streamRaw: string | null = null;

/** Append a text-delta to the in-flight block, the turn's bubble typing over it. */
export function appendDelta(text: string): void {
  if (streamRaw === null) {
    streamRaw = "";
    startTurn();
  }
  streamRaw += text;
}

/** A tool or input boundary confirms this text was an intermediate update: it
 *  goes to the steps log. */
export function finalizeStreaming(): void {
  const raw = takeStreaming();
  if (raw !== undefined) activityProgress(Date.now(), raw);
}

/** The block's text once the turn's outcome is known, its `<say>` tags dropped whole-buffer so a
 *  tag split across deltas goes too (agent/events.ts `unsay` does the same for turn-end). */
function takeStreaming(): string | undefined {
  const raw = streamRaw?.replace(/<\/?say>/gi, "");
  streamRaw = null;
  return raw;
}

/** turn-end carries the authoritative final answer, including after reconnect. */
/** `error`: the turn ended on this failure; the error row that follows is its
 *  result, so the bubble stays pending for it. */
export function completeTurn(text: string | undefined, meta?: TurnMeta, error?: string): void {
  if (text === "") finalizeStreaming(); // no final answer: retain provisional text in the log
  const pending = takeStreaming();
  if (error) noteTurnError();
  finishActivity("done");
  const answer = text ?? pending;
  if (answer) appendAssistant(answer, meta, true);
  else if (!error) endTurn(true);
  replied = false;
}

/** An interrupted partial answer stays readable instead of disappearing; a
 *  turn cut short before it spoke leaves a bubble of its chips. */
export function interruptTurn(): void {
  const partial = takeStreaming();
  finishActivity("interrupted");
  if (partial) appendAssistant(partial);
  else endTurn();
  replied = false;
}

/** Reset everything before a session snapshot re-render. */
export function resetChat(): void {
  cancelEdit?.();
  clearInterval(timeTimer);
  timeTimer = undefined;
  turnsPane.replaceChildren();
  trimmedUserTurns = 0;
  trimmedRows = 0;
  trimmedAtLeast = false;
  readonlyShown = false;
  callbackCwds = [];
  trimNotice = null;
  lastStampAt = null;
  streamRaw = null;
  replied = false;
  resetActivity();
  resetSuggestions();
}

/** An empty pane while the snapshot loads is indistinguishable from an empty session (§5). */
export function chatLoading(on: boolean): void {
  if (!on) {
    turnsPane.querySelector('[data-kind="loading"]')?.remove();
    return;
  }
  const box = h("div", "flex flex-col gap-3 px-5 py-4");
  box.dataset.kind = "loading";
  // Text-shaped bars, not a spinner: the pane fills with what is coming, so
  // the transcript replacing it doesn't read as a jump.
  for (const width of ["w-2/5", "w-4/5", "w-3/5", "w-1/3", "w-2/3"]) {
    box.append(h("div", `skeleton h-3.5 ${width}`));
  }
  turnsPane.append(box);
}

/** The rotation that started the next session, and when. */
export function appendDivider(reason: ChainReason, at: number): void {
  const line = dividerLine(reason, stampTime(at).slice(0, 16));
  line.title = stampTime(at);
  turnsPane.append(line);
  lastStampAt = null; // the next session's first message gets its own clock
}

/** A note on the conversation rather than in it (a compaction, a saved charter):
 *  one grey line like a divider, the clock in its tooltip. */
export function appendStatusLine(text: string, at = Date.now()): void {
  const line = h("div", "my-3 text-center text-[12px] text-neutral-400", text);
  line.dataset.kind = "status";
  line.title = stampTime(at);
  const typeOn = landBelow();
  turnsPane.append(line);
  typeOn();
  landed();
  trimRows();
  scrollBottom();
}

/** Pages one earlier session in above the rest; also what scrolling to the top presses. */
export function appendPager(onClick: () => void): HTMLButtonElement {
  const more = button("Earlier session");
  more.id = "chain-pager";
  more.onclick = onClick;
  const row = h("div", "my-3 flex justify-center", more);
  row.dataset.kind = "pager";
  turnsPane.append(row);
  return more;
}

/** Rows turn `i` is sure to open: a user row and the reply bubble right after
 *  it, a command card. A floor — chips, cards and stamps open more. */
function sureRows(turns: ChatTurn[], i: number): number {
  const t = turns[i]!;
  if (t.role === "system") return (t.origin?.kind === "chat-command" || t.origin?.kind === "open-items") && t.text ? 1 : 0;
  if (t.role !== "user" || !t.text) return 0;
  const next = turns[i + 1];
  return next?.role === "assistant" && (next.text || next.steps?.length || next.cut || next.error) ? 2 : 1;
}

/** Where a replay starts drawing — a user turn with 2 × MAX_ROWS sure rows from
 *  it on: the rows the trim keeps and the window each of them looks back on, so
 *  the pane ends as a whole replay's would — and the sure rows above it. */
function tailStart(turns: ChatTurn[]): { start: number; skipped: number } {
  let rows = 0;
  for (let i = turns.length - 1; i > 0; i--) {
    rows += sureRows(turns, i);
    // A user row closes the turn before it: nothing drawn below leans on that one.
    if (rows < 2 * MAX_ROWS || turns[i]!.role !== "user") continue;
    let skipped = 0;
    for (let j = 0; j < i; j++) skipped += sureRows(turns, j);
    return { start: i, skipped };
  }
  return { start: 0, skipped: 0 };
}

/** Replay a session snapshot into the pane (main.ts fetches, this renders).
 *  `readonly`: an earlier session of the continuous conversation — no edits,
 *  no next-step buttons. `from`: the session the turns are read from, and each
 *  one's index in its transcript when they are a selection of it (item-view.ts). */
export function renderSnapshot(
  turns: ChatTurn[],
  state: SessionState,
  backgroundRuns: BackgroundRun[],
  readonly = false,
  from?: { sessionId: string; indices?: readonly number[] },
): void {
  chatLoading(false);
  // Run cards are placed where the run entered the conversation, so a reload
  // does not sweep them all to the bottom.
  const unplacedRuns = new Map(backgroundRuns.map((run) => [run.runId, run]));
  // A card belongs to the turn that was running when its run was queued: the
  // first turn to finish at or after that moment. Same process, same clock.
  // A run Pier launched, not a turn: its chip finds its kin's (turn-activity.ts).
  const queuedBy = (completedAt: number): string[] =>
    [...unplacedRuns].filter(([, run]) => !run.byPier && run.queuedAt <= completedAt).map(([runId]) => runId);
  const placeRuns = (runIds: string[], skip = false): void => {
    for (const runId of runIds) {
      const run = unplacedRuns.get(runId);
      if (!run) continue;
      if (!skip) renderBackgroundRun(run);
      unplacedRuns.delete(runId);
    }
  };
  // The final assistant turn keeps its next-step buttons across reloads and
  // on every client — an idle session is still waiting on exactly that choice.
  // A failed or cut turn offers nothing, so it must not take the row from that answer.
  const lastAssistant = readonly ? -1 : turns.reduce((acc, t, i) => (t.role === "assistant" && t.text && !t.error && !t.cut ? i : acc), -1);
  bulk = true;
  readonlyRows = readonly;
  // The trim never runs above paged-in sessions, so there every row is drawn.
  const { start, skipped } = readonly || readonlyShown ? { start: 0, skipped: 0 } : tailStart(turns);
  if (start) {
    trimmedRows = skipped;
    trimmedAtLeast = true;
  }
  try {
    for (const [i, t] of turns.entries()) {
      // Above `start` only what outlives a trimmed row: placed runs, cwds, the clock, the edit index.
      const skip = i < start;
      // The last assistant entry of a running snapshot is still provisional.
      const live = state === "streaming" && i === turns.length - 1 && t.role === "assistant";
      const steps = t.steps ?? [];
      // A cut turn with no steps still gets its chip: the cut is the only thing it has to show.
      if (steps.length || t.cut) {
        if (!skip) replayActivity(steps, t.meta?.durationMs, live, from?.indices?.[i] ?? i, t.error ? "failed" : t.cut ? "restarted" : undefined, from?.sessionId);
        // Launched during the turn: chips of the bubble the answer fills.
        if (t.meta) placeRuns(queuedBy(t.meta.completedAt), skip);
        // Cut short before it spoke: the steps chip is the bubble's whole content.
        if (!skip && !live && !t.text && !t.error) endTurn(!t.cut);
      }
      if (t.role === "system" && t.origin && t.text) {
        // Launched elsewhere: the callback is the earliest place it can be shown.
        if (t.origin.kind === "restart") { if (t.origin.runId) placeRuns([t.origin.runId], skip); }
        else if (t.origin.kind !== "session-seed" && t.origin.kind !== "chat-command" && t.origin.kind !== "open-items") placeRuns(t.origin.kind === "task-message" ? [t.origin.runId] : (t.origin.runIds ?? [t.origin.runId]), skip);
        if (!skip) appendSystemInput(t.text, t.origin);
        else if (t.origin.kind === "task-callback") noteCallbackCwd(t.origin.cwd);
        continue;
      }
      if (skip) {
        if (t.role === "user" && t.text) {
          trimmedUserTurns++;
          if (t.at !== undefined) lastStampAt = t.at;
        }
        continue;
      }
      // meta is assistant-only (core/types.ts), so plain turns need no hint.
      if (t.text) {
        if (live) appendDelta(t.text);
        else if (t.role === "assistant") appendAssistant(t.text, t.meta, state === "idle" && i === lastAssistant);
        else appendTurn(t.role, t.text, false, t.at);
      }
      // A refused prompt has no text at all; its row is the reason alone.
      if (t.error) appendTurn("error", t.error);
    }
    // Whatever is left never appeared in the transcript at all — the bottom is
    // the only honest place for it.
    for (const run of unplacedRuns.values()) renderBackgroundRun(run);
    // A running turn types from its start, before it has a chip or a word to show.
    if (state === "streaming" && !readonly) startTurn();
    else endTurn();
  } finally {
    bulk = false; // a row that threw must not leave the pane unable to scroll
    readonlyRows = false;
  }
  foldSilence(turnsPane);
  refreshSuggestions();
  refreshTopicTags();
  scrollBottom(true);
}



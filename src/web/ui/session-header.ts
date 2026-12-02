// The bar: the way back, the title, the meta chips and the ⋯ menu. Owns the
// model/context state the snapshot reports.

import { ArrowLeft, ChevronDown, ChevronLeft, X } from "lucide";
import { icon } from "./icons.js";
import { compact } from "../../core/reply.js";
import { mustGetJson, sendJson } from "./api.js";
import { appendTurn } from "./chat.js";
import { $, agoLabel, copyBtn, h, stampTime, untitled } from "./dom.js";
import { headSession, phaseTag, stateDot, type SessionInfo } from "./drawer.js";
import { closeMenu, openMenu, openPanel, type MenuItem } from "./menu.js";
import { modelPicker } from "./model-picker.js";
import { botFace, currentBotMenu, openChains, SIDEBAR_KEY, sidebarDocked, toggleSidebar } from "./chains.js";
import type { ChainInfo } from "../types.js";
import { openSystemPrompt } from "./system-prompt.js";
import { chord, chordLabel, escapeKey, modalOpen } from "./shortcut.js";
import { topicColour } from "./topics.js";
import { modelKey, type ContextUsage, type ModelRef, type ThinkingLevel, type TurnMeta } from "../../core/types.js";

/** Everything the header needs from the orchestrator (main.ts). */
interface HeaderDeps {
  currentId: () => string | null;
  /** The selected session's listed summary; undefined before the
   *  conversation's first session exists, or while a detached one loads. */
  currentSession: () => SessionInfo | undefined;
  /** Open the Files dialog on the folder and diff the current session last
   *  browsed (views.ts, wired through main). */
  openFiles: () => void;
  /** Same dialog, but a second press closes it — what the chord binds to. */
  toggleFiles: () => void;
  openSettings: () => void;
  /** The continuous conversation is what the pane shows. */
  continuousOpen: () => boolean;
  /** The conversation's rotation threshold (`GET /api/continuous`); null before it answers. */
  rotateAt: () => number | null;
  /** The item view's `×` and the floating home button: back to the current chain. */
  openContinuous: () => void;
  /** The `‹`: to the chain whose run launched the session on screen, else the current one. */
  back: () => void;
  /** The current chain's row, whose name is the title; undefined before `GET /api/chains` answers. */
  chain: () => ChainInfo | undefined;
  /** The item view's problem, null off it. */
  item: () => string | null;
  /** The bot whose conversation or item view the pane shows, none on another session: its colour and name carried through the page. */
  showBot: (bot: ChainInfo | undefined) => void;
}

let deps: HeaderDeps;

export function initHeader(d: HeaderDeps): void {
  deps = d;
  back.onclick = () => deps.back();
  toMain.onclick = () => deps.openContinuous();
  itemClose.onclick = () => deps.openContinuous();
  // After the composer's Stop: a running turn takes Esc first. The bar hides under Settings.
  escapeKey(itemClose, "Close the item view", () => deps.openContinuous(), () => deps.item() !== null && !bar.classList.contains("hidden"));
  chatMenu.onclick = () => barMenu(chatMenu);
  // One of the ⋯ menu's actions is frequent enough to earn a chord; it acts on
  // the current session.
  chord(FILES_KEY, () => {
    const s = deps.currentSession();
    if (!s) return;
    closeMenu();
    deps.toggleFiles();
  }, () => modalOpen($("#files-dialog")));
}

const FILES_KEY = "i"; // no mnemonic — the menu row teaches it; ⌘E/⌘F/⌘O are taken

const back = $("#bar-back");
/** The same way back, floating within thumb reach above the composer. */
const toMain = $("#to-main");
/** A button that opens the chain list or Session info; an `<h1>` while the
 *  docked sidebar makes it a plain heading, so a reader hears a heading, not a disabled button. */
let chatTitle = $<HTMLElement>("#chat-title");

function titleAs(tag: "button" | "h1"): void {
  if (chatTitle.localName === tag) return;
  // The floated chain list hangs off the button: it goes with it, and Esc's focus return lands on the new title.
  if (chatTitle.hasAttribute("aria-expanded")) closeMenu();
  const held = chatTitle === document.activeElement;
  const next = h(tag, chatTitle.className);
  next.id = chatTitle.id;
  if (tag === "button") next.setAttribute("type", "button");
  chatTitle.replaceWith(next);
  chatTitle = next;
  if (held) {
    if (tag === "h1") next.tabIndex = -1;
    next.focus({ preventScroll: true });
  }
}
const itemClose = $("#item-close");
const bar = $("#bar");
const phase = $("#chat-phase");
const chatMenu = $("#chat-menu");
const sessionMeta = $("#session-meta");

/** Backend facts, not session facts, so the first read warms every later picker. */
let catalog: ModelRef[] | null = null;
const levelsByModel = new Map<string, ThinkingLevel[]>();

/** Model + context usage of the *current* session (from its snapshot). */
let currentModel: ModelRef | null = null;
let currentContext: ContextUsage | null = null;
let currentThinking: ThinkingLevel | null = null;
/** When the last assistant turn completed, ms epoch. The transcript stamps that
 *  turn itself (chat.ts); this is the same fact where "how stale is this
 *  session" is asked — without scrolling to the bottom to find out. */
let lastReplyAt: number | null = null;

/** Cleared before a snapshot (re)load — the chips must not show the old session. */
export function resetHeaderState(): void {
  currentModel = null;
  currentContext = null;
  currentThinking = null;
  lastReplyAt = null;
  renderSessionMeta();
}

/** Snapshot landed: adopt its model/context/reasoning and repaint. */
export function setHeaderState(
  model: ModelRef | null,
  context: ContextUsage | null,
  thinking: ThinkingLevel,
  lastReply: number | null,
): void {
  currentModel = model;
  currentContext = context;
  currentThinking = thinking;
  lastReplyAt = lastReply;
  renderHeader();
}

/** turn-end meta: the context size at completion keeps the chip live, and the
 *  completion time is the reading the info panel reports. */
export function noteTurnMeta(meta: TurnMeta): void {
  lastReplyAt = meta.completedAt;
  if (currentContext) currentContext = { ...currentContext, tokens: meta.tokens };
  renderSessionMeta();
}

export function renderHeader(): void {
  const s = deps.currentSession();
  const conversation = deps.continuousOpen();
  const item = deps.item();
  // The conversation rotates sessions and spans topics: its name is its own,
  // not the head's title. A detached session not listed yet — a task run's
  // own, opened from its run card — is named by its id.
  const chain = conversation ? deps.chain() : undefined;
  deps.showBot(chain);
  // The title is what the panel is *about*, so it is also the way in: the chain
  // list — unless the list is already on screen as the docked
  // sidebar, when the title is a plain heading.
  const plain = !!chain && !item && sidebarDocked();
  const list = !!chain && !item && !plain;
  titleAs(plain ? "h1" : "button");
  chatTitle.textContent = item ?? (conversation
    ? (chain ? `${chain.name}${chain.archivedAt === undefined ? "" : " · archived"}` : "Pier")
    : s ? (s.title ?? untitled(s.cwd)) : (deps.currentId() ?? "no session"));
  if (chain && !item) chatTitle.prepend(botFace(chain));
  if (item) {
    const dot = h("span", "mr-1.5 inline-block h-2 w-2 rounded-full align-middle");
    dot.style.background = topicColour(item);
    chatTitle.prepend(dot);
  }
  itemClose.classList.toggle("hidden", !item);
  // Below md the item view's one way back is its × (style.css): ‹, ⌂ and the context chip leave the title the bar.
  bar.toggleAttribute("data-item", !!item);
  if (list) chatTitle.append(icon(ChevronDown, "ml-1 inline-block h-3.5 w-3.5 align-middle text-neutral-500"));
  if (chatTitle.localName === "button") (chatTitle as HTMLButtonElement).disabled = !s && !list;
  chatTitle.classList.toggle("cursor-pointer", !plain && (!!s || list));
  chatTitle.title = list ? "Bots" : s && !plain ? "Session info" : "";
  if (list) chatTitle.setAttribute("aria-haspopup", "dialog");
  else chatTitle.removeAttribute("aria-haspopup");
  const anchor = chatTitle;
  chatTitle.onclick = list ? () => openChains() : s && !plain ? () => sessionInfo(anchor, s) : null;
  back.classList.toggle("hidden", conversation && !item);
  back.classList.toggle("flex", !conversation || !!item);
  toMain.toggleAttribute("data-show", !conversation || !!item);
  // The head's dot only for what a child's reader would go back for.
  const head = conversation ? undefined : headSession();
  back.replaceChildren(icon(ChevronLeft, "h-4.5 w-4.5"), ...(head && (head.state === "streaming" || head.unread) ? stateDot(head) : []));
  phase.replaceChildren(...(!conversation && s ? phaseTag(s) : []));
  renderSessionMeta();
}

/** Where a context reading stops being information and becomes something to
 *  act on — the chip's amber, and the one size worth a phone's bar line. */
const CONTEXT_WARN = 70;

/** Percent used of the room before `limit` (capped at 100): where Pi compacts,
 *  or where the conversation starts a new session — the window itself is never reached. */
const contextUsed = (tokens: number, limit: number): number =>
  Math.min(100, Math.round((tokens / limit) * 100));

/** The room the open session's context has: the conversation's head never
 *  reaches compaction — it is replaced past the rotation threshold. */
const contextLimit = (u: ContextUsage): number | null =>
  deps.continuousOpen() ? deps.rotateAt() : u.compactAt;

/** Full context reading: used against `limit`. */
const contextLabel = (u: ContextUsage, limit: number): string =>
  u.tokens === null
    ? `?/${compact(limit)}`
    : `${compact(u.tokens)}/${compact(limit)} · ${100 - contextUsed(u.tokens, limit)}% left`;

/** Title-row meta: model · reasoning · current context size. The
 *  conversation's model is the default and stays so, so its bar says only the
 *  context, in full and on one line at every width; ⋯ still changes the model. */
function renderSessionMeta(): void {
  const u = currentContext;
  const tokens = u?.tokens ?? null;
  const id = deps.currentId();
  const conversation = deps.continuousOpen();
  const items: HTMLElement[] = [];
  if (id && !conversation) {
    const pickerButton = (text: string, cls: string): HTMLElement => {
      const button = h("button", `cursor-pointer font-mono ${cls}`, text);
      button.title = "Change model or reasoning";
      button.onclick = () => void pickModel(button, id);
      return button;
    };
    if (currentModel) {
      // The only chip of open-ended length, so it is the one that gives up
      // characters when the row cannot fit — the readings after it are short,
      // and dropping off the strip's edge is not a reading at all.
      items.push(pickerButton(
        currentModel.id,
        "min-w-0 truncate rounded bg-indigo-50 px-1.5 py-px font-medium text-indigo-700 hover:bg-indigo-100",
      ));
    }
    if (currentThinking) {
      items.push(pickerButton(currentThinking, "flex-none text-neutral-500 hover:text-indigo-700"));
    }
  }
  // Context pressure decides two things: the chip's tone, and — below md —
  // whether this row is worth a line of the bar at all.
  const limit = u ? contextLimit(u) : null;
  let pressure = 0;
  if (u && tokens !== null && limit) {
    pressure = contextUsed(tokens, limit);
    const tone = pressure >= 90 ? "text-red-700" : pressure >= CONTEXT_WARN ? "text-amber-700" : "text-neutral-500";
    if (conversation) {
      const chip = h("span", `flex-none rounded-full bg-neutral-100 px-2 py-0.5 font-mono text-[12px] ${tone}`,
        compact(tokens).toLowerCase());
      chip.title = `Context: ${contextLabel(u, limit)} before the next message starts a new session`;
      items.push(chip);
    } else items.push(h("span", `flex-none font-mono ${tone}`, compact(tokens).toLowerCase()));
  }
  const children = items.flatMap((item, i) =>
    i === 0 ? [item] : [h("span", "flex-none text-neutral-300", "·"), item],
  );
  sessionMeta.replaceChildren(...children);
  sessionMeta.classList.toggle("hidden", items.length === 0);
  sessionMeta.classList.toggle("flex", items.length > 0);
  // On a phone only one chip is worth a second line: a context near full,
  // which is acted on. style.css shows only this one below md.
  sessionMeta.toggleAttribute("data-urgent", pressure >= CONTEXT_WARN);
  sessionMeta.toggleAttribute("data-inline", conversation);
}

/** Read-only details panel: what this session is and how full its context is.
 *  Opened from the ⋯ menu or the bar's title. `back` puts a return arrow in
 *  the head; returns the floated panel. */
function sessionInfo(anchor: HTMLElement, s: Pick<SessionInfo, "id" | "cwd" | "createdAt" | "title">, back?: () => void): HTMLElement {
  // The trailing relative time is supporting text, not part of the value.
  const rows: [string, string, string?][] = [
    ["Directory", s.cwd],
    ["Session", s.id],
  ];
  const current = s.id === deps.currentId();
  if (current) {
    rows.push(["Model", currentModel?.id ?? "—"]);
    // Same three readings the title row's chips carry, and in their order — the
    // panel is where they are read in full rather than glanced at.
    rows.push(["Reasoning", currentThinking ?? "—"]);
    const limit = currentContext ? contextLimit(currentContext) : null;
    rows.push(["Context", currentContext && limit ? contextLabel(currentContext, limit) : "—"]);
  }
  // Last, and beside the reply: only the two together say how long this session
  // has been running. Free either way — the listed summary already carries it.
  rows.push(["Created", stampTime(s.createdAt), agoLabel(s.createdAt)]);
  // The reply is live state, so only the selected session has one to report.
  if (current) {
    const at = lastReplyAt;
    rows.push(at === null ? ["Last reply", "—"] : ["Last reply", stampTime(at), agoLabel(at)]);
  }
  const panel = h("div", "w-[min(26rem,calc(100vw-2rem))] max-sm:w-full rounded-xl bg-white px-3 py-3 font-sans text-[15px] leading-normal");
  const close = h("button", "icon-btn h-11 w-11 sm:h-8 sm:w-8", icon(X));
  close.setAttribute("aria-label", "Close session info");
  close.onclick = closeMenu;
  const heading = h("div", "sticky top-0 z-10 flex items-start gap-2 bg-white pb-2",
    h("div", "min-w-0 flex-1",
      h("div", "text-sm font-medium text-neutral-500", "Session info"),
      h("h2", "mt-1 [overflow-wrap:anywhere] text-lg leading-7 font-semibold text-neutral-900", s.title ?? untitled(s.cwd))), close);
  if (back) {
    const arrow = h("button", "icon-btn h-11 w-11 sm:h-8 sm:w-8", icon(ArrowLeft));
    arrow.setAttribute("aria-label", "Back to session actions");
    arrow.onclick = back;
    heading.prepend(arrow);
  }
  panel.append(heading);
  const fields = h("dl", "");
  for (const [label, value, note] of rows) {
    const identifier = label === "Directory" || label === "Session";
    const shown = h("dd", `min-w-0 flex items-start gap-2 text-neutral-700 ${identifier ? "font-mono text-sm leading-6" : ""}`,
      h("span", "min-w-0 flex-1 [overflow-wrap:anywhere]", value));
    if (identifier) {
      const copy = copyBtn("min-h-11 min-w-11 sm:min-h-8 shrink-0 cursor-pointer rounded-lg px-2 py-1 text-[13px] font-sans text-neutral-500 hover:bg-neutral-100 focus-visible:outline-2", () => value);
      copy.setAttribute("aria-label", `Copy ${label.toLowerCase()}`);
      shown.append(copy);
    }
    if (note) shown.firstElementChild?.append(h("span", "ml-2 inline-block font-sans text-[13px] leading-5 text-neutral-500", note));
    const boundary = label === "Model" || label === "Created";
    fields.append(h("div", `grid gap-1 py-1.5 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:gap-3 ${boundary ? "mt-2 border-t border-neutral-200 pt-2.5" : ""}`,
      h("dt", "text-[15px] text-neutral-500", label === "Session" ? "Session ID" : label), shown));
  }
  panel.append(fields);
  return openPanel(anchor, panel);
}

async function pickModel(anchor: HTMLElement, id: string, fromMenu = false): Promise<void> {
  const loading = h("div", "px-3 py-3 text-[15px] text-neutral-500", "Loading models…");
  const content = h("div", "w-[min(24rem,calc(100vw-2rem))] min-w-0 max-sm:w-full", loading);
  // What the panel is showing right now — the placeholder, then the picker the
  // cache drew, then the picker the read reconciled.
  let shown: HTMLElement = loading;
  if (fromMenu) content.prepend(panelHead(anchor, "Close model picker"));
  openPanel(anchor, content);
  // Closing or replacing the panel cancels presentation of an in-flight read.
  const visible = (): boolean => shown.isConnected && !shown.closest("[inert]");
  // A reconcile that changes nothing must not redraw: it would drop the search
  // the user typed and collapse the group they just opened.
  let drawn = "";
  // The selector's level is the user's choice for the model they pick next, re-applied after
  // the switch: Pi clamps the level to the old model's, which may have lacked it. A read that
  // left before the pick landed must not redraw it away.
  let picked: ThinkingLevel | null = null;
  const draw = (models: ModelRef[], read: ThinkingLevel, levels: ThinkingLevel[]): void => {
    const level = picked ?? read;
    const state = JSON.stringify([models, level, levels]);
    if (state === drawn) return;
    drawn = state;
    const picker = modelPicker({
      models,
      current: id === deps.currentId() ? currentModel : null,
      thinkingLevel: level,
      thinkingLevels: levels,
      onPick: (m, thinking) => {
        closeMenu();
        void applyModel(id, m, thinking ?? picked ?? level);
      },
      onThinkingPick: (l) => {
        picked = l;
        void setThinkingLevel(id, l);
      },
    });
    shown.replaceWith(picker);
    shown = picker;
    openPanel(anchor, content);
  };
  // Only the current session's model and level are known here, so only its
  // picker opens on the cache; another session's still waits for the read.
  const warm = id === deps.currentId() && currentModel ? levelsByModel.get(modelKey(currentModel)) : undefined;
  if (catalog && warm && currentThinking) draw(catalog, currentThinking, warm);
  try {
    const [models, thinking] = await Promise.all([
      mustGetJson<ModelRef[]>(`/api/sessions/${id}/models`, "Could not load models"),
      mustGetJson<{ level: ThinkingLevel; levels: ThinkingLevel[] }>(
        `/api/sessions/${id}/thinking`,
        "Could not read the reasoning level",
      ),
    ]);
    catalog = models;
    if (id === deps.currentId() && currentModel) levelsByModel.set(modelKey(currentModel), thinking.levels);
    if (!visible()) return;
    draw(models, thinking.level, thinking.levels);
  } catch (err) {
    // A cached picker is on screen and may be out of date, so the failure goes
    // to the transcript rather than replacing a list the user can still use.
    if (drawn) appendTurn("error", `model options are stale: ${String(err)}`);
    else if (visible()) {
      loading.textContent = `Could not load models: ${String(err)}`;
      loading.setAttribute("role", "alert");
    } else {
      appendTurn("error", `model options failed: ${String(err)}`);
    }
  }
}

/** Model, then reasoning — in that order and only on success, because which
 *  levels exist depends on the model (Pi clamps an unsupported one). */
async function applyModel(id: string, model: ModelRef, thinking?: ThinkingLevel): Promise<void> {
  if (!(await setModel(id, model))) return;
  if (thinking) await setThinkingLevel(id, thinking);
}

async function setModel(id: string, model: ModelRef): Promise<boolean> {
  const previous = currentModel;
  if (id === deps.currentId()) {
    currentModel = model; // optimistic; the POST response is the truth
    renderHeader();
  }
  const res = await sendJson(`/api/sessions/${id}/model`, model);
  if (!res.ok) {
    const { error } = (await res.json().catch(() => ({}))) as { error?: string };
    if (id === deps.currentId()) {
      currentModel = previous; // the optimistic chip was a lie; take it back
      renderHeader();
    }
    appendTurn("error", `model change failed: ${error ?? res.status}`);
    return false;
  }
  // Pi clamps the reasoning level to the new model's, so the level comes back with it.
  const { model: applied, thinkingLevel } = (await res.json()) as { model: ModelRef | null; thinkingLevel: ThinkingLevel };
  if (id === deps.currentId() && applied) {
    currentModel = applied;
    currentThinking = thinkingLevel;
    renderHeader();
  }
  return true;
}

/** Pi clamps an unsupported level, so the response — not the request — is
 *  what the header reports. */
async function setThinkingLevel(id: string, level: ThinkingLevel): Promise<void> {
  const res = await sendJson(`/api/sessions/${id}/thinking`, { level });
  if (!res.ok) {
    appendTurn("error", `reasoning change failed: ${res.status}`);
    return;
  }
  const { level: applied } = (await res.json()) as { level: ThinkingLevel };
  if (id === deps.currentId()) {
    currentThinking = applied;
    renderSessionMeta();
  }
}

/** Head of a follow-up panel: back to the menu and close. */
function panelHead(anchor: HTMLElement, closeLabel: string): HTMLElement {
  const arrow = h("button", "icon-btn h-11 w-11", icon(ArrowLeft));
  arrow.setAttribute("aria-label", "Back to session actions");
  arrow.onclick = () => barMenu(anchor);
  const close = h("button", "icon-btn h-11 w-11", icon(X));
  close.setAttribute("aria-label", closeLabel);
  close.onclick = closeMenu;
  return h("div", "flex items-center justify-between border-b border-neutral-200 pb-2 mb-2", arrow, close);
}

/** The bar's ⋯. Session info and the model need a session, so before the
 *  conversation's first reply they are shown and say so rather than vanish. */
function barMenu(anchor: HTMLElement): void {
  const s = deps.currentSession();
  const conversation = deps.continuousOpen();
  const chain = conversation ? deps.chain() : undefined;
  const later = s ? {} : { disabled: true, hint: "after the first reply" };
  const items: MenuItem[] = [
    {
      label: "Session info",
      onSelect: () => s && sessionInfo(anchor, s, () => barMenu(anchor)),
      ...later,
    },
    {
      label: "System prompt",
      onSelect: () => {
        if (!s) return;
        closeMenu();
        openSystemPrompt(s);
      },
      ...later,
    },
    {
      label: "Browse files",
      chord: chordLabel(FILES_KEY),
      onSelect: () => {
        closeMenu();
        deps.openFiles();
      },
    },
    {
      label: "Model & reasoning…",
      separatorBefore: true,
      hint: currentModel?.id ?? "…",
      onSelect: () => s && void pickModel(anchor, s.id, true),
      ...later,
    },
    // The bot's, so only in its conversation: its slot's menu.
    ...(chain ? currentBotMenu(chain, anchor).map((entry, i) => ({ ...entry, separatorBefore: i === 0 })) : []),
    {
      label: "Sidebar",
      separatorBefore: !chain,
      chord: chordLabel(SIDEBAR_KEY),
      onSelect: () => {
        closeMenu();
        toggleSidebar();
      },
    },
    {
      label: "Settings",
      onSelect: () => {
        closeMenu();
        deps.openSettings();
      },
    },
  ];
  openMenu(anchor, items, conversation ? (chain?.name ?? "Pier") : s ? (s.title ?? untitled(s.cwd)) : "Session");
}

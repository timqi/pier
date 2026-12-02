// Chat ↔ Console switching and the hash router: the Console views, which chat
// elements hide while one is open, and the address bar's copy of "where am I".

import { turnsPane } from "./chat.js";
import { syncQueuePanel } from "./composer.js";
import { endVoice } from "./voice-input.js";
import { $, consoleView, h, type ConsoleView } from "./dom.js";
import type { SessionInfo } from "./drawer.js";

/** Everything the view switcher needs from the orchestrator (main.ts). */
interface ViewsDeps {
  cancelNavigation: () => void;
  currentId: () => string | null;
  currentSession: () => SessionInfo | undefined;
  select: (id: string) => void;
  /** One of the current chain's sessions, which its route names instead. */
  inConversation: (id: string) => boolean;
  /** The chain the conversation pane shows; null before the list answers. */
  chainId: () => string | null;
  /** A chain's conversation, or one item's view in it (docs/design/15-item-view.md); no chain
   *  is the last one viewed (an item: the one chain holding it), else the first. */
  openChain: (chain: string | null, problem: string | null) => void;
  /** The selected session's turns just came (back) on screen. */
  maybeAckRead: () => void;
}

let deps: ViewsDeps;

const composerForm = $<HTMLFormElement>("#composer");

// Console views hide chat elements but leave session SSE wiring untouched.
const chatEls = [$("#bar"), turnsPane, composerForm, $("#fabs")];

export const isChatVisible = (): boolean => openName === null;

const main = $("main");
/** The accent of the bot whose conversation or item view the chat shows. */
let bot: string | undefined;
/** The bot's ramp on <main> while the chat shows; an overlay view, like a popover on body, wears the instance's. */
const paintBot = (): void => {
  if (bot && openName === null) main.dataset.accent = bot;
  else delete main.dataset.accent;
};
export function setBotAccent(accent: string | undefined): void {
  bot = accent;
  paintBot();
}

export type ConsoleName = "settings";

/** Built so far — a view arrives with its own chunk the first time it opens. */
const views = new Map<ConsoleName, ConsoleView>();
/** In-flight builds, so leaving and reopening a loading view cannot construct
 *  it twice and duplicate its document listeners. */
const building = new Map<ConsoleName, Promise<ConsoleView>>();
/** Which view the route says is open, set before its chunk lands: the overlay
 *  toggles may not wait on a fetch to know where they are. */
let openName: ConsoleName | null = null;
let openRequest = 0;

// Settings drops over whatever was on screen and its ✕ returns there — it
// remembers where it was opened from.
const origins = new Map<ConsoleName, Route>();

const CONSOLE_LABELS: Record<ConsoleName, string> = {
  settings: "Settings",
};

/** Open a Console view by name — callers address them this way rather
 *  than clicking each other's buttons. */
export function showConsole(name: ConsoleName, arg?: string, query?: string): void {
  deps.cancelNavigation();
  // Switching tabs re-enters the same view: not a new origin.
  const from = parseHash();
  if (from && !(from.kind === "console" && from.name === name)) origins.set(name, from);
  setHash({ kind: "console", name, arg, query });
  openName = name;
  paintBot();
  for (const el of chatEls) el.classList.add("hidden");
  endVoice(); // no microphone behind a draft nobody can see
  syncQueuePanel();
  for (const [built, view] of views) if (built !== name) view.hide();
  void openView(name, arg, query, ++openRequest);
}

/** A view's module loads on first open. A chunk that will not load says so
 *  where the view would have been (§5). */
async function openView(name: ConsoleName, arg: string | undefined, query: string | undefined, request: number): Promise<void> {
  let view = views.get(name);
  if (!view) {
    let pending = building.get(name);
    if (!pending) {
      const root = $(`#${name}-view`);
      pending = BUILD[name](root).catch((err: unknown) => {
        // A stub view, not a loose message: the pane still has to hide when the
        // chat comes back. It says reload because a chunk that failed to load
        // will not load until the page does.
        console.warn(`${name} view failed to load`, err);
        return consoleView(root, () =>
          root.replaceChildren(
            h("p", "p-4 text-[13px] text-red-600", `Could not load ${CONSOLE_LABELS[name]} — reload the page.`),
          ),
        );
      });
      building.set(name, pending);
    }
    view = await pending;
    views.set(name, view);
    building.delete(name);
  }
  // The same view may have been left and reopened with a different argument.
  if (openName !== name || request !== openRequest) return;
  view.show(arg, query);
}

/** The Files dialog (explorer.ts) on a cwd — or none, which reopens where the
 *  current session left off. `select` names a file under it to open (Settings
 *  → Agent's Browse files). A chunk that will not load is an unhandled
 *  rejection, which report.ts puts in the chat (§5). */
export const showFiles = (dir?: string, select?: string): void =>
  void import("./explorer.js").then((m) => m.openFiles(deps.currentSession(), dir, select));

/** The chord's version: one key both opens the dialog and, pressed again, closes it. */
export const toggleFiles = (): void =>
  void import("./explorer.js").then((m) => m.toggleFiles(deps.currentSession()));

/** An overlay's ✕ and Esc. Back to the route it was opened from, and the
 *  current chat when that is unknown (a bookmarked or reloaded #/settings,
 *  where there is no "from"). */
function closeOverlay(name: ConsoleName): void {
  const id = deps.currentId();
  const back = origins.get(name) ?? (id ? chatRoute(id) : CONVERSATION);
  origins.delete(name);
  setHash(back);
  applyRoute();
}

export function showChat(): void {
  if (!openName) return;
  openName = null;
  paintBot();
  for (const view of views.values()) view.hide();
  for (const el of chatEls) el.classList.remove("hidden");
  syncQueuePanel();
  deps.maybeAckRead(); // the selected session's turns just came (back) on screen
}

// --- routing -----------------------------------------------------------------------
// Hash, not path: the static file server stays a static file server.

// A chain's own route: its head session rotates, the address does not. `#/conversation`
// (no chain) is a bookmark from before chains, resolved by main.ts.
type Route =
  | { kind: "session"; id: string }
  | { kind: "conversation"; chain?: string }
  | { kind: "item"; problem: string; chain?: string }
  | { kind: "console"; name: ConsoleName; arg?: string; query?: string };

const CONVERSATION: Route = { kind: "conversation" };

/** A route without its chain names the current one. */
function chainPath(chain?: string): string {
  const id = chain ?? deps.chainId();
  return id ? `#/chain/${encodeURIComponent(id)}` : "#/conversation";
}

const hashOf = (r: Route): string =>
  r.kind === "session"
    ? `#/session/${encodeURIComponent(r.id)}`
    : r.kind === "conversation"
    ? chainPath(r.chain)
    : r.kind === "item"
    ? `${chainPath(r.chain)}/item/${encodeURIComponent(r.problem)}`
    : `#/${r.name}${r.arg ? `/${encodeURIComponent(r.arg)}` : ""}${r.query ? `?${r.query}` : ""}`;

/** Bookmarks to `#/config`, `#/channels`, `#/providers` land on the Settings tab that holds them. */
const FOLDED: Record<string, string> = { config: "files", channels: "channels", providers: "models" };

function parseHash(): Route | null {
  const tail = location.hash.replace(/^#\/?/, "");
  const mark = tail.indexOf("?");
  const parts = (mark < 0 ? tail : tail.slice(0, mark)).split("/");
  const [head = "", encoded] = parts;
  const query = mark < 0 ? undefined : tail.slice(mark + 1) || undefined;
  let arg: string | undefined;
  let problem: string | undefined;
  // A hand-typed hash may not decode; that is the unknown-route fallback, not a crash.
  try {
    arg = encoded ? decodeURIComponent(encoded) : undefined;
    // `#/chain/<id>/item/<p>`, `#/conversation/item/<p>`.
    const at = head === "chain" ? 2 : 1;
    problem = parts[at] === "item" && parts[at + 1] ? decodeURIComponent(parts[at + 1]!) : undefined;
  } catch { return null; }
  if (head === "chain" && arg) return problem ? { kind: "item", problem, chain: arg } : { kind: "conversation", chain: arg };
  if (head === "conversation" && problem) return { kind: "item", problem };
  if (FOLDED[head]) return { kind: "console", name: "settings", arg: FOLDED[head] };
  // The labels are the name list too — a route may not wait for a view to be
  // built. hasOwn, not `in`: `#/toString` is a hash anyone can type.
  if (Object.hasOwn(CONSOLE_LABELS, head)) return { kind: "console", name: head as ConsoleName, arg, query };
  if (head === "session" && arg) return { kind: "session", id: arg };
  if (head === "conversation" && !arg) return CONVERSATION;
  return null; // unknown or empty → the fallback in applyRoute()
}

// While a route is applied the UI must not rewrite the hash it is reading; the
// guard spans only the synchronous view switch, never the history fetch.
let applyingRoute = false;

function setHash(r: Route, replace = false): void {
  if (applyingRoute) return;
  const next = hashOf(r);
  if (location.hash === next) return;
  if (replace) history.replaceState(null, "", next);
  else history.pushState(null, "", next); // our own sync is not a second navigation intent
}

const chatRoute = (id: string): Route => (deps.inConversation(id) ? CONVERSATION : { kind: "session", id });

export const setSessionHash = (id: string): void => setHash(chatRoute(id));
export const setConversationHash = (): void => setHash(CONVERSATION);
export const setItemHash = (problem: string, replace = false): void => setHash({ kind: "item", problem }, replace);

/** Hash → UI. Session routes may name sessions not listed yet; select
 *  verifies them. A bare or unknown hash is the conversation. */
export function applyRoute(): void {
  deps.cancelNavigation();
  const route = parseHash() ?? CONVERSATION;
  applyingRoute = true;
  try {
    if (route.kind === "conversation") deps.openChain(route.chain ?? null, null);
    else if (route.kind === "item") deps.openChain(route.chain ?? null, route.problem);
    else if (route.kind === "session") {
      if (route.id !== deps.currentId()) deps.select(route.id);
      else showChat();
    } else {
      // An overlay over nothing yet (a reloaded #/settings): the conversation is what it closes to.
      if (!deps.currentId()) deps.openChain(null, null);
      showConsole(route.name, route.arg, route.query);
    }
  } finally {
    applyingRoute = false;
  }
  // Name where we landed without adding a history entry: a chain member's id is its chain,
  // `#/conversation` the chain it resolved to.
  if (route.kind === "conversation") setHash(CONVERSATION, true);
  else if (route.kind === "session") setHash(chatRoute(route.id), true);
}

/** One dynamic import per view, with the deps it is built from. `deps` is read
 *  when a view opens, not when this table is written, so it is already set. */
const BUILD: Record<ConsoleName, (root: HTMLElement) => Promise<ConsoleView>> = {
  settings: async (root) =>
    (await import("./settings.js")).createSettingsView(
      root,
      // Through the router, not a local re-render: the hash is the one
      // copy of "where am I", and Back should walk tabs too.
      (t) => showConsole("settings", t),
      showFiles,
      () => closeOverlay("settings"),
    ),
};

export function initViews(d: ViewsDeps): void {
  deps = d;
  window.onhashchange = applyRoute; // Back/forward and hand-edited URLs
}

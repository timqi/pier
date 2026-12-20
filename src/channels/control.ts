// What an adapter may do beyond handing a prompt over: act on a thread's
// session, and claim the identity its chats belong to. Not part of the
// `Channel` seam: the channel layer owns the router and the stores and hands
// adapters this narrow interface instead. Thin wrappers; no policy.

import { projectCwds } from "../core/identity.js";
import type { Router } from "../core/router.js";
import { PIER_WORKSPACE } from "../paths.js";
import type {
  AgentFactory,
  AgentLaunchOptions,
  AgentSession,
  ConversationKey,
  InboundMessage,
  LedgerRun,
  ModelRef,
  SessionState,
  ThinkingLevel,
  TurnMeta,
} from "../core/types.js";
import type { ModelMenuEntry } from "../settings.js";
import type { ChannelStore } from "./config.js";
import type { ConversationStore } from "./conversations.js";
import type { OtherChain } from "./status.js";
import { type ChannelPlatform, chatOf, isChannelPlatform } from "./types.js";

export const NO_SESSION = "No session in this thread yet — start one first (Start in the panel).";
export const HAS_SESSION = "This thread already has a session — send your question as a message.";

export interface ConversationStatus {
  sessionId: string;
  cwd: string;
  state: SessionState;
  /** No turn in the transcript yet: the panel says "created, no message yet". */
  empty: boolean;
  model: ModelRef | undefined;
  thinking: ThinkingLevel;
  tokens: number | null;
  compactAt: number | null; // where Pi compacts, as the web header shows it
}

export interface ChannelControl {
  launchFor(key: ConversationKey): Partial<AgentLaunchOptions>;
  /** The identity an adapter starts under. A different one than last time means
   *  a new bot: its DMs are new chats, so the old ones and every thread in them
   *  are forgotten. Returns the chat ids dropped, for the adapter's log. */
  claimBot(platform: ChannelPlatform, botId: string): string[];
  /** Has this conversation ever had a session? Durable: a reply inside a
   *  thread Pier owns is addressed, and that must hold across a reload. */
  knows(key: ConversationKey): boolean;
  abort(key: ConversationKey): Promise<void>;
  /** Is a turn still running in this thread? Attachment only, so it stays
   *  synchronous: the receipt sweep asks on every inbound message and must
   *  neither resume nor create a session. */
  working(key: ConversationKey): boolean;
  /** Null when the thread has no session; an evicted one is resumed, never
   *  answered null. */
  status(key: ConversationKey): Promise<ConversationStatus | null>;
  /** The operator's pinned models, the same list `pier task --model ?` prints. */
  pins(): ModelMenuEntry[];
  /** Rejects with NO_SESSION for a thread without one: a confirmed no-op is a lie. */
  setModel(key: ConversationKey, model: ModelRef): Promise<void>;
  setThinking(key: ConversationKey, level: ThinkingLevel): Promise<void>;
  /** `over` carries only what was chosen; the chat defaults fill the rest.
   *  The launch is recorded beside the row: Pi writes nothing until the first
   *  reply, so until then the record is the session. */
  newSession(key: ConversationKey, over?: Partial<AgentLaunchOptions>): Promise<string>;
  /** Distinct cwds of the backend's session listing, newest first, after the
   *  directory the chat launches in. */
  recentDirs(key: ConversationKey, limit?: number): Promise<string[]>;
  /** Any key in the home chat, top-level or in a thread: all of it is the head's. */
  isHome(key: ConversationKey): boolean;
  /** The thread's session's skills, `[]` when it has none: `/skills` in a thread. */
  skills(key: ConversationKey): Promise<{ name: string; description: string }[]>;
}

/** A main-flow reply's chain: its buttons carry `id`; `away` — the chat has switched
 *  from it — puts a grey `chain · <name>` line over the reply; `launched` the runs the
 *  head started in the turn being delivered, a silent turn's footer. */
export interface Speaker {
  id: string;
  name: string;
  away: boolean;
  launched: Pick<LedgerRun, "name" | "tier">[];
}

/** The home chat's chains as its adapter needs them (docs/plans/30-multi-chain.md §IM),
 *  wired by runtime.ts, which owns the chat's pointer. */
export interface HomeChains {
  /** The chain whose head answers in the main flow now, with the runs it launched in `turn`. */
  speaker(turn?: TurnMeta): Speaker | undefined;
  /** A tap on a main-flow message goes to the chain whose head offered it, not the chat's current one. */
  tap(msg: InboundMessage, chainId: string): void;
  /** The chains other than the current one with something in them, for `/status`'s card. */
  others(): OtherChain[];
}

interface ControlDeps {
  router: Router;
  factory: AgentFactory;
  conversations: ConversationStore;
  store: ChannelStore;
  modelMenu: () => ModelMenuEntry[];
}

export function createControl({ router, factory, conversations, store, modelMenu }: ControlDeps): ChannelControl {
  const launchFor = (key: ConversationKey): Partial<AgentLaunchOptions> => {
    if (!isChannelPlatform(key.channelId)) return {};
    const launch = store.launch(key.channelId, chatOf(key.conversationId));
    return {
      cwd: launch.cwd || undefined,
      model: launch.model ?? undefined,
      thinking: launch.thinking ?? undefined,
    };
  };

  /** The thread's session, resumed if evicted; undefined when the thread has
   *  none. Never creates: a look at the panel must not open a session. */
  const live = async (key: ConversationKey): Promise<AgentSession | undefined> => {
    if (!conversations.get(key)) return undefined;
    return router.sessionOf(key) ?? router.ensure(key);
  };

  return {
    launchFor,

    claimBot(platform, botId) {
      const dropped = store.claimBot(platform, botId);
      for (const chatId of dropped) conversations.forgetChat(platform, chatId);
      return dropped;
    },

    knows: (key) => conversations.get(key) !== undefined,

    abort: (key) => router.abortConversation(key),

    working: (key) => router.sessionOf(key)?.state === "streaming",

    async status(key) {
      const session = await live(key);
      if (!session) return null;
      const summary = await factory.find(session.id);
      const usage = session.contextUsage;
      return {
        sessionId: session.id,
        // Not on disk until its first reply; the launch record knows where it is.
        cwd: summary?.cwd ?? conversations.launchOf(key)?.cwd ?? "",
        state: session.state,
        empty: (await session.history()).length === 0,
        model: session.model,
        thinking: session.thinkingLevel,
        tokens: usage?.tokens ?? null,
        compactAt: usage?.compactAt ?? null,
      };
    },

    // C5: a row on another runtime is for task runs; a chat stays on Pi, as the web picker shows it.
    pins: () => modelMenu().filter((pin) => !pin.runtime),

    async setModel(key, model) {
      const session = await live(key);
      if (!session) throw new Error(NO_SESSION);
      await session.setModel(model);
      conversations.amendLaunch(key, { model });
    },

    async setThinking(key, level) {
      const session = await live(key);
      if (!session) throw new Error(NO_SESSION);
      session.setThinkingLevel(level);
      conversations.amendLaunch(key, { thinking: level });
    },

    async newSession(key, over = {}) {
      const defaults = launchFor(key);
      const launch: AgentLaunchOptions = { ...defaults, ...over, cwd: over.cwd || defaults.cwd || PIER_WORKSPACE };
      const session = await factory.create(launch);
      // A message already inside the router's resolve can write the row while Pi
      // was opening: the first row wins, and the session nobody routes to goes.
      if (conversations.get(key)) {
        await session.dispose();
        throw new Error(HAS_SESSION);
      }
      // Persist before attaching: a crash between must not leave an unrecorded session.
      conversations.set(key, session.id, launch);
      router.attach(key, session);
      return session.id;
    },

    async recentDirs(key, limit = 6) {
      const own = launchFor(key).cwd;
      // The web's rule (worktrees folded into their project); task runs' directories count too.
      const seen = new Set<string>([...(own ? [own] : []), ...projectCwds(await factory.list())]);
      return [...seen].slice(0, limit);
    },

    isHome(key) {
      const home = store.home();
      return home?.platform === key.channelId && home.chatId === chatOf(key.conversationId);
    },

    skills: async (key) => (await live(key))?.skills() ?? [],
  };
}

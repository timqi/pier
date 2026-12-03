// Adapter golden test: fake long-connection events in, normalized messages and
// recorded API calls out. Hermetic — no network, no $HOME (in-memory store).

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { splitInboundFiles } from "../core/inbound-file.js";
import { openItemPresentation } from "../core/open-items.js";
import { splitReply } from "../core/reply.js";
import { openDb } from "../db.js";
import type {
  AgentLaunchOptions,
  ConversationKey,
  InboundMessage,
  ModelRef,
  OpenItemPresentation,
  SessionState,
  ThinkingLevel,
} from "../core/types.js";
import { ChannelStore } from "./config.js";
import type { ChannelControl, Speaker } from "./control.js";
import { LarkChannel } from "./lark.js";
import { STALE_OPTION } from "./lines.js";
import type {
  LarkCard,
  LarkCardAction,
  LarkClient,
  LarkFetched,
  LarkHandlers,
  LarkMessageEvent,
  LarkTarget,
} from "./lark-api.js";
import { ReceiptLedger } from "./receipts.js";
import type { OtherChain } from "./status.js";
import { chatOf } from "./types.js";

const ME = "ou_bot";
const CHAT = "oc_100";
const USER = "ou_42";

class FakeClient implements LarkClient {
  /** replyCard calls: which message was replied to, with which card. */
  readonly replied: { to: string; card: LarkCard }[] = [];
  readonly patched: { messageId: string; card: LarkCard }[] = [];
  readonly deleted: string[] = [];
  readonly reactions: { messageId: string; emoji: string; add: boolean }[] = [];
  readonly downloads: { messageId: string; fileKey: string; type: string }[] = [];
  /** Cards by message id, for the button-label readback. */
  readonly cards = new Map<string, LarkCard>();
  /** Set by start(); the test pushes events through it. */
  handlers: LarkHandlers = { onMessage: () => {}, onCardAction: () => {} };
  socketClosed = false;
  private nextId = 900;

  botOpenId(): Promise<string> {
    return Promise.resolve(ME);
  }

  connect(handlers: LarkHandlers): Promise<{ close(): Promise<void> }> {
    this.handlers = handlers;
    return Promise.resolve({
      close: () => {
        this.socketClosed = true;
        return Promise.resolve();
      },
    });
  }

  replyCard(to: string, card: LarkCard): Promise<{ messageId: string }> {
    this.replied.push({ to, card });
    const messageId = `om_${this.nextId++}`;
    this.cards.set(messageId, card);
    return Promise.resolve({ messageId });
  }

  /** sendCard calls: the home chat's main flow. */
  readonly sent: { chatId: string; card: LarkCard }[] = [];

  sendCard(chatId: string, card: LarkCard): Promise<{ messageId: string }> {
    this.sent.push({ chatId, card });
    const messageId = `om_${this.nextId++}`;
    this.cards.set(messageId, card);
    return Promise.resolve({ messageId });
  }

  patchCard(messageId: string, card: LarkCard): Promise<void> {
    this.patched.push({ messageId, card });
    this.cards.set(messageId, card);
    return Promise.resolve();
  }

  deleteMessage(messageId: string): Promise<void> {
    this.deleted.push(messageId);
    return Promise.resolve();
  }

  addReaction(messageId: string, emoji: string): Promise<void> {
    this.reactions.push({ messageId, emoji, add: true });
    return Promise.resolve();
  }

  removeReaction(messageId: string, emoji: string): Promise<void> {
    this.reactions.push({ messageId, emoji, add: false });
    return Promise.resolve();
  }

  chatName(chatId: string): Promise<string | undefined> {
    return Promise.resolve(chatId === CHAT ? "ops" : undefined);
  }

  userName(openId: string): Promise<string> {
    return Promise.resolve(openId === USER ? "Q" : openId);
  }

  /** What message.get answers, by id; a miss is Lark's error. */
  readonly stored = new Map<string, LarkFetched>();
  readonly fetched: string[] = [];

  message(messageId: string): Promise<LarkFetched> {
    this.fetched.push(messageId);
    const hit = this.stored.get(messageId);
    return hit ? Promise.resolve(hit) : Promise.reject(new Error(`lark message.get: 230027 Lack of necessary permissions.`));
  }

  oversized = false;

  download(
    messageId: string,
    fileKey: string,
    type: "image" | "file",
    maxBytes: number,
  ): Promise<{ bytes: Uint8Array }> {
    this.downloads.push({ messageId, fileKey, type });
    if (this.oversized) return Promise.reject(new Error(`lark resource ${fileKey}: too large (>${maxBytes} bytes)`));
    return Promise.resolve({ bytes: new TextEncoder().encode("fo") });
  }

  readonly uploads: (LarkTarget & { name: string; image: boolean; size: number })[] = [];

  uploadFile(
    to: LarkTarget,
    file: { name: string; bytes: Uint8Array; image: boolean },
  ): Promise<void> {
    this.uploads.push({ ...to, name: file.name, image: file.image, size: file.bytes.length });
    return Promise.resolve();
  }
}

let store: ChannelStore;
let client: FakeClient;
let channel: LarkChannel;
let inbound: InboundMessage[];
let dropped: string[];
let receipts: ReceiptLedger;
let aborted: string[];
let known: Set<string>;
/** The home chat's id, when the test made one. */
let homeChat: string | undefined;
/** The chain the runtime would say a main-flow reply is, and the taps it was handed. */
let speaker: Speaker | undefined;
let tapped: [string, string][];
/** The other chains the fake home lists under `/status`'s card. */
let others: OtherChain[];
let control: ChannelControl & {
  created: ({ key: string } & Partial<AgentLaunchOptions>)[];
  sessionState: SessionState;
};

let eventSeq = 0;
/** Set by `openGates`: `message` mentions the bot unless the test names mentions. */
let mentionAll = false;

/** One `im.message.receive_v1` event, text unless overridden. */
function message(over: {
  text?: string;
  messageId?: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  chatId?: string;
  chatType?: string;
  messageType?: string;
  content?: string;
  mentions?: { key: string; id?: { open_id?: string }; name?: string }[];
  senderId?: string;
  senderType?: string;
  eventId?: string;
}): LarkMessageEvent {
  eventSeq++;
  return {
    eventId: over.eventId ?? `ev${eventSeq}`,
    senderId: over.senderId ?? USER,
    senderType: over.senderType ?? "user",
    message: {
      messageId: over.messageId ?? `om_in_${eventSeq}`,
      rootId: over.rootId,
      parentId: over.parentId,
      threadId: over.threadId,
      chatId: over.chatId ?? CHAT,
      chatType: over.chatType ?? "group",
      messageType: over.messageType ?? "text",
      content: over.content ?? JSON.stringify({ text: over.text ?? "" }),
      // The key is not in the text, so nothing in it is replaced.
      mentions: over.mentions ?? (mentionAll ? [{ key: "@_pier", id: { open_id: ME }, name: "Pier" }] : undefined),
    },
  };
}

/** Wait for the handlers the adapter has in flight, reaching for its chains
 *  because a fixed sleep is a race: saving an attachment's bytes is real I/O
 *  with no upper bound on a loaded machine. */
async function settled(): Promise<void> {
  const chains = (channel as unknown as { chains: { size: number } }).chains;
  await vi.waitFor(() => expect(chains.size).toBe(0), { interval: 1, timeout: 5_000 });
}

/** Push events and let the per-chat chains drain. */
async function feed(...events: LarkMessageEvent[]): Promise<void> {
  for (const event of events) client.handlers.onMessage(event);
  await settled();
}

async function act(action: LarkCardAction): Promise<void> {
  client.handlers.onCardAction(action);
  await settled();
}

/** Bind the test sender and address the bot in every later message that names
 *  no mentions, so a group message passes the fixed gate. */
function openGates(): void {
  bind();
  mentionAll = true;
}

function bind(): void {
  store.redeemBindCode("lark", store.issueBindCode("lark").code, { id: USER, name: "Q" });
}

/** All markdown bodies of a card, joined — most assertions only need text. */
const bodyText = (card: LarkCard): string =>
  card.body.elements.flatMap((el) => (el.tag === "markdown" ? [el.content] : [])).join("\n");

/** Every button label on a card, rows flattened in the order they are drawn. */
const buttonLabels = (card: LarkCard): string[] =>
  card.body.elements.flatMap((el) =>
    el.tag === "column_set" ? el.columns.flatMap((c) => c.elements.map((b) => b.text.content)) : []
  );

function fakeControl() {
  const state = {
    created: [] as ({ key: string } & Partial<AgentLaunchOptions>)[],
    sessionState: "idle" as SessionState,
    model: { provider: "anthropic", id: "claude-opus-4-5" } as ModelRef | undefined,
    thinking: "medium" as ThinkingLevel,
    launchFor: () => ({}),
    claimBot: () => [] as string[],
    knows: (key: ConversationKey) => known.has(key.conversationId),
    isHome: (key: ConversationKey) => chatOf(key.conversationId) === homeChat,
    skills: () => Promise.resolve([{ name: "pier-tasks", description: "delegate work" }]),
    abort: (key: ConversationKey) => {
      aborted.push(key.conversationId);
      return Promise.resolve();
    },
    working: (key: ConversationKey) =>
      known.has(key.conversationId) && state.sessionState === "streaming",
    // Null where `knows` is false, as the real control's row decides both.
    status: (key: ConversationKey) =>
      Promise.resolve(known.has(key.conversationId)
        ? {
          sessionId: "session-abcdef12",
          cwd: "/srv/ops",
          state: state.sessionState,
          empty: false,
          model: state.model,
          thinking: state.thinking,
          tokens: 32_140,
          compactAt: 200_000,
        }
        : null),
    pins: () => [{ ...state.model!, thinking: state.thinking }],
    setModel: () => Promise.resolve(),
    setThinking: () => Promise.resolve(),
    recentDirs: () => Promise.resolve(["/srv/ops"]),
    newSession: (key: ConversationKey, over?: Partial<AgentLaunchOptions>) => {
      state.created.push({ key: key.conversationId, ...over });
      known.add(key.conversationId);
      return Promise.resolve("session-99887766");
    },
  };
  return state as unknown as typeof control;
}

beforeEach(async () => {
  const vault = new Map<string, string>();
  store = new ChannelStore(openDb(":memory:"), { get: (n) => vault.get(n), seal: (n, v) => void vault.set(n, v), remove: (n) => vault.delete(n) }, { encrypt: (v) => v, decrypt: (v) => v });
  client = new FakeClient();
  inbound = [];
  dropped = [];
  receipts = new ReceiptLedger("lark", openDb(":memory:"));
  aborted = [];
  known = new Set();
  mentionAll = false;
  homeChat = undefined;
  speaker = undefined;
  tapped = [];
  control = fakeControl();
  others = [];
  const home = { speaker: () => speaker, tap: (m: InboundMessage, chain: string) => void tapped.push([m.text, chain]), others: () => others };
  channel = new LarkChannel({ store, client, receipts, db: openDb(":memory:"), log: (m) => dropped.push(m), control, home });
  await channel.start((msg) => inbound.push(msg));
});

afterEach(async () => {
  await channel.stop();
});

describe("threads are the conversation", () => {
  it("keys a chat message by itself and answers in its own topic", async () => {
    openGates();
    await feed(message({ text: "ship it", messageId: "om_1" }));
    expect(inbound).toEqual([{
      key: { channelId: "lark", conversationId: `${CHAT}/om_1` },
      senderId: USER,
      sender: { id: USER, name: "Q" },
      text: "ship it",
      mode: "steer",
    }]);

    await channel.send(`${CHAT}/om_1`, { text: "done", suggestions: [] });
    // The reply goes to the root message (reply_in_thread), never the chat.
    expect(client.replied[0]!.to).toBe("om_1");
    expect(bodyText(client.replied[0]!.card)).toBe("done");
  });

  it("keeps a topic reply inside its topic", async () => {
    openGates();
    await feed(message({ text: "and now?", messageId: "om_2", rootId: "om_1" }));
    expect(inbound[0]!.key.conversationId).toBe(`${CHAT}/om_1`);
  });

  it("uploads a file the agent linked into the same thread", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pier-lark-out-")), "chart.png");
    writeFileSync(path, "px");
    await channel.send(`${CHAT}/om_1`, { text: `here [chart.png](file://${path})`, suggestions: [] });
    // The link is dead on every machine but this one, so the bytes go instead.
    expect(bodyText(client.replied[0]!.card)).toBe("here chart.png");
    expect(client.uploads).toEqual([{ root: "om_1", name: "chart.png", image: true, size: 2 }]);
  });

  it("refuses a conversation id without a root, loudly, and still settles receipts", async () => {
    await channel.send(CHAT, { text: "lost", suggestions: [] });
    expect(client.replied).toEqual([]);
    expect(dropped.some((m) => m.includes("refusing to answer"))).toBe(true);
  });
});

describe("gate", () => {
  it("drops an unmentioned group message when mention is required", async () => {
    bind();
    await feed(message({ text: "chatter" }));
    expect(inbound).toEqual([]);
    expect(dropped.some((m) => m.includes("not-addressed"))).toBe(true);
  });

  it("strips the bot mention and admits the message", async () => {
    bind();
    await feed(message({
      text: "@_user_1 deploy please",
      mentions: [{ key: "@_user_1", id: { open_id: ME }, name: "Pier" }],
    }));
    expect(inbound[0]!.text).toBe("deploy please");
  });

  it("resolves someone else's mention to their name", async () => {
    openGates();
    await feed(message({
      text: "@_user_1 ask @_user_2",
      mentions: [
        { key: "@_user_1", id: { open_id: ME }, name: "Pier" },
        { key: "@_user_2", id: { open_id: "ou_9" }, name: "Ana" },
      ],
    }));
    expect(inbound[0]!.text).toBe("ask @Ana");
  });

  it("admits an unmentioned reply inside a topic Pier owns", async () => {
    bind();
    known.add(`${CHAT}/om_1`);
    await feed(message({ text: "continue", rootId: "om_1" }));
    expect(inbound).toHaveLength(1);
  });

  it("ignores another app's messages", async () => {
    openGates();
    await feed(message({ text: "bot echo", senderType: "app" }));
    expect(inbound).toEqual([]);
  });

  it("deduplicates a redelivered event id", async () => {
    openGates();
    const event = message({ text: "once" });
    await feed(event, event);
    expect(inbound).toHaveLength(1);
    expect(dropped.some((m) => m.includes("duplicate event"))).toBe(true);
  });

  it("passes a command aimed at another bot through as ordinary text", async () => {
    openGates();
    await feed(message({ text: "/stop@otherbot" }));
    expect(aborted).toEqual([]);
    expect(inbound[0]!.text).toBe("/stop@otherbot");
  });

  it("hints an unbound DM sender instead of staying silent", async () => {
    await feed(message({ chatType: "p2p", text: "hello?" }));
    expect(inbound).toEqual([]);
    expect(bodyText(client.replied[0]!.card)).toContain("bind code");
  });

  it("binds with /bind in a DM and confirms", async () => {
    const { code } = store.issueBindCode("lark");
    await feed(message({ chatType: "p2p", text: `/bind ${code}` }));
    expect(store.isBound("lark", USER)).toBe(true);
    expect(bodyText(client.replied[0]!.card)).toContain("Bound as Q");
  });
});

describe("content shapes", () => {
  it("reads rich text (post) lines and title", async () => {
    openGates();
    await feed(message({
      messageType: "post",
      content: JSON.stringify({
        title: "Plan",
        content: [
          [{ tag: "text", text: "step one " }, { tag: "a", text: "docs", href: "https://x" }],
          [{ tag: "text", text: "step two" }],
        ],
      }),
    }));
    expect(inbound[0]!.text).toBe("Plan\nstep one docs\nstep two");
  });

  it("drops the bot's inline at from rich text and names everyone else's", async () => {
    openGates();
    await feed(message({
      messageType: "post",
      content: JSON.stringify({
        content: [[
          { tag: "at", user_id: ME, user_name: "Pier" },
          { tag: "text", text: " ask " },
          { tag: "at", user_id: "ou_9", user_name: "Ana" },
        ]],
      }),
      mentions: [{ key: "@_user_1", id: { open_id: ME }, name: "Pier" }],
    }));
    expect(inbound[0]!.text).toBe("ask @Ana");
  });

  it("downloads an image after the gate and rides it as a marker line", async () => {
    openGates();
    await feed(message({
      messageType: "image",
      messageId: "om_img",
      content: JSON.stringify({ image_key: "img_k1" }),
    }));
    expect(client.downloads).toEqual([{ messageId: "om_img", fileKey: "img_k1", type: "image" }]);
    const { paths } = splitInboundFiles(inbound[0]!.text);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatch(/inbox\/lark\//);
  });

  it("never downloads for a sender the gate refused", async () => {
    await feed(message({
      messageType: "image",
      content: JSON.stringify({ image_key: "img_k1" }),
    }));
    expect(client.downloads).toEqual([]);
  });

  it("an oversized stream becomes a too-large lost marker, never silence", async () => {
    openGates();
    client.oversized = true;
    await feed(message({
      messageType: "file",
      content: JSON.stringify({ file_key: "f1", file_name: "movie.mp4" }),
    }));
    expect(inbound[0]!.text).toMatch(/attachment lost: movie\.mp4.*too large/);
  });

  it("reads a locale-wrapped post body", async () => {
    openGates();
    await feed(message({
      messageType: "post",
      content: JSON.stringify({
        zh_cn: { title: "计划", content: [[{ tag: "text", text: "第一步" }]] },
      }),
    }));
    expect(inbound[0]!.text).toBe("计划\n第一步");
  });

  it("drops an unreadable message type with a log line", async () => {
    openGates();
    await feed(message({ messageType: "sticker", content: "{}" }));
    expect(inbound).toEqual([]);
    expect(dropped.some((m) => m.includes("ignored message type sticker"))).toBe(true);
  });
});

describe("receipts", () => {
  it("marks 👀 (OnIt) on the inbound message and settles on turn-end", async () => {
    openGates();
    await feed(message({ text: "work", messageId: "om_w" }));
    expect(client.reactions).toEqual([{ messageId: "om_w", emoji: "OnIt", add: true }]);
    await channel.send(`${CHAT}/om_w`, { text: "done", suggestions: [] });
    expect(client.reactions[1]).toEqual({ messageId: "om_w", emoji: "OnIt", add: false });
  });

  it("still settles when the reply fails to send", async () => {
    openGates();
    await feed(message({ text: "work", messageId: "om_w" }));
    client.replyCard = () => Promise.reject(new Error("boom"));
    await expect(channel.send(`${CHAT}/om_w`, { text: "done", suggestions: [] })).rejects.toThrow();
    expect(client.reactions[1]).toEqual({ messageId: "om_w", emoji: "OnIt", add: false });
  });

  it("a turn ending during the sender lookup cannot consume the next message's receipt", async () => {
    openGates();
    // Park the name lookup so the message sits in the window where the old
    // code had already marked its receipt.
    let releaseName: (v: string) => void = () => {};
    client.userName = () => new Promise((r) => (releaseName = r));
    client.handlers.onMessage(message({ text: "next", messageId: "om_next" }));
    await new Promise((r) => setTimeout(r, 10));
    // A previous turn settles now: nothing may be on the books yet.
    await channel.send(`${CHAT}/om_next`, { text: "previous turn", suggestions: [] });
    expect(client.reactions).toEqual([]);
    releaseName("Q");
    await new Promise((r) => setTimeout(r, 10));
    // The receipt is booked after the lookup, still owned by its own turn.
    expect(client.reactions).toEqual([{ messageId: "om_next", emoji: "OnIt", add: true }]);
    expect(inbound.at(-1)!.text).toBe("next");
  });

  it("clears every receipt on the books at startup", async () => {
    // A receipt a dead process left behind — nothing in this process is its
    // owner, so start() must sweep it.
    receipts.add({ conversationId: `${CHAT}/om_old`, chatId: CHAT, messageId: "om_old" });
    const fresh = new FakeClient();
    const revived = new LarkChannel({ store, client: fresh, receipts, log: () => {}, control });
    await revived.start(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(fresh.reactions).toEqual([{ messageId: "om_old", emoji: "OnIt", add: false }]);
    await revived.stop();
  });
});

describe("outbound shapes", () => {
  it("an empty turn still posts one muted line saying which nothing it was", async () => {
    openGates();
    await feed(message({ text: "quiet please", messageId: "om_q" }));
    await channel.send(`${CHAT}/om_q`, {
      text: "",
      suggestions: [],
      silence: "not addressed to me",
      meta: { durationMs: 5000, tokens: 1200, completedAt: 1700000000000 },
    });
    const card = client.replied.at(-1)!.card;
    expect(bodyText(card)).toContain("stayed silent — not addressed to me");
    expect(bodyText(card)).toContain("5s · 1.2K tok");
  });

  it("the footer folds into the last body element — no element of its own, no gap", async () => {
    openGates();
    await feed(message({ text: "go", messageId: "om_f" }));
    await channel.send(`${CHAT}/om_f`, {
      text: "done",
      suggestions: [],
      meta: { durationMs: 5000, tokens: 1200, completedAt: 1700000000000 },
    });
    const card = client.replied.at(-1)!.card;
    expect(card.body.elements).toHaveLength(1);
    expect(bodyText(card)).toBe("done\n<font color='grey'>5s · 1.2K tok</font>");
  });

  it("footer and buttons ride the last chunk only, footer inside the body element", async () => {
    openGates();
    await feed(message({ text: "go", messageId: "om_g" }));
    const long = `${"a".repeat(6900)}\n\n${"b".repeat(6900)}`;
    await channel.send(`${CHAT}/om_g`, {
      text: long,
      suggestions: ["Run it"],
      meta: { durationMs: 60_000, tokens: 500, completedAt: 1700000000000 },
    });
    const cards = client.replied.map((r) => r.card);
    expect(cards).toHaveLength(2);
    expect(cards[0]!.body.elements.some((el) => el.tag === "column_set")).toBe(false);
    expect(bodyText(cards[0]!)).not.toContain("1m0s");
    expect(bodyText(cards[1]!)).toContain("1m0s");
    expect(cards[1]!.body.elements.some((el) => el.tag === "column_set")).toBe(true);
  });

  it("posts a system note as a labelled quote, and hands it the eyes", async () => {
    openGates();
    await feed(message({ text: "task", messageId: "om_t" }));
    // The typed message's own receipt, settled by the turn it started — what
    // follows is the turn nobody typed anything for.
    await channel.send(`${CHAT}/om_t`, { text: "on it", suggestions: [] });
    client.reactions.length = 0;
    const started = Date.now();
    await channel.notify(`${CHAT}/om_t`, {
      text: "delegated: audit the logs",
      origin: {
        kind: "task-delegation", taskId: "t1", runId: "r1", sourceSessionId: null,
        source: { taskName: "audit", tier: "balanced", model: { provider: "openai", id: "gpt-5" }, thinking: "medium" },
      },
      at: started,
    });
    const noteId = [...client.cards.keys()].at(-1)!;
    expect(bodyText(client.replied.at(-1)!.card)).toBe("*\u25b6 delegated task* balanced \u00b7 gpt-5 \u00b7 medium\n> delegated: audit the logs");
    expect(client.reactions).toEqual([{ messageId: noteId, emoji: "OnIt", add: true }]);
    // Cleared by the turn-end, like a receipt on a message someone typed —
    // `at` is what puts the note inside the scope of that turn (receipts.ts).
    await channel.send(`${CHAT}/om_t`, {
      text: "answered",
      suggestions: [],
      meta: { completedAt: started + 500, durationMs: 500, tokens: 1 },
    });
    expect(client.reactions.at(-1)).toEqual({ messageId: noteId, emoji: "OnIt", add: false });
  });

  it("leaves an error note unmarked — no turn is coming to clear it", async () => {
    openGates();
    await feed(message({ text: "task", messageId: "om_e" }));
    await channel.send(`${CHAT}/om_e`, { text: "on it", suggestions: [] });
    client.reactions.length = 0;
    await channel.notify(`${CHAT}/om_e`, { text: "it broke", origin: { kind: "error" } });
    expect(bodyText(client.replied.at(-1)!.card)).toContain("> it broke");
    expect(client.reactions).toEqual([]);
  });

  it("marks an open-items note that opens a turn, until that turn's reply; one appended without a turn stays unmarked", async () => {
    openGates();
    await feed(message({ text: "go", messageId: "om_o" }));
    await channel.send(`${CHAT}/om_o`, { text: "on it", suggestions: [] });
    client.reactions.length = 0;
    await channel.notify(`${CHAT}/om_o`, { text: "[Pier: the user closed x]", origin: { kind: "open-items" } });
    expect(client.reactions).toEqual([]);
    await channel.notify(`${CHAT}/om_o`, { text: "[Pier: <done>x</done> closed no open item.]", origin: { kind: "open-items", turn: true } });
    const noteId = [...client.cards.keys()].at(-1)!;
    expect(client.reactions).toEqual([{ messageId: noteId, emoji: "OnIt", add: true }]);
    await channel.send(`${CHAT}/om_o`, { text: "<silent>fixed</silent>", suggestions: [] });
    expect(client.reactions.at(-1)).toEqual({ messageId: noteId, emoji: "OnIt", add: false });
  });
});

describe("next-step buttons", () => {
  async function offer(): Promise<string> {
    openGates();
    await feed(message({ text: "go", messageId: "om_g" }));
    await channel.send(`${CHAT}/om_g`, { text: "which?", suggestions: ["Deploy", "Rollback"] });
    return [...client.cards.keys()].at(-1)!;
  }

  it("retires the row, echoes the pick, and steers the label in", async () => {
    const offerId = await offer();
    const at = new Date(2026, 5, 1, 9, 5).getTime();
    // What message.get answers for the card as sent, buttons included.
    const sent = { messageId: offerId, chatId: CHAT, messageType: "interactive", content: JSON.stringify(client.cards.get(offerId)) };
    client.stored.set(offerId, { mine: true, at, message: sent });
    // The value carries the label — Lark echoes it back; the card is read back only for the quote.
    await act({
      messageId: offerId,
      chatId: CHAT,
      operatorId: USER,
      value: { key: "sg:1", root: "om_g", label: "Rollback" },
    });
    // The clicked card lost its buttons but kept its body.
    const patched = client.patched.at(-1)!;
    expect(patched.messageId).toBe(offerId);
    expect(bodyText(patched.card)).toBe("which?");
    expect(patched.card.body.elements.some((el) => el.tag === "column_set")).toBe(false);
    // The pick was echoed (a bot cannot post as the user) and carries the 👀.
    const echo = client.replied.at(-1)!;
    expect(bodyText(echo.card)).toBe("▸ Rollback");
    expect(client.reactions.at(-1)).toMatchObject({ emoji: "OnIt", add: true });
    expect(client.reactions.at(-1)!.messageId).not.toBe(offerId);
    expect(inbound.at(-1)).toMatchObject({
      key: { conversationId: `${CHAT}/om_g` },
      // A pick is a reply to the card that offered it, in the web's quote.
      text: "[re assistant 2026-06-01 09:05]\n> which?\n\nRollback",
      mode: "steer",
    });
    expect(client.fetched).toEqual([offerId]);
  });

  it("a click on a card sent before this process still works; the row just stays", async () => {
    const offerId = await offer();
    // A fresh adapter (a restart): the retire cache is empty, the value is not.
    const fresh = new LarkChannel({ store, client, receipts, log: (m) => dropped.push(m), control });
    await fresh.start((msg) => inbound.push(msg));
    client.handlers.onCardAction({
      messageId: offerId,
      chatId: CHAT,
      operatorId: USER,
      value: { key: "sg:1", root: "om_g", label: "Rollback" },
    });
    await new Promise((r) => setTimeout(r, 20));
    // An unreadable card (no scope here) costs the quote, loudly, not the pick.
    expect(inbound.at(-1)).toMatchObject({ text: "Rollback", mode: "steer" });
    expect(dropped.some((m) => m.includes(`quoted message ${offerId} unreadable`))).toBe(true);
    expect(client.patched.filter((p) => p.messageId === offerId)).toEqual([]);
    expect(dropped.some((m) => m.includes("not retired"))).toBe(true);
    await fresh.stop();
  });

  it("drops a card action without a thread root, loudly", async () => {
    openGates();
    await act({ messageId: "om_x", chatId: CHAT, operatorId: USER, value: { key: "sg:0" } });
    expect(inbound).toEqual([]);
    expect(dropped.some((m) => m.includes("without a thread root"))).toBe(true);
  });

  it("answers a stale button (no label in the value) instead of doing nothing", async () => {
    const offerId = await offer();
    await act({
      messageId: offerId,
      chatId: CHAT,
      operatorId: USER,
      value: { key: "sg:1", root: "om_g" },
    });
    expect(inbound.filter((m) => m.text !== "go")).toEqual([]);
    expect(dropped.some((m) => m.includes("unknown or stale action"))).toBe(true);
    expect(bodyText(client.replied.at(-1)!.card)).toContain("no longer available");
  });
});

describe("commands and panel", () => {
  it("/stop aborts the running turn and says so", async () => {
    openGates();
    await feed(message({ text: "/stop", messageId: "om_s", rootId: "om_1" }));
    expect(aborted).toEqual([`${CHAT}/om_1`]);
    expect(bodyText(client.replied.at(-1)!.card)).toContain("Stopped");
  });

  it("opens the panel on /settings and closes it on cfg:close", async () => {
    openGates();
    await feed(message({ text: "/settings", messageId: "om_p" }));
    const panel = client.replied.at(-1)!;
    expect(panel.to).toBe("om_p");
    expect(bodyText(panel.card)).toContain("Session");
    const panelId = [...client.cards.keys()].at(-1)!;
    await act({
      messageId: panelId,
      chatId: CHAT,
      operatorId: USER,
      value: { key: "cfg:close", root: "om_p" },
    });
    expect(client.deleted).toEqual([panelId]);
  });

  it("a panel that cannot be posted says so in the topic instead of nothing", async () => {
    openGates();
    const reply = client.replyCard.bind(client);
    let first = true;
    client.replyCard = (to, c) => {
      if (!first) return reply(to, c);
      first = false;
      return Promise.reject(new Error("card too large"));
    };
    await feed(message({ text: "/settings", messageId: "om_p3" }));
    const fallback = client.replied.at(-1)!;
    expect(fallback.to).toBe("om_p3");
    expect(bodyText(fallback.card)).toBe("Could not open the panel: Error: card too large");
  });

  it("a bare @bot mention is dropped, loudly; it is not the panel", async () => {
    openGates();
    await feed(message({
      text: "@_user_1",
      messageId: "om_p2",
      mentions: [{ key: "@_user_1", id: { open_id: ME }, name: "Pier" }],
    }));
    expect(inbound).toEqual([]);
    expect(client.replied).toEqual([]);
    expect(dropped.some((m) => m.includes("empty message in"))).toBe(true);
  });

  it("sets the draft's directory from a cwd form submit, even after a restart lost the panel", async () => {
    openGates();
    // No panel state exists for this conversation — the submit still works,
    // because the button's name carries the thread root.
    await act({
      messageId: "om_stale_panel",
      chatId: CHAT,
      operatorId: USER,
      name: "cwdgo:om_root",
      formValue: { cwd: "/srv/new" },
    });
    expect(control.created).toEqual([]);
    // The outcome is drawn onto the panel card the user is looking at.
    expect(client.patched.at(-1)!.messageId).toBe("om_stale_panel");
    expect(bodyText(client.patched.at(-1)!.card)).toContain("/srv/new");
  });

  it("/s <text> opens the draft with the question; Start creates and runs it as the tapper's message", async () => {
    openGates();
    await feed(message({ text: "/s  review the parser", messageId: "om_q" }));
    expect(inbound).toEqual([]);
    const panelId = [...client.cards.keys()].at(-1)!;
    const panel = client.cards.get(panelId)!;
    expect(bodyText(panel)).toContain("▸ review the parser");
    const buttons = JSON.stringify(panel);
    expect(buttons).toContain(`"draft":{"q":"review the parser"}`);
    expect(buttons).not.toContain("New session");
    await act({
      messageId: panelId,
      chatId: CHAT,
      operatorId: USER,
      value: { key: "cfg:start", root: "om_q", draft: { q: "review the parser" } },
    });
    expect(control.created).toEqual([{ key: `${CHAT}/om_q` }]);
    expect(inbound).toEqual([{
      key: { channelId: "lark", conversationId: `${CHAT}/om_q` },
      senderId: USER,
      sender: { id: USER, name: "Q" },
      text: "review the parser",
      mode: "steer",
    }]);
    // The 👀 goes on the card the tap was on.
    expect(client.reactions).toEqual([{ messageId: panelId, emoji: "OnIt", add: true }]);
    expect(bodyText(client.patched.at(-1)!.card)).toContain("running your question");
  });

  it("`%s <text>` on a topic root triggers too; inside a topic, unprefixed `s <text>`, and `/s` alone are messages", async () => {
    openGates();
    await feed(message({ text: "%s review the parser", messageId: "om_pct_q" }));
    expect(inbound).toEqual([]);
    expect(bodyText(client.cards.get([...client.cards.keys()].at(-1)!)!)).toContain("▸ review the parser");
    const before = client.cards.size;
    await feed(message({ text: "/s review the parser", messageId: "om_in_topic", rootId: "om_1" }));
    await feed(message({ text: "s review the parser", messageId: "om_bare_q" }));
    await feed(message({ text: "/s", messageId: "om_bare_s" }));
    expect(inbound.map((m) => m.text)).toEqual(["/s review the parser", "s review the parser", "/s"]);
    expect(client.cards.size).toBe(before);
  });

  it("`/s <text>` carrying an image holds the image with the question; Start sends both", async () => {
    openGates();
    await feed(message({
      messageType: "post",
      messageId: "om_q_file",
      content: JSON.stringify({
        title: "/s read this",
        content: [[{ tag: "img", image_key: "img_k9" }]],
      }),
    }));
    expect(inbound).toEqual([]);
    const panelId = [...client.cards.keys()].at(-1)!;
    const panel = client.cards.get(panelId)!;
    expect(bodyText(panel)).toContain("▸ read this · 1 file");
    expect(bodyText(panel)).not.toContain("file:///");
    const held = (JSON.parse(JSON.stringify(panel)) as { elements: unknown[] });
    const draft = /"draft":(\{[^}]*\})/.exec(JSON.stringify(held))?.[1];
    await act({
      messageId: panelId,
      chatId: CHAT,
      operatorId: USER,
      value: { key: "cfg:start", root: "om_q_file", draft: JSON.parse(draft!) as { q: string } },
    });
    expect(inbound).toHaveLength(1);
    const { text, paths } = splitInboundFiles(inbound[0]!.text);
    expect(text).toBe("read this");
    expect(paths).toHaveLength(1);
  });

  it("a tap on a card a previous process drew rebuilds the draft from its value, in place", async () => {
    openGates();
    await act({
      messageId: "om_old_panel",
      chatId: CHAT,
      operatorId: USER,
      value: { key: "cfg:panel", root: "om_root", draft: { cwd: "/srv/kept", q: "still here" } },
    });
    expect(client.replied).toEqual([]);
    expect(client.patched.at(-1)!.messageId).toBe("om_old_panel");
    const body = bodyText(client.patched.at(-1)!.card);
    expect(body).toContain("Starts in `/srv/kept`");
    expect(body).toContain("▸ still here");
  });

  it("rejects a relative path without starting anything", async () => {
    openGates();
    await act({
      messageId: "om_stale_panel",
      chatId: CHAT,
      operatorId: USER,
      name: "cwdgo:om_root",
      formValue: { cwd: "not/absolute" },
    });
    expect(control.created).toEqual([]);
    expect(bodyText(client.patched.at(-1)!.card)).toContain("not an absolute path");
  });
});

describe("the panel of a thread with a session", () => {
  const ROOT = "om_known";
  const THREAD = `${CHAT}/${ROOT}`;

  /** `/settings` inside a topic Pier already answers for. */
  const openPanel = async (): Promise<LarkCard> => {
    openGates();
    known.add(THREAD);
    await feed(message({ text: "/settings", messageId: "om_set", rootId: ROOT }));
    return client.replied.at(-1)!.card;
  };

  it("reads the session out and offers model & reasoning, nothing else", async () => {
    const card = await openPanel();
    expect(bodyText(card)).toContain("**Session**");
    expect(bodyText(card)).toContain("`session-");
    expect(bodyText(card)).toContain("/srv/ops");
    // No Recent above the conversation, no Close, no way to a second session.
    expect(bodyText(card)).not.toContain("**Recent**");
    expect(buttonLabels(card)).toEqual(["Model & reasoning"]);
  });

  it("offers Stop only while the session streams", async () => {
    control.sessionState = "streaming";
    expect(buttonLabels(await openPanel())).toEqual(["Model & reasoning", "⏹ Stop"]);
  });
});

describe("the home chat", () => {
  const HOME = "oc_home";
  const dm = (over: Parameters<typeof message>[0]) => message({ chatId: HOME, chatType: "p2p", ...over });
  const homeKey = { channelId: "lark", conversationId: HOME };

  beforeEach(() => {
    bind();
    homeChat = HOME;
  });

  it("keys every message by the chat, top-level or in a topic, and wears no reaction", async () => {
    await feed(dm({ text: "morning", messageId: "om_h1" }), dm({ text: "and this", messageId: "om_h2", rootId: "om_h1" }));
    expect(inbound.map((m) => [m.key, m.text])).toEqual([[homeKey, "morning"], [homeKey, "and this"]]);
    await channel.send(HOME, { text: "hi", suggestions: [] });
    expect(client.reactions).toEqual([]);
  });

  it("settings, /s <text> and /stop are the head's text; no panel, no abort; a chat command wears no 👀", async () => {
    await feed(dm({ text: "settings", messageId: "om_s1" }), dm({ text: "/settings", messageId: "om_s2" }), dm({ text: "/s fix it", messageId: "om_s3" }), dm({ text: "/stop" }), dm({ text: "%stop" }), dm({ text: "%Status " }));
    expect(inbound.map((m) => m.text)).toEqual(["settings", "/settings", "/s fix it", "/stop", "%stop", "%Status"]);
    expect(aborted).toEqual([]);
    expect(client.replied).toEqual([]);
    expect(client.reactions).toEqual([]);
    await channel.notify(HOME, { text: "nothing running", origin: { kind: "chat-command", command: "stop" } });
    await channel.notify(HOME, { text: "seed", origin: { kind: "session-seed", reason: "new", previousSessionId: null } });
    expect(client.sent.map((p) => bodyText(p.card))).toEqual(["*/stop*\n> nothing running", "*↺ new session · new*\n> seed"]);
    expect(client.reactions).toEqual([]);
  });

  it("a reply in the main flow carries its parent as the web's quote; a topic's message does not", async () => {
    const at = new Date(2026, 5, 1, 9, 5).getTime();
    const said = (content: object, messageType = "text") => ({ messageId: "", chatId: HOME, messageType, content: JSON.stringify(content) });
    client.stored.set("om_p1", { mine: false, at, message: said({ text: "ship\nfriday?" }) });
    client.stored.set("om_p2", {
      mine: true,
      at,
      // The card as sent (user_card_content): the footer is the turn's, not its words.
      message: said({ schema: "2.0", body: { elements: [{ tag: "markdown", content: "Done.\n<font color='grey'>opus · 3s</font>" }] } }, "interactive"),
    });
    client.stored.set("om_p3", { mine: false, at, message: said({ image_key: "img_1" }, "image") });
    await feed(
      dm({ text: "yes", rootId: "om_p1", parentId: "om_p1" }),
      dm({ text: "thanks", rootId: "om_p1", parentId: "om_p2" }),
      dm({ text: "this one", parentId: "om_p3", rootId: "om_p3" }),
      dm({ text: "in a topic", rootId: "om_p1", parentId: "om_p1", threadId: "omt_1" }),
    );
    expect(inbound.map((m) => m.text)).toEqual([
      "[re user 2026-06-01 09:05]\n> ship\n> friday?\n\nyes",
      "[re assistant 2026-06-01 09:05]\n> Done.\n\nthanks",
      "[re user 2026-06-01 09:05]\n> (image message)\n\nthis one",
      "in a topic",
    ]);
    expect(inbound.every((m) => m.key.conversationId === HOME)).toBe(true);
    expect(client.fetched).toEqual(["om_p1", "om_p2", "om_p3"]);
  });

  it("a chat command sent as a reply is not quoted: it still parses, and wears no 👀", async () => {
    client.stored.set("om_p1", { mine: false, at: Date.now(), message: { messageId: "", chatId: HOME, messageType: "text", content: JSON.stringify({ text: "hi" }) } });
    await feed(dm({ text: "%stop", messageId: "om_cmd", rootId: "om_p1", parentId: "om_p1" }), dm({ text: "/new", rootId: "om_p1", parentId: "om_p1" }));
    expect(inbound.map((m) => m.text)).toEqual(["%stop", "/new"]);
    expect(client.fetched).toEqual([]);
    expect(client.reactions).toEqual([]);
  });

  it("a parent Lark will not read back is logged and the reply goes unquoted", async () => {
    await feed(dm({ text: "yes", rootId: "om_gone", parentId: "om_gone" }));
    expect(inbound.map((m) => m.text)).toEqual(["yes"]);
    expect(dropped.some((m) => m.includes("quoted message om_gone unreadable") && m.includes("230027"))).toBe(true);
  });

  it("drops a message that is only a mention, loudly", async () => {
    await feed(dm({ text: "@_user_1", mentions: [{ key: "@_user_1", id: { open_id: ME }, name: "Pier" }] }));
    expect(inbound).toEqual([]);
    expect(dropped.some((m) => m.includes("empty message in"))).toBe(true);
  });

  it("%stop in another chat's topic aborts that thread", async () => {
    openGates();
    await feed(message({ text: "%stop", rootId: "om_1" }));
    expect(aborted).toEqual([`${CHAT}/om_1`]);
    expect(inbound).toEqual([]);
  });

  it("posts turns, notes and files to the main flow; any other chat without a root is still refused", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pier-lark-home-")), "a.txt");
    writeFileSync(path, "x");
    await channel.send(HOME, { text: `done [a.txt](file://${path})`, suggestions: ["More"] });
    await channel.notify(HOME, { text: "Pier restarted", origin: { kind: "error" } });
    expect(client.sent.map((p) => [p.chatId, bodyText(p.card)])).toEqual([
      [HOME, "done a.txt"],
      [HOME, "*⚠ failed*\n> Pier restarted"],
    ]);
    expect(client.uploads).toEqual([{ chatId: HOME, name: "a.txt", image: false, size: 1 }]);
    await channel.notify(CHAT, { text: "lost", origin: { kind: "error" } });
    expect(client.sent).toHaveLength(2);
    expect(client.replied).toEqual([]);
    expect(dropped.some((m) => m.includes(`refusing to post a system note to ${CHAT}`))).toBe(true);
  });

  it("a main-flow button echoes top-level and steers the label in under the chat's key", async () => {
    await channel.send(HOME, { text: "which?", suggestions: ["Deploy"] });
    const offerId = [...client.cards.keys()].at(-1)!;
    // An empty root names the main flow: the callback does not say where the card is.
    expect(JSON.stringify(client.sent.at(-1)!.card)).toContain('"root":""');
    await act({ messageId: offerId, chatId: HOME, operatorId: USER, value: { key: "sg:0", root: "", label: "Deploy" } });
    expect(client.patched.at(-1)!.messageId).toBe(offerId);
    expect(bodyText(client.sent.at(-1)!.card)).toBe("▸ Deploy");
    expect(client.reactions).toEqual([]);
    expect(inbound.at(-1)).toMatchObject({ key: homeKey, text: "Deploy" });
  });

  // docs/plans/30-multi-chain.md §IM
  it("/chain and its arguments are the head's chat commands and wear no 👀; in another chat's topic, prose", async () => {
    await feed(
      dm({ text: "/chain", messageId: "om_c1" }),
      dm({ text: "%chain des", messageId: "om_c2" }),
      dm({ text: "/chain new Design", messageId: "om_c3" }),
      dm({ text: "/chain rename Ops", messageId: "om_c4" }),
      dm({ text: "/chain archive", messageId: "om_c5" }),
    );
    expect(inbound.map((m) => [m.key, m.text])).toEqual(
      ["/chain", "%chain des", "/chain new Design", "/chain rename Ops", "/chain archive"].map((t) => [homeKey, t]),
    );
    expect(client.reactions).toEqual([]);
    openGates();
    await feed(message({ text: "/chain new x", messageId: "om_c6", rootId: "om_1" }));
    expect(inbound.at(-1)).toMatchObject({ key: { channelId: "lark", conversationId: `${CHAT}/om_1` }, text: "/chain new x" });
    expect(client.reactions).toHaveLength(1);
  });

  it("a reply from a chain the chat switched away from opens on a grey chain line; its buttons name that chain", async () => {
    speaker = { id: "d", name: "Design", away: true, launched: [] };
    await channel.send(HOME, { text: "storage is done", suggestions: ["Ship"] });
    const away = client.sent.at(-1)!.card;
    expect(bodyText(away)).toBe("<font color='grey'>chain · Design</font>\nstorage is done");
    expect(JSON.stringify(away)).toContain('"chain":"d"');
    speaker = { id: "main", name: "Main", away: false, launched: [] };
    await channel.send(HOME, { text: "hi", suggestions: [] });
    expect(bodyText(client.sent.at(-1)!.card)).toBe("hi");
  });

  it("a main-flow button goes to the chain that offered it, not the chat's current one", async () => {
    speaker = { id: "d", name: "Design", away: true, launched: [] };
    await channel.send(HOME, { text: "which?", suggestions: ["Deploy"] });
    const offerId = [...client.cards.keys()].at(-1)!;
    await act({ messageId: offerId, chatId: HOME, operatorId: USER, value: { key: "sg:0", root: "", label: "Deploy", chain: "d" } });
    expect(bodyText(client.sent.at(-1)!.card)).toBe("▸ Deploy");
    expect(tapped).toEqual([["Deploy", "d"]]);
    expect(inbound).toEqual([]);
  });

  it("a button in an old topic of the home chat still steers the head, echoed in that topic", async () => {
    await act({ messageId: "om_old_offer", chatId: HOME, operatorId: USER, value: { key: "sg:0", root: "om_old", label: "Deploy" } });
    expect(bodyText(client.replied.at(-1)!.card)).toBe("▸ Deploy");
    expect(client.replied.at(-1)!.to).toBe("om_old");
    expect(inbound.at(-1)).toMatchObject({ key: homeKey, text: "Deploy" });
  });

  it("a panel card left in the chat before it became the home is stale, never a session under the home", async () => {
    await act({ messageId: "om_old_panel", chatId: HOME, operatorId: USER, value: { key: "cfg:start", root: "om_old", draft: { q: "review" } } });
    await act({ messageId: "om_old_panel", chatId: HOME, operatorId: USER, name: "cwdgo:om_old", formValue: { cwd: "/tmp" } });
    expect(control.created).toEqual([]);
    expect(inbound).toEqual([]);
    expect(client.replied.map((r) => [r.to, bodyText(r.card)])).toEqual([["om_old", STALE_OPTION], ["om_old", STALE_OPTION]]);
  });

  it("/skills in another chat's topic lists the thread session's skills as a note", async () => {
    openGates();
    await feed(message({ text: "/skills", rootId: "om_1" }));
    expect(inbound).toEqual([]);
    expect(client.replied.at(-1)!.to).toBe("om_1");
    expect(bodyText(client.replied.at(-1)!.card)).toContain("> pier-tasks — delegate work");
  });

  // docs/design/11-im-conversation.md §Child threads
  it("opens a child's topic under a root in the main flow, and edits that root in place", async () => {
    const origin = { kind: "task-callback" as const, taskId: "t", runId: "r", sourceSessionId: "lead" };
    const thread = await channel.openThread(HOME, { text: "▷ storage · design — waiting for you", origin });
    expect(client.sent.at(-1)!.chatId).toBe(HOME);
    expect(bodyText(client.sent.at(-1)!.card)).toBe("*↩ task callback*\n> ▷ storage · design — waiting for you");
    const rootId = [...client.cards.keys()].at(-1)!;
    expect(thread).toBe(`${HOME}/${rootId}`);
    await channel.editRoot(thread, { text: "✓ storage · design final", origin });
    expect(client.patched.at(-1)!.messageId).toBe(rootId);
    expect(bodyText(client.patched.at(-1)!.card)).toBe("*↩ task callback*\n> ✓ storage · design final");
    await expect(channel.openThread(CHAT, { text: "x", origin })).rejects.toThrow(/not the home chat/);
    await expect(channel.editRoot(HOME, { text: "x", origin })).rejects.toThrow(/no thread root/);
  });

  it("a message in a child's topic is that session's, not the head's; its buttons too", async () => {
    known.add(`${HOME}/om_root`);
    const child = { channelId: "lark", conversationId: `${HOME}/om_root` };
    await feed(
      dm({ text: "use sqlite", messageId: "om_c1", rootId: "om_root" }),
      dm({ text: "and the head", messageId: "om_c2", rootId: "om_h1" }),
      dm({ text: "%stop", messageId: "om_c3", rootId: "om_root" }),
    );
    expect(inbound.map((m) => [m.key, m.text])).toEqual([[child, "use sqlite"], [homeKey, "and the head"]]);
    expect(aborted).toEqual([child.conversationId]);
    await channel.send(child.conversationId, { text: "Which storage?", suggestions: ["Finalize design"] });
    expect(client.reactions).toEqual([]);
    expect(client.replied.at(-1)!.to).toBe("om_root");
    const offerId = [...client.cards.keys()].at(-1)!;
    await act({ messageId: offerId, chatId: HOME, operatorId: USER, value: { key: "sg:0", root: "om_root", label: "Finalize design" } });
    expect(client.replied.at(-1)!.to).toBe("om_root");
    expect(bodyText(client.replied.at(-1)!.card)).toBe("▸ Finalize design");
    expect(inbound.at(-1)).toMatchObject({ key: child, text: "Finalize design" });
  });

  // docs/design/11-im-conversation.md §Status
  describe("status", () => {
    const meta = { completedAt: Date.now() + 60_000, durationMs: 1000, tokens: 10, model: "m" };
    const snapshot = (items: [string, OpenItemPresentation["status"], string?][]) => ({ version: 1 as const, items: items.map(([problem, status, stage = ""]) =>
      openItemPresentation({ problem, stage, status, runs: [] }, 0)) });
    const view = (text: string, items: [string, OpenItemPresentation["status"]][] = []) =>
      ({ text, snapshot: snapshot(items) });

    it("keeps one labelled card, edited in place under later posts, and only in the home chat", async () => {
      await channel.status(HOME, view("storage — running", [["storage", "running"]]));
      expect(client.sent.map((p) => [p.chatId, bodyText(p.card)])).toEqual([[HOME, "*▤ open items*\n<font color='grey'>In progress · 1</font>\n**storage**"]]);
      await channel.status(HOME, view("storage — waiting on you", [["storage", "waiting on you"]]));
      expect(client.patched.at(-1)!.messageId).toBe("om_900");
      expect(bodyText(client.patched.at(-1)!.card)).toBe("*▤ open items*\n<font color='grey'>Waiting on you · 1</font>\n**storage**");
      await channel.status(HOME, view("storage — waiting on you", [["storage", "waiting on you"]]));
      expect(client.patched).toHaveLength(1);
      // A reply, a note and a topic root never move it: no card after every turn.
      await channel.send(HOME, { text: "done", suggestions: [] });
      await channel.notify(HOME, { text: "Pier restarted", origin: { kind: "error" } });
      await channel.openThread(HOME, { text: "▷ storage", origin: { kind: "task-callback", taskId: "t", runId: "r", sourceSessionId: "lead" } });
      await channel.status(HOME, view("storage — waiting on you"));
      await channel.status(HOME, view("storage — merged"));
      expect(client.deleted).toEqual([]);
      expect(client.patched.at(-1)!.messageId).toBe("om_900");
      expect(client.sent.map((p) => bodyText(p.card).split("\n")[0])).toEqual(["*▤ open items*", "done", "*⚠ failed*", "*↩ task callback*"]);
      // Nothing open patches it to say so (no 撤回); a later item patches it back.
      await channel.status(HOME, view("Nothing open."));
      expect(client.patched.at(-1)!.messageId).toBe("om_900");
      expect(bodyText(client.patched.at(-1)!.card)).toBe("*▤ open items*\n<font color='grey'>Nothing open.</font>");
      await channel.status(HOME, view("storage — running", [["storage", "running"]]));
      expect(client.patched.at(-1)!.messageId).toBe("om_900");
      expect(client.sent).toHaveLength(4);
      expect(client.deleted).toEqual([]);
      expect(client.reactions).toEqual([]);
      await expect(channel.status(CHAT, view("x"))).rejects.toThrow(/not the home chat/);
    });

    it("/status posts a new card at the bottom, patched from then on; the old one is left as it was", async () => {
      const origin = { kind: "chat-command" as const, command: "status" as const, statusSnapshot: snapshot([["A & B", "waiting on you", "是否合并 <scope>？"], ["Build", "running"]]) };
      const text = "Waiting on you · 1\n\nA & B\n是否合并 <scope>？\n\nIn progress · 1\n\nBuild";
      await channel.status(HOME, view("a", [["a", "running"]]));
      await channel.send(HOME, { text: "done", suggestions: [] });
      await channel.notify(HOME, { text, origin });
      expect(client.patched).toEqual([]);
      expect(client.sent.map((p) => bodyText(p.card))).toEqual([
        "*▤ open items*\n<font color='grey'>In progress · 1</font>\n**a**", "done",
        "*▤ open items*\n<font color='grey'>Waiting on you · 1</font>\n**A & B**\n<font color='orange'>是否合并 <scope>？</font>\n<font color='grey'>In progress · 1</font>\n**Build**",
      ]);
      // Patched from then on: the new one, never the old.
      await channel.status(HOME, view("Build — merged", [["Build", "running"]]));
      expect(client.patched.map((p) => p.messageId)).toEqual(["om_902"]);
      // Nothing open and no other chain: the note answers; another chain's line makes a card.
      const empty = { ...origin, statusSnapshot: snapshot([]) };
      await channel.notify(HOME, { text: "Nothing open.", origin: empty });
      expect(client.sent.map((p) => bodyText(p.card)).slice(3)).toEqual(["*/status*\n> Nothing open."]);
      others = [{ name: "Design", waiting: 1, inProgress: 0, archived: false }];
      await channel.notify(HOME, { text: "Nothing open.", origin: empty });
      expect(bodyText(client.sent.at(-1)!.card)).toContain("Design");
      // A topic's `/status` is the note, and the card is not touched.
      await channel.notify(`${HOME}/om_root`, { text: "Build", origin });
      expect(bodyText(client.replied.at(-1)!.card)).toBe("*/status*\n> Build");
      // Another command's answer is its note, as before.
      await channel.notify(HOME, { text: "nothing running", origin: { kind: "chat-command", command: "stop" } });
      expect(client.sent).toHaveLength(6);
      expect(client.patched.map((p) => p.messageId)).toEqual(["om_902"]);
      expect(client.deleted).toEqual([]);
    });

    it("a silent turn that settled a message says so, <open> marker or not; one a callback began posts nothing", async () => {
      await feed(dm({ text: "fix the parser", messageId: "om_d1" }));
      await channel.send(HOME, splitReply("<silent>dispatched</silent>\n<open>parser — worker running (run r1)</open>", meta));
      expect(client.sent).toHaveLength(1);
      expect(bodyText(client.sent[0]!.card)).toContain("stayed silent — dispatched");
      // A silent turn that started a run is the run's receipt.
      speaker = { id: "main", name: "Main", away: false, launched: [{ name: "fix the parser", tier: "balanced" }] };
      await feed(dm({ text: "and the lexer", messageId: "om_d2" }));
      await channel.send(HOME, splitReply("<silent>dispatched</silent>", meta));
      expect(client.sent).toHaveLength(2);
      expect(bodyText(client.sent[1]!.card)).toContain("▶ fix the parser · balanced");
      expect(bodyText(client.sent[1]!.card)).not.toContain("stayed silent");
      speaker = undefined;
      // Nothing booked: the turn answered a callback, and the card shows it.
      await channel.send(HOME, splitReply("<silent>stage moved</silent>\n<open>parser — review (run r1)</open>", meta));
      await channel.send(HOME, { text: "", suggestions: [], meta });
      expect(client.sent).toHaveLength(2);
      expect(client.reactions).toEqual([]);
    });

    it("`/new <text>` is booked as the message it carries; a bare `/new` is a command, booked by nothing", async () => {
      await feed(dm({ text: "/new", messageId: "om_n1" }));
      await channel.send(HOME, splitReply("<silent>nothing to add</silent>", meta));
      expect(client.sent).toHaveLength(0);
      await feed(dm({ text: "/new look at the lexer", messageId: "om_n2" }));
      await channel.send(HOME, splitReply("<silent>dispatched</silent>", meta));
      expect(client.sent).toHaveLength(1);
      expect(client.reactions).toEqual([]);
    });

    it("task delegation and callback notes skip the home main flow; its topics still post them", async () => {
      const callback = { kind: "task-callback" as const, taskId: "t", runId: "r", sourceSessionId: "lead" };
      const delegation = { kind: "task-delegation" as const, taskId: "t", runId: "r", sourceSessionId: "lead" };
      await channel.notify(HOME, { text: "▷ storage", origin: delegation });
      await channel.notify(HOME, { text: "✓ storage", origin: callback });
      expect(client.sent).toEqual([]);
      await channel.notify(`${HOME}/om_root`, { text: "✓ storage", origin: callback });
      expect(client.sent).toEqual([]);
      expect(client.replied.map((r) => r.to)).toEqual(["om_root"]);
      await channel.notify(HOME, { text: "✗ storage", origin: { ...callback, state: "failed" } });
      expect(client.sent).toHaveLength(1);
      // The notes a turn awaits are booked, never reacted to.
      expect(client.reactions).toEqual([]);
    });
  });
});

describe("discovery", () => {
  it("records a group with its name and a DM as dm", async () => {
    openGates();
    await feed(message({ text: "hi" }));
    await feed(message({ text: "yo", chatId: "oc_dm", chatType: "p2p" }));
    const chats = store.get("lark").chats;
    expect(chats.find((c) => c.id === CHAT)).toMatchObject({ name: "ops", kind: "group" });
    expect(chats.find((c) => c.id === "oc_dm")).toMatchObject({ name: "DM · Q", kind: "dm" });
  });
});

describe("lifecycle", () => {
  it("closes the socket on stop", async () => {
    await channel.stop();
    expect(client.socketClosed).toBe(true);
  });
});

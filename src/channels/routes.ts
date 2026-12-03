// Settings → Channels HTTP surface: one document per platform.

import type { Hono } from "hono";
import type { AgentDefaults } from "../agent/types.js";
import { isThinkingLevel, type ModelRef, type ThinkingLevel } from "../core/types.js";
import { PIER_WORKSPACE } from "../paths.js";
import type { ChannelStore } from "./config.js";
import type { ConversationStore } from "./conversations.js";
import type { ChannelRuntime } from "./runtime.js";
import {
  type ChannelConfig,
  type ChannelView,
  type ChatConfig,
  type LaunchDefaults,
  defaultChannelConfig,
  isChannelPlatform,
} from "./types.js";

/** Stable mask: recomputable at write time, so "unchanged" is detectable. */
const maskToken = (token: string): string =>
  token ? `${"•".repeat(8)}${token.slice(-4)}` : "";

const asBool = (v: unknown): boolean => v === true;
const asString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const asThinking = (v: unknown): ThinkingLevel | null => (isThinkingLevel(v) ? v : null);

/** A model is a provider/id pair or nothing; a half-filled one is nothing. */
function asModel(v: unknown): ModelRef | null {
  const ref = v as Partial<ModelRef> | null;
  if (!ref || typeof ref !== "object") return null;
  const provider = asString(ref.provider);
  const id = asString(ref.id);
  return provider && id ? { provider, id } : null;
}

/** Iterates the stored list, not the payload: a chat discovered while the
 *  operator had the page open must survive their save. */
function parseChats(raw: unknown, known: ChatConfig[]): ChatConfig[] {
  if (!Array.isArray(raw)) return known;
  const edits = new Map<string, ChatConfig>();
  for (const item of raw) {
    const id = asString((item as ChatConfig)?.id);
    if (id) edits.set(id, item as ChatConfig);
  }
  return known.map((base) => {
    const edit = edits.get(base.id);
    if (!edit) return base;
    return {
      ...base,
      home: edit.home === true && base.kind === "dm" ? true : undefined,
      enabled: asBool(edit.enabled),
      cwd: asString(edit.cwd),
      model: asModel(edit.model),
      thinking: asThinking(edit.thinking),
    };
  });
}

export function registerChannelRoutes(
  app: Hono,
  store: ChannelStore,
  runtime: Pick<ChannelRuntime, "reload">,
  conversations: Pick<ConversationStore, "forgetChat">,
  /** Settings' default model and reasoning, what a chat's empty values launch with. */
  agentDefaults: () => Promise<AgentDefaults>,
  /** Who Slack's user token acts as (`SlackUser.view`), bounded so the page never waits on Slack. */
  slackOwner: () => Promise<Pick<ChannelView, "owner" | "ownerError">> = async () => ({ owner: null }),
): void {
  /** Resolved here so the Console names the model a launch gets, not "Pi default". */
  async function launchDefaults(): Promise<LaunchDefaults> {
    try {
      const { defaultModel, defaultThinkingLevel } = await agentDefaults();
      return { cwd: PIER_WORKSPACE, model: defaultModel, thinking: defaultThinkingLevel };
    } catch (err) {
      return { cwd: PIER_WORKSPACE, model: null, thinking: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  app.get("/api/channels/:platform", async (c) => {
    const platform = c.req.param("platform");
    if (!isChannelPlatform(platform)) return c.json({ error: "unknown platform" }, 404);
    const config = store.get(platform);
    // Never hand a token back: the client only needs to know one is set.
    const view: ChannelView = {
      ...config,
      token: maskToken(config.token),
      appToken: maskToken(config.appToken),
      userToken: maskToken(config.userToken),
      defaults: await launchDefaults(),
      ...(platform === "slack" ? await slackOwner() : { owner: null }),
    };
    return c.json(view);
  });

  app.put("/api/channels/:platform", async (c) => {
    const platform = c.req.param("platform");
    if (!isChannelPlatform(platform)) return c.json({ error: "unknown platform" }, 404);
    const body = (await c.req.json().catch(() => null)) as Partial<ChannelConfig> | null;
    if (!body || typeof body !== "object") return c.json({ error: "invalid body" }, 400);
    const current = store.get(platform);
    // A token that comes back masked is the stored one, untouched.
    const kept = (incoming: string, stored: string): string =>
      !incoming || incoming === maskToken(stored) ? stored : incoming;
    const next: ChannelConfig = {
      ...defaultChannelConfig(),
      enabled: asBool(body.enabled),
      token: kept(asString(body.token), current.token),
      appToken: kept(asString(body.appToken), current.appToken),
      // Emptying this one is how Pier forgets it (revoking is Slack's); absent is unchanged.
      userToken: typeof body.userToken === "string" && asString(body.userToken) !== maskToken(current.userToken)
        ? asString(body.userToken)
        : current.userToken,
      users: current.users,
      chats: parseChats(body.chats, current.chats),
      bindCode: current.bindCode,
      // Learned at start, never edited here: a save that reset it would make the
      // next start read as the first one and skip the swapped bot's cleanup.
      botId: current.botId,
    };
    const before = store.home();
    store.save(platform, next);
    const home = next.chats.find((chat) => chat.home);
    if (home) {
      store.setHome(platform, home.id);
      // A thread session opened here before is unreachable once the chat is the head's.
      if (before?.platform !== platform || before.chatId !== home.id) conversations.forgetChat(platform, home.id);
    }
    await runtime.reload();
    return c.json({ ok: true });
  });

  app.post("/api/channels/:platform/bind-code", (c) => {
    const platform = c.req.param("platform");
    if (!isChannelPlatform(platform)) return c.json({ error: "unknown platform" }, 404);
    return c.json(store.issueBindCode(platform));
  });

  app.delete("/api/channels/:platform/chats/:id", (c) => {
    const platform = c.req.param("platform");
    if (!isChannelPlatform(platform)) return c.json({ error: "unknown platform" }, 404);
    const chatId = c.req.param("id");
    if (!store.removeChat(platform, chatId)) return c.json({ error: "unknown chat" }, 404);
    // The threads go with the chat: a binding to a chat nobody lists is a
    // session no message can ever reach.
    conversations.forgetChat(platform, chatId);
    return c.json({ ok: true });
  });

  app.post("/api/channels/:platform/clear-stale", (c) => {
    const platform = c.req.param("platform");
    if (!isChannelPlatform(platform)) return c.json({ error: "unknown platform" }, 404);
    const cleared = store.clearStale(platform);
    for (const chatId of cleared) conversations.forgetChat(platform, chatId);
    return c.json({ cleared });
  });

  app.delete("/api/channels/:platform/users/:id", (c) => {
    const platform = c.req.param("platform");
    if (!isChannelPlatform(platform)) return c.json({ error: "unknown platform" }, 404);
    store.unbind(platform, c.req.param("id"));
    return c.json({ ok: true });
  });
}

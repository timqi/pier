// IM channel configuration types — the wire contract shared by the store, the
// adapters and the Console view (type-only, so no node builtins here). Defaults
// are least-privilege; a chat's empty launch value follows the instance default
// (the workspace, Settings' model) at every launch.

import type { ModelRef, ThinkingLevel } from "../core/types.js";

export type ChannelPlatform = "slack" | "lark";

export const PLATFORMS: readonly ChannelPlatform[] = ["slack", "lark"];

/** Validate at the boundary: an unknown platform is a 404, not a new row. */
export const isChannelPlatform = (v: unknown): v is ChannelPlatform =>
  typeof v === "string" && (PLATFORMS as readonly string[]).includes(v);

/** Every adapter spells its ids `<chatId>` or `<chatId>/<thread>`, so the chat
 *  half has one decoder; the thread half genuinely differs per platform. */
export const chatOf = (conversationId: string): string =>
  conversationId.split("/", 1)[0] ?? "";

/** A DM or a group; both platforms thread inside either. */
export type ChatKind = "dm" | "group";

export interface ChatConfig {
  id: string;
  name: string;
  kind: ChatKind;
  enabled: boolean;
  /** Where this chat's sessions start; "" → `$PIER_HOME/workspace`, read at launch. */
  cwd: string;
  /** null → the Settings default, read at launch. */
  model: ModelRef | null;
  /** null → the Settings default. Pi clamps a level a model cannot do. */
  thinking: ThinkingLevel | null;
  /** The bot identity this chat was last seen under, restamped by every
   *  message: a DM's id means nothing to any other bot, so the Console can name
   *  the owner and show which rows no longer have one. "" until traffic or a
   *  start records it. */
  botId: string;
  /** This DM is the continuous conversation's chat: every message in it goes
   *  to the head, and the head's turns render in its main flow. At most one
   *  across both platforms (docs/design/11-im-conversation.md); a group never. */
  home?: true;
}

interface BoundUser {
  id: string;
  name: string;
  boundAt: number;
}

export interface BindCode {
  code: string;
  expiresAt: number;
  /** Wrong redeems so far; enough of them void the code before its TTL. */
  tries?: number;
}

/** What a `/bind <code>` attempt did: bound the sender, was wrong, or was the
 *  wrong try that voided the code — which the sender is told. */
export type BindOutcome = "bound" | "invalid" | "voided";

/** One platform's document; launch values are the chats' own. */
export interface ChannelConfig {
  enabled: boolean;
  /** The platform's primary credential: Slack's bot token (`xoxb-`), Lark's
   *  App ID (`cli_…`). */
  token: string;
  /**
   * Second credential; both platforms authenticate with a pair. Slack Socket
   * Mode needs an app-level token (`xapp-`) beside the bot token; Lark signs
   * everything with App ID + App Secret, and this is the secret.
   */
  appToken: string;
  /** Slack's user token (`xoxp-`), what `pier slack` acts as the user with;
   *  "" when unset. Lark has none. */
  userToken: string;
  users: BoundUser[];
  chats: ChatConfig[];
  bindCode: BindCode | null;
  /** The bot identity `chats` were discovered under — Slack's bot user id,
   *  Lark's bot open_id. "" until the first start that learns it. */
  botId: string;
}

/** What a chat's empty launch value resolves to, read-only in the Console:
 *  the workspace directory and the Settings default model and reasoning
 *  (null → Pi's own). `error` when settings.json could not be read. */
export interface LaunchDefaults {
  cwd: string;
  model: ModelRef | null;
  thinking: ThinkingLevel | null;
  error?: string;
}

/** The Slack user a user token acts as, from its `auth.test`. */
export interface SlackOwner {
  id: string;
  name: string;
}

/** `GET /api/channels/:platform`: the config, tokens masked, plus the
 *  defaults an empty chat value resolves to, so the Console names them. */
export interface ChannelView extends ChannelConfig {
  defaults: LaunchDefaults;
  /** Who the user token acts as; null with no token, or when it is not verified. */
  owner: SlackOwner | null;
  /** Why a set user token is not verified: Slack's code, or no answer in time. */
  ownerError?: string;
}

/** What the runtime asks about one chat. */
export type ChatPolicy = Omit<ChatConfig, "id" | "name" | "kind" | "botId">;

export const defaultChannelConfig = (): ChannelConfig => ({
  enabled: false,
  token: "",
  appToken: "",
  userToken: "",
  users: [],
  chats: [],
  bindCode: null,
  botId: "",
});

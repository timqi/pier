// Channel config persistence and the permission gate every adapter shares: one
// JSON document per platform, so a surface configuring one reads and writes one row.

import { randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { transact } from "../db.js";
import { PIER_WORKSPACE } from "../paths.js";
import type { Secrets } from "../secrets.js";
import type { Vault } from "../vault.js";
import {
  type BindCode,
  type BindOutcome,
  type ChannelConfig,
  type ChannelPlatform,
  type ChatConfig,
  type ChatKind,
  type ChatPolicy,
  defaultChannelConfig,
  PLATFORMS,
} from "./types.js";

const BIND_CODE_TTL_MS = 10 * 60_000;
/** Six symbols out of 36 is 2 billion, but a caller who may retry forever only
 *  needs the TTL; five wrong tries void the code instead. */
const BIND_CODE_TRIES = 5;
const BIND_CODE_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

type CredentialKey = "token" | "appToken";
/** The gate's switches, gone; a stored row may still carry them. */
type LegacyKey = "requireMention" | "requireBind";

/** Where each platform's credentials live in the vault — fixed names, so a
 *  skill and the Console agree without a setting. Migration 24 spells the same
 *  table in SQL. */
const CREDENTIAL_NAMES: Record<ChannelPlatform, Record<CredentialKey, string>> = {
  slack: { token: "SLACK_TOKEN", appToken: "SLACK_APP_TOKEN" },
  lark: { token: "LARK_APP_ID", appToken: "LARK_APP_SECRET" },
};
const credentials = (platform: ChannelPlatform): [CredentialKey, string][] =>
  Object.entries(CREDENTIAL_NAMES[platform]) as [CredentialKey, string][];

export class ChannelStore {
  private readonly cache = new Map<ChannelPlatform, ChannelConfig>();
  /** The row's `userToken` envelope beside the cache's plaintext: an unchanged
   *  token is written back as it was, not re-sealed on every discovered chat. */
  private readonly sealed = new Map<ChannelPlatform, string>();

  /** `token`/`appToken` are filled from the vault on read and filed there on
   *  save. `userToken` is no vault row, so no `/resolve` reaches it: the row
   *  holds it sealed with the vault's key. A locked key throws rather than
   *  serving a token it cannot read. */
  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: Pick<Vault, "get" | "seal" | "remove">,
    private readonly secrets: Pick<Secrets, "encrypt" | "decrypt">,
  ) {}

  /** Private: handed out, a caller could mutate config without saving. */
  private cached(platform: ChannelPlatform): ChannelConfig {
    const hit = this.cache.get(platform);
    if (hit) return hit;
    const row = this.db.prepare("SELECT json FROM channels WHERE platform = ?").get(platform) as
      | { json: string }
      | undefined;
    // A row from when the platform had its own launch values or the gate had
    // switches: those are ignored, and the next save drops them.
    const { cwd: _cwd, model: _model, thinking: _thinking, requireMention: _rm, requireBind: _rb, ...stored } = row
      ? (JSON.parse(row.json) as Partial<ChannelConfig> & Record<LegacyKey | "cwd" | "model" | "thinking", unknown>)
      : {};
    const config: ChannelConfig = { ...defaultChannelConfig(), ...stored };
    for (const [key, name] of credentials(platform)) {
      config[key] = this.vault.get(name) ?? "";
    }
    this.sealed.set(platform, config.userToken);
    config.userToken = config.userToken && this.secrets.decrypt(config.userToken);
    // A chat's gate switches are dropped the same way; one written before chats
    // carried an owner reads "", "never stamped", which is what the Console shows.
    config.chats = config.chats.map(({ requireMention: _m, requireBind: _b, ...chat }: ChatConfig & Partial<Record<LegacyKey, unknown>>) =>
      ({ ...chat, botId: chat.botId ?? "" }));
    this.cache.set(platform, config);
    return config;
  }

  get(platform: ChannelPlatform): ChannelConfig {
    return structuredClone(this.cached(platform));
  }

  save(platform: ChannelPlatform, config: ChannelConfig): void {
    // The cache holds plaintext; the row holds neither vault key, and the user
    // token only sealed. Only a changed credential touches the vault, so its
    // `updated` is the rotation, not the last chat discovered; an emptied field
    // removes the row.
    const before = this.cached(platform);
    for (const [key, name] of credentials(platform)) {
      if (config[key] === before[key]) continue;
      if (config[key]) this.vault.seal(name, config[key]);
      else this.vault.remove(name);
    }
    if (config.userToken !== before.userToken) {
      this.sealed.set(platform, config.userToken && this.secrets.encrypt(config.userToken));
    }
    // Cloned, so the caller's object cannot reach into the cache later.
    this.cache.set(platform, structuredClone(config));
    const { token: _token, appToken: _appToken, ...stored } = config;
    this.db.prepare(`
      INSERT INTO channels(platform, json) VALUES (?, ?)
      ON CONFLICT(platform) DO UPDATE SET json = excluded.json
    `).run(platform, JSON.stringify({ ...stored, userToken: this.sealed.get(platform) }));
  }

  chat(platform: ChannelPlatform, chatId: string): ChatConfig | undefined {
    return this.get(platform).chats.find((c) => c.id === chatId);
  }

  /** One home instance-wide: setting it clears every other row on both
   *  platforms. Refuses a chat that is unknown or not a DM; `null` leaves no home anywhere.
   *  A different home starts on the first chain: the pointer was the old chat's. */
  setHome(platform: ChannelPlatform, chatId: string | null): void {
    if (chatId !== null && this.cached(platform).chats.find((c) => c.id === chatId)?.kind !== "dm") {
      throw new Error(`${platform}:${chatId} is not a known DM`);
    }
    const before = this.home();
    if (before?.platform !== platform || before.chatId !== chatId) this.forgetHomeChain();
    for (const p of PLATFORMS) {
      const config = this.get(p);
      for (const chat of config.chats) {
        if (p === platform && chat.id === chatId) chat.home = true;
        else delete chat.home;
      }
      this.save(p, config);
    }
  }

  // On the per-message path: no clone.
  home(): { platform: ChannelPlatform; chatId: string } | undefined {
    for (const platform of PLATFORMS) {
      const chat = this.cached(platform).chats.find((c) => c.home);
      if (chat) return { platform, chatId: chat.id };
    }
    return undefined;
  }

  /** The home chat's current chain (docs/plans/30-multi-chain.md §IM); undefined is the first chain. */
  homeChain(): string | undefined {
    return (this.db.prepare("SELECT chain_id FROM home_chain").get() as { chain_id: string } | undefined)?.chain_id;
  }

  /** The pointer goes with its chat: a home set again later starts on the first chain. */
  private forgetHomeChain(): void {
    this.db.prepare("DELETE FROM home_chain").run();
  }

  setHomeChain(chainId: string): void {
    transact(this.db, () => {
      this.db.prepare("DELETE FROM home_chain").run();
      this.db.prepare("INSERT INTO home_chain(chain_id) VALUES (?)").run(chainId);
    });
  }

  /** No platform reliably lists every chat a bot is in, so discovery is passive
   *  and happens on every message: the unchanged case must cost no clone. A new
   *  chat arrives enabled and follows the launch defaults. */
  discoverChat(platform: ChannelPlatform, chat: { id: string; name: string; kind: ChatKind }): void {
    // Traffic is the proof of ownership: a message in this chat reached the bot
    // running now, so the row is stamped with it and a row no message renews
    // keeps the identity it was last reachable under.
    const { botId, chats } = this.cached(platform);
    const cached = chats.find((c) => c.id === chat.id);
    if (cached && cached.name === chat.name && cached.kind === chat.kind && cached.botId === botId) return;
    const config = this.get(platform);
    const known = config.chats.find((c) => c.id === chat.id);
    if (known) {
      known.name = chat.name || known.name;
      known.kind = chat.kind;
      known.botId = botId;
    } else {
      config.chats.push({
        id: chat.id,
        name: chat.name,
        kind: chat.kind,
        botId,
        ...this.policy(platform, chat.id),
      });
    }
    this.save(platform, config);
  }

  /** The Console's delete, for the chat no swap will ever claim: a row nothing
   *  can reach reads like a live one. Traffic re-discovers a chat that is still
   *  alive, so this is undone by using it. */
  removeChat(platform: ChannelPlatform, chatId: string): boolean {
    const config = this.get(platform);
    const rest = config.chats.filter((c) => c.id !== chatId);
    if (rest.length === config.chats.length) return false;
    if (config.chats.some((c) => c.id === chatId && c.home)) this.forgetHomeChain();
    config.chats = rest;
    this.save(platform, config);
    return true;
  }

  /** The Console's one-click sweep after a swap: every row no message has
   *  restamped under the current bot, the home DM aside — the conversation is
   *  not a row to lose by accident. Returns the chat ids dropped. */
  clearStale(platform: ChannelPlatform): string[] {
    const config = this.get(platform);
    const stale = (chat: ChatConfig): boolean => chat.botId !== config.botId && !chat.home;
    const dropped = config.chats.filter(stale).map((c) => c.id);
    if (!dropped.length) return [];
    config.chats = config.chats.filter((c) => !stale(c));
    this.save(platform, config);
    return dropped;
  }

  /** A DM's id belongs to the bot it was opened with, so a new app or a rotated
   *  token leaves DMs no one can reach and nothing on screen tells them apart
   *  from the live ones — they are dropped. Group ids survive the swap. Returns
   *  the chat ids forgotten; the first identity ever seen forgets nothing. */
  claimBot(platform: ChannelPlatform, botId: string): string[] {
    const known = this.cached(platform).botId;
    if (!botId || known === botId) return [];
    const config = this.get(platform);
    const keep = (chat: ChatConfig): boolean => !known || chat.kind !== "dm";
    const dropped = config.chats.filter((c) => !keep(c)).map((c) => c.id);
    if (config.chats.some((c) => c.home && !keep(c))) this.forgetHomeChain();
    config.chats = config.chats.filter(keep);
    config.botId = botId;
    this.save(platform, config);
    return dropped;
  }

  // On the per-message path: no clone, nothing here escapes.
  policy(platform: ChannelPlatform, chatId: string): ChatPolicy {
    const chat = this.cached(platform).chats.find((c) => c.id === chatId);
    return chat ?? { enabled: true, cwd: "", model: null, thinking: null };
  }

  /** What a session launched in this chat starts with: the chat's own value,
   *  else the workspace directory (created here, so a launch never meets it
   *  missing). An empty model or thinking is the Settings default, which is
   *  Pi's to apply, read at the launch and not here. */
  launch(platform: ChannelPlatform, chatId: string): Pick<ChatPolicy, "cwd" | "model" | "thinking"> {
    const { cwd, model, thinking } = this.policy(platform, chatId);
    if (!cwd) mkdirSync(PIER_WORKSPACE, { recursive: true });
    return { cwd: cwd || PIER_WORKSPACE, model, thinking };
  }

  isBound(platform: ChannelPlatform, userId: string): boolean {
    return this.cached(platform).users.some((u) => u.id === userId);
  }

  /** `randomInt` rejection-samples, and this code is the whole distance
   *  between a stranger and an agent with a shell. */
  issueBindCode(platform: ChannelPlatform): BindCode {
    const config = this.get(platform);
    const code = Array.from(
      { length: 6 },
      () => BIND_CODE_ALPHABET[randomInt(BIND_CODE_ALPHABET.length)],
    ).join("");
    config.bindCode = { code, expiresAt: Date.now() + BIND_CODE_TTL_MS };
    this.save(platform, config);
    return config.bindCode;
  }

  redeemBindCode(
    platform: ChannelPlatform,
    code: string,
    user: { id: string; name: string },
  ): BindOutcome {
    const config = this.get(platform);
    const pending = config.bindCode;
    if (!pending || pending.expiresAt < Date.now()) return "invalid";
    if (pending.code !== code.trim().toUpperCase()) {
      const tries = (pending.tries ?? 0) + 1;
      const voided = tries >= BIND_CODE_TRIES;
      config.bindCode = voided ? null : { ...pending, tries };
      this.save(platform, config);
      return voided ? "voided" : "invalid";
    }
    config.bindCode = null;
    if (!config.users.some((u) => u.id === user.id)) {
      config.users.push({ id: user.id, name: user.name, boundAt: Date.now() });
    }
    this.save(platform, config);
    return "bound";
  }

  unbind(platform: ChannelPlatform, userId: string): void {
    const config = this.get(platform);
    config.users = config.users.filter((u) => u.id !== userId);
    this.save(platform, config);
  }

}

interface GateInput {
  policy: ChatPolicy;
  isDm: boolean;
  /** Mentioned, replied to, or continuing a thread Pier owns. */
  addressed: boolean;
  bound: boolean;
  /** Bind requests must survive the bind gate, or nobody can ever bind. */
  bindRequest: boolean;
}

type GateVerdict = "allow" | "chat-disabled" | "not-addressed" | "not-bound";

/** The whole inbound permission policy, fixed: a group must address Pier, and
 *  everywhere the sender must be bound. A group denial is silent by contract;
 *  a DM is the exception, and the adapter answers `not-bound` there. */
export function gate({ policy, isDm, addressed, bound, bindRequest }: GateInput): GateVerdict {
  if (!policy.enabled) return "chat-disabled";
  if (!isDm && !addressed) return "not-addressed";
  // Bind is the only thing between a stranger and an agent with a shell.
  return bound || bindRequest ? "allow" : "not-bound";
}

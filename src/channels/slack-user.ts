// What Pier does as the Slack user: the `/slack` route of the CLI socket, so
// `pier slack` reads, posts and uploads as the user while the user token stays in this
// process. Every send carries the bot's footer, is recorded, and goes to a new
// target or deletes only after a draft is confirmed in a later turn.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { logger } from "../log.js";
import type { ChannelStore } from "./config.js";
import { BATCH_RETRIES, markdownOr, SlackApi, type SlackBlock, type SlackResponse, SlackUploadError } from "./slack-api.js";
import { chunk, context, markdown, MARKDOWN_MAX, MRKDWN_MAX, section, toMrkdwn } from "./slack-render.js";
import type { SlackOwner } from "./types.js";

/** A file `download` or `upload` buffers in the service process; larger ones are the Slack client's. */
const USER_FILE_MAX = 200 << 20;

const log = logger("slack");

/** Exactly the read methods `pier slack` calls; a write as the user goes
 *  through `post`/`edit`/`delete`, which sign and record it. */
const READS = new Set([
  "auth.test",
  "chat.getPermalink",
  "conversations.history",
  "conversations.info",
  "conversations.list",
  "conversations.replies",
  "files.info",
  "users.info",
  "users.list",
]);
const DRAFT_MS = 24 * 60 * 60 * 1000;
/** The Console's owner line waits this long; the check goes on and is cached. */
const VERIFY_MS = 3000;
const TS = /^\d+\.\d+$/;
/** Slack's own refusal, as `SlackApi` words it; anything else left the outcome unknown. */
const SLACK_ANSWER = /^slack [\w.]+: [a-z_]+$/;
const answered = (err: unknown): boolean => err instanceof Error && SLACK_ANSWER.test(err.message);
/** An upload also stops, unshared, before Slack's last call. */
const uploadAnswered = (err: unknown): boolean => err instanceof SlackUploadError || answered(err);
const REFUSED_TOKEN = /: (invalid_auth|token_revoked|token_expired|account_inactive|not_authed)$/;

export const NO_USER_TOKEN = "no user token (Console → Channels → Slack)";
/** The refusal `pier slack edit|delete` reads as "the bot's message": it falls back to the bot path. */
export const NOT_SENT_AS_USER = "not sent by Pier as the user";

export type SlackUserApi = Pick<
  SlackApi,
  "read" | "postMessage" | "updateMessage" | "deleteMessage" | "filesInfo" | "downloadFile" | "uploadFile" | "userName"
>;

type Upload = { channel: string; thread_ts?: string; path: string; comment?: string };

type Draft = { at: number; to: string; session: string } & (
  | { kind: "post"; channel: string; thread_ts?: string; text: string }
  | ({ kind: "upload" } & Upload)
  | { kind: "delete"; channel: string; ts: string }
);

export interface SlackUserDeps {
  /** Read at each call: a token pasted or emptied in the Console applies at once. */
  store: Pick<ChannelStore, "get">;
  db: DatabaseSync;
  /** When the caller session's current turn began (`EventHub.turnStartedAt`). */
  turnStartedAt: (sessionId: string) => number;
  /** Injected in tests. */
  api?: (token: string) => SlackUserApi;
  now?: () => number;
}

/** Typed on the binding: only then does a call narrow the code after it. */
const fail: (message: string) => never = (message) => {
  throw new Error(message);
};

const str = (value: unknown, name: string): string =>
  typeof value === "string" && value ? value : fail(`${name}: required`);

const id = (value: unknown, name: string, shape: RegExp): string => {
  const given = str(value, name);
  return shape.test(given) ? given : fail(`${name}: not an id: ${given}`);
};

const body = (value: unknown, name = "text"): string => {
  const text = str(value, name);
  if (!text.trim()) fail(`${name}: empty`);
  return text.length > MARKDOWN_MAX ? fail(`${name}: ${text.length} chars; Slack takes ${MARKDOWN_MAX} per message`) : text;
};

/** A regular file the service may hold whole: its size, or the refusal. */
const uploadable = (path: string): number => {
  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    return fail(`path: ${(err as NodeJS.ErrnoException).code ?? String(err)}: ${path}`);
  }
  if (!stat.isFile()) fail(`path: not a file: ${path}`);
  return stat.size > USER_FILE_MAX ? tooBig(path) : stat.size;
};

const tooBig = (path: string): never => fail(`path: ${path} is over ${String(USER_FILE_MAX >> 20)} MiB — upload it in Slack`);

export class SlackUser {
  private verified?: { token: string; owner: Promise<SlackOwner> };
  private readonly drafts = new Map<string, Draft>();
  private readonly now: () => number;

  constructor(private readonly deps: SlackUserDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** `/slack`'s operation under the caller's session; a refusal throws its one line. */
  async handle(params: unknown, sessionId: string): Promise<unknown> {
    if (typeof params !== "object" || params === null || Array.isArray(params)) fail("params: expected an object");
    const p = params as Record<string, unknown>;
    const config = this.deps.store.get("slack");
    const token = config.userToken;
    if (p.op === "whoami") return { owner: token ? await this.owner(token) : null, bot: config.botId };
    if (!["call", "download", "post", "upload", "edit", "delete", "confirm"].includes(String(p.op))) {
      fail("op: whoami | call | download | post | upload | edit | delete | confirm");
    }
    if (!token) fail(NO_USER_TOKEN);
    await this.owner(token);
    const api = this.api(token);
    try {
      return await this.run(api, config.botId, p, sessionId);
    } catch (err) {
      // Verified once, refused since: the next call asks Slack again.
      if (err instanceof Error && REFUSED_TOKEN.test(err.message)) this.verified = undefined;
      throw err;
    }
  }

  /** The Console's owner line: what Slack says within `VERIFY_MS`, never longer. */
  async view(): Promise<{ owner: SlackOwner | null; ownerError?: string }> {
    const token = this.deps.store.get("slack").userToken;
    if (!token) return { owner: null };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer from Slack within ${VERIFY_MS / 1000} s`)), VERIFY_MS);
    });
    try {
      return { owner: await Promise.race([this.owner(token), late]) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`user token not verified: ${message}`);
      return { owner: null, ownerError: message.replace(/^slack [\w.]+: /, "") };
    } finally {
      clearTimeout(timer);
    }
  }

  private api(token: string): SlackUserApi {
    return this.deps.api?.(token) ?? new SlackApi(token, "", (m) => log.warn(m), undefined, BATCH_RETRIES);
  }

  /** Cached per token value; a refusal is not cached, so a fixed token is asked again. */
  private owner(token: string): Promise<SlackOwner> {
    if (this.verified?.token !== token) {
      const owner = this.api(token)
        .read<SlackResponse & { user_id?: string; user?: string }>("auth.test", {})
        .then((a) => ({ id: a.user_id ?? "", name: a.user || a.user_id || "" }));
      const entry = { token, owner };
      this.verified = entry;
      owner.catch(() => {
        // The caller reports it; the cache only forgets.
        if (this.verified === entry) this.verified = undefined;
      });
    }
    return this.verified!.owner;
  }

  private async run(api: SlackUserApi, bot: string, p: Record<string, unknown>, sessionId: string): Promise<unknown> {
    switch (p.op) {
      case "call": {
        const method = str(p.method, "method");
        if (!READS.has(method)) fail(`${method}: not allowed as the user`);
        return api.read(method, this.flat(p.params));
      }
      case "download": {
        const file = id(p.file, "file", /^F[A-Z0-9]+$/);
        const path = str(p.path, "path");
        if (!isAbsolute(path)) fail(`path: not absolute: ${path}`);
        // The URL is Slack's answer, never the caller's, and `downloadFile` sends the token to Slack's hosts only.
        const info = await api.filesInfo(file);
        // Held whole in the service's memory, unlike the bot path's short-lived CLI process.
        if ((info.size ?? 0) > USER_FILE_MAX) fail(`file: ${file} is over ${String(USER_FILE_MAX >> 20)} MiB — open it in Slack`);
        const { bytes } = await api.downloadFile(info, USER_FILE_MAX);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, bytes);
        return { path, bytes: bytes.length };
      }
      case "post": {
        const channel = id(p.channel, "channel", /^[CDGUW][A-Z0-9]+$/);
        const thread = p.thread_ts === undefined ? undefined : id(p.thread_ts, "thread_ts", TS);
        const text = body(p.text);
        if (!this.known(channel)) {
          const to = `${await this.describe(api, channel)}${thread ? `, in the thread ${thread}` : ""}`;
          return this.draft({ kind: "post", channel, ...(thread ? { thread_ts: thread } : {}), text, at: this.now(), to, session: sessionId });
        }
        return this.post(api, bot, sessionId, channel, thread, text);
      }
      case "upload": {
        const channel = id(p.channel, "channel", /^[CDG][A-Z0-9]+$/);
        const thread = p.thread_ts === undefined ? undefined : id(p.thread_ts, "thread_ts", TS);
        const path = str(p.path, "path");
        if (!isAbsolute(path)) fail(`path: not absolute: ${path}`);
        const comment = p.comment === undefined ? undefined : body(p.comment, "comment");
        const size = uploadable(path);
        const upload: Upload = { channel, ...(thread ? { thread_ts: thread } : {}), path, ...(comment ? { comment } : {}) };
        if (!this.known(channel)) {
          const to = `${await this.describe(api, channel)}${thread ? `, in the thread ${thread}` : ""} — the file ${basename(path)} (${size} bytes)`;
          return this.draft({ kind: "upload", ...upload, at: this.now(), to, session: sessionId });
        }
        return this.upload(api, bot, sessionId, upload);
      }
      case "edit": {
        const { channel, ts } = this.sent(p);
        const text = body(p.text);
        await this.signed("chat.update", bot, text, (blocks) => api.updateMessage({ channel, ts, text, blocks }));
        log.info(`${sessionId}: edited as the user ${channel} ${ts}`);
        return { channel, ts };
      }
      case "delete": {
        const { channel, ts } = this.sent(p);
        const link = await api.read<SlackResponse & { permalink?: string }>("chat.getPermalink", { channel, message_ts: ts });
        const to = `the message ${link.permalink ?? ts} in ${await this.describe(api, channel)}`;
        return this.draft({ kind: "delete", channel, ts, at: this.now(), to, session: sessionId });
      }
      default: {
        // "confirm": `handle` admitted no other op.
        const key = str(p.id, "id");
        const draft = this.drafts.get(key);
        // Its own session's later turn: any other session's turn says nothing of this user's click.
        if (!draft || draft.session !== sessionId || this.now() - draft.at > DRAFT_MS) fail(`draft ${key}: unknown or expired — post again`);
        if (!(this.deps.turnStartedAt(sessionId) > draft.at)) fail(`draft ${key}: confirm in the turn after the user's click`);
        // A file gone or grown since the draft keeps the draft: the user may fix it and confirm again.
        if (draft.kind === "upload") uploadable(draft.path);
        this.drafts.delete(key);
        if (draft.kind === "post") return this.post(api, bot, sessionId, draft.channel, draft.thread_ts, draft.text);
        if (draft.kind === "upload") return this.upload(api, bot, sessionId, draft);
        const { channel, ts } = draft;
        await this.once("chat.delete", () => api.deleteMessage(channel, ts));
        log.info(`${sessionId}: deleted as the user ${channel} ${ts}`);
        return { channel, ts, deleted: true };
      }
    }
  }

  private flat(params: unknown): Record<string, string | number | boolean> {
    if (params === undefined) return {};
    if (typeof params !== "object" || params === null || Array.isArray(params)) fail("params: expected an object");
    for (const [key, value] of Object.entries(params as object)) {
      if (!["string", "number", "boolean"].includes(typeof value) && value !== undefined) fail(`params.${key}: not a string, number or boolean`);
    }
    return params as Record<string, string | number | boolean>;
  }

  /** Slack answers the conversation it posted in; both ids become known targets. */
  private async post(api: SlackUserApi, bot: string, sessionId: string, channel: string, thread: string | undefined, text: string): Promise<{ channel: string; ts: string }> {
    const sent = await this.signed("chat.postMessage", bot, text, (blocks) => api.postMessage({ channel, thread_ts: thread, text, blocks }));
    this.deps.db.prepare("INSERT OR IGNORE INTO slack_sends(channel, ts, target, at) VALUES (?, ?, ?, ?)")
      .run(sent.channel, sent.ts, channel, this.now());
    log.info(`${sessionId}: posted as the user to ${sent.channel} ${sent.ts}`);
    return { channel: sent.channel, ts: sent.ts };
  }

  /** Read at send time, so a confirmed draft sends the file as it is then. Slack
   *  answers no message ts for a share: the file id stands in the ledger's `ts`,
   *  keeping the conversation known while no `edit`/`delete` (a ts) can name it. */
  private async upload(api: SlackUserApi, bot: string, sessionId: string, u: Upload): Promise<{ channel: string; file: string; name: string; thread_ts?: string }> {
    const file = { name: basename(u.path), bytes: readFileSync(u.path) };
    // The stat came first; the file may have grown since.
    if (file.bytes.length > USER_FILE_MAX) tooBig(u.path);
    const [blocks, fallback] = this.signature(bot, u.comment ?? "");
    let id: string;
    try {
      ({ id } = await this.once("files.completeUploadExternal", () => api.uploadFile(u.channel, u.thread_ts, file, blocks, fallback), uploadAnswered));
    } catch (err) {
      if (err instanceof SlackUploadError && err.code === "missing_scope") {
        fail("the user token lacks files:write — add it to the app's User Token Scopes, reinstall, and paste the new user token (Console → Channels → Slack)");
      }
      throw err;
    }
    this.deps.db.prepare("INSERT OR IGNORE INTO slack_sends(channel, ts, target, at) VALUES (?, ?, ?, ?)")
      .run(u.channel, id, u.channel, this.now());
    log.info(`${sessionId}: uploaded as the user ${id} to ${u.channel}`);
    return { channel: u.channel, file: id, name: file.name, ...(u.thread_ts ? { thread_ts: u.thread_ts } : {}) };
  }

  private known(target: string): boolean {
    return !!this.deps.db.prepare("SELECT 1 FROM slack_sends WHERE channel = ? OR target = ? LIMIT 1").get(target, target);
  }

  private sent(p: Record<string, unknown>): { channel: string; ts: string } {
    const channel = id(p.channel, "channel", /^[CDG][A-Z0-9]+$/);
    const ts = id(p.ts, "ts", TS);
    const row = this.deps.db.prepare("SELECT 1 FROM slack_sends WHERE channel = ? AND ts = ?").get(channel, ts);
    return row ? { channel, ts } : fail(`${channel} ${ts}: ${NOT_SENT_AS_USER}`);
  }

  private draft(draft: Draft): { draft: string; to: string } {
    for (const [key, old] of this.drafts) if (this.now() - old.at > DRAFT_MS) this.drafts.delete(key);
    const key = randomUUID().slice(0, 8);
    this.drafts.set(key, draft);
    return { draft: key, to: draft.to };
  }

  /** The footer is Pier's, not the caller's: the body cannot leave it out, and
   *  an upload with no comment still carries it — it is what the adapter drops the echo by.
   *  The blocks, and the mrkdwn sections for a workspace that refuses the markdown block. */
  private signature(bot: string, text: string): [SlackBlock[], SlackBlock[] | undefined] {
    if (!bot) fail("no bot user id yet — the Slack adapter has not connected once");
    const footer = context(`via <@${bot}>`);
    if (!text) return [[footer], undefined];
    return [[markdown(text), footer], [...chunk(toMrkdwn(text), MRKDWN_MAX).map(section), footer]];
  }

  private async signed<T>(method: string, bot: string, text: string, send: (blocks: SlackBlock[]) => Promise<T>): Promise<T> {
    const [blocks, fallback] = this.signature(bot, text);
    return this.once(method, () => fallback ? markdownOr(() => send(blocks), () => send(fallback)) : send(blocks));
  }

  /** A send Slack did not answer may still have landed: never retried, and said so. */
  private async once<T>(method: string, send: () => Promise<T>, definite = answered): Promise<T> {
    try {
      return await send();
    } catch (err) {
      if (definite(err)) throw err;
      log.error(`${method} as the user: no answer from Slack`, err);
      return fail("outcome unknown — check the channel before sending again");
    }
  }

  /** The human line a draft names its target with, in the user's own view. */
  private async describe(api: SlackUserApi, channel: string): Promise<string> {
    const dm = async (user: string): Promise<string> => `a direct message to ${await api.userName(user)} (${user})`;
    if (/^[UW]/.test(channel)) return dm(channel);
    const { channel: c } = await api.read<SlackResponse & { channel?: { name?: string; user?: string; is_im?: boolean; is_mpim?: boolean } }>(
      "conversations.info",
      { channel },
    );
    if (c?.is_im && c.user) return dm(c.user);
    if (c?.is_mpim) return `the group DM ${c.name ?? channel}`;
    return `#${c?.name ?? channel} (${channel})`;
  }
}

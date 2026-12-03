// What Pier does as the Slack user: the `/slack` route of the CLI socket, so
// `pier slack` reads, posts and uploads as the user while the user token stays in this
// process. Every send carries the bot's footer.

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { logger } from "../log.js";
import type { ChannelStore } from "./config.js";
import { BATCH_RETRIES, markdownOr, SlackApi, type SlackBlock, type SlackResponse, SlackUploadError } from "./slack-api.js";
import { chunk, context, markdown, MARKDOWN_MAX, MRKDWN_MAX, section, toMrkdwn } from "./slack-render.js";
import type { SlackOwner } from "./types.js";

/** A file `download` or `upload` buffers in the service process; larger ones are the Slack client's. */
const USER_FILE_MAX = 200 << 20;

const log = logger("slack");

/** Exactly the read methods `pier slack` calls; a write as the user goes
 *  through `post`/`edit`/`delete`, which sign it. */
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

export type SlackUserApi = Pick<
  SlackApi,
  "read" | "postMessage" | "updateMessage" | "deleteMessage" | "filesInfo" | "downloadFile" | "uploadFile"
>;


export interface SlackUserDeps {
  /** Read at each call: a token pasted or emptied in the Console applies at once. */
  store: Pick<ChannelStore, "get">;
  /** Injected in tests. */
  api?: (token: string) => SlackUserApi;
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

/** A regular file the service may hold whole, or the refusal. */
const uploadable = (path: string): void => {
  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    return fail(`path: ${(err as NodeJS.ErrnoException).code ?? String(err)}: ${path}`);
  }
  if (!stat.isFile()) fail(`path: not a file: ${path}`);
  if (stat.size > USER_FILE_MAX) tooBig(path);
};

const message = (p: Record<string, unknown>): { channel: string; ts: string } =>
  ({ channel: id(p.channel, "channel", /^[CDG][A-Z0-9]+$/), ts: id(p.ts, "ts", TS) });

const tooBig = (path: string): never => fail(`path: ${path} is over ${String(USER_FILE_MAX >> 20)} MiB — upload it in Slack`);

export class SlackUser {
  private verified?: { token: string; owner: Promise<SlackOwner> };

  constructor(private readonly deps: SlackUserDeps) {}

  /** `/slack`'s operation under the caller's session; a refusal throws its one line. */
  async handle(params: unknown, sessionId: string): Promise<unknown> {
    if (typeof params !== "object" || params === null || Array.isArray(params)) fail("params: expected an object");
    const p = params as Record<string, unknown>;
    const config = this.deps.store.get("slack");
    const token = config.userToken;
    if (p.op === "whoami") return { owner: token ? await this.owner(token) : null, bot: config.botId };
    if (!["call", "download", "post", "upload", "edit", "delete"].includes(String(p.op))) {
      fail("op: whoami | call | download | post | upload | edit | delete");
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
        const sent = await this.signed("chat.postMessage", bot, text, (blocks) => api.postMessage({ channel, thread_ts: thread, text, blocks }));
        log.info(`${sessionId}: posted as the user to ${sent.channel} ${sent.ts}`);
        return { channel: sent.channel, ts: sent.ts };
      }
      case "upload": {
        const channel = id(p.channel, "channel", /^[CDG][A-Z0-9]+$/);
        const thread = p.thread_ts === undefined ? undefined : id(p.thread_ts, "thread_ts", TS);
        const path = str(p.path, "path");
        if (!isAbsolute(path)) fail(`path: not absolute: ${path}`);
        const comment = p.comment === undefined ? undefined : body(p.comment, "comment");
        uploadable(path);
        const upload = { name: basename(path), bytes: readFileSync(path) };
        // The stat came first; the file may have grown since.
        if (upload.bytes.length > USER_FILE_MAX) tooBig(path);
        const [blocks, fallback] = this.signature(bot, comment ?? "");
        let file: string;
        try {
          ({ id: file } = await this.once("file upload", () => api.uploadFile(channel, thread, upload, blocks, fallback), uploadAnswered));
        } catch (err) {
          if (err instanceof SlackUploadError && err.code === "missing_scope") {
            fail("the user token lacks files:write — add it to the app's User Token Scopes, reinstall, and paste the new user token (Console → Channels → Slack)");
          }
          throw err;
        }
        log.info(`${sessionId}: uploaded as the user ${file} to ${channel}`);
        return { channel, file, name: upload.name, ...(thread ? { thread_ts: thread } : {}) };
      }
      case "edit": {
        const { channel, ts } = message(p);
        const text = body(p.text);
        await this.signed("chat.update", bot, text, (blocks) => api.updateMessage({ channel, ts, text, blocks }));
        log.info(`${sessionId}: edited as the user ${channel} ${ts}`);
        return { channel, ts };
      }
      default: {
        // "delete": `handle` admitted no other op.
        const { channel, ts } = message(p);
        await this.once("chat.delete", () => api.deleteMessage(channel, ts));
        log.info(`${sessionId}: deleted as the user ${channel} ${ts}`);
        return { channel, ts };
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
}

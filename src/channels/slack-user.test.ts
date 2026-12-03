// `/slack` as the user against a scripted client: the allowlist, the footer
// Pier adds, and the sends that go out at once.

import { mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type SlackBlock, type SlackFile, type SlackResponse, type SlackSend, SlackUploadError } from "./slack-api.js";
import { NO_USER_TOKEN, SlackUser, type SlackUserApi } from "./slack-user.js";
import { defaultChannelConfig } from "./types.js";

const TOKEN = "xoxp-secret-value";
const FOOTER: SlackBlock = { type: "context", elements: [{ type: "mrkdwn", text: "via <@UBOT>" }] };

class FakeApi implements SlackUserApi {
  readonly reads: { method: string; params: Record<string, unknown> }[] = [];
  readonly posts: SlackSend[] = [];
  readonly updates: (SlackSend & { ts: string })[] = [];
  readonly deletes: string[] = [];
  readonly uploads: { channel: string; threadTs?: string; name: string; bytes: number[]; blocks?: SlackBlock[] }[] = [];
  /** Thrown by the next send, then cleared. */
  failNext?: Error;
  refuseMarkdown = false;
  hang = false;
  auth: SlackResponse = { ok: true, user_id: "UOWNER", user: "qiqi" };
  private next = 1;

  private gate(blocks?: SlackBlock[]): void {
    const err = this.failNext;
    this.failNext = undefined;
    if (err) throw err;
    if (this.refuseMarkdown && blocks?.some((b) => b.type === "markdown")) throw new Error("slack chat.postMessage: invalid_blocks");
  }

  async read<T extends SlackResponse>(method: string, params: Record<string, string | number | boolean | undefined>): Promise<T> {
    this.reads.push({ method, params });
    if (method === "auth.test") {
      if (this.hang) return new Promise<T>(() => {});
      if (!this.auth.ok) throw new Error(`slack auth.test: ${String(this.auth.error)}`);
      return this.auth as T;
    }
    return { ok: true, method, params } as unknown as T;
  }

  async postMessage(payload: SlackSend): Promise<{ ts: string; channel: string }> {
    this.gate(payload.blocks);
    this.posts.push(payload);
    return { ts: `100.00000${this.next++}`, channel: payload.channel.startsWith("U") ? "DALICE" : payload.channel };
  }

  async updateMessage(payload: SlackSend & { ts: string }): Promise<void> {
    this.gate(payload.blocks);
    this.updates.push(payload);
  }

  async deleteMessage(channel: string, ts: string): Promise<void> {
    this.gate();
    this.deletes.push(`${channel} ${ts}`);
  }

  async filesInfo(id: string): Promise<SlackFile> {
    return { id, name: "a.pdf", url_private: "https://files.slack.com/a.pdf", size: id === "FBIG" ? 201 << 20 : 3 };
  }

  async downloadFile(): Promise<{ bytes: Uint8Array; mimeType: string }> {
    return { bytes: new Uint8Array([1, 2, 3]), mimeType: "application/pdf" };
  }

  async uploadFile(
    channel: string,
    threadTs: string | undefined,
    file: { name: string; bytes: Uint8Array },
    comment?: string | SlackBlock[],
    fallback?: SlackBlock[],
  ): Promise<{ id: string }> {
    let blocks = typeof comment === "string" ? undefined : comment;
    // As SlackApi does: the refused share alone is tried again, on the same upload.
    if (this.refuseMarkdown && fallback && blocks?.some((b) => b.type === "markdown")) blocks = fallback;
    this.gate(blocks);
    this.uploads.push({ channel, ...(threadTs ? { threadTs } : {}), name: file.name, bytes: [...file.bytes], ...(blocks ? { blocks } : {}) });
    return { id: `F${this.uploads.length}` };
  }
}

function setup(token = TOKEN) {
  const api = new FakeApi();
  const tokens: string[] = [];
  const config = { ...defaultChannelConfig(), userToken: token, botId: "UBOT" };
  const user = new SlackUser({
    store: { get: () => config },
    api: (t) => {
      tokens.push(t);
      return api;
    },
  });
  const ask = (params: Record<string, unknown>): Promise<unknown> => user.handle(params, "s1");
  return { api, ask, config, tokens, user };
}

describe("SlackUser", () => {
  it("names the owner from the token's auth.test, once per token value", async () => {
    const { api, ask, config } = setup();
    expect(await ask({ op: "whoami" })).toEqual({ owner: { id: "UOWNER", name: "qiqi" }, bot: "UBOT" });
    await ask({ op: "whoami" });
    expect(api.reads.filter((r) => r.method === "auth.test")).toHaveLength(1);
    config.userToken = "xoxp-other";
    await ask({ op: "whoami" });
    expect(api.reads.filter((r) => r.method === "auth.test")).toHaveLength(2);
  });

  it("with no token answers whoami with no owner and refuses everything else", async () => {
    const { ask, api } = setup("");
    expect(await ask({ op: "whoami" })).toEqual({ owner: null, bot: "UBOT" });
    for (const op of ["call", "post", "upload", "edit", "delete", "download"]) {
      await expect(ask({ op, method: "users.list", channel: "C1", text: "x" })).rejects.toThrow(NO_USER_TOKEN);
    }
    expect(api.reads).toEqual([]);
  });

  it("surfaces Slack's refusal of a set token instead of acting as anyone else", async () => {
    const { ask, api } = setup();
    api.auth = { ok: false, error: "token_revoked" };
    await expect(ask({ op: "whoami" })).rejects.toThrow("slack auth.test: token_revoked");
    await expect(ask({ op: "post", channel: "C1", text: "x" })).rejects.toThrow("slack auth.test: token_revoked");
    expect(api.posts).toEqual([]);
    // Not remembered refused: a token fixed on Slack's side answers next time.
    api.auth = { ok: true, user_id: "UOWNER", user: "qiqi" };
    expect(await ask({ op: "whoami" })).toMatchObject({ owner: { id: "UOWNER" } });
  });

  it("calls the read methods pier slack uses, and refuses a write as the user", async () => {
    const { ask, api } = setup();
    expect(await ask({ op: "call", method: "conversations.history", params: { channel: "C1", limit: 200 } }))
      .toEqual({ ok: true, method: "conversations.history", params: { channel: "C1", limit: 200 } });
    for (const method of ["chat.postMessage", "chat.delete", "reactions.add", "conversations.join", "conversations.members", "search.messages"]) {
      await expect(ask({ op: "call", method, params: {} })).rejects.toThrow(`${method}: not allowed as the user`);
    }
    await expect(ask({ op: "call", method: "users.info", params: { user: { nested: 1 } } })).rejects.toThrow("params.user");
    expect(api.reads.map((r) => r.method)).toEqual(["auth.test", "conversations.history"]);
  });

  it("downloads a file by id to the path asked, the URL from Slack", async () => {
    const { ask } = setup();
    const path = join(mkdtempSync(join(tmpdir(), "su-")), "in", "F1-a.pdf");
    expect(await ask({ op: "download", file: "F1", path })).toEqual({ path, bytes: 3 });
    expect([...readFileSync(path)]).toEqual([1, 2, 3]);
    await expect(ask({ op: "download", file: "F1", path: "rel/a.pdf" })).rejects.toThrow("path: not absolute");
    await expect(ask({ op: "download", file: "https://evil", path })).rejects.toThrow("file: not an id");
    await expect(ask({ op: "download", file: "FBIG", path })).rejects.toThrow("file: FBIG is over 200 MiB");
  });

  it("posts at once, signed, to a channel, a thread or a person", async () => {
    const { ask, api } = setup();
    expect(await ask({ op: "post", channel: "C1", text: "hello" })).toEqual({ channel: "C1", ts: "100.000001" });
    expect(await ask({ op: "post", channel: "C1", thread_ts: "99.1", text: "again" })).toEqual({ channel: "C1", ts: "100.000002" });
    expect(await ask({ op: "post", channel: "UALICE", text: "hi" })).toEqual({ channel: "DALICE", ts: "100.000003" });
    expect(api.posts).toEqual([
      { channel: "C1", text: "hello", blocks: [{ type: "markdown", text: "hello" }, FOOTER] },
      { channel: "C1", thread_ts: "99.1", text: "again", blocks: [{ type: "markdown", text: "again" }, FOOTER] },
      { channel: "UALICE", text: "hi", blocks: [{ type: "markdown", text: "hi" }, FOOTER] },
    ]);
  });

  it("uploads at once and signs it even without a comment", async () => {
    const { ask, api } = setup();
    const path = join(mkdtempSync(join(tmpdir(), "su-")), "report.md");
    writeFileSync(path, "v1");
    expect(await ask({ op: "upload", channel: "C1", thread_ts: "99.1", path, comment: "**weekly**" }))
      .toEqual({ channel: "C1", file: "F1", name: "report.md", thread_ts: "99.1" });
    expect(await ask({ op: "upload", channel: "C1", path })).toEqual({ channel: "C1", file: "F2", name: "report.md" });
    expect(api.uploads).toEqual([
      { channel: "C1", threadTs: "99.1", name: "report.md", bytes: [...Buffer.from("v1")], blocks: [{ type: "markdown", text: "**weekly**" }, FOOTER] },
      // The footer alone is what marks a bare upload as Pier's.
      { channel: "C1", name: "report.md", bytes: [...Buffer.from("v1")], blocks: [FOOTER] },
    ]);
  });

  it("uploads under section blocks when the markdown block is refused, and names a refusal it can be sure of", async () => {
    const { ask, api } = setup();
    const path = join(mkdtempSync(join(tmpdir(), "su-")), "a.txt");
    writeFileSync(path, "a");
    api.refuseMarkdown = true;
    await ask({ op: "upload", channel: "C1", path, comment: "**bold**" });
    expect(api.uploads.at(-1)!.blocks).toEqual([{ type: "section", text: { type: "mrkdwn", text: "*bold*" } }, FOOTER]);
    api.failNext = new SlackUploadError("any wording", "missing_scope");
    await expect(ask({ op: "upload", channel: "C1", path })).rejects.toThrow("the user token lacks files:write");
    api.failNext = new SlackUploadError("slack file upload: 413", "413");
    await expect(ask({ op: "upload", channel: "C1", path })).rejects.toThrow("slack file upload: 413");
    api.failNext = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    await expect(ask({ op: "upload", channel: "C1", path })).rejects.toThrow("outcome unknown");
    expect(api.uploads).toHaveLength(1);
  });

  it("uploads only an absolute path to a regular file the service may hold", async () => {
    const { ask, api } = setup();
    const dir = mkdtempSync(join(tmpdir(), "su-"));
    mkdirSync(join(dir, "sub"));
    const big = join(dir, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, (200 << 20) + 1);
    await expect(ask({ op: "upload", channel: "C1", path: "rel.txt" })).rejects.toThrow("path: not absolute");
    await expect(ask({ op: "upload", channel: "C1", path: join(dir, "none") })).rejects.toThrow("path: ENOENT");
    await expect(ask({ op: "upload", channel: "C1", path: join(dir, "sub") })).rejects.toThrow("path: not a file");
    await expect(ask({ op: "upload", channel: "C1", path: big })).rejects.toThrow("is over 200 MiB");
    await expect(ask({ op: "upload", channel: "UALICE", path: big })).rejects.toThrow("channel: not an id");
    await expect(ask({ op: "upload", channel: "C1", path: big, comment: " " })).rejects.toThrow("comment: empty");
    expect(api.uploads).toEqual([]);
  });

  it("falls back to mrkdwn sections under the same footer when the markdown block is refused", async () => {
    const { ask, api } = setup();
    api.refuseMarkdown = true;
    await ask({ op: "post", channel: "C1", text: "**bold** <tag>" });
    expect(api.posts.at(-1)).toEqual({
      channel: "C1",
      text: "**bold** <tag>",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "*bold* &lt;tag&gt;" } }, FOOTER],
    });
  });

  it("edits any message, re-signed, and deletes any message at once", async () => {
    const { ask, api } = setup();
    expect(await ask({ op: "edit", channel: "C1", ts: "5.5", text: "fixed" })).toEqual({ channel: "C1", ts: "5.5" });
    expect(api.updates).toEqual([{ channel: "C1", ts: "5.5", text: "fixed", blocks: [{ type: "markdown", text: "fixed" }, FOOTER] }]);
    expect(await ask({ op: "delete", channel: "C9", ts: "5.6" })).toEqual({ channel: "C9", ts: "5.6" });
    expect(api.deletes).toEqual(["C9 5.6"]);
    await expect(ask({ op: "edit", channel: "C1", ts: "F1", text: "x" })).rejects.toThrow("ts: not an id");
    await expect(ask({ op: "delete", channel: "UALICE", ts: "5.6" })).rejects.toThrow("channel: not an id");
  });

  it("answers outcome unknown for a send Slack did not answer, and never sends it again", async () => {
    const { ask, api } = setup();
    api.failNext = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    await expect(ask({ op: "post", channel: "C1", text: "x" })).rejects.toThrow("outcome unknown — check the channel before sending again");
    expect(api.posts).toEqual([]);
    api.failNext = new Error("slack chat.postMessage: channel_not_found");
    await expect(ask({ op: "post", channel: "C1", text: "x" })).rejects.toThrow("slack chat.postMessage: channel_not_found");
  });

  it("refuses to send unsigned before the bot is known, and says that rather than outcome unknown", async () => {
    const { ask, api, config } = setup();
    config.botId = "";
    const why = "no bot user id yet — the Slack adapter has not connected once";
    await expect(ask({ op: "post", channel: "C1", text: "x" })).rejects.toThrow(why);
    await expect(ask({ op: "edit", channel: "C1", ts: "100.000001", text: "x" })).rejects.toThrow(why);
    expect(api.posts).toEqual([]);
    expect(api.updates).toEqual([]);
  });

  it("validates params at the boundary", async () => {
    const { ask } = setup();
    await expect(ask({ op: "nope" })).rejects.toThrow("op: whoami | call");
    await expect(ask({ op: "post", channel: "#general", text: "x" })).rejects.toThrow("channel: not an id");
    await expect(ask({ op: "post", channel: "C1", text: "  " })).rejects.toThrow("text: empty");
    await expect(ask({ op: "post", channel: "C1", text: "x".repeat(11_001) })).rejects.toThrow("text: 11001 chars");
    await expect(ask({ op: "post", channel: "C1", thread_ts: "soon", text: "x" })).rejects.toThrow("thread_ts: not an id");
  });

  it("never answers the token", async () => {
    const { ask, tokens } = setup();
    const answers = [await ask({ op: "whoami" }), await ask({ op: "call", method: "auth.test" }), await ask({ op: "post", channel: "C1", text: "x" })];
    expect(JSON.stringify(answers)).not.toContain(TOKEN);
    expect(tokens.every((t) => t === TOKEN)).toBe(true);
  });

  it("gives the Console the owner, Slack's code, or nothing with no token", async () => {
    expect(await setup("").user.view()).toEqual({ owner: null });
    const { user, api } = setup();
    expect(await user.view()).toEqual({ owner: { id: "UOWNER", name: "qiqi" } });
    const refused = setup();
    refused.api.auth = { ok: false, error: "invalid_auth" };
    expect(await refused.user.view()).toEqual({ owner: null, ownerError: "invalid_auth" });
    expect(api.reads).toHaveLength(1);
  });

  it("does not hold the Console on a Slack that does not answer", async () => {
    vi.useFakeTimers();
    const { user, api } = setup();
    api.hang = true;
    const view = user.view();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await view).toEqual({ owner: null, ownerError: "no answer from Slack within 3 s" });
    vi.useRealTimers();
  });
});

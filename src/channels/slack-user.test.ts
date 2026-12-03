// `/slack` as the user against a scripted client: the allowlist, the footer
// Pier adds, the ledger that decides known targets and what may be edited, and
// the draft a new target, an upload to one or a delete waits in until a later
// turn confirms it.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../db.js";
import { type SlackBlock, type SlackFile, type SlackResponse, type SlackSend, SlackUploadError } from "./slack-api.js";
import { NO_USER_TOKEN, NOT_SENT_AS_USER, SlackUser, type SlackUserApi } from "./slack-user.js";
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
    if (method === "conversations.info") {
      const channel = String(params.channel);
      const facts = channel.startsWith("D") ? { is_im: true, user: "UALICE" } : { name: "general" };
      return { ok: true, channel: facts } as unknown as T;
    }
    if (method === "chat.getPermalink") return { ok: true, permalink: `https://x.slack.com/archives/${String(params.channel)}/p1` } as unknown as T;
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

  async userName(user: string): Promise<string> {
    return user === "UALICE" ? "Alice" : user;
  }
}

function setup(token = TOKEN) {
  const api = new FakeApi();
  const tokens: string[] = [];
  const db = openDb(":memory:");
  const clock = { now: 1_000, turn: 0 };
  const config = { ...defaultChannelConfig(), userToken: token, botId: "UBOT" };
  const user = new SlackUser({
    store: { get: () => config },
    db,
    turnStartedAt: () => clock.turn,
    api: (t) => {
      tokens.push(t);
      return api;
    },
    now: () => clock.now,
  });
  const ask = (params: Record<string, unknown>): Promise<unknown> => user.handle(params, "s1");
  /** The next user message opens a turn after everything so far. */
  const nextTurn = (): void => {
    clock.now += 10;
    clock.turn = clock.now;
    clock.now += 10;
  };
  return { api, ask, clock, config, db, nextTurn, tokens, user };
}

/** A send to `C1` that went out, so `C1` is a known target. */
async function known(ask: (p: Record<string, unknown>) => Promise<unknown>, nextTurn: () => void): Promise<void> {
  const draft = (await ask({ op: "post", channel: "C1", text: "first" })) as { draft: string };
  nextTurn();
  await ask({ op: "confirm", id: draft.draft });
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
    for (const op of ["call", "post", "upload", "edit", "delete", "confirm", "download"]) {
      await expect(ask({ op, method: "users.list", channel: "C1", text: "x", id: "d" })).rejects.toThrow(NO_USER_TOKEN);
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

  it("drafts a post to a new target and sends nothing until a later turn confirms it", async () => {
    const { ask, api, nextTurn } = setup();
    const draft = (await ask({ op: "post", channel: "C1", text: "hello" })) as { draft: string; to: string };
    expect(draft).toEqual({ draft: expect.stringMatching(/^[0-9a-f]{8}$/), to: "#general (C1)" });
    expect(api.posts).toEqual([]);
    await expect(ask({ op: "confirm", id: draft.draft })).rejects.toThrow(`draft ${draft.draft}: confirm in the turn after the user's click`);
    nextTurn();
    expect(await ask({ op: "confirm", id: draft.draft })).toEqual({ channel: "C1", ts: "100.000001" });
    expect(api.posts).toEqual([{ channel: "C1", text: "hello", blocks: [{ type: "markdown", text: "hello" }, FOOTER] }]);
    // Consumed: a second click does nothing.
    await expect(ask({ op: "confirm", id: draft.draft })).rejects.toThrow(`draft ${draft.draft}: unknown or expired — post again`);
    // Known now: the next post goes straight out, footer and all, into a thread too.
    expect(await ask({ op: "post", channel: "C1", thread_ts: "99.1", text: "again" })).toEqual({ channel: "C1", ts: "100.000002" });
    expect(api.posts[1]).toEqual({ channel: "C1", thread_ts: "99.1", text: "again", blocks: [{ type: "markdown", text: "again" }, FOOTER] });
  });

  it("drafts an upload to a new target, reads the file at confirm, and signs it even without a comment", async () => {
    const { ask, api, nextTurn } = setup();
    const path = join(mkdtempSync(join(tmpdir(), "su-")), "report.md");
    writeFileSync(path, "v1");
    const draft = (await ask({ op: "upload", channel: "C1", thread_ts: "99.1", path, comment: "**weekly**" })) as { draft: string; to: string };
    expect(draft.to).toBe("#general (C1), in the thread 99.1 — the file report.md (2 bytes)");
    expect(api.uploads).toEqual([]);
    writeFileSync(path, "v2!");
    nextTurn();
    expect(await ask({ op: "confirm", id: draft.draft })).toEqual({ channel: "C1", file: "F1", name: "report.md", thread_ts: "99.1" });
    expect(api.uploads).toEqual([{
      channel: "C1",
      threadTs: "99.1",
      name: "report.md",
      bytes: [...Buffer.from("v2!")],
      blocks: [{ type: "markdown", text: "**weekly**" }, FOOTER],
    }]);
    // Known now, for a post too; the footer alone is what marks a bare upload as Pier's.
    expect(await ask({ op: "upload", channel: "C1", path })).toEqual({ channel: "C1", file: "F2", name: "report.md" });
    expect(api.uploads[1]!.blocks).toEqual([FOOTER]);
    expect(await ask({ op: "post", channel: "C1", text: "x" })).toEqual({ channel: "C1", ts: "100.000001" });
    // The file id holds the ledger's place, never a message an edit could name.
    await expect(ask({ op: "edit", channel: "C1", ts: "F1", text: "x" })).rejects.toThrow("ts: not an id");
  });

  it("uploads under section blocks when the markdown block is refused, and names a refusal it can be sure of", async () => {
    const { ask, api, nextTurn } = setup();
    await known(ask, nextTurn);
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

  it("keeps an upload's draft when its file is gone at confirm", async () => {
    const { ask, api, nextTurn } = setup();
    const path = join(mkdtempSync(join(tmpdir(), "su-")), "r.md");
    writeFileSync(path, "x");
    const draft = (await ask({ op: "upload", channel: "C1", path })) as { draft: string };
    rmSync(path);
    nextTurn();
    await expect(ask({ op: "confirm", id: draft.draft })).rejects.toThrow("path: ENOENT");
    writeFileSync(path, "y");
    expect(await ask({ op: "confirm", id: draft.draft })).toMatchObject({ file: "F1" });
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

  it("knows a person by both the id the send named and the DM Slack opened", async () => {
    const { ask, api, nextTurn } = setup();
    const draft = (await ask({ op: "post", channel: "UALICE", text: "hi" })) as { draft: string; to: string };
    expect(draft.to).toBe("a direct message to Alice (UALICE)");
    nextTurn();
    expect(await ask({ op: "confirm", id: draft.draft })).toEqual({ channel: "DALICE", ts: "100.000001" });
    expect(await ask({ op: "post", channel: "UALICE", text: "a" })).toEqual({ channel: "DALICE", ts: "100.000002" });
    expect(await ask({ op: "post", channel: "DALICE", text: "b" })).toEqual({ channel: "DALICE", ts: "100.000003" });
    expect(api.posts).toHaveLength(3);
    const dm = (await ask({ op: "post", channel: "DOTHER", text: "c" })) as { to: string };
    expect(dm.to).toBe("a direct message to Alice (UALICE)");
  });

  it("refuses an unknown or expired draft", async () => {
    const { ask, clock, nextTurn } = setup();
    await expect(ask({ op: "confirm", id: "nope" })).rejects.toThrow("draft nope: unknown or expired — post again");
    const draft = (await ask({ op: "post", channel: "C1", text: "x" })) as { draft: string };
    clock.now += 25 * 60 * 60 * 1000;
    nextTurn();
    await expect(ask({ op: "confirm", id: draft.draft })).rejects.toThrow("unknown or expired");
  });

  it("confirms a draft only in the session that made it, and never in one with no turn", async () => {
    const { ask, api, nextTurn, user } = setup();
    const draft = (await ask({ op: "post", channel: "C1", text: "x" })) as { draft: string };
    // A worker launched by the drafting turn: its turn began after the draft, with no click in between.
    nextTurn();
    await expect(user.handle({ op: "confirm", id: draft.draft }, "worker")).rejects.toThrow(`draft ${draft.draft}: unknown or expired — post again`);
    expect(api.posts).toEqual([]);
    expect(await ask({ op: "confirm", id: draft.draft })).toMatchObject({ channel: "C1" });

    const idle = setup();
    const held = (await idle.ask({ op: "post", channel: "C1", text: "x" })) as { draft: string };
    idle.clock.now += 60_000;
    await expect(idle.ask({ op: "confirm", id: held.draft })).rejects.toThrow("confirm in the turn after the user's click");
    expect(idle.api.posts).toEqual([]);
  });

  it("falls back to mrkdwn sections under the same footer when the markdown block is refused", async () => {
    const { ask, api, nextTurn } = setup();
    api.refuseMarkdown = true;
    await known(ask, nextTurn);
    await ask({ op: "post", channel: "C1", text: "**bold** <tag>" });
    expect(api.posts.at(-1)).toEqual({
      channel: "C1",
      text: "**bold** <tag>",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "*bold* &lt;tag&gt;" } }, FOOTER],
    });
  });

  it("edits only what it sent as the user, re-signed; anything else is the bot's", async () => {
    const { ask, api, nextTurn } = setup();
    await known(ask, nextTurn);
    expect(await ask({ op: "edit", channel: "C1", ts: "100.000001", text: "fixed" })).toEqual({ channel: "C1", ts: "100.000001" });
    expect(api.updates).toEqual([{ channel: "C1", ts: "100.000001", text: "fixed", blocks: [{ type: "markdown", text: "fixed" }, FOOTER] }]);
    await expect(ask({ op: "edit", channel: "C1", ts: "5.5", text: "x" })).rejects.toThrow(`C1 5.5: ${NOT_SENT_AS_USER}`);
    await expect(ask({ op: "delete", channel: "C9", ts: "100.000001" })).rejects.toThrow(NOT_SENT_AS_USER);
  });

  it("drafts every delete, naming the message, and deletes only on a later turn's confirm", async () => {
    const { ask, api, nextTurn } = setup();
    await known(ask, nextTurn);
    const draft = (await ask({ op: "delete", channel: "C1", ts: "100.000001" })) as { draft: string; to: string };
    expect(draft.to).toBe("the message https://x.slack.com/archives/C1/p1 in #general (C1)");
    expect(api.deletes).toEqual([]);
    await expect(ask({ op: "confirm", id: draft.draft })).rejects.toThrow("confirm in the turn after");
    nextTurn();
    expect(await ask({ op: "confirm", id: draft.draft })).toEqual({ channel: "C1", ts: "100.000001", deleted: true });
    expect(api.deletes).toEqual(["C1 100.000001"]);
  });

  it("answers outcome unknown for a send Slack did not answer, and never sends it again", async () => {
    const { ask, api, nextTurn } = setup();
    await known(ask, nextTurn);
    api.failNext = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    await expect(ask({ op: "post", channel: "C1", text: "x" })).rejects.toThrow("outcome unknown — check the channel before sending again");
    expect(api.posts).toHaveLength(1);
    api.failNext = new Error("slack chat.postMessage: channel_not_found");
    await expect(ask({ op: "post", channel: "C1", text: "x" })).rejects.toThrow("slack chat.postMessage: channel_not_found");
  });

  it("refuses to send unsigned before the bot is known, and says that rather than outcome unknown", async () => {
    const { ask, api, config, nextTurn } = setup();
    await known(ask, nextTurn);
    config.botId = "";
    const why = "no bot user id yet — the Slack adapter has not connected once";
    await expect(ask({ op: "post", channel: "C1", text: "x" })).rejects.toThrow(why);
    await expect(ask({ op: "edit", channel: "C1", ts: "100.000001", text: "x" })).rejects.toThrow(why);
    expect(api.posts).toHaveLength(1);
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
    const { ask, nextTurn, tokens } = setup();
    const answers = [await ask({ op: "whoami" }), await ask({ op: "call", method: "auth.test" }), await ask({ op: "post", channel: "C1", text: "x" })];
    nextTurn();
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

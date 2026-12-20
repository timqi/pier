import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { Server as NetServer, type AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../log.js";
import { Relay } from "./relay.js";
import type { ProviderAuthType, RegistryModel, WebContext } from "./types.js";

const KEY = "sk-real-secret-key";

interface Seen { method: string; url: string; headers: IncomingHttpHeaders; body: string }

/** A fake upstream: records what arrived, answers per test. */
async function upstream(answer: (req: IncomingMessage, res: import("node:http").ServerResponse, seen: Seen) => void): Promise<{ url: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const one = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() };
      seen.push(one);
      answer(req, res, one);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function relay(baseUrl: string, stored: ProviderAuthType | undefined = "api_key", { apiKey = KEY, more = [] }: { apiKey?: string; more?: RegistryModel[] } = {}): { relay: Relay; lines: string[] } {
  const lines: string[] = [];
  const capture = (message: string, cause?: unknown): void => void lines.push(cause === undefined ? message : `${message} ${String(cause)}`);
  const log: Logger = { debug: capture, info: capture, warn: capture, error: capture };
  const model: RegistryModel = { id: "m1", provider: "acme", api: "anthropic-messages", baseUrl, headers: { "x-model-header": "m" } };
  const context: WebContext = {
    modelRegistry: {
      getAll: () => [model, ...more],
      hasConfiguredAuth: () => true,
      getApiKeyAndHeaders: () => Promise.resolve({ ok: true, apiKey, headers: { "x-provider": "p" } }),
    },
  };
  const r = new Relay({ auth: { webContext: () => Promise.resolve(context) }, storedAuth: () => Promise.resolve(stored), log });
  cleanups.push(() => r.close());
  return { relay: r, lines };
}

/** A raw client request, so the test sees the response as it streams. */
function send(url: string, opts: { method?: string; path: string; headers: Record<string, string>; body?: string }): Promise<IncomingMessage> & { abort(): void } {
  const u = new URL(url);
  let req!: import("node:http").ClientRequest;
  const done = new Promise<IncomingMessage>((resolve, reject) => {
    req = request({ host: u.hostname, port: u.port, method: opts.method ?? "POST", path: opts.path, headers: opts.headers }, resolve);
    req.on("error", reject);
    req.end(opts.body);
  });
  return Object.assign(done, { abort: () => req.destroy() });
}

const text = async (res: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of res) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString();
};

describe("relay", () => {
  it("swaps the token for the key in the scheme the provider's API takes, path and query as sent", async () => {
    const up = await upstream((_req, res) => res.end("ok"));
    const { relay: r, lines } = relay(`${up.url}/api/`, "api_key", { more: [{ id: "m2", provider: "acme", api: "openai-responses", baseUrl: `${up.url}/api/` }] });
    const { token, url } = await r.mint("acme");
    const body = JSON.stringify({ model: "claude-x", messages: [] });

    // Claude Code presents its token as Bearer; an Anthropic key goes on as x-api-key all the same.
    const viaKey = await send(url, { path: "/v1/messages?beta=true", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "keep-alive, x-drop", "x-drop": "1", "anthropic-version": "2023-06-01" }, body });
    expect(viaKey.statusCode).toBe(200);
    expect(await text(viaKey)).toBe("ok");
    const viaBearer = await send(url, { path: "/responses", headers: { "x-api-key": token, originator: "codex" }, body: JSON.stringify({ model: "m2" }) });
    expect(await text(viaBearer)).toBe("ok");

    const [first, second] = up.seen;
    expect(first).toMatchObject({ method: "POST", url: "/api/v1/messages?beta=true", body });
    expect(first!.headers).toMatchObject({ "x-api-key": KEY, "x-provider": "p", "x-model-header": "m", "anthropic-version": "2023-06-01" });
    expect(first!.headers.authorization).toBeUndefined();
    expect(first!.headers["x-drop"]).toBeUndefined();
    expect(first!.headers.host).toBe(new URL(up.url).host);
    expect(second).toMatchObject({ url: "/api/responses" });
    expect(second!.headers).toMatchObject({ authorization: `Bearer ${KEY}`, originator: "codex" });
    expect(second!.headers["x-api-key"]).toBeUndefined();

    expect(lines).toEqual([
      expect.stringMatching(/^POST \/v1\/messages claude-x 200 \d+ms$/),
      expect.stringMatching(/^POST \/responses m2 200 \d+ms$/),
    ]);
  });

  it("forwards a body the size of a 1M-token request unchanged", async () => {
    const up = await upstream((_req, res) => res.end("ok"));
    const { relay: r, lines } = relay(up.url);
    const { token, url } = await r.mint("acme");
    const body = JSON.stringify({ model: "big", messages: [{ role: "user", content: "x".repeat(8 * 1024 * 1024) }] });
    expect(await text(await send(url, { path: "/v1/messages", headers: { "x-api-key": token, "content-length": String(body.length) }, body }))).toBe("ok");
    expect(up.seen[0]!.body).toBe(body);
    expect(lines[0]).toMatch(/^POST \/v1\/messages big 200/);
  });

  it("passes a compressed answer on as the decoded bytes fetch read, without the stale encoding", async () => {
    const up = await upstream((_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip", "content-type": "application/json" });
      res.end(gzipSync('{"ok":true}'));
    });
    const { relay: r } = relay(up.url);
    const { token, url } = await r.mint("acme");
    const res = await send(url, { path: "/v1/messages", headers: { "x-api-key": token, "accept-encoding": "gzip" }, body: "{}" });
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(await text(res)).toBe('{"ok":true}');
  });

  it("answers 401 to anything without a live token, and forwards nothing", async () => {
    const up = await upstream((_req, res) => res.end("ok"));
    const { relay: r } = relay(up.url);
    const { token, url } = await r.mint("acme");
    expect((await send(url, { path: "/v1/messages", headers: {} })).statusCode).toBe(401);
    expect((await send(url, { path: "/v1/messages", headers: { "x-api-key": "pier-guess" } })).statusCode).toBe(401);
    r.revoke(token);
    const revoked = await send(url, { path: "/v1/messages", headers: { authorization: `Bearer ${token}` } });
    expect(revoked.statusCode).toBe(401);
    expect(JSON.parse(await text(revoked))).toMatchObject({ error: { type: "authentication_error" } });
    expect(up.seen).toEqual([]);
  });

  it("answers 400 to an absolute-form target, which would carry the key to another host", async () => {
    const up = await upstream((_req, res) => res.end("ok"));
    const { relay: r, lines } = relay(up.url);
    const { token, url } = await r.mint("acme");
    const res = await send(url, { path: "pany://x/v1/messages", headers: { "x-api-key": token }, body: "{}" });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(await text(res))).toMatchObject({ error: { message: "relay: the request target must be a path" } });
    expect(up.seen).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^POST pany:\/\/x\/v1\/messages - 400 \d+ms$/)]);
  });

  it("streams: the first chunk arrives before upstream ends", async () => {
    let finish!: () => void;
    const up = await upstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: one\n\n");
      finish = () => res.end("event: two\n\n");
    });
    const { relay: r } = relay(up.url);
    const { token, url } = await r.mint("acme");
    const res = await send(url, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" });
    expect(res.headers["content-type"]).toBe("text/event-stream");
    const first = await new Promise<string>((resolve) => res.once("data", (c: Buffer) => resolve(c.toString())));
    expect(first).toBe("event: one\n\n");
    finish();
    expect(await text(res)).toBe("event: two\n\n");
  });

  it("aborts upstream when the client goes away", async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => (upstreamClosed = resolve));
    const up = await upstream((_req, res) => {
      res.writeHead(200);
      res.write("partial");
      res.on("close", upstreamClosed);
    });
    const { relay: r, lines } = relay(up.url);
    const { token, url } = await r.mint("acme");
    const pending = send(url, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" });
    const res = await pending;
    await new Promise((resolve) => res.once("data", resolve));
    pending.abort();
    await closed;
    await expect.poll(() => lines).toEqual([expect.stringMatching(/ aborted \d+ms$/)]);
  });

  it("answers 502 when upstream is down", async () => {
    const up = await upstream((_req, res) => res.end());
    const deadUrl = up.url;
    await new Promise<void>((resolve) => up.server.close(() => resolve()));
    const { relay: r, lines } = relay(deadUrl);
    const { token, url } = await r.mint("acme");
    const res = await send(url, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{\"model\":\"m1\"}" });
    expect(res.statusCode).toBe(502);
    expect(JSON.parse(await text(res))).toMatchObject({ error: { message: expect.stringContaining("ECONNREFUSED") } });
    expect(lines.at(-1)).toMatch(/^POST \/v1\/messages m1 502 \d+ms$/);
  });

  it("closes the connection after a 502, so an unread body cannot stall the next request", async () => {
    const up = await upstream((_req, res) => res.end());
    const deadUrl = up.url;
    await new Promise<void>((resolve) => up.server.close(() => resolve()));
    const { relay: r } = relay(deadUrl);
    const { token, url } = await r.mint("acme");
    const res = await send(url, { path: "/v1/messages", headers: { "x-api-key": token }, body: JSON.stringify({ model: "m1", pad: "x".repeat(500_000) }) });
    expect(res.statusCode).toBe(502);
    expect(res.headers.connection).toBe("close");
  });

  it("never writes the key, the token or a body to its log", async () => {
    const up = await upstream((_req, res) => { res.writeHead(500); res.end(`{"echo":"${KEY}"}`); });
    const { relay: r, lines } = relay(up.url);
    const { token, url } = await r.mint("acme");
    await text(await send(url, { path: "/v1/messages?k=v", headers: { "x-api-key": token }, body: JSON.stringify({ model: "m1", secret: "body-text" }) }));
    expect(lines).toHaveLength(1);
    for (const secret of [KEY, token, "body-text", "k=v"]) expect(lines.join("\n")).not.toContain(secret);
  });

  it("goes to the baseUrl and headers of the model the request names, else the provider's first", async () => {
    const first = await upstream((_req, res) => res.end("first"));
    const second = await upstream((_req, res) => res.end("second"));
    const { relay: r, lines } = relay(first.url, "api_key", { more: [{ id: "m2", provider: "acme", api: "anthropic-messages", baseUrl: second.url, headers: { "x-model-header": "two" } }] });
    const { token, url } = await r.mint("acme");
    const ask = async (model: string) => text(await send(url, { path: "/v1/messages", headers: { "x-api-key": token }, body: JSON.stringify({ model, messages: [] }) }));
    expect(await ask("m2")).toBe("second");
    expect(second.seen[0]!.headers["x-model-header"]).toBe("two");
    expect(await ask("unknown")).toBe("first");
    expect(lines).toEqual([expect.stringMatching(/ m2 200 /), expect.stringMatching(/ unknown 200 /)]);
  });

  it("passes each Set-Cookie on once", async () => {
    const up = await upstream((_req, res) => { res.setHeader("set-cookie", ["a=1", "b=2"]); res.end("ok"); });
    const { relay: r } = relay(up.url);
    const { token, url } = await r.mint("acme");
    const res = await send(url, { path: "/v1/messages", headers: { "x-api-key": token }, body: "{}" });
    expect(res.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
  });

  it("answers 502 to a request it cannot build, logging the status line only", async () => {
    const up = await upstream((_req, res) => res.end("ok"));
    const { relay: r, lines } = relay(up.url, "api_key", { apiKey: `${KEY}\nbad` });
    const { token, url } = await r.mint("acme");
    const res = await send(url, { path: "/v1/messages", headers: { "x-api-key": token }, body: JSON.stringify({ model: "m1" }) });
    expect(res.statusCode).toBe(502);
    expect(await text(res)).not.toContain(KEY);
    expect(up.seen).toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^POST \/v1\/messages m1 502 \d+ms$/)]);
  });

  it("does not keep a failed listen: the next mint listens again", async () => {
    const { relay: r } = relay("http://127.0.0.1:1");
    vi.spyOn(NetServer.prototype, "listen").mockImplementationOnce(function (this: NetServer) {
      process.nextTick(() => this.emit("error", new Error("listen EADDRINUSE")));
      return this;
    });
    await expect(r.mint("acme")).rejects.toThrow("EADDRINUSE");
    await expect(r.mint("acme")).resolves.toMatchObject({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+/) });
  });

  it("refuses an OAuth-stored provider at mint", async () => {
    const { relay: r } = relay("http://127.0.0.1:1", "oauth");
    await expect(r.mint("acme")).rejects.toThrow(/provider acme is an OAuth login/);
  });
});

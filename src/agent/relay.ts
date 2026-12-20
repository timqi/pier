// Pier as a runtime's model provider: a loopback pass-through that takes a token
// minted for one runtime process and forwards the request with that provider's
// real credentials, so no key reaches Claude Code or Codex. Bytes in, bytes
// out (docs/plans/43-runtime-swap.md §Reusing Pier's provider information).

import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { logger, type Logger } from "../log.js";
import type { ProviderAuthType, RegistryModel, WebAuth } from "./types.js";

/** RFC 9110 §7.6.1, plus what fetch refuses to send (`expect`, `host`). */
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "expect", "host",
]);

/** How far into a body `model` is looked for: both runtimes put it before the messages. */
const MODEL_SNIFF_BYTES = 64 * 1024;

export interface RelayDeps {
  /** The registry `pier web` asks: per request, so a key rotated in the Console holds from the next one. */
  auth: WebAuth;
  /** How a provider's credential is stored; an OAuth login is refused at mint. */
  storedAuth(provider: string): Promise<ProviderAuthType | undefined>;
  log?: Logger;
}

export class Relay {
  private readonly tokens = new Map<string, string>();
  private readonly log: Logger;
  private server?: Promise<{ server: Server; url: string }>;

  constructor(private readonly deps: RelayDeps) {
    this.log = deps.log ?? logger("relay");
  }

  /** A token for one runtime process, naming the provider it may reach; `url` is the bare loopback origin. */
  async mint(provider: string): Promise<{ token: string; url: string }> {
    if (await this.deps.storedAuth(provider) === "oauth") {
      throw new Error(`provider ${provider} is an OAuth login, which Claude Code and Codex do not use in this build:` +
        " whether its upstream accepts that token from another client is unprobed");
    }
    const { url } = await this.listen();
    const token = `pier-${randomBytes(32).toString("base64url")}`;
    this.tokens.set(token, provider);
    return { token, url };
  }

  /** The runtime process ended: its token dies with it. */
  revoke(token: string): void {
    this.tokens.delete(token);
  }

  async close(): Promise<void> {
    const listening = await this.server?.catch(() => undefined);
    this.tokens.clear();
    if (!listening) return;
    listening.server.closeAllConnections();
    await new Promise<void>((resolve) => listening.server.close(() => resolve()));
  }

  /** A failed listen is not kept: the next mint tries again, and close has nothing to close. */
  private listen(): Promise<{ server: Server; url: string }> {
    if (this.server) return this.server;
    const listening = new Promise<{ server: Server; url: string }>((resolve, reject) => {
      const server = createServer((req, res) => void this.forward(req, res));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      });
    });
    this.server = listening;
    listening.catch(() => { if (this.server === listening) this.server = undefined; });
    return listening;
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const method = req.method ?? "GET";
    const path = (req.url ?? "/").split("?")[0]!;
    const seen: { model?: string } = {};
    const done = (status: number | string): void =>
      this.log.info(`${method} ${path} ${seen.model ?? "-"} ${status} ${Date.now() - started}ms`);
    try {
      await this.pass(req, res, method, seen, done);
    } catch {
      // A thrown message can quote a header value, the key's included: the status line is all that is logged.
      if (res.headersSent) res.destroy();
      else reply(res, 502, "relay: the request could not be forwarded", true);
      done(502);
    }
  }

  private async pass(req: IncomingMessage, res: ServerResponse, method: string, seen: { model?: string }, done: (status: number | string) => void): Promise<void> {
    const pathAndQuery = req.url ?? "/";
    const path = pathAndQuery.split("?")[0]!;
    const presented = presentedToken(req.headers);
    const provider = presented && this.tokens.get(presented.token);
    if (!presented || !provider) {
      req.resume();
      reply(res, 401, "relay: unknown token");
      return done(401);
    }

    // An absolute-form target (`pany://x/…`) appended to a bare origin would
    // move the host (`.com` → `.company`) and the real key with it.
    if (!pathAndQuery.startsWith("/")) {
      req.resume();
      reply(res, 400, "relay: the request target must be a path");
      return done(400);
    }

    // The model names the provider's per-model baseUrl and headers, so the
    // body's head is read before the target is; its bytes go on as they came.
    const hasBody = method !== "GET" && method !== "HEAD";
    const chunks = (req as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
    const head: Buffer[] = [];
    let sniffed = "";
    while (hasBody && seen.model === undefined && sniffed.length < MODEL_SNIFF_BYTES) {
      const next = await chunks.next();
      if (next.done) break;
      head.push(next.value);
      sniffed += next.value.toString("latin1");
      seen.model = /"model"\s*:\s*"([^"\\]{1,200})"/.exec(sniffed)?.[1];
    }
    async function* body(): AsyncGenerator<Buffer> {
      yield* head;
      for (let next = await chunks.next(); !next.done; next = await chunks.next()) yield next.value;
    }
    const refuse = (status: number, message: string): void => {
      void (async () => {
        for await (const _ of body()) { /* drained, so the connection can carry the next request */ }
      })().catch((err: unknown) => this.log.debug(`${method} ${path}: refused body not drained: ${causeOf(err)}`));
      reply(res, status, message);
      done(status);
    };

    const upstream = await this.target(provider, seen.model);
    if ("error" in upstream) return refuse(502, `relay: ${upstream.error}`);
    const target = upstream.baseUrl.replace(/\/+$/, "") + pathAndQuery;
    if (!sameOrigin(target, upstream.baseUrl)) return refuse(400, "relay: the request target leaves the provider's origin");

    const headers = new Headers();
    for (const [name, value] of forwardable(req.headers)) headers.append(name, value);
    headers.delete("x-api-key");
    headers.delete("authorization");
    for (const [name, value] of Object.entries(upstream.headers)) headers.set(name, value);
    // The provider's wire API picks the scheme, as Pi's clients do: Claude Code
    // presents its token as Bearer, and an Anthropic API key is taken only as x-api-key.
    if (upstream.apiKey !== undefined && !headers.has("x-api-key") && !headers.has("authorization")) {
      if (upstream.api === "anthropic-messages" && !upstream.apiKey.startsWith("sk-ant-oat")) headers.set("x-api-key", upstream.apiKey);
      else headers.set("authorization", `Bearer ${upstream.apiKey}`);
    }

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });

    let response: Response;
    try {
      response = await fetch(target, {
        method,
        headers,
        signal: abort.signal,
        redirect: "manual",
        ...(hasBody ? { body: Readable.from(body()) as unknown as ReadableStream<Uint8Array>, duplex: "half" } : {}),
      } as RequestInit);
    } catch (err) {
      if (abort.signal.aborted) return done("aborted");
      // An upstream that answers early and closes mid-body (a 413) lands here as
      // EPIPE: fetch hands back no response once the send broke.
      this.log.warn(`${method} ${path}: upstream unreachable: ${causeOf(err)}`);
      reply(res, 502, `relay: upstream unreachable: ${causeOf(err)}`, true);
      return done(502);
    }

    const out: Record<string, string[]> = {};
    // Set-Cookie comes one value per call, never joined.
    response.headers.forEach((value, name) => {
      // fetch decodes the body, so the encoding and length it arrived with are no longer true.
      if (HOP_BY_HOP.has(name) || name === "content-encoding" || name === "content-length") return;
      (out[name] ??= []).push(value);
    });
    res.writeHead(response.status, out);
    res.flushHeaders();
    if (!response.body) {
      res.end();
      return done(response.status);
    }
    try {
      await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res);
      done(response.status);
    } catch (err) {
      if (abort.signal.aborted) return done("aborted");
      this.log.warn(`${method} ${path}: upstream stream broke: ${causeOf(err)}`);
      res.destroy();
      done(`${response.status} broken`);
    }
  }

  /** The model the request names, else the provider's first: a provider may
   *  give one model its own baseUrl or headers. */
  private async target(provider: string, requested: string | undefined): Promise<{ api: string; baseUrl: string; apiKey?: string; headers: Record<string, string> } | { error: string }> {
    try {
      const { modelRegistry } = await this.deps.auth.webContext();
      const models = modelRegistry.getAll().filter((m) => m.provider === provider);
      const model: RegistryModel | undefined = models.find((m) => m.id === requested) ?? models[0];
      if (!model) return { error: `provider ${provider} has no model in the catalog` };
      const auth = await modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) return { error: auth.error };
      const baseUrl = auth.baseUrl ?? model.baseUrl;
      if (!baseUrl) return { error: `provider ${provider} has no baseUrl` };
      return { api: model.api, baseUrl, ...(auth.apiKey !== undefined ? { apiKey: auth.apiKey } : {}), headers: { ...stringHeaders(model.headers), ...stringHeaders(auth.headers) } };
    } catch (err) {
      return { error: causeOf(err) };
    }
  }
}

function presentedToken(headers: IncomingHttpHeaders): { token: string } | undefined {
  const key = headers["x-api-key"];
  if (typeof key === "string" && key) return { token: key };
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? "");
  return bearer ? { token: bearer[1]! } : undefined;
}

/** The client's headers minus hop-by-hop ones, those its `Connection` names included. */
function* forwardable(headers: IncomingHttpHeaders): Generator<[string, string]> {
  const named = new Set(String(headers.connection ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean));
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || named.has(name)) continue;
    for (const one of Array.isArray(value) ? value : [value]) yield [name, one];
  }
}

function sameOrigin(url: string, base: string): boolean {
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false; // an unparsable URL has no origin to match
  }
}

const stringHeaders = (value: unknown): Record<string, string> =>
  value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"))
    : {};

/** fetch's own message is "fetch failed"; the socket's code is the useful part. */
function causeOf(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  if (cause instanceof Error) return (cause as NodeJS.ErrnoException).code ?? cause.message;
  return String(cause);
}

/** Both runtimes' SDKs read `error.message` from this shape. `close` when the
 *  request body may be left unread: the socket cannot carry another request past it. */
function reply(res: ServerResponse, status: number, message: string, close = false): void {
  res.writeHead(status, { "content-type": "application/json", ...(close ? { connection: "close" } : {}) });
  res.end(JSON.stringify({ type: "error", error: { type: status === 401 ? "authentication_error" : "api_error", message } }));
}

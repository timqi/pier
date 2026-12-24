// Settings → Bots: the two lists, and a row's rename, appearance, charter, archive and link to its history.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChainInfo } from "../types.js";
import { button, fake, type FakeElement, installPage, labelled } from "./dom.testkit.js";

// The sanitizer wants a real DOM.
vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));
const api = vi.hoisted(() => ({ sendJson: vi.fn<(url: string, body: unknown, method?: string) => Promise<Response>>() }));
vi.mock("./api.js", async (actual) => ({ ...(await actual<typeof import("./api.js")>()), ...api }));
const menu = vi.hoisted(() => ({ openPanel: vi.fn((_anchor: unknown, content: HTMLElement, _title?: string) => content), closeMenu: vi.fn() }));
vi.mock("./menu.js", async (actual) => ({ ...(await actual<typeof import("./menu.js")>()), ...menu }));
const charter = vi.hoisted(() => ({ openCharter: vi.fn() }));
vi.mock("./charter.js", () => charter);

const bot = (id: string, over: Partial<ChainInfo> = {}): ChainInfo =>
  ({ id, name: id, createdAt: 1, unread: false, waiting: 0, accent: "indigo", ...over });
const confirm = vi.fn(() => true);
const go = vi.fn();
let list: ChainInfo[] | null;
let chains: typeof import("./chains.js");
let pane: FakeElement;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  installPage();
  vi.stubGlobal("window", { confirm, addEventListener: vi.fn(), matchMedia: () => ({ matches: true, addEventListener: vi.fn() }) });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  list = [bot("main"), bot("ops"), bot("old", { archivedAt: 3 })];
  chains = await import("./chains.js");
  chains.initChains({
    list: () => list && { chains: list, accents: { indigo: "#0066df" } }, current: () => "main", go, refresh: vi.fn(),
    anchor: () => document.querySelector("#chat-title")!, docked: vi.fn(), running: () => false, shown: vi.fn(),
  });
  const made = (await import("./bots.js")).createBotsPane();
  document.body.append(made.el);
  made.show();
  pane = fake(made.el);
});
afterEach(() => vi.unstubAllGlobals());

const settled = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const lists = () => pane.querySelectorAll("ul").map((ul) => ul.querySelectorAll(".bot-row").map((r) => r.querySelector("a")!.getAttribute("aria-label")));
const at = (label: string) => labelled(pane, label)!;
const alerts = () => pane.querySelectorAll("[role=alert]").map((p) => p.textContent).join("");
const type = (value: string, key: string) => {
  const field = pane.querySelector("input")!;
  field.value = value;
  field.onkeydown?.({ key, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn() });
};

it("lists every bot, the archived apart, each opening its conversation", () => {
  expect(lists()).toEqual([["Open main", "Open ops"], ["Open old"]]);
  expect((at("Open old") as unknown as HTMLAnchorElement).href).toBe("#/chain/old");
  expect(button(pane, "Unarchive")!.getAttribute("aria-label")).toBe("Unarchive old");
  list = [bot("main")];
  chains.renderChains();
  expect(pane.textContent).toContain("No archived bots.");
  list = null;
  chains.renderChains();
  expect(pane.textContent).toContain("Loading the bots…");
});

it("renames in the row, a refusal said there with the text kept, a list read leaving the field alone", async () => {
  at("Rename ops").click();
  const field = pane.querySelector("input")!;
  expect(document.activeElement).toBe(field);
  api.sendJson.mockResolvedValueOnce(Response.json({ error: 'chain: "main" exists' }, { status: 409 }));
  type("main", "Enter");
  await settled();
  expect(alerts()).toBe('"main" exists');
  chains.renderChains();
  expect(pane.querySelector("input")).toBe(field);
  expect([field.value, document.activeElement]).toEqual(["main", field]);
  api.sendJson.mockResolvedValueOnce(Response.json({}));
  type("deploys", "Enter");
  await settled();
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/ops", { name: "deploys" }, "PATCH");
  expect([pane.querySelector("input"), alerts()]).toEqual([null, ""]);
  at("Rename main").click();
  type("x", "Escape");
  expect(pane.querySelector("input")).toBeNull();
  expect(document.activeElement).toBe(at("Rename main"));
  expect(api.sendJson).toHaveBeenCalledTimes(2);
});

it("says a refusal in bots, a name holding the word chain untouched", async () => {
  for (const [error, said] of [
    ['chain: "chain: is the only active chain" exists', '"chain: is the only active chain" exists'],
    ['chain: "new" is a /chain verb — pick another name', '"new" is a reserved word — pick another name'],
    ["chain: no chain c9", "no bot c9"],
  ]) {
    api.sendJson.mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
    expect(await chains.renameChain("ops", "x")).toBe(said);
  }
});

it("opens Appearance on its button and the charter, for an archived bot too", () => {
  at("Appearance of old").click();
  expect(menu.openPanel).toHaveBeenLastCalledWith(at("Appearance of old"), expect.anything(), "Appearance");
  at("Charter of old").click();
  expect(charter.openCharter).toHaveBeenCalledWith(list![2]);
});

it("archives after the open count's confirm without leaving Settings, and unarchives, a refusal said in the row", async () => {
  api.sendJson
    .mockResolvedValueOnce(Response.json({ error: "chain: main has 1 open", open: 1 }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({}));
  at("Archive main").focus();
  at("Archive main").click();
  await settled();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("1 open item;"));
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/main", { archived: true, force: true }, "PATCH");
  expect(go).not.toHaveBeenCalled();
  // The re-read list moves the row, the focus with it.
  list = [bot("ops"), bot("main", { archivedAt: 9 }), bot("old", { archivedAt: 3 })];
  chains.renderChains();
  expect(lists()).toEqual([["Open ops"], ["Open main", "Open old"]]);
  expect(document.activeElement).toBe(at("Unarchive main"));

  api.sendJson.mockResolvedValueOnce(Response.json({ error: "chain: ops is the only active chain" }, { status: 400 }));
  at("Archive ops").click();
  await settled();
  expect(alerts()).toBe("ops is the only active bot");
  api.sendJson.mockResolvedValueOnce(Response.json({}));
  at("Unarchive old").click();
  await settled();
  expect(api.sendJson).toHaveBeenLastCalledWith("/api/chains/old", { archived: false }, "PATCH");
});

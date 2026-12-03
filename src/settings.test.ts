import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "./db.js";
import {
  ACCENTS,
  normalizeAccent,
  parseModelMenu,
  normalizePublicUrl,
  SettingsStore,
} from "./settings.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("./log.js", () => ({ logger: () => log }));

const EMPTY = {
  publicUrl: "",
  modelMenu: [],
  autoUpdate: false,
  skillsOff: [],
  tools: [],
  customTools: [],
  accent: "",
  voice: "doubao",
};

const dbPath = (): string => join(mkdtempSync(join(tmpdir(), "pier-settings-")), "pier.db");

describe("normalizePublicUrl", () => {
  it("accepts what a link can be built from, and strips what it cannot carry", () => {
    expect(normalizePublicUrl("https://pier.example.com/")).toBe("https://pier.example.com");
    expect(normalizePublicUrl("  pier.example.com  ")).toBe("https://pier.example.com");
    expect(normalizePublicUrl("http://192.168.1.5:3141")).toBe("http://192.168.1.5:3141");
    expect(normalizePublicUrl("https://example.com/pier//")).toBe("https://example.com/pier");
    expect(normalizePublicUrl("")).toBe("");
  });

  it("rejects rather than repairs anything that would produce a dead link", () => {
    for (const bad of ["ftp://example.com", "https://example.com/?a=1", "https://e.com/#x", "https://u:p@e.com", "not a url"]) {
      expect(normalizePublicUrl(bad)).toBeNull();
    }
  });
});

describe("normalizeAccent", () => {
  it("stores a preset name, and nothing for the default", () => {
    for (const name of Object.keys(ACCENTS).filter((n) => n !== "indigo")) expect(normalizeAccent(name)).toBe(name);
    expect(normalizeAccent(" teal ")).toBe("teal");
    expect(normalizeAccent("")).toBe("");
    expect(normalizeAccent("indigo")).toBe("");
  });

  it("rejects anything the stylesheet has no ramp for", () => {
    for (const bad of ["#0066df", "Teal", "blue", "toString"]) expect(normalizeAccent(bad)).toBeNull();
  });

  it("names a 600 step the stylesheet's ramps are authored from", () => {
    for (const hex of Object.values(ACCENTS)) expect(hex).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("has a light and a dark ramp in style.css for every preset", () => {
    const css = readFileSync(new URL("./web/ui/style.css", import.meta.url), "utf8");
    // Scoped to any element, not only <html>: a bot's slot wears its own (chains.ts).
    for (const name of Object.keys(ACCENTS).filter((n) => n !== "indigo")) {
      expect(css).toContain(`\n[data-accent="${name}"] {`);
      expect(css).toContain(`html[data-theme="dark"][data-accent="${name}"], html[data-theme="dark"] [data-accent="${name}"] {`);
    }
    expect(css).toContain('html, [data-accent="indigo"] {');
    expect(css).toContain('html[data-theme="dark"], html[data-theme="dark"] [data-accent="indigo"] {');
  });
});

describe("SettingsStore", () => {
  it("starts empty, persists a write, and reads it back on restart", () => {
    const path = dbPath();
    const db = openDb(path);
    const store = new SettingsStore(db);
    expect(store.get()).toEqual(EMPTY);
    expect(store.setPublicUrl("https://pier.example.com")).toEqual({
      ...EMPTY,
      publicUrl: "https://pier.example.com",
    });
    // A restart: the connection is gone, the row is not.
    db.close();
    const reopened = openDb(path);
    expect(new SettingsStore(reopened).get()).toEqual({
      ...EMPTY,
      publicUrl: "https://pier.example.com",
    });
    reopened.close();
  });

  it("stores the voice recognizer, and turns voice off over a value it does not know", () => {
    const db = openDb(":memory:");
    const store = new SettingsStore(db);
    expect(store.setVoice("qwen").voice).toBe("qwen");
    db.prepare("UPDATE settings SET value = 'mock' WHERE key = 'voice'").run();
    expect(store.get().voice).toBe("off");
    expect(log.warn).toHaveBeenCalledWith("settings.voice is not one of doubao, qwen, off — voice input is off");
    db.close();
  });

  it("overwrites rather than accumulating rows", () => {
    const db = openDb(":memory:");
    const store = new SettingsStore(db);
    store.setPublicUrl("https://one.example.com");
    store.setPublicUrl("https://two.example.com");
    expect(store.get().publicUrl).toBe("https://two.example.com");
    const { n } = db.prepare("SELECT count(*) AS n FROM settings").get() as { n: number };
    expect(n).toBe(1);
    db.close();
  });

  it("round-trips the model menu and ignores a corrupt row rather than crashing", () => {
    const db = openDb(":memory:");
    const store = new SettingsStore(db);
    const menu = [
      { provider: "anthropic", id: "claude-opus-4-5", thinking: "high" as const, tier: "hardest" as const },
    ];
    expect(store.setModelMenu(menu).modelMenu).toEqual(menu);
    // A note an older Pier stored loads, dropped.
    db.prepare(`UPDATE settings SET value = '[{"provider":"a","id":"x","thinking":"low","note":"cheap bulk"}]' WHERE key = 'modelMenu'`).run();
    expect(store.get().modelMenu).toEqual([{ provider: "a", id: "x", thinking: "low" }]);
    // A hand-edited row must not take get() down with it.
    db.prepare("UPDATE settings SET value = 'not json' WHERE key = 'modelMenu'").run();
    expect(store.get().modelMenu).toEqual([]);
    db.prepare("UPDATE settings SET value = '{\"provider\":1}' WHERE key = 'modelMenu'").run();
    expect(store.get().modelMenu).toEqual([]);
    db.close();
  });
});

describe("chain mode", () => {
  it("is gone: the migration deletes the switch's row and nothing reads one", () => {
    const path = dbPath();
    const before = openDb(path);
    before.exec("DROP TABLE slack_sends; ALTER TABLE chains DROP COLUMN accent; ALTER TABLE chains DROP COLUMN glyph;" +
      " INSERT INTO settings(key, value) VALUES ('chainMode', '1'); PRAGMA user_version = 42");
    before.close();
    const db = openDb(path);
    expect(db.prepare("SELECT * FROM settings WHERE key = 'chainMode'").all()).toEqual([]);
    expect(new SettingsStore(db).get()).not.toHaveProperty("chainMode");
    db.close();
  });
});

describe("managed tools", () => {
  it("round-trips the enabled set and ignores a corrupt row rather than crashing", () => {
    const db = openDb(":memory:");
    const store = new SettingsStore(db);
    expect(store.setTools(["rtk"]).tools).toEqual(["rtk"]);
    db.prepare("UPDATE settings SET value = 'not json' WHERE key = 'tools'").run();
    expect(store.get().tools).toEqual([]);
    db.close();
  });

  it("keeps a declared spec when its switch goes off — they are two decisions", () => {
    const db = openDb(":memory:");
    const store = new SettingsStore(db);
    const eza = { name: "eza", toml: `spec = "github:eza-community/eza"` };
    store.setCustomTools([eza]);
    expect(store.setTools(["eza"]).customTools).toEqual([eza]);
    expect(store.setTools([]).customTools).toEqual([eza]);
    // A hand-edited row must not take get() down with it.
    db.prepare("UPDATE settings SET value = '[{\"name\":\"eza\"}]' WHERE key = 'customTools'").run();
    expect(store.get().customTools).toEqual([]);
    db.close();
  });

  it("drops a stored tool the catalog has since bundled, and keeps the rest", () => {
    const db = openDb(":memory:");
    const store = new SettingsStore(db);
    // What happened for real: jq was declared by hand, then shipped as a
    // managed tool. The name collision made get() refuse the whole row, so
    // eza stopped applying too and nothing but a WARN said why.
    db.prepare(
      `INSERT INTO settings (key, value) VALUES ('customTools',
        '[{"name":"jq","toml":"spec = \\"github:jqlang/jq\\""},{"name":"eza","toml":"spec = \\"github:eza-community/eza\\""}]')`,
    ).run();
    expect(store.get().customTools).toEqual([{ name: "eza", toml: `spec = "github:eza-community/eza"` }]);
    // Not rewritten: a Pier that stops bundling jq finds the declaration back.
    expect(String(db.prepare("SELECT value FROM settings WHERE key = 'customTools'").get()?.value))
      .toContain("jq");
    db.close();
  });

  it("takes a name it does not know, and refuses anything that is not one", () => {
    const db = openDb(":memory:");
    const store = new SettingsStore(db);
    const stored = (raw: unknown): string[] => {
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('tools', ?)").run(JSON.stringify(raw));
      return store.get().tools;
    };
    expect(stored([" rtk ", "rtk", "future-tool"])).toEqual(["rtk", "future-tool"]);
    for (const bad of ["rtk", [42], [""], ["x".repeat(65)], Array(33).fill("a")]) {
      expect(stored(bad)).toEqual([]);
    }
    db.close();
  });
});

describe("parseModelMenu", () => {
  it("accepts entries, trims, and drops a note", () => {
    // A level is required, so an entry stored before it was — or exported by an
    // instance that predates it — keeps its pin at the shared default.
    expect(
      parseModelMenu([{ provider: " anthropic ", id: " claude-opus-4-5 ", note: "  " }]),
    ).toEqual([{ provider: "anthropic", id: "claude-opus-4-5", thinking: "medium" }]);
    expect(
      parseModelMenu([{ provider: "a", id: "x", thinking: "high", note: 7 }]),
    ).toEqual([{ provider: "a", id: "x", thinking: "high" }]);
    expect(
      parseModelMenu([{ provider: "a", id: "x", tier: "hardest" }, { provider: "a", id: "y", tier: "cheap" }]),
    ).toEqual([{ provider: "a", id: "x", thinking: "medium", tier: "hardest" }, { provider: "a", id: "y", thinking: "medium", tier: "cheap" }]);
  });

  it("keeps several pins on one tier, in order: the first is what the tier takes", () => {
    expect(
      parseModelMenu([{ provider: "a", id: "x", tier: "balanced" }, { provider: "a", id: "y", tier: "balanced" }]),
    ).toEqual([{ provider: "a", id: "x", thinking: "medium", tier: "balanced" }, { provider: "a", id: "y", thinking: "medium", tier: "balanced" }]);
  });

  it("pins one model at several levels, each on its own tier, but never the same level twice", () => {
    expect(
      parseModelMenu([{ provider: "a", id: "x", thinking: "high", tier: "balanced" }, { provider: "a", id: "x", thinking: "low", tier: "cheap" }]),
    ).toEqual([{ provider: "a", id: "x", thinking: "high", tier: "balanced" }, { provider: "a", id: "x", thinking: "low", tier: "cheap" }]);
    expect(
      parseModelMenu([{ provider: "a", id: "x", thinking: "high" }, { provider: "a", id: "y" }, { provider: "a", id: "x", thinking: "high", tier: "cheap" }]),
    ).toBe("modelMenu row 3 (a/x): already pinned at high by row 1");
    // A row with no level is the default level, so it can be the twin.
    expect(parseModelMenu([{ provider: "a", id: "x" }, { provider: "a", id: "x", thinking: "medium" }]))
      .toBe("modelMenu row 2 (a/x): already pinned at medium by row 1");
  });

  it("rejects rather than repairs anything mis-shaped, naming the row and field", () => {
    for (const [bad, error] of [
      ["not a list", "modelMenu must be a list"],
      [[{ provider: "a" }], "modelMenu row 1: provider and id must be non-empty strings"],
      [[{ provider: "a", id: "x" }, { provider: "a", id: 42 }], "modelMenu row 2: provider and id must be non-empty strings"],
      [[{ provider: "", id: "x" }], "modelMenu row 1: provider and id must be non-empty strings"],
      [[{ provider: "a", id: "x", thinking: "warp" }], "modelMenu row 1 (a/x): thinking must be one of off, minimal, low, medium, high, xhigh, max"],
      [[{ provider: "a", id: "x" }, { provider: "a", id: "y", tier: "fastest" }], "modelMenu row 2 (a/y): tier must be one of hardest, balanced, cheap, or none"],
      [Array.from({ length: 33 }, () => ({ provider: "a", id: "x" })), "modelMenu has 33 rows; at most 32"],
    ] as [unknown, string][]) {
      expect(parseModelMenu(bad)).toBe(error);
    }
  });
});

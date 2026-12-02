import { describe, expect, it } from "vitest";
import { openDb } from "../db.js";
import { ACCENTS } from "../settings.js";
import { BOT_ORDER, ChainAmbiguous, ChainArchived, ChainExists, ChainHasOpen, ChainInvalid, Chains } from "./chains.js";

function rig(open: Record<string, number> = {}) {
  // After the migration stamped Main.
  let now = Date.now() + 60_000;
  const chains = new Chains(openDb(":memory:"), (id) => open[id] ?? 0, () => ++now);
  return { chains, open };
}

describe("Chains", () => {
  it("starts with the migration's Main, active and first", () => {
    const { chains } = rig();
    expect(chains.list()).toEqual([expect.objectContaining({ id: "main", name: "Main", archivedAt: null })]);
    expect(chains.first().id).toBe("main");
    expect(chains.get("main")?.name).toBe("Main");
    expect(chains.get("nope")).toBeUndefined();
  });

  it("creates a trimmed name under a short id, unique among active chains in any case", () => {
    const { chains } = rig();
    const design = chains.create("  Design  ");
    expect(design).toEqual({ id: expect.stringMatching(/^[0-9a-f]{8}$/), name: "Design", createdAt: expect.any(Number), archivedAt: null });
    expect(() => chains.create("design")).toThrow(ChainExists);
    expect(() => chains.create("design")).toThrow('chain: "design" exists');
    expect(() => chains.create("   ")).toThrow(ChainInvalid);
    expect(() => chains.create("x".repeat(41))).toThrow("chain: name must be 1–40 characters");
    // A `/chain` verb as a name could never be switched to.
    for (const verb of ["new", "Rename", "ARCHIVE"]) expect(() => chains.create(verb)).toThrow(ChainInvalid);
    // Characters, not UTF-16 units.
    expect(chains.create("链".repeat(40)).name).toHaveLength(40);
    expect(chains.list().map((c) => c.name)).toEqual(["Main", "Design", "链".repeat(40)]);
  });

  it("renames by id, keeping its own name free to recase", () => {
    const { chains } = rig();
    const d = chains.create("Design");
    expect(chains.rename(d.id, "design").name).toBe("design");
    expect(() => chains.rename(d.id, "MAIN")).toThrow(ChainExists);
    expect(chains.get(d.id)?.name).toBe("design");
  });

  it("archives only with nothing open unless forced, never the last active chain, and lists archived last", () => {
    const { chains, open } = rig();
    const d = chains.create("Design");
    open[d.id] = 2;
    const refused = (() => { try { chains.archive(d.id); } catch (err) { return err; } })();
    expect(refused).toBeInstanceOf(ChainHasOpen);
    expect((refused as ChainHasOpen).open).toBe(2);
    expect((refused as Error).message).toBe("chain: Design has 2 open — /status first");
    expect(chains.archive(d.id, true).archivedAt).not.toBeNull();
    expect(() => chains.archive("main")).toThrow("chain: Main is the only active chain");
    const later = chains.create("Later");
    expect(chains.list().map((c) => c.id)).toEqual(["main", later.id, d.id]);
    chains.archive("main");
    expect(chains.first().id).toBe(later.id);
  });

  it("unarchives unless an active chain took its name meanwhile", () => {
    const { chains } = rig();
    const d = chains.create("Design");
    chains.archive(d.id);
    const other = chains.create("design");
    expect(() => chains.unarchive(d.id)).toThrow(ChainExists);
    chains.rename(other.id, "Other");
    expect(chains.unarchive(d.id).archivedAt).toBeNull();
  });

  it("resolves the one name holding every word in any case, an exact name first, across archived chains too", () => {
    const { chains } = rig();
    const design = chains.create("Design");
    const desktop = chains.create("Desktop");
    expect(chains.resolve("desi").id).toBe(design.id);
    expect(() => chains.resolve("des")).toThrow(ChainAmbiguous);
    expect(() => chains.resolve("des")).toThrow("/chain des matches Design, Desktop — say more");
    expect(() => chains.resolve("zzz")).toThrow('chain: no chain "zzz"');
    expect(chains.resolve("SIGN").id).toBe(design.id);
    expect(() => chains.resolve("es")).toThrow("/chain es matches Design, Desktop — say more");
    const base = chains.create("Aave on Base");
    expect(chains.resolve("base aave").id).toBe(base.id);
    expect(() => chains.resolve("aave arb")).toThrow('chain: no chain "aave arb"');
    chains.archive(base.id);
    chains.archive(desktop.id);
    expect(chains.resolve("deskt").id).toBe(desktop.id);
    const de = chains.create("De");
    expect(chains.resolve("de").id).toBe(de.id);
    // An archived chain may share an active one's name; the active one is meant.
    chains.archive(de.id);
    const again = chains.create("De");
    expect(chains.resolve("DE").id).toBe(again.id);
  });

  it("rotates an unset accent by creation from the instance's, Main its first, an archived chain still counted", () => {
    const { chains } = rig();
    const [a, b, c] = ["A", "B", "C"].map((n) => chains.create(n));
    const accents = (instance: string) => [...chains.faces(instance)].map(([id, f]) => [id, f.accent]);
    expect(accents("")).toEqual([["main", "indigo"], [a!.id, "amber"], [b!.id, "violet"], [c!.id, "emerald"]]);
    // Main follows the instance's accent; the others step on from it, wrapping.
    expect(accents("teal")).toEqual([["main", "teal"], [a!.id, "indigo"], [b!.id, "amber"], [c!.id, "violet"]]);
    // Archiving one recolours nobody, and it keeps its own.
    chains.archive(a!.id);
    expect(accents("")).toEqual([["main", "indigo"], [a!.id, "amber"], [b!.id, "violet"], [c!.id, "emerald"]]);
    expect(new Set(BOT_ORDER)).toEqual(new Set(Object.keys(ACCENTS)));
  });

  it("stores a face's accent and one-grapheme glyph, null clearing either, and refuses anything else", () => {
    const { chains } = rig();
    const b = chains.create("Security");
    chains.setFace(b.id, { accent: "rose", glyph: " 🛡️ " });
    expect(chains.faces("").get(b.id)).toEqual({ accent: "rose", glyph: "🛡️" });
    // A field left out is kept.
    chains.setFace(b.id, { glyph: "审" });
    expect(chains.faces("").get(b.id)).toEqual({ accent: "rose", glyph: "审" });
    // A family emoji is many code points and one grapheme.
    chains.setFace(b.id, { glyph: "👨‍👩‍👧" });
    expect(chains.faces("").get(b.id)?.glyph).toBe("👨‍👩‍👧");
    // A tag flag, the longest emoji sequence: 14 UTF-16 units.
    const england = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
    chains.setFace(b.id, { glyph: england });
    expect(chains.faces("").get(b.id)?.glyph).toBe(england);
    // A letter under endless combining marks is one grapheme too.
    for (const glyph of ["", "  ", "ab", "🛡️🛡️", `e${"\u0301".repeat(20)}`]) expect(() => chains.setFace(b.id, { glyph })).toThrow("chain: glyph must be one letter or emoji");
    for (const accent of ["blue", "Rose", "", "toString"]) expect(() => chains.setFace(b.id, { accent })).toThrow(ChainInvalid);
    expect(() => chains.setFace(b.id, { glyph: 1 })).toThrow("chain: glyph must be a string or null");
    expect(() => chains.setFace("nope", { accent: "rose" })).toThrow("chain: no chain nope");
    chains.setFace(b.id, { accent: null, glyph: null });
    expect(chains.faces("").get(b.id)).toEqual({ accent: "amber" });
  });

  it("creates and edits through `pier chain`'s params with the same rules, each one write", () => {
    const { chains } = rig();
    const sec = chains.operation({ op: "new", name: " Security ", glyph: "🛡️" });
    expect(sec.name).toBe("Security");
    expect(chains.faces("").get(sec.id)).toEqual({ accent: "amber", glyph: "🛡️" });
    // A refused face leaves no chain behind.
    expect(() => chains.operation({ op: "new", name: "Ops", accent: "blue" })).toThrow("chain: accent must be one of");
    expect(() => chains.operation({ op: "new", name: "security" })).toThrow('chain: "security" exists');
    expect(() => chains.operation({ op: "new", name: "x".repeat(41) })).toThrow("chain: name must be 1–40 characters");
    expect(chains.list().map((c) => c.name)).toEqual(["Main", "Security"]);
    // By id or by `/chain`'s words; a refused rename leaves the face unwritten.
    expect(chains.operation({ op: "set", query: "secur", name: "Audit", accent: "teal", glyph: null })).toMatchObject({ id: sec.id, name: "Audit" });
    expect(chains.faces("").get(sec.id)).toEqual({ accent: "teal" });
    expect(() => chains.operation({ op: "set", query: sec.id, name: "main", accent: "rose" })).toThrow('chain: "main" exists');
    expect(chains.faces("").get(sec.id)).toEqual({ accent: "teal" });
    expect(chains.operation({ op: "set", query: sec.id, accent: null })).toMatchObject({ name: "Audit" });
    expect(chains.faces("").get(sec.id)).toEqual({ accent: "amber" });
    expect(() => chains.operation({ op: "set", query: "au", glyph: "ab" })).toThrow("chain: glyph must be one letter or emoji");
    chains.create("Auth");
    expect(() => chains.operation({ op: "set", query: "au", glyph: "A" })).toThrow("/chain au matches Audit, Auth — say more");
    expect(() => chains.operation({ op: "set", query: "nope", glyph: "A" })).toThrow('chain: no chain "nope"');
    expect(() => chains.operation({ op: "archive", query: "au" })).toThrow("chain: op must be new with a name or set with a query");
    expect(() => chains.operation({ op: "set", query: "Auth", glyph: 1 })).toThrow("chain: glyph must be a string or null");
    expect(() => chains.operation({ op: "set", query: "Auth", name: null })).toThrow("chain: name must be a string");
  });

  it("words an archived chain's refusal", () => {
    expect(new ChainArchived("Design").message).toBe("chain: Design is archived — unarchive first");
  });
});

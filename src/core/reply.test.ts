import { goalText } from "./open-items.js";
import { describe, expect, it } from "vitest";
import { arrowOf, awaitsTurn, compact, cutUnclosed, formatTurnMeta, openItemMarkers, originLabel, quietLabel, replyTopic, runModelLabel, silentReason, splitReply, saidText, withoutRunIds } from "./reply.js";

/** The repaired text without the next-step block. */
const body = (raw: string): string => splitReply(raw).text;

describe("next-step block", () => {
  it("splits a separated button row off the text", () => {
    expect(splitReply("Done.\n\n---\n[Ship it] | [Review first] | [Undo]")).toEqual({
      text: "Done.",
      suggestions: ["Ship it", "Review first", "Undo"],
    });
  });

  it("accepts a full-width pipe and stray whitespace", () => {
    expect(splitReply("ok\n---\n  [ 好的 ] ｜ [算了]  \n").suggestions).toEqual(["好的", "算了"]);
  });

  it("caps at five options", () => {
    const row = "[a] | [b] | [c] | [d] | [e] | [f]";
    expect(splitReply(`x\n---\n${row}`).suggestions).toHaveLength(5);
  });

  it("leaves plain text, reference links and horizontal rules alone", () => {
    for (const text of [
      "just an answer",
      "see\n\n---\n[the docs](https://example.com)",
      "a\n\n---\n\nb",
      "note [bracketed] words",
    ]) {
      expect(splitReply(text)).toEqual({ text, suggestions: [] });
    }
  });
});

describe("an options-only turn", () => {
  it("parses a block that is the whole message", () => {
    expect(splitReply("---\n[土豆火腿焖饭] | [韩式拌饭] | [酸辣粉]")).toEqual({
      text: "",
      suggestions: ["土豆火腿焖饭", "韩式拌饭", "酸辣粉"],
      meta: undefined,
    });
  });

  it("still needs the rule line, so a bare bracket row is content", () => {
    expect(splitReply("[not an option]").suggestions).toEqual([]);
  });
});

describe("turn stats", () => {
  it("is worded once for every surface", () => {
    expect(formatTurnMeta({ completedAt: 0, durationMs: 1240, tokens: 940 })).toBe("1s · 940 tok");
    expect(formatTurnMeta({ completedAt: 0, durationMs: 45_000, tokens: 4560 })).toBe("45s · 4.6K tok");
    expect(formatTurnMeta({ completedAt: 0, durationMs: 74_300, tokens: 32_140 })).toBe("1m14s · 32K tok");
    // Floored at a second: a turn is never reported as "0s".
    expect(formatTurnMeta({ completedAt: 0, durationMs: 40, tokens: 0 })).toBe("1s · 0 tok");
  });
});

describe("compact counts", () => {
  it("never claims a decimal it does not have", () => {
    expect(compact(940)).toBe("940");
    expect(compact(1200)).toBe("1.2K");
    expect(compact(4560)).toBe("4.6K");
    // 9_990 rounds to 10; "10.0K" would be a fake decimal.
    expect(compact(9990)).toBe("10K");
    expect(compact(12_000)).toBe("12K");
    expect(compact(32_140)).toBe("32K");
  });
});

describe("staying silent", () => {
  it("drops a silent-only turn to nothing, so adapters post nothing", () => {
    // The adapters already treat an empty turn as "settled with nothing to
    // say", so silence needs no new concept below this line.
    expect(splitReply("<silent>two humans talking</silent>")).toMatchObject({
      text: "",
      suggestions: [],
    });
  });

  it("keeps the visible part when the agent both spoke and annotated", () => {
    expect(splitReply("<silent>noted</silent>\n\nOn it.").text).toBe("On it.");
  });

  it("strips several blocks, case-insensitively", () => {
    expect(splitReply("<SILENT>a</SILENT>x<silent>b</silent>").text).toBe("x");
  });

  it("still finds the options block after stripping", () => {
    const reply = splitReply("<silent>ctx</silent>\nPick one\n\n---\n[Yes] | [No]");
    expect(reply.text).toBe("Pick one");
    expect(reply.suggestions).toEqual(["Yes", "No"]);
  });

  it("leaves an unclosed tag alone rather than eating the reply", () => {
    expect(splitReply("<silent>oops").text).toBe("<silent>oops");
  });

  it("labels a quiet turn by the runs it started, else by which kind of nothing it was", () => {
    expect(quietLabel()).toBe("no reply");
    expect(quietLabel("two humans")).toBe("stayed silent \u2014 two humans");
    expect(quietLabel("dispatched", [{ name: "fix the parser", tier: "balanced" }])).toBe("\u25b6 fix the parser \u00b7 balanced");
    expect(quietLabel(undefined, [{ name: "a", tier: "cheap" }, { name: "b" }])).toBe("\u25b6 a \u00b7 cheap, \u25b6 b");
  });

  it("still reads a tag the model salted with zero-width characters", () => {
    const mangled = "<s\u200B\u200Bilent>two humans</sil\uFEFFent>";
    expect(splitReply(mangled)).toMatchObject({ text: "", silence: "two humans" });
  });
});

describe("silentReason", () => {
  it("hands the reason to the workbench, which is the operator's own view", () => {
    expect(silentReason("<silent>two humans talking</silent>")).toBe("two humans talking");
  });

  it("joins several blocks", () => {
    expect(silentReason("<silent>a</silent>x<silent>b</silent>")).toBe("a · b");
  });

  it("is undefined when there is nothing to explain", () => {
    expect(silentReason("hello")).toBeUndefined();
    expect(silentReason("<silent>  </silent>")).toBeUndefined();
  });

  it("does not leave regex state behind between calls", () => {
    // A /g regex reused with exec would skip every other call.
    const raw = "<silent>why</silent>";
    expect(silentReason(raw)).toBe("why");
    expect(silentReason(raw)).toBe("why");
    expect(splitReply(raw).text).toBe("");
  });
});

describe("the CJK bold repair", () => {
  it("is applied by splitReply, so every surface benefits", () => {
    // Slack's parser and the web's `marked` fail on different halves of the
    // same rule; repairing it once here covers both.
    expect(splitReply('**"怎么做"**：x').text).toBe('"**怎么做**"：x');
  });

  it("closes a bold run whose quotes sit against CJK punctuation", () => {
    // The reported bug: rendered as literal ** on both sides.
    expect(body('**"怎么做一个编程助手"**：')).toBe('"**怎么做一个编程助手**"：');
  });

  it("leaves a run that already closes alone", () => {
    expect(body("**闲聊 + 边界**：")).toBe("**闲聊 + 边界**：");
    expect(body("**bold** and more")).toBe("**bold** and more");
  });

  it("lifts fullwidth brackets too", () => {
    expect(body("**（括号）**文字")).toBe("（**括号**）文字");
  });

  it("never rewrites asterisks inside code", () => {
    expect(body('```\n**"x"**：\n```')).toBe('```\n**"x"**：\n```');
    expect(body('`**"x"**：`')).toBe('`**"x"**：`');
  });

  it("leaves a run that is only punctuation", () => {
    expect(body('**"**')).toBe('**"**');
  });

  it("handles several runs in one line", () => {
    expect(body('**"a"**、**"b"**')).toBe('"**a**"、"**b**"');
  });
});

describe("open-item markers", () => {
  it("strips both markers from what the user sees, zero-width characters included", () => {
    const raw = "Launched.\n<open>model menu — worker running (run r1)</open>\n<d\u200bone>60K rotation</done>\nMore.";
    expect(body(raw)).toBe("Launched.\nMore.");
    expect(splitReply(`${raw}\n\n---\n[Ok]`)).toMatchObject({ text: "Launched.\nMore.", suggestions: ["Ok"] });
    expect(splitReply("<open>x — y</open>").text).toBe("");
  });

  it("parses an add with its runs, a replace, and a done, in reply order", () => {
    expect(openItemMarkers(
      "<open>open items 视图 — lead designing (run 1prwm) (RUN w2)</open>\n" +
      "<done>60K rotation</done>\n<open>open items 视图 — worker running</open>",
    )).toEqual({
      markers: [
        { op: "open", problem: "open items 视图", stage: "lead designing", runIds: ["1prwm", "w2"] },
        { op: "done", problem: "60K rotation" },
        { op: "open", problem: "open items 视图", stage: "worker running", runIds: [] },
      ],
      notes: [],
      globalNotes: [],
      dropped: [],
      unclosed: [],
    });
  });

  it("a goal and its auto-continue count ride in the stage, text to the parser", () => {
    expect(openItemMarkers("<open>CI 修复 — worker running · until CI 绿并已合并 · auto 1/3 (run r2)</open>").markers).toEqual([
      { op: "open", problem: "CI 修复", stage: "worker running · until CI 绿并已合并 · auto 1/3", runIds: ["r2"] },
    ]);
  });

  it("reads a note as one line beside the items, stripped like them", () => {
    const raw = "Merged.\n<note>决定：审查默认用 balanced\n 不用 cheap</note>\n<done>CI 修复</done>";
    expect(openItemMarkers(raw)).toEqual({ markers: [{ op: "done", problem: "CI 修复" }], notes: ["决定：审查默认用 balanced 不用 cheap"], globalNotes: [], dropped: [], unclosed: [] });
    expect(body(raw)).toBe("Merged.");
  });

  it("reads a global note apart from the chain's, stripped the same, never inside code", () => {
    const raw = "Ok.\n<note global>prefers\n terse replies</note>\n<note>chain fact</note>\n<note global> </note>\n`<note global>x</note>`";
    expect(openItemMarkers(raw)).toEqual({
      markers: [], notes: ["chain fact"], globalNotes: ["prefers terse replies"], dropped: ["<note global> </note>"], unclosed: [],
    });
    expect(body(raw)).toBe("Ok.\n`<note global>x</note>`");
  });

  // A `<done>` keys like the `<open>` it closes: the problem before the dash.
  it("reads a done's key as an open's: the problem before ` — `", () => {
    expect(openItemMarkers("<done>a — b</done>").markers).toEqual([{ op: "done", problem: "a" }]);
    expect(openItemMarkers("<open>a — b</open><done>a — b</done>").markers.map((m) => m.problem)).toEqual(["a", "a"]);
  });

  it("keeps a parenthetical that is not a run token in the stage, and a stageless item", () => {
    expect(openItemMarkers("<open>review\n src/auth — proposed (not applied)</open><open>just a problem</open>").markers).toEqual([
      { op: "open", problem: "review src/auth", stage: "proposed (not applied)", runIds: [] },
      { op: "open", problem: "just a problem", stage: "", runIds: [] },
    ]);
  });

  it("drops a marker with no problem text and leaves the reply otherwise untouched", () => {
    const raw = "Hi.\n<open> — stage (run r1)</open><done> </done><note> </note>";
    expect(openItemMarkers(raw)).toEqual({ markers: [], notes: [], globalNotes: [], dropped: ["<open> — stage (run r1)</open>", "<done> </done>", "<note> </note>"], unclosed: [] });
    expect(body(raw)).toBe("Hi.");
  });

  it("never reads or strips a marker inside a fence or a code span", () => {
    const raw = "Syntax:\n\n```\n<open>problem — stage</open>\n```\n~~~\n<done>p</done>\n~~~\n<done>real</done>";
    expect(openItemMarkers(raw).markers).toEqual([{ op: "done", problem: "real" }]);
    expect(body(raw)).toBe("Syntax:\n\n```\n<open>problem — stage</open>\n```\n~~~\n<done>p</done>\n~~~");
    // A fence still streaming is code until it closes.
    expect(body("```\n<open>a — b</open>")).toBe("```\n<open>a — b</open>");
    const inline = "Write `<done>p</done>` when it lands.";
    expect(openItemMarkers(inline).markers).toEqual([]);
    expect(body(inline)).toBe(inline);
    const holding = "<open>run `x` — stage</open>\nHi.";
    expect(openItemMarkers(holding).markers).toEqual([{ op: "open", problem: "run `x`", stage: "stage", runIds: [] }]);
    expect(body(holding)).toBe("Hi.");
  });

  it("reads a reply's topic: the `<topic>` body, else the first item marker's problem", () => {
    const tagged = "Still running.\n<topic>CI 修复</topic>";
    expect(replyTopic(tagged)).toBe("CI 修复");
    expect(openItemMarkers(tagged)).toEqual({ markers: [], notes: [], globalNotes: [], topic: "CI 修复", dropped: [], unclosed: [] });
    expect(body(tagged)).toBe("Still running.");
    expect(saidText(tagged)).toBe("Still running.");
    expect(replyTopic("<done>60K rotation</done><open>menu — running</open>")).toBe("60K rotation");
    expect(replyTopic("<open>menu — running</open><topic>60K rotation</topic>")).toBe("60K rotation");
    expect(replyTopic("Hi.")).toBeUndefined();
    expect(openItemMarkers("<topic> </topic>")).toEqual({ markers: [], notes: [], globalNotes: [], dropped: ["<topic> </topic>"], unclosed: [] });
    expect(replyTopic("Write `<topic>x</topic>` on it.")).toBeUndefined();
    // Written like an `<open>`, it still keys on the problem; a stage alone is nothing.
    expect(replyTopic("<topic>CI \u4fee\u590d \u2014 worker running (run r1)</topic>")).toBe("CI \u4fee\u590d");
    // A run token with no stage is not part of the key either.
    expect(replyTopic("<topic>CI \u4fee\u590d (run r1) (run r2)</topic>")).toBe("CI \u4fee\u590d");
    expect(openItemMarkers("<topic> \u2014 stage</topic>").dropped).toEqual(["<topic> \u2014 stage</topic>"]);
  });

  it("reads `<done>old → new</done>` as the item it continues as, with the whole body's key beside it", () => {
    expect(openItemMarkers("<done>CI 修复 \u2192 CI 修复 phase 2</done>").markers).toEqual([
      { op: "done", problem: "CI 修复", to: "CI 修复 phase 2", whole: "CI 修复 \u2192 CI 修复 phase 2" },
    ]);
    // The first arrow splits; a later one is the new key's own.
    expect(openItemMarkers("<done>a \u2192 b \u2192 c</done>").markers).toEqual([{ op: "done", problem: "a", to: "b \u2192 c", whole: "a \u2192 b \u2192 c" }]);
    // A key that holds an arrow can still be closed by its whole text.
    expect(openItemMarkers("<done>发 1.0.0 版本 \u2192 发 1.0.1 版本</done>").markers).toEqual([
      { op: "done", problem: "发 1.0.0 版本", to: "发 1.0.1 版本", whole: "发 1.0.0 版本 \u2192 发 1.0.1 版本" },
    ]);
    // ` -> ` is no arrow: the body is one key.
    expect(openItemMarkers("<done>a -> b</done>").markers).toEqual([{ op: "done", problem: "a -> b" }]);
    expect(openItemMarkers("<done>menu</done>").markers).toEqual([{ op: "done", problem: "menu" }]);
    // Nothing after the arrow is no arrow.
    expect(openItemMarkers("<done>menu \u2192 </done>").markers).toEqual([{ op: "done", problem: "menu \u2192" }]);
    expect(arrowOf("a \u2192 b \u2192 c")).toEqual({ old: "a", to: "b \u2192 c" });
    expect(arrowOf("a -> b")).toBeUndefined();
    expect(arrowOf(" \u2192 b")).toBeUndefined();
    expect(replyTopic("Merged.\n<done>menu \u2192 menu v2</done>\n<open>menu v2 — building</open>")).toBe("menu v2");
    const fenced = "```\n<done>a \u2192 b</done>\n```\n<done>c</done>";
    expect(openItemMarkers(fenced).markers).toEqual([{ op: "done", problem: "c" }]);
    expect(replyTopic(fenced)).toBe("c");
  });

  it("a lone tag in a code span does not pair with the real marker after it", () => {
    // The live reply: a quoted `<done>` early, the real marker on the last line.
    const done = "改好了，片段里已经没有 `<done>` 和按钮行了。\n\n<done>pier search 输出精简</done>";
    expect(openItemMarkers(done).markers).toEqual([{ op: "done", problem: "pier search 输出精简" }]);
    expect(body(done)).toBe("改好了，片段里已经没有 `<done>` 和按钮行了。");
    expect(saidText(done)).toBe("改好了，片段里已经没有 `<done>` 和按钮行了。");
    const open = "用 `<open>` 记一项。\n<open>搜索精简 — worker running (run r1)</open>";
    expect(openItemMarkers(open).markers).toEqual([
      { op: "open", problem: "搜索精简", stage: "worker running", runIds: ["r1"] },
    ]);
    expect(body(open)).toBe("用 `<open>` 记一项。");
  });

  it("splits key from stage on the first spaced em-dash run, else the first bare one", () => {
    expect(openItemMarkers("<open>修复登录——web 端 — 进行中</open>").markers).toEqual([
      { op: "open", problem: "修复登录——web 端", stage: "进行中", runIds: [] },
    ]);
    expect(openItemMarkers("<open>a—b</open>").markers).toEqual([{ op: "open", problem: "a", stage: "b", runIds: [] }]);
    expect(openItemMarkers("<done>修复登录——web 端 — 完成</done>").markers).toEqual([{ op: "done", problem: "修复登录——web 端" }]);
  });

  it("gives a `<done>` a bare em dash cut the uncut key too, since an `<open>` may have kept it", () => {
    expect(openItemMarkers("<done>修复登录——web 端</done>").markers).toEqual([{ op: "done", problem: "修复登录", whole: "修复登录——web 端" }]);
    expect(openItemMarkers("<done>a \u2192 b——c</done>").markers).toEqual([{ op: "done", problem: "a", to: "b", whole: "a \u2192 b——c" }]);
  });

  it("takes out the run tokens that end the body, and before them only one of ledger ids, before the key is cut", () => {
    const id = "g7twwpfasjjcdbmk";
    expect(openItemMarkers(`<open>sync — review running (run ${id}); waiting on you: x</open>`).markers).toEqual([
      { op: "open", problem: "sync", stage: "review running; waiting on you: x", runIds: [id] },
    ]);
    expect(openItemMarkers("<open>a — b (runs r1, r2) (run r3)</open>").markers).toEqual([
      { op: "open", problem: "a", stage: "b", runIds: ["r1", "r2", "r3"] },
    ]);
    expect(openItemMarkers(`<open>a (run ${id}) — b (runs ${id}, 0123456789abcdef), c (run r1)</open>`).markers).toEqual([
      { op: "open", problem: "a", stage: "b, c", runIds: [id, id, "0123456789abcdef", "r1"] },
    ]);
    expect(openItemMarkers("<done>a (run r1)</done>").markers).toEqual([{ op: "done", problem: "a" }]);
    expect(replyTopic(`<topic>a (run ${id}) — b</topic>`)).toBe("a");
    // A stage's own words: no id's shape, and not where the body ends.
    expect(openItemMarkers("<open>backup job — cron set up (runs nightly), waiting on you: confirm</open>").markers).toEqual([
      { op: "open", problem: "backup job", stage: "cron set up (runs nightly), waiting on you: confirm", runIds: [] },
    ]);
    expect(openItemMarkers(`<open>ci — passes (run locally), (runs ${id}, nightly) too (run r1)</open>`).markers).toEqual([
      { op: "open", problem: "ci", stage: `passes (run locally), (runs ${id}, nightly) too`, runIds: ["r1"] },
    ]);
    expect(openItemMarkers("<open>ci — waiting (run the tests)</open>").markers).toEqual([
      { op: "open", problem: "ci", stage: "waiting (run the tests)", runIds: [] },
    ]);
    // 14 000 tokens, at the end or before it, are read once each.
    const started = performance.now();
    for (const end of ["", " x"]) expect(openItemMarkers(`<open>a — b${" (run r1)".repeat(14_000)}${end}</open>`).markers[0]).toMatchObject({ runIds: { length: end ? 0 : 14_000 } });
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("reads a line-start marker whose stage quotes its own opener as one marker, stripped whole", () => {
    const raw = "报告好了。\n\n<done>a → b</done>\n<open>b — waiting on you: 允许派 run 时写带 stage 的 <open> (run hjkpn5vmear1j0r5)</open>\n<silent>x</silent>";
    expect(openItemMarkers(raw).markers).toEqual([
      { op: "done", problem: "a", to: "b", whole: "a → b" },
      { op: "open", problem: "b", stage: "waiting on you: 允许派 run 时写带 stage 的 <open>", runIds: ["hjkpn5vmear1j0r5"] },
    ]);
    expect(body(raw)).toBe("报告好了。");
    expect(openItemMarkers("  <done>k <done> again</done>").markers).toEqual([{ op: "done", problem: "k <done> again" }]);
    // A line-start stray is the body's first words, so the key takes it in.
    expect(openItemMarkers("<open> stray <open>a — b</open>").markers).toEqual([{ op: "open", problem: "stray <open>a", stage: "b", runIds: [] }]);
    // Left unclosed on the reply's last line, the same marker is read to the line's end and named.
    const unclosed = "报告好了。\n<open>k — write <open> (run x)";
    expect(openItemMarkers(unclosed)).toMatchObject({
      markers: [{ op: "open", problem: "k", stage: "write <open>", runIds: ["x"] }], dropped: [], unclosed: ["<open>k — write <open> (run x)"],
    });
    expect(body(unclosed)).toBe("报告好了。");
    expect(openItemMarkers("<done>a <done>b").markers).toEqual([{ op: "done", problem: "a <done>b" }]);
    // Only on the marker's first line: a line-start stray before a later line's marker stays prose.
    expect(openItemMarkers("<open> stray\nthen <open>a — b</open>").markers).toEqual([{ op: "open", problem: "a", stage: "b", runIds: [] }]);
  });

  it("never lets a body hold its own opening tag mid-line: a stray opener stays prose", () => {
    const raw = "写 `<done> 就行。\n\n<open>a — b</open>\n<done>c</done>";
    expect(openItemMarkers(raw).markers).toEqual([
      { op: "open", problem: "a", stage: "b", runIds: [] },
      { op: "done", problem: "c" },
    ]);
    expect(body(raw)).toBe("写 `<done> 就行。");
    // Another tag inside a body is still the body's.
    expect(openItemMarkers("<open>a — say <done>b</done> later</open>").markers).toEqual([
      { op: "open", problem: "a", stage: "say <done>b</done> later", runIds: [] },
    ]);
  });

  it("reads a marker its closer is missing or wrong on the reply's last line, and names it", () => {
    for (const raw of ["text\n\n<open>a — b (run r1)</parameter>", "text\n\n<open>a — b (run r1)\n"]) {
      expect(openItemMarkers(raw)).toEqual({
        markers: [{ op: "open", problem: "a", stage: "b", runIds: ["r1"] }],
        notes: [], globalNotes: [], dropped: [], unclosed: [raw.slice(6).trim()],
      });
      expect(splitReply(raw).text).toBe("text");
    }
    expect(openItemMarkers("ok\n<d\u200bone>x").markers).toEqual([{ op: "done", problem: "x" }]);
    // Anywhere else an opener with no closer is prose.
    const early = "<open>a — b\nmore text";
    expect(openItemMarkers(early)).toMatchObject({ markers: [], unclosed: [] });
    expect(splitReply(early).text).toBe(early);
    // Only a closer that ends the line is the marker's.
    expect(openItemMarkers("<done>a </b> c</x> ").markers).toEqual([{ op: "done", problem: "a </b> c" }]);
  });

  it("reads the last line's unclosed marker only where its opener starts the line: a tag named in prose is text", () => {
    const prose = ["On it.\nShould I <done> gpu prover", "- parsing of <note> is fixed now.", "<done>a</done> <open>b — c"];
    for (const raw of prose) {
      expect(openItemMarkers(raw)).toMatchObject({ markers: raw.startsWith("<done>a</done>") ? [{ op: "done", problem: "a" }] : [], notes: [], unclosed: [] });
      expect(splitReply(raw).text).toBe(raw.replace("<done>a</done> ", ""));
      expect(saidText(raw)).toBe(raw.replace("<done>a</done> ", ""));
    }
    // What is not read is not hidden either, a `<silent>` before or after it on the way out included.
    for (const raw of ["<silent>dispatched</silent> <open>key — stage", "<open>key — stage\n<silent>dispatched</silent>"]) {
      expect(openItemMarkers(raw)).toMatchObject({ markers: [], unclosed: [] });
      expect(splitReply(raw).text).toBe("<open>key — stage");
    }
    // Indented or not, a line the opener starts is still read.
    expect(openItemMarkers("Dispatched.\n<open>key — stage (run r)")).toMatchObject({
      markers: [{ op: "open", problem: "key", stage: "stage", runIds: ["r"] }], unclosed: ["<open>key — stage (run r)"],
    });
    expect(openItemMarkers("Merged.\n  <done>key</closed>\n")).toMatchObject({ markers: [{ op: "done", problem: "key" }], unclosed: ["<done>key</closed>"] });
    expect(splitReply("Merged.\n  <done>key</closed>\n").text).toBe("Merged.");
  });

  it("reads 100 KB of openers, or of blanks after one, in linear time", () => {
    const timed = (raw: string): number => {
      const started = performance.now();
      expect(openItemMarkers(raw).markers.length).toBeLessThan(2);
      splitReply(raw);
      return performance.now() - started;
    };
    // A cubic reading takes seconds at 3 KB of blanks: caught here, before the 100 KB below would take it hours.
    expect(timed(`<open>a${" ".repeat(3_000)}x`)).toBeLessThan(500);
    const blanks = " ".repeat(100_000);
    const hostile = ["<open>".repeat(17_000), "<open><done><note><topic><note global>".repeat(2_800), `<open>a${blanks}x`, `<done>a${blanks}x\nmore`, `<open>a${blanks}x</open>`, `<note>a${"</".repeat(50_000)}`, `<done>a<silent>${blanks}x\nmore`];
    // A quadratic reading of any of these takes seconds.
    for (const raw of hostile) expect(timed(raw)).toBeLessThan(500);
  });

  it("ends the last line's unclosed marker at a `<silent>` on that line, which stays the reply's own", () => {
    const raw = "<done>key<silent>only markers</silent>";
    expect(openItemMarkers(raw)).toMatchObject({ markers: [{ op: "done", problem: "key" }], unclosed: ["<done>key"] });
    expect(splitReply(raw)).toMatchObject({ text: "", silence: "only markers" });
    expect(openItemMarkers("Merged.\n<open>k — s (run r1) <silent>moved</silent>").markers).toEqual([{ op: "open", problem: "k", stage: "s", runIds: ["r1"] }]);
    expect(openItemMarkers("<done>key</x><silent>a</silent>").markers).toEqual([{ op: "done", problem: "key" }]);
    // A cut answer's is unfinished all the same.
    expect(cutUnclosed(`Merged.\n${raw}`)).toBe("Merged.\n");
  });

  it("cuts a text before the marker its last line leaves unclosed and each one that leaves last, 84 KB of them in one pass", () => {
    expect(cutUnclosed("Merged.\n<done>fix parser")).toBe("Merged.\n");
    expect(cutUnclosed("<open>a — b</open>\n<done>login\n\n  <done>fix pars\n")).toBe("<open>a — b</open>\n");
    // A line of prose, a fence or a closed marker ends the run, whatever opener a line inside it starts with.
    for (const kept of ["<done>login\nNext.\n", "```\n<done>a\n```\n", "<note>x\n<done>y</note>\n", "Should I <done> gpu prover", "<done>a</done>"]) {
      expect(cutUnclosed(kept)).toBe(kept);
      if (kept.endsWith("\n")) expect(cutUnclosed(`${kept}<open>z`)).toBe(kept);
    }
    const lines = "<open>item — a stage\n".repeat(4_000);
    const started = performance.now();
    expect(cutUnclosed(`Kept.\n${lines}`)).toBe("Kept.\n");
    // Reading the text again after each cut takes seconds here.
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("neither reads nor strips a marker in a fence indented inside a list", () => {
    const raw = "1. Write:\n\n    ```\n    <done>修复登录</done>\n    ```\n\nok";
    expect(openItemMarkers(raw).markers).toEqual([]);
    expect(body(raw)).toBe(raw);
  });
});

describe("a goal on its run line", () => {
  const at = (step: "work" | "review" | "merge", round: number, outcome: "done" | "decision" | "cap" | "failed" | null = null, reason: string | null = null) =>
    goalText({ step, round, cap: 3, outcome, reason });
  it("says where the loop stands after the run token, never past the cap", () => {
    expect(at("work", 0)).toBe("");
    expect([at("review", 0), at("work", 1), at("review", 1), at("work", 3), at("review", 3), at("merge", 2)])
      .toEqual(["review 1/3", "fixing · next review 2/3", "review 2/3", "fixing · next review 3/3", "review 3/3", "merging"]);
  });
  it("names how it ended", () => {
    expect([at("merge", 1, "done"), at("review", 1, "done"), at("work", 1, "decision"), at("review", 3, "cap"), at("review", 0, "failed", "no verdict"), at("work", 0, "failed")])
      .toEqual(["merged", "review clean", "waiting on you", "review cap reached · findings remain", "failed: no verdict", "failed"]);
  });
});

describe("originLabel", () => {
  it("names a seed by its reason and a chat command by its word, not as a task callback", () => {
    expect(originLabel({ kind: "session-seed", reason: "idle", previousSessionId: "h1" })).toBe("↺ new session · idle");
    expect(originLabel({ kind: "session-seed", reason: "first", previousSessionId: null })).toBe("↺ new session · first");
    expect(originLabel({ kind: "chat-command", command: "status" })).toBe("/status");
    expect(originLabel({ kind: "chat-command", command: "status", statusSnapshot: { version: 1, items: [], chain: "Main" } })).toBe("/status · Main");
    expect(originLabel({ kind: "task-callback", taskId: "t", runId: "r", sourceSessionId: null })).toBe("↩ task callback");
  });

  it("names a run's tier, model and level apart from the label, each part only when recorded", () => {
    const model = { provider: "openai", id: "gpt-5" };
    const origin = { kind: "task-callback" as const, taskId: "t", runId: "r", sourceSessionId: null, source: { taskName: "x", tier: "balanced" as const, model } };
    expect(originLabel(origin)).toBe("↩ task callback");
    expect(runModelLabel({ tier: "balanced", model, thinking: "medium" })).toBe("balanced · gpt-5 · medium");
    expect(runModelLabel({ model, thinking: "high" })).toBe("gpt-5 · high");
    expect(runModelLabel({})).toBe("");
    expect(runModelLabel({ thinking: "low" })).toBe("low");
  });
});

describe("awaitsTurn", () => {
  it("books a receipt on a note that opens a turn: an open-items note only with `turn`", () => {
    expect(awaitsTurn({ kind: "open-items", turn: true })).toBe(true);
    expect(awaitsTurn({ kind: "open-items" })).toBe(false);
    expect(awaitsTurn({ kind: "task-callback", taskId: "t", runId: "r", sourceSessionId: null })).toBe(true);
    expect(awaitsTurn({ kind: "chat-command", command: "status" })).toBe(false);
    expect(awaitsTurn({ kind: "error" })).toBe(false);
  });
});

describe("saidText", () => {
  it("takes off silent, open-item markers and the next-step block, and nothing else", () => {
    const reply = "<open>parser — worker running (run r1)</open>\nThe **“parser”** is fixed.<silent>noted</silent>\n<done>old thing</done>\n\n---\n[Run it] | [Show the diff]";
    expect(saidText(reply)).toBe("The **“parser”** is fixed.");
    expect(saidText("see `<done>x</done>`\n\n---\nnot [a] block here")).toBe("see `<done>x</done>`\n\n---\nnot [a] block here");
  });
});

describe("withoutRunIds", () => {
  it("drops each run's id and keeps its state, a lead's workers and a goal's review", () => {
    const text = [
      "In progress",
      "- 每周工作流 review 定时任务 — 试跑中 (running) · run x0d7dyb1… running now",
      "- build — lead (running) · run k4k3jz55… running 2m · workers: 1 running · review: working",
      "- gone (stopped) · run r1 — not in the ledger",
      "- run the nightly · run tests (running) · run ab12cd34… queued now",
    ].join("\n");
    expect(withoutRunIds(text)).toBe([
      "In progress",
      "- 每周工作流 review 定时任务 — 试跑中 (running) · running now",
      "- build — lead (running) · running 2m · workers: 1 running · review: working",
      "- gone (stopped) · not in the ledger",
      "- run the nightly · run tests (running) · queued now",
    ].join("\n"));
  });
});

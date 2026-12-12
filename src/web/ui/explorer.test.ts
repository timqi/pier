// Where a chat reference opens the Files dialog: the rule that decides whether
// the tree around a file is the project's or only its own folder; and a
// Markdown file shown rendered, its own links and images kept in Files; an
// HTML page previewed only when asked, sandboxed off Pier's origin.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, installPage, labelled, type FakeDocument } from "./dom.testkit.js";
import { pathTarget, resolveRef } from "./explorer.js";

// The sanitizer and the highlighter want a real DOM; what they add is theirs to test.
vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));
vi.mock("./highlight.js", () => ({ highlightCode: async () => {}, langFor: async () => null, lineEl: (t: string) => Object.assign(document.createElement("span"), { textContent: t }) }));

/** What the phone's page history reads: the width, a history stack, popstate. */
function stubBrowser(phone = false): { depth: () => number } {
  const states: unknown[] = [null];
  let pop: (() => void) | undefined;
  vi.stubGlobal("matchMedia", () => ({ matches: phone }));
  vi.stubGlobal("window", { addEventListener: (type: string, f: () => void) => { if (type === "popstate") pop = f; } });
  vi.stubGlobal("history", {
    get state() { return states.at(-1); },
    pushState: (state: unknown) => states.push(state),
    back: () => {
      states.pop();
      pop?.();
    },
  });
  return { depth: () => states.length };
}

describe("pathTarget", () => {
  it("opens a path under the session's cwd in the project, the path selected", () => {
    expect(pathTarget("/work/pier", "/work/pier/src/a.ts")).toEqual({ root: "/work/pier", select: "src/a.ts" });
    expect(pathTarget("/work/pier", "/work/pier/src")).toEqual({ root: "/work/pier", select: "src" });
    expect(pathTarget("/work/pier", "/work/pier")).toEqual({ root: "/work/pier" });
  });

  it("opens anything else in its own folder", () => {
    expect(pathTarget("/work/pier", "/work/pier-other/a.ts")).toEqual({ root: "/work/pier-other", select: "a.ts" }); // a sibling, not a child
    expect(pathTarget("", "/tmp/run.log")).toEqual({ root: "/tmp", select: "run.log" });
    expect(pathTarget("/work", "/etc")).toEqual({ root: "/", select: "etc" });
  });
});

describe("resolveRef", () => {
  const ref = (r: string) => resolveRef("/w", "/w/docs", r);

  it("resolves a document's own paths from its folder, a leading / from the project", () => {
    expect(ref("img/a.png")).toBe("/w/docs/img/a.png");
    expect(ref("./b.md#usage")).toBe("/w/docs/b.md");
    expect(ref("../src/x.ts?plain=1")).toBe("/w/src/x.ts");
    expect(ref("/README.md")).toBe("/w/README.md");
    expect(ref("/w/docs/c.md")).toBe("/w/docs/c.md"); // already under the project
    expect(ref("my%20notes.md")).toBe("/w/docs/my notes.md");
    expect(ref("../../../../etc/hosts")).toBe("/etc/hosts");
    expect(resolveRef("/", "//etc", "hosts")).toBe("/etc/hosts"); // a tree rooted at /
    expect(resolveRef("/", "/", "/etc/hosts")).toBe("/etc/hosts");
    expect(ref("\\\\evil.dev/x.png")).toBe("/w/docs/\\\\evil.dev/x.png"); // a backslash host stays a path
  });

  it("leaves URLs and anchors alone", () => {
    for (const r of ["https://x.dev/a.png", "mailto:a@b", "data:image/png;base64,AA", "//cdn/x", "#usage", ""]) {
      expect(ref(r)).toBeNull();
    }
  });
});

describe("a document in Files", () => {
  // A base only a #anchor resolves against, then the policy, ahead of every byte of the page.
  const PREAMBLE = `<base href="about:srcdoc"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'">`;
  const files: Record<string, string> = {
    "docs/guide.md": "# Guide\n\n## Set up\n\n![shot](img/a.png) [next](next.md) [site](https://x.dev) [up](#set-up)\n\n```ts\nconst a = 1;\n```\n",
    "docs/next.md": "# Next\n",
    "docs/page.html": "<!-- built -->\n<!DOCTYPE html><html><head><script>parent.fetch('/api/sessions')</script></head><body><h1>Page</h1></body></html>\n",
    "docs/other.htm": "<p>Other</p>\n",
    "docs/abrupt.html": "<!--><img src=\"https://x.dev/a.png\">--><!DOCTYPE html><p>a</p>\n",
    "docs/bang.html": "<!-- a --!><img src=\"https://x.dev/b.png\">--><!DOCTYPE html><p>b</p>\n",
    "media/clip.mp4": "",
    "media/song.flac": "",
  };
  let doc: FakeDocument;
  let explorer: typeof import("./explorer.js");
  const urls: string[] = [];
  let repo = false;
  const settled = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0)); };
  const viewer = () => doc.querySelector("#files-dialog")!.querySelector(".md");

  beforeEach(async () => {
    vi.resetModules();
    urls.length = 0;
    repo = false;
    doc = installPage();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => f());
    stubBrowser();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      const q = new URLSearchParams(url.slice(url.indexOf("?") + 1));
      if (url.startsWith("/api/explorer/git")) return Response.json({ branch: repo ? "main" : null, refs: [], commits: [], worktrees: [] });
      if (url.startsWith("/api/explorer/diff")) {
        return q.get("file")
          ? Response.json({ diff: "--- a/docs/next.md\n+++ b/docs/next.md\n@@ -1,2 +1,2 @@\n-# Old\n+# Next\n more\n" })
          : Response.json({ files: [{ status: "M", path: "docs/next.md", add: 1, del: 1 }] });
      }
      if (url.startsWith("/api/fs/ls")) {
        const dir = q.get("path") ?? "";
        const names = Object.keys(files).filter((p) => p.startsWith(dir ? `${dir}/` : "")).map((p) => p.slice(dir ? dir.length + 1 : 0));
        const entries = [...new Set(names.map((n) => n.split("/")[0]!))].map((n) => ({ name: n, dir: names.includes(n) ? false : true }));
        return Response.json({ entries });
      }
      const body = files[q.get("path") ?? ""];
      return body === undefined ? Response.json({ error: "no" }, { status: 404 }) : new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }));
    explorer = await import("./explorer.js");
  });

  afterEach(() => vi.unstubAllGlobals());

  describe("a Markdown file", () => {
    it("renders by default, its image from disk beside it, its link opening in Files", async () => {
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/guide.md");
      await settled();
      const md = viewer()!;
      expect(md.querySelector("h1")!.textContent).toBe("Guide");
      expect(md.querySelector("img")!.getAttribute("src")).toBe(`/api/fs/file?${new URLSearchParams({ root: "/w", path: "docs/img/a.png" })}`);
      expect(md.querySelector("pre")!.parentNode!.querySelector("button")!.textContent).toBe("Copy");
      const [next, site, anchor] = md.querySelectorAll("a");
      expect((site as unknown as HTMLAnchorElement).target).toBe("_blank");
      expect(next!.getAttribute("href")).toBe(`/api/fs/file?${new URLSearchParams({ root: "/w", path: "docs/next.md" })}`);
      const click = () => ({ button: 0, preventDefault: vi.fn() });
      const hash = click();
      anchor!.onclick!(hash as never); // the page's hash is the router's
      expect(hash.preventDefault).toHaveBeenCalled();
      next!.onclick!(click() as never);
      await settled();
      expect(viewer()!.querySelector("h1")!.textContent).toBe("Next");
    });

    it("shows the numbered source on Source, and stays there for the next file", async () => {
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/guide.md");
      await settled();
      const dialog = doc.querySelector("#files-dialog")!;
      button(dialog, "Source")!.onclick!(null as never);
      await settled();
      expect(viewer()).toBeNull();
      expect(dialog.querySelector('[data-line="1"]')!.textContent).toContain("# Guide");
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/next.md");
      await settled();
      expect(viewer()).toBeNull();
      expect(button(dialog, "Source")!.getAttribute("aria-pressed")).toBe("true");
    });

    it("opens on the source when a reference names a line", async () => {
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/guide.md", 3);
      await settled();
      expect(viewer()).toBeNull();
      expect(doc.querySelector("#files-dialog")!.querySelector('[data-line="3"]')).not.toBeNull();
    });

    it("renders a changed file at the diff's head, and Source is the toned diff", async () => {
      repo = true;
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/next.md");
      await settled();
      const md = viewer()!;
      expect(md.querySelectorAll("h1").map((el) => el.textContent)).toEqual(["Next"]);
      expect(urls.some((u) => u.startsWith("/api/explorer/diff") && u.includes("file="))).toBe(true);
      const dialog = doc.querySelector("#files-dialog")!;
      button(dialog, "Source")!.onclick!(null as never);
      await settled();
      expect(viewer()).toBeNull();
      expect(dialog.querySelectorAll(".bg-red-50").map((el) => el.textContent)).toEqual([expect.stringContaining("# Old")]);
    });
  });

  describe("an HTML page", () => {
    it("shows an HTML page as source until Preview, then in a sandbox that loads nothing", async () => {
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/page.html");
      await settled();
      const dialog = doc.querySelector("#files-dialog")!;
      expect(dialog.querySelector("iframe")).toBeNull();
      expect(dialog.querySelector('[data-line="2"]')!.textContent).toContain("<!DOCTYPE html>");
      expect(button(dialog, "Source")!.getAttribute("aria-pressed")).toBe("true");
      button(dialog, "Preview")!.onclick!(null as never);
      await settled();
      const frame = dialog.querySelector("iframe")!;
      expect(frame.getAttribute("sandbox")).toBe(""); // no allow-scripts, no allow-same-origin
      expect(frame.getAttribute("src")).toBeNull();
      expect(frame.getAttribute("srcdoc")).toBe(`${PREAMBLE}${files["docs/page.html"]}`); // the page untouched, after the policy
      expect(urls.filter((u) => u.startsWith("/api/fs/file"))).toHaveLength(2); // the viewer's own reads, nothing for the page

      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/other.htm");
      await settled();
      expect(dialog.querySelector("iframe")).toBeNull(); // Preview was for that page only
      expect(dialog.querySelector('[data-line="1"]')!.textContent).toContain("<p>Other</p>");
      button(dialog, "Preview")!.onclick!(null as never);
      await settled();
      expect(dialog.querySelector("iframe")!.getAttribute("srcdoc")).toBe(`${PREAMBLE}<p>Other</p>\n`);
    });

    it("puts the policy ahead of a comment the browser closes early, so nothing in it opens first", async () => {
      const dialog = doc.querySelector("#files-dialog")!;
      for (const path of ["docs/abrupt.html", "docs/bang.html"]) {
        explorer.openFiles({ id: "s", cwd: "/w" }, "/w", path);
        await settled();
        button(dialog, "Preview")!.onclick!(null as never);
        await settled();
        expect(dialog.querySelector("iframe")!.getAttribute("srcdoc")).toBe(PREAMBLE + files[path]!);
      }
    });

    it("keeps Preview to the file it was picked on, not a same-named page in another root or session", async () => {
      const dialog = doc.querySelector("#files-dialog")!;
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/page.html");
      await settled();
      button(dialog, "Preview")!.onclick!(null as never);
      await settled();
      expect(dialog.querySelector("iframe")).not.toBeNull();
      explorer.openFiles({ id: "s", cwd: "/w" }, "/elsewhere", "docs/page.html");
      await settled();
      expect(dialog.querySelector("iframe")).toBeNull();
      explorer.openFiles({ id: "t", cwd: "/w" }, "/w", "docs/page.html");
      await settled();
      expect(dialog.querySelector("iframe")).toBeNull();
    });

    it("opens an HTML page on the source when a reference names a line, even after Preview", async () => {
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/page.html");
      await settled();
      const dialog = doc.querySelector("#files-dialog")!;
      button(dialog, "Preview")!.onclick!(null as never);
      await settled();
      explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/page.html", 2);
      await settled();
      expect(dialog.querySelector("iframe")).toBeNull();
      expect(dialog.querySelector('[data-line="2"]')).not.toBeNull();
    });
  });

  it("plays audio and video in place, from the file route the player seeks by Range", async () => {
    const dialog = doc.querySelector("#files-dialog")!;
    explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "media/clip.mp4");
    await settled();
    const video = dialog.querySelector("video") as unknown as HTMLVideoElement;
    expect(video.src).toBe(`/api/fs/file?${new URLSearchParams({ root: "/w", path: "media/clip.mp4" })}`);
    expect(video.controls).toBe(true);
    expect(video.getAttribute("playsinline")).toBe("");
    vi.stubGlobal("MediaError", { MEDIA_ERR_NETWORK: 2, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 });
    // A failed load is not a missing decoder: Download would fail the same way.
    Object.assign(video, { error: { code: 2 } });
    video.onerror!(null as never);
    expect(dialog.querySelector("video")).toBeNull();
    expect(dialog.textContent).toContain("Could not load video.");
    expect(dialog.textContent).not.toContain("cannot play");

    explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "media/song.flac");
    await settled();
    const audio = dialog.querySelector("audio") as unknown as HTMLAudioElement;
    expect(audio.controls).toBe(true);
    expect(urls.some((u) => u.startsWith("/api/fs/file"))).toBe(false); // the element fetches, not the viewer
    Object.assign(audio, { error: { code: 4 } });
    audio.onerror!(null as never);
    expect(dialog.querySelector("audio")).toBeNull();
    expect(dialog.textContent).toContain("This browser cannot play this audio");
  });

  it("is a page per pane on a phone: a file opens the viewer, back, Esc and ‹ return to the tree", async () => {
    const browser = stubBrowser(true);
    const dialog = doc.querySelector("#files-dialog")!;
    const onPhone = (sel: string) => !dialog.querySelector(sel)!.classList.contains("max-md:hidden");
    explorer.openFiles({ id: "s", cwd: "/w" }, "/w");
    await settled();
    expect([onPhone("aside"), onPhone("section"), browser.depth()]).toEqual([true, false, 1]);
    const pick = async () => {
      button(dialog, "guide.md")!.onclick!(null as never);
      await settled();
      expect([onPhone("aside"), onPhone("section"), browser.depth()]).toEqual([false, true, 2]);
    };
    await pick();
    labelled(dialog, "Back to the files")!.onclick!(null as never);
    expect([onPhone("aside"), onPhone("section"), browser.depth()]).toEqual([true, false, 1]);
    await pick();
    (history as { back: () => void }).back(); // the system's back gesture
    expect([onPhone("aside"), onPhone("section"), dialog.open]).toEqual([true, false, true]);
    await pick();
    const esc = new Event("keydown", { cancelable: true });
    dialog.dispatchEvent(Object.assign(esc, { key: "Escape", isComposing: false }));
    expect([esc.defaultPrevented, onPhone("aside"), dialog.open, browser.depth()]).toEqual([true, true, true, 1]);
    await pick();
    dialog.close(); // ✕ spends the viewer's entry too
    await settled();
    expect(browser.depth()).toBe(1);
  });

  it("says a git error under no file's name, on the viewer page", async () => {
    repo = true;
    explorer.openFiles({ id: "s", cwd: "/w" }, "/w", "docs/next.md");
    await settled();
    const dialog = doc.querySelector("#files-dialog")!;
    vi.mocked(fetch).mockImplementation(async () => Response.json({ error: "git broke" }, { status: 500 }));
    explorer.openFiles({ id: "s", cwd: "/w" }, "/w"); // the same folder again: git is re-read
    await settled();
    const bar = dialog.querySelector("section")!.children[0]!;
    expect(bar.textContent).not.toContain("next.md");
    expect(dialog.textContent).toContain("git broke");
  });
});

describe("Pier's home in Files", () => {
  const ls: Record<string, { name: string; dir: boolean }[]> = {
    "": [{ name: "chains", dir: true }, { name: "memory", dir: true }],
    chains: [{ name: "61f51e91", dir: true }, { name: "main", dir: true }, { name: "gone", dir: true }],
    memory: ["2026-09-30.md", "2026-10-02.md", "2026-10-01.md"].map((name) => ({ name, dir: false })),
  };
  const settled = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r, 0)); };
  let doc: FakeDocument;

  beforeEach(async () => {
    vi.resetModules();
    doc = installPage();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    stubBrowser();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/chains") return Response.json({ chains: [{ id: "61f51e91", name: "security" }, { id: "main", name: "Main" }] });
      if (url.startsWith("/api/explorer/git")) return Response.json({ branch: null, refs: [], commits: [], worktrees: [] });
      return Response.json({ entries: ls[new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("path") ?? ""] ?? [] });
    }));
    const explorer = await import("./explorer.js");
    explorer.openFiles({ id: "s", cwd: "/home" }, "/home", "chains/61f51e91");
    await settled();
  });

  afterEach(() => vi.unstubAllGlobals());

  const rows = (dir: string): string[] => {
    const dialog = doc.querySelector("#files-dialog")!;
    const folder = dialog.querySelectorAll("summary").find((s) => s.textContent === dir)!.parentNode!;
    return folder.children[1]!.children.map((row) => (row.localName === "details" ? row.children[0]! : row).textContent);
  };

  it("names a chain's folder by the chain, its id beside it, an unknown one by its id", () => {
    expect(rows("chains")).toEqual(["gone", "Main" + "main", "security" + "61f51e91"]);
  });

  it("lists a memory folder's days newest first", async () => {
    const dialog = doc.querySelector("#files-dialog")!;
    const memory = dialog.querySelectorAll("summary").find((s) => s.textContent === "memory")!.parentNode as unknown as HTMLDetailsElement;
    memory.open = true;
    memory.ontoggle!(null as never);
    await settled();
    expect(rows("memory")).toEqual(["2026-10-02.md", "2026-10-01.md", "2026-09-30.md"]);
  });
});

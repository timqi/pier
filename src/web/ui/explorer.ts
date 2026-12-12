// The Files dialog: every way the workbench browses a directory or opens a
// file — the ⋯ menu, Agent → Browse files, a reference or attachment in chat.
// Read-only; in a git checkout a changed file is shown whole with its changes
// toned inline, never a bare patch.

import { ArrowDown, ArrowUp, ChevronDown, ChevronLeft, ChevronUp, Download, FoldVertical, Funnel, GitBranch, X, type IconNode } from "lucide";
import { icon } from "./icons.js";
import type { ChainList } from "../types.js";
import { getJson, mustGetJson } from "./api.js";
import { codePane, fileRows, type CodeRow } from "./code.js";
import { openPathMenu } from "./dir-picker.js";
import { $, addCodeCopy, basename, detailsRow, h, markdownBox } from "./dom.js";
import { BAND, btn, CONTROL_TRIGGER, empty, PANE, pageTitle, segmented } from "./form.js";
import { highlightCode, langFor } from "./highlight.js";
import { commitHint, hoverHint, openDiffPicker, type Commit } from "./ref-picker.js";
import { letterKey } from "./shortcut.js";

interface Entry { name: string; dir: boolean }
interface GitInfo {
  branch: string | null;
  refs: { name: string; subject: string }[];
  commits: Commit[];
  /** Every checkout of this repository, this one included — the folder menu. */
  worktrees: { path: string; branch?: string }[];
}

/** A relative path's folder, "" at the root. */
const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

const IMG_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|opus|m4a|aac|flac)$/i;
const VIDEO_EXT = /\.(mp4|m4v|webm|mov)$/i;
const MD_EXT = /\.(md|markdown)$/i;
const HTML_EXT = /\.html?$/i;

/** A previewed page loads nothing past its own bytes: no script, no fetch,
 *  no file through Pier's routes — only inline styles and `data:` media. */
const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'";

/** Prepended, never spliced: nothing in the page can open ahead of them, and
 *  a srcdoc document never enters quirks mode. Against an `about:srcdoc` base
 *  a `#anchor` scrolls in place and any other relative URL fails to resolve;
 *  the page's own `<base>` comes after `base-uri 'none'`. */
const previewDoc = (html: string): string =>
  `<base href="about:srcdoc"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">${html}`;

/** name-status letters, toned like every diff tool tones them. */
const STATUS_TONE: Record<string, string> = {
  A: "text-emerald-600", M: "text-amber-600", D: "text-red-600",
};

/** Auto-expanding the tree to every change stops helping past a screenful. */
const MAX_AUTO_EXPAND = 30;

type Segment = { start: number; end: number; tone: "add" | "del" | "mixed" };

/** Browser-local: where *this* workbench left off. */
type Prefs = { cwd: string; base: string; head: string };
const PREFS_KEY = "pier.filesPrefs";
const MAX_REMEMBERED = 50; // one entry per session; the oldest fall off

const allPrefs = (): Record<string, Prefs> => {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
    return raw && typeof raw === "object" ? (raw as Record<string, Prefs>) : {};
  } catch {
    return {}; // hand-edited or from an older shape — start over
  }
};

const readPrefs = (sessionId: string): Prefs | null => {
  const p: Partial<Prefs> | undefined = sessionId ? allPrefs()[sessionId] : undefined;
  return typeof p?.cwd === "string" && typeof p.base === "string" && typeof p.head === "string"
    ? { cwd: p.cwd, base: p.base, head: p.head }
    : null;
};

const writePrefs = (sessionId: string, p: Prefs): void => {
  const all = allPrefs();
  delete all[sessionId]; // re-insert last, so the prune drops the least recent
  all[sessionId] = p;
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED))) delete all[k];
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(all));
  } catch (err) {
    console.warn("Files: could not remember this folder", err); // quota, or a private window
  }
};

/** The head's chips — folder and branch — in the meta-chip vocabulary the chat
 *  heading's model chip already wears. */
const CHIP = "flex min-w-0 flex-none items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[12px]";

const chip = (label: string, tone: "indigo" | "neutral" = "indigo"): HTMLButtonElement =>
  btn(
    label,
    `${CHIP} cursor-pointer truncate text-left ${
      tone === "indigo"
        ? "bg-indigo-50 font-medium text-indigo-700 hover:bg-indigo-100"
        : "bg-neutral-100 text-neutral-600 hover:bg-neutral-200"
    }`,
  );

/** The chat a dialog is opened from: its id keys the remembered folder+diff,
 *  its cwd is where a bare open lands the first time. */
type FilesSession = { id: string; cwd: string } | undefined;

type Show = (session: FilesSession, dir?: string, select?: string, line?: number) => void;

/** Built on first open; a dialog, so it stacks over the chat or Settings and
 *  closing it leaves them as they were. */
let show: Show | undefined;
const dialog = (): Show => (show ??= createFilesDialog($<HTMLDialogElement>("#files-dialog")));

/** `dir` absolute, `select` relative to it (a file opened, or a folder
 *  unfolded), `line` revealed in the file. No `dir`: the session's last folder. */
export const openFiles: Show = (session, dir, select, line) => dialog()(session, dir, select, line);

/** The chord: one key opens the dialog and, pressed again, closes it. */
export function toggleFiles(session: FilesSession): void {
  const el = $<HTMLDialogElement>("#files-dialog");
  if (el.open) el.close();
  else openFiles(session);
}

/** Where an absolute path opens: under the session's cwd there, so the tree
 *  around it is the project's; anywhere else in its own folder. */
export function pathTarget(cwd: string, path: string): { root: string; select?: string } {
  if (cwd && path === cwd) return { root: cwd };
  const root = cwd && path.startsWith(`${cwd}/`) ? cwd : path.slice(0, path.lastIndexOf("/")) || "/";
  const select = path.slice(root === "/" ? 1 : root.length + 1);
  return select ? { root, select } : { root };
}

/** The absolute path a rendered document's `src`/`href` names, from the
 *  document's folder `dir`; null for a URL, an anchor or nothing. A leading
 *  `/` is the project root, as a repository host reads it, unless it is
 *  already a path under `root`. */
export function resolveRef(root: string, dir: string, ref: string): string | null {
  if (!ref || ref.startsWith("#") || ref.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(ref)) return null;
  let rel = ref.replace(/[?#].*$/s, "");
  try {
    rel = decodeURIComponent(rel);
  } catch {
    /* not percent-encoded — take the path as written */
  }
  const from = !rel.startsWith("/") ? dir : rel === root || rel.startsWith(`${root}/`) ? "" : root;
  const parts = from.split("/").filter(Boolean); // a root of "/" doubles no slash
  for (const seg of rel.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

/** GitHub's heading anchors, so a README's table of contents scrolls. */
const slug = (text: string): string =>
  text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

export function openPath(session: FilesSession, path: string, line?: number): void {
  const { root, select } = pathTarget(session?.cwd ?? "", path);
  openFiles(session, root, select, line);
}

function createFilesDialog(root: HTMLDialogElement): Show {
  let cwd = "";
  let sessionKey = ""; // whose folder+diff is on screen, and where it is saved
  let git: GitInfo = { branch: null, refs: [], commits: [], worktrees: [] };
  let base = "HEAD";
  let head = ""; // "" = working tree
  let changes = new Map<string, { status: string; add: number; del: number }>();
  let onlyChanged = true; // the diff is why you came; the full tree is one toggle away
  let mdSource = false; // for the dialog's life: a reviewer who asked for source keeps it
  let htmlPreview: string | null = null; // previewKey of the one page Preview was picked for; any other opens on source
  let collapsedAll = false;
  let compareOpen = false; // below md the compare band folds to one line, for the dialog's life
  let savedExpanded: string[] = []; // what "collapse all" will restore
  const expanded = new Set<string>();
  let selectedPath: string | null = null;
  let selectedRow: HTMLElement | null = null;
  /** `select`: opened by the row that renders it; its folder's listing says
   *  when there is no such row. */
  let pendingSelect: string | null = null;
  /** The line a reference named, revealed once the selected file renders. */
  let pendingLine: number | undefined;
  /** A `chains/` folder lists chains by id; read once per open, so a rename
   *  shows on the next. */
  let chainNames: Promise<Map<string, string>> | null = null;
  const namesOfChains = (): Promise<Map<string, string>> =>
    (chainNames ??= getJson<ChainList>("/api/chains", "Files could not name the chains").then((got) => {
      if (!got.ok) console.warn(got.error); // the folders keep their ids
      return new Map(got.ok ? got.value.chains.map((c) => [c.id, c.name]) : []);
    }));

  // flex-nowrap: two chips and a ✕ is one line at every width, and the head's
  // wrap exists for a tab row this view does not have.
  const header = h("header", "pagehead flex-nowrap");
  const compare = h("div", `${BAND} flex-col items-stretch gap-1.5 px-3 py-2.5 max-md:py-1`);
  const tree = h("div", "min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5");
  // Below md the panes lose their card: one page fills the screen edge to edge.
  const FULL_BLEED = "max-md:rounded-none max-md:border-0";
  const left = h("aside", `${PANE} ${FULL_BLEED} w-64 flex-none text-[13px] leading-5 max-md:min-h-0 max-md:w-full max-md:flex-1`, compare, tree);
  /** The viewer's own title band — outside the scroller, so a path over code
   *  needs no sticky layer and the pane's material stays one surface. */
  const bar = h("div", `${BAND} flex-wrap gap-2 px-4 py-2.5 font-mono text-[12px] text-neutral-500 max-md:gap-1 max-md:px-1 max-md:py-0`);
  const back = h("button", "icon-btn md:hidden max-md:h-11 max-md:w-11", icon(ChevronLeft, "h-4.5 w-4.5")) as HTMLButtonElement;
  back.type = "button";
  back.title = "Back to the files";
  back.setAttribute("aria-label", "Back to the files");
  const viewer = h("div", "h-full min-w-0 overflow-auto");
  // pointer-events: only the marks catch clicks — the strip sits over the
  // viewer's scrollbar, which must stay draggable through it.
  const minimap = h("div", "pointer-events-none absolute inset-y-1 right-0.5 z-20 hidden w-2");
  // The scroller and the strip share one box, so a mark's proportional top is
  // the viewer's own and never the band's.
  const stage = h("div", "relative min-h-0 flex-1", viewer, minimap);
  // min-h-0: stacked below md the pane is a column item, whose auto minimum
  // is its content — without this it grows past the view and nothing scrolls.
  const right = h("section", `${PANE} ${FULL_BLEED} min-h-0 min-w-0 flex-1 max-md:hidden`, bar, stage);
  root.append(header, h("div", "flex min-h-0 flex-1 gap-3 px-4 pb-4 pt-1 max-md:flex-col max-md:p-0", left, right));

  /** Below md the tree and the viewer are a page each, the viewer shown while
   *  a file or a message is open in it; above md both always are. */
  let viewing = false;
  /** A same-URL history entry stands for the viewer page, so the system's back
   *  returns to the tree; the router listens to `hashchange`, which it never fires. */
  let pushed = false;
  const ours = (): boolean => pushed && (history.state as { pierFiles?: boolean } | null)?.pierFiles === true;
  const showPage = (next: boolean): void => {
    viewing = next;
    left.classList.toggle("max-md:hidden", next);
    right.classList.toggle("max-md:hidden", !next);
    if (next && !pushed && matchMedia("(width < 48rem)").matches) {
      history.pushState({ pierFiles: true }, "");
      pushed = true;
    }
  };
  /** ‹, Esc and Android's back: the entry is spent, and popstate shows the tree. */
  const leaveViewer = (): void => {
    if (ours()) return history.back();
    pushed = false;
    showPage(false);
  };
  back.onclick = leaveViewer;
  // iOS's swipe back. On the tree the entry outlived its viewer (a link to a
  // folder), so back means what it would have without it: leave Files.
  window.addEventListener("popstate", () => {
    if (!pushed || !root.open) return;
    pushed = false;
    if (viewing) showPage(false);
    else root.close();
  });
  // Esc at the key, as Charter takes it: Chrome stops letting `cancel` be
  // refused on a second Esc with no click between.
  const inViewer = (): boolean => viewing && matchMedia("(width < 48rem)").matches;
  root.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || ev.isComposing || !inViewer()) return;
    ev.preventDefault();
    leaveViewer();
  });
  root.addEventListener("cancel", (ev) => {
    if (!inViewer()) return;
    ev.preventDefault();
    leaveViewer();
  });

  /** Two route families, one question: what git knows about this root
   *  (web/explorer.ts) and what is on disk under it (web/fs.ts). */
  const api = (ep: "git" | "diff", params: Record<string, string>): string =>
    `/api/explorer/${ep}?${new URLSearchParams({ root: cwd, ...params })}`;
  const fsApi = (ep: "ls" | "file", params: Record<string, string>): string =>
    `/api/fs/${ep}?${new URLSearchParams({ root: cwd, ...params })}`;

  const note = (text: string, tone = "text-neutral-400"): HTMLElement =>
    h("p", `px-3 py-2 text-[13px] ${tone}`, text);

  /** A whole pane's worth of nothing — the Console's placeholder, centred. */
  const placeholder = (text: string): HTMLElement =>
    h("div", "flex h-full items-center justify-center p-6", empty(text));

  /** A message in the viewer's place, under the path it is about or none,
   *  brought forward on a phone rather than left behind the tree. */
  const say = (text: string, path?: string): void => {
    clearDiffChrome();
    viewer.classList.remove("flex", "flex-col");
    setTitle(path);
    viewer.replaceChildren(placeholder(text));
    showPage(true);
  };

  /** The changed-only filter is a git question; without a repo it is not in
   *  force, so nothing may be described as hidden by it. */
  const filtering = (): boolean => onlyChanged && git.branch !== null;

  // --- tree ---------------------------------------------------------------------------

  const changesUnder = (dir: string): number => {
    let n = 0;
    for (const p of changes.keys()) if (p.startsWith(`${dir}/`)) n++;
    return n;
  };

  /** Phantom rows for deleted paths, so every change stays reachable. */
  function rowsFor(path: string, entries: Entry[], chains?: Map<string, string>): HTMLElement[] {
    const names = new Set(entries.map((e) => e.name));
    const prefix = path ? `${path}/` : "";
    for (const [p, c] of changes) {
      if (c.status !== "D" || !p.startsWith(prefix)) continue;
      const seg = p.slice(prefix.length).split("/")[0]!;
      if (names.has(seg)) continue;
      names.add(seg);
      entries.push({ name: seg, dir: p.slice(prefix.length).includes("/") });
    }
    let list = entries;
    // No repo → nothing could pass the filter, so it must not apply (the
    // funnel toggle only renders for git projects).
    if (filtering()) {
      list = entries.filter((e) =>
        e.dir ? changesUnder(`${prefix}${e.name}`) > 0 : changes.has(`${prefix}${e.name}`),
      );
    }
    const label = (e: Entry): string => (e.dir && chains?.get(e.name)) || e.name;
    // A memory folder's files are its days: the newest is the one wanted.
    const newestFirst = basename(path) === "memory";
    list.sort((a, b) =>
      Number(b.dir) - Number(a.dir) ||
      (newestFirst && !a.dir ? b.name.localeCompare(a.name) : label(a).localeCompare(label(b))));
    if (pendingSelect && parentOf(pendingSelect) === path && !names.has(basename(pendingSelect))) {
      say(`No such file: ${pendingSelect}`, pendingSelect);
      pendingSelect = null;
    }
    return list.map((e) =>
      e.dir ? dirNode(`${prefix}${e.name}`, e.name, chains?.get(e.name)) : fileRow(`${prefix}${e.name}`, e.name));
  }

  async function entriesInto(box: HTMLElement, path: string): Promise<void> {
    try {
      const [{ entries }, chains] = await Promise.all([
        mustGetJson<{ entries: Entry[] }>(fsApi("ls", { path }), "could not list this folder"),
        basename(path) === "chains" ? namesOfChains() : undefined,
      ]);
      box.replaceChildren(...rowsFor(path, entries, chains));
      if (!box.childElementCount) box.append(note(filtering() ? "No changes." : "Empty."));
    } catch (err) {
      // A directory deleted in the working tree still has diffable children.
      const phantoms = rowsFor(path, []);
      if (phantoms.length) box.replaceChildren(...phantoms);
      else box.replaceChildren(note(String(err), "text-red-600"));
    }
  }

  /** `chain`: the folder is that chain's, shown by its name with the id beside it. */
  function dirNode(path: string, name: string, chain?: string): HTMLElement {
    const n = changesUnder(path);
    const label = chain
      ? [h("span", "truncate", chain), h("span", "flex-none font-mono text-[11px] text-neutral-400", name)]
      : [h("span", "truncate", name)];
    if (n) label.push(h("span", "ml-auto flex-none rounded-full bg-amber-100/80 px-1.5 font-mono text-[11px] font-semibold text-amber-700", String(n)));
    const { el, summary } = detailsRow("", label);
    summary.className += " rounded-lg px-2 py-1 transition-colors hover:bg-neutral-100";
    const children = h("div", "pl-3");
    el.append(children);
    let loaded = false;
    const load = (): void => {
      if (loaded) return;
      loaded = true;
      children.append(note("…"));
      void entriesInto(children, path);
    };
    el.ontoggle = () => {
      expanded[el.open ? "add" : "delete"](path);
      if (el.open) load();
    };
    // The changed-only filter is a flat list of changes — everything unfolds.
    // A plain directory opens its first level only: one below may be node_modules.
    const autoOpen = git.branch ? onlyChanged : !path.includes("/");
    if (path === pendingSelect) pendingSelect = null; // a folder was named: unfolded, nothing to view
    if ((autoOpen && !collapsedAll) || expanded.has(path)) {
      el.open = true;
      load();
    }
    return el;
  }

  /** Agent's nav says "selected" this way too. */
  function markSelected(row: HTMLElement): void {
    selectedRow?.classList.remove("bg-indigo-50", "font-medium", "text-indigo-700");
    selectedRow = row;
    row.classList.add("bg-indigo-50", "font-medium", "text-indigo-700");
  }

  function fileRow(path: string, name: string): HTMLElement {
    const status = changes.get(path)?.status;
    const row = h("button", "flex w-full cursor-pointer items-center gap-1.5 rounded-lg py-1 pl-6 pr-2 text-left transition-colors hover:bg-neutral-100", h("span", "truncate", name));
    if (status) row.append(h("span", `ml-auto flex-none font-mono text-[11px] font-semibold ${STATUS_TONE[status] ?? "text-neutral-500"}`, status));
    row.title = path;
    if (path === selectedPath) markSelected(row);
    if (path === pendingSelect) {
      pendingSelect = null;
      selectedPath = path;
      markSelected(row);
      showPage(true);
      void view(path);
    }
    row.onclick = () => {
      markSelected(row);
      selectedPath = path;
      showPage(true);
      void view(path);
    };
    return row;
  }

  const renderTree = (): void => void entriesInto(tree, "");

  // --- viewer -------------------------------------------------------------------------

  /** "+n −m" — the counts as color, no prose. */
  const countChips = (add: number, del: number): HTMLElement[] => [
    ...(add ? [h("span", "flex-none font-mono text-[11px] font-semibold text-emerald-600", `+${add}`)] : []),
    ...(del ? [h("span", "flex-none font-mono text-[11px] font-semibold text-red-600", `−${del}`)] : []),
  ];

  /** The band over the viewer: which file, what changed in it, what may be
   *  done with it. Empty when nothing is open. */
  function setTitle(path?: string, download = false, ...extra: HTMLElement[]): void {
    // An empty band is a rule drawn for nothing; a phone's still holds the way back.
    bar.classList.toggle("md:hidden", !path);
    if (!path) return bar.replaceChildren(back);
    const change = changes.get(path);
    // Sized from nothing, so a phone truncates the name before it wraps the tail.
    const name = h("span", "min-w-0 flex-1 basis-0 truncate md:hidden", basename(path));
    name.title = path;
    const parts: HTMLElement[] = [back, h("span", "min-w-0 truncate max-md:hidden", path), name];
    if (change) {
      parts.push(h("span", `flex-none font-semibold ${STATUS_TONE[change.status] ?? ""}`, change.status));
      parts.push(...countChips(change.add, change.del));
    }
    const tail = h("div", "ml-auto flex flex-none items-center gap-2");
    tail.append(...extra);
    if (download) {
      // A phone's band has room for the glyph, not the word.
      const link = (cls: string): HTMLAnchorElement => {
        const a = document.createElement("a");
        a.className = cls;
        a.href = fsApi("file", { path, download: "1" });
        a.download = basename(path);
        return a;
      };
      const dl = link("btn flex-none text-[12px] max-md:hidden");
      dl.textContent = "Download";
      const glyph = link("icon-btn md:hidden max-md:h-11 max-md:w-11");
      glyph.title = "Download";
      glyph.setAttribute("aria-label", "Download");
      glyph.append(icon(Download, "h-4.5 w-4.5"));
      tail.append(dl, glyph);
    }
    bar.replaceChildren(...parts, tail);
  }

  /** No common edge means the line was rewritten, which the row tone already says. */
  function markIntraline(rows: CodeRow[]): void {
    let i = 0;
    while (i < rows.length) {
      if (rows[i]!.tone !== "del") {
        i++;
        continue;
      }
      const dels = i;
      while (i < rows.length && rows[i]!.tone === "del") i++;
      const adds = i;
      while (i < rows.length && rows[i]!.tone === "add") i++;
      const pairs = Math.min(adds - dels, i - adds);
      for (let k = 0; k < pairs; k++) {
        const del = rows[dels + k]!;
        const add = rows[adds + k]!;
        const max = Math.min(del.text.length, add.text.length);
        let p = 0;
        while (p < max && del.text[p] === add.text[p]) p++;
        let s = 0;
        while (s < max - p && del.text[del.text.length - 1 - s] === add.text[add.text.length - 1 - s]) s++;
        if (p + s === 0) continue;
        del.mark = [p, del.text.length - s];
        add.mark = [p, add.text.length - s];
      }
    }
  }

  const diffNav = createDiffNav();

  /** The affordances that belong to a diff and to nothing else: the heatmap
   *  strip and the change stepper (whose keys go quiet with it). */
  function clearDiffChrome(): void {
    minimap.classList.add("hidden");
    minimap.replaceChildren();
    diffNav.set([], []);
  }

  /** The named line, tinted and scrolled to the middle once the pane is in. */
  function reveal(path: string, pane: HTMLElement): HTMLElement {
    const line = path === selectedPath ? pendingLine : undefined;
    if (line === undefined) return pane;
    pendingLine = undefined;
    const row = pane.querySelector<HTMLElement>(`[data-line="${String(line)}"]`);
    row?.classList.add("bg-indigo-100");
    requestAnimationFrame(() => row?.scrollIntoView({ block: "center" }));
    return pane;
  }

  /** Stale-response guard: only the newest view() may touch the viewer — a
   *  slow fetch for the last file must not overwrite the one now selected. */
  let viewSeq = 0;
  const current = (seq: number): boolean => seq === viewSeq;

  const previewKey = (path: string): string => `${sessionKey}\n${cwd}\n${path}`;
  /** Markdown renders unless Source was picked, HTML only once Preview was;
   *  a reference naming a line opens either on the source, which has lines. */
  const renders = (path: string): boolean => {
    if (path === selectedPath && pendingLine !== undefined) return false;
    if (MD_EXT.test(path)) return !mdSource;
    return HTML_EXT.test(path) && htmlPreview === previewKey(path);
  };

  /** Re-views on a pick, so the choice reads the same for a diff and a file. */
  function renderToggle(path: string, rendered: boolean): HTMLElement[] {
    const md = MD_EXT.test(path);
    if (!md && !HTML_EXT.test(path)) return [];
    const el = segmented([[md ? "Rendered" : "Preview", "rendered"], ["Source", "source"]], rendered ? "rendered" : "source", (key) => {
      if ((key === "rendered") === rendered) return;
      if (md) mdSource = key === "source";
      else htmlPreview = key === "rendered" ? previewKey(path) : null;
      void view(path);
    });
    el.classList.add("font-sans");
    return [el];
  }

  /** Fills the viewer with the file as its reader sees it. */
  function showRendered(text: string, path: string): void {
    if (MD_EXT.test(path)) return void viewer.replaceChildren(mdPane(text, path));
    viewer.replaceChildren(htmlPane(text));
    viewer.classList.add("flex", "flex-col");
  }

  /** An empty `sandbox` gives the page an opaque origin with scripts, forms,
   *  popups and top navigation off: no cookie, no API, no same-origin reach. */
  function htmlPane(text: string): HTMLElement {
    const frame = document.createElement("iframe");
    frame.className = "h-full w-full bg-white";
    frame.setAttribute("sandbox", "");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("title", "HTML preview");
    frame.setAttribute("srcdoc", previewDoc(text));
    return frame;
  }

  /** A document as the reader sees it. Its own links stay in Files, an image
   *  loads from disk beside it; a URL opens in a new tab (markdownBox). */
  function mdPane(text: string, path: string): HTMLElement {
    const box = markdownBox(text);
    box.className = "md mx-auto max-w-3xl px-6 py-5 text-sm leading-relaxed max-md:px-4";
    void highlightCode(box);
    addCodeCopy(box);
    const dir = `${cwd}/${parentOf(path)}`; // resolveRef drops the empty segments
    const fileOf = (abs: string): string => {
      const t = pathTarget(cwd, abs);
      return `/api/fs/file?${new URLSearchParams({ root: t.root, path: t.select ?? "" })}`;
    };
    for (const img of box.querySelectorAll("img")) {
      const abs = resolveRef(cwd, dir, img.getAttribute("src") ?? "");
      if (abs) img.setAttribute("src", fileOf(abs));
    }
    for (const a of box.querySelectorAll("a")) {
      const href = a.getAttribute("href") ?? "";
      if (href.startsWith("#")) {
        // The page's hash is the workbench's router; an anchor must not reach it.
        a.onclick = (e) => {
          e.preventDefault();
          let id = href.slice(1);
          try {
            id = decodeURIComponent(id);
          } catch {
            /* not percent-encoded — match the anchor as written */
          }
          id = id.toLowerCase();
          const heading = [...box.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")]
            .find((el) => slug(el.textContent ?? "") === id);
          heading?.scrollIntoView({ block: "start" });
        };
        continue;
      }
      const abs = resolveRef(cwd, dir, href);
      if (!abs) continue;
      a.setAttribute("href", fileOf(abs)); // what a middle-click opens: the file itself
      a.onclick = (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        const t = pathTarget(cwd, abs);
        showIn(sessionNow, t.root, t.select);
      };
    }
    return box;
  }

  function view(path: string): Promise<void> {
    const seq = ++viewSeq;
    return changes.has(path) ? viewDiff(path, seq) : viewPlain(path, seq);
  }

  async function viewPlain(path: string, seq: number): Promise<void> {
    if (!current(seq)) return; // reached as a stale viewDiff's fallback
    clearDiffChrome();
    const url = fsApi("file", { path });
    const body = h("div", "min-w-0");
    viewer.classList.remove("flex", "flex-col");
    const rendered = renders(path);
    setTitle(path, true, ...renderToggle(path, rendered));
    viewer.replaceChildren(body);
    if (IMG_EXT.test(path)) {
      const img = h("img", "max-w-full p-4") as HTMLImageElement;
      img.src = url;
      img.onerror = () => body.replaceChildren(note("Could not load image.", "text-red-600"));
      return void body.append(img);
    }
    if (AUDIO_EXT.test(path) || VIDEO_EXT.test(path)) {
      const video = VIDEO_EXT.test(path);
      const media = (video ? h("video", "max-h-[70vh] max-w-full") : h("audio", "w-full")) as HTMLMediaElement;
      // Without it an iPhone takes the video full-screen on play.
      if (video) media.setAttribute("playsinline", "");
      media.controls = true;
      media.preload = "metadata";
      media.src = url;
      // Only SRC_NOT_SUPPORTED means no decoder; a 404 or a dropped connection
      // is a load failure, which Download would not get past either.
      media.onerror = () => {
        const kind = video ? "video" : "audio";
        const unplayable = media.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED;
        body.replaceChildren(note(
          unplayable ? `This browser cannot play this ${kind} — use Download.` : `Could not load ${kind}.`,
          "text-red-600",
        ));
      };
      const box = h("div", "p-4");
      box.append(media);
      return void body.append(box);
    }
    if (path.toLowerCase().endsWith(".pdf")) {
      const frame = document.createElement("iframe");
      frame.className = "h-full w-full";
      frame.src = url;
      viewer.replaceChildren(frame);
      viewer.classList.add("flex", "flex-col");
      return;
    }
    body.append(note("…"));
    const res = await fetch(url);
    if (!current(seq)) return;
    if (!res.ok) {
      const { error } = (await res.json().catch(() => ({}))) as { error?: string };
      return void body.replaceChildren(note(error ?? `HTTP ${res.status}`, "text-red-600"));
    }
    if (!(res.headers.get("content-type") ?? "").startsWith("text/plain")) {
      return void body.replaceChildren(note("Binary file — use Download."));
    }
    const text = await res.text();
    if (!current(seq)) return;
    if (rendered) return showRendered(text, path);
    const rows = fileRows(text);
    const lang = await langFor(path); // first file of the session waits for hljs
    if (!current(seq)) return;
    body.replaceChildren(reveal(path, codePane(rows, lang)));
  }

  /** `+`/`-`/context off the wire, two number columns on screen. The request
   *  asks for a huge context radius, so one hunk usually carries the whole file. */
  function parseDiff(diff: string): CodeRow[] {
    const rows: CodeRow[] = [];
    let oldN = 0;
    let newN = 0;
    let inHunk = false;
    const lines = diff.split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (const line of lines) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        if (inHunk) rows.push({ nums: ["", ""], text: "⋯", tone: "" }); // a gap the context didn't cover
        [oldN, newN] = [Number(hunk[1]), Number(hunk[2])];
        inHunk = true;
        continue;
      }
      if (!inHunk || line.startsWith("\\")) continue; // headers, "\ No newline…"
      if (line.startsWith("+")) rows.push({ nums: ["", newN++], text: line.slice(1), tone: "add" });
      else if (line.startsWith("-")) rows.push({ nums: [oldN++, ""], text: line.slice(1), tone: "del" });
      else rows.push({ nums: [oldN++, newN++], text: line.slice(1), tone: "" });
    }
    return rows;
  }

  /** Contiguous toned runs — one entry per change site, for the nav and map. */
  function segmentsOf(rows: CodeRow[]): Segment[] {
    const segs: Segment[] = [];
    for (let i = 0; i < rows.length; i++) {
      const tone = rows[i]!.tone;
      if (!tone) continue;
      const last = segs.at(-1);
      if (last && last.end === i - 1) {
        last.end = i;
        if ((tone === "add" && last.tone === "del") || (tone === "del" && last.tone === "add")) last.tone = "mixed";
      } else {
        segs.push({ start: i, end: i, tone });
      }
    }
    return segs;
  }

  const SEG_TONE: Record<Segment["tone"], string> = {
    add: "bg-emerald-400", del: "bg-red-400", mixed: "bg-amber-400",
  };

  /** The heatmap strip: every change site as a proportional, clickable mark. */
  function renderMinimap(segs: Segment[], total: number, rowEls: HTMLElement[]): void {
    minimap.replaceChildren(...segs.map((s) => {
      // map-mark: the height is the diff's, so the phone's 44px floor (style.css)
      // must not reach it.
      const mark = h("button", `map-mark pointer-events-auto absolute left-1/2 w-1 -translate-x-1/2 cursor-pointer rounded-full ${SEG_TONE[s.tone]}`);
      mark.style.top = `${(s.start / total) * 100}%`;
      mark.style.height = `${Math.max(0.4, ((s.end - s.start + 1) / total) * 100)}%`;
      mark.title = `line ${rowsLabel(rowEls, s.start)}`;
      mark.onclick = () => rowEls[s.start]!.scrollIntoView({ block: "center" });
      return mark;
    }));
    minimap.classList.remove("hidden");
  }

  const rowsLabel = (rowEls: HTMLElement[], i: number): string =>
    rowEls[i]?.querySelector("span")?.textContent?.trim() || String(i + 1);

  /** Built once and refilled per file: a bare-letter binding is never unbound,
   *  so a nav per diff would stack a listener per file opened. */
  function createDiffNav(): { el: HTMLElement; set: (segs: Segment[], rowEls: HTMLElement[]) => void } {
    let segs: Segment[] = [];
    let rowEls: HTMLElement[] = [];
    let idx = -1;
    const counter = h("span", "flex-none text-[11px] text-neutral-400");
    const go = (d: number): void => {
      if (!segs.length) return;
      idx = (idx + d + segs.length) % segs.length;
      rowEls[segs[idx]!.start]!.scrollIntoView({ block: "center" });
      counter.textContent = `${idx + 1}/${segs.length}`;
    };
    // The keys are this view's only while it is on screen with a diff in it.
    const live = (): boolean => segs.length > 0 && root.open;
    const arrow = (glyph: IconNode, d: number, label: string, keys: [string, string]): HTMLElement => {
      const el = h("button", "icon-btn flex-none", icon(glyph));
      el.onclick = () => go(d);
      letterKey(el, keys, label, () => go(d), live);
      return el;
    };
    return {
      el: h(
        "div",
        "flex flex-none items-center gap-1",
        counter,
        arrow(ArrowUp, -1, "Previous change", ["p", "k"]),
        arrow(ArrowDown, 1, "Next change", ["n", "j"]),
      ),
      set(next, rows) {
        segs = next;
        rowEls = rows;
        idx = -1;
        counter.textContent = `${next.length} change${next.length === 1 ? "" : "s"}`;
      },
    };
  }

  async function viewDiff(path: string, seq: number): Promise<void> {
    clearDiffChrome();
    viewer.classList.remove("flex", "flex-col");
    const deleted = changes.get(path)?.status === "D";
    const canDownload = !deleted;
    const rendered = renders(path);
    const toggle = renderToggle(path, rendered);
    setTitle(path, canDownload, ...toggle);
    viewer.replaceChildren(note("…"));
    try {
      const { diff } = await mustGetJson<{ diff: string }>(
        api("diff", { base, head, file: path, context: "99999" }),
        "could not read this diff",
      );
      if (!current(seq)) return;
      if (!diff || /^Binary files /m.test(diff)) return viewPlain(path, seq); // mode-only change, or an image
      const rows = parseDiff(diff);
      if (rendered) {
        // The diff's context covers the whole file, so its side of the picked
        // head is the document at that head — the old side when it is gone.
        const drop = deleted ? "add" : "del";
        const text = rows.filter((r) => r.tone !== drop && r.nums.some((n) => n !== "")).map((r) => r.text).join("\n");
        return showRendered(text, path);
      }
      markIntraline(rows);
      const lang = await langFor(path); // first file of the session waits for hljs
      if (!current(seq)) return;
      const pane = reveal(path, codePane(rows, lang));
      const rowEls = [...pane.children] as HTMLElement[];
      const segs = segmentsOf(rows);
      diffNav.set(segs, rowEls);
      setTitle(path, canDownload, ...toggle, diffNav.el);
      viewer.replaceChildren(pane);
      renderMinimap(segs, rows.length, rowEls);
    } catch (err) {
      if (!current(seq)) return;
      setTitle(path);
      viewer.replaceChildren(note(String(err), "text-red-600"));
    }
  }

  // --- compare (what ↔ what produced this diff) -----------------------------------------

  /** head/base as one commit's own diff, when that is what they encode. */
  const pickedCommit = (): string => (head && base === `${head}~1` ? head : "");

  const pickedSubject = (): string => git.commits.find((c) => c.hash === pickedCommit())?.subject ?? "";

  /** The diff's name — what the picker produced, worn as the control. A bare
   *  hash says nothing, so a picked commit wears its subject too. */
  const diffLabel = (): string =>
    pickedCommit()
      ? `${pickedCommit()} — ${pickedSubject() || "commit"}`
      : `${base} ↔ ${head || "working tree"}`;

  const iconToggle = (glyph: IconNode, hint: string, active: boolean, onClick: () => void): HTMLElement => {
    const el = h("button", `icon-btn ${active ? "bg-indigo-50 text-indigo-700 hover:bg-indigo-100 hover:text-indigo-700" : ""}`);
    el.append(icon(glyph));
    el.title = hint;
    el.setAttribute("aria-label", hint);
    el.setAttribute("aria-pressed", String(active));
    el.onclick = onClick;
    return el;
  };

  function renderCompare(): void {
    const funnel = iconToggle(Funnel, "Show only files that differ", onlyChanged, () => {
      onlyChanged = !onlyChanged;
      renderCompare();
      renderTree();
    });
    const fold = iconToggle(FoldVertical, collapsedAll ? "Restore folders" : "Collapse all folders", collapsedAll, () => {
      collapsedAll = !collapsedAll;
      if (collapsedAll) {
        savedExpanded = [...expanded];
        expanded.clear();
      } else {
        for (const p of savedExpanded) expanded.add(p); // manual opens survive the merge
      }
      renderCompare();
      renderTree();
    });
    // No repo → nothing git-shaped is drawn: the tree is the whole answer.
    compare.classList.toggle("hidden", !git.branch);
    compare.classList.toggle("flex", !!git.branch);
    if (!git.branch) return void compare.replaceChildren();
    const picker = btn(diffLabel(), `${CONTROL_TRIGGER} font-mono`);
    if (pickedCommit()) {
      const c = git.commits.find((x) => x.hash === pickedCommit());
      hoverHint(picker, () => (c ? commitHint(c) : ""));
    } else {
      picker.title = "Choose what to diff";
    }
    picker.onclick = async () => {
      await refreshGit(); // a commit made since the view opened must be pickable
      openDiffPicker(
        picker,
        git,
        { base, head },
        (b, hd) => {
          base = b;
          head = hd;
          void applyRefs();
        },
        defaultBase(),
      );
    };
    let [adds, dels] = [0, 0];
    for (const c of changes.values()) {
      adds += c.add;
      dels += c.del;
    }
    const tally = (): HTMLElement[] => [
      h("span", "flex-none text-[11px] text-neutral-400", `${changes.size} changed file${changes.size === 1 ? "" : "s"}`),
      ...countChips(adds, dels),
    ];
    // Below md the band folds to one line, the diff and its tally, and unfolds
    // to the picker and the filters: the list page is the tree's.
    const toggleCompare = (): void => {
      compareOpen = !compareOpen;
      renderCompare();
    };
    const summary = h("button", "flex w-full cursor-pointer items-center gap-1.5 pl-0.5 text-left md:hidden",
      h("span", "min-w-0 truncate font-mono text-[12px] text-neutral-600", diffLabel()),
      ...tally(),
      icon(ChevronDown, "ml-auto h-4 w-4 text-neutral-400"));
    summary.setAttribute("aria-expanded", "false");
    summary.onclick = toggleCompare;
    const refold = h("button", "icon-btn md:hidden", icon(ChevronUp, "h-4 w-4"));
    refold.title = "Fold the diff";
    refold.setAttribute("aria-label", "Fold the diff");
    refold.setAttribute("aria-expanded", "true");
    refold.onclick = toggleCompare;
    const folded = compareOpen ? "" : "max-md:hidden";
    picker.className += ` ${folded}`;
    compare.replaceChildren(
      ...(compareOpen ? [] : [summary]),
      picker,
      h("div", `flex items-center gap-1.5 pl-0.5 ${folded}`,
        ...tally(),
        h("span", "ml-auto"),
        funnel,
        fold,
        ...(compareOpen ? [refold] : [])));
  }

  /** Written on every change, not on close: the view is an overlay and its ✕
   *  is one of several ways out (a hash change, a closed tab). */
  const remember = (): void => {
    if (sessionKey && cwd) writePrefs(sessionKey, { cwd, base, head });
  };

  /** A remembered ref may be gone — a merged branch, a commit past the log
   *  window. Fall back to the default diff rather than open on a git error. */
  const usableRef = (ref: string): boolean => {
    const name = ref.replace(/~\d+$/, "");
    return !name || name === "HEAD" || git.refs.some((r) => r.name === name) ||
      git.commits.some((c) => c.hash === name);
  };

  async function loadChanges(): Promise<void> {
    changes = new Map();
    if (!git.branch) return;
    const { files } = await mustGetJson<{ files: { status: string; path: string; add: number; del: number }[] }>(
      api("diff", { base, head }),
      "could not read what changed",
    );
    for (const f of files) changes.set(f.path, { status: f.status, add: f.add, del: f.del });
    // Unfold the tree down to every change — the badge trail, pre-walked.
    if (changes.size <= MAX_AUTO_EXPAND) {
      for (const p of changes.keys()) {
        const parts = p.split("/");
        for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join("/"));
      }
    }
  }

  async function applyRefs(): Promise<void> {
    remember();
    try {
      await loadChanges();
    } catch (err) {
      renderCompare();
      tree.replaceChildren(note(String(err), "text-red-600"));
      return;
    }
    renderCompare();
    renderTree();
    if (selectedPath) void view(selectedPath);
  }

  // --- header + orchestration ----------------------------------------------------------

  function renderHeader(): void {
    // A phone has no room for the path and no tooltip to recover it, so the
    // chip wears the folder's name there and the whole path above md.
    const cwdChip = chip("", "neutral");
    cwdChip.className += " max-w-72";
    cwdChip.append(
      h("span", "truncate max-md:hidden", cwd || "Choose a folder…"),
      h("span", "truncate md:hidden", cwd ? basename(cwd) : "Choose a folder…"),
    );
    cwdChip.title = cwd ? `${cwd} — switch folder` : "Choose a folder";
    // Every checkout of this repository, and nothing else; other directories
    // are one "Browse…" away.
    cwdChip.onclick = () =>
      openPathMenu(
        cwdChip,
        git.worktrees.map((w) => ({ path: w.path, ...(w.branch ? { hint: w.branch } : {}) })),
        cwd || undefined,
        (dir) => showIn(sessionNow, dir),
      );
    const closeBtn = h("button", "icon-btn ml-auto", icon(X)) as HTMLButtonElement;
    closeBtn.type = "button";
    closeBtn.title = "Close Files";
    closeBtn.setAttribute("aria-label", "Close Files");
    closeBtn.onclick = () => root.close();
    // No branch chip without a repo: the compare block names that absence, and
    // a head saying it too is one level of hierarchy saying it twice.
    const branch = git.branch
      ? [h("span", `${CHIP} bg-neutral-100 text-neutral-600`, icon(GitBranch), h("span", "truncate", git.branch))]
      : [];
    header.replaceChildren(pageTitle("Files"), cwdChip, ...branch, closeBtn);
  }

  /** A commit made in a terminal is invisible here and nothing pushes it. */
  async function refreshGit(): Promise<void> {
    if (!cwd) return;
    try {
      git = await mustGetJson<GitInfo>(api("git", {}), "could not read this repository");
      renderHeader(); // the branch may have moved too
    } catch (err) {
      say(String(err));
    }
  }

  /** The base worth drifting from: the repo's main line when it has one. */
  const defaultBase = (): string =>
    git.refs.some((r) => r.name === "main") ? "main" : git.refs.some((r) => r.name === "master") ? "master" : "HEAD";

  async function load(select?: string): Promise<void> {
    renderHeader();
    selectedPath = null;
    selectedRow = null;
    expanded.clear();
    pendingSelect = select || null;
    if (select) {
      // The named path must have a row: its folders open (it too, when it is
      // one), and the diff filter would hide an unchanged file.
      onlyChanged = false;
      const parts = select.split("/");
      for (let i = 1; i <= parts.length; i++) expanded.add(parts.slice(0, i).join("/"));
    }
    clearDiffChrome();
    viewer.classList.remove("flex", "flex-col");
    setTitle();
    viewer.replaceChildren(placeholder("Select a file."));
    showPage(false);
    if (!cwd) {
      git = { branch: null, refs: [], commits: [], worktrees: [] };
      renderCompare();
      tree.replaceChildren();
      say("No folder yet — pick one from the chip above.");
      return;
    }
    try {
      git = await mustGetJson<GitInfo>(api("git", {}), "could not read this repository");
    } catch (err) {
      git = { branch: null, refs: [], commits: [], worktrees: [] };
      say(String(err));
    }
    // The diff this session last chose here, when it still resolves.
    const saved = readPrefs(sessionKey);
    const kept = saved && saved.cwd === cwd && usableRef(saved.base) && usableRef(saved.head) ? saved : null;
    base = kept?.base ?? defaultBase();
    head = kept?.head ?? "";
    renderHeader(); // now with the branch
    await applyRefs();
  }

  // The largest DOM in the workbench; closed, it keeps only the tree, which
  // a reopen on the same folder reuses.
  root.addEventListener("close", () => {
    clearDiffChrome();
    viewer.classList.remove("flex", "flex-col");
    setTitle();
    viewer.replaceChildren(placeholder("Select a file."));
    showPage(false);
    if (ours()) history.back(); // a close by ✕ leaves no dead step behind it
    pushed = false;
    selectedRow?.classList.remove("bg-indigo-50", "font-medium", "text-indigo-700");
    selectedPath = null;
    selectedRow = null;
  });

  let sessionNow: FilesSession;
  function showIn(s: FilesSession, dir?: string, select?: string, line?: number): void {
    sessionNow = s;
    const id = s?.id ?? "";
    // Already open when a chat reference or the folder chip asked again:
    // showModal() on an open dialog throws.
    if (!root.open) {
      chainNames = null;
      root.showModal();
    }
    // No first-project fallback: landing in somebody else's repository is
    // worse than the empty chip that asks which folder you meant.
    const next = dir?.startsWith("/")
      ? dir
      : (id === sessionKey ? cwd : "") || readPrefs(id)?.cwd || s?.cwd || "";
    if (next === cwd && id === sessionKey && tree.childElementCount && !select) {
      // Back to the dialog: keep the tree, but re-read git and the diff — both
      // moved while it was away.
      renderHeader();
      void refreshGit().then(applyRefs);
      return;
    }
    sessionKey = id;
    cwd = next;
    pendingLine = line;
    void load(select);
  }
  return showIn;
}

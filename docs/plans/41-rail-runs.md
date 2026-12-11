# 41 — Rail runs and the one sidebar

The feature's state: what is decided, what is built, what is left. Branch `rail-runs`.

Demo the user picked from: `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-demo.html` (plan A's sub-rows, folded behind plan B's mark).

## Decided

### Step 1 — running runs under an item

- Wire: `OpenItem.tree` (`tasks/types.ts`) and `OpenItemPresentation.tree` (`core/types.ts`) gain `live`: the tree's
  running runs, oldest first — run id, name, the session a click opens, when it started. Running only, never queued.
  One read for every item, as `treeCounts` is; no read per item.
- The item row's tail carries a compact mark: the running dot and the count, `● 2`. No word. Absent with none running.
  The mark is its own button (`aria-expanded`, label `2 running runs`), not part of the row's main control.
- The mark toggles sub-rows under that item, folded by default: dot, run name, elapsed time; a click opens the run's session.
- The open state is kept per item key in `localStorage`, so it survives a reload; a key whose item left is dropped.
- The row's `N running` text goes (`treeLabel`); the expected time stays on the stage line. The long form stays in the tooltip.
- Elapsed time moves without a server event: one timer while any sub-row is shown, none otherwise.
- Coarse pointer: the mark and every sub-row are ≥44px targets.

### Step 2 — one sidebar at every width

- Below 64rem `#chain-rail` is an off-canvas drawer: the same node, the same sections (Bots, Items, Sessions), over a scrim.
  From 64rem it docks as today. No second copy of any row.
- Deleted: the floated bot list (`chains.ts` `openChains`, `floated`, the two-surface `draw`), the status panel
  (`drawer.ts` `openDrawer`, the `panel` surface, `list`, `rows`, `looseHead`, `closeError`, `fillPanel`), and their CSS and docs.
- Ways in below 64rem: the bar's title, the bar's lead (`#status-item`), ⌘B, ⇧P. Ways out: the scrim, Escape, a pick
  (a bot, an item, a run). A row's ⋯ menu opens over the drawer and leaves it open.
- From 64rem with the rail docked the lead and ⇧P move focus to the rail's first item row; with it hidden by ⌘B they show it.
- The drawer is a dialog while open below 64rem: focus goes in, is held, and returns to what opened it; `inert` on the rest.
- Touch targets ≥44px on a coarse pointer; safe-area insets on the drawer's edges.
- Phone-side reuse found on the way: small ones done in the same change, large ones listed under Report below.

## Out of scope

`native/`. The item view (`item-view.ts`) keeps its own run list.

## Build

Sequential workers in this tree, one commit series each; the lead integrates nothing by hand.

| Step | State | Commits | Screenshots |
| --- | --- | --- | --- |
| 1 running runs under an item | built | 5c01f033 | before: `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-before-desktop-folded.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-before-phone-folded.png`; after: `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-after-desktop-folded.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-after-desktop-open.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-after-phone-folded.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-after-phone-open.png` |
| 2 one sidebar | not started | | |
| review goal | not started | | |

## Report

Phone/desktop reuse too large for this change, with a recommendation each: (filled by step 2)

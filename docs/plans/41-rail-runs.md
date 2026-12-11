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

### Step 3 — the bar's lead is a glyph and a count

- Decided by the user: at every width the bar's lead (`#status-item`) is the status glyph and the open-row count, nothing else.
- Deleted: the lead's dot, title and stage, the `1/N` cycler (`#status-next`, `cycleLead`, `shownKey`/`topKey`), and the
  CSS that hid them below md and docked. The lead still opens the sidebar and is disabled until the chain list is read.

## Out of scope

`native/`. The item view (`item-view.ts`) keeps its own run list.

## Build

Sequential workers in this tree, one commit series each; the lead integrates nothing by hand.

| Step | State | Commits | Screenshots |
| --- | --- | --- | --- |
| 1 running runs under an item | built | 5c01f033 | before: `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-before-desktop-folded.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-before-phone-folded.png`; after: `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-after-desktop-folded.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-after-desktop-open.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-after-phone-folded.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step1-after-phone-open.png` |
| 2 one sidebar | built | 6bc83228 | before: `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-before-desktop-docked.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-before-desktop-menu.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-before-phone-closed.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-before-phone-open.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-before-phone-menu.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-before-phone-title.png`; after: `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-after-desktop-docked.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-after-desktop-menu.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-after-phone-closed.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-after-phone-open.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-after-phone-menu.png`, `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-step2-after-phone-title.png` |
| fixes: sub-row, lead, snapshot, tree counts | built, review clean at 5bb69dc6 (run 7cp9bweyt4a87z7f) | 844f3fec 81e254c6 76c1d55e 2bcddf6f 5bb69dc6 | `/home/qiqi/.pier/artifacts/2026-12-11-rail-runs-fix-*.png` |
| 3 the bar's lead | not started | | |
| review goal | clean at b8015c7d after 2 reviews (run b8x8wkscjh9k07hy) | | |

## Report

Phone/desktop reuse too large for this change, with a recommendation each:

- **The bar's long lead.** What: the lead's dot, title, stage and `1/N` cycler repeat the sidebar's first row now that
  the drawer is one tap away at every width; below md and docked it is already the glyph and count only.
  Where: `drawer.ts` `paintLead`/`cycleLead`, `index.html` `#status-next` and the lead's spans, `style.css` the lead rules.
  Saves ~35 lines. Risk: a design change — the 48–64rem window and an undocked desktop lose the at-a-glance top item.
  Recommendation: propose to the user; take it if the glyph and count are enough at every width.
- **Menus as phone sheets over the drawer.** What: below 640px a row's ⋯ or a slot's menu is `menu.ts`'s bottom sheet,
  a second backdrop over the drawer's scrim. Where: `menu.ts` `isSheet` and the sheet branch of `openPanel`.
  Saves nothing to remove (the bar's ⋯ and pickers still need the sheet). Risk: low. Recommendation: keep.

Left open by the review, none blocking:

- A menu opened over the drawer is appended to `body`, outside the rail's `aria-modal` (`menu.ts`); no screen reader was run.
- On a coarse pointer the `● N` mark and the ⋯ take two 44px columns for the row's whole height: at 390px the text column is 198px.
- The item view's total counts a named session-less run twice once its launcher's tree passes 200 runs and the run is not among the newest: `itemRunTree` looks for it in the capped list (`tasks/open-items.ts`).
- While the chain list's read keeps failing the disabled lead's tooltip still reads `Loading the sidebar…`; the failure is one line in the chat pane (`drawer.ts` `paintLead`).
- Unverified: Safari and iOS, real safe-area insets, a screen reader.

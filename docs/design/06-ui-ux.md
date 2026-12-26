# Pier UI/UX Design Principles

The workbench's presentation contract for implementation and review. Browser UI
only; IM messages need not reproduce it. [Web Workbench](03-web-workbench.md)
owns behavior and wire contracts; [AGENTS.md](../../AGENTS.md) the engineering
boundaries. Explicit user requirements take precedence; a change to a convention
updates this document.

## Hierarchy

- Rounded shapes, layered materials, natural transitions (iOS/macOS 26) within
  the web platform. Readability, clear state and responsive interaction first.
- Primary content on stable reading surfaces; controls on lighter floating
  layers; activity and metadata never compete with the conversation.
- Hierarchy by spacing, size, placement and contrast — not opacity.
- Light and dark coherent; visible focus; status conveyed beyond color.

## Materials

- **Solid**: replies, modal forms, file previews, menus and popovers.
- **Flat chrome + hairline**: navigation, the sidebar and floating controls are
  one solid surface, `--workbench-chrome`, one step off the canvas, edged by a
  neutral hairline (`--line`, light in dark mode) — no blur, no gradient, no
  shadow. The chrome is `oklch(93.8% 0.005 175)` light and `oklch(22.5% 0.006 248)`
  dark: the native shell's tab bar meets it with no line between and paints in
  the same two literals, in the palette the page reports
  ([14 §Bridge](14-native-client.md#bridge-srcwebuishellts)). Menus and popovers are solid, hairline-edged and carry the one shadow
  (`--shadow-pop`). Radii are 6–10px: 10px for cards, menus and the composer,
  6px for rows and icon buttons. The Console's cards, tabs and dialogs are the
  same material: a hairline card, a flat tab whose open state is the row
  selection tint, a hairline dialog with the one shadow.
- Corner radii coordinate with nesting. Reuse the shared palette, controls,
  menus and time labels; no page-specific styles.
- Canvas: pale neutral page edge, matched by installed-window theme metadata in
  both themes including startup (`--workbench-canvas`). Two washes of the
  current bot's ramp (`indigo-100`, `indigo-50`) confined to the lower
  conversation area, half a step off the canvas.
- Accent: the `--color-indigo-*` ramp is the one accent mechanism — every
  primary action, selection, focus ring and user bubble is an `indigo-*`
  utility, never a literal colour. An instance's accent (Settings → Instance)
  is that ramp re-authored per preset in `style.css`, light and dark, keyed by
  `<html data-accent>`; the manifest and icon take the preset's 600 step from
  the server's table. A bot's colour is the same ramp keyed by `data-accent`
  on its slot, its item chips and `<main>`, one of the instance presets, never
  on the chrome surfaces. No colour math at runtime, no second palette; the one
  exception is a topic's colour (`topics.ts` `topicHue`), a hue hashed from
  the open item's key so it holds across sessions and reloads without a table;
  it paints the topic tag and the item view's title dot, never a sidebar row, the lead or a bubble's edge.
  The tag's text is that colour mixed 40% toward `--color-neutral-900`, the
  ink that flips with the theme, so it reads on either theme and either bubble.

## Layout

- **Two columns, one reading column**: from 64rem the shell is a 16rem sidebar beside a content column; the sidebar runs the window's full height on the chrome surface with a right hairline, headed by the instance's name (`$PIER_TITLE`, the host when unset) in a row the bar's height with no line under it, then Bots over Items · N over Sessions · M on one gutter — a row's mark 0.5rem in from its plate, its text 1.875rem; the bots held still, Items and Sessions one scroller under a full-width hairline, docked or in the drawer; Sessions always shown, `No sessions` as Items' `Nothing open`; the Items head sticky with its `N need you`; 64rem is the 46rem reading column, its two 1rem insets and the sidebar, carried by hand in `chains.ts` and `style.css` since a media query reads no custom property; the content column is the bar, the transcript and the dock. Hidden by ⌘B or below 64rem the content column is the window; below 64rem the sidebar is the same node as a drawer from the left over a 30% scrim, `min(20rem, 100vw − 3.5rem)` wide, the chrome surface with the popover's shadow, inset by the safe areas, sliding in or, under reduced motion, fading. In it the conversation is a 46rem reading column (`--read-w`, inset by `--col-pad`: transcript, queue card, composer share both edges — the transcript reserves its scrollbar's gutter on both sides and takes it out of its inset) centred under the bar; a reply is the full column, a user bubble 76% of it at most; a phone's inset is 0.75rem. The sidebar carries the open items at every width.
- **Type scale**: the root is 18px below 48rem and 16px from it; the transcript's body is 16px / 1.55 at every width. The chrome's type has six steps, each a utility that follows the root (`style.css`), nothing between them: 11px badges, counts and uppercase group heads; 12px time separators, `· N background updates`, dividers and captions; 13px controls and supporting text; 14px (`text-sm`) row titles, fields and form heads; 15px the bar, menus and dialog bodies; 16px the body and phone sheets. Muted text (`neutral-400`) holds 4.5:1 on the canvas and the reply card in both themes.
- **Stream rhythm**: two steps, `--turn-gap` (0.75rem) between turns, separator lines (date, `· N background updates`, session divider, load more) and from the bar and composer; `--tight-gap` (0.375rem) within a bubble (chip row, topic tag, quote, files) and between a reply and its continuation.
- **Bar**: one flat strip with a bottom hairline, the content column's width; first the sidebar's icon button, hidden below 48rem; the conversation's title is its bot's face and name — a plain heading while the sidebar is docked beside it, `<bot> ▾` opening the sidebar otherwise; child sessions show ‹, title and phase. Right of the title the lead — the most urgent row's mark and the open-row count, at every width — opens the sidebar on that row; a hairline divides the lead from the title before it, so it never reads as the view's own state; model, reasoning and context are metadata chips. ⋯ opens the bar menu. On a phone it is the same strip — the title and the lead open the drawer — keeping the notch inset, and a child session's ‹ is a 44px target at its left, the item view's `×` one beside its title and its only way back, ‹, ⌂ and the context chip hidden; on a coarse pointer the sidebar button, the title and ⋯ are 44px targets too; nothing is phone-only but the menu primitive's sheets and the drawer.
- **Floating buttons**: icon-only hairline circles, ⌂ over ↓, right edge on the reading column's, 10px above the dock's top card so they follow its height and clear the send key at every width; 44px on coarse pointers; a hidden one leaves the stack, so the other rests on the dock, and each fades in and out with a short rise.
- **Status rows**: the sidebar and `/status` share a status mark, a title in full on as many lines as it takes, never ellipsized, bold while it waits on you — a stroke, so the bolder title never rewraps — and under it a status line that is never empty, so a status change moves no row and changes no height: the status word, the stage's short phrase and, in the sidebar, the row's time at its right end (`12m`, how long it has been in its status); the whole title, usual time, metadata, age, bot and run total are the row's hover card's — the popover's material beside the row on a mouse's rest, keyboard focus or a touch hold until the finger lifts, the hold's tap eaten and the platform's selection and callout kept away, never a native tooltip —, never a line of their own. A Sessions row is the exception: its title is one ellipsized line, its status its mark alone, the word and time left to the hover card and the label, and its status line is gone when no phrase is left, so its height changes with its status. A row's mark is one shape and one colour per status, told apart without colour: an amber alert waiting on you, a still sky dot in its ring running, a grey empty ring queued, a green check done, a red cross stopped; the status word, the IM `/status` label — `Needs you` amber, `Done` (wrapping up) emerald, `Stopped` red, `Queued` grey, in progress none beside a phrase and a grey `Running` without one — so a state is told without hover, omitted under a card's `Waiting on you` head when a phrase follows; the same words open the hover card's status line and, with the row's time, are its `aria-label`; no count on the mark — the card says the status and the item's running and queued runs, `in progress · 2 active`, the same number Stop and Mark done name. A row has one mark; independent sessions and `/status` cards follow the same rule, a card's rows without time or face. Rows keep the server's order: what waits on you is found by its mark, its bold title and the Items head's amber `N need you`, which focuses each waiting row in turn, from the first each time the sidebar comes on screen. A row is one control, a 44px target on coarse pointers, its lines centred in it, an item titled by its problem as its topic tags are, its runs' name in its hover card; the current row is marked by its background alone, no glyph that would change a row's width; refresh preserves focus by item identity. An item's row has its actions in one ⋯ at its right — floated over the row's end on hover or focus with a fine pointer, the text under it fading rather than reflowing, always shown and 44px on a coarse one — opened too by a mouse's context menu on the row, each opening the menu primitive's popover or sheet, over the drawer when the row is in it: first the whole status line in its word's colour, running sky, its time and `runs` the hint — the phone's way to read it — picked to list the item's runs in the menu's place, lead — its sessions before a handoff marked `handed off` — then its workers past a separator, each a state glyph, name and state, a pick opening its session; then Item view, Mark done — which stops the item's runs in flight, confirmed — and Stop…, confirmed, disabled while nothing runs or waits queued. Mark done is not sent at once: the row reads `Closed — Undo` in place for 5s, Undo a keyboard-reachable 44px target on a coarse pointer, announced in a polite status line; Undo gives back the item, not its stopped runs. With more than one bot a sidebar row with a bot — an item's, an unlisted run's or a lead's session's — carries its bot's 14px face right of the title's first line, the title's later lines at the row's full width, no name and no plate, an emoji filling it, haloed light on the dark theme; the name (` · archived` included) is in the hover card and the row's `aria-label`. A lead's row — item, run or session — has a 12px muted `Network` glyph before the face, quieter than the title, `lead` in the hover card; a worker's none. In Sessions a lead's row ends in a chevron toggle, always shown, 44px on a coarse pointer, after the count of its active workers; open, they are quieter rows indented under it, each a state glyph, name and duration, a pick opening its session. On a coarse pointer the face, glyph and time stand left of the ⋯'s 44px column, a row with no ⋯ keeping them there.
- **Bot list**: one grid, the sidebar's Bots section (**Two columns** above), docked from 64rem and hidden by ⌘B, remembered, the drawer below. Slots wrap in creation order, each a 2.5rem round face — its letter or emoji, else the name's first letter — over a one-line name; top right the waiting count or an unread dot, bottom right a still sky dot (replying) or ring (an item running); the current slot's face a 2px ring in its ramp and its name semibold; hover a neutral step; slots 44px targets on a coarse pointer. A slot's menu — Rename…, Appearance…, Charter… and Archive — opens on context menu and long press; Rename is an inline field under the grid, a refusal a red line under it; Appearance a panel of the letter-or-emoji field and the preset swatches, each change written at once. No create control: a bot is made by `/chain new <name>` or `pier chain new`. Archived bots are in Settings → Bots, whose rows offer the same four actions as buttons and Open, on a phone Open beside the name over a two-column grid of the rest. `/status` keeps its solid reading card and counted groups.
- **Settings, Files, System prompt and Charter**: Settings is an overlay that replaces the content column — the sidebar stays, and a row of it leaves Settings for the bot or item — and returns to its origin with ✕ or Esc; its head contains the topic tabs, the version link and theme toggle; below md the tabs take a second line that scrolls sideways, the open tab brought into it on open and on every switch, and on a coarse pointer the tabs, theme and ✕ are 44px targets. Files, System prompt and Charter are modal dialogs over whatever is open, full-screen below md; ✕ or Esc leaves that as it was — Charter asks first when it holds unsaved text. System prompt's head lists its blocks as plain text buttons, a 44px target on a phone, where the row scrolls sideways instead of wrapping. Charter is one textarea in the controls' material, monospace, its count and Cancel and Save in a footer; below md its buttons are 44px and its text 16px or larger, so iOS does not zoom.
- **Composer and transcript**: the transcript fills the pane beneath the bar; the composer accounts for the safe-area inset. `+` and send/stop stay on the draft's row at every length, 44px on a coarse pointer, bottom-aligned beside it, while the text grows upward between them; its height is read again when the width changes. In voice mode the row is `+`, the `Hold to talk` bar, the mode switch and send/stop, the draft above it at the card's full width while it holds text or a take runs, hidden otherwise; that draft is 20px / 1.5 at every width, 8 lines then scrolling, at least 3 during a take.
- **Voice mode**: the switch is `#attach`'s size, circle and neutral icon, left of stop/send — `Mic` titled `Voice input` in keyboard mode, `Keyboard` titled `Keyboard` on the `indigo-50` tint with `aria-pressed="true"` in voice mode, disabled while a take runs. The `Hold to talk` bar is a `<button>` the controls' height, hairline on `neutral-50`, a `Mic` and its label centred; during a take the `indigo-50` tint, hands-free a `Square` and `Tap to finish`, finishing `Finishing…` grey and `aria-disabled` so it keeps the focus; no text selection or system menu on a long press. The panel is the composer card itself — no overlay, no backdrop; the transcript is pushed up, never covered, and its height changes unanimated. During a take its 13px head above the draft is a static dot, the state (`Starting…`, `Listening`, `Release to cancel`) as a status line, the `m:ss` clock (the last 30 s amber, `0:30 left`) and a 44px `X` naming Esc; the draft is read-only, its placeholder `Speak now`, the take's text in the body colour like the rest, following the take's end only while it is within a line of the view, never animated; a 12px hint `Release to finish · slide up to cancel` between the draft and the row only while held. Pending cancel turns the card's hairline `red-300`, the state red and the hint `Slide back to keep talking`; the draft keeps its colour. Hands-free the focus is on the bar, and returns there from the × when the head closes. No level meter, waveform or pulse: the state is the text, the clock and the words arriving.
- **Menus**: labels align without a reserved selection column; only selectable
  options reserve checkmarks; restrained separators; secondary hints truncate,
  a keyboard shortcut's hidden and a row 44px on a coarse pointer;
  focus leaving a nonmodal menu dismisses it. Every phone sheet opens with the
  focus on its content's first enabled control and has a backdrop that dismisses
  without activating controls beneath. The bar menu's, a bot's and
  Appearance's are headed by their title (a menu's names the
  target session or bot) beside a 44px close control; the rest — a picker's, the version panel's, a
  message's hold menu — have no head.
- **Session info**: solid reading surface; grouped label/value fields; explicit
  navigation; monospace for identifiers only; copy controls reachable on touch.
  0.9375rem body at 1.5, 1.125rem titles, 0.8125rem supporting text; 26rem
  desktop width; relative times beside timestamps when space allows; paths and
  IDs 0.875rem monospace, wrapping.
- **Two-pane Console views** (Agent, Files): panes are the panel surface
  clipped to its own radius, inset on the canvas under the page head, each
  with a title band and its own scroller. Below md Files and Agent are a list
  page and a detail page whose title band leads with ‹, Files' panes edge to
  edge without their card — and every row, control and download in them is a
  44px target; a head with no tab row keeps its chips and close on one line,
  and a path too long for a phone wears its last segment instead.
- **Model picker**: fills its panel; opened from ⋯, its head keeps only back and
  close controls.
  Reasoning effort: inline disclosure with styled native radios, visible
  selection and focus, no nested overlay.
- Action labels: 0.9375rem desktop / 1rem phone at 1.5.
- A dialog hosting viewport-fixed menus uses no backdrop blur or transform
  animation (containing-block changes). Menus stay in its top layer; clip only
  what needs clipping. Verify actual overlay hit targets.

## Conversation and activity

- User messages: bounded surface at half the accent's tint (`indigo-100` mixed
  even with the card white) under an `indigo-200` edge, dark text, muted dark variant.
  Roles read from alignment, fill and outline before text.
- Transcript type: 16px at line-height 1.55 whatever the root, a step under the draft's 1rem; markdown sizes are em that land on whole pixels (headings 1.25em/1.125em, inline code 0.875em).
- Bubbles: 18px corners, the run of one speaker ending on its tail — that
  bubble's bottom corner on the speaker's side at 4px. A speech bubble is at most
  `min(75%, 680px)` of the column, the user's on the right; a reply holding a
  fenced block or a table takes the column, and on a phone a reply takes it
  less its face's side. The bot's face (`.bot-face`, 2.25rem; 1.75rem under 48rem) hangs at the
  bottom-left of the last reply in a run of replies, never beside the others.
- Assistant replies: solid reading surface. A fenced code block keeps its lines and scrolls sideways in its own box; a table scrolls sideways in its own box, columns as wide as
  their text up to a bounded cell, an edge shade on the side with more; a
  short one stays content-sized. A lone image is a 4:3 contained preview up to
  17.5rem, its space held before it loads; several stay 64px tiles.
- During a turn, progress, thinking and tool activity live in expandable steps
  before the reply; after it, the final text is the reply — not duplicated, no
  empty activity groups. The bubble opens at the turn's start; its chip row
  updates live while the text area holds three typing dots (`.typing`, one
  mark whatever the phase), and the text is never painted token by token: the
  final reply lands whole, rising 8px into the bubble over 440ms
  (`cubic-bezier(0.25, 1, 0.5, 1)`, a fade under reduced motion) while the chip
  row above it stays put.
- Live rendering, restored history and reconnection replay tell one story.
- Aborted work keeps its unfinished text; errors and states without a reply
  stay explicit. Nothing that happened may disappear.
- Activity history limits never displace queued or running work.
- A turn is its reply bubble. Its process is one row of chips at the top —
  the topic tag, then a chip per cause (callback, delegation), steps
  group and launched run, in arrival order — the text under it, next-step
  buttons at the bottom (an earlier turn's muted, on an open topic's newest
  reply only). A chip is flat 11px grey text — no outline, no fill until a
  hover or an open detail, lighter than the topic tag, whose fill is the row's
  one badge of belonging — and its state glyph is its one colour (a failed
  callback a red ×, an interrupted one amber, running sky with a still dot);
  a run chip and a callback that is its session's own reply open the run's
  session, the others their detail; the count of chips
  is the count of things that happened, and no chip summarises the others.
  A turn that only dispatched the run a callback answers has no bubble of its
  own: its steps are that callback chip's detail.
  A chip says only what its glyph cannot: a run that succeeded or is running
  is the glyph and the name, grey with a green check or the sky dot; a cause is
  its kind's glyph (in its state's colour for a callback) and the name; a word
  only for a failure, an interruption, a steer, a follow-up or a restart. The
  whole sentence is the chip's tooltip, and a cause chip's opened head.
  An error or silent body carries the same row on its own material.
- A turn Pier's own stop cut, continued by the restart input after it, is no
  failure: its steps chip reads grey `restarted` with a `RefreshCcw` glyph, the
  grey of cancelled and skipped, and it carries no error row.
- Consecutive silent replies fold under one grey line, `· N background
  updates`, no material of its own; a turn that answered a cause and ended
  with only its chips is one: closed by default and after the topic's
  final reply, opened and closed only by its click (`aria-expanded`, a 44px
  touch hit area) or by a jump to a folded reply. A silent reply with a
  failed, interrupted or in-flight chip is not folded.
- A chip is a button (Enter/Space, a visible focus ring; on touch a 44px
  hit area that does not grow the chip and stays under a neighbouring chip's
  face and a link's or code span's). A run chip and an `ownReply` callback
  open the run's session; any other cause or steps chip is its fold
  (`aria-expanded`), whose open state is
  the hover fill, laying its detail — the cause's neutral card, the steps
  log — under the row, at the bubble's width, in chip order. Every chip
  starts closed and opens only by its own click, closing any other open chip in its row — one detail per bubble,
  other bubbles untouched; there is no global open. The one exception is a
  run's session, opened to watch it work: while its one bubble's turn runs,
  the steps chip starts open and its log fills the pane between bar and
  dock; a reader's close holds, reloads included, and the end of the turn
  leaves the chip as it stands. Model and ids are a cause card's
  opened head, never the chip's; that head does not
  repeat the chip's kind and state. Chat command answers stay open cards.
- A quote is a neutral grey bar and two clamped lines at the top of the
  user's bubble, the excerpt in the bubble's own type at a
  step down, a quoted reply's markdown shown as its words; the row controls (Reply, Edit) share one gutter and one hover.
  Without hover they are not painted (focus-visible and screen readers still
  reach them): a finger swipes the row right to reply — the row follows, a
  Reply glyph fills in and turns indigo at the release point — and holds it
  for a sheet of Reply, Copy, Edit, Select text.
- In the installed app the sidebar's drawer opens to a swipe in from the left
  edge and closes to one left; the bar's title and the scrim stay its visible ways.
- Status colors: cyan delegation/callbacks, amber for attention (a callback
  not yet landed), clear success/failure/interruption for results; running is
  a sky label and a still `.running-dot`, the current turn's steps chip
  included. Accents small.
- Time separators at the first user message, after a ten-minute gap, across
  dates; absolute plus relative. Essential context never depends on hover.
- The head's divider between two sessions is a time
  separator naming the rotation; an earlier session reads like the head, less
  its edit and next-step controls. The divider is the session seed's fold,
  opening the seed's card under it; a session with no divider above draws
  its own, in the same words.

## Editing and forms

- Any user message is editable, even after a reply; its control
  sits beside the bubble with touch and keyboard access. Say that an edit
  resends the question and replaces subsequent replies. Reject stale or
  busy-session edits; allow cancel; on failure restore the server's history
  with a visible reason.
- Primary actions belong with the page heading or navigation, not in filters.
- Visible labels, one grid. Secondary filters disclose progressively; active
  conditions are always discoverable (an active date range expands and counts
  toward reset). URL state, reset, Back and restored fields agree. Background
  refreshes preserve input, focus, scroll and in-progress interactions. Long
  labels or date controls never set the page's width.
- A disabled control, a `.select` or one in a disabled fieldset included, wears
  the disabled `.btn`'s material: faded and `not-allowed`.

## Motion

- Brief, restrained, interruptible; explains feedback and spatial relations.
  No global suppression. Reuse existing easing and browser primitives.
- Logical state changes immediately even while a visual exit continues:
  closing controls stop accepting input; cleanup never removes a replacement or
  leaves an invisible blocking layer; rapid reversals continue from the visible
  state.
- Animate deliberate changes, not streaming updates, refreshes or restored
  messages. Preserve the reader's position unless following the bottom.
- Nothing animates for as long as work runs or loads: no spinner, pulse or
  infinite animation anywhere; running is a static `.running-dot` (fill plus
  outline) beside its status text or a status row's still sky dot and ring, loading a still skeleton.
- A streaming reply ends in a still caret in its bot's ramp at the tail
  paragraph, heading or list item, never blinking; code and tables grow alone.
- A bot's badge pulses once as it appears — grows in while a ring of its
  colour spreads and fades — then rests; a redraw or a count changing does not.
  A status row's mark grows in the same way, without the ring, on the render
  its row turns waiting on you; no other status change animates.
- Send ↔ Queue is one key whose two stacked icons cross-fade and scale; Stop
  fades and scales in and out (`@starting-style`); the press scales a key down.
- Reduced motion: short fades, less movement — no scale on a press, an icon
  swap or Stop, no badge ring. Reduced transparency / increased
  contrast: solid surfaces. Unsupported features fall back to instant changes
  keeping content, semantics and keyboard access.

## Foundations

- One source of truth: existing snapshots, events, activity types, status
  mappings; no parallel presentation records. Extend shared primitives, remove
  obsolete styles; no speculative abstractions, no new frameworks.
- Native controls and semantics, readable contrast, visible focus, 44px touch
  targets.
- A form on a coarse pointer: `.btn` and a dropdown trigger
  (`CONTROL_TRIGGER`) are 44px high; a control that keeps a smaller face — a
  switch, a segmented option, a help badge, a swatch, the version link —
  carries `.touch-reach`, a hit area at least 2.75rem each way that covers its
  face and passes under a neighbour's.
- Icons: Lucide, 24-unit viewBox, 2-unit rounded strokes, `currentColor`, via
  named imports through `ui/icons.ts` — never hand-drawn SVG or Unicode.
  Default 0.875rem; compact disclosures and status marks 0.75rem; icon size
  never shrinks the hit target. Decorative SVGs hidden from assistive
  technology; the control keeps its text or label and state text. Brand, data
  graphics, shortcut notation and symbols in content stay intact.
- Safe areas and software keyboards accounted for; content panels own
  scrolling; wide content never scrolls the conversation horizontally.

## Validation

- Exercise normal use, failure, cancellation, interruption, loading,
  reconnection; keyboard, pointer, touch; narrow and wide; light and dark;
  accessibility preferences. Check rapid interaction and real hit targets —
  screenshots alone do not establish correctness.
- Code checks for implementation changes; content and link checks for docs.
  Isolated mock data only; never real tasks or production services.
- Report actual browser coverage (hairlines, dialogs, transforms, native controls).
  Chromium emulation is not native Safari / iOS. Record gaps and fix them within
  the affected controls.

[Apple Materials](https://developer.apple.com/design/human-interface-guidelines/materials) and
[Apple Motion](https://developer.apple.com/design/human-interface-guidelines/motion) inform the
visual direction.

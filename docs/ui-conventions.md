# UI conventions

Settled rules for the app's look and behaviour. When a change breaks one, change
this page in the same PR or don't break it.

Exit names (titles, short ids, countries) are owned by
`src-tauri/src/exit_label.rs`; see AGENTS.md "Exit names". Naming rules never go
in TypeScript.

## Colour semantics

- **Signal colours mean attention.** Green = good, orange/amber = warning, red =
  broken. A routine transition (connecting, reconnecting, a destination switch)
  shows the blinking `bg-status-warn` dot from `StatusIndicator.tsx`, not a
  steady warning colour.
- **Orange on a value means configuration.** `ConfigPill` (`bg-vpn-orange`, dark
  text for contrast in both themes) wraps a value the config overrides, or
  stands alone as a `size-2.5` badge on a config-only destination. Its tooltip
  says where the value came from. Reuse it for any future "this came from
  somewhere else" marker.
- **No text glyph markers.** No CLI-style `(c)`/`(d)` abbreviations: they need
  prior knowledge and vanish at 12px. Carry meaning in colour plus a tooltip.
- **Light-mode text uses `text-text-*`, never `text-vpn-*`.** The `vpn-*`
  palette was picked for dark surfaces and misses AA 4.5:1 on light ones at
  12px. `--color-text-green/orange/red/yellow` in `src/index.css` are darker in
  light mode and the `vpn-*` values in dark. Keep `vpn-*` for fills and for text
  on dark surfaces; check contrast against the real surface, not white.
- **`--color-accent` flips with the theme** (dark navy in light, purple in
  dark). Use it only when the intent is "whatever the accent is". A hue that
  must hold in both themes needs a `--color-vpn-*` token (`@theme`, one value).
- **One button label, one look.** `connectButtonLook` in `src/utils/status.ts`
  derives the variant from the label: Connect is `connect`, Cancel and
  Disconnect are both `stop` (`--color-btn-stop-*`).

## Text and typography

- **Unica77 sits glyphs about 1px high in the line box.** Pills use uneven
  padding (`pt-[3px] pb-px`, see `LocationTags.tsx`, `LocationRow.tsx`); single
  lines next to icons use `translate-y-px` (`SettingsRow.tsx`, the status dot).
  Measure glyph bounds before nudging; symmetric `py-*` draws text high.
- **A glyph whose size has a different parity from its tile** (15 in 28) lands
  half a pixel off.
- **Notice blocks use one text size**, and reassurance comes before legal text
  (About page: "Nothing is sent to IPinfo" precedes the licence credit).
- **Selectable text is a plain `select-text` span.** `body` is
  `user-select: none`, so balances, addresses and minimums are wrapped in
  `<span class="select-text">`. Don't hand-roll selection in JS: the
  `user-select: none` neighbours already contain it, and JS loses native
  triple-click, shift-click and touch selection.

## Cards, pills, tooltips, badges

- **Route quality is signal bars, never stars** (`SignalBars.tsx`). Bars say
  link quality; stars imply reviews and false precision. Filled count and colour
  agree so the grade reads without colour; outlined bars mean "not checked yet",
  not zero. Bar counts come from the daemon's quality score; the app computes no
  grade of its own.
- **Anything hoverable inside a `role="button"` card goes through
  `CardTooltip.tsx`** (or `ConfigPill`), which swallows click and Enter/Space so
  the card doesn't connect.
- **Tooltips anchor on a small element, never a whole card.** A card-wide hover
  pops on every scroll and fights the card's click.
- **Badges don't wrap under the label.** The badge group is `shrink-0`; the
  label clamps or wraps on its own lines.
- **Tooltip timing and focus rules** live in `docs/tooltips.md`.

## Banners and notices

- **Every `Banner` variant shares one frosted look**:
  `backdrop-blur-md
  backdrop-saturate-150`, about 65% tint (55% dark),
  `danger` stronger at 75%. Variants differ in colour only. Blur needs WebKit
  compositing, so it is flat on software-rendered Linux (`docs/webkitgtk.md`).
- **The app never disconnects on its own.** Disconnect lifts the killswitch, so
  a tunnel that can't go on (out of data) gets a banner and the user decides.
  The banner replaces the connection status, stall text and globe.

## Motion

- **Appearing UI reserves its space.** An indicator that comes and goes stays
  laid out and toggles opacity; mounting it with `<Show>` shifts what's below.
- **Fades are 300 ms each way** (`duration-300`, `ease-in-out` for swaps). A
  content swap fades out, swaps while invisible, fades in. 150 ms halves read as
  "plopping into existence".
- **Status-driven reorders glide.** Rows the status moves slide from their old
  place (FLIP via `element.animate`, 300 ms, in `ExitNodeList.tsx`). The pointer
  over the list holds the order; the user's own changes (search, tab, resize)
  jump. View Transitions are out: WebKit lacks the element-scoped form and the
  document form blocks clicks app-wide.
- **Tailwind first.** Enter animations use `transition-*` with the `starting:`
  variant (`Tooltip.tsx`, `Dropdown.tsx`). CSS keyframes in `src/index.css` only
  when WebKitGTK can't animate the property (standalone `scale` from
  `@starting-style`), or to mirror an existing keyframe sibling.
- Judge smoothness in the real WebKitGTK app, for both an auto switch and a
  manual pick.

## Interaction rules

- **No connect from gestures.** Connects come only from an explicit list pick or
  the Connect button.
- **`Disconnecting` is never surfaced.** A plain teardown reads as disconnected.
  A teardown that still carries `target_destination` is a switch: the session is
  live and the button stays Disconnect/Cancel. `isVpnActive` in
  `src/utils/destinations.ts` and `isSwitchingDestination` in
  `src/utils/status.ts` are the only places this rule lives; don't re-inline it.
- **Every popover closes on window blur.** A click outside the app window never
  reaches `document`, so a `mousedown` outside-check alone leaves it open. Gate
  on `isWindowFocused` / `gateOnWindowFocus` from `src/utils/windowFocus.ts`.
  Headless runs can't reproduce this.
- **Settings rows get an icon only when the glyph is the standard symbol**
  (`SettingIcon.tsx`: globe, update, info, power for quit, sync). Icon-less rows
  keep the empty 28px slot so titles share one edge. Prefer a stock symbol over
  a custom drawing at 16px.

## State icons

Every visible connection state gets its own dock and tray icon, derived from the
nearest existing app SVG, for every funds level. New states cost a transform,
not artwork.

- **Shape, not colour.** macOS template mode renders tray icons alpha-only
  (connected = dot, stalled = ring, funds = pill or triangle).
- **The glyph must mean the state.** No-entry = in use by another user, bold
  cross = service not running. A padlock reads as "secure", a power symbol as an
  on/off switch; both were rejected. Don't reuse a glyph for another state.
  Compare candidates rendered at dock size, template mode and 22px before
  picking.
- **Out of data keeps the stalled, out-of-funds icon.** It is the same tunnel
  carrying nothing, before and after the exit closes the session.

Pipeline (README "App icons" has the commands):

1. Add the transform or badge to `scripts/derive-tray-icons.py` and a `MAPPING`
   entry.
2. Extend the Linux loop in `scripts/generate-icons.sh`.
3. Run both scripts; commit the SVGs and PNGs.
4. List the PNGs in `src-tauri/tauri.conf.json` `bundle.resources`.
5. Add constants and match arms (`determine_app_icon`, `determine_tray_icon`) in
   `src-tauri/src/icons.rs`. `src-tauri/tests/bundled_icons.rs` fails if a
   constant's file is missing from the bundle resources.

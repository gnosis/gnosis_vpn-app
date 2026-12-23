---
name: run-gnosis-vpn-app
description: Run, screenshot, and drive the Gnosis VPN UI headlessly. Renders any screen (main, the Settings page, the exit list) in headless Chromium WITHOUT the Rust/Tauri backend, using a fixture-driven Tauri shim. Use to run the app, verify UI changes visually, take screenshots, or click through screens.
---

# Run the Gnosis VPN app (headless, no backend)

Solid.js + Tauri 2 desktop app. The Rust backend (and the VPN daemon it talks
to) is not needed to render the UI: `driver.ts` injects `shim.js` — a fake
`__TAURI_INTERNALS__` that answers the app's `invoke()` calls from
`fixture.json` — into a generated `index.browser.html`, serves it with the Vite
dev server, and drives headless Chromium over CDP.

All paths below are relative to the repo root. Commands assume `deno` and
`chromium` on PATH. If `deno` is missing, prefix `nix develop --command`. If
chromium dies with "GLIBC_… not found" ("chromium exited before DevTools was
ready"), a shell profile's `LD_LIBRARY_PATH` leaks into it: prefix
`env -u LD_LIBRARY_PATH`.

## Run + screenshot + interact (agent path)

```bash
deno run -A .claude/skills/run-gnosis-vpn-app/driver.ts --port 14290 \
  wait 1500 \
  shot /tmp/main.png \
  click 'button[aria-label="More locations"]' \
  wait 1500 \
  shot /tmp/exit-list.png \
  > /tmp/run.log 2>&1
```

The driver starts the Vite dev server itself if the port is free (and stops it
again), waits for the Solid app to mount, then executes the steps in order.
Start with a `wait 1500` anyway: a bare first `shot` can still catch the splash.
Redirect output to a file rather than piping it through a filter: a command line
containing the word "vite" is killed by any `pkill -f vite` on the host.

| Step              | Effect                                                   |
| ----------------- | -------------------------------------------------------- |
| `shot <file.png>` | screenshot to that path                                  |
| `click <css>`     | click first match (works with Solid's delegated events)  |
| `text <css>`      | print innerText of first match                           |
| `eval <js>`       | evaluate JS, print JSON result                           |
| `wait <ms>`       | sleep                                                    |
| `handoff`         | diff the splash logo against the mounted one (see below) |

Flags: `--fixture <path>` (default: the skill's `fixture.json`), `--size WxH`
(default `360x612` — the main window), `--port <n>` (default 1420, which other
checkouts, other sessions and a running `tauri dev` also use; any free port
avoids them).

`eval` runs in the page's global scope, so a top-level `const` survives into the
next `eval` and a second `const x` throws "already declared": wrap each step's
JS in `{ }`. Prefer `eval "{ document.body.innerText }"` over `text <css>` to
find something; a guessed selector just prints `<no match>`. Build long step
lists as a bash array, not an unquoted string that word-splits the JS.

The live traffic pane widens the real window to the left by 460 px; the shim's
`traffic_pane` is a no-op, so pass `--size 820x612` and
`click 'button[aria-label="Live traffic"]'` to see it. Frames come from
`fixture.traffic` (`interfaces`, `frames` of `traffic_frame` responses, `loop`).

### Checking the splash→Solid handoff

```bash
deno run -A .claude/skills/run-gnosis-vpn-app/driver.ts handoff
```

Prints the logo's rect on both sides and exits non-zero if they differ by more
than 0.5px. `index.html` and `src/components/common/GnosisVpnLogo.tsx` are
intentional duplicates (both files say so), so nothing stops their _geometry_
from drifting — and it has: the splash once rendered 9px wider, because an
absolutely positioned `<svg>` carrying `width`/`height` attributes is a replaced
element whose `width: auto` resolves to the intrinsic width, ignoring `right`.
Screenshots alone won't catch that; compare the rects. Run it after touching the
splash markup/CSS, `GnosisVpnLogo.tsx`, or `Initialization.tsx`'s layout.

The step navigates to `initialization` itself (the screen that succeeds the
splash), so it needs no fixture setup. The splash rect is captured by a probe
the driver injects at parse time — by the load event the entry module has
already wiped it.

Browser console warnings/errors are relayed to stderr — watch for
`[tauri-shim] unhandled invoke: <command>`, which means the shim needs a new
handler in `shim.js`.

### Choosing what to render

The fixture drives the app's real logic — edit a copy, don't force UI state in
source:

- `cached_state.status.Ok.run_mode` — `{"type": "running", ...}` reaches the
  main screen;
  `funding_status: {"traffic": {"type": "low"}, "gas": {"type": "good"}, ...}`
  shows the low-balance banner (`{"type": "empty"}` on either axis → the "empty"
  variant; see `FundingStatusSchema` in `src/services/vpnService.ts`). The
  connection is `connection`, one of `{"type": "disconnected"}`, `connecting`,
  `reconnecting` or `connected` (see `ConnectionSchema`).
- `destinations` sit at `cached_state.status.Ok.destinations`, beside
  `run_mode`. The shipped fixture has one exit per list state, set by
  `route_health` (see `docs/destinationMode.md`, "The list's verdict"):
  - confirmed, filled bars: `quality` set and its `status_rtt_ms` input has a
    `value` (Germany 92, Portugal 15 → one red bar);
  - unconfirmed, outlined bars: `quality` set, `status_rtt_ms` value `null`
    (Switzerland);
  - not listed: `state: no_route` with `walked_at` set (Norway); `pickerRows`
    lists only usable exits. `walked_at: null` reads "Checking…" instead.

  `checked_at` and `walked_at` are epoch **milliseconds**; a seconds value
  renders as hundreds of thousands of hours ago, so the shim stamps every
  `checked_at`/`walked_at` of `0` in the fixture (`statusScript` and `states`
  too) with the load time. The list follows the order of `destinations`, which
  stands for the daemon's ranking: keep it best first.
  `src/services/fixtures/status_route_health_variants.json` holds every
  `route_health` shape the client emits and is regenerated by
  `serialize_fixtures`, so copy shapes from there.
- Cold start resumes `recent[0]` (`dest-berlin`), which is why the main screen
  shows Germany.
- `destination.geo` — `{"country": "SE", "source": {"type": "announced_ip"}}` or
  `null`; the client derives it from the exit's announced IP. A known code shows
  its flag.
- `exit_names` — beside `destinations`, keyed by id: the names the Rust backend
  gives each exit (`display_name`, `title`, `short_id`, `country`,
  `description`). The frontend derives none, so every listed destination needs
  an entry (else the status fails to parse) and a changed `geo` or `meta` needs
  matching names here.
- `settings` — seeds the shim's `get_settings` snapshot (camelCase keys as in
  `SettingsSchema` in `src/stores/settingsStore.ts`), e.g.
  `"settings": { "exitNodeSortOrder": "alpha", "advancedView": true, "showDetailedMetrics": true }`.
  The main screen defaults to the simple view; `"advancedView": true` renders
  the location card instead, and `showDetailedMetrics` (its details panel) only
  matters then. Unset keys fall back to the app's defaults; `update_settings`
  merges the patch in-memory and fires `settings-changed`, so toggles behave
  realistically.
- `platform` — value returned by `get_platform` (default `"linux"`); set
  `"macos"` to enable the driven download and install flow on Settings → Update.
- `arch` / `osDistribution` — `get_system_info`'s `arch` (default `"x86_64"`)
  and `distribution` (default `"Ubuntu 24.04.3 LTS"`; `null` = unknown); its
  `os` is `platform`.
- `downloadScript` / `installScript` — steps replayed as `update-install-status`
  events after a `download_update` / `install_update` invoke, e.g.
  `[{ "delay": 400, "status": { "kind": "Downloading", "percent": 34 } }, ...]`.
  The defaults are Downloading→Downloaded (the version of
  `settings.lastCheckOutcome`, so the card flips to Install) and
  Installing→Completed; a `{ "kind": "Failed", "stage": "...", "error": "..." }`
  step shows the inline error. The shim keeps the downloaded version across
  steps as Rust does; a step's own `"downloaded": null` drops it (an install
  that refused the file). `installStatus` seeds `get_install_status` with a
  whole snapshot, `{ "status": {...} | null, "downloaded": "1.2.3" | null }`,
  for testing re-hydration.
- `statusScript` — steps replayed as `status` events, e.g.
  `[{ "delay": 1500, "status": { "Ok": { ...full StatusResponse... } } }]` (same
  `{Ok:...}` wrapper as `cached_state.status`). Use it to drive state
  transitions (connecting phases, connected) mid-run; delays must exceed app
  mount time (~1s) so the store's listener is registered. Mount time varies by
  seconds, so early ticks miss the listener silently: before counting anything,
  put a changing marker in each payload (e.g. a `TICK-<i>` exit `display_name`)
  and assert it with `eval "{ document.body.innerText.match(/TICK-\d/)?.[0] }"`.
  Without `statusScript` no status arrives after mount; fire
  `__GVPN_FIXTURE__.cached_state.status` to drive a model tick.
- On-demand events: the shim exposes
  `globalThis.__GVPN_FIRE_EVENT__(event, payload)` for `eval` steps —
  deterministic alternative to `statusScript` when exact timing relative to
  screenshots matters (mount time varies seconds between runs). Stash payloads
  in a custom fixture key (unknown keys are ignored) and fire them:
  `eval "__GVPN_FIRE_EVENT__('status', __GVPN_FIXTURE__.myStates.connected)"`. A
  fired payload is parsed against the full `StatusResponseSchema`, and `target`
  / `connection.destination` are destination **id strings**; an invalid one logs
  "Invalid status response" and the state never changes.
- `states` — ready-made `status` payloads for `__GVPN_FIRE_EVENT__`:
  `inUseByOtherUser` (the `{Err: "in_use_by_other_user"}` tag: no controls, a
  banner) and `serviceNotRunning` (the `{Err: "service_not_running"}` tag the
  init loop emits while the daemon socket is absent, which renders the
  ServiceNotRunning screen). Fire one after mount, then `wait 1500` for the
  screen throttle:
  `eval "__GVPN_FIRE_EVENT__('status', __GVPN_FIXTURE__.states.serviceNotRunning)" wait 1500 shot /tmp/snr.png`.
- `serviceNotRunningInfo` — overrides for what `get_service_not_running_info`
  answers (defaults follow `platform`): e.g.
  `{ "migration_pending": true, "migrate_commands": { "has_own_identity": false, "identity": "sudo gnosis_vpn-migrate identity --user alice", "upload_log": "...", "start_clean": "..." } }`
  shows the three migration commands and no Start button; `"platform": "macos"`
  alone shows the _Start service_ button. `startServiceError` makes that button
  fail with the given text.
- Opened links: the shim records every `openUrl` target in
  `globalThis.__GVPN_OPENED_URLS__` instead of opening it, so an `eval` step can
  assert where a button points, e.g. `eval "__GVPN_OPENED_URLS__"`.
- `toolkitVersion` / `packageVersion` — the `gnosis_vpn-update` binary's own
  version and the installed package version it reports, both from
  `get_toolkit_version`. The app reads the package version from here rather than
  from the daemon, so `packageVersion` is what Settings and About show. Omitting
  the key falls back to `cached_state.service_info.package_version`; an explicit
  `"packageVersion": null` means the toolkit found no version file, which drives
  the "package version not found" card. Set `"toolkitVersion": null` to simulate
  a machine without the binary, or `"toolkitStatus": "tooOld"` for one that
  predates the current contract — both replace the status card with the "please
  reinstall" card. `"toolkitStatus": "failed"` rejects with `toolkitError`
  (default `"ToolkitTimedOut"`) for a probe that ran and failed, which drives
  the "couldn't reach the update tool" card and its Try again button; flip the
  key off and click it to watch the tab recover.
- `checkUpdateResult` — the full `{channel, outcome, manifest}` that
  `check_update` resolves with, e.g.
  `{"channel":"stable","outcome":{"kind":"Available","current":"0.77.0","release":{...}},"manifest":{...}}`.
  Without it the shim synthesizes an `UpToDate` result around
  `checkUpdateManifest`. The UI decides from the stored `outcome` alone, so to
  start with the banner up seed `settings.lastCheckOutcome` (and a matching
  `packageVersion`: an outcome whose `current` differs is ignored as stale;
  `NoReleaseForChannel` may carry `current` too, and is never stale without it).
  Add `settings.lastEndOfLife` (`{version, ends_at, reason}`) next to it for the
  red, non-dismissible end-of-life banner; it follows the same staleness rule.
  `checkUpdateResult` may carry the same object as `end_of_life`.
  `checkUpdateError` rejects instead — `"VpnNotConnected"` drives the
  connect-first modal. `checkUpdateDelayMs` (default 2000) keeps the "Checking…"
  state observable.
- `setKillswitchStateUnreadable` — `true` sets the status policy to
  `blocked{state_unreadable}` and makes `set_killswitch` answer root's
  `state_unreadable` refusal: both switch rows show the refusal and the switches
  are disabled.
- `stateNotSaved` — `true` makes `connect`, `disconnect`, `set_mode` and
  `set_killswitch` reject with root's `state_not_saved` error: Connect shows the
  unsaved-change banner, the Bootstrap mode switch the same sentence on its row,
  and a toggled killswitch switch stays put with "nothing changed" on its row.
- `logUploaderWebsiteUrl` — link shown in the Logs saved modal (defaults to
  `https://logs.vpn.gnosis.eth.limo/`); the real app serves it from the
  `get_log_uploader_website_url` command.
- `exportLogsDest` — path the Export logs save dialog resolves with; omitted, it
  accepts the suggested `/home/user/Downloads/gnosis_vpn-*.log.zst`, and `null`
  cancels. `export_logs` echoes it back, which opens the Logs saved modal.
- Settings is a page inside the main window: click the gear
  (`button[aria-label^="Settings"]`), or fire what the tray sends,
  `eval "__GVPN_FIRE_EVENT__('settings:open', 'usage')"` (`general`, `usage`,
  `update`, `check-update`). Switch tabs by clicking the tab buttons, e.g.
  Usage:

```bash
deno run -A .claude/skills/run-gnosis-vpn-app/driver.ts \
  click 'button[aria-label^="Settings"]' \
  wait 600 \
  eval "[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Usage').click()" \
  wait 500 \
  shot /tmp/usage.png
```

Fixture shapes must satisfy the zod schemas in `src/services/vpnService.ts`
(`StatusResponseSchema`, `BalanceResponseSchema`) — amounts are wei integer
_strings_, and every destination needs an `exit_names` entry. An invalid fixture
triggers `criticalError` and the app never leaves the Initialization screen.
`src/services/skillFixture.test.ts` parses `fixture.json` in `deno task test`,
so a client bump that changes the wire schema fails there; fix the fixture in
the same change. When a Tauri command's struct gains a field, update its stub in
`shim.js` the same way.

**The shim bypasses Rust.** It feeds the fixture straight to the frontend, so a
new wire field rendering headlessly proves nothing about the pinned client lib;
the proof is the field in `serialize_fixtures` output.

## Run (human path)

`deno task tauri dev` starts the full desktop app (Vite on port 1420 + Rust
backend; needs a display and the VPN service). Not usable headless; not verified
here. On macOS, "Version: Something is wrong" in the About panel means neither
the toolkit nor the service reported a version, i.e. no service installed; it is
not a regression.

## Test / lint

```bash
nix develop --command deno task typecheck
nix develop --command deno lint
nix fmt
```

## Gotchas

- **The static splash trap.** A screenshot showing only the centered "Gnosis
  VPN" wordmark — no spinner, no version line — is NOT the Initialization
  screen; it is the static fallback markup baked into `index.html`. It means the
  Solid app never mounted, almost always because `getCurrentWindow()` threw
  (no/broken `__TAURI_INTERNALS__`).
- **Screen changes are throttled.** `App.tsx` enforces `MIN_SCREEN_DISPLAY_TIME`
  (1333 ms) between screen switches. The driver waits this out after mount, but
  add `wait 1500` after any action that triggers a screen transition.
- **Theme comes from `matchMedia`, not the backend.** `index.html` and
  `index.tsx` read `prefers-color-scheme`, and headless Chromium follows the
  host OS's setting. `shim.js` patches `matchMedia` to answer with the fixture's
  theme (both directions). That is the OS theme; `settings.theme`
  (`"light"`/`"dark"`, default `"auto"`) pins the app's theme over it, as the
  Settings → Theme control does.
- **Tooltips need a focused window.** Headless Chromium never focuses the page,
  so `gateOnWindowFocus` blocks every tooltip (the "Feature coming" ones too).
  Fire `globalThis.dispatchEvent(new Event('focus'))` (`'blur'` for the hide
  path), `wait 1000`, then dispatch `new MouseEvent('mouseenter')` on the
  trigger's `parentElement` (the Tooltip wrapper holds the listener). The bubble
  is portaled inside Solid's own wrapper, so count it with `body .z-200`, not
  `body > .z-200`; wait 400 ms after a show, 300 ms after a hide.
- **`click` is `el.click()`.** No real pointer input: no `pointerdown`, hover or
  drag. For "press outside closes it" bugs, eval
  `b.dispatchEvent(new PointerEvent("pointerdown", {bubbles: true})); b.click()`.
  For hover styles, add the utility class in an `eval`; for selection, assert
  `getComputedStyle(el).userSelect`.
- **Assert CSS, don't eyeball it.** A shot catches an animation at a random
  frame: pause it first
  (`el.getAnimations().forEach(a => { a.pause(); a.currentTime = 900 })`), and
  check the value itself with `getComputedStyle(el).color`.
- **No `connect` handler.** A click that reached the daemon logs
  `[tauri-shim] unhandled invoke: connect`; that line is the click assertion.
  Picking a row closes the list, so query the next row before clicking. Row
  buttons are labelled `Select <name> #<short>` / `Connect to …`, so
  `[aria-label=Locations] button[aria-label]` reads the list order.
- **Synthetic Escape must be `cancelable: true`.** Dropdowns mark their Escape
  with `preventDefault` so the page underneath stays open; a non-cancelable
  event can't carry that and closes the page too.
- **`settingsStore.load()` must succeed.** `App.tsx` awaits it before
  `initializeApp()` with no try/catch; if `get_settings` rejects, no status is
  hydrated and no screen ever changes.
- **Never `pkill -f vite`.** It matches every vite on the host, including the
  one behind the user's `deno task tauri dev`, and does so even from inside
  `unshare -rn`. A SIGTERM'd vite exits 0, so `tauri dev` stays up silently and
  the app stops updating. Kill a vite you started by its PID, or by its parent
  with `pkill -P <deno task pid>`: the vite child survives a killed
  `deno task dev`. The driver does this for the server it starts.

## Design notes (deliberate non-goals)

For reviewers (human or bot) — these are intentional, not oversights:

- **Linux/macOS only.** The driver hardcodes the `chromium` binary name,
  `pkill`, and POSIX `URL.pathname` paths. Windows is not a target for this dev
  tool.
- **`--allow-all` is intentional.** The driver spawns processes, evals arbitrary
  JS, and writes screenshots to arbitrary paths; a narrower Deno permission list
  adds churn without containment.
- **No CLI validation.** Flag/step values are consumed with `shift()!`; a
  missing value fails fast on first use. Good enough for an agent-driven tool.
- **CDP event params are cast, not parsed.** Their shapes are guaranteed by the
  DevTools Protocol.

## Troubleshooting

- `error: app did not mount` — check stderr for `[browser exception]` /
  `[tauri-shim] unhandled invoke`. Usual causes: fixture fails a zod schema, or
  a new `invoke()` command needs a handler in `shim.js`.
- Port 1420 is shared. A Vite already on it is reused as is, and it may belong
  to another checkout (no shim: `reading 'metadata'` and "app did not mount" for
  every fixture), another session in this checkout (mounts, then crashes on
  half-edited source while vitest is green), or a running `tauri dev`
  (`pgrep -af "tauri.js dev"`; killing its Vite breaks the live app). Use
  `--port` instead of killing anything. To find an owner:
  `ss -ltnp 'sport = :1420'`, then `ls -l /proc/<pid>/cwd`.
- Driver hangs at `starting vite dev server…` then times out — a hung Vite holds
  the port without answering (`curl --max-time 2` to check). Use another
  `--port`; kill it only if it's yours (an orphan reparented to init needs
  `kill -9`).
- `index.browser.html` in the repo root is generated by the driver on every run
  (gitignored); safe to delete.

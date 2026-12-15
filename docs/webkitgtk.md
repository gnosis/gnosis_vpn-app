# WebKitGTK (Linux webview)

On Linux the app runs in WebKitGTK, not Chromium. This page lists where it
behaves differently and how the app configures its renderer.

## Engine quirks

The `modern-web-guidance` skill rates features by Baseline, which is browser
data; check this list before relying on one.

- **Edge-autoscroll during a native mouse drag.** Once the button-down pointer
  leaves a scroller, WebKitGTK scrolls it, fighting manual `scrollLeft` writes.
  Call `preventDefault()` on `pointerdown` for drag-driven scrollers.
- **No `scrollend`.** Code that settles on `scrollend` needs a debounced
  `scroll` fallback, and that path only runs on Linux.
- **Focus ring on programmatic focus.** `element.focus()` paints a ring even
  from a `pointerdown` handler; Chromium's `:focus-visible` heuristic doesn't.
- **No `scale` transition from `@starting-style`.** Tailwind `starting:scale-*`
  only fades. Opacity from `@starting-style` works. For a scale-in, use CSS
  keyframes on classic `transform: scale*()`.
- **Stale hover when the pointer leaves onto a window above ours.** Leave events
  are hit-tested at their own coordinates, so no `mouseleave` arrives. Covered
  in `docs/tooltips.md`; the fix is the window-focus gate.
- **Window blur reaches the webview.** Deactivating the toplevel sends GTK
  focus-out, and the DOM `window` gets `blur`, on X11 and Wayland. Gating popups
  on `isWindowFocused` relies on this.

## Renderer setup

`src-tauri/src/main.rs` sets these before GTK starts, each only when the user
hasn't set it:

- `GDK_BACKEND=x11`: native Wayland breaks the window frame's input region after
  hide/show.
- `WEBKIT_DISABLE_COMPOSITING_MODE=1` when the GPU probe says software rendering
  (below).
- `WEBKIT_DMABUF_RENDERER_FORCE_SHM=1` whenever compositing stays on: frames go
  through shared memory instead of DMA-BUF, which avoids black windows while
  keeping GPU compositing.

WebKitGTK reads its `WEBKIT_*` switches as off when unset or exactly `"0"`.
`render::webkit_flag_on` mirrors that; use it, not `var_os(...).is_some()`, to
ask whether a switch is on.

### History

- Compositing was disabled outright after a window turned black during a video
  call on Ubuntu 24.04. Nothing confirmed the flag fixed it.
- It was removed after a 6-hour soak on GNOME Wayland, GNOME Xorg, XFCE and KDE
  showed zero black frames. Black windows came back in the field, and it was
  disabled again.
- The SHM renderer then replaced it, keeping compositing. That SHM fixes the
  black window is reasoned from the DMA-BUF hand-off, never reproduced.
- Today compositing is off only on a software verdict.

Why compositing matters: `backdrop-filter` (the frosted `Banner`) only renders
composited. Without it the blur is flat.

### GPU probe verdict

`src-tauri/src/render.rs` decides once per process, before the webview starts,
whether GPU compositing and full-rate animation are affordable:

1. `WEBKIT_DISABLE_COMPOSITING_MODE` already on → software, no probe.
2. Otherwise the binary re-runs itself as a child (`--gpu-probe`,
   `render/egl.rs`) that opens an offscreen EGL context and reports the renderer
   name and the time of a test draw. A child, so a crashing or hanging driver
   can't take the app down; it is killed after `PROBE_TIMEOUT`.
3. `classify` calls it hardware only when a renderer is named, the name matches
   none of `SOFTWARE_RENDERER_MARKERS` (llvmpipe, softpipe, swrast, lavapipe,
   swiftshader, …), and the draw took at most `MAX_HARDWARE_DRAW_MS` (4 ms).
   Anything else, including a failed probe, is software.

The frontend reads the verdict via `get_render_profile`; `syncAnimationFps` in
`src/utils/renderProfile.ts` runs the sync animation at 30 fps only on hardware
with more than two cores, 15 fps otherwise.

Why both checks:

- **Names are mandatory.** llvmpipe on 16 threads draws the probe in about 3 ms,
  under any useful time threshold. Wrapped names count too
  (`virgl (LLVMPIPE …)`).
- **Time catches unnamed slow paths.** A real GPU draws in well under 1 ms.
- **WebKitGTK has no driver blocklist.** Upstream only checks EGL device type
  and llvmpipe/swrast names, and only to pick a Vulkan device. The app must
  decide itself.
- **Surfaceless isn't enough.** glvnd advertises Mesa's surfaceless platform on
  NVIDIA too, where it answers with llvmpipe; the probe then tries EGL device
  displays.

A wrong verdict costs frame rate and a flat `backdrop-filter`, not a black
window.

Measured on the sync screen, CPU of the whole process tree (100% = one core),
forced hardware vs forced software mode:

| Renderer                  | Hardware mode | Software mode |
| ------------------------- | ------------- | ------------- |
| AMD GPU (radeonsi)        | 7% at 31 fps  | 5% at 13 fps  |
| llvmpipe, 16 threads      | 73%           | 5%            |
| llvmpipe, 2 cores         | 18% at 13 fps | 5% at 13 fps  |
| VM, 2 vCPU, distro WebKit | 21% at 15 fps | 6% at 15 fps  |

Compositing through a CPU rasterizer costs several times what plain software
painting does, for no visible gain.

## Launching on Linux

- Start the app without `WEBKIT_*` variables; `main.rs` sets what it needs.
  Passing even `WEBKIT_DISABLE_COMPOSITING_MODE=0` bypasses the shipped setup.
- Over ssh it needs `DISPLAY` and `XAUTHORITY`, also on a Wayland session, since
  the app forces `GDK_BACKEND=x11` and talks to Xwayland. On GNOME, take both
  from `systemctl --user show-environment`.

## Verifying UI changes

Headless Chromium (the `run-gnosis-vpn-app` skill) can't confirm pointer,
scroll, focus or blur behaviour, nor compositing or animation smoothness: a pass
or a failure there says nothing about WebKitGTK. Check such changes on the real
Linux app. For engine-level bugs, instrument with `console.debug`, reproduce in
the real app, then remove the instrumentation.

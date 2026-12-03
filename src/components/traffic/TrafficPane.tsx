import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js";
import { listen } from "@tauri-apps/api/event";
import TrafficGlobe from "@src/components/traffic/TrafficGlobe.tsx";
import TrafficReadout from "@src/components/traffic/TrafficReadout.tsx";
import TrafficLegend from "@src/components/traffic/TrafficLegend.tsx";
import Spinner from "@src/components/common/Spinner.tsx";
import { logInfo, logWarn } from "@src/utils/appLog.ts";
import {
  averageRates,
  type CaptureStatus,
  type ConnectionView,
  fetchConnection,
  fetchTrafficFrame,
  listTrafficInterfaces,
  readConnection,
  startTrafficCapture,
  stopTrafficCapture,
  type TrafficFrame,
} from "@src/services/trafficService.ts";

/** Frame cadence; one request is in flight at a time. */
const FRAME_INTERVAL_MS = 100;
/** Restart cadence once capture broke, like the status poll while the service is unreachable. */
const RESTART_INTERVAL_MS = 5_000;

/** Live traffic beside the main screen; capture runs only while it is mounted, so every opening starts empty. */
export default function TrafficPane() {
  const [frame, setFrame] = createSignal<TrafficFrame | null>(null);
  const [capture, setCapture] = createSignal<CaptureStatus | null>(null);
  const [busy, setBusy] = createSignal(true);
  const [failure, setFailure] = createSignal<string | null>(null);
  const [gap, setGap] = createSignal(false);
  const [connection, setConnection] = createSignal<ConnectionView>({
    connected: false,
    exit: null,
    rateSource: "wire",
  });

  let disposed = false;
  let polling = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;

  const live = () => capture()?.active === true;
  const exit = () => connection().exit;
  const endpoints = createMemo(() => {
    const all = frame()?.endpoints ?? [];
    // Tunnel destinations hang off the exit, so they go once it does.
    return exit() ? all : all.filter((endpoint) => !endpoint.tunnel);
  });
  const relayCount = createMemo(() =>
    endpoints().filter((endpoint) => endpoint.hopr_peer && !endpoint.tunnel)
      .length
  );
  const endpointCount = () =>
    endpoints().length + (frame()?.omitted_endpoints ?? 0);
  const observedSeconds = () => frame()?.observed_seconds ?? 0;
  const rates = createMemo(() => {
    const current = frame();
    return current && live()
      ? averageRates(current, connection().rateSource)
      : { sent: 0, received: 0 };
  });

  const stopPolling = () => {
    polling = false;
    clearTimeout(timer);
    timer = undefined;
  };

  // The warning stays until a restart succeeds; logged only when the reason changes.
  const fail = (reason: string) => {
    // A request still pending when the pane closed must not schedule a restart.
    if (disposed) return;
    stopPolling();
    if (failure() !== reason) logWarn(`traffic capture failed: ${reason}`);
    setFailure(reason);
    setFrame(null);
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => void start(), RESTART_INTERVAL_MS);
  };

  const tick = async () => {
    if (disposed || !polling) return;
    try {
      const response = await fetchTrafficFrame();
      if (disposed || !polling) return;
      setFrame(response.frame);
      setCapture(response.capture);
      setGap(response.gap);
      if (!response.capture.active) {
        const reason = response.capture.error ??
          `Capture ended: ${response.capture.ended ?? "unknown reason"}`;
        fail(reason);
        return;
      }
    } catch (error) {
      fail(String(error));
      return;
    }
    timer = setTimeout(() => void tick(), FRAME_INTERVAL_MS);
  };

  const start = async () => {
    stopPolling();
    setGap(false);
    try {
      const list = await listTrafficInterfaces();
      if (disposed) return;
      // No picker in the pane: the default route's interface carries the traffic worth showing.
      const chosen = list.find((entry) => entry.is_default) ?? list[0];
      if (!chosen) {
        fail("No interface available to capture on");
        return;
      }
      // A previous session may still be running; the daemon replaces it anyway.
      await stopTrafficCapture().catch(() => {});
      const status = await startTrafficCapture(chosen.id);
      if (disposed) return;
      setCapture(status);
      if (!status.active) {
        fail(status.error ?? status.ended ?? "capture did not start");
        return;
      }
      logInfo(`traffic capture started on ${chosen.id}`);
      setFailure(null);
      polling = true;
      void tick();
    } catch (error) {
      if (disposed) return;
      fail(String(error));
    } finally {
      if (!disposed) setBusy(false);
    }
  };

  onMount(() => {
    let unlistenStatus: (() => void) | undefined;
    void (async () => {
      const unlisten = await listen("status", (event) => {
        setConnection(readConnection(event.payload));
      });
      if (disposed) unlisten();
      else unlistenStatus = unlisten;
      const cached = await fetchConnection();
      if (!disposed) setConnection(cached);
    })().catch((error) => {
      logWarn(`cannot follow the connection status: ${error}`);
    });
    void start();
    onCleanup(() => unlistenStatus?.());
  });

  onCleanup(() => {
    disposed = true;
    stopPolling();
    clearTimeout(restartTimer);
    void stopTrafficCapture().catch(() => {});
  });

  const headerStatus = () => {
    if (busy()) return "Starting capture…";
    if (!live()) return "Capture stopped";
    if (observedSeconds() === 0) return "Collecting traffic…";
    const count = endpointCount();
    return `${count} ${count === 1 ? "endpoint" : "endpoints"}`;
  };

  return (
    <section
      aria-label="Live traffic"
      class="flex h-full w-full flex-col bg-bg-primary"
    >
      <header class="flex items-center justify-between gap-3 border-b border-border px-3.5 py-3">
        <span class="text-xs font-semibold text-text-primary">
          Live traffic
        </span>
        <span class="text-[11px] text-text-secondary tabular-nums">
          {headerStatus()}
        </span>
      </header>

      <div class="relative flex min-h-0 flex-1 flex-col px-2.5 pt-1.5">
        <Show when={busy()}>
          <div class="absolute inset-0 z-10 flex items-center justify-center">
            <Spinner class="h-6 w-6 text-text-secondary" />
          </div>
        </Show>
        <TrafficGlobe
          class="h-full w-full"
          endpoints={endpoints()}
          observedSeconds={observedSeconds()}
          exit={exit()}
        />
      </div>

      <TrafficReadout
        sent={rates().sent}
        received={rates().received}
        live={live()}
        source={connection().rateSource}
      />

      <footer class="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-border px-3 pt-2.5 pb-3 text-[11px] text-text-secondary">
        <Show
          when={failure()}
          fallback={
            <>
              <TrafficLegend
                relayCount={relayCount()}
                connected={exit() !== null}
              />
              <Show when={gap() && live()}>
                <span class="text-text-yellow">
                  Some traffic data was not received
                </span>
              </Show>
            </>
          }
        >
          {(message) => (
            <span class="min-w-0 flex-1 text-text-red">{message()}</span>
          )}
        </Show>
      </footer>
    </section>
  );
}

/* @refresh reload */
import "@src/index.css";
import { render } from "solid-js/web";
import App from "./windows/App.tsx";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { logError, logWarn } from "@src/utils/appLog.ts";
import { useSettingsStore } from "@src/stores/settingsStore.ts";
import { resolveTheme, type Theme, toTheme } from "@src/utils/theme.ts";
import { installLinuxWindowShortcuts } from "@src/utils/windowShortcuts.ts";

// Last-resort trail for errors nothing else caught (e.g. the async init IIFEs).
globalThis.addEventListener("error", (e) => {
  logError(`Uncaught error: ${e.message} (${e.filename}:${e.lineno})`);
});
globalThis.addEventListener("unhandledrejection", (e) => {
  logError(`Unhandled rejection: ${e.reason}`);
});
globalThis.addEventListener("contextmenu", (e) => e.preventDefault());
globalThis.addEventListener("dragstart", (e) => e.preventDefault());

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("dark", theme === "dark");
}

(() => {
  const curWindow = getCurrentWindow();
  const root = document.getElementById("root") as HTMLElement;
  // Clear static loading content so Solid mounts as the only child (render() appends otherwise)
  root.innerHTML = "";

  render(() => {
    const [settings, settingsActions] = useSettingsStore();
    // Resolve the preference here because WebKitGTK may not reflect the native theme.
    const [windowTheme, setWindowTheme] = createSignal<Theme | null>(null);
    createEffect(() => {
      const reported = windowTheme();
      if (reported !== null) {
        applyTheme(resolveTheme(settings.theme, reported));
        // index.html reads this before first paint, when settings are not loaded yet.
        localStorage.setItem("theme", settings.theme);
      }
    });

    onMount(() => {
      let disposed = false;
      let cleanup: (() => void) | undefined;

      const initTheme = async (): Promise<() => void> => {
        let mqCleanup: () => void = () => {};
        let unlistenTauri: () => void = () => {};
        let unlistenLinux: () => void = () => {};

        // Wait for settings before resolving the theme, so a saved pin is not undone.
        await settingsActions.load();

        // Each block is isolated so a failure in one does not skip the others.
        try {
          const mq = globalThis.matchMedia("(prefers-color-scheme: dark)");
          setWindowTheme(mq.matches ? "dark" : "light");
          const handleMediaChange = (e: MediaQueryListEvent) =>
            setWindowTheme(e.matches ? "dark" : "light");
          mq.addEventListener("change", handleMediaChange);
          mqCleanup = () => mq.removeEventListener("change", handleMediaChange);
        } catch (e) {
          logWarn(`[theme] matchMedia setup failed: ${e}`);
        }

        // macOS: keep frontend in sync when Tauri reports a theme change.
        // Registering on Linux is a harmless no-op: onThemeChanged never fires there.
        try {
          unlistenTauri = await curWindow.onThemeChanged(
            ({ payload: theme }) => {
              setWindowTheme(toTheme(theme));
            },
          );
        } catch (e) {
          logWarn(`[theme] onThemeChanged setup failed: ${e}`);
        }

        // Auto re-sends the OS theme on all platforms because a pin can mask it.
        try {
          unlistenLinux = await listen<string>(
            "os-theme-changed",
            ({ payload: theme }) => {
              setWindowTheme(toTheme(theme));
            },
          );
        } catch (e) {
          logWarn(`[theme] os-theme-changed listener setup failed: ${e}`);
        }

        return () => {
          mqCleanup();
          unlistenTauri();
          unlistenLinux();
        };
      };

      // Settings loading and listener setup handle their own failures.
      initTheme().then((c) => {
        if (disposed) c();
        else cleanup = c;
      });

      onCleanup(() => {
        disposed = true;
        cleanup?.();
      });
    });

    onMount(() => {
      let disposed = false;
      let removeShortcuts: (() => void) | undefined;
      installLinuxWindowShortcuts().then((remove) => {
        if (disposed) remove();
        else removeShortcuts = remove;
      });
      onCleanup(() => {
        disposed = true;
        removeShortcuts?.();
      });
    });

    return <App />;
  }, root);
})();

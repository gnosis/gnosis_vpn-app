import { invoke } from "@tauri-apps/api/core";
import { getPlatform } from "@src/utils/platform.ts";

// Linux has no app menu to carry Ctrl+Q / Ctrl+W; macOS gets them from its menu.
export async function installLinuxWindowShortcuts(): Promise<() => void> {
  if ((await getPlatform()) !== "linux") return () => {};

  const onKey = (e: KeyboardEvent) => {
    const plainCtrl = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
    if (!plainCtrl) return;
    const typed = e.key.toLowerCase();
    // Non-Latin layouts (Cyrillic, Greek) fall back to the physical key; AZERTY keeps its letters.
    const isLatinLetter = /^[a-z]$/.test(typed);
    const key = isLatinLetter
      ? typed
      : e.code.replace(/^Key/, "").toLowerCase();
    if (key === "q") {
      e.preventDefault();
      void invoke("quit_app");
    } else if (key === "w") {
      e.preventDefault();
      void invoke("hide_window");
    }
  };
  document.addEventListener("keydown", onKey);
  return () => document.removeEventListener("keydown", onKey);
}

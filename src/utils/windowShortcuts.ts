import { invoke } from "@tauri-apps/api/core";
import { getPlatform } from "@src/utils/platform.ts";

// Linux has no app menu to carry Ctrl+Q / Ctrl+W; macOS gets them from its menu.
export async function installLinuxWindowShortcuts(): Promise<() => void> {
  if ((await getPlatform()) !== "linux") return () => {};

  const onKey = (e: KeyboardEvent) => {
    const plainCtrl = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
    if (!plainCtrl) return;
    const key = e.key.toLowerCase();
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

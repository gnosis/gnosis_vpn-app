import type { ThemePreference } from "@src/stores/settingsStore.ts";

export type Theme = "light" | "dark";

/** The theme to render: the user's pin, or on "auto" the window's theme, which then follows the OS. */
export function resolveTheme(
  preference: ThemePreference,
  windowTheme: Theme,
): Theme {
  return preference === "auto" ? windowTheme : preference;
}

/** Narrows a reported theme to light or dark; anything but "light" counts as dark, as in Rust. */
export function toTheme(value: string): Theme {
  return value === "light" ? "light" : "dark";
}

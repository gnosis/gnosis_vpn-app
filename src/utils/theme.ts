import type { ThemePreference } from "@src/stores/settingsStore.ts";

export type Theme = "light" | "dark";

export function resolveTheme(
  preference: ThemePreference,
  windowTheme: Theme,
): Theme {
  return preference === "auto" ? windowTheme : preference;
}

/** Match Rust's dark fallback for unknown themes. */
export function toTheme(value: string): Theme {
  return value === "light" ? "light" : "dark";
}

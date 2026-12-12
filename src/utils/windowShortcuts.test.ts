import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn((cmd: string) =>
    Promise.resolve(cmd === "get_platform" ? "linux" : undefined)
  ),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

import { installLinuxWindowShortcuts } from "@src/utils/windowShortcuts.ts";

type KeyHandler = (e: KeyboardEvent) => void;
let handler: KeyHandler | undefined;

// vitest runs in node, so the listener is captured from a stub document.
vi.stubGlobal("document", {
  addEventListener: (_type: string, h: KeyHandler) => {
    handler = h;
  },
  removeEventListener: () => {
    handler = undefined;
  },
});

function press(key: string, code: string) {
  const event = {
    key,
    code,
    ctrlKey: true,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: () => {},
  } as unknown as KeyboardEvent;
  handler?.(event);
}

function commandsSent(): string[] {
  return invokeMock.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd !== "get_platform");
}

describe("installLinuxWindowShortcuts", () => {
  beforeEach(async () => {
    invokeMock.mockClear();
    await installLinuxWindowShortcuts();
  });

  it("maps Ctrl+Q and Ctrl+W on a Latin layout", () => {
    press("q", "KeyQ");
    press("w", "KeyW");
    expect(commandsSent()).toEqual(["quit_app", "hide_window"]);
  });

  it("falls back to the physical key on a Cyrillic layout", () => {
    press("й", "KeyQ");
    press("ц", "KeyW");
    expect(commandsSent()).toEqual(["quit_app", "hide_window"]);
  });

  it("follows the typed letter on AZERTY", () => {
    press("a", "KeyQ");
    press("z", "KeyW");
    expect(commandsSent()).toEqual([]);
    press("q", "KeyA");
    expect(commandsSent()).toEqual(["quit_app"]);
  });
});

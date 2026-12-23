import { describe, expect, it, vi } from "vitest";
import { createRoot } from "solid-js";
import connectKillswitchFailed from "../services/fixtures/connect_killswitch_failed.json";
import connectConnecting from "../services/fixtures/connect_connecting.json";

// Importing the store module starts its singleton, which logs through invoke.
const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn((_cmd: string): Promise<unknown> => Promise.resolve(null)),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main" }),
}));

import { createAppStore } from "./appStore.ts";

function answerConnectWith(reply: unknown) {
  invokeMock.mockImplementation((cmd: string) =>
    Promise.resolve(cmd === "connect" ? reply : null)
  );
}

describe("a connect refused because the killswitch could not be applied", () => {
  it("shows the line until the next Connect click", async () => {
    const [state, actions] = createRoot(() => createAppStore());

    answerConnectWith(connectKillswitchFailed);
    await actions.connect("dest-berlin");
    expect(state.killswitchFailed).toBe(true);
    expect(state.error).toBeUndefined();

    let resolveNextReply: (reply: unknown) => void = () => {};
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "connect"
        ? new Promise((resolve) => (resolveNextReply = resolve))
        : Promise.resolve(null)
    );
    const nextClick = actions.connect("dest-berlin");
    expect(state.killswitchFailed).toBe(false);

    resolveNextReply(connectConnecting);
    await nextClick;
    expect(state.killswitchFailed).toBe(false);
  });
});

describe("a killswitch change root could not save", () => {
  it("words the toggled row and keeps the service's settings", async () => {
    const [state, actions] = createRoot(() => createAppStore());
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "set_killswitch"
        ? Promise.reject("state_not_saved")
        : Promise.resolve(null)
    );

    await actions.setKillswitch({ lan_lockdown: true });
    expect(state.killswitchNotSaved).toBe("lan_lockdown");
    expect(state.killswitch.settings).toEqual({
      lockdown: false,
      lan_lockdown: false,
    });
    expect(state.error).toBeUndefined();
  });
});

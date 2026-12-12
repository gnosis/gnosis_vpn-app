import { createMemo } from "solid-js";
import Button from "./common/Button.tsx";
import Tooltip from "./common/Tooltip.tsx";
import { useAppStore } from "../stores/appStore.ts";
import { effectiveActive } from "../stores/destinationMode.ts";
import { requestConnect } from "../stores/exitCost.ts";
import {
  connectBlocker,
  isSelectable,
  isVpnActive,
  rankContext,
} from "../utils/destinations.ts";
import { logError } from "../utils/appLog.ts";
import { connectButtonLook } from "../utils/status.ts";

export default function ConnectButton() {
  const [appState, appActions] = useAppStore();

  const isActive = createMemo(() =>
    isVpnActive(appState.vpnStatus, appState.targetDestination)
  );
  const look = createMemo(() =>
    connectButtonLook(
      appState.vpnStatus,
      appState.targetDestination,
      appState.connection.type === "reconnecting",
    )
  );

  const displayedId = createMemo(() =>
    effectiveActive(appState.mode, Date.now())
  );

  const targetDestinationState = createMemo(() => {
    const id = displayedId();
    return id ? appState.destinations[id] : undefined;
  });

  // Selectable, not ready: an ungraded route the user picked deliberately must still connect.
  const isTargetSelectable = createMemo(() =>
    isSelectable(targetDestinationState(), rankContext(appState))
  );

  // The service refuses a first connect while another VPN is up, so the button must not invite one.
  const isBlockedByOtherVpn = createMemo(() =>
    !isActive() && appState.otherVpns.length > 0
  );

  // Disabled while loading needs no reason: that clears by itself in a moment.
  const disabledReason = createMemo((): string | null => {
    if (isActive()) return null;
    if (isBlockedByOtherVpn()) {
      return `Turn off the other VPN (${appState.otherVpns.join(", ")}) first`;
    }
    if (displayedId() === null) return "No location is ready yet";
    return connectBlocker(targetDestinationState(), rankContext(appState));
  });

  const handleClick = async () => {
    try {
      if (isActive()) {
        await appActions.disconnect();
      } else {
        // Resolved fresh at click time: a memo recomputes on `mode`, not on the clock crossing the countdown.
        const id = effectiveActive(appState.mode, Date.now());
        if (id) requestConnect(id);
      }
    } catch (error) {
      // safety net — store actions handle their own errors
      const message = error instanceof Error ? error.message : String(error);
      logError(`Connect button action failed: ${message}`);
    }
  };

  return (
    <Tooltip
      content={disabledReason()}
      disabled={disabledReason() === null}
      triggerClass="w-full"
    >
      <Button
        size="xl"
        variant={isBlockedByOtherVpn() ? "secondary" : look().variant}
        onClick={() => void handleClick()}
        disabled={appState.isLoading || isBlockedByOtherVpn() ||
          !(isActive() || isTargetSelectable())}
      >
        {look().label}
      </Button>
    </Tooltip>
  );
}

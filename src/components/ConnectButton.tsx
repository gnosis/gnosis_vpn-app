import { createMemo } from "solid-js";
import Button from "./common/Button.tsx";
import Tooltip from "./common/Tooltip.tsx";
import { useAppStore } from "../stores/appStore.ts";
import { effectiveActive } from "../stores/destinationMode.ts";
import { requestConnect } from "../stores/exitCost.ts";
import {
  cardConnectBlocker,
  isVpnActive,
  rankContext,
} from "../utils/destinations.ts";
import { logError } from "../utils/appLog.ts";
import { connectButtonLook, isBlockedByOtherVpn } from "../utils/status.ts";
import { cannotPayToConnect } from "../utils/funding.ts";
import { blocksForConnect } from "../utils/killswitch.ts";

export default function ConnectButton() {
  const [appState, appActions] = useAppStore();

  // With no worker to report a connection, the block alone says a connect is still in force.
  const holdsBlock = createMemo(() =>
    blocksForConnect(appState.killswitch.policy)
  );
  const isActive = createMemo(() =>
    isVpnActive(appState.vpnStatus, appState.targetDestination) || holdsBlock()
  );
  const look = createMemo(() =>
    connectButtonLook(
      appState.vpnStatus,
      appState.targetDestination,
      appState.connection.type === "reconnecting" || holdsBlock(),
    )
  );

  const displayedId = createMemo(() =>
    effectiveActive(appState.mode, Date.now())
  );

  const targetDestinationState = createMemo(() => {
    const id = displayedId();
    return id ? appState.destinations[id] : undefined;
  });

  // An unchecked exit the user picked deliberately connects once a check measured it.
  const targetBlocker = createMemo(() =>
    cardConnectBlocker(targetDestinationState(), rankContext(appState))
  );

  const unfunded = createMemo(() =>
    !isActive() && cannotPayToConnect(appState.balance, appState.pixChunkBytes)
  );

  // Disabled while loading needs no reason: that clears by itself in a moment.
  const disabledReason = createMemo((): string | null => {
    if (isActive()) return null;
    if (isBlockedByOtherVpn(appState)) {
      return `Turn off the other VPN (${appState.otherVpns.join(", ")}) first`;
    }
    if (unfunded()) return "Add data to connect";
    if (displayedId() === null) return "No location is ready yet";
    return targetBlocker();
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
        variant={isBlockedByOtherVpn(appState) ? "secondary" : look().variant}
        onClick={() => void handleClick()}
        disabled={appState.isLoading || isBlockedByOtherVpn(appState) ||
          unfunded() || !(isActive() || targetBlocker() === null)}
      >
        {unfunded() ? "Not enough balance to connect" : look().label}
      </Button>
    </Tooltip>
  );
}

import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import { useAppStore } from "../../stores/appStore.ts";
import { effectiveActive } from "../../stores/destinationMode.ts";
import {
  cancelExitCost,
  exitCost,
  exitCostFor,
} from "../../stores/exitCost.ts";
import {
  cardConnectBlocker,
  exitDisplayName,
  isSelectable,
  isVpnActive,
  NOT_RESPONDING,
  rankContext,
} from "../../utils/destinations.ts";
import { useSettingsStore } from "../../stores/settingsStore.ts";
import { StatusIndicator } from "../../components/status/StatusIndicator.tsx";
import Navigation from "../../components/Navigation.tsx";
import ConnectButton from "../../components/ConnectButton.tsx";
import ExitNodeList from "../../components/exitNode/ExitNodeList.tsx";
import LocationCard from "../../components/exitNode/LocationCard.tsx";
import LocationHero from "../../components/exitNode/LocationHero.tsx";
import LocationNotice from "../../components/exitNode/LocationNotice.tsx";
import { openSettings } from "../../utils/settingsPage.ts";
import { useUpdates } from "../settings/useUpdates.ts";
import { isRunningRunMode } from "../../services/vpnService.ts";
import { balanceWarning } from "../../utils/funding.ts";
import { endOfLifeMessage } from "../../utils/updateAvailability.ts";
import { createDeadlineClock } from "../../utils/deadlineClock.ts";
import { channelMaintenanceWarning } from "../../utils/status.ts";
import {
  KILLSWITCH_FAILED,
  killswitchNotice,
  STATE_NOT_SAVED,
} from "../../utils/killswitch.ts";
import Banner from "../../components/common/Banner.tsx";
import ListIcon from "../../components/icons/ListIcon.tsx";
import UpdateIcon from "../../components/icons/UpdateIcon.tsx";
import WarningIcon from "../../components/icons/WarningIcon.tsx";

// Module scope — survives screen switches, resets on app restart.
const [dismissedBalanceStatus, setDismissedBalanceStatus] = createSignal<
  "Low" | "Empty" | null
>(null);
// Module scope like the balance dismissal; a tunnel coming up clears it.
const [dismissedLockdown, setDismissedLockdown] = createSignal(false);

export function MainScreen() {
  const [appState, appActions] = useAppStore();
  const [settings, settingsActions] = useSettingsStore();
  const updates = useUpdates();

  const runModeStatus = createMemo(() =>
    isRunningRunMode(appState.runMode) ? appState.runMode.funding_status : null
  );
  const balanceWarningNow = createMemo(() =>
    balanceWarning(appState.balance, runModeStatus(), appState.pixPricePerByte)
  );
  // Reset dismissal when balance recovers so the next drop resurfaces the banner.
  createEffect(() => {
    if (balanceWarningNow() === null) setDismissedBalanceStatus(null);
  });
  // Somebody else's worker: nothing to pick, probe or connect; it recovers once they stop.
  const inUseByOtherUser = () => appState.vpnStatus === "InUseByOtherUser";

  // Dismissal is per status level so an escalation (Low → Empty) also resurfaces the banner.
  const showBalanceBanner = () => {
    const warning = balanceWarningNow();
    return !inUseByOtherUser() && // a non-owner sees no funds, even ones lingering from before the hand-over
      warning !== null &&
      dismissedBalanceStatus() !== warning.status;
  };

  const blockNotice = createMemo(() => killswitchNotice(appState.killswitch));
  createEffect(() => {
    if (appState.killswitch.policy.type === "connected") {
      setDismissedLockdown(false);
    }
  });
  const showBlockNotice = () => {
    const notice = blockNotice();
    if (notice === null) return null;
    return notice.dismissable && dismissedLockdown() ? null : notice;
  };

  // The outage age has to tick between status updates.
  const [nowMs, setNowMs] = createSignal(Date.now());
  const tick = setInterval(() => setNowMs(Date.now()), 1000);
  onCleanup(() => clearInterval(tick));
  const maintenanceWarning = () =>
    channelMaintenanceWarning(appState.runMode, nowMs());

  // Auto still promotes an exit with no route; offering it would only dim Connect.
  const anyConnectable = createMemo(() => {
    const context = rankContext(appState);
    return Object.values(appState.destinations).some((ds) =>
      isSelectable(ds, context)
    );
  });

  // The destination Connect targets; it vanishes with the status that drops it, and while nothing is connectable.
  const shownDestination = createMemo(() => {
    const id = effectiveActive(appState.mode, Date.now());
    if (!id) return undefined;
    const live = appState.mode.mode.mode === "live" ||
      isVpnActive(appState.vpnStatus, appState.targetDestination);
    if (!live && !anyConnectable()) return undefined;
    return appState.destinations[id];
  });

  // A live tunnel has its own recovery; only an exit we would connect to needs another pick.
  const notRespondingExit = () => {
    const shown = shownDestination();
    if (!shown) return null;
    const isLive = isVpnActive(appState.vpnStatus, appState.targetDestination);
    const blocker = cardConnectBlocker(shown, rankContext(appState));
    const isFailing = blocker === NOT_RESPONDING;
    return !isLive && isFailing ? exitDisplayName(shown.destination) : null;
  };

  // A cost waits on what it was asked over: a connect on the card's exit, a switch on a live tunnel.
  createEffect(() => {
    const request = exitCost();
    if (request === null) return;
    const active = isVpnActive(appState.vpnStatus, appState.targetDestination);
    // with no card to show it on, its Cancel and Switch would be gone too
    const stale = request.switching
      ? !active || !appState.destinations[request.id] || !shownDestination()
      : active || shownDestination()?.destination.id !== request.id;
    if (stale || appState.mode.listOpen) cancelExitCost();
  });
  onCleanup(cancelExitCost);

  return (
    <div class="flex w-full flex-col h-full pt-4 pb-6 px-4">
      <div class="flex flex-row justify-between z-60">
        <StatusIndicator />
        <Navigation gearOnly={!settings.advancedView} />
      </div>

      <main class="mt-5.5 flex min-h-0 flex-1 flex-col overflow-y-auto">
        <Show
          when={!inUseByOtherUser()}
          fallback={
            <LocationNotice title="In use by another user on this computer">
              Gnosis VPN is running for another user account. It becomes
              available here once that user disconnects and quits.
            </LocationNotice>
          }
        >
          <Show
            when={shownDestination()}
            fallback={
              <LocationNotice title="No exit nodes available">
                Checking for new ones…
              </LocationNotice>
            }
          >
            {(destinationState) => (
              <Show
                when={settings.advancedView}
                fallback={
                  <LocationHero destinationState={destinationState()} />
                }
              >
                <LocationCard destinationState={destinationState()} />
              </Show>
            )}
          </Show>
        </Show>
      </main>

      <div class="flex flex-none flex-col gap-2 pt-2.5 empty:hidden">
        {/* No onDismiss: an end of life cannot be waved away. */}
        <Show when={appState.endOfLife}>
          {(endOfLife) => {
            const now = createDeadlineClock(() =>
              Date.parse(endOfLife().ends_at)
            );
            return (
              <Banner
                variant="danger"
                icon={<WarningIcon />}
                onClick={() => openSettings("update")}
              >
                {endOfLifeMessage(endOfLife(), now())}
              </Banner>
            );
          }}
        </Show>
        <Show when={appState.isUpdateAvailable && !appState.endOfLife}>
          <Banner
            variant="update"
            icon={<UpdateIcon />}
            onClick={() => {
              // The Update page shows the install's progress and any failure.
              openSettings("update");
              if (updates.downloaded()) updates.install();
            }}
            onDismiss={() => void settingsActions.setDismissedUpdateVersion(
              appState.availableVersion,
            )}
            dismissAriaLabel="Dismiss update notification"
          >
            {updates.downloaded()
              ? "Click to restart and update"
              : "Update available"}
          </Banner>
        </Show>
        <Show when={showBalanceBanner()}>
          <Banner
            icon={<WarningIcon filled />}
            variant="warning"
            onDismiss={() =>
              setDismissedBalanceStatus(balanceWarningNow()?.status ?? null)}
            dismissAriaLabel="Dismiss balance notification"
            onClick={() => openSettings("usage")}
          >
            {balanceWarningNow()?.text}
          </Banner>
        </Show>
        {/* No dismiss: it clears once the probe answers or another exit is picked. */}
        <Show when={!inUseByOtherUser() && notRespondingExit()}>
          {(name) => (
            <Banner
              icon={<WarningIcon filled />}
              variant="warning"
              announce
              onClick={() => appActions.destinationListOpened()}
            >
              {name()} is not responding. Choose a different location.
            </Banner>
          )}
        </Show>
        {/* Only lockdown's notice dismisses; the others clear once Disconnect lifts the block. */}
        <Show when={showBlockNotice()}>
          {(notice) => (
            <Banner
              icon={<WarningIcon filled />}
              variant={notice().variant}
              announce={!notice().dismissable}
              onDismiss={notice().dismissable
                ? () => setDismissedLockdown(true)
                : undefined}
              dismissAriaLabel="Dismiss lockdown notification"
            >
              {notice().text}
            </Banner>
          )}
        </Show>
        {/* No dismiss: it clears once a connect or disconnect is saved. */}
        <Show when={appState.stateNotSaved === "connection"}>
          <Banner icon={<WarningIcon filled />} variant="warning" announce>
            {STATE_NOT_SAVED}
          </Banner>
        </Show>
        {/* No dismiss: it answers one Connect click and clears on the next. */}
        <Show when={appState.killswitchFailed}>
          <Banner icon={<WarningIcon filled />} variant="warning" announce>
            {KILLSWITCH_FAILED}
          </Banner>
        </Show>
        {/* No dismiss: it clears once the daemon stops listing the other VPN. */}
        <Show when={appState.otherVpns.length > 0}>
          <Banner icon={<WarningIcon filled />} variant="warning" announce>
            Turn off the other VPN ({appState.otherVpns.join(", ")}) to connect
          </Banner>
        </Show>
        {/* No dismiss or click: there is no user action, and it clears once the daemon recovers. */}
        <Show when={maintenanceWarning()}>
          {(warning) => (
            <Banner icon={<WarningIcon filled />} variant="warning">
              {warning()}
            </Banner>
          )}
        </Show>
      </div>

      {/* The cost view carries its own Cancel and Connect */}
      <Show when={!inUseByOtherUser() && exitCostFor() === null}>
        <div class="flex flex-none flex-col gap-2.5 pt-2.5">
          <button
            type="button"
            class="flex h-10.5 w-full cursor-pointer items-center justify-center gap-2.25 rounded-[9px] bg-bg-list text-[13px] font-bold shadow-[inset_0_0_0_1px_var(--color-control-ring)] hover:bg-control-bg"
            onClick={() => appActions.destinationListOpened()}
          >
            {/* Unica77 draws its glyphs high in the line box: 1px each way centres both on the button */}
            <span class="translate-y-px">More locations</span>
            <ListIcon class="h-3 w-4.75 -translate-y-px text-control-tint" />
          </button>
          <ConnectButton />
        </div>
      </Show>

      <Portal>
        <Show when={appState.mode.listOpen}>
          <ExitNodeList
            onClose={(picked) => appActions.destinationListClosed(picked)}
          />
        </Show>
      </Portal>
    </div>
  );
}

export default MainScreen;

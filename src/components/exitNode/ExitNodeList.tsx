import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";
import {
  connectionDestination,
  type Destination,
  type DestinationState,
} from "@src/services/vpnService.ts";
import { useAppStore } from "@src/stores/appStore.ts";
import { bestExit } from "@src/stores/destinationMode.ts";
import { requestConnect } from "@src/stores/exitCost.ts";
import { HOVER_WARM_MS } from "@src/stores/userProbe.ts";
import { useSettingsStore } from "@src/stores/settingsStore.ts";
import { connectButtonLook, isBlockedByOtherVpn } from "@src/utils/status.ts";
import {
  exitDisplayName,
  exitShortId,
  isSelectable,
  isSortedByGrade,
  isVpnActive,
  pickerRows,
  type QuickProbeVerdict,
  quickProbeVerdict,
  type RankContext,
  rankContext,
  type RouteGrade,
  routeGrades,
  sortAlphaDestinations,
} from "@src/utils/destinations.ts";
import GnosisMark from "../common/GnosisMark.tsx";
import PageHeader from "../common/PageHeader.tsx";
import SegmentedControl from "../common/SegmentedControl.tsx";
import LocationRow, {
  ACTION_BUTTON,
  ListRow,
  ShortId,
  STATUS_PILL,
} from "./LocationRow.tsx";

/** Everything the list shows that a status update can change. */
interface ListView {
  // ids, so <For> keeps a row, and a focused button, when only its grade changes
  rows: string[];
  exits: Record<string, Destination>;
  autoOn: boolean;
  connected: boolean;
  current: { id: string; status: "Connected" | "Connecting" } | null;
  attempt: string | null;
}

const OTHER_VPN_REASON = "Other VPN active";

export default function ExitNodeList(props: {
  // the destination chosen, or null when the list was dismissed
  onClose: (picked: string | null) => void;
}) {
  const [appState, appActions] = useAppStore();
  const [settings, settingsActions] = useSettingsStore();

  const rowVerdict = (
    state: DestinationState | undefined,
    context: RankContext,
  ): QuickProbeVerdict =>
    isBlockedByOtherVpn(appState)
      ? { kind: "blocked", reason: OTHER_VPN_REASON }
      : quickProbeVerdict(state, context);

  const [query, setQuery] = createSignal("");
  // exit rows that fit below the list's top without scrolling; null until laid out
  const [fitRows, setFitRows] = createSignal<number | null>(null);

  let searchInputRef: HTMLInputElement | undefined;
  let scrollRef: HTMLDivElement | undefined;
  let listRef: HTMLDivElement | undefined;

  // rows share one height, so the room left divides into whole rows
  const measureFit = () => {
    const row = listRef?.lastElementChild;
    if (!scrollRef || !listRef?.isConnected || !row) return;
    const list = getComputedStyle(listRef);
    const top = listRef.getBoundingClientRect().top -
      scrollRef.getBoundingClientRect().top + scrollRef.scrollTop;
    const room = scrollRef.clientHeight - top -
      parseFloat(getComputedStyle(scrollRef).paddingBottom) -
      parseFloat(list.paddingTop) - parseFloat(list.paddingBottom);
    const gap = parseFloat(list.rowGap) || 0;
    const rowHeight = row.getBoundingClientRect().height + gap;
    setFitRows(Math.max(1, Math.floor((room + gap) / rowHeight)));
  };

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      if (query()) {
        setQuery("");
      } else {
        props.onClose(null);
      }
    }
  }

  onMount(() => {
    searchInputRef?.focus();
    document.addEventListener("keydown", handleKeyDown);
    const resize = new ResizeObserver(measureFit);
    if (scrollRef) resize.observe(scrollRef);
    onCleanup(() => resize.disconnect());
  });
  onCleanup(() => document.removeEventListener("keydown", handleKeyDown));

  const sortedDestinations = createMemo(() => {
    const context = rankContext(appState);
    // the daemon lists destinations best first
    const byQuality = () => appState.availableDestinations;
    switch (settings.exitNodeSortOrder) {
      case "alpha":
        return sortAlphaDestinations(
          appState.availableDestinations,
          appState.destinations,
          context,
        );
      case "recent":
        // a search looks past the history, as the mock's does
        return query().trim() ? byQuality() : appState.recent.flatMap((id) => {
          const state = appState.destinations[id];
          return state ? [state.destination] : [];
        });
      default:
        return byQuality();
    }
  });

  const grades = createMemo(() => routeGrades(appState.destinations));

  // Re-sorts only on membership, Recent's reorders, Quality's bars or a tab switch, so rows don't churn.
  const [frozenList, setFrozenList] = createSignal(sortedDestinations());

  createEffect(
    on(
      () => settings.exitNodeSortOrder,
      () => setFrozenList([...sortedDestinations()]),
      { defer: true },
    ),
  );

  createEffect(() => {
    const next = sortedDestinations();
    const prev = untrack(frozenList);
    const prevIds = new Set(prev.map((d) => d.id));
    const membershipChanged = prevIds.size !== next.length ||
      next.some((d) => !prevIds.has(d.id));
    // the history's order is connections, not health, so it moves only when one is made
    const historyReordered = settings.exitNodeSortOrder === "recent" &&
      !query().trim() && next.some((d, i) => d.id !== prev[i]?.id);
    // Quality follows the bars, but score changes within one bar count move nothing
    const barsOutOfOrder = settings.exitNodeSortOrder === "best" &&
      !query().trim() && !isSortedByGrade(prev.map((d) => d.id), grades());
    if (membershipChanged || historyReordered || barsOutOfOrder) {
      setFrozenList([...next]);
    }
  });

  const isUsable = (id: string) =>
    isSelectable(appState.destinations[id], rankContext(appState)) &&
    appState.availableDestinations.some((d) => d.id === id);

  // live, not held under the pointer: Auto always names the best exit, never the one auto is on
  const autoPick = (): Destination | null => {
    const id = bestExit(appState);
    return id === null ? null : appState.destinations[id].destination;
  };

  // the exit of an attempt in flight, while the main screen's button cancels it
  const attemptTarget = (): string | null =>
    connectButtonLook(
        appState.vpnStatus,
        appState.targetDestination,
        appState.connection.type === "reconnecting",
      ).label === "Cancel"
      ? appState.targetDestination ??
        connectionDestination(appState.connection)
      : null;

  // only Recent pins the current exit; elsewhere it keeps its sorted place
  const pinCurrent = () => settings.exitNodeSortOrder === "recent";

  // only Recent is capped, to the screen; a pinned current exit takes a row of it too
  const rowLimit = (hasCurrent: boolean): number | null => {
    if (settings.exitNodeSortOrder !== "recent") return null;
    const fit = fitRows();
    return fit === null ? null : Math.max(0, fit - (hasCurrent ? 1 : 0));
  };

  const liveView = createMemo((): ListView => {
    const connectedId = connectionDestination(appState.connection);
    // a switch's target too, while the old tunnel goes and no connection names it yet
    const currentId = connectedId ?? attemptTarget();
    const current = currentId === null
      ? undefined
      : appState.destinations[currentId]?.destination;
    const rows = pickerRows(frozenList(), {
      query: query(),
      current: current ?? null,
      pinCurrent: pinCurrent(),
      isUsable,
      limit: rowLimit(current !== undefined),
    });
    const exits: ListView["exits"] = {};
    for (const destination of rows) exits[destination.id] = destination;
    return {
      rows: rows.map((destination) => destination.id),
      exits,
      // connected, "On" means auto was on when this tunnel came up
      autoOn: connectedId === null
        ? appState.mode.mode.mode === "auto"
        : appState.mode.mode.mode === "live" && appState.mode.mode.auto,
      connected: isVpnActive(appState.vpnStatus, appState.targetDestination),
      current: current
        ? {
          id: current.id,
          status: appState.connection.type === "connected"
            ? "Connected"
            : "Connecting",
        }
        : null,
      attempt: attemptTarget(),
    };
  });

  // Rows the status moves glide from where they were (FLIP); the user's own changes jump.
  const rowEls = new Map<string, HTMLElement>();
  let rowTopsBefore: Map<string, number> | null = null;
  const recordRowTops = () => {
    const reducedMotion = globalThis.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    rowTopsBefore = reducedMotion ? null : new Map(
      [...rowEls].map(([id, el]) => [id, el.getBoundingClientRect().top]),
    );
  };
  const glideRows = () => {
    const before = rowTopsBefore;
    rowTopsBefore = null;
    if (!before) return;
    for (const [id, el] of rowEls) {
      const top = before.get(id);
      if (top === undefined) continue;
      const delta = top - el.getBoundingClientRect().top;
      if (Math.abs(delta) < 1) continue;
      el.animate(
        [{ transform: `translateY(${delta}px)` }, { transform: "none" }],
        { duration: 300, easing: "cubic-bezier(0.2,0.8,0.2,1)" },
      );
    }
  };

  // Row changes wait while the pointer is over the list, so rows never move under it; new exits still join at the end.
  const [hovering, setHovering] = createSignal(false);
  const [view, setView] = createSignal(untrack(liveView));
  createEffect(() => {
    const next = liveView();
    if (!hovering()) {
      recordRowTops();
      setView(next);
      return;
    }
    const held = untrack(view);
    const added = next.rows.filter((id) => !(id in held.exits));
    if (added.length === 0) return;
    const exits = { ...held.exits };
    for (const id of added) exits[id] = next.exits[id];
    setView({ ...held, rows: [...held.rows, ...added], exits });
  });
  // the user's own changes, and the layout's, show at once, pointer or not
  createEffect(
    on(
      [query, fitRows, () => settings.exitNodeSortOrder],
      () => {
        rowTopsBefore = null;
        setView(liveView());
      },
      { defer: true },
    ),
  );
  // effects run after the DOM update, so the rows already stand in their new place
  createEffect(on(view, glideRows, { defer: true }));
  // the list's first rows may arrive after the scroll area was measured
  createEffect(on(view, measureFit, { defer: true }));

  const showAuto = () =>
    settings.exitNodeSortOrder === "best" && !query().trim();
  const emptyText = () =>
    settings.exitNodeSortOrder === "recent" &&
      appState.recent.length === 0
      ? "No exits used yet. They show up here once you connect."
      : "No other exits are available right now.";

  // its tunnel exists or is going away; picking it only brings its card back
  const liveOrLeaving = (id: string) =>
    connectionDestination(appState.connection) === id ||
    appState.disconnecting.some((d) => d.destination === id);

  // not view().connected: a tunnel that ended under the pointer would turn a connect into a switch MainScreen drops
  const connectedNow = () =>
    isVpnActive(appState.vpnStatus, appState.targetDestination);

  // the row's Connect / Switch button; both may first show the exit's cost on the card
  const connectTo = (id: string) => {
    if (liveOrLeaving(id)) {
      props.onClose(id);
      return;
    }
    // the view holds still under the pointer, so the exit may have gone or filled since it was drawn
    const isClear =
      rowVerdict(appState.destinations[id], rankContext(appState)).kind ===
        "clear";
    if (!isUsable(id) || !isClear) return;
    if (connectedNow()) {
      // the card keeps the tunnel's exit until the switch is confirmed
      props.onClose(null);
      requestConnect(id, { switching: true, auto: false });
      return;
    }
    props.onClose(id);
    requestConnect(id);
  };
  // checked live: the attempt frozen under the pointer may have connected since, and that tunnel stays
  const cancelAttempt = (id: string) => {
    if (attemptTarget() === id) void appActions.disconnect();
  };
  // a click on the row while disconnected: the main screen's Connect goes there later
  const select = (id: string) => {
    if (liveOrLeaving(id) || isUsable(id)) props.onClose(id);
  };

  const autoTarget = () => autoPick()?.id ?? null;

  // Only a rest warms an exit, so sweeping the pointer across rows opens no sessions.
  let warmTimer: ReturnType<typeof setTimeout> | undefined;
  const restOn = (exitId: () => string | null) => {
    clearTimeout(warmTimer);
    warmTimer = setTimeout(() => {
      const id = exitId();
      if (id !== null && isUsable(id)) appActions.exitWarmed(id);
    }, HOVER_WARM_MS);
  };
  // the warm exit stays warm; only a rest still counting is dropped
  const leaveRow = () => clearTimeout(warmTimer);
  onCleanup(leaveRow);

  // The Auto row's body and button make the named exit auto's; only the button also connects from disconnected.
  const chooseAuto = (connect: boolean) => {
    const target = autoTarget();
    // already on the named exit: the tunnel only becomes auto's
    if (target !== null && liveOrLeaving(target)) {
      appActions.autoResumed();
      return;
    }
    if (connectedNow()) {
      const canSwitch = target !== null && isUsable(target) &&
        !isBlockedByOtherVpn(appState);
      if (!canSwitch) return;
      props.onClose(null);
      requestConnect(target, { switching: true, auto: true });
      return;
    }
    appActions.autoResumed();
    if (!connect || isBlockedByOtherVpn(appState)) return;
    // autoResumed lands on the row's exit unless a newer status ranked another first
    const picked = appState.mode.active;
    if (picked !== null && isUsable(picked)) requestConnect(picked);
  };
  // connected to the named exit as auto's tunnel, there is nothing left to switch to
  const autoSettled = () => {
    const target = autoTarget();
    return view().connected && view().autoOn && target !== null &&
      liveOrLeaving(target);
  };

  const sortOptions = [
    { value: "best" as const, label: "Quality" },
    { value: "recent" as const, label: "Recent" },
    { value: "alpha" as const, label: "A–Z" },
  ];

  return (
    <div class="fixed inset-0 z-100 bg-bg-primary text-text-primary flex flex-col outline-none transition-transform duration-220 ease-[cubic-bezier(0.2,0.8,0.2,1)] starting:translate-x-full motion-reduce:transition-none">
      <PageHeader title="Choose location" onBack={() => props.onClose(null)} />

      <div
        ref={scrollRef}
        class="flex min-h-0 flex-1 flex-col gap-3 pl-3.5 scroller-3.5 pt-1 pb-4"
      >
        <div class="relative shrink-0">
          <svg
            class="pointer-events-none absolute top-2.25 left-2.25 text-text-subtle"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.4"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <circle cx="10.5" cy="10.5" r="7" />
            <path d="M16 16l5 5" />
          </svg>
          <input
            ref={searchInputRef}
            type="text"
            aria-label="Search locations"
            placeholder="Search"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            class="h-7.5 w-full rounded-lg bg-control-bg pr-2.25 pl-6.5 text-xs placeholder:text-text-subtle outline-none focus:outline-2 focus:outline-text-link"
          />
        </div>

        <SegmentedControl
          ariaLabel="Sort by"
          class="self-start"
          options={sortOptions}
          value={settings.exitNodeSortOrder}
          onChange={(order) => void settingsActions.setExitNodeSortOrder(order)}
        />

        <div
          class="shrink-0"
          onMouseEnter={() => setHovering(true)}
          onMouseLeave={() => setHovering(false)}
        >
          <Show
            when={showAuto() || view().rows.length > 0 || query().trim()}
            fallback={
              <p class="px-2.5 py-4 text-center text-[10.5px] text-text-subtle">
                {emptyText()}
              </p>
            }
          >
            <div
              ref={listRef}
              role="group"
              aria-label="Locations"
              class="flex flex-col gap-0.5 rounded-xl bg-bg-list p-1.5"
            >
              <Show when={showAuto()}>
                <div
                  // the Auto row warms the exit it names, read when the rest ends
                  onPointerEnter={() => restOn(autoTarget)}
                  onPointerLeave={leaveRow}
                >
                  <ListRow
                    selectLabel="Use automatic location"
                    onSelect={() => chooseAuto(false)}
                    action={
                      // Disconnected, Auto keeps its Connect even while it is the choice; only a tunnel already on its exit needs no Switch


                        <Show when={!autoSettled()}>
                          <Show
                            when={!isBlockedByOtherVpn(appState)}
                            fallback={
                              <span class="shrink-0 text-xs text-text-subtle">
                                {OTHER_VPN_REASON}
                              </span>
                            }
                          >
                            <button
                              type="button"
                              class={ACTION_BUTTON}
                              aria-label={`${
                                view().connected ? "Switch" : "Connect"
                              } to automatic location`}
                              disabled={appState.isLoading ||
                                autoTarget() === null}
                              onClick={() => chooseAuto(true)}
                            >
                              {view().connected ? "Switch" : "Connect"}
                            </button>
                          </Show>
                        </Show>

                    }
                  >
                    {/* In the colors of auto's "Current Best Location" pill */}
                    <span class="flex h-5.25 w-7.5 shrink-0 items-center justify-center rounded bg-pill-auto text-ok-ink">
                      <GnosisMark class="size-3.5" />
                    </span>
                    <span class="flex min-w-0 flex-1 flex-col gap-1">
                      <span class="text-sm leading-[1.2] font-bold">Auto</span>
                      <span class="text-xs text-text-subtle">
                        Picks the best for you
                      </span>
                      <Show when={autoPick()}>
                        {(pick) => (
                          <span class="truncate text-xs text-text-subtle">
                            {exitDisplayName(pick())}
                            <ShortId id={exitShortId(pick())} />
                          </span>
                        )}
                      </Show>
                    </span>
                    <Show when={view().autoOn}>
                      <span class={STATUS_PILL}>On</span>
                    </Show>
                  </ListRow>
                </div>
              </Show>

              <For each={view().rows}>
                {(id) => {
                  onCleanup(() => rowEls.delete(id));
                  const cancels = () => view().attempt === id;
                  // the rows hold still under the pointer, their bars and button do not
                  const health = createMemo(() => {
                    const state = appState.destinations[id];
                    const grade: RouteGrade = grades()[id] ??
                      { kind: "blocked" };
                    return {
                      grade,
                      verdict: rowVerdict(state, rankContext(appState)),
                    };
                  });
                  return (
                    <div
                      ref={(el) => rowEls.set(id, el)}
                      onPointerEnter={() => restOn(() => id)}
                      onPointerLeave={leaveRow}
                    >
                      <LocationRow
                        destination={view().exits[id]}
                        grade={health().grade}
                        actionLabel={cancels()
                          ? "Cancel"
                          : view().connected
                          ? "Switch"
                          : "Connect"}
                        disabled={appState.isLoading ||
                          !(cancels() || isUsable(id))}
                        verdict={health().verdict}
                        onAction={() =>
                          cancels() ? cancelAttempt(id) : connectTo(id)}
                        onSelect={view().connected
                          ? undefined
                          : () => select(id)}
                        status={!cancels() && view().current?.id === id
                          ? view().current?.status
                          : undefined}
                      />
                    </div>
                  );
                }}
              </For>

              <Show when={query().trim() && view().rows.length === 0}>
                <p class="px-2.5 py-4 text-center text-[10.5px] text-text-subtle">
                  No exit matches “{query().trim()}”.
                </p>
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}

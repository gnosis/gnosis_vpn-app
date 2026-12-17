import { For, Show } from "solid-js";
import type {
  ExitQuality,
  QualityInputKind,
} from "@src/services/vpnService.ts";
import type { RouteGrade } from "@src/utils/destinations.ts";
import CardTooltip from "./CardTooltip.tsx";

const BAR_COUNT = 4;

/** The status dot's green/orange/red, keyed on the filled count. */
const BAND_COLOR: Record<1 | 2 | 3 | 4, string> = {
  4: "text-status-ok",
  3: "text-status-ok",
  2: "text-status-warn",
  1: "text-status-bad",
};

const INPUT_NAME: Record<QualityInputKind, string> = {
  path_value: "path",
  status_rtt_ms: "latency",
  last_session_mib_per_sec: "last session",
  free_slots_share: "free slots",
  load_per_core: "load",
  exit_channels: "channels",
};

/** The score and what was measured toward it; weight-0 inputs are only logged by the daemon. */
function scoreText(quality: ExitQuality): string {
  const parts = quality.inputs
    .filter((input) => input.weight > 0 && input.value !== null)
    .map((input) => `${INPUT_NAME[input.kind]} ${input.points}`);
  const score = `Score ${quality.score} of 100`;
  return parts.length === 0 ? score : `${score}: ${parts.join(", ")}`;
}

function label(grade: RouteGrade): string {
  switch (grade.kind) {
    case "confirmed":
      return scoreText(grade.quality);
    case "unconfirmed":
      return `${scoreText(grade.quality)}, not checked yet`;
    case "blocked":
      return "";
  }
}

/** Four rising bars from the daemon's score: filled once checked, outlined until then. */
export default function SignalBars(props: {
  grade: RouteGrade;
  // no tooltip: inside a clickable area its anchor would swallow the click
  bare?: boolean;
}) {
  const filled = () => props.grade.kind === "confirmed" ? props.grade.bars : 0;
  const filledColor = () =>
    props.grade.kind === "confirmed"
      ? BAND_COLOR[props.grade.bars]
      : BAND_COLOR[1];
  const outlined = () =>
    props.grade.kind === "unconfirmed" ? props.grade.bars : 0;
  const bars = () => (
    <svg
      width="22"
      height="12"
      viewBox="0 0 22 12"
      class="shrink-0"
      role="img"
      aria-label={label(props.grade)}
    >
      <For each={Array.from({ length: BAR_COUNT }, (_, i) => i)}>
        {(i) => {
          const height = 3 * (i + 1);
          const isFilled = () => i < filled();
          const isOutlined = () => i < outlined();
          return (
            <rect
              x={i * 6}
              y={12 - height}
              width="4"
              height={height}
              rx="1"
              class={isFilled()
                ? filledColor()
                : isOutlined()
                ? "text-status-idle"
                : "text-bar-off"}
              fill={isOutlined() ? "none" : "currentColor"}
              stroke={isOutlined() ? "currentColor" : "none"}
              stroke-width="1"
            />
          );
        }}
      </For>
    </svg>
  );

  return (
    <Show when={props.grade.kind !== "blocked"}>
      <Show
        when={!props.bare}
        fallback={bars()}
      >
        <CardTooltip tooltip={`${label(props.grade)}.`}>{bars()}</CardTooltip>
      </Show>
    </Show>
  );
}

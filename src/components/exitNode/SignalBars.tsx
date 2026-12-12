import { For, Show } from "solid-js";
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

function latencyText(rttFactor: number): string {
  if (rttFactor < 1.05) return "the fastest latency";
  return `${rttFactor.toFixed(1)}× the fastest latency`;
}

function label(grade: RouteGrade): string {
  switch (grade.kind) {
    case "confirmed":
      return `Route ${grade.bars} of ${BAR_COUNT}: path ${grade.percentOfBest}% of the best, ${
        latencyText(grade.rttFactor)
      }`;
    case "unconfirmed":
      return grade.percentOfBest === null
        ? "Route not graded yet"
        : `Path ${grade.percentOfBest}% of the best, not checked yet`;
    case "blocked":
      return "";
  }
}

/** Four rising bars: filled once a check confirmed the exit, outlined at its path count until then. */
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
  // an ungraded path outlines all four, so the bars still say "unknown", not "weak"
  const outlined = () =>
    props.grade.kind === "unconfirmed" ? props.grade.bars ?? BAR_COUNT : 0;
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

/** Bits or bytes; the click on the readout switches between them. */
export type RateFamily = "bits" | "bytes";

export interface RateScale {
  unit: string;
  bytesPerUnit: number;
}

const SCALES: Record<RateFamily, RateScale[]> = {
  bits: [
    { unit: "bit/s", bytesPerUnit: 1 / 8 },
    { unit: "kbit/s", bytesPerUnit: 1e3 / 8 },
    { unit: "Mbit/s", bytesPerUnit: 1e6 / 8 },
    { unit: "Gbit/s", bytesPerUnit: 1e9 / 8 },
  ],
  bytes: [
    { unit: "B/s", bytesPerUnit: 1 },
    { unit: "kB/s", bytesPerUnit: 1e3 },
    { unit: "MB/s", bytesPerUnit: 1e6 },
    { unit: "GB/s", bytesPerUnit: 1e9 },
  ],
};

const usable = (bytesPerSecond: number) =>
  Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? bytesPerSecond : 0;

/** The smallest unit whose figure stays below a thousand once rounded, so it never outgrows its cell. */
export function rateScale(
  bytesPerSecond: number,
  family: RateFamily,
): RateScale {
  const scales = SCALES[family];
  const bytes = usable(bytesPerSecond);
  const fitting = scales.find((scale) => bytes / scale.bytesPerUnit < 995);
  return fitting ?? scales[scales.length - 1];
}

/** Two significant digits with a decimal comma ("9,9", "32", "110"); finer steps only flicker. */
export function formatRate(bytesPerSecond: number, scale: RateScale): string {
  const value = usable(bytesPerSecond) / scale.bytesPerUnit;
  if (value < 0.05) return "0";
  if (value < 9.95) return value.toFixed(1).replace(".", ",");
  if (value < 99.5) return value.toFixed(0);
  return String(Math.round(value / 10) * 10);
}

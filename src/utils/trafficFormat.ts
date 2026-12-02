/** Bits or bytes; the click on the readout switches between them. */
export type RateFamily = "bits" | "bytes";

export interface RateScale {
  unit: string;
  bytesPerUnit: number;
  decimals: 0 | 1 | 2;
}

// Smallest first; a fraction of a bit or byte would be noise.
const SCALES: Record<RateFamily, RateScale[]> = {
  bits: [
    { unit: "bit/s", bytesPerUnit: 1 / 8, decimals: 0 },
    { unit: "kbit/s", bytesPerUnit: 1e3 / 8, decimals: 1 },
    { unit: "Mbit/s", bytesPerUnit: 1e6 / 8, decimals: 1 },
    { unit: "Gbit/s", bytesPerUnit: 1e9 / 8, decimals: 2 },
  ],
  bytes: [
    { unit: "B/s", bytesPerUnit: 1, decimals: 0 },
    { unit: "kB/s", bytesPerUnit: 1e3, decimals: 2 },
    { unit: "MB/s", bytesPerUnit: 1e6, decimals: 2 },
    { unit: "GB/s", bytesPerUnit: 1e9, decimals: 2 },
  ],
};

const usable = (bytesPerSecond: number) =>
  Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? bytesPerSecond : 0;

/** The smallest unit whose figure stays below a thousand, so it never outgrows its cell. */
export function rateScale(
  bytesPerSecond: number,
  family: RateFamily,
): RateScale {
  const scales = SCALES[family];
  const bytes = usable(bytesPerSecond);
  const fitting = scales.find((scale) => bytes / scale.bytesPerUnit < 999.5);
  return fitting ?? scales[scales.length - 1];
}

/** At most five characters with a decimal comma, as the live traffic readout shows them ("3,8"). */
export function formatRate(bytesPerSecond: number, scale: RateScale): string {
  const value = usable(bytesPerSecond) / scale.bytesPerUnit;
  // Rounding decides: 99.999 would print as "100,00", a digit too wide.
  const roundsToHundred = Number(value.toFixed(2)) >= 100;
  const digits = scale.decimals === 2 && roundsToHundred ? 1 : scale.decimals;
  return value.toFixed(digits).replace(".", ",");
}

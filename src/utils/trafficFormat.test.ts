import { describe, expect, it } from "vitest";

import { formatRate, rateScale } from "./trafficFormat.ts";

const show = (bytesPerSecond: number, family: "bits" | "bytes") => {
  const scale = rateScale(bytesPerSecond, family);
  return `${formatRate(bytesPerSecond, scale)} ${scale.unit}`;
};

describe("rate readout", () => {
  it("keeps two significant digits below a hundred, whole numbers above", () => {
    expect(show(1_237.5, "bits")).toBe("9,9 kbit/s");
    expect(show(4_000, "bits")).toBe("32 kbit/s");
    expect(show(13_925, "bits")).toBe("111 kbit/s");
    expect(show(475_000, "bits")).toBe("3,8 Mbit/s");
    expect(show(476_000, "bytes")).toBe("476 kB/s");
  });

  it("shows a decimal comma below ten", () => {
    expect(show(1.24, "bits")).toBe("9,9 bit/s");
    expect(show(1.25, "bits")).toBe("10 bit/s");
  });

  it("switches unit before the figure rounds to a thousand", () => {
    expect(show(124_900, "bits")).toBe("999 kbit/s");
    expect(show(124_950, "bits")).toBe("1,0 Mbit/s");
    expect(show(157_000_000, "bits")).toBe("1,3 Gbit/s");
    expect(show(999.5, "bytes")).toBe("1,0 kB/s");
    expect(show(1_500_000_000, "bytes")).toBe("1,5 GB/s");
  });

  it("never needs more than three characters for the figure", () => {
    for (let rate = 1; rate < 1e11; rate *= 1.37) {
      for (const family of ["bits", "bytes"] as const) {
        expect(formatRate(rate, rateScale(rate, family)).length)
          .toBeLessThanOrEqual(3);
      }
    }
  });

  it("treats unusable values as zero", () => {
    expect(show(-5, "bits")).toBe("0 bit/s");
    expect(show(Number.NaN, "bytes")).toBe("0 B/s");
  });

  it("shows nothing below a tenth as a plain zero", () => {
    expect(show(0, "bits")).toBe("0 bit/s");
    expect(show(0.006, "bits")).toBe("0 bit/s");
    expect(show(0.0125, "bits")).toBe("0,1 bit/s");
  });
});

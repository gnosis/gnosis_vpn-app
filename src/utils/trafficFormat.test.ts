import { describe, expect, it } from "vitest";

import { formatRate, rateScale } from "./trafficFormat.ts";

const show = (bytesPerSecond: number, family: "bits" | "bytes") => {
  const scale = rateScale(bytesPerSecond, family);
  return `${formatRate(bytesPerSecond, scale)} ${scale.unit}`;
};

describe("rate readout", () => {
  it("shows bits and bytes per second as whole numbers", () => {
    expect(show(0, "bits")).toBe("0 bit/s");
    expect(show(100, "bits")).toBe("800 bit/s");
    expect(show(999, "bytes")).toBe("999 B/s");
  });

  it("switches to kilo before the figure reaches a thousand", () => {
    expect(show(124.95, "bits")).toBe("1,0 kbit/s");
    expect(show(4_000, "bits")).toBe("32,0 kbit/s");
    expect(show(999.5, "bytes")).toBe("1,00 kB/s");
  });

  it("shows megabits with one decimal and a decimal comma", () => {
    expect(show(124_950, "bits")).toBe("1,0 Mbit/s");
    expect(show(475_000, "bits")).toBe("3,8 Mbit/s");
    expect(show(124_900_000, "bits")).toBe("999,2 Mbit/s");
  });

  it("switches to gigabits before the figure reaches a thousand", () => {
    expect(show(124_950_000, "bits")).toBe("1,00 Gbit/s");
    expect(show(157_000_000, "bits")).toBe("1,26 Gbit/s");
    expect(show(1_250_000_000, "bits")).toBe("10,00 Gbit/s");
  });

  it("shows megabytes with two decimals until a hundred", () => {
    expect(show(476_000, "bytes")).toBe("476,0 kB/s");
    expect(show(4_760_000, "bytes")).toBe("4,76 MB/s");
    expect(show(125_000_000, "bytes")).toBe("125,0 MB/s");
    expect(show(1_500_000_000, "bytes")).toBe("1,50 GB/s");
  });

  it("drops to one decimal when the figure rounds up to a hundred", () => {
    expect(show(99_999_000, "bytes")).toBe("100,0 MB/s");
    expect(show(99_994_000, "bytes")).toBe("99,99 MB/s");
  });

  it("never needs more than five characters for the figure", () => {
    for (let rate = 1; rate < 1e11; rate *= 1.37) {
      for (const family of ["bits", "bytes"] as const) {
        expect(formatRate(rate, rateScale(rate, family)).length)
          .toBeLessThanOrEqual(5);
      }
    }
  });

  it("treats unusable values as zero", () => {
    expect(show(-5, "bits")).toBe("0 bit/s");
    expect(show(Number.NaN, "bytes")).toBe("0 B/s");
  });
});

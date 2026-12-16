import type {
  BalanceResponse,
  Capacity,
  PixChunkStats,
} from "@src/services/vpnService.ts";

export const BYTES_PER_MB = 1_048_576n;
export const BYTES_PER_GB = BYTES_PER_MB * 1024n;

/** One decimal below 100, whole up to 999; null when it would take four digits. */
function threeDigits(value: bigint, unit: bigint): string | null {
  const tenths = (value * 10n + unit / 2n) / unit;
  if (tenths < 1000n) return `${tenths / 10n}.${tenths % 10n}`;
  const whole = (value + unit / 2n) / unit;
  return whole < 1000n ? `${whole}` : null;
}

const COMPACT_SUFFIXES = ["MB", "GB", "TB", "PB", "EB", "ZB", "YB"] as const;

/** At most three digits, e.g. 999 GB, 99.9 GB, 999 MB, 99.9 MB; sized for the top bar. */
export function formatCreditCompact(creditBytes: bigint): string {
  if (creditBytes === 0n) return "0 MB";
  let unitBytes = BYTES_PER_MB;
  for (const suffix of COMPACT_SUFFIXES) {
    const label = threeDigits(creditBytes, unitBytes);
    if (label !== null) return `${label} ${suffix}`;
    unitBytes *= 1024n;
  }
  // Summed u64 allocations stay far below this.
  return "999+ YB";
}

const COUNT_SUFFIXES = ["k", "M", "B", "T"] as const;

/** At most three digits, e.g. 999, 1.0k, 99.9k, 999k, 1.2M. */
export function formatCountCompact(count: bigint): string {
  if (count < 1000n) return `${count}`;
  let unit = 1000n;
  for (const suffix of COUNT_SUFFIXES) {
    const label = threeDigits(count, unit);
    if (label !== null) return `${label}${suffix}`;
    unit *= 1000n;
  }
  // Renewals from summed u64 allocations stay far below this.
  return "999+T";
}

/** Whole exits the credit covers at one PIX chunk each. */
export function exitsCovered(creditBytes: bigint, chunkBytes: bigint): bigint {
  if (chunkBytes === 0n) return 0n;
  return creditBytes / chunkBytes;
}

/** The live tunnel's data left: "Free" before the exit asks for a chunk, "—" while unmeasured. */
export function formatDataLeft(pix: PixChunkStats): string {
  if (pix.phase === "free") return "Free";
  if (pix.bytes_left === null) return "—";
  return formatCreditCompact(BigInt(pix.bytes_left));
}

/** Unspent share of the newest chunk, so each renewal refills it; full while nothing is bought or measured yet. */
export function dataLeftFraction(pix: PixChunkStats): number {
  const unmeasured = pix.bytes_left === null || pix.bytes_bought === 0;
  if (unmeasured) return 1;
  // The exit renews before a chunk runs out; the old chunk's tail keeps it full.
  return Math.min(1, pix.bytes_left! / pix.chunk_bytes);
}

/** wxHOPR held across open channels, the Safe, the node EOA and the funds paying for exit traffic. */
export function sumCapacityStake(balance: BalanceResponse): bigint {
  const caps = balance.capacity_allocations;
  if (!caps) return 0n;
  return Object.values(caps.peer_allocations).reduce(
    (sum, c) => sum + c.stake,
    caps.node.stake + caps.safe.stake + caps.exit_traffic.stake,
  );
}

/** Data left: all wxHOPR at the PIX price, as the client reports it.
 * Without a PIX price, the byte_capacity of every allocation at the relay rate. */
export function computeEffectiveCredit(balance: BalanceResponse): bigint {
  const caps = balance.capacity_allocations;
  if (!caps) return 0n;
  if (caps.exit_traffic.price_per_byte > 0n) {
    return BigInt(caps.exit_traffic.total_bytes_at_pix_price);
  }
  return Object.values(caps.peer_allocations).reduce(
    (sum, c) => sum + BigInt(c.byte_capacity),
    BigInt(caps.node.byte_capacity) + BigInt(caps.safe.byte_capacity) +
      BigInt(caps.exit_traffic.byte_capacity),
  );
}

/** One line of {@link creditBreakdown}: an allocation, a sum of the lines above it, or an amount taken off them. */
export interface CreditLine {
  label: string;
  /** At the relay rate; null for lines holding the PIX pool, which never pays relays. */
  bytes: bigint | null;
  /** At the PIX price; null without one. */
  pixBytes: bigint | null;
  stake: bigint;
  kind: "part" | "sum" | "minus";
  /** A part whose label stands out like a sum's. */
  boldLabel?: boolean;
}

/** Each allocation, the total without the PIX pool, the reserved activation fee and the total left for data; null before allocations arrive. */
export function creditBreakdown(balance: BalanceResponse): CreditLine[] | null {
  const caps = balance.capacity_allocations;
  if (!caps) return null;
  const exit = caps.exit_traffic;
  const price = exit.price_per_byte;
  const line = (
    label: string,
    parts: Pick<Capacity, "stake" | "byte_capacity">[],
    kind: CreditLine["kind"] = "part",
  ): CreditLine => {
    const stake = parts.reduce((total, c) => total + c.stake, 0n);
    return {
      label,
      bytes: parts.includes(exit)
        ? null
        : parts.reduce((total, c) => total + BigInt(c.byte_capacity), 0n),
      pixBytes: price > 0n ? stake / price : null,
      stake,
      kind,
    };
  };
  const channels = Object.values(caps.peer_allocations);
  const held = [caps.node, caps.safe, ...channels];
  const all = line("Total", [...held, exit], "sum");
  const lines = [
    line("EOA", [caps.node]),
    line("Safe", [caps.safe]),
    line("Channels", channels),
    line("Without PIX pool", held, "sum"),
    { ...line("PIX pool", [exit]), boldLabel: true },
  ];
  const reserved = exit.kept_from_data;
  if (reserved === 0n) return [...lines, all];
  return [
    ...lines,
    {
      label: "Reserved",
      bytes: null,
      pixBytes: price > 0n ? reserved / price : null,
      stake: reserved,
      kind: "minus",
      boldLabel: true,
    },
    {
      label: "Total",
      bytes: null,
      pixBytes: price > 0n ? BigInt(exit.total_bytes_at_pix_price) : null,
      // Negative while the funds are under the fee; the data left stops at zero.
      stake: all.stake - reserved,
      kind: "sum",
    },
  ];
}

/** Two decimals in GB, or in MB below one GB. */
export function formatCreditPrecise(creditBytes: bigint): string {
  const [unit, suffix] = creditBytes < BYTES_PER_GB
    ? [BYTES_PER_MB, "MB"]
    : [BYTES_PER_GB, "GB"];
  const hundredths = (creditBytes * 100n + unit / 2n) / unit;
  return `${hundredths / 100n}.${
    String(hundredths % 100n).padStart(2, "0")
  } ${suffix}`;
}

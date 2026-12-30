import type {
  BalanceResponse,
  Connection,
  FundingLevel,
  FundingStatus,
} from "@src/services/vpnService.ts";
import { isUnfunded } from "@src/utils/connectStage.ts";
import { BYTES_PER_GB } from "@src/utils/credit.ts";

export type StatusText = "Sufficient" | "Low" | "Empty" | string;

/** The levels the client reports: balance's funding_status (fresher) wins, runModeStatus is the pre-balance fallback. */
export function resolveFundingStatus(
  balance: BalanceResponse | null,
  runModeStatus: FundingStatus | null,
): FundingStatus | null {
  return balance?.funding_status ?? runModeStatus ?? null;
}

function toStatusText(level: FundingLevel): StatusText {
  switch (level) {
    case "good":
      return "Sufficient";
    case "low":
      return "Low";
    case "empty":
      return "Empty";
  }
}

export function deriveTrafficStatus(
  balance: BalanceResponse | null,
  runModeStatus: FundingStatus | null,
): StatusText {
  const status = resolveFundingStatus(balance, runModeStatus);
  return status ? toStatusText(status.traffic) : "Sufficient";
}

/** The data left can't pay for one PIX chunk; false while the balance or the PIX price is unknown. */
export function cannotPayToConnect(
  balance: BalanceResponse | null,
  chunkBytes: number | null,
): boolean {
  const exit = balance?.capacity_allocations?.exit_traffic;
  if (!exit || exit.price_per_byte <= 0n) return false;
  return exit.total_bytes_at_pix_price < Math.max(chunkBytes ?? 0, 1);
}

/** Out of data behind an armed killswitch: nothing passes until a top-up or a Disconnect. The tray's twin is in `types.rs`. */
export function isBlockedOutOfData(
  connection: Connection,
  balance: BalanceResponse | null,
): boolean {
  if (isUnfunded(connection)) return true;
  const hasNoData = cannotPayToConnect(balance, null);
  if (connection.type === "reconnecting") return hasNoData;
  if (connection.type !== "connected" || connection.stall === null) {
    return false;
  }
  // A stall on a paid chunk is a network problem.
  const phase = connection.pix?.phase;
  const isUnpaid = phase === "payment_pending" || phase === "payment_failed";
  return hasNoData && isUnpaid;
}

/** Rounds `amount` up to the next multiple of `step`. */
export function roundUpToStep(amount: bigint, step: bigint): bigint {
  return ((amount + step - 1n) / step) * step;
}

/** `wxhopr` as data at the PIX `pricePerByte`, rounded up to whole GB; null without a price. */
export function dataToSend(
  wxhopr: bigint,
  pricePerByte: bigint,
): bigint | null {
  if (pricePerByte <= 0n) return null;
  return roundUpToStep(
    (wxhopr + pricePerByte - 1n) / pricePerByte,
    BYTES_PER_GB,
  );
}

/** The amount to start with: {@link dataToSend} rounded up to the next 10 GB. */
export function dataToStart(
  wxhopr: bigint,
  pricePerByte: bigint,
): bigint | null {
  const bytes = dataToSend(wxhopr, pricePerByte);
  return bytes === null ? null : roundUpToStep(bytes, 10n * BYTES_PER_GB);
}

/** `wxhopr` as data at the PIX `pricePerByte`, to the closest whole GB; null without a price. */
export function dataToNearestGb(
  wxhopr: bigint,
  pricePerByte: bigint,
): bigint | null {
  if (pricePerByte <= 0n) return null;
  const bytes = wxhopr / pricePerByte;
  return (bytes + BYTES_PER_GB / 2n) / BYTES_PER_GB * BYTES_PER_GB;
}

/** A {@link dataToSend} amount, always whole GB. */
export function formatDataToSend(bytes: bigint): string {
  return `${bytes / BYTES_PER_GB} GB`;
}

/** The Low/Empty warning the main screen and the Usage tab share; null while traffic is Sufficient. */
export function balanceWarning(
  balance: BalanceResponse | null,
  runModeStatus: FundingStatus | null,
  pricePerByte: bigint,
): { status: "Low" | "Empty"; text: string } | null {
  const funding = resolveFundingStatus(balance, runModeStatus);
  if (!funding || funding.traffic === "good") return null;
  const status = funding.traffic === "empty" ? "Empty" : "Low";
  // The client's wxHOPR up to 30 GB in total, as data at the PIX price.
  const deficit = funding.wxhopr_deficit;
  const toAdd = deficit === null ? null : dataToSend(deficit, pricePerByte);
  const ask = toAdd === null
    ? "Add data"
    : `Add ${formatDataToSend(toAdd)} of data`;
  return {
    status,
    text: `Balance ${status.toLowerCase()}. ${ask} to stay connected`,
  };
}

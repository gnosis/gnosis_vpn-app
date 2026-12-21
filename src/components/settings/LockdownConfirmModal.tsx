import { createUniqueId } from "solid-js";
import { Modal } from "../common/Modal.tsx";

const backButtonClass =
  "grow h-10 px-4 text-sm rounded-lg font-bold border border-border bg-transparent text-text-primary hover:bg-darken hover:cursor-pointer transition-colors";

const enableButtonClass =
  "grow h-10 px-4 text-sm rounded-lg font-bold border border-transparent bg-status-bad text-white hover:brightness-90 hover:cursor-pointer transition";

function ExclamationCircleIcon() {
  return (
    <svg
      width="40"
      height="40"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      class="text-text-red"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 7v6" />
      <circle cx="12" cy="16.75" r="0.5" fill="currentColor" />
    </svg>
  );
}

/** Asks before Lockdown-Mode goes on, since it can leave the computer without internet. */
export default function LockdownConfirmModal(props: {
  open: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const textId = createUniqueId();

  return (
    <Modal
      open={props.open}
      onClose={() => props.onClose()}
      ariaLabelledBy={textId}
    >
      <div class="flex flex-col items-center gap-3">
        <ExclamationCircleIcon />
        <div
          id={textId}
          class="flex flex-col gap-2 text-[13px]/[18px] text-text-secondary"
        >
          <p>
            <span class="font-semibold text-text-primary">Attention:</span>{" "}
            enabling this will always require a Gnosis VPN connection to reach
            the internet.
          </p>
          <p>
            This setting also blocks the internet after you click Disconnect or
            Quit, and while Gnosis VPN is not running. Only switching
            Lockdown-Mode off or uninstalling Gnosis VPN lifts the block.
          </p>
        </div>
        <div class="flex w-full gap-2 pt-1">
          <button
            type="button"
            class={backButtonClass}
            onClick={() => props.onClose()}
          >
            Back
          </button>
          <button
            type="button"
            class={enableButtonClass}
            onClick={() => props.onConfirm()}
          >
            Enable anyway
          </button>
        </div>
      </div>
    </Modal>
  );
}

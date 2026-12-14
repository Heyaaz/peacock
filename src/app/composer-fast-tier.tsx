import type { MessageDelivery } from "../../shared/agent-contract";
import type { MessageInput } from "../backend/types";
import { t } from "../i18n";

export const FAST_SERVICE_TIERS = new Set([
  "priority",
  "openai-only",
  "claude-only",
]);

export async function requestFastTier(options: {
  fast: boolean;
  send: (input: MessageInput) => Promise<MessageDelivery | undefined>;
  report: (message: string) => void;
}): Promise<void> {
  try {
    await options.send({
      text: options.fast ? "/fast on" : "/fast off",
      images: [],
      files: [],
    });
  } catch (error) {
    options.report(error instanceof Error ? error.message : String(error));
  }
}

export interface FastTierRequest {
  sessionId: string;
}

export function fastTierBusy(
  request: FastTierRequest | null,
  sessionId: string,
): boolean {
  return request?.sessionId === sessionId;
}

export function advertisesFast(
  commands: readonly { name: string }[],
): boolean {
  return commands.some((command) => command.name === "fast");
}

export interface FastTierControlsProps {
  commands: readonly { name: string }[];
  fastMode: boolean;
  busy: boolean;
  readOnly: boolean;
  onSelect: (fast: boolean) => void;
}

export function FastTierControls({
  commands,
  fastMode,
  busy,
  readOnly,
  onSelect,
}: FastTierControlsProps) {
  if (!advertisesFast(commands)) return null;
  const disabled = readOnly || busy;
  return (
    <span
      className="config-option-menu-fast"
      role="group"
      aria-label={t("Fast 모드")}
    >
      <button
        type="button"
        aria-pressed={fastMode}
        disabled={disabled}
        title={t("Fast 모드 켜기 (/fast on)")}
        onClick={() => onSelect(true)}
      >
        Fast on
      </button>
      <button
        type="button"
        aria-pressed={!fastMode}
        disabled={disabled}
        title={t("Fast 모드 끄기 (/fast off)")}
        onClick={() => onSelect(false)}
      >
        Fast off
      </button>
    </span>
  );
}


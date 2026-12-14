import { homedir } from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { DEFAULT_MODEL_PRESET } from "../shared/agent-contract.js";
import type { SessionMetadataStore } from "./session-metadata-store.js";
import {
  GjcSdkCli,
  SdkCliError,
  brokerExec,
  freshOperationRef,
  isLifecycleUncertain,
  isSessionMissing,
  isSessionUnreachable,
  type SdkSessionRow,
} from "./gjc-sdk-cli.js";



export function missingSessionError(error: unknown): boolean {
  if (isSessionMissing(error)) return true;
  const text = error instanceof Error ? error.message : String(error);
  return /saved session does not exist|session is not indexed|unknown GJC session/iu.test(
    text,
  );
}

export function lifecycleUncertainError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /terminal_uncertain|lifecycle terminal evidence could not be verified|retained artifacts require reconciliation|cleanup authority is uncertain|cannot be deleted safely|requires durable locator authority|ownership is uncertain|authority is ambiguous|authority is pending/iu.test(
    text,
  );
}

export function uncertainLifecycleOutcomeError(error: unknown): boolean {
  if (!(error instanceof SdkCliError)) return false
  return (
    error.code === "operation_failed" &&
    (error.outcomeCertainty === "unknown" ||
      /outcome could not be established/iu.test(error.message))
  )
}

export function lifecycleInputRefused(error: unknown): boolean {
  return (
    error instanceof SdkCliError &&
    error.diagnostics.some(
      (diagnostic) => diagnostic.code === "lifecycle_input_refused",
    )
  )
}

export function lifecycleLegacyHistoryAmbiguous(error: unknown): boolean {
  return (
    error instanceof SdkCliError &&
    error.diagnostics.some(
      (diagnostic) => diagnostic.code === "lifecycle_legacy_history_ambiguous",
    )
  )
}

export function liveSessionDeleteError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /live_session|refusing to delete a live session/iu.test(text);
}

export function missingLifecycleSessionError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /not_found|session is not indexed|does not exist/iu.test(text);
}

export function busyPromptError(error: unknown): boolean {
  if (error instanceof SdkCliError) {
    if (error.code === "busy" || error.code === "prompt_busy" || error.code === "agent_busy")
      return true;
  }
  const text = error instanceof Error ? error.message : String(error);
  return /already has an active prompt|is running a turn and refused|turn\.prompt is unavailable while the agent is busy|agent is busy.*turn\.steer|prompt_busy|agent_busy/iu.test(
    text,
  );
}

export function cancelledOperationError(error: unknown): boolean {
  const value =
    error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /\b(?:operation[ _-]?aborted|operation[ _-]?cancelled|operation[ _-]?canceled|aborterror|request aborted)\b/iu.test(
    value,
  );
}
export function uncertainAfterSendError(error: unknown): boolean {
  if (error instanceof SdkCliError && error.code === "uncertain_after_send")
    return true;
  const text = error instanceof Error ? error.message : String(error);
  return /uncertain_after_send|SDK request outcome is uncertain after the frame was sent|request was sent but its outcome is uncertain/iu.test(
    text,
  );
}

export function brokerFailureMessage(error: unknown): string {
  const candidate =
    error && typeof error === "object"
      ? (error as { stdout?: unknown; stderr?: unknown; message?: unknown })
      : undefined;
  for (const output of [candidate?.stdout, candidate?.stderr]) {
    if (typeof output !== "string" || !output.trim()) continue;
    try {
      const parsed = JSON.parse(output) as { error?: { message?: unknown } };
      if (typeof parsed.error?.message === "string" && parsed.error.message)
        return parsed.error.message;
    } catch {
      return output.trim();
    }
  }
  return typeof candidate?.message === "string"
    ? candidate.message
    : String(error);
}

export function requestFailureDetail(
  value: unknown,
  fallback: string,
): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fallback;
  const receipt = value as Record<string, unknown>;
  if (typeof receipt.error === "string") return receipt.error;
  if (receipt.error && typeof receipt.error === "object" && !Array.isArray(receipt.error)) {
    const detail = (receipt.error as Record<string, unknown>).message;
    if (typeof detail === "string") return detail;
  }
  if (typeof receipt.message === "string") return receipt.message;
  if (typeof receipt.detail === "string") return receipt.detail;
  return fallback;
}

export const PROMPT_PREFLIGHT_CANCELLED_MESSAGE =
  "Prompt preflight was cancelled before execution.";

export function promptPreflightNotExecutedError(
  error: unknown,
): error is SdkCliError {
  return (
    error instanceof SdkCliError &&
    error.code === "busy" &&
    error.message === PROMPT_PREFLIGHT_CANCELLED_MESSAGE
  );
}

export function promptPreflightNotExecutedReceipt(
  value: unknown,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const receipt = value as Record<string, unknown>;
  if (receipt.accepted !== false && receipt.status !== "rejected")
    return false;
  if (!receipt.error || typeof receipt.error !== "object" || Array.isArray(receipt.error))
    return false;
  const error = receipt.error as Record<string, unknown>;
  return (
    error.code === "busy" &&
    error.message === PROMPT_PREFLIGHT_CANCELLED_MESSAGE
  );
}

export const PROMPT_NOT_EXECUTED_MESSAGE =
  "GJC가 메시지를 받았지만 실행을 시작하기 전에 취소했습니다(이전 작업이나 컨텍스트 압축이 끝나지 않음). 메시지는 실행되지 않았으니 다시 보내 주세요.";

export const SHARED_ROUTE_UNAVAILABLE_MESSAGE =
  "이 세션의 공유 제어 경로를 확인할 수 없습니다. 세션과 기록은 그대로 유지됩니다. GJC에서 세션을 다시 열거나 잠시 뒤 다시 시도하면 이어서 제어할 수 있습니다.";

export const OWNED_STOP_UNAVAILABLE_MESSAGE =
  "이 세션은 앱에서 계속 제어할 수 있지만, GJC가 이 호스트의 소유자 중지(Stop) 권한을 확인할 수 없습니다. 작업과 백그라운드 작업이 멈췄다면 그 결과는 확정되지 않았습니다. 세션이 중지를 허용하면 다시 시도해 주세요.";

export class OwnedStopUnavailableError extends Error {
  constructor(cause?: unknown) {
    super(
      OWNED_STOP_UNAVAILABLE_MESSAGE,
      ...(cause === undefined ? [] : [{ cause }]),
    );
    this.name = "OwnedStopUnavailableError";
  }
}


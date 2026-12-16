import { invoke } from "@tauri-apps/api/core";
import type {
  ModelUsageDesktopBridge,
  ModelUsageReport,
  ModelUsageSource,
} from "../../shared/model-usage";
import {
  parseAntigravityUsage,
  parseClaudeUsage,
  parseCodexRollout,
  parseOmpUsage,
} from "../../shared/model-usage-parse";
import { parseNativeError } from "./native-bridge";

interface NativeUsageInputs {
  nowMs: number;
  codexTails: string[];
  claudeMonths: { month: string; tail: string | null }[];
  claudeSignedInAs: string | null;
  antigravity: NativeCliUsage;
  omp?: NativeCliUsage;
}

interface NativeCliUsage {
  installed: boolean;
  ok: boolean;
  stdout: string;
  recordedAtMs: number;
}

function failed(
  id: ModelUsageSource["id"],
  label: string,
  note: NonNullable<ModelUsageSource["note"]>,
): ModelUsageSource {
  return { id, label, rows: [], note };
}

function monthsFor(nowMs: number): string[] {
  const now = new Date(nowMs);
  const current = now.toISOString().slice(0, 7);
  const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0))
    .toISOString()
    .slice(0, 7);
  return [current, previous];
}

function cliUsage(raw: unknown, nowMs: number): NativeCliUsage {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    installed: value.installed === true,
    ok: value.ok === true,
    stdout: typeof value.stdout === "string" ? value.stdout : "",
    recordedAtMs: typeof value.recordedAtMs === "number" ? value.recordedAtMs : nowMs,
  };
}

export function buildNativeModelUsageReport(inputs: NativeUsageInputs): ModelUsageReport {
  const live = parseOmpUsage(inputs.omp?.ok ? inputs.omp.stdout : "");
  const liveCodex = live.get("openai-codex");
  let codex: ModelUsageSource | undefined = liveCodex
    ? {
        id: "codex",
        label: "Codex",
        rowKind: "account",
        rows: liveCodex.rows,
        ...(liveCodex.recordedAt ? { recordedAt: liveCodex.recordedAt } : {}),
      }
    : undefined;
  for (const tail of codex ? [] : inputs.codexTails) {
    const parsed = parseCodexRollout(tail.split("\n"));
    if (!parsed) continue;
    codex = {
      id: "codex",
      label: "Codex",
      rows: [{ label: parsed.limit, windows: parsed.windows }],
      ...(parsed.recordedAt ? { recordedAt: parsed.recordedAt } : {}),
    };
    break;
  }
  let claude: ModelUsageSource | undefined;
  for (const entry of inputs.claudeMonths) {
    if (!entry.tail) continue;
    const parsed = parseClaudeUsage(entry.tail.split("\n"), inputs.claudeSignedInAs ?? undefined);
    if (!parsed) continue;
    claude = {
      id: "claude",
      label: "Claude",
      rowKind: "account",
      rows: parsed.rows,
      ...(parsed.recordedAt ? { recordedAt: parsed.recordedAt } : {}),
    };
    break;
  }
  const antigravity: ModelUsageSource = !inputs.antigravity.installed
    ? failed("antigravity", "Antigravity", "cli_missing")
    : inputs.antigravity.ok
      ? (() => {
          const rows = parseAntigravityUsage(inputs.antigravity.stdout);
          return rows.length > 0
            ? {
                id: "antigravity" as const,
                label: "Antigravity",
                rowKind: "group" as const,
                rows,
                recordedAt: new Date(inputs.antigravity.recordedAtMs).toISOString(),
              }
            : failed("antigravity", "Antigravity", "read_failed");
        })()
      : failed("antigravity", "Antigravity", "cli_failed");
  return {
    readAt: new Date(inputs.nowMs).toISOString(),
    sources: [
      claude ?? failed("claude", "Claude", "no_local_record"),
      codex ?? failed("codex", "Codex", "no_local_record"),
      antigravity,
    ],
  };
}

export function createTauriUsageBridge(
  now: () => number = Date.now,
  invokeNative: typeof invoke = invoke,
): ModelUsageDesktopBridge {
  let inFlight: Promise<ModelUsageReport> | undefined;
  const readOnce = async (): Promise<ModelUsageReport> => {
      const nowMs = now();
      try {
        const raw = await invokeNative<unknown>("native_model_usage_inputs", {
          claudeMonths: monthsFor(nowMs),
          nowMs,
        });
        const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const codexTails = Array.isArray(value.codexTails)
          ? value.codexTails.filter((entry): entry is string => typeof entry === "string")
          : [];
        const claudeMonths = Array.isArray(value.claudeMonths)
          ? value.claudeMonths.flatMap((entry) => {
              if (!entry || typeof entry !== "object") return [];
              const record = entry as Record<string, unknown>;
              if (typeof record.month !== "string") return [];
              return [
                {
                  month: record.month,
                  tail: typeof record.tail === "string" ? record.tail : null,
                },
              ];
            })
          : [];
        return buildNativeModelUsageReport({
          nowMs: typeof value.nowMs === "number" ? value.nowMs : nowMs,
          codexTails,
          claudeMonths,
          claudeSignedInAs:
            typeof value.claudeSignedInAs === "string" ? value.claudeSignedInAs : null,
          antigravity: cliUsage(value.antigravity, nowMs),
          omp: cliUsage(value.omp, nowMs),
        });
      } catch (error) {
        throw parseNativeError(error);
      }
  };
  return {
    read(): Promise<ModelUsageReport> {
      inFlight ??= readOnce().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
  };
}

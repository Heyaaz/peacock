
export type ModelUsageProviderId = "claude" | "codex" | "antigravity";

export interface ModelUsageWindow {
  kind: "five_hour" | "weekly" | "scoped";
  label?: string;
  remainingPercent: number;
  resetsAt?: string;
}

export interface ModelUsageRow {
  label: string;
  windows: ModelUsageWindow[];
  active?: boolean;
}

export type ModelUsageNote =
  | "no_local_record"
  | "cli_missing"
  | "read_failed"
  | "cli_failed";

export interface ModelUsageSource {
  id: ModelUsageProviderId;
  label: string;
  rowKind?: "account" | "group";
  rows: ModelUsageRow[];
  recordedAt?: string;
  note?: ModelUsageNote;
}

export interface ModelUsageReport {
  sources: ModelUsageSource[];
  readAt: string;
}

export const MODEL_USAGE_IPC = {
  read: "model-usage:read",
} as const;

export interface ModelUsageDesktopBridge {
  read(): Promise<ModelUsageReport>;
}

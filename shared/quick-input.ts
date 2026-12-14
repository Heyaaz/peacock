import { projectPathOf, type AgentSession } from "./agent-contract.js";

export const QUICK_INPUT_IPC = {
  state: "gajae:quick-input:state",
  capture: "gajae:quick-input:capture",
  submit: "gajae:quick-input:submit",
  dismiss: "gajae:quick-input:dismiss",
  openScreenRecordingSettings: "gajae:quick-input:open-screen-recording-settings",
  shown: "gajae:quick-input:shown",
} as const;

export type QuickInputShortcutStatus =
  | { state: "off" }
  | { state: "registered"; accelerator: string }
  | { state: "failed"; accelerator: string; reason: "invalid" | "unavailable" };

export interface QuickInputState {
  projects: string[];
}

export interface QuickInputCapture {
  id: string;
  name: string;
  data: string;
}

export type ScreenCaptureResult =
  | { outcome: "captured"; capture: QuickInputCapture }
  | { outcome: "cancelled" }
  | { outcome: "permission-denied" }
  | { outcome: "failed"; message: string };

export interface QuickInputSubmission {
  workspace: string;
  prompt: string;
  captureIds: string[];
}

export interface QuickInputDesktopBridge {
  state(): Promise<QuickInputState>;
  capture(): Promise<ScreenCaptureResult>;
  submit(submission: QuickInputSubmission): Promise<void>;
  dismiss(): Promise<void>;
  openScreenRecordingSettings(): Promise<void>;
  onShown(listener: () => void): () => void;
}

export function quickInputProjects(
  sessions: readonly Pick<AgentSession, "workspace" | "worktree" | "updatedAtMs">[],
  fallbackWorkspace: string,
): string[] {
  const ranked = [...sessions].sort(
    (left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0),
  );
  const projects = new Set(ranked.map(projectPathOf));
  if (fallbackWorkspace) projects.add(fallbackWorkspace);
  projects.delete("");
  return [...projects];
}

export function parseQuickInputSubmission(value: unknown): QuickInputSubmission {
  const candidate =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const { workspace, prompt, captureIds } = candidate;
  if (typeof workspace !== "string" || !workspace.startsWith("/"))
    throw new Error("Quick input workspace must be an absolute path");
  if (typeof prompt !== "string" || prompt.length > 100_000)
    throw new Error("Quick input prompt must be text");
  if (
    !Array.isArray(captureIds) ||
    captureIds.length > 6 ||
    captureIds.some((id) => typeof id !== "string")
  )
    throw new Error("Quick input captures are invalid");
  if (!prompt.trim() && captureIds.length === 0)
    throw new Error("Quick input is empty");
  return { workspace, prompt, captureIds: captureIds as string[] };
}

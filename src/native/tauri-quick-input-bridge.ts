import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AgentSession, ImageAttachment } from "../../shared/agent-contract";
import {
  parseQuickInputSubmission,
  quickInputProjects,
  type QuickInputCapture,
  type QuickInputDesktopBridge,
  type QuickInputShortcutStatus,
} from "../../shared/quick-input";
import { parseNativeError } from "./native-bridge";

interface QuickCaptureResponse {
  outcome?: unknown;
  capture?: unknown;
  file?: unknown;
  message?: unknown;
}

export interface TauriQuickInputOptions {
  projects?: () => Promise<string[]> | string[];
  onSubmit?: (input: {
    workspace: string;
    prompt: string;
    images: { file: string; capture: QuickInputCapture }[];
  }) => Promise<void>;
  invokeNative?: typeof invoke;
  listenNative?: (handler: () => void) => Promise<UnlistenFn>;
}

export interface QuickInputHandoff {
  workspace: string;
  prompt: string;
  images: ImageAttachment[];
}

const QUICK_INPUT_SHOWN = "native:quick-input-shown";
const QUICK_INPUT_HANDOFF = "native:quick-input-handoff";
const MAX_HANDOFF_IMAGES = 6;
const MAX_PROMPT_LENGTH = 100_000;

function defaultListen(handler: () => void): Promise<UnlistenFn> {
  return listen(QUICK_INPUT_SHOWN, () => handler());
}

function absoluteProjects(values: readonly unknown[]): string[] {
  return values.filter((entry): entry is string => typeof entry === "string" && entry.startsWith("/"));
}

function parseShortcutStatus(raw: unknown): QuickInputShortcutStatus {
  if (!raw || typeof raw !== "object") return { state: "off" };
  const record = raw as Record<string, unknown>;
  if (record.state === "off") return { state: "off" };
  if (record.state === "registered" && typeof record.accelerator === "string")
    return { state: "registered", accelerator: record.accelerator };
  const reason = record.reason;
  if (
    record.state === "failed" &&
    typeof record.accelerator === "string" &&
    (reason === "invalid" || reason === "unavailable")
  )
    return { state: "failed", accelerator: record.accelerator, reason };
  return { state: "off" };
}

export async function quickInputShortcutStatus(
  invokeNative: typeof invoke = invoke,
): Promise<QuickInputShortcutStatus> {
  try {
    const raw = await invokeNative<unknown>("native_quick_shortcut_status", {});
    return parseShortcutStatus(raw);
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function applyQuickInputShortcut(
  accelerator: string,
  invokeNative: typeof invoke = invoke,
): Promise<QuickInputShortcutStatus> {
  try {
    const raw = await invokeNative<unknown>("native_quick_shortcut_apply", { accelerator });
    return parseShortcutStatus(raw);
  } catch (error) {
    throw parseNativeError(error);
  }
}

export async function syncQuickInputProjects(
  projects: readonly string[],
  invokeNative: typeof invoke = invoke,
): Promise<void> {
  const unique = [...new Set(absoluteProjects(projects))];
  try {
    await invokeNative("native_quick_set_projects", { projects: unique });
  } catch (error) {
    throw parseNativeError(error);
  }
}

export interface QuickInputProjectSource {
  listSessions: () => Promise<readonly Pick<AgentSession, "workspace" | "worktree" | "updatedAtMs">[]>;
  fallbackWorkspace: () => Promise<string>;
  invokeNative?: typeof invoke;
}

export async function refreshQuickInputProjects(source: QuickInputProjectSource): Promise<string[]> {
  const [sessions, fallback] = await Promise.all([source.listSessions(), source.fallbackWorkspace()]);
  const projects = quickInputProjects(sessions, fallback);
  await syncQuickInputProjects(projects, source.invokeNative);
  return projects;
}

export function parseQuickInputHandoff(raw: unknown): QuickInputHandoff | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const { workspace, prompt, images } = record;
  if (typeof workspace !== "string" || !workspace.startsWith("/")) return undefined;
  if (typeof prompt !== "string" || prompt.length > MAX_PROMPT_LENGTH) return undefined;
  if (!Array.isArray(images) || images.length > MAX_HANDOFF_IMAGES) return undefined;
  const parsed: ImageAttachment[] = [];
  for (const image of images) {
    if (!image || typeof image !== "object") return undefined;
    const entry = image as Record<string, unknown>;
    if (
      typeof entry.id !== "string" ||
      typeof entry.name !== "string" ||
      typeof entry.mimeType !== "string" ||
      typeof entry.data !== "string"
    )
      return undefined;
    parsed.push({
      id: entry.id,
      name: entry.name,
      mimeType: entry.mimeType,
      data: entry.data,
    });
  }
  return { workspace, prompt, images: parsed };
}

export function subscribeQuickInputHandoff(
  listener: (handoff: QuickInputHandoff) => void,
): () => void {
  let active = true;
  let stop: UnlistenFn | undefined;
  void listen<unknown>(QUICK_INPUT_HANDOFF, (event) => {
    if (!active) return;
    const handoff = parseQuickInputHandoff(event.payload);
    if (handoff) listener(handoff);
  })
    .then((unlisten) => {
      if (active) stop = unlisten;
      else unlisten();
    })
    .catch(() => undefined);
  return () => {
    active = false;
    stop?.();
  };
}

export function createTauriQuickInputBridge(
  options: TauriQuickInputOptions = {},
): QuickInputDesktopBridge {
  const invokeNative = options.invokeNative ?? invoke;
  const listenNative = options.listenNative ?? defaultListen;
  const captures = new Map<string, { file?: string; capture: QuickInputCapture }>();

  return {
    async state() {
      const fallback = options.projects ? absoluteProjects(await options.projects()) : [];
      try {
        const raw = await invokeNative<unknown>("native_quick_state", {});
        const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const nativeProjects = Array.isArray(record.projects) ? absoluteProjects(record.projects) : [];
        return { projects: [...new Set([...nativeProjects, ...fallback])] };
      } catch (error) {
        if (fallback.length > 0) return { projects: [...new Set(fallback)] };
        throw parseNativeError(error);
      }
    },
    async capture() {
      let raw: QuickCaptureResponse;
      try {
        raw = await invokeNative<QuickCaptureResponse>("native_quick_capture", {});
      } catch (error) {
        return {
          outcome: "failed" as const,
          message: parseNativeError(error).message,
        };
      }
      if (!raw || typeof raw !== "object") return { outcome: "failed", message: "Capture failed" };
      if (raw.outcome === "cancelled") return { outcome: "cancelled" as const };
      if (raw.outcome === "permission-denied") return { outcome: "permission-denied" as const };
      if (raw.outcome === "failed") {
        return {
          outcome: "failed" as const,
          message: typeof raw.message === "string" ? raw.message : "Capture failed",
        };
      }
      if (
        raw.outcome !== "captured" ||
        !raw.capture ||
        (raw.file !== undefined && typeof raw.file !== "string")
      ) {
        return { outcome: "failed", message: "Capture returned an invalid result" };
      }
      const capture = raw.capture as Record<string, unknown>;
      if (
        typeof capture.id !== "string" ||
        typeof capture.name !== "string" ||
        typeof capture.data !== "string"
      )
        return { outcome: "failed", message: "Capture returned an invalid result" };
      const value: QuickInputCapture = {
        id: capture.id,
        name: capture.name,
        data: capture.data,
      };
      captures.set(capture.id, {
        ...(typeof raw.file === "string" ? { file: raw.file } : {}),
        capture: value,
      });
      return { outcome: "captured" as const, capture: value };
    },
    async submit(value) {
      const submission = parseQuickInputSubmission(value);
      if (options.onSubmit) {
        const images = submission.captureIds.map((id) => {
          const entry = captures.get(id);
          if (!entry || !entry.file) throw new Error("That capture is no longer available");
          return { file: entry.file, capture: entry.capture };
        });
        await options.onSubmit({
          workspace: submission.workspace,
          prompt: submission.prompt,
          images,
        });
        captures.clear();
        return;
      }
      try {
        await invokeNative("native_quick_submit", { submission });
      } catch (error) {
        throw parseNativeError(error);
      }
      captures.clear();
    },
    async dismiss() {
      try {
        await invokeNative("native_quick_dismiss", {});
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    async openScreenRecordingSettings() {
      try {
        await invokeNative("native_open_screen_recording_settings", {});
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    onShown(listener) {
      let active = true;
      let stop: UnlistenFn | undefined;
      void listenNative(() => {
        if (!active) return;
        try {
          listener();
        } catch (error) {
          console.error("Quick Input shown listener failed", error);
        }
      })
        .then((unlisten) => {
          if (active) stop = unlisten;
          else unlisten();
        })
        .catch((error: unknown) => {
          console.error("Quick Input shown listener could not be registered", error);
        });
      return () => {
        active = false;
        stop?.();
      };
    },
  };
}

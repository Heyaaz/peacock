import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  QuickInputShortcutStatus,
  ScreenCaptureResult,
} from "../shared/quick-input.js";

export interface GlobalShortcutApi {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export class QuickInputShortcut {
  private current: QuickInputShortcutStatus = { state: "off" };

  constructor(
    private readonly api: GlobalShortcutApi,
    private readonly onTrigger: () => void,
  ) {}

  apply(accelerator: string): QuickInputShortcutStatus {
    if (
      this.current.state === "registered" &&
      this.current.accelerator === accelerator
    )
      return this.current;
    this.release();
    if (!accelerator) return this.current;
    if (!hasModifier(accelerator)) {
      this.current = { state: "failed", accelerator, reason: "invalid" };
      return this.current;
    }
    try {
      this.current = this.api.register(accelerator, this.onTrigger)
        ? { state: "registered", accelerator }
        : { state: "failed", accelerator, reason: "unavailable" };
    } catch {
      this.current = { state: "failed", accelerator, reason: "invalid" };
    }
    return this.current;
  }

  status(): QuickInputShortcutStatus {
    return this.current;
  }

  dispose(): void {
    this.release();
  }

  private release(): void {
    if (this.current.state === "registered")
      this.api.unregister(this.current.accelerator);
    this.current = { state: "off" };
  }
}

const MODIFIERS = new Set([
  "command", "cmd", "control", "ctrl", "commandorcontrol", "cmdorctrl",
  "alt", "option", "altgr", "super", "meta",
]);

function hasModifier(accelerator: string): boolean {
  const parts = accelerator.split("+").map((part) => part.trim().toLowerCase());
  return parts.slice(0, -1).some((part) => MODIFIERS.has(part));
}

export type ScreenAccess =
  | "not-determined"
  | "granted"
  | "denied"
  | "restricted"
  | "unknown";

export interface ScreenCaptureOptions {
  directory: string;
  screenAccess(): ScreenAccess;
  runCapture?(file: string): Promise<void>;
  now?(): number;
  downscale?(png: Buffer, factor: number): Buffer;
}

export const CAPTURE_MAX_BYTES = 10 * 1024 * 1024;
const DOWNSCALE_FACTOR = 0.7;
const DOWNSCALE_ATTEMPTS = 8;

const CAPTURE_LIFETIME_MS = 24 * 60 * 60 * 1000;

export async function captureScreen(
  options: ScreenCaptureOptions,
): Promise<ScreenCaptureResult & { file?: string }> {
  if (deniedAccess(options.screenAccess()))
    return { outcome: "permission-denied" };
  const now = options.now?.() ?? Date.now();
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  await pruneCaptures(options.directory, now);
  const name = `capture-${new Date(now).toISOString().replace(/[:.]/gu, "-")}.png`;
  const file = path.join(options.directory, name);
  try {
    await (options.runCapture ?? runScreencapture)(file);
  } catch (error) {
    return {
      outcome: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  let data: Buffer | undefined = await readFile(file).catch(() => undefined);
  if (data && data.length > CAPTURE_MAX_BYTES) {
    const fitted = fitToLimit(data, options.downscale);
    if (!fitted) {
      await unlink(file).catch(() => undefined);
      return {
        outcome: "failed",
        message: "캡처가 10 MiB 제한을 초과합니다. 더 작은 영역을 선택해 주세요.",
      };
    }
    await writeFile(file, fitted);
    data = fitted;
  }
  if (!data || data.length === 0) {
    return deniedAccess(options.screenAccess())
      ? { outcome: "permission-denied" }
      : { outcome: "cancelled" };
  }
  return {
    outcome: "captured",
    capture: { id: randomUUID(), name, data: data.toString("base64") },
    file,
  };
}

function fitToLimit(
  png: Buffer,
  downscale: ScreenCaptureOptions["downscale"],
): Buffer | undefined {
  if (!downscale) return undefined;
  let current = png;
  let scale = 1;
  for (let attempt = 0; attempt < DOWNSCALE_ATTEMPTS; attempt += 1) {
    scale *= DOWNSCALE_FACTOR;
    try {
      current = downscale(png, scale);
    } catch {
      return undefined;
    }
    if (current.length > 0 && current.length <= CAPTURE_MAX_BYTES) return current;
  }
  return undefined;
}

function deniedAccess(access: ScreenAccess): boolean {
  return access === "denied" || access === "restricted";
}

function runScreencapture(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/sbin/screencapture",
      ["-i", "-x", "-t", "png", file],
      (error) =>
        typeof (error as NodeJS.ErrnoException | null)?.code === "string"
          ? reject(error)
          : resolve(),
    );
    child.stdin?.end();
  });
}

async function pruneCaptures(directory: string, now: number): Promise<void> {
  const entries = await readdir(directory).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter((entry) => /^capture-.*\.png$/u.test(entry))
      .map(async (entry) => {
        const file = path.join(directory, entry);
        const info = await stat(file).catch(() => undefined);
        if (info && now - info.mtimeMs > CAPTURE_LIFETIME_MS)
          await unlink(file).catch(() => undefined);
      }),
  );
}

export function removeCaptures(directory: string): void {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^capture-.*\.png$/u.test(entry)) continue;
    try {
      unlinkSync(path.join(directory, entry));
    } catch {
    }
  }
}

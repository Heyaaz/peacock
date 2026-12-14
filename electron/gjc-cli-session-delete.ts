import { access } from "node:fs/promises";
import { spawn as spawnNative } from "node-pty";


export interface CliDeleteTerminal {
  write(data: string): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): {
    dispose(): void;
  };
}

export type SpawnCliDeleteTerminal = (
  file: string,
  args: string[],
  options: {
    name: string;
    cols: number;
    rows: number;
    cwd: string;
    env: Record<string, string>;
  },
) => CliDeleteTerminal;

export interface CliDeleteOptions {
  executable: string;
  cwd: string;
  sessionPath: string;
  env: NodeJS.ProcessEnv;
  spawn?: SpawnCliDeleteTerminal;
  transcriptExists?: (sessionPath: string) => Promise<boolean>;
  timeoutMs?: number;
  quietMs?: number;
  busyRetryMs?: number;
  completionGraceMs?: number;
}

export type CliDeleteStage = "starting" | "typed" | "confirmed";

export class CliDeleteError extends Error {
  constructor(
    readonly reason: "timeout" | "exited" | "unexpected-dialog" | "busy",
    message: string,
    readonly stage?: CliDeleteStage,
    readonly screen?: string,
  ) {
    super(message);
    this.name = "CliDeleteError";
  }
}

const DELETE_PROMPT = "Delete current session transcript and artifacts?";
const DELETED_STATUS = "Current session transcript and artifacts deleted";
const COMPLETION_GRACE_MS = 10_000;
const COMMAND = "/session delete";
const SELECTION_POINTER = /❯\s*(\S+)/gu;
const YES_SELECTED = /❯\s*Yes/u;
const EDITOR_READY = "Type your message";
const DIALOG_HINT = "Esc cancel";
function isModelSelector(text: string): boolean {
  return text.includes("Models:") && text.includes("(tab to cycle)");
}
const MIGRATION_BUSY = "Another session migration is still active";
const MAX_BUSY_ATTEMPTS = 6;
const BUSY_RETRY_MS = 10_000;
const MAX_DIALOG_DISMISSALS = 3;
const MAX_SUBMITS = 2;
const POLL_MS = 100;
const KILL_GRACE_MS = 2_000;
const SCREEN_TAIL = 4_000;
const OSC_BACKGROUND_QUERY = "\x1b]11;?\x07";
const DEVICE_ATTRIBUTES_QUERY = "\x1b[c";
const DEVICE_ATTRIBUTES_REPLY = "\x1b[?1;2c";

const stripTerminalControls = (text: string): string =>
  text.replace(
    // eslint-disable-next-line no-control-regex
    /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/gu,
    "",
  );

function editorHoldsCommand(text: string): boolean {
  if (!text.includes(COMMAND)) return false;
  return [...text.matchAll(SELECTION_POINTER)].every(
    (match) => match[1] === "delete",
  );
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function terminalEnvironment(
  source: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source))
    if (typeof value === "string") env[key] = value;
  env.TERM = "xterm-256color";
  env.GJC_AUTOMATION = "1";
  return env;
}

export async function deleteSessionThroughCli(
  options: CliDeleteOptions,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await deleteOnce(options);
    } catch (error) {
      if (
        !(error instanceof CliDeleteError) ||
        error.reason !== "busy" ||
        attempt >= MAX_BUSY_ATTEMPTS
      )
        throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, options.busyRetryMs ?? BUSY_RETRY_MS),
      );
    }
  }
}

function deleteOnce(options: CliDeleteOptions): Promise<void> {
  const spawn = options.spawn ?? spawnNative;
  const transcriptExists = options.transcriptExists ?? fileExists;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const quietMs = options.quietMs ?? 1_000;
  const completionGraceMs = options.completionGraceMs ?? COMPLETION_GRACE_MS;
  const terminal = spawn(
    options.executable,
    ["--resume", options.sessionPath, "--no-mcp", "--no-lsp"],
    {
      name: "xterm-256color",
      cols: 120,
      rows: 40,
      cwd: options.cwd,
      env: terminalEnvironment(options.env),
    },
  );

  return new Promise<void>((resolve, reject) => {
    let stage: CliDeleteStage = "starting";
    let fresh = "";
    let lastOutputAt = Date.now();
    let dismissals = 0;
    let submits = 0;
    let checking = false;
    let exited = false;
    let settled = false;
    let pendingControl = "";
    let transcriptGoneAt: number | undefined;
    const startedAt = Date.now();

    const send = (keys: string): void => {
      fresh = "";
      terminal.write(keys);
    };
    let afterExit: (() => void) | undefined;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      output.dispose();
      let done = false;
      const settle = (): void => {
        if (done) return;
        done = true;
        if (error) reject(error);
        else resolve();
      };
      if (exited) {
        settle();
        return;
      }
      afterExit = settle;
      terminal.kill("SIGTERM");
      const force = setTimeout(() => {
        if (!exited) terminal.kill("SIGKILL");
        settle();
      }, KILL_GRACE_MS);
      force.unref?.();
    };

    const output = terminal.onData((data) => {
      let outputText = "";
      let replies = 0;
      for (const char of data) {
        if (!pendingControl) {
          if (char === "\x1b") pendingControl = char;
          else outputText += char;
          continue;
        }
        pendingControl += char;
        const kind = pendingControl[1];
        const complete =
          kind === "["
            ? pendingControl.length > 2 && char >= "@" && char <= "~"
            : kind === "]"
              ? char === "\x07" || pendingControl.endsWith("\x1b\\")
              : pendingControl.length >= 2;
        if (!complete && pendingControl.length < SCREEN_TAIL) continue;
        if (pendingControl === DEVICE_ATTRIBUTES_QUERY) replies += 1;
        else if (
          pendingControl !== OSC_BACKGROUND_QUERY &&
          pendingControl !== "\x1b]11;?\x1b\\"
        )
          outputText += pendingControl;
        pendingControl = "";
      }
      if (outputText) {
        fresh += outputText;
        lastOutputAt = Date.now();
      }
      for (let i = 0; i < replies; i += 1)
        terminal.write(DEVICE_ATTRIBUTES_REPLY);
    });
    const exit = terminal.onExit(() => {
      exited = true;
      exit.dispose();
      afterExit?.();
      if (!settled)
        void transcriptExists(options.sessionPath).then((present) =>
          finish(
            present
              ? new CliDeleteError(
                  "exited",
                  "GJC가 세션 삭제 전에 종료됐습니다.",
                )
              : undefined,
          ),
        );
    });

    const poll = setInterval(() => {
      if (settled || checking) return;
      if (Date.now() - startedAt > timeoutMs) {
        if (transcriptGoneAt !== undefined) {
          finish();
          return;
        }
        finish(
          new CliDeleteError(
            "timeout",
            `GJC가 ${Math.round(timeoutMs / 1000)}초 안에 세션 삭제를 끝내지 못했습니다.`,
            stage,
            fresh.slice(-SCREEN_TAIL),
          ),
        );
        return;
      }
      const visibleSinceConfirm =
        stage === "confirmed" ? stripTerminalControls(fresh) : "";
      if (visibleSinceConfirm.includes(MIGRATION_BUSY)) {
        finish(
          new CliDeleteError(
            "busy",
            "GJC가 다른 세션 저장소 작업이 끝나지 않아 삭제를 거부했습니다.",
          ),
        );
        return;
      }
      if (stage === "confirmed") {
        const reported = visibleSinceConfirm.includes(DELETED_STATUS);
        checking = true;
        void transcriptExists(options.sessionPath).then((present) => {
          checking = false;
          if (present) return;
          transcriptGoneAt ??= Date.now();
          if (reported || Date.now() - transcriptGoneAt >= completionGraceMs)
            finish();
        });
        return;
      }
      if (pendingControl || Date.now() - lastOutputAt < quietMs) return;
      const visible = stripTerminalControls(fresh);
      const prompted = visible.includes(DELETE_PROMPT);
      if (
        !prompted &&
        (visible.includes(DIALOG_HINT) || isModelSelector(visible))
      ) {
        if (dismissals >= MAX_DIALOG_DISMISSALS) {
          finish(
            new CliDeleteError(
              "unexpected-dialog",
              "GJC가 세션 삭제 전에 닫을 수 없는 확인 창을 띄웠습니다.",
            ),
          );
          return;
        }
        dismissals += 1;
        stage = "starting";
        send("\x1b");
      } else if (stage === "starting" && visible.includes(EDITOR_READY)) {
        stage = "typed";
        submits = 0;
        send(COMMAND);
      } else if (stage === "typed" && prompted) {
        if (!YES_SELECTED.test(visible)) {
          finish(
            new CliDeleteError(
              "unexpected-dialog",
              "GJC의 삭제 확인 창에서 Yes가 선택되어 있지 않았습니다.",
            ),
          );
          return;
        }
        stage = "confirmed";
        send("\r");
      } else if (
        stage === "typed" &&
        submits < MAX_SUBMITS &&
        editorHoldsCommand(visible)
      ) {
        submits += 1;
        send("\r");
      }
    }, POLL_MS);
  });
}

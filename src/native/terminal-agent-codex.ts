export const CODEX_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Stop",
  "Interrupt",
] as const;

export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number];

const CODEX_HOOK_TIMEOUTS: Partial<Record<CodexHookEvent, number>> = {
  PermissionRequest: 620,
  Interrupt: 3,
};

const OPTIONAL_HOOK_EVENTS: ReadonlySet<CodexHookEvent> = new Set(["Interrupt"]);

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

export interface CodexHookEntry {
  key: string;
  currentHash: string;
  command: string;
  source: string;
}

export interface CodexHookListing {
  codexHome?: string;
  hooks: CodexHookEntry[];
}

export type CodexHookLister = (binary: string, args: string[], cwd: string) => Promise<CodexHookListing | undefined>;

export interface CodexLaunchHooks {
  args: string[];
  codexHome?: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function codexHookCommand(sessionId: string, relayPath: string, event: CodexHookEvent): string {
  return `GAJAE_SESSION_ID=${sessionId} /bin/sh ${shellQuote(relayPath)} ${event}`;
}

export function codexHookArguments(sessionId: string, relayPath: string): string[] {
  return CODEX_HOOK_EVENTS.flatMap((event) => {
    const command = JSON.stringify(codexHookCommand(sessionId, relayPath, event));
    const timeout = CODEX_HOOK_TIMEOUTS[event];
    const limit = timeout === undefined ? "" : `,timeout=${timeout}`;
    return ["-c", `hooks.${event}=[{hooks=[{type="command",command=${command}${limit}}]}]`];
  });
}

function trustArgument(sessionId: string, relayPath: string, listing: CodexHookListing): string | undefined {
  const trusted = new Map<string, string>();
  for (const event of CODEX_HOOK_EVENTS) {
    const command = codexHookCommand(sessionId, relayPath, event);
    const entry = listing.hooks.find(
      (hook) => hook.source === "sessionFlags" && hook.command === command && hook.key && hook.currentHash,
    );
    if (entry) trusted.set(entry.key, entry.currentHash);
    else if (!OPTIONAL_HOOK_EVENTS.has(event)) return undefined;
  }
  const state = [...trusted].map(([key, hash]) => `${JSON.stringify(key)}={trusted_hash=${JSON.stringify(hash)}}`);
  return `hooks.state={${state.join(",")}}`;
}

export async function codexLaunchHooks(
  list: CodexHookLister,
  binary: string,
  sessionId: string,
  relayPath: string,
  cwd: string,
  log: (message: string, error?: unknown) => void = () => undefined,
): Promise<CodexLaunchHooks | undefined> {
  if (!SESSION_ID_PATTERN.test(sessionId)) return undefined;
  const args = codexHookArguments(sessionId, relayPath);
  let listing: CodexHookListing | undefined;
  try {
    listing = await list(binary, args, cwd);
  } catch (error) {
    log("could not read the Codex hook list", error);
    return undefined;
  }
  if (!listing) return undefined;
  const state = trustArgument(sessionId, relayPath, listing);
  if (!state) {
    log("Codex did not report a trust hash for every hook");
    return undefined;
  }
  return { args: [...args, "-c", state], ...(listing.codexHome ? { codexHome: listing.codexHome } : {}) };
}

export function codexHookedArgv(argv: readonly string[], relayPath: string | undefined): boolean {
  if (!relayPath) return false;
  return argv.some((argument) => argument.startsWith("hooks.Stop=") && argument.includes(relayPath));
}

export type CodexHookVerdict = "ignore" | "main" | "adopt" | "subagent";

export interface CodexIdentity {
  ref?: string;
  cwd?: string;
  live: boolean;
}

function field(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function judgeCodexHook(
  event: string,
  payload: Record<string, unknown>,
  known: CodexIdentity,
  workspace: string,
): CodexHookVerdict {
  const ref = field(payload.session_id);
  if (!ref || !field(payload.transcript_path)) return "ignore";
  if (field(payload.agent_id)) return ref === known.ref ? "subagent" : "ignore";
  const home = field(payload.cwd) === (known.cwd ?? workspace);
  if (event === "SessionStart") {
    if (!known.ref || ref === known.ref) return "adopt";
    const source = field(payload.source);
    if (source === "clear" || source === "resume" || source === "fork") return "adopt";
    return source === "startup" && home ? "adopt" : "ignore";
  }
  if (!known.ref) return event === "UserPromptSubmit" ? "adopt" : "main";
  if (ref === known.ref) return "main";
  return event === "UserPromptSubmit" && !known.live && home ? "adopt" : "ignore";
}

const STARTUP_DIALOGS: Readonly<Record<string, string>> = {
  "startup/trust": "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.",
  "startup/hooks": "터미널에서 Codex 훅 검토 창에 먼저 답해 주세요.",
  "startup/update": "터미널에서 Codex 업데이트 확인 창에 먼저 답해 주세요.",
};

export function codexStartupDetail(dialogId: string | undefined): string | undefined {
  if (!dialogId?.startsWith("startup/")) return undefined;
  return STARTUP_DIALOGS[dialogId] ?? "터미널에서 Codex의 시작 확인 창에 먼저 답해 주세요.";
}

export const CODEX_SILENT_DETAIL = "Codex가 상태를 알리지 않습니다. 터미널을 확인해 직접 입력해 주세요.";

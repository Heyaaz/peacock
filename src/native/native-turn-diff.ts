import type { AgentEvent, AgentSession, DiffSnapshot, SessionStatus } from "../../shared/agent-contract";
import { supportsTurnDiff, type TurnDiffReason, type TurnDiffState } from "../../shared/turn-diff";
import { nativeTurnSnapshot, type NativeTurnSnapshot } from "./native-bridge";
import { nativeGit, type NativeGitRunner } from "./native-session-worktree";

const SNAPSHOTS_AT_ONCE = 2;

export function changedFilesFromDiff(stdout: string): DiffSnapshot["files"] {
  return stdout
    .split(/^diff --git /mu)
    .filter(Boolean)
    .map((section) => {
      const header = section.split("\n", 1)[0] ?? "";
      const filePath = /a\/(.+?) b\/(.+)$/u.exec(header)?.[2] ?? header;
      return { id: filePath, path: filePath, patch: `diff --git ${section}` };
    });
}

function redact(text: string): string {
  return text
    .replace(/(https?:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gu, "$1")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/giu, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/gu, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/gu, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu, "[REDACTED]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)["']?\s*[:=]\s*["']?)[^\s,"'}]+/giu,
      "$1[REDACTED]",
    )
    .replace(/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))=([^\s]+)/gu, "$1=[REDACTED]")
    .trim()
    .slice(0, 500);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function inTurn(status: SessionStatus): boolean {
  return status === "running" || status === "waiting";
}

interface Baseline {
  tree: string;
  startedAt: number;
  workspace: string;
}

interface Tracked {
  status: SessionStatus;
  workspace: string;
  supported: boolean;
  generation: number;
  baseline?: Baseline;
  failure?: { reason: TurnDiffReason; detail?: string };
  chain: Promise<void>;
}

export interface NativeTurnBaselinesOptions {
  snapshot?: (workspace: string) => Promise<NativeTurnSnapshot>;
  git?: NativeGitRunner;
  now?: () => number;
}

export class NativeTurnBaselines {
  private readonly tracked = new Map<string, Tracked>();
  private readonly snapshotTree: (workspace: string) => Promise<NativeTurnSnapshot>;
  private readonly git: NativeGitRunner;
  private readonly now: () => number;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(options: NativeTurnBaselinesOptions = {}) {
    this.snapshotTree = options.snapshot ?? nativeTurnSnapshot;
    this.git = options.git ?? nativeGit;
    this.now = options.now ?? Date.now;
  }

  seed(sessions: readonly AgentSession[]): void {
    for (const session of sessions) if (!this.tracked.has(session.id)) this.track(session, undefined);
  }

  observe(event: AgentEvent): void {
    if (event.type === "session.deleted") {
      this.tracked.delete(event.sessionId);
      return;
    }
    if (event.type !== "session.created" && event.type !== "session.updated") return;
    const session = event.session;
    const previous = this.tracked.get(session.id);
    const before = previous?.status;
    const tracked = this.track(session, previous);
    if (before !== undefined && tracked.supported && session.status === "running" && !inTurn(before))
      this.begin(session.id, tracked);
  }

  state(sessionId: string): TurnDiffState {
    const tracked = this.tracked.get(sessionId);
    if (!tracked) return { state: "unavailable", reason: "no-turn" };
    if (!tracked.supported) return { state: "unavailable", reason: "unsupported" };
    if (tracked.baseline) return { state: "ready", startedAt: new Date(tracked.baseline.startedAt).toISOString() };
    if (tracked.failure)
      return {
        state: "unavailable",
        reason: tracked.failure.reason,
        ...(tracked.failure.detail ? { detail: tracked.failure.detail } : {}),
      };
    return { state: "unavailable", reason: "no-turn" };
  }

  async diff(sessionId: string): Promise<DiffSnapshot> {
    await this.tracked.get(sessionId)?.chain;
    const tracked = this.tracked.get(sessionId);
    const answer = (files: DiffSnapshot["files"], turn: TurnDiffState, error?: string): DiffSnapshot => ({
      sessionId,
      workspace: tracked?.baseline?.workspace ?? tracked?.workspace ?? "",
      files,
      refreshedAt: new Date(this.now()).toISOString(),
      scope: "turn",
      turn,
      ...(error ? { error } : {}),
    });
    const baseline = tracked?.baseline;
    const state = this.state(sessionId);
    if (!tracked || !baseline || state.state !== "ready") return answer([], state);
    try {
      const present = await this.git(baseline.workspace, ["cat-file", "-e", `${baseline.tree}^{tree}`]).then(
        () => true,
        () => false,
      );
      if (!present) {
        tracked.baseline = undefined;
        tracked.failure = { reason: "lost" };
        return answer([], this.state(sessionId));
      }
      const current = await this.snapshot(baseline.workspace);
      if (current.kind === "unavailable") {
        tracked.baseline = undefined;
        tracked.failure = { reason: current.reason, ...(current.detail ? { detail: current.detail } : {}) };
        return answer([], this.state(sessionId));
      }
      const files = changedFilesFromDiff(
        await this.git(baseline.workspace, [
          "-c",
          "core.quotePath=false",
          "diff",
          "--no-ext-diff",
          "--no-color",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          baseline.tree,
          current.tree,
          "--",
        ]),
      );
      return answer(files, state);
    } catch (error) {
      return answer([], state, redact(errorText(error)) || "이번 턴의 변경을 읽지 못했습니다.");
    }
  }

  async idle(): Promise<void> {
    await Promise.all([...this.tracked.values()].map((tracked) => tracked.chain));
  }

  private track(session: AgentSession, previous: Tracked | undefined): Tracked {
    const supported = supportsTurnDiff(session);
    const tracked: Tracked = previous ?? {
      status: session.status,
      workspace: session.workspace,
      supported,
      generation: 0,
      chain: Promise.resolve(),
    };
    tracked.status = session.status;
    tracked.workspace = session.workspace;
    tracked.supported = supported;
    if (!supported) {
      tracked.baseline = undefined;
      tracked.failure = undefined;
      tracked.generation += 1;
    }
    this.tracked.set(session.id, tracked);
    return tracked;
  }

  private begin(sessionId: string, tracked: Tracked): void {
    const generation = ++tracked.generation;
    const startedAt = this.now();
    const workspace = tracked.workspace;
    tracked.chain = tracked.chain.then(async () => {
      if (tracked.generation !== generation) return;
      let outcome: NativeTurnSnapshot | { kind: "failed"; detail: string };
      try {
        outcome = await this.snapshot(workspace);
      } catch (error) {
        outcome = { kind: "failed", detail: redact(errorText(error)) };
      }
      if (tracked.generation !== generation || this.tracked.get(sessionId) !== tracked) return;
      if (outcome.kind === "tree") {
        tracked.baseline = { tree: outcome.tree, startedAt, workspace };
        tracked.failure = undefined;
        return;
      }
      tracked.baseline = undefined;
      tracked.failure =
        outcome.kind === "failed"
          ? { reason: "failed", ...(outcome.detail ? { detail: outcome.detail } : {}) }
          : { reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) };
    });
  }

  private async snapshot(workspace: string): Promise<NativeTurnSnapshot> {
    await this.acquire();
    try {
      return await this.snapshotTree(workspace);
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < SNAPSHOTS_AT_ONCE) {
      this.active += 1;
      return Promise.resolve();
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiting.push(resolve);
    return promise;
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }
}

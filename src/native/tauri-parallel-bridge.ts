import { invoke } from "@tauri-apps/api/core";
import {
  AGENT_CATALOG,
} from "../../shared/agent-catalog";
import type {
  AgentEvent,
  AgentKindId,
  AgentSession,
  MessageDelivery,
} from "../../shared/agent-contract";
import {
  PARALLEL_ATTEMPT_MAX,
  PARALLEL_ATTEMPT_MIN,
  PARALLEL_PROMPT_LIMIT,
  applyParallelEvent,
  attemptSessionId,
  parallelCleanupConfirmation,
  parallelAttemptBranch,
  parseParallelGroup,
  type ParallelAgentOption,
  type ParallelCleanupItem,
  type ParallelCleanupPlan,
  type ParallelGroup,
  type ParallelGroupEvent,
  safeBranchName,
  safeModelPreset,
} from "../../shared/parallel-run";
import type {
  ParallelDesktopBridge,
  ParallelStartInput,
} from "../../shared/parallel-ipc";
import type { TauriGjcBridge } from "./tauri-gjc-bridge";
import { nativeStoreRead, nativeStoreWrite } from "./native-bridge";

const STORE_FILE = "parallel-groups.json";
const INTERRUPTED_REASON =
  "앱이 다시 시작되어 이 시도의 생성 결과를 확인하지 못했습니다.";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parentAndBase(workspace: string): { parent: string; base: string } {
  const trimmed = workspace.replace(/\/+$/u, "");
  const index = trimmed.lastIndexOf("/");
  if (index <= 0) return { parent: "/", base: trimmed || "workspace" };
  return { parent: trimmed.slice(0, index), base: trimmed.slice(index + 1) };
}

function worktreeHome(root: string): string {
  const { parent, base } = parentAndBase(root);
  return `${parent}/${base}.gajae-worktrees`;
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/u).filter((line) => line.length > 0);
}

async function git(
  args: readonly string[],
  cwd: string | undefined,
  invokeNative: typeof invoke,
): Promise<string> {
  const raw = await invokeNative<{ stdout?: unknown; stderr?: unknown; code?: unknown }>(
    "native_repo_run",
    {
      program: "git",
      args: [...args],
      cwd: cwd ?? null,
      timeoutMs: 25_000,
      keepTail: null,
    },
  );
  const code = typeof raw?.code === "number" ? raw.code : 1;
  const stdout = typeof raw?.stdout === "string" ? raw.stdout : "";
  const stderr = typeof raw?.stderr === "string" ? raw.stderr : "";
  if (code !== 0) {
    const error = new Error(stderr.trim() || `git exited with code ${code}`) as Error & {
      code?: number;
    };
    error.code = code;
    throw error;
  }
  return stdout;
}

async function worktreePaths(
  root: string,
  invokeNative: typeof invoke,
): Promise<Map<string, string>> {
  const listed = await git(["worktree", "list", "--porcelain"], root, invokeNative);
  const result = new Map<string, string>();
  let path = "";
  for (const line of splitLines(listed)) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line.startsWith("branch refs/heads/")) {
      const branch = line.slice("branch refs/heads/".length);
      if (path) result.set(branch, path);
    }
  }
  return result;
}

export interface TauriParallelOptions {
  bridge: TauriGjcBridge;
  readStore?: (name: string) => Promise<string | null>;
  writeStore?: (name: string, content: string) => Promise<void>;
  now?: () => number;
  newId?: () => string;
  notify?: (groups: ParallelGroup[]) => void;
  invokeNative?: typeof invoke;
  confirm?: (message: string, detail?: string) => boolean;
}

export function createTauriParallelBridge(
  options: TauriParallelOptions,
): ParallelDesktopBridge & { idle?: () => Promise<void> } {
  const readStore = options.readStore ?? nativeStoreRead;
  const writeStore = options.writeStore ?? nativeStoreWrite;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const invokeNative = options.invokeNative ?? invoke;
  const confirm =
    options.confirm ??
    ((message: string, detail?: string) => window.confirm(detail ? `${message}\n\n${detail}` : message));
  const groups = new Map<string, ParallelGroup>();
  const working = new Set<string>();
  const finished = new Set<string>();
  const busy = new Set<string>();
  const cleaning = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const listeners = new Set<(value: ParallelGroup[]) => void>();
  let loaded: Promise<void> | undefined;
  let persistChain: Promise<void> = Promise.resolve();
  let lastPersist: Promise<void> = Promise.resolve();

  const list = (): ParallelGroup[] =>
    [...groups.values()].sort((left, right) => right.createdAt - left.createdAt);

  const publish = (): void => {
    const current = list();
    options.notify?.(current);
    for (const listener of [...listeners]) listener(current);
  };

  const persist = (): Promise<void> => {
    const snapshot = JSON.stringify({ groups: [...groups.values()] });
    const write = persistChain.then(
      () => writeStore(STORE_FILE, snapshot),
      () => writeStore(STORE_FILE, snapshot),
    );
    persistChain = write.then(
      () => undefined,
      () => undefined,
    );
    lastPersist = write;
    void write.catch(() => undefined);
    return write;
  };

  const save = (group: ParallelGroup): Promise<void> => {
    groups.set(group.id, group);
    const written = persist();
    publish();
    return written;
  };

  const requireGroup = (groupId: string): ParallelGroup => {
    if (typeof groupId !== "string" || !groupId) throw new Error("Unknown parallel group");
    const group = groups.get(groupId);
    if (!group) throw new Error(`Unknown parallel group: ${groupId}`);
    return group;
  };

  const isAttemptSession = (sessionId: string): boolean => {
    for (const group of groups.values())
      for (const attempt of group.attempts)
        if (attemptSessionId(attempt) === sessionId) return true;
    return false;
  };

  const apply = (groupId: string, event: ParallelGroupEvent): ParallelGroup => {
    const next = applyParallelEvent(requireGroup(groupId), event);
    save(next);
    return requireGroup(groupId);
  };

  const applyPersisted = async (
    groupId: string,
    event: ParallelGroupEvent,
  ): Promise<ParallelGroup> => {
    const previous = requireGroup(groupId);
    const next = applyParallelEvent(previous, event);
    try {
      await save(next);
    } catch (error) {
      groups.set(previous.id, previous);
      publish();
      throw error;
    }
    return requireGroup(groupId);
  };

  const settle = (): void => {
    for (const group of [...groups.values()]) {
      if (group.state.kind !== "running") continue;
      const done = group.attempts.every(
        (attempt) =>
          attempt.state.kind !== "started" || finished.has(attempt.state.sessionId),
      );
      if (done) apply(group.id, { type: "settled" });
    }
  };

  const observe = (event: AgentEvent): void => {
    if (event.type === "session.deleted") {
      busy.delete(event.sessionId);
      return;
    }
    if (event.type !== "session.created" && event.type !== "session.updated") return;
    const { id, status, phase } = event.session;
    const active = status === "running" || status === "starting" || phase === "compacting";
    if (active || status === "waiting") busy.add(id);
    else busy.delete(id);
    if (!isAttemptSession(id)) return;
    if (active) working.add(id);
    else if (working.has(id) && (status === "idle" || status === "failed")) finished.add(id);
    settle();
  };

  const load = (): Promise<void> => {
    if (!loaded) {
      loaded = (async () => {
        const raw = await readStore(STORE_FILE);
        if (raw !== null) {
          const parsed = JSON.parse(raw) as { groups?: unknown };
          if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.groups))
            throw new Error("parallel groups store is invalid");
          for (const entry of parsed.groups) {
            const group = parseParallelGroup(entry);
            if (!group) continue;
            groups.set(group.id, group);
          }
        }
        for (const group of [...groups.values()]) {
          if (group.state.kind !== "draft") continue;
          try {
            const next = applyParallelEvent(group, {
              type: "interrupted",
              reason: INTERRUPTED_REASON,
            });
            groups.set(next.id, next);
          } catch {
          }
        }
        const sessions = await options.bridge.listSessions().catch(() => [] as AgentSession[]);
        for (const session of sessions) {
          if (!isAttemptSession(session.id)) continue;
          const workingNow =
            session.status === "running" ||
            session.status === "starting" ||
            session.phase === "compacting";
          if (workingNow || session.status === "waiting") busy.add(session.id);
          if (workingNow) working.add(session.id);
          else if (session.status === "idle" || session.status === "failed")
            finished.add(session.id);
        }
        settle();
        await persist();
      })().catch((error) => {
        loaded = undefined;
        throw error;
      });
    }
    return loaded;
  };

  options.bridge.onEvent(observe);

  const track = (work: Promise<unknown>): void => {
    pending.add(work);
    void work.finally(() => pending.delete(work)).catch(() => undefined);
  };

  const broken = (groupId: string, attemptId: string, reason: string): void => {
    try {
      apply(groupId, { type: "attempt.failed", attemptId, reason });
      settle();
    } catch {
    }
  };

  const removeOwnedWorktree = async (
    root: string,
    worktreePath: string,
    branch: string,
  ): Promise<void> => {
    const owned = (await worktreePaths(root, invokeNative)).get(branch);
    if (owned !== worktreePath) return;
    await git(["worktree", "remove", "--force", worktreePath], root, invokeNative);
    await git(["branch", "-D", branch], root, invokeNative);
  };

  const runGroup = async (
    group: ParallelGroup,
    root: string,
    presets: Map<string, string>,
  ): Promise<void> => {
    for (const attempt of group.attempts) {
      const worktreePath = `${worktreeHome(root)}/best-of-${group.id.slice(0, 8)}-${attempt.id}`;
      let session: AgentSession;
      let createdWorktree = false;
      try {
        const { parent } = parentAndBase(worktreePath);
        await invokeNative("native_create_dir", { path: parent });
        await git(
          ["worktree", "add", "-b", attempt.branch, worktreePath],
          root,
          invokeNative,
        );
        createdWorktree = true;
        session = await options.bridge.createSession({
          runtime: "omp-rpc",
          title: `${group.title} · #${attempt.id} ${attempt.preset}`,
          workspace: worktreePath,
          isolation: "workspace",
        });
      } catch (error) {
        let reason = messageOf(error);
        if (createdWorktree) {
          try {
            await removeOwnedWorktree(root, worktreePath, attempt.branch);
          } catch (cleanupError) {
            reason = `${reason} (${messageOf(cleanupError)})`;
          }
        }
        broken(group.id, attempt.id, reason);
        continue;
      }
      try {
        apply(group.id, {
          type: "attempt.created",
          attemptId: attempt.id,
          sessionId: session.id,
          worktreePath,
        });
      } catch (error) {
        broken(group.id, attempt.id, messageOf(error));
        continue;
      }
      const preset = presets.get(attempt.id);
      if (preset && preset !== "default") {
        try {
          await options.bridge.setSessionConfig(session.id, "model", preset);
        } catch (error) {
          broken(group.id, attempt.id, messageOf(error));
          continue;
        }
      }
      try {
        const delivery: MessageDelivery = await options.bridge.sendMessage(session.id, {
          text: group.prompt,
          images: [],
          files: [],
        });
        if (typeof delivery === "object" && delivery.kind === "not_executed")
          broken(group.id, attempt.id, delivery.detail);
      } catch (error) {
        broken(group.id, attempt.id, messageOf(error));
      }
    }
    try {
      apply(group.id, { type: "interrupted", reason: INTERRUPTED_REASON });
    } catch {
    }
    settle();
  };

  const activeGroup = (groupId: string): ParallelGroup => requireGroup(groupId);

  const cleanupPlanFor = async (
    group: ParallelGroup,
  ): Promise<ParallelCleanupPlan> => {
    if (group.state.kind !== "adopted" && group.state.kind !== "discarded")
      throw new Error("채택하거나 모두 버린 뒤에만 시도를 정리할 수 있습니다.");
    const root = await git(
      ["rev-parse", "--show-toplevel"],
      group.workspace,
      invokeNative,
    ).catch((error: unknown) => {
      throw new Error(messageOf(error));
    });
    const resolvedRoot = root.trim();
    const paths = await worktreePaths(resolvedRoot, invokeNative);
    const adoptedId = group.state.kind === "adopted" ? group.state.attemptId : undefined;
    const kept = group.attempts.find((attempt) => attempt.id === adoptedId);
    const items: ParallelCleanupItem[] = [];
    for (const attempt of group.attempts) {
      if (attempt === kept || attempt.state.kind === "removed") continue;
      if (kept && attempt.branch === kept.branch)
        throw new Error("채택한 시도의 브랜치는 정리 대상이 될 수 없습니다.");
      const sessionId = attemptSessionId(attempt);
      if (sessionId && busy.has(sessionId))
        throw new Error(`시도 #${attempt.id}이(가) 아직 실행 중입니다. 멈춘 뒤에 정리하세요.`);
      const recordedPath =
        attempt.state.kind === "started" || attempt.state.kind === "failed"
          ? attempt.state.worktreePath
          : undefined;
      const listedPath = paths.get(attempt.branch);
      if (recordedPath && listedPath && listedPath !== recordedPath)
        throw new Error(`시도 #${attempt.id}의 worktree 위치가 기록과 다릅니다.`);
      const worktreePath = recordedPath ? listedPath : undefined;
      let missing = false;
      let uncommittedFiles = 0;
      if (worktreePath) {
        try {
          const status = await git(["status", "--porcelain", "--untracked-files=all"], worktreePath, invokeNative);
          uncommittedFiles = splitLines(status).length;
        } catch {
          missing = true;
        }
      }
      const listed = recordedPath
        ? await git(
            ["show-ref", "--verify", "--quiet", `refs/heads/${attempt.branch}`],
            resolvedRoot,
            invokeNative,
          )
            .then(() => true)
            .catch(() => false)
        : false;
      const branchExists = listed;
      items.push({
        attemptId: attempt.id,
        branch: attempt.branch,
        ...(worktreePath ? { worktreePath } : {}),
        ...(missing ? { worktreeMissing: true } : {}),
        uncommittedFiles,
        branchExists,
        unpushedCommits: branchExists
          ? Number(
              (
                await git(
                  [
                    "rev-list",
                    "--count",
                    `refs/heads/${attempt.branch}`,
                    "--not",
                    `--exclude=${attempt.branch}`,
                    "--branches",
                    "--remotes",
                  ],
                  resolvedRoot,
                  invokeNative,
                ).catch(() => "0")
              ).trim(),
            ) || 0
          : 0,
        ...(sessionId ? { sessionId } : {}),
      });
    }
    return {
      groupId: group.id,
      ...(group.agentKind ? { agentKind: group.agentKind } : {}),
      ...(kept ? { keptBranch: kept.branch } : {}),
      items,
    };
  };

  const bridge: ParallelDesktopBridge & { idle?: () => Promise<void> } = {
    list: async () => {
      await load();
      return list();
    },
    agents: async () =>
      AGENT_CATALOG.map((entry): ParallelAgentOption => {
        if (entry.id === "gjc") return { id: entry.id, name: entry.name, supported: true };
        if (entry.id === "omp")
          return {
            id: entry.id,
            name: entry.name,
            supported: true,
          };
        return {
          id: entry.id,
          name: entry.name,
          supported: false,
          reason: "네이티브 런타임에서는 OMP 세션으로 병렬 실행합니다",
        };
      }),
    start: async (input: ParallelStartInput) => {
      await load();
      if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 256)
        throw new Error("Parallel run title is invalid");
      if (!input.workspace || !input.workspace.startsWith("/"))
        throw new Error("Parallel run workspace must be an absolute directory");
      if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > PARALLEL_PROMPT_LIMIT)
        throw new Error("Parallel run needs a request to send");
      if (
        !Array.isArray(input.presets) ||
        input.presets.length < PARALLEL_ATTEMPT_MIN ||
        input.presets.length > PARALLEL_ATTEMPT_MAX ||
        !input.presets.every(safeModelPreset)
      )
        throw new Error(
          `Parallel run needs ${PARALLEL_ATTEMPT_MIN}-${PARALLEL_ATTEMPT_MAX} model presets`,
        );
      if (input.branch !== undefined && !safeBranchName(input.branch))
        throw new Error("Parallel run branch is invalid");
      const agentKind: AgentKindId = input.agentKind ?? "gjc";
      if (agentKind !== "gjc" && agentKind !== "omp")
        throw new Error("이 에이전트는 네이티브 병렬 실행에 쓸 수 없습니다");
      const root = (await git(["rev-parse", "--show-toplevel"], input.workspace, invokeNative)).trim();
      if (!root) throw new Error("병렬 실행은 Git 저장소에서만 쓸 수 있습니다.");
      const id = newId();
      const base = input.branch ?? `peacock/best-of-${id.slice(0, 8)}`;
      const attempts = input.presets.map((preset, index) => {
        const attemptId = String(index + 1);
        return {
          id: attemptId,
          preset: preset.trim(),
          branch: parallelAttemptBranch(base, attemptId),
          state: { kind: "creating" as const },
        };
      });
      for (const attempt of attempts) {
        const exists = await git(
          ["show-ref", "--verify", "--quiet", `refs/heads/${attempt.branch}`],
          root,
          invokeNative,
        )
          .then(() => true)
          .catch(() => false);
        if (exists)
          throw new Error(
            `브랜치 ${attempt.branch}이(가) 이미 있습니다. 다른 브랜치 이름을 쓰세요.`,
          );
      }
      for (const attempt of attempts)
        for (const group of groups.values())
          for (const other of group.attempts)
            if (other.branch === attempt.branch && other.state.kind !== "removed")
              throw new Error(
                `브랜치 ${attempt.branch}은(는) 진행 중인 다른 병렬 실행이 쓰고 있습니다. 다른 브랜치 이름을 쓰세요.`,
              );
      const group: ParallelGroup = {
        id,
        title: input.title.trim(),
        prompt: input.prompt.trim(),
        ...(agentKind !== "gjc" ? { agentKind } : {}),
        workspace: root,
        createdAt: now(),
        attempts,
        state: { kind: "draft" },
      };
      const previous = groups.get(id);
      try {
        await save(group);
      } catch (error) {
        if (previous) groups.set(id, previous);
        else groups.delete(id);
        publish();
        throw error;
      }
      track(
        runGroup(
          group,
          root,
          new Map(group.attempts.map((attempt) => [attempt.id, attempt.preset])),
        ),
      );
      return requireGroup(id);
    },
    adopt: async (groupId, attemptId) => {
      await load();
      if (cleaning.has(groupId))
        throw new Error("시도를 정리하는 중에는 채택이나 모두 버리기를 할 수 없습니다.");
      const group = activeGroup(groupId);
      return applyPersisted(group.id, { type: "adopt", attemptId });
    },
    discard: async (groupId) => {
      await load();
      if (cleaning.has(groupId))
        throw new Error("시도를 정리하는 중에는 채택이나 모두 버리기를 할 수 없습니다.");
      return applyPersisted(groupId, { type: "discard" });
    },
    cleanup: async (groupId) => {
      await load();
      if (cleaning.has(groupId))
        throw new Error("이 그룹은 이미 정리하는 중입니다.");
      cleaning.add(groupId);
      try {
        const group = activeGroup(groupId);
        const plan = await cleanupPlanFor(group);
        const confirmation = parallelCleanupConfirmation(plan);
        if (!confirm(confirmation.message, confirmation.detail))
          throw new Error("cleanup cancelled");
        const rechecked = await cleanupPlanFor(requireGroup(groupId));
        if (JSON.stringify(rechecked) !== JSON.stringify(plan))
          throw new Error("확인한 뒤 정리 대상이 바뀌었습니다. 다시 시도하세요.");
        const root = (
          await git(["rev-parse", "--show-toplevel"], requireGroup(groupId).workspace, invokeNative)
        ).trim();
        for (const item of plan.items) {
          const current = requireGroup(groupId);
          if (current.state.kind !== "adopted" && current.state.kind !== "discarded")
            throw new Error("그룹이 더 이상 정리할 수 있는 상태가 아닙니다.");
          const attempt = current.attempts.find((entry) => entry.id === item.attemptId);
          if (!attempt || attempt.branch !== item.branch)
            throw new Error(`시도 #${item.attemptId}의 기록이 바뀌었습니다.`);
          const attemptPath =
            attempt.state.kind === "started" || attempt.state.kind === "failed"
              ? attempt.state.worktreePath
              : undefined;
          if (
            (item.worktreePath && attemptPath !== item.worktreePath) ||
            (item.branchExists && !attemptPath)
          )
            throw new Error(`시도 #${item.attemptId}의 worktree 기록이 바뀌었습니다.`);
          if (current.state.kind === "adopted" && current.state.attemptId === attempt.id)
            throw new Error("채택한 시도의 브랜치는 정리 대상이 될 수 없습니다.");
          if (item.sessionId && busy.has(item.sessionId))
            throw new Error(`시도 #${item.attemptId}이(가) 아직 실행 중입니다. 멈춘 뒤에 정리하세요.`);
          const paths = await worktreePaths(root, invokeNative);
          const ownedPath = paths.get(item.branch);
          if (item.worktreePath) {
            if (ownedPath !== item.worktreePath)
              throw new Error(`시도 #${item.attemptId}의 worktree가 바뀌었습니다. 다시 시도하세요.`);
            if (item.worktreeMissing)
              await git(["worktree", "prune"], root, invokeNative);
            else {
              const arguments_ = [
                "worktree",
                "remove",
                ...(item.uncommittedFiles > 0 ? ["--force"] : []),
                item.worktreePath,
              ];
              await git(arguments_, root, invokeNative);
            }
          } else if (ownedPath !== undefined) {
            throw new Error(`시도 #${item.attemptId}의 worktree가 바뀌었습니다. 다시 시도하세요.`);
          }
          if (item.branchExists)
            await git(["branch", "-D", item.branch], root, invokeNative);
          if (item.sessionId) await options.bridge.hideSession(item.sessionId);
          await applyPersisted(groupId, { type: "attempt.removed", attemptId: item.attemptId });
        }
        return requireGroup(groupId);
      } finally {
        cleaning.delete(groupId);
      }
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  Object.defineProperty(bridge, "idle", {
    value: async () => {
      while (pending.size > 0) await Promise.allSettled([...pending]);
      await lastPersist;
    },
    enumerable: false,
    configurable: true,
  });
  return bridge;
}

import type { CommandRule, CommandRuleDecision, ProjectCommandRules } from "../../shared/command-rules";
import { normalizeRulePrefix } from "../../shared/command-rules";
import { parseWorktreeList } from "../../shared/repo-service-core";
import { nativeRepoRun, nativeStoreRead, nativeStoreWrite } from "./native-bridge";

const COMMAND_RULES_KEY = "peacock-native:command-rules";
const COMMAND_RULES_FILE = "command-rules.json";
const fallbackRaw = new Map<string, string>();

function readLocal(): string | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage.getItem(COMMAND_RULES_KEY);
  } catch {
    return fallbackRaw.get(COMMAND_RULES_KEY) ?? null;
  }
  return fallbackRaw.get(COMMAND_RULES_KEY) ?? null;
}

function writeLocal(value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(COMMAND_RULES_KEY, value);
      return;
    }
  } catch {
    return;
  }
  fallbackRaw.set(COMMAND_RULES_KEY, value);
}

function parseRule(value: unknown): CommandRule | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { tool, prefix, decision, createdAt } = value as Record<string, unknown>;
  if (tool !== "bash" || (decision !== "allow" && decision !== "reject")) return undefined;
  const normalized = typeof prefix === "string" ? normalizeRulePrefix(prefix) : undefined;
  if (!normalized || typeof createdAt !== "string") return undefined;
  return { tool, prefix: normalized, decision, createdAt };
}

function mergedRules(raw: unknown): CommandRule[] {
  const byPrefix = new Map<string, CommandRule>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    const rule = parseRule(entry);
    if (rule) byPrefix.set(rule.prefix, rule);
  }
  return [...byPrefix.values()];
}

function parseStored(value: unknown): ProjectCommandRules[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const projects = (value as { projects?: unknown }).projects;
  if (projects && typeof projects === "object" && !Array.isArray(projects)) {
    return Object.entries(projects).flatMap(([root, raw]) => {
      const rules = mergedRules(raw);
      return root && rules.length > 0 ? [{ root, rules }] : [];
    });
  }
  return (Array.isArray(value) ? value : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const root = (entry as { root?: unknown }).root;
    if (typeof root !== "string" || !root) return [];
    const rules = mergedRules((entry as { rules?: unknown }).rules);
    return rules.length > 0 ? [{ root, rules }] : [];
  });
}

function serialize(projects: ProjectCommandRules[]): string {
  return JSON.stringify({
    projects: Object.fromEntries(projects.map((entry) => [entry.root, entry.rules])),
  });
}

function cloneProjects(projects: ProjectCommandRules[]): ProjectCommandRules[] {
  return projects.map((entry) => ({
    root: entry.root,
    rules: entry.rules.map((rule) => ({ ...rule })),
  }));
}

export type ProjectRootResolver = (projectPath: string) => Promise<string>;

const ROOT_CACHE_MS = 30_000;

export function createProjectRootResolver(
  run: typeof nativeRepoRun = (...args) => nativeRepoRun(...args),
  now: () => number = Date.now,
): ProjectRootResolver {
  const cache = new Map<string, { root: string; at: number }>();
  const pending = new Map<string, Promise<string>>();
  return async (projectPath) => {
    const trimmed = projectPath.trim();
    if (!trimmed.startsWith("/")) return projectPath;
    const cached = cache.get(trimmed);
    if (cached && now() - cached.at < ROOT_CACHE_MS) return cached.root;
    const inFlight = pending.get(trimmed);
    if (inFlight) return inFlight;
    const lookup = (async () => {
      try {
        const listed = await run("git", ["worktree", "list", "--porcelain"], trimmed);
        if (listed.code !== 0) {
          cache.set(trimmed, { root: trimmed, at: now() });
          return trimmed;
        }
        const root = parseWorktreeList(listed.stdout)[0]?.path ?? trimmed;
        cache.set(trimmed, { root, at: now() });
        return root;
      } catch {
        return trimmed;
      }
    })();
    pending.set(trimmed, lookup);
    try {
      return await lookup;
    } finally {
      pending.delete(trimmed);
    }
  };
}

export interface NativeCommandRulesStore {
  list(): Promise<ProjectCommandRules[]>;
  rulesForWorkspace(root: string): Promise<CommandRule[]>;
  add(root: string, prefix: string, decision: CommandRuleDecision): Promise<ProjectCommandRules[]>;
  remove(root: string, prefix: string): Promise<ProjectCommandRules[]>;
}

export function createNativeCommandRulesStore(
  resolveRoot: ProjectRootResolver = createProjectRootResolver(),
): NativeCommandRulesStore {
  let projects: ProjectCommandRules[] | undefined;
  let loading: Promise<ProjectCommandRules[]> | undefined;
  let mutation: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = mutation.then(work, work);
    mutation = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const ensureLoaded = async (): Promise<ProjectCommandRules[]> => {
    if (projects) return projects;
    loading ??= (async () => {
      let loaded: ProjectCommandRules[] | undefined;
      const rawFile = await nativeStoreRead(COMMAND_RULES_FILE).catch(() => null);
      if (rawFile) {
        try {
          loaded = parseStored(JSON.parse(rawFile));
        } catch {
          loaded = undefined;
        }
      }
      if (!loaded) {
        const rawLocal = readLocal();
        if (rawLocal) {
          try {
            loaded = parseStored(JSON.parse(rawLocal));
          } catch {
            loaded = undefined;
          }
        }
      }
      projects = loaded ?? [];
      return projects;
    })();
    return loading;
  };

  const commit = async (next: ProjectCommandRules[]): Promise<ProjectCommandRules[]> => {
    const text = serialize(next);
    await nativeStoreWrite(COMMAND_RULES_FILE, text);
    writeLocal(text);
    projects = next;
    return cloneProjects(next);
  };

  return {
    async list() {
      return cloneProjects(await ensureLoaded());
    },
    async rulesForWorkspace(workspace) {
      const [current, root] = await Promise.all([ensureLoaded(), resolveRoot(workspace)]);
      return (current.find((entry) => entry.root === root)?.rules ?? []).map((rule) => ({ ...rule }));
    },
    async add(workspace, prefix, decision) {
      const normalized = normalizeRulePrefix(prefix);
      if (!normalized) throw new Error("Command rule prefix is invalid");
      return enqueue(async () => {
        const [current, root] = await Promise.all([ensureLoaded(), resolveRoot(workspace)]);
        const project = current.find((entry) => entry.root === root);
        const rules = project?.rules.filter((rule) => rule.prefix !== normalized) ?? [];
        const next: ProjectCommandRules[] = [
          ...current.filter((entry) => entry.root !== root),
          {
            root,
            rules: [...rules, { tool: "bash", prefix: normalized, decision, createdAt: new Date().toISOString() }],
          },
        ];
        return commit(next);
      });
    },
    async remove(root, prefix) {
      const normalized = normalizeRulePrefix(prefix) ?? prefix;
      return enqueue(async () => {
        const current = await ensureLoaded();
        const next = current
          .map((project) =>
            project.root === root
              ? { ...project, rules: project.rules.filter((rule) => rule.prefix !== normalized) }
              : project,
          )
          .filter((project) => project.rules.length > 0);
        return commit(next);
      });
    },
  };
}

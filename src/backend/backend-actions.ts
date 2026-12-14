export const BACKEND_ACTIONS = [
  "createSession",
  "renameSession",
  "removeSession",
  "forkSession",
  "resumeSession",
  "compactSession",
  "sessionConfig",
  "cycleThinking",
  "goalControl",
  "gitWrite",
  "settings",
] as const;

export type BackendAction = (typeof BACKEND_ACTIONS)[number];

export type BackendActionSupport = Readonly<Record<BackendAction, boolean>>;

interface ActionBackend {
  readonly unsupportedActions?: ReadonlySet<BackendAction> | undefined;
}

export function backendSupports(backend: ActionBackend, action: BackendAction): boolean {
  return !backend.unsupportedActions?.has(action);
}

export function backendActionSupport(backend: ActionBackend, options: { viewOnly?: boolean } = {}): BackendActionSupport {
  return Object.fromEntries(
    BACKEND_ACTIONS.map((action) => [
      action,
      backendSupports(backend, action) && (!options.viewOnly || action === "settings"),
    ]),
  ) as Record<BackendAction, boolean>;
}

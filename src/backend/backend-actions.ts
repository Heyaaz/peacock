/**
 * What a backend may not be able to do, so the window can leave the control out.
 *
 * The desktop backend does all of it. A remote client (a phone) reaches only what the host exposes
 * over its remote API, and the rest used to be drawn anyway and answered with "desktop only" once
 * pressed. A backend now names what it cannot do in `unsupportedActions`, and the shell never draws the
 * button, menu item or command for it. Unset means everything is supported, which is every backend that
 * existed before this list.
 *
 * Offering one again is the host growing the operation and the backend dropping the name from its set:
 * the window needs no change, because each control is behind the same name it was hidden by.
 */
export const BACKEND_ACTIONS = [
  /** A new session: the + buttons, the empty screens' button, the workspace switcher, `/new`. */
  "createSession",
  /** A session's new title (the rail's 이름 변경). */
  "renameSession",
  /** Deleting a session or hiding it from the rail, both of which ask the host first. */
  "removeSession",
  /** Forking a conversation from its current state. */
  "forkSession",
  /** Picking a session up again: 세션 이어서 진행, past sessions (`/resume`). */
  "resumeSession",
  /** Compacting the context (`/compact`, the context bar's button). */
  "compactSession",
  /** Choosing the model, the effort and the mode (the composer's picker, `/model`, `/effort`). */
  "sessionConfig",
  /** Stepping the thinking level with ⇧⇥. */
  "cycleThinking",
  /** Pausing, completing or dropping a goal, and ending a workflow. */
  "goalControl",
  /** Staging, committing and pushing from the changed-files panel. */
  "gitWrite",
  /** The settings window, which edits the host's own preferences. */
  "settings",
] as const;

export type BackendAction = (typeof BACKEND_ACTIONS)[number];

export type BackendActionSupport = Readonly<Record<BackendAction, boolean>>;

interface ActionBackend {
  readonly unsupportedActions?: ReadonlySet<BackendAction> | undefined;
}

/** Whether one action is offered; a backend that names no unsupported action offers them all. */
export function backendSupports(backend: ActionBackend, action: BackendAction): boolean {
  return !backend.unsupportedActions?.has(action);
}

/**
 * The answer for every action, for the shell, which decides a great many controls at once.
 *
 * A view-only device (a phone paired to watch) changes nothing on the host, whatever its backend could
 * do: every action is off but `settings`, which on a phone is that phone's own sheet, not the host's.
 */
export function backendActionSupport(backend: ActionBackend, options: { viewOnly?: boolean } = {}): BackendActionSupport {
  return Object.fromEntries(
    BACKEND_ACTIONS.map((action) => [
      action,
      backendSupports(backend, action) && (!options.viewOnly || action === "settings"),
    ]),
  ) as Record<BackendAction, boolean>;
}

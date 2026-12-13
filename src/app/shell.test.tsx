import { readFile } from "node:fs/promises";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  SessionStatus,
  TranscriptItem,
} from "../backend/types";
import type { PanelLauncherProps } from "./panel-launcher";
import { ALL_PROJECTS_ID } from "./project-model";
import type { ProjectGroup } from "./project-model";
import App, {
  composerTurnLive,
  escapeCancelsRun,
  isTextEntryTarget,
  modalDialogOpen,
  syncAppBadge,
  unreadBadgeCount,
} from "./shell";
import type { TerminalSessionPane } from "./terminal-session-pane";

/**
 * The shell is exercised without a DOM: it renders to static markup, and the state
 * a live client keeps lives in the positional store below. Every render pass
 * numbers the `useState` calls in order and a setter writes the slot its own hook
 * owns, so driving the captured props and re-rendering shows the tree an
 * interaction leaves behind -- which is how a test can watch a row leave the
 * sidebar while the backend delete is still in flight.
 */
const actionProbe = vi.hoisted(() => {
  const stateChanges = vi.fn();
  const store = {
    index: 0,
    slots: new Map<number, unknown>(),
    reset(): void {
      this.index = 0;
      this.slots = new Map();
    },
    /** Starts a render pass, so hook slots are numbered from zero again. */
    beginPass(): void {
      this.index = 0;
    },
    hook(initial: unknown): [unknown, (update: unknown) => void] {
      const slot = this.index++;
      const initialize = () =>
        typeof initial === "function" ? (initial as () => unknown)() : initial;
      if (!this.slots.has(slot)) {
        this.slots.set(slot, initialize());
      } else if (initial !== null && initial !== undefined) {
        // The tree above is shallow-rendered with one positional store, so a component that
        // appears later can land on a slot a different component used. A state shape that
        // no longer matches its initializer belongs to that other component, not this one.
        const current = this.slots.get(slot);
        const sameKind =
          Array.isArray(current) === Array.isArray(initial) &&
          typeof current === typeof initial;
        if (current !== null && current !== undefined && !sameKind)
          this.slots.set(slot, initialize());
      }
      return [
        this.slots.get(slot),
        (update: unknown) => {
          const current = this.slots.get(slot);
          this.slots.set(
            slot,
            typeof update === "function"
              ? (update as (value: unknown) => unknown)(current)
              : update,
          );
          stateChanges(update);
        },
      ];
    },
  };
  return {
    rename: vi.fn(),
    /** Whether the backend reaches terminals (false on a phone). */
    terminalSessions: true,
    forkSession: vi.fn(),
    deleteSession: vi.fn(),
    confirmSessionRemoval: vi.fn(),
    stateChanges,
    store,
    onRename: null as null | ((id: string, title: string) => void),
    /** What the header's one panel button was given in the last pass. */
    header: null as null | {
      panelsOpen?: boolean;
      onTogglePanels?: () => void;
      setSurface: (surface: "chat" | "terminal") => void;
      /** The header says so when it shows the terminal for the first time, so the terminal is mounted. */
      setTerminalMounted: (mounted: boolean) => void;
    },
    /** What the list of side panels was given in the last pass; null while it is not drawn. */
    launcher: null as null | PanelLauncherProps,
    /** What a terminal session's screen was given in the last pass; null while it is not drawn. */
    terminal: null as null | Parameters<typeof TerminalSessionPane>[0],
    /** The way back to the list of panels each panel was given in the last pass. */
    back: {} as Record<string, (() => void) | undefined>,
    /** More of the backend, for the tests that need a feature the stand-in does not have. */
    backend: {} as Record<string, unknown>,
    sidebar: null as null | {
      sessions: AgentSession[];
      selectedId: string | null;
      projects: ProjectGroup[];
      projectId: string;
      onSelect: (sessionId: string) => void;
      onRename: (id: string, title: string) => void;
      onDelete: (session: AgentSession) => void;
      onFork: (session: AgentSession) => void;
      onProjectChange: (projectId: string) => void;
      onOpenRepository: () => void;
      onOpenProjects: () => void;
    },
    repo: null as null | { project: { root: string } },
    projectsView: null as null | { projects: ProjectGroup[] },
    reset(): void {
      store.reset();
      this.rename.mockReset();
      this.forkSession.mockReset();
      this.deleteSession.mockReset();
      this.confirmSessionRemoval.mockReset();
      this.confirmSessionRemoval.mockResolvedValue(true);
      this.terminalSessions = true;
      stateChanges.mockReset();
      this.onRename = null;
      this.header = null;
      this.launcher = null;
      this.terminal = null;
      this.back = {};
      this.backend = {};
      this.sidebar = null;
      this.repo = null;
      this.projectsView = null;
    },
  };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => actionProbe.store.hook(initial),
  };
});

vi.mock("../backend/use-agent-backend", () => ({
  useAgentBackend: () => ({
    get terminalSessions() {
      return actionProbe.terminalSessions;
    },
    renameSession: actionProbe.rename,
    forkSession: actionProbe.forkSession,
    deleteSession: actionProbe.deleteSession,
    confirmSessionRemoval: actionProbe.confirmSessionRemoval,
    ...actionProbe.backend,
  }),
}));

// The header and the list of panels are the real ones; these only note what the shell gives them.
vi.mock("./chat-header", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-header")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    ChatHeader: (props: Parameters<typeof actual.ChatHeader>[0]) => {
      actionProbe.header = props;
      return createElement(actual.ChatHeader, props);
    },
  };
});
vi.mock("./panel-launcher", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./panel-launcher")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    PanelLauncher: (props: PanelLauncherProps) => {
      actionProbe.launcher = props;
      return createElement(actual.PanelLauncher, props);
    },
  };
});

vi.mock("./terminal-session-pane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./terminal-session-pane")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    TerminalSessionPane: (props: Parameters<typeof actual.TerminalSessionPane>[0]) => {
      actionProbe.terminal = props;
      return createElement(actual.TerminalSessionPane, props);
    },
  };
});

// The children are shallow stand-ins so the shell's own props and the store above
// stay the only state in the tree; the sidebar holds the props the delete tests
// drive.
vi.mock("./sidebar", () => ({
  Sidebar: (props: {
    sessions: AgentSession[];
    selectedId: string | null;
    projects: ProjectGroup[];
    projectId: string;
    onSelect: (sessionId: string) => void;
    onRename: (id: string, title: string) => void;
    onDelete: (session: AgentSession) => void;
    onFork: (session: AgentSession) => void;
    onProjectChange: (projectId: string) => void;
    onOpenRepository: () => void;
    onOpenProjects: () => void;
  }) => {
    actionProbe.sidebar = props;
    actionProbe.onRename = props.onRename;
    return null;
  },
}));

vi.mock("./dialogs", () => ({
  GlobalSearchDialog: () => null,
  NewSessionDialog: () => null,
  ResumeSessionDialog: () => null,
}));

vi.mock("./composer", () => ({ Composer: () => null }));
// The terminal's look is read once, outside the store: held in useState, it would take store slots
// that a chat's children held before, once a test moves from a chat to a terminal session.
vi.mock("./terminal-prefs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./terminal-prefs")>();
  return {
    ...actual,
    useTerminalAppearance: () => [actual.readTerminalAppearance(), () => undefined],
    useResolvedTerminalTheme: (presetId: Parameters<typeof actual.resolveTerminalTheme>[0]) =>
      actual.resolveTerminalTheme(presetId),
  };
});
vi.mock("./transcript", () => ({
  ApprovalBanner: () => null,
  ConversationFindBar: () => null,
  Transcript: () => null,
}));
vi.mock("./inspector", () => ({
  DiffPanel: (props: { onBack?: () => void }) => {
    actionProbe.back.diff = props.onBack;
    return null;
  },
  GoalProgressRow: () => null,
  Inspector: () => null,
}));
vi.mock("./settings", () => ({ SettingsDialog: () => null }));
// Static markup cannot wait for the real lazy screens. The stand-ins below are
// the same modules the shell used to import directly.
vi.mock("./deferred-views", async () => {
  const [{ ProjectList }, { RepoView }, { SettingsDialog }, { InboxView }] =
    await Promise.all([
      import("./project-list"),
      import("./repo-view"),
      import("./settings"),
      import("./inbox-view"),
    ]);
  const { createElement } = await import("react");
  return {
    DeferredInboxView: InboxView,
    DeferredProjectList: ProjectList,
    DeferredRepoView: RepoView,
    DeferredSettingsDialog: SettingsDialog,
    // the side tools only note whether they were given a way back to the list of panels, and where
    // the files were asked to open
    DeferredBrowserPane: (props: { onBack?: () => void }) => {
      actionProbe.back.browser = props.onBack;
      return createElement("aside", { className: "browser-stand-in", "data-back": props.onBack ? "yes" : "no" });
    },
    DeferredFileViewerPane: (props: { onBack?: () => void; machineId?: string; initialDirectory?: string }) => {
      actionProbe.back.files = props.onBack;
      return createElement("aside", {
        className: "files-stand-in",
        "data-back": props.onBack ? "yes" : "no",
        "data-machine": props.machineId,
        "data-directory": props.initialDirectory,
      });
    },
  };
});
vi.mock("./repo-view", () => ({
  RepoView: (props: { project: { root: string } }) => {
    actionProbe.repo = props;
    return null;
  },
}));
vi.mock("./project-list", () => ({
  ProjectList: (props: { projects: ProjectGroup[] }) => {
    actionProbe.projectsView = props;
    return null;
  },
}));
vi.mock("./remote", () => ({
  RemoteGate: () => null,
  RemoteStrip: () => null,
  remoteGateNeeded: () => false,
}));

const root = path.resolve(import.meta.dirname, "../..");

async function source(file: string): Promise<string> {
  return await readFile(path.join(root, file), "utf8");
}

function press(
  overrides: Partial<Parameters<typeof escapeCancelsRun>[0]> = {},
): Parameters<typeof escapeCancelsRun>[0] {
  return {
    key: "Escape",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    textEntry: false,
    surfaceOpen: false,
    ...overrides,
  };
}

describe("Escape routing", () => {
  it("cancels the selected run for a plain Escape", () => {
    expect(escapeCancelsRun(press())).toBe(true);
    expect(escapeCancelsRun(press({ key: "Esc" }))).toBe(true);
  });

  it("leaves the key to whatever the user is typing into", () => {
    // The bug: a captured Escape reached the abort shortcut before the rename field
    // ever saw it, so closing the editor also cancelled the run behind it.
    expect(escapeCancelsRun(press({ textEntry: true }))).toBe(false);
    // The composer cancels the run from its own handler, so the shell must not fire a
    // second cancel on top of that one.
  });

  it("does not abort behind a surface that owns the key", () => {
    // The resume picker was the case that leaked: its Escape binding sits on the
    // search field, so Escape anywhere else in the dialog cancelled the run behind it.
    expect(escapeCancelsRun(press({ surfaceOpen: true }))).toBe(false);
  });

  it("finds a modal dialog for that same guard", () => {
    const asked: string[] = [];
    expect(
      modalDialogOpen({
        querySelector: (selector) => {
          asked.push(selector);
          return {};
        },
      }),
    ).toBe(true);
    expect(asked).toEqual(['[aria-modal="true"]']);
    expect(modalDialogOpen({ querySelector: () => null })).toBe(false);
  });

  it("ignores keys, chords and keys something else already took", () => {
    expect(escapeCancelsRun(press({ key: "Enter" }))).toBe(false);
    expect(escapeCancelsRun(press({ metaKey: true }))).toBe(false);
    expect(escapeCancelsRun(press({ ctrlKey: true }))).toBe(false);
    expect(escapeCancelsRun(press({ altKey: true }))).toBe(false);
    expect(escapeCancelsRun(press({ shiftKey: true }))).toBe(false);
    expect(escapeCancelsRun(press({ defaultPrevented: true }))).toBe(false);
  });
});

function tool(status: "running" | "approval-required"): TranscriptItem {
  return {
    id: `tool-${status}`,
    kind: "tool",
    sessionId: "session-1",
    name: "bash",
    description: "bun test",
    status,
    createdAt: "10:02",
  };
}

function streamingThought(): TranscriptItem {
  return {
    id: "thought-1",
    kind: "thought",
    sessionId: "session-1",
    content: "reading the controller",
    streaming: true,
    createdAt: "10:03",
  };
}

function streamingMessage(): TranscriptItem {
  return {
    id: "message-1",
    kind: "message",
    sessionId: "session-1",
    role: "assistant",
    content: "the fix is in",
    streaming: true,
    createdAt: "10:04",
  };
}

/**
 * The plan row the composer must not read as work: it stays in_progress after the
 * turn ended.
 */
function planInProgress(): TranscriptItem {
  return {
    id: "plan-1",
    kind: "plan",
    sessionId: "session-1",
    entries: [{ content: "ship the fix", status: "in_progress" }],
    createdAt: "10:05",
  };
}

function sessionState(
  status: SessionStatus | undefined,
  phase?: string,
): { status: SessionStatus | undefined; phase: string | undefined } {
  return { status, phase };
}

describe("remote PWA badge", () => {
  it("counts unread sessions and mirrors the count onto the app icon", () => {
    const sessions = [
      { unread: true },
      { unread: false },
      { unread: true },
    ];
    expect(unreadBadgeCount(sessions)).toBe(2);
    const setAppBadge = vi.fn(async () => undefined);
    const clearAppBadge = vi.fn(async () => undefined);
    syncAppBadge(2, { setAppBadge, clearAppBadge } as never);
    expect(setAppBadge).toHaveBeenCalledWith(2);
    syncAppBadge(0, { setAppBadge, clearAppBadge } as never);
    expect(clearAppBadge).toHaveBeenCalledOnce();
  });

  it("leaves the Dock badge to the main process inside the desktop app", () => {
    // In Electron the Badging API writes the Dock badge itself. The main process
    // counts waiting sessions there too, so a renderer clear on "no unread"
    // wiped a badge that still meant "session A needs input".
    vi.stubGlobal("window", { agentControlDesktop: {} });
    try {
      const setAppBadge = vi.fn(async () => undefined);
      const clearAppBadge = vi.fn(async () => undefined);
      syncAppBadge(1, { setAppBadge, clearAppBadge } as never);
      syncAppBadge(0, { setAppBadge, clearAppBadge } as never);
      expect(setAppBadge).not.toHaveBeenCalled();
      expect(clearAppBadge).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("composer turn state", () => {
  it("settles an idle row whose transcript still shows an unfinished turn", () => {
    // The reported bug: the row read 완료, but a tool card left `running` (or a
    // message left `streaming`) by the finished turn still outranked it, so the
    // composer held the next message as a steer and only released it after some
    // unrelated interaction.
    expect(composerTurnLive(sessionState("idle"), [tool("running")])).toBe(
      false,
    );
    expect(composerTurnLive(sessionState("idle"), [streamingThought()])).toBe(
      false,
    );
    expect(composerTurnLive(sessionState("idle"), [streamingMessage()])).toBe(
      false,
    );
  });

  it("does not hold messages behind a failed turn either", () => {
    // A failed row has no live turn left to steer into, and the release effect
    // only drains the composer's own queue on a running -> idle transition, so
    // reading this as running swallowed the message for good.
    expect(composerTurnLive(sessionState("failed"), [tool("running")])).toBe(
      false,
    );
  });

  it("keeps the states the composer really does queue behind", () => {
    expect(composerTurnLive(sessionState("running"), [])).toBe(true);
    expect(composerTurnLive(sessionState("waiting"), [])).toBe(true);
    // Compaction outlives the turn that started it and writes no live transcript
    // row of its own, so the row is the only account of it.
    expect(composerTurnLive(sessionState("idle", "compacting"), [])).toBe(true);
    expect(composerTurnLive(sessionState("running"), [tool("running")])).toBe(
      true,
    );
  });

  it("reads live transcript work while the row cannot answer yet", () => {
    // A starting session has not reported a turn, so work already underway there
    // is only visible in the transcript. The same holds before any row arrives.
    expect(composerTurnLive(sessionState("starting"), [tool("running")])).toBe(
      true,
    );
    expect(
      composerTurnLive(sessionState(undefined), [streamingMessage()]),
    ).toBe(true);
    expect(composerTurnLive(sessionState("starting"), [])).toBe(false);
    expect(composerTurnLive(null, [tool("running")])).toBe(false);
  });

  it("does not count the transcript rows that outlive their turn", () => {
    // A tool card awaiting approval and a plan entry left in_progress both stay
    // after the turn ended; counting either queued every later message.
    const afterTurn = [tool("approval-required"), planInProgress()];
    expect(composerTurnLive(sessionState("starting"), afterTurn)).toBe(false);
    expect(composerTurnLive(sessionState("idle"), afterTurn)).toBe(false);
  });
});

describe("text entry detection", () => {
  it("recognises the fields that own Escape", () => {
    expect(isTextEntryTarget({ tagName: "INPUT" })).toBe(true);
    expect(isTextEntryTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isTextEntryTarget({ tagName: "SELECT" })).toBe(true);
    expect(isTextEntryTarget({ tagName: "DIV", isContentEditable: true })).toBe(
      true,
    );
  });

  it("does not claim a button, the page, or a missing target", () => {
    expect(isTextEntryTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isTextEntryTarget({ tagName: "DIV" })).toBe(false);
    expect(isTextEntryTarget(null)).toBe(false);
  });
});

describe("Escape keyboard routing", () => {
  it("leaves Escape to the renderer instead of the native key forwarder", async () => {
    const main = await source("electron/main.ts");
    const handler = main.slice(main.indexOf('"before-input-event"'));
    const body = handler.slice(0, handler.indexOf('"will-navigate"'));
    // before-input-event runs ahead of every renderer handler and cannot see which
    // element has focus, so an Escape forwarded from there cancels runs the user is
    // still editing. The renderer DOM owns the key now.
    expect(body).toBeTruthy();
    expect(body).not.toContain('input.key === "Escape"');
    expect(body).not.toMatch(/send\(DESKTOP_IPC\.abortRun\)/u);
    // DOM ownership is required so terminal and native text inputs retain Shift+Tab.
    expect(body).not.toContain("DESKTOP_IPC.cycleEffort");
  });

  it("listens in the bubble phase so a nearer handler gets the key first", async () => {
    const shell = await source("src/app/use-shell-shortcuts.ts");
    expect(shell).toContain('window.addEventListener("keydown", abortWithEscape)');
    expect(shell).not.toContain(
      'window.addEventListener("keydown", abortWithEscape, true)',
    );
  });

  it("checks for a modal dialog before cancelling the run", async () => {
    const shell = await source("src/app/use-shell-shortcuts.ts");
    expect(shell).toContain("modalDialogOpen(document)");
  });

  it("counts the resume picker among the surfaces that own Escape", async () => {
    const shell = await source("src/app/use-shell-shortcuts.ts");
    const gate =
      shell.match(/const dismissibleSurfaceOpen =\n([\s\S]*?);\n/u)?.[1] ?? "";
    expect(gate).toBeTruthy();
    for (const surface of [
      "searchOpen",
      "newSessionRequest",
      "resumeOpen",
      "settingsOpen",
    ])
      expect(gate).toContain(surface);
  });

  it("does not claim shell shortcuts while the terminal surface is active", async () => {
    const shell = await source("src/app/use-shell-shortcuts.ts");
    expect(shell).toMatch(/surfaceRef\.current === "terminal"[\s\S]*?setSearchOpen\(true\)/u);
    expect(shell).toMatch(/shortcut\.type === "abort"\) \{\s*if \(surfaceRef\.current === "terminal"\)/u);
    expect(shell).toMatch(/onAbortRun\(\(\) => \{\s*if \(surfaceRef\.current === "terminal"\)/u);
    expect(shell).toMatch(/function abortWithEscape[\s\S]*?if \(surfaceRef\.current === "terminal"\) return;/u);
  });

  it("leaves composer Shift+Tab to the terminal when it is active or hidden", async () => {
    const composer = await source("src/app/composer.tsx");
    expect(composer).toContain('textarea?.closest("[hidden]")');
    expect(composer).toContain('target?.closest(".terminal-pane")');
    expect(composer).toContain('activeElement.closest(".terminal-pane")');
    expect(composer).toMatch(/onCycleEffort\(\(\) => \{\s*if \(!isTerminalSurface\(\)\) applyEffortCycle\(\);/u);
  });
});

describe("sidebar rename failures", () => {
  it("handles a rejected rename and surfaces its error", async () => {
    vi.stubGlobal("window", {});
    actionProbe.stateChanges.mockClear();
    actionProbe.rename.mockRejectedValueOnce(new Error("permission denied"));
    try {
      renderApp();
      expect(actionProbe.onRename).not.toBeNull();
      actionProbe.onRename!("session-id", "New title");
      await vi.waitFor(() => {
        expect(actionProbe.rename).toHaveBeenCalledWith("session-id", "New title");
        expect(actionProbe.stateChanges).toHaveBeenCalledWith("permission denied");
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("transcript loading failures", () => {
  it("does not cache a failed fetch as an empty transcript", async () => {
    const shell = await source("src/app/shell.tsx");
    const transcript = await source("src/app/transcript.tsx");
    const failure = shell.match(/\.catch\(\(error\) => \{\n        if \(!active\) return;([\s\S]*?)\n      \}\);/u)?.[1];
    expect(failure).toContain("pageError: humanErrorMessage(error)");
    expect(failure).not.toContain("cacheTranscript");
    expect(shell).toContain("pageLoadError={selectedTranscriptPageState.pageError}");
    expect(shell).toContain("onRetryPage={retrySelectedTranscriptPage}");
    expect(transcript).toContain("{pageLoadError && (");
    expect(transcript).toContain('<p role="alert">');
    expect(transcript).toContain("{pageLoadError}");
  });
});

describe("session-scoped goal updates", () => {
  it("ignores a late goal operation result after selection changes", async () => {
    const shell = await source("src/app/shell.tsx");
    expect(shell).toContain(
      "if (selectedIdRef.current === sessionId) {\n        setGoal(snapshot);\n        goalRescheduleRef.current(snapshot);\n      }",
    );
    expect(shell).toContain("goalBusySessionId === selectedSession.id");
  });
});

describe("asynchronous session navigation", () => {
  it("does not let a late history or fork result replace a newer selection", async () => {
    const shell = await source("src/app/shell.tsx");
    expect(shell).toContain("navigationGenerationRef.current += 1");
    expect(shell).toContain(
      "if (navigationGenerationRef.current === navigationGeneration)\n        setSelectedId(opened.id);",
    );
    expect(shell).toContain(
      "if (navigationGenerationRef.current === navigationGeneration)\n        setSelectedId(fork.id);",
    );
  });
});

/** The next state the shell would render, from the store's current slot values. */
function renderApp(): string {
  actionProbe.sidebar = null;
  // These two record what the center area held in this pass, so they start empty
  // for every pass instead of reporting the last view that happened to render.
  actionProbe.repo = null;
  actionProbe.projectsView = null;
  actionProbe.header = null;
  actionProbe.launcher = null;
  actionProbe.terminal = null;
  actionProbe.back = {};
  actionProbe.store.beginPass();
  return renderToStaticMarkup(createElement(App));
}

/** Lets the handlers started by a captured prop run past their next await. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function session(
  id: string,
  overrides: Partial<AgentSession> = {},
): AgentSession {
  return {
    id,
    title: `세션 ${id}`,
    subtitle: "gajae-bot",
    workspace: "/tmp/gajae-bot",
    runtime: "gjc",
    status: "idle",
    updatedAt: "10:00",
    updatedAtMs: 1,
    pinned: false,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

describe("session delete optimism", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    actionProbe.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Puts one live row in the shell through its own fork path, as listed rows are. */
  async function seedRow(row: AgentSession): Promise<void> {
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    expect(actionProbe.sidebar!.sessions.map((item) => item.id)).toEqual([
      row.id,
    ]);
  }

  it("drops the row once the host confirmation is answered, and keeps it gone", async () => {
    // The reported lag: the row stayed in the sidebar until close, broker lookup and
    // delete had each walked the CLI, because only the runtime's own event removed
    // it. The row now leaves as soon as the user agrees in the host's dialog, and
    // the event that follows is a no-op.
    const row = session("session-1");
    const answer = deferred<boolean>();
    const removal = deferred<void>();
    actionProbe.confirmSessionRemoval.mockReturnValueOnce(answer.promise);
    actionProbe.deleteSession.mockReturnValueOnce(removal.promise);

    await seedRow(row);
    actionProbe.sidebar!.onDelete(row);
    await settle();
    // Still listed while the host asks.
    renderApp();
    expect(actionProbe.sidebar!.sessions.map((item) => item.id)).toEqual([row.id]);
    expect(actionProbe.confirmSessionRemoval).toHaveBeenCalledWith(row.id, "delete");

    answer.resolve(true);
    await settle();
    const markup = renderApp();
    expect(actionProbe.sidebar!.sessions).toEqual([]);
    expect(actionProbe.sidebar!.selectedId).toBeNull();
    expect(markup).toContain("무엇부터 할까요?");
    expect(actionProbe.deleteSession).toHaveBeenCalledWith(row.id);

    removal.resolve();
    await settle();
    const settled = renderApp();
    expect(actionProbe.sidebar!.sessions).toEqual([]);
    expect(settled).not.toContain("app-toast");
  });

  it("leaves the row and deletes nothing when the user declines", async () => {
    const row = session("session-1");
    actionProbe.confirmSessionRemoval.mockResolvedValueOnce(false);

    await seedRow(row);
    actionProbe.sidebar!.onDelete(row);
    await settle();
    const markup = renderApp();
    expect(actionProbe.sidebar!.sessions.map((item) => item.id)).toEqual([row.id]);
    expect(actionProbe.deleteSession).not.toHaveBeenCalled();
    expect(markup).not.toContain("app-toast");
  });

  it("puts the row and the selection back when the backend delete fails", async () => {
    const row = session("session-1");
    const removal = deferred<void>();
    actionProbe.deleteSession.mockReturnValueOnce(removal.promise);

    await seedRow(row);
    actionProbe.sidebar!.onDelete(row);
    await settle();
    renderApp();
    expect(actionProbe.sidebar!.sessions).toEqual([]);

    removal.reject(new Error("세션을 지우지 못했습니다"));
    await settle();
    expect(actionProbe.deleteSession).toHaveBeenCalledWith(row.id);
    const markup = renderApp();

    expect(actionProbe.sidebar!.sessions.map((item) => item.id)).toEqual([
      row.id,
    ]);
    expect(actionProbe.sidebar!.selectedId).toBe(row.id);
    expect(actionProbe.stateChanges).toHaveBeenCalledWith(
      "세션을 지우지 못했습니다",
    );
    // The error is what the bottom notice renders, as an alert that stays until it is closed,
    // and the detail pane is back.
    expect(markup).toContain("세션을 지우지 못했습니다");
    expect(markup).toMatch(/role="alert"[^>]*><span class="app-toast__message">세션을 지우지 못했습니다/u);
    expect(markup).toContain(row.title);
  });
});

describe("the sidebar's layout", () => {
  beforeEach(() => {
    actionProbe.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A window whose storage holds these values, as a restart finds them. */
  function stubStorage(values: Record<string, string>): void {
    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => values[key] ?? null, setItem: () => undefined, removeItem: () => undefined },
    });
  }

  it("is open at the default width, with a grip on its edge and no button to bring it back", () => {
    vi.stubGlobal("window", {});
    const markup = renderApp();
    expect(markup).toContain("sidebar-grip");
    expect(markup).not.toContain("sidebar-reveal");
    expect(markup).not.toContain("is-sidebar-collapsed");
    expect(markup).not.toContain("--sidebar-width");
  });

  it("comes back the way it was left: collapsed and at the width that was kept", () => {
    stubStorage({ "peacock.sidebarOpen": "collapsed", "peacock.sidebarWidth": "344" });
    const markup = renderApp();
    expect(markup).toContain("is-sidebar-collapsed");
    expect(markup).toContain("sidebar-reveal");
    expect(markup).not.toContain("sidebar-grip");
    expect(markup).toContain("--sidebar-width:344px");
  });

  /** A conversation on screen, so the conversation's header is drawn. */
  async function openConversation(): Promise<string> {
    const row = session("row-1");
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(row.id);
    return renderApp();
  }

  // The window's drag regions are laid in document order, and a later drag region covers an earlier
  // no-drag one: a grip or a button drawn before the header would not take a click where they meet.
  it("draws the grip after the conversation's header, so its window-drag region cannot cover it", async () => {
    stubStorage({});
    const markup = await openConversation();
    expect(markup).toContain("chat-header");
    expect(markup.indexOf("sidebar-grip")).toBeGreaterThan(markup.lastIndexOf("chat-header"));
  });

  it("draws the button that brings the sidebar back after the header too", async () => {
    stubStorage({ "peacock.sidebarOpen": "collapsed" });
    const markup = await openConversation();
    expect(markup).toContain("chat-header");
    expect(markup.indexOf("sidebar-reveal")).toBeGreaterThan(markup.lastIndexOf("chat-header"));
  });
});

describe("where the notices are drawn", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    actionProbe.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** One live row, on screen: the conversation, with the composer under it. */
  async function openConversation(): Promise<AgentSession> {
    const row = session("session-1");
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    return row;
  }

  /** The empty screen's fork fails: an error with no conversation on screen. */
  async function failFork(message: string): Promise<string> {
    actionProbe.forkSession.mockRejectedValueOnce(new Error(message));
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    return renderApp();
  }

  const toastBoxes = (markup: string): number => markup.split('class="app-toasts ').length - 1;

  it("puts an error over the composer, inside the conversation's column, and nowhere else", async () => {
    // The in-app browser is a native view drawn over the page: a notice at the window's middle had
    // the button that closes it under the browser. The conversation's column is beside the panel.
    const row = await openConversation();
    const removal = deferred<void>();
    actionProbe.deleteSession.mockReturnValueOnce(removal.promise);
    actionProbe.sidebar!.onDelete(row);
    await settle();
    renderApp();
    removal.reject(new Error("세션을 지우지 못했습니다"));
    await settle();
    const markup = renderApp();
    expect(markup).toContain("chat-header");
    expect(markup).toMatch(/<div class="composer-wrap"><div class="app-toasts app-toasts--composer">[\s\S]*?세션을 지우지 못했습니다/u);
    expect(toastBoxes(markup)).toBe(1);
    expect(markup).not.toContain("app-toasts--column");
  });

  it("puts it at the bottom of the terminal while the conversation is behind its terminal view", async () => {
    // The browser can be open beside that terminal just as beside a terminal session, so the bottom of
    // the main column would reach under it: the notice goes inside the terminal's own pane.
    const row = await openConversation();
    const removal = deferred<void>();
    actionProbe.deleteSession.mockReturnValueOnce(removal.promise);
    actionProbe.sidebar!.onDelete(row);
    await settle();
    renderApp();
    removal.reject(new Error("세션을 지우지 못했습니다"));
    await settle();
    renderApp();
    actionProbe.header!.setTerminalMounted(true);
    actionProbe.header!.setSurface("terminal");
    const markup = renderApp();
    const pane = markup.indexOf('<section class="terminal-pane"');
    const toasts = markup.indexOf('<div class="app-toasts app-toasts--pane">');
    expect(pane).toBeGreaterThan(-1);
    expect(toasts).toBeGreaterThan(pane);
    // inside the pane: its section closes after the notice, and nothing closes it before
    expect(toasts).toBeLessThan(markup.indexOf("</section>", pane));
    expect(markup.slice(toasts)).toContain("세션을 지우지 못했습니다");
    expect(toastBoxes(markup)).toBe(1);
    expect(markup).not.toContain("app-toasts--column");
    expect(markup).not.toContain("app-toasts--composer");
  });

  it("puts it in the empty screen's own column when no conversation is on screen", async () => {
    const markup = await failFork("분기하지 못했습니다");
    expect(markup).toMatch(/<div class="workspace-empty__room">[\s\S]*<div class="app-toasts app-toasts--inline">[\s\S]*분기하지 못했습니다[\s\S]*<\/div><\/main>/u);
    expect(toastBoxes(markup)).toBe(1);
  });

  it("puts it at the bottom of the main column on a screen with no composer", async () => {
    await failFork("분기하지 못했습니다");
    (actionProbe.sidebar as unknown as { onToggleInbox: () => void }).onToggleInbox();
    const markup = renderApp();
    expect(markup).toContain('class="app-toasts app-toasts--column"');
    expect(markup).not.toContain("app-toasts--inline");
    expect(toastBoxes(markup)).toBe(1);
  });

  it("shows what only says something is not offered here as an announcement, not a red error", async () => {
    // A remote client asking for what only the desktop does: nothing failed, and it goes by itself.
    const markup = await failFork("이 작업은 Peacock 데스크톱 앱에서만 할 수 있습니다.");
    expect(markup).toContain('role="status"');
    expect(markup).toContain("app-toast--info");
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain("app-toast--error");
  });

  it("keeps any other error as one that stays", async () => {
    const markup = await failFork("분기하지 못했습니다");
    expect(markup).toContain('role="alert"');
    expect(markup).not.toContain("app-toast--info");
  });
});

describe("terminal sessions", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    actionProbe.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a selected terminal session as a terminal instead of a conversation", async () => {
    const row = session("terminal-1", {
      title: "빌드 셸",
      runtime: "herdr",
    });
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(row.id);
    const markup = renderApp();

    expect(actionProbe.sidebar!.selectedId).toBe(row.id);
    expect(markup).toContain('data-surface="terminal"');
    expect(markup).toContain("CLI");
    expect(markup).toContain("빌드 셸");
    expect(markup).not.toContain("conversation--");
  });

  it("offers the changed files of a terminal session that offers git, and not of one that does not", async () => {
    const claude = session("terminal-claude", {
      title: "리뷰",
      runtime: "herdr",
      agentKind: "claude",
      capabilities: { git: true },
    });
    const shell = session("terminal-shell", { title: "셸", runtime: "herdr", agentKind: "shell", capabilities: { git: false } });
    actionProbe.forkSession.mockResolvedValueOnce(claude).mockResolvedValueOnce(shell);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onFork(session("source-2"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(claude.id);
    const withGit = renderApp();
    expect(withGit).toContain('data-surface="terminal"');
    // the changed files are an entry of the list the one panel button opens, not a button of their own
    expect(withGit).not.toContain('title="변경 파일 보기"');
    expect(withGit).toMatch(/<button[^>]*data-panel-toggle[^>]*aria-pressed="false"/u);
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    expect(Object.keys(actionProbe.launcher ?? {})).toContain("onOpenDiff");
    actionProbe.launcher!.onClose();
    actionProbe.sidebar!.onSelect(shell.id);
    const withoutGit = renderApp();
    expect(withoutGit).toContain('data-surface="terminal"');
    expect(withoutGit).not.toContain('title="변경 파일 보기"');
    // nothing to open in a shell with no git, no browser and no files on this device
    expect(withoutGit).not.toContain("data-panel-toggle");
    expect(actionProbe.terminal!.onTogglePanels).toBeUndefined();
  });

  it("shows a terminal agent's terminal with its chat beside it, and none of GJC's own controls", async () => {
    const row = session("terminal-2", {
      title: "Claude 작업",
      subtitle: "Claude Code · gajae-bot",
      runtime: "herdr",
      agentKind: "claude",
      surfaces: ["terminal", "chat"],
      capabilities: { send: false, cancel: true },
    });
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(row.id);
    const markup = renderApp();

    // the agent's own terminal first, with the chat a toggle away
    expect(markup).toContain('data-surface="terminal"');
    expect(markup).toContain("surface-mode-toggle");
    expect(markup).toContain("Claude Code · gajae-bot");
    expect(markup).toContain("conversation--");
    // its composer types into the terminal, and says when it cannot
    expect(markup).toContain("composer--terminal-agent");
    expect(markup).toContain("Claude Code에 지금은 채팅으로 보낼 수 없습니다");
    expect(markup).not.toContain("세션 정보");
    expect(markup).not.toContain("변경 파일 보기");
    // nothing here to open on the right (no browser, no files on this device), so no panel button
    expect(markup).not.toContain("data-panel-toggle");
  });

  it("shows an omp RPC chat as a conversation with GJC's composer and none of GJC's own panels (design §10)", async () => {
    const row = session("omp-0f8fad5b-d9cb-469f-a165-70867728950e", {
      title: "omp 채팅",
      subtitle: "Oh My Pi · gajae-bot",
      runtime: "omp-rpc",
      agentKind: "omp",
      surfaces: ["chat"],
      capabilities: { send: true, cancel: true, streaming: true },
    });
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(row.id);
    const markup = renderApp();
    expect(markup).toContain('data-surface="chat"');
    expect(markup).toContain("conversation--");
    expect(markup).toContain("Oh My Pi · gajae-bot");
    // one screen: no switch to a terminal it does not have, no terminal-agent composer
    expect(markup).not.toContain("surface-mode-toggle");
    expect(markup).not.toContain("composer--terminal-agent");
    expect(markup).not.toContain("세션 정보");
    expect(markup).not.toContain("변경 파일 보기");
    expect(markup).not.toContain("사이드 채팅");
  });

  it("shows a terminal agent's session as its chat on a device that reaches no terminal", async () => {
    actionProbe.terminalSessions = false;
    const row = session("terminal-3", {
      title: "폰에서 본 Claude",
      runtime: "herdr",
      agentKind: "claude",
      surfaces: ["terminal", "chat"],
      capabilities: { send: true, cancel: true, approvals: true },
    });
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(row.id);
    const markup = renderApp();
    expect(markup).toContain('data-surface="chat"');
    expect(markup).not.toContain("surface-mode-toggle");
    expect(markup).not.toContain("터미널 열기");
    expect(markup).toContain("composer--terminal-agent");
  });
});

describe("the list of side panels", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    actionProbe.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** An omp chat, selected: the chat screen with the changed files and the subagents to open. */
  async function selectOmpChat(capabilities: AgentSession["capabilities"] = { send: true, cancel: true, git: true }) {
    const row = session("omp-0f8fad5b-d9cb-469f-a165-70867728950e", {
      title: "omp 채팅",
      subtitle: "Oh My Pi · gajae-bot",
      runtime: "omp-rpc",
      agentKind: "omp",
      surfaces: ["chat"],
      capabilities,
    });
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(row.id);
    return renderApp();
  }

  /** The header's panel button as the markup has it. */
  const panelButton = (markup: string): string => markup.match(/<button[^>]*data-panel-toggle[^>]*>/u)?.[0] ?? "";
  const listed = (): (string | undefined)[] => Object.keys(actionProbe.launcher ?? {}).filter((key) => key !== "onClose");

  it("keeps every panel's button out of the header, and gives it the one panel button", async () => {
    const markup = await selectOmpChat();
    expect(panelButton(markup)).toContain('aria-pressed="false"');
    expect(markup).not.toContain("panel-launcher");
    expect(markup).not.toContain('title="변경 파일 보기"');
    expect(markup).not.toContain('title="서브에이전트"');
    expect(markup).not.toContain("data-session-info");
    expect(actionProbe.launcher).toBeNull();
  });

  it("opens the list in the side slot from the panel button, and closes it with the same button", async () => {
    await selectOmpChat();
    actionProbe.header!.onTogglePanels!();
    const open = renderApp();
    expect(open).toContain("panel-launcher");
    expect(open).toContain('data-launcher-item="diff"');
    expect(open).toContain('data-launcher-item="subagents"');
    expect(panelButton(open)).toContain('aria-pressed="true"');
    // in the side slot, which is where the panels' width, overlay and cards-first rules apply
    expect(open).toContain('data-panel="launcher"');
    actionProbe.header!.onTogglePanels!();
    const closed = renderApp();
    expect(closed).not.toContain("panel-launcher");
    expect(panelButton(closed)).toContain('aria-pressed="false"');
  });

  it("closes the list when it asks to be closed, as Escape does", async () => {
    await selectOmpChat();
    actionProbe.header!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onClose();
    const markup = renderApp();
    expect(markup).not.toContain("panel-launcher");
    expect(panelButton(markup)).toContain('aria-pressed="false"');
  });

  it("offers an omp chat its changed files and subagents, and the changed files only where it reads git", async () => {
    await selectOmpChat();
    actionProbe.header!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenDiff", "onOpenSubagents"]);
    actionProbe.header!.onTogglePanels!();
    renderApp();
    // another omp chat, one that does not read git
    const noGit = session("omp-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", {
      title: "git 없는 omp 채팅",
      runtime: "omp-rpc",
      agentKind: "omp",
      surfaces: ["chat"],
      capabilities: { send: true, git: false },
    });
    actionProbe.forkSession.mockResolvedValueOnce(noGit);
    actionProbe.sidebar!.onFork(session("source-2"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(noGit.id);
    expect(renderApp()).toContain("git 없는 omp 채팅");
    actionProbe.header!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenSubagents"]);
  });

  it("offers the conversation tree and the hand-off where the backend has them", async () => {
    actionProbe.backend = { getSessionTree: vi.fn(), handoffSessions: vi.fn() };
    await selectOmpChat({ send: true, git: true, sessionTree: true });
    actionProbe.header!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenDiff", "onOpenSubagents", "onOpenTree", "onHandoff"]);
  });

  it("opens the panel that is chosen in the list's place, and the panel button then closes it", async () => {
    await selectOmpChat();
    actionProbe.header!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onOpenSubagents!();
    const open = renderApp();
    expect(open).toContain("subagents-panel");
    expect(open).not.toContain("panel-launcher");
    // the panel has its way back to the list
    expect(open).toContain("panel-list-button");
    expect(panelButton(open)).toContain('aria-pressed="true"');
    actionProbe.header!.onTogglePanels!();
    const closed = renderApp();
    expect(closed).not.toContain("subagents-panel");
    expect(closed).not.toContain("panel-launcher");
    expect(panelButton(closed)).toContain('aria-pressed="false"');
    // and the next press opens the list again
    actionProbe.header!.onTogglePanels!();
    expect(renderApp()).toContain("panel-launcher");
  });

  it("offers the browser and the files where this device has them, and opens one in the list's place", async () => {
    vi.stubGlobal("window", { agentControlDesktop: { browserPane: {}, mesh: {} } });
    await selectOmpChat();
    actionProbe.header!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenBrowser", "onOpenFiles", "onOpenDiff", "onOpenSubagents"]);
    actionProbe.launcher!.onOpenFiles!();
    const files = renderApp();
    expect(files).not.toContain("panel-launcher");
    expect(files).toContain('class="files-stand-in" data-back="yes"');
    expect(panelButton(files)).toContain('aria-pressed="true"');
    // the panel button closes it, and the list comes back with the next press
    actionProbe.header!.onTogglePanels!();
    expect(panelButton(renderApp())).toContain('aria-pressed="false"');
    actionProbe.header!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onOpenBrowser!();
    const browser = renderApp();
    expect(browser).toContain('data-panel="browser"');
    expect(browser).toContain('class="browser-stand-in" data-back="yes"');
    expect(browser).not.toContain("panel-launcher");
  });

  it("offers a GJC chat its session info, changed files and side chat", async () => {
    actionProbe.backend = { askSideQuestion: vi.fn() };
    const row = session("gjc-1", { title: "GJC 채팅" });
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(row.id);
    expect(renderApp()).toContain("GJC 채팅");
    actionProbe.header!.onTogglePanels!();
    const open = renderApp();
    expect(listed()).toEqual(["onOpenDiff", "onOpenInspector", "onOpenSideChat"]);
    // the entries keep the marks the header's buttons had
    expect(open).toContain("data-session-info");
    actionProbe.launcher!.onOpenInspector!();
    const inspector = renderApp();
    expect(inspector).not.toContain("panel-launcher");
    expect(panelButton(inspector)).toContain('aria-pressed="true"');
  });

  it("lists only what is drawn on the terminal screen of a GJC chat: the browser and the files", async () => {
    vi.stubGlobal("window", { agentControlDesktop: { browserPane: {}, mesh: {} } });
    actionProbe.backend = { askSideQuestion: vi.fn() };
    const row = session("gjc-1", { title: "GJC 채팅" });
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
    actionProbe.sidebar!.onSelect(row.id);
    renderApp();
    actionProbe.header!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenBrowser", "onOpenFiles", "onOpenDiff", "onOpenInspector", "onOpenSideChat"]);
    actionProbe.launcher!.onClose();
    renderApp();
    // the conversation is not on screen, and nor are the panels that sit beside it
    actionProbe.header!.setSurface("terminal");
    renderApp();
    actionProbe.header!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenBrowser", "onOpenFiles"]);
  });

  it("opens a dialog, not a panel, for the conversation tree, and puts the list away", async () => {
    actionProbe.backend = { getSessionTree: vi.fn(() => new Promise(() => undefined)), handoffSessions: vi.fn() };
    await selectOmpChat({ send: true, git: true, sessionTree: true });
    actionProbe.header!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onOpenTree!();
    const markup = renderApp();
    expect(markup).toContain("session-tree-dialog");
    expect(markup).not.toContain("panel-launcher");
    expect(panelButton(markup)).toContain('aria-pressed="false"');
  });
});

describe("the list of side panels on a terminal session", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { agentControlDesktop: { browserPane: {}, mesh: {}, terminal: {} } });
    actionProbe.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Puts one row in the shell through its own fork path, as listed rows are. */
  async function seedRow(row: AgentSession): Promise<void> {
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session(`source-${row.id}`));
    await settle();
    renderApp();
  }

  /** A Claude Code terminal session that offers its changed files, selected. */
  async function selectTerminal(overrides: Partial<AgentSession> = {}): Promise<string> {
    const row = session("terminal-claude", {
      title: "리뷰",
      runtime: "herdr",
      agentKind: "claude",
      capabilities: { git: true },
      ...overrides,
    });
    await seedRow(row);
    actionProbe.sidebar!.onSelect(row.id);
    return renderApp();
  }

  const panelButton = (markup: string): string => markup.match(/<button[^>]*data-panel-toggle[^>]*>/u)?.[0] ?? "";
  const listed = (): (string | undefined)[] => Object.keys(actionProbe.launcher ?? {}).filter((key) => key !== "onClose");

  it("gives the header the one panel button, and keeps the split buttons and none of the three it replaces", async () => {
    const markup = await selectTerminal();
    expect(markup).toContain('data-surface="terminal"');
    expect(panelButton(markup)).toContain('aria-pressed="false"');
    expect(markup).not.toContain("panel-launcher");
    expect(actionProbe.launcher).toBeNull();
    for (const title of ["내장 브라우저 패널", "파일 탐색기", "변경 파일 보기"]) {
      expect(markup).not.toContain(`title="${title}"`);
      expect(markup).not.toContain(`aria-label="${title}"`);
    }
    expect(markup).toContain('aria-label="좌우 터미널 분할"');
    expect(markup).toContain('aria-label="상하 터미널 분할"');
  });

  it("opens the list in the side slot from the panel button, and closes it with the same button", async () => {
    await selectTerminal();
    actionProbe.terminal!.onTogglePanels!();
    const open = renderApp();
    expect(open).toContain("panel-launcher");
    // the same slot as in a chat, which is where the panels' width, overlay and keyboard rules apply
    expect(open).toContain('data-panel="launcher"');
    expect(panelButton(open)).toContain('aria-pressed="true"');
    expect(actionProbe.terminal!.panelsOpen).toBe(true);
    // what the terminal's own buttons were: the chat's panels are not drawn on this screen, and the
    // conversation tree and the hand-off are a conversation's
    expect(listed()).toEqual(["onOpenBrowser", "onOpenFiles", "onOpenDiff"]);
    actionProbe.terminal!.onTogglePanels!();
    const closed = renderApp();
    expect(closed).not.toContain("panel-launcher");
    expect(panelButton(closed)).toContain('aria-pressed="false"');
  });

  it("closes the list when it asks to be closed, as Escape does", async () => {
    await selectTerminal();
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onClose();
    const markup = renderApp();
    expect(markup).not.toContain("panel-launcher");
    expect(panelButton(markup)).toContain('aria-pressed="false"');
  });

  it("offers each panel only where its own button used to be shown", async () => {
    // no git: no changed files; this device has no browser pane and no files
    vi.stubGlobal("window", { agentControlDesktop: { browserPane: {} } });
    await selectTerminal({ agentKind: "shell", capabilities: { git: false } });
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenBrowser"]);
    actionProbe.launcher!.onClose();
    vi.stubGlobal("window", { agentControlDesktop: { mesh: {} } });
    renderApp();
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenFiles"]);
  });

  it("leaves the panel button out of a session with nothing to open", async () => {
    vi.stubGlobal("window", {});
    const markup = await selectTerminal({ agentKind: "shell", capabilities: { git: false } });
    expect(markup).toContain('data-surface="terminal"');
    expect(markup).not.toContain("data-panel-toggle");
    expect(actionProbe.terminal!.onTogglePanels).toBeUndefined();
  });

  it("does not offer the conversation tree or the hand-off, which a terminal session's header never had", async () => {
    actionProbe.backend = { getSessionTree: vi.fn(), handoffSessions: vi.fn() };
    await selectTerminal({ capabilities: { git: true, sessionTree: true } });
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    expect(listed()).toEqual(["onOpenBrowser", "onOpenFiles", "onOpenDiff"]);
  });

  it("opens the files in the list's place, with a way back to the list", async () => {
    await selectTerminal();
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onOpenFiles!();
    const files = renderApp();
    expect(files).not.toContain("panel-launcher");
    expect(files).toContain('class="files-stand-in" data-back="yes"');
    expect(files).toContain('data-directory="/tmp/gajae-bot"');
    expect(panelButton(files)).toContain('aria-pressed="true"');
    actionProbe.back.files!();
    const list = renderApp();
    expect(list).toContain("panel-launcher");
    expect(list).not.toContain("files-stand-in");
    expect(panelButton(list)).toContain('aria-pressed="true"');
    // the panel button closes whatever is open, and the next press opens the list again
    actionProbe.launcher!.onOpenFiles!();
    renderApp();
    actionProbe.terminal!.onTogglePanels!();
    const closed = renderApp();
    expect(closed).not.toContain("files-stand-in");
    expect(closed).not.toContain("panel-launcher");
    expect(panelButton(closed)).toContain('aria-pressed="false"');
    actionProbe.terminal!.onTogglePanels!();
    expect(renderApp()).toContain("panel-launcher");
  });

  it("lists the folder of the machine a remote terminal session runs on", async () => {
    await selectTerminal({ machineId: "air", machineName: "에어", workspace: "/Users/me/repo" });
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onOpenFiles!();
    const files = renderApp();
    expect(files).toContain('data-machine="air"');
    expect(files).toContain('data-directory="/Users/me/repo"');
  });

  it("opens the browser in the list's place, in the slot it keeps its width in, with a way back", async () => {
    await selectTerminal();
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onOpenBrowser!();
    const browser = renderApp();
    expect(browser).not.toContain("panel-launcher");
    expect(browser).toContain('data-panel="browser"');
    expect(browser).toContain('class="browser-stand-in" data-back="yes"');
    expect(panelButton(browser)).toContain('aria-pressed="true"');
    actionProbe.back.browser!();
    const list = renderApp();
    expect(list).toContain('data-panel="launcher"');
    expect(list).not.toContain("browser-stand-in");
  });

  it("opens the changed files beside the terminal, with a way back to the list", async () => {
    await selectTerminal();
    actionProbe.terminal!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onOpenDiff!();
    const diff = renderApp();
    expect(diff).not.toContain("panel-launcher");
    expect(actionProbe.terminal!.diffOpen).toBe(true);
    expect(panelButton(diff)).toContain('aria-pressed="true"');
    expect(actionProbe.back.diff).toBeTypeOf("function");
    actionProbe.back.diff!();
    const list = renderApp();
    expect(list).toContain("panel-launcher");
    expect(actionProbe.terminal!.diffOpen).toBe(false);
  });

  it("puts the list away when the session chosen next has nothing to open", async () => {
    await selectTerminal();
    const plain = session("terminal-shell", { title: "셸", runtime: "herdr", agentKind: "shell", capabilities: { git: false } });
    await seedRow(plain);
    actionProbe.terminal!.onTogglePanels!();
    expect(renderApp()).toContain("panel-launcher");
    vi.stubGlobal("window", {});
    actionProbe.sidebar!.onSelect(plain.id);
    renderApp();
    const markup = renderApp();
    expect(markup).not.toContain("panel-launcher");
    expect(markup).not.toContain("data-panel-toggle");
  });

  it("does not count a panel a chat left open as open on a terminal session", async () => {
    // the chat's inspector is not drawn on a terminal screen, so the button does not read as pressed for it
    const chat = session("gjc-1", { title: "GJC 채팅" });
    await seedRow(chat);
    actionProbe.sidebar!.onSelect(chat.id);
    renderApp();
    actionProbe.header!.onTogglePanels!();
    renderApp();
    actionProbe.launcher!.onOpenInspector!();
    expect(panelButton(renderApp())).toContain('aria-pressed="true"');
    const terminal = session("terminal-claude", { title: "리뷰", runtime: "herdr", agentKind: "claude", capabilities: { git: true } });
    await seedRow(terminal);
    actionProbe.sidebar!.onSelect(terminal.id);
    const markup = renderApp();
    expect(markup).toContain('data-surface="terminal"');
    expect(panelButton(markup)).toContain('aria-pressed="false"');
  });
});

describe("project scope", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    actionProbe.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Puts one row in the shell through the fork path, as the listing does. */
  async function seed(row: AgentSession): Promise<void> {
    actionProbe.forkSession.mockResolvedValueOnce(row);
    renderApp();
    actionProbe.sidebar!.onFork(session("source-1"));
    await settle();
    renderApp();
  }

  it("groups a managed worktree under its source project instead of a second one", async () => {
    // The worktree is a checkout of the same repository, so its session belongs to
    // the same project. Without that rule the rail offered two projects for one
    // repository as soon as the user asked for a worktree session.
    await seed(session("plain"));
    actionProbe.forkSession.mockResolvedValueOnce(
      session("worktree", {
        workspace: "/tmp/gajae-bot/.gajae-worktrees/feature",
        worktree: {
          sourceWorkspace: "/tmp/gajae-bot",
          path: "/tmp/gajae-bot/.gajae-worktrees/feature",
          branch: "feature",
          managed: true,
        },
      }),
    );
    actionProbe.sidebar!.onFork(session("source-2"));
    await settle();
    renderApp();

    expect(actionProbe.sidebar!.projects).toHaveLength(1);
    expect(actionProbe.sidebar!.projects[0]!.id).toBe("/tmp/gajae-bot");
    expect(actionProbe.sidebar!.projects[0]!.sessions).toHaveLength(2);
  });

  it("filters the rail to one project while keeping the project context", async () => {
    await seed(session("first"));
    actionProbe.forkSession.mockResolvedValueOnce(
      session("second", { workspace: "/tmp/other-repo" }),
    );
    actionProbe.sidebar!.onFork(session("source-2"));
    await settle();
    renderApp();
    expect(actionProbe.sidebar!.sessions).toHaveLength(2);

    const selected = actionProbe.sidebar!.projects.find(
      (group) => group.id === "/tmp/other-repo",
    )!;
    actionProbe.sidebar!.onProjectChange(selected.id);
    const filtered = renderApp();
    expect(actionProbe.sidebar!.projectId).toBe("/tmp/other-repo");
    expect(actionProbe.sidebar!.sessions.map((item) => item.id)).toEqual([
      "second",
    ]);
    // Filtering the rail is not a session pick, so the center stays where it was.
    expect(filtered).toContain("세션 second");
  });

  it("opens the repository screen for the chosen project and comes back on a session pick", async () => {
    await seed(session("first"));
    expect(actionProbe.repo).toBeNull();

    actionProbe.sidebar!.onProjectChange("/tmp/gajae-bot");
    renderApp();
    actionProbe.sidebar!.onOpenRepository();
    renderApp();
    expect(actionProbe.repo!.project.root).toBe("/tmp/gajae-bot");

    // A session pick returns to the conversation with the project still selected:
    // the context the user chose outlives the session they were reading.
    actionProbe.sidebar!.onSelect("first");
    renderApp();
    expect(actionProbe.repo).toBeNull();
    expect(actionProbe.sidebar!.projectId).toBe("/tmp/gajae-bot");
    expect(actionProbe.sidebar!.selectedId).toBe("first");
  });

  it("never opens one repository straight from 전체 프로젝트", async () => {
    await seed(session("first"));
    // 전체 프로젝트 offers the project list, and the repository screen is only
    // reachable after a project has been named.
    expect(actionProbe.sidebar!.projectId).toBe(ALL_PROJECTS_ID);
    actionProbe.sidebar!.onOpenProjects();
    renderApp();
    expect(actionProbe.projectsView).not.toBeNull();
    expect(actionProbe.repo).toBeNull();
    expect(actionProbe.projectsView!.projects).toHaveLength(1);

    // Choosing one from the list is what opens its repository screen.
    actionProbe.projectsView = null;
    actionProbe.sidebar!.onProjectChange("/tmp/gajae-bot");
    renderApp();
    actionProbe.sidebar!.onOpenRepository();
    renderApp();
    expect(actionProbe.repo!.project.root).toBe("/tmp/gajae-bot");
  });

  it("leaves the repository screen when the rail goes back to 전체 프로젝트", async () => {
    await seed(session("first"));
    actionProbe.sidebar!.onProjectChange("/tmp/gajae-bot");
    renderApp();
    actionProbe.sidebar!.onOpenRepository();
    renderApp();
    expect(actionProbe.repo).not.toBeNull();

    // 전체 프로젝트 is not one repository, so there is nothing for that screen to
    // show: leaving it open would have to pick a project the user never chose.
    actionProbe.sidebar!.onProjectChange(ALL_PROJECTS_ID);
    renderApp();
    expect(actionProbe.repo).toBeNull();
    expect(actionProbe.projectsView).toBeNull();
    expect(actionProbe.sidebar!.sessions).toHaveLength(1);
  });
});

describe("rail order under project grouping", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {});
    actionProbe.reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the backend's session order instead of re-sorting by project", async () => {
    // The regression the desktop smoke caught: filtering for 전체 프로젝트 read the
    // sessions back group by group, and because group order is alphabetical by
    // project name, a pinned row from /tmp/aaa jumped ahead of the pinned row the
    // backend listed first. The rail ranks its own rows; filtering may only remove.
    const order = ["/tmp/zzz-last", "/tmp/aaa-first"];
    for (const [index, workspace] of order.entries()) {
      actionProbe.forkSession.mockResolvedValueOnce(
        session(`row-${index}`, { workspace, title: `세션 ${index}` }),
      );
      renderApp();
      actionProbe.sidebar!.onFork(session(`source-${index}`));
      await settle();
      renderApp();
    }

    expect(
      actionProbe.sidebar!.projects.map((group) => group.name),
    ).toEqual(["aaa-first", "zzz-last"]);
    // The shell holds the newest fork first, which is the exact reverse of the
    // alphabetical project order: a filter that rebuilt the list from groups would
    // hand back [row-0, row-1] here.
    expect(actionProbe.sidebar!.sessions.map((row) => row.id)).toEqual([
      "row-1",
      "row-0",
    ]);
  });
});

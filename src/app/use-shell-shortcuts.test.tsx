/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { useShellShortcuts, type ShellShortcutsContext } from "./use-shell-shortcuts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.restoreAllMocks();
});

function approval(id: string, kinds: readonly string[]): ToolItem {
  return {
    id,
    sessionId: "session-1",
    kind: "tool",
    name: "bash",
    description: "bash",
    status: "approval-required",
    createdAt: "now",
    permissionOptions: kinds.map((kind) => ({ optionId: `${id}:${kind}`, kind, name: kind })) as ToolItem["permissionOptions"],
  };
}

function context(overrides: Partial<ShellShortcutsContext> = {}): ShellShortcutsContext {
  return {
    surfaceRef: { current: "chat" },
    selectedSessionRef: { current: { id: "session-1", workspace: "/work" } as never },
    sessionLinkRef: { current: { listed: true } },
    sessionsRef: { current: [] },
    connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/work" },
    selectedSession: null,
    centerView: "chat" as never,
    searchOpen: false,
    newSessionRequest: null,
    resumeOpen: false,
    settingsOpen: false,
    findOpen: false,
    shortcutsOpen: false,
    shortcutSessions: [],
    pendingApprovals: [],
    focusedApprovalId: undefined,
    createSession: vi.fn(),
    defaultNewSessionInput: vi.fn(),
    cancelRun: vi.fn(async () => undefined),
    openLinkedSession: vi.fn(),
    openNewSessionDialog: vi.fn(),
    openParallelGroup: vi.fn(),
    selectSession: vi.fn(),
    resolveToolCall: vi.fn(),
    toggleInbox: vi.fn(),
    setAppError: vi.fn(),
    setSearchOpen: vi.fn(),
    setFindOpen: vi.fn(),
    setShortcutsOpen: vi.fn(),
    ...overrides,
  };
}

function Host(props: { context: ShellShortcutsContext }) {
  useShellShortcuts(props.context);
  return null;
}

async function mount(ctx: ShellShortcutsContext): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Host, { context: ctx }));
  });
}

const press = (init: KeyboardEventInit) =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });

describe("⌘↵ and ⌘⌫ on a waiting approval", () => {
  it("allows only this once, even when a folder or session grant is listed first", async () => {
    const ctx = context({
      pendingApprovals: [approval("a", ["allow_session", "allow_always", "allow_once", "reject_always", "reject_once"])],
    });
    await mount(ctx);
    await press({ key: "Enter", metaKey: true });
    expect(ctx.resolveToolCall).toHaveBeenCalledTimes(1);
    expect(ctx.resolveToolCall).toHaveBeenCalledWith("a", "a:allow_once");
  });

  it("answers the card the banner points at, with that card's own choices", async () => {
    const ctx = context({
      pendingApprovals: [approval("a", ["allow_once", "reject_once"]), approval("b", ["allow_session", "allow_once", "reject_once"])],
      focusedApprovalId: "b",
    });
    await mount(ctx);
    await press({ key: "Enter", metaKey: true });
    expect(ctx.resolveToolCall).toHaveBeenCalledWith("b", "b:allow_once");
  });

  it("does nothing when the card does not start on an allow, rather than granting a wider one", async () => {
    const ctx = context({ pendingApprovals: [approval("a", ["reject_once", "allow_session"])] });
    await mount(ctx);
    await press({ key: "Enter", metaKey: true });
    expect(ctx.resolveToolCall).not.toHaveBeenCalled();
  });

  it("rejects this call before a standing refusal", async () => {
    const ctx = context({ pendingApprovals: [approval("a", ["allow_once", "reject_always", "reject_once"])] });
    await mount(ctx);
    await press({ key: "Backspace", metaKey: true });
    expect(ctx.resolveToolCall).toHaveBeenCalledWith("a", "a:reject_once");
  });

  it("stays out of the way while a dialog is open or nothing waits", async () => {
    const ctx = context({ findOpen: true, pendingApprovals: [approval("a", ["allow_once", "reject_once"])] });
    await mount(ctx);
    await press({ key: "Enter", metaKey: true });
    expect(ctx.resolveToolCall).not.toHaveBeenCalled();
    act(() => root?.unmount());
    const idle = context();
    await mount(idle);
    await press({ key: "Enter", metaKey: true });
    expect(idle.resolveToolCall).not.toHaveBeenCalled();
  });
});

describe("chords that worked before matching was exact", () => {
  it("finds in the conversation with ⌘F, ⌘⇧F, ⌃⇧F and ⌥⌘F", async () => {
    const ctx = context();
    await mount(ctx);
    const chords: KeyboardEventInit[] = [
      { key: "f", metaKey: true },
      { key: "f", metaKey: true, shiftKey: true },
      { key: "F", ctrlKey: true, shiftKey: true },
      { key: "ƒ", code: "KeyF", metaKey: true, altKey: true },
    ];
    for (const chord of chords) await press(chord);
    expect(ctx.setFindOpen).toHaveBeenCalledTimes(chords.length);
    expect(ctx.setFindOpen).toHaveBeenLastCalledWith(true);
    // a chord nobody ever used is still nothing
    await press({ key: "f", metaKey: true, ctrlKey: true });
    expect(ctx.setFindOpen).toHaveBeenCalledTimes(chords.length);
  });

  it("allows with ⌘⇧↵ and ⌥⌘↵, and rejects with ⌘⇧⌫, on the same choices as ⌘↵", async () => {
    const ctx = context({ pendingApprovals: [approval("a", ["allow_session", "allow_once", "reject_always", "reject_once"])] });
    await mount(ctx);
    await press({ key: "Enter", metaKey: true, shiftKey: true });
    await press({ key: "Enter", metaKey: true, altKey: true });
    expect(ctx.resolveToolCall).toHaveBeenNthCalledWith(1, "a", "a:allow_once");
    expect(ctx.resolveToolCall).toHaveBeenNthCalledWith(2, "a", "a:allow_once");
    await press({ key: "Backspace", metaKey: true, shiftKey: true });
    expect(ctx.resolveToolCall).toHaveBeenNthCalledWith(3, "a", "a:reject_once");
    expect(ctx.resolveToolCall).toHaveBeenCalledTimes(3);
  });
});

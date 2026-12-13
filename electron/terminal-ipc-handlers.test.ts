import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import type { AgentSession } from "../shared/agent-contract.js";
import type { IpcSecurity } from "./ipc-security.js";
import { registerTerminalIpcHandlers, terminalStartRequest } from "./terminal-ipc-handlers.js";
import type { LoginShellOptions, LoginShellSession } from "./terminal-session.js";
import type { SessionTerminalProvider, SessionTerminalRequest, TerminalHandle } from "./terminal-backend.js";
import { TerminalSessionStore } from "./terminal-session-store.js";
import { TERMINAL_IPC, type TerminalSessionInfo } from "../shared/terminal-ipc.js";

const handled = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const listened = vi.hoisted(() => new Map<string, (...args: unknown[]) => void>());

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handled.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      handled.delete(channel);
    },
    on: (channel: string, handler: (...args: unknown[]) => void) => {
      listened.set(channel, handler);
    },
    removeListener: (channel: string) => {
      listened.delete(channel);
    },
  },
}));

function security(allowed: boolean): IpcSecurity {
  return {
    isAllowed: () => allowed,
    guarded: (handler: (...args: unknown[]) => unknown) => (event: unknown, ...args: unknown[]) => {
      if (!allowed) throw new Error("Unauthorized IPC sender");
      return handler(event, ...args);
    },
  } as unknown as IpcSecurity;
}

describe("terminal IPC", () => {
  it("requires a start token", () => {
    expect(() => terminalStartRequest({})).toThrow(/token/i);
    expect(terminalStartRequest({ token: 4, cwd: "/tmp", cols: 20 })).toMatchObject({
      token: 4,
      cwd: "/tmp",
      cols: 20,
    });
    expect(terminalStartRequest({ token: 4, colorScheme: "light" })).toMatchObject({
      colorScheme: "light",
    });
    expect(() => terminalStartRequest({ token: 4, colorScheme: "blue" })).toThrow(/color scheme/i);
  });

  it("forwards frames to the session and drops them for an unauthorized sender", async () => {
    const handle = vi.fn();
    const dispose = vi.fn();
    const session = { handle, dispose } as unknown as LoginShellSession;
    const registration = registerTerminalIpcHandlers(security(true), {
      open: () => session,
    });
    const sender = { id: 7, isDestroyed: () => false, send: vi.fn() };
    const event = { sender } as unknown as IpcMainInvokeEvent;
    const started = await handled.get(TERMINAL_IPC.start)!(event, {
      token: 3,
      cwd: "/tmp",
      cols: 40,
      rows: 12,
    });
    expect(started).toMatchObject({ id: expect.any(String), cwd: "/tmp" });

    const id = (started as { id: string }).id;
    listened.get(TERMINAL_IPC.input)!(event as unknown as IpcMainEvent, id, "ls\r");
    listened.get(TERMINAL_IPC.resize)!(event as unknown as IpcMainEvent, id, 100, 40);
    listened.get(TERMINAL_IPC.pause)!(event as unknown as IpcMainEvent, id, true);
    listened.get(TERMINAL_IPC.input)!(event as unknown as IpcMainEvent, "another-shell", "rm\r");
    expect(handle).toHaveBeenCalledWith({ t: "i", d: "ls\r" });
    expect(handle).toHaveBeenCalledWith({ t: "r", c: 100, r: 40 });
    expect(handle).toHaveBeenCalledWith({ t: "p", paused: true });
    expect(handle).toHaveBeenCalledTimes(3);

    registration.unregister();
    expect(dispose).toHaveBeenCalled();
  });

  it("ignores input from a sender the window does not own", async () => {
    let allowed = true;
    const handle = vi.fn();
    registerTerminalIpcHandlers(
      {
        isAllowed: () => allowed,
        guarded: (handler: (...args: unknown[]) => unknown) => (event: unknown, ...args: unknown[]) => {
          if (!allowed) throw new Error("Unauthorized IPC sender");
          return handler(event, ...args);
        },
      } as unknown as IpcSecurity,
      { open: () => ({ handle, dispose: vi.fn() }) as unknown as LoginShellSession },
    );
    const sender = { id: 1, isDestroyed: () => false, send: vi.fn() };
    const { id } = (await handled.get(TERMINAL_IPC.start)!({ sender }, { token: 1, cwd: "/tmp" })) as {
      id: string;
    };
    allowed = false;
    listened.get(TERMINAL_IPC.input)!({ sender } as unknown as IpcMainEvent, id, "rm\r");
    expect(handle).not.toHaveBeenCalled();
    expect(() => handled.get(TERMINAL_IPC.start)!({ sender }, { token: 2 })).toThrow(/Unauthorized/);
  });

  it("cancels a start whose dispose already arrived, and kills the shell when the window closes", async () => {
    const opened: Array<{ dispose: ReturnType<typeof vi.fn> }> = [];
    const registration = registerTerminalIpcHandlers(security(true), {
      open: () => {
        const session = { handle: vi.fn(), dispose: vi.fn() };
        opened.push(session);
        return session as unknown as LoginShellSession;
      },
    });
    const sender = { id: 9, isDestroyed: () => false, send: vi.fn() };
    await handled.get(TERMINAL_IPC.dispose)!({ sender }, 11);
    expect(() => handled.get(TERMINAL_IPC.start)!({ sender }, { token: 11, cwd: "/tmp" })).toThrow(
      /cancelled/,
    );
    expect(opened).toHaveLength(0);

    await handled.get(TERMINAL_IPC.start)!({ sender }, { token: 12, cwd: "/tmp" });
    const listeners = new Map<string, () => void>();
    registration.bindWindow({
      webContents: { id: 9, once: (event: string, callback: () => void) => listeners.set(event, callback) },
      on: (event: string, callback: () => void) => listeners.set(event, callback),
    } as never);
    listeners.get("closed")!();
    expect(opened[0]?.dispose).toHaveBeenCalled();
  });
});

describe("terminal sessions", () => {
  type Opened = {
    options: LoginShellOptions;
    handle: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };

  function setup(options: { confirm?: boolean; onSessionsChanged?: () => void } = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "terminal-sessions-"));
    const store = new TerminalSessionStore(directory);
    const opened: Opened[] = [];
    const open = (sessionOptions: LoginShellOptions) => {
      const entry: Opened = { options: sessionOptions, handle: vi.fn(), dispose: vi.fn() };
      opened.push(entry);
      return { handle: entry.handle, dispose: entry.dispose } as unknown as LoginShellSession;
    };
    const confirm = vi.fn(async () => options.confirm ?? true);
    const grants = new Set<string>();
    const ipcSecurity = {
      ...security(true),
      preauthorize: vi.fn(async (_event: unknown, grant: string) => {
        if (!(await confirm())) return false;
        grants.add(grant);
        return true;
      }),
      authorizeDestructive: vi.fn(async (_event: unknown, _content: unknown, grant?: string) => {
        if (grant && grants.delete(grant)) return;
        if (!(await confirm())) throw new Error("Operation cancelled");
      }),
    } as unknown as IpcSecurity;
    const registration = registerTerminalIpcHandlers(ipcSecurity, {
      store,
      open,
      ...(options.onSessionsChanged ? { onSessionsChanged: options.onSessionsChanged } : {}),
    });
    const sender = { id: 21, isDestroyed: () => false, send: vi.fn() };
    const event = { sender } as unknown as IpcMainInvokeEvent;
    const call = (channel: string, ...args: unknown[]) => handled.get(channel)!(event, ...args);
    return { directory, store, opened, confirm, registration, sender, call };
  }

  it("passes the view's color scheme to an in-app session shell", async () => {
    const { directory, opened, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "색",
      workspace: directory,
    })) as AgentSession;
    await call(TERMINAL_IPC.start, { token: 1, session: session.id, colorScheme: "light" });
    expect(opened[0]?.options.colorScheme).toBe("light");
  });

  it("keeps a session's shell when its view goes away and replays it to the next view", async () => {
    const { directory, opened, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "빌드",
      workspace: directory,
    })) as AgentSession;
    expect(session).toMatchObject({ runtime: "herdr", workspace: directory });

    const first = (await call(TERMINAL_IPC.start, { token: 1, session: session.id })) as TerminalSessionInfo;
    expect(opened[0]?.options.cwd).toBe(directory);
    opened[0]!.options.onData("hello\r\n");
    await call(TERMINAL_IPC.dispose, 1);
    expect(opened[0]!.dispose).not.toHaveBeenCalled();

    const again = (await call(TERMINAL_IPC.start, { token: 2, session: session.id })) as TerminalSessionInfo;
    expect(again).toMatchObject({ id: first.id, replay: "hello\r\n" });
    expect(opened).toHaveLength(1);

    opened[0]!.options.onExit({ exitCode: 3 });
    const exited = (await call(TERMINAL_IPC.start, { token: 3, session: session.id })) as TerminalSessionInfo;
    expect(exited).toMatchObject({ id: first.id, exitCode: 3 });

    const restarted = (await call(TERMINAL_IPC.start, {
      token: 4,
      session: session.id,
      restart: true,
    })) as TerminalSessionInfo;
    expect(restarted.id).not.toBe(first.id);
    expect(opened[0]!.dispose).toHaveBeenCalled();
    expect(opened).toHaveLength(2);
  });

  it("sends a session's output only while a view shows it", async () => {
    const { directory, opened, sender, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "빌드",
      workspace: directory,
    })) as AgentSession;
    await call(TERMINAL_IPC.start, { token: 1, session: session.id });
    opened[0]!.options.onData("first");
    expect(sender.send).toHaveBeenCalledTimes(1);

    await call(TERMINAL_IPC.dispose, 1);
    opened[0]!.options.onData("second");
    opened[0]!.options.onData("third");
    expect(sender.send).toHaveBeenCalledTimes(1);

    const again = (await call(TERMINAL_IPC.start, { token: 2, session: session.id })) as TerminalSessionInfo;
    expect(again.replay).toBe("firstsecondthird");
  });

  it("does not mistake a session view leaving for a start to cancel", async () => {
    const { directory, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "빌드",
      workspace: directory,
    })) as AgentSession;
    await call(TERMINAL_IPC.start, { token: 1, session: session.id });
    await call(TERMINAL_IPC.dispose, 1);
    // A reloaded renderer counts its tokens from 1 again.
    expect(() => call(TERMINAL_IPC.start, { token: 1, session: session.id })).not.toThrow();
  });

  it("keeps sending while another view of the session remains", async () => {
    const { directory, opened, sender, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "빌드",
      workspace: directory,
    })) as AgentSession;
    await call(TERMINAL_IPC.start, { token: 1, session: session.id });
    await call(TERMINAL_IPC.start, { token: 2, session: session.id });
    await call(TERMINAL_IPC.dispose, 1);
    opened[0]!.options.onData("still shown");
    expect(sender.send).toHaveBeenCalledTimes(1);
  });

  it("delivers batched output before the exit that followed it", async () => {
    const { directory, opened, sender, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "빌드",
      workspace: directory,
    })) as AgentSession;
    await call(TERMINAL_IPC.start, { token: 1, session: session.id });
    opened[0]!.options.onData("a");
    opened[0]!.options.onData("b");
    opened[0]!.options.onExit({ exitCode: 0 });
    expect(sender.send.mock.calls.map(([channel, payload]) => [channel, payload.data])).toEqual([
      [TERMINAL_IPC.output, "a"],
      [TERMINAL_IPC.output, "b"],
      [TERMINAL_IPC.exit, undefined],
    ]);
  });

  it("opens one shell for two views that start the same session at once", async () => {
    const { directory, opened, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "a",
      workspace: directory,
    })) as AgentSession;
    const [left, right] = (await Promise.all([
      call(TERMINAL_IPC.start, { token: 1, session: session.id }),
      call(TERMINAL_IPC.start, { token: 2, session: session.id }),
    ])) as TerminalSessionInfo[];
    expect(left!.id).toBe(right!.id);
    expect(opened).toHaveLength(1);
  });

  it("closes the session's shell and waits for it to exit before forgetting the session", async () => {
    const { directory, store, opened, confirm, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "빌드",
      workspace: directory,
    })) as AgentSession;
    await call(TERMINAL_IPC.start, { token: 1, session: session.id });
    expect(opened[0]!.options.cwd).toBe(directory);
    opened[0]!.dispose.mockImplementation(() => opened[0]!.options.onExit({ exitCode: 129 }));

    expect(await call(TERMINAL_IPC.confirmSessionRemoval, session.id)).toBe(true);
    await call(TERMINAL_IPC.deleteSession, session.id);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(opened[0]!.dispose).toHaveBeenCalled();
    expect(store.get(session.id)).toBeUndefined();
    expect(await call(TERMINAL_IPC.listSessions)).toEqual([]);
  });

  it("tells the phones' terminal list once a session is deleted, and not when the delete is declined", async () => {
    const onSessionsChanged = vi.fn();
    const kept = setup({ confirm: false, onSessionsChanged });
    const first = (await kept.call(TERMINAL_IPC.createSession, { title: "a", workspace: kept.directory })) as AgentSession;
    await expect(kept.call(TERMINAL_IPC.deleteSession, first.id)).rejects.toThrow(/cancelled/);
    expect(onSessionsChanged).not.toHaveBeenCalled();
    const gone = setup({ onSessionsChanged });
    const second = (await gone.call(TERMINAL_IPC.createSession, { title: "b", workspace: gone.directory })) as AgentSession;
    await gone.call(TERMINAL_IPC.deleteSession, second.id);
    expect(gone.store.get(second.id)).toBeUndefined();
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);
  });

  it("keeps the session when the user declines the delete", async () => {
    const { directory, store, opened, call } = setup({ confirm: false });
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "keep",
      workspace: directory,
    })) as AgentSession;
    await call(TERMINAL_IPC.start, { token: 1, session: session.id });
    expect(await call(TERMINAL_IPC.confirmSessionRemoval, session.id)).toBe(false);
    await expect(call(TERMINAL_IPC.deleteSession, session.id)).rejects.toThrow(/cancelled/);
    expect(opened[0]!.dispose).not.toHaveBeenCalled();
    expect(store.get(session.id)).toBeDefined();
  });

  it("rejects a session id that is not a terminal session and a folder that does not exist", () => {
    const { directory, call } = setup();
    expect(() => terminalStartRequest({ token: 1, session: "gjc-session" })).toThrow(/invalid/);
    expect(() =>
      call(TERMINAL_IPC.createSession, {
        title: "x",
        workspace: path.join(directory, "missing"),
      }),
    ).toThrow(/existing folder/);
  });

  it("lists terminal sessions again after a restart", async () => {
    const { directory, call } = setup();
    const session = (await call(TERMINAL_IPC.createSession, {
      title: "다시",
      workspace: directory,
    })) as AgentSession;
    await call(TERMINAL_IPC.renameSession, session.id, "  새 이름  ");
    expect(new TerminalSessionStore(directory).list()).toEqual([
      expect.objectContaining({ id: session.id, title: "새 이름", workspace: directory }),
    ]);
  });
});

describe("terminal sessions in herdr-core", () => {
  type Opened = { request: SessionTerminalRequest; handle: TerminalHandle & Record<string, ReturnType<typeof vi.fn>> };

  function setup(options: { failOpen?: boolean } = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "terminal-hc-sessions-"));
    const store = new TerminalSessionStore(directory);
    const opened: Opened[] = [];
    const ptys: { options: LoginShellOptions; dispose: ReturnType<typeof vi.fn> }[] = [];
    const provider: SessionTerminalProvider & Record<string, ReturnType<typeof vi.fn>> = {
      open: vi.fn(async (request: SessionTerminalRequest) => {
        if (options.failOpen) throw new Error("hc connect ended: socket path too long");
        const handle = { handle: vi.fn(), detach: vi.fn(), kill: vi.fn() };
        opened.push({ request, handle });
        return handle;
      }),
      kill: vi.fn(async () => undefined),
      killAll: vi.fn(async () => 2),
    };
    const open = (sessionOptions: LoginShellOptions) => {
      const entry = { options: sessionOptions, dispose: vi.fn() };
      ptys.push(entry);
      return { handle: vi.fn(), dispose: entry.dispose } as unknown as LoginShellSession;
    };
    const ipcSecurity = {
      ...security(true),
      preauthorize: vi.fn(async () => true),
      authorizeDestructive: vi.fn(async () => undefined),
    } as unknown as IpcSecurity;
    const registration = registerTerminalIpcHandlers(ipcSecurity, { store, open, provider });
    const sender = { id: 31, isDestroyed: () => false, send: vi.fn() };
    const event = { sender } as unknown as IpcMainInvokeEvent;
    const call = (channel: string, ...args: unknown[]) => handled.get(channel)!(event, ...args);
    return { directory, store, opened, ptys, provider, registration, sender, call, ipcSecurity };
  }

  const create = async (call: (channel: string, ...args: unknown[]) => unknown, directory: string) =>
    (await call(TERMINAL_IPC.createSession, { title: "hc", workspace: directory })) as AgentSession;

  it("passes the view's color scheme to herdr-core", async () => {
    const { directory, opened, call } = setup();
    const session = await create(call, directory);
    await call(TERMINAL_IPC.start, { token: 1, session: session.id, colorScheme: "light" });
    expect(opened[0]!.request.colorScheme).toBe("light");
  });

  it("opens a session's shell in herdr-core and replays it to the next view in the window", async () => {
    const { directory, opened, call } = setup();
    const session = await create(call, directory);
    const first = (await call(TERMINAL_IPC.start, { token: 1, session: session.id, cols: 90, rows: 30 })) as TerminalSessionInfo;
    expect(first).toMatchObject({ backend: "hc" });
    expect(opened[0]!.request).toMatchObject({ cols: 90, rows: 30, restart: false });
    opened[0]!.request.onData("\x1b[3Jhistory\r\n");
    await call(TERMINAL_IPC.dispose, 1);
    expect(opened[0]!.handle.detach).not.toHaveBeenCalled();
    const again = (await call(TERMINAL_IPC.start, { token: 2, session: session.id })) as TerminalSessionInfo;
    expect(again).toMatchObject({ id: first.id, replay: "\x1b[3Jhistory\r\n", backend: "hc" });
    expect(opened).toHaveLength(1);
  });

  it("resumes a stream a closed view had paused when the next view attaches", async () => {
    const { directory, opened, sender, call } = setup();
    const session = await create(call, directory);
    const first = (await call(TERMINAL_IPC.start, { token: 1, session: session.id })) as TerminalSessionInfo;
    listened.get(TERMINAL_IPC.pause)!({ sender } as unknown as IpcMainEvent, first.id, true);
    const frames = opened[0]!.handle.handle as unknown as ReturnType<typeof vi.fn>;
    expect(frames).toHaveBeenLastCalledWith({ t: "p", paused: true });
    // a reload: the old view is gone and never says to resume
    await call(TERMINAL_IPC.dispose, 1);
    await call(TERMINAL_IPC.start, { token: 2, session: session.id, cols: 100, rows: 30 });
    const sent = frames.mock.calls.map(([frame]) => frame as { t: string; paused?: boolean });
    const resumeAt = sent.map((frame) => frame.t === "p" && frame.paused === false).lastIndexOf(true);
    expect(resumeAt).toBeGreaterThan(sent.findIndex((frame) => frame.t === "p" && frame.paused === true));
    expect(sent[sent.length - 1]).toEqual({ t: "r", c: 100, r: 30 });
  });

  it("tells a view that its shell runs on a remote machine, where a local path means nothing", async () => {
    const { directory, store, opened, call } = setup();
    const local = await create(call, directory);
    const remote = store.create({ title: "remote", workspace: "~", machineId: "mac-mini" });
    expect(await call(TERMINAL_IPC.start, { token: 1, session: local.id })).not.toHaveProperty("remote");
    const started = (await call(TERMINAL_IPC.start, { token: 2, session: remote.id })) as TerminalSessionInfo;
    expect(started).toMatchObject({ backend: "hc", remote: true });
    expect(opened[1]!.request.record).toMatchObject({ machineId: "mac-mini" });
    // a view that joins the same shell later hears it too
    await call(TERMINAL_IPC.dispose, 2);
    expect(await call(TERMINAL_IPC.start, { token: 3, session: remote.id })).toMatchObject({ id: started.id, remote: true });
    expect(await call(TERMINAL_IPC.start, { token: 4, session: local.id })).not.toHaveProperty("remote");
  });

  it("shares one herdr-core attach between two views that start at once", async () => {
    const { directory, opened, call } = setup();
    const session = await create(call, directory);
    const [left, right] = (await Promise.all([
      call(TERMINAL_IPC.start, { token: 1, session: session.id }),
      call(TERMINAL_IPC.start, { token: 2, session: session.id }),
    ])) as TerminalSessionInfo[];
    expect(left!.id).toBe(right!.id);
    expect(opened).toHaveLength(1);
  });

  it("detaches when the window closes or the app quits, and kills when the session is deleted", async () => {
    const { directory, opened, provider, registration, store, call } = setup();
    const kept = await create(call, directory);
    await call(TERMINAL_IPC.start, { token: 1, session: kept.id });
    const listeners = new Map<string, () => void>();
    registration.bindWindow({
      webContents: { id: 31, once: (event: string, callback: () => void) => listeners.set(event, callback) },
      on: (event: string, callback: () => void) => listeners.set(event, callback),
    } as never);
    listeners.get("closed")!();
    expect(opened[0]!.handle.detach).toHaveBeenCalled();
    expect(opened[0]!.handle.kill).not.toHaveBeenCalled();

    const quitting = await create(call, directory);
    await call(TERMINAL_IPC.start, { token: 2, session: quitting.id });
    registration.disposeAll();
    expect(opened[1]!.handle.detach).toHaveBeenCalled();
    expect(opened[1]!.handle.kill).not.toHaveBeenCalled();

    await call(TERMINAL_IPC.start, { token: 3, session: kept.id });
    await call(TERMINAL_IPC.deleteSession, kept.id);
    expect(opened[2]!.handle.detach).toHaveBeenCalled();
    expect(provider.kill).toHaveBeenCalledWith(expect.objectContaining({ id: kept.id }));
    expect(store.get(kept.id)).toBeUndefined();
  });

  it("ends a session's background shell on delete even when no view holds it", async () => {
    const { directory, provider, call } = setup();
    const session = await create(call, directory);
    await call(TERMINAL_IPC.deleteSession, session.id);
    expect(provider.kill).toHaveBeenCalledWith(expect.objectContaining({ id: session.id }));
  });

  it("restarts by asking herdr-core for a fresh shell after ending the old view", async () => {
    const { directory, opened, call } = setup();
    const session = await create(call, directory);
    const first = (await call(TERMINAL_IPC.start, { token: 1, session: session.id })) as TerminalSessionInfo;
    const restarted = (await call(TERMINAL_IPC.start, { token: 2, session: session.id, restart: true })) as TerminalSessionInfo;
    expect(opened[0]!.handle.kill).toHaveBeenCalled();
    expect(opened[1]!.request.restart).toBe(true);
    expect(restarted.id).not.toBe(first.id);
  });

  it("tells the view a dropped connection, and attaches again on the next start", async () => {
    const { directory, opened, sender, call } = setup();
    const session = await create(call, directory);
    const first = (await call(TERMINAL_IPC.start, { token: 1, session: session.id })) as TerminalSessionInfo;
    opened[0]!.request.onExit({ exitCode: 0, disconnected: true });
    expect(sender.send).toHaveBeenLastCalledWith(TERMINAL_IPC.exit, {
      id: first.id,
      exitCode: 0,
      signal: undefined,
      disconnected: true,
    });
    const again = (await call(TERMINAL_IPC.start, { token: 2, session: session.id })) as TerminalSessionInfo;
    expect(again.id).not.toBe(first.id);
    expect(opened).toHaveLength(2);
    expect(opened[1]!.request.restart).toBe(false);
  });

  it("falls back to an in-app shell and says why when herdr-core cannot open", async () => {
    const { directory, ptys, call } = setup({ failOpen: true });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const session = await create(call, directory);
    const started = (await call(TERMINAL_IPC.start, {
      token: 1,
      session: session.id,
      colorScheme: "light",
    })) as TerminalSessionInfo;
    expect(started.backend).toBe("pty");
    expect(started.notice).toMatch(/socket path too long/u);
    expect(ptys).toHaveLength(1);
    expect(ptys[0]!.options.cwd).toBe(directory);
    expect(ptys[0]!.options.colorScheme).toBe("light");
  });

  it("keeps the chat surface's shell an in-app pty", async () => {
    const { provider, ptys, call } = setup();
    await call(TERMINAL_IPC.start, { token: 1, cwd: "/tmp", colorScheme: "light" });
    expect(provider.open).not.toHaveBeenCalled();
    expect(ptys).toHaveLength(1);
    expect(ptys[0]!.options.colorScheme).toBe("light");
  });

  it("ends every background shell after the user confirms", async () => {
    const { provider, ipcSecurity, call } = setup();
    expect(await call(TERMINAL_IPC.killBackground)).toBe(2);
    expect(ipcSecurity.authorizeDestructive).toHaveBeenCalled();
    expect(provider.killAll).toHaveBeenCalled();
  });
});

describe("pasted images", () => {
  function setup(allowed = true) {
    const directory = path.join(mkdtempSync(path.join(tmpdir(), "terminal-paste-ipc-")), "paste");
    registerTerminalIpcHandlers(security(allowed), { pasteImageDirectory: directory });
    const event = { sender: { id: 51, isDestroyed: () => false, send: vi.fn() } } as unknown as IpcMainInvokeEvent;
    const call = (...args: unknown[]) => handled.get(TERMINAL_IPC.savePastedImage)!(event, ...args);
    return { directory, call };
  }

  it("saves an image the renderer sends and answers with its path", async () => {
    const { directory, call } = setup();
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5]);
    const saved = (await call("image/png", bytes.buffer)) as string;
    expect(path.dirname(saved)).toBe(directory);
    expect(path.extname(saved)).toBe(".png");
    expect(new Uint8Array(readFileSync(saved))).toEqual(bytes);
  });

  it("refuses a type, data or size it does not take", async () => {
    const { call } = setup();
    await expect(call("image/svg+xml", new ArrayBuffer(4))).rejects.toThrow(/type/u);
    await expect(call("image/png", "not bytes")).rejects.toThrow(/invalid/u);
    await expect(call("image/png", new ArrayBuffer(25 * 1024 * 1024 + 1))).rejects.toThrow(/too large/u);
  });

  it("answers an unauthorized sender with nothing written", () => {
    const { call } = setup(false);
    expect(() => call("image/png", new ArrayBuffer(4))).toThrow("Unauthorized IPC sender");
  });

  it("takes its handler away with the others", () => {
    const registration = registerTerminalIpcHandlers(security(true));
    expect(handled.has(TERMINAL_IPC.savePastedImage)).toBe(true);
    registration.unregister();
    expect(handled.has(TERMINAL_IPC.savePastedImage)).toBe(false);
  });
});

describe("terminal agent sessions", () => {
  function setup(options: { failOpen?: boolean } = {}) {
    const directory = mkdtempSync(path.join(tmpdir(), "terminal-agent-sessions-"));
    const store = new TerminalSessionStore(directory);
    const ptys: LoginShellOptions[] = [];
    const provider = {
      open: vi.fn(async () => {
        if (options.failOpen) throw new Error("Claude Code: 설치되어 있지 않습니다");
        return { handle: vi.fn(), detach: vi.fn(), kill: vi.fn() };
      }),
      kill: vi.fn(async () => undefined),
      killAll: vi.fn(async () => 0),
    };
    const agents = {
      listSessions: vi.fn(() => store.list().map((record) => ({ id: record.id, agentKind: record.agentKind }) as unknown as AgentSession)),
      createTerminalSession: vi.fn(async (input: { title: string; workspace: string; agentKind?: string }) => {
        const record = store.create(input as never);
        return { id: record.id, agentKind: record.agentKind } as unknown as AgentSession;
      }),
      listAgents: vi.fn(async () => [{ id: "claude" as const, name: "Claude Code", installed: true, binary: "/bin/claude" }]),
      forget: vi.fn(),
    };
    const ipcSecurity = {
      ...security(true),
      preauthorize: vi.fn(async () => true),
      authorizeDestructive: vi.fn(async () => undefined),
    } as unknown as IpcSecurity;
    registerTerminalIpcHandlers(ipcSecurity, {
      store,
      provider,
      agents,
      open: (sessionOptions) => {
        ptys.push(sessionOptions);
        return { handle: vi.fn(), dispose: vi.fn() } as unknown as LoginShellSession;
      },
    });
    const event = { sender: { id: 41, isDestroyed: () => false, send: vi.fn() } } as unknown as IpcMainInvokeEvent;
    const call = (channel: string, ...args: unknown[]) => handled.get(channel)!(event, ...args);
    return { directory, store, agents, provider, ptys, call };
  }

  it("creates an agent session through the agents' owner, with checked launch options", async () => {
    const { directory, agents, call } = setup();
    await call(TERMINAL_IPC.createSession, { title: "c", workspace: directory, agentKind: "claude", launch: { model: "haiku" } });
    expect(agents.createTerminalSession).toHaveBeenCalledWith({ title: "c", workspace: directory, agentKind: "claude", launch: { model: "haiku" } });
    expect(() => call(TERMINAL_IPC.createSession, { title: "c", workspace: directory, agentKind: "gjc" })).toThrow(/invalid/u);
    expect(() => call(TERMINAL_IPC.createSession, { title: "c", workspace: directory, agentKind: "omp", launch: { effort: "max" } })).toThrow(/does not take/u);
    // an older client's `launch: "shell"` still makes a shell
    await call(TERMINAL_IPC.createSession, { title: "s", workspace: directory, launch: "shell" });
    expect(agents.createTerminalSession).toHaveBeenLastCalledWith({ title: "s", workspace: directory, agentKind: "shell" });
  });

  it("lists sessions and agents from the agents' owner, and forgets a deleted session", async () => {
    const { directory, agents, call } = setup();
    const created = (await call(TERMINAL_IPC.createSession, { title: "s", workspace: directory })) as AgentSession;
    expect(await call(TERMINAL_IPC.listSessions)).toEqual([{ id: created.id, agentKind: "shell" }]);
    expect(await call(TERMINAL_IPC.listAgents)).toEqual([{ id: "claude", name: "Claude Code", installed: true, binary: "/bin/claude" }]);
    await call(TERMINAL_IPC.deleteSession, created.id);
    expect(agents.forget).toHaveBeenCalledWith(created.id);
  });

  it("shows why an agent session could not start instead of opening a shell in its place", async () => {
    const { directory, ptys, call } = setup({ failOpen: true });
    const created = (await call(TERMINAL_IPC.createSession, { title: "c", workspace: directory, agentKind: "claude" })) as AgentSession;
    await expect(call(TERMINAL_IPC.start, { token: 1, session: created.id })).rejects.toThrow("Claude Code: 설치되어 있지 않습니다");
    expect(ptys).toHaveLength(0);
  });

  it("offers only the shell without the agents' owner, and refuses agent sessions there", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "terminal-agent-sessions-"));
    registerTerminalIpcHandlers(security(true), { store: new TerminalSessionStore(directory) });
    const event = { sender: { id: 42, isDestroyed: () => false, send: vi.fn() } } as unknown as IpcMainInvokeEvent;
    expect(await handled.get(TERMINAL_IPC.listAgents)!(event)).toEqual([{ id: "shell", name: "Shell", installed: true }]);
    expect(() => handled.get(TERMINAL_IPC.createSession)!(event, { title: "c", workspace: directory, agentKind: "claude" })).toThrow(/herdr-core/u);
  });
});

describe("terminal session creation in a worktree", () => {
  function setup(agents = true) {
    const directory = mkdtempSync(path.join(tmpdir(), "terminal-wt-create-"));
    const store = new TerminalSessionStore(directory);
    const createTerminalSession = vi.fn(async (input: { title: string; workspace: string }) => ({ id: "terminal-1", title: input.title, workspace: input.workspace }) as unknown as AgentSession);
    const registration = registerTerminalIpcHandlers(security(true), {
      store,
      ...(agents
        ? { agents: { listSessions: () => [], createTerminalSession, listAgents: async () => [], forget: () => undefined } }
        : {}),
    });
    const event = { sender: { id: 41, isDestroyed: () => false, send: vi.fn() } } as unknown as IpcMainInvokeEvent;
    const call = (...args: unknown[]) => handled.get(TERMINAL_IPC.createSession)!(event, ...args);
    return { directory, store, createTerminalSession, registration, call };
  }

  it("hands the controller the isolation and the branch it asked for", async () => {
    const { directory, createTerminalSession, call } = setup();
    await call({ title: "a", workspace: directory, agentKind: "claude", isolation: "worktree", worktreeBranch: "peacock/a-1" });
    expect(createTerminalSession).toHaveBeenLastCalledWith({
      title: "a",
      workspace: directory,
      agentKind: "claude",
      isolation: "worktree",
      worktreeBranch: "peacock/a-1",
    });
    await call({ title: "b", workspace: directory, agentKind: "codex", isolation: "worktree" });
    expect(createTerminalSession.mock.lastCall![0]).toEqual({ title: "b", workspace: directory, agentKind: "codex", isolation: "worktree" });
  });

  it("asks nothing of the folder for a session that runs in it as it is", async () => {
    const { directory, createTerminalSession, call } = setup();
    await call({ title: "a", workspace: directory, agentKind: "claude", isolation: "workspace", worktreeBranch: "ignored" });
    await call({ title: "b", workspace: directory, agentKind: "claude" });
    expect(createTerminalSession.mock.calls.map(([input]) => input)).toEqual([
      { title: "a", workspace: directory, agentKind: "claude" },
      { title: "b", workspace: directory, agentKind: "claude" },
    ]);
  });

  it("refuses an isolation or a branch it does not know, and a branch that must exist", () => {
    const { directory, createTerminalSession, call } = setup();
    expect(() => call({ title: "a", workspace: directory, isolation: "sandbox" })).toThrow("workspace or worktree");
    expect(() => call({ title: "a", workspace: directory, isolation: "worktree", worktreeBranch: "-rf" })).toThrow("branch is invalid");
    expect(() => call({ title: "a", workspace: directory, isolation: "worktree", worktreeBranch: "x", worktreeBranchExisting: true })).toThrow("Only GJC");
    expect(createTerminalSession).not.toHaveBeenCalled();
  });

  it("makes no worktree session without herdr-core, and no session at all", async () => {
    const { directory, store, call } = setup(false);
    expect(() => call({ title: "a", workspace: directory, isolation: "worktree" })).toThrow("herdr-core");
    expect(store.list()).toEqual([]);
    // a shell in the folder as it is still opens
    expect(call({ title: "a", workspace: directory })).toMatchObject({ runtime: "herdr" });
  });
});

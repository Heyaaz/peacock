import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentConfigOption, AgentSession } from "../../shared/agent-contract.js";
import type { RemoteOperationsHost } from "./operations.js";
import {
  REMOTE_ACTIVE_SESSION_LIMIT,
  RemoteCreationLimiter,
  allowedSessionRoots,
  createRemoteSession,
  remoteConfigChange,
  remoteCreateSessionInput,
  remoteRenameTitle,
  remoteSessionTitle,
} from "./session-control.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A scratch folder with a project, a sibling whose name starts the same, and a secret outside both. */
function scratch() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-session-control-")));
  directories.push(base);
  const project = path.join(base, "proj");
  const sibling = path.join(base, "proj-secret");
  const outside = path.join(base, "outside");
  for (const folder of [project, path.join(project, "src"), sibling, outside]) mkdirSync(folder, { recursive: true });
  return { base, project, sibling, outside };
}

function row(id: string, workspace: string, overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    title: id,
    subtitle: "",
    workspace,
    runtime: "gjc",
    status: "idle",
    updatedAt: "now",
    pinned: false,
    unread: false,
    accent: "#fff",
    ownership: "gajae",
    attachment: "attached",
    ...overrides,
  };
}

function host(sessions: AgentSession[], hidden: string[] = []) {
  return {
    listSessions: vi.fn(async () => sessions),
    hiddenFromRemote: (sessionId: string) => hidden.includes(sessionId),
    createSession: vi.fn(async (input) => row("created", input.workspace)),
  } as unknown as RemoteOperationsHost & { createSession: ReturnType<typeof vi.fn> };
}

describe("a title a phone sets", () => {
  it("keeps it on one line, without characters that hide or reorder it", () => {
    expect(remoteSessionTitle("  first\nsecond\tthird  ")).toBe("first second third");
    expect(remoteSessionTitle("safe\u202egnp.exe")).toBe("safe gnp.exe");
    expect(remoteSessionTitle("bell\u0007 and\u0000 nul")).toBe("bell and nul");
  });

  it("cuts a long title by characters, not bytes", () => {
    const long = "가".repeat(200);
    expect(Array.from(remoteSessionTitle(long)!)).toHaveLength(120);
    expect(remoteSessionTitle("🦚".repeat(130))).toBe("🦚".repeat(120));
  });

  it("refuses a rename that leaves nothing, and anything that is not text", () => {
    expect(remoteSessionTitle(" \n\u200e ")).toBeUndefined();
    expect(() => remoteRenameTitle({ title: "\n" })).toThrow(/required/u);
    expect(() => remoteRenameTitle({ title: 42 })).toThrow(/text/u);
    expect(() => remoteRenameTitle(undefined)).toThrow(/required/u);
    expect(remoteRenameTitle({ title: " 새 이름 " })).toBe("새 이름");
  });
});

describe("the folders a phone may start a session in", () => {
  it("lists the real project roots of the sessions a phone can see, once each", async () => {
    const { base, project, outside } = scratch();
    const link = path.join(base, "link-to-proj");
    symlinkSync(project, link);
    const roots = await allowedSessionRoots(
      host(
        [
          row("a", project),
          row("b", link),
          row("worktree", path.join(base, "wt"), {
            worktree: { managed: true, sourceWorkspace: project } as AgentSession["worktree"],
          }),
          row("shell", outside, { runtime: "herdr", agentKind: "shell" }),
          row("remote", outside, { machineId: "m-1" }),
          row("gone", path.join(base, "missing")),
          row("relative", "relative/path"),
        ],
        ["shell"],
      ),
    );
    expect(roots).toEqual([{ root: project, name: "proj" }]);
  });

  it("offers the repository's root for a session that works in a folder inside it", async () => {
    const { project } = scratch();
    const projectRoot = vi.fn(async (workspace: string) => (workspace.startsWith(project) ? project : workspace));
    const roots = await allowedSessionRoots(host([row("a", path.join(project, "src"))]), projectRoot);
    expect(roots).toEqual([{ root: project, name: "proj" }]);
    expect(projectRoot).toHaveBeenCalledWith(path.join(project, "src"));
  });

  it("never offers a folder that holds a person's whole life", async () => {
    const roots = await allowedSessionRoots(host([row("home", homedir()), row("root", "/")]));
    expect(roots).toEqual([]);
  });
});

describe("a new session's input, rebuilt from a phone's request", () => {
  async function input(body: Record<string, unknown>, workspaceOf = (paths: ReturnType<typeof scratch>) => paths.project) {
    const paths = scratch();
    const roots = [{ root: paths.project, name: "proj" }];
    return { paths, run: () => remoteCreateSessionInput({ input: { workspace: workspaceOf(paths), ...body } }, roots) };
  }

  it("keeps only the title, folder, runtime, agent and GJC model profile", async () => {
    const { paths, run } = await input({
      title: "모바일\n세션",
      runtime: "gjc",
      modelPreset: "codex-medium",
      isolation: "worktree",
      worktreeBranch: "main",
      worktreePull: { remote: "origin", number: 1 },
      workLink: { kind: "issue" },
      launch: { model: "opus", permissionMode: "bypassPermissions" },
      surface: "terminal",
    });
    expect(await run()).toEqual({
      runtime: "gjc",
      workspace: paths.project,
      isolation: "workspace",
      title: "모바일 세션",
      modelPreset: "codex-medium",
    });
  });

  it("refuses a shell, whatever the request calls it", async () => {
    for (const body of [
      { runtime: "herdr" },
      { runtime: "herdr", agentKind: "shell" },
      { runtime: "terminal", agentKind: "claude" },
      { runtime: "hermes" },
      { runtime: "gjc", agentKind: "shell" },
      { runtime: "gjc", agentKind: "claude" },
      { runtime: "omp-rpc", agentKind: "claude" },
      { runtime: "herdr", agentKind: "gjc" },
      { runtime: "herdr", agentKind: "nope" },
    ]) {
      const { run } = await input(body);
      await expect(run(), JSON.stringify(body)).rejects.toThrow(/cannot be started|invalid/u);
    }
  });

  it("starts a named agent, and the one agent of a chat runtime when none is named", async () => {
    const herdr = await input({ runtime: "herdr", agentKind: "claude", modelPreset: "ignored" });
    expect(await herdr.run()).toEqual({ runtime: "herdr", workspace: herdr.paths.project, isolation: "workspace", agentKind: "claude" });
    const omp = await input({ runtime: "omp-rpc" });
    expect(await omp.run()).toMatchObject({ runtime: "omp-rpc", agentKind: "omp" });
  });

  it("accepts the root itself only: not a folder inside it, a sibling, a link out, or a relative path", async () => {
    const refused: Array<(paths: ReturnType<typeof scratch>) => string> = [
      (paths) => path.join(paths.project, "src"),
      (paths) => paths.sibling,
      (paths) => `${paths.project}/../outside`,
      () => "proj",
      (paths) => {
        const link = path.join(paths.project, "escape");
        symlinkSync(paths.outside, link);
        return link;
      },
      (paths) => path.join(paths.base, "missing"),
    ];
    for (const workspaceOf of refused) {
      const { run } = await input({ runtime: "gjc" }, workspaceOf);
      await expect(run()).rejects.toThrow(/project folders the host offers/u);
    }
  });

  it("starts a session reached through a link to the root in the root itself", async () => {
    const { paths, run } = await input({}, (scratchPaths) => {
      const link = path.join(scratchPaths.base, "alias");
      symlinkSync(scratchPaths.project, link);
      return link;
    });
    expect((await run()).workspace).toBe(paths.project);
  });

  it("refuses a model profile that is not a profile name", async () => {
    const { run } = await input({ modelPreset: "bad preset; rm -rf" });
    await expect(run()).rejects.toThrow(/Model profile/u);
  });
});

describe("starting a session a phone asked for", () => {
  it("refuses while too many sessions are working, before asking the host", async () => {
    const { project } = scratch();
    const busy = Array.from({ length: REMOTE_ACTIVE_SESSION_LIMIT }, (_, index) =>
      row(`busy-${index}`, project, { status: index % 2 ? "running" : "waiting" }),
    );
    const fake = host(busy);
    await expect(createRemoteSession(fake, { input: { workspace: project } })).rejects.toThrow(/Too many sessions/u);
    expect(fake.createSession).not.toHaveBeenCalled();
  });

  it("does not count shells and idle sessions as working", async () => {
    const { project } = scratch();
    const rows = [
      ...Array.from({ length: REMOTE_ACTIVE_SESSION_LIMIT }, (_, index) => row(`idle-${index}`, project)),
      row("shell", project, { status: "running", runtime: "herdr", agentKind: "shell" }),
    ];
    const fake = host(rows, ["shell"]);
    const created = await createRemoteSession(fake, { input: { workspace: project, runtime: "herdr", agentKind: "claude" } });
    expect(created.id).toBe("created");
    expect(fake.createSession).toHaveBeenCalledExactlyOnceWith({
      runtime: "herdr",
      workspace: project,
      isolation: "workspace",
      agentKind: "claude",
    });
  });

  it("gives back no row for a session the host keeps off remote devices", async () => {
    const { project } = scratch();
    const fake = host([row("a", project)], ["created"]);
    await expect(createRemoteSession(fake, { input: { workspace: project } })).rejects.toThrow(/not available/u);
  });
});

describe("a model or effort change", () => {
  const options: AgentConfigOption[] = [
    { id: "model", name: "모델", category: "model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] },
    { id: "thinking", name: "생각", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "low" }, { value: "high", name: "high" }] },
    { id: "mode", name: "모드", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "ask" }, { value: "yolo", name: "yolo" }] },
    { id: "model-as-mode", name: "x", category: "mode", type: "select", currentValue: "a", options: [{ value: "a", name: "a" }] },
    { id: "fast", name: "fast", type: "boolean", currentValue: false },
  ];

  it("passes a model or effort the host offered", () => {
    expect(remoteConfigChange({ configId: "model", value: "b" }, options)).toEqual({ configId: "model", value: "b" });
    expect(remoteConfigChange({ configId: "thinking", value: "high" }, options)).toEqual({ configId: "thinking", value: "high" });
  });

  it("refuses a mode, a switch, a setting it never offered, and a value outside the list", () => {
    expect(() => remoteConfigChange({ configId: "mode", value: "yolo" }, options)).toThrow(/Only the model and effort/u);
    expect(() => remoteConfigChange({ configId: "model-as-mode", value: "a" }, options)).toThrow(/Only the model and effort/u);
    expect(() => remoteConfigChange({ configId: "fast", value: "true" }, options)).toThrow(/Only the model and effort/u);
    expect(() => remoteConfigChange({ configId: "permissionMode", value: "yolo" }, options)).toThrow(/Only the model and effort/u);
    expect(() => remoteConfigChange({ configId: "model", value: "c" }, options)).toThrow(/did not offer/u);
    expect(() => remoteConfigChange({ configId: "model", value: "" }, options)).toThrow(/required/u);
  });

  it("refuses any change before the host offered settings for the session", () => {
    expect(() => remoteConfigChange({ configId: "model", value: "a" }, undefined)).toThrow(/not offered/u);
    expect(() => remoteConfigChange({ configId: "model", value: "a" }, [])).toThrow(/not offered/u);
  });
});

describe("how many sessions one device starts", () => {
  it("allows five a minute per device, and more once the minute has passed", () => {
    let now = 0;
    const limiter = new RemoteCreationLimiter(undefined, undefined, () => now);
    for (let index = 0; index < 5; index += 1) expect(limiter.book("phone")).toBe(true);
    expect(limiter.book("phone")).toBe(false);
    expect(limiter.book("tablet")).toBe(true);
    now = 59_999;
    expect(limiter.book("phone")).toBe(false);
    now = 60_000;
    expect(limiter.book("phone")).toBe(true);
  });
});

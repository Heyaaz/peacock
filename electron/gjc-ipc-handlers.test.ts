import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GjcSdkController } from "./gjc-sdk-controller.js";
import type { FileAttachment, TranscriptPage } from "../shared/agent-contract.js";
import type { IpcSecurity } from "./ipc-security.js";
import { GJC_IPC } from "../shared/gjc-ipc.js";
import { AttachmentStore } from "./attachment-store.js";
import {
  messageInput,
  registerGjcIpcHandlers,
  withResolvedMessageInput,
} from "./gjc-ipc-handlers.js";
import { createSessionInput } from "./gjc-input-validation.js";
import { resolveWorkspaceFile } from "./workspace-files.js";

const handled = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handled.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      handled.delete(channel);
    },
  },
}));

const roots: string[] = [];

async function nativeFile() {
  const root = await mkdtemp(path.join(tmpdir(), "gajae-attachment-ipc-"));
  roots.push(root);
  const file = path.join(root, "note.txt");
  await writeFile(file, "hello");
  const info = await stat(file);
  return {
    file,
    metadata: {
      name: "note.txt",
      mimeType: "text/plain",
      size: info.size,
      mtimeMs: info.mtimeMs,
    },
  };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("ending a workflow", () => {
  function setup(confirmation: "allow" | "deny" = "allow") {
    const endWorkflow = vi.fn().mockResolvedValue({ enabled: false, completed: 0, total: 0 });
    const confirm = vi.fn().mockImplementation(async () => {
      if (confirmation === "deny") throw new Error("Operation cancelled");
    });
    registerGjcIpcHandlers(
      { endWorkflow } as unknown as GjcSdkController,
      new AttachmentStore(),
      {
        guarded: vi.fn((handler: (...args: unknown[]) => unknown) => async (...args: unknown[]) => handler(...args)),
        owner: vi.fn(),
        authorizeDestructive: confirm,
      } as unknown as IpcSecurity,
    );
    return { endWorkflow, confirm };
  }
  const event = { sender: { id: 7 } };

  it("asks first, naming the workflow, and then ends it", async () => {
    const { endWorkflow, confirm } = setup();
    await handled.get(GJC_IPC.endWorkflow)!(event, "session-a", "deep-interview");
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      event,
      expect.objectContaining({ message: "deep-interview 워크플로를 끝낼까요?", danger: true }),
    );
    expect(endWorkflow).toHaveBeenCalledExactlyOnceWith("session-a", "deep-interview");
  });

  it("ends nothing when the user declines", async () => {
    const { endWorkflow } = setup("deny");
    await expect(
      handled.get(GJC_IPC.endWorkflow)!(event, "session-a", "ralplan"),
    ).rejects.toThrow("Operation cancelled");
    expect(endWorkflow).not.toHaveBeenCalled();
  });

  it("rejects a skill GJC cannot clear before it asks", async () => {
    const { endWorkflow, confirm } = setup();
    await expect(
      handled.get(GJC_IPC.endWorkflow)!(event, "session-a", "rm -rf"),
    ).rejects.toThrow("Workflow skill is invalid");
    expect(confirm).not.toHaveBeenCalled();
    expect(endWorkflow).not.toHaveBeenCalled();
  });
});

describe("destructive message policy", () => {
  function setup(confirmation: "allow" | "deny" = "allow") {
    const send = vi.fn().mockResolvedValue("prompt");
    const confirm = vi
      .fn()
      .mockImplementation(async () => {
        if (confirmation === "deny") throw new Error("cancelled");
      });
    const guarded = vi.fn(
      (handler: (...args: unknown[]) => unknown) =>
        async (...args: unknown[]) => handler(...args),
    );
    registerGjcIpcHandlers(
      { sendMessage: send } as unknown as GjcSdkController,
      new AttachmentStore(),
      {
        guarded,
        owner: vi.fn(),
        authorizeDestructive: confirm,
      } as unknown as IpcSecurity,
    );
    return { send, confirm };
  }

  it("confirms the slash form of deletion before sending it", async () => {
    const { send, confirm } = setup();
    const event = { sender: { id: 7 } };
    await handled.get(GJC_IPC.sendMessage)!(event, "session-a", {
      text: "/session delete",
      images: [],
      files: [],
    });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      event,
      expect.objectContaining({ message: "세션을 삭제할까요?", danger: true }),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "session-a",
      { text: "/session delete", images: [], files: [] },
      { allowDestructive: true },
    );
  });

  it("asks the matching question for compact and goal termination", async () => {
    const { send, confirm } = setup();
    const event = { sender: { id: 7 } };
    for (const [text, message] of [
      ["/compact", "이 세션을 압축할까요? 대화 기록이 다시 작성됩니다."],
      ["/goal complete", "이 목표를 완료로 표시할까요?"],
      ["/goal drop", "이 목표를 삭제할까요?"],
    ] as const) {
      await handled.get(GJC_IPC.sendMessage)!(event, "session-a", {
        text,
        images: [],
        files: [],
      });
      expect(confirm).toHaveBeenLastCalledWith(event, expect.objectContaining({ message }));
      expect(send).toHaveBeenLastCalledWith(
        "session-a",
        { text, images: [], files: [] },
        { allowDestructive: true },
      );
    }
  });

  it("does not send a destructive command whose confirmation was refused", async () => {
    const { send, confirm } = setup("deny");
    await expect(
      handled.get(GJC_IPC.sendMessage)!({ sender: { id: 7 } }, "session-a", {
        text: "/session delete",
        images: [],
        files: [],
      }),
    ).rejects.toThrow("cancelled");
    expect(confirm).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not ask for ordinary prompts", async () => {
    const { send, confirm } = setup();
    await handled.get(GJC_IPC.sendMessage)!({ sender: { id: 7 } }, "session-a", {
      text: "/session info",
      images: [],
      files: [],
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "session-a",
      { text: "/session info", images: [], files: [] },
      { allowDestructive: false },
    );
  });
});

describe("attachment IPC validation", () => {
  it("rejects renderer-selected native paths", () => {
    expect(() =>
      messageInput({
        text: "read",
        images: [],
        files: [
          {
            id: "file-1",
            name: "note.txt",
            mimeType: "text/plain",
            size: 5,
            token: "a".repeat(43),
            path: "/tmp/note.txt",
          },
        ],
      }),
    ).toThrow("Invalid file attachment");
  });

  it("accepts safe Unicode attachment names", () => {
    expect(
      messageInput({
        text: "검토",
        images: [],
        files: [
          {
            id: "file-1",
            name: "스크린샷 메모.md",
            mimeType: "text/markdown",
            size: 5,
            token: "a".repeat(43),
          },
        ],
      }).files[0]?.name,
    ).toBe("스크린샷 메모.md");
  });

  it("resolves a same-sender capability and retains it for delivery retry", async () => {
    const { file, metadata } = await nativeFile();
    const store = new AttachmentStore();
    store.activateSender(7);
    const capability = await store.issue(7, "file", file, metadata);
    const operation = vi.fn().mockResolvedValue("sent");

    await expect(
      withResolvedMessageInput(
        store,
        7,
        {
          text: "read",
          images: [],
          files: [
            {
              id: "file-1",
              name: metadata.name,
              mimeType: metadata.mimeType,
              size: metadata.size,
              token: capability.token,
            },
          ],
        },
        operation,
      ),
    ).resolves.toBe("sent");
    expect(operation).toHaveBeenCalledWith({
      text: "read",
      images: [],
      files: [
        {
          id: "file-1",
          name: metadata.name,
          mimeType: metadata.mimeType,
          size: metadata.size,
          nativePath: await realpath(file),
        },
      ],
    });
    await expect(store.acquire(7, [capability.token])).resolves.toEqual([
      expect.objectContaining({ token: capability.token, nativePath: await realpath(file) }),
    ]);
  });

  it("releases a capability after a failed send and rejects another sender", async () => {
    const { file, metadata } = await nativeFile();
    const store = new AttachmentStore();
    store.activateSender(7);
    store.activateSender(8);
    const capability = await store.issue(7, "file", file, metadata);
    const input = {
      text: "read",
      images: [],
      files: [
        {
          id: "file-1",
          name: metadata.name,
          mimeType: metadata.mimeType,
          size: metadata.size,
          token: capability.token,
        },
      ],
    };

    await expect(
      withResolvedMessageInput(store, 8, input, vi.fn()),
    ).rejects.toThrow("Attachment is unavailable");
    await expect(
      withResolvedMessageInput(store, 7, input, async () => {
        throw new Error(`send failed for ${await realpath(file)}`);
      }),
    ).rejects.toThrow("send failed for note.txt");
    await expect(
      withResolvedMessageInput(store, 7, input, async () => {
        throw new Error(`send failed for ${await realpath(file)}`);
      }),
    ).rejects.not.toThrow(await realpath(file));
    await expect(
      withResolvedMessageInput(store, 7, input, async () => "retried"),
    ).resolves.toBe("retried");
  });

  it("rejects metadata swaps without consuming the capability", async () => {
    const { file, metadata } = await nativeFile();
    const store = new AttachmentStore();
    store.activateSender(7);
    const capability = await store.issue(7, "file", file, metadata);
    const forged = {
      text: "read",
      images: [],
      files: [
        {
          id: "file-1",
          name: "other.txt",
          mimeType: metadata.mimeType,
          size: metadata.size,
          token: capability.token,
        },
      ],
    };

    await expect(
      withResolvedMessageInput(store, 7, forged, vi.fn()),
    ).rejects.toThrow("Attachment metadata mismatch");
    expect(await store.acquire(7, [capability.token])).toHaveLength(1);
  });

  it("counts token-backed image bytes toward the message limit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "gajae-image-limit-"));
    roots.push(root);
    const file = path.join(root, "large.png");
    await writeFile(file, Buffer.alloc(9 * 1024 * 1024));
    const info = await stat(file);
    const metadata = {
      name: "large.png",
      mimeType: "image/png",
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
    const store = new AttachmentStore();
    store.activateSender(7);
    const capabilities = await Promise.all(
      Array.from({ length: 6 }, () => store.issue(7, "image", file, metadata)),
    );
    const operation = vi.fn();

    await expect(
      withResolvedMessageInput(
        store,
        7,
        {
          text: "inspect",
          files: [],
          images: capabilities.map((capability, index) => ({
            id: `image-${index}`,
            name: metadata.name,
            mimeType: metadata.mimeType,
            token: capability.token,
            data: "",
          })),
        },
        operation,
      ),
    ).rejects.toThrow("Attachment size limit exceeded");
    expect(operation).not.toHaveBeenCalled();
  });
});

describe("transcript page IPC", () => {
  const page: TranscriptPage = {
    items: [],
    hasMoreBefore: true,
    hasMoreAfter: false,
    firstId: "first",
    lastId: "last",
    requests: [],
  };

  function setup() {
    const getTranscriptPage = vi.fn().mockResolvedValue(page);
    const guarded = vi.fn(
      (handler: (...args: unknown[]) => unknown) =>
        async (...args: unknown[]) => handler(...args),
    );
    registerGjcIpcHandlers(
      { getTranscriptPage } as unknown as GjcSdkController,
      new AttachmentStore(),
      { guarded } as unknown as IpcSecurity,
    );
    return getTranscriptPage;
  }

  it("passes initial, before, and around requests through and returns the controller page", async () => {
    const getTranscriptPage = setup();
    const handler = handled.get(GJC_IPC.getTranscriptPage)!;

    await expect(handler({}, "session-a")).resolves.toBe(page);
    await expect(handler({}, "session-a", { beforeId: "message-before" })).resolves.toBe(page);
    await expect(handler({}, "session-a", { aroundId: "message-around" })).resolves.toBe(page);

    expect(getTranscriptPage.mock.calls).toEqual([
      ["session-a", undefined],
      ["session-a", { beforeId: "message-before" }],
      ["session-a", { aroundId: "message-around" }],
    ]);
  });

  it("rejects invalid request types, unknown fields, and conflicting cursors before the controller", async () => {
    const getTranscriptPage = setup();
    const handler = handled.get(GJC_IPC.getTranscriptPage)!;
    const invalidRequests: unknown[] = [
      null,
      [],
      "before",
      1,
      { beforeId: "" },
      { beforeId: "x".repeat(513) },
      { afterId: "message-after" },
      { beforeId: "message-before", aroundId: "message-around" },
    ];

    for (const request of invalidRequests)
      await expect(handler({}, "session-a", request)).rejects.toThrow();
    expect(getTranscriptPage).not.toHaveBeenCalled();
  });
});

describe("Models dialog IPC", () => {
  const snapshot = { models: [], roles: [], providers: [], presets: [], activePreset: null, compaction: { modelThresholds: {} }, thinkingLevels: [] };

  function setup(controller: Record<string, unknown> = {}) {
    const get = vi.fn().mockResolvedValue(snapshot);
    const update = vi.fn().mockResolvedValue(snapshot);
    const guarded = vi.fn((handler: (...args: unknown[]) => unknown) => async (...args: unknown[]) => handler(...args));
    registerGjcIpcHandlers(
      { getModelSettings: get, updateModelSettings: update, ...controller } as unknown as GjcSdkController,
      new AttachmentStore(),
      { guarded } as unknown as IpcSecurity,
    );
    return { get, update, guarded };
  }

  it("reads the dialog for a session id", async () => {
    const { get } = setup();
    await expect(handled.get(GJC_IPC.getModelSettings)!({}, "omp-a")).resolves.toBe(snapshot);
    expect(get).toHaveBeenCalledExactlyOnceWith("omp-a");
    await expect(handled.get(GJC_IPC.getModelSettings)!({}, "")).rejects.toThrow("Session ID");
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("passes each kind of change on as it was checked, and answers the snapshot", async () => {
    const { update } = setup();
    const changes = [
      { type: "role", role: "slow", model: "opencodex/gpt-6.3-astra", thinking: "high" },
      { type: "role", role: "plan", model: null },
      { type: "role", role: "web", model: "web/parallel", thinking: null },
      { type: "fallbacks", role: "default", chain: ["opencodex/xai/grok-4.7"] },
      { type: "cycle", order: ["smol", "default", "slow"] },
      { type: "compaction", model: "amazon-bedrock/anthropic.claude-3-5-haiku-20241022-v1:0", tokens: 120000 },
      { type: "compaction", model: "opencodex/xai/grok-4.7", tokens: null },
      { type: "save-preset", name: "mine" },
      { type: "apply-preset", name: "gpt" },
    ];
    for (const change of changes) await expect(handled.get(GJC_IPC.updateModelSettings)!({}, "omp-a", change)).resolves.toBe(snapshot);
    expect(update.mock.calls.map((call) => call[1])).toEqual(changes);
    expect(update.mock.calls.every((call) => call[0] === "omp-a")).toBe(true);
  });

  it("refuses a change of the wrong shape before the controller sees it", async () => {
    const { update } = setup();
    const refused = [
      undefined,
      null,
      "role",
      [],
      {},
      { type: "reset-everything" },
      { type: "role", role: "slow" },
      { type: "role", role: "slow", model: "" },
      { type: "role", role: "slow", model: 3 },
      { type: "role", role: "../slow", model: "a/b" },
      { type: "role", role: "slow", model: "a/b", thinking: "Very High!" },
      { type: "role", role: "slow", model: "a/b", extra: true },
      { type: "role", role: "slow", model: "a/b\nrm -rf" },
      { type: "fallbacks", role: "default", chain: "a/b" },
      { type: "fallbacks", role: "default", chain: [3] },
      { type: "fallbacks", role: "default", chain: Array.from({ length: 17 }, () => "a/b") },
      { type: "cycle", order: "default" },
      { type: "cycle", order: ["bad role"] },
      { type: "compaction", model: "a/b", tokens: 0 },
      { type: "compaction", model: "a/b", tokens: 1.5 },
      { type: "compaction", model: "a/b", tokens: "9000" },
      { type: "compaction", model: "a/b" },
      { type: "save-preset", name: "has space" },
      { type: "save-preset", name: "1st" },
      { type: "apply-preset", name: "" },
      { type: "apply-preset", name: "gpt", role: "default" },
    ];
    for (const change of refused) await expect(handled.get(GJC_IPC.updateModelSettings)!({}, "omp-a", change), JSON.stringify(change)).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
    await expect(handled.get(GJC_IPC.updateModelSettings)!({}, "", { type: "cycle", order: [] })).rejects.toThrow("Session ID");
  });

  it("refuses a runtime that has no model settings, naming the call", async () => {
    setup({ getModelSettings: undefined, updateModelSettings: undefined });
    await expect(handled.get(GJC_IPC.getModelSettings)!({}, "gjc-a")).rejects.toThrow("getModelSettings");
    await expect(handled.get(GJC_IPC.updateModelSettings)!({}, "gjc-a", { type: "cycle", order: [] })).rejects.toThrow("updateModelSettings");
  });

  it("keeps sender authorization on both handlers", async () => {
    const get = vi.fn();
    const update = vi.fn();
    const guarded = vi.fn(() => async () => {
      throw new Error("Untrusted sender");
    });
    registerGjcIpcHandlers({ getModelSettings: get, updateModelSettings: update } as unknown as GjcSdkController, new AttachmentStore(), { guarded } as unknown as IpcSecurity);
    await expect(handled.get(GJC_IPC.getModelSettings)!({}, "omp-a")).rejects.toThrow("Untrusted sender");
    await expect(handled.get(GJC_IPC.updateModelSettings)!({}, "omp-a", { type: "cycle", order: [] })).rejects.toThrow("Untrusted sender");
    expect(get).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe("explicit compaction action", () => {
  function setup() {
    const compact = vi.fn().mockResolvedValue(undefined);
    const remove = vi.fn().mockResolvedValue(undefined);
    const confirm = vi.fn().mockResolvedValue(undefined);
    const holder = vi.fn().mockResolvedValue(undefined);
    const guarded = vi.fn((handler: (...args: unknown[]) => unknown) => async (...args: unknown[]) => handler(...args));
    registerGjcIpcHandlers(
      {
        compactSession: compact,
        deleteSession: remove,
        sessionTitle: () => "Release notes",
        sessionHostElsewhere: holder,
      } as unknown as GjcSdkController,
      new AttachmentStore(),
      { guarded, authorizeDestructive: confirm } as unknown as IpcSecurity,
    );
    return { compact, remove, confirm, guarded, holder };
  }

  it("compacts without opening a native confirmation dialog", async () => {
    const { compact, confirm } = setup();
    await handled.get(GJC_IPC.compactSession)!({}, "session-a");
    expect(compact).toHaveBeenCalledExactlyOnceWith("session-a");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("rejects invalid targets before calling the controller", async () => {
    const { compact, confirm } = setup();
    await expect(handled.get(GJC_IPC.compactSession)!({}, "")).rejects.toThrow("Session ID");
    expect(compact).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("keeps sender authorization on the compaction handler", async () => {
    const compact = vi.fn();
    const guarded = vi.fn(() => async () => { throw new Error("Untrusted sender"); });
    registerGjcIpcHandlers(
      { compactSession: compact } as unknown as GjcSdkController,
      new AttachmentStore(),
      { guarded } as unknown as IpcSecurity,
    );
    await expect(handled.get(GJC_IPC.compactSession)!({}, "session-a")).rejects.toThrow("Untrusted sender");
    expect(compact).not.toHaveBeenCalled();
  });

  it("propagates runtime errors without adding another confirmation", async () => {
    const { compact, confirm } = setup();
    compact.mockRejectedValueOnce(new Error("Runtime refused compaction"));
    await expect(handled.get(GJC_IPC.compactSession)!({}, "session-a")).rejects.toThrow("Runtime refused compaction");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("still confirms session deletion", async () => {
    const { remove, confirm } = setup();
    const event = {};
    await handled.get(GJC_IPC.deleteSession)!(event, "session-a");
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      event,
      expect.objectContaining({
        message: "세션을 삭제할까요?",
        detail: expect.stringContaining("Release notes"),
        danger: true,
      }),
      "delete:session-a:none",
    );
    expect(remove).toHaveBeenCalledExactlyOnceWith("session-a", undefined);
  });

  it("names the other GJC it would stop and binds the answer to that process", async () => {
    const { remove, confirm, holder } = setup();
    holder.mockResolvedValue({ pid: 4242, terminal: "ttys002" });
    const event = {};
    await handled.get(GJC_IPC.deleteSession)!(event, "session-a");
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      event,
      expect.objectContaining({
        confirmLabel: "GJC 종료 후 삭제",
        detail: expect.stringContaining("ttys002 · pid 4242"),
      }),
      "delete:session-a:4242",
    );
    expect(remove).toHaveBeenCalledExactlyOnceWith("session-a", { stopHost: 4242 });
  });
});

describe("session creation IPC validation", () => {
  it("creates a herdr session for a terminal agent, reading the pre-P5 name \"terminal\" as herdr", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "gajae-create-input-"));
    try {
      expect(createSessionInput({ runtime: "terminal", workspace })).toEqual({ runtime: "herdr", workspace, isolation: "workspace", agentKind: "shell" });
      expect(
        createSessionInput({ runtime: "herdr", workspace, agentKind: "claude", surface: "terminal", title: "리뷰", launch: { permissionMode: "plan" } }),
      ).toEqual({ runtime: "herdr", workspace, isolation: "workspace", agentKind: "claude", surface: "terminal", title: "리뷰", launch: { permissionMode: "plan" } });
      expect(createSessionInput({ runtime: "herdr", workspace, agentKind: "omp", surface: "chat" })).toMatchObject({ agentKind: "omp", surface: "chat" });
      expect(() => createSessionInput({ runtime: "herdr", workspace, agentKind: "claude", surface: "chat" })).toThrow("screen is invalid");
      expect(() => createSessionInput({ runtime: "herdr", workspace, agentKind: "gjc" })).toThrow("agent is invalid");
      expect(() => createSessionInput({ runtime: "herdr", workspace, agentKind: "codex", surface: "chat" })).toThrow("screen is invalid");
      expect(() => createSessionInput({ runtime: "herdr", workspace: "relative" })).toThrow("absolute");
      expect(() => createSessionInput({ runtime: "herdr", workspace, isolation: "sandbox" })).toThrow("workspace or worktree");
      expect(() => createSessionInput({ runtime: "herdr", workspace: path.join(workspace, "missing") })).toThrow("existing directory");
      expect(() => createSessionInput({ runtime: "hermes", workspace })).toThrow("Only GJC, terminal (herdr), omp chat and Antigravity chat");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("lets a terminal agent and an omp chat start in a new worktree, on a branch of its own or a named one", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "gajae-create-input-"));
    try {
      expect(createSessionInput({ runtime: "herdr", workspace, agentKind: "claude", isolation: "worktree" })).toEqual({
        runtime: "herdr",
        workspace,
        isolation: "worktree",
        agentKind: "claude",
      });
      expect(
        createSessionInput({ runtime: "herdr", workspace, agentKind: "codex", isolation: "worktree", worktreeBranch: "peacock/abc-1" }),
      ).toMatchObject({ isolation: "worktree", worktreeBranch: "peacock/abc-1" });
      expect(
        createSessionInput({ runtime: "omp-rpc", workspace, isolation: "worktree", worktreeBranch: "feat/x" }),
      ).toMatchObject({ runtime: "omp-rpc", isolation: "worktree", worktreeBranch: "feat/x", surface: "chat" });
      expect(
        createSessionInput({ runtime: "antigravity-acp", workspace, isolation: "worktree", worktreeBranch: "feat/x" }),
      ).toMatchObject({ runtime: "antigravity-acp", isolation: "worktree", worktreeBranch: "feat/x", surface: "chat" });
      expect(createSessionInput({ runtime: "herdr", workspace, isolation: "workspace", worktreeBranch: "feat/x" })).not.toHaveProperty("worktreeBranch");
      for (const runtime of ["herdr", "omp-rpc", "antigravity-acp"]) {
        expect(() => createSessionInput({ runtime, workspace, isolation: "worktree", worktreeBranch: "-x" })).toThrow("branch is invalid");
        expect(() => createSessionInput({ runtime, workspace, isolation: "worktree", worktreeBranch: "a..b" })).toThrow("branch is invalid");
        expect(() => createSessionInput({ runtime, workspace, isolation: "worktree", worktreeBranch: "x y" })).toThrow("branch is invalid");
        expect(() =>
          createSessionInput({ runtime, workspace, isolation: "worktree", worktreeBranch: "pr-9", worktreePull: { remote: "origin", number: 9 } }),
        ).toThrow("Only GJC");
        expect(() =>
          createSessionInput({ runtime, workspace, isolation: "worktree", worktreeBranch: "pr-9", worktreeBranchExisting: true }),
        ).toThrow("Only GJC");
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("passes a work link and an existing-branch requirement through, and refuses malformed ones", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "gajae-create-input-"));
    try {
      const base = { runtime: "gjc", workspace, isolation: "worktree", worktreeBranch: "feat/rail" };
      const workLink = { kind: "pull", number: 9, url: "https://github.com/owner/app/pull/9" };
      expect(createSessionInput({ ...base, worktreeBranchExisting: true, workLink })).toMatchObject({
        worktreeBranchExisting: true,
        workLink,
      });
      expect(createSessionInput(base)).not.toHaveProperty("workLink");
      expect(() =>
        createSessionInput({ ...base, workLink: { ...workLink, url: "https://evil.example/pull/9" } }),
      ).toThrow("work link");
      expect(() =>
        createSessionInput({ ...base, isolation: "workspace", worktreeBranchExisting: true }),
      ).toThrow("required to exist");
      expect(() =>
        createSessionInput({ runtime: "gjc", workspace, isolation: "worktree", worktreeBranchExisting: true }),
      ).toThrow("required to exist");
      const worktreePull = { remote: "origin", number: 9 };
      expect(createSessionInput({ ...base, worktreeBranch: "pr-9", worktreePull })).toMatchObject({
        worktreeBranch: "pr-9",
        worktreePull,
      });
      for (const bad of [
        { remote: "-upload-pack=x", number: 9 },
        { remote: "origin", number: 0 },
        { remote: "origin", number: 1.5 },
        "pull/9/head",
      ])
        expect(() => createSessionInput({ ...base, worktreePull: bad })).toThrow("pull");
      expect(() =>
        createSessionInput({ ...base, worktreePull, worktreeBranchExisting: true }),
      ).toThrow("pull");
      expect(() =>
        createSessionInput({ ...base, isolation: "workspace", worktreePull }),
      ).toThrow("pull");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe("workspace mention IPC", () => {
  async function setup() {
    const root = await mkdtemp(path.join(tmpdir(), "gajae-mention-ipc-"));
    roots.push(root);
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "renderer.ts"), "export {};\n");
    const send = vi.fn().mockResolvedValue("prompt");
    const store = new AttachmentStore();
    store.activateSender(7);
    registerGjcIpcHandlers(
      {
        sendMessage: send,
        resolveWorkspaceFile: (_sessionId: string, relativePath: string) =>
          resolveWorkspaceFile(root, relativePath),
      } as unknown as GjcSdkController,
      store,
      {
        guarded: (handler: (...args: unknown[]) => unknown) =>
          async (...args: unknown[]) => handler(...args),
        owner: vi.fn(),
        authorizeDestructive: vi.fn(),
      } as unknown as IpcSecurity,
    );
    return { root, send };
  }

  it("issues the picker's attachment for a mentioned path and sends its native path", async () => {
    const { root, send } = await setup();
    const event = { sender: { id: 7 } };
    const attached = (await handled.get(GJC_IPC.attachWorkspaceFiles)!(
      event,
      "session-a",
      ["src/renderer.ts"],
    )) as FileAttachment[];
    expect(attached).toEqual([
      expect.objectContaining({
        name: "renderer.ts",
        label: "src/renderer.ts",
        mimeType: "text/typescript",
        size: 11,
      }),
    ]);
    await handled.get(GJC_IPC.sendMessage)!(event, "session-a", {
      text: "read it",
      images: [],
      files: attached,
    });
    expect(send).toHaveBeenCalledWith(
      "session-a",
      expect.objectContaining({
        files: [
          expect.objectContaining({
            name: "renderer.ts",
            nativePath: await realpath(path.join(root, "src", "renderer.ts")),
          }),
        ],
      }),
      { allowDestructive: false },
    );
  });

  it("refuses a path outside the workspace and more than one message's files", async () => {
    await setup();
    const attach = handled.get(GJC_IPC.attachWorkspaceFiles)!;
    const event = { sender: { id: 7 } };
    await expect(attach(event, "session-a", ["../outside.txt"])).rejects.toThrow();
    await expect(attach(event, "session-a", ["/etc/hosts"])).rejects.toThrow();
    await expect(
      attach(event, "session-a", Array(6).fill("src/renderer.ts")),
    ).rejects.toThrow("at most 5 files");
  });
});

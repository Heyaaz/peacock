import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { createTauriRepoBridge } from "./tauri-repo-bridge";

describe("createTauriRepoBridge command runner", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("reports a missing gh binary as no-cli", async () => {
    invokeMock.mockImplementation(async (command: string, args: { program: string; args: string[] }) => {
      if (command !== "native_repo_run") throw new Error("unexpected " + command);
      if (args.program === "gh") throw "gh: command not found (ENOENT)";
      if (args.args.includes("--show-toplevel")) return { stdout: "/work/project\n", stderr: "", code: 0 };
      if (args.args.includes("get-url")) return { stdout: "git@github.com:acme/widgets.git\n", stderr: "", code: 0 };
      if (args.args.at(-1) === "remote") return { stdout: "origin\n", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    });
    const bridge = createTauriRepoBridge();
    const result = await bridge.readGithub("/work/project");
    expect(result).toMatchObject({ state: "no-cli", detail: "GitHub CLI(gh)를 찾을 수 없습니다." });
  });

  it("does not treat a GitHub 404 as a missing CLI", async () => {
    invokeMock.mockImplementation(async (command: string, args: { program: string; args: string[] }) => {
      if (command !== "native_repo_run") throw new Error("unexpected " + command);
      if (args.program === "gh") return { stdout: "", stderr: "HTTP 404: Not Found (https://api.github.com/repos/acme/widgets)", code: 1 };
      if (args.args.includes("--show-toplevel")) return { stdout: "/work/project\n", stderr: "", code: 0 };
      if (args.args.includes("get-url")) return { stdout: "git@github.com:acme/widgets.git\n", stderr: "", code: 0 };
      if (args.args.at(-1) === "remote") return { stdout: "origin\n", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    });
    const result = await createTauriRepoBridge().readGithub("/work/project");
    expect(result).toMatchObject({ state: "error" });
  });

  it("resolves dot segments and doubled slashes in the project root like path.resolve", async () => {
    invokeMock.mockImplementation(async () => ({ stdout: "", stderr: "", code: 0 }));
    await createTauriRepoBridge().readRepository("/work//project/./pkg/../app/");
    const directories = invokeMock.mock.calls.map((call) => {
      const argv = (call[1] as { args: string[] }).args;
      return argv[argv.indexOf("-C") + 1];
    });
    expect(directories.length).toBeGreaterThan(0);
    for (const directory of directories) expect(directory).toBe("/work/project/app");
    expect(() => createTauriRepoBridge().readRepository("relative/path")).toThrow(
      "Project root must be an absolute path",
    );
  });

  it("leaves the timeout to the native defaults unless the caller sets one", async () => {
    invokeMock.mockImplementation(async () => ({ stdout: "", stderr: "", code: 0 }));
    const calls: unknown[] = [];
    const bridge = createTauriRepoBridge();
    await bridge.readRepository("/work/project").catch(() => undefined);
    for (const call of invokeMock.mock.calls) calls.push(call[1]);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect((args as { timeoutMs: unknown }).timeoutMs).toBeNull();
  });
});

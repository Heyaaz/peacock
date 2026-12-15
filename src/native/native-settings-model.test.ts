import { describe, expect, it, vi } from "vitest";
import {
  nativePathInspector,
  parsePreferences,
  parseProjectSettingsDocument,
  projectSettingsDocument,
  validDirectory,
  validExecutable,
  type PathFact,
  type PathFacts,
} from "./native-settings-model";

const dir: PathFact = { kind: "dir", executable: false };
const exe: PathFact = { kind: "file", executable: true };
const facts: PathFacts = new Map<string, PathFact>([
  ["/work", dir],
  ["/Users/me", dir],
  ["/app.asar/inside", dir],
  ["/bin/gjc", exe],
  ["/etc/hosts", { kind: "file", executable: false }],
]);

describe("path checks", () => {
  it("accepts only existing absolute directories outside an asar archive", () => {
    expect(validDirectory(facts, "/work")).toBe(true);
    expect(validDirectory(facts, "work")).toBe(false);
    expect(validDirectory(facts, "/etc/hosts")).toBe(false);
    expect(validDirectory(facts, "/missing")).toBe(false);
    expect(validDirectory(facts, "/app.asar/inside")).toBe(false);
    expect(validDirectory(facts, 3)).toBe(false);
  });

  it("accepts a blank executable or an executable file", () => {
    expect(validExecutable(facts, "")).toBe(true);
    expect(validExecutable(facts, "/bin/gjc")).toBe(true);
    expect(validExecutable(facts, "/etc/hosts")).toBe(false);
    expect(validExecutable(facts, "gjc")).toBe(false);
    expect(validExecutable(facts, undefined)).toBe(false);
  });

  it("asks the native side once per distinct path and maps the answers", async () => {
    const invokeNative = vi.fn(async () => [
      { path: "/work", kind: "dir", executable: false, shebang: false },
      { path: "/bin/gjc", kind: "file", executable: true, shebang: true },
      { path: "/nope", kind: "missing", executable: false, shebang: false },
    ]);
    const inspect = nativePathInspector(invokeNative as never);
    const result = await inspect(["/work", "/bin/gjc", "/work", "", "/nope"]);
    expect(invokeNative).toHaveBeenCalledWith("native_path_info", { paths: ["/work", "/bin/gjc", "/nope"] });
    expect(result.get("/work")).toEqual(dir);
    expect(result.get("/bin/gjc")).toEqual(exe);
    expect(result.get("/nope")).toEqual({ kind: "missing", executable: false });
    expect(await inspect([])).toEqual(new Map());
    expect(invokeNative).toHaveBeenCalledTimes(1);
  });

  it("fails loudly when the native side answers badly", async () => {
    const inspect = nativePathInspector((async () => "nope") as never);
    await expect(inspect(["/work"])).rejects.toThrow("경로를 확인하지 못했습니다");
  });
});

describe("parsePreferences migration rules", () => {
  const parse = (value: unknown) => parsePreferences(value, "/Users/me", facts);

  it("treats a stored file without a choice as the GJC chat default", () => {
    expect(parse({ workspace: "/work" }).newSession).toEqual({ agentKind: "gjc", surface: "chat" });
    expect(parse({ workspace: "/work", newSession: null }).newSession).toBeUndefined();
    expect(parse(undefined).newSession).toBeUndefined();
  });

  it("maps the old new-session kinds and moves omp terminal sessions to chat", () => {
    expect(parse({ newSessionKind: "cli" }).newSession).toEqual({ agentKind: "shell", surface: "terminal" });
    expect(parse({ newSessionKind: "app" }).newSession).toEqual({ agentKind: "gjc", surface: "chat" });
    expect(parse({ newSession: { agentKind: "omp", surface: "terminal" } }).newSession).toEqual({
      agentKind: "omp",
      surface: "chat",
    });
  });

  it("normalizes the workspace path and trims the label", () => {
    const parsed = parse({ workspace: "/work/../Users/me/", workspaceLabel: "  Home  " });
    expect(parsed.workspace).toBe("/Users/me");
    expect(parsed.workspaceLabel).toBe("Home");
    expect(parse({ workspaceLabel: "Private workspace" }).workspaceLabel).toBe("내 작업 공간");
  });

  it("falls back to the default workspace when nothing valid is stored", () => {
    expect(parse({ workspace: "/missing" }).workspace).toBe("/Users/me");
    expect(parsePreferences({}, "/unverified", facts).workspace).toBe("/unverified");
  });
});

describe("project settings documents", () => {
  const settings = { newSessionWorktree: true, setupScript: "make", copyFiles: [".env"] };

  it("round-trips the Electron format and skips default entries", () => {
    const parsed = parseProjectSettingsDocument({
      projects: { "/a": settings, "/b": { newSessionWorktree: false, setupScript: "", copyFiles: [] } },
    });
    expect([...parsed.keys()]).toEqual(["/a"]);
    expect(JSON.parse(projectSettingsDocument(parsed))).toEqual({ projects: { "/a": settings } });
  });

  it("reads the flat format only for absolute roots and ignores junk", () => {
    const parsed = parseProjectSettingsDocument({ "/a": settings, "relative": settings, "": settings });
    expect([...parsed.keys()]).toEqual(["/a"]);
    expect(parseProjectSettingsDocument(null).size).toBe(0);
    expect(parseProjectSettingsDocument([]).size).toBe(0);
  });
});

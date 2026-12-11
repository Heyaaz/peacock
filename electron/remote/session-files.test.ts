import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../shared/agent-contract.js";
import { REMOTE_FILE_MAX_BYTES } from "../../shared/remote-mobile.js";
import {
  blockedName,
  listSessionDirectory,
  readSessionFile,
  remoteWorkspaceIndex,
  sessionRelativePath,
  sessionRoot,
} from "./session-files.js";

/**
 * A phone's reads of a session folder (design M6): relative paths only, nothing outside the
 * folder however it is named or linked, no special files, no secrets, and no absolute path back.
 */

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A project folder beside a sibling whose name starts with the project's, and a secret outside both. */
function fixture() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-remote-m6-")));
  directories.push(base);
  const root = path.join(base, "proj");
  const sibling = path.join(base, "proj-secret");
  mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  mkdirSync(path.join(root, ".git"), { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(path.join(root, "README.md"), "# 제목\n");
  writeFileSync(path.join(root, "src", "app.ts"), "export const a = 1;\n");
  writeFileSync(path.join(root, "src", "deep", "x.txt"), "deep");
  writeFileSync(path.join(root, ".git", "config"), "[core]");
  writeFileSync(path.join(root, ".env"), "TOKEN=1");
  writeFileSync(path.join(root, ".env.local"), "TOKEN=2");
  writeFileSync(path.join(root, "server.key"), "key");
  writeFileSync(path.join(root, "cert.PEM"), "pem");
  writeFileSync(path.join(root, "id_ed25519"), "ssh");
  writeFileSync(path.join(root, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  writeFileSync(path.join(root, "doc.pdf"), "%PDF-1.7");
  writeFileSync(path.join(root, "blob.bin"), Buffer.from([1, 2, 0, 3]));
  writeFileSync(path.join(sibling, "secret.txt"), "outside");
  // links: one inside, one to the sibling that shares the prefix, one into a blocked folder
  symlinkSync(path.join(root, "src"), path.join(root, "src-link"));
  symlinkSync(path.join(root, "src", "app.ts"), path.join(root, "app-link.ts"));
  symlinkSync(sibling, path.join(root, "escape"));
  symlinkSync(path.join(sibling, "secret.txt"), path.join(root, "escape.txt"));
  symlinkSync(path.join(root, ".git", "config"), path.join(root, "git-config"));
  return { base, root, sibling };
}

describe("sessionRelativePath", () => {
  it("keeps a path inside the folder, written with slashes", () => {
    expect(sessionRelativePath(undefined)).toBe("");
    expect(sessionRelativePath("")).toBe("");
    expect(sessionRelativePath("./src//deep/")).toBe("src/deep");
  });

  it.each([
    ["..", "climbing out"],
    ["src/../../etc", "climbing out midway"],
    ["/etc/passwd", "an absolute path"],
    ["C:/Windows", "a drive letter"],
    ["src\\app.ts", "a backslash"],
    ["src\u0000x", "a NUL byte"],
    ["src\nx", "a newline"],
    ["a".repeat(1025), "an overlong path"],
  ])("refuses %j (%s)", (value) => {
    expect(() => sessionRelativePath(value)).toThrow();
  });

  it("refuses a path that is not text", () => {
    expect(() => sessionRelativePath(["src"])).toThrow("Path must be text");
  });
});

describe("blocked names", () => {
  it("keeps every .env-like name, cloud and container credentials, and key and variable files", () => {
    for (const name of [
      ".envrc",
      ".env-local",
      ".env_local",
      ".ENVRC",
      ".dev.vars",
      ".yarnrc.yml",
      "credentials.json",
      "AuthKey_ABC123XYZ.p8",
      "signing.p8",
      "prod.tfvars",
      "prod.auto.tfvars.json",
      ".kube",
      ".docker",
    ])
      expect(blockedName(name), name).toBe(true);
    for (const name of ["env.ts", "credentials.ts", "yarnrc.md", "kube.yaml", "docker-compose.yml", "main.tf"])
      expect(blockedName(name), name).toBe(false);
  });

  it("neither lists nor reads them, nor anything in those folders", async () => {
    const { root } = fixture();
    mkdirSync(path.join(root, ".kube"));
    writeFileSync(path.join(root, ".kube", "config"), "token");
    mkdirSync(path.join(root, "infra"));
    for (const name of [".envrc", ".dev.vars", "credentials.json", "AuthKey_X.p8", "infra/prod.tfvars"])
      writeFileSync(path.join(root, name), "secret");
    const top = (await listSessionDirectory(root, "")).entries.map((entry) => entry.name);
    for (const name of [".envrc", ".dev.vars", "credentials.json", "AuthKey_X.p8", ".kube"]) expect(top).not.toContain(name);
    expect((await listSessionDirectory(root, "infra")).entries).toEqual([]);
    for (const name of [".envrc", "credentials.json", "AuthKey_X.p8", "infra/prod.tfvars", ".kube/config"])
      await expect(readSessionFile(root, name)).rejects.toThrow("not available");
    await expect(listSessionDirectory(root, ".kube")).rejects.toThrow("not available");
  });

  it("keeps secrets and repository internals from a phone, examples included", () => {
    for (const name of [".git", ".env", ".env.example", ".ENV.local", "id_rsa", "x.pem", "x.key", "x.p12", ".npmrc", ".ssh"])
      expect(blockedName(name)).toBe(true);
    for (const name of ["README.md", "environment.ts", "keys.ts", "monkey.txt", "git.md"])
      expect(blockedName(name)).toBe(false);
  });
});

describe("listSessionDirectory", () => {
  it("lists folders first, links only while they point inside, and never a blocked name", async () => {
    const { root } = fixture();
    const listing = await listSessionDirectory(root, "");
    expect(listing.directory).toBe("");
    expect(listing.entries.map((entry) => `${entry.kind}:${entry.path}`)).toEqual([
      "directory:src",
      "directory:src-link",
      "file:app-link.ts",
      "file:blob.bin",
      "file:doc.pdf",
      "file:logo.svg",
      "file:README.md",
    ]);
    // the answer names nothing by its place on this Mac
    expect(JSON.stringify(listing)).not.toContain(root);
  });

  it("lists a subfolder by its relative path", async () => {
    const { root } = fixture();
    const listing = await listSessionDirectory(root, "src");
    expect(listing.entries.map((entry) => entry.path)).toEqual(["src/deep", "src/app.ts"]);
  });

  it("does not open a folder outside through a link, even one sharing the folder's name as a prefix", async () => {
    const { root } = fixture();
    await expect(listSessionDirectory(root, "escape")).rejects.toThrow("not available");
    await expect(listSessionDirectory(root, ".git")).rejects.toThrow("not available");
  });

  it("skips a FIFO instead of listing it as a file", async () => {
    const { root } = fixture();
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    const listing = await listSessionDirectory(root, "");
    expect(listing.entries.map((entry) => entry.name)).not.toContain("pipe");
  });

  it("cuts a very long folder and says so", async () => {
    const { root } = fixture();
    const many = path.join(root, "many");
    mkdirSync(many);
    for (let index = 0; index < 2001; index += 1) writeFileSync(path.join(many, `f${index}`), "");
    const listing = await listSessionDirectory(root, "many");
    expect(listing.entries).toHaveLength(2000);
    expect(listing.truncated).toBe(true);
  });
});

describe("readSessionFile", () => {
  it("reads text and Markdown by relative path, and follows a link that stays inside", async () => {
    const { root } = fixture();
    await expect(readSessionFile(root, "README.md")).resolves.toMatchObject({
      path: "README.md",
      name: "README.md",
      kind: "markdown",
      text: "# 제목\n",
    });
    await expect(readSessionFile(root, "app-link.ts")).resolves.toMatchObject({ kind: "text", text: "export const a = 1;\n" });
    await expect(readSessionFile(root, "src-link/deep/x.txt")).resolves.toMatchObject({ path: "src-link/deep/x.txt", text: "deep" });
  });

  it("sends an SVG only as an image's data URL, and keeps a PDF's or a binary's bytes back", async () => {
    const { root } = fixture();
    const svg = await readSessionFile(root, "logo.svg");
    expect(svg).toMatchObject({ kind: "image", mimeType: "image/svg+xml" });
    expect(svg.dataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(svg.text).toBeUndefined();
    await expect(readSessionFile(root, "doc.pdf")).resolves.toEqual({ path: "doc.pdf", name: "doc.pdf", size: 8, kind: "binary" });
    await expect(readSessionFile(root, "blob.bin")).resolves.toMatchObject({ kind: "binary" });
  });

  it("refuses what lies outside, however it is reached", async () => {
    const { root } = fixture();
    await expect(readSessionFile(root, "escape.txt")).rejects.toThrow("not available");
    await expect(readSessionFile(root, "escape/secret.txt")).rejects.toThrow("not available");
    await expect(readSessionFile(root, "git-config")).rejects.toThrow("not available");
  });

  it("refuses secrets and repository internals by name", async () => {
    const { root } = fixture();
    for (const name of [".env", ".env.local", "server.key", "cert.PEM", "id_ed25519", ".git/config"])
      await expect(readSessionFile(root, name)).rejects.toThrow("not available");
  });

  it("refuses the folder itself, a folder, a FIFO and a file over the cap", async () => {
    const { root } = fixture();
    await expect(readSessionFile(root, "")).rejects.toThrow("Choose a file");
    await expect(readSessionFile(root, "src")).rejects.toThrow("Only regular files");
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    await expect(readSessionFile(root, "pipe")).rejects.toThrow("Only regular files");
    const large = path.join(root, "large.log");
    writeFileSync(large, "");
    truncateSync(large, REMOTE_FILE_MAX_BYTES + 1);
    await expect(readSessionFile(root, "large.log")).rejects.toThrow("too large");
  });
});

describe("sessionRoot", () => {
  const session = (overrides: Partial<AgentSession>): AgentSession =>
    ({ id: "s-1", title: "s", workspace: "/nowhere", runtime: "gjc", status: "idle", ...overrides }) as AgentSession;

  it("resolves a local session's folder through links", async () => {
    const { base, root } = fixture();
    symlinkSync(root, path.join(base, "proj-link"));
    const host = { listSessions: async () => [session({ workspace: path.join(base, "proj-link") })] };
    await expect(sessionRoot(host, "s-1")).resolves.toBe(root);
  });

  it("refuses an unknown session, another machine's, a missing folder and a broad one", async () => {
    const { root } = fixture();
    await expect(sessionRoot({ listSessions: async () => [] }, "s-1")).rejects.toThrow("Session not found");
    await expect(
      sessionRoot({ listSessions: async () => [session({ workspace: root, machineId: "m-1" })] }, "s-1"),
    ).rejects.toThrow("another machine");
    await expect(
      sessionRoot({ listSessions: async () => [session({ workspace: path.join(root, "gone") })] }, "s-1"),
    ).rejects.toThrow("missing");
    await expect(
      sessionRoot({ listSessions: async () => [session({ workspace: homedir() })] }, "s-1"),
    ).rejects.toThrow("too broad");
  });
});

describe("remoteWorkspaceIndex", () => {
  it("drops names a phone is not shown from an @ list", () => {
    expect(
      remoteWorkspaceIndex({
        files: ["src/app.ts", ".env", "config/.env.production", ".git/HEAD", "/etc/passwd", "../up.txt", "keys/server.pem", "README.md"],
        truncated: false,
        source: "git",
      }),
    ).toEqual({ files: ["src/app.ts", "README.md"], truncated: false, source: "git" });
  });
});

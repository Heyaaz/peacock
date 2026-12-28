import { describe, expect, it, vi } from "vitest";

import {
  CODEX_HOOK_EVENTS,
  codexHookArguments,
  codexHookCommand,
  codexHookedArgv,
  codexLaunchHooks,
  type CodexHookListing,
} from "./terminal-agent-codex";

const relay = "/data/hooks/relay.sh";
const session = "term-1";

function listing(change: (entry: { key: string; currentHash: string; command: string; source: string }) => object = () => ({})): CodexHookListing {
  return {
    codexHome: "/home/u/.codex",
    hooks: CODEX_HOOK_EVENTS.map((event, index) => {
      const entry = {
        key: `/<session-flags>/config.toml:${event}:0:0`,
        currentHash: `sha256:${index}`,
        command: codexHookCommand(session, relay, event),
        source: "sessionFlags",
      };
      return { ...entry, ...change(entry) };
    }),
  };
}

describe("codex terminal hooks", () => {
  it("passes one session flag per event with the session id inside the command", () => {
    const args = codexHookArguments(session, relay);

    expect(args.filter((argument) => argument === "-c")).toHaveLength(CODEX_HOOK_EVENTS.length);
    expect(args).toContain(
      `hooks.Stop=[{hooks=[{type="command",command="GAJAE_SESSION_ID=term-1 /bin/sh '/data/hooks/relay.sh' Stop"}]}]`,
    );
    expect(args).toContain(
      `hooks.PermissionRequest=[{hooks=[{type="command",command="GAJAE_SESSION_ID=term-1 /bin/sh '/data/hooks/relay.sh' PermissionRequest",timeout=620}]}]`,
    );
    expect(args.join(" ")).not.toContain("bypass");
  });

  it("trusts only the session flag entries whose command is ours", async () => {
    const list = vi.fn(async () => {
      const found = listing();
      found.hooks.push(
        { key: "user:stop", currentHash: "sha256:user", command: codexHookCommand(session, relay, "Stop"), source: "user" },
        { key: "other", currentHash: "sha256:other", command: "/bin/sh /other.sh", source: "sessionFlags" },
      );
      return found;
    });

    const flags = await codexLaunchHooks(list, "/bin/codex", session, relay, "/work");

    expect(list).toHaveBeenCalledWith("/bin/codex", codexHookArguments(session, relay), "/work");
    const state = flags!.args.at(-1)!;
    expect(state.startsWith("hooks.state={")).toBe(true);
    expect(state).toContain(`"/<session-flags>/config.toml:Stop:0:0"={trusted_hash="sha256:5"}`);
    expect(state).not.toContain("user:stop");
    expect(state).not.toContain("sha256:other");
    expect(flags!.args.slice(0, -2)).toEqual(codexHookArguments(session, relay));
    expect(flags!.codexHome).toBe("/home/u/.codex");
  });

  it("passes no hooks when trust cannot be established", async () => {
    const attempts: Array<() => Promise<CodexHookListing | undefined>> = [
      async () => {
        throw new Error("app-server is missing");
      },
      async () => undefined,
      async () => ({ hooks: [] }),
      async () => listing((entry) => (entry.command.endsWith(" Stop") ? { currentHash: "" } : {})),
      async () => listing((entry) => (entry.command.endsWith(" SessionStart") ? { command: "other" } : {})),
    ];

    for (const attempt of attempts)
      expect(await codexLaunchHooks(attempt, "/bin/codex", session, relay, "/work", () => undefined)).toBeUndefined();
  });

  it("keeps working when only the interrupt hook is unknown", async () => {
    const flags = await codexLaunchHooks(
      async () => listing((entry) => (entry.command.endsWith(" Interrupt") ? { command: "other" } : {})),
      "/bin/codex",
      session,
      relay,
      "/work",
    );

    expect(flags?.args.at(-1)).not.toContain("Interrupt");
  });

  it("recognises a hooked command line", () => {
    expect(codexHookedArgv(["/bin/codex", ...codexHookArguments(session, relay)], relay)).toBe(true);
    expect(codexHookedArgv(["/bin/codex"], relay)).toBe(false);
    expect(codexHookedArgv(["/bin/codex", ...codexHookArguments(session, relay)], undefined)).toBe(false);
  });
});

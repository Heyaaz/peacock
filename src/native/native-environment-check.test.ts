import { describe, expect, it } from "vitest";
import {
  launchCheckSatisfied,
  type EnvironmentCheckRow,
} from "../../shared/environment-check";
import {
  checkEnvironment,
  configuredProfileIds,
  nativeEnvironmentContext,
  type CommandResult,
  type EnvironmentProbeContext,
} from "./native-environment-check";

interface Machine {
  executables: Record<string, string>;
  answers: Record<string, CommandResult>;
  scripts?: string[];
  modelPreset?: string;
  modelsFile?: string;
}

function context(machine: Machine): EnvironmentProbeContext {
  return {
    locate: async (name, extra = []) =>
      machine.executables[name] ??
      extra.find((candidate) =>
        Object.values(machine.executables).includes(candidate),
      ),
    locateGjc: async () => machine.executables.gjc,
    isScript: async (executable) =>
      machine.scripts?.includes(executable) ?? false,
    run: async (executable, args) =>
      machine.answers[`${executable} ${args.join(" ")}`] ?? { found: false },
    modelPreset: machine.modelPreset ?? "codex-medium",
    readModelsFile: async () => machine.modelsFile,
  };
}

const ok = (stdout: string, stderr = ""): CommandResult => ({
  found: true,
  exitCode: 0,
  stdout,
  stderr,
});
const failed = (exitCode: number, stderr = ""): CommandResult => ({
  found: true,
  exitCode,
  stdout: "",
  stderr,
});

const INSTALL_GJC =
  "curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh";

const ready: Machine = {
  executables: {
    bun: "/Users/me/.bun/bin/bun",
    gjc: "/Users/me/.local/bin/gjc",
    gh: "/opt/homebrew/bin/gh",
    tailscale: "/opt/homebrew/bin/tailscale",
  },
  answers: {
    "/Users/me/.bun/bin/bun --version": ok("1.4.0\n"),
    "/Users/me/.local/bin/gjc --version": ok("gjc/0.19.0\n"),
    "/Users/me/.local/bin/gjc models": ok(
      "Provider models\nprovider      model  context  max-out  thinking  images\nopenai-codex  gpt-5  128K     16K      -         no\n",
    ),
    "/opt/homebrew/bin/gh auth status --hostname github.com": ok(
      "",
      "github.com\n  ✓ Logged in to github.com account octo (keyring)\n",
    ),
    "/opt/homebrew/bin/tailscale status --json": ok(
      JSON.stringify({ BackendState: "Running" }),
    ),
  },
};

async function rows(
  machine: Machine,
): Promise<Record<string, EnvironmentCheckRow>> {
  const report = await checkEnvironment(context(machine), () => 7);
  return Object.fromEntries(report.rows.map((row) => [row.id, row]));
}

describe("checkEnvironment", () => {
  it("requires GJC, bun and a GJC sign-in only while GJC is the chosen agent", async () => {
    const empty: Machine = { executables: {}, answers: {} };
    const gjcChosen = await checkEnvironment(context(empty), () => 7);
    expect(gjcChosen.ready).toBe(false);
    const otherAgent = await checkEnvironment({ ...context(empty), gjcRequired: false }, () => 7);
    expect(otherAgent.ready).toBe(true);
    expect(launchCheckSatisfied(otherAgent.rows)).toBe(true);
    const byId = Object.fromEntries(otherAgent.rows.map((row) => [row.id, row]));
    expect(byId.gjc).toMatchObject({ required: false, status: "warning", problem: "not-found" });
    expect(byId["provider-login"]?.required ?? false).toBe(false);
  });

  it("reports a prepared Mac as ready, with what it found", async () => {
    const report = await checkEnvironment(context(ready), () => 7);
    expect(report.ready).toBe(true);
    expect(report.checkedAtMs).toBe(7);
    expect(report.rows.map((row) => [row.id, row.status, row.detail])).toEqual([
      ["gjc", "ok", "0.19.0 · /Users/me/.local/bin/gjc"],
      ["provider-login", "ok", undefined],
      ["model-preset", "ok", "codex-medium"],
      ["gh", "ok", "github.com · octo"],
      ["tailscale", "ok", "Running"],
    ]);
    expect(
      report.rows.find((row) => row.id === "provider-login")
        ?.providerAuthentication,
    ).toBe("unknown");
  });

  it("asks for Bun only when GJC is a launcher script that runs on it", async () => {
    const found = await rows({
      ...ready,
      scripts: ["/Users/me/.local/bin/gjc"],
    });
    expect(found.bun).toMatchObject({
      status: "ok",
      required: true,
      detail: "1.4.0 · /Users/me/.bun/bin/bun",
    });
  });

  it("names exactly what a clean Mac is missing, with the command for each", async () => {
    const report = await checkEnvironment(
      context({ executables: {}, answers: {} }),
    );
    expect(report.ready).toBe(false);
    expect(
      report.rows.map((row) =>
        row.status === "ok"
          ? [row.id, row.status]
          : [row.id, row.status, row.problem, row.fix],
      ),
    ).toEqual([
      ["gjc", "missing", "not-found", INSTALL_GJC],
      ["model-preset", "ok"],
      ["gh", "warning", "not-found", "brew install gh"],
      ["tailscale", "warning", "not-found", "brew install --cask tailscale"],
    ]);
  });

  it("blocks readiness while GJC has no available models, and says how to sign in", async () => {
    const report = await checkEnvironment(
      context({
        ...ready,
        answers: {
          ...ready.answers,
          "/Users/me/.local/bin/gjc models": ok(
            "No models available. Set API keys in environment variables.\n",
          ),
        },
      }),
    );
    expect(report.ready).toBe(false);
    expect(
      report.rows.find((row) => row.id === "provider-login"),
    ).toMatchObject({
      required: true,
      status: "warning",
      problem: "no-provider",
    });
  });

  it("lets the launch check rest once the tools work, with sign-in still to do", async () => {
    const unsigned = await checkEnvironment(
      context({
        ...ready,
        answers: {
          ...ready.answers,
          "/Users/me/.local/bin/gjc models": ok(
            "No models available. Set API keys in environment variables.\n",
          ),
        },
      }),
    );
    expect(launchCheckSatisfied(unsigned.rows)).toBe(true);
    const clean = await checkEnvironment(
      context({ executables: {}, answers: {} }),
    );
    expect(launchCheckSatisfied(clean.rows)).toBe(false);
  });

  it("reports an unknown model catalog as a warning, not a successful provider check", async () => {
    const answers = { ...ready.answers };
    delete answers["/Users/me/.local/bin/gjc models"];
    const found = await rows({ ...ready, answers });
    expect(found["provider-login"]).toMatchObject({
      status: "warning",
      problem: "provider-unreadable",
      fix: "gjc models",
    });
  });

  it("does not infer sign-in from a credentialless proxy's model catalog", async () => {
    const found = await rows({
      ...ready,
      answers: {
        ...ready.answers,
        "/Users/me/.local/bin/gjc models": ok(
          "Provider models\nprovider   model  context  max-out  thinking  images\nopencodex  gpt-5  128K     16K      -         no\n",
        ),
      },
    });
    expect(found["provider-login"]).toMatchObject({
      status: "ok",
      providerAuthentication: "unknown",
    });
  });

  it("does not call a malformed successful listing an empty model catalog", async () => {
    const found = await rows({
      ...ready,
      answers: {
        ...ready.answers,
        "/Users/me/.local/bin/gjc models": ok("Initializing...\n"),
      },
    });
    expect(found["provider-login"]).toMatchObject({
      status: "warning",
      problem: "provider-unreadable",
    });
  });

  it("holds GJC and bun to their minimum versions", async () => {
    const found = await rows({
      ...ready,
      scripts: ["/Users/me/.local/bin/gjc"],
      answers: {
        ...ready.answers,
        "/Users/me/.bun/bin/bun --version": ok("1.3.9\n"),
        "/Users/me/.local/bin/gjc --version": ok("gjc/0.18.11\n"),
      },
    });
    expect(found.bun).toMatchObject({
      status: "warning",
      problem: "too-old",
      fix: "bun upgrade",
    });
    expect(found.gjc).toMatchObject({
      status: "warning",
      problem: "too-old",
      detail: "0.18.11 · /Users/me/.local/bin/gjc",
      fix: "gjc update",
    });
  });

  it("says a GJC that cannot run is unreadable, not absent", async () => {
    const found = await rows({
      ...ready,
      scripts: ["/Users/me/.local/bin/gjc"],
      executables: { ...ready.executables, bun: "" },
      answers: {
        ...ready.answers,
        "/Users/me/.local/bin/gjc --version": failed(
          127,
          "env: bun: No such file or directory",
        ),
      },
    });
    expect(found.bun).toMatchObject({ status: "missing" });
    expect(found.gjc).toMatchObject({
      status: "warning",
      problem: "unreadable",
      detail: "/Users/me/.local/bin/gjc",
    });
  });

  it("accepts a profile from models.yml and flags an unknown one without blocking", async () => {
    const modelsFile = [
      "providers:",
      "  local-proxy:",
      "    baseUrl: http://127.0.0.1:9091/v1",
      "profiles:",
      "  goat:",
      "    model_mapping:",
      "      default: ocx/gpt:medium",
    ].join("\n");
    const custom = await checkEnvironment(
      context({ ...ready, modelPreset: "goat", modelsFile }),
    );
    expect(custom.rows.find((row) => row.id === "model-preset")).toMatchObject({
      status: "ok",
      detail: "goat · models.yml",
    });
    const unknown = await checkEnvironment(
      context({ ...ready, modelPreset: "local-proxy", modelsFile }),
    );
    expect(unknown.ready).toBe(true);
    expect(unknown.rows.find((row) => row.id === "model-preset")).toMatchObject(
      {
        status: "warning",
        problem: "unknown-preset",
        detail: "local-proxy",
      },
    );
  });

  it("knows the profile first-run setup picked for a provider", async () => {
    const found = await rows({ ...ready, modelPreset: "claude-opus" });
    expect(found["model-preset"]).toMatchObject({
      status: "ok",
      detail: "claude-opus",
    });
  });

  it("keeps gh and tailscale optional when they are not ready", async () => {
    const report = await checkEnvironment(
      context({
        executables: {
          ...ready.executables,
          tailscale: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        },
        answers: {
          ...ready.answers,
          "/opt/homebrew/bin/gh auth status --hostname github.com": failed(
            1,
            "You are not logged into any GitHub hosts.",
          ),
          "/Applications/Tailscale.app/Contents/MacOS/Tailscale status --json":
            ok(JSON.stringify({ BackendState: "Stopped" })),
        },
      }),
    );
    expect(report.ready).toBe(true);
    const found = Object.fromEntries(report.rows.map((row) => [row.id, row]));
    expect(found.gh).toMatchObject({
      status: "warning",
      problem: "signed-out",
      fix: "gh auth login",
    });
    expect(found.tailscale).toMatchObject({
      status: "warning",
      problem: "not-running",
      detail: "Stopped",
      fix: "tailscale up",
    });
  });
});

describe("configuredProfileIds", () => {
  it("reads only the keys under the top-level profiles section", () => {
    expect(
      configuredProfileIds(
        [
          "providers:",
          "  codex-lb:",
          "profiles:",
          '  "dusk":',
          "    display_name: dusk",
          "  goat:",
          "other:",
          "  x:",
        ].join("\n"),
      ),
    ).toEqual(["dusk", "goat"]);
  });
});

describe("nativeEnvironmentContext", () => {
  type Call = { command: string; args: Record<string, unknown> };

  function fakeInvoke(answers: Record<string, unknown>) {
    const calls: Call[] = [];
    const invokeNative = (async (command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args: args ?? {} });
      const answer = answers[command];
      if (answer instanceof Error) throw answer;
      return answer;
    }) as unknown as typeof import("@tauri-apps/api/core").invoke;
    return { invokeNative, calls };
  }

  it("locates tools and the GJC executable through the native commands", async () => {
    const { invokeNative, calls } = fakeInvoke({
      native_locate_tool: "/opt/homebrew/bin/gh",
      native_gjc_resolve: "/Users/me/.local/bin/gjc",
    });
    const probe = nativeEnvironmentContext({ modelPreset: "codex-medium", invokeNative });
    await expect(probe.locate("gh", ["/extra/gh"])).resolves.toBe("/opt/homebrew/bin/gh");
    await expect(probe.locateGjc()).resolves.toBe("/Users/me/.local/bin/gjc");
    expect(calls).toEqual([
      { command: "native_locate_tool", args: { name: "gh", extra: ["/extra/gh"] } },
      { command: "native_gjc_resolve", args: {} },
    ]);
  });

  it("treats an empty or non-string answer as not found", async () => {
    const { invokeNative } = fakeInvoke({ native_locate_tool: "", native_gjc_resolve: null });
    const probe = nativeEnvironmentContext({ modelPreset: "x", invokeNative });
    await expect(probe.locate("bun")).resolves.toBeUndefined();
    await expect(probe.locateGjc()).resolves.toBeUndefined();
  });

  it("reads the shebang flag of the first path entry", async () => {
    const script = fakeInvoke({
      native_path_info: [{ path: "/a", kind: "file", executable: true, shebang: true }],
    });
    await expect(
      nativeEnvironmentContext({ modelPreset: "x", invokeNative: script.invokeNative }).isScript("/a"),
    ).resolves.toBe(true);
    expect(script.calls[0]).toEqual({ command: "native_path_info", args: { paths: ["/a"] } });
    const binary = fakeInvoke({
      native_path_info: [{ path: "/a", kind: "file", executable: true, shebang: false }],
    });
    await expect(
      nativeEnvironmentContext({ modelPreset: "x", invokeNative: binary.invokeNative }).isScript("/a"),
    ).resolves.toBe(false);
  });

  it("maps probe results and distinguishes an absent program", async () => {
    const present = fakeInvoke({
      native_run_probe: { found: true, exitCode: 3, stdout: "out", stderr: "err" },
    });
    await expect(
      nativeEnvironmentContext({ modelPreset: "x", invokeNative: present.invokeNative }).run("/bin/x", ["--version"]),
    ).resolves.toEqual({ found: true, exitCode: 3, stdout: "out", stderr: "err" });
    expect(present.calls[0]).toEqual({
      command: "native_run_probe",
      args: { program: "/bin/x", args: ["--version"] },
    });
    const absent = fakeInvoke({ native_run_probe: { found: false } });
    await expect(
      nativeEnvironmentContext({ modelPreset: "x", invokeNative: absent.invokeNative }).run("/bin/x", []),
    ).resolves.toEqual({ found: false });
  });

  it("passes the chosen preset and whether GJC is required into the report", async () => {
    const { invokeNative } = fakeInvoke({
      native_locate_tool: "",
      native_gjc_resolve: "",
      native_path_info: [],
      native_run_probe: { found: false },
      native_gjc_models_file: "profiles:\n  goat:\n",
    });
    const report = await checkEnvironment(
      nativeEnvironmentContext({ modelPreset: "goat", gjcRequired: false, invokeNative }),
      () => 9,
    );
    expect(report.ready).toBe(true);
    expect(report.checkedAtMs).toBe(9);
    expect(report.rows.find((row) => row.id === "model-preset")).toMatchObject({
      status: "ok",
      detail: "goat · models.yml",
    });
    expect(report.rows.map((row) => row.id)).toEqual(["gjc", "model-preset", "gh", "tailscale"]);
  });

  it("surfaces a native failure instead of reporting a ready environment", async () => {
    const { invokeNative } = fakeInvoke({ native_locate_tool: new Error("denied") });
    await expect(
      checkEnvironment(nativeEnvironmentContext({ modelPreset: "x", invokeNative })),
    ).rejects.toThrow("denied");
  });
});

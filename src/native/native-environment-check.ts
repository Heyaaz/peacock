import { invoke } from "@tauri-apps/api/core";
import { BUILT_IN_MODEL_PRESETS } from "../../shared/agent-contract";
import {
  ENVIRONMENT_MINIMUM_VERSIONS,
  environmentReady,
  type EnvironmentCheckId,
  type EnvironmentCheckRow,
  type EnvironmentProblem,
  type EnvironmentReport,
} from "../../shared/environment-check";
import { compareGjcVersions } from "../../shared/gjc-version";
import { SIGN_IN_PROVIDERS } from "../../shared/onboarding";
import { readProviderAvailability } from "../../shared/provider-availability";

export type CommandResult =
  | { found: false }
  | { found: true; exitCode: number; stdout: string; stderr: string };

export type CommandRunner = (
  executable: string,
  args: readonly string[],
) => Promise<CommandResult>;

export interface EnvironmentProbeContext {
  locate(
    name: string,
    extraCandidates?: readonly string[],
  ): Promise<string | undefined>;
  locateGjc(): Promise<string | undefined>;
  isScript(executable: string): Promise<boolean>;
  run: CommandRunner;
  modelPreset: string;
  readModelsFile(): Promise<string | undefined>;
  gjcRequired?: boolean;
}

interface Finding<P extends EnvironmentProblem> {
  problem?: P;
  detail?: string;
  providerAuthentication?: EnvironmentCheckRow["providerAuthentication"];
}

interface EnvironmentCheckDefinition<P extends EnvironmentProblem> {
  id: EnvironmentCheckId;
  required: boolean | "gjc";
  applies?(context: EnvironmentProbeContext): Promise<boolean>;
  probe(context: EnvironmentProbeContext): Promise<Finding<P>>;
  fixes: Record<P, string>;
}

export interface EnvironmentCheck {
  id: EnvironmentCheckId;
  check(
    context: EnvironmentProbeContext,
  ): Promise<EnvironmentCheckRow | undefined>;
}

function defineCheck<P extends EnvironmentProblem>(
  definition: EnvironmentCheckDefinition<P>,
): EnvironmentCheck {
  return {
    id: definition.id,
    check: async (context) =>
      definition.applies && !(await definition.applies(context))
        ? undefined
        : row(definition, await definition.probe(context), definition.required === "gjc" ? context.gjcRequired !== false : definition.required),
  };
}

function row<P extends EnvironmentProblem>(
  definition: EnvironmentCheckDefinition<P>,
  finding: Finding<P>,
  required: boolean,
): EnvironmentCheckRow {
  const base = {
    id: definition.id,
    required,
    ...(finding.detail ? { detail: finding.detail } : {}),
    ...(finding.providerAuthentication
      ? { providerAuthentication: finding.providerAuthentication }
      : {}),
  };
  if (!finding.problem) return { ...base, status: "ok" };
  return {
    ...base,
    status:
      required && finding.problem === "not-found"
        ? "missing"
        : "warning",
    problem: finding.problem,
    fix: definition.fixes[finding.problem],
  };
}

const VERSION = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/u;
const BUN_INSTALL = "curl -fsSL https://bun.sh/install | bash";
const GJC_INSTALL =
  "curl -fsSL https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/main/scripts/install.sh | sh";
const TAILSCALE_APP_CLI =
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

async function versionFinding(
  context: EnvironmentProbeContext,
  id: EnvironmentCheckId,
  executable: string | undefined,
): Promise<Finding<"not-found" | "too-old" | "unreadable">> {
  if (!executable) return { problem: "not-found" };
  const result = await context.run(executable, ["--version"]);
  if (!result.found) return { problem: "not-found" };
  const version =
    result.exitCode === 0 ? VERSION.exec(result.stdout)?.[0] : undefined;
  if (!version) return { problem: "unreadable", detail: executable };
  const detail = `${version} · ${executable}`;
  const minimum = ENVIRONMENT_MINIMUM_VERSIONS[id];
  if (minimum && compareGjcVersions(version, minimum) < 0)
    return { problem: "too-old", detail };
  return { detail };
}

export function configuredProfileIds(source: string): string[] {
  const ids: string[] = [];
  let inProfiles = false;
  for (const line of source.split("\n")) {
    if (/^\S/u.test(line)) {
      inProfiles = /^profiles:\s*$/u.test(line);
      continue;
    }
    const id = inProfiles
      ? /^ {2}([^\s#][^:]*):\s*$/u.exec(line)?.[1]
      : undefined;
    if (id) ids.push(id.trim().replace(/^["']|["']$/gu, ""));
  }
  return ids;
}

export const ENVIRONMENT_CHECKS: readonly EnvironmentCheck[] = [
  defineCheck({
    id: "bun",
    required: "gjc",
    applies: async (context) => {
      const gjc = await context.locateGjc();
      return gjc ? context.isScript(gjc) : false;
    },
    probe: async (context) =>
      versionFinding(context, "bun", await context.locate("bun")),
    fixes: {
      "not-found": BUN_INSTALL,
      "too-old": "bun upgrade",
      unreadable: BUN_INSTALL,
    },
  }),
  defineCheck({
    id: "gjc",
    required: "gjc",
    probe: async (context) =>
      versionFinding(context, "gjc", await context.locateGjc()),
    fixes: {
      "not-found": GJC_INSTALL,
      "too-old": "gjc update",
      unreadable: GJC_INSTALL,
    },
  }),
  defineCheck({
    id: "provider-login",
    required: "gjc",
    applies: async (context) => Boolean(await context.locateGjc()),
    probe: async (
      context,
    ): Promise<Finding<"no-provider" | "provider-unreadable">> => {
      const gjc = await context.locateGjc();
      const availability = gjc
        ? await readProviderAvailability(context.run, gjc)
        : undefined;
      if (!availability) return { problem: "provider-unreadable" };
      return {
        ...(!availability.hasAvailableModels
          ? { problem: "no-provider" as const }
          : {}),
        providerAuthentication: availability.connectionKind,
      };
    },
    fixes: {
      "no-provider": "gjc auth-broker login <provider>",
      "provider-unreadable": "gjc models",
    },
  }),
  defineCheck({
    id: "model-preset",
    required: false,
    probe: async (context): Promise<Finding<"unknown-preset">> => {
      const preset = context.modelPreset;
      const models = await context.readModelsFile();
      if (models && configuredProfileIds(models).includes(preset))
        return { detail: `${preset} · models.yml` };
      if (
        (BUILT_IN_MODEL_PRESETS as readonly string[]).includes(preset) ||
        SIGN_IN_PROVIDERS.some((provider) => provider.preset === preset)
      )
        return { detail: preset };
      return { problem: "unknown-preset", detail: preset };
    },
    fixes: { "unknown-preset": "${EDITOR:-nano} ~/.gjc/agent/models.yml" },
  }),
  defineCheck({
    id: "gh",
    required: false,
    probe: async (context): Promise<Finding<"not-found" | "signed-out">> => {
      const gh = await context.locate("gh");
      if (!gh) return { problem: "not-found" };
      const result = await context.run(gh, [
        "auth",
        "status",
        "--hostname",
        "github.com",
      ]);
      if (!result.found) return { problem: "not-found" };
      if (result.exitCode !== 0) return { problem: "signed-out", detail: gh };
      const account = /account (\S+)/u.exec(
        `${result.stdout}\n${result.stderr}`,
      )?.[1];
      return { detail: account ? `github.com · ${account}` : "github.com" };
    },
    fixes: { "not-found": "brew install gh", "signed-out": "gh auth login" },
  }),
  defineCheck({
    id: "tailscale",
    required: false,
    probe: async (context): Promise<Finding<"not-found" | "not-running">> => {
      const tailscale = await context.locate("tailscale", [TAILSCALE_APP_CLI]);
      if (!tailscale) return { problem: "not-found" };
      const result = await context.run(tailscale, ["status", "--json"]);
      if (!result.found) return { problem: "not-found" };
      let state: unknown;
      try {
        state = (JSON.parse(result.stdout) as { BackendState?: unknown })
          .BackendState;
      } catch {
        state = undefined;
      }
      if (state === "Running") return { detail: "Running" };
      return {
        problem: "not-running",
        ...(typeof state === "string" ? { detail: state } : {}),
      };
    },
    fixes: {
      "not-found": "brew install --cask tailscale",
      "not-running": "tailscale up",
    },
  }),
];

export async function checkEnvironment(
  context: EnvironmentProbeContext,
  now: () => number = Date.now,
): Promise<EnvironmentReport> {
  const rows = (
    await Promise.all(
      ENVIRONMENT_CHECKS.map((definition) => definition.check(context)),
    )
  ).filter((row): row is EnvironmentCheckRow => row !== undefined);
  return { rows, ready: environmentReady(rows), checkedAtMs: now() };
}

function field(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export interface NativeProbeSettings {
  modelPreset: string;
  gjcRequired?: boolean;
  invokeNative?: typeof invoke;
}

export function nativeEnvironmentContext(settings: NativeProbeSettings): EnvironmentProbeContext {
  const invokeNative = settings.invokeNative ?? invoke;
  return {
    ...(settings.gjcRequired !== undefined ? { gjcRequired: settings.gjcRequired } : {}),
    locate: async (name, extraCandidates = []) => {
      const found = await invokeNative<unknown>("native_locate_tool", {
        name,
        extra: [...extraCandidates],
      });
      return typeof found === "string" && found ? found : undefined;
    },
    locateGjc: async () => {
      const found = await invokeNative<unknown>("native_gjc_resolve", {});
      return typeof found === "string" && found ? found : undefined;
    },
    isScript: async (executable) => {
      const info = await invokeNative<unknown>("native_path_info", { paths: [executable] });
      return field(Array.isArray(info) ? info[0] : undefined)?.shebang === true;
    },
    run: async (executable, args) => {
      const raw = field(
        await invokeNative<unknown>("native_run_probe", { program: executable, args: [...args] }),
      );
      if (!raw || raw.found !== true) return { found: false };
      return {
        found: true,
        exitCode: typeof raw.exitCode === "number" ? raw.exitCode : -1,
        stdout: typeof raw.stdout === "string" ? raw.stdout : "",
        stderr: typeof raw.stderr === "string" ? raw.stderr : "",
      };
    },
    modelPreset: settings.modelPreset,
    readModelsFile: async () => {
      const text = await invokeNative<unknown>("native_gjc_models_file", {});
      return typeof text === "string" ? text : undefined;
    },
  };
}

import { GJC_MINIMUM_VERSION } from "./gjc-version.js";

export const BUN_MINIMUM_VERSION = "1.4.0";

export type EnvironmentCheckId =
  "bun" | "gjc" | "provider-login" | "model-preset" | "gh" | "tailscale";

export type EnvironmentProblem =
  | "not-found"
  | "too-old"
  | "unreadable"
  | "unknown-preset"
  | "signed-out"
  | "no-provider"
  | "provider-unreadable"
  | "not-running";

export const ENVIRONMENT_MINIMUM_VERSIONS: Partial<
  Record<EnvironmentCheckId, string>
> = { bun: BUN_MINIMUM_VERSION, gjc: GJC_MINIMUM_VERSION };

export type EnvironmentCheckRow = {
  id: EnvironmentCheckId;
  required: boolean;
  detail?: string;
  providerAuthentication?: "unknown";
} & (
  | { status: "ok" }
  | {
      status: "missing" | "warning";
      problem: EnvironmentProblem;
      fix: string;
    }
);

export interface EnvironmentReport {
  rows: EnvironmentCheckRow[];
  ready: boolean;
  checkedAtMs: number;
}

export function environmentReady(
  rows: readonly EnvironmentCheckRow[],
): boolean {
  return rows.every((row) => !row.required || row.status === "ok");
}

export function launchCheckSatisfied(
  rows: readonly EnvironmentCheckRow[],
): boolean {
  return environmentReady(rows.filter((row) => row.id !== "provider-login"));
}

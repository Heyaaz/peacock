export type AppUpdateStatus =
  | { state: "unchecked"; currentVersion: string }
  | {
      state: "current";
      currentVersion: string;
      latestVersion: string;
      checkedAtMs: number;
    }
  | {
      state: "available";
      currentVersion: string;
      latestVersion: string;
      releaseUrl: string;
      checkedAtMs: number;
      asset?: AppUpdateAsset;
    }
  | {
      state: "unknown";
      currentVersion: string;
      reason: AppUpdateUnknownReason;
      checkedAtMs: number;
    };

export interface AppUpdateAsset {
  archiveUrl: string;
  checksumUrl: string;
  archiveName: string;
}

export type AppUpdateInstallResult = { state: "restarting"; version: string };

export type AppUpdateUnknownReason =
  | "no-repository"
  | "not-found"
  | "rate-limited"
  | "unreachable"
  | "invalid-response";

export type AvailableAppUpdate = Extract<AppUpdateStatus, { state: "available" }>;

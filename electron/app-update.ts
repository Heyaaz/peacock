import type {
  AppUpdateAsset,
  AppUpdateStatus,
  AppUpdateUnknownReason,
  AvailableAppUpdate,
} from "../shared/app-update.js";
import { compareGjcVersions } from "../shared/gjc-version.js";

export interface GithubRepository {
  owner: string;
  repo: string;
}

export type ReleaseFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

const RELEASE_TIMEOUT_MS = 10_000;
const VERSION_TAG = /^v?\d+\.\d+\.\d+/u;

export function githubRepository(
  repository: unknown,
): GithubRepository | undefined {
  const url =
    typeof repository === "string"
      ? repository
      : repository && typeof repository === "object"
        ? (repository as { url?: unknown }).url
        : undefined;
  if (typeof url !== "string") return undefined;
  const match =
    /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/u.exec(url.trim()) ??
    /^(?:github:)?([\w.-]+)\/([\w.-]+)$/u.exec(url.trim());
  if (!match) return undefined;
  return { owner: match[1]!, repo: match[2]! };
}

export async function checkLatestRelease(input: {
  currentVersion: string;
  repository: GithubRepository | undefined;
  fetch: ReleaseFetch;
  now?: () => number;
}): Promise<AppUpdateStatus> {
  const { currentVersion, repository } = input;
  const checkedAtMs = (input.now ?? Date.now)();
  const unknown = (reason: AppUpdateUnknownReason): AppUpdateStatus => ({
    state: "unknown",
    currentVersion,
    reason,
    checkedAtMs,
  });
  if (!repository) return unknown("no-repository");
  let response: Awaited<ReturnType<ReleaseFetch>>;
  try {
    response = await input.fetch(
      `https://api.github.com/repos/${repository.owner}/${repository.repo}/releases/latest`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": `Peacock/${currentVersion}`,
        },
        signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
      },
    );
  } catch {
    return unknown("unreachable");
  }
  if (response.status === 404) return unknown("not-found");
  if (response.status === 403 || response.status === 429)
    return unknown("rate-limited");
  if (response.status < 200 || response.status >= 300)
    return unknown("unreachable");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return unknown("invalid-response");
  }
  const release =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const tag = release.tag_name;
  if (typeof tag !== "string" || !VERSION_TAG.test(tag))
    return unknown("invalid-response");
  const latestVersion = tag.replace(/^v/u, "");
  if (compareGjcVersions(latestVersion, currentVersion) <= 0)
    return { state: "current", currentVersion, latestVersion, checkedAtMs };
  const releaseUrl =
    typeof release.html_url === "string" &&
    release.html_url.startsWith(
      `https://github.com/${repository.owner}/${repository.repo}/`,
    )
      ? release.html_url
      : `https://github.com/${repository.owner}/${repository.repo}/releases/tag/${encodeURIComponent(tag)}`;
  const asset = releaseAsset(release, repository);
  return {
    state: "available",
    currentVersion,
    latestVersion,
    releaseUrl,
    checkedAtMs,
    ...(asset ? { asset } : {}),
  };
}

export function releaseAsset(
  release: Record<string, unknown>,
  repository: GithubRepository,
): AppUpdateAsset | undefined {
  const prefix = `https://github.com/${repository.owner}/${repository.repo}/releases/download/`;
  const entryName = (entry: unknown): string | undefined => {
    if (!entry || typeof entry !== "object" || !("name" in entry))
      return undefined;
    return typeof entry.name === "string" ? entry.name : undefined;
  };
  const entryUrl = (entry: unknown): string | undefined => {
    if (!entry || typeof entry !== "object" || !("browser_download_url" in entry))
      return undefined;
    const url = entry.browser_download_url;
    return typeof url === "string" && url.startsWith(prefix) ? url : undefined;
  };
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const archive = assets.find((entry) => {
    const name = entryName(entry);
    return (
      name !== undefined &&
      name.endsWith(".zip") &&
      /darwin|macos|mac/iu.test(name)
    );
  });
  const archiveName = entryName(archive);
  const archiveUrl = entryUrl(archive);
  if (!archiveName || !archiveUrl) return undefined;
  const checksum = assets.find(
    (entry) => entryName(entry) === `${archiveName}.sha256`,
  );
  const checksumUrl = entryUrl(checksum);
  if (!checksumUrl) return undefined;
  return { archiveName, archiveUrl, checksumUrl };
}

export interface AppUpdateMonitorOptions {
  currentVersion: string;
  repository: GithubRepository | undefined;
  fetch: ReleaseFetch;
  announced: { get(): string | undefined; set(version: string): void };
  notify(update: AvailableAppUpdate): void;
  now?: () => number;
}

export class AppUpdateMonitor {
  private latest: AppUpdateStatus;
  private inFlight: Promise<AppUpdateStatus> | undefined;
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(private readonly options: AppUpdateMonitorOptions) {
    this.latest = { state: "unchecked", currentVersion: options.currentVersion };
  }

  status(): AppUpdateStatus {
    return this.latest;
  }

  check(options: { notify: boolean }): Promise<AppUpdateStatus> {
    this.inFlight ??= this.run(options.notify).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  startAutomaticChecks(
    enabled: () => boolean,
    schedule: { firstDelayMs: number; intervalMs: number },
  ): void {
    const tick = () => {
      if (enabled()) void this.check({ notify: true });
    };
    this.timers.push(
      setTimeout(tick, schedule.firstDelayMs),
      setInterval(tick, schedule.intervalMs),
    );
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  private async run(notify: boolean): Promise<AppUpdateStatus> {
    const status = await checkLatestRelease(this.options);
    this.latest = status;
    if (status.state !== "available") return status;
    const announced = this.options.announced.get();
    if (announced && compareGjcVersions(status.latestVersion, announced) <= 0)
      return status;
    try {
      this.options.announced.set(status.latestVersion);
    } catch (error) {
      console.error("App update: could not record the announced version", error);
    }
    if (notify) this.options.notify(status);
    return status;
  }
}

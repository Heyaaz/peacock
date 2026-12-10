import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WatchState } from "../shared/watch-ipc.js";
import type { WatchNotice } from "./watch-delivery.js";
import type { CommandRunner } from "./repo-service.js";
import {
  validateFindingIds,
  validateDigestCadence,
  validatePullWatchInput,
  validateWatchDelivery,
  validateWatchFeedback,
  validateWatchMute,
  validateWatchOptions,
  WatchService,
} from "./watch-service.js";

const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");

let directory: string;
let now: number;
let answers: Array<unknown | Error>;
let calls: Array<{ file: string; args: readonly string[]; env?: Readonly<Record<string, string>> }>;
let notified: WatchState[];
let notices: WatchNotice[];

const run: CommandRunner = async (file, args, options) => {
  calls.push({ file, args, env: options?.env });
  const answer = answers.shift();
  if (answer === undefined) throw new Error("no answer queued");
  if (answer instanceof Error) throw answer;
  return { stdout: JSON.stringify(answer), stderr: "" };
};

function pull(extra: Record<string, unknown> = {}) {
  return {
    number: 12,
    title: "Add widget",
    url: "https://github.com/acme/widgets/pull/12",
    state: "OPEN",
    author: { login: "me" },
    headRefOid: "aaa",
    statusCheckRollup: [],
    reviews: [],
    ...extra,
  };
}

const check = (name: string, conclusion: string) => ({ name, status: "COMPLETED", conclusion });

function service(extra: Partial<ConstructorParameters<typeof WatchService>[0]> = {}): WatchService {
  let id = 0;
  return new WatchService({
    directory,
    ghExecutable: "/usr/bin/gh",
    run,
    now: () => now,
    newId: () => `00000000-0000-4000-8000-${String((id += 1)).padStart(12, "0")}`,
    notify: (state) => notified.push(state),
    announce: (notice) => notices.push(notice),
    ...extra,
  });
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "peacock-watch-"));
  now = T0;
  answers = [];
  calls = [];
  notified = [];
  notices = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

describe("WatchService", () => {
  it("records a baseline on the first look and finds what changes after it", async () => {
    const watches = service();
    const created = await watches.create({ repo: "acme/widgets", number: 12, title: "Add widget", workspace: "/tmp/w" });
    expect(created).toMatchObject({ status: "active", baselined: false, ci: true, reviews: true, url: "https://github.com/acme/widgets/pull/12" });

    answers.push(pull({ statusCheckRollup: [check("lint", "FAILURE")] }));
    await watches.tick();
    expect(calls[0]).toMatchObject({
      file: "/usr/bin/gh",
      args: ["pr", "view", "12", "--repo", "acme/widgets", "--json", "number,title,url,state,author,headRefOid,statusCheckRollup,reviews"],
    });
    expect(calls[0].env).toMatchObject({ GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" });
    let state = await watches.read();
    expect(state.watches[0]).toMatchObject({ baselined: true, lastCheckedAt: new Date(T0).toISOString() });
    expect(state.findings).toEqual([]);

    // not due yet: no gh call
    now = T0 + HOUR / 2;
    await watches.tick();
    expect(calls).toHaveLength(1);

    now = T0 + HOUR;
    answers.push(
      pull({
        statusCheckRollup: [check("lint", "FAILURE"), check("build", "FAILURE")],
        reviews: [{ id: "PRR_1", author: { login: "alice" }, state: "CHANGES_REQUESTED", body: "Split it" }],
      }),
    );
    await watches.tick();
    state = await watches.read();
    expect(state.findings.map((finding) => finding.check ?? finding.reviewer).sort()).toEqual(["alice", "build"]);
    expect(notified.at(-1)?.findings).toHaveLength(2);

    now = T0 + 2 * HOUR;
    answers.push(pull({ statusCheckRollup: [check("lint", "FAILURE"), check("build", "SUCCESS")] }));
    await watches.tick();
    state = await watches.read();
    expect(state.findings.find((finding) => finding.check === "build")?.resolution).toBe("passed");
  });

  it("writes each watch's look and findings to one file another instance reads back", async () => {
    const first = service();
    const created = await first.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    answers.push(pull());
    await first.tick();
    now = T0 + HOUR;
    answers.push(pull({ statusCheckRollup: [check("build", "FAILURE")] }));
    await first.tick();
    const names = (await readdir(directory)).filter((name) => name !== "config.json").sort();
    expect(names).toEqual([`${created.id}.json`]);
    const stored = JSON.parse(await readFile(path.join(directory, names[0]), "utf8"));
    expect(stored).toMatchObject({ version: 1, watch: { id: created.id }, snapshot: { headSha: "aaa" } });
    expect(stored.findings).toHaveLength(1);

    await writeFile(path.join(directory, "00000000-0000-4000-8000-999999999999.json"), "{not json");
    const second = service();
    const state = await second.read();
    expect(state.watches.map((watch) => watch.id)).toEqual([created.id]);
    expect(state.findings).toHaveLength(1);
  });

  it("is one watch per pull request, and asking again turns an ended one back on", async () => {
    const watches = service();
    const created = await watches.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    answers.push(pull({ state: "MERGED" }));
    await watches.tick();
    expect((await watches.read()).watches[0]).toMatchObject({ status: "ended", endReason: "merged" });
    now = T0 + 2 * HOUR;
    await watches.tick();
    expect(calls).toHaveLength(1);

    const again = await watches.create({ repo: "ACME/widgets", number: 12, title: "Reopened" });
    expect(again).toMatchObject({ id: created.id, status: "active", title: "Reopened" });
    expect(again.endReason).toBeUndefined();
    expect((await watches.read()).watches).toHaveLength(1);
  });

  it("pauses without a login and keeps trying quietly while offline", async () => {
    const watches = service();
    await watches.create({ repo: "acme/widgets", number: 12, title: "" });
    answers.push(Object.assign(new Error("connect: network is unreachable"), {}));
    await watches.tick();
    let [watch] = (await watches.read()).watches;
    expect(watch).toMatchObject({ status: "active", nextCheckAt: new Date(T0 + 10 * 60_000).toISOString() });
    expect(watch.lastError).toMatch(/unreachable/u);

    now = T0 + 10 * 60_000;
    answers.push(new Error("To get started with GitHub CLI, please run:  gh auth login"));
    await watches.tick();
    [watch] = (await watches.read()).watches;
    expect(watch).toMatchObject({ status: "paused", pauseReason: "unauthenticated" });
    expect((await watches.read()).findings).toEqual([]);

    now = T0 + 5 * HOUR;
    await watches.tick();
    expect(calls).toHaveLength(2);
    await watches.resume(watch.id);
    answers.push(pull());
    await watches.tick();
    expect(calls).toHaveLength(3);
    expect((await watches.read()).watches[0].status).toBe("active");
  });

  it("does not look while the switch is off, and remembers the switch", async () => {
    const watches = service();
    await watches.create({ repo: "acme/widgets", number: 12, title: "" });
    expect(await watches.setEnabled(false)).toBe(false);
    await watches.tick();
    expect(calls).toHaveLength(0);
    expect((await service().read()).enabled).toBe(false);
    await watches.setEnabled(true);
    answers.push(pull());
    await watches.tick();
    expect(calls).toHaveLength(1);
  });

  it("drops a look that lands after the watch was removed", async () => {
    let release: (value: { stdout: string; stderr: string }) => void = () => undefined;
    const slow: CommandRunner = () => new Promise((resolve) => (release = resolve));
    const watches = service({ run: slow });
    const created = await watches.create({ repo: "acme/widgets", number: 12, title: "" });
    const looking = watches.tick();
    await vi.waitFor(() => expect(release).not.toBe(undefined));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await watches.remove(created.id);
    release({ stdout: JSON.stringify(pull()), stderr: "" });
    await looking;
    expect((await watches.read()).watches).toEqual([]);
    expect(await readdir(directory)).toEqual(["config.json"]);
  });

  it("turns feedback into mutes and stops reporting the muted check", async () => {
    const watches = service();
    await watches.create({ repo: "acme/widgets", number: 12, title: "" });
    answers.push(pull());
    await watches.tick();
    now = T0 + HOUR;
    answers.push(pull({ statusCheckRollup: [check("flaky", "FAILURE")] }));
    await watches.tick();
    const [finding] = (await watches.read()).findings;
    await watches.feedback({ findingId: finding.id, verdict: "not-useful", reasons: ["mute-check"], note: "늘 깨짐" });
    let state = await watches.read();
    expect(state.watches[0]).toMatchObject({ mutes: [{ kind: "check", name: "flaky" }], notes: ["늘 깨짐"] });
    expect(state.findings[0].dismissedAt).toBeDefined();

    now = T0 + 2 * HOUR;
    answers.push(pull({ headRefOid: "bbb", statusCheckRollup: [check("flaky", "FAILURE")] }));
    await watches.tick();
    state = await watches.read();
    expect(state.findings).toHaveLength(1);

    await watches.unmute(state.watches[0].id, { kind: "check", name: "flaky" });
    expect((await watches.read()).watches[0].mutes).toEqual([]);
    await expect(watches.feedback({ findingId: "nope", verdict: "useful" })).rejects.toThrow(/not found/u);
  });

  it("marks findings seen and dismisses them", async () => {
    const watches = service();
    await watches.create({ repo: "acme/widgets", number: 12, title: "" });
    answers.push(pull());
    await watches.tick();
    now = T0 + HOUR;
    answers.push(pull({ reviews: [{ id: "r1", author: { login: "alice" }, state: "APPROVED" }] }));
    await watches.tick();
    const [finding] = (await watches.read()).findings;
    const before = notified.length;
    await watches.markSeen([finding.id, "unknown"]);
    expect((await watches.read()).findings[0].seenAt).toBe(new Date(now).toISOString());
    expect(notified.length).toBe(before + 1);
    await watches.markSeen([finding.id]);
    expect(notified.length).toBe(before + 1);
    await watches.dismiss(finding.id);
    expect((await watches.read()).findings[0].dismissedAt).toBeDefined();
  });

  it("looks once shortly after the Mac wakes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const watches = service({ startDelayMs: 1_000, wakeDelayMs: 500, tickMs: 60_000 });
    await watches.setEnabled(false);
    watches.wake(); // not started: nothing
    watches.start();
    await watches.setEnabled(true);
    await watches.create({ repo: "acme/widgets", number: 12, title: "" });
    answers.push(pull());
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    now = T0 + 2 * HOUR;
    answers.push(pull());
    watches.wake();
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    watches.stop();
  });
});

describe("delivery", () => {
  async function watchWithFindings(watches: WatchService, delivery?: "immediate" | "digest" | "silent") {
    const created = await watches.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    if (delivery) await watches.setDelivery(created.id, delivery);
    answers.push(pull());
    await watches.tick();
    return created;
  }

  it("tells the person once for each finding of an immediate watch", async () => {
    const watches = service();
    await watchWithFindings(watches);
    expect(notices).toEqual([]);
    now = T0 + HOUR;
    answers.push(
      pull({
        statusCheckRollup: [check("build", "FAILURE")],
        reviews: [{ id: "r1", author: { login: "alice" }, state: "APPROVED" }],
      }),
    );
    await watches.tick();
    expect(notices.map((notice) => notice.kind === "finding" && (notice.finding.check ?? notice.finding.reviewer))).toEqual([
      "build",
      "alice",
    ]);
    expect(notices[0]).toMatchObject({ kind: "finding", watch: { repo: "acme/widgets", number: 12 } });
    // the same state again tells nothing
    now = T0 + 2 * HOUR;
    answers.push(
      pull({
        statusCheckRollup: [check("build", "FAILURE")],
        reviews: [{ id: "r1", author: { login: "alice" }, state: "APPROVED" }],
      }),
    );
    await watches.tick();
    expect(notices).toHaveLength(2);
  });

  it("keeps a silent watch's findings to the inbox", async () => {
    const watches = service();
    await watchWithFindings(watches, "silent");
    now = T0 + HOUR;
    answers.push(pull({ statusCheckRollup: [check("build", "FAILURE")] }));
    await watches.tick();
    expect(notices).toEqual([]);
    expect((await watches.read()).findings[0].delivery).toBe("silent");
  });

  it("gathers digest findings on the cadence into one digest and one notice", async () => {
    const watches = service();
    await watchWithFindings(watches, "digest");
    let state = await watches.read();
    expect(state).toMatchObject({
      digestCadence: "every-4h",
      lastDigestAt: new Date(T0).toISOString(),
      nextDigestAt: new Date(T0 + 4 * HOUR).toISOString(),
    });
    now = T0 + HOUR;
    answers.push(
      pull({
        statusCheckRollup: [check("build", "FAILURE")],
        reviews: [{ id: "r1", author: { login: "alice" }, state: "COMMENTED" }],
      }),
    );
    await watches.tick();
    expect(notices).toEqual([]);
    state = await watches.read();
    expect(state.findings.map((finding) => [finding.delivery, finding.digestId])).toEqual([
      ["digest", undefined],
      ["digest", undefined],
    ]);

    now = T0 + 4 * HOUR;
    answers.push(
      pull({
        statusCheckRollup: [check("build", "FAILURE")],
        reviews: [{ id: "r1", author: { login: "alice" }, state: "COMMENTED" }],
      }),
    );
    await watches.tick();
    expect(notices).toEqual([{ kind: "digest", count: 2 }]);
    state = await watches.read();
    const [digestId] = new Set(state.findings.map((finding) => finding.digestId));
    expect(digestId).toBeDefined();
    expect(state.findings.every((finding) => finding.digestId === digestId && finding.digestedAt === new Date(now).toISOString())).toBe(
      true,
    );
    expect(state.nextDigestAt).toBe(new Date(T0 + 8 * HOUR).toISOString());

    // nothing waiting: the clock moves and nobody is told
    now = T0 + 8 * HOUR;
    answers.push(
      pull({
        statusCheckRollup: [check("build", "FAILURE")],
        reviews: [{ id: "r1", author: { login: "alice" }, state: "COMMENTED" }],
      }),
    );
    await watches.tick();
    expect(notices).toHaveLength(1);
    expect((await watches.read()).lastDigestAt).toBe(new Date(T0 + 8 * HOUR).toISOString());
  });

  it("does not tell about a digest the person has already read", async () => {
    const watches = service();
    await watchWithFindings(watches, "digest");
    now = T0 + HOUR;
    answers.push(pull({ statusCheckRollup: [check("build", "FAILURE")] }));
    await watches.tick();
    await watches.markSeen((await watches.read()).findings.map((finding) => finding.id));
    now = T0 + 4 * HOUR;
    answers.push(pull({ statusCheckRollup: [check("build", "FAILURE")] }));
    await watches.tick();
    expect(notices).toEqual([]);
    expect((await watches.read()).findings[0].digestId).toBeDefined();
  });

  it("keeps the cadence and the digest clock across restarts, and sends nothing while switched off", async () => {
    const first = service();
    await first.read();
    expect(await first.setDigestCadence("daily")).toBe("daily");
    const second = service();
    expect(await second.read()).toMatchObject({
      digestCadence: "daily",
      lastDigestAt: new Date(T0).toISOString(),
      nextDigestAt: new Date(T0 + 24 * HOUR).toISOString(),
    });
    await second.setEnabled(false);
    now = T0 + 25 * HOUR;
    await second.tick();
    expect((await second.read()).lastDigestAt).toBe(new Date(T0).toISOString());
  });

  it("checks deliveries and cadences", () => {
    expect(validateWatchDelivery("digest")).toBe("digest");
    expect(() => validateWatchDelivery("loud")).toThrow();
    expect(validateDigestCadence("twice-daily")).toBe("twice-daily");
    expect(() => validateDigestCadence("weekly")).toThrow();
  });
});

describe("watch input validation", () => {
  it("accepts a GitHub pull request and nothing that could become a gh argument", () => {
    expect(validatePullWatchInput({ repo: "acme/widgets", number: 3, title: "a\nb", workspace: "/tmp/x" })).toEqual({
      repo: "acme/widgets",
      number: 3,
      title: "a b",
      workspace: "/tmp/x",
    });
    for (const repo of ["acme", "acme/widgets/x", "-x/y", "acme/--json", "a b/c"])
      expect(() => validatePullWatchInput({ repo, number: 3 })).toThrow();
    for (const number of [0, -1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1])
      expect(() => validatePullWatchInput({ repo: "acme/widgets", number })).toThrow();
  });

  it("checks options, mutes, ids and feedback", () => {
    expect(validateWatchOptions({ ci: true, reviews: false })).toEqual({ ci: true, reviews: false });
    expect(() => validateWatchOptions({ ci: false, reviews: false })).toThrow();
    expect(validateWatchMute({ kind: "reviewer", login: "bob" })).toEqual({ kind: "reviewer", login: "bob" });
    expect(() => validateWatchMute({ kind: "check", name: "" })).toThrow();
    expect(() => validateFindingIds("x")).toThrow();
    expect(() => validateFindingIds(Array.from({ length: 501 }, () => "x"))).toThrow();
    expect(validateWatchFeedback({ findingId: "f", verdict: "not-useful", reasons: ["mute-check"], note: "x" })).toEqual({
      findingId: "f",
      verdict: "not-useful",
      reasons: ["mute-check"],
      note: "x",
    });
    expect(() => validateWatchFeedback({ findingId: "f", verdict: "meh" })).toThrow();
    expect(() => validateWatchFeedback({ findingId: "f", verdict: "useful", reasons: ["delete-repo"] })).toThrow();
    expect(() => validateWatchFeedback({ findingId: "f", verdict: "useful", note: 3 })).toThrow();
  });
});

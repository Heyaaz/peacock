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

  it("tells the person once for a look of an immediate watch, with everything it found", async () => {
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
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "findings", watch: { repo: "acme/widgets", number: 12 } });
    expect(
      notices[0].kind === "findings" && notices[0].findings.map((finding) => finding.check ?? finding.reviewer),
    ).toEqual(["build", "alice"]);
    // the same state again tells nothing
    now = T0 + 2 * HOUR;
    answers.push(
      pull({
        statusCheckRollup: [check("build", "FAILURE")],
        reviews: [{ id: "r1", author: { login: "alice" }, state: "APPROVED" }],
      }),
    );
    await watches.tick();
    expect(notices).toHaveLength(1);
  });

  it("sends one notice, not one for each job, when a matrix of CI jobs fails in one look", async () => {
    const watches = service();
    await watchWithFindings(watches);
    now = T0 + HOUR;
    answers.push(
      pull({ statusCheckRollup: [check("build", "FAILURE"), check("lint", "FAILURE"), check("test", "FAILURE")] }),
    );
    await watches.tick();
    expect((await watches.read()).findings).toHaveLength(3);
    expect(notices).toHaveLength(1);
    expect(notices[0].kind === "findings" && notices[0].findings.map((finding) => finding.check)).toEqual([
      "build",
      "lint",
      "test",
    ]);
    // the next look that finds one more failure is one more notice, of that one
    now = T0 + 2 * HOUR;
    answers.push(
      pull({
        statusCheckRollup: [
          check("build", "FAILURE"),
          check("lint", "FAILURE"),
          check("test", "FAILURE"),
          check("e2e", "FAILURE"),
        ],
      }),
    );
    await watches.tick();
    expect(notices).toHaveLength(2);
    expect(notices[1].kind === "findings" && notices[1].findings.map((finding) => finding.check)).toEqual(["e2e"]);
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

describe("an ended watch turned back on", () => {
  const reviewsOf = (...ids: string[]) => ids.map((id) => ({ id, author: { login: `reviewer-${id}` }, state: "COMMENTED" }));

  it("looks afresh instead of reporting everything that came in while it was ended", async () => {
    const watches = service();
    const created = await watches.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    answers.push(pull({ reviews: reviewsOf("r1") }));
    await watches.tick();
    now = T0 + HOUR;
    answers.push(pull({ state: "MERGED", reviews: reviewsOf("r1") }));
    await watches.tick();
    expect((await watches.read()).watches[0]).toMatchObject({ status: "ended", endReason: "merged" });

    // reopened a day later, after two reviews and a failing check
    now = T0 + 25 * HOUR;
    await watches.resume(created.id);
    expect((await watches.read()).watches[0]).toMatchObject({ status: "active", baselined: false });
    answers.push(pull({ reviews: reviewsOf("r1", "r2", "r3"), statusCheckRollup: [check("build", "FAILURE")] }));
    await watches.tick();
    expect((await watches.read()).findings).toEqual([]);
    expect(notices).toEqual([]);
    expect((await watches.read()).watches[0].baselined).toBe(true);

    // the look after that is compared with the one just made
    now = T0 + 26 * HOUR;
    answers.push(pull({ reviews: reviewsOf("r1", "r2", "r3", "r4"), statusCheckRollup: [check("build", "FAILURE")] }));
    await watches.tick();
    const { findings } = await watches.read();
    expect(findings.map((finding) => finding.reviewer)).toEqual(["reviewer-r4"]);
    expect(notices).toHaveLength(1);
  });

  it("looks afresh when the same pull request is watched again", async () => {
    const watches = service();
    await watches.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    answers.push(pull({ reviews: reviewsOf("r1") }));
    await watches.tick();
    now = T0 + HOUR;
    answers.push(pull({ state: "CLOSED", reviews: reviewsOf("r1") }));
    await watches.tick();
    now = T0 + 30 * HOUR;
    await watches.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    answers.push(pull({ reviews: reviewsOf("r1", "r2") }));
    await watches.tick();
    expect((await watches.read()).findings).toEqual([]);
  });

  it("still reports what changed while a paused watch was paused", async () => {
    const watches = service();
    const created = await watches.create({ repo: "acme/widgets", number: 12, title: "Add widget" });
    answers.push(pull({ reviews: reviewsOf("r1") }));
    await watches.tick();
    now = T0 + HOUR;
    answers.push(new Error("To get started with GitHub CLI, please run:  gh auth login"));
    await watches.tick();
    expect((await watches.read()).watches[0].status).toBe("paused");
    now = T0 + 5 * HOUR;
    await watches.resume(created.id);
    answers.push(pull({ reviews: reviewsOf("r1", "r2") }));
    await watches.tick();
    expect((await watches.read()).findings.map((finding) => finding.reviewer)).toEqual(["reviewer-r2"]);
  });
});

describe("loading the watch files", () => {
  it("tries again after a load that failed, instead of keeping the failure", async () => {
    const blocked = path.join(directory, "blocked");
    // a file where the watch directory should be: the first load cannot make the directory
    await writeFile(blocked, "not a directory");
    const watches = service({ directory: blocked });
    await expect(watches.read()).rejects.toThrow();
    await expect(watches.read()).rejects.toThrow();
    await rm(blocked, { force: true });
    const state = await watches.read();
    expect(state).toMatchObject({ enabled: true, watches: [], findings: [] });
    await watches.create({ repo: "acme/widgets", number: 12, title: "" });
    expect((await watches.read()).watches).toHaveLength(1);
  });

  it("does not write the defaults over a settings file it cannot read", async () => {
    const config = path.join(directory, "config.json");
    await writeFile(config, '{"enabled": false, "digestCa');
    const logs: string[] = [];
    const watches = service({ log: (message) => logs.push(message) });
    // in memory the defaults hold: watching is on
    expect(await watches.read()).toMatchObject({ enabled: true });
    expect(logs.some((message) => message.includes("config.json"))).toBe(true);
    await watches.create({ repo: "acme/widgets", number: 12, title: "" });
    answers.push(pull());
    await watches.tick();
    now = T0 + 25 * HOUR;
    answers.push(pull());
    await watches.tick();
    // neither the digest clock at load nor a digest rewrote it
    expect(await readFile(config, "utf8")).toBe('{"enabled": false, "digestCa');
    expect(await readdir(directory)).not.toContain("config.json.corrupt");
  });

  it("keeps the unreadable file aside when the person changes a setting, then saves theirs", async () => {
    const config = path.join(directory, "config.json");
    await writeFile(config, "{ not json");
    const watches = service();
    await watches.read();
    expect(await watches.setEnabled(false)).toBe(false);
    expect(await readFile(`${config}.corrupt`, "utf8")).toBe("{ not json");
    expect(JSON.parse(await readFile(config, "utf8"))).toMatchObject({ enabled: false });
    expect((await service().read()).enabled).toBe(false);
    // from here on it is an ordinary file
    await watches.setDigestCadence("daily");
    expect(JSON.parse(await readFile(config, "utf8"))).toMatchObject({ enabled: false, digestCadence: "daily" });
  });

  it("treats a settings file that is JSON of the wrong shape as unreadable, and a missing one as new", async () => {
    const config = path.join(directory, "config.json");
    await writeFile(config, "[1, 2]");
    expect((await service().read()).enabled).toBe(true);
    expect(await readFile(config, "utf8")).toBe("[1, 2]");
    await rm(config);
    await service().read();
    expect(JSON.parse(await readFile(config, "utf8"))).toMatchObject({ enabled: true });
    expect(await readdir(directory)).not.toContain("config.json.corrupt");
  });
});

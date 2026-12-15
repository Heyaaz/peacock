import { describe, expect, it } from "vitest";
import { legacyImportNotes, parseLegacyImport } from "./native-legacy-import";

const sample = {
  deferred: { reason: "legacy-running", pid: 4242 },
  items: [
    { name: "ompSessions", status: "imported", atMs: 1, files: 1, bytes: 120, added: 2, existing: 1, dropped: 1 },
    { name: "preferences", status: "imported", atMs: 1, files: 1, bytes: 20 },
    { name: "watches", status: "imported", added: 1, reason: "native-settings-kept" },
    { name: "remoteDevices", status: "kept", reason: "native-exists" },
    { name: "mesh", status: "skipped", reason: "native-identity" },
    { name: "parallelGroups", status: "skipped", reason: "empty" },
    { name: "terminalSessions", status: "failed", error: "terminal-sessions.json is not valid JSON, so it was left untouched" },
    { name: "gjcSessions", status: "unsupported", reason: "no-gjc-runtime", count: 27 },
    { name: "searchIndex", status: "unsupported", reason: "rebuilt-from-transcripts" },
  ],
  pending: ["terminalSessions", "remotePush"],
};

describe("parseLegacyImport", () => {
  it("keeps well-formed items and drops malformed ones", () => {
    const parsed = parseLegacyImport({
      items: [
        ...sample.items,
        { name: "bad name", status: "imported" },
        { name: "mesh", status: "exploded" },
        { name: "remotePush", status: "imported", added: -1, files: 1.5, error: 3 },
        "nope",
      ],
      pending: ["remotePush", 7, "../x"],
      deferred: { reason: "legacy-running", pid: 0 },
    });
    expect(parsed?.items.map((item) => item.name)).toEqual([...sample.items.map((item) => item.name), "remotePush"]);
    expect(parsed?.items.at(-1)).toEqual({ name: "remotePush", status: "imported" });
    expect(parsed?.items[0]).toEqual(sample.items[0]);
    expect(parsed?.pending).toEqual(["remotePush"]);
    expect(parsed?.deferred).toBeUndefined();
  });

  it("returns nothing for a missing summary and an empty state for an empty one", () => {
    expect(parseLegacyImport(undefined)).toBeUndefined();
    expect(parseLegacyImport([])).toBeUndefined();
    expect(parseLegacyImport({})).toEqual({ items: [], pending: [] });
  });

  it("keeps the postponement reported by the native app", () => {
    expect(parseLegacyImport(sample)?.deferred).toEqual({ reason: "legacy-running", pid: 4242 });
  });
});

describe("legacyImportNotes", () => {
  it("describes each item in Korean and hides empty skips", () => {
    const notes = legacyImportNotes(parseLegacyImport(sample)!);
    expect(notes).toEqual([
      "옛 Peacock 앱(pid 4242)이 실행 중이라 가져오기를 미뤘습니다. 옛 앱을 끈 뒤 이 앱을 다시 시작하면 가져옵니다.",
      "omp 채팅 목록: 2개를 가져왔고 1개는 이 앱의 것을 유지했습니다",
      "앱 설정: 가져왔습니다",
      "PR 감시: 1개를 가져왔습니다 · 감시 설정은 이 앱의 값을 유지했습니다",
      "원격 기기 페어링: 이 앱에 이미 있어 그대로 두었습니다",
      "Mesh 기기 신원과 연결된 기기: 이 앱에 이미 Mesh 신원이 있어 옮기지 않았습니다",
      "터미널 세션 목록: 가져오지 못했습니다. 다음 시작 때 다시 시도합니다 (terminal-sessions.json is not valid JSON, so it was left untouched)",
      "GJC 채팅 정보: 27개 항목이 있습니다. 이 앱에는 GJC 런타임이 없어 옮기지 않았습니다. 옛 폴더에 그대로 있습니다",
      "검색 색인: 대화 기록에서 다시 만들므로 옮기지 않았습니다",
      "원격 알림 구독: 기다리는 중",
    ]);
  });

  it("translates the same lines into English", () => {
    const notes = legacyImportNotes(parseLegacyImport(sample)!, "en");
    expect(notes[0]).toBe(
      "The old Peacock app (pid 4242) is running, so importing was postponed. Quit it and restart this app to import.",
    );
    expect(notes).toContain("omp chats: imported 2, kept 1 already here");
    expect(notes).toContain("Mesh identity and connected devices: this app already has a Mesh identity, so it was not replaced");
    expect(notes).toContain("Remote notification subscriptions: waiting");
    expect(notes.every((note) => !/[가-힣]/u.test(note))).toBe(true);
  });

  it("falls back to the raw name and reason for items it does not know", () => {
    expect(legacyImportNotes({ items: [{ name: "future", status: "kept", reason: "later" }], pending: [] })).toEqual([
      "future: later",
    ]);
  });
});

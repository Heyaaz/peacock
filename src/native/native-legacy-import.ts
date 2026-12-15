export type LegacyImportStatus = "imported" | "kept" | "skipped" | "failed" | "unsupported";

export interface LegacyImportItem {
  name: string;
  status: LegacyImportStatus;
  atMs?: number;
  files?: number;
  bytes?: number;
  added?: number;
  existing?: number;
  dropped?: number;
  missing?: number;
  count?: number;
  reason?: string;
  error?: string;
}

export interface LegacyImportState {
  items: LegacyImportItem[];
  pending: string[];
  deferred?: { reason: "legacy-running"; pid: number };
}

export type LegacyImportLanguage = "ko" | "en";

const STATUSES: readonly LegacyImportStatus[] = ["imported", "kept", "skipped", "failed", "unsupported"];
const COUNTS = ["atMs", "files", "bytes", "added", "existing", "dropped", "missing", "count"] as const;
const NAME = /^[A-Za-z]{1,64}$/u;
const TEXT_LIMIT = 2000;

const LABELS: Readonly<Record<string, string>> = {
  preferences: "앱 설정",
  projectSettings: "프로젝트 설정",
  commandRules: "명령 규칙",
  desktopState: "온보딩·업데이트 안내 상태",
  ompSessions: "omp 채팅 목록",
  antigravitySessions: "Antigravity 채팅 목록",
  terminalSessions: "터미널 세션 목록",
  parallelGroups: "병렬 실행 그룹",
  watches: "PR 감시",
  remoteAccess: "원격 접속 설정",
  remoteDevices: "원격 기기 페어링",
  remotePush: "원격 알림 구독",
  remoteReceipts: "원격 작업 기록",
  mesh: "Mesh 기기 신원과 연결된 기기",
  gjcSessions: "GJC 채팅 정보",
  artifacts: "GJC 도구 결과 파일",
  searchIndex: "검색 색인",
  agentHooks: "에이전트 훅 연결 정보",
  automations: "자동화 일정",
};

const REASONS: Readonly<Record<string, string>> = {
  "native-exists": "이 앱에 이미 있어 그대로 두었습니다",
  "native-identity": "이 앱에 이미 Mesh 신원이 있어 옮기지 않았습니다",
  "native-settings-kept": "감시 설정은 이 앱의 값을 유지했습니다",
  "invalid-source": "옛 파일을 읽을 수 없어 건너뛰었습니다",
  "too-large": "옛 파일이 너무 커서 건너뛰었습니다",
  empty: "옮길 내용이 없었습니다",
  "missing-sessions": "연결된 세션이 이 앱에 없어 옮기지 않았습니다",
  "ledger-invalid": "Mesh 원장은 읽을 수 없어 옮기지 않았습니다",
  "ledger-kept": "Mesh 원장은 이 앱의 것을 유지했습니다",
  "no-gjc-runtime": "이 앱에는 GJC 런타임이 없어 옮기지 않았습니다. 옛 폴더에 그대로 있습니다",
  "rebuilt-from-transcripts": "대화 기록에서 다시 만들므로 옮기지 않았습니다",
  regenerated: "이 앱이 새로 만들므로 옮기지 않았습니다",
  "not-rescheduled": "두 앱이 같은 일정을 겹쳐 실행하지 않도록 옮기지 않았습니다",
};

const ENGLISH: Readonly<Record<string, string>> = {
  "앱 설정": "App settings",
  "프로젝트 설정": "Project settings",
  "명령 규칙": "Command rules",
  "온보딩·업데이트 안내 상태": "Onboarding and update notice state",
  "omp 채팅 목록": "omp chats",
  "Antigravity 채팅 목록": "Antigravity chats",
  "터미널 세션 목록": "Terminal sessions",
  "병렬 실행 그룹": "Parallel run groups",
  "PR 감시": "PR watches",
  "원격 접속 설정": "Remote access settings",
  "원격 기기 페어링": "Paired remote devices",
  "원격 알림 구독": "Remote notification subscriptions",
  "원격 작업 기록": "Remote operation receipts",
  "Mesh 기기 신원과 연결된 기기": "Mesh identity and connected devices",
  "GJC 채팅 정보": "GJC chat details",
  "GJC 도구 결과 파일": "GJC tool output files",
  "검색 색인": "Search index",
  "에이전트 훅 연결 정보": "Agent hook wiring",
  "자동화 일정": "Automation schedules",
  "이 앱에 이미 있어 그대로 두었습니다": "already present here, left as it is",
  "이 앱에 이미 Mesh 신원이 있어 옮기지 않았습니다": "this app already has a Mesh identity, so it was not replaced",
  "감시 설정은 이 앱의 값을 유지했습니다": "watch settings kept this app's values",
  "옛 파일을 읽을 수 없어 건너뛰었습니다": "the old file could not be read, so it was skipped",
  "옛 파일이 너무 커서 건너뛰었습니다": "the old file is too large, so it was skipped",
  "옮길 내용이 없었습니다": "nothing to bring over",
  "연결된 세션이 이 앱에 없어 옮기지 않았습니다": "their sessions are not in this app, so they were left behind",
  "Mesh 원장은 읽을 수 없어 옮기지 않았습니다": "the Mesh ledger could not be read, so it was left behind",
  "Mesh 원장은 이 앱의 것을 유지했습니다": "this app's Mesh ledger was kept",
  "이 앱에는 GJC 런타임이 없어 옮기지 않았습니다. 옛 폴더에 그대로 있습니다":
    "this app has no GJC runtime, so it stays in the old folder",
  "대화 기록에서 다시 만들므로 옮기지 않았습니다": "rebuilt from conversation history instead",
  "이 앱이 새로 만들므로 옮기지 않았습니다": "this app creates its own",
  "두 앱이 같은 일정을 겹쳐 실행하지 않도록 옮기지 않았습니다":
    "left behind so the two apps do not run the same schedule twice",
  "{0}: 가져왔습니다": "{0}: imported",
  "{0}: {1}개를 가져왔습니다": "{0}: imported {1}",
  "{0}: {1}개를 가져왔고 {2}개는 이 앱의 것을 유지했습니다": "{0}: imported {1}, kept {2} already here",
  "{0}: {1}": "{0}: {1}",
  "{0}: 가져오지 못했습니다. 다음 시작 때 다시 시도합니다 ({1})": "{0}: not imported; will retry on next start ({1})",
  "{0}: {1}개 항목이 있습니다. {2}": "{0}: {1} entries. {2}",
  "{0}: 기다리는 중": "{0}: waiting",
  "옛 Peacock 앱(pid {0})이 실행 중이라 가져오기를 미뤘습니다. 옛 앱을 끈 뒤 이 앱을 다시 시작하면 가져옵니다.":
    "The old Peacock app (pid {0}) is running, so importing was postponed. Quit it and restart this app to import.",
};

function format(language: LegacyImportLanguage, template: string, values: readonly (string | number)[] = []): string {
  const text = language === "en" ? (ENGLISH[template] ?? template) : template;
  return text.replace(/\{(\d+)\}/gu, (match, index: string) => String(values[Number(index)] ?? match));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function shortText(value: unknown): string | undefined {
  return typeof value === "string" && value ? value.slice(0, TEXT_LIMIT) : undefined;
}

function parseItem(value: unknown): LegacyImportItem | undefined {
  const raw = record(value);
  if (!raw || typeof raw.name !== "string" || !NAME.test(raw.name)) return undefined;
  const status = STATUSES.find((candidate) => candidate === raw.status);
  if (!status) return undefined;
  const item: LegacyImportItem = { name: raw.name, status };
  for (const key of COUNTS) {
    const number = count(raw[key]);
    if (number !== undefined) item[key] = number;
  }
  const reason = shortText(raw.reason);
  const error = shortText(raw.error);
  if (reason) item.reason = reason;
  if (error) item.error = error;
  return item;
}

export function parseLegacyImport(value: unknown): LegacyImportState | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  const items = Array.isArray(raw.items) ? raw.items.flatMap((entry) => parseItem(entry) ?? []) : [];
  const pending = Array.isArray(raw.pending)
    ? raw.pending.filter((name): name is string => typeof name === "string" && NAME.test(name))
    : [];
  const deferred = record(raw.deferred);
  const pid = count(deferred?.pid);
  return {
    items,
    pending,
    ...(deferred?.reason === "legacy-running" && pid !== undefined && pid > 0
      ? { deferred: { reason: "legacy-running" as const, pid } }
      : {}),
  };
}

function label(language: LegacyImportLanguage, name: string): string {
  return format(language, LABELS[name] ?? name);
}

function reasonText(language: LegacyImportLanguage, reason: string | undefined): string {
  return reason && REASONS[reason] ? format(language, REASONS[reason]) : (reason ?? "");
}

function itemNote(language: LegacyImportLanguage, item: LegacyImportItem): string | undefined {
  const name = label(language, item.name);
  switch (item.status) {
    case "imported": {
      const line = item.added
        ? item.existing
          ? format(language, "{0}: {1}개를 가져왔고 {2}개는 이 앱의 것을 유지했습니다", [name, item.added, item.existing])
          : format(language, "{0}: {1}개를 가져왔습니다", [name, item.added])
        : format(language, "{0}: 가져왔습니다", [name]);
      return item.reason ? `${line} · ${reasonText(language, item.reason)}` : line;
    }
    case "failed":
      return format(language, "{0}: 가져오지 못했습니다. 다음 시작 때 다시 시도합니다 ({1})", [name, item.error ?? ""]);
    case "unsupported":
      return item.count
        ? format(language, "{0}: {1}개 항목이 있습니다. {2}", [name, item.count, reasonText(language, item.reason)])
        : format(language, "{0}: {1}", [name, reasonText(language, item.reason)]);
    case "kept":
      return format(language, "{0}: {1}", [name, reasonText(language, item.reason)]);
    case "skipped":
      return item.reason === "empty" ? undefined : format(language, "{0}: {1}", [name, reasonText(language, item.reason)]);
  }
}

export function legacyImportNotes(state: LegacyImportState, language: LegacyImportLanguage = "ko"): string[] {
  const notes: string[] = [];
  if (state.deferred)
    notes.push(
      format(
        language,
        "옛 Peacock 앱(pid {0})이 실행 중이라 가져오기를 미뤘습니다. 옛 앱을 끈 뒤 이 앱을 다시 시작하면 가져옵니다.",
        [state.deferred.pid],
      ),
    );
  const recorded = new Set<string>();
  for (const item of state.items) {
    recorded.add(item.name);
    const note = itemNote(language, item);
    if (note) notes.push(note);
  }
  for (const name of state.pending)
    if (!recorded.has(name)) notes.push(format(language, "{0}: 기다리는 중", [label(language, name)]));
  return notes;
}

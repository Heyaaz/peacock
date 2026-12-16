import { Activity, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { AgentSession } from "../../shared/agent-contract";
import {
  heaviestChild,
  isLongIdle,
  resourceSessionMatches,
  sessionIdleMs,
  type MemoryPressureLevel,
  type ResourceGroup,
  type ResourceMemoryMetric,
  type ResourceRootUsage,
  type ResourceSessionKind,
  type ResourceSessionUsage,
  type ResourceSnapshot,
  type ResourcesDesktopBridge,
  type WebKitAttribution,
} from "../../shared/resource-usage";
import { useLanguage, type ResolvedLanguage } from "../i18n";
import { SettingsSection } from "./settings-layout";
import "./resource-monitor.css";

export const RESOURCE_POLL_MS = 3_000;

interface ResourceText {
  toggle: string;
  title: string;
  close: string;
  loading: string;
  failed: (detail: string) => string;
  system: string;
  pressure: Record<MemoryPressureLevel, string>;
  pressureUnknown: string;
  pressureAdvice: string;
  available: (percent: number) => string;
  total: (size: string) => string;
  app: string;
  webkit: Record<WebKitAttribution, string>;
  sessions: string;
  noSessions: string;
  kind: Record<ResourceSessionKind, string>;
  processes: (count: number) => string;
  heaviest: (name: string, size: string) => string;
  lastActive: (ago: string) => string;
  noActivity: string;
  longIdle: string;
  stop: string;
  stopping: string;
  stopFailed: (detail: string) => string;
  unknownPid: string;
  exited: string;
  terminalHost: string;
  terminalHostNote: string;
  terminalError: (detail: string) => string;
  others: string;
  metric: Record<ResourceMemoryMetric, string>;
  cpuNote: string;
  confirmMessage: (name: string) => string;
  confirmDetail: Record<ResourceSessionKind, string>;
  justNow: string;
  minutesAgo: (count: number) => string;
  hoursAgo: (count: number) => string;
  daysAgo: (count: number) => string;
}

const TEXT: Record<ResolvedLanguage, ResourceText> = {
  ko: {
    toggle: "리소스",
    title: "리소스 사용량",
    close: "닫기",
    loading: "사용량을 읽는 중…",
    failed: (detail) => `사용량을 읽지 못했습니다: ${detail}`,
    system: "시스템 메모리",
    pressure: { normal: "여유 있음", warning: "압박 경고", critical: "심각한 압박" },
    pressureUnknown: "메모리 압력을 읽을 수 없습니다",
    pressureAdvice: "시스템 메모리가 부족합니다. 오래 쉬는 세션을 끝내면 메모리를 돌려받을 수 있습니다.",
    available: (percent) => `사용 가능 ${percent}%`,
    total: (size) => `전체 ${size}`,
    app: "Peacock 앱",
    webkit: {
      attributed: "WebKit 도우미 프로세스 포함",
      none: "이 앱의 WebKit 도우미 프로세스를 찾지 못했습니다",
      unavailable: "WebKit 도우미 프로세스는 포함하지 못했습니다",
    },
    sessions: "세션",
    noSessions: "실행 중인 세션 프로세스가 없습니다",
    kind: { omp: "에이전트", acp: "Antigravity", terminal: "터미널" },
    processes: (count) => `프로세스 ${count}개`,
    heaviest: (name, size) => `가장 무거운 자식: ${name} ${size}`,
    lastActive: (ago) => `마지막 활동 ${ago}`,
    noActivity: "활동 기록 없음",
    longIdle: "오래 쉬는 중",
    stop: "종료",
    stopping: "종료 중…",
    stopFailed: (detail) => `종료하지 못했습니다: ${detail}`,
    unknownPid: "프로세스 번호를 받지 못해 사용량을 셀 수 없습니다",
    exited: "프로세스가 이미 끝났습니다",
    terminalHost: "터미널 호스트",
    terminalHostNote: "세션별로 나누지 못한 터미널 프로세스는 여기에 합산됩니다",
    terminalError: (detail) => `터미널 세션 목록을 읽지 못했습니다: ${detail}`,
    others: "세션에 연결되지 않은 자식 프로세스",
    metric: {
      footprint: "메모리는 macOS 물리 사용량(physical footprint) 기준입니다.",
      rss: "메모리는 RSS(상주 메모리) 기준입니다.",
      mixed: "메모리는 physical footprint 기준이며, 읽지 못한 프로세스는 RSS로 셉니다.",
    },
    cpuNote: "CPU는 ps가 보고하는 최근 사용률입니다.",
    confirmMessage: (name) => `‘${name}’ 세션의 프로세스를 끝낼까요?`,
    confirmDetail: {
      omp: "에이전트 프로세스와 그 자식 프로세스가 끝납니다. 진행 중인 작업은 멈추고, 세션 기록은 남습니다.",
      terminal: "터미널과 그 안에서 실행 중인 모든 프로그램이 끝납니다. 저장하지 않은 작업은 사라질 수 있습니다.",
      acp: "Antigravity 프로세스가 끝납니다. 진행 중인 응답은 멈춥니다.",
    },
    justNow: "방금",
    minutesAgo: (count) => `${count}분 전`,
    hoursAgo: (count) => `${count}시간 전`,
    daysAgo: (count) => `${count}일 전`,
  },
  en: {
    toggle: "Resources",
    title: "Resource usage",
    close: "Close",
    loading: "Reading usage…",
    failed: (detail) => `Could not read usage: ${detail}`,
    system: "System memory",
    pressure: { normal: "Normal", warning: "Under pressure", critical: "Critical pressure" },
    pressureUnknown: "Memory pressure is not available",
    pressureAdvice: "The system is short on memory. Ending sessions that have been resting can free some.",
    available: (percent) => `${percent}% available`,
    total: (size) => `${size} total`,
    app: "Peacock app",
    webkit: {
      attributed: "Includes WebKit helper processes",
      none: "No WebKit helper processes were found for this app",
      unavailable: "WebKit helper processes are not included",
    },
    sessions: "Sessions",
    noSessions: "No session processes are running",
    kind: { omp: "Agent", acp: "Antigravity", terminal: "Terminal" },
    processes: (count) => `${count} ${count === 1 ? "process" : "processes"}`,
    heaviest: (name, size) => `Heaviest child: ${name} ${size}`,
    lastActive: (ago) => `Last active ${ago}`,
    noActivity: "No recorded activity",
    longIdle: "Resting for long",
    stop: "End",
    stopping: "Ending…",
    stopFailed: (detail) => `Could not end it: ${detail}`,
    unknownPid: "Usage cannot be counted because the process number is not known",
    exited: "The process has already ended",
    terminalHost: "Terminal host",
    terminalHostNote: "Terminal processes that cannot be split by session are counted here",
    terminalError: (detail) => `Could not read the terminal sessions: ${detail}`,
    others: "Child processes not tied to a session",
    metric: {
      footprint: "Memory is the macOS physical footprint.",
      rss: "Memory is the resident set size (RSS).",
      mixed: "Memory is the physical footprint, with RSS for processes whose footprint could not be read.",
    },
    cpuNote: "CPU is the recent usage that ps reports.",
    confirmMessage: (name) => `End the processes of “${name}”?`,
    confirmDetail: {
      omp: "The agent process and its children end. Work in progress stops; the session history stays.",
      terminal: "The terminal and every program running in it end. Unsaved work may be lost.",
      acp: "The Antigravity process ends. A reply in progress stops.",
    },
    justNow: "just now",
    minutesAgo: (count) => `${count} min ago`,
    hoursAgo: (count) => `${count} h ago`,
    daysAgo: (count) => `${count} d ago`,
  },
};

const UNITS = ["B", "KB", "MB", "GB", "TB"];

function bytesText(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 || value >= 100 ? String(Math.round(value)) : value.toFixed(1);
  return `${shown} ${UNITS[unit]}`;
}

function cpuText(percent: number): string {
  return `${percent >= 10 ? Math.round(percent) : percent.toFixed(1)}%`;
}

function agoText(text: ResourceText, ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return text.justNow;
  if (minutes < 60) return text.minutesAgo(minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return text.hoursAgo(hours);
  return text.daysAgo(Math.floor(hours / 24));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function Usage({ group }: { group: ResourceGroup }) {
  return (
    <span className="resource-monitor__usage">
      <strong>{bytesText(group.memoryBytes)}</strong>
      <span>CPU {cpuText(group.cpuPercent)}</span>
    </span>
  );
}

function TopProcesses({ group }: { group: ResourceGroup }) {
  if (group.top.length === 0) return null;
  return (
    <ul className="resource-monitor__top">
      {group.top.map((process) => (
        <li key={process.pid}>
          <span>{process.name}</span>
          <span>{bytesText(process.memoryBytes)}</span>
          <span>{cpuText(process.cpuPercent)}</span>
        </li>
      ))}
    </ul>
  );
}

interface SessionRow {
  usage: ResourceSessionUsage;
  session: AgentSession | undefined;
  idleMs: number | null;
  longIdle: boolean;
}

function SessionEntry({
  row,
  text,
  stopping,
  onStop,
}: {
  row: SessionRow;
  text: ResourceText;
  stopping: boolean;
  onStop: (row: SessionRow) => void;
}) {
  const { usage, session } = row;
  const child = heaviestChild(usage);
  const name = session?.title || usage.id;
  return (
    <li className={row.longIdle ? "resource-monitor__session is-long-idle" : "resource-monitor__session"}>
      <div className="resource-monitor__row">
        <span className="resource-monitor__name" title={usage.id}>
          {name}
        </span>
        <span className="resource-monitor__kind">{text.kind[usage.kind]}</span>
        {row.longIdle && <span className="resource-monitor__badge">{text.longIdle}</span>}
        <Usage group={usage} />
      </div>
      <div className="resource-monitor__detail">
        {usage.state === "running" && <span>{text.processes(usage.processCount)}</span>}
        {usage.state === "unknown-pid" && <span>{text.unknownPid}</span>}
        {usage.state === "exited" && <span>{text.exited}</span>}
        {child && <span>{text.heaviest(child.name, bytesText(child.memoryBytes))}</span>}
        <span>{row.idleMs === null ? text.noActivity : text.lastActive(agoText(text, row.idleMs))}</span>
        {usage.state !== "exited" && (
          <button
            type="button"
            className="resource-monitor__stop"
            disabled={stopping}
            onClick={() => onStop(row)}
          >
            {stopping ? text.stopping : text.stop}
          </button>
        )}
      </div>
    </li>
  );
}

function RootEntry({ root, label, text }: { root: ResourceRootUsage; label: string; text: ResourceText }) {
  return (
    <li className="resource-monitor__session">
      <div className="resource-monitor__row">
        <span className="resource-monitor__name">{label}</span>
        <Usage group={root} />
      </div>
      <div className="resource-monitor__detail">
        <span>{text.processes(root.processCount)}</span>
      </div>
      <TopProcesses group={root} />
    </li>
  );
}

function sessionRows(snapshot: ResourceSnapshot, sessions: readonly AgentSession[]): SessionRow[] {
  return snapshot.sessions
    .map((usage) => {
      const session = sessions.find((candidate) => resourceSessionMatches(usage, candidate.id));
      const idleMs = session ? sessionIdleMs(session, snapshot.takenAtMs) : null;
      return {
        usage,
        session,
        idleMs,
        longIdle: session ? isLongIdle(session, snapshot.takenAtMs) : false,
      };
    })
    .sort(
      (left, right) =>
        right.usage.memoryBytes - left.usage.memoryBytes ||
        Number(right.longIdle) - Number(left.longIdle),
    );
}

export function ResourceMonitor({
  bridge,
  sessions,
  pollMs = RESOURCE_POLL_MS,
  inline = false,
}: {
  bridge: ResourcesDesktopBridge | undefined;
  sessions: readonly AgentSession[];
  pollMs?: number;
  inline?: boolean;
}) {
  const text = TEXT[useLanguage()];
  const [opened, setOpen] = useState(false);
  const open = inline || opened;
  const [snapshot, setSnapshot] = useState<ResourceSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [reads, setReads] = useState(0);

  useEffect(() => {
    if (!open || !bridge) return;
    let active = true;
    let reading = false;
    let readWhenVisible = false;
    let timer: number | undefined;
    const clearTimer = (): void => {
      if (timer === undefined) return;
      window.clearTimeout(timer);
      timer = undefined;
    };
    const schedule = (): void => {
      clearTimer();
      if (!active || document.hidden) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void read();
      }, pollMs);
    };
    const read = async (): Promise<void> => {
      if (!active || reading || document.hidden) return;
      reading = true;
      try {
        const next = await bridge.snapshot();
        if (!active) return;
        setSnapshot(next);
        setError(null);
      } catch (failure) {
        if (active) setError(errorText(failure));
      } finally {
        reading = false;
        if (active) {
          if (document.hidden) clearTimer();
          else if (readWhenVisible) {
            readWhenVisible = false;
            void read();
          } else schedule();
        }
      }
    };
    const onVisibility = (): void => {
      if (!active) return;
      if (document.hidden) {
        readWhenVisible = false;
        clearTimer();
        return;
      }
      clearTimer();
      if (reading) {
        readWhenVisible = true;
        return;
      }
      void read();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void read();
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      clearTimer();
    };
  }, [bridge, open, pollMs, reads]);

  useEffect(() => {
    if (!opened) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [opened]);

  const rows = useMemo(() => (snapshot ? sessionRows(snapshot, sessions) : []), [sessions, snapshot]);

  if (!bridge) return null;

  const stop = async (row: SessionRow): Promise<void> => {
    const key = `${row.usage.kind}:${row.usage.id}`;
    const name = row.session?.title || row.usage.id;
    setStoppingKey(key);
    setStopError(null);
    try {
      const stopped = await bridge.stopSession(
        { kind: row.usage.kind, id: row.usage.id },
        { message: text.confirmMessage(name), detail: text.confirmDetail[row.usage.kind] },
      );
      if (stopped) setReads((count) => count + 1);
    } catch (failure) {
      setStopError(text.stopFailed(errorText(failure)));
    } finally {
      setStoppingKey(null);
    }
  };

  const pressure = snapshot?.system.pressure ?? null;
  const strained = pressure === "warning" || pressure === "critical";

  return (
    <div className="resource-monitor">
      {!inline && (
        <button
          type="button"
          className={strained ? "resource-monitor__toggle is-strained" : "resource-monitor__toggle"}
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <Activity size={13} aria-hidden="true" />
          {text.toggle}
        </button>
      )}
      {open && (
        <section
          className={inline ? "resource-monitor__panel is-inline" : "resource-monitor__panel"}
          {...(inline ? { "aria-label": text.title } : { role: "dialog", "aria-label": text.title })}
        >
          {!inline && (
            <header className="resource-monitor__header">
              <h2>{text.title}</h2>
              <button type="button" aria-label={text.close} title={text.close} onClick={() => setOpen(false)}>
                <X size={14} aria-hidden="true" />
              </button>
            </header>
          )}
          {error && (
            <p className="resource-monitor__error" role="alert">
              {text.failed(error)}
            </p>
          )}
          {stopError && (
            <p className="resource-monitor__error" role="alert">
              {stopError}
            </p>
          )}
          {!snapshot && !error && <p role="status">{text.loading}</p>}
          {snapshot && (
            <>
              <div className={`resource-monitor__system is-${pressure ?? "unknown"}`}>
                <span className="resource-monitor__name">{text.system}</span>
                <span>{pressure ? text.pressure[pressure] : text.pressureUnknown}</span>
                {snapshot.system.availablePercent !== null && (
                  <span>{text.available(snapshot.system.availablePercent)}</span>
                )}
                {snapshot.system.totalBytes !== null && (
                  <span>{text.total(bytesText(snapshot.system.totalBytes))}</span>
                )}
              </div>
              {strained && (
                <p className="resource-monitor__warning" role="alert">
                  {text.pressureAdvice}
                </p>
              )}
              <ul className="resource-monitor__list">
                <li className="resource-monitor__session">
                  <div className="resource-monitor__row">
                    <span className="resource-monitor__name">{text.app}</span>
                    <Usage group={snapshot.app} />
                  </div>
                  <div className="resource-monitor__detail">
                    <span>{text.processes(snapshot.app.processCount)}</span>
                    <span>{text.webkit[snapshot.app.webkit]}</span>
                  </div>
                  <TopProcesses group={snapshot.app} />
                </li>
              </ul>
              <h3>{text.sessions}</h3>
              {rows.length === 0 ? (
                <p className="resource-monitor__empty">{text.noSessions}</p>
              ) : (
                <ul className="resource-monitor__list">
                  {rows.map((row) => (
                    <SessionEntry
                      key={`${row.usage.kind}:${row.usage.id}`}
                      row={row}
                      text={text}
                      stopping={stoppingKey === `${row.usage.kind}:${row.usage.id}`}
                      onStop={(target) => void stop(target)}
                    />
                  ))}
                </ul>
              )}
              {snapshot.terminalError && (
                <p className="resource-monitor__error" role="alert">
                  {text.terminalError(snapshot.terminalError)}
                </p>
              )}
              {snapshot.terminalHost && (
                <ul className="resource-monitor__list">
                  <RootEntry root={snapshot.terminalHost} label={text.terminalHost} text={text} />
                  <li className="resource-monitor__note">{text.terminalHostNote}</li>
                </ul>
              )}
              {snapshot.others.length > 0 && (
                <>
                  <h3>{text.others}</h3>
                  <ul className="resource-monitor__list">
                    {snapshot.others.map((other) => (
                      <RootEntry key={other.pid} root={other} label={other.name} text={text} />
                    ))}
                  </ul>
                </>
              )}
              <p className="resource-monitor__note">
                {text.metric[snapshot.memoryMetric]} {text.cpuNote}
              </p>
            </>
          )}
        </section>
      )}
    </div>
  );
}

export function ResourceUsageSettings({ bridge }: { bridge: ResourcesDesktopBridge | undefined }) {
  const text = TEXT[useLanguage()];
  const [sessions, setSessions] = useState<readonly AgentSession[]>([]);
  useEffect(() => {
    const gjc = window.agentControlDesktop?.gjc;
    if (!bridge || !gjc) return;
    let active = true;
    gjc.listSessions().then(
      (next) => {
        if (active) setSessions(next);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [bridge]);
  if (!bridge) return null;
  return (
    <SettingsSection title={text.title}>
      <ResourceMonitor bridge={bridge} sessions={sessions} inline />
    </SettingsSection>
  );
}

import { invoke } from "@tauri-apps/api/core";
import { agentCatalogEntry, sessionAgentKind } from "../../shared/agent-catalog";
import {
  notificationDelivery,
  sessionActivityBody,
  type AgentEvent,
  type NotificationEventPreference,
  type UiLanguage,
} from "../../shared/agent-contract";
import type { AvailableAppUpdate } from "../../shared/app-update";
import { hostText } from "./native-host-text";

export type NoticeAction =
  | { kind: "session"; sessionId: string }
  | { kind: "inbox" }
  | { kind: "browser" }
  | { kind: "url"; url: string };

export interface DesktopNotice {
  title: string;
  body: string;
  subtitle?: string;
  silent?: boolean;
  sound?: string;
  action?: NoticeAction;
}

export const BROWSER_HELP_REASON_MAX = 80;

type SessionActivityEvent = Extract<AgentEvent, { type: "session.activity" }>;

export function sessionActivityNotice(input: {
  event: SessionActivityEvent;
  session?: { runtime?: string; agentKind?: Parameters<typeof agentCatalogEntry>[0] };
  preference: NotificationEventPreference;
  language: UiLanguage;
}): DesktopNotice {
  const delivery = notificationDelivery(input.preference);
  const agent = input.session ? sessionAgentKind(input.session) : undefined;
  return {
    title: agent ? (agent === "shell" ? hostText("셸") : agentCatalogEntry(agent).name) : "Peacock",
    body: sessionActivityBody(input.event, input.language),
    silent: delivery.silent,
    ...(delivery.sound ? { sound: delivery.sound } : {}),
    action: { kind: "session", sessionId: input.event.sessionId },
  };
}

export function appUpdateNotice(update: Pick<AvailableAppUpdate, "latestVersion" | "releaseUrl">): DesktopNotice {
  return {
    title: `Peacock ${update.latestVersion}`,
    body: hostText("새 버전이 나왔습니다. 눌러서 릴리스 페이지를 엽니다."),
    action: { kind: "url", url: update.releaseUrl },
  };
}

export function watchNotice(
  message: string | { title: string; subtitle?: string; body: string },
): DesktopNotice {
  if (typeof message === "string") return { title: "PR watch", body: message, action: { kind: "inbox" } };
  return {
    title: message.title,
    body: message.body,
    ...(message.subtitle ? { subtitle: message.subtitle } : {}),
    action: { kind: "inbox" },
  };
}

function cleanLine(raw: string, max: number): string {
  const flat = [...raw]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || (code >= 127 && code < 160) ? " " : character;
    })
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
  const characters = [...flat];
  return characters.length <= max ? flat : `${characters.slice(0, max - 1).join("").trimEnd()}…`;
}

export function browserHelpNotice(reason: string): DesktopNotice {
  const lead = hostText("사람이 해야 할 단계가 있습니다. 눌러서 브라우저를 엽니다.");
  const quoted = cleanLine(reason, BROWSER_HELP_REASON_MAX);
  return {
    title: hostText("에이전트가 브라우저에서 도움을 요청했습니다"),
    body: quoted ? `${lead}\n${hostText('에이전트: "{0}"').replace("{0}", quoted)}` : lead,
    action: { kind: "browser" },
  };
}

export async function sendNotice(
  notice: DesktopNotice,
  invokeNative: typeof invoke = invoke,
): Promise<string | undefined> {
  const identifier = await invokeNative<unknown>("native_notify_send", { request: notice });
  return typeof identifier === "string" && identifier !== "" ? identifier : undefined;
}
export function reportNoticeFailure(error: unknown): void {
  console.error("Notification delivery failed:", error);
}

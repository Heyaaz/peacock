import { hostFormat, hostText } from "./host-text.js";
import { cleanLine } from "./mesh/pane-cdp-handoff.js";


export const NOTICE_REASON_MAX = 80;

export function helpNoticeText(reason: string): { readonly title: string; readonly body: string } {
  const lead = hostText("사람이 해야 할 단계가 있습니다. 눌러서 브라우저를 엽니다.");
  const quoted = cleanLine(reason, NOTICE_REASON_MAX);
  return {
    title: hostText("에이전트가 브라우저에서 도움을 요청했습니다"),
    body: quoted ? `${lead}\n${hostFormat('에이전트: "{0}"', [quoted])}` : lead,
  };
}

export class HelpNotices<T extends { close(): void }> {
  readonly #shown = new Map<string, { readonly requestId: string; readonly notification: T }>();

  show(paneId: string, requestId: string, notification: T): void {
    this.#shown.get(paneId)?.notification.close();
    this.#shown.set(paneId, { requestId, notification });
  }

  settle(paneId: string, waiting: string | undefined): void {
    const shown = this.#shown.get(paneId);
    if (shown === undefined || shown.requestId === waiting) return;
    this.#shown.delete(paneId);
    shown.notification.close();
  }
}

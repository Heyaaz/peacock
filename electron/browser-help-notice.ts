import { hostFormat, hostText } from "./host-text.js";
import { cleanLine } from "./mesh/pane-cdp-handoff.js";

/**
 * THE NOTIFICATION FOR AN AGENT'S REQUEST FOR HELP IN THE BROWSER (#242).
 *
 * Its words are Peacock's, with the agent's own, cut short, quoted after them and said to be the
 * agent's: an agent's sentence on its own would read as if the app said it. It goes away once the
 * request no longer waits (taken, declined, timed out, or the grant gone): a banner still on screen
 * then asks for something nobody wants any more.
 */

/** How much of the agent's words the notification quotes, in characters. */
export const NOTICE_REASON_MAX = 80;

export function helpNoticeText(reason: string): { readonly title: string; readonly body: string } {
  const lead = hostText("사람이 해야 할 단계가 있습니다. 눌러서 브라우저를 엽니다.");
  const quoted = cleanLine(reason, NOTICE_REASON_MAX);
  return {
    title: hostText("에이전트가 브라우저에서 도움을 요청했습니다"),
    body: quoted ? `${lead}\n${hostFormat('에이전트: "{0}"', [quoted])}` : lead,
  };
}

/** The notification for each pane's waiting request, closed once that request no longer waits. */
export class HelpNotices<T extends { close(): void }> {
  readonly #shown = new Map<string, { readonly requestId: string; readonly notification: T }>();

  /** Shows nothing itself: keeps `notification` (so its click still arrives) until `settle` lets it go. */
  show(paneId: string, requestId: string, notification: T): void {
    this.#shown.get(paneId)?.notification.close();
    this.#shown.set(paneId, { requestId, notification });
  }

  /** Pane `paneId`'s waiting request is `waiting` (undefined: none): a notification for any other one is closed. */
  settle(paneId: string, waiting: string | undefined): void {
    const shown = this.#shown.get(paneId);
    if (shown === undefined || shown.requestId === waiting) return;
    this.#shown.delete(paneId);
    shown.notification.close();
  }
}

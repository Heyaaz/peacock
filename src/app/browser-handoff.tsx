import { Hand, HandHelping } from "lucide-react";
import type { BrowserHelpKind, BrowserHelpRequestView, BrowserPaneControl } from "../../shared/mesh-ipc";
import { t } from "../i18n";

/**
 * THE AGENT ASKING THE PERSON TO TAKE OVER THE BROWSER, AND THE PERSON HANDING IT BACK (#242).
 *
 * The request is drawn in the browser pane's agent bar, where the page it is about is: what the
 * agent asked, on which page, and **제어하기** / **거절**. Taken, the bar says the person drives
 * until **돌려주기**. Ended, it folds into one line for a moment. Outside the pane, the shell's
 * banner says the same and opens it.
 *
 * Both say plainly what taking over does and does not do: it cuts the agent's sessions off the page
 * and refuses its commands, so a cooperating agent does not happen to watch what the person types.
 * It is not isolation from a hostile one: a script it planted before, and the sign-in left behind
 * after the hand-back, are still there.
 *
 * Adapted from OpenBot (MIT, CopilotKit/openbot, app/src/components/computer/help-request-card.tsx).
 */

function kindLabel(kind: BrowserHelpKind): string | undefined {
  if (kind === "sign-in") return t("로그인");
  if (kind === "captcha") return t("캡차");
  if (kind === "verification") return t("본인 확인");
  return undefined;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** One line: what was asked, and how it ended. */
function resultLine(request: BrowserHelpRequestView): string {
  const asked = request.reason ? t`요청: ${request.reason}` : t("에이전트의 도움 요청");
  const ended =
    request.outcome === "handed-back"
      ? t("제어 후 돌려줌")
      : request.outcome === "declined"
        ? t("거절함")
        : t("응답이 없어 만료됨");
  return `${asked} · ${ended}`;
}

export function BrowserHandoffCard({
  control,
  request,
  showResult,
  onTake,
  onDecline,
  onHandBack,
}: {
  control: BrowserPaneControl;
  request: BrowserHelpRequestView | undefined;
  /** The line about a request that just ended is still due. */
  showResult: boolean;
  onTake: () => void;
  onDecline: () => void;
  onHandBack: () => void;
}) {
  if (control === "help_requested" && request?.state === "pending") {
    const kind = kindLabel(request.kind);
    return (
      <section className="browser-handoff browser-handoff--request" role="alert" aria-label={t("에이전트의 도움 요청")}>
        <div className="browser-handoff__head">
          <HandHelping size={14} aria-hidden="true" />
          <strong>{t("에이전트가 도움을 요청했습니다")}</strong>
          {kind && <span className="browser-handoff__kind">{kind}</span>}
        </div>
        {request.reason && <p className="browser-handoff__reason">“{request.reason}”</p>}
        <p className="browser-handoff__page" title={request.url}>
          {request.title && request.title !== request.url ? `${request.title} · ` : ""}
          <code>{hostOf(request.url)}</code>
        </p>
        <p className="browser-handoff__note">
          {t(
            "제어하는 동안 에이전트의 페이지 연결을 끊고 명령을 막아, 입력하는 내용을 우연히 보지 않게 합니다. 악의적인 에이전트를 막는 격리는 아니어서 미리 심은 스크립트와 돌려준 뒤의 로그인 상태는 막지 못합니다.",
          )}
        </p>
        <div className="browser-handoff__actions">
          <button type="button" className="browser-handoff__btn browser-handoff__btn--primary" onClick={onTake}>
            <Hand size={12} aria-hidden="true" />
            <span>{t("제어하기")}</span>
          </button>
          <button type="button" className="browser-handoff__btn" onClick={onDecline}>
            {t("거절")}
          </button>
        </div>
      </section>
    );
  }
  if (control === "human_control") {
    const asked = request?.state === "human_control" ? request.reason : "";
    return (
      <section className="browser-handoff browser-handoff--human" role="status">
        <div className="browser-handoff__head">
          <Hand size={14} aria-hidden="true" />
          <strong>{t("지금 내가 제어 중")}</strong>
          {asked && <span className="browser-handoff__asked">{t`요청: ${asked}`}</span>}
          <button
            type="button"
            className="browser-handoff__btn browser-handoff__btn--primary browser-handoff__hand-back"
            onClick={onHandBack}
          >
            {t("돌려주기")}
          </button>
        </div>
        <p className="browser-handoff__note">
          {t("돌려주기 전까지 에이전트의 연결은 끊기고 명령은 거절됩니다. 미리 심은 스크립트와 돌려준 뒤의 로그인 상태는 막지 못합니다.")}
        </p>
      </section>
    );
  }
  if (showResult && request?.state === "ended") {
    return (
      <p className="browser-handoff browser-handoff--result" role="status" title={request.url}>
        {resultLine(request)}
      </p>
    );
  }
  return null;
}

/** The same, outside the pane: it is closed or another view is up, and the person is wanted there. */
export function BrowserHandoffBanner({
  kind,
  onOpen,
  onHandBack,
}: {
  kind: "help" | "human";
  onOpen: () => void;
  onHandBack: () => void;
}) {
  return (
    <div className="browser-handoff-banner" role="alert">
      {kind === "help" ? <HandHelping size={14} aria-hidden="true" /> : <Hand size={14} aria-hidden="true" />}
      <span>
        {kind === "help"
          ? t("에이전트가 브라우저에서 도움을 요청했습니다")
          : t("지금 내가 브라우저를 제어 중입니다")}
      </span>
      <button type="button" onClick={onOpen}>
        {t("열기")}
      </button>
      {kind === "human" && (
        <button type="button" onClick={onHandBack}>
          {t("돌려주기")}
        </button>
      )}
    </div>
  );
}

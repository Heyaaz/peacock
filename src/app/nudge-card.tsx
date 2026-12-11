import { Star, X } from "lucide-react";
import { t, useLanguage } from "../i18n";
import { dismissNudge, useNudgeSnapshot } from "./nudge-store";
import { notifyPromptShowing } from "./notify-prompt-rules";
import { useNotifyPromptSnapshot } from "./notify-prompt-store";
import { PEACOCK_REPO_URL, STAR_ON_GITHUB } from "./nudge-rules";

/**
 * The one-time ask to star Peacock on GitHub, as a card above the message box.
 *
 * It only exists while a win has armed it (`noteNudgeWin`) and until it is answered: following the link
 * and closing the card are both answers, saved so it is never drawn again. Never a dialog, and never
 * in the way of the composer. While the offer to turn notifications on is up it waits, so two cards
 * never stack above the message box.
 */
export function NudgeCard() {
  useLanguage();
  const { armed, enabled } = useNudgeSnapshot();
  const notifyOfferUp = notifyPromptShowing(useNotifyPromptSnapshot());
  if (!enabled || armed !== STAR_ON_GITHUB || notifyOfferUp) return null;
  return (
    <aside className="nudge-card" role="note" data-nudge={STAR_ON_GITHUB}>
      <Star size={14} aria-hidden="true" />
      <span>
        {t("Peacock이 도움이 되고 있다면 GitHub에서 별을 눌러 주세요. 계속 다듬는 데 큰 힘이 됩니다.")}
      </span>
      {/* A link, not a button that opens one: it goes somewhere, and the person can see where. */}
      <a
        className="nudge-card__action"
        href={PEACOCK_REPO_URL}
        target="_blank"
        rel="noreferrer"
        onClick={() => dismissNudge(STAR_ON_GITHUB)}
      >
        {t("GitHub에서 별 주기")}
      </a>
      <button
        type="button"
        className="icon-button nudge-card__close"
        title={t("닫기")}
        aria-label={t("닫기")}
        onClick={() => dismissNudge(STAR_ON_GITHUB)}
      >
        <X size={14} />
      </button>
    </aside>
  );
}

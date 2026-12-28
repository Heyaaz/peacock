import { useEffect, useRef } from "react";
import { subscribeUndeliveredMessages, undeliveredMessage } from "../composer-draft-store";
import { t } from "../i18n";

export function useUndeliveredAlert(report: (message: string) => void): void {
  const latest = useRef(report);
  latest.current = report;
  useEffect(
    () =>
      subscribeUndeliveredMessages((sessionId) => {
        const message = undeliveredMessage(sessionId);
        if (!message) return;
        latest.current(
          message.uncertain
            ? t("첫 메시지가 전송됐는지 확인할 수 없습니다. 터미널과 채팅 입력창을 확인해 주세요.")
            : t("첫 메시지를 보내지 못했습니다. 채팅 입력창에 남겨 두었습니다."),
        );
      }),
    [],
  );
}

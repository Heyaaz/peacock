import { useCallback } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type {
  AgentControlPreferences,
  ToolViewMode,
} from "../backend/types";
import { t } from "../i18n";
import { humanErrorMessage } from "./format";
import { storePhoneToolViewMode } from "./phone-settings";

export function usePreferenceToggles(
  settingsBridge: NonNullable<Window["agentControlDesktop"]>["settings"] | undefined,
  preferencesRef: MutableRefObject<AgentControlPreferences>,
  setPreferences: Dispatch<SetStateAction<AgentControlPreferences>>,
  setAppError: (message: string) => void,
  setAppNotice: (message: string) => void,
) {
  const toggleThoughtsExpanded = useCallback((): void => {
    const current = preferencesRef.current.thoughtsExpanded;
    const next = !current;
    if (!settingsBridge) {
      setAppNotice(t("설정은 Peacock 데스크톱 앱에서 열 수 있습니다."));
      return;
    }
    setPreferences((latest) => ({ ...latest, thoughtsExpanded: next }));
    void settingsBridge.setThoughtsExpanded(next).then(
      (saved) =>
        setPreferences((latest) => ({
          ...latest,
          thoughtsExpanded: saved,
        })),
      (error: unknown) => {
        setPreferences((latest) => ({
          ...latest,
          thoughtsExpanded: current,
        }));
        setAppError(humanErrorMessage(error));
      },
    );
  }, [settingsBridge, setAppError, setAppNotice]);
  const changeToolViewMode = useCallback(
    (next: ToolViewMode): void => {
      const current = preferencesRef.current.toolViewMode;
      if (next === current) return;
      setPreferences((latest) => ({ ...latest, toolViewMode: next }));
      if (!settingsBridge) {
        storePhoneToolViewMode(next);
        return;
      }
      void settingsBridge.setToolViewMode(next).then(
        (saved) =>
          setPreferences((latest) => ({ ...latest, toolViewMode: saved })),
        (error: unknown) => {
          setPreferences((latest) => ({
            ...latest,
            toolViewMode: current,
          }));
          setAppError(humanErrorMessage(error));
        },
      );
    },
    [settingsBridge],
  );

  return { toggleThoughtsExpanded, changeToolViewMode };
}

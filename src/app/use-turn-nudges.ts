import { useCallback, useEffect, useState } from "react";
import type { AgentSession } from "../backend/types";
import { createTurnClock, isLongTask } from "./nudge-rules";
import {
  noteNudgeActiveDay,
  noteNudgeError,
  noteNudgeWin,
} from "./nudge-store";
import { armNotifyPrompt } from "./notify-prompt-store";

export function useTurnNudges(
  sessions: readonly AgentSession[],
): (sessionId: string) => void {
  const [clock] = useState(createTurnClock);

  useEffect(() => {
    const now = Date.now();
    for (const session of sessions) {
      const seen = clock.observe(session, now);
      if (seen === "started") {
        noteNudgeActiveDay(now);
        armNotifyPrompt();
      } else if (seen === "failed") noteNudgeError();
    }
  }, [clock, sessions]);

  return useCallback(
    (sessionId: string): void => {
      if (isLongTask(clock.elapsed(sessionId, Date.now())))
        noteNudgeWin("task_finished");
    },
    [clock],
  );
}

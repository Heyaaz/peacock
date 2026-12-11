import { useCallback, useEffect, useState } from "react";
import type { AgentSession } from "../backend/types";
import { createTurnClock, isLongTask } from "./nudge-rules";
import {
  noteNudgeActiveDay,
  noteNudgeError,
  noteNudgeWin,
} from "./nudge-store";
import { armNotifyPrompt } from "./notify-prompt-store";

/**
 * Turns the sessions' own changes into what the one-time nudges listen for: a turn that ran gives a
 * day of use, a turn that failed is an error that takes a nudge back, and a long turn that ended
 * without failing is a win.
 *
 * A turn that starts is also the moment the offer to turn notifications on is made (`armNotifyPrompt`):
 * somebody has just given the app work, and may walk away from it.
 *
 * The turn's end is told by the runtime's own "completed" activity (never a cancelled or failed
 * turn), which the caller hands to the returned function; the rows only say when it started.
 */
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
        void armNotifyPrompt();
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

import { useEffect, useRef, useState } from "react";
import { humanErrorMessage } from "./format";
import type { SidebarDelegations } from "./use-delegations";

export interface AutoWakeTarget {
  sessionId: string;
  delegations: SidebarDelegations;
}

export function useAutoWake({ sessionId, delegations }: AutoWakeTarget) {
  const { autoWake, subscribe } = delegations;
  const [enabled, setEnabled] = useState(() => autoWake(sessionId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const savingRef = useRef(false);

  useEffect(() => {
    const read = (): void => {
      if (!savingRef.current) setEnabled(autoWake(sessionId));
    };
    const unsubscribe = subscribe(read);
    read();
    return unsubscribe;
  }, [autoWake, subscribe, sessionId]);

  async function change(next: boolean): Promise<void> {
    if (!delegations.setAutoWake) return;
    savingRef.current = true;
    setEnabled(next);
    setSaving(true);
    setError("");
    try {
      await delegations.setAutoWake(sessionId, next);
      setEnabled(autoWake(sessionId));
    } catch (failure) {
      setEnabled(!next);
      setError(humanErrorMessage(failure));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return { enabled, saving, error, change };
}

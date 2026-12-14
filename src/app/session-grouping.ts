import { useCallback, useState } from "react";
import type { SessionGrouping } from "./sidebar-model";

const GROUPING_STORAGE_KEY = "gajae.sidebar.grouping";

function storedGrouping(): SessionGrouping {
  try {
    const saved = window.localStorage.getItem(GROUPING_STORAGE_KEY);
    if (saved === "status" || saved === "machine") return saved;
    return "project";
  } catch {
    return "project";
  }
}

function storeGrouping(value: SessionGrouping): void {
  try {
    window.localStorage.setItem(GROUPING_STORAGE_KEY, value);
  } catch {
  }
}

export function useSessionGrouping() {
  const [grouping, setGroupingState] = useState<SessionGrouping>(storedGrouping);
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const setGrouping = useCallback((value: SessionGrouping) => {
    setGroupingState(value);
    storeGrouping(value);
  }, []);
  const toggleProject = useCallback((projectId: string) => {
    setCollapsedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }, []);
  return { grouping, setGrouping, collapsedProjects, toggleProject };
}

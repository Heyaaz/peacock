import { createContext } from "react";

export const NO_LIVE_SUBAGENT_TOOLS: ReadonlySet<string> = new Set();

export const LiveSubagentToolsContext = createContext<ReadonlySet<string>>(NO_LIVE_SUBAGENT_TOOLS);

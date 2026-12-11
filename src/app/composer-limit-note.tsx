import { useEffect, useState } from "react";
import type { AgentKindId } from "../../shared/agent-contract";
import type { ModelUsageDesktopBridge, ModelUsageProviderId, ModelUsageReport } from "../../shared/model-usage";
import { pollModelUsage } from "./model-usage-poll";
import { limitNote, limitNoteText, usageProviderOf } from "./usage-limit-note";

function LimitNoteLine({ provider, bridge }: { provider: ModelUsageProviderId; bridge?: ModelUsageDesktopBridge }) {
  // The desktop is the only host that can read the providers' traces; a phone or the web build has none.
  const host = bridge ?? (typeof window === "undefined" ? undefined : window.agentControlDesktop?.usage);
  const [reading, setReading] = useState<{ report: ModelUsageReport; now: number } | null>(null);
  useEffect(() => {
    if (!host) return;
    return pollModelUsage(host, (report) => setReading({ report, now: Date.now() }));
  }, [host]);
  const source = reading?.report.sources.find((candidate) => candidate.id === provider);
  const note = source && reading ? limitNote(source, reading.now) : undefined;
  if (!source || !note) return null;
  return (
    <p className="composer-limit-note" data-provider={provider}>
      {limitNoteText(source, note)}
    </p>
  );
}

/**
 * One quiet line under the composer once the limit of the session's own provider is nearly spent,
 * so the first word of it comes before the agent stops, not as its error after. Nothing while the
 * provider has room, for an agent with no metered limit, or before the first reading.
 */
export function ComposerLimitNote({ agentKind, bridge }: { agentKind: AgentKindId | undefined; bridge?: ModelUsageDesktopBridge }) {
  const provider = usageProviderOf(agentKind);
  return provider ? <LimitNoteLine provider={provider} bridge={bridge} /> : null;
}

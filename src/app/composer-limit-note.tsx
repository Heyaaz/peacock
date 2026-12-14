import { useEffect, useState } from "react";
import type { AgentKindId } from "../../shared/agent-contract";
import type { ModelUsageDesktopBridge, ModelUsageProviderId, ModelUsageReport } from "../../shared/model-usage";
import { pollModelUsage } from "./model-usage-poll";
import { limitNote, limitNoteText, usageProviderOf } from "./usage-limit-note";

function LimitNoteLine({ provider, bridge }: { provider: ModelUsageProviderId; bridge?: ModelUsageDesktopBridge }) {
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

export function ComposerLimitNote({ agentKind, bridge }: { agentKind: AgentKindId | undefined; bridge?: ModelUsageDesktopBridge }) {
  const provider = usageProviderOf(agentKind);
  return provider ? <LimitNoteLine provider={provider} bridge={bridge} /> : null;
}

import { eventSessionId, type AgentEvent } from "../shared/agent-contract.js";

const SEARCH_CONTENT_EVENTS = new Set<AgentEvent["type"]>([
  "session.created",
  "session.updated",
  "session.deleted",
  "transcript.appended",
  "transcript.removed",
  "transcript.synced",
  "transcript.invalidated",
  "message.delta",
  "message.updated",
  "thought.delta",
  "plan.updated",
  "tool.updated",
]);

export function applySearchInvalidation(
  event: AgentEvent,
  invalidate: (sessionId?: string) => void,
): void {
  if (!SEARCH_CONTENT_EVENTS.has(event.type)) return;
  const sessionId = eventSessionId(event);
  if (sessionId) invalidate(sessionId);
  else invalidate();
}

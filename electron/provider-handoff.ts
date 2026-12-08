import { agentCatalogEntry, sessionAgentKind } from "../shared/agent-catalog.js";
import { isAgentKindId } from "../shared/agent-contract.js";
import type {
  AgentSession,
  CreateSessionInput,
  MessageDelivery,
  TranscriptItem,
} from "../shared/agent-contract.js";
import {
  buildHandoffPrompt,
  handoffRuntimeFor,
  handoffTargetKinds,
  hasHandoffConversation,
  type HandoffResult,
  type HandoffSessionInput,
} from "../shared/provider-handoff.js";
import type { ResolvedMessageInput } from "./gjc-sdk-model.js";

/**
 * The part of a session host a handoff needs. `AgentRouter` and
 * `GjcSdkController` both satisfy it.
 */
export interface ProviderHandoffHost {
  listSessions(): Promise<AgentSession[]>;
  getTranscript(sessionId: string): Promise<TranscriptItem[]>;
  createSession(input: CreateSessionInput): Promise<AgentSession>;
  deleteSession(sessionId: string): Promise<void>;
  sendMessage(
    sessionId: string,
    input: ResolvedMessageInput,
  ): Promise<MessageDelivery>;
  /** Starts a terminal agent's terminal and waits for it; required for Claude Code. */
  sendFirstMessage?(
    sessionId: string,
    input: ResolvedMessageInput,
    options?: { timeoutMs?: number },
  ): Promise<MessageDelivery>;
}

export interface ProviderHandoffOptions {
  log?: (message: string, error?: unknown) => void;
}

/** The validation IPC applies before the service sees the request. */
export function handoffRequest(value: unknown): HandoffSessionInput {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Handoff request must be an object");
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate))
    if (key !== "sourceSessionId" && key !== "targetAgentKind")
      throw new Error("Handoff request contains an unknown field");
  const sourceSessionId = candidate.sourceSessionId;
  if (
    typeof sourceSessionId !== "string" ||
    !sourceSessionId.trim() ||
    sourceSessionId.length > 256
  )
    throw new Error("Handoff source session is invalid");
  if (!isAgentKindId(candidate.targetAgentKind))
    throw new Error("Handoff target agent is invalid");
  return { sourceSessionId, targetAgentKind: candidate.targetAgentKind };
}

/**
 * Creates a session of another agent in the same folder and sends it the source's
 * conversation as its first message.
 *
 * The new session carries the original request, the recent exchange, a previous
 * compaction and the files tools touched, within the budget `buildHandoffPrompt`
 * enforces. A chat target that refuses the message ends the handoff: the empty
 * session is removed rather than left behind.
 *
 * Claude Code opens only a terminal here, so its prompt is typed once the agent
 * can take input. That wait can include a folder-trust answer the user makes in
 * the terminal, so the call returns with the session and delivery continues in
 * the background instead of holding the request open.
 */
export async function handoffSession(
  host: ProviderHandoffHost,
  input: HandoffSessionInput,
  options: ProviderHandoffOptions = {},
): Promise<HandoffResult> {
  const source = (await host.listSessions()).find(
    (session) => session.id === input.sourceSessionId,
  );
  if (!source) throw new Error("이어갈 세션을 찾지 못했습니다.");
  const sourceKind = sessionAgentKind(source);
  if (!handoffTargetKinds(sourceKind).includes(input.targetAgentKind))
    throw new Error(
      `${agentCatalogEntry(input.targetAgentKind).name}(으)로는 이 세션을 이어갈 수 없습니다.`,
    );
  const items = await host.getTranscript(source.id);
  if (!hasHandoffConversation(items))
    throw new Error("이 세션에는 이어갈 대화가 없습니다.");
  const target = agentCatalogEntry(input.targetAgentKind);
  const prompt = buildHandoffPrompt(source, items, target.name);
  const sourceTitle = source.title.trim() || source.id;
  const title = `${sourceTitle} · ${target.name}`.slice(0, 200);
  const terminalTarget = input.targetAgentKind === "claude";
  if (terminalTarget && !host.sendFirstMessage)
    throw new Error("Claude Code로 이어가려면 터미널 전송 경로가 필요합니다.");

  let created: AgentSession | undefined;
  try {
    created = await host.createSession({
      title,
      workspace: source.workspace,
      runtime: handoffRuntimeFor(input.targetAgentKind),
      isolation: "workspace",
      ...(input.targetAgentKind === "gjc"
        ? {}
        : {
            agentKind: input.targetAgentKind,
            surface: terminalTarget ? ("terminal" as const) : ("chat" as const),
          }),
    });
    const message: ResolvedMessageInput = {
      text: prompt,
      images: [],
      files: [],
    };
    if (terminalTarget) {
      const session = created;
      const log =
        options.log ??
        ((text: string, error?: unknown) => console.error(text, error));
      void host
        .sendFirstMessage!(session.id, message)
        .then((delivery) => {
          if (delivery === "prompt" || delivery === "steer") return;
          log(
            `Handoff to ${session.id} was not delivered: ${delivery.detail}`,
          );
        })
        .catch((error: unknown) => {
          log(`Handoff to ${session.id} failed`, error);
        });
      return {
        session,
        delivery: {
          kind: "pending",
          detail:
            "Claude Code가 준비되면 첫 메시지를 자동으로 보냅니다. 처음 여는 폴더는 터미널에서 신뢰를 승인해 주세요.",
        },
      };
    }
    const delivery = await host.sendMessage(created.id, message);
    if (delivery === "prompt" || delivery === "steer")
      return { session: created, delivery: { kind: "sent" } };
    throw new Error(
      `이어받을 에이전트가 요청을 받지 않았습니다: ${delivery.detail}`,
    );
  } catch (error) {
    if (created)
      await host.deleteSession(created.id).catch(() => undefined);
    throw error;
  }
}

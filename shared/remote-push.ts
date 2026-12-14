
export const REMOTE_PUSH_PREFIX = "/api/push/";

export const REMOTE_PUSH_API = {
  publicKey: `${REMOTE_PUSH_PREFIX}public-key`,
  subscribe: `${REMOTE_PUSH_PREFIX}subscribe`,
} as const;

export type RemotePushKind = "permission" | "completed" | "failed";

export interface RemotePushPayload {
  kind: RemotePushKind;
  sessionId: string;
}

export function remotePushKind(category: string): RemotePushKind | undefined {
  return category === "permission" || category === "completed" || category === "failed" ? category : undefined;
}

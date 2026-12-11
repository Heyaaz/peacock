/**
 * Web Push between the host and a paired phone (#305).
 *
 * A phone that installed the remote client on its home screen can ask the host to
 * wake it when a session needs it. The push leaves the tailnet through the
 * browser vendor's push service, so what it carries is kept to a kind and a
 * session ID: no title, message, or path. The service worker turns the kind into
 * a fixed sentence, and a tap opens the app, which reads the session again
 * through the authenticated API.
 *
 * `web/sw.js` cannot import this module; it mirrors the kinds by hand.
 */

export const REMOTE_PUSH_PREFIX = "/api/push/";

export const REMOTE_PUSH_API = {
  publicKey: `${REMOTE_PUSH_PREFIX}public-key`,
  subscribe: `${REMOTE_PUSH_PREFIX}subscribe`,
} as const;

/** What a push can say: the outcomes a desktop notification announces. */
export type RemotePushKind = "permission" | "completed" | "failed";

/** The whole push body. It is encrypted for the phone, but it still travels through a third party and ends on a lock screen. */
export interface RemotePushPayload {
  kind: RemotePushKind;
  sessionId: string;
}

/**
 * The push a session activity becomes, if any.
 *
 * Only the outcomes a user waits for are pushed. The per-message ping and a
 * recovered connection are incidental, and buzzing a phone for each would teach
 * the user to turn the switch off.
 */
export function remotePushKind(category: string): RemotePushKind | undefined {
  return category === "permission" || category === "completed" || category === "failed" ? category : undefined;
}

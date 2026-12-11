import { useCallback, useEffect, useRef } from "react";
import type { RefObject } from "react";
import { reattachReason } from "../composer-attach";
import type { PastedText } from "../composer-paste";
import {
  claimStoredDraft,
  draftClaimed,
  draftSaver,
  holdUnrestoredAttachments,
  releaseUnrestoredAttachments,
  withUnrestoredAttachments,
} from "../composer-draft-store";
import type { DraftAttachmentRef, DraftContent } from "../composer-draft-store";
import { pastedTextsOf, setPastedTexts } from "./composer-pastes";

export interface StoredDraftEnv {
  sessionId: string;
  /**
   * The session the composer's state belongs to. It is set while a switch settles, one render before
   * `sessionId` and the state agree, so it is what a write is filed under.
   */
  ownerRef: RefObject<string>;
  /** The draft as it stands now. Read from the refs the switch has already updated, never from render values. */
  snapshot: () => DraftContent;
  /** Only to run the write when one of them changes. */
  changes: readonly unknown[];
  /** Puts the saved words back in the draft, the way a rejected send does. */
  restoreText: (owner: string, text: string) => void;
  /** Leases an `@` file again; throws when it is gone. Absent where there are no workspace files (a remote device). */
  restoreWorkspaceFile?: (owner: string, relativePath: string) => Promise<void>;
  /** Names what could not be brought back, so the person attaches it again. */
  reportMissing: (owner: string, missing: Array<{ name: string; reason: string }>) => void;
}

/**
 * Keeps the composer's draft in storage and brings the last page's draft back.
 *
 * Restoring happens once per session per page, the first time the session is shown. Writing waits for
 * that, so a draft that has not been read yet is never overwritten by the empty one a fresh page starts with.
 *
 * Returns what to call when the person dismisses the list of what could not be brought back: the
 * draft stops naming it, so a restart does not ask for it again.
 */
export function useStoredDraft(env: StoredDraftEnv): () => void {
  const latest = useRef(env);
  latest.current = env;

  useEffect(() => {
    const owner = latest.current.sessionId;
    const stored = claimStoredDraft(owner);
    if (!stored) return;
    const { restoreText, restoreWorkspaceFile, reportMissing } = latest.current;
    if (stored.text.trim().length > 0) restoreText(owner, stored.text);
    if (stored.pastes.length > 0) {
      const restored: PastedText[] = stored.pastes.map((text) => ({
        id: `paste-${crypto.randomUUID()}`,
        text,
      }));
      setPastedTexts(owner, [...restored, ...pastedTextsOf(owner)]);
    }
    if (stored.attachments.length === 0) return;
    // Until each is back, what is written still names it: the draft is written in this same commit,
    // before any lease has been asked for again.
    holdUnrestoredAttachments(owner, stored.attachments);
    void (async () => {
      const missing: Array<{ name: string; reason: string }> = [];
      for (const ref of stored.attachments as readonly DraftAttachmentRef[]) {
        // Only an `@` file has a path the renderer can name; the host issued every other lease for a
        // file it alone knows the path of, and the lease ended with the page.
        if (ref.kind === "file" && ref.label && restoreWorkspaceFile) {
          try {
            await restoreWorkspaceFile(owner, ref.label);
            continue;
          } catch {
            missing.push({ name: ref.label, reason: reattachReason("gone") });
            continue;
          }
        }
        missing.push({ name: ref.label ?? ref.name, reason: reattachReason("lost") });
      }
      if (missing.length > 0) reportMissing(owner, missing);
    })();
  }, [env.sessionId]);

  const [value, images, files, pastes] = env.changes;
  useEffect(() => {
    const owner = latest.current.ownerRef.current;
    if (!draftClaimed(owner)) return;
    draftSaver.save(owner, withUnrestoredAttachments(owner, latest.current.snapshot()));
  }, [value, images, files, pastes]);

  // Leaving the screen writes what is waiting, so a move between screens never loses the last words.
  useEffect(() => () => draftSaver.flush(), []);

  return useCallback((): void => {
    const owner = latest.current.ownerRef.current;
    if (!releaseUnrestoredAttachments(owner) || !draftClaimed(owner)) return;
    draftSaver.save(owner, latest.current.snapshot());
  }, []);
}

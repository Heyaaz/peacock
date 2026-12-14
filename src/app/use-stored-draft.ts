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
  ownerRef: RefObject<string>;
  snapshot: () => DraftContent;
  changes: readonly unknown[];
  restoreText: (owner: string, text: string) => void;
  restoreWorkspaceFile?: (owner: string, relativePath: string) => Promise<void>;
  reportMissing: (owner: string, missing: Array<{ name: string; reason: string }>) => void;
}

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
    holdUnrestoredAttachments(owner, stored.attachments);
    void (async () => {
      const missing: Array<{ name: string; reason: string }> = [];
      for (const ref of stored.attachments as readonly DraftAttachmentRef[]) {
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

  useEffect(() => () => draftSaver.flush(), []);

  return useCallback((): void => {
    const owner = latest.current.ownerRef.current;
    if (!releaseUnrestoredAttachments(owner) || !draftClaimed(owner)) return;
    draftSaver.save(owner, latest.current.snapshot());
  }, []);
}

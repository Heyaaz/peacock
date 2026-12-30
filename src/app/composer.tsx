import type { FileAttachment, MessageDelivery, WorkspaceFileIndex } from "../../shared/agent-contract";
import { matchesShortcut } from "../../shared/shortcuts";
import type { AgentCommand, AgentConfigOption, ImageAttachment, MessageInput } from "../backend/types";
import {
  appendPendingRequest,
  consumeQueuePullKey,
  IME_FOLLOWUP_WINDOW_MS,
  inlineImageAttachment,
  imeCommitSubmits,
  isImmediateSdkCommandSubmission,
  isDuplicateSubmission,
  parkDraft,
  moveRequest,
  pullQueuedRequest,
  liveTurnSubmissionMode,
  releaseRequests,
  resolveModelPreset,
  restoreDraft,
  restorePulledDraft,
  withoutReleasedRequest,
  withSteerPrefix,
} from "../composer-utils";
import {
  attachmentRoom,
  limitReason,
  MAX_MESSAGE_FILES,
  MAX_MESSAGE_IMAGES,
  mergeWithinLimit,
  prepareIntake,
  rejection,
} from "../composer-attach";
import type { AttachKind, RejectedFile } from "../composer-attach";
import { clipboardFiles, decidePaste, textWithRestoredPaste, withPastedTexts } from "../composer-paste";
import type { PastedText } from "../composer-paste";
import {
  activeMention,
  mentionKeyAction,
  rankMentionCandidates,
  withMentionText,
  withoutMention,
} from "../composer-mentions";
import type {
  LiveTurnSubmissionMode,
  PendingRequest,
  QueuePullTarget,
} from "../composer-utils";
import {
  ArrowUp,
  CircleStop,
  FolderOpen,
  Paperclip,
} from "lucide-react";
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ClipboardEvent, FormEvent, KeyboardEvent, Ref } from "react";
import { flushSync } from "react-dom";
import { httpUrls, humanErrorMessage } from "./format";
import { LinkPreviewCard } from "./primitives";
import { t } from "../i18n";
import {
  cancelHoldingQueue,
  canReleaseQueue,
  composerDraftRecoveries,
  composerQueue,
  composerSnapshots,
  deliveredSteerRequest,
  discardDeliveredSteer,
  mergePreparedAttachments,
  mergeRecoveredDraft,
  acknowledgeComposerDraftRecoveries,
  prefillComposerDraft,
  publishComposerDraftRecovery,
  heldComposerRequest,
  immediateSteerText,
  withoutIdleSteerPrefix,
  releasingQueues,
  requestQueueReleaseRetry,
  restoreRejectedDraft,
  resumeComposerQueue,
  saveComposerQueue,
  saveComposerSnapshot,
  storePreparedAttachments,
  subscribeComposerDraftRecovery,
  subscribeComposerQueue,
  withoutHold,
} from "./composer-session";
import type { ComposerDraft } from "./composer-session";
import {
  FAST_SERVICE_TIERS,
  fastTierBusy,
  requestFastTier,
} from "./composer-fast-tier";
import type { FastTierRequest } from "./composer-fast-tier";
import { handleComposerEnter, selectedCommandDraft } from "./composer-enter";
import { Collapse } from "./collapse";
import { ComposerAttachments } from "./composer-attachments";
import { RejectedFiles } from "./composer-rejected-files";
import { attachmentRefs, discardDraft, draftSaver } from "../composer-draft-store";
import { nativePickFiles, nativeReadDroppedFile } from "../native/native-workspace-ops";
import { isTextEntryTarget, modalDialogOpen } from "./shell-model";
import { useStoredDraft } from "./use-stored-draft";
import { addPastedText, clearPastedTexts, pastedTextsOf, takePastedText, usePastedTexts } from "./composer-pastes";
import { CommandList } from "./composer-command-list";
import { MentionList } from "./composer-mention-list";
import type { MentionFiles } from "./composer-mention-list";
import { ModelControls } from "./composer-model-controls";
import { mayFocusAfterPick } from "./composer-focus";
import {
  droppedRefusal,
  useAppShellFileDrop,
  useClosePopovers,
  useSelectedCommandVisible,
  useTextareaAutosize,
} from "./use-composer-dom-effects";
import { useMentionFilesLoader, useSelectedMentionVisible } from "./use-mention-files";
import { QueueList } from "./composer-queue-list";
import { usePromptSuggestion } from "./use-prompt-suggestion";
import { WorkspaceSwitcher } from "./composer-workspace-switcher";
import type { CommandsLoad } from "./use-composer-model";

export {
  acknowledgeComposerDraftRecoveries,
  canReleaseQueue,
  cancelHoldingQueue,
  composerDraftRecoveries,
  composerQueue,
  heldComposerRequest,
  mergePreparedAttachments,
  mergeRecoveredDraft,
  parkComposerSession,
  prefillComposerDraft,
  publishComposerDraftRecovery,
  queueReleaseInFlight,
  releaseQueuedSession,
  requestQueueReleaseRetry,
  restoreRejectedDraft,
  saveComposerQueue,
  saveComposerSnapshot,
  storePreparedAttachments,
  submitComposerInput,
  subscribeComposerDraftRecovery,
  subscribeComposerQueue,
  subscribeComposerReleaseRetry,
} from "./composer-session";
export type { ComposerDraftRecovery, ComposerSnapshot } from "./composer-session";
export {
  advertisesFast,
  FastTierControls,
  fastTierBusy,
  requestFastTier,
} from "./composer-fast-tier";
export type { FastTierControlsProps, FastTierRequest } from "./composer-fast-tier";
export { handleComposerEnter, selectedCommandDraft } from "./composer-enter";
export type { ComposerEnterEffects, ComposerEnterEvent } from "./composer-enter";
export { QueueChip } from "./composer-queue-chip";
export type { QueueChipProps } from "./composer-queue-chip";

const MENTION_RESULT_LIMIT = 30;

export interface ComposerHandle {
  focusForSteer(): boolean;
}

export interface ComposerProps {
  ref?: Ref<ComposerHandle>;
  sessionId: string;
  running: boolean;
  sessionTitle: string;
  workspace: string;
  workspaces: string[];
  commands: AgentCommand[];
  commandsLoad?: CommandsLoad;
  configOptions: AgentConfigOption[];
  modelDisplay?: string;
  thinking?: string;
  usagePercent?: number | null;
  serviceTier?: string;
  runningSubmission: LiveTurnSubmissionMode;
  onSend: (input: MessageInput) => Promise<MessageDelivery | undefined>;
  onCancel: () => Promise<void>;
  onFlushQueued: () => Promise<void>;
  onCompact?: () => void;
  onNewSession?: () => void;
  onLogin?: () => void;
  onResumePicker?: () => void;
  onOpenModels?: () => void;
  onWorkspaceChange?: (workspace: string) => void;
  onConfigChange?: (configId: string, value: string) => void;
  onCycleThinking?: () => void;
  onCommandPaletteOpen?: () => void;
  onModelMenuOpen?: () => void;
  readOnly?: boolean;
  onSuggestNextInput?: (sessionId: string) => Promise<string | null>;
  turnCompletion?: { sessionId: string };
  listMentionFiles?: (sessionId: string) => Promise<WorkspaceFileIndex>;
}

export const Composer = memo(function Composer({
  ref,
  sessionId,
  running,
  sessionTitle,
  workspace,
  workspaces,
  commands,
  commandsLoad = "ready",
  configOptions,
  modelDisplay,
  thinking,
  usagePercent,
  serviceTier,
  runningSubmission,
  onSend,
  onCancel,
  onFlushQueued,
  onCompact,
  onNewSession,
  onLogin,
  onResumePicker,
  onOpenModels,
  onWorkspaceChange,
  onConfigChange,
  onCycleThinking,
  onCommandPaletteOpen,
  onModelMenuOpen,
  readOnly = false,
  onSuggestNextInput,
  turnCompletion,
  listMentionFiles,
}: ComposerProps) {
  const [value, setValue] = useState(() => composerSnapshots.get(sessionId)?.value ?? "");
  const [images, setImages] = useState(() => composerSnapshots.get(sessionId)?.images ?? []);
  const [files, setFiles] = useState(() => composerSnapshots.get(sessionId)?.files ?? []);
  const [attachmentError, setAttachmentError] = useState("");
  const [rejected, setRejected] = useState<RejectedFile[]>([]);
  const inFlightRef = useRef(new Map<string, { images: number; files: number }>());
  const pastes = usePastedTexts(sessionId);
  const [pasteNotice, setPasteNotice] = useState("");
  const [configNotice, setConfigNotice] = useState("");
  const [choosingImages, setChoosingImages] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fastMode = FAST_SERVICE_TIERS.has(serviceTier ?? "");
  const [fastRequest, setFastRequest] = useState<FastTierRequest | null>(null);
  const fastRequestRef = useRef<FastTierRequest | null>(null);
  const fastBusy = fastTierBusy(fastRequest, sessionId);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [configMenu, setConfigMenu] = useState<string | null>(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const [caret, setCaret] = useState<number | null>(null);
  const [mentionFiles, setMentionFiles] = useState<MentionFiles | null>(null);
  const [mentionSelection, setMentionSelection] = useState({ query: "", index: 0 });
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number | null>(null);
  const pendingQueue = useSyncExternalStore(
    useCallback((notify: () => void) => subscribeComposerQueue(sessionId, notify), [sessionId]),
    () => composerQueue(sessionId),
    () => composerQueue(sessionId),
  );
  const [historyCursor, setHistoryCursor] = useState(-1);
  const draftsRef = useRef(new Map<string, ComposerDraft>(
    [...composerSnapshots].map(([id, snapshot]) => [id, {
      value: snapshot.value,
      images: snapshot.images,
      files: snapshot.files,
    }]),
  ));
  const draftSessionRef = useRef(sessionId);
  const renderedSessionRef = useRef(sessionId);
  renderedSessionRef.current = sessionId;
  const pendingPreparedRef = useRef(
    new Map<string, { images: ImageAttachment[]; files: FileAttachment[] }>(),
  );
  const mountedRef = useRef(false);
  const hasDraft =
    value.trim().length > 0 || images.length > 0 || files.length > 0 || pastes.length > 0;
  const composerRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const commandPaletteRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const submitAfterCompositionRef = useRef(false);
  const compositionEndedAtRef = useRef(0);
  const compositionSubmitScheduledRef = useRef(false);
  const enterArmedAtRef = useRef(0);
  const lastSubmissionRef = useRef({ text: "", at: 0 });
  useImperativeHandle(
    ref,
    () => ({
      focusForSteer() {
        const input = textareaRef.current;
        if (!input || input.disabled) return false;
        const waiting = composerQueue(renderedSessionRef.current).some((entry) => !entry.delivered && !entry.held);
        if (liveTurnSubmissionMode(input.value, runningSubmission, waiting) !== "steer")
          flushSync(() => setValue(withSteerPrefix(input.value)));
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
        return true;
      },
    }),
    [runningSubmission],
  );
  const valueRef = useRef(value);
  valueRef.current = value;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const filesRef = useRef(files);
  const pendingMentionsRef = useRef(new Map<string, Set<string>>());
  filesRef.current = files;
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const choosingFilesRef = useRef(false);
  const promptHistoryRef = useRef(new Map<string, string[]>());
  const historyDraftRef = useRef("");
  const settingsBridge = window.agentControlDesktop?.settings;
  const workspaceBridge = window.agentControlDesktop?.gjc;
  const mentionSource = useMemo(
    () => workspaceBridge ?? (listMentionFiles ? { listWorkspaceFiles: listMentionFiles } : undefined),
    [workspaceBridge, listMentionFiles],
  );
  const slashBody =
    value.startsWith("/") && !value.includes("\n") ? value.slice(1) : null;
  const commandQuery =
    slashBody !== null && !/\s/u.test(slashBody)
      ? slashBody.toLowerCase()
      : null;
  const matchingCommands =
    commandQuery === null
      ? []
      : commands.filter(
          (command) =>
            (onLogin || command.name !== "login") &&
            (onResumePicker || command.name !== "resume") &&
            (onCompact || command.name !== "compact") &&
            (onNewSession || command.name !== "new") &&
            (onConfigChange || onOpenModels || (command.name !== "model" && command.name !== "effort")) &&
            (onConfigChange || command.name !== "effort") &&
            command.name !== "!" &&
            command.name.toLowerCase().includes(commandQuery),
        );
  const paletteOpen = commandQuery !== null;
  const mentionsEnabled = Boolean(mentionSource) && !readOnly;
  const mention = useMemo(
    () =>
      mentionsEnabled
        ? activeMention(value, Math.min(caret ?? value.length, value.length))
        : null,
    [mentionsEnabled, value, caret],
  );
  const mentionOpen = mention !== null && mention.start !== dismissedMentionStart;
  const mentionQuery = mentionOpen ? mention.query : null;
  const sessionMentionFiles = mentionFiles?.sessionId === sessionId ? mentionFiles : null;
  const readyCandidates =
    sessionMentionFiles?.status === "ready" ? sessionMentionFiles.candidates : null;
  const mentionMatches = useMemo(
    () =>
      readyCandidates && mentionQuery !== null
        ? rankMentionCandidates(readyCandidates, mentionQuery, MENTION_RESULT_LIMIT)
        : [],
    [readyCandidates, mentionQuery],
  );
  const mentionIndex =
    mentionSelection.query === mentionQuery ? mentionSelection.index : 0;
  const mentionPaletteRef = useRef<HTMLDivElement>(null);
  const suggestion = usePromptSuggestion({
    context: {
      sessionId,
      draftEmpty: value.length === 0,
      hasAttachments: images.length > 0 || files.length > 0 || pastes.length > 0,
      queued: pendingQueue.some((entry) => !entry.delivered),
      running,
      popupOpen: paletteOpen || mentionOpen,
      readOnly,
    },
    request: readOnly ? undefined : onSuggestNextInput,
  });
  const { trigger: triggerSuggestion } = suggestion;
  const handledCompletionRef = useRef(turnCompletion);
  useEffect(() => {
    if (turnCompletion === handledCompletionRef.current) return;
    handledCompletionRef.current = turnCompletion;
    if (turnCompletion?.sessionId === sessionId) triggerSuggestion();
  }, [turnCompletion, sessionId, triggerSuggestion]);
  const paletteRequestedRef = useRef(false);
  useEffect(() => {
    if (!paletteOpen) {
      paletteRequestedRef.current = false;
      return;
    }
    if (paletteRequestedRef.current) return;
    paletteRequestedRef.current = true;
    onCommandPaletteOpen?.();
  }, [paletteOpen, onCommandPaletteOpen]);
  const modelOption = configOptions.find(
    (option) =>
      option.type === "select" &&
      (option.category === "model" || option.id === "model"),
  );
  const thinkingOption = configOptions.find(
    (option) =>
      option.type === "select" &&
      (option.category === "thought_level" || option.id === "thinking"),
  );
  const currentEffort = String(
    thinking ?? thinkingOption?.currentValue ?? "off",
  );
  const modelMenuOpen = modelOption !== undefined && configMenu === modelOption.id;
  const modelListMissing = (modelOption?.options?.length ?? 0) <= 1;
  useEffect(() => {
    if (modelMenuOpen && modelListMissing) onModelMenuOpen?.();
  }, [modelMenuOpen, modelListMissing, onModelMenuOpen]);
  const draftUrl = httpUrls(value, 1)[0];
  const effortValueRef = useRef(currentEffort);
  effortValueRef.current = currentEffort;

  function stopRun(owner: string): void {
    void cancelHoldingQueue(owner, onCancel).catch(() => undefined);
  }

  function restoreRejectedSubmission(
    owner: string,
    input: MessageInput,
  ): void {
    publishComposerDraftRecovery(owner, input);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const discardPrepared = useCallback(
    (attachments: Array<{ token?: string }>): void => {
      const tokens = attachments.flatMap((attachment) =>
        attachment.token ? [attachment.token] : [],
      );
      if (tokens.length === 0 || !settingsBridge) return;
      void settingsBridge.discardAttachments(tokens).catch((error) =>
        setAttachmentError(error instanceof Error ? error.message : String(error)),
      );
    },
    [settingsBridge],
  );

  const reportRejected = useCallback((entries: readonly RejectedFile[]): void => {
    if (entries.length > 0) setRejected((current) => [...current, ...entries]);
  }, []);

  const commitPrepared = useCallback(
    (owner: string, kind: "images" | "files", prepared: ImageAttachment[] | FileAttachment[]): void => {
      if (owner === renderedSessionRef.current && owner === draftSessionRef.current) {
        if (kind === "images") {
          const { merged, dropped } = mergeWithinLimit(
            imagesRef.current,
            prepared as ImageAttachment[],
            MAX_MESSAGE_IMAGES,
          );
          discardPrepared(dropped);
          reportRejected(dropped.map((image) => rejection(image.name, limitReason("image"))));
          imagesRef.current = merged;
          setImages(merged);
        } else {
          const { merged, dropped } = mergeWithinLimit(
            filesRef.current,
            prepared as FileAttachment[],
            MAX_MESSAGE_FILES,
          );
          discardPrepared(dropped);
          reportRejected(dropped.map((file) => rejection(file.name, limitReason("file"))));
          filesRef.current = merged;
          setFiles(merged);
        }
        return;
      }
      if (owner === draftSessionRef.current) {
        const pending = pendingPreparedRef.current.get(owner) ?? { images: [], files: [] };
        if (kind === "images") pending.images.push(...prepared as ImageAttachment[]);
        else pending.files.push(...prepared as FileAttachment[]);
        pendingPreparedRef.current.set(owner, pending);
        return;
      }
      storePreparedAttachments(draftsRef.current, owner, kind, prepared);
    },
    [discardPrepared, reportRejected],
  );

  const takeFiles = useCallback(
    async (picked: readonly File[], kind?: AttachKind): Promise<void> => {
      if (picked.length === 0) return;
      const owner = sessionId;
      setAttachmentError("");
      setRejected([]);
      const room = attachmentRoom(
        { images: imagesRef.current.length, files: filesRef.current.length },
        inFlightRef.current.get(owner) ?? { images: 0, files: 0 },
      );
      const wanted = picked.filter((file) =>
        (kind ?? (file.type.startsWith("image/") ? "image" : "file")) === "image",
      ).length;
      const reserved = {
        images: Math.min(room.images, wanted),
        files: Math.min(room.files, picked.length - wanted),
      };
      const before = inFlightRef.current.get(owner) ?? { images: 0, files: 0 };
      inFlightRef.current.set(owner, {
        images: before.images + reserved.images,
        files: before.files + reserved.files,
      });
      try {
        const intake = await prepareIntake({
          files: picked,
          room,
          bridge: settingsBridge,
          inlineImage: inlineImageAttachment,
          kind,
        });
        if (intake.images.length > 0) commitPrepared(owner, "images", intake.images);
        if (intake.files.length > 0) commitPrepared(owner, "files", intake.files);
        if (renderedSessionRef.current === owner) reportRejected(intake.rejected);
      } catch (error) {
        setAttachmentError(humanErrorMessage(error));
      } finally {
        const after = inFlightRef.current.get(owner);
        if (after) {
          const left = {
            images: Math.max(0, after.images - reserved.images),
            files: Math.max(0, after.files - reserved.files),
          };
          if (left.images === 0 && left.files === 0) inFlightRef.current.delete(owner);
          else inFlightRef.current.set(owner, left);
        }
      }
    },
    [commitPrepared, reportRejected, sessionId, settingsBridge],
  );

  const addDroppedAttachments = useCallback(
    (dropped: FileList | readonly File[]): Promise<void> => takeFiles(Array.from(dropped)),
    [takeFiles],
  );

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const clipboard = event.clipboardData;
    if (readOnly || !clipboard) return;
    const action = decidePaste({
      text: clipboard.getData("text/plain"),
      files: clipboardFiles(clipboard),
      tiles: pastedTextsOf(sessionId).length,
    });
    if (action.type === "type") return;
    event.preventDefault();
    if (action.type === "attach") {
      void addDroppedAttachments(action.files);
      return;
    }
    if (!addPastedText(sessionId, action.text)) return;
    setAttachmentError("");
    setPasteNotice(
      t("긴 텍스트를 붙여넣은 텍스트로 첨부했습니다. 누르면 입력창으로 되돌립니다."),
    );
  }

  function editPastedText(paste: PastedText): void {
    const taken = takePastedText(sessionId, paste.id);
    if (!taken) return;
    const next = textWithRestoredPaste(valueRef.current, taken.text);
    valueRef.current = next;
    setValue(next);
    setCaret(next.length);
    setPasteNotice("");
    requestAnimationFrame(() => {
      const input = textareaRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(next.length, next.length);
    });
  }

  function removePastedText(paste: PastedText): void {
    takePastedText(sessionId, paste.id);
    setPasteNotice("");
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  useEffect(() => {
    effortValueRef.current = currentEffort;
  }, [currentEffort]);

  useEffect(() => {
    const previous = draftSessionRef.current;
    if (previous === sessionId) return;
    draftSessionRef.current = sessionId;
    parkDraft(draftsRef.current, previous, {
      value: valueRef.current,
      images: imagesRef.current,
      files: filesRef.current,
    });
    draftSaver.flush();
    const prepared = pendingPreparedRef.current.get(previous);
    if (prepared) {
      const draft = draftsRef.current.get(previous)!;
      draft.images = mergePreparedAttachments(draft.images, prepared.images, 6);
      draft.files = mergePreparedAttachments(draft.files, prepared.files, 5);
      pendingPreparedRef.current.delete(previous);
    }
    const restored = restoreDraft(draftsRef.current, sessionId);
    valueRef.current = restored.value;
    imagesRef.current = restored.images;
    filesRef.current = restored.files;
    setValue(restored.value);
    setImages(restored.images);
    setFiles(restored.files);
    setAttachmentError("");
    setRejected([]);
    setPasteNotice("");
    queueMicrotask(() => {
      setHistoryCursor(-1);
      historyDraftRef.current = "";
    });
  }, [sessionId]);

  useEffect(() => () => {
    for (const [owner, draft] of draftsRef.current) {
      saveComposerSnapshot(composerSnapshots, owner, {
        ...draft,
        pendingQueue: composerQueue(owner),
      });
    }
    saveComposerSnapshot(composerSnapshots, sessionId, {
      value: valueRef.current,
      images: imagesRef.current,
      files: filesRef.current,
      pendingQueue: composerQueue(sessionId),
    });
  }, [sessionId]);

  useEffect(() => {
    const applyRecoveries = (): void => {
      if (draftSessionRef.current !== sessionId) return;
      const entries = composerDraftRecoveries(sessionId);
      if (entries.length === 0) return;
      const recovered: MessageInput[] = [];
      let throughRevision = 0;
      let rejectedSend = false;
      for (const entry of entries) {
        const draft = restoreRejectedDraft(
          draftSessionRef.current,
          draftsRef.current,
          sessionId,
          entry.input,
        );
        if (!draft) continue;
        recovered.push({
          text: draft.value,
          images: draft.images,
          files: draft.files,
        });
        throughRevision = entry.revision;
        if (entry.origin === "rejected-send") rejectedSend = true;
      }
      if (recovered.length === 0) return;
      const merged = mergeRecoveredDraft(
        {
          value: valueRef.current,
          images: imagesRef.current,
          files: filesRef.current,
        },
        recovered,
      );
      valueRef.current = merged.value;
      imagesRef.current = merged.images;
      filesRef.current = merged.files;
      saveComposerSnapshot(composerSnapshots, sessionId, {
        ...merged,
        pendingQueue: composerQueue(sessionId),
      });
      acknowledgeComposerDraftRecoveries(sessionId, throughRevision);
      setValue(merged.value);
      setImages(merged.images);
      setFiles(merged.files);
      if (rejectedSend)
        setAttachmentError(
          t("전송 결과를 확인할 수 없습니다. 대화 기록을 확인한 뒤 다시 전송하세요."),
        );
    };
    const unsubscribe = subscribeComposerDraftRecovery(
      sessionId,
      applyRecoveries,
    );
    applyRecoveries();
    return unsubscribe;
  }, [sessionId]);

  const releaseMissingAttachments = useStoredDraft({
    sessionId,
    ownerRef: draftSessionRef,
    changes: [value, images, files, pastes],
    snapshot: () => ({
      text: valueRef.current,
      pastes: pastedTextsOf(draftSessionRef.current).map((paste) => paste.text),
      attachments: attachmentRefs(imagesRef.current, filesRef.current),
    }),
    restoreText: (owner, text) => prefillComposerDraft(owner, text),
    restoreWorkspaceFile: workspaceBridge
      ? async (owner, relativePath) => {
          const prepared = await workspaceBridge.attachWorkspaceFiles(owner, [relativePath]);
          commitPrepared(owner, "files", prepared);
        }
      : undefined,
    reportMissing: (owner, missing) => {
      if (renderedSessionRef.current === owner)
        reportRejected(missing.map((entry) => rejection(entry.name, entry.reason)));
    },
  });

  useEffect(() => {
    function isTerminalSurface(eventTarget?: EventTarget | null): boolean {
      const textarea = textareaRef.current;
      const target = eventTarget instanceof Element ? eventTarget : null;
      const activeElement = document.activeElement;
      return Boolean(
        textarea?.closest("[hidden]") ||
        target?.closest(".terminal-pane") ||
        (activeElement instanceof Element && activeElement.closest(".terminal-pane")),
      );
    }
    if (!onCycleThinking) return;
    function applyEffortCycle(): void {
      setConfigMenu(null);
      onCycleThinking?.();
    }
    function handleKeyboard(event: globalThis.KeyboardEvent): void {
      if (!matchesShortcut("cycleThinking", event)) return;
      if (isTerminalSurface(event.target)) return;
      if (modalDialogOpen(document)) return;
      event.preventDefault();
      event.stopPropagation();
      applyEffortCycle();
    }
    const unsubscribeNative =
      window.agentControlDesktop?.onCycleEffort(() => {
        if (!isTerminalSurface()) applyEffortCycle();
      });
    window.addEventListener("keydown", handleKeyboard, true);
    return () => {
      unsubscribeNative?.();
      window.removeEventListener("keydown", handleKeyboard, true);
    };
  }, [onCycleThinking]);

  useTextareaAutosize(textareaRef, value);

  useEffect(() => {
    setCommandIndex(0);
  }, [commandQuery]);

  useSelectedCommandVisible(
    commandPaletteRef,
    commandIndex,
    commandQuery,
    matchingCommands.length,
  );

  useMentionFilesLoader(mentionOpen, mentionSource, sessionId, setMentionFiles);
  useSelectedMentionVisible(mentionPaletteRef, mentionIndex, mentionMatches);

  useClosePopovers(composerRef, setWorkspaceOpen, setConfigMenu);

  useAppShellFileDrop(composerRef, setDragActive, addDroppedAttachments, setAttachmentError, readOnly);


  const releasePendingQueue = useCallback(async (resumeHeld = false): Promise<void> => {
    if (readOnly || releasingQueues.has(sessionId) || draftSessionRef.current !== sessionId) return;
    const owner = sessionId;
    const read = (): PendingRequest[] => composerQueue(owner);
    const write = (pending: PendingRequest[]): void => saveComposerQueue(owner, pending);
    if (read().some((entry) => entry.blocked && !entry.held)) return;
    if (resumeHeld) resumeComposerQueue(owner);
    releasingQueues.add(owner);
    try {
      if (running) await onFlushQueued();
      await releaseRequests({
        canSend: () =>
          canReleaseQueue(
            mountedRef.current,
            draftSessionRef.current,
            owner,
          ),
        read,
        write,
        send: (request) =>
          onSend({
            text: request.text,
            images: request.images,
            files: request.files,
          }),
      });
    } catch (error) {
      const pending = read();
      const head = pending.find((entry) => !entry.held);
      if (head) write(pending.map((entry) => entry === head ? { ...entry, blocked: true } : entry));
      if (draftSessionRef.current === owner) setAttachmentError(humanErrorMessage(error));
    } finally {
      releasingQueues.delete(owner);
      requestQueueReleaseRetry(owner, read());
    }
  }, [onFlushQueued, onSend, running, readOnly, sessionId]);

  function pullQueuedEntry(target: QueuePullTarget): void {
    if (releasingQueues.has(sessionId)) return;
    const pulled = pullQueuedRequest(composerQueue(sessionId), target);
    if (!pulled) return;
    saveComposerQueue(sessionId, pulled.pending);
    const restored = restorePulledDraft(
      {
        value: valueRef.current,
        images: imagesRef.current,
        files: filesRef.current,
      },
      pulled.entry,
    );
    setValue(restored.value);
    setImages(restored.images);
    setFiles(restored.files);
    const missing = pulled.entry.missingAttachments ?? [];
    if (missing.length > 0) setAttachmentError(t`다시 첨부하세요: ${missing.join(", ")}`);
    setHistoryCursor(-1);
    historyDraftRef.current = "";
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(restored.value.length, restored.value.length);
    });
  }

  function discardQueuedEntry(id: string): void {
    if (releasingQueues.has(sessionId)) return;
    saveComposerQueue(sessionId, withoutReleasedRequest(composerQueue(sessionId), id));
  }

  function moveQueuedEntry(id: string, offset: -1 | 1): void {
    if (releasingQueues.has(sessionId)) return;
    saveComposerQueue(sessionId, moveRequest(composerQueue(sessionId), id, offset));
  }

  const deliveringSteersRef = useRef(false);
  async function deliverSteersNow(): Promise<void> {
    if (readOnly || deliveringSteersRef.current) return;
    deliveringSteersRef.current = true;
    try {
      await onFlushQueued();
    } catch (error) {
      setAttachmentError(humanErrorMessage(error));
    } finally {
      deliveringSteersRef.current = false;
    }
  }

  async function sendQueuedEntryNow(id: string): Promise<void> {
    if (readOnly || releasingQueues.has(sessionId)) return;
    const queued = composerQueue(sessionId).find((request) => request.id === id);
    if (!queued || queued.blocked || queued.sending || queued.delivered) return;
    const entry = withoutHold(queued);
    const owner = sessionId;
    const steer = running;
    releasingQueues.add(owner);
    saveComposerQueue(owner, composerQueue(owner).map((request) =>
      request.id === id ? { ...entry, sending: true } : request,
    ));
    try {
      const delivery = await onSend({ text: steer ? `/steer ${entry.text}` : entry.text, images: entry.images, files: entry.files });
      saveComposerQueue(owner, steer && delivery !== "prompt"
        ? composerQueue(owner).map((request) =>
            request.id === id
              ? { id, text: entry.text, mode: "steer" as const, label: "Steer", images: entry.images, files: entry.files, delivered: true as const }
              : request,
          )
        : withoutReleasedRequest(composerQueue(owner), id));
    } catch (error) {
      saveComposerQueue(owner, composerQueue(owner).map((request) =>
        request.id === id ? { ...entry, blocked: true } : request,
      ));
      if (mountedRef.current && draftSessionRef.current === owner)
        setAttachmentError(humanErrorMessage(error));
    } finally {
      releasingQueues.delete(owner);
      requestQueueReleaseRetry(owner, composerQueue(owner));
    }
  }

  useEffect(() => {
    if (running) return;
    const pending = composerQueue(sessionId);
    if (!pending.some((entry) => entry.delivered)) return;
    saveComposerQueue(sessionId, pending.filter((entry) => !entry.delivered));
  }, [running, sessionId]);

  const wasRunningRef = useRef({ sessionId, running });
  useEffect(() => {
    const previous = wasRunningRef.current;
    const turnEnded = previous.sessionId === sessionId && previous.running && !running;
    wasRunningRef.current = { sessionId, running };
    if (!turnEnded) return;
    const pending = composerQueue(sessionId);
    if (pending.some((entry) => entry.delivered))
      saveComposerQueue(sessionId, pending.filter((entry) => !entry.delivered));
    if (composerQueue(sessionId).length === 0) return;
    void releasePendingQueue();
  }, [releasePendingQueue, running, sessionId]);

  function submit(): void {
    if (readOnly) {
      setAttachmentError(t("보기 전용 기기입니다. 조작은 데스크톱에서 해주세요."));
      return;
    }
    suggestion.dismiss();
    const typed = withoutIdleSteerPrefix((textareaRef.current?.value ?? value).trim(), running);
    const heldPastes = pastedTextsOf(sessionId);
    const content = withPastedTexts(typed, heldPastes);
    const attached = images.length > 0 || files.length > 0 || heldPastes.length > 0;
    if (
      content &&
      isDuplicateSubmission(
        lastSubmissionRef.current,
        content,
        performance.now(),
      )
    )
      return;
    const submission = content
      ? { text: content, at: performance.now() }
      : undefined;
    if (submission) lastSubmissionRef.current = submission;
    if (!content && !attached) {
      if (pendingQueue.some((entry) => !entry.delivered && !entry.blocked && !entry.sending)) {
        void releasePendingQueue(true);
        return;
      }
      if (running && pendingQueue.some((entry) => entry.delivered)) void deliverSteersNow();
      return;
    }
    if (onLogin && /^\/login(?:\s|$)/iu.test(typed) && !attached) {
      if (textareaRef.current) textareaRef.current.value = "";
      setValue("");
      onLogin();
      return;
    }
    if (onOpenModels && /^\/model\s*$/iu.test(typed) && !attached) {
      if (textareaRef.current) textareaRef.current.value = "";
      setValue("");
      onOpenModels();
      return;
    }
    if (onResumePicker && /^\/resume\s*$/iu.test(typed) && !attached) {
      if (textareaRef.current) textareaRef.current.value = "";
      setValue("");
      onResumePicker();
      return;
    }
    const modelCommand = typed.match(/^\/(?:model|models)(?:\s+(.+))?$/iu);
    if (modelCommand && !attached) {
      if (!onConfigChange) {
        setAttachmentError(t("이 작업은 Themis 데스크톱 앱에서만 할 수 있습니다."));
        return;
      }
      const query = modelCommand[1]?.trim();
      if (!query) {
        if (modelOption) {
          setValue("");
          setConfigMenu(modelOption.id);
        }
        return;
      }
      const preset = resolveModelPreset(query, modelOption?.options);
      if (!preset) {
        setAttachmentError(t`알 수 없는 모델 프리셋: ${query}`);
        return;
      }
      onConfigChange(modelOption?.id ?? "model", preset);
      setValue("");
      setConfigMenu(null);
      setAttachmentError("");
      return;
    }
    if (typed) {
      const history = promptHistoryRef.current.get(sessionId) ?? [];
      if (history.at(-1) !== typed)
        promptHistoryRef.current.set(
          sessionId,
          [...history, typed].slice(-100),
        );
    }
    const waiting = pendingQueue.filter((entry) => !entry.delivered && !entry.held);
    const liveTurn = running || waiting.length > 0;
    const immediateSdkCommand = isImmediateSdkCommandSubmission(typed, commands, attached);
    const sideQuestion = /^\/btw(?:\s|$)/iu.test(typed) && !attached;
    const steer = immediateSteerText(content, {
      running,
      runningSubmission,
      hasPending: waiting.length > 0,
    });
    const holdForTurn = liveTurn && !immediateSdkCommand && !sideQuestion && !steer;
    if (holdForTurn) {
      saveComposerQueue(
        sessionId,
        appendPendingRequest(composerQueue(sessionId), heldComposerRequest(content, files, images)),
      );
    } else {
      const owner = sessionId;
      const input = { text: content, images, files };
      const receipt = steer ? deliveredSteerRequest(content, files, images) : undefined;
      if (receipt) saveComposerQueue(owner, appendPendingRequest(composerQueue(owner), receipt));
      void onSend(steer ? { ...input, text: steer } : input).catch(() => {
        if (receipt) discardDeliveredSteer(owner, receipt.id);
        if (submission && lastSubmissionRef.current === submission)
          lastSubmissionRef.current = { text: "", at: 0 };
        restoreRejectedSubmission(owner, input);
      });
    }
    if (textareaRef.current) textareaRef.current.value = "";
    setValue("");
    setHistoryCursor(-1);
    historyDraftRef.current = "";
    setImages([]);
    setFiles([]);
    clearPastedTexts(sessionId);
    setPasteNotice("");
    setRejected([]);
    discardDraft(sessionId);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  async function acceptImages(selectedFiles: FileList | null): Promise<void> {
    if (!selectedFiles?.length || choosingImages) return;
    setChoosingImages(true);
    try {
      await takeFiles(Array.from(selectedFiles), "image");
    } finally {
      setChoosingImages(false);
      if (imageInputRef.current) imageInputRef.current.value = "";
    }
  }

  async function acceptFiles(selectedFiles: FileList | null): Promise<void> {
    if (!selectedFiles?.length) return;
    try {
      await takeFiles(Array.from(selectedFiles), "file");
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function chooseFiles(): Promise<void> {
    if (!window.agentControlDesktop?.nativeRuntime) {
      fileInputRef.current?.click();
      return;
    }
    if (choosingFilesRef.current) return;
    choosingFilesRef.current = true;
    const picked: File[] = [];
    const errors: string[] = [];
    try {
      for (const path of await nativePickFiles()) {
        const name = path.split(/[\\/]/u).at(-1) ?? path;
        if (picked.length === MAX_MESSAGE_FILES) {
          errors.push(`${name}: ${limitReason("file")}`);
          continue;
        }
        try {
          picked.push(await nativeReadDroppedFile(path, undefined, true));
        } catch (cause) {
          errors.push(`${name}: ${droppedRefusal(cause, "file")}`);
        }
      }
      await takeFiles(picked, "file");
    } catch (error) {
      errors.push(humanErrorMessage(error));
    } finally {
      choosingFilesRef.current = false;
    }
    if (errors.length > 0) setAttachmentError(errors.join("\n"));
  }

  async function browseWorkspace(): Promise<void> {
    if (!settingsBridge) {
      setWorkspaceOpen(false);
      setAttachmentError(t("원격 연결에서는 워크스페이스를 바꿀 수 없습니다."));
      return;
    }
    setWorkspaceOpen(false);
    try {
      const selected = await settingsBridge.chooseWorkspace(workspace);
      if (selected && selected !== workspace) onWorkspaceChange?.(selected);
    } catch (error) {
      setAttachmentError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  function selectCommand(command: AgentCommand): void {
    if (command.name === "abort") {
      setValue("");
      if (running) {
        stopRun(sessionId);
      } else setAttachmentError(t("중단할 실행 작업이 없습니다"));
      return;
    }
    if (command.name === "steer") {
      setValue("/steer ");
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    if (command.name === "compact") {
      setValue("");
      onCompact?.();
      return;
    }
    if (command.name === "new") {
      setValue("");
      onNewSession?.();
      return;
    }
    if (command.name === "login" && onLogin) {
      setValue("");
      onLogin();
      return;
    }
    if (command.name === "resume" && onResumePicker) {
      setValue("");
      onResumePicker();
      return;
    }
    if (command.name === "model" && onOpenModels) {
      setValue("");
      onOpenModels();
      return;
    }
    if (command.name === "model") {
      if (!modelOption) {
        setConfigNotice(t("모델 목록을 불러오는 중입니다. 잠시 후 다시 선택하세요."));
        return;
      }
      setValue("");
      setConfigMenu(modelOption.id);
      return;
    }
    if (command.name === "effort" && thinkingOption) {
      setValue("");
      setConfigMenu(thinkingOption.id);
      return;
    }
    if (!command.hint && !command.name.startsWith("skill:")) {
      setValue("");
      setCommandIndex(0);
      void onSend({ text: `/${command.name}`, images: [], files: [] }).catch(
        () => undefined,
      );
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    setValue(selectedCommandDraft(command.name));
    setCommandIndex(0);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  async function chooseMention(relativePath: string): Promise<void> {
    if (!mention) return;
    if (!workspaceBridge) {
      const written = withMentionText(value, mention, relativePath);
      setValue(written.value);
      setCaret(written.caret);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(written.caret, written.caret);
      });
      return;
    }
    const owner = sessionId;
    const next = withoutMention(value, mention);
    setValue(next.value);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.caret, next.caret);
    });
    const pending = pendingMentionsRef.current.get(owner) ?? new Set<string>();
    if (
      pending.has(relativePath) ||
      filesRef.current.some((file) => file.label === relativePath)
    )
      return;
    if (filesRef.current.length + pending.size >= MAX_MESSAGE_FILES) {
      reportRejected([rejection(relativePath, limitReason("file"))]);
      return;
    }
    setAttachmentError("");
    pending.add(relativePath);
    pendingMentionsRef.current.set(owner, pending);
    try {
      const prepared = await workspaceBridge.attachWorkspaceFiles(owner, [relativePath]);
      commitPrepared(owner, "files", prepared);
    } catch (error) {
      if (renderedSessionRef.current === owner)
        reportRejected([rejection(relativePath, humanErrorMessage(error))]);
    } finally {
      pending.delete(relativePath);
      if (pending.size === 0) pendingMentionsRef.current.delete(owner);
    }
  }

  function selectConfig(configId: string, selectedValue: string): void {
    onConfigChange?.(configId, selectedValue);
    setConfigMenu(null);
    if (mayFocusAfterPick()) requestAnimationFrame(() => textareaRef.current?.focus());
  }

  async function setFastTier(fast: boolean): Promise<void> {
    if (readOnly || fastTierBusy(fastRequestRef.current, sessionId)) return;
    const request: FastTierRequest = { sessionId };
    fastRequestRef.current = request;
    setFastRequest(request);
    setAttachmentError("");
    try {
      await requestFastTier({ fast, send: onSend, report: setAttachmentError });
    } finally {
      if (fastRequestRef.current === request) fastRequestRef.current = null;
      setFastRequest((current) => (current === request ? null : current));
    }
  }

  function handleSubmit(event: FormEvent): void {
    event.preventDefault();
    submit();
  }

  const configMenuOpen = configMenu !== null && modelOption !== undefined &&
    (configMenu === modelOption.id || configMenu === thinkingOption?.id);
  const workspaceMenuOpen = workspaceOpen && onWorkspaceChange !== undefined;
  const commandListOpen = matchingCommands.length > 0 || (commandsLoad !== "ready" && commandQuery !== null);

  function closeOpenLayer(): boolean {
    if (configMenuOpen) setConfigMenu(null);
    else if (workspaceMenuOpen) setWorkspaceOpen(false);
    else if (commandListOpen) setValue("");
    else if (suggestion.text !== null) suggestion.dismiss();
    else return false;
    return true;
  }

  useEffect(() => {
    if (!configMenuOpen && !workspaceMenuOpen && !commandListOpen && !mentionOpen) return;
    function closeFromOutside(event: globalThis.KeyboardEvent): void {
      if (event.key !== "Escape" && event.key !== "Esc") return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const target = event.target;
      if (isTextEntryTarget(target) || modalDialogOpen(document)) return;
      if (!configMenuOpen && !workspaceMenuOpen) {
        const form = composerRef.current;
        const reachable = target === document.body || Boolean(form?.contains(target as Node));
        if (!running || !reachable || form?.closest("[hidden]")) return;
        if (mentionOpen) setDismissedMentionStart(mention!.start);
        else closeOpenLayer();
      } else closeOpenLayer();
      event.preventDefault();
    }
    document.addEventListener("keydown", closeFromOutside);
    return () => document.removeEventListener("keydown", closeFromOutside);
  });

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    const now = performance.now();
    const composing =
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      composingRef.current;
    if (
      suggestion.text !== null &&
      event.key === "Tab" &&
      !composing &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      event.preventDefault();
      const accepted = suggestion.accept();
      if (accepted !== null) {
        setValue(accepted);
        setCaret(accepted.length);
        requestAnimationFrame(() =>
          textareaRef.current?.setSelectionRange(accepted.length, accepted.length),
        );
      }
      return;
    }
    const mentionAction = mentionOpen
      ? mentionKeyAction(
          {
            key: event.key,
            shiftKey: event.shiftKey,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            composing,
            afterCommit:
              now - compositionEndedAtRef.current < IME_FOLLOWUP_WINDOW_MS,
          },
          mentionMatches.length > 0,
        )
      : null;
    if (mentionAction) {
      event.preventDefault();
      if (mentionAction === "next" || mentionAction === "previous") {
        const step = mentionAction === "next" ? 1 : mentionMatches.length - 1;
        setMentionSelection({
          query: mentionQuery!,
          index: (mentionIndex + step) % mentionMatches.length,
        });
      } else if (mentionAction === "choose")
        void chooseMention(
          mentionMatches[Math.min(mentionIndex, mentionMatches.length - 1)]!,
        );
      else if (mentionAction === "dismiss") setDismissedMentionStart(mention!.start);
      return;
    }
    if (event.key === "Escape" || event.key === "Esc") {
      if (composing) return;
      if (closeOpenLayer()) {
        event.preventDefault();
        return;
      }
      suggestion.dismiss();
      if (!running || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
      const committedAt = compositionEndedAtRef.current;
      if (committedAt > 0 && now - committedAt < IME_FOLLOWUP_WINDOW_MS) return;
      event.preventDefault();
      stopRun(sessionId);
      return;
    }
    const pull = consumeQueuePullKey(event, {
      pending: composerQueue(sessionId),
      releasing: releasingQueues.has(sessionId),
    });
    if (pull) {
      pullQueuedEntry(pull);
      return;
    }
    const textarea = event.currentTarget;
    if (
      handleComposerEnter(
        {
          key: event.key,
          shiftKey: event.shiftKey,
          composing,
          compositionEndedAt: compositionEndedAtRef.current,
          now,
          draftEmpty: !textarea.value.trim(),
          paletteOpen: matchingCommands.length > 0,
        },
        {
          preventDefault: () => event.preventDefault(),
          submit,
          arm: (at) => {
            submitAfterCompositionRef.current = true;
            enterArmedAtRef.current = at;
          },
          disarm: () => {
            submitAfterCompositionRef.current = false;
            enterArmedAtRef.current = 0;
          },
          defer: () => {
            if (compositionSubmitScheduledRef.current) return;
            compositionSubmitScheduledRef.current = true;
            requestAnimationFrame(() => {
              compositionSubmitScheduledRef.current = false;
              submit();
            });
          },
        },
      )
    )
      return;
    if (matchingCommands.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setCommandIndex((current) => (current + 1) % matchingCommands.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setCommandIndex(
          (current) =>
            (current - 1 + matchingCommands.length) % matchingCommands.length,
        );
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        selectCommand(
          matchingCommands[
            Math.min(commandIndex, matchingCommands.length - 1)
          ]!,
        );
        return;
      }
    }
    const history = promptHistoryRef.current.get(sessionId) ?? [];
    const plainArrow =
      !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    if (
      plainArrow &&
      event.key === "ArrowUp" &&
      history.length > 0 &&
      (!value.includes("\n") || textarea.selectionStart === 0)
    ) {
      event.preventDefault();
      const nextCursor =
        historyCursor < 0 ? history.length - 1 : Math.max(0, historyCursor - 1);
      if (historyCursor < 0) historyDraftRef.current = value;
      setHistoryCursor(nextCursor);
      setValue(history[nextCursor] ?? "");
      requestAnimationFrame(() =>
        textareaRef.current?.setSelectionRange(
          history[nextCursor]?.length ?? 0,
          history[nextCursor]?.length ?? 0,
        ),
      );
      return;
    }
    if (
      plainArrow &&
      event.key === "ArrowDown" &&
      historyCursor >= 0 &&
      (!value.includes("\n") || textarea.selectionStart === value.length)
    ) {
      event.preventDefault();
      const nextCursor = historyCursor + 1;
      if (nextCursor >= history.length) {
        setHistoryCursor(-1);
        setValue(historyDraftRef.current);
        requestAnimationFrame(() =>
          textareaRef.current?.setSelectionRange(
            historyDraftRef.current.length,
            historyDraftRef.current.length,
          ),
        );
      } else {
        setHistoryCursor(nextCursor);
        setValue(history[nextCursor] ?? "");
        requestAnimationFrame(() =>
          textareaRef.current?.setSelectionRange(
            history[nextCursor]?.length ?? 0,
            history[nextCursor]?.length ?? 0,
          ),
        );
      }
      return;
    }
  }

  const draftEmpty = !value.trim() && images.length === 0 && files.length === 0;
  const enterHintId = readOnly || !draftEmpty
    ? undefined
    : (pendingQueue.find((entry) => !entry.delivered && !entry.blocked && !entry.sending)
      ?? (running ? pendingQueue.find((entry) => entry.delivered) : undefined))?.id;

  return (
    <>
      {pendingQueue.length > 0 && (
        <QueueList
          queue={pendingQueue}
          readOnly={readOnly}
          enterHintId={enterHintId}
          onDeliverNow={running && !readOnly ? () => { void deliverSteersNow(); } : undefined}
          onMove={moveQueuedEntry}
          onPull={(id) => pullQueuedEntry({ id })}
          onDiscard={discardQueuedEntry}
          onSendNow={sendQueuedEntryNow}
        />
      )}
    <form
      ref={composerRef}
      className={`composer ${dragActive ? "is-dragging" : ""}`}
      onSubmit={handleSubmit}
    >
      <Collapse open={images.length > 0 || files.length > 0 || pastes.length > 0 || rejected.length > 0}>
        <ComposerAttachments
          images={images}
          files={files}
          pastes={pastes}
          onEditPaste={editPastedText}
          onRemovePaste={removePastedText}
          onRemoveImage={(image) => {
            discardPrepared([image]);
            setImages((current) =>
              current.filter((item) => item.id !== image.id),
            );
          }}
          onRemoveFile={(file) => {
            discardPrepared([file]);
            setFiles((current) =>
              current.filter((item) => item.id !== file.id),
            );
          }}
        />
        <RejectedFiles
          rejected={rejected}
          onDismiss={() => {
            setRejected([]);
            releaseMissingAttachments();
          }}
        />
      </Collapse>
      {readOnly && (
        <small className="composer-readonly">
          {t("보기 전용 기기입니다. 이 기기에서는 대화 조회만 가능합니다.")} </small>
      )}
      {attachmentError && (
        <small className="composer-error">{attachmentError}</small>
      )}
      {pasteNotice && (
        <small className="composer-hint" role="status">
          {pasteNotice}
        </small>
      )}
      {configNotice && !modelOption && (
        <small className="composer-hint">{configNotice}</small>
      )}
      {draftUrl && <LinkPreviewCard url={draftUrl} compact />}
      <div className="composer-field">
      <textarea
        ref={textareaRef}
        aria-label={t`${sessionTitle}에게 메시지 보내기`}
        aria-describedby={suggestion.text !== null ? "composer-suggestion-hint" : undefined}
        placeholder={readOnly ? t("보기 전용 기기입니다") : suggestion.text !== null ? "" : t("무엇이든 요청하세요")}
        rows={1}
        value={value}
        disabled={readOnly}
        onChange={(event) => {
          setValue(event.target.value);
          setPasteNotice("");
          setCaret(event.target.selectionStart);
          if (!activeMention(event.target.value, event.target.selectionStart))
            setDismissedMentionStart(null);
          setHistoryCursor(-1);
          historyDraftRef.current = "";
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onCompositionStart={() => {
          composingRef.current = true;
          suggestion.dismiss();
        }}
        onKeyUp={(event) => {
          if (event.key === "Enter") compositionEndedAtRef.current = 0;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          compositionEndedAtRef.current = performance.now();
          if (
            !submitAfterCompositionRef.current ||
            compositionSubmitScheduledRef.current
          )
            return;
          const armed = imeCommitSubmits(
            enterArmedAtRef.current,
            performance.now(),
          );
          submitAfterCompositionRef.current = false;
          if (!armed) return;
          compositionSubmitScheduledRef.current = true;
          requestAnimationFrame(() => {
            compositionSubmitScheduledRef.current = false;
            submit();
          });
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
      />
      {suggestion.text !== null && (
        <>
          <span className="composer-ghost" aria-hidden="true">
            {suggestion.text}
          </span>
          <small className="composer-ghost-hint" id="composer-suggestion-hint">
            {t("Tab으로 받기 · Esc로 닫기")}
          </small>
        </>
      )}
      </div>
      {commandListOpen && (
        <CommandList
          paletteRef={commandPaletteRef}
          commands={matchingCommands}
          commandsLoad={commandsLoad}
          commandIndex={commandIndex}
          onSelect={selectCommand}
        />
      )}
      {mentionOpen && (
        <MentionList
          paletteRef={mentionPaletteRef}
          matches={mentionMatches}
          mentionIndex={mentionIndex}
          files={sessionMentionFiles}
          onChoose={chooseMention}
        />
      )}
      <div className="composer-toolbar">
        <div>
          <input
            ref={imageInputRef}
            hidden
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            onChange={(event) => void acceptImages(event.currentTarget.files)}
          />
          <input
            ref={fileInputRef}
            hidden
            type="file"
            multiple
            onChange={(event) => void acceptFiles(event.currentTarget.files)}
          />
          <button
            className="icon-button"
            type="button"
            title={t("이미지 첨부")}
            disabled={readOnly || images.length >= MAX_MESSAGE_IMAGES}
            aria-busy={choosingImages}
            onClick={() => imageInputRef.current?.click()}
          >
            <Paperclip size={17} />
          </button>
          <button
            className="icon-button"
            type="button"
            title={t("파일 첨부")}
            disabled={files.length >= MAX_MESSAGE_FILES}
            onClick={() => void chooseFiles()}
          >
            <FolderOpen size={16} />
          </button>
          {onWorkspaceChange && (
            <WorkspaceSwitcher
              workspace={workspace}
              workspaces={workspaces}
              open={workspaceOpen}
              onToggle={() => setWorkspaceOpen((open) => !open)}
              onClose={() => setWorkspaceOpen(false)}
              onChange={onWorkspaceChange}
              onBrowse={browseWorkspace}
            />
          )}
          {modelOption && (
            <ModelControls
              modelOption={modelOption}
              thinkingOption={thinkingOption}
              modelDisplay={modelDisplay}
              currentEffort={currentEffort}
              usagePercent={usagePercent}
              fastMode={fastMode}
              fastBusy={fastBusy}
              readOnly={readOnly}
              selectable={Boolean(onConfigChange)}
              commands={commands}
              configMenu={configMenu}
              onToggleMenu={(id) =>
                setConfigMenu((open) => (open === id ? null : id))
              }
              onSelectConfig={selectConfig}
              onChangeConfig={onConfigChange}
              onSetFastTier={setFastTier}
            />
          )}
        </div>
        <div className="composer-submit-actions">

          {hasDraft ? (
            <button
              className="send-button"
              type="submit"
              disabled={readOnly}
              title={running ? t("이어서 보내기") : t("메시지 보내기")}
            >
              <ArrowUp size={18} />
            </button>
          ) : (
            <button
              className="send-button send-button--stop"
              type="button"
              disabled={!running || readOnly}
              onClick={() => stopRun(sessionId)}
              title={t("작업 중단 (Esc)")}
            >
              <CircleStop size={18} />
            </button>
          )}
        </div>
      </div>
    </form>
    </>
  );
});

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
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, FormEvent, KeyboardEvent, Ref } from "react";
import { flushSync } from "react-dom";
import { httpUrls, humanErrorMessage } from "./format";
import { LinkPreviewCard } from "./primitives";
import { t } from "../i18n";
import {
  cancelBeforeQueueDiscard,
  canReleaseQueue,
  composerDraftRecoveries,
  composerQueue,
  composerSnapshots,
  deliveredSteerRequest,
  discardDeliveredSteer,
  mergePreparedAttachments,
  mergeRecoveredDraft,
  acknowledgeComposerDraftRecoveries,
  parkComposerSession,
  prefillComposerDraft,
  publishComposerDraftRecovery,
  heldComposerRequest,
  immediateSteerText,
  withoutIdleSteerPrefix,
  releasingQueues,
  requestQueueReleaseRetry,
  restoreRejectedDraft,
  saveComposerQueue,
  saveComposerSnapshot,
  storePreparedAttachments,
  subscribeComposerDraftRecovery,
  subscribeComposerQueue,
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
import { modalDialogOpen } from "./shell-model";
import { useStoredDraft } from "./use-stored-draft";
import { addPastedText, clearPastedTexts, pastedTextsOf, takePastedText, usePastedTexts } from "./composer-pastes";
import { CommandList } from "./composer-command-list";
import { MentionList } from "./composer-mention-list";
import type { MentionFiles } from "./composer-mention-list";
import { ModelControls } from "./composer-model-controls";
import { mayFocusAfterPick } from "./composer-focus";
import {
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
  cancelBeforeQueueDiscard,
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

/** What the rest of the window may ask of the composer; see `ComposerProps.ref`. */
export interface ComposerHandle {
  /**
   * Focuses the input to tell the running turn which way to go: the caret goes to the end of the
   * draft, and where a plain submission would be held for the turn's end (queue mode, or something
   * already held ahead of it) the draft gets `/steer ` in front first. The draft is changed through
   * the composer's own state, the way typing changes it. False when there is no usable input.
   */
  focusForSteer(): boolean;
}

export interface ComposerProps {
  /** Filled with this composer's handle while it is mounted. */
  ref?: Ref<ComposerHandle>;
  sessionId: string;
  running: boolean;
  sessionTitle: string;
  workspace: string;
  workspaces: string[];
  commands: AgentCommand[];
  /** The live command list has not arrived yet; the bundled entries are all there is. */
  commandsLoad?: CommandsLoad;
  configOptions: AgentConfigOption[];
  modelDisplay?: string;
  thinking?: string;
  /** null leaves the context share out: the turn status line above already shows it. */
  usagePercent?: number | null;
  serviceTier?: string;
  /** What Enter does on a running turn when no explicit command is typed. */
  runningSubmission: LiveTurnSubmissionMode;
  onSend: (input: MessageInput) => Promise<MessageDelivery | undefined>;
  onCancel: () => Promise<void>;
  onFlushQueued: () => Promise<void>;
  /**
   * What a composer can start or change is what it is given: a backend that cannot (a phone) leaves out
   * compacting, a new session, another folder, the model and effort, and the composer neither draws the
   * control nor lists the command (the model stays on screen as text).
   */
  onCompact?: () => void;
  onNewSession?: () => void;
  /** Opens the AI sign-in flow for `/login`; without it `/login` is not offered. */
  onLogin?: () => void;
  /** Opens GJC's past-session picker for `/resume`; only a GJC chat has it, and only it offers `/resume`. */
  onResumePicker?: () => void;
  onWorkspaceChange?: (workspace: string) => void;
  onConfigChange?: (configId: string, value: string) => void;
  onCycleThinking?: () => void;
  /** Called once each time the slash palette opens, to load skills on demand. */
  onCommandPaletteOpen?: () => void;
  /** Set on a view-only remote device: the host would refuse every control. */
  readOnly?: boolean;
  /** Predicts the next message for the ghost text; absent when the backend cannot. */
  onSuggestNextInput?: (sessionId: string) => Promise<string | null>;
  /** The latest turn that ended normally. A new object is a new completion. */
  turnCompletion?: { sessionId: string };
  /**
   * Lists the file names an `@` suggests where there is no desktop bridge: a phone asks the host
   * (design M6), and the chosen name stays text in the draft instead of becoming an attachment.
   */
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
  onWorkspaceChange,
  onConfigChange,
  onCycleThinking,
  onCommandPaletteOpen,
  readOnly = false,
  onSuggestNextInput,
  turnCompletion,
  listMentionFiles,
}: ComposerProps) {
  const [value, setValue] = useState(() => composerSnapshots.get(sessionId)?.value ?? "");
  const [images, setImages] = useState(() => composerSnapshots.get(sessionId)?.images ?? []);
  const [files, setFiles] = useState(() => composerSnapshots.get(sessionId)?.files ?? []);
  const [attachmentError, setAttachmentError] = useState("");
  // Files that did not attach, one line each with its reason (see composer-rejected-files.tsx).
  const [rejected, setRejected] = useState<RejectedFile[]>([]);
  // How many of each kind an intake still in flight is about to add, per session, for the cap.
  const inFlightRef = useRef(new Map<string, { images: number; files: number }>());
  // Long pastes held beside the typed text (see composer-pastes.ts); they leave with the message.
  const pastes = usePastedTexts(sessionId);
  const [pasteNotice, setPasteNotice] = useState("");
  const [configNotice, setConfigNotice] = useState("");
  const [choosingImages, setChoosingImages] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fastMode = FAST_SERVICE_TIERS.has(serviceTier ?? "");
  // The Fast request this component sent, if it is still on the wire. It is stored
  // with the session it was sent from so an unfinished request from another row can
  // never hold this row's buttons disabled.
  const [fastRequest, setFastRequest] = useState<FastTierRequest | null>(null);
  const fastRequestRef = useRef<FastTierRequest | null>(null);
  const fastBusy = fastTierBusy(fastRequest, sessionId);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [configMenu, setConfigMenu] = useState<string | null>(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const [caret, setCaret] = useState<number | null>(null);
  const [mentionFiles, setMentionFiles] = useState<MentionFiles | null>(null);
  // The highlight belongs to the query it was moved on; a new query starts at the top.
  const [mentionSelection, setMentionSelection] = useState({ query: "", index: 0 });
  // Esc closes the popup for the token it was open on; a new `@` opens it again.
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number | null>(null);
  // The composer is the single owner of pending work. GJC is only told about a
  // request when it is actually released, so there is no remote queue to
  // reconcile against and nothing can retire a chip behind the user's back.
  const [pendingQueue, setPendingQueue] = useState(
    () => composerQueue(sessionId),
  );
  const [historyCursor, setHistoryCursor] = useState(-1);
  // A draft belongs to the session it was typed in. The composer is one mounted
  // component for every session, so unsent text has to be parked per session or
  // switching rows would carry it along and let it be sent to the wrong agent.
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
  // Anything the user could submit right now. This decides which single action the
  // submit slot exposes, so send and stop can never render together.
  const hasDraft =
    value.trim().length > 0 || images.length > 0 || files.length > 0 || pastes.length > 0;
  const composerRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const commandPaletteRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const submitAfterCompositionRef = useRef(false);
  const compositionEndedAtRef = useRef(0);
  const compositionSubmitScheduledRef = useRef(false);
  // When the Enter that is waiting for an IME commit was pressed. A commit that
  // arrives later than this belongs to text typed after that Enter, so it must
  // not inherit the submission.
  const enterArmedAtRef = useRef(0);
  // The Korean IME delivers one Enter through several handlers, each scheduling its
  // own rAF, so no ordering of guard flags closes every window -- two attempts to
  // tune them both still double-submitted. Identify the submission by its draft
  // instead: the same text submitted inside one input frame is the duplicate.
  const lastSubmissionRef = useRef({ text: "", at: 0 });
  // The release loop reads the queue between awaits, so it needs the live value
  // rather than the render-time closure.
  const pendingQueueRef = useRef<PendingRequest[]>([]);
  pendingQueueRef.current = pendingQueue;
  useImperativeHandle(
    ref,
    () => ({
      focusForSteer() {
        const input = textareaRef.current;
        if (!input || input.disabled) return false;
        const held = pendingQueueRef.current.some((entry) => !entry.delivered);
        // Through setValue, the path every edit takes, rather than writing the textarea behind React's
        // back: the draft is then the composer's own (parked with its session, seen by the suggestion
        // and the palette). It is flushed so the caret below lands after the prefix.
        if (liveTurnSubmissionMode(input.value, runningSubmission, held) !== "steer")
          flushSync(() => setValue(withSteerPrefix(input.value)));
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
        return true;
      },
    }),
    [runningSubmission],
  );
  // The session-switch effect parks whatever is in the composer, and it must read
  // the draft as it stands at the switch rather than the value its own closure was
  // created with.
  const valueRef = useRef(value);
  valueRef.current = value;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const filesRef = useRef(files);
  // Mentions chosen but not yet attached, per session. The cap and the duplicate
  // check read this so a second pick made before the first one answers still
  // counts it.
  const pendingMentionsRef = useRef(new Map<string, Set<string>>());
  filesRef.current = files;
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const promptHistoryRef = useRef(new Map<string, string[]>());
  const historyDraftRef = useRef("");
  const settingsBridge = window.agentControlDesktop?.settings;
  const workspaceBridge = window.agentControlDesktop?.gjc;
  // A phone has no workspace bridge; the host lists a local session's names for it (design M6).
  // Without either, `@` stays plain text.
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
            (onConfigChange || (command.name !== "model" && command.name !== "effort")) &&
            // "!" marks a runtime that runs `!command`; it is typed as is, not picked as "/!"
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
  // Ranking a large workspace costs milliseconds, so it reruns only for a new query.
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
  // A completion that was already on the shell when this composer mounted, or that
  // a session switch left behind, is not a new turn end.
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
  const draftUrl = httpUrls(value, 1)[0];
  const effortValueRef = useRef(currentEffort);
  effortValueRef.current = currentEffort;

  function discardUnsentQueue(owner: string): void {
    // Stop and Escape may discard unsent work, never an unresolved handoff.
    const pending = composerQueue(owner).filter((entry) => entry.sending);
    saveComposerQueue(owner, pending);
    if (draftSessionRef.current !== owner) return;
    pendingQueueRef.current = pending;
    setPendingQueue(pending);
    saveComposerSnapshot(composerSnapshots, owner, {
      value: valueRef.current,
      images: imagesRef.current,
      files: filesRef.current,
      pendingQueue: pending,
    });
  }

  function discardQueueAfterCancel(owner: string): void {
    void cancelBeforeQueueDiscard(onCancel, () => discardUnsentQueue(owner)).catch(() => undefined);
  }

  function restoreRejectedSubmission(
    owner: string,
    input: MessageInput,
  ): void {
    // Session identity outlives this instance. The recovery queue is read by
    // whichever composer is active now, or by the next one to mount.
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
        // What the cap leaves out will never be sent: give its lease back and say so, by name.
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

  // Every way a file reaches the draft -- a drop, a paste, the pickers -- comes through here. Each
  // file is prepared on its own, so one that is refused is listed with its reason and the others
  // still attach; and a file past the cap is listed too, instead of being cut without a word.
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
      // Files already on their way in count against the cap, so two drops at once cannot both fill it.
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
        // Reasons belong to the draft they were about; one the person has left stays unsaid.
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

  // ⌘V: a screenshot or a copied file is attached the way a drop is, and a long text is held as a
  // tile instead of filling the box. Anything else is left to the textarea.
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

  /** Pressing a tile puts its text back in the box, after what is there, with the caret at the end. */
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

  // Park the outgoing session's draft and restore the incoming one. Held requests
  // move with it: they were never sent, so they belong to the session that typed
  // them and must not be released into a different one.
  useEffect(() => {
    const previous = draftSessionRef.current;
    if (previous === sessionId) return;
    draftSessionRef.current = sessionId;
    parkDraft(draftsRef.current, previous, {
      value: valueRef.current,
      images: imagesRef.current,
      files: filesRef.current,
    });
    // Whatever is waiting to be kept is the session being left, and it is written before the move.
    draftSaver.flush();
    const prepared = pendingPreparedRef.current.get(previous);
    if (prepared) {
      const draft = draftsRef.current.get(previous)!;
      draft.images = mergePreparedAttachments(draft.images, prepared.images, 6);
      draft.files = mergePreparedAttachments(draft.files, prepared.files, 5);
      pendingPreparedRef.current.delete(previous);
    }
    const nextQueue = parkComposerSession(
      previous,
      pendingQueueRef.current,
      sessionId,
    );

    const restored = restoreDraft(draftsRef.current, sessionId);
    valueRef.current = restored.value;
    imagesRef.current = restored.images;
    filesRef.current = restored.files;
    setValue(restored.value);
    setImages(restored.images);
    setFiles(restored.files);
    setPendingQueue(nextQueue);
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
      pendingQueue: pendingQueueRef.current,
    });
  }, [sessionId]);

  // Keep the module snapshot current while this composer is mounted. The shell
  // releases queues for sessions whose screen is gone, and the chips must reflect
  // a release that started elsewhere.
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
        pendingQueue: pendingQueueRef.current,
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
    // A failure that landed before this instance mounted is already queued.
    applyRecoveries();
    return unsubscribe;
  }, [sessionId]);

  // The draft survives a reload or a restart: it is kept in storage as it changes, and the one the
  // last page kept for this session is put back the first time the session is shown. It sits after
  // the effects above because those settle which session the state belongs to.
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
    saveComposerSnapshot(composerSnapshots, sessionId, {
      value: valueRef.current,
      images: imagesRef.current,
      files: filesRef.current,
      pendingQueue,
    });
    saveComposerQueue(sessionId, pendingQueue);
  }, [pendingQueue, sessionId]);

  useEffect(
    () =>
      subscribeComposerQueue(sessionId, () => {
        const pending = composerQueue(sessionId);
        pendingQueueRef.current = pending;
        setPendingQueue(pending);
      }),
    [sessionId],
  );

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
    // a backend that cannot step the effort (a phone) leaves the key to the browser
    if (!onCycleThinking) return;
    function applyEffortCycle(): void {
      setConfigMenu(null);
      onCycleThinking?.();
    }
    function handleKeyboard(event: globalThis.KeyboardEvent): void {
      if (!matchesShortcut("cycleThinking", event)) return;
      if (isTerminalSurface(event.target)) return;
      // Shift+Tab with a dialog open moves its focus; it is not the effort shortcut. The dialog,
      // not the key's target, decides: a click on its picture leaves the focus on the page behind.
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

  useAppShellFileDrop(composerRef, setDragActive, addDroppedAttachments);


  // Interrupt the open turn, then hand the held requests over in order. Each entry
  // leaves the queue only after onSend resolves for it, so a failed release keeps
  // the request visible instead of losing the user's text.
  const releasePendingQueue = useCallback(async (): Promise<void> => {
    if (readOnly || releasingQueues.has(sessionId) || draftSessionRef.current !== sessionId) return;
    const owner = sessionId;
    const read = (): PendingRequest[] =>
      draftSessionRef.current === owner
        ? pendingQueueRef.current
        : composerQueue(owner);
    const write = (pending: PendingRequest[]): void => {
      // The session's module snapshot is the one queue every observer shares.
      // Never write from an instance-local copy: this loop may outlive the
      // composer that started it, and a later switch would republish that copy.
      saveComposerQueue(owner, pending);
      if (draftSessionRef.current !== owner) return;
      pendingQueueRef.current = pending;
      if (mountedRef.current) setPendingQueue(pending);
    };
    if (read().some((entry) => entry.blocked)) return;
    releasingQueues.add(owner);
    try {
      // Only an open turn needs interrupting. Aborting an idle session would
      // cancel nothing and emit a spurious cancellation notice.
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
      // A failed flush must not restart the release loop on its idle event.
      const pending = read();
      if (pending[0]) write([{ ...pending[0], blocked: true }, ...pending.slice(1)]);
      if (draftSessionRef.current === owner) setAttachmentError(humanErrorMessage(error));
    } finally {
      releasingQueues.delete(owner);
      requestQueueReleaseRetry(owner, read());
    }
  }, [onFlushQueued, onSend, running, readOnly, sessionId]);

  // A pull takes one held request back into the draft the user is editing. The
  // queue is written through its ref first for the same reason the release loop
  // does it: the next gesture must see what this one has already removed.
  function pullQueuedEntry(target: QueuePullTarget): void {
    // A release in flight is handing entries over one at a time from this same
    // queue, so a pull beside it would race that loop for the entry it claimed.
    if (releasingQueues.has(sessionId)) return;
    const pulled = pullQueuedRequest(pendingQueueRef.current, target);
    if (!pulled) return;
    pendingQueueRef.current = pulled.pending;
    setPendingQueue(pulled.pending);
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
    // The draft just stopped being the history entry the cursor was on, so the
    // cursor leaves history mode the way an edit makes it.
    setHistoryCursor(-1);
    historyDraftRef.current = "";
    // The gesture may have been a click on a chip, which pulled focus onto that
    // button. The pulled text is the thing to keep editing, so the caret goes to
    // its end after the state has flushed.
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(restored.value.length, restored.value.length);
    });
  }

  // A chip's × discards exactly that entry. Same guard as a pull: the release
  // loop may be awaiting a send for an entry it has already claimed.
  function discardQueuedEntry(id: string): void {
    if (releasingQueues.has(sessionId)) return;
    const remaining = withoutReleasedRequest(pendingQueueRef.current, id);
    pendingQueueRef.current = remaining;
    setPendingQueue(remaining);
  }

  function moveQueuedEntry(id: string, offset: -1 | 1): void {
    if (releasingQueues.has(sessionId)) return;
    const moved = moveRequest(pendingQueueRef.current, id, offset);
    pendingQueueRef.current = moved;
    setPendingQueue(moved);
  }

  // One empty Enter, one flush: a held key repeating must not stop the next step too.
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
    const entry = pendingQueueRef.current.find((request) => request.id === id);
    if (!entry || entry.blocked || entry.sending || entry.delivered) return;
    const owner = sessionId;
    releasingQueues.add(owner);
    saveComposerQueue(owner, composerQueue(owner).map((request) =>
      request.id === id ? { ...request, sending: true } : request,
    ));
    try {
      const steer = running;
      await onSend({ text: steer ? `/steer ${entry.text}` : entry.text, images: entry.images, files: entry.files });
      saveComposerQueue(owner, steer
        ? composerQueue(owner).map((request) =>
            request.id === id
              ? {
                  id: request.id,
                  text: entry.text,
                  mode: "steer" as const,
                  label: "Steer",
                  images: entry.images,
                  files: entry.files,
                  delivered: true as const,
                }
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
    // A composer that mounts after the turn ended has a delivered steer left over
    // from a window that saw the transition and no receipt it can act on.
    if (running) return;
    if (!pendingQueueRef.current.some((entry) => entry.delivered)) return;
    const remaining = pendingQueueRef.current.filter((entry) => !entry.delivered);
    pendingQueueRef.current = remaining;
    saveComposerQueue(sessionId, remaining);
    setPendingQueue(remaining);
  }, [running, sessionId]);

  // Held requests exist only because a turn was open. Once that turn ends they
  // are sent without waiting for another gesture -- otherwise the queue is
  // unreachable (submit() keeps appending while anything is held) and every later
  // message piles up behind it silently.
  //
  // This drains on the running -> idle transition only. Draining whenever
  // `running` merely reads false would fire in the gap between a submit and the
  // backend reporting the turn, releasing the queue into a turn that is still
  // starting up. It has to sit after `releasePendingQueue` because the effect
  // closes over the callback it calls.
  const wasRunningRef = useRef({ sessionId, running });
  useEffect(() => {
    const previous = wasRunningRef.current;
    const turnEnded = previous.sessionId === sessionId && previous.running && !running;
    wasRunningRef.current = { sessionId, running };
    if (!turnEnded) return;
    // A steer the runtime never recorded is gone with the turn: the chip was a
    // receipt, not work to resend.
    if (pendingQueueRef.current.some((entry) => entry.delivered)) {
      const remaining = pendingQueueRef.current.filter((entry) => !entry.delivered);
      pendingQueueRef.current = remaining;
      saveComposerQueue(sessionId, remaining);
      setPendingQueue(remaining);
    }
    if (pendingQueueRef.current.length === 0) return;
    void releasePendingQueue();
  }, [releasePendingQueue, running, sessionId]);

  function submit(): void {
    if (readOnly) {
      setAttachmentError(t("보기 전용 기기입니다. 조작은 데스크톱에서 해주세요."));
      return;
    }
    suggestion.dismiss();
    // `/steer ` speaks into a running turn; a draft that kept it after the turn ended is a plain message
    const typed = withoutIdleSteerPrefix((textareaRef.current?.value ?? value).trim(), running);
    // The message is the typed words and the long pastes held beside them. Commands are read from
    // what was typed, and a draft holding a paste counts as one with an attachment, so pasted text
    // that happens to start with `!` or `/` is never taken for a command.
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
    // GJC CLI semantics: an empty submit interrupts a live run and releases the
    // queue this composer has been holding. With nothing held it is a no-op.
    if (!content && !attached) {
      if (pendingQueue.some((entry) => !entry.delivered && !entry.blocked && !entry.sending)) {
        void releasePendingQueue();
        return;
      }
      // A steer the runtime holds for the next step goes in now: the open step
      // stops and the runtime delivers what it was holding.
      if (running && pendingQueue.some((entry) => entry.delivered)) void deliverSteersNow();
      return;
    }
    // The app's own sign-in, not GJC's: sent on, the model answers that /login is a
    // terminal command.
    if (onLogin && /^\/login(?:\s|$)/iu.test(typed) && !attached) {
      if (textareaRef.current) textareaRef.current.value = "";
      setValue("");
      onLogin();
      return;
    }
    // GJC's past sessions, picked in the window: GJC itself has no `/resume` over its SDK
    if (onResumePicker && /^\/resume\s*$/iu.test(typed) && !attached) {
      if (textareaRef.current) textareaRef.current.value = "";
      setValue("");
      onResumePicker();
      return;
    }
    const modelCommand = typed.match(/^\/(?:model|models)(?:\s+(.+))?$/iu);
    if (modelCommand && !attached) {
      // sent on, `/model` would print the runtime's profile into the conversation; a device that cannot
      // change the model says so instead
      if (!onConfigChange) {
        setAttachmentError(t("이 작업은 Peacock 데스크톱 앱에서만 할 수 있습니다."));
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
    const held = pendingQueue.filter((entry) => !entry.delivered);
    const liveTurn = running || held.length > 0;
    const immediateSdkCommand = isImmediateSdkCommandSubmission(typed, commands, attached);
    // `/btw` asks beside the turn rather than into it, even before the runtime's
    // command list has said whether it can answer.
    const sideQuestion = /^\/btw(?:\s|$)/iu.test(typed) && !attached;
    const steer = immediateSteerText(content, {
      running,
      runningSubmission,
      hasPending: held.length > 0,
    });
    const holdForTurn = liveTurn && !immediateSdkCommand && !sideQuestion && !steer;
    if (holdForTurn) {
      setPendingQueue((current) =>
        appendPendingRequest(
          current,
          heldComposerRequest(content, files, images),
        ),
      );
    } else {
      // SDK slash commands are controls/queries, not prompts. They remain useful
      // while a turn is running and must not sit behind the composer's follow-up
      // queue, where they would execute only after the work they are inspecting.
      // Immediate commands are intentionally fire-and-forget. The shell has
      // already surfaced delivery failures, so consume this promise here rather
      // than creating an unhandled renderer rejection.
      const owner = sessionId;
      const input = { text: content, images, files };
      // A steer is already on its way, but the runtime may not read it until the
      // next step. Keep a read-only chip until the transcript records it, so the
      // handoff does not look like it landed when it is still waiting.
      const receipt = steer ? deliveredSteerRequest(content, files, images) : undefined;
      if (receipt)
        setPendingQueue((current) => appendPendingRequest(current, receipt));
      void onSend(steer ? { ...input, text: steer } : input).catch(() => {
        if (receipt) discardDeliveredSteer(owner, receipt.id);
        if (submission && lastSubmissionRef.current === submission)
          lastSubmissionRef.current = { text: "", at: 0 };
        restoreRejectedSubmission(owner, input);
      });
    }
    // submit() reads the textarea's DOM value, so clearing React state alone left
    // the same text readable until the next render. A second Enter arriving in that
    // window -- routine with the Korean IME, which submits from a rAF callback and
    // from the form handler -- queued the request twice.
    if (textareaRef.current) textareaRef.current.value = "";
    setValue("");
    setHistoryCursor(-1);
    historyDraftRef.current = "";
    setImages([]);
    setFiles([]);
    clearPastedTexts(sessionId);
    setPasteNotice("");
    setRejected([]);
    // The message is on its way: the draft that was kept for it must not come back after a restart.
    discardDraft(sessionId);
    // Clicking the send arrow removes that focused button when the draft clears and
    // leaves focus on <body>. The advertised second Enter can only reach handleKeyDown
    // when the textarea owns focus, so restore it after every submission.
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  async function acceptImages(selectedFiles: FileList | null): Promise<void> {
    if (!selectedFiles?.length || choosingImages) return;
    setChoosingImages(true);
    try {
      // Without the desktop bridge this is the remote client: a picked file is
      // read straight into the message instead of through a native path lease.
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
        discardQueueAfterCancel(sessionId);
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
    if (command.name === "model") {
      // The config surface is still loading. Sending `/model` here would print the
      // runtime's raw profile JSON into the conversation instead of opening the
      // picker, so keep the request waiting for the options it needs.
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
      // A completed no-argument SDK command would otherwise leave the exact `/name`
      // query in the textarea. The palette stays open for that value, so every later
      // Enter selects it again and the command can never reach submit(). Selection is
      // the complete action for a command with no input to collect.
      setValue("");
      setCommandIndex(0);
      // Palette commands also bypass the pending queue and therefore do not have
      // an awaiting caller. Delivery errors are surfaced by the shell; consume
      // the rejection locally to keep it out of the renderer's unhandled queue.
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

  /**
   * Turn the `@token` into an attachment chip. The token leaves the draft at once;
   * the attachment arrives when main has issued its token, and is filed under the
   * session that chose it even if the user has switched away by then.
   */
  async function chooseMention(relativePath: string): Promise<void> {
    if (!mention) return;
    if (!workspaceBridge) {
      // a phone's mention: the name goes into the draft as text, and no file of this Mac is attached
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
    // The row that was pressed (or the search it was typed in) leaves with the menu and takes the
    // focus with it, so a pick ended on <body> and the next word needed a click into the box first.
    // The person goes straight back to writing, so the focus goes there, as after a send. Not on a
    // touch screen or the remote client, where it would raise the keyboard on every pick.
    if (mayFocusAfterPick()) requestAnimationFrame(() => textareaRef.current?.focus());
  }

  // Fast is applied by the runtime, not by this component: the buttons render the
  // serviceTier the session reports, and a refused request is surfaced here instead
  // of flipping the control. The send goes straight to onSend rather than through
  // submit() on purpose -- the composer's queue holds prompt work for after the open
  // turn, while a control sent from a running session has to reach the runtime now.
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
      // Only the request that is still current may clear the busy state: a refusal
      // from an abandoned session must not unlock a later request's button.
      setFastRequest((current) => (current === request ? null : current));
    }
  }

  function handleSubmit(event: FormEvent): void {
    event.preventDefault();
    submit();
  }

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
      // Accepting fills the draft and nothing more: sending stays the user's call.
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
      suggestion.dismiss();
      setWorkspaceOpen(false);
      setConfigMenu(null);
      if (matchingCommands.length > 0) setValue("");
      if (running && !event.metaKey && !event.ctrlKey && !event.altKey)
        discardQueueAfterCancel(sessionId);
      else discardUnsentQueue(sessionId);
      return;
    }
    // Pulling a held request back is decided before anything else that watches the
    // arrow keys, and only consumes the keydown when a pull can actually happen.
    const pull = consumeQueuePullKey(event, {
      pending: pendingQueueRef.current,
      releasing: releasingQueues.has(sessionId),
    });
    if (pull) {
      pullQueuedEntry(pull);
      return;
    }
    const textarea = event.currentTarget;
    // Every Enter path that can submit is owned by handleComposerEnter, including
    // the Shift+Enter newline it refuses to consume. Its doc carries the IME story
    // that used to sit inline here.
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

  // The chip an empty Enter acts on, marked so the person knows Enter sends it
  // now: the first held request it releases, else the steer waiting for the
  // runtime's next step. A draft makes Enter send the draft instead.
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
        // The ghost suggestion is drawn where the placeholder sits, so it replaces it.
        placeholder={readOnly ? t("보기 전용 기기입니다") : suggestion.text !== null ? "" : t("무엇이든 요청하세요")}
        rows={1}
        value={value}
        disabled={readOnly}
        onChange={(event) => {
          setValue(event.target.value);
          setPasteNotice("");
          setCaret(event.target.selectionStart);
          // Leaving the token ends its dismissal, so the next `@` opens the popup.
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
          // The follow-up keydown of the Enter that ended a composition arrives
          // before its keyup. Once the key is released, the next Enter is a new
          // gesture and must not be swallowed by the IME follow-up window.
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
          // Only the Enter that armed this commit may submit it. An Enter armed
          // long ago belongs to text the user has since edited.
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
      {(matchingCommands.length > 0 ||
        (commandsLoad !== "ready" && commandQuery !== null)) && (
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
            onClick={() => fileInputRef.current?.click()}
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

          {/* One button, two states. Something to submit always wins: while a turn
              runs, typed text is queued or steered, so the arrow has to stay
              reachable. With an empty composer during a turn the same slot stops
              it. Rendering both at once left two buttons side by side. */}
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
              onClick={() => discardQueueAfterCancel(sessionId)}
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

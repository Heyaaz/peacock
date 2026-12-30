import { ThemisMark } from "./themis-mark";
import { AgentMark } from "./agent-mark";
import type { AgentKindId, ArtifactContent, TranscriptRequestSummary } from "../../shared/agent-contract";
import type { QuestionSubmission, SessionRetry, ToolViewMode, TranscriptItem } from "../backend/types";
import type { MessageDeliveryAttempt } from "../message-delivery";
import {
  deliveryAttemptNeedsAttention,
  deliveryEchoMatches,
  messageDeliveryRequestText,
} from "../message-delivery";
import {
  appendProgressBlock,
  foldCoversBlock,
  lastTurnSettled,
  newestReplyId,
  resolveTurnProgress,
  TRANSCRIPT_BOTTOM_EPSILON_PX as BOTTOM_EPSILON_PX,
  transcriptBlockIndexForItem,
  transcriptRowEstimate,
  turnFoldContaining,
  withoutStatusLineWork,
  type StoredTurnClock,
  type TurnFold,
  type TurnSessionHint,
} from "../transcript-utils";
import { GajaeProgressRow } from "./gajae-progress";
import { elementScroll, useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { ArrowDown, FolderGit2 } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { directoryName } from "./format";
import { t } from "../i18n";
import { MessageDeliveryRow } from "./transcript-cards";
import {
  GESTURE_WINDOW_MS,
  LATEST_SETTLE_MAX_FRAMES,
  NO_SELECTION_HOLD,
  RESTORE_MAX_FRAMES,
  RESTORE_STABLE_FRAMES,
  layoutTopWithin,
  transcriptAnchorScrollTop,
  transcriptFollowDecision,
  transcriptGestureClaimsView,
  transcriptReadingWidth,
  transcriptRestoreSettled,
  transcriptRestoreWidthDecision,
  sentRequestTakesView,
  transcriptScrollIsOwn,
  transcriptScrollMovedUp,
  transcriptSelectionActive,
  transcriptSelectionHoldStep,
  transcriptViewportAnchor,
  type TranscriptAnchorRow,
  type TranscriptSelectionHold,
  type TranscriptViewportAnchor,
} from "./transcript-scroll";
import { LightboxProvider } from "./image-lightbox";
import { SKILL_ARGS_VIEW } from "./skill-activity";
import { TranscriptRail } from "./transcript-rail";
import {
  TRANSCRIPT_RAIL_MIN_TURNS,
  activeTurnId,
  railTurns,
  type TranscriptTurn,
} from "./transcript-turns";
import { TranscriptLayoutCache, nextRowKeys, type RowKeys } from "./transcript-layout";
import { TranscriptItemView } from "./transcript-item-view";
import { AssistantAgentKindContext, AssistantNameContext } from "./assistant-name";
import { ToolRunBlockView } from "./transcript-tool-run";
import { NO_OPEN_FOLDS, TurnFoldRow } from "./transcript-turn-fold";
export { ThoughtCard, TranscriptItemView } from "./transcript-item-view";
export { BranchSummaryCard, CompactionCard, SystemNoticeCard } from "./transcript-cards";
export {
  ApprovalBanner,
  ConversationFindBar,
  type ApprovalBannerProps,
  type ConversationFindBarProps,
} from "./transcript-overlays";
export {
  GESTURE_WINDOW_MS,
  transcriptAnchorScrollTop,
  transcriptFollowDecision,
  transcriptGestureClaimsView,
  transcriptRestoreSettled,
  transcriptRestoreWidthDecision,
  transcriptViewportAnchor,
  type TranscriptAnchorRow,
  type TranscriptViewportAnchor,
} from "./transcript-scroll";
export { TodoCard } from "./transcript-todo";
import { isEmptyTodoSnapshot } from "./todo-status";
export { ToolCard, type ToolCardProps } from "./transcript-tool-card";

export interface TranscriptProps {
  sessionId: string;
  items: TranscriptItem[];
  hasMoreBefore?: boolean;
  loadingEarlier?: boolean;
  loadEarlierError?: string;
  loadingPage?: boolean;
  pageLoadError?: string;
  onRetryPage?: () => void;
  onLoadEarlier?: (anchor: TranscriptViewportAnchor | null) => void | Promise<void>;
  onReturnToLatest?: () => void;
  deliveryAttempts?: MessageDeliveryAttempt[];
  onRetryDelivery?: (attemptId: string) => void;
  onDismissDelivery?: (attemptId: string) => void;
  sentRequestToken?: number;
  turnSession?: TurnSessionHint | null;
  retry?: SessionRetry;
  onControlRetry?: (action: "now" | "abort") => void;
  retryNow?: boolean;
  compacting?: boolean;
  thoughtsExpanded?: boolean;
  onToggleThoughtsExpanded?: () => void;
  toolViewMode?: ToolViewMode;
  revealItemId?: string;
  onRevealComplete?: (itemId: string) => void;
  requestSummaries?: TranscriptRequestSummary[];
  onRevealRequest?: (requestId: string) => void;
  onResolveTool: (toolId: string, optionId: string, comment?: string, rule?: { prefix: string }) => void;
  onAnswerQuestion?: (
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ) => void;
  onReadArtifact?: (artifactId: string) => Promise<ArtifactContent>;
  autoDenyHint?: { message: string; onOpenSettings?: () => void };
  onRetryLastRequest?: (sessionId: string) => void;
  onRevealInspector?: (toolId: string) => void;
  onStopTool?: (toolId: string) => void;
  onPickExample?: (text: string) => void;
  emptyStateMeta?: {
    workspace: string;
    modelDisplay?: string;
    modelPending?: boolean;
    commandExamples?: string;
    recentWorkspaces: string[];
    onWorkspaceChange?: (workspace: string) => void;
  };
  assistantName?: string;
  assistantKind?: AgentKindId | null;
}

const REMEMBERED_SESSIONS = 24;
const measuredRows = new Map<string, VirtualItem[]>();
const NO_MEASUREMENTS: VirtualItem[] = [];
const NO_DELIVERY_ATTEMPTS: readonly MessageDeliveryAttempt[] = [];
const readingPositions = new Map<string, TranscriptViewportAnchor>();

function rememberFor<T>(memory: Map<string, T>, sessionId: string, value: T): void {
  memory.delete(sessionId);
  memory.set(sessionId, value);
  if (memory.size > REMEMBERED_SESSIONS) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
}

function rememberMeasuredRows(sessionId: string, sizes: ReadonlyMap<VirtualItem["key"], number>): void {
  if (sizes.size === 0) return;
  rememberFor(
    measuredRows,
    sessionId,
    [...sizes].map(([key, size], index) => ({ key, size, index, start: 0, end: size, lane: 0 })),
  );
}

const exampleRequests = (): string[] => [
  t("이 프로젝트가 뭘 하는지 설명해 줘"),
  t("README를 읽기 쉽게 다듬어 줘"),
  t("테스트를 실행하고 실패한 걸 알려 줘"),
];

interface TodoFilterCache {
  raw: readonly TranscriptItem[];
  filtered: readonly TranscriptItem[];
  hasEmptyTodo: boolean;
}

interface SettledCache {
  items: readonly TranscriptItem[];
  status: TurnSessionHint["status"];
  phase: TurnSessionHint["phase"];
  settled: boolean;
}

interface ProgressCache {
  sessionId: string;
  items: readonly TranscriptItem[];
  status: TurnSessionHint["status"];
  phase: TurnSessionHint["phase"];
  retrying: TurnSessionHint["retrying"];
  progress: ReturnType<typeof withoutStatusLineWork>;
}

interface MeasuredSlotCache {
  sessionId: string;
  key: VirtualItem["key"];
  block: unknown;
  width: number;
  recorded: number;
  thoughtsExpanded: boolean;
  toolViewMode: ToolViewMode;
  newestReply: boolean;
  retry: SessionRetry | undefined;
  retryNow: boolean;
  autoDenyHint: TranscriptProps["autoDenyHint"];
}

function sameItemPrefix(
  left: readonly TranscriptItem[],
  right: readonly TranscriptItem[],
  count: number,
): boolean {
  for (let index = count - 1; index >= 0; index -= 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function sameBlockRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = right.length - 1; index >= 0; index -= 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function isTailStreamingDelta(
  previous: readonly TranscriptItem[],
  next: readonly TranscriptItem[],
): boolean {
  if (previous.length === 0 || next.length !== previous.length) return false;
  const last = next.length - 1;
  const before = previous[last]!;
  const after = next[last]!;
  if (before.id !== after.id) return false;
  const sameAssistantStream =
    before.kind === "message" &&
    before.role === "assistant" &&
    before.streaming === true &&
    after.kind === "message" &&
    after.role === "assistant" &&
    after.streaming === true;
  const sameThoughtStream =
    before.kind === "thought" &&
    before.streaming === true &&
    after.kind === "thought" &&
    after.streaming === true;
  if (!sameAssistantStream && !sameThoughtStream) return false;
  return sameItemPrefix(previous, next, last);
}

function filterEmptyTodosCached(
  previous: TodoFilterCache | null,
  allItems: readonly TranscriptItem[],
): TodoFilterCache {
  if (previous && previous.raw === allItems) return previous;
  if (previous) {
    if (allItems.length === previous.raw.length && allItems.length > 0) {
      const last = allItems.length - 1;
      const prevTail = previous.raw[last]!;
      const nextTail = allItems[last]!;
      if (
        !isEmptyTodoSnapshot(prevTail) &&
        !isEmptyTodoSnapshot(nextTail) &&
        sameItemPrefix(previous.raw, allItems, last)
      ) {
        if (!previous.hasEmptyTodo) {
          return { raw: allItems, filtered: allItems, hasEmptyTodo: false };
        }
        const filtered = previous.filtered.slice();
        filtered[filtered.length - 1] = nextTail;
        return { raw: allItems, filtered, hasEmptyTodo: true };
      }
    } else if (
      allItems.length === previous.raw.length + 1 &&
      sameItemPrefix(previous.raw, allItems, previous.raw.length)
    ) {
      const added = allItems[previous.raw.length]!;
      if (isEmptyTodoSnapshot(added)) {
        return { raw: allItems, filtered: previous.filtered, hasEmptyTodo: true };
      }
      return previous.hasEmptyTodo
        ? { raw: allItems, filtered: [...previous.filtered, added], hasEmptyTodo: true }
        : { raw: allItems, filtered: allItems, hasEmptyTodo: false };
    }
  }
  const hasEmptyTodo = allItems.some(isEmptyTodoSnapshot);
  return {
    raw: allItems,
    filtered: hasEmptyTodo
      ? allItems.filter((item) => !isEmptyTodoSnapshot(item))
      : allItems,
    hasEmptyTodo,
  };
}

export function Transcript({
  sessionId,
  items: allItems,
  hasMoreBefore = false,
  loadingEarlier = false,
  loadEarlierError = "",
  loadingPage = false,
  pageLoadError = "",
  onRetryPage,
  onLoadEarlier,
  onReturnToLatest,
  deliveryAttempts = [],
  onRetryDelivery,
  onDismissDelivery,
  sentRequestToken = 0,
  turnSession = null,
  retry,
  onControlRetry,
  retryNow = true,
  compacting = false,
  thoughtsExpanded = false,
  onToggleThoughtsExpanded,
  toolViewMode = "reasoning",
  revealItemId,
  onRevealComplete,
  requestSummaries,
  onRevealRequest,
  onResolveTool,
  onAnswerQuestion,
  onReadArtifact,
  autoDenyHint,
  onRetryLastRequest,
  emptyStateMeta,
  onRevealInspector,
  onStopTool,
  onPickExample,
  assistantName,
  assistantKind,
}: TranscriptProps) {
  const todoFilterRef = useRef<TodoFilterCache | null>(null);
  const items = useMemo(() => {
    const next = filterEmptyTodosCached(todoFilterRef.current, allItems);
    todoFilterRef.current = next;
    return next.filtered;
  }, [allItems]);
  const effectiveThoughtsExpanded = toolViewMode === "detailed" || thoughtsExpanded;
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [mountedReading] = useState(() => readingPositions.get(sessionId) ?? null);
  const followingRef = useRef(mountedReading === null);
  const selfScrollingRef = useRef(false);
  const settleTimerRef = useRef(0);
  const scrolledAwayRef = useRef(mountedReading !== null);
  const readingPositionRef = useRef<TranscriptViewportAnchor | null>(mountedReading);
  const pendingReadingRef = useRef<{ sessionId: string; anchor: TranscriptViewportAnchor } | null>(
    mountedReading ? { sessionId, anchor: mountedReading } : null,
  );
  const pendingLatestRef = useRef<string | null>(mountedReading === null ? sessionId : null);
  const gestureAtRef = useRef(0);
  const gestureLandingRef = useRef<{ scrollTop: number; remaining: number } | null>(null);
  const gestureReleaseTimerRef = useRef(0);
  const touchYRef = useRef<number | undefined>(undefined);
  const selectionHoldRef = useRef<TranscriptSelectionHold>(NO_SELECTION_HOLD);
  const lastScrollTopRef = useRef(0);
  const ownScrollTopRef = useRef<number | null>(null);
  const pointerDownRef = useRef(false);
  const resumePendingRef = useRef(false);
  const resumeTimerRef = useRef(0);
  const sessionRef = useRef(sessionId);
  const restoreFrameRef = useRef(0);
  const latestFrameRef = useRef(0);
  const revealFrameRef = useRef(0);
  const revealGenerationRef = useRef(0);
  const handingBackRef = useRef(false);
  const restoreReadingWidthRef = useRef(0);
  const resizePreparedRef = useRef(false);
  const stableViewportRef = useRef<{
    width: number;
    follow: boolean;
    anchor: TranscriptViewportAnchor | null;
  } | null>(null);
  const pendingPrependRef = useRef<{
    sessionId: string;
    firstId: string | undefined;
    itemCount: number;
  } | null>(null);
  const earlierRequestSessionRef = useRef<{ sessionId: string } | null>(null);
  const [following, setFollowing] = useState(mountedReading === null);
  const [atHistoryStart, setAtHistoryStart] = useState(false);
  const answeredSendRef = useRef(sentRequestToken);

  const attentionAttempts = useMemo(
    () =>
      deliveryAttempts.length === 0
        ? NO_DELIVERY_ATTEMPTS
        : deliveryAttempts.filter(deliveryAttemptNeedsAttention),
    [deliveryAttempts],
  );
  const pendingWithoutEcho = useMemo(
    () =>
      deliveryAttempts.length === 0
        ? NO_DELIVERY_ATTEMPTS
        : deliveryAttempts.filter(
            (attempt) =>
              !deliveryAttemptNeedsAttention(attempt) &&
              !messageDeliveryRequestText(attempt.input),
          ),
    [deliveryAttempts],
  );
  const renderedAttempts = useMemo(
    () =>
      attentionAttempts.length === 0 && pendingWithoutEcho.length === 0
        ? NO_DELIVERY_ATTEMPTS
        : [...attentionAttempts, ...pendingWithoutEcho],
    [attentionAttempts, pendingWithoutEcho],
  );
  const visibleItems = useMemo(() => {
    if (attentionAttempts.length === 0) return items;
    return items.filter((item) => {
      if (item.kind !== "message" || item.role !== "user" || !item.id.startsWith("local-prompt-"))
        return true;
      return !attentionAttempts.some((attempt) =>
        deliveryEchoMatches(attempt.input, item),
      );
    });
  }, [attentionAttempts, items]);
  const turnClockRef = useRef(new Map<string, StoredTurnClock>());
  const settledCacheRef = useRef<SettledCache | null>(null);
  const progressCacheRef = useRef<ProgressCache | null>(null);
  const turnStatus = turnSession?.status;
  const turnPhase = turnSession?.phase;
  const turnRetrying = turnSession?.retrying;
  const newestSettled = useMemo(() => {
    const previous = settledCacheRef.current;
    if (
      previous &&
      previous.status === turnStatus &&
      previous.phase === turnPhase &&
      (previous.items === visibleItems || isTailStreamingDelta(previous.items, visibleItems))
    ) {
      settledCacheRef.current = { ...previous, items: visibleItems };
      return previous.settled;
    }
    const settled = lastTurnSettled(visibleItems, { status: turnStatus, phase: turnPhase });
    settledCacheRef.current = { items: visibleItems, status: turnStatus, phase: turnPhase, settled };
    return settled;
  }, [turnPhase, turnStatus, visibleItems]);
  const newestReply = useMemo(() => newestReplyId(visibleItems), [visibleItems]);
  const [layoutCache] = useState(() => new TranscriptLayoutCache());
  const foldsEnabled = toolViewMode !== "detailed";
  const [openFolds, setOpenFolds] = useState<{ sessionId: string; ids: ReadonlySet<string> }>(
    () => ({ sessionId, ids: new Set() }),
  );
  const openFoldIds = openFolds.sessionId === sessionId ? openFolds.ids : NO_OPEN_FOLDS;
  const setFoldOpen = useCallback(
    (id: string, open: boolean) =>
      setOpenFolds((current) => {
        const ids = new Set(current.sessionId === sessionId ? current.ids : []);
        if (open) ids.add(id);
        else ids.delete(id);
        return { sessionId, ids };
      }),
    [sessionId],
  );
  const layout = useMemo(
    () =>
      layoutCache.build(visibleItems, {
        folds: foldsEnabled,
        newestSettled,
        openFolds: openFoldIds,
      }),
    [foldsEnabled, layoutCache, newestSettled, openFoldIds, visibleItems],
  );
  const folds = layout.folds;
  const grouped = layout.blocks;
  const turnStarts = layout.turnStarts;
  const retryProgress = useCallback(() => {
    onRetryLastRequest?.(sessionId);
  }, [onRetryLastRequest, sessionId]);
  const rows = useMemo(() => {
    const cachedProgress = progressCacheRef.current;
    const storedClock = turnClockRef.current.get(sessionId);
    let visibleProgress: ReturnType<typeof withoutStatusLineWork>;
    if (
      cachedProgress &&
      cachedProgress.sessionId === sessionId &&
      cachedProgress.status === turnStatus &&
      cachedProgress.phase === turnPhase &&
      cachedProgress.retrying === turnRetrying &&
      cachedProgress.progress === null &&
      storedClock &&
      storedClock.clock.heldAt === undefined &&
      storedClock.clock.ran &&
      isTailStreamingDelta(cachedProgress.items, items)
    ) {
      const tail = items[items.length - 1]!;
      const detail = tail.kind === "message" || tail.kind === "thought" ? tail.content.length : "";
      const signature = `${items.length}:${tail.id}:${detail}`;
      if (storedClock.activity.signature !== signature) {
        turnClockRef.current.set(sessionId, {
          ...storedClock,
          activity: { signature, at: Date.now() },
        });
      }
      visibleProgress = null;
    } else {
      const resolved = resolveTurnProgress(
        items,
        { status: turnStatus, phase: turnPhase, retrying: turnRetrying },
        sessionId,
        storedClock,
        Date.now(),
      );
      if (resolved.stored) turnClockRef.current.set(sessionId, resolved.stored);
      else turnClockRef.current.delete(sessionId);
      visibleProgress = withoutStatusLineWork(resolved.progress);
    }
    progressCacheRef.current = {
      sessionId,
      items,
      status: turnStatus,
      phase: turnPhase,
      retrying: turnRetrying,
      progress: visibleProgress,
    };
    const blocks = appendProgressBlock(grouped, visibleProgress);
    if (renderedAttempts.length === 0) return blocks;
    return [
      ...blocks,
      ...renderedAttempts.map((attempt) => ({
          kind: "delivery" as const,
          id: `delivery:${attempt.id}`,
          attempt,
        })),
    ];
  }, [renderedAttempts, grouped, items, sessionId, turnPhase, turnRetrying, turnStatus]);
  const blocksRef = useRef(rows);
  useLayoutEffect(() => {
    blocksRef.current = rows;
  }, [rows]);

  const turns = layout.turns;
  const turnsRef = useRef<readonly TranscriptTurn[]>(turns);
  useLayoutEffect(() => {
    turnsRef.current = turns;
  }, [turns]);
  const [readTurnId, setReadTurnId] = useState<string | null>(null);
  const turnReadFrameRef = useRef(0);
  const [railRevealId, setRailRevealId] = useState<string | null>(null);
  const railMarks = useMemo(() => railTurns(turns, requestSummaries), [turns, requestSummaries]);
  const onRevealRequestRef = useRef(onRevealRequest);
  onRevealRequestRef.current = onRevealRequest;
  const jumpToTurn = useCallback((turn: TranscriptTurn) => {
    if (turn.blockIndex < 0) onRevealRequestRef.current?.(turn.id);
    else setRailRevealId(turn.id);
  }, []);
  const revealId = revealItemId ?? railRevealId ?? undefined;

  const readAnchorRef = useRef<TranscriptViewportAnchor | null>(null);
  const foldedTurnsRef = useRef<readonly TurnFold[]>([]);
  useLayoutEffect(() => {
    const previous = foldedTurnsRef.current;
    foldedTurnsRef.current = folds;
    if (followingRef.current && !selectionHoldRef.current.held) return;
    const newest = folds[folds.length - 1];
    if (!newest || previous.some((fold) => fold.id === newest.id)) return;
    const anchor = readAnchorRef.current;
    if (!anchor || !foldCoversBlock(newest, anchor.key, visibleItems)) return;
    setFoldOpen(newest.id, true);
  }, [folds, setFoldOpen, visibleItems]);
  const rowKeysRef = useRef<RowKeys | null>(null);
  const rowKeys = nextRowKeys(rowKeysRef.current, rows);
  rowKeysRef.current = rowKeys;
  const rowIdentity = rowKeys.version;

  useLayoutEffect(() => {
    const scroller = transcriptRef.current;
    if (!scroller || (followingRef.current && !selectionHoldRef.current.held)) {
      readAnchorRef.current = null;
      return;
    }
    readAnchorRef.current = currentViewportAnchor(scroller, 0);
  }, [following, rowIdentity, sessionId]);

  const measuringInCommitRef = useRef(false);
  const [, forceRender] = useReducer((tick: number) => tick + 1, 0);
  const virtualizer = useVirtualizer({
    useFlushSync: false,
    scrollToFn: (offset, options, instance) => {
      elementScroll(offset, options, instance);
      ownScrollTopRef.current = transcriptRef.current?.scrollTop ?? null;
    },
    useAnimationFrameWithResizeObserver: true,
    onChange: (_instance, sync) => {
      if (sync && !measuringInCommitRef.current) flushSync(forceRender);
    },
    count: rows.length,
    getScrollElement: () => transcriptRef.current,
    estimateSize: (index) =>
      transcriptRowEstimate(rows[index]?.kind === "progress" ? "progress" : "item"),
    measureElement: (element) => (element as HTMLElement).offsetHeight,
    getItemKey: rowKeys.keyOf,
    initialMeasurementsCache: measuredRows.get(sessionId) ?? NO_MEASUREMENTS,
    overscan: 12,
  });

  useLayoutEffect(() => {
    const scroller = transcriptRef.current;
    if (
      !scroller ||
      sessionRef.current !== sessionId ||
      !followingRef.current ||
      scrolledAwayRef.current ||
      handingBackRef.current ||
      restoreFrameRef.current !== 0 ||
      pendingLatestRef.current === sessionId
    )
      return;
    selfScrollingRef.current = true;
    scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    const frame = requestAnimationFrame(() => {
      selfScrollingRef.current = false;
    });
    return () => {
      cancelAnimationFrame(frame);
      selfScrollingRef.current = false;
    };
  }, [rowIdentity, sessionId]);

  const virtualItems = virtualizer.getVirtualItems();
  const measureInCommit = useCallback(
    (element: HTMLElement | null) => {
      measuringInCommitRef.current = true;
      try {
        virtualizer.measureElement(element);
      } finally {
        measuringInCommitRef.current = false;
      }
    },
    [virtualizer],
  );

  useLayoutEffect(() => {
    const pending = pendingPrependRef.current;
    if (!pending) return;
    if (pending.sessionId !== sessionId) {
      pendingPrependRef.current = null;
      return;
    }
    if (items[0]?.id === pending.firstId && items.length <= pending.itemCount)
      return;
    pendingPrependRef.current = null;
    startResizeRestore();
  }, [items, rows.length, virtualizer]);

  function rememberLeftSession(id: string): void {
    rememberMeasuredRows(id, virtualizer.itemSizeCache);
    const reading = pendingReadingRef.current?.sessionId === id
      ? pendingReadingRef.current.anchor
      : !followingRef.current || scrolledAwayRef.current
        ? readingPositionRef.current
        : null;
    if (reading) rememberFor(readingPositions, id, reading);
    else readingPositions.delete(id);
  }

  function rememberViewport(): void {
    const scroller = transcriptRef.current;
    const content = scroller?.querySelector<HTMLElement>(".transcript-window");
    if (!scroller || !content || restoreFrameRef.current || selfScrollingRef.current || handingBackRef.current || resizePreparedRef.current) return;
    const saved = stableViewportRef.current;
    const width = transcriptReadingWidth(scroller);
    if (saved && saved.width !== width) return;
    const top = layoutTopWithin(content, scroller);
    if (top === null) return;
    const anchor = currentViewportAnchor(scroller, top);
    stableViewportRef.current = {
      width,
      follow: followingRef.current,
      anchor,
    };
    if (!followingRef.current || selectionHoldRef.current.held)
      readAnchorRef.current = anchor;
  }

  useEffect(() => {
    const prepare = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (!target.closest('[data-session-info], [data-panel-toggle], .panel-launcher button, .inspector header button')) return;
      rememberViewport();
      resizePreparedRef.current = true;
      requestAnimationFrame(() => {
        if (restoreFrameRef.current === 0) resizePreparedRef.current = false;
      });
    };
    window.addEventListener("click", prepare, true);
    return () => window.removeEventListener("click", prepare, true);
  }, []);

  useLayoutEffect(() => {
    if (sessionRef.current === sessionId) return;
    cancelResizeRestore();
    cancelHandBack();
    rememberLeftSession(sessionRef.current);
    sessionRef.current = sessionId;
    const reading = readingPositions.get(sessionId) ?? null;
    setAtHistoryStart(false);
    stableViewportRef.current = null;
    readAnchorRef.current = null;
    foldedTurnsRef.current = [];
    followingRef.current = reading === null;
    scrolledAwayRef.current = reading !== null;
    readingPositionRef.current = reading;
    pendingReadingRef.current = reading ? { sessionId, anchor: reading } : null;
    pendingLatestRef.current = reading === null ? sessionId : null;
    selectionHoldRef.current = NO_SELECTION_HOLD;
    resumePendingRef.current = false;
    gestureAtRef.current = 0;
    gestureLandingRef.current = null;
    window.clearTimeout(gestureReleaseTimerRef.current);
    gestureReleaseTimerRef.current = 0;
    touchYRef.current = undefined;
    selfScrollingRef.current = false;
    setFollowing(reading === null);
    virtualizer.measurementsCache = [];
    virtualizer.measure();
  }, [rows.length, sessionId, virtualizer]);

  useEffect(() => () => rememberLeftSession(sessionRef.current), [virtualizer]);

  useLayoutEffect(() => {
    const pendingSession = pendingLatestRef.current;
    if (!pendingSession) return;
    if (pendingSession !== sessionId) {
      pendingLatestRef.current = null;
      return;
    }
    if (rows.length === 0) return;
    if (revealId !== undefined) {
      pendingLatestRef.current = null;
      return;
    }
    pendingLatestRef.current = null;
    settleToBottom();
  }, [revealId, rows.length, sessionId, virtualizer]);

  useLayoutEffect(() => {
    const pending = pendingReadingRef.current;
    if (!pending) return;
    if (pending.sessionId !== sessionId) {
      pendingReadingRef.current = null;
      return;
    }
    if (rows.length === 0) return;
    if (revealId !== undefined) {
      pendingReadingRef.current = null;
      return;
    }
    const scroller = transcriptRef.current;
    const content = scroller?.querySelector<HTMLElement>(".transcript-window");
    const index = rows.findIndex((row) => row.id === pending.anchor.key);
    if (index < 0 && (loadingPage || items.length === 0)) return;
    pendingReadingRef.current = null;
    const windowTop = content && scroller ? layoutTopWithin(content, scroller) : null;
    const total = virtualizer.getTotalSize();
    const start =
      index < 0
        ? undefined
        : virtualizer.measurementsCache[index]?.start ??
          virtualizer.getOffsetForIndex(index, "start")?.[0];
    if (!scroller || !content || windowTop === null || start === undefined) {
      scrollToLatest();
      return;
    }
    content.style.height = `${total}px`;
    forceRender();
    selfScrollingRef.current = true;
    scroller.scrollTop = Math.max(0, transcriptAnchorScrollTop(windowTop, start, pending.anchor.offset));
    stableViewportRef.current = {
      width: transcriptReadingWidth(scroller),
      follow: false,
      anchor: pending.anchor,
    };
    startResizeRestore();
  }, [items.length, loadingPage, revealId, rows, sessionId, virtualizer]);

  const measuredSlotsRef = useRef(new WeakMap<HTMLElement, MeasuredSlotCache>());
  const measuredRowsRef = useRef<typeof rows | null>(null);
  useLayoutEffect(() => {
    const scroller = transcriptRef.current;
    if (!scroller) return;
    const width = transcriptReadingWidth(scroller);
    const previousRows = measuredRowsRef.current;
    const forceRecheck =
      previousRows !== null && previousRows !== rows && sameBlockRefs(previousRows, rows);
    measuredRowsRef.current = rows;
    const reserved = new Map(virtualItems.map((row) => [row.index, row]));
    const cache = measuredSlotsRef.current;
    for (const slot of scroller.querySelectorAll<HTMLElement>(".transcript-slot")) {
      const index = Number(slot.dataset.index);
      const virtualRow = reserved.get(index);
      const block = rows[index];
      if (!virtualRow || !block) continue;
      const isNewestReply = block.kind === "item" && block.item.id === newestReply;
      const progressRetry = block.kind === "progress" && turnRetrying ? retry : undefined;
      const progressRetryNow = block.kind === "progress" ? retryNow : false;
      const cached = cache.get(slot);
      if (
        !forceRecheck &&
        cached &&
        cached.sessionId === sessionId &&
        cached.key === virtualRow.key &&
        cached.block === block &&
        cached.width === width &&
        cached.recorded === virtualRow.size &&
        cached.thoughtsExpanded === effectiveThoughtsExpanded &&
        cached.toolViewMode === toolViewMode &&
        cached.newestReply === isNewestReply &&
        cached.retry === progressRetry &&
        cached.retryNow === progressRetryNow &&
        cached.autoDenyHint === autoDenyHint
      ) {
        continue;
      }
      const height = slot.offsetHeight;
      const changed = Math.abs(virtualRow.size - height) > 1;
      if (changed) measureInCommit(slot);
      cache.set(slot, {
        sessionId,
        key: virtualRow.key,
        block,
        width,
        recorded: changed ? height : virtualRow.size,
        thoughtsExpanded: effectiveThoughtsExpanded,
        toolViewMode,
        newestReply: isNewestReply,
        retry: progressRetry,
        retryNow: progressRetryNow,
        autoDenyHint,
      });
    }
  }, [
    autoDenyHint,
    effectiveThoughtsExpanded,
    measureInCommit,
    newestReply,
    retry,
    retryNow,
    rows,
    sessionId,
    toolViewMode,
    turnRetrying,
    virtualItems,
  ]);

  const totalSize = virtualizer.getTotalSize();

  useEffect(() => {
    if (!followingRef.current || rows.length === 0) return;
    if (!transcriptRef.current) return;
    let frame = 0;
    let attempts = 0;
    let interrupted = false;
    const noteForeignScroll = (): void => {
      if (selfScrollingRef.current || handingBackRef.current) return;
      const element = transcriptRef.current;
      if (
        element &&
        element.scrollHeight - element.scrollTop - element.clientHeight <=
          BOTTOM_EPSILON_PX
      )
        return;
      interrupted = true;
    };
    transcriptRef.current.addEventListener("scroll", noteForeignScroll, {
      passive: true,
    });
    const settle = (): void => {
      const element = transcriptRef.current;
      if (!element || !followingRef.current) {
        selfScrollingRef.current = false;
        return;
      }
      if (interrupted) {
        selfScrollingRef.current = false;
        updateScrollFollowing();
        return;
      }
      if (scrolledAwayRef.current) {
        selfScrollingRef.current = false;
        return;
      }
      selfScrollingRef.current = true;
      element.scrollTop = element.scrollHeight - element.clientHeight;
      attempts += 1;
      const settled =
        element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_EPSILON_PX;
      if ((settled && attempts > 2) || attempts > 30) {
        selfScrollingRef.current = false;
        return;
      }
      frame = requestAnimationFrame(settle);
    };
    const timer = window.setTimeout(() => {
      frame = requestAnimationFrame(settle);
    }, 80);
    const scroller = transcriptRef.current;
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
      scroller?.removeEventListener("scroll", noteForeignScroll);
      selfScrollingRef.current = false;
    };
  }, [rows.length, items, sessionId]);

  function currentViewportAnchor(
    scroller: HTMLElement,
    _windowTop: number,
  ): TranscriptViewportAnchor | null {
    const rows: TranscriptAnchorRow[] = [];
    const box = scroller.getBoundingClientRect();
    const scale = box.height / scroller.offsetHeight || 1;
    for (const slot of scroller.querySelectorAll<HTMLElement>(
      ".transcript-slot",
    )) {
      const block = blocksRef.current[Number(slot.dataset.index)];
      const start = Number.parseFloat(
        slot.style.transform.match(/-?[\d.]+/u)?.[0] ?? "",
      );
      if (!block || !Number.isFinite(start)) continue;
      rows.push({
        key: block.id,
        top: scroller.scrollTop + (slot.getBoundingClientRect().top - box.top) / scale,
        height: slot.offsetHeight,
      });
    }
    return transcriptViewportAnchor(rows, scroller.scrollTop);
  }

  function loadEarlier(): void {
    if (
      !hasMoreBefore ||
      loadingEarlier ||
      !onLoadEarlier ||
      earlierRequestSessionRef.current?.sessionId === sessionId
    )
      return;
    const request = { sessionId };
    earlierRequestSessionRef.current = request;
    const scroller = transcriptRef.current;
    const content = scroller?.querySelector<HTMLElement>(".transcript-window");
    const windowTop = scroller && content ? layoutTopWithin(content, scroller) : null;
    const anchor = scroller && windowTop !== null
      ? currentViewportAnchor(scroller, windowTop)
      : null;
    if (scroller && windowTop !== null) {
      stableViewportRef.current = {
        width: transcriptReadingWidth(scroller),
        follow: false,
        anchor,
      };
    }
    pendingPrependRef.current = {
      sessionId,
      firstId: items[0]?.id,
      itemCount: items.length,
    };
    followingRef.current = false;
    scrolledAwayRef.current = true;
    releaseSelectionClaim();
    setFollowing(false);
    void Promise.resolve(onLoadEarlier(anchor)).catch(() => undefined).finally(() => {
      if (earlierRequestSessionRef.current === request)
        earlierRequestSessionRef.current = null;
      requestAnimationFrame(() => {
        if (pendingPrependRef.current?.firstId === items[0]?.id &&
            pendingPrependRef.current.itemCount === items.length)
          pendingPrependRef.current = null;
      });
    });
  }

  function releaseResizeRestore(): void {
    restoreFrameRef.current = 0;
    restoreReadingWidthRef.current = 0;
    selfScrollingRef.current = false;
    resizePreparedRef.current = false;
    stableViewportRef.current = null;
    rememberViewport();
  }

  function cancelResizeRestore(): void {
    if (restoreFrameRef.current === 0) return;
    cancelAnimationFrame(restoreFrameRef.current);
    releaseResizeRestore();
  }

  function cancelHandBack(): void {
    if (latestFrameRef.current !== 0) {
      cancelAnimationFrame(latestFrameRef.current);
      latestFrameRef.current = 0;
    }
    handingBackRef.current = false;
  }

  function abandonReveal(): void {
    cancelReveal();
    if (railRevealId !== null) setRailRevealId(null);
    if (revealItemId !== undefined) onRevealComplete?.(revealItemId);
  }

  function cancelReveal(): void {
    revealGenerationRef.current += 1;
    if (revealFrameRef.current !== 0) {
      cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = 0;
    }
    selfScrollingRef.current = false;
  }

  function startResizeRestore(): void {
    const scroller = transcriptRef.current;
    const windowEl = scroller?.querySelector<HTMLElement>(".transcript-window");
    if (!scroller || !windowEl) return;
    const windowTop = layoutTopWithin(windowEl, scroller);
    if (windowTop === null) return;
    cancelResizeRestore();
    restoreReadingWidthRef.current = transcriptReadingWidth(scroller);
    const session = sessionRef.current;
    const saved = stableViewportRef.current;
    const follow = (saved?.follow ?? followingRef.current) && !selectionHoldRef.current.held;
    const anchor = follow ? null : saved?.anchor ?? currentViewportAnchor(scroller, windowTop);
    followingRef.current = follow;
    setFollowing(follow);
    selfScrollingRef.current = true;
    if (!follow && !anchor) {
      releaseResizeRestore();
      return;
    }
    let attempts = 0;
    let stableFrames = 0;
    let previous: {
      total: number;
      height: number;
      scrollHeight: number;
    } | null = null;
    const step = (): void => {
      restoreFrameRef.current = 0;
      const element = transcriptRef.current;
      if (!element || sessionRef.current !== session) {
        releaseResizeRestore();
        return;
      }
      attempts += 1;
      let waiting = false;
      let target = element.scrollHeight - element.clientHeight;
      if (!follow && anchor) {
        const index = blocksRef.current.findIndex(
          (block) => block.id === anchor.key,
        );
        if (index < 0) {
          releaseResizeRestore();
          return;
        }
        const row = virtualizer
          .getVirtualItems()
          .find((item) => item.index === index);
        if (row) {
          const slot = element.querySelector<HTMLElement>(`.transcript-slot[data-index="${index}"]`);
          if (slot) {
            const box = element.getBoundingClientRect();
            const scale = box.height / element.offsetHeight || 1;
            target = element.scrollTop + (slot.getBoundingClientRect().top - box.top) / scale - anchor.offset;
          } else {
            target = transcriptAnchorScrollTop(windowTop, row.start, anchor.offset);
            waiting = true;
          }
        } else {
          const offset = virtualizer.getOffsetForIndex(index, "start");
          if (!offset) {
            releaseResizeRestore();
            return;
          }
          target = transcriptAnchorScrollTop(windowTop, offset[0], anchor.offset);
          waiting = true;
        }
      }
      const wanted = Math.max(0, target);
      element.scrollTop = wanted;
      const total = virtualizer.getTotalSize();
      const remaining =
        element.scrollHeight - element.scrollTop - element.clientHeight;
      const unchangedGeometry =
        previous !== null &&
        Math.abs(total - previous.total) <= 1 &&
        element.clientHeight === previous.height &&
        element.scrollHeight === previous.scrollHeight;
      previous = {
        total,
        height: element.clientHeight,
        scrollHeight: element.scrollHeight,
      };
      const sizes = new Map(
        virtualizer.getVirtualItems().map((item) => [item.index, item.size]),
      );
      let measuring = false;
      for (const slot of element.querySelectorAll<HTMLElement>(
        ".transcript-slot",
      )) {
        const recorded = sizes.get(Number(slot.dataset.index));
        if (recorded === undefined) continue;
        if (Math.abs(recorded - slot.offsetHeight) > 1) {
          measuring = true;
          break;
        }
      }
      const settled = transcriptRestoreSettled(
        {
          landed: Math.abs(element.scrollTop - wanted) <= 0.5,
          remaining,
          measuring,
          unchangedGeometry,
        },
        follow,
      );
      stableFrames = settled && !waiting ? stableFrames + 1 : 0;
      if (
        stableFrames >= RESTORE_STABLE_FRAMES ||
        attempts >= RESTORE_MAX_FRAMES
      ) {
        releaseResizeRestore();
        return;
      }
      restoreFrameRef.current = requestAnimationFrame(step);
    };
    restoreFrameRef.current = requestAnimationFrame(step);
  }

  const scrollerMounted =
    items.length > 0 || compacting || rows.some((row) => row.kind === "progress");
  useEffect(() => {
    const transcript = transcriptRef.current;
    if (!transcript) return;
    let lastReadingWidth = transcriptReadingWidth(transcript);
    const observer = new ResizeObserver(() => {
      const element = transcriptRef.current;
      if (!element) return;
      const readingWidth = transcriptReadingWidth(element);
      const decision = transcriptRestoreWidthDecision(
        readingWidth,
        lastReadingWidth,
        restoreReadingWidthRef.current,
      );
      if (decision === "unchanged") return;
      lastReadingWidth = readingWidth;
      if (decision === "covered") return;
      restoreReadingWidthRef.current = readingWidth;
      startResizeRestore();
    });
    observer.observe(transcript);
    return () => {
      cancelResizeRestore();
      observer.disconnect();
    };
  }, [scrollerMounted, virtualizer]);

  useEffect(
    () => () => {
      window.clearTimeout(settleTimerRef.current);
      window.clearTimeout(gestureReleaseTimerRef.current);
      cancelAnimationFrame(latestFrameRef.current);
    },
    [],
  );

  const revealInputsRef = useRef({ grouped, folds, visibleItems, onRevealComplete, revealItemId });
  useLayoutEffect(() => {
    revealInputsRef.current = { grouped, folds, visibleItems, onRevealComplete, revealItemId };
  });
  const revealMounted =
    revealId !== undefined && transcriptBlockIndexForItem(grouped, revealId) >= 0;

  useEffect(() => {
    if (!revealId) return;
    if (!revealMounted) {
      const { folds: current, visibleItems: items } = revealInputsRef.current;
      const fold = turnFoldContaining(items, current, revealId);
      if (fold) setFoldOpen(fold.id, true);
      else if (revealInputsRef.current.revealItemId === undefined) setRailRevealId(null);
      return;
    }
    earlierRequestSessionRef.current = null;
    pendingPrependRef.current = null;
    cancelResizeRestore();
    cancelHandBack();
    gestureLandingRef.current = null;
    followingRef.current = false;
    scrolledAwayRef.current = true;
    releaseSelectionClaim();
    gestureAtRef.current = performance.now();
    setFollowing(false);
    selfScrollingRef.current = true;
    const generation = ++revealGenerationRef.current;
    let attempts = 0;
    const finish = (target: HTMLElement | null): void => {
      selfScrollingRef.current = false;
      rememberViewport();
      if (target) {
        target.classList.add("is-search-reveal");
        window.setTimeout(() => target.classList.remove("is-search-reveal"), 2200);
      }
      const { revealItemId: asked, onRevealComplete: done } = revealInputsRef.current;
      if (asked === revealId) done?.(revealId);
      setRailRevealId(null);
    };
    const reveal = (): void => {
      revealFrameRef.current = 0;
      if (revealGenerationRef.current !== generation) return;
      const index = transcriptBlockIndexForItem(revealInputsRef.current.grouped, revealId);
      if (index < 0) {
        finish(null);
        return;
      }
      virtualizer.scrollToIndex(index, { align: "center" });
      const target = document.getElementById(`transcript-${encodeURIComponent(revealId)}`);
      const scroller = transcriptRef.current;
      if (target && scroller) {
        const targetBox = target.getBoundingClientRect();
        const viewport = scroller.getBoundingClientRect();
        scroller.scrollTop += targetBox.top - viewport.top - Math.max(0, (viewport.height - targetBox.height) / 2);
      }
      attempts += 1;
      if (attempts < 12) revealFrameRef.current = requestAnimationFrame(reveal);
      else finish(target);
    };
    revealFrameRef.current = requestAnimationFrame(reveal);
    return () => {
      if (revealGenerationRef.current === generation) cancelReveal();
    };
  }, [revealId, revealMounted, setFoldOpen, virtualizer]);

  function scheduleTurnRead(): void {
    if (turnReadFrameRef.current !== 0) return;
    turnReadFrameRef.current = requestAnimationFrame(() => {
      turnReadFrameRef.current = 0;
      const scroller = transcriptRef.current;
      const content = scroller?.querySelector<HTMLElement>(".transcript-window");
      const current = turnsRef.current;
      if (!scroller || !content || current.length < TRANSCRIPT_RAIL_MIN_TURNS) return;
      const windowTop = layoutTopWithin(content, scroller);
      if (windowTop === null) return;
      const starts = current.map((turn) => ({
        id: turn.id,
        start: virtualizer.measurementsCache[turn.blockIndex]?.start ?? 0,
      }));
      const atEnd =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= BOTTOM_EPSILON_PX;
      setReadTurnId(
        activeTurnId(starts, scroller.scrollTop - windowTop + scroller.clientHeight / 3, atEnd),
      );
    });
  }
  useEffect(() => {
    scheduleTurnRead();
  }, [turns, totalSize]);
  useEffect(() => () => cancelAnimationFrame(turnReadFrameRef.current), []);

  function noteGesture(deltaY: number): void {
    const scroller = transcriptRef.current;
    const remaining = scroller
      ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
      : 0;
    if (!transcriptGestureClaimsView(deltaY, remaining)) return;
    abandonReveal();
    cancelHandBack();
    scrolledAwayRef.current = true;
    releaseSelectionClaim();
    if (deltaY < 0) {
      gestureAtRef.current = performance.now();
      gestureLandingRef.current = {
        scrollTop: scroller?.scrollTop ?? 0,
        remaining,
      };
      window.clearTimeout(gestureReleaseTimerRef.current);
      gestureReleaseTimerRef.current = window.setTimeout(() => {
        gestureReleaseTimerRef.current = 0;
        updateScrollFollowing(true);
      }, GESTURE_WINDOW_MS);
    }
  }

  function updateScrollFollowing(gestureWindowEnded = false): void {
    const transcript = transcriptRef.current;
    if (!transcript) return;
    if (selfScrollingRef.current || handingBackRef.current) return;
    const readingWidth = transcriptReadingWidth(transcript);
    if (stableViewportRef.current && stableViewportRef.current.width !== readingWidth) return;
    const windowEnded = gestureWindowEnded === true;
    const landing = gestureLandingRef.current;
    if (windowEnded) gestureLandingRef.current = null;
    const heldAtBottom =
      windowEnded &&
      landing !== null &&
      landing.remaining <= BOTTOM_EPSILON_PX &&
      Math.abs(transcript.scrollTop - landing.scrollTop) <= BOTTOM_EPSILON_PX;
    const decision = heldAtBottom
      ? { reading: false, following: true }
      : transcriptFollowDecision({
          scrollHeight: transcript.scrollHeight,
          scrollTop: transcript.scrollTop,
          clientHeight: transcript.clientHeight,
          reading: scrolledAwayRef.current,
          gestureAgeMs: windowEnded
            ? GESTURE_WINDOW_MS
            : performance.now() - gestureAtRef.current,
        });
    scrolledAwayRef.current = decision.reading || selectionHoldRef.current.held;
    followingRef.current = decision.following;
    setFollowing(decision.following);
    rememberViewport();

    if (!decision.following) return;
    window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => {
      const scroller = transcriptRef.current;
      if (!scroller || !followingRef.current || scrolledAwayRef.current) return;
      const remaining =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if (remaining <= BOTTOM_EPSILON_PX) return;
      selfScrollingRef.current = true;
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
      requestAnimationFrame(() => {
        selfScrollingRef.current = false;
      });
    }, 120);
  }

  useEffect(() => {
    if (answeredSendRef.current === sentRequestToken) return;
    answeredSendRef.current = sentRequestToken;
    const focused = document.activeElement;
    if (
      !sentRequestTakesView({
        selectionHeld: selectionHoldRef.current.held,
        composerFocused: focused instanceof Element && focused.closest(".composer") !== null,
      })
    )
      return;
    scrollToLatest();
  }, [sentRequestToken]);

  function releaseSelectionClaim(): void {
    const hold = selectionHoldRef.current;
    if (hold.claimedView) selectionHoldRef.current = { ...hold, claimedView: false };
    resumePendingRef.current = false;
  }

  const scrollToLatestRef = useRef(scrollToLatest);
  useLayoutEffect(() => {
    scrollToLatestRef.current = scrollToLatest;
  });
  useEffect(() => {
    const selectionChanged = (): void => {
      const active = transcriptSelectionActive(document.getSelection(), transcriptRef.current);
      const was = selectionHoldRef.current;
      const step = transcriptSelectionHoldStep(was, {
        active,
        following: resumePendingRef.current || (followingRef.current && !scrolledAwayRef.current),
      });
      selectionHoldRef.current = step.hold;
      if (step.hold.held) scrolledAwayRef.current = true;
      if (step.hold.held && !was.held && transcriptRef.current) {
        lastScrollTopRef.current = transcriptRef.current.scrollTop;
        readAnchorRef.current = currentViewportAnchor(transcriptRef.current, 0);
      }
      if (step.hold.held) resumePendingRef.current = false;
      if (step.resume) {
        if (pointerDownRef.current) resumePendingRef.current = true;
        else scrollToLatestRef.current();
      }
    };
    const pressed = (): void => {
      pointerDownRef.current = true;
    };
    const released = (): void => {
      pointerDownRef.current = false;
      if (!resumePendingRef.current) return;
      window.clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = window.setTimeout(() => {
        if (!resumePendingRef.current) return;
        resumePendingRef.current = false;
        if (!selectionHoldRef.current.held) scrollToLatestRef.current();
      }, 0);
    };
    document.addEventListener("selectionchange", selectionChanged);
    window.addEventListener("pointerdown", pressed, true);
    window.addEventListener("pointerup", released, true);
    window.addEventListener("pointercancel", released, true);
    window.addEventListener("blur", released);
    return () => {
      document.removeEventListener("selectionchange", selectionChanged);
      window.removeEventListener("pointerdown", pressed, true);
      window.removeEventListener("pointerup", released, true);
      window.removeEventListener("pointercancel", released, true);
      window.removeEventListener("blur", released);
      window.clearTimeout(resumeTimerRef.current);
    };
  }, []);
  useEffect(() => {
    if (!selectionHoldRef.current.held) return;
    const frame = requestAnimationFrame(() => updateScrollFollowing());
    return () => cancelAnimationFrame(frame);
  }, [rows, totalSize]);

  function settleToBottom(): void {
    cancelResizeRestore();
    cancelHandBack();
    if (rows.length === 0) return;
    const session = sessionRef.current;
    handingBackRef.current = true;
    virtualizer.scrollToIndex(rows.length - 1, { align: "end" });
    const initialScroller = transcriptRef.current;
    if (initialScroller) {
      initialScroller.scrollTop = initialScroller.scrollHeight - initialScroller.clientHeight;
    }
    let attempts = 0;
    let stableFrames = 0;
    let previous: { total: number; height: number; scrollHeight: number } | null = null;
    const settle = (): void => {
      latestFrameRef.current = 0;
      const scroller = transcriptRef.current;
      attempts += 1;
      if (
        !scroller ||
        sessionRef.current !== session ||
        !followingRef.current ||
        scrolledAwayRef.current ||
        attempts > LATEST_SETTLE_MAX_FRAMES
      ) {
        finish();
        return;
      }
      const wanted = scroller.scrollHeight - scroller.clientHeight;
      scroller.scrollTop = wanted;
      const geometry = {
        total: virtualizer.getTotalSize(),
        height: scroller.clientHeight,
        scrollHeight: scroller.scrollHeight,
      };
      const unchangedGeometry =
        previous !== null &&
        Math.abs(geometry.total - previous.total) <= 1 &&
        geometry.height === previous.height &&
        geometry.scrollHeight === previous.scrollHeight;
      previous = geometry;
      const sizes = new Map(
        virtualizer.getVirtualItems().map((item) => [item.index, item.size]),
      );
      let measuring = false;
      for (const slot of scroller.querySelectorAll<HTMLElement>(".transcript-slot")) {
        const recorded = sizes.get(Number(slot.dataset.index));
        if (recorded === undefined) continue;
        if (Math.abs(recorded - slot.offsetHeight) > 1) {
          measuring = true;
          break;
        }
      }
      const landed =
        Math.abs(scroller.scrollTop - wanted) <= 0.5 &&
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= BOTTOM_EPSILON_PX;
      stableFrames = landed && unchangedGeometry && !measuring ? stableFrames + 1 : 0;
      if (stableFrames >= RESTORE_STABLE_FRAMES) {
        finish();
        return;
      }
      latestFrameRef.current = requestAnimationFrame(settle);
    };
    const finish = (): void => {
      handingBackRef.current = false;
      if (sessionRef.current !== session) return;
      updateScrollFollowing();
      if (followingRef.current && !scrolledAwayRef.current) readingPositionRef.current = null;
    };
    latestFrameRef.current = requestAnimationFrame(settle);
  }

  function scrollToLatest(): void {
    abandonReveal();
    resumePendingRef.current = false;
    selectionHoldRef.current = NO_SELECTION_HOLD;
    const selection = document.getSelection();
    if (transcriptSelectionActive(selection, transcriptRef.current)) selection?.removeAllRanges();
    earlierRequestSessionRef.current = null;
    pendingPrependRef.current = null;
    pendingReadingRef.current = null;
    pendingLatestRef.current = null;
    followingRef.current = true;
    setFollowing(true);
    scrolledAwayRef.current = false;
    readingPositionRef.current = null;
    gestureAtRef.current = 0;
    gestureLandingRef.current = null;
    window.clearTimeout(gestureReleaseTimerRef.current);
    gestureReleaseTimerRef.current = 0;
    settleToBottom();
  }

  if (
    items.length === 0 &&
    !compacting &&
    !rows.some((row) => row.kind === "progress")
  ) {
    const starting = toolViewMode === "reader" && !loadingPage && !pageLoadError;
    return (
      <div className={starting ? "empty-conversation empty-conversation--start" : "empty-conversation"}>
        <span className="empty-conversation__mark">
          {starting && assistantKind ? <AgentMark agentKind={assistantKind} size={40} /> : <ThemisMark />}
        </span>
        <h2>{starting && assistantName ? assistantName : t("무엇부터 할까요?")}</h2>
        <p className="empty-conversation__agent">
          {assistantName ? t`${assistantName}에게 맡길 일을 적으세요.` : t("맡길 일을 적으세요.")}
        </p>
        {loadingPage && <p role="status">{t("최근 대화 불러오는 중…")}</p>}
        {pageLoadError && (
          <p role="alert">
            {pageLoadError}{" "}
            {onRetryPage && (
              <button type="button" className="button-secondary" onClick={onRetryPage}>
                {t("다시 불러오기")}
              </button>
            )}
          </p>
        )}
        {onPickExample && (
          <div className="empty-conversation__examples">
            <span>{t("이렇게 시작해 보세요")}</span>
            <ul>
              {exampleRequests().map((example) => (
                <li key={example}>
                  <button type="button" onClick={() => onPickExample(example)}>
                    {example}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {emptyStateMeta && (
          <div className="empty-conversation__meta">
            <dl>
              <div>
                <dt>{t("작업 폴더")}</dt>
                <dd title={emptyStateMeta.workspace}>
                  {directoryName(emptyStateMeta.workspace)}
                </dd>
              </div>
              {(emptyStateMeta.modelDisplay || emptyStateMeta.modelPending) && (
                <div>
                  <dt>{t("모델")}</dt>
                  <dd>{emptyStateMeta.modelDisplay ?? t("확인 중…")}</dd>
                </div>
              )}
            </dl>
            {emptyStateMeta.recentWorkspaces.length > 1 && (
              <div className="empty-conversation__workspaces">
                {emptyStateMeta.recentWorkspaces
                  .filter((workspace) => workspace !== emptyStateMeta.workspace)
                  .slice(0, 4)
                  .map((workspace) => (
                    <button
                      type="button"
                      key={workspace}
                      title={workspace}
                      onClick={() => emptyStateMeta.onWorkspaceChange?.(workspace)}
                    >
                      <FolderGit2 size={12} />
                      {directoryName(workspace)}
                    </button>
                  ))}
              </div>
            )}
            <ul className="empty-conversation__hints">
              <li>
                <kbd>⌘K</kbd>
                <span>{t("모든 세션과 메시지 검색")}</span>
              </li>
              <li>
                <kbd>⌘F</kbd>
                <span>{t("이 대화에서 찾기")}</span>
              </li>
              {emptyStateMeta.commandExamples && (
                <li>
                  <kbd>/</kbd>
                  <span>{t`명령어 (예: ${emptyStateMeta.commandExamples})`}</span>
                </li>
              )}
            </ul>
          </div>
        )}
      </div>
    );
  }

  return (
    <AssistantNameContext.Provider value={assistantName ?? ""}>
    <AssistantAgentKindContext.Provider value={assistantKind ?? null}>
    <LightboxProvider resetKey={sessionId}>
    <div style={{ position: "relative", display: "flex", flex: 1, flexDirection: "column", minHeight: 0 }}>
      {loadingPage && items.length > 0 && (
        <div role="status" style={{ flex: "none", padding: "4px 12px", textAlign: "center" }}>
          {t("대화 페이지 불러오는 중…")}
        </div>
      )}
      {pageLoadError && items.length > 0 && (
        <div role="alert" style={{ flex: "none", padding: "4px 12px", textAlign: "center" }}>
          <span>{pageLoadError}</span>{" "}
          {onRetryPage && (
            <button type="button" className="button-secondary" onClick={onRetryPage}>
              {t("다시 불러오기")}
            </button>
          )}
        </div>
      )}
      {hasMoreBefore && atHistoryStart && !following && (
        <div className="transcript-load-earlier" style={{ flex: "none", padding: "6px 12px", textAlign: "center" }}>
          <button
            type="button"
            className="button-secondary"
            disabled={loadingEarlier}
            onClick={loadEarlier}
          >
            {loadingEarlier ? t("이전 대화 불러오는 중…") : loadEarlierError ? t("이전 대화 다시 불러오기") : t("이전 대화 불러오기")}
          </button>
          {loadEarlierError && <span role="alert" style={{ marginLeft: 8 }}>{loadEarlierError}</span>}
        </div>
      )}
      <div
        className="transcript"
        aria-live="polite"
        data-away={following ? undefined : "true"}
        ref={transcriptRef}
        onScroll={() => {
          const scrolled = transcriptRef.current;
          if (scrolled) {
            const own = transcriptScrollIsOwn(scrolled.scrollTop, ownScrollTopRef.current);
            if (own) ownScrollTopRef.current = null;
            if (
              !own &&
              !selfScrollingRef.current &&
              !handingBackRef.current &&
              transcriptScrollMovedUp(lastScrollTopRef.current, scrolled.scrollTop)
            )
              releaseSelectionClaim();
            lastScrollTopRef.current = scrolled.scrollTop;
          }
          updateScrollFollowing();
          if (
            !pendingReadingRef.current &&
            !pendingLatestRef.current &&
            !selfScrollingRef.current &&
            !handingBackRef.current &&
            restoreFrameRef.current === 0 &&
            scrolled
          ) {
            const away = !followingRef.current || scrolledAwayRef.current;
            const anchor = away
              ? stableViewportRef.current?.anchor ?? currentViewportAnchor(scrolled, 0)
              : null;
            readingPositionRef.current = anchor;
            if (away || selectionHoldRef.current.held) readAnchorRef.current = anchor;
            else readAnchorRef.current = null;
          }
          scheduleTurnRead();
          const scroller = transcriptRef.current;
          setAtHistoryStart(Boolean(scroller && scroller.scrollTop <= 24));
          if (scroller && gestureLandingRef.current && !followingRef.current && scroller.scrollTop <= 24 && hasMoreBefore && !loadingEarlier && !loadEarlierError)
            loadEarlier();
        }}
      onWheel={(event) => {
        cancelResizeRestore();
        noteGesture(event.deltaY);
      }}
      onTouchStart={(event) => {
        cancelResizeRestore();
        touchYRef.current = event.touches[0]?.clientY;
      }}
      onTouchMove={(event) => {
        cancelResizeRestore();
        const currentY = event.touches[0]?.clientY;
        const previousY = touchYRef.current;
        touchYRef.current = currentY;
        if (currentY === undefined || previousY === undefined) return;
        noteGesture(previousY - currentY);
      }}
      onTouchEnd={() => {
        touchYRef.current = undefined;
      }}
    >
      <div className="transcript-column">
        <div
          className="transcript-window"
          style={{ height: `${totalSize}px` }}
        >
          {virtualItems.map((virtualRow) => {
            const block = rows[virtualRow.index];
            if (!block) return null;
            return (
              <div
                className="transcript-slot"
                data-index={virtualRow.index}
                data-last={virtualRow.index === rows.length - 1 ? "true" : undefined}
                data-turn-start={turnStarts.has(block.id) ? "true" : undefined}
                key={virtualRow.key}
                ref={measureInCommit}
                style={{ transform: `translateY(${virtualRow.start}px)` }}
              >
                {block.kind === "progress" ? (
                  <GajaeProgressRow
                    kind={block.work.kind}
                    label={block.work.label}
                    clock={block.clock}
                    activityAt={block.activityAt}
                    queuedMessage={block.queuedMessage}
                    retry={turnRetrying ? retry : undefined}
                    onControlRetry={onControlRetry}
                    retryNow={retryNow}
                    approval={block.approval}
                    onResolve={onResolveTool}
                    onRetry={onRetryLastRequest ? retryProgress : undefined}
                  />
                ) : block.kind === "item" ? (
                  <div className="transcript-entry" id={`transcript-${encodeURIComponent(block.item.id)}`}>
                    <TranscriptItemView item={block.item} newestReply={block.item.id === newestReply} thoughtsExpanded={effectiveThoughtsExpanded} readerThoughts={toolViewMode === "reader"} skillArgsView={SKILL_ARGS_VIEW[toolViewMode]} onToggleThoughtsExpanded={onToggleThoughtsExpanded} onResolveTool={onResolveTool} onAnswerQuestion={onAnswerQuestion} onReadArtifact={onReadArtifact} autoDenyHint={autoDenyHint} onRetryLastRequest={onRetryLastRequest} onRevealInspector={onRevealInspector} onStopTool={onStopTool} />
                  </div>
                ) : block.kind === "fold" ? (
                  <TurnFoldRow fold={block.fold} open={block.open} onToggle={setFoldOpen} />
                ) : block.kind === "tools" ? (
                  <ToolRunBlockView items={block.items} toolViewMode={toolViewMode} thoughtsExpanded={effectiveThoughtsExpanded} onToggleThoughtsExpanded={onToggleThoughtsExpanded} onResolveTool={onResolveTool} onReadArtifact={onReadArtifact} autoDenyHint={autoDenyHint} onRevealInspector={onRevealInspector} onStopTool={onStopTool} />
                ) : (
                  <MessageDeliveryRow
                    attempt={block.attempt}
                    onRetry={onRetryDelivery}
                    onDismiss={onDismissDelivery}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
      </div>
      <button
        className="scroll-to-latest"
        type="button"
        data-active={!following}
        inert={following}
        aria-label={t("최신 내용으로")}
        title={t("최신 내용으로")}
        onClick={(event) => {
          onReturnToLatest?.();
          scrollToLatest();
          const scroller = transcriptRef.current;
          if (scroller && document.activeElement === event.currentTarget) {
            scroller.tabIndex = -1;
            scroller.addEventListener("blur", () => scroller.removeAttribute("tabindex"), { once: true });
            scroller.focus({ preventScroll: true });
          }
        }}
      >
        <ArrowDown size={16} aria-hidden="true" />
      </button>
      <TranscriptRail turns={railMarks} activeId={readTurnId} onJump={jumpToTurn} />
    </div>
    </LightboxProvider>
    </AssistantAgentKindContext.Provider>
    </AssistantNameContext.Provider>
  );
}

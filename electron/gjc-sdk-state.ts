import type { FSWatcher } from "node:fs";
import type { AgentSession, AgentCommand, AgentConfigOption, AgentConfigOptionValue, MessageDelivery, PlanActivity, QuestionActivity, ToolActivity, TranscriptItem, SessionProgress } from "../shared/agent-contract.js";
import { ImageDataUrlCache } from "./image-data-cache.js";
import type { GjcSdkCli, SdkSessionRow } from "./gjc-sdk-cli.js";
import type { PendingPermission, TodoSnapshotState, historySessionSummary } from "./gjc-sdk-foundation.js";
import { WorkspaceFileLister } from "./workspace-files.js";

export abstract class GjcSdkState {
  protected modelPresetThinking?: string;
  protected readonly sessions = new Map<string, AgentSession>();
  protected readonly sessionCwds = new Map<string, string>();
  protected readonly workspaceFiles = new WorkspaceFileLister();
  protected readonly attachedSessions = new Set<string>();
  protected watchedTranscripts: Set<string> | undefined;
  protected readonly detachTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  protected readonly transcripts = new Map<string, TranscriptItem[]>();
  protected readonly toolRowIndices = new Map<string, Map<string, number>>();
  protected readonly dirtyTranscriptRows = new Map<string, Set<string>>();
  protected readonly desktopTranscriptBaselines = new Map<string, TranscriptItem[]>();
  protected readonly messageKeys = new Map<string, Map<string, string>>();
  protected readonly activeAssistantMessages = new Map<string, string>();
  protected readonly activeThoughts = new Map<string, string>();
  protected readonly activePromptSessions = new Set<string>();
  protected readonly activePromptAdmissions = new Map<string, symbol>();
  protected readonly cancellationWatermarks = new Map<string, number>();
  protected readonly cancellingSessions = new Set<string>();
  protected readonly cancellationPromises = new Map<string, Promise<void>>();
  protected readonly flushingSessions = new Set<string>();
  protected readonly pendingSteers = new Map<string, Promise<MessageDelivery>>();
  protected readonly suppressedUserMessageKeys = new Map<string, Set<string>>();
  protected readonly echoedPromptTexts = new Map<string, string[]>();
  protected readonly locallyAbortedSessions = new Set<string>();
  protected readonly compactingSessions = new Set<string>();
  protected readonly compactionRecordBaseline = new Map<string, number>();
  protected readonly compactionRecordWatermark = new Map<string, number>();
  protected readonly compactionStartedAt = new Map<string, number>();
  protected readonly liveRunningSessions = new Set<string>();
  protected readonly liveRunningDigests = new Map<string, number>();
  protected readonly liveEvidenceAt = new Map<string, number>();
  protected readonly transcriptRunningSessions = new Set<string>();
  protected readonly workingPhaseSessions = new Set<string>();
  protected readonly runtimeIdleSessions = new Set<string>();
  protected readonly pendingAsyncWorkSessions = new Map<string, string[]>();
  protected readonly completionDeferredSessions = new Set<string>();
  protected readonly asyncJobReconciliations = new Map<
    string,
    {
      checkedAt: number;
      deadJobIds: Set<string>;
      checkedJobIds: Set<string>;
      querySucceeded: boolean;
    }
  >();
  protected readonly runRevisions = new Map<string, number>();
  protected readonly transcriptEpoch = new Map<string, number>();
  protected readonly idleTranscriptBaselines = new Map<
    string,
    { revision: number; size: number }
  >();
  protected readonly discoveredRunStates = new Map<
    string,
    { size: number; status: AgentSession["status"]; runningJobIds?: string[] }
  >();
  protected forkRecoveryIntervalMs = 250;
  protected readonly sessionCommands = new Map<string, AgentCommand[]>();
  protected readonly publishedCommandKeys = new Map<string, string>();
  protected readonly commandRefreshTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  protected readonly commandRefreshAttempts = new Map<string, number>();
  protected readonly commandRefreshes = new Map<string, Promise<void>>();
  protected readonly sessionContextRefreshes = new Map<string, Promise<void>>();
  protected readonly sessionContextRefreshedAt = new Map<string, number>();
  protected readonly todoPollTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  protected readonly todoPollAttempts = new Map<string, number>();
  protected readonly sessionAdvertisedCommands = new Map<string, AgentCommand[]>();
  protected readonly sessionDiscoveredCommands = new Map<string, AgentCommand[]>();
  protected readonly sessionSdkOperations = new Map<string, Set<string>>();
  protected readonly sessionConfig = new Map<string, AgentConfigOption[]>();
  protected readonly sessionPlans = new Map<string, PlanActivity>();
  protected readonly sessionQuestions = new Map<string, Map<string, QuestionActivity>>();
  protected readonly acceptedQuestions = new Set<string>();
  protected readonly observedQuestions = new Set<string>();
  protected readonly questionRefreshes = new Map<string, Promise<void>>();
  protected readonly questionAnswers = new Map<string, Promise<void>>();
  protected readonly sessionTodoSnapshots = new Map<string, TodoSnapshotState>();
  protected readonly sessionProgress = new Map<
    string,
    { progress: SessionProgress | undefined; readAt: number }
  >();
  protected readonly progressReads = new Map<string, Promise<void>>();
  protected readonly progressWatchedAt = new Map<string, number>();
  protected readonly progressTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  protected readonly todoReads = new Map<string, Promise<unknown[] | undefined>>();
  protected readonly terminalOnlySessions = new Set<string>();
  protected readonly modelProfiles = new Map<string, AgentConfigOptionValue[]>();
  protected readonly explicitSessionThinking = new Map<string, string>();
  protected readonly pendingPermissions = new Map<string, PendingPermission>();
  protected readonly artifactWrites = new Map<string, Promise<void>>();
  protected readonly artifactSessionIds = new Map<string, Set<string>>();
  protected readonly deletingSessions = new Set<string>();
  protected readonly deletionPromises = new Map<string, Promise<void>>();
  protected readonly sharedSessionFiles = new Map<string, string>();
  protected readonly sharedTranscriptReads = new Map<
    string,
    {
      device: number;
      inode: number;
      size: number;
      revision: string;
      envelopes: Record<string, unknown>[];
      partial: string;
      bytesRead: number;
    }
  >();
  protected readonly sharedSessionWatchers = new Map<string, FSWatcher>();
  protected readonly sharedSessionRefreshTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  protected readonly imageDataUrls = new ImageDataUrlCache();
  protected readonly attachAttempts = new Map<string, number>();
  protected readonly contextUsageQueries = new Map<string, Promise<void>>();
  protected readonly contextUsageObservedAt = new Map<string, number>();
  protected cli?: GjcSdkCli;
  protected startup?: Promise<void>;
  protected disposed = false;
  protected nextLocalId = 1;
  protected generation = 0;
  protected recovery?: Promise<void>;
  protected readonly permissionModeApplied = new Set<string>();
  protected readonly tailReads = new Map<string, Promise<void>>();
  protected readonly tailControllers = new Map<string, AbortController>();
  protected readonly tailCheckpoints = new Map<
    string,
    { cursor: string; afterTranscriptId: string }
  >();
  protected readonly tailEventPositions = new Map<
    string,
    { generation: number; seq: number }
  >();
  protected readonly windowHostedSessions = new Set<string>();
  protected readonly toolObservers = new Map<string, AbortController>();
  protected readonly toolSnapshots = new Map<string, Map<string, ToolActivity>>();

  protected discoveryInFlight: Promise<AgentSession[]> | undefined;
  protected startupSessionRows: SdkSessionRow[] | undefined;
  protected cachedBrokerRows: SdkSessionRow[] | undefined;
  protected cachedBrokerRevision: string | undefined;
  protected lastDiscovered: AgentSession[] = [];
  protected lastLiveFingerprint: string | undefined;
  protected readonly discoveredLiveSessions = new Set<string>();

  protected readonly routeProbes = new Map<string, { at: number; reachable: boolean }>();

  protected readonly runStateWatchers = new Map<string, FSWatcher>();
  protected readonly runStateTimers = new Map<string, NodeJS.Timeout>();

  protected readonly sessionParents = new Map<string, string | null>();
  protected readonly historySummaryCache = new Map<
    string,
    {
      mtimeMs: number;
      size: number;
      summary: NonNullable<ReturnType<typeof historySessionSummary>>;
      parentId?: string;
    }
  >();

  protected readonly transcriptAttachments = new Map<string, Promise<void>>();
}

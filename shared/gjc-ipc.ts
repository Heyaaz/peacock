/**
 * The endpoint of the loopback event stream.
 *
 * `port` and `token` are where it listens and the per-process secret that reaches it;
 * `seq` is the event sequence the renderer must read from, so an event published while
 * its window was still loading is replayed by the stream instead of being lost.
 */
export interface GjcEventStreamDescriptor {
  port: number;
  token: string;
  seq: number;
}

export const GJC_IPC = {
  getConnection: "agent-control:gjc:get-connection",
  listSessions: "agent-control:gjc:list-sessions",
  createSession: "agent-control:gjc:create-session",
  handoffSession: "agent-control:gjc:handoff-session",
  forkSession: "agent-control:gjc:fork-session",
  resumeSession: "agent-control:gjc:resume-session",
  listHistorySessions: "agent-control:gjc:list-history-sessions",
  openHistorySession: "agent-control:gjc:open-history-session",
  renameSession: "agent-control:gjc:rename-session",
  confirmSessionRemoval: "agent-control:gjc:confirm-session-removal",
  deleteSession: "agent-control:gjc:delete-session",
  hideSession: "agent-control:gjc:hide-session",
  getTranscript: "agent-control:gjc:get-transcript",
  getTranscriptPage: "agent-control:gjc:get-transcript-page",
  getTranscriptChanges: "agent-control:gjc:get-transcript-changes",
  getTranscriptRevision: "agent-control:gjc:get-transcript-revision",
  watchTranscripts: "agent-control:gjc:watch-transcripts",
  refreshSessionContext: "agent-control:gjc:refresh-session-context",
  setSessionConfig: "agent-control:gjc:set-session-config",
  cycleThinking: "agent-control:gjc:cycle-thinking",
  askSideQuestion: "agent-control:gjc:ask-side-question",
  suggestNextInput: "agent-control:gjc:suggest-next-input",
  controlRetry: "agent-control:gjc:control-retry",
  compactSession: "agent-control:gjc:compact-session",
  getContextBreakdown: "agent-control:gjc:get-context-breakdown",
  cancelSubagent: "agent-control:gjc:cancel-subagent",
  steerSubagent: "agent-control:gjc:steer-subagent",
  getSubagentMessages: "agent-control:gjc:get-subagent-messages",
  promoteQueuedMessage: "agent-control:gjc:promote-queued-message",
  removeQueuedMessage: "agent-control:gjc:remove-queued-message",
  setRuntimeMode: "agent-control:gjc:set-runtime-mode",
  getSessionStats: "agent-control:gjc:get-session-stats",
  exportSessionHtml: "agent-control:gjc:export-session-html",
  getSessionTree: "agent-control:gjc:get-session-tree",
  navigateSessionTree: "agent-control:gjc:navigate-session-tree",
  abortUserShell: "agent-control:gjc:abort-user-shell",
  queueFollowUp: "agent-control:gjc:queue-follow-up",
  listQueuedMessages: "agent-control:gjc:list-queued-messages",
  flushQueuedNow: "agent-control:gjc:flush-queued-now",
  steerSession: "agent-control:gjc:steer-session",
  sendMessage: "agent-control:gjc:send-message",
  cancelRun: "agent-control:gjc:cancel-run",
  resolveToolCall: "agent-control:gjc:resolve-tool-call",
  answerQuestion: "agent-control:gjc:answer-question",
  listPendingQuestions: "agent-control:gjc:list-pending-questions",
  markSessionRead: "agent-control:gjc:mark-session-read",
  getDiff: "agent-control:gjc:get-diff",
  readArtifact: "agent-control:gjc:read-artifact",
  previewFile: "agent-control:gjc:preview-file",
  listWorkspaceFiles: "agent-control:gjc:list-workspace-files",
  attachWorkspaceFiles: "agent-control:gjc:attach-workspace-files",
  getGoal: "agent-control:gjc:get-goal",
  operateGoal: "agent-control:gjc:operate-goal",
  endWorkflow: "agent-control:gjc:end-workflow",
  listSubagents: "agent-control:gjc:list-subagents",
  refreshRuntimeState: "agent-control:gjc:refresh-runtime-state",
  reconnect: "agent-control:gjc:reconnect",
  getGitStatus: "agent-control:gjc:get-git-status",
  stageFiles: "agent-control:gjc:stage-files",
  unstageFiles: "agent-control:gjc:unstage-files",
  commitChanges: "agent-control:gjc:commit-changes",
  pushChanges: "agent-control:gjc:push-changes",
  /** Whether a session's branch has an open pull request, and where a new one would go. */
  findPullRequest: "agent-control:gjc:find-pull-request",
  /** Opens the pull request of a session's pushed branch, after the person confirms. */
  createPullRequest: "agent-control:gjc:create-pull-request",
  /**
   * Hands a window this process launched the endpoint of the event stream. The events
   * themselves travel over that stream, never over IPC.
   */
  eventStream: "agent-control:gjc:event-stream",
  // The name desktop events used to travel on. It stays in the channel set because the
  // shared unregister loop and the smoke harnesses iterate over this object and
  // special-case this entry.
  event: "agent-control:gjc:event",
} as const;

import type { AgentBackend } from "./agent-backend";
import type { HandoffResult, HandoffSessionInput } from "../../shared/provider-handoff";
import type {
  AgentEvent,
  AgentSession,
  BackendConnection,
  ChatMessage,
  CreateSessionInput,
  ForkSessionInput,
  MessageInput,
  ToolActivity,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
} from "./types";
import type {
  ArtifactContent,
  ContextBreakdown,
  DiffSnapshot,
  EffectiveRuntimeState,
  GeneratedFilePreview,
  GitStatusSnapshot,
  GoalOperation,
  GoalSnapshot,
  HistorySession,
  MessageDelivery,
  QueuedMessage,
  SessionTreeEntry,
  SessionUsageStats,
  SubagentMessage,
  SubagentSnapshot,
} from "../../shared/agent-contract";
import type {
  PullRequestInput,
  PullRequestQuery,
  PullRequestStatus,
} from "../../shared/pull-request";
import type { GithubPullSummary } from "../../shared/repo-ipc";
import { readmeSample, readmeStartSample } from "./mock-sample-readme";
import { transcriptDelivery } from "../../shared/transcript-item-equal";
import {
  selectTranscriptPage,
  transcriptSyncWindow,
} from "../../shared/transcript-page";

const mockModelOptions = [
  {
    value: "GOAT",
    name: "GOAT",
    group: "Custom profiles",
    description: "From ~/.gjc/agent/models.yml",
  },
  { value: "codex-eco", name: "Codex Eco", group: "Built-in profiles" },
  { value: "codex-medium", name: "Codex Medium", group: "Built-in profiles" },
  { value: "codex-pro", name: "Codex Pro", group: "Built-in profiles" },
  ...[
    ["openai-codex", "gpt-6.1", "GPT-6.1"],
    ["openai-codex", "gpt-6.1-mini", "GPT-6.1 mini"],
    ["google", "gemini-3-pro", "Gemini 3 Pro"],
    ["google", "gemini-3-flash", "Gemini 3 Flash"],
    ["xai", "grok-4.7", "Grok 4.7"],
    ["moonshot", "kimi-k3", "Kimi K3"],
  ].map(([provider, id, name]) => ({
    value: `${provider}/${id}`,
    name: name!,
    group: provider!,
    kind: "model" as const,
  })),
];

const sessions: AgentSession[] = [
  {
    id: "agent-control",
    title: "Peacock UI",
    subtitle: "React shell and backend boundary",
    workspace: "/tmp",
    runtime: "gjc",
    agentKind: "gjc",
    status: "idle",
    updatedAt: "now",
    pinned: true,
    unread: false,
    accent: "#ff8a34",
    ownership: "gajae",
    attachment: "attached",
    worktree: {
      sourceWorkspace: "/tmp",
      path: "/tmp",
      branch: "main",
      managed: true,
    },
    runtimeState: {
      permissionHandling: "prompt",
      mcpServers: ["filesystem"],
      skills: ["deep-interview"],
      rules: [],
      tools: ["shell"],
      refreshedAt: "now",
    },
    usagePercent: 22.2,
    modelDisplay: "GPT-5.6 Sol",
  },
  {
    id: "hermes-mobile",
    title: "Hermes mobile gateway",
    subtitle: "Remote event bridge design",
    workspace: "/tmp/hermes-mobile",
    runtime: "hermes",
    status: "waiting",
    updatedAt: "8m",
    pinned: true,
    unread: true,
    accent: "#83d9c8",
    ownership: "external",
    attachment: "attachable",
  },
  {
    id: "m1-box",
    title: "M1 Air box health",
    subtitle: "Docker and external SSD checks",
    workspace: "/tmp/m1-box",
    runtime: "hermes",
    status: "idle",
    updatedAt: "42m",
    pinned: false,
    unread: false,
    accent: "#f0aa72",
    ownership: "available",
    attachment: "terminal-only",
  },
  {
    id: "codex-router",
    title: "Codex router cleanup",
    subtitle: "Provider session investigation",
    workspace: "/tmp/codex-router",
    runtime: "gjc",
    agentKind: "gjc",
    status: "running",
    updatedAt: "2h",
    pinned: false,
    unread: false,
    accent: "#70b8f7",
    ownership: "gajae",
    attachment: "attached",
  },
];

const transcripts: Record<string, TranscriptItem[]> = {
  "agent-control": [
    {
      id: "message-1",
      kind: "message",
      sessionId: "agent-control",
      role: "user",
      content:
        "Grok Bot처럼 에이전트 상태와 작업 내역을 한 화면에서 관리할 수 있게 만들어줘.",
      createdAt: "10:42",
    },
    {
      id: "message-2",
      kind: "message",
      sessionId: "agent-control",
      role: "assistant",
      content:
        "### Runtime boundary\n\n별도 프로젝트에 런타임 중립 인터페이스를 두고 UI를 구성했습니다.\n\n| Runtime | Transport |\n| --- | --- |\n| GJC | SDK session CLI |\n| Hermes | Gateway |",
      createdAt: "10:43",
    },
    {
      id: "thought-1",
      kind: "thought",
      sessionId: "agent-control",
      content:
        "Planning the runtime-neutral bridge and desktop verification path.",
      createdAt: "10:43",
      streaming: false,
    },
    {
      id: "plan-1",
      kind: "plan",
      sessionId: "agent-control",
      entries: [
        { content: "Define the backend contract", status: "completed" },
        { content: "Connect GJC over the SDK session CLI", status: "completed" },
        { content: "Verify the desktop shell", status: "in_progress" },
      ],
      createdAt: "10:44",
    },
    {
      id: "tool-1",
      kind: "tool",
      sessionId: "agent-control",
      name: "Write files",
      description: "Created the initial React workspace",
      command: "npm create vite@latest agent-control -- --template react-ts",
      status: "completed",
      output: JSON.stringify({
        content: [
          {
            type: "text",
            text: Array.from(
              { length: 16 },
              (_, index) =>
                `build output row-${String(index + 1).padStart(2, "0")}`,
            ).join("\n"),
          },
        ],
      }),
      createdAt: "10:44",
    },
    {
      id: "notice-1",
      kind: "notice",
      sessionId: "agent-control",
      title: "Runtime boundary ready",
      content:
        "The UI no longer assumes Cursor, Sand, Hermes, or GJC-specific message types.",
      tone: "success",
      createdAt: "10:45",
    },
    {
      id: "tool-subagent-1",
      kind: "tool",
      sessionId: "agent-control",
      name: "task",
      description: "UI 검토",
      command: JSON.stringify({ role: "critic", description: "UI 검토" }),
      status: "completed",
      createdAt: "10:45",
    },
    {
      id: "tool-edit-1",
      kind: "tool",
      sessionId: "agent-control",
      name: "edit",
      description: "src/App.tsx 수정",
      targetPath: "src/App.tsx",
      diff: "@@ -10,6 +10,7 @@\n 10|  Command,\n+11|  GitFork,\n 12|  ListChecks,\n-13|  Legacy,\n",
      status: "completed",
      createdAt: "10:45",
    },
    {
      id: "tool-read-image-1",
      kind: "tool",
      sessionId: "agent-control",
      name: "read",
      description: "스크린샷 읽기",
      targetPath: "docs/shot.png",
      images: [
        {
          mimeType: "image/png",
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        },
      ],
      status: "completed",
      createdAt: "10:45",
    },
    {
      id: "tool-approval-1",
      kind: "tool",
      sessionId: "agent-control",
      name: "bash",
      description: "작업 트리 변경 확인",
      command: JSON.stringify({ command: "git status --short" }),
      status: "approval-required",
      createdAt: "10:46",
      permissionOptions: [
        { optionId: "allow_once", kind: "allow_once", name: "이번만 허용" },
        { optionId: "allow_always", kind: "allow_always", name: "항상 허용" },
        { optionId: "reject_once", kind: "reject_once", name: "이번만 거부" },
        { optionId: "reject_always", kind: "reject_always", name: "항상 거부" },
      ],
    },
  ],
  "hermes-mobile": [
    {
      id: "hermes-message-1",
      kind: "message",
      sessionId: "hermes-mobile",
      role: "assistant",
      content:
        "The mobile client can reuse the same event protocol. The M1 bridge keeps provider credentials and execution capabilities off the phone.",
      createdAt: "10:31",
    },
  ],
  "m1-box": [
    {
      id: "m1-message-1",
      kind: "message",
      sessionId: "m1-box",
      role: "assistant",
      content:
        "M1 Air is reachable over the private network. Docker health data will appear here after the bridge is connected.",
      createdAt: "09:58",
    },
    {
      id: "m1-message-2",
      kind: "message",
      sessionId: "m1-box",
      role: "user",
      content: "브리지가 폰에서 M1까지 어떻게 이어지는지 그림으로 보여줘.",
      createdAt: "10:02",
    },
    {
      id: "m1-message-3",
      kind: "message",
      sessionId: "m1-box",
      role: "assistant",
      content:
        "폰은 Tailscale 사설망으로만 브리지에 닿고, 인증 정보와 실행 권한은 M1에 남습니다.\n\n```mermaid\nflowchart LR\n  Phone[Phone] -->|Tailscale| Bridge[M1 bridge]\n  Bridge --> Peacock[Peacock app]\n  Peacock --> GJC[GJC session]\n```",
      createdAt: "10:03",
    },
  ],
  "codex-router": [
    {
      id: "router-message-1",
      kind: "message",
      sessionId: "codex-router",
      role: "user",
      content: "라우터가 provider 세션을 어떻게 고르는지 정리하고 중복 분기를 걷어내줘.",
      createdAt: "11:20",
    },
    {
      id: "router-message-2",
      kind: "message",
      sessionId: "codex-router",
      role: "assistant",
      content:
        "provider 선택 분기가 세 군데에 흩어져 있습니다. 먼저 `resolveProvider`로 한 곳에 모으겠습니다.",
      createdAt: "11:21",
    },
  ],
};

/**
 * What the mock serves: its rows, what they said, and the few strings its canned
 * replies use. The default is the Korean sample every smoke and test reads; the
 * README clips ask for an English one with `?sample=readme` (mock-sample-readme.ts).
 */
export interface MockSample {
  sessions: AgentSession[];
  transcripts: Record<string, TranscriptItem[]>;
  modelOptions: typeof mockModelOptions;
  /** The goal a session without one of its own shows. */
  goal: GoalSnapshot;
  /** Goals of single sessions, by id; a script moves them as it goes. */
  goals?: Record<string, GoalSnapshot>;
  /** Whether the new-session dialog may offer every agent, as the desktop app's does. */
  terminalSessions?: boolean;
  /** The folder a new session starts in; the connection names it. */
  workspace?: string;
  sideAnswer(question: string): string;
  suggestion: string;
  /** The canned reply to a message, one streamed chunk each. */
  reply: string[];
  ruleFollowUp(prefix: string): { description: string; output: string };
  diffFiles(sessionId: string): DiffSnapshot["files"];
  subagents(): SubagentSnapshot[];
  /** What an omp chat's context window holds, for a session that offers it. */
  contextBreakdown?(sessionId: string): ContextBreakdown | null;
  sessionStats?(sessionId: string): SessionUsageStats;
  sessionTree?(sessionId: string): SessionTreeEntry[];
  subagentMessages?(sessionId: string, subagentId: string): SubagentMessage[];
  /** A scripted run for one request, where the sample has a story to tell. */
  script?: MockScript;
}

export interface MockScript {
  /** Takes over a request; true when it did, so no canned reply follows. */
  send?(host: MockScriptHost, sessionId: string, text: string): boolean;
  /** Called once a question card is answered. */
  answer?(host: MockScriptHost, sessionId: string, gateId: string, summary: string): void;
}

/** What a script may do to the backend that runs it. */
export interface MockScriptHost {
  append(item: TranscriptItem): void;
  patchTool(sessionId: string, toolId: string, patch: Partial<ToolActivity>): void;
  /** Streams an assistant message in chunks, then calls `done`. */
  streamReply(sessionId: string, chunks: string[], done?: () => void): void;
  after(sessionId: string, delayMs: number, task: () => void): void;
  setStatus(sessionId: string, status: AgentSession["status"]): void;
  setGoal(sessionId: string, goal: GoalSnapshot): void;
  updateQuestion(question: TranscriptItem & { kind: "question" }): void;
}

const defaultSample: MockSample = {
  sessions,
  transcripts,
  modelOptions: mockModelOptions,
  goal: {
    enabled: true,
    mode: "active",
    objective: "Peacock 데스크톱 경험 완성",
    completed: 2,
    total: 4,
    tasks: [
      { content: "세션 목록과 사이드바 정리", status: "completed" },
      { content: "질문 카드 다듬기", status: "completed" },
      { content: "goal 목록 펼치기", status: "in_progress" },
      { content: "패키징 후 실제 앱 확인", status: "pending" },
    ],
  },
  sideAnswer(question) {
    return [
      `"${question}"에 대한 답입니다. 지금 세션의 맥락으로 답했고, 이 문답은 대화 기록에 남지 않습니다.`,
      "",
      "| 구분 | 상태 |",
      "| --- | --- |",
      "| 메인 대화 | 계속 진행 중 |",
      "| 사이드 챗 | 별도 패널 |",
      "",
      "- [x] 메인 세션은 멈추지 않음",
      "- [x] 대화 본문에 추가되지 않음",
      "- [ ] 필요하면 본문에 이어서 요청",
    ].join("\n");
  },
  suggestion: "방금 바꾼 부분에 테스트도 추가해줘",
  reply: [
    "확인했습니다. ",
    "이 화면은 공통 backend 이벤트만 사용하므로 ",
    "GJC와 Hermes Gateway를 같은 UI에 연결할 수 있습니다.",
  ],
  ruleFollowUp: () => ({
    description: "브랜치 상태 확인",
    output: "## main...origin/main\n M src/app/composer.tsx\n M src/app/side-chat.tsx",
  }),
  diffFiles(sessionId) {
    return [
      {
        id: `${sessionId}-diff-1`,
        path: "src/router/resolve-provider.ts",
        patch: [
          "--- a/src/router/resolve-provider.ts",
          "+++ b/src/router/resolve-provider.ts",
          "@@ -1,9 +1,12 @@",
          " import type { Provider } from \"./types\";",
          " ",
          "-export function pickProvider(name: string): Provider {",
          "-  if (name.startsWith(\"openai\")) return providers.openai;",
          "-  if (name.startsWith(\"google\")) return providers.google;",
          "-  return providers.default;",
          "+export function resolveProvider(name: string): Provider {",
          "+  const [family] = name.split(\"/\");",
          "+  const provider = providers[family] ?? providers.default;",
          "+  if (!provider.enabled) throw new Error(`Provider disabled: ${family}`);",
          "+  return provider;",
          " }",
          " ",
          " export const defaultProvider = providers.default;",
        ].join("\n") + "\n",
      },
      {
        id: `${sessionId}-diff-2`,
        path: "README.md",
        patch: "--- a/README.md\n+++ b/README.md\n@@\n+# Peacock\n",
      },
    ];
  },
  subagents: () => [
    {
      id: "mock-executor",
      label: "executor",
      status: "running",
      detail: "UI 구현 중",
    },
  ],
};

function sampleNamed(name: string | null | undefined): MockSample {
  if (name === "readme") return readmeSample;
  if (name === "readme-start") return readmeStartSample;
  return defaultSample;
}

function cloneGoal(goal: GoalSnapshot): GoalSnapshot {
  return {
    ...goal,
    ...(goal.tasks ? { tasks: goal.tasks.map((task) => ({ ...task })) } : {}),
  };
}

function cloneSession(session: AgentSession): AgentSession {
  return {
    ...session,
    worktree: session.worktree ? { ...session.worktree } : undefined,
    runtimeState: session.runtimeState
      ? {
          ...session.runtimeState,
          mcpServers: [...session.runtimeState.mcpServers],
          skills: [...session.runtimeState.skills],
          rules: [...session.runtimeState.rules],
          tools: [...session.runtimeState.tools],
        }
      : undefined,
  };
}

function cloneItem(item: TranscriptItem): TranscriptItem {
  if (item.kind === "plan")
    return { ...item, entries: item.entries.map((entry) => ({ ...entry })) };
  if (item.kind === "question")
    return { ...item, options: item.options.map((option) => ({ ...option })) };
  if (item.kind !== "message" || !item.images) return { ...item };
  return { ...item, images: item.images.map((image) => ({ ...image })) };
}

export class MockAgentBackend implements AgentBackend {
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly sample: MockSample;
  private readonly sessionStore: AgentSession[];
  private readonly queuedStore = new Map<string, QueuedMessage[]>();
  private readonly goalStore = new Map<string, GoalSnapshot>();
  private readonly transcriptStore: Map<string, TranscriptItem[]>;
  private readonly transcriptChangeBaselines = new Map<string, TranscriptItem[]>();
  private readonly timers = new Map<
    string,
    Set<ReturnType<typeof setTimeout>>
  >();
  private nextId = 100;
  private capabilitiesEmitted = new Set<string>();
  private readonly gitStores = new Map<string, GitStatusSnapshot>();
  private readonly pullRequests = new Map<string, GithubPullSummary>();

  /** `sample` picks what the mock serves: the default Korean one, or the README's English one. */
  constructor(sample?: string | null) {
    this.sample = sampleNamed(sample);
    this.sessionStore = this.sample.sessions.map(cloneSession);
    this.transcriptStore = new Map(
      Object.entries(this.sample.transcripts).map(([sessionId, items]) => [
        sessionId,
        items.map(cloneItem),
      ]),
    );
    for (const [sessionId, goal] of Object.entries(this.sample.goals ?? {}))
      this.goalStore.set(sessionId, cloneGoal(goal));
  }

  get terminalSessions(): boolean {
    return this.sample.terminalSessions === true;
  }

  /**
   * Pads the first session to `count` entries.
   *
   * Virtualization only shows up on a session big enough that mounting every row would
   * be obvious, and the canned transcripts are a handful of items. The smoke asks for
   * this explicitly through `?seedTranscript=`; nothing else calls it.
   */
  seedLargeTranscript(count: number): void {
    const sessionId = this.sessionStore[0]?.id;
    if (!sessionId) return;
    const items = this.transcriptStore.get(sessionId) ?? [];
    const createdAt = new Date().toISOString();
    const sentence =
      "이 줄은 읽기 컬럼의 폭에 따라 줄바꿈 위치가 달라지도록 충분히 길게 작성된 본문이며, 세션 정보 패널을 여닫을 때 다시 측정되어야 하는 대상입니다.";
    while (items.length < count) {
      const index = items.length;
      // Heights have to vary wildly, not just exceed one line. A real session measured
      // 61px to 1415px per block, and it is that spread against the fixed estimate that
      // makes the scroll height wrong enough to expose scroll-restore bugs. Uniform rows
      // sat close to the estimate and hid them.
      const bulk = (index % 7) * (index % 3);
      // Alternate messages with tool calls, the way a real turn does. Grouping collapses
      // consecutive tool calls into one block, so this produces the message/tool-run
      // alternation where per-card bottom margins made spacing jump between 20px and 40px.
      if (index % 3 === 1) {
        items.push(
          cloneItem({
            id: `seeded-${index}`,
            sessionId,
            kind: "tool",
            name: "bash",
            description: `샘프 명령 ${index}`,
            command: `echo ${index}`,
            status: "completed",
            createdAt,
          } as never),
        );
        continue;
      }
      items.push(
        cloneItem({
          id: `seeded-${index}`,
          sessionId,
          kind: "message",
          role: index % 2 === 0 ? "assistant" : "user",
          content: `${index} 번째 메시지입니다. ${sentence.repeat(1 + bulk)}`,
          createdAt,
        } as never),
      );
    }
    this.transcriptStore.set(sessionId, items);
  }

  async getConnection(): Promise<BackendConnection> {
    return {
      state: "connected",
      backend: "mock",
      // Every session and reply this backend serves is invented, so the label says so
      // rather than reading as a runtime that is genuinely attached.
      label: "샘플 데이터 (Mock)",
      detail: "UI 미리보기용 가짜 데이터입니다. 실제 GJC에 연결되지 않았습니다.",
      workspace: this.sample.workspace ?? "agent-control",
      modelPreset: "codex-medium",
    };
  }

  async listSessions(): Promise<AgentSession[]> {
    return this.sessionStore.map(cloneSession);
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    const id = `session-${this.nextId++}`;
    const session: AgentSession = {
      id,
      title: input.title?.trim() || "New Peacock session",
      subtitle:
        input.workspace.split("/").filter(Boolean).at(-1) || input.workspace,
      workspace: input.workspace,
      runtime: input.runtime,
      agentKind: input.agentKind ?? (input.runtime === "gjc" ? "gjc" : undefined),
      status: "idle",
      updatedAt: "now",
      pinned: false,
      unread: false,
      accent: input.runtime === "gjc" ? "#ff8a34" : "#83d9c8",
      ownership: "gajae",
      attachment: input.isolation === "worktree" ? "attached" : "attached",
      ...(input.isolation === "worktree"
        ? {
            worktree: {
              sourceWorkspace: input.workspace,
              path: `${input.workspace}/.gajae-worktrees/${input.worktreeBranch ?? id}`,
              branch: input.worktreeBranch ?? id,
              managed: true as const,
            },
          }
        : {}),
      ...(input.workLink ? { workLink: input.workLink } : {}),
      runtimeState: {
        permissionHandling: "prompt",
        mcpServers: [],
        skills: [],
        rules: [],
        tools: [],
        refreshedAt: "now",
      },
    };

    this.sessionStore.unshift(session);
    this.transcriptStore.set(id, []);
    this.gitStores.set(id, {
      workspace: input.workspace,
      branch: "main",
      ahead: 0,
      behind: 0,
      files: [
        { path: "README.md", index: " ", workingTree: "M" },
        { path: "src/App.tsx", index: " ", workingTree: "M" },
      ],
    });
    this.emit({ type: "session.created", session: cloneSession(session) });
    return cloneSession(session);
  }

  handoffSession(_input: HandoffSessionInput): Promise<HandoffResult> {
    return Promise.reject(
      new Error("Sample data cannot hand a session to another agent"),
    );
  }

  async forkSession(input: ForkSessionInput): Promise<AgentSession> {
    const source = this.sessionStore.find(
      (candidate) => candidate.id === input.sourceSessionId,
    );
    if (!source) throw new Error(`Unknown session: ${input.sourceSessionId}`);
    const session = await this.createSession({
      runtime: source.runtime,
      workspace: source.workspace,
      isolation: "workspace",
      title: input.title ?? `${source.title} (fork)`,
      ...(source.agentKind ? { agentKind: source.agentKind } : {}),
    });
    const parentNotice: TranscriptItem = {
      id: `notice-${this.nextId++}`,
      kind: "notice",
      sessionId: session.id,
      title: "Forked session",
      content: `Forked from ${source.id} (${source.title})`,
      tone: "neutral",
      createdAt: "now",
    };
    this.append(parentNotice);
    return session;
  }

  async listHistorySessions(): Promise<HistorySession[]> {
    return this.sessionStore.map((session) => ({
      id: session.id,
      title: session.title,
      workspace: session.workspace,
      updatedAt: session.updatedAt,
      messageCount: this.transcriptStore.get(session.id)?.length ?? 0,
      live: session.attachment === "attached",
    }));
  }

  async openHistorySession(sessionId: string): Promise<AgentSession> {
    return this.resumeSession(sessionId);
  }

  async resumeSession(sessionId: string): Promise<AgentSession> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    session.attachment = "attached";
    session.ownership = "gajae";
    if (session.status === "failed") session.status = "idle";
    session.updatedAt = "now";
    this.emit({ type: "session.updated", session: cloneSession(session) });
    return cloneSession(session);
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    const value = title.trim();
    if (!session || !value) throw new Error("Session and title are required");
    session.title = value;
    session.updatedAt = "now";
    this.emit({ type: "session.updated", session: cloneSession(session) });
  }

  // The mock has no host to ask; the desktop smoke drives removals without a dialog.
  async confirmSessionRemoval(_sessionId: string, _action: "delete" | "hide"): Promise<boolean> {
    return true;
  }

  async hideSession(sessionId: string): Promise<void> {
    await this.deleteSession(sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    const index = this.sessionStore.findIndex(
      (candidate) => candidate.id === sessionId,
    );
    if (index < 0) return;
    this.sessionStore.splice(index, 1);
    this.transcriptStore.delete(sessionId);
    this.transcriptChangeBaselines.delete(sessionId);
    this.clearTimers(sessionId);
    this.emit({ type: "session.deleted", sessionId });
  }

  async getTranscriptPage(sessionId: string, request?: TranscriptPageRequest): Promise<TranscriptPage> {
    return selectTranscriptPage(await this.getTranscript(sessionId), request);
  }

  async getTranscript(sessionId: string): Promise<TranscriptItem[]> {
    if (!this.capabilitiesEmitted.has(sessionId)) {
      this.capabilitiesEmitted.add(sessionId);
      queueMicrotask(() => {
        this.emit({
          type: "session.commands",
          sessionId,
          commands: [
            {
              name: "btw",
              description: "Ask a side question with the current session context without saving it to the transcript",
              hint: "<question>",
            },
            {
              name: "context",
              description: "Show active context token usage",
            },
            {
              name: "fast",
              description: "Toggle fast mode",
              hint: "[on|off]",
            },
            {
              name: "skill:deep-interview",
              description: "Clarify requirements before implementation",
              hint: "[request]",
            },
            {
              name: "skill:ralplan",
              description: "Build a consensus implementation plan",
              hint: "[request]",
            },
            {
              name: "skill:ultragoal",
              description: "Execute work against a durable goal",
              hint: "[request]",
            },
            {
              name: "skill:autoresearch",
              description: "Run a goal-directed research mission",
              hint: "[request]",
            },
          ],
        });
        this.emit({
          type: "session.config",
          sessionId,
          options: [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: "default",
              options: [
                { value: "default", name: "Default" },
                { value: "plan", name: "Plan" },
              ],
            },
            {
              id: "model",
              name: "Preset",
              category: "model",
              type: "select",
              currentValue: "codex-medium",
              options: this.sample.modelOptions,
            },
            {
              id: "thinking",
              name: "Thinking",
              category: "thought_level",
              type: "select",
              currentValue: "medium",
              options: [
                { value: "off", name: "off" },
                { value: "low", name: "low" },
                { value: "medium", name: "medium" },
                { value: "high", name: "high" },
                { value: "xhigh", name: "xhigh" },
              ],
            },
          ],
        });
      });
    }
    return (this.transcriptStore.get(sessionId) ?? []).map(cloneItem);
  }

  async getTranscriptChanges(sessionId: string): Promise<TranscriptChange> {
    const previous = this.transcriptChangeBaselines.get(sessionId);
    const items = await this.getTranscript(sessionId);
    const next = transcriptSyncWindow(items, previous);
    const change = transcriptDelivery(previous, next);
    this.transcriptChangeBaselines.set(sessionId, next.map(cloneItem));
    return change;
  }

  async askSideQuestion(sessionId: string, question: string): Promise<string> {
    if (!this.sessionStore.some((candidate) => candidate.id === sessionId))
      throw new Error(`Unknown session: ${sessionId}`);
    await new Promise((resolve) => setTimeout(resolve, 2800));
    const asked = question.split("\n").at(-1)?.replace(/^Follow-up question:\s*/u, "") ?? question;
    return this.sample.sideAnswer(asked);
  }

  async suggestNextInput(): Promise<string | null> {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return this.sample.suggestion;
  }

  async cycleThinking(sessionId: string): Promise<string | undefined> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    const levels = ["low", "medium", "high", "xhigh"];
    const current = session.thinking ?? "medium";
    const next =
      levels[(Math.max(0, levels.indexOf(current)) + 1) % levels.length]!;
    await this.setSessionConfig(sessionId, "thinking", next);
    return next;
  }

  async setSessionConfig(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    if (configId === "model") session.model = value;
    if (configId === "thinking") session.thinking = value;
    if (configId === "mode") session.mode = value;
    this.emit({ type: "session.updated", session: cloneSession(session) });
    this.emit({
      type: "session.config",
      sessionId,
      options: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: session.mode ?? "default",
          options: [
            { value: "default", name: "Default" },
            { value: "plan", name: "Plan" },
          ],
        },
        {
          id: "model",
          name: "Preset",
          category: "model",
          type: "select",
          currentValue: session.model ?? "codex-medium",
          options: this.sample.modelOptions,
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: session.thinking ?? "medium",
          options: [
            { value: "off", name: "off" },
            { value: "low", name: "low" },
            { value: "medium", name: "medium" },
            { value: "high", name: "high" },
            { value: "xhigh", name: "xhigh" },
          ],
        },
      ],
    });
  }

  async compactSession(sessionId: string): Promise<void> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    session.phase = "compacting";
    session.status = "running";
    this.emit({ type: "session.updated", session: cloneSession(session) });
    await new Promise((resolve) => setTimeout(resolve, 40));
    session.usagePercent = 8.4;
    session.usagePending = false;
    session.phase = undefined;
    session.status = "idle";
    this.emit({ type: "session.updated", session: cloneSession(session) });
  }

  async steerSession(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session || session.status !== "running")
      throw new Error("No active run to steer");
    const queue = this.queuedStore.get(sessionId) ?? [];
    queue.push({
      id: `steer:${queue.length + 1}`,
      text: input.text.replace(/^\/steer(?:\s+|$)/u, "").trim(),
      mode: "steer",
      label: "Steer",
    });
    this.queuedStore.set(sessionId, queue);
    return "steer";
  }

  async listQueuedMessages(sessionId: string): Promise<QueuedMessage[]> {
    return (this.queuedStore.get(sessionId) ?? []).map((entry) => ({
      ...entry,
    }));
  }

  async flushQueuedNow(sessionId: string): Promise<boolean> {
    const queued = this.queuedStore.get(sessionId) ?? [];
    if (queued.length === 0) return false;
    this.queuedStore.set(sessionId, []);
    await this.cancelRun(sessionId);
    for (const entry of queued) {
      this.append({
        id: `message-${this.nextId++}`,
        kind: "message",
        sessionId,
        role: "user",
        content: entry.text,
        createdAt: "now",
      });
    }
    return true;
  }

  async queueFollowUp(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session || session.status !== "running")
      throw new Error("No active run to queue behind");
    const queue = this.queuedStore.get(sessionId) ?? [];
    queue.push({
      id: `followUp:${queue.length + 1}`,
      text: input.text,
      mode: "followUp",
      label: "Queued",
    });
    this.queuedStore.set(sessionId, queue);
    return "prompt";
  }

  async sendMessage(sessionId: string, input: MessageInput): Promise<"prompt"> {
    const value = input.text.trim();
    if (!value && input.images.length === 0 && input.files.length === 0)
      return "prompt";

    if (value === "/fast on" || value === "/fast off") {
      const session = this.sessionStore.find(
        (candidate) => candidate.id === sessionId,
      );
      if (session) {
        session.serviceTier = value === "/fast on" ? "priority" : "default";
        session.updatedAt = "now";
        this.emit({ type: "session.updated", session: cloneSession(session) });
      }
    }

    const userMessage: ChatMessage = {
      id: `message-${this.nextId++}`,
      kind: "message",
      sessionId,
      role: "user",
      content: value,
      images: input.images.map((image) => ({ ...image })),
      ...(input.files.length
        ? {
            content: `${value}\n\n[Files: ${input.files.map((file) => `${file.name} (${file.size} bytes)`).join(", ")}]`,
          }
        : {}),
      createdAt: "now",
    };
    this.append(userMessage);
    this.updateStatus(sessionId, "running");
    if (value === "/retry-demo") {
      this.startRetryDemo(sessionId);
      return "prompt";
    }
    if (this.sample.script?.send?.(this.scriptHost(), sessionId, value))
      return "prompt";
    this.streamSampleAnswer(sessionId);
    return "prompt";
  }

  /** A model call that failed and waits to be sent again, as GJC reports it. */
  private startRetryDemo(sessionId: string): void {
    const session = this.sessionStore.find((candidate) => candidate.id === sessionId);
    if (!session) return;
    session.retry = {
      attempt: 1,
      maxAttempts: 3,
      retryAt: Date.now() + 20_000,
      error: "429 rate_limit_error: This request would exceed the rate limit for your organization.",
    };
    this.emit({ type: "session.updated", session: cloneSession(session) });
    this.schedule(sessionId, 20_000, () => this.endRetry(sessionId, true));
  }

  private endRetry(sessionId: string, resend: boolean): void {
    const session = this.sessionStore.find((candidate) => candidate.id === sessionId);
    if (!session?.retry) return;
    this.clearTimers(sessionId);
    delete session.retry;
    this.emit({ type: "session.updated", session: cloneSession(session) });
    if (resend) this.streamSampleAnswer(sessionId);
    else this.updateStatus(sessionId, "failed");
  }

  async controlRetry(sessionId: string, action: "now" | "abort"): Promise<void> {
    this.endRetry(sessionId, action === "now");
  }

  private streamSampleAnswer(sessionId: string): void {
    this.streamReply(sessionId, this.sample.reply);
  }

  /** Streams an assistant message in chunks and returns the session to idle, unread. */
  private streamReply(sessionId: string, chunks: string[], done?: () => void): void {
    const assistantMessage: ChatMessage = {
      id: `message-${this.nextId++}`,
      kind: "message",
      sessionId,
      role: "assistant",
      content: "",
      createdAt: "now",
      streaming: true,
    };

    this.schedule(sessionId, 360, () => this.append(assistantMessage));

    chunks.forEach((delta, index) => {
      this.schedule(sessionId, 650 + index * 420, () => {
        const transcript = this.transcriptStore.get(sessionId);
        const message = transcript?.find(
          (item) => item.id === assistantMessage.id,
        );
        if (message?.kind !== "message") return;
        message.content += delta;
        message.streaming = index < chunks.length - 1;
        this.emit({
          type: "message.delta",
          sessionId,
          messageId: message.id,
          delta,
          streaming: message.streaming,
        });
        if (!message.streaming) {
          done?.();
          this.updateStatus(sessionId, "idle");
          const session = this.sessionStore.find(
            (candidate) => candidate.id === sessionId,
          );
          if (session) {
            session.unread = true;
            this.emit({
              type: "session.updated",
              session: cloneSession(session),
            });
            this.emit({
              type: "session.activity",
              sessionId,
              title: session.title,
              unread: true,
              category: "completed",
            });
          }
        }
      });
    });
  }

  /** The few things a sample's script may do to this backend. */
  private scriptHost(): MockScriptHost {
    return {
      append: (item) => this.append(item),
      patchTool: (sessionId, toolId, patch) => {
        const tool = this.transcriptStore
          .get(sessionId)
          ?.find((item) => item.id === toolId);
        if (tool?.kind !== "tool") return;
        Object.assign(tool, patch);
        this.emit({ type: "tool.updated", tool: cloneItem(tool) as ToolActivity });
      },
      streamReply: (sessionId, chunks, done) => this.streamReply(sessionId, chunks, done),
      after: (sessionId, delayMs, task) => this.schedule(sessionId, delayMs, task),
      setStatus: (sessionId, status) => this.updateStatus(sessionId, status),
      setGoal: (sessionId, goal) => this.goalStore.set(sessionId, cloneGoal(goal)),
      updateQuestion: (question) =>
        this.emit({ type: "question.updated", question: cloneItem(question) as typeof question }),
    };
  }

  async cancelRun(sessionId: string): Promise<void> {
    this.clearTimers(sessionId);
    this.updateStatus(sessionId, "idle");
  }

  async answerQuestion(
    sessionId: string,
    gateId: string,
    submission: { selected: string[]; custom?: string; clarify?: string },
  ): Promise<void> {
    const items = this.transcriptStore.get(sessionId);
    const question = items?.find((item) => item.kind === "question" && item.id === gateId);
    if (question?.kind !== "question" || !question.answerable) return;
    const summary = submission.clarify?.trim() || submission.custom?.trim() || submission.selected.join(", ");
    question.status = "answered";
    question.answerable = false;
    question.answerSummary = summary;
    question.error = undefined;
    this.emit({ type: "question.updated", question: cloneItem(question) as typeof question });
    this.sample.script?.answer?.(this.scriptHost(), sessionId, gateId, summary);
  }

  async resolveToolCall(toolId: string, decision: ToolDecision): Promise<void> {
    for (const items of this.transcriptStore.values()) {
      const tool = items.find((item) => item.id === toolId);
      if (tool?.kind !== "tool") continue;

      const approved = decision.optionId.startsWith("allow_");
      tool.status = approved ? "approved" : "denied";
      tool.output = approved ? "Approved for this run" : "Denied by user";
      this.emit({
        type: "tool.updated",
        tool: cloneItem(tool) as ToolActivity,
      });
      if (decision.rule && approved) this.followWithRuleMatch(tool.sessionId, decision.rule.prefix);
      return;
    }
  }

  /** After a saved allow rule, a matching command arrives and is decided without a card. */
  private followWithRuleMatch(sessionId: string, prefix: string): void {
    const followUp = this.sample.ruleFollowUp(prefix);
    this.schedule(sessionId, 900, () =>
      this.append({
        id: `tool-auto-${this.nextId++}`,
        kind: "tool",
        sessionId,
        name: "bash",
        description: followUp.description,
        command: JSON.stringify({ command: `${prefix} --branch` }),
        status: "completed",
        output: followUp.output,
        autoDecision: { decision: "allow", prefix },
        createdAt: "now",
      }),
    );
  }

  async markSessionRead(sessionId: string): Promise<void> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    session.unread = false;
    this.emit({ type: "session.updated", session: cloneSession(session) });
    this.emit({
      type: "session.activity",
      sessionId,
      title: session.title,
      unread: false,
      category: "message",
    });
  }

  async getDiff(sessionId: string): Promise<DiffSnapshot> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    return {
      sessionId,
      workspace: session.workspace,
      refreshedAt: "now",
      files: this.sample.diffFiles(sessionId),
    };
  }

  async readArtifact(
    sessionId: string,
    artifactId: string,
  ): Promise<ArtifactContent> {
    if (!this.sessionStore.some((session) => session.id === sessionId))
      throw new Error(`Unknown session: ${sessionId}`);
    const text =
      artifactId === "tool-output-1"
        ? "build output row-01\nbuild output row-02\nbuild output row-03"
        : `Artifact ${artifactId} for ${sessionId}`;
    return {
      artifactId,
      text,
      complete: true,
      totalBytes: new TextEncoder().encode(text).byteLength,
    };
  }

  async previewFile(
    _sessionId: string,
    filePath: string,
  ): Promise<GeneratedFilePreview> {
    return {
      path: filePath,
      name: filePath.split("/").at(-1) ?? filePath,
      kind: "markdown",
      mimeType: "text/markdown",
      content: "# Generated preview",
      size: 19,
    };
  }

  async getGoal(sessionId: string): Promise<GoalSnapshot> {
    if (!this.sessionStore.some((session) => session.id === sessionId))
      throw new Error(`Unknown session: ${sessionId}`);
    return cloneGoal(this.goalStore.get(sessionId) ?? this.sample.goal);
  }

  async operateGoal(
    sessionId: string,
    operation: GoalOperation,
  ): Promise<GoalSnapshot> {
    const goal = await this.getGoal(sessionId);
    if (operation === "drop") return { enabled: false, completed: 0, total: 0 };
    return {
      ...goal,
      mode:
        operation === "pause"
          ? "paused"
          : operation === "complete"
            ? "complete"
            : "active",
    };
  }

  async endWorkflow(sessionId: string, _skill: string): Promise<GoalSnapshot> {
    const goal = await this.getGoal(sessionId);
    const { progress: _progress, ...rest } = goal;
    return rest;
  }

  async listSubagents(sessionId: string): Promise<SubagentSnapshot[]> {
    if (!this.sessionStore.some((session) => session.id === sessionId))
      throw new Error(`Unknown session: ${sessionId}`);
    return this.sample.subagents();
  }

  async getContextBreakdown(sessionId: string): Promise<ContextBreakdown | null> {
    return this.sample.contextBreakdown?.(sessionId) ?? null;
  }

  async getSessionStats(sessionId: string): Promise<SessionUsageStats> {
    const stats = this.sample.sessionStats?.(sessionId);
    if (!stats) throw new Error(`No usage for session: ${sessionId}`);
    return stats;
  }

  async getSessionTree(sessionId: string): Promise<SessionTreeEntry[]> {
    return this.sample.sessionTree?.(sessionId) ?? [];
  }

  async getSubagentMessages(sessionId: string, subagentId: string): Promise<SubagentMessage[]> {
    return this.sample.subagentMessages?.(sessionId, subagentId) ?? [];
  }

  async refreshRuntimeState(sessionId: string): Promise<EffectiveRuntimeState> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    const runtimeState: EffectiveRuntimeState = {
      ...(session.runtimeState ?? {
        permissionHandling: "prompt",
        mcpServers: [],
        skills: [],
        rules: [],
        tools: [],
      }),
      refreshedAt: "now",
    };
    session.runtimeState = runtimeState;
    this.emit({
      type: "runtime.updated",
      sessionId,
      runtimeState: {
        ...runtimeState,
        mcpServers: [...runtimeState.mcpServers],
        skills: [...runtimeState.skills],
        rules: [...runtimeState.rules],
        tools: [...runtimeState.tools],
      },
    });
    return {
      ...runtimeState,
      mcpServers: [...runtimeState.mcpServers],
      skills: [...runtimeState.skills],
      rules: [...runtimeState.rules],
      tools: [...runtimeState.tools],
    };
  }

  async reconnect(): Promise<BackendConnection> {
    const connection = await this.getConnection();
    const refreshed = {
      ...connection,
      generation: (connection.generation ?? 0) + 1,
    };
    this.emit({ type: "connection.updated", connection: refreshed });
    return refreshed;
  }

  async getGitStatus(sessionId: string): Promise<GitStatusSnapshot> {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    const status = this.gitStores.get(sessionId) ?? {
      workspace: session.workspace,
      branch: "main",
      ahead: 0,
      behind: 0,
      files: [{ path: "README.md", index: " ", workingTree: "M" }],
    };
    this.gitStores.set(sessionId, status);
    return { ...status, files: status.files.map((file) => ({ ...file })) };
  }

  async stageFiles(
    sessionId: string,
    paths: string[],
  ): Promise<GitStatusSnapshot> {
    return this.updateGit(sessionId, paths, true);
  }
  async unstageFiles(
    sessionId: string,
    paths: string[],
  ): Promise<GitStatusSnapshot> {
    return this.updateGit(sessionId, paths, false);
  }
  async commitChanges(
    sessionId: string,
    message: string,
  ): Promise<GitStatusSnapshot> {
    if (!message.trim()) throw new Error("Commit message is required");
    const status = await this.getGitStatus(sessionId);
    status.files = status.files.filter((file) => file.index === " ");
    status.ahead += 1;
    this.gitStores.set(sessionId, status);
    return status;
  }
  async pushChanges(sessionId: string): Promise<GitStatusSnapshot> {
    const status = await this.getGitStatus(sessionId);
    status.behind = 0;
    status.ahead = 0;
    this.gitStores.set(sessionId, status);
    return status;
  }

  async findPullRequest(sessionId: string): Promise<PullRequestQuery<PullRequestStatus>> {
    const status = await this.getGitStatus(sessionId);
    return {
      state: "ok",
      value: {
        target: {
          repo: "owner/app",
          base: "main",
          branch: status.branch,
          head: status.branch,
          fork: false,
        },
        pull: this.pullRequests.get(sessionId) ?? null,
        pushed: status.ahead === 0,
        draft: { title: "Sample change", body: "Sample description." },
      },
    };
  }

  async createPullRequest(
    sessionId: string,
    input: PullRequestInput,
  ): Promise<PullRequestQuery<GithubPullSummary>> {
    const status = await this.getGitStatus(sessionId);
    const existing = this.pullRequests.get(sessionId);
    if (existing) return { state: "ok", value: existing };
    const number = this.pullRequests.size + 1;
    const pull: GithubPullSummary = {
      number,
      title: input.title,
      state: "open",
      draft: false,
      url: `https://github.com/owner/app/pull/${number}`,
      author: "you",
      headRefName: status.branch,
      baseRefName: "main",
      review: "none",
      ci: { state: "pending", total: 1, failing: 0, pending: 1, failedRuns: [] },
      updatedAt: new Date().toISOString(),
    };
    this.pullRequests.set(sessionId, pull);
    return { state: "ok", value: pull };
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    for (const sessionId of this.timers.keys()) this.clearTimers(sessionId);
    this.listeners.clear();
  }

  private append(item: TranscriptItem): void {
    const items = this.transcriptStore.get(item.sessionId) ?? [];
    items.push(item);
    this.transcriptStore.set(item.sessionId, items);
    this.emit({ type: "transcript.appended", item: cloneItem(item) });
  }

  private async updateGit(
    sessionId: string,
    paths: string[],
    staged: boolean,
  ): Promise<GitStatusSnapshot> {
    const status = await this.getGitStatus(sessionId);
    const selected = new Set(paths);
    status.files = status.files.map((file) =>
      selected.has(file.path) ? { ...file, index: staged ? "M" : " " } : file,
    );
    this.gitStores.set(sessionId, status);
    return status;
  }

  private updateStatus(
    sessionId: string,
    status: AgentSession["status"],
  ): void {
    const session = this.sessionStore.find(
      (candidate) => candidate.id === sessionId,
    );
    if (!session) return;
    session.status = status;
    session.updatedAt = "now";
    this.emit({ type: "session.updated", session: cloneSession(session) });
  }

  private schedule(sessionId: string, delay: number, task: () => void): void {
    const timer = setTimeout(() => {
      this.timers.get(sessionId)?.delete(timer);
      task();
    }, delay);
    const timers = this.timers.get(sessionId) ?? new Set();
    timers.add(timer);
    this.timers.set(sessionId, timers);
  }

  private clearTimers(sessionId: string): void {
    const timers = this.timers.get(sessionId);
    if (!timers) return;
    for (const timer of timers) clearTimeout(timer);
    this.timers.delete(sessionId);
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

import type { ManagementDesktopBridge, ManagementSnapshot, McpServerInput } from "../../shared/agent-contract";
import type { Automation, AutomationInput, AutomationRun } from "../../shared/automation-ipc";
import {
  AUTOMATION_DEFAULT_MAX_STEPS,
  AUTOMATION_MAX_STEPS_CEILING,
  GJC_STEP_LIMIT_ENFORCED,
  isValidMaxSteps,
  stepLimitOf,
} from "../../shared/automation-step-limit";
import { CircleAlert, CirclePause, Clock, LoaderCircle, Play, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  disabledReasonText,
  rowFact,
  sortedAutomations,
  stepLimitText,
  type AutomationFactKind,
} from "./automation-model";
import { isDeclinedConfirmation } from "./format";
import { Dropdown } from "./primitives";
import { locale, t } from "../i18n";
import { noteNudgeError, noteNudgeWin } from "./nudge-store";


export interface ManagementPanelProps {
  tab: "mcp" | "skills" | "usage";
  snapshot: ManagementSnapshot;
  workspace: string;
  bridge: ManagementDesktopBridge;
  onSnapshot: (snapshot: ManagementSnapshot) => void;
  onError: (message: string) => void;
}

export function ManagementPanel({
  tab,
  snapshot,
  workspace,
  bridge,
  onSnapshot,
  onError,
}: ManagementPanelProps) {
  const [busy, setBusy] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpScope, setMcpScope] = useState<"user" | "project">("project");
  const [mcpType, setMcpType] = useState<"stdio" | "http" | "sse">("stdio");
  const [mcpEndpoint, setMcpEndpoint] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [pluginTarget, setPluginTarget] = useState("");
  const [pluginScope, setPluginScope] = useState<"user" | "project">("project");

  async function mutate(
    label: string,
    operation: () => Promise<ManagementSnapshot>,
  ): Promise<void> {
    setBusy(label);
    onError("");
    try {
      onSnapshot(await operation());
    } catch (error) {
      if (!isDeclinedConfirmation(error))
        onError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  }

  function addMcp(event: FormEvent): void {
    event.preventDefault();
    const input: McpServerInput = {
      name: mcpName.trim(),
      scope: mcpScope,
      type: mcpType,
      args: mcpArgs
        .split("\n")
        .map((value) => value.trim())
        .filter(Boolean),
      ...(mcpType === "stdio"
        ? { command: mcpEndpoint.trim() }
        : { url: mcpEndpoint.trim() }),
    };
    void mutate("mcp-add", () => bridge.addMcpServer(workspace, input)).then(
      () => {
        setMcpName("");
        setMcpEndpoint("");
        setMcpArgs("");
      },
    );
  }

  if (tab === "mcp") {
    return (
      <div className="management-panel">
        <form className="management-form" onSubmit={addMcp}>
          <h3>{t("MCP 서버 추가")}</h3>
          <div>
            <input
              required
              placeholder={t("서버 이름")}
              value={mcpName}
              onChange={(event) => setMcpName(event.target.value)}
            />
            <Dropdown
              value={mcpScope}
              ariaLabel="MCP scope"
              options={[
                { value: "project", label: "Project" },
                { value: "user", label: "User" },
              ]}
              onChange={setMcpScope}
            />
            <Dropdown
              value={mcpType}
              ariaLabel="MCP type"
              options={[
                { value: "stdio", label: "STDIO" },
                { value: "http", label: "HTTP" },
                { value: "sse", label: "SSE" },
              ]}
              onChange={setMcpType}
            />
          </div>
          <input
            required
            placeholder={
              mcpType === "stdio" ? t("절대 실행 파일 경로") : "HTTPS URL"
            }
            value={mcpEndpoint}
            onChange={(event) => setMcpEndpoint(event.target.value)}
          />
          {mcpType === "stdio" && (
            <textarea
              placeholder={t("인수 — 한 줄에 하나")}
              value={mcpArgs}
              onChange={(event) => setMcpArgs(event.target.value)}
            />
          )}
          <small>{t("환경변수와 인증 헤더는 보안상 앱에서 입력하지 않습니다.")}</small>
          <button
            className="button-primary"
            type="submit"
            disabled={Boolean(busy)}
          >
            {t("추가")} </button>
        </form>
        <div className="management-list">
          <h3>{t("등록된 서버")}</h3>
          {snapshot.mcpServers.length === 0 ? (
            <p>{t("등록된 MCP 서버가 없습니다.")}</p>
          ) : (
            snapshot.mcpServers.map((server) => (
              <article key={`${server.scope}-${server.name}`}>
                <span>
                  <strong>{server.name}</strong>
                  <small>
                    {server.scope} · {server.type} ·{" "}
                    {server.status ?? (server.enabled ? "enabled" : "disabled")}
                  </small>
                </span>
                <button
                  className="button-danger"
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() =>
                    void mutate(`mcp-${server.name}`, () =>
                      bridge.removeMcpServer(workspace, server.scope, server.name),
                    )
                  }
                >
                  {t("제거")} </button>
              </article>
            ))
          )}
        </div>
      </div>
    );
  }

  if (tab === "skills") {
    return (
      <div className="management-panel">
        <form
          className="management-form"
          onSubmit={(event) => {
            event.preventDefault();
            const target = pluginTarget.trim();
            if (!target) return;
            void mutate(`plugin-install-${target}`, () =>
              bridge.installPlugin(workspace, target, pluginScope),
            ).then(() => setPluginTarget(""));
          }}
        >
          <h3>{t("Plugin 설치")}</h3>
          <div>
            <input
              required
              placeholder={t("정확한 npm 버전: package@1.2.3")}
              value={pluginTarget}
              onChange={(event) => setPluginTarget(event.target.value)}
            />
            <Dropdown
              value={pluginScope}
              ariaLabel="Plugin scope"
              options={[
                { value: "project", label: "Project" },
                { value: "user", label: "User" },
              ]}
              onChange={setPluginScope}
            />
            <button
              className="button-primary"
              type="submit"
              disabled={Boolean(busy)}
            >
              {t("검토 후 설치")} </button>
          </div>
          <small>
            {t("태그, latest, Git URL, 로컬 경로는 허용하지 않습니다. 설치된 플러그인은 GJC 프로세스에서 코드를 실행할 수 있습니다.")} </small>
        </form>
        <div className="management-list">
          <h3>Skills</h3>
          {snapshot.skills.length === 0 ? (
            <p>{t("발견된 스킬이 없습니다.")}</p>
          ) : (
            snapshot.skills.map((skill) => (
              <article key={`${skill.source}-${skill.name}`}>
                <span>
                  <strong>{skill.name}</strong>
                  <small>
                    {skill.source} · {skill.description || t("설명 없음")}
                  </small>
                </span>
              </article>
            ))
          )}
        </div>
        <div className="management-list">
          <h3>Plugins</h3>
          {snapshot.plugins.length === 0 ? (
            <p>{t("설치된 플러그인이 없습니다.")}</p>
          ) : (
            snapshot.plugins.map((plugin) => (
              <article key={`${plugin.source}-${plugin.name}`}>
                <span>
                  <strong>{plugin.name}</strong>
                  <small>
                    {plugin.source} · {plugin.version ?? "unknown"} ·{" "}
                    {plugin.enabled ? "enabled" : "disabled"}
                  </small>
                </span>
                <div>
                  {plugin.source !== "npm" && (
                    <button
                      className="button-secondary"
                      type="button"
                      disabled={Boolean(busy)}
                      onClick={() =>
                        void mutate(`plugin-toggle-${plugin.name}`, () =>
                          bridge.setPluginEnabled(
                            workspace,
                            plugin.name,
                            !plugin.enabled,
                          ),
                        )
                      }
                    >
                      {plugin.enabled ? t("비활성화") : t("활성화")}
                    </button>
                  )}
                  <button
                    className="button-danger"
                    type="button"
                    disabled={Boolean(busy)}
                    onClick={() =>
                      void mutate(`plugin-remove-${plugin.name}`, () =>
                        bridge.uninstallPlugin(workspace, plugin.name),
                      )
                    }
                  >
                    {t("제거")} </button>
                </div>
              </article>
            ))
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="management-panel">
      <section className="usage-summary">
        <span>
          <strong>{snapshot.usage.requests.toLocaleString(locale())}</strong>
          <small>{t("요청")}</small>
        </span>
        <span>
          <strong>{snapshot.usage.inputTokens.toLocaleString(locale())}</strong>
          <small>{t("입력 토큰")}</small>
        </span>
        <span>
          <strong>{snapshot.usage.outputTokens.toLocaleString(locale())}</strong>
          <small>{t("출력 토큰")}</small>
        </span>
        <span>
          <strong>{(snapshot.usage.cacheRate * 100).toFixed(1)}%</strong>
          <small>{t("캐시율")}</small>
        </span>
        <span>
          <strong>${snapshot.usage.cost.toFixed(2)}</strong>
          <small>{t("비용")}</small>
        </span>
      </section>
      <div className="management-list">
        <h3>{t("모델별 사용량")}</h3>
        {snapshot.usage.models.map((model) => (
          <article key={`${model.provider}-${model.model}`}>
            <span>
              <strong>{model.model}</strong>
              <small>
                {model.provider} · {model.requests.toLocaleString(locale())}{t("회 · $")} {(model.cacheRate * 100).toFixed(1)}% cache
              </small>
            </span>
            <strong>${model.cost.toFixed(2)}</strong>
          </article>
        ))}
      </div>
    </div>
  );
}

export function automationRunStatusLabel(
  status: AutomationRun["status"],
): string {
  switch (status) {
    case "completed":
      return t("완료");
    case "failed":
      return t("실패");
    case "skipped":
      return t("건너뜀");
    default:
      return t("실행 중");
  }
}

export function automationRunTriggerLabel(
  trigger: AutomationRun["trigger"],
): string {
  switch (trigger) {
    case "scheduled":
      return t("예약");
    case "catch-up":
      return t("보충");
    default:
      return t("수동");
  }
}

/** The row's icon: a spinner while it runs, an alert for a warning, a pause mark when off. */
function AutomationFactIcon({ kind }: { kind: AutomationFactKind }) {
  switch (kind) {
    case "running":
      return <LoaderCircle size={14} />;
    case "failed":
    case "disabled":
      return <CircleAlert size={14} />;
    case "off":
      return <CirclePause size={14} />;
    default:
      return <Clock size={14} />;
  }
}

export function AutomationPanel({
  defaultWorkspace,
  defaultModel,
}: {
  defaultWorkspace: string;
  defaultModel: string;
}) {
  const bridge = window.agentControlDesktop?.automations;
  const [automations, setAutomations] = useState<Automation[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  // Read when the lists load, so a render never depends on the clock itself.
  const [now, setNow] = useState(() => Date.now());
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [workspace, setWorkspace] = useState(defaultWorkspace);
  const [kind, setKind] = useState<"daily" | "weekdays" | "weekly">("weekdays");
  const [time, setTime] = useState("09:00");
  const [weekday, setWeekday] = useState("1");
  const [modelProfile, setModelProfile] = useState(defaultModel);
  const [thinking, setThinking] = useState("medium");
  const [maxSteps, setMaxSteps] = useState(String(AUTOMATION_DEFAULT_MAX_STEPS));
  const [worktree, setWorktree] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const reload = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    const [items, history] = await Promise.all([
      bridge.list(),
      bridge.listRuns(),
    ]);
    setNow(Date.now());
    setAutomations(items);
    setRuns(
      history
        .slice()
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt)),
    );
  }, [bridge]);

  useEffect(() => {
    queueMicrotask(
      () =>
        void reload().catch((reason) =>
          setError(reason instanceof Error ? reason.message : String(reason)),
        ),
    );
  }, [reload]);

  async function mutate(
    label: string,
    operation: () => Promise<unknown>,
  ): Promise<void> {
    setBusy(label);
    setError("");
    try {
      await operation();
      await reload();
    } catch (reason) {
      if (!isDeclinedConfirmation(reason))
        setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy("");
    }
  }

  function createAutomation(event: FormEvent): void {
    event.preventDefault();
    if (!bridge) return;
    const input: AutomationInput = {
      name: name.trim(),
      prompt: prompt.trim(),
      workspace: workspace.trim(),
      enabled: true,
      worktree,
      schedule: {
        kind,
        time: time as AutomationInput["schedule"]["time"],
        ...(kind === "weekly" ? { weekday: Number(weekday) } : {}),
      },
      ...(modelProfile.trim() ? { modelProfile: modelProfile.trim() } : {}),
      ...(thinking ? { thinking } : {}),
      ...(isValidMaxSteps(Number(maxSteps)) ? { maxSteps: Number(maxSteps) } : {}),
    };
    void mutate("create", () => bridge.create(input)).then(() => {
      setName("");
      setPrompt("");
    });
  }

  return (
    <div className="automation-panel">
      <form className="automation-form" onSubmit={createAutomation}>
        <h3>{t("예약 작업 만들기")}</h3>
        <input
          required
          maxLength={200}
          placeholder={t("자동화 이름")}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <textarea
          required
          maxLength={20000}
          placeholder={t("GJC에 실행할 작업을 구체적으로 작성하세요")}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <input
          required
          placeholder={t("절대 workspace 경로")}
          value={workspace}
          onChange={(event) => setWorkspace(event.target.value)}
        />
        <div className="automation-form-grid">
          <Dropdown
            value={kind}
            ariaLabel={t("자동화 주기")}
            options={[
              { value: "daily", label: t("매일") },
              { value: "weekdays", label: t("평일") },
              { value: "weekly", label: t("매주") },
            ]}
            onChange={setKind}
          />
          {kind === "weekly" && (
            <Dropdown
              value={weekday}
              ariaLabel={t("실행 요일")}
              options={[
                { value: "0", label: t("일요일") },
                { value: "1", label: t("월요일") },
                { value: "2", label: t("화요일") },
                { value: "3", label: t("수요일") },
                { value: "4", label: t("목요일") },
                { value: "5", label: t("금요일") },
                { value: "6", label: t("토요일") },
              ]}
              onChange={setWeekday}
            />
          )}
          <input
            required
            type="time"
            value={time}
            onChange={(event) => setTime(event.target.value)}
          />
        </div>
        <div className="automation-form-grid">
          <input
            placeholder={t("모델 프로필")}
            value={modelProfile}
            onChange={(event) => setModelProfile(event.target.value)}
          />
          <Dropdown
            value={thinking}
            ariaLabel={t("자동화 추론 effort")}
            options={[
              { value: "off", label: "Off" },
              { value: "low", label: "Low" },
              { value: "medium", label: "Medium" },
              { value: "high", label: "High" },
              { value: "xhigh", label: "XHigh" },
              { value: "max", label: "Max" },
            ]}
            onChange={setThinking}
          />
          <input
            required
            type="number"
            min={1}
            max={AUTOMATION_MAX_STEPS_CEILING}
            step={1}
            aria-label={t("스텝 상한")}
            placeholder={t("스텝 상한")}
            value={maxSteps}
            onChange={(event) => setMaxSteps(event.target.value)}
          />
        </div>
        {!GJC_STEP_LIMIT_ENFORCED && (
          <small className="automation-note">
            {t("GJC가 스텝 상한 옵션을 지원하지 않아 상한은 기록만 하고, 프롬프트 끝에 마지막 스텝 안내를 붙입니다. 실행은 타임아웃으로만 끝납니다.")}
          </small>
        )}
        <label className="automation-check">
          <input
            type="checkbox"
            checked={worktree}
            onChange={(event) => setWorktree(event.target.checked)}
          />
          <span>
            <strong>{t("별도 복사본에서 실행")}</strong>
            <small>
              {t("예약 작업이 현재 작업 폴더를 직접 건드리지 않게 격리합니다.")} </small>
          </span>
        </label>
        <button
          className="button-primary"
          type="submit"
          disabled={!bridge || Boolean(busy)}
        >
          {t("자동화 추가")} </button>
      </form>
      {error && <p className="diff-error">{error}</p>}
      <section className="automation-list">
        <h3>{t("등록된 자동화")}</h3>
        <p className="automation-policy">
          {t("잠자는 동안 놓친 실행은 7일 이내의 가장 최근 1회만 보충하고, 그보다 오래된 실행은 건너뛴 사유와 함께 기록합니다.")} </p>
        {automations.length === 0 && <p>{t("등록된 자동화가 없습니다.")}</p>}
        {sortedAutomations(automations, runs, now).map((automation) => {
          const history = runs
            .filter((run) => run.automationId === automation.id)
            .slice(0, 8);
          const fact = rowFact(automation, runs, now);
          return (
            <article
              key={automation.id}
              className={`automation-row is-${fact.kind}`}
            >
              <header>
                <span className="automation-row-icon" aria-hidden="true">
                  <AutomationFactIcon kind={fact.kind} />
                </span>
                <span className="automation-row-title">
                  <strong>{automation.name}</strong>
                  <small className={`automation-fact is-${fact.tone}`}>
                    {fact.text}
                  </small>
                </span>
                <button
                  className={`automation-toggle ${automation.enabled ? "is-enabled" : ""}`}
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => {
                    if (bridge)
                      void mutate(`toggle-${automation.id}`, () =>
                        bridge.updateEnabled(
                          automation.id,
                          !automation.enabled,
                        ),
                      );
                  }}
                >
                  {automation.enabled ? t("활성") : t("중지")}
                </button>
              </header>
              <p>{automation.prompt}</p>
              <small className="automation-meta">
                {automation.schedule.kind} · {automation.schedule.time} ·{" "}
                {automation.worktree ? "worktree" : "workspace"} ·{" "}
                {stepLimitText(stepLimitOf(automation.maxSteps))}
              </small>
              {automation.disabledReason && (
                <p className="automation-hint">
                  {disabledReasonText(automation.disabledReason)}{" "}
                  {t("원인을 고친 뒤 다시 켜면 실패 횟수를 처음부터 셉니다.")}
                </p>
              )}
              {automation.enabled && history.length === 0 && (
                <p className="automation-hint">
                  {t("아직 실행 전입니다. ‘지금 실행’으로 권한과 도구 설정을 먼저 확인하세요.")} </p>
              )}
              <footer>
                <button
                  className="button-secondary"
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => {
                    if (bridge)
                      void mutate(`run-${automation.id}`, async () => {
                        const run = await bridge.runNow(automation.id);
                        // A run's result is the moment: a success may bring a one-time nudge, a failure takes it back.
                        if (run.status === "completed") noteNudgeWin("automation_succeeded");
                        else if (run.status === "failed") noteNudgeError();
                      });
                  }}
                >
                  <Play size={12} /> {t("지금 실행")} </button>
                <button
                  className="button-danger"
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => {
                    if (bridge)
                      void mutate(`delete-${automation.id}`, () =>
                        bridge.delete(automation.id),
                      );
                  }}
                >
                  <Trash2 size={12} /> {t("삭제")} </button>
              </footer>
              {history.length > 0 && (
                <details className="automation-history">
                  <summary>{t("실행 이력")} {history.length}{t("건")}</summary>
                  <ul>
                    {history.map((run) => {
                      const detail = run.reason || run.error || run.output;
                      return (
                        <li key={run.id}>
                          <span
                            className={`automation-run-status is-${run.status}`}
                          >
                            {automationRunStatusLabel(run.status)}
                          </span>
                          <small>
                            {new Date(run.startedAt).toLocaleString(locale())}
                            {" · "}
                            {automationRunTriggerLabel(run.trigger)}
                            {run.scheduledFor
                              ? t` · 예약 ${new Date(run.scheduledFor).toLocaleString(locale())}`
                              : ""}
                          </small>
                          {detail && <pre>{detail}</pre>}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}
            </article>
          );
        })}
      </section>
    </div>
  );
}

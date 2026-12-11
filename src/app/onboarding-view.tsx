import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, ChevronRight, CircleHelp, ExternalLink, Globe, KeyRound, SquareTerminal } from "lucide-react";
import type { AgentKindId } from "../../shared/agent-contract";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import { initialAgent } from "./agent-choice";
import {
  RECOMMENDED_SIGN_IN_PROVIDER_ID,
  SIGN_IN_PROVIDERS,
  type OnboardingDesktopBridge,
  type OnboardingStep,
  type SignInProvider,
} from "../../shared/onboarding";
import { t } from "../i18n";
import { bytesPerSecond, timeLeftText, trackSpeed, type SpeedSample } from "./install-progress";
import { PeacockMark, PeacockWordmark } from "./peacock-mark";

type Stage =
  | { stage: "agent"; agents: AgentAvailability[] | null; selected?: AgentKindId; busy: boolean; error?: string }
  | {
      stage: "install";
      running: boolean;
      receivedBytes?: number;
      /** Absent when the server did not say how large the download is. */
      totalBytes?: number;
      /** Worked out from how the bytes came in; absent until it is steady (install-progress.ts). */
      bytesPerSecond?: number;
      error?: string;
    }
  | { stage: "choose" }
  | { stage: "help" }
  | {
      stage: "sign-in";
      provider: SignInProvider;
      url?: string;
      instructions?: string;
      prompt?: string;
      answering: boolean;
      error?: string;
    }
  | { stage: "ready"; provider: SignInProvider; switchedModel: boolean };

function initialStage(step: OnboardingStep): Stage {
  if (step === "agent") return { stage: "agent", agents: null, busy: false };
  return step === "install" ? { stage: "install", running: false } : { stage: "choose" };
}

function errorText(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  // Electron prefixes errors that cross IPC with where they were raised.
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

const RECOMMENDED_PROVIDER =
  SIGN_IN_PROVIDERS.find((provider) => provider.id === RECOMMENDED_SIGN_IN_PROVIDER_ID) ?? SIGN_IN_PROVIDERS[0];

const megabytes = (bytes: number): string => (bytes / 1_000_000).toFixed(0);

/** What the install step says under the bar: the bytes so far, and the time left once the size and speed are known. */
function installProgressLine({
  receivedBytes = 0,
  totalBytes,
  bytesPerSecond: speed,
}: {
  receivedBytes?: number;
  totalBytes?: number;
  bytesPerSecond?: number;
}): string {
  if (!totalBytes) return receivedBytes > 0 ? t`받는 중 ${megabytes(receivedBytes)}MB` : t("받는 중…");
  if (receivedBytes === totalBytes) return t("설치를 확인하는 중…");
  const line = t`받는 중 ${megabytes(receivedBytes)}MB / ${megabytes(totalBytes)}MB`;
  const left = timeLeftText(receivedBytes, totalBytes, speed);
  return left ? `${line} · ${left}` : line;
}

/**
 * First-run setup: choose the agent new sessions open from the ones found on this
 * Mac (P5: GJC is one choice, not a requirement). For GJC, install it and sign in to
 * one provider; any other installed agent is ready as it is. Nothing here needs a
 * terminal.
 *
 * `reentry` opens the same provider list and sign-in later, from settings, `/login`
 * or the sidebar, to add a provider or renew a token. It is not setup, so closing
 * it only closes it: first-run setup stays as the user left it.
 */
export function OnboardingView({
  bridge,
  step,
  reentry = false,
  onClose,
  onStartConversation,
}: {
  bridge: OnboardingDesktopBridge;
  step: OnboardingStep;
  reentry?: boolean;
  onClose: () => void;
  onStartConversation: () => void;
}) {
  const [stage, setStage] = useState<Stage>(() => initialStage(step));
  const [answer, setAnswer] = useState("");
  const speedSamples = useRef<SpeedSample[]>([]);

  useEffect(() => {
    if (stage.stage !== "agent" || stage.agents !== null) return;
    let current = true;
    bridge.listAgents().then(
      (agents) => {
        if (current) setStage((now) => (now.stage === "agent" ? { ...now, agents, selected: initialAgent(agents, undefined) } : now));
      },
      (cause: unknown) => {
        if (current) setStage((now) => (now.stage === "agent" ? { ...now, agents: [], error: errorText(cause) } : now));
      },
    );
    return () => {
      current = false;
    };
  }, [bridge, stage]);

  function chooseAgent(agentKind: AgentKindId): void {
    if (stage.stage !== "agent") return;
    setStage({ ...stage, busy: true, error: undefined });
    bridge.chooseAgent(agentKind).then(
      (next) => {
        if (next === null) {
          onClose();
          onStartConversation();
        } else setStage(initialStage(next));
      },
      (cause: unknown) =>
        setStage((now) => (now.stage === "agent" ? { ...now, busy: false, error: errorText(cause) } : now)),
    );
  }

  useEffect(
    () =>
      bridge.onEvent((event) => {
        // Read here, not in the updater, which React may run twice for one event.
        let speed: number | undefined;
        if (event.type === "install-progress") {
          speedSamples.current = trackSpeed(speedSamples.current, { at: Date.now(), bytes: event.receivedBytes });
          speed = bytesPerSecond(speedSamples.current);
        }
        setStage((current) => {
          if (event.type === "install-progress" && current.stage === "install")
            return {
              ...current,
              receivedBytes: event.receivedBytes,
              totalBytes: event.totalBytes,
              bytesPerSecond: speed,
            };
          if (event.type === "open-url" && current.stage === "sign-in")
            return { ...current, url: event.url, instructions: event.instructions };
          if (event.type === "prompt" && current.stage === "sign-in")
            return { ...current, prompt: event.message, answering: false };
          return current;
        });
      }),
    [bridge],
  );

  function install(): void {
    speedSamples.current = [];
    setStage({ stage: "install", running: true });
    bridge.installGjc().then(
      () => setStage({ stage: "choose" }),
      (cause: unknown) => setStage({ stage: "install", running: false, error: errorText(cause) }),
    );
  }

  function signIn(provider: SignInProvider): void {
    setAnswer("");
    setStage({ stage: "sign-in", provider, answering: false });
    bridge.signIn(provider.id).then(
      ({ switchedModel }) => setStage({ stage: "ready", provider, switchedModel }),
      (cause: unknown) =>
        setStage((current) =>
          current.stage === "sign-in" && current.provider.id === provider.id
            ? { ...current, prompt: undefined, answering: false, error: errorText(cause) }
            : current,
        ),
    );
  }

  function submitAnswer(event: FormEvent): void {
    event.preventDefault();
    const text = answer.trim();
    if (!text || stage.stage !== "sign-in") return;
    setStage({ ...stage, answering: true });
    setAnswer("");
    bridge.answer(text).catch((cause: unknown) =>
      setStage((current) =>
        current.stage === "sign-in" ? { ...current, answering: false, error: errorText(cause) } : current,
      ),
    );
  }

  function backToProviders(): void {
    void bridge.cancelSignIn();
    setStage({ stage: "choose" });
  }

  function dismiss(): void {
    if (reentry) void bridge.cancelSignIn();
    else void bridge.dismiss();
    onClose();
  }

  return (
    <div className="onboarding" role="dialog" aria-modal="true" aria-labelledby="onboarding-title">
      <div className="onboarding-card">
        <span className="workspace-empty__mark">
          <PeacockMark />
        </span>
        <PeacockWordmark className="onboarding-wordmark" />
        {stage.stage === "agent" && (
          <>
            <h1 id="onboarding-title">{t("어떤 에이전트로 시작할까요?")}</h1>
            <p className="onboarding-lead">
              {t("이 Mac에서 찾은 에이전트입니다. 새 세션은 고른 에이전트로 열리고, 나중에 설정에서 바꿀 수 있습니다.")}
            </p>
            {stage.agents === null ? (
              <p className="onboarding-hint" role="status">
                <span className="mini-spinner" /> {t("에이전트를 찾는 중…")}
              </p>
            ) : (
              <ul className="onboarding-providers onboarding-agents">
                {stage.agents.map((agent) => {
                  // GJC can be installed from here; any other agent has to be on this Mac already
                  const selectable = agent.installed || agent.id === "gjc";
                  return (
                    <li key={agent.id}>
                      <button
                        type="button"
                        aria-pressed={stage.selected === agent.id}
                        disabled={!selectable || stage.busy}
                        onClick={() => setStage({ ...stage, selected: agent.id })}
                      >
                        <SquareTerminal size={15} aria-hidden="true" />
                        <span>
                          <strong>{agent.id === "shell" ? t("셸") : agent.name}</strong>
                          <small>
                            {agent.installed
                              ? (agent.version ?? t("설치됨"))
                              : agent.id === "gjc"
                                ? t("설치 안 됨 · 고르면 여기서 설치합니다")
                                : (agent.reason ?? t("이 Mac에 없음"))}
                          </small>
                        </span>
                        {stage.selected === agent.id && <Check size={15} aria-hidden="true" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {stage.error && (
              <p className="onboarding-error" role="alert">
                {stage.error}
              </p>
            )}
            <button
              className="button-primary onboarding-primary"
              type="button"
              disabled={!stage.selected || stage.busy}
              onClick={() => stage.selected && chooseAgent(stage.selected)}
            >
              {stage.busy ? t("확인 중…") : t("이 에이전트로 시작")}
            </button>
          </>
        )}

        {stage.stage === "install" && (
          <>
            <h1 id="onboarding-title">{t("GJC를 설치할까요?")}</h1>
            <p className="onboarding-lead">
              {t("GJC 공식 배포본(약 140MB)을 받아 이 Mac에 설치합니다. GJC가 없어도 다른 에이전트는 그대로 쓸 수 있습니다.")}
            </p>
            {stage.running ? (
              <div className="onboarding-progress" role="status">
                {/* Without the size there is no fraction to draw: a bar with no value is the
                    indeterminate one, where `max` of 1 made it read as full (#279). */}
                <progress
                  value={stage.totalBytes ? (stage.receivedBytes ?? 0) : undefined}
                  max={stage.totalBytes || undefined}
                  aria-label={t("GJC 받는 중")}
                />
                <small>{installProgressLine(stage)}</small>
              </div>
            ) : (
              <>
                {stage.error && (
                  <p className="onboarding-error" role="alert">
                    {t`설치하지 못했습니다. ${stage.error}`}
                  </p>
                )}
                <button className="button-primary onboarding-primary" type="button" onClick={install}>
                  {stage.error ? t("다시 시도") : t("GJC 설치")}
                </button>
                {!reentry && (
                  <button
                    className="onboarding-text-button"
                    type="button"
                    onClick={() => setStage({ stage: "agent", agents: null, busy: false })}
                  >
                    {t("다른 에이전트 고르기")}
                  </button>
                )}
              </>
            )}
          </>
        )}

        {stage.stage === "choose" && (
          <>
            <h1 id="onboarding-title">{t("GJC에서 어떤 AI를 쓸까요?")}</h1>
            <p className="onboarding-lead">{t("이미 쓰는 구독 계정이나 API 키로 로그인하세요.")}</p>
            <ul className="onboarding-providers">
              {SIGN_IN_PROVIDERS.map((provider) => (
                <li key={provider.id}>
                  <button type="button" onClick={() => signIn(provider)}>
                    {provider.method === "browser" ? (
                      <Globe size={15} aria-hidden="true" />
                    ) : (
                      <KeyRound size={15} aria-hidden="true" />
                    )}
                    <span>
                      <strong>{provider.name}</strong>
                      <small>
                        {provider.method === "browser" ? t("브라우저에서 로그인") : t("API 키 붙여넣기")}
                      </small>
                    </span>
                    <ChevronRight size={15} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
            <button className="onboarding-help-entry" type="button" onClick={() => setStage({ stage: "help" })}>
              <CircleHelp size={15} aria-hidden="true" />
              {t("잘 모르겠어요 / 구독이 없어요")}
            </button>
          </>
        )}

        {stage.stage === "help" && (
          <>
            <h1 id="onboarding-title">{t("어떤 AI를 가입하면 되나요?")}</h1>
            <p className="onboarding-lead">
              {t`아직 구독이 없다면 ${RECOMMENDED_PROVIDER.name}를 추천합니다. 가장 흔하고 설정이 쉬워서, 가입한 뒤 이 화면에서 바로 로그인하면 됩니다.`}
            </p>
            <a
              className="button-primary onboarding-primary onboarding-signup"
              href={RECOMMENDED_PROVIDER.signUpUrl}
              target="_blank"
              rel="noreferrer"
            >
              {t`${RECOMMENDED_PROVIDER.name} 가입하기`}
              <ExternalLink size={14} aria-hidden="true" />
            </a>
            <details className="onboarding-details">
              <summary>{t("다른 AI도 쓸 수 있어요")}</summary>
              <ul className="onboarding-signup-list">
                {SIGN_IN_PROVIDERS.filter((provider) => provider.id !== RECOMMENDED_PROVIDER.id).map((provider) => (
                  <li key={provider.id}>
                    <a href={provider.signUpUrl} target="_blank" rel="noreferrer">
                      {provider.name}
                    </a>
                  </li>
                ))}
              </ul>
            </details>
            <button className="onboarding-text-button" type="button" onClick={() => setStage({ stage: "choose" })}>
              {t("가입했어요, 로그인할게요")}
            </button>
          </>
        )}

        {stage.stage === "sign-in" && (
          <>
            <h1 id="onboarding-title">{t`${stage.provider.name}에 로그인`}</h1>
            {stage.error ? (
              <>
                <p className="onboarding-error" role="alert">
                  {t`로그인하지 못했습니다. ${stage.error}`}
                </p>
                <button
                  className="button-primary onboarding-primary"
                  type="button"
                  onClick={() => signIn(stage.provider)}
                >
                  {t("다시 시도")}
                </button>
              </>
            ) : (
              stage.provider.method === "browser" ? (
                <>
                  <p className="onboarding-hint onboarding-waiting" role="status">
                    <span className="mini-spinner" />{" "}
                    {stage.url ? t("브라우저에서 로그인 중…") : t("로그인을 준비하는 중…")}
                  </p>
                  <details className="onboarding-details">
                    <summary>{t("브라우저가 돌아오지 않나요?")}</summary>
                    {stage.url && (
                      <a className="onboarding-link" href={stage.url} target="_blank" rel="noreferrer">
                        {t("브라우저가 열리지 않았다면 여기를 누르세요")}
                      </a>
                    )}
                    {stage.prompt ? (
                      <AnswerForm
                        label={t("브라우저가 이 앱으로 돌아오지 않으면 받은 코드를 붙여 넣으세요")}
                        secret={false}
                        stage={stage}
                        answer={answer}
                        setAnswer={setAnswer}
                        onSubmit={submitAnswer}
                      />
                    ) : (
                      <small>{t("로그인 주소를 받으면 여기에 코드를 붙여 넣는 칸이 나타납니다.")}</small>
                    )}
                    {stage.instructions && <small>{stage.instructions}</small>}
                  </details>
                </>
              ) : (
                <>
                  <p className="onboarding-lead">{t("열린 페이지에서 API 키를 복사해 아래에 붙여 넣으세요.")}</p>
                  {!stage.url && !stage.prompt && (
                    <p className="onboarding-hint" role="status">
                      <span className="mini-spinner" /> {t("로그인을 준비하는 중…")}
                    </p>
                  )}
                  {stage.url && (
                    <a className="onboarding-link" href={stage.url} target="_blank" rel="noreferrer">
                      {t("API 키 페이지 다시 열기")}
                    </a>
                  )}
                  <a className="onboarding-link" href={stage.provider.signUpUrl} target="_blank" rel="noreferrer">
                    {t`계정이 없나요? ${stage.provider.name} 가입하기`}
                  </a>
                  {stage.prompt && (
                    <AnswerForm
                      label={t("API 키")}
                      secret
                      stage={stage}
                      answer={answer}
                      setAnswer={setAnswer}
                      onSubmit={submitAnswer}
                    />
                  )}
                  {stage.instructions && (
                    <details className="onboarding-details">
                      <summary>{t("GJC 안내 보기")}</summary>
                      <small>{stage.instructions}</small>
                    </details>
                  )}
                </>
              )
            )}
            <button className="onboarding-text-button" type="button" onClick={backToProviders}>
              {t("다른 AI 고르기")}
            </button>
          </>
        )}

        {stage.stage === "ready" && (
          <>
            <span className="onboarding-done" aria-hidden="true">
              <Check size={18} />
            </span>
            <h1 id="onboarding-title">{t("준비됐습니다")}</h1>
            <p className="onboarding-lead">
              {!stage.switchedModel
                ? t`${stage.provider.name}에 로그인했습니다. 모델 선택에서 이 제공자의 모델을 고를 수 있습니다.`
                : reentry
                  ? t`${stage.provider.name} 추천 모델로 설정했습니다.`
                  : t`${stage.provider.name} 추천 모델로 설정했습니다. 작업할 폴더를 고르고 첫 대화를 시작하세요.`}
            </p>
            <button
              className="button-primary onboarding-primary"
              type="button"
              onClick={() => {
                onClose();
                if (!reentry) onStartConversation();
              }}
            >
              {reentry ? t("확인") : t("첫 대화 시작")}
            </button>
          </>
        )}

        {stage.stage !== "ready" && (
          <button className="onboarding-text-button onboarding-skip" type="button" onClick={dismiss}>
            {reentry ? t("닫기") : t("나중에 직접 설정할게요")}
          </button>
        )}
      </div>
    </div>
  );
}

function AnswerForm({
  label,
  secret,
  stage,
  answer,
  setAnswer,
  onSubmit,
}: {
  label: string;
  secret: boolean;
  stage: { answering: boolean };
  answer: string;
  setAnswer: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
}) {
  return (
    <form className="onboarding-answer" onSubmit={onSubmit}>
      <label>
        <small>{label}</small>
        <input
          type={secret ? "password" : "text"}
          value={answer}
          autoComplete="off"
          spellCheck={false}
          disabled={stage.answering}
          onChange={(event) => setAnswer(event.target.value)}
        />
      </label>
      <button className="button-primary" type="submit" disabled={stage.answering || !answer.trim()}>
        {stage.answering ? t("확인 중…") : t("확인")}
      </button>
    </form>
  );
}

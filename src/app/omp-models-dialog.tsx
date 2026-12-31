import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import {
  AudioLines,
  Check,
  Image as ImageIcon,
  LayoutGrid,
  List,
  MessageSquare,
  Mic,
  Scale,
  Search,
  Settings2,
  Sparkles,
  Zap,
} from "lucide-react";
import type {
  ModelKind,
  ModelSettingsChange,
  ModelSettingsModel,
  ModelRoleSource,
  ModelSettingsRole,
  ModelSettingsScope,
  ModelSettingsSnapshot,
} from "../../shared/model-settings";
import { t } from "../i18n";
import "./omp-models-dialog.css";

export interface OmpModelsDialogProps {
  load: (scope: ModelSettingsScope) => Promise<ModelSettingsSnapshot>;
  update: (change: ModelSettingsChange, scope?: ModelSettingsScope) => Promise<ModelSettingsSnapshot>;
  onSwitchModel?: (value: string) => Promise<void>;
  onClose: () => void;
  cached?: (scope: ModelSettingsScope) => ModelSettingsSnapshot | undefined;
  agentLabel?: string;
  initialView?: View;
}

type View = "roles" | "models";
type RoleTab = "all" | "chat" | "kind";
type KindFilter = "all" | "chat" | "fast" | "image" | "speech" | "dictation" | "search" | "judge" | "reasoning";
type Pick = { mode: "role" | "fallback"; role: string };
type Prompt = "thinking" | "compaction" | "new-role" | "save-preset" | "assign" | null;

type RoleRow = { type: "role"; role: ModelSettingsRole } | { type: "fallback"; role: ModelSettingsRole; index: number; model: string };

const FAST_TPS = 100;

const SOURCE_LABELS: Record<ModelRoleSource, string> = {
  session: "이 채팅",
  preset: "프리셋",
  global: "전역",
  default: "자동",
};

const KIND_FILTERS: { id: KindFilter; label: string; icon: ReactNode }[] = [
  { id: "chat", label: "채팅", icon: <MessageSquare size={13} /> },
  { id: "fast", label: "빠른 모델", icon: <Zap size={13} /> },
  { id: "image", label: "이미지 생성", icon: <ImageIcon size={13} /> },
  { id: "speech", label: "음성 합성", icon: <AudioLines size={13} /> },
  { id: "dictation", label: "받아쓰기", icon: <Mic size={13} /> },
  { id: "search", label: "웹 검색", icon: <Search size={13} /> },
  { id: "judge", label: "판정", icon: <Scale size={13} /> },
  { id: "reasoning", label: "추론", icon: <Sparkles size={13} /> },
];

const FAMILY_COLORS = ["#c2552d", "#8a7a1a", "#3f8f4e", "#3a7bd5", "#b8457a", "#7a5cc2", "#2b9a9a", "#b07a2a", "#5f6b7a", "#c23a3a"];
const ASSIGNED_COLOR = "#3a7bd5";

function kindMatches(model: ModelSettingsModel, filter: KindFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "fast":
      return (model.tokensPerSecond ?? 0) >= FAST_TPS;
    case "reasoning":
      return model.reasoning === true;
    case "speech":
      return model.kind === "tts";
    case "dictation":
      return model.kind === "stt";
    case "chat":
      return model.kind === "chat" || model.kind === "tiny";
    case "image":
      return model.imageGeneration === true || model.kind === "image";
    case "search":
      return model.webSearch === true || model.kind === "search";
    default:
      return model.kind === (filter satisfies ModelKind);
  }
}

function matchesQuery(model: ModelSettingsModel, needle: string): boolean {
  if (!needle) return true;
  const haystack = (model.value + " " + model.name + " " + (model.roles ?? []).map((role) => role.role).join(" ")).toLowerCase();
  return needle.split(/\s+/u).every((part) => haystack.includes(part));
}

function free(model: ModelSettingsModel | undefined): boolean {
  return model?.cost !== undefined && model.cost.input === 0 && model.cost.output === 0;
}

function trim(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(value < 10 ? 2 : 1).replace(/\.?0+$/u, "");
}

function grouped(value: number): string {
  return value.toLocaleString("en-US");
}

function roleLabel(role: ModelSettingsRole): string {
  if (role.id.length <= 3) return role.id.toUpperCase();
  return role.id.charAt(0).toUpperCase() + role.id.slice(1);
}

function roleDescription(role: ModelSettingsRole): string | undefined {
  return role.description && role.description.toLowerCase() !== role.id.toLowerCase() ? role.description : undefined;
}

function monogram(provider: string): string {
  const letters = provider.replace(/[^A-Za-z0-9]/gu, "");
  return letters.slice(0, 1).toUpperCase() + letters.slice(1, 2).toLowerCase() || "?";
}

function hue(text: string): number {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 360;
}

function ProviderMark({ provider }: { provider: string }) {
  return (
    <span className="omp-models-mark" style={{ background: "hsl(" + hue(provider) + " 62% 46%)" }} aria-hidden="true">
      {monogram(provider)}
    </span>
  );
}

export function OmpModelsDialog({ load, update, onSwitchModel, onClose, cached, agentLabel = "omp", initialView = "roles" }: OmpModelsDialogProps) {
  const [snapshot, setSnapshot] = useState<ModelSettingsSnapshot | null>(() => cached?.("session") ?? null);
  const [scope, setScope] = useState<ModelSettingsScope>("session");
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [applying, setApplying] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const busy = applying || refreshing;
  const writes = useRef(0);
  const [view, setView] = useState<View>(initialView);
  const [provider, setProvider] = useState<string | null>(null);
  const [kind, setKind] = useState<KindFilter>("all");
  const [query, setQuery] = useState("");
  const [roleTab, setRoleTab] = useState<RoleTab>("all");
  const [selectedModel, setSelectedModel] = useState<string | null>(() => snapshot?.currentModel ?? snapshot?.models[0]?.value ?? null);
  const [selectedRow, setSelectedRow] = useState<string>("role:default");
  const [pick, setPick] = useState<Pick | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [providerCursor, setProviderCursor] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<Prompt>(null);
  const [draft, setDraft] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let current = true;
    const before = writes.current;
    setRefreshing(true);
    load(scope).then(
      (value) => {
        if (!current) return;
        setRefreshing(false);
        if (writes.current !== before) return;
        setSnapshot(value);
        setSelectedModel((selected) => selected ?? value.currentModel ?? value.models[0]?.value ?? null);
      },
      (error: unknown) => {
        if (!current) return;
        setRefreshing(false);
        setLoadError(error instanceof Error ? error.message : String(error));
      },
    );
    return () => {
      current = false;
    };
  }, [load, scope]);

  const scoped = snapshot?.scope !== undefined;
  const choosingProvider = scoped && pick !== null && browsing && !query.trim();
  const sessionOnly = snapshot?.scope === "session";

  const apply = useCallback(
    async (change: ModelSettingsChange): Promise<boolean> => {
      writes.current += 1;
    setApplying(true);
      setActionError("");
      try {
        setSnapshot(await (scoped ? update(change, scope) : update(change)));
        return true;
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        setApplying(false);
      }
    },
    [update, scope, scoped],
  );

  const models = useMemo(() => snapshot?.models ?? [], [snapshot]);
  const byValue = useMemo(() => new Map(models.map((model) => [model.value, model])), [models]);
  const roles = useMemo(() => snapshot?.roles ?? [], [snapshot]);

  const visibleModels = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return models.filter((model) => (!provider || model.provider === provider) && kindMatches(model, kind) && matchesQuery(model, needle));
  }, [models, provider, kind, query]);
  const cursorHidden = scoped && pick !== null && !choosingProvider && !visibleModels.some((model) => model.value === selectedModel);
  const modelCursor = cursorHidden ? (visibleModels[0]?.value ?? null) : selectedModel;
  const recentCount = query || provider || kind !== "all" ? 0 : visibleModels.filter((model) => model.recent).length;

  const roleRows = useMemo(() => {
    const sections: { section: "chat" | "kind"; rows: RoleRow[] }[] = [];
    for (const section of ["chat", "kind"] as const) {
      if (roleTab !== "all" && roleTab !== section) continue;
      const rows: RoleRow[] = [];
      for (const role of roles.filter((entry) => entry.section === section)) {
        rows.push({ type: "role", role });
        role.fallbacks.forEach((model, index) => rows.push({ type: "fallback", role, index, model }));
      }
      sections.push({ section, rows });
    }
    return sections;
  }, [roles, roleTab]);
  const flatRoleRows = useMemo(() => roleRows.flatMap((section) => section.rows), [roleRows]);
  const selected = flatRoleRows.find((row) => rowKey(row) === selectedRow) ?? flatRoleRows[0];
  const selectedKey = selected && rowKey(selected);
  const selectedRole = selected?.role;
  const roleModelValue = selected?.type === "fallback" ? selected.model : selectedRole?.model ?? selectedRole?.autoModel;

  const detailValue = view === "models" ? modelCursor : roleModelValue;
  const detail = detailValue ? (byValue.get(detailValue) ?? byValue.get(detailValue.replace(/:[a-z]+$/u, ""))) : undefined;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (prompt) setPrompt(null);
      else if (pick && scoped && !choosingProvider) {
        setQuery("");
        setProvider(null);
        setBrowsing(true);
        searchRef.current?.focus();
      } else if (pick) {
        setPick(null);
        setView("roles");
      } else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, pick, prompt, scoped, choosingProvider]);

  useEffect(() => {
    if (view === "models") searchRef.current?.focus();
    else if (!prompt) dialogRef.current?.focus();
  }, [view, snapshot, prompt]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(".is-selected")?.scrollIntoView?.({ block: "nearest" });
  }, [modelCursor, selectedRow, providerCursor, choosingProvider, view]);

  function openPick(next: Pick): void {
    if (scoped && snapshot?.scope !== scope) return;
    setPick(next);
    setPrompt(null);
    setActionError("");
    setView("models");
    setQuery("");
    if (scoped) {
      setSelectedRow("role:" + next.role);
      setProvider(null);
      setKind("all");
      setBrowsing(true);
    }
    const role = roles.find((entry) => entry.id === next.role);
    const start = next.mode === "role" ? role?.model ?? role?.autoModel : undefined;
    setSelectedModel(start ?? selectedModel ?? models[0]?.value ?? null);
    setProviderCursor(byValue.get(start ?? "")?.provider ?? snapshot?.providers[0]?.id ?? null);
  }

  async function confirmPick(value: string): Promise<void> {
    if (!pick) return;
    const role = roles.find((entry) => entry.id === pick.role);
    const done =
      pick.mode === "role"
        ? await apply({ type: "role", role: pick.role, model: value, thinking: keptThinking(role, value) })
        : await apply({ type: "fallbacks", role: pick.role, chain: [...(role?.fallbacks ?? []), value] });
    if (!done) return;
    setSelectedRow(pick.mode === "role" ? "role:" + pick.role : "fallback:" + pick.role + ":" + (role?.fallbacks.length ?? 0));
    setPick(null);
    setView("roles");
  }

  function keptThinking(role: ModelSettingsRole | undefined, value: string): string | null {
    const thinking = role?.thinking ?? null;
    if (!scoped || !thinking) return thinking;
    return byValue.get(value)?.thinkingLevels?.includes(thinking) ? thinking : null;
  }

  async function switchModel(value: string): Promise<void> {
    if (!onSwitchModel) return;
    writes.current += 1;
    setApplying(true);
    setActionError("");
    try {
      await onSwitchModel(value);
      setSnapshot(await load(scope));
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setApplying(false);
    }
  }

  function primaryModelAction(value: string | null): void {
    if (!value) return;
    if (pick && scoped && !visibleModels.some((model) => model.value === value)) return;
    if (pick) void confirmPick(value);
    else setPrompt("assign");
  }

  function moveModel(step: number): void {
    if (visibleModels.length === 0) return;
    const index = visibleModels.findIndex((model) => model.value === modelCursor);
    const next = Math.min(visibleModels.length - 1, Math.max(0, (index < 0 ? -1 : index) + step));
    setSelectedModel(visibleModels[next]!.value);
  }

  function moveProvider(step: number): void {
    const ids = (snapshot?.providers ?? []).map((entry) => entry.id);
    if (ids.length === 0) return;
    const index = ids.indexOf(providerCursor ?? "");
    setProviderCursor(ids[Math.min(ids.length - 1, Math.max(0, (index < 0 ? -1 : index) + step))]!);
  }

  function moveRole(step: number): void {
    if (flatRoleRows.length === 0) return;
    const index = flatRoleRows.findIndex((row) => rowKey(row) === selectedKey);
    const next = Math.min(flatRoleRows.length - 1, Math.max(0, (index < 0 ? -1 : index) + step));
    setSelectedRow(rowKey(flatRoleRows[next]!));
  }

  function onDialogKey(event: ReactKeyboardEvent): void {
    if (prompt) return;
    if (event.target instanceof HTMLInputElement && event.target !== searchRef.current) return;
    if (event.nativeEvent.isComposing || applying) return;
    const onButton = event.target instanceof HTMLButtonElement && event.target.getAttribute("role") !== "option";
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (choosingProvider) moveProvider(step);
      else if (view === "models") moveModel(step);
      else moveRole(step);
    } else if (event.key === "Enter" && !onButton) {
      event.preventDefault();
      if (event.repeat) return;
      if (choosingProvider) {
        if (providerCursor) chooseProvider(providerCursor);
      } else if (view === "models") primaryModelAction(modelCursor);
      else if (selectedRole) openPick({ mode: "role", role: selectedRole.id });
    }
  }

  async function clearSelected(): Promise<void> {
    if (!selected) return;
    if (selected.type === "fallback") {
      const chain = selected.role.fallbacks.filter((_, index) => index !== selected.index);
      if (await apply({ type: "fallbacks", role: selected.role.id, chain })) setSelectedRow("role:" + selected.role.id);
      return;
    }
    await apply({ type: "role", role: selected.role.id, model: null });
  }

  async function toggleCycle(): Promise<void> {
    if (!selectedRole) return;
    const order = roles
      .filter((role) => role.cycle !== undefined)
      .sort((a, b) => (a.cycle ?? 0) - (b.cycle ?? 0))
      .map((role) => role.id);
    const next = order.includes(selectedRole.id) ? order.filter((id) => id !== selectedRole.id) : [...order, selectedRole.id];
    await apply({ type: "cycle", order: next });
  }

  async function nextPreset(): Promise<void> {
    const presets = snapshot?.presets ?? [];
    if (presets.length === 0) return;
    const index = snapshot?.activePreset ? presets.indexOf(snapshot.activePreset) : -1;
    await apply({ type: "apply-preset", name: presets[(index + 1) % presets.length]! });
  }

  async function submitPrompt(): Promise<void> {
    const value = draft.trim();
    if (prompt === "compaction") {
      if (!roleModelValue) return;
      const tokens = value ? Number(value.replace(/[,_\s]/gu, "")) : Number.NaN;
      if (value && (!Number.isFinite(tokens) || tokens <= 0)) {
        setActionError(t("토큰 수를 숫자로 입력하세요."));
        return;
      }
      if (await apply({ type: "compaction", model: roleModelValue, tokens: value ? Math.round(tokens) : null })) setPrompt(null);
    } else if (prompt === "new-role") {
      if (!/^[a-z][a-z0-9_-]{0,31}$/u.test(value)) {
        setActionError(t("역할 이름은 영문 소문자로 시작하고 영문 소문자·숫자·-·_만 씁니다."));
        return;
      }
      setPrompt(null);
      openPick({ mode: "role", role: value });
    } else if (prompt === "save-preset") {
      if (!value) return;
      if (await apply({ type: "save-preset", name: value })) setPrompt(null);
    }
  }

  function openPrompt(next: Exclude<Prompt, null>): void {
    setActionError("");
    setPrompt(next);
    if (next === "compaction") {
      const own = roleModelValue ? snapshot?.compaction.modelThresholds[roleModelValue] : undefined;
      setDraft(own ? String(own) : "");
    } else setDraft("");
  }

  function chooseProvider(id: string | null): void {
    setBrowsing(false);
    setProvider(id);
    setView("models");
    if (pick && id && byValue.get(selectedModel ?? "")?.provider !== id) setSelectedModel(null);
  }

  function changeScope(next: ModelSettingsScope): void {
    if (next === scope) return;
    setPrompt(null);
    setActionError("");
    setScope(next);
    const known = cached?.(next);
    if (known) setSnapshot(known);
  }

  function showRoles(): void {
    setPick(null);
    setPrompt(null);
    setView("roles");
  }

  if (loadError || !snapshot)
    return (
      <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
        <section className={"omp-models-dialog" + (loadError ? " is-loading" : "")} role="dialog" aria-modal="true" aria-label={t("모델")} onMouseDown={(event) => event.stopPropagation()}>
          <header className="omp-models-header">
            <Settings2 size={15} aria-hidden="true" />
            <strong>{t("모델")}</strong>
          </header>
          {loadError ? (
            <p className="omp-models-status diff-error">{loadError}</p>
          ) : (
            <div className="omp-models-status is-waiting" role="status" aria-label={t("{agent}에 모델 설정을 묻는 중…", { agent: agentLabel })}>
              <span className="mini-spinner" />
            </div>
          )}
          <footer className="omp-models-footer">
            <button type="button" className="button-secondary omp-models-push" onClick={onClose}>
              {t("닫기")}
            </button>
          </footer>
        </section>
      </div>
    );

  const providers = snapshot.providers;
  const offline = providers.filter((entry) => entry.signedIn === false && entry.models === 0);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        ref={dialogRef}
        tabIndex={-1}
        className="omp-models-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("모델")}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onDialogKey}
      >
        <header className="omp-models-header">
          <Settings2 size={15} aria-hidden="true" />
          <strong>{t("모델")}</strong>
          {view === "models" ? (
            <label className="omp-models-search">
              <input
                ref={searchRef}
                value={query}
                placeholder={
                  pick
                    ? pick.mode === "role"
                      ? t("{role} 역할에 쓸 모델 검색…", { role: pick.role })
                      : t("{role} 역할의 fallback 검색…", { role: pick.role })
                    : t("모델 검색…")
                }
                aria-label={t("모델 검색")}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          ) : (
            <span className="omp-models-subtitle">
              {scoped && !snapshot.activePreset ? null : (
                <>
                  {t("프리셋")} <b>{snapshot.activePreset ?? "custom"}</b> ·{" "}
                </>
              )}
              {!scoped
                ? t("비운 역할은 자동 선택으로 돌아갑니다")
                : sessionOnly
                  ? t("이 채팅의 하위 에이전트만 바뀝니다")
                  : snapshot.activePreset
                    ? t("이 채팅은 프리셋의 역할 모델을 먼저 씁니다")
                    : t("터미널의 GJC와 함께 쓰는 기본값입니다")}
            </span>
          )}
          <span className="omp-models-count">{choosingProvider ? providers.length : view === "models" ? visibleModels.length : flatRoleRows.length}</span>
        </header>
        <div className="omp-models-body">
          <nav className="omp-models-nav" aria-label={t("모델 분류")}>
            <button type="button" className={view === "roles" ? "is-active" : ""} onClick={showRoles}>
              <Sparkles size={13} aria-hidden="true" />
              <span>{t("역할")}</span>
              <small>{roles.length}</small>
            </button>
            <button
              type="button"
              className={view === "models" && !provider && !choosingProvider ? "is-active" : ""}
              onClick={() => chooseProvider(null)}
            >
              <List size={13} aria-hidden="true" />
              <span>{t("모든 모델")}</span>
              <small>{models.length}</small>
            </button>
            <h3>{t("제공자")}</h3>
            {providers
              .filter((entry) => !offline.includes(entry))
              .map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  className={view === "models" && provider === entry.id ? "is-active" : ""}
                  onClick={() => chooseProvider(entry.id)}
                >
                  <ProviderMark provider={entry.id} />
                  <span>{entry.id}</span>
                  {entry.signedIn && <i className="omp-models-signed" title={t("로그인됨")} />}
                  <small>{entry.models}</small>
                </button>
              ))}
            {offline.length > 0 && <h3>{t("로그인 안 됨")}</h3>}
            {offline.map((entry) => (
              <span key={entry.id} className="omp-models-nav-off">
                <ProviderMark provider={entry.id} />
                <span>{entry.id}</span>
                <i className="omp-models-off" aria-hidden="true" />
              </span>
            ))}
          </nav>
          {view === "models" && choosingProvider ? (
            <div className="omp-models-main is-providers">
              <div className="omp-models-table-head">
                <span>
                  {t("제공자")} <small>{providers.length}</small>
                </span>
                <span />
                <span>{t("모델")}</span>
                <span />
              </div>
              <div className="omp-models-list" ref={listRef} role="listbox" aria-label={t("제공자")}>
                {providers.map((entry) => {
                  const atCursor = entry.id === providerCursor;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="option"
                      aria-selected={atCursor}
                      className={"omp-models-row" + (atCursor ? " is-selected" : "")}
                      onClick={() => {
                        chooseProvider(entry.id);
                        searchRef.current?.focus();
                      }}
                    >
                      <ProviderMark provider={entry.id} />
                      <span className="omp-models-row-name">
                        <span className="omp-models-value">{entry.id}</span>
                      </span>
                      <span />
                      <span className="omp-models-num">{entry.models}</span>
                      <span />
                    </button>
                  );
                })}
              </div>
            </div>
          ) : view === "models" ? (
            <div className="omp-models-main">
              <div className="omp-models-filters" role="toolbar" aria-label={t("모델 종류")}>
                <button type="button" className={kind === "all" ? "is-active" : ""} onClick={() => setKind("all")}>
                  <LayoutGrid size={13} aria-hidden="true" />
                  <span>{t("전체")}</span>
                </button>
                {KIND_FILTERS.filter((filter) => kind === filter.id || models.some((model) => kindMatches(model, filter.id))).map((filter) => (
                  <button
                    key={filter.id}
                    type="button"
                    className={kind === filter.id ? "is-active" : ""}
                    title={t(filter.label)}
                    aria-label={t(filter.label)}
                    onClick={() => setKind(kind === filter.id ? "all" : filter.id)}
                  >
                    {filter.icon}
                  </button>
                ))}
              </div>
              <div className="omp-models-table-head">
                <span>
                  {recentCount > 0 ? t("최근") : t("모델")} <small>{recentCount > 0 ? recentCount : visibleModels.length}</small>
                </span>
                <span>Int</span>
                <span>t/s</span>
                <span />
              </div>
              <div className="omp-models-list" ref={listRef} role="listbox" aria-label={t("모델")}>
                {visibleModels.length === 0 && <p className="omp-models-empty">{t("맞는 모델이 없습니다.")}</p>}
                {visibleModels.map((model, index) => (
                  <div key={model.value} className="omp-models-row-wrap">
                    {recentCount > 0 && index === recentCount && (
                      <div className="omp-models-table-head is-inline">
                        <span>
                          {t("모델")} <small>{visibleModels.length - recentCount}</small>
                        </span>
                      </div>
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={model.value === modelCursor}
                      className={"omp-models-row" + (model.value === modelCursor ? " is-selected" : "") + (model.current ? " is-current" : "")}
                      disabled={scoped && pick !== null && applying}
                      onClick={() => (scoped && pick ? void confirmPick(model.value) : setSelectedModel(model.value))}
                      onDoubleClick={scoped ? undefined : () => (pick ? void confirmPick(model.value) : void switchModel(model.value))}
                    >
                      <ProviderMark provider={model.provider} />
                      <span className="omp-models-row-name">
                        <span className="omp-models-value">{model.value}</span>
                        {free(model) && <span className="omp-models-pill is-free">free</span>}
                        {(model.roles ?? [])
                          .filter((role) => !role.auto && role.role !== "default")
                          .map((role) => (
                            <span key={role.role} className="omp-models-pill is-role" data-role={role.role}>
                              <i aria-hidden="true" />
                              {role.role}
                            </span>
                          ))}
                      </span>
                      <span className="omp-models-num">{model.intelligence !== undefined ? Math.round(model.intelligence) : ""}</span>
                      <span className="omp-models-num">{model.tokensPerSecond !== undefined ? trim(Math.round(model.tokensPerSecond * 10) / 10) : ""}</span>
                      <span className="omp-models-check">{model.current && <Check size={13} aria-label={t("지금 모델")} />}</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="omp-models-main">
              <div className="omp-models-tabs" role="tablist" aria-label={scoped ? t("적용 범위") : t("역할 분류")}>
                {scoped
                  ? (
                      [
                        ["session", t("이 채팅")],
                        ["global", t("전역 기본값")],
                      ] as const
                    ).map(([id, label]) => (
                      <button key={id} type="button" role="tab" aria-selected={scope === id} className={scope === id ? "is-active" : ""} disabled={busy} onClick={() => changeScope(id)}>
                        {label}
                      </button>
                    ))
                  : (
                  [
                    ["all", t("전체"), roles.length],
                    ["chat", t("채팅"), roles.filter((role) => role.section === "chat").length],
                    ["kind", t("종류"), roles.filter((role) => role.section === "kind").length],
                  ] as const
                ).map(([id, label, count]) => (
                  <button key={id} type="button" role="tab" aria-selected={roleTab === id} className={roleTab === id ? "is-active" : ""} onClick={() => setRoleTab(id)}>
                    {label} <small>{count}</small>
                  </button>
                ))}
              </div>
              <div className="omp-models-list" ref={listRef} role="listbox" aria-label={t("역할")}>
                {roleRows.filter((section) => !scoped || section.rows.length > 0).map((section) => (
                  <div key={section.section}>
                    <div className="omp-models-table-head is-roles">
                      <span>
                        {section.section === "chat" ? t("채팅 역할") : t("종류 역할")} <small>{section.rows.filter((row) => row.type === "role").length}</small>
                      </span>
                      <span>{section.section === "chat" ? t("모델") : ""}</span>
                      <span>{section.section === "chat" ? t("생각") : ""}</span>
                    </div>
                    {section.rows.map((row) => {
                      const key = rowKey(row);
                      if (row.type === "fallback")
                        return (
                          <button
                            key={key}
                            type="button"
                            role="option"
                            aria-selected={key === selectedKey}
                            className={"omp-models-role-row is-fallback" + (key === selectedKey ? " is-selected" : "")}
                            onClick={() => setSelectedRow(key)}
                          >
                            <span className="omp-models-value" title={row.model}>
                              {row.model}
                            </span>
                          </button>
                        );
                      const role = row.role;
                      const description = roleDescription(role);
                      return (
                        <button
                          key={key}
                          type="button"
                          role="option"
                          aria-selected={key === selectedKey}
                          className={"omp-models-role-row" + (key === selectedKey ? " is-selected" : "")}
                          onClick={() => (scoped ? openPick({ mode: "role", role: role.id }) : setSelectedRow(key))}
                          onDoubleClick={scoped ? undefined : () => openPick({ mode: "role", role: role.id })}
                        >
                          <span className="omp-models-role-name">
                            <b>{roleLabel(role)}</b>
                            {role.cycle !== undefined && <span className="omp-models-pill is-cycle">cycle {role.cycle}</span>}
                            {description && <span className="omp-models-role-desc">{t(description)}</span>}
                            {sessionOnly && role.source && <span className="omp-models-pill">{t(SOURCE_LABELS[role.source])}</span>}
                          </span>
                          <span className="omp-models-role-model" title={role.model ?? role.autoModel}>
                            {role.model ?? (role.autoModel ? (scoped ? role.autoModel : "auto → " + role.autoModel) : "—")}
                          </span>
                          <span className="omp-models-role-thinking">{role.thinking ?? ""}</span>
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          )}
          <aside className="omp-models-detail" aria-label={t("자세히")}>
            {view === "models" && <ModelChart models={visibleModels} selected={selectedModel} onSelect={setSelectedModel} />}
            {detail ? (
              <ModelDetail
                model={detail}
                snapshot={snapshot}
                roles={roles}
                onToggleRole={
                  view === "models" && !pick && !busy
                    ? (roleId, assigned) =>
                        void apply(
                          assigned
                            ? { type: "role", role: roleId, model: null }
                            : { type: "role", role: roleId, model: detail.value, thinking: keptThinking(roles.find((role) => role.id === roleId), detail.value) },
                        )
                    : undefined
                }
              />
            ) : (
              view === "roles" && selectedRole && <p className="omp-models-empty">{t("이 역할은 비어 있습니다. 모델을 고르면 채워집니다.")}</p>
            )}
            {view === "roles" && selectedRole && (
              <dl className="omp-models-facts is-role">
                <dt>{t("역할")}</dt>
                <dd>{selectedRole.description ? t(selectedRole.description) : roleLabel(selectedRole)}</dd>
                <dt>{t("생각")}</dt>
                <dd>{selectedRole.thinking ?? "—"}</dd>
                <dt>{t("출처")}</dt>
                <dd>
                  {selectedRole.source
                    ? t(SOURCE_LABELS[sessionOnly ? selectedRole.source : selectedRole.model ? "global" : "default"])
                    : selectedRole.model
                      ? "configured"
                      : selectedRole.autoModel
                        ? "auto"
                        : "—"}
                </dd>
              </dl>
            )}
            {view === "roles" && selectedRole && selectedRole.fallbacks.length > 0 && (
              <div className="omp-models-chain">
                <h4>{t("Fallback 체인")}</h4>
                <ol>
                  {selectedRole.fallbacks.map((model) => (
                    <li key={model}>
                      <code>{model}</code>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </aside>
        </div>
        <footer className="omp-models-footer">
          {actionError && (
            <span className="omp-models-error" role="alert">
              {actionError}
            </span>
          )}
          {prompt === "thinking" && selectedRole ? (
            <div className="omp-models-prompt">
              <span>{t("{role} 생각 수준", { role: roleLabel(selectedRole) })}</span>
              {thinkingChoices(roleModelValue ? byValue.get(roleModelValue) : undefined, snapshot.thinkingLevels).map((level) => (
                <button
                  key={level}
                  type="button"
                  className={(selectedRole.thinking ?? "auto") === level ? "button-primary" : "button-secondary"}
                  disabled={busy || !(selectedRole.model ?? selectedRole.autoModel)}
                  onClick={() =>
                    void apply({
                      type: "role",
                      role: selectedRole.id,
                      model: selectedRole.model ?? selectedRole.autoModel ?? null,
                      thinking: level === "auto" ? null : level,
                    }).then((done) => done && setPrompt(null))
                  }
                >
                  {level}
                </button>
              ))}
              <button type="button" className="button-secondary omp-models-push" onClick={() => setPrompt(null)}>
                {t("취소")}
              </button>
            </div>
          ) : prompt === "assign" && selectedModel ? (
            <div className="omp-models-prompt">
              <span>{t("역할 지정")}</span>
              {roles.map((role) => {
                const assigned = role.model === selectedModel;
                return (
                  <button
                    key={role.id}
                    type="button"
                    className={assigned ? "button-primary" : "button-secondary"}
                    disabled={busy}
                    onClick={() =>
                      void apply(
                        assigned
                          ? { type: "role", role: role.id, model: null }
                          : { type: "role", role: role.id, model: selectedModel, thinking: keptThinking(role, selectedModel) },
                      )
                    }
                  >
                    {roleLabel(role)}
                  </button>
                );
              })}
              <button type="button" className="button-secondary omp-models-push" onClick={() => setPrompt(null)}>
                {t("완료")}
              </button>
            </div>
          ) : prompt ? (
            <form
              className="omp-models-prompt"
              onSubmit={(event) => {
                event.preventDefault();
                void submitPrompt();
              }}
            >
              <span>
                {prompt === "compaction"
                  ? t("{model} 압축 기준 (토큰, 비우면 전역 값)", { model: roleModelValue ?? "" })
                  : prompt === "new-role"
                    ? t("새 역할 이름")
                    : t("프리셋 이름")}
              </span>
              <input
                autoFocus
                value={draft}
                aria-label={prompt === "compaction" ? t("압축 기준") : prompt === "new-role" ? t("새 역할 이름") : t("프리셋 이름")}
                inputMode={prompt === "compaction" ? "numeric" : "text"}
                placeholder={prompt === "compaction" ? String(snapshot.compaction.thresholdTokens ?? "") : ""}
                onChange={(event) => setDraft(event.target.value)}
              />
              <button type="submit" className="button-primary" disabled={busy}>
                {t("확인")}
              </button>
              <button type="button" className="button-secondary" onClick={() => setPrompt(null)}>
                {t("취소")}
              </button>
            </form>
          ) : view === "roles" ? (
            <>
              {!sessionOnly && (
                  <button type="button" className="button-secondary" disabled={busy || !selectedRole} onClick={() => selectedRole && openPick({ mode: "fallback", role: selectedRole.id })}>
                    {t("fallback 추가")}
                  </button>
              )}
              <button
                type="button"
                className="button-secondary"
                disabled={busy || !selected || (selected.type === "role" && !selected.role.model)}
                onClick={() => void clearSelected()}
              >
                {t("비우기")}
              </button>
              {!sessionOnly && (
                  <button type="button" className="button-secondary" disabled={busy || !(selectedRole?.model ?? selectedRole?.autoModel)} onClick={() => openPrompt("thinking")}>
                    {t("생각 수준")}
                  </button>
              )}
              {!scoped && (
                <>
                  <button type="button" className="button-secondary" disabled={busy || !roleModelValue} onClick={() => openPrompt("compaction")}>
                    {t("압축 기준")}
                  </button>
                  <button type="button" className="button-secondary" disabled={busy || !selectedRole || selectedRole.section !== "chat"} onClick={() => void toggleCycle()}>
                    {selectedRole?.cycle !== undefined ? t("순환에서 빼기") : t("순환에 넣기")}
                  </button>
                  <button type="button" className="button-secondary" disabled={busy} onClick={() => openPrompt("new-role")}>
                    {t("새 역할")}
                  </button>
                  <button type="button" className="button-secondary" disabled={busy} onClick={() => openPrompt("save-preset")}>
                    {t("프리셋 저장")}
                  </button>
                  <button type="button" className="button-secondary" disabled={busy || snapshot.presets.length === 0} onClick={() => void nextPreset()}>
                    {t("다음 프리셋")}
                  </button>
                </>
              )}
              <button type="button" className="button-secondary omp-models-push" onClick={onClose}>
                {t("닫기")}
              </button>
              {!scoped && (
                <button type="button" className="button-primary" disabled={busy || !selectedRole} onClick={() => selectedRole && openPick({ mode: "role", role: selectedRole.id })}>
                  {t("모델 고르기")}
                </button>
              )}
            </>
          ) : (
            <>
              {pick && (
                <span className="omp-models-picking">
                  {pick.mode === "role"
                    ? t("{role} 역할에 쓸 모델을 고르세요", { role: pick.role })
                    : t("{role} 역할에 fallback을 더합니다", { role: pick.role })}
                </span>
              )}
              {scoped && pick?.mode === "role" && (
                <>
                  {!sessionOnly && (
                    <button type="button" className="button-secondary" disabled={busy} onClick={() => openPick({ mode: "fallback", role: pick.role })}>
                      {t("fallback 추가")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={busy || !selectedRole?.model}
                    onClick={() => void apply({ type: "role", role: pick.role, model: null }).then((done) => done && showRoles())}
                  >
                    {t("비우기")}
                  </button>
                  {!sessionOnly && (
                    <button
                      type="button"
                      className="button-secondary"
                      disabled={busy || !selectedRole?.model}
                      onClick={() => {
                        showRoles();
                        openPrompt("thinking");
                      }}
                    >
                      {t("생각 수준")}
                    </button>
                  )}
                </>
              )}
              {!pick && onSwitchModel && (
                <button
                  type="button"
                  className="button-secondary"
                  disabled={busy || !selectedModel || byValue.get(selectedModel)?.current === true}
                  onClick={() => selectedModel && void switchModel(selectedModel)}
                >
                  {t("이 대화에 쓰기")}
                </button>
              )}
              <button type="button" className="button-secondary omp-models-push" onClick={() => (pick ? showRoles() : onClose())}>
                {pick ? t("취소") : t("닫기")}
              </button>
              {!(scoped && pick) && (
                <button type="button" className="button-primary" disabled={busy || !selectedModel} onClick={() => primaryModelAction(selectedModel)}>
                  {pick ? (pick.mode === "role" ? t("이 모델로 지정") : t("fallback으로 추가")) : t("역할 지정")}
                </button>
              )}
            </>
          )}
        </footer>
      </section>
    </div>
  );
}

function rowKey(row: RoleRow): string {
  return row.type === "role" ? "role:" + row.role.id : "fallback:" + row.role.id + ":" + row.index;
}

function thinkingChoices(model: ModelSettingsModel | undefined, levels: string[]): string[] {
  const own = model?.thinkingLevels?.filter((level) => level !== "auto");
  return ["auto", ...(own && own.length > 0 ? own : levels.filter((level) => level !== "auto"))];
}

function ModelDetail({
  model,
  snapshot,
  roles,
  onToggleRole,
}: {
  model: ModelSettingsModel;
  snapshot: ModelSettingsSnapshot;
  roles: ModelSettingsRole[];
  onToggleRole?: ((role: string, assigned: boolean) => void) | undefined;
}) {
  const own = snapshot.compaction.modelThresholds[model.value];
  const threshold = own ?? snapshot.compaction.thresholdTokens;
  const filled = new Map((model.roles ?? []).map((role) => [role.role, role.auto === true]));
  const slash = model.value.indexOf("/");
  return (
    <div className="omp-models-detail-body">
      <h3 className="omp-models-detail-title">{slash > 0 ? model.value.slice(slash + 1) : model.value}</h3>
      <p className="omp-models-detail-id" title={model.value}>
        {model.value}
      </p>
      <div className="omp-models-badges">
        {model.current && <span className="omp-models-pill is-current">current</span>}
        {model.reasoning && <span className="omp-models-pill">reasoning</span>}
        {free(model) && <span className="omp-models-pill is-free">free</span>}
      </div>
      <dl className="omp-models-facts">
        {model.contextWindow !== undefined && (
          <>
            <dt>{t("컨텍스트")}</dt>
            <dd>{grouped(model.contextWindow)}</dd>
          </>
        )}
        {threshold !== undefined && (
          <>
            <dt>{t("압축 시점")}</dt>
            <dd>
              {grouped(threshold)} <small>· {own !== undefined ? t("이 모델 값") : "fixed · global"}</small>
            </dd>
          </>
        )}
        {model.maxOutput !== undefined && (
          <>
            <dt>{t("최대 출력")}</dt>
            <dd>{grouped(model.maxOutput)}</dd>
          </>
        )}
        {model.cost && (
          <>
            <dt>{t("가격")}</dt>
            <dd>{free(model) ? "free" : "$" + trim(model.cost.input) + " / $" + trim(model.cost.output) + " · M"}</dd>
          </>
        )}
        {model.tokensPerSecond !== undefined && (
          <>
            <dt>{t("속도")}</dt>
            <dd>{trim(Math.round(model.tokensPerSecond * 10) / 10)} t/s</dd>
          </>
        )}
        {model.intelligence !== undefined && (
          <>
            <dt>{t("지능")}</dt>
            <dd>{trim(Math.round(model.intelligence * 10) / 10)}</dd>
          </>
        )}
        {model.input && model.input.length > 0 && (
          <>
            <dt>{t("입력")}</dt>
            <dd>{model.input.join(", ")}</dd>
          </>
        )}
        {model.reasoning !== undefined && (
          <>
            <dt>{t("추론")}</dt>
            <dd>{model.reasoning ? "yes" : "no"}</dd>
          </>
        )}
      </dl>
      <div className="omp-models-role-chips">
        <h4>{t("역할")}</h4>
        <div>
          {roles.map((role) => {
            const state = filled.get(role.id);
            const assigned = state === false;
            const className = "omp-models-chip" + (assigned ? " is-assigned" : state === true ? " is-auto" : "");
            return onToggleRole ? (
              <button
                key={role.id}
                type="button"
                className={className}
                title={assigned ? t("눌러서 이 역할에서 빼기") : t("눌러서 이 역할에 지정")}
                onClick={() => onToggleRole(role.id, assigned)}
              >
                {role.id}
              </button>
            ) : (
              <span key={role.id} className={className}>
                {role.id}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ModelChart({ models, selected, onSelect }: { models: ModelSettingsModel[]; selected: string | null; onSelect: (value: string) => void }) {
  const points = useMemo(() => models.filter((model) => model.intelligence !== undefined), [models]);
  const families = useMemo(() => {
    const seen = new Map<string, string>();
    for (const model of points) {
      const family = model.family ?? model.provider;
      if (!seen.has(family)) seen.set(family, FAMILY_COLORS[seen.size % FAMILY_COLORS.length]!);
    }
    return seen;
  }, [points]);
  if (points.length === 0) return null;
  const width = 260;
  const height = 170;
  const left = 26;
  const bottom = 18;
  const priceOf = (model: ModelSettingsModel): number => (model.cost ? (model.cost.input + model.cost.output) / 2 : 0);
  const paid = points.map(priceOf).filter((price) => price > 0);
  const minLog = Math.log10(Math.max(0.01, Math.min(1, ...paid) / 2));
  const maxLog = Math.log10(Math.max(10, ...paid) * 1.5);
  const maxInt = Math.max(60, ...points.map((model) => model.intelligence ?? 0));
  const span = width - left - 12;
  const xOfPrice = (price: number): number => left + 4 + ((Math.log10(price) - minLog) / (maxLog - minLog)) * span;
  const x = (model: ModelSettingsModel): number => (priceOf(model) > 0 ? xOfPrice(priceOf(model)) : left + 4);
  const y = (model: ModelSettingsModel): number => height - bottom - ((model.intelligence ?? 0) / maxInt) * (height - bottom - 8);
  const assigned = (model: ModelSettingsModel): boolean => (model.roles ?? []).some((role) => !role.auto);
  const labelled: ModelSettingsModel[] = [];
  for (const model of [...points.filter((entry) => entry.value === selected), ...points.filter((entry) => entry.value !== selected && assigned(entry))]) {
    if (labelled.length >= 5) break;
    if (labelled.some((other) => Math.abs(y(other) - y(model)) < 10 && Math.abs(x(other) - x(model)) < 70)) continue;
    labelled.push(model);
  }
  const yTicks = [0, 20, 40, 60].filter((tick) => tick <= maxInt);
  return (
    <figure className="omp-models-chart">
      <svg viewBox={"0 0 " + width + " " + height} role="img" aria-label={t("지능 대비 가격")}>
        <text x={2} y={10} className="omp-models-axis">
          Int
        </text>
        {yTicks.map((tick) => {
          const ty = height - bottom - (tick / maxInt) * (height - bottom - 8);
          return (
            <g key={tick}>
              <line x1={left} x2={width} y1={ty} y2={ty} className="omp-models-grid" />
              <text x={left - 4} y={ty + 3} textAnchor="end" className="omp-models-axis">
                {tick}
              </text>
            </g>
          );
        })}
        {[1, 10]
          .filter((price) => Math.log10(price) > minLog && Math.log10(price) < maxLog)
          .map((price) => (
            <g key={price}>
              <line x1={xOfPrice(price)} x2={xOfPrice(price)} y1={4} y2={height - bottom} className="omp-models-grid" />
              <text x={xOfPrice(price)} y={height - 4} textAnchor="middle" className="omp-models-axis">
                {"$" + price}
              </text>
            </g>
          ))}
        <text x={width - 2} y={height - 4} textAnchor="end" className="omp-models-axis">
          $/M
        </text>
        {points.map((model) => {
          const isSelected = model.value === selected;
          const color = assigned(model) ? ASSIGNED_COLOR : families.get(model.family ?? model.provider);
          return (
            <circle
              key={model.value}
              cx={x(model)}
              cy={y(model)}
              r={isSelected ? 6 : assigned(model) ? 4.5 : 3.5}
              fill={color}
              fillOpacity={isSelected || assigned(model) ? 0.95 : 0.45}
              stroke={isSelected ? "var(--text-primary)" : "none"}
              strokeWidth={1.5}
              onClick={() => onSelect(model.value)}
            >
              <title>{model.value}</title>
            </circle>
          );
        })}
        {labelled.map((model) => (
          <text key={model.value} x={x(model) + 7} y={y(model) + 3} className="omp-models-point-label">
            {model.name.length > 18 ? model.name.slice(0, 17) + "…" : model.name}
          </text>
        ))}
      </svg>
      <figcaption className="omp-models-legend">
        <span>
          <i style={{ background: ASSIGNED_COLOR }} />
          Assigned
        </span>
        {[...families.entries()].slice(0, 6).map(([family, color]) => (
          <span key={family}>
            <i style={{ background: color }} />
            {family}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

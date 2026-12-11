import { TriangleAlert } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "../i18n";
import { sameResetKeys } from "./render-failure";

/**
 * Keeps one card that threw while drawing from taking the window with it.
 *
 * Inspired by OpenBot's tool-boundary.tsx (MIT): a card that cannot be drawn is replaced by a plain
 * line of its own, the rest of the conversation stays, and new input gives it another chance.
 */

interface GuardProps {
  /** For the console: which card failed. */
  name: string;
  /** What the card draws from. When it changes, a card that failed is drawn again. */
  resetKeys?: readonly unknown[];
  fallback: ReactNode;
  children?: ReactNode;
}

interface GuardState {
  failed: boolean;
  keys: readonly unknown[] | undefined;
}

class Guard extends Component<GuardProps, GuardState> {
  state: GuardState = { failed: false, keys: this.props.resetKeys };

  static getDerivedStateFromError(): Partial<GuardState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: GuardProps, state: GuardState): Partial<GuardState> | null {
    if (sameResetKeys(props.resetKeys, state.keys)) return null;
    // New input: a row is often half-written while its call streams, so a failure is not final.
    return { keys: props.resetKeys, failed: false };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // The failure is kept out of the conversation and kept for whoever fixes it.
    console.error("[peacock] a card failed to render:", this.props.name, error, info.componentStack);
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * A boundary around one card, one message's formatting or one diagram. `fallback` is drawn in its
 * place when drawing throws. It is guarded in turn, so a fallback built from the same data that
 * broke the card ends as the plain line below instead of taking the conversation down.
 */
export function CardBoundary({
  name,
  resetKeys,
  fallback,
  children,
}: {
  name: string;
  resetKeys?: readonly unknown[];
  fallback: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Guard
      name={name}
      resetKeys={resetKeys}
      fallback={
        <Guard name={`${name} (fallback)`} resetKeys={resetKeys} fallback={<PlainFailureLine />}>
          {fallback}
        </Guard>
      }
    >
      {children}
    </Guard>
  );
}

/** The last line a failed card can show: it names nothing, so nothing in it can fail. */
export function PlainFailureLine() {
  return (
    <p className="render-failed" role="note" data-render-failed="plain">
      <TriangleAlert size={13} aria-hidden="true" />
      <span>{t("이 항목을 표시하지 못했습니다. 나머지 대화는 그대로입니다.")}</span>
    </p>
  );
}

/** A message whose formatting failed, as the text it was written in. */
export function PlainTextFallback({ text }: { text: string }) {
  return (
    <div className="render-failed-text" data-render-failed="text">
      {text}
    </div>
  );
}

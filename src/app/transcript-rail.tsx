import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { t, useLanguage } from "../i18n";
import {
  TRANSCRIPT_RAIL_MIN_TURNS,
  railKeyTarget,
  sameTurns,
  scrollTopToShow,
  transcriptRailFits,
  type TranscriptTurn,
} from "./transcript-turns";

export interface TranscriptRailProps {
  turns: readonly TranscriptTurn[];
  /** The id of the turn being read. */
  activeId: string | null;
  onJump: (turn: TranscriptTurn) => void;
}

/**
 * Redraws only when what the rail shows has changed. The transcript re-renders on every
 * streamed chunk and rebuilds its turns each time.
 */
export function sameRail(a: TranscriptRailProps, b: TranscriptRailProps): boolean {
  return a.activeId === b.activeId && a.onJump === b.onJump && sameTurns(a.turns, b.turns);
}

function focusVisible(element: HTMLElement): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/**
 * A rail in the margin beside the conversation: a tick per turn, the one being read drawn
 * longer. Resting on a tick (or reaching it with the arrow keys) previews its turn -- what the
 * person sent and the start of the answer -- and choosing it goes there.
 *
 * It is drawn only once there is more than one turn to move between, and only in a pane wide
 * enough to hold it clear of the messages; it takes its parent as the pane and measures that.
 * Only the tick being read is a tab stop, and the arrow keys move along the rest: a long
 * conversation would otherwise put a hundred stops between the transcript and the composer.
 */
export const TranscriptRail = memo(function TranscriptRail({
  turns,
  activeId,
  onJump,
}: TranscriptRailProps) {
  // The rail redraws only when its props change, so a change of language is read here.
  useLanguage();
  const visible = turns.length >= TRANSCRIPT_RAIL_MIN_TURNS;
  const navRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const previewId = useId();
  const [roomy, setRoomy] = useState(false);
  const [preview, setPreview] = useState<{ id: string; top: number } | null>(null);

  useLayoutEffect(() => {
    const pane = navRef.current?.parentElement;
    if (!visible || !pane) return;
    const measure = (): void => setRoomy(transcriptRailFits(pane.offsetWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [visible]);

  // A long conversation's rail scrolls; keep the tick being read on it. Set on the list itself:
  // scrollIntoView would move every scrollable ancestor as well.
  useEffect(() => {
    const list = listRef.current;
    if (!list || activeId === null) return;
    const item = Array.from(list.children).find(
      (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.turn === activeId,
    );
    if (!item) return;
    list.scrollTop = scrollTopToShow(list.scrollTop, list.clientHeight, item.offsetTop, item.offsetHeight);
  }, [activeId, visible]);

  if (!visible) return null;

  const tabStopId = activeId ?? turns[turns.length - 1]?.id;
  const previewed = preview ? turns.find((turn) => turn.id === preview.id) : undefined;

  function show(turn: TranscriptTurn, event: SyntheticEvent<HTMLElement>): void {
    const nav = navRef.current;
    if (!nav) return;
    const tick = event.currentTarget.getBoundingClientRect();
    const box = nav.getBoundingClientRect();
    // Centered on the tick, and kept clear of the rail's own ends so the card is never cut off.
    const top = Math.min(Math.max(tick.top - box.top + tick.height / 2, 56), Math.max(56, box.height - 56));
    setPreview({ id: turn.id, top });
  }

  function onListKeyDown(event: KeyboardEvent<HTMLOListElement>): void {
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
    const index = buttons.findIndex((button) => button === document.activeElement);
    if (index < 0) return;
    const target = railKeyTarget(event.key, index, buttons.length);
    if (target === null) return;
    event.preventDefault();
    buttons[target]?.focus();
  }

  return (
    <nav
      ref={navRef}
      className="transcript-rail"
      aria-label={t("대화 턴")}
      data-room={roomy ? "true" : "false"}
    >
      <ol ref={listRef} className="transcript-rail__list" onKeyDown={onListKeyDown}>
        {turns.map((turn, index) => {
          const current = turn.id === activeId;
          const prompt = turn.prompt || t("첨부 파일");
          return (
            <li key={turn.id} data-turn={turn.id}>
              <button
                type="button"
                className="transcript-rail__mark"
                aria-current={current ? "true" : undefined}
                aria-label={t`요청 ${index + 1}: ${prompt}`}
                aria-describedby={preview?.id === turn.id ? previewId : undefined}
                tabIndex={turn.id === tabStopId ? 0 : -1}
                onClick={() => {
                  setPreview(null);
                  onJump(turn);
                }}
                onMouseEnter={(event) => show(turn, event)}
                onMouseLeave={() => setPreview(null)}
                onFocus={(event) => {
                  if (focusVisible(event.currentTarget)) show(turn, event);
                }}
                onBlur={() => setPreview(null)}
              >
                <span className="transcript-rail__tick" />
              </button>
            </li>
          );
        })}
      </ol>
      {previewed && preview && (
        <div id={previewId} role="tooltip" className="transcript-rail__preview" style={{ top: preview.top }}>
          <p className="transcript-rail__prompt">{previewed.prompt || t("첨부 파일")}</p>
          {previewed.reply && <p className="transcript-rail__reply">{previewed.reply}</p>}
        </div>
      )}
    </nav>
  );
}, sameRail);

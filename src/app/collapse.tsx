import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

/**
 * The height a collapse box is held at: nothing when closed, what the content measured while it is
 * open, and `auto` for an open box that could not be measured (a hidden screen reads 0), so open
 * content is never clipped to nothing.
 */
export function collapseTarget(open: boolean, measured: number): number | "auto" {
  if (!open) return 0;
  return measured > 0 ? measured : "auto";
}

/**
 * A box that opens and closes by growing and shrinking instead of appearing in one frame.
 *
 * The composer's attachment row is more than a line tall, and it used to arrive on the frame a
 * screenshot was pasted, pushing the line being typed down by that much. The height is measured and
 * moved to with a CSS transition (`App.css`, `.composer-collapse`, which the reduced-motion
 * preference turns off), so the box eases to the size its content has.
 *
 * Measuring rather than animating to `auto`: a transition cannot start from or end at `auto`, and
 * when the content leaves with the close, an `auto` box is already empty. The last measured height
 * is kept through the close so the box has a real number to leave from. The caller's content may
 * unmount as it closes; whatever stays in a closed box is made inert.
 *
 * The idea (a box that measures its content and eases between that height and zero) follows OpenBot
 * (MIT, CopilotKit/openbot), app/src/components/channels/composer/collapse.tsx. This version has no
 * animation library; see THIRD_PARTY_NOTICES.md.
 */
export function Collapse({
  open,
  children,
  className,
}: {
  open: boolean;
  children: ReactNode;
  /** For the content, not the box that animates: that one owns its overflow. */
  className?: string;
}) {
  const content = useRef<HTMLDivElement>(null);
  // Mounted open there is nothing to ease from, so it starts at its natural height.
  const [height, setHeight] = useState<number | "auto">(open ? "auto" : 0);
  // Read by the observer, which may report after a commit that closed the box: the empty box it
  // would then measure is not a height to keep.
  const openRef = useRef(open);

  // Before paint, so the first frame already has the number to move to. A layout effect only runs on
  // a commit, which is the state the DOM is really in.
  useLayoutEffect(() => {
    openRef.current = open;
    setHeight(collapseTarget(open, open ? (content.current?.offsetHeight ?? 0) : 0));
  }, [open]);

  // A thumbnail finishing, a name wrapping, the window narrowing: the content changes size while the
  // box stays open, and only the observer sees it.
  useEffect(() => {
    const element = content.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (openRef.current) setHeight(collapseTarget(true, element.offsetHeight));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="composer-collapse" style={{ height }} inert={!open}>
      <div className={className ? `composer-collapse-content ${className}` : "composer-collapse-content"} ref={content}>
        {children}
      </div>
    </div>
  );
}

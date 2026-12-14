import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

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
  className?: string;
}) {
  const content = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | "auto">(open ? "auto" : 0);
  const openRef = useRef(open);

  useLayoutEffect(() => {
    openRef.current = open;
    setHeight(collapseTarget(open, open ? (content.current?.offsetHeight ?? 0) : 0));
  }, [open]);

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

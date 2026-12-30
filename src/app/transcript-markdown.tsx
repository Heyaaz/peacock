import ReactMarkdown from "react-markdown";
import { streamingMarkdownState } from "../transcript-utils";
import { MarkdownLink, markdownUrlTransform } from "./markdown-link";
import { MARKDOWN_REMARK_PLUGINS } from "./markdown-plugins";
import { isValidElement, memo, useEffect, useRef, useState } from "react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { CodeCopyButton } from "./code-copy-button";
import { DiffBlock } from "./diff-block";
import { MermaidBlock } from "./mermaid-diagram";
import { CardBoundary, PlainTextFallback } from "./render-boundary";
import { isDiffLanguage, parseUnifiedDiff } from "./unified-diff";

function codeBlockText(children: ReactNode): string {
  if (typeof children === "string") return children.replace(/\n$/u, "");
  if (Array.isArray(children))
    return children.map((child) => codeBlockText(child)).join("");
  return "";
}

export function codeBlockView(
  { children, ...rest }: ComponentPropsWithoutRef<"pre">,
  diagrams: boolean,
) {
  const codeChild =
    isValidElement<{ className?: string; children?: ReactNode }>(children)
      ? children
      : null;
  const language = codeChild?.props.className?.match(/language-(\S+)/u)?.[1];
  const text = codeBlockText(codeChild?.props.children ?? children);
  if (isDiffLanguage(language)) {
    const diff = parseUnifiedDiff(text);
    if (diff.rowCount > 0) return <DiffBlock text={text} diff={diff} />;
  }
  const pre = <pre {...rest}>{children}</pre>;
  const block = (
    <div className="code-block">
      <header>
        <span className="code-block-lang">{language ?? "text"}</span>
        <CodeCopyButton text={text} />
      </header>
      {pre}
    </div>
  );
  if (diagrams && language === "mermaid")
    return (
      <CardBoundary name="mermaid" resetKeys={[text]} fallback={block}>
        <MermaidBlock source={text} fallback={block} sourcePre={pre} />
      </CardBoundary>
    );
  return block;
}

const MARKDOWN_COMPONENTS = {
  a: MarkdownLink,
  pre: (props: ComponentPropsWithoutRef<"pre">) => codeBlockView(props, true),
};

const STREAMING_MARKDOWN_COMPONENTS = {
  a: MarkdownLink,
  pre: (props: ComponentPropsWithoutRef<"pre">) => codeBlockView(props, false),
};

export const MarkdownBody = memo(function MarkdownBody({
  children,
  streaming = false,
}: {
  children: string;
  streaming?: boolean;
}) {
  return (
    <CardBoundary name="markdown" resetKeys={[children]} fallback={<PlainTextFallback text={children} />}>
      <ReactMarkdown
        remarkPlugins={MARKDOWN_REMARK_PLUGINS}
        urlTransform={markdownUrlTransform}
        components={streaming ? STREAMING_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS}
      >
        {children}
      </ReactMarkdown>
    </CardBoundary>
  );
});

export const STREAMING_PENDING_THROTTLE_CHARS = 2048;
export const STREAMING_PENDING_THROTTLE_MS = 120;

function useThrottledPending(boundary: number, pending: string): string {
  const [displayed, setDisplayed] = useState<{
    boundary: number;
    text: string;
  }>({ boundary, text: pending });
  const lastFlushRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latestRef = useRef({ boundary, text: pending });

  const immediate =
    pending === displayed.text ||
    displayed.text.length === 0 ||
    boundary !== displayed.boundary ||
    pending.length <= STREAMING_PENDING_THROTTLE_CHARS ||
    !pending.startsWith(displayed.text);

  if (
    immediate &&
    (displayed.boundary !== boundary || displayed.text !== pending)
  ) {
    setDisplayed({ boundary, text: pending });
  }

  const rendered = immediate ? pending : displayed.text;

  useEffect(() => {
    latestRef.current = { boundary, text: pending };
    if (immediate) {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
      lastFlushRef.current = Date.now();
      return;
    }
    if (timerRef.current !== undefined) return;
    const elapsed = Date.now() - lastFlushRef.current;
    const delay = Math.max(0, STREAMING_PENDING_THROTTLE_MS - elapsed);
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      lastFlushRef.current = Date.now();
      setDisplayed(latestRef.current);
    }, delay);
  }, [boundary, immediate, pending]);

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    },
    [],
  );

  return rendered;
}

export function StreamingMarkdown({ content }: { content: string }) {
  const stateRef = useRef<
    ReturnType<typeof streamingMarkdownState> | undefined
  >(undefined);
  const state = streamingMarkdownState(content, stateRef.current);
  stateRef.current = state;
  const renderedPending = useThrottledPending(state.boundary, state.pending);

  return (
    <>
      {state.blocks.map((block, index) => (
        <MarkdownBody key={index} streaming>
          {block}
        </MarkdownBody>
      ))}
      {renderedPending ? (
        <MarkdownBody streaming>{renderedPending}</MarkdownBody>
      ) : null}
    </>
  );
}

import ReactMarkdown from "react-markdown";
import { streamingMarkdownState } from "../transcript-utils";
import { MarkdownLink, markdownUrlTransform } from "./markdown-link";
import { MARKDOWN_REMARK_PLUGINS } from "./markdown-plugins";
import { isValidElement, memo, useRef } from "react";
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

function codeBlockView(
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

export function StreamingMarkdown({ content }: { content: string }) {
  const stateRef = useRef<
    ReturnType<typeof streamingMarkdownState> | undefined
  >(undefined);
  const state = streamingMarkdownState(content, stateRef.current);
  stateRef.current = state;
  return (
    <>
      {state.blocks.map((block, index) => (
        <MarkdownBody key={index} streaming>
          {block}
        </MarkdownBody>
      ))}
      {state.pending ? (
        <MarkdownBody streaming>{state.pending}</MarkdownBody>
      ) : null}
    </>
  );
}

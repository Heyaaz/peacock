import type { Element, ElementContent, Root } from "hast";
import { createContext, memo, useContext, useEffect, useRef, useState } from "react";
import type { ComponentPropsWithoutRef, MouseEvent } from "react";
import ReactMarkdown from "react-markdown";
import type { Options } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { t } from "../i18n";
import { MarkdownLink, filePathFromHref, markdownUrlTransform } from "./markdown-link";
import { MARKDOWN_REMARK_PLUGINS } from "./markdown-plugins";
import { CardBoundary, PlainTextFallback } from "./render-boundary";
import { codeBlockView } from "./transcript-markdown";

export const DocumentImageContext = createContext<((path: string) => Promise<string>) | null>(null);

const ID_PREFIX = "user-content-";
const IMAGE_FILE_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico)$/iu;
const FRONT_MATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u;
const ALERT_RE = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n|$)/iu;

const { href: _href, src: _src, ...checkedProtocols } = defaultSchema.protocols ?? {};
const DOCUMENT_SCHEMA = {
  ...defaultSchema,
  protocols: checkedProtocols,
  tagNames: (defaultSchema.tagNames ?? []).filter((name) => name !== "source"),
};

export function splitFrontMatter(text: string): { frontMatter?: string; body: string } {
  const match = FRONT_MATTER_RE.exec(text);
  if (!match?.[1] || !/^[\w-]+[ \t]*:/u.test(match[1].trimStart())) return { body: text };
  return { frontMatter: match[1], body: text.slice(match[0].length) };
}

export function documentUrlTransform(url: string, key: string): string {
  return key === "src" && /^data:image\//iu.test(url) ? url : markdownUrlTransform(url);
}

function textOf(node: ElementContent): string {
  if (node.type === "text") return node.value;
  return node.type === "element" ? node.children.map(textOf).join("") : "";
}

function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replace(/ /gu, "-");
}

function markAlert(quote: Element): void {
  const paragraph = quote.children.find((child): child is Element => child.type === "element");
  const first = paragraph?.tagName === "p" ? paragraph.children[0] : undefined;
  if (!paragraph || first?.type !== "text") return;
  const kind = ALERT_RE.exec(first.value)?.[1]?.toLowerCase();
  if (!kind) return;
  first.value = first.value.replace(ALERT_RE, "");
  if (!first.value && paragraph.children.length === 1)
    quote.children = quote.children.filter((child) => child !== paragraph);
  quote.properties.className = ["md-alert", `md-alert--${kind}`];
  quote.children.unshift({
    type: "element",
    tagName: "p",
    properties: { className: ["md-alert__title"] },
    children: [{ type: "text", value: kind.charAt(0).toUpperCase() + kind.slice(1) }],
  });
}

function rehypeDocument() {
  return (tree: Root): void => {
    const used = new Map<string, number>();
    const walk = (parent: Root | Element): void => {
      for (const node of parent.children) {
        if (node.type !== "element") continue;
        if (/^h[1-6]$/u.test(node.tagName) && !node.properties.id) {
          const slug = headingSlug(textOf(node));
          const seen = used.get(slug) ?? 0;
          used.set(slug, seen + 1);
          if (slug) node.properties.id = `${ID_PREFIX}${slug}${seen ? `-${seen}` : ""}`;
        }
        if (node.tagName === "blockquote") markAlert(node);
        walk(node);
      }
    };
    walk(tree);
  };
}

const REHYPE_PLUGINS: NonNullable<Options["rehypePlugins"]> = [
  rehypeRaw,
  [rehypeSanitize, DOCUMENT_SCHEMA],
  rehypeDocument,
];
const REMARK_REHYPE_OPTIONS = { clobberPrefix: "" };

function DocumentLink(props: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  const { node: _node, href, children, ...rest } = props;
  if (!href?.startsWith("#")) return <MarkdownLink {...props} />;
  const jump = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    let name = href.slice(1);
    try {
      name = decodeURIComponent(name);
    } catch {
    }
    const targets = event.currentTarget.closest(".markdown-document")?.querySelectorAll("[id]") ?? [];
    const wanted = [ID_PREFIX + name, ID_PREFIX + name.toLowerCase()];
    for (const target of targets)
      if (wanted.includes(target.id)) return target.scrollIntoView({ block: "start" });
  };
  return (
    <a {...rest} href={href} onClick={jump}>
      {children}
    </a>
  );
}

function LocalImage({ path, alt, ...rest }: Omit<ComponentPropsWithoutRef<"img">, "src"> & { path: string }) {
  const load = useContext(DocumentImageContext);
  const waiting = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  const [loaded, setLoaded] = useState<{ path: string; load: typeof load; url?: string }>();

  useEffect(() => {
    if (near || !waiting.current) return;
    const seen = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: "600px" },
    );
    seen.observe(waiting.current);
    return () => seen.disconnect();
  }, [near]);

  useEffect(() => {
    if (!near || !load) return;
    let current = true;
    load(path).then(
      (url) => current && setLoaded({ path, load, url }),
      () => current && setLoaded({ path, load }),
    );
    return () => {
      current = false;
    };
  }, [load, near, path]);

  const settled = loaded?.path === path && loaded.load === load ? loaded : undefined;
  if (settled?.url) return <img {...rest} alt={alt ?? ""} src={settled.url} />;
  const name = alt || path;
  return (
    <span ref={waiting} className="md-image-note" title={path}>
      {settled || !load ? t("이미지를 불러오지 못했습니다: {0}", { 0: name }) : name}
    </span>
  );
}

function DocumentImage({
  node: _node,
  src,
  alt,
  ...rest
}: ComponentPropsWithoutRef<"img"> & { node?: unknown }) {
  if (typeof src !== "string" || !src) return alt ? <span className="md-image-note">{alt}</span> : null;
  if (/^data:/iu.test(src)) return <img {...rest} alt={alt ?? ""} src={src} />;
  const path = filePathFromHref(src);
  if (path && IMAGE_FILE_RE.test(path)) return <LocalImage {...rest} alt={alt} path={path} />;
  return (
    <span className="md-image-note" title={src}>
      {t("외부 이미지: {0}", { 0: alt || src })}
    </span>
  );
}

const COMPONENTS: NonNullable<Options["components"]> = {
  a: DocumentLink,
  img: DocumentImage,
  pre: ({ node: _node, ...props }) => codeBlockView(props, true),
  table: ({ node: _node, ...props }) => (
    <div className="md-table">
      <table {...props} />
    </div>
  ),
};

export const MarkdownDocument = memo(function MarkdownDocument({ text }: { text: string }) {
  const { frontMatter, body } = splitFrontMatter(text);
  return (
    <div className="markdown-body markdown-document">
      <CardBoundary name="markdown-document" resetKeys={[text]} fallback={<PlainTextFallback text={text} />}>
        {frontMatter !== undefined &&
          codeBlockView({ children: <code className="language-yaml">{frontMatter}</code> }, false)}
        <ReactMarkdown
          remarkPlugins={MARKDOWN_REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          remarkRehypeOptions={REMARK_REHYPE_OPTIONS}
          urlTransform={documentUrlTransform}
          components={COMPONENTS}
        >
          {body}
        </ReactMarkdown>
      </CardBoundary>
    </div>
  );
});

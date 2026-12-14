import remarkGfm from "remark-gfm";
import type { Options } from "react-markdown";

export const MARKDOWN_REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [
  [remarkGfm, { singleTilde: false }],
];

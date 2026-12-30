// @vitest-environment node
import { readFileSync } from "node:fs";
import { transform } from "esbuild";
import { describe, expect, it } from "vitest";

const SHEETS = [
  "src/App.css",
  "src/index.css",
  "src/app/quick-input.css",
  "src/app/phone-sheets.css",
  "src/app/phone-push.css",
  "src/app/approval-dock.css",
  "src/app/compact-sidebar.css",
  "src/app/reader-rows.css",
  "src/app/omp-models-dialog.css",
  "src/app/confirm-dialog.css",
  "src/app/delegation-strip.css",
];

describe("stylesheets", () => {
  it.each(SHEETS)("%s parses without warnings", async (path) => {
    const source = readFileSync(path, "utf8");
    const result = await transform(source, { loader: "css", logLevel: "silent" });
    expect(result.warnings.map((warning) => warning.text)).toEqual([]);
  });
});

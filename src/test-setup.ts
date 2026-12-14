import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MESSAGES } from "./i18n-messages";
import { installEnglishDictionary } from "./i18n";

process.env.GJC_CODING_AGENT_DIR = mkdtempSync(
  path.join(tmpdir(), "gajae-test-agent-"),
);

installEnglishDictionary(MESSAGES);

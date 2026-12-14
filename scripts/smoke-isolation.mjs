import { app } from 'electron'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

if (!process.env.GJC_CODING_AGENT_DIR?.trim()) {
  process.env.GJC_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), 'gajae-smoke-gjc-'))
}
app.setPath('userData', mkdtempSync(path.join(tmpdir(), 'gajae-smoke-')))

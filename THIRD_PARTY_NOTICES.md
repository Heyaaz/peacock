# Third-Party Notices

This project is licensed as a whole under the GNU Affero General Public License v3.0 (`LICENSE`).

## Doriterm (AGPL-3.0)
- Upstream: https://github.com/sisyphuslabs/doriterm
- Copyright: Sisyphus Labs
- License: GNU Affero General Public License v3.0 (AGPL-3.0)
- Modules adapted under `electron/doriterm/` and `src/doriterm/`:
  - `packages/crypto` (Noise IK / IKpsk2 / PQ hybrid handshakes, ChaCha20-Poly1305 record layer, CPace pairing, Ed25519/X25519 host identity)
  - `packages/relay-client` (E2EE relay client connector, pair-slot lookup, uplink & mux wire framing)
  - `packages/mesh` (Ed25519 signed mesh membership ledger, R3 view engine, `--compromised` subtree revocation)
  - `packages/ghostty-wasm` (`ghostty-vt.wasm` built from Ghostty v1.4.0, MIT + AGPL-3.0 patches, and `engine-pool.ts`)
  - `apps/web/src/terminal/` (`kitty-png.ts`, `output-pacer.ts`, `synchronized-update.ts`, `hangul-keys.ts`, `file-links.ts`, `wide-glyph.ts`, `face-scales.ts`, `font-metrics.ts`, `glyph-warmup.ts`, `preedit.ts`, `input-order.ts`, `use-preedit.ts` as `preedit-overlay.ts`, `use-terminal-font.ts` as `terminal-font.ts`, and the input-method tests `korean-key-order.test.ts`, `composition-cells.test.ts`, `android-hangul-composition.test.ts` with the `apps/web/e2e/korean-keyboard-lines.ts` fixture)
  - `patches/@wterm%2Fdom@0.6.1.patch` and `patches/@wterm%2Fghostty@0.6.1.patch`, converted to patch-package format as `patches/@wterm+dom+0.6.1.patch` and `patches/@wterm+ghostty+0.6.1.patch` (applied over `@wterm/dom` and `@wterm/ghostty` 0.6.1, Apache-2.0)
  - `apps/desktop/src/main/pane-cdp*.ts` & `browser-views.ts` (scoped agent CDP gateway, allowlist policy, opaque target/session mapping)

## Themis (formerly Peacock; Original Base — MIT)
- Upstream: https://github.com/Heyaaz/themis
- Copyright (c) 2026 Heyaaz
- License: MIT License (combined into this AGPL-3.0 work)

## OpenBot (MIT)
- Upstream: https://github.com/CopilotKit/openbot
- Copyright (c) 2026 CopilotKit
- License: MIT License (combined into this AGPL-3.0 work)
- Patterns and small pieces adapted (each file names its upstream path in its header): approval-card argument summaries, resizable side panel, cards-first overlay rule, repeated-call detection, plan/todo staleness reminder, routine fatigue rule and run-step notice, routine row fact and ordering, needs-you grouping, one-time nudges, connection-lost banner, session search, proactive check (PR watch), render-failure boundaries (card-level fallback and the window error screen), first-task notification offer, lenient unified-diff reading rules for fenced diff blocks (`src/app/unified-diff.ts`), turn rail reading rules (`src/app/transcript-turns.ts`), command-menu actions (`src/app/search-actions.ts`).
- Composer, rules only (the code is written for this app; each file names its upstream path in its header): long paste held as a "pasted text" tile and the rule for when a pasted file is claimed over its text (`src/composer-paste.ts`); a refused file listed with its own reason, the cap counted as a refusal, and a list that can be dismissed (`src/composer-attach.ts`, `src/app/composer-rejected-files.tsx`); a box that measures its content and eases its height between that and zero (`src/app/collapse.tsx`); a draft kept per conversation for 30 days with the attachments that could not be kept named for re-attaching (`src/composer-draft-store.ts`); a queue kept per conversation across reloads, with attachments it cannot keep named for re-attaching (`src/app/composer-queue-store.ts`).
- Sidebar, rules and small pieces (each file names its upstream path in its header): an open state read before the first paint and kept across restarts, a width kept and held between 180px, 480px and 40% of the window, a key that lands at once while a click eases, and a drag that follows the pointer without easing (`src/app/sidebar-layout.ts`, `src/app/use-sidebar-layout.ts`, `src/app/sidebar-chrome.tsx`).

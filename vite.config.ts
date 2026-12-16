import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const DORITERM_GHOSTTY_WASM = path.resolve(
  import.meta.dirname,
  'src/doriterm/ghostty-wasm/wasm/ghostty-vt.wasm',
)

export function contentSecurityPolicy(development: boolean, native = false): string {
  if (native) {
    if (development) {
      return "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src data: 'self'; connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:5173 ws://127.0.0.1:5173 http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'"
    }
    return "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-src data: 'self'; connect-src ipc: http://ipc.localhost http://127.0.0.1:* 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
  }
  if (development) {
    return "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src data: 'self'; connect-src 'self' http://127.0.0.1:5173 ws://127.0.0.1:5173 http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'"
  }
  return "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-src data: 'self'; connect-src http://127.0.0.1:* 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
}

export function replaceCspMarker(html: string, development: boolean, native = false): string {
  const marker = /<meta id="gajae-csp"[^>]*>/gu
  const matches = html.match(marker)
  if (matches?.length !== 1)
    throw new Error(`Expected exactly one Gajae CSP marker, found ${matches?.length ?? 0}`)
  return html.replace(
    marker,
    `<meta id="gajae-csp" http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(development, native)}" />`,
  )
}

const cspPlugin = {
  name: 'gajae-csp',
  transformIndexHtml(html: string, ctx: { command: 'build' | 'serve'; filename?: string; path?: string }) {
    const native = (ctx.filename ?? ctx.path ?? '').endsWith('native.html')
    return {
      html: replaceCspMarker(html, ctx.command === 'serve', native),
      tags: [],
    }
  },
}

export const dedupeGhosttyWasmPlugin = {
  name: 'peacock-dedupe-ghostty-wasm',
  enforce: 'pre' as const,
  transform(code: string, id: string) {
    const normalized = id.replace(/\\/gu, '/')
    if (
      !normalized.includes('/@wterm/ghostty/dist/wasm-bindings.js') ||
      !code.includes('../wasm/ghostty-vt.wasm')
    ) {
      return null
    }
    const relativeWasm = path
      .relative(path.dirname(id), DORITERM_GHOSTTY_WASM)
      .replace(/\\/gu, '/')
    return {
      code: code.replace('../wasm/ghostty-vt.wasm', relativeWasm),
      map: null,
    }
  },
}

export default defineConfig({
  base: './',
  plugins: [dedupeGhosttyWasmPlugin, react(), cspPlugin],
  define: {
    __GAJAE_INCLUDE_MOCK__: 'true',
  },
  build: {
    rollupOptions: {
      input: {
        native: 'native.html',
      },
    },
  },
})

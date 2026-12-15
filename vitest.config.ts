import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'core/**/*.test.ts', 'shared/**/*.test.ts'],
    setupFiles: ['src/test-setup.ts'],
  },
})

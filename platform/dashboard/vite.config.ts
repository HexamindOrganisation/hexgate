/// <reference types="vitest/config" />
import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      // The assistant service. It must stay above the '/v1' entry: the first
      // matching key wins, so below it every turn would reach the api (404).
      '/v1/assistant': {
        target: 'http://localhost:8090',
        changeOrigin: true,
      },
      // The auth service, which nginx routes on the box. It refuses callbacks
      // from another origin, so for SSO from here run
      // `make auth-run AUTH_ISSUER=http://localhost:5173/api/auth` and give the
      // api the same HEXGATE_AUTH_ISSUER.
      '/api/auth': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/v1': {
        target: 'http://localhost:8000',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  test: {
    // jsdom — RTL needs a DOM. We don't want a real browser for unit tests.
    environment: 'jsdom',
    // A non-UTC zone on purpose. Anything that renders a UTC instant as a
    // calendar date is identical to the buggy version under TZ=UTC, so a
    // UTC runner (which is what GitHub gives us) cannot fail those tests at
    // all. Pinning one fixed offset keeps them deterministic and able to bite.
    env: { TZ: 'Europe/Paris' },
    // Shared setup file: @testing-library/jest-dom matchers,
    // localStorage stub between tests, etc.
    setupFiles: ['./src/test/setup.ts'],
    globals: true,
    // Mirror the dev server's proxy so msw / fetch-stubs can target /v1/...
    // without prefixing http://localhost:8000 in test code.
    css: false,
    coverage: {
      // v8 — faster than istanbul and matches Node/Chrome's engine so the
      // source maps line up with what we'd see in DevTools. Already
      // bundled with vitest, just needs the explicit provider.
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // Hand-written app code only — exclude tests, type stubs, the
      // shadcn vendored primitives, and the entry point.
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/**/*.test.{ts,tsx}',
        'src/**/*.d.ts',
        'src/test/**',
        'src/main.tsx',
        'src/components/ui/**',
        'src/assets/**',
      ],
      // Threshold policy lives in codecov.yml at the repo root, not here
      // — keeps the "fail PR on coverage drop" lever in one place across
      // all three surfaces.
    },
  },
})

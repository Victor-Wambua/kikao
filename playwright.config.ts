import { defineConfig } from '@playwright/test';

const port = Number(process.env.E2E_PORT ?? 4205);

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
    // Optional: point at a locally installed Chromium instead of the Playwright download.
    launchOptions: process.env.KIKAO_CHROME ? { executablePath: process.env.KIKAO_CHROME } : {},
  },
  webServer: {
    command: 'node --disable-warning=ExperimentalWarning dist/server.js',
    url: `http://localhost:${port}/healthz`,
    reuseExistingServer: false,
    env: {
      PORT: String(port),
      HOST: '127.0.0.1',
      KIKAO_DB: ':memory:',
      KIKAO_INVITE: 'E2E-TEST',
      KIKAO_STATIC: './dist/client',
    },
  },
});

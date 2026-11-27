import { defineConfig } from '@playwright/test';

const port = Number(process.env.DEMO_PORT ?? 8972);

export default defineConfig({
  testDir: './demo/e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    launchOptions: process.env.KIKAO_CHROME ? { executablePath: process.env.KIKAO_CHROME } : {},
  },
  webServer: {
    command: 'node demo/serve.mjs',
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    env: { PORT: String(port) },
  },
});

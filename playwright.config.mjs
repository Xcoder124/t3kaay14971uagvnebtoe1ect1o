import { defineConfig } from '@playwright/test';

const origin = 'http://127.0.0.1:3199';

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: true,
  workers: 2,
  reporter: [['list'], ['json', { outputFile: 'reports/browser.json' }]],
  use: {
    baseURL: origin,
    browserName: 'chromium',
    serviceWorkers: 'block',
    launchOptions: {
      executablePath: process.env.EBOTO_TEST_CHROMIUM || undefined,
      args: ['--disable-background-networking']
    }
  },
  webServer: { command: 'node tests/browser/serve.mjs', url: origin, reuseExistingServer: false }
});

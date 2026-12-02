import { defineConfig } from '@playwright/test';
import base from './playwright.browser.config';

/** QA-only: same as playwright.browser.config.ts but pins the Chrome binary (no bundled Chromium on this host) and lets QA specs live in test/qa. */
export default defineConfig({
  ...base,
  testDir: './test',
  testMatch: ['browser/orchestrator-*.spec.ts', 'qa/**/*.spec.ts'],
  use: {
    ...base.use,
    launchOptions: { ...(process.env.QA_CHROME ? { executablePath: process.env.QA_CHROME } : {}), args: ['--no-sandbox'] },
  },
  outputDir: process.env.QA_RESULTS ?? '/tmp/qa-971/test-results',
});

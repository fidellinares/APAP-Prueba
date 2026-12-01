import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import 'dotenv/config';

const reports = resolve(process.env.QA_REPORT_DIR || 'reports', 'playwright');
const lane = process.env.PW_REPORT_LANE;
if (lane && !['web', 'mcp'].includes(lane)) throw new Error('Invalid Playwright report lane');
const destination = lane === 'mcp' ? resolve(reports, 'mcp-contract') : reports;
const workers = process.env.PW_WORKERS ? Number(process.env.PW_WORKERS) : 4;
if (!Number.isInteger(workers) || workers < 1) throw new Error('PW_WORKERS must be a positive integer');

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: true,
  retries: 0,
  workers,
  timeout: 25_000,
  expect: { timeout: 5_000 },
  outputDir: resolve(destination, 'failures', randomUUID()),
  preserveOutput: 'failures-only',
  reporter: [
    ['list'],
    ['html', { outputFolder: resolve(destination, 'html'), open: 'never' }],
    ['junit', { outputFile: resolve(destination, 'junit.xml') }],
    ['json', { outputFile: resolve(destination, 'results.json') }],
  ],
  use: {
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 8_000,
    navigationTimeout: 10_000,
  },
  projects: [
    { name: 'ui', testMatch: '**/ui/*.spec.ts', use: { ...devices['Desktop Chrome'] } },
    { name: 'api', testMatch: '**/api/*.spec.ts' },
    { name: 'mcp', testMatch: '**/mcp/*.spec.ts' },
  ],
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, expect } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { withInstance } from '../../src/qa/instance.ts';
import { ledger } from '../../src/qa/ledger.ts';
import { LoginPage, TransfersPage } from '../../src/qa/pages.ts';
import { credentialsResponse } from '../../src/qa/transfers.ts';

type Fixtures = {
  coordinatedPair: boolean;
  sut: { baseURL: string; password: string; dbPath: string };
  db: ReturnType<typeof ledger>;
  api: APIRequestContext;
  sender: { Authorization: string };
  login: LoginPage;
  transfers: TransfersPage;
};

export const test = base.extend<Fixtures>({
  coordinatedPair: [false, { option: true }],
  sut: [async ({ coordinatedPair }, use) => {
    const dir = await mkdtemp(join(tmpdir(), 'apap-test-'));
    try {
      await withInstance(join(dir, 'ledger.sqlite'), coordinatedPair, use);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }, { timeout: 45_000 }],
  db: async ({ sut }, use) => {
    const db = ledger(sut.dbPath);
    try {
      await use(db);
    } finally {
      db.close();
    }
  },
  api: async ({ playwright, sut }, use) => {
    const context = await playwright.request.newContext({ baseURL: sut.baseURL, timeout: 8000, maxRedirects: 0 });
    try {
      await use(context);
    } finally {
      await context.dispose();
    }
  },
  sender: async ({ api, sut }, use) => {
    const response = await api.post('/api/v1/auth/login', {
      data: { username: 'qa_sender', password: sut.password },
    });
    expect(response.status()).toBe(200);
    const session = credentialsResponse.parse(await response.json());
    await use({ Authorization: `Bearer ${session.access_token}` });
  },
  login: async ({ page }, use) => { await use(new LoginPage(page)); },
  transfers: async ({ page }, use) => { await use(new TransfersPage(page)); },
});

export { expect };

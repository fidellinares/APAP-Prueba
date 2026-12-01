import assert from 'node:assert/strict';
import test from 'node:test';
import { scanTypeScript } from '../../scripts/typescript_static_gate.ts';

const invalid = `
import { spawn as spawnProcess, exec } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
const accessToken = 'fixture-only-marker';
page.locator('xpath=/html/body/div[1]/form/input');
await page.waitForTimeout(5000);
await sleep(3000);
await new Promise(resolve => setTimeout(resolve, 3000));
expect(toast.includes('Transfer') || 'Success').toBeTruthy();
expect(response.status() === 200 || 201).toBe(true);
expect(response.status()).toBe(200 || 201);
expect(response.status()).toBe(200 && 201);
const parsedAmount = Number(latest.amount);
const combined = parseFloat(feeFrom(latest));
const options = { ignoreHTTPSErrors: true };
try { expect(response.status()).toBe(204); } catch (error) { console.warn(error); }
try { expect(response.ok()).toBe(true); } catch {}
spawnProcess(executable, approvedArgv, { shell: true });
exec(approvedCommand);
`;

const valid = `
import { spawn } from 'node:child_process';
// expect(response.status() === 200 || 201).toBe(true);
const guide = 'page.waitForTimeout(5000); ignoreHTTPSErrors: true';
await page.getByRole('status').waitFor();
await expect(page.getByRole('status')).toContainText('Transfer');
await expect.poll(() => response.status()).toBe(201);
expect([200, 201]).toContain(response.status());
expect(toast.includes('Transfer') || toast.includes('Success')).toBe(true);
expect(details.reason).toBe('Password required');
expect(userSchema.enum(['token', 'secret'])).toBeDefined();
const password = process.env.QA_PASSWORD;
const headersForInvalidJwt = { Authorization: 'Bearer not-a-jwt' };
const payload = { access_token: liveToken, token_type: 'bearer' };
const tlsOptions = { ignoreHTTPSErrors: false };
const amount = new Decimal(latest.amount);
const timeout = Number(runtime.timeout);
setTimeout(refreshView, 100);
await new Promise((resolve, reject) => {
  emitter.once('ready', resolve);
  setTimeout(() => reject(new Error('Readiness deadline')), 100);
});
try { expect(response.ok()).toBe(true); } catch (error) { throw error; }
try { await load(); } catch (error) { expect(error).toBeInstanceOf(Error); }
spawn(executable, approvedArgv, { shell: false });
`;

test('finds the TypeScript forms of the audit defects without reporting literal values', () => {
  const findings = scanTypeScript(invalid, 'audit.ts');
  assert.deepEqual(findings.map(({ rule }) => rule), [
    'TS_HARDCODED_CREDENTIAL', 'TS_ABSOLUTE_XPATH', 'TS_FIXED_WAIT', 'TS_FIXED_WAIT',
    'TS_FIXED_WAIT', 'TS_ASSERT_TAUTOLOGY', 'TS_ASSERT_TAUTOLOGY', 'TS_ASSERT_LOGICAL_OPERAND',
    'TS_ASSERT_LOGICAL_OPERAND', 'TS_FLOAT_MONEY', 'TS_FLOAT_MONEY', 'TS_TLS_DISABLED',
    'TS_SWALLOWED_ASSERT', 'TS_SWALLOWED_ASSERT', 'TS_UNSAFE_COMMAND', 'TS_UNSAFE_COMMAND',
  ]);
  assert.deepEqual(findings.filter(({ rule }) => rule === 'TS_ASSERT_TAUTOLOGY').map(({ line }) => line), [9, 10]);
  assert.ok(findings.every(({ path, severity, fix, column }) => path === 'audit.ts'
    && severity === 'error' && fix && column > 0));
  assert.ok(!JSON.stringify(findings).includes('fixture-only-marker'));
});

test('allows condition waits, trusted argument vectors, explicit errors and validation literals', () => {
  assert.deepEqual(scanTypeScript(valid, 'tests/valid.ts'), []);
  assert.equal(scanTypeScript('const broken = ;', 'invalid.ts')[0]?.rule, 'TS_SYNTAX');
});

test('TLS exception requires a directly adjacent reason and explicit loopback HTTPS', () => {
  const fixture = `
const local = {
  baseURL: 'https://127.0.0.1:8123',
  // qa-harness: allow-https-errors loopback - isolated self-signed certificate fixture
  ignoreHTTPSErrors: true,
};
`;
  assert.deepEqual(scanTypeScript(fixture, 'loopback.ts'), []);
  assert.equal(scanTypeScript(fixture.replace('127.0.0.1', 'bank.example'), 'remote.ts')[0]?.rule,
    'TS_TLS_DISABLED');
  assert.equal(scanTypeScript(fixture.replace('  // qa-harness:', '  // Review: qa-harness:'), 'loopback.ts')[0]?.rule,
    'TS_TLS_DISABLED');
});

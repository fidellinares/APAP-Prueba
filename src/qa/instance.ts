import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';

export async function withInstance<T>(
  dbPath: string,
  coordinatedPair: boolean,
  use: (instance: { baseURL: string; password: string; dbPath: string }) => Promise<T>,
): Promise<T> {
  const password = randomBytes(24).toString('base64url');
  const venv = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
  const python = process.env.QA_PYTHON || (existsSync(venv) ? resolve(venv) : 'python');
  const child = spawn(python, ['-m', 'app.serve', '--port', '0', '--stop-on-stdin-eof',
    ...(coordinatedPair ? ['--qa-coordinated-pair'] : [])], {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, QA_PASSWORD: password, QA_JWT_SECRET: randomBytes(32).toString('hex'),
      QA_DB_PATH: dbPath, QA_LOAD_ACCOUNTS: '0' },
  });
  child.stdin.on('error', () => { /* The process may already have exited. */ });
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    diagnostics = (diagnostics + chunk).slice(-6000);
  });
  const ended = new Promise<void>(resolveExit => child.once('close', () => resolveExit()));
  const lines = createInterface({ input: child.stdout });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const port = await new Promise<string>((resolvePort, reject) => {
      child.once('error', reject);
      void ended.then(() => reject(new Error('SUT exited before announcing a port')));
      deadline = setTimeout(() => reject(new Error('Timed out waiting for the SUT port')), 20_000);
      lines.on('line', line => {
        const match = /^PORT=(\d+)$/.exec(line);
        if (match?.[1]) resolvePort(match[1]);
      });
    });
    clearTimeout(deadline);
    const origin = new URL(process.env.PW_BASE_URL || 'http://127.0.0.1');
    if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.username || origin.password) {
      throw new Error('PW_BASE_URL must use HTTP loopback for the isolated SUT');
    }
    origin.port = port;
    await expect.poll(async () => {
      try {
        return (await fetch(new URL('/health', origin), { signal: AbortSignal.timeout(1000) })).status;
      } catch {
        return 0;
      }
    }, { timeout: 15_000, message: 'Health of the isolated SUT' }).toBe(200);
    return await use({ baseURL: origin.origin, password, dbPath });
  } catch (error) {
    if (diagnostics) throw new Error(`SUT diagnostics:\n${diagnostics}`, { cause: error });
    throw error;
  } finally {
    clearTimeout(deadline);
    lines.close();
    child.stdin.end();
    let shutdownDeadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      ended,
      new Promise<void>(done => {
        shutdownDeadline = setTimeout(() => {
          child.kill('SIGKILL');
          done();
        }, 5000);
      }),
    ]);
    clearTimeout(shutdownDeadline);
    await ended;
  }
}

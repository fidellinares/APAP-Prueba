import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { APIRequestContext } from '@playwright/test';
import { accountResponse, cents, expectedFee, sampleTransfer, transaction } from '../../src/qa/transfers.ts';
import { expect, test } from '../fixtures/test.fixture.ts';

function post(api: APIRequestContext, headers: Record<string, string>, data: Record<string, string> = sampleTransfer,
  key: string = randomUUID()) {
  return api.post('/api/v1/transfers', { headers: { ...headers, 'Idempotency-Key': key }, data });
}

for (const { amount, fee } of [
  { amount: '30.00', fee: '0.04' },
  { amount: '10.00', fee: '0.02' },
  { amount: '1.00', fee: '0.00' },
  { amount: '50000.00', fee: '75.00' },
]) {
  test(`persiste ${amount} y la comisión exacta ${fee}`, async ({ api, sender, db }) => {
    const payload = { ...sampleTransfer, amount };
    const before = db.account(payload.from_account);
    const received = db.account(payload.to_account);
    const key = randomUUID();
    const response = await post(api, sender, payload, key);
    expect(response.status()).toBe(201);
    const tx = transaction.parse(await response.json());
    expect(expectedFee(amount)).toBe(fee);
    expect(tx).toEqual({ id: tx.id, ...payload, fee });
    expect(db.account(payload.from_account).balance_cents).toBe(before.balance_cents - cents(amount) - cents(fee));
    expect(db.account(payload.to_account).balance_cents).toBe(received.balance_cents + cents(amount));
    expect(db.transfers()).toEqual([{
      id: tx.id, from_account: payload.from_account, to_account: payload.to_account,
      currency: payload.currency, amount_cents: cents(amount), fee_cents: cents(fee),
    }]);
    expect(db.keys()).toEqual([{ owner: 'qa_sender', key, status: 201, transfer_id: tx.id }]);
    const account = await api.get(`/api/v1/accounts/${payload.from_account}`, { headers: sender });
    expect(account.status()).toBe(200);
    const state = accountResponse.parse(await account.json());
    expect(cents(state.balance)).toBe(db.account(payload.from_account).balance_cents);
    expect(state.recent_transfers).toEqual([tx]);
  });
}

for (const { name, override, status, detail } of [
  { name: 'mínimo excedido', override: { amount: '0.99' }, status: 422, detail: 'entre 1.00 y 50000.00' },
  { name: 'máximo excedido', override: { amount: '50000.01' }, status: 422, detail: 'entre 1.00 y 50000.00' },
  { name: 'monto negativo', override: { amount: '-10.00' }, status: 422, detail: 'entre 1.00 y 50000.00' },
  { name: 'misma cuenta', override: { to_account: 'DO-1001' }, status: 422, detail: 'cuentas deben ser diferentes' },
  { name: 'monedas distintas', override: { to_account: 'DO-3003' }, status: 422, detail: 'monedas' },
  { name: 'moneda de solicitud incorrecta', override: { currency: 'USD' }, status: 422, detail: 'monedas' },
  { name: 'fondos no cubren la comisión', override: { from_account: 'DO-1002', amount: '100.00' },
    status: 409, detail: 'Fondos insuficientes' },
]) {
  test(`rechaza ${name} sin movimiento`, async ({ api, sender, db }) => {
    const payload = { ...sampleTransfer, ...override };
    const before = [db.account(payload.from_account), db.account(payload.to_account)];
    const key = randomUUID();
    const response = await post(api, sender, payload, key);
    expect(response.status()).toBe(status);
    expect((await response.json()).detail).toContain(detail);
    expect([db.account(payload.from_account), db.account(payload.to_account)]).toEqual(before);
    expect(db.transfers()).toEqual([]);
    expect(db.keys()).toEqual([{ owner: 'qa_sender', key, status, transfer_id: null }]);
  });
}

test('rechaza una clave ausente o inválida antes de iniciar el movimiento', async ({ api, sender, db }) => {
  const missing = await api.post('/api/v1/transfers', { headers: sender, data: sampleTransfer });
  const malformed = await api.post('/api/v1/transfers', {
    headers: { ...sender, 'Idempotency-Key': 'not-a-uuid' }, data: sampleTransfer,
  });
  expect([missing.status(), malformed.status()]).toEqual([422, 422]);
  expect(db.transfers()).toEqual([]);
  expect(db.keys()).toEqual([]);
});

test('requiere JWT válido para consulta y débito', async ({ api, db }) => {
  const combinations: Record<string, string>[] = [{}, { Authorization: 'Bearer not-a-jwt' }];
  for (const headers of combinations) {
    const consult = await api.get('/api/v1/accounts/DO-1001', { headers });
    const send = await post(api, headers);
    expect([consult.status(), send.status()]).toEqual([401, 401]);
  }
  expect(db.account('DO-1001').balance_cents).toBe(10_000_000);
  expect(db.transfers()).toEqual([]);
  expect(db.keys()).toEqual([]);
});

test('usuario autenticado no consulta ni debita cuenta ajena', async ({ api, db, sender }) => {
  const denied = await api.get('/api/v1/accounts/DO-2002', { headers: sender });
  expect(denied.status()).toBe(403);
  const response = await post(api, sender, { ...sampleTransfer, from_account: 'DO-2002', to_account: 'DO-1001' });
  expect(response.status()).toBe(403);
  expect(db.account('DO-2002').balance_cents).toBe(50_000);
  expect(db.transfers()).toEqual([]);
  expect(db.keys()).toEqual([]);
});

test('replay secuencial conserva el resultado y rechaza otro payload con la clave', async ({ api, db, sender }) => {
  const key = randomUUID();
  const initial = db.account('DO-1001').balance_cents;
  const initialRecipient = db.account('DO-2002').balance_cents;
  const first = await post(api, sender, sampleTransfer, key);
  expect(first.status()).toBe(201);
  const tx = transaction.parse(await first.json());
  const replay = await post(api, sender, sampleTransfer, key);
  expect(replay.status()).toBe(201);
  expect(await replay.json()).toEqual(tx);
  const different = await post(api, sender, { ...sampleTransfer, amount: '31.00' }, key);
  expect(different.status()).toBe(409);
  expect((await different.json()).detail).toContain('Clave de idempotencia reutilizada');
  expect(db.account('DO-1001').balance_cents).toBe(initial - 3004);
  expect(db.account('DO-2002').balance_cents).toBe(initialRecipient + 3000);
  expect(db.transfers()).toHaveLength(1);
  expect(db.keys()).toEqual([{ owner: 'qa_sender', key, status: 201, transfer_id: tx.id }]);
});

test('revierte débito y crédito si la persistencia del asiento falla', async ({ api, db, sender, sut }) => {
  const setup = new DatabaseSync(sut.dbPath);
  try {
    setup.exec(`CREATE TRIGGER qa_reject_ledger_insert BEFORE INSERT ON transfers
      BEGIN SELECT RAISE(ABORT, 'QA simulated persistence failure'); END`);
  } finally {
    setup.close();
  }
  const before = [db.account('DO-1001'), db.account('DO-2002')];
  const response = await post(api, sender);
  expect(response.status()).toBe(500);
  expect([db.account('DO-1001'), db.account('DO-2002')]).toEqual(before);
  expect(db.transfers()).toEqual([]);
  expect(db.keys()).toEqual([]);
});

test.describe('concurrencia coordinada en el backend', () => {
  test.use({ coordinatedPair: true });

  test('dos peticiones con la misma clave emiten el mismo ID y un solo débito', async ({ api, db, sender }) => {
    const key = randomUUID();
    const [one, two] = await Promise.all([
      post(api, sender, sampleTransfer, key),
      post(api, sender, sampleTransfer, key),
    ]);
    expect([one.status(), two.status()]).toEqual([201, 201]);
    const tx = transaction.parse(await one.json());
    expect(await two.json()).toEqual(tx);
    expect(db.account('DO-1001').balance_cents).toBe(9_996_996);
    expect(db.account('DO-2002').balance_cents).toBe(53_000);
    expect(db.transfers()).toHaveLength(1);
    expect(db.keys()).toEqual([{ owner: 'qa_sender', key, status: 201, transfer_id: tx.id }]);
  });

  test('dos claves compiten por fondos suficientes para una sola transferencia', async ({ api, db, sender }) => {
    const payload = { ...sampleTransfer, from_account: 'DO-1002', amount: '99.00' };
    const keys = [randomUUID(), randomUUID()];
    const replies = await Promise.all(keys.map(key => post(api, sender, payload, key)));
    expect(replies.map(response => response.status()).sort()).toEqual([201, 409]);
    for (const response of replies) {
      if (response.status() === 201) expect(transaction.parse(await response.json()).fee).toBe('0.15');
      else expect((await response.json()).detail).toContain('Fondos insuficientes');
    }
    expect(db.account('DO-1002').balance_cents).toBe(95);
    expect(db.account('DO-2002').balance_cents).toBe(59_900);
    expect(db.transfers()).toHaveLength(1);
    expect(db.keys().map(row => row.status).sort()).toEqual([201, 409]);
    expect(db.keys().map(row => row.key).sort()).toEqual(keys.sort());
  });
});

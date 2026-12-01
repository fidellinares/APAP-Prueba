import { transaction } from '../../src/qa/transfers.ts';
import { expect, test } from '../fixtures/test.fixture.ts';

test.beforeEach(async ({ login, sut, page, transfers }) => {
  await login.login(sut.baseURL, 'qa_sender', sut.password);
  await expect(page).toHaveURL(new URL('/transfers', sut.baseURL).href);
  await expect(transfers.balance).toHaveText('100000.00 DOP');
});

test('confirma una transferencia y actualiza saldo e historial correlacionado', async ({ page, transfers }) => {
  await transfers.fill('30.00', 'DO-2002');
  const completed = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/transfers' && response.request().method() === 'POST');
  await transfers.submit.click();
  const response = await completed;
  expect(response.status()).toBe(201);
  const tx = transaction.parse(await response.json());
  await expect(transfers.status).toHaveText(`Transferencia confirmada: ${tx.id}`);
  await expect(transfers.balance).toHaveText('99969.96 DOP');
  const related = transfers.history.getByRole('row').filter({ hasText: tx.id });
  await expect(related.getByRole('cell')).toHaveText([tx.id, 'DO-1001', 'DO-2002', '30.00', '0.04']);
  await expect(transfers.history.getByRole('row')).toHaveCount(2);
  await expect(transfers.error).toBeEmpty();
});

for (const { name, amount, destination, error } of [
  { name: 'debajo del mínimo', amount: '0.99', destination: 'DO-2002',
    error: 'El monto debe estar entre 1.00 y 50000.00.' },
  { name: 'encima del máximo', amount: '50000.01', destination: 'DO-2002',
    error: 'El monto debe estar entre 1.00 y 50000.00.' },
  { name: 'misma cuenta', amount: '20.00', destination: 'DO-1001',
    error: 'Las cuentas deben ser diferentes.' },
]) {
  test(`informa error de formulario: ${name}`, async ({ page, transfers, db }) => {
    let posts = 0;
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/transfers') posts++;
    });
    await transfers.fill(amount, destination);
    await transfers.submit.click();
    await expect(transfers.error).toHaveText(error);
    await expect(transfers.status).toBeEmpty();
    await expect(transfers.balance).toHaveText('100000.00 DOP');
    await expect(transfers.history.getByRole('row')).toHaveCount(1);
    expect(posts).toBe(0);
    expect(db.transfers()).toEqual([]);
    expect(db.keys()).toEqual([]);
  });
}

test('no anuncia éxito en HTTP 500, libera el formulario y permite reintentar', async ({ page, transfers, db }) => {
  const pattern = '**/api/v1/transfers';
  const admitted = Promise.withResolvers<string | undefined>();
  const release = Promise.withResolvers<void>();
  await page.route(pattern, async route => {
    admitted.resolve(route.request().headers()['idempotency-key']);
    await release.promise;
    await route.fulfill({ status: 500, json: { detail: 'QA simulated error' } });
  });
  await transfers.fill('30.00', 'DO-2002');
  await transfers.submit.click();
  let firstKey: string | undefined;
  try {
    await expect(transfers.status).toHaveText('Enviando transferencia…');
    await expect(transfers.form).toHaveAttribute('aria-busy', 'true');
    await expect(transfers.submit).toBeDisabled();
    firstKey = await admitted.promise;
  } finally {
    release.resolve();
  }
  await expect(transfers.error).toContainText('No se pudo confirmar la transferencia.');
  await expect(transfers.status).toBeEmpty();
  await expect(transfers.submit).toBeEnabled();
  await expect(transfers.balance).toHaveText('100000.00 DOP');
  await expect(transfers.history.getByRole('row')).toHaveCount(1);
  expect(db.transfers()).toEqual([]);
  expect(firstKey).toBeTruthy();

  await page.unroute(pattern);
  const replay = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/transfers' && response.request().method() === 'POST');
  await transfers.submit.click();
  const response = await replay;
  expect(response.status()).toBe(201);
  expect(response.request().headers()['idempotency-key']).toBe(firstKey);
  const tx = transaction.parse(await response.json());
  await expect(transfers.status).toHaveText(`Transferencia confirmada: ${tx.id}`);
  await expect(transfers.balance).toHaveText('99969.96 DOP');
  expect(db.transfers()).toHaveLength(1);
});

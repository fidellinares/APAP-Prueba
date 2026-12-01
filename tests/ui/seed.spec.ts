import { expect, test } from '../fixtures/test.fixture.ts';

test('seed: protege el portal y carga saldo e historial tras el login', async ({ page, login, sut, transfers }) => {
  await page.goto(new URL('/transfers', sut.baseURL).href);
  await expect(page).toHaveURL(new URL('/login', sut.baseURL).href);
  await login.login(sut.baseURL, 'qa_sender', sut.password);
  await expect(transfers.balance).toHaveText('100000.00 DOP');
  await expect(transfers.history.getByRole('row')).toHaveCount(1);
});

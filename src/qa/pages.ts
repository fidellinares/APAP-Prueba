import type { Page } from '@playwright/test';

export class LoginPage {
  private readonly page: Page;
  constructor(page: Page) { this.page = page; }

  async login(baseURL: string, username: string, password: string) {
    await this.page.goto(new URL('/login', baseURL).href);
    await this.page.getByRole('textbox', { name: 'Usuario' }).fill(username);
    await this.page.getByLabel('Contraseña').fill(password);
    await this.page.getByRole('button', { name: 'Iniciar sesión' }).click();
  }
}

export class TransfersPage {
  private readonly page: Page;
  constructor(page: Page) { this.page = page; }
  get form() { return this.page.getByRole('form', { name: 'Nueva transferencia' }); }
  get balance() { return this.page.getByTestId('balance'); }
  get history() { return this.page.getByRole('table', { name: 'Historial reciente' }); }
  get status() { return this.page.getByRole('status'); }
  get error() { return this.page.getByRole('alert'); }
  get submit() { return this.form.getByRole('button', { name: 'Enviar transferencia' }); }

  async fill(amount: string, recipient: string) {
    await this.form.getByLabel('Cuenta destino').fill(recipient);
    await this.form.getByLabel('Monto').fill(amount);
    await this.form.getByLabel('Moneda').selectOption('DOP');
  }
}

import { Decimal } from 'decimal.js';
import { z } from 'zod';

const Money = Decimal.clone({ rounding: Decimal.ROUND_HALF_EVEN, precision: 30 });
export const cents = (money: string) => new Money(money).times(100).toNumber();
export const expectedFee = (money: string) => new Money(money).times('0.0015').toFixed(2);
const amount = z.string().regex(/^\d+\.\d{2}$/);

export const transaction = z.strictObject({
  id: z.uuid(),
  from_account: z.string(),
  to_account: z.string(),
  amount,
  fee: amount,
  currency: z.string(),
});
export const accountResponse = z.strictObject({
  id: z.string(),
  balance: amount,
  currency: z.string(),
  recent_transfers: transaction.array(),
});
export const credentialsResponse = z.strictObject({
  access_token: z.string().min(1),
  default_account: z.string(),
  token_type: z.literal('bearer'),
});
export const sampleTransfer = Object.freeze({
  from_account: 'DO-1001',
  to_account: 'DO-2002',
  amount: '30.00',
  currency: 'DOP',
});

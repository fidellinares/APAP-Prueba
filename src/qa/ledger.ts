import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const account = z.object({ id: z.string(), balance_cents: z.number().int(), currency: z.string() });
const transfer = z.object({
  id: z.string(),
  from_account: z.string(),
  to_account: z.string(),
  currency: z.string(),
  amount_cents: z.number().int(),
  fee_cents: z.number().int(),
});
const idempotency = z.object({
  owner: z.string(),
  key: z.string(),
  status: z.number().int(),
  transfer_id: z.string().nullable(),
});

export function ledger(path: string) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 4000 });
  db.exec('PRAGMA query_only=ON');
  return {
    close: () => db.close(),
    account: (id: string) => account.parse(
      db.prepare('SELECT id,balance_cents,currency FROM accounts WHERE id=?').get(id),
    ),
    transfers: () => transfer.array().parse(db.prepare('SELECT * FROM transfers ORDER BY rowid').all()),
    keys: () => idempotency.array().parse(
      db.prepare('SELECT owner,key,status,transfer_id FROM idempotency_keys ORDER BY rowid').all(),
    ),
  };
}

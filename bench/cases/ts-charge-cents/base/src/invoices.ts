import pg from 'pg';

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export interface Invoice {
  id: string;
  number: string;
  accountId: string;
  status: 'open' | 'paid' | 'void';
  total: number;
  dueDate: string;
}

export async function getInvoice(id: string): Promise<Invoice | null> {
  const { rows } = await pool.query<Invoice>(
    `SELECT id, number, account_id AS "accountId", status, total::float8 AS total, due_date AS "dueDate"
       FROM invoices
      WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function markPaid(id: string, chargeId: string): Promise<void> {
  await pool.query("UPDATE invoices SET status = 'paid', paid_at = now(), charge_id = $2 WHERE id = $1", [id, chargeId]);
}

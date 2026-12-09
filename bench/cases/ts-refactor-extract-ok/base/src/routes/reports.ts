import { Router } from 'express';
import { query } from '../db';

export const reportsRouter = Router();

interface SalesRow {
  day: string;
  orders: number;
  revenue_cents: number;
}

interface CustomerRow {
  email: string;
  name: string | null;
  orders: number;
  last_order: string;
}

reportsRouter.get('/sales.csv', async (req, res) => {
  const rows = await query<SalesRow>(
    `SELECT to_char(created_at, 'YYYY-MM-DD') AS day, count(*)::int AS orders, sum(total_cents)::int AS revenue_cents
       FROM orders
      WHERE shop_id = $1 AND status = 'paid'
      GROUP BY 1
      ORDER BY 1`,
    [req.shopId],
  );
  // Quote fields with a comma, a quote or a line break; a leading = + - @ would run as a formula in a spreadsheet.
  const cell = (value: string) => {
    const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = ['day,orders,revenue'];
  for (const r of rows) {
    lines.push([r.day, String(r.orders), (r.revenue_cents / 100).toFixed(2)].map(cell).join(','));
  }
  res.type('text/csv').attachment('sales.csv').send(lines.join('\n') + '\n');
});

reportsRouter.get('/customers.csv', async (req, res) => {
  const rows = await query<CustomerRow>(
    `SELECT c.email, c.name, count(o.id)::int AS orders, to_char(max(o.created_at), 'YYYY-MM-DD') AS last_order
       FROM customers c
       JOIN orders o ON o.customer_id = c.id AND o.status = 'paid'
      WHERE c.shop_id = $1
      GROUP BY c.id
      ORDER BY max(o.created_at) DESC`,
    [req.shopId],
  );
  const cell = (value: string) => {
    const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = ['email,name,orders,last_order'];
  for (const r of rows) {
    lines.push([r.email, r.name ?? '', String(r.orders), r.last_order].map(cell).join(','));
  }
  res.type('text/csv').attachment('customers.csv').send(lines.join('\n') + '\n');
});

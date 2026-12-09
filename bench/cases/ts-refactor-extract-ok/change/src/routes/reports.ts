import { Router } from 'express';
import { toCsv } from '../csv';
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
  const csv = toCsv(
    ['day', 'orders', 'revenue'],
    rows.map((r) => [r.day, String(r.orders), (r.revenue_cents / 100).toFixed(2)]),
  );
  res.type('text/csv').attachment('sales.csv').send(csv);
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
  const csv = toCsv(
    ['email', 'name', 'orders', 'last_order'],
    rows.map((r) => [r.email, r.name ?? '', String(r.orders), r.last_order]),
  );
  res.type('text/csv').attachment('customers.csv').send(csv);
});

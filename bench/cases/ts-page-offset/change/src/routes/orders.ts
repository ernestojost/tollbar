import { Router } from 'express';
import { query } from '../db';

export const ordersRouter = Router();

const PAGE_SIZE = 25;

interface OrderRow {
  id: number;
  customer: string;
  total_cents: number;
  status: string;
  created_at: string;
}

ordersRouter.get('/', async (req, res) => {
  const page = req.query.page === undefined ? 1 : Number(req.query.page);
  if (!Number.isInteger(page) || page < 1) {
    res.status(400).json({ error: 'page must be a whole number starting at 1' });
    return;
  }
  const offset = page * PAGE_SIZE;
  const [orders, [{ total }]] = await Promise.all([
    query<OrderRow>(
      'SELECT id, customer, total_cents, status, created_at FROM orders WHERE shop_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3',
      [req.shopId, PAGE_SIZE, offset],
    ),
    query<{ total: number }>('SELECT count(*)::int AS total FROM orders WHERE shop_id = $1', [req.shopId]),
  ]);
  res.json({ orders, page, pageSize: PAGE_SIZE, total, pages: Math.ceil(total / PAGE_SIZE) });
});

ordersRouter.get('/:id', async (req, res) => {
  const [order] = await query<OrderRow>(
    'SELECT id, customer, total_cents, status, created_at FROM orders WHERE shop_id = $1 AND id = $2',
    [req.shopId, Number(req.params.id)],
  );
  if (!order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }
  res.json(order);
});

import { Router } from 'express';
import { query } from '../db';

export const ordersRouter = Router();

interface OrderRow {
  id: number;
  customer: string;
  total_cents: number;
  status: string;
  created_at: string;
}

ordersRouter.get('/', async (req, res) => {
  const orders = await query<OrderRow>(
    'SELECT id, customer, total_cents, status, created_at FROM orders WHERE shop_id = $1 ORDER BY created_at DESC, id DESC',
    [req.shopId],
  );
  res.json({ orders });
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

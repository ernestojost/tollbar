const express = require('express');
const db = require('../db');
const payments = require('../lib/payments');
const { requireAdmin } = require('../middleware/admin');

const ordersRouter = express.Router();

async function getOrder(id) {
  const { rows } = await db.query(
    'SELECT id, customer_email, pickup_date, total_cents, status, payment_id FROM orders WHERE id = $1',
    [id],
  );
  return rows[0] || null;
}

ordersRouter.get('/', requireAdmin, async (req, res) => {
  const { rows } = await db.query(
    'SELECT id, customer_email, pickup_date, total_cents, status FROM orders WHERE pickup_date >= current_date ORDER BY pickup_date, id',
  );
  res.json(rows);
});

ordersRouter.get('/:id', requireAdmin, async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  res.json(order);
});

ordersRouter.post('/:id/confirm', requireAdmin, async (req, res) => {
  const order = await getOrder(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status !== 'authorized') {
    return res.status(409).json({ error: `Only authorized orders can be confirmed (this one is ${order.status})` });
  }
  await payments.capture(order.payment_id);
  await db.query("UPDATE orders SET status = 'paid', paid_at = now() WHERE id = $1", [order.id]);
  res.json({ id: order.id, status: 'paid' });
});

module.exports = { ordersRouter };

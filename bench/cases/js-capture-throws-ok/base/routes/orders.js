const express = require('express');
const db = require('../db');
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

module.exports = { ordersRouter };

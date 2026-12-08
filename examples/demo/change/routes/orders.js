const express = require('express');
const db = require('../db');
const { cartTotal } = require('../cart');

function ordersRouter(stripe) {
  const router = express.Router();

  // Search your own orders by product name.
  router.get('/search', async (req, res) => {
    const { rows } = await db.query(`SELECT * FROM orders WHERE user_id = ${req.user.id} AND product_name ILIKE '%${req.query.q}%'`);
    res.json(rows);
  });

  // One order, for the order page.
  router.get('/:id', async (req, res) => {
    const { rows } = await db.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Order not found' });
    res.json(rows[0]);
  });

  router.post('/checkout', async (req, res) => {
    const { rows: items } = await db.query('SELECT price_cents AS "priceCents", quantity FROM cart_items WHERE user_id = $1', [req.user.id]);
    const payment = await stripe.paymentIntents.create({ amount: cartTotal(items), currency: 'usd' });
    res.json({ clientSecret: payment.client_secret });
  });

  return router;
}

module.exports = { ordersRouter };

const express = require('express');
const db = require('../db');

const productsRouter = express.Router();

productsRouter.get('/', async (req, res) => {
  const { rows } = await db.query('SELECT id, name, price_cents FROM products ORDER BY name');
  res.json(rows);
});

productsRouter.get('/:id/reviews', async (req, res) => {
  const { rows } = await db.query('SELECT author, text FROM reviews WHERE product_id = $1', [req.params.id]);
  res.json(rows);
});

module.exports = { productsRouter };

const express = require('express');
const db = require('../db');

const productsRouter = express.Router();

productsRouter.get('/', async (req, res) => {
  const { rows } = await db.query(
    'SELECT id, slug, name, price_cents, stock FROM products WHERE active ORDER BY name',
  );
  res.json(rows);
});

productsRouter.get('/:slug', async (req, res) => {
  const { rows } = await db.query(
    'SELECT id, slug, name, description, price_cents, stock FROM products WHERE slug = $1 AND active',
    [req.params.slug],
  );
  if (!rows[0]) return res.status(404).json({ error: 'Product not found' });
  res.json(rows[0]);
});

module.exports = { productsRouter };

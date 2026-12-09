const express = require('express');
const db = require('../db');
const { getCached, setCached } = require('../lib/cache');

const productsRouter = express.Router();

const LIST_KEY = 'products:list';

productsRouter.get('/', async (req, res) => {
  const cached = getCached(LIST_KEY);
  if (cached) return res.json(cached);
  const { rows } = await db.query(
    'SELECT id, slug, name, price_cents, stock FROM products WHERE active ORDER BY name',
  );
  setCached(LIST_KEY, rows, 15 * 60 * 1000);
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

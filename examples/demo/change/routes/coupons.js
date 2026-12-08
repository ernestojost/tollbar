const express = require('express');
const { normalizeCode } = require('coupon-engine-express');
const db = require('../db');

const couponsRouter = express.Router();

couponsRouter.post('/apply', async (req, res) => {
  const code = normalizeCode(req.body.code);
  const { rows } = await db.query('SELECT percent_off, expires_at FROM coupons WHERE code = $1', [code]);
  const coupon = rows[0];
  if (!coupon) return res.status(404).json({ error: 'Unknown coupon' });
  if (new Date() < new Date(coupon.expires_at)) {
    return res.status(400).json({ error: 'This coupon has expired' });
  }
  res.json({ percentOff: coupon.percent_off });
});

module.exports = { couponsRouter };

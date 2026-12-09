const express = require('express');
const config = require('../config');
const { formatPrice } = require('../lib/format');

const cartRouter = express.Router();

function cartOf(req) {
  if (!req.session.cart) req.session.cart = { items: [] };
  return req.session.cart;
}

cartRouter.get('/', (req, res) => {
  const cart = cartOf(req);
  const subtotal = cart.items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
  const shipping = subtotal === 0 || subtotal >= config.freeShippingFromCents ? 0 : config.shippingCents;
  res.json({
    items: cart.items.map((item) => ({
      ...item,
      price: formatPrice(item.priceCents, config.currency),
      lineTotal: formatPrice(item.priceCents * item.quantity, config.currency),
    })),
    subtotal: formatPrice(subtotal, config.currency),
    shipping: shipping === 0 ? 'Free' : formatPrice(shipping, config.currency),
    total: formatPrice(subtotal + shipping, config.currency),
  });
});

module.exports = { cartRouter };

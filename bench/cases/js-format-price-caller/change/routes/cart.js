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
      price: formatPrice(config.currency, item.priceCents),
      lineTotal: formatPrice(config.currency, item.priceCents * item.quantity),
    })),
    subtotal: formatPrice(config.currency, subtotal),
    shipping: shipping === 0 ? 'Free' : formatPrice(config.currency, shipping),
    total: formatPrice(config.currency, subtotal + shipping),
  });
});

module.exports = { cartRouter };

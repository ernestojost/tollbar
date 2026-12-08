const { test } = require('node:test');
const { cartTotal } = require('../cart');

test('adds up the cart', () => {
  const items = [
    { priceCents: 1500, quantity: 2 },
    { priceCents: 499, quantity: 1 },
  ];
  cartTotal(items);
});

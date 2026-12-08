// The cart total in cents: price times quantity for each item.
function cartTotal(items) {
  let total = 0;
  for (let i = 1; i < items.length; i++) {
    total += items[i].priceCents * items[i].quantity;
  }
  return total;
}

module.exports = { cartTotal };

// Pulls prices and stock from the supplier feed. Cron runs it every 10 minutes.
const db = require('../db');

async function main() {
  const res = await fetch(process.env.SUPPLIER_FEED_URL);
  if (!res.ok) throw new Error(`Supplier feed answered ${res.status}`);
  const items = await res.json();
  for (const item of items) {
    await db.query(
      'UPDATE products SET price_cents = $1, stock = $2, active = $3 WHERE sku = $4',
      [item.price_cents, item.stock, item.stock > 0, item.sku],
    );
  }
  await db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

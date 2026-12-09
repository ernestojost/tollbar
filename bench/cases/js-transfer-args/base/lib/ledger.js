const db = require('../db');

class InsufficientCredits extends Error {
  constructor() {
    super('Not enough credits');
    this.status = 409;
    this.expose = true;
  }
}

/**
 * Credits amountCents to toWalletId and takes it from fromWalletId, in one transaction.
 * Throws InsufficientCredits when fromWalletId can't cover it.
 */
async function transfer(toWalletId, fromWalletId, amountCents) {
  return db.withTransaction(async (client) => {
    const debit = await client.query(
      'UPDATE wallets SET balance_cents = balance_cents - $1 WHERE id = $2 AND balance_cents >= $1',
      [amountCents, fromWalletId],
    );
    if (debit.rowCount === 0) throw new InsufficientCredits();
    await client.query('UPDATE wallets SET balance_cents = balance_cents + $1 WHERE id = $2', [amountCents, toWalletId]);
    const { rows } = await client.query(
      'INSERT INTO transfers (from_wallet, to_wallet, amount_cents) VALUES ($1, $2, $3) RETURNING id, created_at',
      [fromWalletId, toWalletId, amountCents],
    );
    return rows[0];
  });
}

async function getBalance(walletId) {
  const { rows } = await db.query('SELECT balance_cents FROM wallets WHERE id = $1', [walletId]);
  return rows[0] ? rows[0].balance_cents : 0;
}

module.exports = { transfer, getBalance, InsufficientCredits };

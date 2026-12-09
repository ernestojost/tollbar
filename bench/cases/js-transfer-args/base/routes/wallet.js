const express = require('express');
const db = require('../db');
const { getBalance } = require('../lib/ledger');
const { requireMember } = require('../lib/members');

const walletRouter = express.Router();
walletRouter.use(requireMember);

walletRouter.get('/', async (req, res) => {
  const balance = await getBalance(req.member.wallet_id);
  res.json({ handle: req.member.handle, balance_cents: balance });
});

walletRouter.get('/history', async (req, res) => {
  const { rows } = await db.query(
    `SELECT t.id, t.amount_cents, t.created_at,
            CASE WHEN t.from_wallet = $1 THEN 'sent' ELSE 'received' END AS direction
       FROM transfers t
      WHERE t.from_wallet = $1 OR t.to_wallet = $1
      ORDER BY t.created_at DESC
      LIMIT 50`,
    [req.member.wallet_id],
  );
  res.json(rows);
});

module.exports = { walletRouter };

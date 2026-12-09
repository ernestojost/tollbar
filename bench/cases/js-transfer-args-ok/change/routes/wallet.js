const express = require('express');
const db = require('../db');
const { getBalance, transfer } = require('../lib/ledger');
const { findMemberByHandle, requireMember } = require('../lib/members');

const walletRouter = express.Router();
walletRouter.use(requireMember);

const MAX_TRANSFER_CENTS = 1_000_000;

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

walletRouter.post('/send', async (req, res) => {
  const { to, amount } = req.body ?? {};
  const handle = typeof to === 'string' ? to.trim().replace(/^@/, '') : '';
  const cents = Math.round(Number(amount) * 100);
  if (!handle) return res.status(400).json({ error: 'Who should get the credits?' });
  if (!Number.isInteger(cents) || cents <= 0 || cents > MAX_TRANSFER_CENTS) {
    return res.status(400).json({ error: 'Send between 0.01 and 10,000 credits' });
  }

  const recipient = await findMemberByHandle(handle);
  if (!recipient) return res.status(404).json({ error: `Nobody is called @${handle}` });
  if (recipient.id === req.member.id) return res.status(400).json({ error: "You can't send credits to yourself" });

  const receipt = await transfer(req.member.wallet_id, recipient.wallet_id, cents);
  res.status(201).json({ id: receipt.id, to: recipient.handle, amount_cents: cents, sent_at: receipt.created_at });
});

module.exports = { walletRouter };

const express = require('express');
const db = require('../db');
const { requireUser } = require('../middleware/auth');

const profileRouter = express.Router();
profileRouter.use(requireUser);

profileRouter.get('/', async (req, res) => {
  const { rows } = await db.query('SELECT id, email, display_name, created_at FROM users WHERE id = $1', [req.user.id]);
  res.json(rows[0]);
});

profileRouter.patch('/', async (req, res) => {
  const { display_name: displayName } = req.body ?? {};
  if (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 60) {
    return res.status(400).json({ error: 'display_name needs 1 to 60 characters' });
  }
  const { rows } = await db.query(
    'UPDATE users SET display_name = $1 WHERE id = $2 RETURNING id, email, display_name, created_at',
    [displayName.trim(), req.user.id],
  );
  res.json(rows[0]);
});

module.exports = { profileRouter };

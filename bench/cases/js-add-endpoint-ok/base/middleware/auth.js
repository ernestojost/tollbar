const db = require('../db');

/** Loads the signed-in user into req.user, or answers 401. */
async function requireUser(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Please sign in' });
  const { rows } = await db.query('SELECT id, email FROM users WHERE id = $1', [req.session.userId]);
  if (!rows[0]) return res.status(401).json({ error: 'Please sign in' });
  req.user = rows[0];
  next();
}

module.exports = { requireUser };

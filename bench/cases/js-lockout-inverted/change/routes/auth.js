const express = require('express');
const bcrypt = require('bcrypt');
const db = require('../db');

const authRouter = express.Router();

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

function startSession(req, userId) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = userId;
      resolve();
    });
  });
}

async function lockAccount(userId) {
  await db.query(
    'UPDATE users SET locked_until = now() + make_interval(mins => $2), failed_logins = 0 WHERE id = $1',
    [userId, LOCK_MINUTES],
  );
}

authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  const { rows } = await db.query(
    'SELECT id, password_hash, failed_logins, locked_until FROM users WHERE email = lower($1)',
    [email.trim()],
  );
  const user = rows[0];
  if (user && user.locked_until && user.locked_until > new Date()) {
    return res.status(423).json({ error: `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes.` });
  }
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    if (user) {
      const attempts = user.failed_logins + 1;
      await db.query('UPDATE users SET failed_logins = $1 WHERE id = $2', [attempts, user.id]);
      if (attempts < MAX_ATTEMPTS) await lockAccount(user.id);
    }
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  if (user.failed_logins > 0) await db.query('UPDATE users SET failed_logins = 0 WHERE id = $1', [user.id]);
  await startSession(req, user.id);
  res.json({ ok: true });
});

authRouter.post('/logout', (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.status(204).end();
  });
});

module.exports = { authRouter };

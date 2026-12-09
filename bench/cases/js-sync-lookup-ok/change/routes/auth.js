const express = require('express');
const bcrypt = require('bcrypt');
const { createUser, findUserByEmail, verifyLogin } = require('../lib/users');

const authRouter = express.Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Starts a fresh session for the user (a new session id, so an old one can't be reused). */
function startSession(req, userId) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = userId;
      resolve();
    });
  });
}

authRouter.post('/signup', async (req, res) => {
  const { email, name, password } = req.body ?? {};
  if (typeof email !== 'string' || !EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }
  if (typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Use at least 8 characters for the password' });
  }
  const existing = findUserByEmail(email);
  if (existing) {
    return res.status(409).json({ error: 'There is already an account with that email' });
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const user = await createUser({ email, name: typeof name === 'string' ? name.trim() : '', passwordHash });
  await startSession(req, user.id);
  res.status(201).json({ id: user.id, email: user.email, name: user.name });
});

authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Email and password are required' });
  }
  const user = await verifyLogin(email, password);
  if (!user) return res.status(401).json({ error: 'Wrong email or password' });
  await startSession(req, user.id);
  res.json({ id: user.id, email: user.email, name: user.name });
});

authRouter.post('/logout', (req, res, next) => {
  req.session.destroy((err) => {
    if (err) return next(err);
    res.status(204).end();
  });
});

module.exports = { authRouter };

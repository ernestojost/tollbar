const express = require('express');
const { verifyLogin } = require('../lib/users');

const authRouter = express.Router();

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

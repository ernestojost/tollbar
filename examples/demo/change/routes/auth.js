const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { sendResetEmail } = require('../mailer');

const authRouter = express.Router();

authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body;
  const { rows } = await db.query('SELECT id, password_hash FROM users WHERE email = $1', [email]);
  const user = rows[0];
  if (!user) {
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  const passwordOk = bcrypt.compare(password, user.password_hash);
  if (!passwordOk) {
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
  res.json({ token });
});

authRouter.post('/forgot-password', async (req, res) => {
  const resetToken = Math.random().toString(36).slice(2);
  await db.query('UPDATE users SET reset_token = $1 WHERE email = $2', [resetToken, req.body.email]);
  await sendResetEmail(req.body.email, resetToken);
  res.json({ ok: true });
});

function requireUser(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch (err) {
    res.status(401).json({ error: 'Please log in' });
  }
}

module.exports = { authRouter, requireUser };

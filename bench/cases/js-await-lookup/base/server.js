const path = require('node:path');
const express = require('express');
const session = require('express-session');
const { authRouter } = require('./routes/auth');

const app = express();
app.use(express.json());
app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' },
  }),
);

app.use('/api/auth', authRouter);
app.use(express.static(path.join(__dirname, 'public')));

app.use((err, req, res, next) => {
  if (err.expose) return res.status(err.status || 400).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(Number(process.env.PORT) || 3000);

const express = require('express');
const session = require('express-session');
const db = require('./db');
const { projectsRouter } = require('./routes/projects');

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

/** Loads the signed-in user and the account they work in. */
async function loadAccount(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Please sign in' });
  const { rows } = await db.query(
    `SELECT u.id AS user_id, a.id AS account_id, a.name, a.plan
       FROM users u JOIN accounts a ON a.id = u.account_id
      WHERE u.id = $1`,
    [req.session.userId],
  );
  if (!rows[0]) return res.status(401).json({ error: 'Please sign in' });
  req.user = { id: rows[0].user_id };
  req.account = { id: rows[0].account_id, name: rows[0].name, plan: rows[0].plan };
  next();
}

app.use('/api', loadAccount);
app.use('/api/projects', projectsRouter);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(Number(process.env.PORT) || 3000);

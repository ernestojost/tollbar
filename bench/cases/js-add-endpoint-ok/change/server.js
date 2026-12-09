const express = require('express');
const session = require('express-session');
const { validate } = require('./lib/env');
const { bookmarksRouter } = require('./routes/bookmarks');
const { profileRouter } = require('./routes/profile');

const missing = validate(process.env);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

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

app.use('/api/profile', profileRouter);
app.use('/api/bookmarks', bookmarksRouter);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(Number(process.env.PORT) || 3000);

const express = require('express');
const session = require('express-session');
const { authRouter } = require('./routes/auth');
const { appointmentsRouter } = require('./routes/appointments');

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
app.use('/api/appointments', appointmentsRouter);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(Number(process.env.PORT) || 3000);

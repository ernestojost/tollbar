const express = require('express');
const cors = require('cors');
const Stripe = require('stripe');
const { authRouter, requireUser } = require('./routes/auth');
const { ordersRouter } = require('./routes/orders');
const { couponsRouter } = require('./routes/coupons');

const stripe = Stripe('sk_live_{{FAKE_STRIPE_KEY}}');

const app = express();
// The new checkout page lives on another domain, so let it call the API.
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(express.static('public'));

app.use('/api/auth', authRouter);
// ... rest of the existing routes unchanged
app.use('/api/orders', requireUser, ordersRouter(stripe));
app.use('/api/coupons', couponsRouter);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(process.env.PORT || 3000);

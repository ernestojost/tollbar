const express = require('express');
const cors = require('cors');
const { authRouter } = require('./routes/auth');
const { productsRouter } = require('./routes/products');

const app = express();
app.use(cors({ origin: ['https://shop.example.com'], credentials: true }));
app.use(express.json());
app.use(express.static('public'));

app.use('/api/auth', authRouter);
app.use('/api/products', productsRouter);

app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(process.env.PORT || 3000);

const express = require('express');
const { productsRouter } = require('./routes/products');

const app = express();
app.use(express.json());

app.use('/api/products', productsRouter);

app.get('/health', (req, res) => res.json({ ok: true }));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

app.listen(Number(process.env.PORT) || 3000);
